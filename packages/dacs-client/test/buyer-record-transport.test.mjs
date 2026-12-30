import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { buyerWallet } from './helpers/buyer-record-stop.mjs';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';

test('the relay checks buyer CREATE fields itself at confirmation and broadcast', async t => {
  const w = await buyerWallet(t);
  const patches = {
    envelope: (_, op) => { op.metadata.envelopeHash = '0'.repeat(64); },
    amount: c => { c.amount = '1'; },
    recipient: c => { c.transaction_fee.rpc_address = c.from; },
    extra: c => { c.transaction_fee.additional_fee = '1'; },
    address: (c, op) => { c.to = op.storageAddress = deriveStorageAddress(c.from, op.programName, c.nonce + 1); },
    name: (c, op) => {
      op.programName += 'x';
      c.to = op.storageAddress = deriveStorageAddress(c.from, op.programName, c.nonce);
    },
  };
  const observations = {};
  const normal = w.node.intercept;
  w.node.intercept = async row => {
    const extra = row.body?.params[0]?.extra;
    if (['confirmTx', 'broadcastTx'].includes(extra)) {
      // The order and its paid view are still live. The unchanged body should
      // reach sender authentication. Each altered body must stop before it.
      const codes = observations[extra] = {};
      for (const [field, patch] of Object.entries({ unchanged: () => {}, ...patches })) {
        const body = structuredClone(row.body), { data } = body.params[0];
        const tx = extra === 'confirmTx' ? data : data.response.data.transaction;
        patch(tx.content, tx.content.data[1]);
        tx.hash = sha256Hex(JSON.stringify(tx.content));
        try { await w.session.transport.rpc(body, {}); }
        catch (error) { codes[field] = error.code; }
      }
    }
    return normal(row);
  };
  assert.equal((await w.buy()).status, 'native-read-visible');
  const expected = { unchanged: 'wallet_auth_required', ...Object.fromEntries(Object.keys(patches).map(name => [name, 'native_only'])) };
  assert.deepEqual(observations, { confirmTx: expected, broadcastTx: expected });
  assert.deepEqual([w.counts.inSign, w.node.confirms.length, w.node.broadcasts.length], [1, 1, 1]);
});
