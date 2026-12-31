import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { createKeyRows } from '../src/wallet/create-key-row.mjs';
import { keyCallLane } from '../src/wallet/wallet-lane.mjs';

function fixture() {
  const pins = { network: 'test', chainIdentity: 'chain' };
  const content = { from: 'payer', to: 'program', nonce: 2, reference_block: 1 };
  const key = to => keyCallLane({ ...pins, address: content.from, nativeAddress: to });
  const row = { stage: 'request-taken', requestId: 'id', requestHash: 'a'.repeat(64), nonce: 2 };
  const rows = new Map([[key(content.to), row]]);
  const lock = async (_, work) => work();
  const store = { get: async k => rows.get(k), put: async (k, r) => rows.set(k, r),
    entries: async () => [...rows], withWalletLock: lock };
  const record = { row, rowStore: store, transportStore: store, journals: { stores: [store], withLock: lock } };
  const calls = createKeyRows({ pins }, code => new Error(code), value => canonicalize(value ?? null));
  return { rows, key, content, record, store, calls };
}

test('a different CREATE took the number before the key mark, so only this uncalled request can close', async () => {
  const { rows, key, content, record, store, calls } = fixture();
  const other = { stage: 'key-called', nonce: 2, hash: 'b'.repeat(64) };
  rows.set(key('other'), other);
  await assert.rejects(calls.saveKeyCall(record, store, content), /create_number_held/);
  await calls.closeUnread(record, store, content);
  assert.deepEqual(rows.get(key(content.to)), { stage: 'key-closed', requestHash: record.row.requestHash });
  assert.equal(rows.get(key('other')), other);
});

test('a failed attempt to write key-called is still held', async () => {
  const { rows, key, content, record, store, calls } = fixture();
  store.put = async () => { throw new Error('save failed'); };
  await assert.rejects(calls.saveKeyCall(record, store, content), /save failed/);
  await calls.closeUnread(record, store, content);
  assert.equal(rows.get(key(content.to)), record.row);
});
