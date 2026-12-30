// The passive read of a purchase's own Agreement CREATE: `verified` only for the exact signed CREATE this purchase claimed, executed and
// included; every doubt is `unavailable`, and nothing is signed, sent or saved. The purchase store and the wallet journal are real SQLite
// files. One run of the wallet leaves a copy of both files at each point where the process can stop (helpers/agreement-create-world.mjs),
// and the tests open those copies. Changed purchase rows are rolled back; changed journal rows replace what the journal reads back.
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { withTransaction } from '../src/dacs/transfer-record.mjs';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';
import { loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';
import { nodeTransactionAnswer, unprovedReferenceBlocks } from '../../../test/helpers/node-transaction-answer.mjs';

const { setPurchaseAdmission } = await loadAdmissionDouble();
const { createPurchaseService, verifyDealPassive, OperationError } = await import('../src/index.mjs');
const { bindHostStop } = await import('../src/host-stop.mjs');
const { createDemosSr2WalletBridge, createPathOf, readClaimedAgreementCreate } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');

const IDENTITY = 'f'.repeat(64), NONCE = 7, CLAIMED = 'protocol_wallet_anchor_claimed', LIMIT = 46_999_999_999n, GAS = 1_000_000_000n;
const BEFORE_INCLUSION = ['intent', 'claim', 'handoff', 'signed'], MAY_BE_SENT = ['confirm-started', 'lane-record', 'broadcast', 'accepted', 'agreement'];
const READS = ['getBlockByNumber', 'getNetworkInfo', 'getTransactionStatus', 'getTxByHash', 'searchStoragePrograms', 'storage-program'];
const ADMISSION = { binding: {}, currentLocal: () => ({}) };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const isPlan = (key) => key.startsWith('sr2/adapter/'), isSigned = (key) => key.startsWith('eb/') && key.endsWith('/signed');
const signedBytes = (record) => JSON.parse(Buffer.from(record.bytes, 'base64').toString('utf8'));
const quiet = () => new Promise((resolve) => setTimeout(resolve, 60));

const cleanups = [];
let world, opened;
after(() => { for (const clean of cleanups) clean(); });
beforeEach(() => setPurchaseAdmission('testnet-tp1'));

// One purchase whose CREATE went all the way, with an image of both files at every point.
async function run() {
  const w = agreementCreateWorld({ after: (clean) => cleanups.push(clean) }), id = w.purchase(), images = {};
  const keep = (point) => { images[point] = w.image(); };
  Object.assign(w, { id, images, at: keep });
  w.host.answer = () => { keep('intent'); return true; };
  w.onPut = (key, value) => { if (isPlan(key) && value.stage === 'handoff-issued') keep('claim'); };
  await w.submit(id);
  keep('agreement');
  assert.deepEqual(Object.keys(images), [...BEFORE_INCLUSION, ...MAY_BE_SENT]);
  Object.assign(w, { at: undefined, onPut: undefined, sent: w.node.created[0], bridgeFor: () => assert.fail('the read builds no wallet bridge') });
  return w;
}
// The world as a process that stopped at `point` left it, with the node, the chain and the journal as the run left them.
async function stoppedAt(point = 'agreement') {
  world ??= await run();
  if (opened !== point) { world.reopen(world.images[point]); opened = point; }
  world.rows = undefined;
  Object.assign(world.node, { created: [world.sent], hidden: false, status: 'confirmed', listed: true, before: undefined });
  return world;
}

const verified = (w, hash = w.sent.hash, operationId = w.id) => ({ status: 'verified', stage: 'anchor', operationId, evidence: { txHash: hash, nonce: NONCE, chainIdentity: IDENTITY } });
const unavailable = (w, operationId = w.id) => ({ status: 'unavailable', stage: 'anchor', operationId });

// Every saved row of both files, except the count the journal's lock moves on.
function savedRows(w) {
  const journal = new DatabaseSync(join(w.directory, 'journal.sqlite'), { readOnly: true });
  const dump = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(({ name }) => [name, db.prepare(`SELECT * FROM ${name}`).all().filter((row) => row.key !== 'fence')]);
  try { return JSON.stringify([dump(w.db), dump(journal)]); } finally { journal.close(); }
}
// Asks for the anchor. Every ask also proves that the read saved, signed and sent nothing and took only the source's read lock.
async function ask(w, { id = w.id, service = w.service, ...extra } = {}) {
  const effects = () => [w.wallet.requests, w.node.broadcasts, w.host.questions, w.sellerCalls], rows = savedRows(w), before = effects();
  w.locks.length = 0; w.node.calls.length = 0;
  const answer = await service.verifyDealPassive({ accountId: w.accountId, operationId: id, stage: 'anchor', ...extra });
  // An aborted read answers at once; its lock row goes when the read under it ends.
  for (let tries = 0; tries < 50 && w.journal.inspectLocks().some(({ key }) => key.startsWith('devnet/source-read/')); tries += 1) await quiet();
  assert.ok(savedRows(w) === rows, 'the read changed a saved row');
  assert.deepEqual(effects(), before, 'the read asked the wallet, the host or the seller');
  assert.deepEqual([w.node.calls.filter((name) => !READS.includes(name)), w.locks.filter((key) => !key.startsWith('devnet/source-read/'))], [[], []]);
  return answer;
}
// Asks over purchase rows as `change` leaves them, then puts them back.
async function over(w, change, options) {
  w.db.exec('BEGIN');
  try { change(); return await ask(w, options); } finally { w.db.exec('ROLLBACK'); }
}
function editRow(w, edit, id = w.id) {
  const saved = w.db.prepare('SELECT terms, state FROM operations WHERE id = ?').get(id), terms = JSON.parse(saved.terms), state = JSON.parse(saved.state);
  edit({ terms, protocol: state.protocol });
  w.db.prepare('UPDATE operations SET terms = ?, state = ? WHERE id = ?').run(JSON.stringify(terms), JSON.stringify(state), id);
}
const editClaim = (w, edit, id = w.id) => w.db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = ?').run(JSON.stringify(edit(w.events(id, CLAIMED)[0])), id, CLAIMED);
// Reads the journal back with each row `change(key, value)` answers for replaced by the rows it gives.
const journalAs = (w, change) => { w.rows = (rows) => rows.flatMap(([key, value]) => change(key, structuredClone(value)) ?? [[key, value]]); };
const planAs = (w, edit) => journalAs(w, (key, plan) => { if (isPlan(key)) { edit(plan); return [[key, plan]]; } return undefined; });
// The history row of the signed bytes `text`, in the form of the wallet's own `record`.
const historyRow = (record, text) => [`eb/${encodeURIComponent(record.lane)}/${sha(text)}/p1/signed`, { ...record, artifactHash: sha(text), bytes: Buffer.from(text).toString('base64') }];
// Another CREATE than the one sent: signed, in the wallet's history instead of it, and included by the node. Each record of the wallet's
// pass names the artifact, so the ones after the signed bytes follow it.
function signedInstead(w, options, plan = () => {}) {
  const other = w.signCreate(w.sent.content, options), text = JSON.stringify(other);
  journalAs(w, (key, value) => {
    if (isPlan(key)) { plan(value); return [[key, value]]; }
    if (isSigned(key)) return [historyRow(value, text)];
    return key.startsWith('eb/') ? [[key.replace(value.artifactHash, sha(text)), { ...value, artifactHash: sha(text) }]] : undefined;
  });
  w.node.created = [other];
  return other;
}
const later = (content) => { content.timestamp += 1; };




test('the payment stage requires the payment itself with or without a claimed anchor', async () => {
  const w = await stoppedAt();
  w.reopen(w.image()); opened = undefined;
  const paid = 'a'.repeat(64), taker = '9'.repeat(64), { chain } = w.options, calls = [], wallet = w.buyer.address, payee = w.seller.address, amountOs = '1000000000';
  w.coordinates.save({ operationId: w.id, kind: 'native-dem-transfer', network: 'testnet', from: wallet, nonceFence: 7, expectedNonce: 8, target: payee, amountOs, payload: {} });
  w.coordinates.reportHash(w.id, paid);
  const transfer = (hash, to) => ({ seen: { status: 'included', txHash: hash, payer: wallet, payee: to, amountOs, blockNumber: 9, sourceDisposition: 'included' },
    body: { hash, status: 'confirmed', blockNumber: 9, content: { type: 'native', from: wallet, from_ed25519_address: wallet, to, amount: amountOs, nonce: 8 } } });
  let chainHas = {};
  const reads = { networkIdentity: chain.networkIdentity, observePassiveTransfer: async (hash) => chainHas[hash]?.seen ?? { status: 'not-found' }, getTransaction: async (hash) => chainHas[hash]?.body ?? null,
    getAddressNonce: async () => 8, findTransferAtNonce: async () => (chainHas[taker] ? { status: 'found', hash: taker } : { status: 'not-found' }) };
  for (const [name, read] of Object.entries(reads)) chain[name] = (...args) => { calls.push(name); return read(...args); };
  const protocol = bindHostStop({ ...w.protocol, readClaimedCreate: () => assert.fail('the payment stage never reads the anchor') }, w.options.stopped);
  const service = createPurchaseService({ ...w.options, protocol, config: { ...w.options.config, nonceSlotProof: 'account' }, admission: ADMISSION });
  const answers = async () => {
    const seen = [];
    for (chainHas of [{ [paid]: transfer(paid, payee) }, { [taker]: transfer(taker, `0x${'6'.repeat(64)}`) }, {}]) {
      calls.length = 0;
      seen.push([await ask(w, { service, stage: 'payment' }), [...calls]]);
    }
    return seen;
  };
  const beside = await answers();
  assert.deepEqual(beside.map(([{ status }]) => status), ['verified', 'unavailable', 'unavailable']);
  assert.deepEqual(beside[1][0], { status: 'unavailable', stage: 'payment', operationId: w.id });
  assert.deepEqual([w.coordinates.get(w.id).reportedTxHash, w.coordinates.get(w.id).verifiedAt], [paid, null]);
  assert.deepEqual(beside[0], [{ status: 'verified', stage: 'payment', operationId: w.id, evidence: { txHash: paid, nonce: 8, chainIdentity: IDENTITY } }, ['networkIdentity', 'observePassiveTransfer', 'getTransaction']]);
  w.db.prepare('DELETE FROM operation_events WHERE operation_id = ? AND type = ?').run(w.id, CLAIMED);
  editRow(w, ({ protocol: saved }) => { for (const name of ['walletAnchor', 'walletAnchorClaimed', 'agreement']) delete saved[name]; });
  assert.deepEqual(await answers(), beside);
});
