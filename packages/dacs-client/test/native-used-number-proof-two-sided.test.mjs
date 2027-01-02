// The two-sided twin of native-used-number-proof.test.mjs. The number belongs to a saved two-sided order here: whatever another transaction
// at that number shows, it never ends the payment. Only the payment's own blocks do. The real transport, durable journal and purchase
// store run against a scripted TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { bindPaymentLane, paymentLaneHeld } from '../src/wallet/payment-proof-lane.mjs';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { createOperationStore } from './helpers/composed-purchase-store.mjs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { NOW } from './helpers/native-create-world.mjs';
import { payOrder } from './helpers/pay-order.mjs';
import { savePaymentApproval } from './helpers/payment-approval.mjs';
import { checkpoint } from './helpers/payment-proof-world.mjs';
import { handoff } from './helpers/two-sided-order.mjs';
import { assertReleased, block, BLOCK, envelope, keepSentPayment, LAST_RUN, NUMBER, prove, PROVEN, REFERENCE, released, rowsOf, sentCreate, servedOrder, STRANGER, usedNumber } from './helpers/used-number-node.mjs';

// The two-sided order that handed out `tx`, with its own mark, admission, approval, coordinates and start point.
function saveOrder(t, tx) {
  const { content } = tx, accountId = 'local', at = new Date(NOW).toISOString(), expiresAt = new Date(NOW + 3600_000).toISOString();
  const db = openDatabase(':memory:', { twoSided: true });
  t.after(() => db.close());
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'TEST', accountId, at);
  const ops = createOperationStore({ db, handoffSecret: 'TEST-number-'.repeat(4), now: () => NOW }), coordinates = createCoordinateStore({ db, now: () => NOW });
  const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD, jobId = generateCanonicalJobId();
  const terms = { network: 'testnet', domain: { network: 'testnet', chainIdentity }, buyer: { wallet: content.from },
    seller: { payee: content.to, claim: 'did:demos:agent:' + content.to.slice(2) }, price: { amountOs: String(content.amount) }, protocol: { jobId, wireProfile: { chainIdentity, pinVersion } } };
  const state = { protocol: { stage: 'seller-committed' } };
  payOrder(db, accountId).seed(terms, state, NOW);
  const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', request: {}, idempotencyKey: 'TEST-number', status: 'approved', terms, termsHash: contentHash(terms), state, jobId, expiresAt });
  savePaymentApproval(db, operation, NOW);
  const number = { nonceFence: content.nonce - 1, expectedNonce: content.nonce };
  const { payloadHash } = coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from: content.from, ...number, target: content.to, amountOs: String(content.amount), payload: { content } });
  ops.transition(operation.id, 'approved', 'payment_handoff', handoff(operation, { ...number, payloadHash, proofStart: checkpoint(0) }));
  const saved = () => JSON.stringify([ops.get(accountId, operation.id), ops.history(operation.id), coordinates.get(operation.id)]);
  return { db, saved };
}

// The transfer of the order at the number, as a prior run left it, and a node that shows another transaction there.
async function orderedPayment(t) {
  const c = await boundedCreateWorld(t), { address } = c.world.wallet;
  const tx = signedTransaction({ ...nativePaymentContent({ from: address, to: STRANGER, amount: '2', nonce: NUMBER, timestamp: NOW }), reference_block: REFERENCE }, c.world.wallet.signHex);
  await keepSentPayment(c, tx);
  const order = saveOrder(t, tx);
  bindPaymentLane({}, c.world.capability, order.db);
  assert.equal(paymentLaneHeld(c.world.capability, address, NUMBER), true);
  return { c, tx, order, node: usedNumber(c, { named: true }) };
}

const storageWrite = (node, operation, to = node.content.to) => { Object.assign(node.content, { type: 'storageProgram', to, data: ['storageProgram', ...operation] }); };
const OTHERS = {
  'the other transaction is confirmed': () => {},
  'the other transaction is pending': (node) => { node.status = { state: 'pending' }; },
  'the other transaction is included with a failed body': (node) => { node.body.status = 'failed'; },
  'another sender': (node) => { Object.assign(node.content, { from: STRANGER, from_ed25519_address: STRANGER }); },
  'another signing key of the account': (node) => { node.content.from = STRANGER; },
  'no edits at all': (node) => { delete node.content.gcr_edits; node.content = servedOrder(node.content); },
  'a storage transaction': (node) => storageWrite(node, [{}]),
  'a block that is not confirmed': (node) => { node.block = { ...block(BLOCK, [node.hash]), status: 'derived' }; },
  'an account number below the payment': (node) => { node.number = NUMBER - 1; },
  'a pending payment': (node) => { node.ownStatus = envelope(200, { state: 'pending' }, ''); },
  'a payment whose blocks are all confirmed': (node) => { node.head = PROVEN; },
};

test('no other transaction at its number ends the payment of a two-sided order', async (t) => {
  const { c, tx, order } = await orderedPayment(t), before = await rowsOf(c, tx), saved = order.saved(), calls = { ...c.calls };
  for (const [name, change] of Object.entries(OTHERS)) {
    const node = usedNumber(c);
    change(node);
    await assert.rejects(prove(c, tx, node.hash), { code: 'readback_unverified', message: 'another transaction cannot resolve a payment' }, name);
    assert.deepEqual([await rowsOf(c, tx), order.saved(), node.requests], [before, saved, []], `${name}: nothing is read or changed`);
  }
  assert.deepEqual(c.calls, calls);
});

test('the payment of a two-sided order ends by its own blocks, and is not sent again', async (t) => {
  const { c, tx, order, node } = await orderedPayment(t), saved = order.saved(), calls = { ...c.calls };
  for (const head of [BLOCK + 2, LAST_RUN, PROVEN - 1]) {
    node.head = head;
    assert.equal((await c.world.readback(tx.hash)).disposition, 'pending', `block ${head}`);
  }
  const askedAbout = () => node.requests.filter((name) => ['status other', 'body other', 'number'].includes(name));
  assert.deepEqual(askedAbout(), []);
  node.head = PROVEN;
  assert.deepEqual(await c.world.readback(tx.hash), released(tx));
  assert.deepEqual(askedAbout(), ['number', 'status other', 'body other'], 'the last proof asks once who used the number');
  assert.deepEqual([order.saved(), c.calls], [saved, calls], 'the order itself is closed by the purchase service only');
});

test('a seller CREATE beside a two-sided order follows the ordinary rule', async (t) => {
  const c = await boundedCreateWorld(t), tx = await sentCreate(c), { address, signHex } = c.world.wallet;
  const payment = signedTransaction(nativePaymentContent({ from: address, to: STRANGER, amount: '2', nonce: NUMBER, timestamp: NOW }), signHex);
  const order = saveOrder(t, payment), saved = order.saved();
  bindPaymentLane({}, c.world.capability, order.db);
  await assertReleased(c, tx, usedNumber(c, { named: true }), 'a CREATE at the number of an order');
  assert.equal(order.saved(), saved);
});
