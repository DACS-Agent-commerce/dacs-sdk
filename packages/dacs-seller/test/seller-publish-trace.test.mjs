// The publish trace's own members, over the client's scripted node, the real transaction-signature spy, the real approval
// doubles and the fixture seller key, with no host and no job: the ordered log of node reads, pay reads, marks, approvals,
// settlements and transaction signatures, and the pass-through seller signer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { ENDPOINT, artifactWrite, replayNode, sellerApproval, sellerWalletWorld, settlingApproval } from './helpers/seller-node-wallet-world.mjs';
import { mnemonicSigner } from './helpers/seller-wallet-session-world.mjs';
import { createPublishTrace } from './helpers/seller-publish-trace.mjs';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const EFFECT_EVENTS = Object.freeze(['approve', 'sign', 'settle', 'node:confirmTx', 'node:broadcastTx']);
const STATUS_HASH = `0x${'7'.repeat(64)}`;

// One nodeCall read sent straight to `node`, as the client's transport sends it.
const nodeRead = (node, message, data = {}) => node.fetch(ENDPOINT, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message, data }] }) });
const countOf = (events, name) => events.filter((event) => event === name).length;
const publicKeyOf = (claim) => createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(claim.slice('did:demos:agent:'.length), 'hex')]), format: 'der', type: 'spki' });

test('the publish trace logs the replay node\'s reads in order with the test\'s own marks, and logs nothing after the watch is released', async () => {
  const trace = createPublishTrace(), node = replayNode();
  const unwatch = trace.watchNode(node);
  trace.mark('a');
  await nodeRead(node, 'getAddressNonce');
  trace.mark('b');
  await nodeRead(node, 'getNetworkParameters');
  unwatch();
  await nodeRead(node, 'getAddressNonce');
  assert.deepEqual(trace.events(), ['mark:a', 'node:getAddressNonce', 'mark:b', 'node:getNetworkParameters']);
  assert.deepEqual(node.reads, ['getAddressNonce', 'getNetworkParameters', 'getAddressNonce'], 'the node itself kept recording');
});

test('the publish trace logs a read the pay predicate accepts as a pay read instead of a node read, and as a node read again once the predicate is released', async () => {
  const trace = createPublishTrace(), node = replayNode();
  trace.watchNode(node);
  const unregister = trace.payReads((row) => row.body?.params?.[0]?.message === 'getTransactionStatus');
  await nodeRead(node, 'getAddressNonce');
  await nodeRead(node, 'getTransactionStatus', { hash: STATUS_HASH });
  unregister();
  await nodeRead(node, 'getTransactionStatus', { hash: STATUS_HASH });
  assert.deepEqual(trace.events(), ['node:getAddressNonce', 'pay:getTransactionStatus', 'node:getTransactionStatus']);
});

test('the publish trace records a real seller CREATE\'s approvals, its transaction signature, its node execute stages and its settlements in order, and keeps the approval double\'s own answer and members', async (t) => {
  const trace = createPublishTrace();
  await trace.spySignatures(t.mock);
  const node = replayNode();
  trace.watchNode(node);
  const inner = settlingApproval();
  const world = await sellerWalletWorld(t, { node, options: { approve: trace.approval(inner) } });
  const { answer } = await artifactWrite(world);
  assert.equal(answer.success, true, JSON.stringify(answer));
  // Each wallet request settles when it ends: the message signature before the CREATE is signed, the CREATE after its broadcast.
  assert.deepEqual(trace.events().filter((event) => EFFECT_EVENTS.includes(event)),
    ['approve', 'settle', 'approve', 'sign', 'node:confirmTx', 'node:broadcastTx', 'settle']);
  assert.equal(inner.accepted.length, 2);
  assert.deepEqual(inner.settled.map(({ request }) => request), inner.accepted, 'the inner double settled the two requests it accepted');
  assert.equal(inner.settled[1].request.method, 'sendTransaction', 'the settlement after the broadcast is the CREATE\'s');
  assert.equal(world.approve.retained, inner.retained, 'the wrapper keeps the inner double\'s ledger');
  assert.equal(world.approve.confirm, inner.confirm, 'the wrapper keeps the inner double\'s confirmation');

  trace.mark('without-settle');
  const plain = trace.approval(sellerApproval());
  assert.equal(typeof plain.settle, 'undefined', 'a double without settle stays without settle');
  const plainWorld = await sellerWalletWorld(t, { options: { approve: plain } });
  assert.equal((await artifactWrite(plainWorld)).answer.success, true);
  const later = trace.events().slice(trace.events().indexOf('mark:without-settle'));
  assert.deepEqual({ settle: countOf(later, 'settle'), sign: countOf(later, 'sign') }, { settle: 0, sign: 1 }, later.join(' '));

  const refusal = Object.assign(new Error('TEST-approval-refused'), { code: 'TEST-approval-refused' });
  const refusing = trace.approval(async () => { throw refusal; });
  const approvals = countOf(trace.events(), 'approve');
  await assert.rejects(refusing({ method: 'TEST-request' }), (error) => error === refusal);
  assert.equal(countOf(trace.events(), 'approve'), approvals + 1, 'a refused approval is still logged');
});

test('a wrapped seller signer returns the signer\'s own signature and the signer\'s own error, and adds no transaction signature event', async () => {
  const trace = createPublishTrace(), signer = await mnemonicSigner();
  const bytes = Buffer.from('TEST-wrapped-signer-bytes');
  const signature = trace.wrapSigner(signer.sign)(bytes);
  assert.deepEqual(signature, signer.sign(bytes));
  assert.equal(verify(null, bytes, publicKeyOf(signer.claim), signature), true, 'the signature verifies under the seller claim\'s key');
  const refusal = new Error('TEST-sign-refused');
  assert.throws(() => trace.wrapSigner(() => { throw refusal; })(bytes), (error) => error === refusal);
  assert.equal(countOf(trace.events(), 'sign'), 0);
});

test('a read from an unrecognised caller logs an event entry of exactly its operation id and names the caller only through otherReadFiles', async () => {
  const trace = createPublishTrace();
  const port = trace.delegate({ authority: {}, connectionAuthority: async () => 'TEST-decision', artifactAnchor: {}, finalize: () => {}, close: () => {} });
  const since = trace.baseline();
  assert.equal(await port.connectionAuthority({}), 'TEST-decision');
  assert.deepEqual(trace.events(), ['other-read']);
  assert.deepEqual(trace.eventDetails(), [{ operationId: null }], 'the entry has no caller field');
  const files = trace.otherReadFiles({ since });
  assert.equal(files.length, 1);
  assert.ok(files[0].endsWith('/seller-publish-trace.test.mjs'), files[0]);
  assert.deepEqual(trace.otherReadFiles({ since: trace.baseline() }), [], 'a later window holds no earlier read');
});

// Regression coverage: the spy counts only compositions built after it, which is why the host world installs it first.
test('a signature spy installed after the world is built records no signature', async (t) => {
  const trace = createPublishTrace(), node = replayNode();
  const world = await sellerWalletWorld(t, { node, options: { approve: trace.approval(sellerApproval()) } });
  await trace.spySignatures(t.mock);
  assert.equal((await artifactWrite(world)).answer.success, true);
  assert.equal(countOf(node.reads, 'broadcastTx'), 1, 'the CREATE was sent once');
  assert.equal(countOf(trace.events(), 'sign'), 0);
});
