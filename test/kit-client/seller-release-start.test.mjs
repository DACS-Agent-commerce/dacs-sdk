import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';

async function start(...args) {
  const child = fork(new URL('./seller-release-process.mjs', import.meta.url), args);
  let result;
  child.on('message', message => { result = message; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  return result;
}

for (const [part, code] of Object.entries({
  network: 'two_sided_release_missing',
  shardSize: 'two_sided_shard_size_missing',
  commitLock: 'two_sided_commit_lock_missing',
  widePoolFrom: 'two_sided_wide_pool_from_missing',
  startBlock: 'two_sided_start_block_missing',
  approvedPolicyDigest: 'two_sided_policy_digest_missing',
  finalResultFrom: 'two_sided_final_result_missing',
  recipes: 'two_sided_recipes_missing',
}))test('no opening, signature or send without ' + part, async () => {
  assert.deepEqual(await start(part), { code, part });
});

for (const [change, code, part, only] of [
  ['modes', 'two_sided_vet_modes_differ', 'vetMode', 'host'],
  ['modes', 'two_sided_vet_modes_differ', 'vetMode', 'listing'],
  ['otherRecipe', 'two_sided_recipes_invalid', 'recipes'],
  ['widePool', 'two_sided_refresh_blocks_missing', 'refreshBlocks'],
  ['widePoolOtherOrder', 'two_sided_refresh_blocks_missing', 'refreshBlocks'],
  ['widePoolComplete', 'two_sided_policy_value_differs', 'signing'],
  ['widePoolLater', 'two_sided_policy_value_differs', 'signing'],
  ['noPolicy', 'two_sided_policy_missing', 'policy'],
  ['otherDigest', 'two_sided_policy_digest_differs', 'approvedPolicyDigest'],
  ['notApproved', 'two_sided_policy_not_approved', 'approvedPolicyDigest'],
  ['otherFinalResult', 'two_sided_policy_value_differs', 'finalResultFrom'],
]) test('no opening, signature or send with the wrong state ' + change + (only ? ' ' + only : ''), async () => {
  const { sentence, ...refusal } = await start('complete', change, ...(only ? [only] : []));
  assert.deepEqual(refusal, { code, part });
  assert.match(sentence, /^The [^\n]+\.$/);
});

// The refusals without an approval record, or with an empty one, are the cases above.
test('with complete approved release data the real start succeeds', async () => {
  assert.deepEqual(await start('complete'), { started: true });
});
