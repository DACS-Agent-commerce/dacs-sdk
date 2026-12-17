import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scriptedNode } from './helpers/completed-purchase-node.mjs';

const sellerWrite = { hash: 'agreement-context', content: { from: 'seller', nonce: 1 } };
const buyerWrite = { hash: 'payment', content: { from_ed25519_address: 'buyer', from: 'key', nonce: 1 } };

async function rpc(node, method, call) {
  const response = await node.fetch('https://node.invalid', { body: JSON.stringify({ method, params: [call] }) });
  return (await response.json()).response;
}

test('a seller write advances only the seller nonce returned by RPC', async () => {
  const node = scriptedNode();
  const nonce = address => rpc(node, 'nodeCall', { message: 'getAddressNonce', data: { address } });
  node.receive(JSON.stringify(sellerWrite));
  assert.equal(await nonce('buyer'), 0);
  assert.equal(await nonce('seller'), 1);
  node.receive(JSON.stringify(buyerWrite));
  assert.equal(await nonce('buyer'), 1);
  assert.equal(await nonce('key'), 0);
  node.receive(JSON.stringify({ hash: 'agreement', content: { from: 'buyer', nonce: 2 } }));
  assert.equal(await nonce('buyer'), 2);
  assert.equal(await nonce('seller'), 1);
});

test('writers can share a nonce but neither can reuse or skip one', () => {
  const node = scriptedNode();
  for (const tx of [sellerWrite, buyerWrite]) {
    node.receive(JSON.stringify(tx));
    node.receive(JSON.stringify(tx));
    for (const nonce of [1, 3]) {
      const other = { hash: 'other', content: { ...tx.content, nonce } };
      assert.throws(() => node.receive(JSON.stringify(other)), assert.AssertionError);
    }
    assert.throws(() => node.receive(JSON.stringify({ ...tx, changed: true })), assert.AssertionError);
  }
  assert.equal(node.applied.size, 2);
  assert.notEqual(node.inclusion(sellerWrite.hash).blockNumber, node.inclusion(buyerWrite.hash).blockNumber);
});

test('a buyer broadcast advances only the buyer nonce once across refusal, lost acknowledgement and replay', async () => {
  const node = scriptedNode();
  const broadcast = () => rpc(node, 'transaction', { extra: 'broadcastTx', data: { response: { data: { transaction: buyerWrite } } } });
  node.receive(JSON.stringify(sellerWrite));
  node.mode = 'refuse';
  await broadcast();
  assert.equal(node.accountNonce('seller'), 1);
  assert.equal(node.accountNonce('buyer'), 0);
  node.mode = 'drop';
  await assert.rejects(broadcast(), /TEST-acknowledgement-lost/);
  assert.equal(node.accountNonce('seller'), 1);
  assert.equal(node.accountNonce('buyer'), 1);
  node.mode = 'accept';
  await broadcast();
  node.receive(JSON.stringify(sellerWrite));
  assert.equal(node.accountNonce('seller'), 1);
  assert.equal(node.accountNonce('buyer'), 1);
  assert.equal(node.applied.size, 2);
  node.close();
  assert.equal(node.accountNonce('buyer'), 0);
  assert.equal(node.accountNonce('seller'), 0);
});
