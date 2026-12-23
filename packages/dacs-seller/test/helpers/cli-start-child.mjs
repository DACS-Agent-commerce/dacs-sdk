// Unshipped test fixture: `dacs-seller start` as the shipped bin, in a child process, from a test copy of this package. The copy
// lives under test/ so its imports resolve from the package's own node_modules, and is removed after the test; the checked-in
// package is never changed. The copy holds a fixture-signed rail record and deployment record, with its four evidence pins
// rewritten to match, so the child's start loads them through the real packaged evidence loader. The purchase world's fixture
// node is served over HTTPS on loopback with a certificate the child trusts only through NODE_EXTRA_CA_CERTS, so a buyer driven
// from the test and the child share one chain. The child preloads cli-start-child-hook.mjs: the operation guard fixture, a clock
// pinned at the fixture chain's time and the call recorders. None of these is a production input. A test approves the child's
// held writes as an operator does, with the `approvals` command (approveAsk). When DACS_SELLER_UNDER_TEST names a package copy
// (package-under-test.mjs), the test copy is made from that copy, not from the checkout.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { ENDPOINT, T0 } from './seller-node-wallet-world.mjs';
import { shippedBuildEvidence } from './shipped-build-evidence.mjs';
import { signedDeploymentRecord, testDeployerKey } from './qualification-inputs.mjs';
import { spawnOnTerminal } from './terminal-approval-child.mjs';
import { PACKAGE_PARTS, PACKAGE_UNDER_TEST_ENV } from './package-under-test.mjs';

const { railSteward } = await import('./rail-authority-fixture.mjs');
const { buyerDriver, purchaseWorld } = await import('./cli-start-purchase-world.mjs');
const { hostBuyer } = await import('./host-context-client.mjs');
const { buyer: fixtureBuyer } = await import('./protocol-fixture.mjs');
const { writeConfig } = await import('./listing-publish-world.mjs');
const { main } = await import('../../src/cli/main.mjs');
const { listingPin } = await import('../../src/dacs/purchase-protocol.mjs');
const { PINNED_RAIL_SHA256, PINNED_STEWARD_PUBLIC_KEY } = await import('../../src/cli/seller-composition.mjs');
const { PINNED_DEPLOYMENT_SHA256, PINNED_DEPLOYER_PUBLIC_KEY } = await import('../../src/devnet-demo/deployment-qualification.mjs');

const PACKAGE_DIRECTORY = process.env[PACKAGE_UNDER_TEST_ENV] ?? fileURLToPath(new URL('../..', import.meta.url));
const RECORDS = 'vectors/testnet-records';
const HOOK_URL = new URL('./cli-start-child-hook.mjs', import.meta.url).href;
const OPENSSL_TIMEOUT_MS = 30_000;
// How often a wait for a child's line or record looks again.
const POLL_MS = 20;
const READY = 200;
/** The age bound of packaged deployment evidence: 30 days, in milliseconds. */
export const DEPLOYMENT_MAX_AGE_MS = 2_592_000_000;

// Replaces the one occurrence of `from` in the file at `path` with `to`.
function replaceOnce(path, from, to) {
  const text = readFileSync(path, 'utf8');
  if (text.split(from).length !== 2) throw new Error(`TEST ${path} does not hold ${from} once`);
  writeFileSync(path, text.replace(from, to));
}

