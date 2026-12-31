// Ordinary orders that are open when `phaseOneWire` is turned on. The switch is read once per process, so a first child opens the orders
// with the switch off and a second child reopens the same directories with the switch as asked. Each child runs the real standalone host.
//
// `ordersAcrossSwitch(t, { switchOn })` returns `{ jobs, before, after, log }`: the job ids, what each child printed and the second
// child's error output. Between the two children the saved profile of the `damaged` order is overwritten with unreadable text.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import DatabaseSync from 'better-sqlite3';

const CHILD_DEADLINE_MS = 300_000;
const NEW_JOB = '01J8N4YV7YVYQ4DB7M8T900001';

function turnSwitchOn() {
  const revision = new URL('../../../../dist/wire/revision.js', import.meta.url).href;
  registerHooks({ load: (url, context, next) => (url === revision
    ? { format: 'module', source: 'export const phaseOneWire = true;', shortCircuit: true } : next(url, context)) });
}

// What an order ended with: the answer, the CREATEs the node holds for its three artifacts, and whether it still holds a place.
const answerOf = ({ status, body }) => ({ status, body });
const stateOf = (w, p) => {
  const { sources, allocations } = w.snapshot(p);
  return { creates: sources.map((hashes) => hashes.length), allocation: allocations.map(({ state }) => state), attempt: w.wireState(p).state };
};

async function openOrders(w, spec) {
  const unpaid = await w.purchase(), paid = await w.purchase(), delivered = await w.purchase(), damaged = await w.purchase();
  const paidTx = paid.pay(), deliveredTx = delivered.pay();
  // The payment is recorded, then the wallet fails before it signs anything: paid, with nothing delivered.
  w.faults.walletSignature = 1;
  const cut = answerOf(await paid.send(paidTx));
  const done = answerOf(await delivered.send(deliveredTx));
  const orders = { unpaid, paid, delivered, damaged };
  writeFileSync(spec.retained, serialize(w.retain()));
  return { jobs: Object.fromEntries(Object.entries(orders).map(([name, p]) => [name, p.jobId])), txs: { paid: paidTx, delivered: deliveredTx }, cut, done,
    states: Object.fromEntries(Object.entries(orders).map(([name, p]) => [name, stateOf(w, p)])) };
}

