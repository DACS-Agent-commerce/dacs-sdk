import test from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode } from '../src/dacs/negotiation-bytes.mjs';

test('relay bytes use the unpadded URL alphabet and canonical trailing bits', () => {
  for (const [text, bytes] of [['', []], ['AA', [0]], ['-_8', [251, 255]], ['____', [255, 255, 255]]]) {
    assert.deepEqual(decode(text), Uint8Array.from(bytes));
    assert.equal(encode(Uint8Array.from(bytes)), text);
  }
  for (const spelling of ['+/8', '+_8', '-/8', '-_8=', 'AA==', ' AA', 'A\tA', 'AA\n', 'A', 'AB', '-_9', null]) {
    assert.throws(() => decode(spelling), String(spelling));
  }
});
