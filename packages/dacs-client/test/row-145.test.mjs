import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import test from 'node:test';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';

register('./helpers/row-145-loader.mjs', import.meta.url);
const { finalizedWorld } = await import('./helpers/finalized-node-world.mjs');
const { agreementConfiguration, agreementInput, LISTED_CLOSING_BUILD, LISTED_FORKS, listedBuild, readableNode, reply, SECOND_JOB } = await import('./helpers/agreement-bridge-world.mjs');
const { loadNodeDemos } = await import('../src/wallet/node-demos-loading.mjs');
const { createPurchaseWalletBridge } = await import('../src/purchase/wallet-bridge.mjs');
const { agreementRequestHash, retireUnsentAgreementCreate } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { keyCallLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('../src/wallet/storage-write-fate.mjs');

function purchase(w, requests) {
  return createPurchaseWalletBridge({ walletFactory: () => ({
    ...agreementConfiguration(w),
    requestWallet(options) {
      const wallet = w.session.walletFactory(options);
      return { ...wallet, request: (...args) => { requests.push(args[0]); return wallet.request(...args); } };
    },
  }) });
}

// Only the missing transaction has the two checked-through answers. The next
// Agreement is visible through the ordinary node and storage readers.
function checkedThrough(node, hash) {
  const prior = node.intercept;
  node.intercept = row => {
    const call = row.body?.params[0];
    if (call?.data?.hash === hash) {
      const checkedThroughBlock = node.head;
      if (call.message === 'getTransactionStatus') return reply({ result: 404, response: { state: 'unknown', checkedThroughBlock }, require_reply: false, extra: { reason: 'not_found' } });
      if (call.message === 'getTxByHash') return reply({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock } });
    }
    return prior(row);
  };
}

test('buyer can reuse the wallet after a post-sign payload mismatch only once the called CREATE is proved absent', async t => {
  let w = await finalizedWorld(t);
  await w.build();
  const { node } = w;
  Object.assign(node, listedBuild);
  readableNode(node, w.session.transport.pins.chainIdentity);
  const first = await agreementInput(w), next = await agreementInput(w, SECOND_JOB);
  const purchases = w.path + '.agreements';
  writeFileSync(purchases, JSON.stringify([first, next]));

  // Count transaction signatures separately from Agreement setup and RPC authentication.
  // Change only the returned copy, after the real SDK has signed the approved CREATE.
  const { Demos } = await loadNodeDemos();
  const sign = Demos.prototype.sign, signatures = [], requests = [];
  t.mock.method(Demos.prototype, 'sign', async function (...args) {
    const signed = await Reflect.apply(sign, this, args);
    signatures.push(signed.hash);
    if (signatures.length === 1) return { ...signed, content: { ...signed.content, amount: 0 } };
    return signed;
  });
  const counts = () => [requests.length, signatures.length, node.confirms.length, node.broadcasts.length];
  const held = [1, 1, 0, 0], sent = [2, 2, 1, 1];
  const bridge = purchase(w, requests);
  const refused = await bridge.anchor(first);
  assert.deepEqual([refused.status, refused.code, counts()], ['rejected', 'payload_mismatch', held]);
  const planKey = 'sr2/adapter/' + refused.plan.planId;
  const plan = await w.journal.get(planKey);
  const key = walletLaneKey(keyCallLane({ ...w.session.transport.pins, address: plan.owner, nativeAddress: plan.nativeAddress }));
  const call = await w.journal.get(key);
  assert.deepEqual([plan.stage, call.stage, call.hash, call.nonce], ['handoff-issued', 'key-called', signatures[0], plan.nonce]);
  assert.equal(call.requestHash, agreementRequestHash(requests[0].params[0]));
  assert.equal(sha256Hex(call.contentJson), call.hash);
  assert.equal(JSON.parse(call.contentJson).reference_block, call.referenceBlock);
  assert.ok(Number.isSafeInteger(call.referenceBlock));
  const pending = async () => {
    assert.deepEqual(await w.journal.get(planKey), plan);
    assert.deepEqual(counts(), held);
  };
  const retry = async (buyer, input) => {
    const answer = await buyer.anchor(input);
    assert.equal(answer.code, 'authorization-required');
    assert.deepEqual(await w.journal.get(key), call);
    await pending();
  };
  await retry(bridge, first);
  w = await w.restart();
  const [original, second] = JSON.parse(readFileSync(purchases, 'utf8'));
  await retry(purchase(w, requests), original);
  await assert.rejects(purchase(w, requests).anchor(second), { code: 'wallet-fenced' });
  await pending();

  // Supply the ended purchase's identity from the saved Agreement, independently
  // of the journal. An unsigned refusal would be wrong after the key was used.
  const proof = { writer: original.writer, logicalAddress: original.logicalAddress, agreementHash: contentHash(original.artifact) };
  const retire = fn => fn(agreementConfiguration(w), proof, () => assert.fail('the key was called'));
  node.head = call.referenceBlock + EXECUTION_WINDOW_BLOCKS;
  await assert.rejects(retire(retireUnsentAgreementCreate), { code: 'agreement_handoff_issued', message: /closing block is saved/ });
  const closing = { build: LISTED_CLOSING_BUILD, block: { number: node.head, hash: node.blockHash(node.head) } };
  assert.deepEqual(await w.journal.get(key), { ...call, closing });
  await pending();

  w = await w.restart();
  assert.deepEqual(await w.journal.get(key), { ...call, closing });
  await assert.rejects(purchase(w, requests).anchor(second), { code: 'wallet-fenced' });
  await pending();
  node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  checkedThrough(node, call.hash);
  const control = await import('../src/dacs/demos-sr2-wallet-bridge.mjs?row-145-without-key-proof');
  await assert.rejects(retire(control.retireUnsentAgreementCreate), { code: 'agreement_handoff_issued' });
  assert.deepEqual(await w.journal.get(key), { ...call, closing });
  await pending();

  assert.deepEqual(await retire(retireUnsentAgreementCreate), { retired: true });
  const absent = { numberUsedBy: null, sameLogicalAddress: false };
  const ended = { ...plan, stage: 'never-included', retirement: { reason: 'key-call-ended', proof: absent } };
  assert.deepEqual(await w.journal.get(key), { ...call, closing: { ...closing, proof: absent, forks: LISTED_FORKS } });
  assert.deepEqual(await w.journal.get(planKey), ended);
  assert.deepEqual(await retire(retireUnsentAgreementCreate), { retired: true });
  assert.deepEqual(counts(), held);

  w = await w.restart();
  assert.deepEqual(await w.journal.get(planKey), ended);
  const inclusionHeight = node.head;
  node.blockOf = () => inclusionHeight;
  const buyer = purchase(w, requests);
  const result = await buyer.anchor(second);
  assert.equal(result.status, 'native-read-visible', result.code);
  assert.deepEqual(counts(), sent);
  assert.equal(result.plan.logicalAddress, second.logicalAddress);
  assert.equal(result.plan.nonce, plan.nonce);
  assert.notEqual(signatures[1], call.hash);
  assert.equal(node.broadcasts[0].content.to, result.plan.nativeAddress);
  assert.deepEqual([node.confirms[0].hash, node.broadcasts[0].hash], [signatures[1], signatures[1]]);
  assert.equal((await buyer.anchor(second)).status, 'native-read-visible');
  assert.deepEqual(counts(), sent);
  assert.deepEqual(await w.journal.get(planKey), ended);
});
