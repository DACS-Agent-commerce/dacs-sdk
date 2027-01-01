import assert from 'node:assert/strict';
import test from 'node:test';
import { ordinaryStarts } from './helpers/ordinary-start.mjs';

test('a saved TP-1 bootstrap needs no balance read, including replay, restart and the next order', async t => {
  const w = await ordinaryStarts(t);
  async function ask(body) {
    const answer = await w.ask(body);
    assert.equal(answer.status, 200);
    const { sessionNonce } = JSON.parse(answer.bodyBytes);
    assert.ok(sessionNonce);
    return sessionNonce;
  }
  const first = await w.begin(1);
  const nonce = await ask(first.bootstrap);
  assert.equal(await ask(first.bootstrap), nonce);
  await w.reopen();
  assert.equal(await ask(first.bootstrap), nonce);
  assert.notEqual(await ask((await w.begin(2)).bootstrap), nonce);
  assert.equal(w.reads(), 0);
});
