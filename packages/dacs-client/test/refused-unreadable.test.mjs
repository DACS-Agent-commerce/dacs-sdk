import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createEffectHistory } from '../src/wallet/effect-history.mjs';
import { proofWorld, handoff, lane, unsigned, doubt } from './helpers/refused-proof-world.mjs';

const content = handoff().coordinates.payload.content;
const other = handoff('earlier', 2).coordinates.payload.content;
const hash = 'b'.repeat(64), intent = 'devnet/native-transfer/' + hash;
const text = JSON.stringify({ content: other, hash });
const artifactHash = sha256Hex(text), bytes = Buffer.from(text).toString('base64');

test('dispatch outcomes without their signed bytes hold until the missing entry is recovered', async t => {
  for (const state of ['confirm-started', 'confirm-acknowledged', 'confirm-unknown', 'signed-held', 'dispatch-acknowledged']) {
    const { source, read, restart } = proofWorld(t);
    const append = state => createEffectHistory({ journal: source.journal }).append({ lane, artifactHash, passId: state,
      state, ...(state === 'signed' ? { bytes } : {}) });
    await append(state);
    await assert.rejects(read(), doubt, state);
    restart();
    await assert.rejects(read(), doubt);
    await append('signed');
    assert.deepEqual(await read(), unsigned);
    assert.deepEqual(await read(handoff('next', 4)), unsigned);
  }
});

test('unreadable transfer terms cannot distinguish a different transaction', async t => {
  for (const location of ['signed', intent, lane]) {
    const { source, read, restart } = proofWorld(t);
    const put = async value => {
      if (location !== 'signed') return source.journal.put(location, { hash, stage: 'observed', signedTransaction: { content: value, hash } });
      const record = { lane, artifactHash, passId: 'pass', state: 'signed', bytes: Buffer.from(JSON.stringify({ content: value, hash })).toString('base64') };
      return source.journal.put('eb/' + encodeURIComponent(lane) + '/' + artifactHash + '/pass/signed', record);
    };
    for (const bad of [{ nonce: '3x' }, { nonce: null }, { from: '?' }, { from_ed25519_address: '?' }, { type: 'unknown' }]) {
      await put({ ...content, ...bad });
      await assert.rejects(read(), doubt, location);
      restart();
      await assert.rejects(read(), doubt, location);
    }
    await put(other);
    assert.deepEqual(await read(), unsigned);
    assert.deepEqual(await read(handoff('next', 4)), unsigned);
  }
});

test('even correctly indexed signed bytes with an unreadable nonce leave the handoff held', async t => {
  const { source, read, restart } = proofWorld(t);
  const damaged = JSON.stringify({ content: { ...content, nonce: '3x' }, hash });
  await createEffectHistory({ journal: source.journal }).append({ lane, artifactHash: sha256Hex(damaged),
    passId: 'damaged', state: 'signed', bytes: Buffer.from(damaged).toString('base64') });
  await assert.rejects(read(), doubt);
  restart();
  await assert.rejects(read(), doubt);
});
