import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scriptedNode } from './helpers/completed-purchase-node.mjs';

const sellerWrite = { hash: 'agreement-context', content: { from: 'seller', nonce: 1 } };
const buyerWrite = { hash: 'payment', content: { from_ed25519_address: 'buyer', nonce: 2 } };

async function rpc(node, method, call) {
  const response = await node.fetch('https://node.invalid', { body: JSON.stringify({ method, params: [call] }) });
  return (await response.json()).response;
}

test('a seller write advances the nonce returned to the buyer by RPC', async () => {
  const node = scriptedNode();
  node.receive(JSON.stringify(sellerWrite));
  assert.equal(await rpc(node, 'nodeCall', { message: 'getAddressNonce', data: { address: 'buyer' } }), 1);
});

test('a second writer cannot occupy the same nonce with another transaction', () => {
  const node = scriptedNode();
  node.receive(JSON.stringify(sellerWrite));
  assert.throws(() => node.receive(JSON.stringify({ hash: 'agreement', content: { from: 'buyer', nonce: 1 } })), assert.AssertionError);
  assert.equal(node.applied.size, 1);
});

test('a buyer broadcast advances the seller nonce once across refusal, lost acknowledgement and replay', async () => {
  const node = scriptedNode();
  const broadcast = () => rpc(node, 'transaction', { extra: 'broadcastTx', data: { response: { data: { transaction: buyerWrite } } } });
  node.receive(JSON.stringify(sellerWrite));
  node.mode = 'refuse';
  await broadcast();
  assert.equal(node.accountNonce('seller'), 1);
  node.mode = 'drop';
  await assert.rejects(broadcast(), /TEST-acknowledgement-lost/);
  assert.equal(node.accountNonce('seller'), 2);
  node.mode = 'accept';
  await broadcast();
  node.receive(JSON.stringify(sellerWrite));
  assert.equal(node.accountNonce('buyer'), 2);
  assert.equal(node.applied.size, 2);
  node.close();
  assert.equal(node.accountNonce('buyer'), 0);
});
