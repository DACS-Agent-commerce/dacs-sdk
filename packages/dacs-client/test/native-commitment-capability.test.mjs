import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevnetNativeCommitmentCapability, devnetNativeCommitmentConfig } from '../src/devnet-demo/commitment-consumer.mjs';

const AUTHORITY = 'TEST-RUN-native-commitment';
const ANCHOR_REFUSED = /takes no seller artifact anchor/;
const AUTHORITY_REFUSED = /native commitment requires a TEST-RUN- authority or an authority token/;

test('a seller artifact anchor given to the native commitment capability is refused, whatever its shape', () => {
  let calls = 0;
  const wellFormed = { authority: AUTHORITY, readRetained: () => { calls++; }, verifyReceipt: () => { calls++; } };
  for (const anchor of [wellFormed, {}, null, 'TEST-anchor']) {
    assert.throws(() => createDevnetNativeCommitmentCapability({ authority: AUTHORITY, binding: {}, anchor }), (error) => error instanceof TypeError && ANCHOR_REFUSED.test(error.message));
  }
  assert.equal(calls, 0);
  assert.throws(() => createDevnetNativeCommitmentCapability({ authority: 'TEST-fixture-seller', anchor: wellFormed }), (error) => error instanceof TypeError && AUTHORITY_REFUSED.test(error.message));
});

test('the native commitment capability still refuses an authority that is not a TEST-RUN- label or an admitted token', () => {
  for (const authority of ['TEST-fixture-seller', 'TEST-RUN-short', `TEST-RUN-${'x'.repeat(81)}`, undefined, {}]) {
    for (const options of [{ authority }, { authority, binding: {} }]) {
      assert.throws(() => createDevnetNativeCommitmentCapability(options), (error) => error instanceof TypeError && AUTHORITY_REFUSED.test(error.message));
    }
  }
});

test('a copy of a built native commitment capability is not accepted where the built one is', () => {
  const built = createDevnetNativeCommitmentCapability({ authority: AUTHORITY });
  assert.equal(devnetNativeCommitmentConfig(built), built);
  for (const copy of [{ ...built }, Object.freeze({ source: built.source, authority: built.authority, publicProjection: built.publicProjection })]) {
    assert.throws(() => devnetNativeCommitmentConfig(copy), (error) => error instanceof TypeError && /requires a constructed capability/.test(error.message));
  }
  assert.equal(devnetNativeCommitmentConfig(null), null);
  assert.equal(devnetNativeCommitmentConfig(undefined), null);
});