async function finishOrders(w, spec) {
  const { jobs, txs } = spec.opened, orders = {};
  for (const [name, jobId] of Object.entries(jobs)) orders[name] = await w.purchase({ resume: jobId });
  const { unpaid, paid, delivered, damaged } = orders, answers = {}, unpaidTx = unpaid.pay();
  answers.delivered = answerOf(await delivered.send(txs.delivered));
  answers.paid = answerOf(await paid.send(txs.paid));
  answers.unpaid = answerOf(await unpaid.send(unpaidTx));
  const counted = { ...w.counts };
  // A damaged saved profile ends only its own order's requests.
  const refused = await damaged.post(await damaged.sign(txs.paid));
  const refusedSigned = { wallet: w.counts.walletSignatures - counted.walletSignatures, evidence: w.counts.evidenceSignatures - counted.evidenceSignatures };
  const states = Object.fromEntries(['unpaid', 'paid', 'delivered'].map((name) => [name, stateOf(w, orders[name])]));
  // The places are given back; the buyer can still read the answer of its ended order.
  w.advance(2 * 3_600_000);
  await w.restart();
  const replays = { delivered: answerOf(await delivered.send(txs.delivered)), unpaid: answerOf(await unpaid.send(unpaidTx)) };
  const db = new DatabaseSync(join(w.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  let keptProfile;
  try { keptProfile = db.prepare('SELECT count(*) AS n FROM kit_purchase_profiles WHERE job = ?').get(delivered.jobId).n; } finally { db.close(); }
  return { answers, states, replays, keptProfile, released: w.snapshot(delivered).releases, afterRelease: stateOf(w, delivered),
    refused: { status: refused.status, code: refused.body.error }, refusedSigned, newOrder: spec.switchOn ? await newOrdinaryOrder(w) : null };
}

// An ordinary request for an order the seller never saved, on each route that can start one.
async function newOrdinaryOrder(w) {
  const { hostBuyer } = await import('./host-context-client.mjs');
  const { ORDINARY_PROFILE, authorityReader } = await import('./wire-authority-fixture.mjs');
  const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
  const buyer = await hostBuyer(w.host(), w.listing, { jobId: NEW_JOB, buyer: w.buyerKey, seller: w.sellerKey, clock: w.clock, direct: true,
    orderProfile: ORDINARY_PROFILE, readAuthority: authorityReader({ ordinary: true }) });
  const before = { ...w.counts }, creates = w.node.applied.length;
  const answers = [await buyer.challenge(), await buyer.context(NEW_JOB, 'A'.repeat(43)),
    await buyer.send(DACS_SELLER_HTTP_PATHS.proposals, NEW_JOB, { transportIdentity: { jobId: NEW_JOB }, scope: {} })];
  return { answers: answers.map(({ status, body, signed }) => ({ status, code: body.error, signed })), signedMore: w.counts.responseSignatures - before.responseSignatures,
    walletMore: w.counts.walletSignatures - before.walletSignatures, createdMore: w.node.applied.length - creates };
}

async function runChild(specFile) {
  const spec = JSON.parse(readFileSync(specFile, 'utf8')), cleanups = [], t = { after: (cleanup) => cleanups.push(cleanup) };
  if (spec.switchOn) turnSwitchOn();
  const { nativePaymentWorld } = await import('./native-payment-wire-fixture.mjs');
  const { TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
  try {
    const opened = spec.opened ?? null;
    const w = await nativePaymentWorld(t, { directories: spec.directories, retained: opened && deserialize(readFileSync(spec.retained)),
      ordinaryOrders: new Set(opened === null ? [] : [...Object.values(opened.jobs), NEW_JOB]) });
    const result = opened === null ? await openOrders(w, spec) : await finishOrders(w, spec);
    writeFileSync(spec.result, JSON.stringify({ ...result, revision: TP1_PROFILE_REVISION }));
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await runChild(process.argv[2]); } catch (error) { console.error(error); process.exitCode = 1; }
  process.exit();
}

async function runToEnd(root, name, spec) {
  const specFile = join(root, `${name}.json`), result = join(root, `${name}-result.json`);
  writeFileSync(specFile, JSON.stringify({ ...spec, result }));
  const child = spawn(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), fileURLToPath(import.meta.url), specFile], { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  child.stderr.on('data', (chunk) => { log += chunk; });
  const deadline = setTimeout(() => child.kill('SIGKILL'), CHILD_DEADLINE_MS);
  try {
    const [code, signal] = await once(child, 'close');
    if (code !== 0) throw new Error(`the ${name} process failed (${code ?? signal}): ${log}`);
    return { log, ...JSON.parse(readFileSync(result, 'utf8')) };
  } finally { clearTimeout(deadline); child.kill('SIGKILL'); }
}

export async function ordersAcrossSwitch(t, { switchOn }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-open-order-switch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directories = { data: join(root, 'data'), wallet: join(root, 'wallet') }, retained = join(root, 'retained.bin');
  for (const directory of Object.values(directories)) mkdirSync(directory, { mode: 0o700 });
  const before = await runToEnd(root, 'before', { directories, retained, switchOn: false });
  const db = new DatabaseSync(join(directories.data, 'transport', 'transport.sqlite'));
  try { db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run('{', before.jobs.damaged); } finally { db.close(); }
  const { log, ...after } = await runToEnd(root, 'after', { directories, retained, switchOn, opened: { jobs: before.jobs, txs: before.txs } });
  return { jobs: before.jobs, before, after, log };
}