// Writes into the package copy `kit` a fixture-signed rail record and a deployment record for `endpoint` observed at
// `observedAt`, each with its digest and signer key file, and rewrites the copy's four pins to match them.
function writeFixtureEvidence(kit, { endpoint, observedAt }) {
  const records = join(kit, RECORDS), steward = railSteward(`TEST start child ${observedAt}`), rail = Buffer.from(canonicalize(steward.railAuthority()));
  writeFileSync(join(records, 'rail-record.json'), rail);
  writeFileSync(join(records, 'rail.sha256'), `${sha256Hex(rail)}\n`);
  writeFileSync(join(records, 'steward-public-key.json'), JSON.stringify({ stewardClaim: steward.stewardClaim, stewardPublicKey: steward.stewardPublicKey }));
  const deployer = testDeployerKey(), deployment = signedDeploymentRecord(shippedBuildEvidence({ endpoint, observedAt }), deployer.privateKey);
  writeFileSync(join(records, 'deployment-record.json'), deployment.bytes);
  writeFileSync(join(records, 'deployment.sha256'), deployment.digest);
  writeFileSync(join(records, 'deployer-public-key.json'), JSON.stringify(deployer.publicKey));
  const composition = join(kit, 'src/cli/seller-composition.mjs'), qualification = join(kit, 'src/devnet-demo/deployment-qualification.mjs');
  replaceOnce(composition, `'${PINNED_RAIL_SHA256}'`, `'${sha256Hex(rail)}'`);
  replaceOnce(composition, `'${PINNED_STEWARD_PUBLIC_KEY}'`, `'${steward.stewardPublicKey}'`);
  replaceOnce(qualification, `'${PINNED_DEPLOYMENT_SHA256}'`, `'${deployment.digest}'`);
  replaceOnce(qualification, `'${PINNED_DEPLOYER_PUBLIC_KEY}'`, `'${deployer.publicKey}'`);
}

/**
 * A copy of this package under test/, removed after the test, with fixture evidence for `endpoint` observed at `observedAt`
 * (the fixture chain's time by default). Each of `changes`, `{ file, from, to }`, replaces the one occurrence of `from` in the
 * copy's `file` (a path under the copy) with `to`, for a test that requires its own checks to fail on a changed copy. Returns
 * `{ kit }`, the copy's root.
 */
export function packageCopy(t, { endpoint, observedAt = T0, changes = [] }) {
  const kit = mkdtempSync(join(PACKAGE_DIRECTORY, 'test', 'TEST-start-child-'));
  t.after(() => rmSync(kit, { recursive: true, force: true }));
  for (const part of PACKAGE_PARTS) cpSync(join(PACKAGE_DIRECTORY, part), join(kit, part), { recursive: true });
  writeFixtureEvidence(kit, { endpoint, observedAt });
  for (const { file, from, to } of changes) replaceOnce(join(kit, file), from, to);
  return { kit };
}

// A self-signed certificate for 127.0.0.1 made with openssl in `directory`: `{ key, cert }` file paths.
function loopbackCertificate(directory) {
  const files = { key: join(directory, 'node.key'), cert: join(directory, 'node.crt') };
  const made = spawnSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=TEST-fixture-node',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', files.key, '-out', files.cert], { encoding: 'utf8', timeout: OPENSSL_TIMEOUT_MS });
  if (made.status !== 0) throw new Error(`TEST openssl failed: ${made.stderr}`);
  return files;
}

/**
 * Serves `node` (a replayNode) over HTTPS on loopback until the test ends. Resolves `{ endpoint, ca, requests, hold(match), answer }`:
 * the https root, the certificate file the child trusts, each request's `{ path, method, message, address }` (`method` the JSON-RPC
 * method, `message` the nodeCall message or the execute stage, `address` an execute's logical address or null), and
 * `hold(match, { answered })`, which holds the next request `match(request)`
 * accepts until its `release()` and answers `{ reached, release }`; with `answered`, the node takes the request first and only its
 * reply is held, as a reply lost after the node accepted. A test may set `answer(request)` to a Response that replaces the node's.
 */
