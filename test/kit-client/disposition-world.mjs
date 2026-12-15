// The installed rejection world: the seller installed from the prepared consumer (npm run seller:prepare, DACS_SELLER_SMOKE_DIR)
// and started from its packed unit's start line, on one shared HTTPS fixture node, with a buyer in a process of its own
// (seller-disposition-child.mjs) that reaches the node only through a buyer-only HTTPS proxy and the seller only through its
// loopback listener. Before a purchase's Agreement is signed, the seller's own key, in a signer child of its own
// (disposition-conflict-signer.mjs), signs a SettlementEvidence at the purchase's payment evidence address that names another
// transfer, so the seller's first payments answer is its signed rejection. Everything started here is closed, last first, by
// the closer list the caller gives.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ARTIFACT_SEPARATORS, verifyComponentSignature } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { buildNativeTransferPayload } from '../../packages/dacs-client/src/dacs/wallet-transactions.mjs';
import { CREATE_STORAGE_RESERVE_OS } from '../../packages/dacs-client/src/public-admission.mjs';
import { signedTransaction } from '../../packages/dacs-client/test/helpers/seller-facade-confirm.mjs';
import { deriveWalletIdentity, generateWalletMnemonic } from '../../packages/dacs-seller/src/cli/node-identity.mjs';
import { addressForClaim } from '../../packages/dacs-seller/src/dacs/demos-claims.mjs';
import { purchaseSupport, verifyComponent } from '../../packages/dacs-seller/src/dacs/listing.mjs';
import { claimPublicKeyRaw, listingPin } from '../../packages/dacs-seller/src/dacs/purchase-protocol.mjs';
import { freePort } from '../../packages/dacs-seller/test/helpers/caddy-harness.mjs';
import { cliFixtureLoader } from '../../packages/dacs-seller/test/helpers/cli-fixture-loader.mjs';
import { startSharedInstalledPurchaseNode } from '../../packages/dacs-seller/test/helpers/cli-https-fixture-node.mjs';
import { makeFixtureDeploymentRecord } from '../../packages/dacs-seller/test/helpers/fixture-deployment-record.mjs';
import { FIXTURE_ENROLLMENT_KEY, approvingAsks, childEnvironment, installedUnitText, preparePaidPurchase, prepareInstalledSeller, rewriteSellerStartConfig, runInstalledBin,
  runSellerUserChild, startFromUnit } from '../../packages/dacs-seller/test/helpers/installed-cli-world.mjs';
import { SELLER_SESSION_KEY_FILE } from '../../packages/dacs-seller/src/cli/config.mjs';
import { mnemonicSigner } from '../../packages/dacs-seller/test/helpers/seller-wallet-session-world.mjs';
import { staleSetupReason } from '../../scripts/prepare-seller-consumer.mjs';
import { startBuyerRpcProxy } from './buyer-rpc-proxy.mjs';
import { WORLD_RECEIPT_FEE_CEILINGS } from './shared-purchase-node.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
/** The installed seller's public origin, the endpoint its Listing names. */
export const PUBLIC_ORIGIN = 'https://seller.example.invalid';
const APPROVED_CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const OS_PER_DEM = 1_000_000_000n;
// DEM beyond the purchase's minimum that the buyer is credited with, for its later writes.
const BUYER_EXTRA_DEM = 20n;
const READY_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 250;
const MAX_REPLY_BYTES = 1024 * 1024;
const KIT_LOADER_OPTION = `--import=${new URL('./test-loader.mjs', import.meta.url).href}`;
const INSTALLED_SELLER_MODULE_PRELOAD = fileURLToPath(new URL('./installed-seller-module-preload.mjs', import.meta.url));
const BUYER_ENTRY = `import { runDispositionChild } from ${JSON.stringify(new URL('./seller-disposition-child.mjs', import.meta.url).href)};
process.exit(await runDispositionChild(process.stdin, process.stdout));`;
const SIGNER_ENTRY = `import { runSignerChild } from ${JSON.stringify(new URL('./disposition-conflict-signer.mjs', import.meta.url).href)};
process.exitCode = await runSignerChild(process.stdin, process.stdout);`;
// How long a buyer child asked to close may take before it is killed.
const BUYER_CLOSE_TIMEOUT_MS = 10_000;
const LISTENING_LINE = /^listening: (\S+)$/m;
/** The environment variable that carries `startDispositionChild`'s `faultReportPath` to the seller child's fault preload. */
const FAULT_REPORT_VARIABLE = 'TEST_FAULT_REPORT_PATH';

