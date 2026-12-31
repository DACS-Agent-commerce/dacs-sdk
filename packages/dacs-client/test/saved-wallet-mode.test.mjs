import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { contentHash } from '@kynesyslabs/dacs';
import { checkpoint } from './helpers/payment-proof-world.mjs';
import { savePaymentApproval } from './helpers/payment-approval.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { openDatabase, createOperationStore } from './helpers/composed-purchase-store.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { bindPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';
import { createHash } from 'node:crypto';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { nativeWorld, PINS } from './helpers/native-effect-world.mjs';

async function payment(t) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  const journal = w.faultyJournal((key, row) => {
    if (row?.stage === 'broadcast-started') w.stopped = true;
    return false;
  });
  w.open({}, { journal });
  const { leaseId } = await w.lease(), tx = w.signedTransfer(1), answer = await w.confirm(tx);
  await w.prepareBroadcast(leaseId, tx.hash);
  await assert.rejects(w.broadcast(answer), { code: 'writes_stopped' });
  assert.equal(w.node.broadcasts.length, 0);
  const grants = createReopenGrants();
  await w.restart({}, { reopenGrants: { consume: grants.consume } });
  w.stopped = false;
  const { operationId, lane } = (await w.records(tx))[0];
  const retry = () => w.transport().reopenWithheldBroadcast({ capability: grants.register({ operationId, lane, hash: tx.hash }), signRpc: w.signRpc });
  const db = bindSavedPayment(t, w, tx);
  return { w, db, tx, retry };
}

function bindSavedPayment(t, w, tx) {
  const db = openDatabase(join(w.journal().path, '..', 'purchases.sqlite'), { twoSided: true });
  t.after(() => db.close());
  const now = () => tx.content.timestamp, { from, to, amount } = tx.content;
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('local', 'local', 'local', new Date(now()).toISOString());
  const terms = { network: 'testnet', buyer: { wallet: from }, seller: { payee: to },
    price: { amountOs: String(amount) }, protocol: { partyCheck: 'two-sided' } };
  const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'TEST-two-sided',
    status: 'approved', terms, termsHash: contentHash(terms), expiresAt: new Date(now() + 600_000).toISOString() });
  savePaymentApproval(db, operation, now());
  const { payloadHash } = createCoordinateStore({ db, now }).save({ operationId: operation.id, kind: 'dem-transfer', network: terms.network, from,
    nonceFence: 0, expectedNonce: 1, target: to, amountOs: String(amount), payload: { content: tx.content } });
  ops.transition(operation.id, 'approved', 'payment_handoff', { data: {
    expectedNonce: 1, nonceFence: 0, payloadHash, proofStart: checkpoint(100),
  } });
  bindPaymentLane({}, w.transport(), db);
  return db;
}

test('the saved two-sided row must remain open until the grant, including after a restart', async t => {
  const { w, db, retry } = await payment(t);
  const confirms = w.node.confirms;
  w.fence.onAcquire = () => db.exec("UPDATE operations SET status = 'cancelled'");
  await assert.rejects(retry, { code: 'outcome_unknown' });
  await assert.rejects(retry, { code: 'outcome_unknown' });
  assert.equal(w.node.confirms, confirms);
  assert.deepEqual(w.node.broadcasts, []);
});

test('a damaged two-sided purchase refuses until the saved record is restored, then sends once', async t => {
  const { w, db, tx, retry } = await payment(t);
  for (const damage of [
    "UPDATE operations SET terms = '{'",
    "UPDATE operations SET terms = json_set(terms, '$.protocol.partyCheck', 'unknown')",
    "UPDATE operations SET terms = json_remove(terms, '$.protocol.partyCheck')",
    "UPDATE operations SET terms = json_remove(terms, '$.protocol')",
    "UPDATE write_coordinates SET payload = '{}'",
    'UPDATE write_coordinates SET expected_nonce = 2',
  ]) {
    db.exec('SAVEPOINT original');
    db.exec(damage);
    await assert.rejects(retry, { code: 'outcome_unknown' }, damage);
    assert.deepEqual(w.node.broadcasts, []);
    db.exec('ROLLBACK TO original; RELEASE original');
  }
  await retry();
  await assert.rejects(retry, { code: 'outcome_unknown' });
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});