async function serveNodeOverHttps(t, node, directory) {
  const { key, cert } = loopbackCertificate(directory), requests = [], holds = [];
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length === 0 ? undefined : Buffer.concat(chunks).toString('utf8'), parsed = body === undefined ? null : JSON.parse(body);
    const call = parsed?.params?.[0];
    // An execute names its stage (confirmTx or broadcastTx) in `extra`; its `message` is empty. Its transaction's logical address
    // is kept as `address`.
    const execute = parsed?.method === 'execute', message = execute ? call?.extra : call?.message;
    const transaction = call?.extra === 'broadcastTx' ? call?.data?.response?.data?.transaction : call?.data;
    const address = execute ? transaction?.content?.data?.[1]?.metadata?.logicalAddress ?? null : null;
    const seen = { path: new URL(request.url, ENDPOINT).pathname, method: parsed?.method ?? null, message: message ?? null, address };
    requests.push(seen);
    const held = holds.find((entry) => !entry.used && entry.match(seen));
    if (held) held.used = true;
    if (held && !held.answered) { held.reach(); await held.released; }
    try {
      const answer = served.answer?.(seen) ?? await node.fetch(new URL(request.url, ENDPOINT).href, { method: request.method, headers: { 'content-type': 'application/json' }, body });
      if (held?.answered) { held.reach(); await held.released; }
      response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
      response.end(Buffer.from(await answer.arrayBuffer()));
    } catch (error) { response.writeHead(500).end(String(error?.message)); }
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { for (const entry of holds) entry.release(); server.closeAllConnections(); server.close(); });
  const hold = (match, { answered = false } = {}) => {
    const entry = { match, answered, used: false };
    entry.reached = new Promise((resolve) => { entry.reach = resolve; });
    entry.released = new Promise((resolve) => { entry.release = resolve; });
    holds.push(entry);
    return { reached: entry.reached, release: () => entry.release() };
  };
  const served = { endpoint: `https://127.0.0.1:${server.address().port}/`, ca: cert, requests, hold, answer: null };
  return served;
}

/**
 * The purchase world (cli-start-purchase-world.mjs, `options` as it takes them) made ready for runStartChild: its fixture node
 * served over HTTPS (`https`, serveNodeOverHttps's), seller.json's rpcUrl that HTTPS root, and a package copy holding evidence
 * for it (`kit`); `t` is kept for runStartChild's cleanup.
 */
export async function startChildWorld(t, options) {
  // Register the join before the world registers its directory and server cleanup.
  childOwner(t);
  const world = await purchaseWorld(t, options);
  const https = await serveNodeOverHttps(t, world.node, join(world.dataDirectory, '..'));
  world.config = { ...world.config, rpcUrl: https.endpoint };
  writeConfig(world.dataDirectory, world.config);
  return Object.assign(world, { t, https }, packageCopy(t, { endpoint: https.endpoint }));
}

// Resolves once `check()` is true, looking again every POLL_MS.
const until = (check) => new Promise((resolve, reject) => {
  const look = () => {
    try {
      if (check()) resolve();
      else setTimeout(look, POLL_MS);
    } catch (error) { reject(error); }
  };
  look();
});

// The status of the listening host's /ready, asked with its public origin's Host header.
const readyStatus = ({ url, publicOrigin }) => new Promise((resolve, reject) => {
  get(new URL('/ready', url), { headers: { host: new URL(publicOrigin).host } }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject);
});

// A text sink over a child's stream: `{ text, written(pattern) }`, `written` resolving once the text matches or `ended()`. A
// terminal's carriage returns are dropped, so its lines read as a pipe's.
function streamText(stream, ended) {
  const sink = { text: '' };
  stream.setEncoding('utf8').on('data', (chunk) => { sink.text += chunk.replaceAll('\r', ''); });
  sink.written = (pattern) => until(() => ended() || pattern.test(sink.text));
  return sink;
}

/**
 * Returns the JSON records of `file`, to which a child appends each as UTF-8 followed by LF. A snapshot can end inside even one
 * character: phase 'live', while the child runs, leaves out a last line with no LF, and phase 'final' throws for one. A whole line
 * that is no JSON throws in both.
 */
