import { withTransaction } from '../src/dacs/transfer-record.mjs';
// What a purchase does with a node answer that names no owner, or that does not agree with itself about the block: nothing is
// paid, no transaction number is recorded as used, and the reported hash stays until a complete answer. The purchase service, its
// stores, approval, handoff and wallet journal are the real ones; the node, the seller, the listing and the clock are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { compositionWorld } = await import('./helpers/public-composition-world.mjs');

const [A, B] = ['a1', 'b2'].map((byte) => byte.repeat(32));
const OTHER = `0x${'d4'.repeat(32)}`, OTHER_CHAIN = 'e5'.repeat(32), BLOCK = 7;
const conflict = (error) => error?.code === 'hash_conflict';
const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, token: p.token, ...(txHash ? { txHash } : {}) });
const saved = (w, p) => w.coordinates.get(p.operationId);
const usedNumbers = (w) => JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => row.tx_hash);

async function handedOff(t, options) {
  const w = await retainedLaneWorld(t, standIns, options);
  return { w, p: await w.issue('TEST-payment') };
}

// The answer for `hash` as the purchase's payment, with members replaced; one that is undefined is left out, as in JSON.
function answers(w, p, hash, { observation, body, content } = {}) {
  const coords = saved(w, p);
  const answer = JSON.parse(JSON.stringify({
    observation: { status: 'included', txHash: hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: BLOCK, ...observation },
    body: { hash, status: 'confirmed', blockNumber: BLOCK, content: { ...transferContent(coords), ...content }, ...body },
  }));
  const seen = answer.observation;
  if (seen.status === 'included') {
    seen.execution = 'executed';
    seen.nonce = answer.body.content?.nonce ?? coords.expectedNonce;
  }
  // The chain reader answers `failed` only with a failed body, so a failed answer beside a confirmed body carries none.
  const bound = seen.status !== 'failed' || answer.body.status === 'failed';
  w.node.answer(hash, { observation: bound ? withTransaction(seen, answer.body) : seen, body: answer.body });
}
const NOT_A_TRANSFER = { status: 'invalid', reason: 'TEST not a transfer' };

// Nothing is paid or used, and `hash` is still the purchase's reported one.
function assertOpen(w, p, hash, status) {
  assert.equal(w.operation(p).status, status);
  assert.deepEqual([saved(w, p).reportedTxHash, saved(w, p).verifiedAt, saved(w, p).observation.slotConsumed], [hash, null, false]);
  assert.deepEqual(usedNumbers(w), []);
}
async function assertSettles(w, p, hash) {
  answers(w, p, hash);
  const { operation, verification } = await verify(w, p, hash);
  assert.deepEqual([operation.status, verification.outcome, saved(w, p).reportedTxHash], ['settled_verified', 'verified', hash]);
}

// A purchase row whose used number is stored without the block it was read in.
function storedWithoutBlock(w, p) {
  const { from, network, expectedNonce } = saved(w, p);
  assert.ok(w.coordinates.reportHash(p.operationId, A));
  w.coordinates.recordObservation(p.operationId, { txHash: A, slotConsumed: true, observation: { status: 'invalid', reason: 'transaction and status block numbers do not match' } }, false);
  w.coordinates.recordWalletNonceConsumption({ from, network, nonce: expectedNonce, txHash: A, operationId: p.operationId });
  w.ops.transition(p.operationId, 'payment_handoff', 'payment_uncertain', { data: {} });
}




for (const [signer, content] of [['the wallet', {}], ['another key of the account', { from: OTHER }]]) {
  const own = signer === 'the wallet';
  test(`a payment signed by ${signer} ${own ? 'settles' : 'stays held'} through the chain reader`, async (t) => {
    const { w, p } = await handedOff(t);
    const hash = own ? (await w.sendRecorded(p)).hash : A;
    w.node.set(p, { hash });
    Object.assign(w.native.transaction.content, content);
    const { operation, verification } = await verify(w, p, hash);
    // Group (b): an unrecorded transfer from another key stays held; exact saved bytes settle.
    assert.deepEqual([operation.status, verification.outcome, verification.slotBlockNumber],
      own ? ['settled_verified', 'verified', BLOCK] : ['payment_uncertain', 'mismatch_unproven', BLOCK]);
    assert.deepEqual(usedNumbers(w), own ? [hash] : []);
  });
}
