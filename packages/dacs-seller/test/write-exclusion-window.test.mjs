// Seller CREATE readback covers the full execution window on a bounded build.
// On the qualified legacy build the watch has no last block. A retry of the
// same bytes still requires every numbered search to cover the full window.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRigRecovery } from '@kynesyslabs/dacs/rig';
import { buildProfile, TWO_BLOCK_BUILD } from '../../../test/rig/build-profile.mjs';
import { storageWriteAbsent } from '../src/devnet-demo/storage-write-recovery.mjs';
import { createWriteExclusionRule } from '../src/devnet-demo/write-exclusion.mjs';

const bounded = { referenceBlockRoom10: { activated: true } };
const R = 100, HASH = 'a'.repeat(64), OTHER = 'e'.repeat(64);
const unknown = (through) => ({ result: 404, response: { state: 'unknown', checkedThroughBlock: through }, extra: { reason: 'not_found' }, require_reply: false });

const missing = (through) => ({ result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: through }, require_reply: false });

// One check of the write against a node whose head is `head`: the answer, and the blocks it read.
async function check({ head, listedIn = null, accountHeight = head, searched = head, forks = bounded, signedReference = R }) {
  const blocks = [];
  const readRpc = async (_path, { params: [{ message, data }] }) => {
    if (message === 'getNetworkInfo') return { result: 200, response: { forks }, extra: null, require_reply: false };
    if (message === 'getTransactionStatus') return unknown(searched);
    blocks.push(data.blockNumber);
    const response = data.blockNumber > head ? null
      : { number: data.blockNumber, status: 'confirmed', content: { ordered_transactions: data.blockNumber === listedIn ? [OTHER, HASH] : [OTHER] } };
    return { result: 200, response, extra: null, require_reply: false };
  };
  const excluded = createWriteExclusionRule({ hash: HASH, nonce: 1, signedReference, readRpc, readAccountNonce: async () => ({ nonce: 0, blockHeight: accountHeight }) });
  return { reason: await excluded({ hash: HASH, referenceBlock: R }), blocks };
}

// The exclusion holds only at the last block of the window, with every block of the window read, and no read stops short of it.
async function excludesAfter(window) {
  const last = R + window;
  const { reason, blocks } = await check({ head: last });
  assert.match(reason ?? 'not excluded', new RegExp(`blocks ${R} to ${last} do not list it`));
  assert.deepEqual([...blocks].sort((a, b) => a - b), Array.from({ length: window + 1 }, (_, index) => R + index));
  assert.equal((await check({ head: last - 1 })).reason, null, 'one block short');
  for (let number = R; number <= last; number++) assert.equal((await check({ head: last, listedIn: number })).reason, null, `listed in block ${number}`);
  assert.equal((await check({ head: last, accountHeight: last - 1 })).reason, null, 'the account was read one block short');
  assert.equal((await check({ head: last, searched: last - 1 })).reason, null, 'the status search ended one block short');
  assert.equal(storageWriteAbsent(unknown(last), missing(last), R), true);
  assert.equal(storageWriteAbsent(unknown(last - 1), missing(last), R), false);
  assert.equal(storageWriteAbsent(unknown(last + 1), missing(last + 1), R), true);
  assert.equal((await check({ head: last + 1 })).reason, reason);
  assert.equal((await check({ head: last + 1, listedIn: last })).reason, null);
}

test('the legacy watch has no last block and a retry of the same bytes accepts a full search or an unnumbered miss', async (t) => {
  const run = await buildProfile(t, { commit: TWO_BLOCK_BUILD });
  await run(async () => {
    for (const head of [R + 1, R + 2, R + 10, R + 11, R + 12, Number.MAX_SAFE_INTEGER]) {
      assert.deepEqual(await check({ head }), { reason: null, blocks: [] });
      assert.equal(storageWriteAbsent(unknown(head), missing(head), R), head >= R + 11);
    }
    assert.equal(storageWriteAbsent({ result: 200, response: { state: 'unknown' }, extra: null },
      { result: 400, response: 'error', extra: null, require_reply: false }, R), true);
  });
});

test('under a signed record of any other build a CREATE is excluded only after block R+11', async (t) => {
  const run = await buildProfile(t);
  await run(() => excludesAfter(11));
});

test('without a signed record a CREATE is excluded only after block R+11', () => excludesAfter(11));

test('the watch waits for a single reported reference block rule', async () => {
  for (const forks of [null, {}, { referenceBlockRoom10: { activated: 'true' } }, { ...bounded, referenceBlockRoom20: {} }]) {
    assert.equal((await check({ head: R + 12, forks })).reason, null);
  }
  const forks = { referenceBlockRoom10: { activated: false } };
  assert.match((await check({ head: R + 11, forks })).reason, /do not list it/);
});

test('a changed or read-only record still needs a reported reference block rule', async (t) => {
  const checkRule = async () => {
    assert.equal((await check({ head: R + 11, forks: {} })).reason, null);
    assert.match((await check({ head: R + 11 })).reason, /do not list it/);
  };
  const changed = await buildProfile(t, { commit: TWO_BLOCK_BUILD, dirty: true });
  await changed(checkRule);
  const known = await buildProfile(t, { commit: TWO_BLOCK_BUILD });
  await known(checkRule, withRigRecovery);
});

test('the watch reads from the signed block through 11 past the higher reference', async () => {
  for (const signedReference of [R - 3, R + 3]) {
    const head = Math.max(signedReference, R) + 11;
    const { reason, blocks } = await check({ head, signedReference });
    assert.match(reason, new RegExp(`blocks ${signedReference} to ${head} do not list it`));
    assert.deepEqual(blocks, Array.from({ length: head - signedReference + 1 }, (_, i) => head - i));
    assert.equal((await check({ head: head - 1, signedReference })).reason, null);
    assert.equal((await check({ head, signedReference, listedIn: signedReference })).reason, null);
    assert.equal(storageWriteAbsent(unknown(head - 1), missing(head), R, signedReference), false);
    assert.equal(storageWriteAbsent(unknown(head), missing(head), R, signedReference), true);
  }
  for (const signedReference of [null, -1, '100', Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(await check({ head: R + 11, signedReference }), { reason: null, blocks: [] });
  }
});

test('the watch leaves disjoint reference windows to the full proof', async () => {
  const head = R + 11;
  assert.deepEqual(await check({ head, signedReference: R - 12 }), { reason: null, blocks: [head] });
});

test('a reference block too high for the window is never excluded', async () => {
  const excluded = createWriteExclusionRule({ hash: HASH, nonce: 1, signedReference: R, readRpc: async () => assert.fail('no read'), readAccountNonce: async () => assert.fail('no read') });
  assert.equal(await excluded({ hash: HASH, referenceBlock: Number.MAX_SAFE_INTEGER - 5 }), null);
});

test('the exclusion reason separates the block list from the account nonce', async () => {
  const { reason } = await check({ head: R + 11 });
  assert.match(reason, /do not list it, the account nonce 0 has not reached its nonce 1/);
});
