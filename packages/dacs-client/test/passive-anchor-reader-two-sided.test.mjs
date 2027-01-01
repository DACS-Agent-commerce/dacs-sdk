// The passive read of a purchase's own Agreement CREATE: `verified` only for the exact signed CREATE this purchase claimed, executed and
// included; every doubt is `unavailable`, and nothing is signed, sent or saved. The purchase store and the wallet journal are real SQLite
// files. One run of the wallet leaves a copy of both files at each point where the process can stop (helpers/agreement-create-world.mjs),
// and the tests open those copies. Changed purchase rows are rolled back; changed journal rows replace what the journal reads back.
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

import { contentHash } from '@kynesyslabs/dacs';
import { withTransaction } from '../src/dacs/transfer-record.mjs';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';
import { loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

const { setPurchaseAdmission } = await loadAdmissionDouble();
const { createPurchaseService } = await import('../src/index.mjs');
const { bindHostStop } = await import('../src/host-stop.mjs');

const IDENTITY = 'f'.repeat(64), CLAIMED = 'protocol_wallet_anchor_claimed';
const BEFORE_INCLUSION = ['intent', 'claim', 'handoff', 'signed'], MAY_BE_SENT = ['confirm-started', 'lane-record', 'broadcast', 'accepted', 'agreement'];
const READS = ['getBlockByNumber', 'getNetworkInfo', 'getTransactionStatus', 'getTxByHash', 'searchStoragePrograms', 'storage-program'];
const ADMISSION = { binding: {}, currentLocal: () => ({}) };

const isPlan = (key) => key.startsWith('sr2/adapter/');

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

function editRow(w, edit, id = w.id) {
  const saved = w.db.prepare('SELECT terms, state FROM operations WHERE id = ?').get(id), terms = JSON.parse(saved.terms), state = JSON.parse(saved.state);
  edit({ terms, protocol: state.protocol });
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), JSON.stringify(state), id);
}

// Reads the journal back with each row `change(key, value)` answers for replaced by the rows it gives.

// The history row of the signed bytes `text`, in the form of the wallet's own `record`.

// Another CREATE than the one sent: signed, in the wallet's history instead of it, and included by the node. Each record of the wallet's
// pass names the artifact, so the ones after the signed bytes follow it.

test('the payment stage requires the payment itself with or without a claimed anchor', async () => {
  const w = await stoppedAt();
  w.reopen(w.image()); opened = undefined;
  editRow(w, ({ terms }) => { terms.protocol.partyCheck = 'two-sided'; });
  const paid = 'a'.repeat(64), taker = '9'.repeat(64), { chain } = w.options, calls = [], wallet = w.buyer.address, payee = w.seller.address, amountOs = '1000000000';
  w.coordinates.save({ operationId: w.id, kind: 'native-dem-transfer', network: 'testnet', from: wallet, nonceFence: 7, expectedNonce: 8, target: payee, amountOs, payload: {} });
  w.coordinates.reportHash(w.id, paid);
  const transfer = (hash, to) => ({ seen: { status: 'included', execution: 'executed', nonce: 8, txHash: hash, payer: wallet, payee: to, amountOs, blockNumber: 9, sourceDisposition: 'included' },
    body: { hash, status: 'confirmed', blockNumber: 9, content: { type: 'native', from: wallet, from_ed25519_address: wallet, to, amount: amountOs, nonce: 8 } } });
  let chainHas = {};
  // The observer retains the body it read. The service corroborates it with a separate read.
  const observe = async hash => chainHas[hash]
    ? withTransaction({ ...chainHas[hash].seen }, await chain.getTransaction(hash))
    : { status: 'not-found' };
  const reads = { networkIdentity: chain.networkIdentity, observePassiveTransfer: observe, getTransaction: async (hash) => chainHas[hash]?.body ?? null,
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
  assert.deepEqual(beside[0], [{ status: 'verified', stage: 'payment', operationId: w.id, evidence: { txHash: paid, nonce: 8, chainIdentity: IDENTITY } }, ['networkIdentity', 'observePassiveTransfer', 'getTransaction', 'getTransaction']]);
  w.db.prepare('DELETE FROM operation_events WHERE operation_id = ? AND type = ?').run(w.id, CLAIMED);
  editRow(w, ({ protocol: saved }) => { for (const name of ['walletAnchor', 'walletAnchorClaimed', 'agreement']) delete saved[name]; });
  assert.deepEqual(await answers(), beside);
});
