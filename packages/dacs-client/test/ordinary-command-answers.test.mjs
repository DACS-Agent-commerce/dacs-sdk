import assert from 'node:assert/strict';
import test from 'node:test';
import { answeredHandoffEntry, savedAnswer } from '../src/dacs/delegated-commands.mjs';

const ordinary = { terms: { protocol: {} } };
const checked = { terms: { protocol: { partyCheck: 'two-sided' } } };

test('saved refusals retain the ordinary reply and give two-sided callers a fixed message and payment hash', () => {
  const refusal = { status: 409, error: 'order closed', message: 'The order has closed.' };
  const entry = { refusal, bodyB64: Buffer.from(JSON.stringify({ body: { payload: { txHash: 'abc' } } })).toString('base64url') };
  assert.throws(() => savedAnswer(entry, ordinary), { code: refusal.error, message: refusal.message, details: { status: 409 } });
  assert.throws(() => savedAnswer(entry, checked), {
    code: 'seller_refusal_invalid', message: 'the seller refused this request: seller_refusal_invalid', details: { status: 409, txHash: 'abc' },
  });
});

test('only two-sided orders require the strict signed CREATE profile on receipt and replay', () => {
  const answer = { signedProjection: '{"amount":1,"amount":2}' };
  const bytes = Buffer.from(JSON.stringify({ result: { answer } }));
  const keep = order => answeredHandoffEntry({ route: '/payments' }, {}, bytes, 200, order);
  const entry = keep(ordinary);
  assert.deepEqual(savedAnswer(entry, ordinary).signedProjection, { amount: 2 });
  assert.throws(() => keep(checked), { code: 'seller_command_answer_invalid' });
  assert.throws(() => savedAnswer(entry, checked), { code: 'seller_command_answer_invalid' });
});

import { createSellerSessionCommandClient } from '../src/dacs/seller-session-command-client.mjs';

test('only a two-sided bootstrap opts in to waiting on an unsigned 429', async () => {
  const requestRecords = { start: () => ({ text: '{}', replay: { status: 429, headers: {}, body: Buffer.from('{}') } }) };
  const make = options => createSellerSessionCommandClient({
    seller: 'seller', endpoint: 'https://seller.example', connector: { send: assert.fail }, requestRecords,
    admission: { binding: {}, currentLocal: () => ({}) }, assertNotStopped() {}, now: () => 1, ...options,
  }).bootstrap({ body: {} });
  await assert.rejects(make({}), error => Boolean(error.code && error.code !== 'seller_start_waiting'));
  await assert.rejects(make({ waitOnBusy: true }), { code: 'seller_start_waiting' });
});
