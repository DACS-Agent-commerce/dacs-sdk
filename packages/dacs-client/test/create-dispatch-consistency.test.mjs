import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createDispatch } from '../src/devnet-demo/issued-create-history.mjs';

const signed = { content: { from: 'wallet', nonce: 3 }, hash: 'a'.repeat(64) };
const text = JSON.stringify(signed), artifactHash = sha256Hex(text);
const pass = (passId, operationId, ...states) => ['signed', ...states].map(state => ({
  operationId, artifactHash, passId, state,
  ...(state === 'signed' && { bytes: Buffer.from(text).toString('base64') }),
  ...(state === 'confirm-acknowledged' && {
    confirmation: { result: 200, response: { data: { valid: true, transaction: signed } } },
  }),
}));
const dispatch = pass('p2', 'order', 'dispatch-started', 'dispatch-acknowledged');
const read = records => createDispatch(records, signed, artifactHash);

test('one confirmation pass cannot be both withheld and acknowledged', () => {
  const answers = ['confirm-withheld', 'confirm-acknowledged'];
  for (const ends of [answers, [...answers].reverse()]) {
    assert.equal(read([...pass('p1', 'order', 'confirm-started', ...ends), ...dispatch]), null);
  }
});

test('a later dispatch of the same bytes must belong to the same operation', () => {
  const earlier = pass('p1', 'order', 'dispatch-started', 'dispatch-withheld');
  assert.deepEqual(read([...earlier, ...dispatch]), { held: true, sent: true });
  assert.equal(read([...earlier, ...pass('p2', 'other', 'dispatch-started', 'dispatch-acknowledged')]), null);
});