test('only the saved two-sided payment stays held until the interrupted pass is proved withheld', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open();
  const tx = w.signedTransfer(1), bytes = Buffer.from(JSON.stringify(tx)), payload = { content: tx.content };
  const operation = { operationId: 'TEST-saved', lane: nativeWalletLaneKey(PINS, w.address),
    kind: 'native', paidWrite: true, debitOs: '3000000000', pinVersion: w.bound.binding.profile.pinVersion };
  await w.boundary.signPass(operation, async () => bytes);
  const started = { ...operation, passId: 'one', artifactHash: createHash('sha256').update(bytes).digest('hex') };
  await w.history.append({ ...started, state: 'dispatch-started' });
  await w.restart({});
  bindSavedPayment(t, w, tx);
  const transfer = { nonce: 1, to: tx.content.to, amountOs: String(tx.content.amount), payloadDigest: await nativePayloadDigest(tx.content) };
  const named = async () => w.transport().binding({ phase: 'signature', address: w.address, binding: await w.bind(), transfer });
  let calls = 0;
  const cancel = () => w.transport().cancelNativeTransfer({ address: w.address, operationId: 'TEST-saved', payload,
    unissued: async () => { calls++; return true; } });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(named, { code: 'outcome_unknown' });
    assert.deepEqual(await cancel(), { cancelled: false, claimed: 'dispatch-started' });
  }
  assert.equal(calls, 0);
  const other = w.signedTransfer(1, '3100000000');
  assert.equal(await w.transport().nativeTransferClaimed(w.address, { content: other.content }), null);
  await createEffectHistory({ journal: w.journal() }).append({ ...started, state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const granted = await named();
  await w.release(granted.leaseId);
  assert.deepEqual(await cancel(), { cancelled: true, claimed: null });
  assert.equal(calls, 1);
  assert.equal(w.node.confirms, 0);
  assert.deepEqual(w.node.broadcasts, []);
});

for (const gate of ['confirmTx', 'broadcastTx']) test('saved two-sided ' + gate + ' rechecks a start that appeared after lease grant', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open();
  const tx = w.signedTransfer(1);
  const prior = w.signedTransfer(1, '2500000000', hash => hash, { ...tx.content.transaction_fee, rpc_fee: '0' });
  assert.notEqual(prior.hash, tx.hash);
  const bytes = Buffer.from(JSON.stringify(prior));
  const operation = { operationId: 'TEST-before-' + gate, lane: nativeWalletLaneKey(PINS, w.address),
    kind: 'native', paidWrite: true, debitOs: '1000000000', pinVersion: w.bound.binding.profile.pinVersion };
  await w.boundary.signPass(operation, async () => bytes);
  const started = { ...operation, passId: 'other', artifactHash: createHash('sha256').update(bytes).digest('hex') };
  const db = bindSavedPayment(t, w, tx);
  const transfer = { nonce: 1, to: tx.content.to, amountOs: String(tx.content.amount), payloadDigest: await nativePayloadDigest(tx.content) };
  const named = async () => w.transport().binding({ phase: 'signature', address: w.address, binding: await w.bind(), transfer });
  const granted = await named();
  const confirmation = gate === 'broadcastTx' ? await w.confirm(tx) : null;
  await w.history.append({ ...started, state: 'dispatch-started' });
  if (confirmation) await w.prepareBroadcast(granted.leaseId, tx.hash);
  await assert.rejects(confirmation ? w.broadcast(confirmation) : w.confirm(tx), { code: 'outcome_unknown' });
  assert.equal(w.node.confirms, confirmation ? 1 : 0);
  assert.deepEqual(w.node.broadcasts, []);
  await w.release(granted.leaseId);
  await w.restart({});
  bindPaymentLane({}, w.transport(), db);
  await assert.rejects(named, { code: 'outcome_unknown' });
  await w.history.append({ ...started, state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const next = await named();
  assert.ok(next.leaseId);
  await w.release(next.leaseId);
  assert.deepEqual(w.node.broadcasts, []);
});