export function readRecords(file, phase) {
  const rows = [], decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let line = 1, start = 0, bytes;
  try {
    bytes = readFileSync(file);
    for (let end = bytes.indexOf('\n'); end !== -1; end = bytes.indexOf('\n', start)) {
      if (end > start) rows.push(JSON.parse(decoder.decode(bytes.subarray(start, end))));
      start = end + 1;
      line++;
    }
  } catch (cause) {
    throw new Error(`TEST ${file} ${phase} line ${line}: ${cause.code ?? cause.name}`, { cause });
  }
  if (phase === 'final' && start !== bytes.length) throw new Error(`TEST ${file} final line ${line}: unterminated record`);
  return rows;
}

// A test can abandon several children at once, including inside an expected rejection.
// Start all stops before waiting. A failed check must not prevent a sibling's final read.
const childOwners = new WeakMap();
function childOwner(t) {
  if (childOwners.get(t) === null) throw new Error('TEST start after child cleanup');
  if (childOwners.has(t)) return childOwners.get(t);
  const owner = { stops: [], failure: null };
  childOwners.set(t, owner);
  t.after(async () => {
    childOwners.set(t, null);
    const results = await Promise.allSettled(owner.stops.map((stop) => stop()));
    const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
    if (!failures.length) return;
    // node:test keeps the body error when an after hook also fails.
    const details = failures.map((error) => error.outcome ? `${error.message} ${JSON.stringify(error.outcome)}` : error.message).join('\n');
    if (t.passed === false) t.diagnostic(details);
    owner.failure = failures.length === 1 ? failures[0] : new AggregateError(failures, details);
  });
  return owner;
}

