import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { issuanceWorld } from './helpers/purchase-issuance-world.mjs';

const guide = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

async function shared(t) {
  const first = await issuanceWorld(t);
  const next = await issuanceWorld(t, { shared: first, jobId: '01M5YKPJG0248H248H248H248J' });
  assert.deepEqual(await next.read(), next.proof);
  return { first, next, call: first.rows.get(first.callKey) };
}

test('the upgrade note covers a different wallet with an unfinished retirement', async t => {
  const { next, call } = await shared(t);
  call.closing = {};
  assert.equal(await next.read(), null);
  assert.equal(await next.pay(), null);
  assert.match(guide, /unfinished retirement.*another buyer/);
});

test('the upgrade note covers a legacy call with no recoverable content', async t => {
  const { first, next, call } = await shared(t);
  first.rows.delete(first.intentKey);
  delete call.contentJson;
  assert.equal(await next.read(), null);
  assert.equal(await next.pay(), null);
  assert.match(guide, /without .contentJson. can also block other buyers/);
});

test('the checked history guide identifies the take as a read even after retirement', () => {
  assert.match(guide, /readTakenAgreement\(expected\).*already retired.*no permission/);
});

test('the guide distinguishes elapsed time from a purchase saved as expired', async t => {
  const w = await issuanceWorld(t);
  w.now = Date.parse(w.operation.expiresAt) + 1;
  assert.deepEqual(await w.read(), w.proof);
  w.operation.status = 'expired';
  assert.equal(await w.read(), null);
  assert.equal(await w.pay(), null);
  assert.match(guide, /saved as .expired. returns .null. on both reads/);
});