// The prepared seller consumer of DACS_SELLER_SMOKE_DIR, outside the repository and current for these sources; an assertion fails otherwise.
function preparedConsumer() {
  assert.ok(process.env.DACS_SELLER_SMOKE_DIR, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(process.env.DACS_SELLER_SMOKE_DIR);
  assert.ok(relative(root, app).startsWith('..') && isAbsolute(app), 'prepared consumer is outside the repository');
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  return app;
}

// A new private (0700) directory `name` under `parent`.
const privateDirectory = (parent, name) => { const path = join(parent, name); mkdirSync(path, { mode: 0o700 }); chmodSync(path, 0o700); return path; };

// One HTTPS exchange with `url` trusting `ca`: a POST of the text `body`, or a GET without one. Resolves `{ status, type, bytes }`;
// rejects a reply over MAX_REPLY_BYTES.
function httpsExchange(url, ca, body) {
  return new Promise((resolve, reject) => {
    const sent = httpsRequest(url, { method: body === undefined ? 'GET' : 'POST', ca, headers: { 'content-type': 'application/json' } }, (reply) => {
      const chunks = [];
      let size = 0;
      reply.on('data', (chunk) => { size += chunk.length; if (size > MAX_REPLY_BYTES) reply.destroy(new Error('TEST-node-reply-too-large')); else chunks.push(chunk); });
      reply.on('end', () => resolve({ status: reply.statusCode, type: reply.headers['content-type'] ?? 'application/json', bytes: Buffer.concat(chunks) }));
      reply.on('error', reject);
    });
    sent.on('error', reject);
    sent.end(body);
  });
}

/** The parsed JSON answer of the HTTPS node at `url` (trusting `ca`) to a POST of `body`, or to a GET without one. Rejects a reply over 1 MiB or one that is not JSON. */
export const httpsJson = async (url, ca, body) => JSON.parse((await httpsExchange(url, ca, body === undefined ? undefined : JSON.stringify(body))).bytes.toString('utf8'));

/** The `response` of the node's answer to the nodeCall `message` with `data`, over HTTPS to `rpcUrl` trusting `ca`. */
export const nodeRead = async ({ rpcUrl, ca }, message, data) => (await httpsJson(rpcUrl, ca, { method: 'nodeCall', params: [{ message, data }] })).response;

// GET `path` from the seller's listener at `url` with the public Host: `{ status, body }`, the body parsed.
const listenerGet = (url, path) => new Promise((resolve, reject) => {
  const sent = httpRequest(new URL(path, url), { headers: { host: new URL(PUBLIC_ORIGIN).host } }, (reply) => {
    const chunks = [];
    reply.on('data', (chunk) => chunks.push(chunk));
    reply.on('end', () => resolve({ status: reply.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    reply.on('error', reject);
  });
  sent.on('error', reject);
  sent.end();
});

/**
 * Starts the packed unit's start line (startFromUnit) for `dataDirectory` under `loader`, with `faultPreload` (an absolute path)
 * added to the child's `--import`s and, with it, `faultReportPath` in its TEST_FAULT_REPORT_PATH; `modulePreload` (an absolute
 * path) is added the same way, and serves the installed session-answer, seller-key and SR-2 adapter lines a delegated buyer's
 * session answers need. Resolves once the seller wrote its `listening:` line: `{ pid, stdout, stderr, signal(name), exited,
 * argv, close() }` (`stdout` and `stderr` the output so far; `close()` stops a running child with SIGTERM and resolves its
 * exit). Throws when the executable is not the installed seller package's or the child exits before it listens.
 */
export async function startDispositionChild({ unitText, app, work, dataDirectory, loader, faultPreload, faultReportPath, modulePreload }) {
  const preloads = [faultPreload, modulePreload].filter((path) => path !== undefined).map((path) => ` --import=${pathToFileURL(path).href}`).join('');
  const env = preloads === '' ? loader.env : { ...loader.env, NODE_OPTIONS: `${loader.env.NODE_OPTIONS}${preloads}`,
    ...(faultReportPath === undefined ? {} : { [FAULT_REPORT_VARIABLE]: faultReportPath }) };
  const running = await startFromUnit({ unitText, app, work, dataDirectory, loader: { ...loader, env } });
  const close = async () => { if (running.child.exitCode === null && running.child.signalCode === null) running.signal('SIGTERM'); return running.exited; };
  const installed = join(app, 'node_modules', '@kynesyslabs', 'dacs-seller');
  if (!running.argv.some((word) => word.startsWith(`${installed}/`))) { await close(); throw new Error('TEST-disposition-child:not-the-installed-seller'); }
  const listening = new Promise((resolve) => { running.child.stdout.on('data', () => { if (LISTENING_LINE.test(running.stdout)) resolve(true); }); });
  if (!(await Promise.race([listening, running.exited.then(() => false, () => false)]))) throw new Error(`TEST-disposition-child:exited:${running.stderr}`);
  return { pid: running.pid, get stdout() { return running.stdout; }, get stderr() { return running.stderr; }, signal: running.signal, exited: running.exited, argv: running.argv, close };
}

// Polls the listener's /ready until it answers 200, for at most READY_TIMEOUT_MS; resolves that answer.
async function readyAnswer(url) {
  for (const started = Date.now(); ; await new Promise((resolve) => { setTimeout(resolve, READY_POLL_MS); })) {
    const ready = await listenerGet(url, '/ready');
    if (ready.status === 200 || Date.now() - started > READY_TIMEOUT_MS) return ready;
  }
}

// A buyer or signer child started with `entry` under `env`: `messages` collects its stdout lines, `waitFor(type, from)` resolves
// the first message at or after index `from` whose type is `type` or `failed` (null once the child ended without one), `call`
// sends a command and waits for its answer, and `kill()` ends a child still running with SIGKILL and resolves its exit.
export function startLineChild(entry, env) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', entry], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [], waiters = [];
  let stderr = '', ended = false;
  const settle = () => {
    for (const waiter of waiters.splice(0)) {
      const found = messages.slice(waiter.from).find((message) => message.type === waiter.type || message.type === 'failed');
      if (found || ended) waiter.resolve(found ?? null); else waiters.push(waiter);
    }
  };
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', () => { /* a child that ended reads nothing more */ });
  createInterface({ input: child.stdout }).on('line', (line) => { try { messages.push(JSON.parse(line)); } catch { messages.push({ type: 'unreadable', line }); } settle(); });
  const exited = new Promise((resolve) => { child.on('close', (code, signal) => { ended = true; settle(); resolve({ code, signal, stderr }); }); });
  const send = (value) => child.stdin.write(`${JSON.stringify(value)}\n`);
  const waitFor = (type, from = 0) => new Promise((resolve) => { waiters.push({ type, from, resolve }); settle(); });
  const call = async (command) => {
    const from = messages.length;
    send(command);
    const answer = await waitFor(command.type, from);
    if (answer?.type === 'failed' || answer === null) throw Object.assign(new Error(`TEST-child:${command.type}:${answer?.error?.message ?? stderr}`), { code: answer?.error?.code ?? null });
    return answer;
  };
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); return exited; };
  return { pid: child.pid, messages, send, waitFor, call, exited, kill, endInput: () => child.stdin.end() };
}

/** Waits for a checkpoint only while the child's command is running; terminal replies and exit report why it did not arrive. */
export function waitForChildProgress(child, command, from, progress, completion = child.waitFor(command, from)) {
  const ended = (answer) => {
    throw new Error(`TEST-child:${command}:ended-before-checkpoint:${JSON.stringify(answer?.outcome ?? answer?.error ?? answer)}`);
  };
  return Promise.race([progress.then((answer) => answer === null || answer?.type === 'failed' ? ended(answer) : answer), completion.then(ended)]);
}

// A run-time signer lane: its address and wallet signer. The phrase and the derived private key are not kept.
async function signerLane() {
  const mnemonic = await generateWalletMnemonic(), identity = await deriveWalletIdentity(mnemonic);
  identity.privateKey.fill(0);
  return { address: identity.address, signer: await mnemonicSigner(mnemonic) };
}

/**
 * Sends one native transfer of 1 DEM from a run-time lane to the seller of `sellerClaim` on `node`, as a wallet sends it
 * (confirmTx, then broadcastTx), and reads back its inclusion. Resolves `{ hash, blockNumber, from }`.
 */
export async function sendConflictTransfer(node, sellerClaim) {
  const lane = await signerLane();
  node.credit(lane.address, 1);
  const signed = signedTransaction(lane.signer, buildNativeTransferPayload({ from: lane.address, to: addressForClaim(sellerClaim), amountOs: '1000000000', nonce: 1,
    timestamp: Date.now(), encoding: 'os-string' }));
  const execute = (data, extra) => httpsJson(node.rpcUrl, node.ca, { method: 'execute', params: [{ message: '', data, extra }] });
  const confirmed = await execute(signed, 'confirmTx');
  assert.equal((await execute(confirmed, 'broadcastTx')).result, 200, 'the conflict transfer is accepted');
  const status = await nodeRead(node, 'getTransactionStatus', { hash: signed.hash });
  assert.equal(status.state, 'included');
  return { hash: signed.hash, blockNumber: status.blockNumber, from: (await nodeRead(node, 'getTxByHash', { hash: signed.hash })).content.from };
}

/**
 * The independent check of a seed's SettlementEvidence signature: `verifyComponentSignature` with callbacks bound to the installed
 * seller claim `sellerClaim` only. Resolves its result and never throws.
 */
export function checkSeedSignature(evidence, sellerClaim) {
  const sellerKey = Buffer.from(claimPublicKeyRaw(sellerClaim));
  return verifyComponentSignature(evidence, ARTIFACT_SEPARATORS.SettlementEvidence, {
    isSignerAuthorized: (artifact, signature) => signature.algorithm === 'ed25519' && signature.signer === sellerClaim,
    resolvePublicKey: (signature) => (signature.signer === sellerClaim ? claimPublicKeyRaw(sellerClaim) : null),
    verify: ({ signedBytes, signature, publicKey }) => Buffer.from(publicKey).equals(sellerKey) && verifyComponent({ signedBytes, signature }),
  });
}

/** `value` (canonical unpadded base64url of a signature) with bit 0 of its first decoded byte flipped, re-encoded the same way. */
export function flippedSignatureValue(value) {
  const bytes = Buffer.from(value, 'base64url');
  bytes[0] ^= 1;
  return bytes.toString('base64url');
}

/**
 * Runs the conflict signer child under `loader` (or `env`, an environment that replaces the loader's) with `input`
 * (signConflictingPaymentEvidence's), and hands its answer `{ signedTransaction, hash, logicalAddress }` (the transaction parsed
 * once from the child's text) to `handOff` while the child is still running. Resolves what `handOff` resolves, after the child
 * exited. The child stays alive until its input ends, and is killed and awaited in a `finally` on every path, so none outlives
 * the call. Rejects with the child's refusal code as `code`, or `handOff`'s own error; either carries the child's `signerPid`.
 */
export async function runConflictSigner({ work, loader, env = childEnvironment(work, loader), input }, handOff) {
  const child = startLineChild(SIGNER_ENTRY, env);
  try {
    const answer = await child.call({ type: 'signed', input });
    const handed = await handOff({ ...answer, signedTransaction: JSON.parse(answer.signedTransaction) });
    child.endInput();
    await child.exited;
    return handed;
  } catch (error) {
    throw Object.assign(error, { signerPid: child.pid });
  } finally { await child.kill(); }
}

/**
 * Seeds the conflicting evidence of one purchase on `node`: the signer child (runConflictSigner) signs it and, while that child
 * still runs, the parent takes the SettlementEvidence from the signed CREATE, checks its signature (checkSeedSignature), and
 * only a `valid` one is held by `node.holdSignedCreate`. With `alterSignatureByte` the evidence's signature value has bit 0 of its first byte flipped before the
 * check. Resolves `{ hash, logicalAddress, evidence, signedTransaction }`; throws `seed-signature-invalid` with the check's
 * `result` for every other outcome, before anything is held.
 */
export function seedConflictingEvidence({ node, dataDirectory, rpcUrl, caFile, work, loader, sellerClaim, jobId, railId, phaseIndex, terms, otherTransferHash, otherBlockNumber,
  now, alterSignatureByte = false }) {
  const input = { dataDirectory, rpcUrl, caFile, sellerClaim, jobId, railId, phaseIndex, terms, otherTransferHash, otherBlockNumber, nowMs: now() };
  return runConflictSigner({ work, loader, input }, async (signed) => {
    const evidence = signed.signedTransaction.content.data[1].data;
    if (alterSignatureByte) evidence.signature.value = flippedSignatureValue(evidence.signature.value);
    const result = await checkSeedSignature(evidence, sellerClaim);
    if (result.status !== 'valid') throw Object.assign(new Error('seed-signature-invalid'), { result });
    const { hash } = await node.holdSignedCreate({ signedTransaction: signed.signedTransaction });
    return { hash, logicalAddress: signed.logicalAddress, evidence, signedTransaction: signed.signedTransaction };
  });
}

// The buyer's credit for one purchase of `listing` on `node`: R6's minimum (price, two network fees and the Agreement CREATE's
// storage reserve) in whole DEM plus BUYER_EXTRA_DEM, credited once and read back exactly.
async function creditBuyer(node, listing, address) {
  const support = purchaseSupport(listing);
  assert.equal(support.supported, true, support.reasons.join('; '));
  const { networkFee, rpcFee, additionalFee } = await nodeRead(node, 'getNetworkParameters', {});
  const networkFeeOs = (1n + BigInt(networkFee) + BigInt(rpcFee) + BigInt(additionalFee ?? 0)) * OS_PER_DEM;
  const minimumBuyerOs = BigInt(support.price.amountOs) + 2n * networkFeeOs + BigInt(CREATE_STORAGE_RESERVE_OS);
  const creditDem = (minimumBuyerOs + OS_PER_DEM - 1n) / OS_PER_DEM + BUYER_EXTRA_DEM;
  assert.ok(Number.isSafeInteger(Number(creditDem)));
  node.credit(address, Number(creditDem));
  const balanceOs = BigInt((await nodeRead(node, 'getAddressInfo', { address })).balance);
  return { priceOs: BigInt(support.price.amountOs), networkFeeOs, minimumBuyerOs, creditDem, balanceOs };
}

// Starts a buyer child (seller-disposition-child.mjs) under `loader` and the kit-client loader, in `work`, and sends it `init`.
// Returns the child's handle (`call(command)`, `send`, `waitFor(type, from)`, `messages`, `kill()`, `exited`, `pid`).
function startDispositionBuyer({ work, loader, init }) {
  const env = childEnvironment(work, loader);
  const buyer = startLineChild(BUYER_ENTRY, { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} ${KIT_LOADER_OPTION}` });
  buyer.send(init);
  return buyer;
}

/**
 * Opens the installed rejection world in a new private directory. `close(name, closer)` receives each closer as soon as its
 * object exists, in opening order: directory, node, install, seller, proxy, buyer. Resolves `{ app, directory, node, install,
 * listing, sellerClaim, route, startConfig, fixtureRecord, seller, ready, proxy, buyerIdentity, credit, sellerAuthority, paths,
 * buyer, startBuyer(name), signerWork, signerLoader, operator, approving(during) }`: the buyer child is started (its `open` command
 * opens its world); `startBuyer(name)` starts another buyer process over the same paths, phrase and seller authority, whose closer
 * goes to `close` under `name`; and `approving(during)` runs `during()` while the operator approves the seller's held writes
 * (approvingAsks). `beforeReply`, when given, goes to the node (startSharedInstalledPurchaseNode's). Both seller and buyer use
 * delegated sessions.
 */
export async function openRejectionWorld({ close, beforeReply }) {
  const app = preparedConsumer(), directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-disposition-')));
  chmodSync(directory, 0o700);
  close('directory', () => rmSync(directory, { recursive: true, force: true }));
  const node = await startSharedInstalledPurchaseNode({ directory, stateFile: join(directory, 'ledger.json'), genesisHash: APPROVED_CHAIN, beforeReply });
  close('node', () => node.close());
  const nodePort = Number(new URL(node.rpcUrl).port);
  const prepareLoader = cliFixtureLoader({ app, work: directory, allowedPorts: [nodePort], nodeCa: node.caFile });
  const install = await prepareInstalledSeller({ app, work: directory, fixtureNode: node, loader: prepareLoader, publicOrigin: PUBLIC_ORIGIN });
  close('install', () => install.close());
  const { dataDirectory, listing } = install, sellerClaim = listing.seller.identity.presentedBy;
  assert.match(sellerClaim, /^did:demos:agent:[0-9a-f]{64}$/, 'TEST-seller-claim');
  // The seller's delegated sessions key comes from the shipped command, and seller.json names only its path.
  const sessionKeyPath = join(dataDirectory, SELLER_SESSION_KEY_FILE);
  const sessionKey = await runInstalledBin({ app, work: directory, loader: prepareLoader, args: ['session-key', '--data-dir', dataDirectory] });
  assert.equal(sessionKey.status, 0, sessionKey.stderr);
  assert.equal(sessionKey.stdout, `session key: ${sessionKeyPath}\n`);
  const listenerPort = await freePort();
  await runSellerUserChild({ operation: 'writeSellerConfig', input: { dataDirectory, config: { ...install.config, listener: { ...install.config.listener, port: listenerPort },
    delegatedSessions: { encryptionKeyPath: sessionKeyPath } } }, env: prepareLoader.env, mode: 'same-user' });
  const startConfig = await rewriteSellerStartConfig({ dataDirectory, loader: prepareLoader, enrollmentAttestationKey: FIXTURE_ENROLLMENT_KEY, receiptFeeCeilings: WORLD_RECEIPT_FEE_CEILINGS });
  const fixtureRecord = makeFixtureDeploymentRecord({ rpcUrl: node.rpcUrl, now: Date.now(), directory: privateDirectory(directory, 'deployment-record') });
  const buyerIdentity = await generateWalletMnemonic().then(async (mnemonic) => {
    const { address, claim, privateKey } = await deriveWalletIdentity(mnemonic);
    privateKey.fill(0);
    return { mnemonic, address, claim };
  });
  preparePaidPurchase({ node, sellerClaim, buyerClaim: buyerIdentity.claim });
  const startWork = privateDirectory(directory, 'start');
  const startLoader = cliFixtureLoader({ app, work: startWork, allowedPorts: [nodePort], nodeCa: node.caFile, fixtureRecord });
  const seller = await startDispositionChild({ unitText: installedUnitText(app), app, work: startWork, dataDirectory, loader: startLoader,
    modulePreload: INSTALLED_SELLER_MODULE_PRELOAD });
  close('seller', () => seller.close());
  const route = { url: `http://${startConfig.config.listener.host}:${startConfig.config.listener.port}`, publicOrigin: startConfig.config.publicOrigin };
  const ready = await readyAnswer(route.url);
  const credit = await creditBuyer(node, listing, buyerIdentity.address);
  // The proxy forwards each request to the node's own path over HTTPS and passes its answer back unchanged.
  const nodeFetch = async (url, init) => {
    const { status, type, bytes } = await httpsExchange(new URL(new URL(url).pathname + new URL(url).search, node.rpcUrl), node.ca, init.body);
    return new Response(bytes, { status, headers: { 'content-type': type } });
  };
  const proxy = await startBuyerRpcProxy({ nodeFetch, key: readFileSync(node.keyFile), cert: readFileSync(node.certFile) });
  close('proxy', () => proxy.close());
  const buyerWork = privateDirectory(directory, 'buyer'), paths = { dbPath: join(buyerWork, 'purchases.sqlite'), journalPath: join(buyerWork, 'wallet.sqlite'),
    buyerEventsPath: join(buyerWork, 'events.bin') };
  const buyerLoader = cliFixtureLoader({ app, work: buyerWork, allowedPorts: [Number(new URL(proxy.endpoint).port), listenerPort], nodeCa: node.caFile });
  const signerWork = privateDirectory(directory, 'signer');
  const signerLoader = cliFixtureLoader({ app, work: signerWork, allowedPorts: [nodePort], nodeCa: node.caFile });
  const sellerAuthority = `TEST-RUN-installed-seller-${buyerIdentity.address.slice(2, 10)}`;
  const fixture = { listing, listingPin: listingPin(listing), sellerClaim, sellerPublicEndpoint: startConfig.config.publicOrigin, buyerClaim: buyerIdentity.claim };
  const init = { ...paths, buyerRpcEndpoint: proxy.endpoint, sellerAuthority, route, fixture, mnemonic: Buffer.from(buyerIdentity.mnemonic, 'utf8').toString('base64') };
  // A new buyer process over the same paths, buyer phrase and seller authority, registered for closing under `name`.
  const startBuyer = (name) => {
    const started = startDispositionBuyer({ work: buyerWork, loader: buyerLoader, init });
    close(name, async () => {
      started.send({ type: 'close' });
      const exit = await Promise.race([started.exited, new Promise((resolve) => { setTimeout(resolve, BUYER_CLOSE_TIMEOUT_MS, null); })]);
      if (exit === null) await started.kill();
    });
    return started;
  };
  const buyer = startBuyer('buyer');
  const operator = { app, work: startWork, loader: startLoader, dataDirectory };
  return { app, directory, node, install, listing, sellerClaim, route, startConfig, fixtureRecord, seller, ready, proxy, buyerIdentity, credit, sellerAuthority, paths, buyer,
    startBuyer, signerWork, signerLoader, operator, approving: (during) => approvingAsks(operator, during) };
}