// script -e waits for its command. Publish that command's PID before exec so a broken
// log cannot prevent teardown. A concurrent stop either sees the PID or prevents exec.
function terminalCommand(directory, args, options) {
  const launch = join(directory, 'start.sh'), identity = join(directory, 'pid'), stop = join(directory, 'stop');
  writeFileSync(launch, `set -e
directory=\${0%/*}
echo $$ > "$directory/starting"
mv "$directory/starting" "$directory/pid"
test ! -f "$directory/stop"
exec "$@"
`);
  const child = spawnOnTerminal('sh', [launch, process.execPath, ...args], options);
  const pid = () => {
    const value = Number(readFileSync(identity, 'utf8'));
    if (!Number.isSafeInteger(value) || value <= 1) throw new Error('TEST invalid terminal writer PID');
    return value;
  };
  const signal = (name) => process.kill(pid(), name);
  const terminate = () => {
    writeFileSync(stop, '');
    if (existsSync(identity)) {
      try { signal('SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  };
  const verify = (outcome) => {
    if (outcome.signal === null && existsSync(identity)) {
      try { signal(0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
    }
    terminate();
    throw new Error('TEST terminal writer completion unverified');
  };
  return { child, signal, terminate, verify };
}

function launchChild(t, file, args, options, terminal) {
  const owner = childOwner(t), directory = dirname(file);
  writeFileSync(file, '');
  const command = terminal ? terminalCommand(directory, args, options) : null;
  const child = command?.child ?? spawn(process.execPath, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  const signal = command?.signal ?? ((name) => child.kill(name));
  let ended = false, failure, finalRows;
  const records = () => {
    if (failure) throw failure;
    if (ended) return structuredClone(finalRows);
    try { return readRecords(file, 'live'); } catch (error) { failure = error; throw error; }
  };
  const recordsOf = (event) => records().filter((entry) => entry.event === event);
  const recorded = async (event, count = 1) => {
    let entry;
    await until(() => {
      const matches = recordsOf(event);
      entry = matches[count - 1];
      return ended || matches.length >= count;
    });
    return entry;
  };
  const exited = new Promise((resolve, reject) => {
    child.on('error', (error) => {
      failure ??= error;
      // A failed spawn has no writer and may never emit exit.
      if (child.pid === undefined) { ended = true; reject(failure); }
    });
    child.once('exit', (code, signal) => {
      ended = true;
      const outcome = { code, signal };
      try {
        command?.verify(outcome);
        finalRows = readRecords(file, 'final');
      } catch (error) { failure ??= error; }
      if (failure) reject(Object.assign(failure, { outcome }));
      else resolve(outcome);
    });
  });
  // Observe even an unused exit promise immediately, and rethrow at the test boundary.
  const checked = exited.then(() => undefined, (error) => error);
  const generation = owner.stops.push(async () => {
    if (!ended) {
      if (command) command.terminate();
      else child.kill('SIGKILL');
    }
    const error = await checked;
    try { rmSync(directory, { recursive: true, force: true }); } catch (removal) {
      if (error) throw new AggregateError([error, removal], `${error.message}\n${removal.message}`);
      throw removal;
    }
    if (error) throw error;
  });
  // A thrown after hook skips later hooks. Report once, after the last world's cleanup.
  t.after(() => {
    if (generation === owner.stops.length && owner.failure) throw owner.failure;
  });
  return { child, signal, exited, records, recordsOf, recorded, ended: () => ended };
}

/**
 * Runs `dacs-seller start --data-dir <dataDirectory>` as the copy's bin in a child, over `world` (startChildWorld's). Options:
 * `kit` (world.kit), `dataDirectory` (world.dataDirectory), `nowMs` (the child's clock, T0), `failures`, `advanceAtFirstAskMs`,
 * `haltAt` and `hold` (cli-start-child-hook.mjs) and `terminal`: with true the child runs on a pseudo-terminal
 * (terminal-approval-child.mjs), `stdout` is the terminal's merged output, `stderr` stays empty, `type(text)` types on its keyboard
 * and `signal(name)` reaches the start process itself.
 * Returns `{ pid, stdout, stderr, signal(name), type(text), exited, records(), recordsOf(event), recorded(event, count), host(),
 * buyer({ pin }), buyerJobs({ clock }) }`:
 * both streams as `{ text, written(pattern) }`; `exited` resolves `{ code, signal }` after checking the whole file and rejects
 * on a bad record or unfinished last line. `records()` lists the hook's LF-terminated records and throws on invalid rows,
 * `recordsOf(event)` those of one event and `recorded(event, count)` resolves the count-th of that event (the first by default)
 * or undefined once the child ended without it; `host({ ready })` resolves the listening child's `{ url, publicOrigin }` once its
 * /ready answers 200 (at once when it listens, with `ready: false`), and rejects when it ended without listening; `buyer({ pin,
 * ready })` resolves a context buyer (host-context-client.mjs) of that listening child, whose requests name `pin` (the world's
 * Listing pin by default); `buyerJobs({ clock })` resolves the purchase world's buyer driver (buyerDriver) of the ready child, on
 * the binding the child's approvers were given. Its payment carries the commitment the child last read back as present, so a job
 * is paid after a second commit request, which reads it back. A child still running after the test is killed.
 */
export function runStartChild(world, { kit = world.kit, dataDirectory = world.dataDirectory, nowMs = T0, failures = [], advanceAtFirstAskMs = 0, haltAt = null, hold = null, terminal = false } = {}) {
  const { t } = world;
  // The world's cleanup may remove its data directory before this child's after hook.
  const directory = mkdtempSync(join(tmpdir(), 'TEST-start-records-')), recordFile = join(directory, 'records.jsonl');
  const args = ['--disable-warning=ExperimentalWarning', `--import=${HOOK_URL}`, join(kit, 'bin', 'dacs-seller.mjs'), 'start', '--data-dir', dataDirectory];
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: world.https.ca, DACS_SELLER_TEST_NOW_MS: String(nowMs),
    DACS_SELLER_TEST_START_CHILD: JSON.stringify({ kit: pathToFileURL(`${kit}/`).href, recordFile, failures, advanceAtFirstAskMs, haltAt, hold }) };
  let launch;
  try { launch = launchChild(t, recordFile, args, { cwd: kit, env }, terminal); } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  const { child, signal, exited, records, recordsOf, recorded, ended } = launch;
  const stdout = streamText(child.stdout, ended), stderr = streamText(child.stderr, ended);
  const host = async ({ ready = true } = {}) => {
    await stdout.written(/^public origin: /m);
    const url = stdout.text.match(/^listening: (\S+)$/m)?.[1];
    if (url === undefined) throw new Error(`TEST the start child did not listen: ${stderr.text}`);
    const listening = { url, publicOrigin: world.config.publicOrigin };
    while (ready && !ended() && await readyStatus(listening) !== READY);
    return listening;
  };
  const buyer = async ({ pin = listingPin(world.listing), ready = true } = {}) => hostBuyer({ ...await host({ ready }), listingPin: pin }, world.listing,
    { buyer: fixtureBuyer, seller: world.signer, clock: () => T0 });
  // The commitment a payment carries is read back as the child's own anchor last read it (the hook's `commitmentRead` records),
  // and the buyer's receipt reader finds valid only a receipt the child read back.
  const commitmentReads = () => recordsOf('commitmentRead');
  const readRetained = async ({ logicalAddress }) => commitmentReads().findLast((entry) => entry.logicalAddress === logicalAddress)?.read ?? { status: 'absent' };
  const buyerJobs = async (options) => {
    const { binding } = await recorded('sourceBinding');
    const readCommitmentReceipt = Object.assign(async ({ anchorReceipt }) => (commitmentReads().some(({ read }) => canonicalize(read.receipt) === canonicalize(anchorReceipt)) ? 'valid' : 'invalid'),
      { chainIdentity: binding.chainIdentity });
    return buyerDriver(world, { host: { ...await host(), listingPin: listingPin(world.listing) }, walletSession: { artifactAnchor: { readRetained }, readCommitmentReceipt }, binding }, options);
  };
  return { pid: child.pid, stdout, stderr, signal, type: (text) => child.stdin.write(text), exited, records, recordsOf, recorded, host, buyer, buyerJobs };
}

// Runs `dacs-seller approvals <operands> --data-dir <dataDirectory>` through main in this process: `{ status, stdout, stderr }`.
async function approvalsCommand(dataDirectory, operands) {
  const sink = () => ({ text: '', write(chunk) { this.text += chunk; } }), stdout = sink(), stderr = sink();
  const status = await main(['approvals', ...operands, '--data-dir', dataDirectory], { stdout, stderr });
  return { status, stdout: stdout.text, stderr: stderr.text };
}

/**
 * The operator's approval of `ask`, a `manualAsk` record of a runStartChild child over `world`: `approvals list` until the ask
 * is listed as open, then `approvals approve <approvalHash>`, both through main in this process. The decision is dated on the
 * host's clock when it asked (`ask.nowMs`), as an operator beside the host would date it, so it is fresh for the host whatever
 * this process's clock reads. Resolves the printed decision; rejects when a command refused.
 */
export async function approveAsk(world, ask) {
  const isListed = (listed) => listed.status === 0 && JSON.parse(listed.stdout).asks.entries?.some((entry) => entry.approvalHash === ask.approvalHash);
  for (let listed = await approvalsCommand(world.dataDirectory, ['list']); !isListed(listed); listed = await approvalsCommand(world.dataDirectory, ['list'])) {
    if (listed.status !== 0) throw new Error(`TEST approvals list refused: ${listed.stderr}`);
    await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
  }
  const wallNow = Date.now;
  Date.now = () => ask.nowMs;
  let approved;
  try { approved = await approvalsCommand(world.dataDirectory, ['approve', ask.approvalHash]); } finally { Date.now = wallNow; }
  if (approved.status !== 0) throw new Error(`TEST approvals approve refused: ${approved.stderr}`);
  return JSON.parse(approved.stdout);
}
