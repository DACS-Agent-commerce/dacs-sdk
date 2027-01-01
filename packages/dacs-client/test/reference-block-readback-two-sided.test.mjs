// Readback of a signed native payment whose reference block the node returns in `attrs`, beside the content. The payment and
// the node's answers are recorded; the transport, journal and network binding are the real ones. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';

import { createWorld } from './helpers/native-create-world.mjs';

import { nativeWalletLaneKey } from '../src/wallet/devnet-native-transport.mjs';
import { createEffectHistory } from '../src/wallet/effect-history.mjs';

const recorded = JSON.parse(readFileSync(new URL('../../../test/substrate/fixtures/demos-node-replies/transactions/native-payment.json', import.meta.url), 'utf8'));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const reply = (response) => ({ result: 200, response, require_reply: false, extra: null });

/** The recorded payment as its sender signed it. */
function signedPayment() {
  const { hash, signature } = recorded.reads.getTxByHash;
  const content = JSON.parse(recorded.listRowContent);
  for (const edit of content.gcr_edits) edit.txhash = '';
  assert.equal(sha(JSON.stringify(content)), hash, 'the recorded signed content hashes to the payment hash');
  return { hash, content, signature: { ...signature } };
}

/**
 * The transport over a fresh journal that holds `signed` as an accepted broadcast on its wallet's lane, and a node that answers with
 * `reads`. The test changes `reads` to change an answer. With `laneOnly` there is no intent row, `rowBinding` overrides the rows'
 * binding, and `extraRow` (`[key, value]`) is stored under the pinned binding before the lane row. With `historyOnly` there is no row, and
 * the wallet's history holds the signed bytes.
 */
async function paidWorld(t, signed, reads = structuredClone(recorded.reads), { laneOnly = false, rowBinding, extraRow, historyOnly = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'reference-block-'));
  let journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const asked = [];
  const start = () => createWorld({ journal, answer: (message, call) => {
    asked.push(message);
    if (message === 'getBlockByNumber') return call.data.blockNumber === reads.getBlockByNumber.number ? reply(reads.getBlockByNumber) : undefined;
    if (reads[message] === null) return { result: 500, response: 'TEST unavailable', require_reply: false, extra: null };
    return reads[message] === undefined ? undefined : reply(reads[message]);
  } });
  let world = start();
  const payer = signed.content.from, key = `devnet/native-transfer/${signed.hash}`;
  const { binding } = await world.capability.binding({ phase: 'bind', address: payer });
  const heldBinding = { ...binding, ...rowBinding };
  if (extraRow) await journal.put(extraRow[0], { ...extraRow[1], networkBinding: binding });
  for (const held of historyOnly ? [] : [...(laneOnly ? [] : [key]), nativeWalletLaneKey(heldBinding, payer)]) {
    await journal.put(held, { hash: signed.hash, nonce: signed.content.nonce, stage: 'broadcast-accepted', signedTransaction: structuredClone(signed),
      networkBinding: heldBinding });
  }
  if (historyOnly) {
    const text = JSON.stringify(signed);
    await createEffectHistory({ journal }).append({ lane: nativeWalletLaneKey(binding, payer), artifactHash: sha(text), passId: 'p1', state: 'signed', operationId: 'TEST-lease',
      pinVersion: binding.pinVersion, bytes: Buffer.from(text).toString('base64') });
  }
  asked.length = 0;
  return { reads, asked, get sent() { return world.sent; }, get capability() { return world.capability; }, row: () => journal.get(key),
    async restart() {
      await world.capability.close();
      const { path, journalId } = journal;
      journal.close();
      journal = openDurableWalletJournal({ path, mode: 'open', expectedJournalId: journalId });
      world = start();
    },
    pending: async () => (await world.capability.binding({ phase: 'bind', address: payer })).pending,
    signAnother: () => world.capability.binding({ phase: 'signature', address: payer, binding }),
    readback: () => world.capability.binding({ phase: 'readback', address: payer, hash: signed.hash }) };
}

/** `readback` is refused as unverified, and the payment stays the retained, sent one: no send, no other stage, and its wallet signs no other payment. */
async function staysUnverified(world, name) {
  const before = await world.row();
  await assert.rejects(world.readback(), { code: 'readback_unverified' }, name);
  assert.deepEqual(await world.row(), before, `${name}: the retained payment is unchanged`);
  assert.equal(before.stage, 'broadcast-accepted', name);
  assert.deepEqual(await world.pending(), { hash: before.hash, nonce: before.nonce, stage: 'broadcast-accepted' }, `${name}: the wallet still waits for it`);
  await assert.rejects(world.signAnother(), { code: 'outcome_unknown' }, `${name}: no second payment`);
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] }, `${name}: nothing is sent`);
}

/** A key pair of a test sender: its address, and `sign(text)` in the form of a transaction signature. */
function testSender() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { address: `0x${publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex')}`,
    sign: (text) => ({ type: 'ed25519', data: `0x${sign(null, Buffer.from(text), privateKey).toString('hex')}` }) };
}

/** The recorded payment as a new sender signs it: its content and hash, and its signature over the hash alone, with chain id 1 and with another one. */

/** A purchase whose payment `signed` was sent and is read back through the transport of `world`. */

/** A storage CREATE as a wallet signs it, over its hash after `prefix`, and the node's answers for it. */

test('a native payment the node recorded as failed is reported failed only for proven content and stays held', async (t) => {
  const signed = signedPayment(), world = await paidWorld(t, signed), served = { ...world.reads.getTxByHash, status: 'failed' };
  const freeNonce = () => world.capability.binding({ phase: 'readback', address: signed.content.from, hash: signed.hash, failedNonceFence: signed.content.nonce - 1 });
  for (const change of [{ attrs: {} }, { attrs: { reference_block: 193148 } }, { signature: testSender().sign(signed.hash) }]) {
    world.reads.getTxByHash = { ...served, ...change };
    await staysUnverified(world, 'not proved');
    await assert.rejects(freeNonce(), { code: 'readback_unverified' });
    assert.equal((await world.row()).stage, 'broadcast-accepted');
  }
  world.reads.getTxByHash = served;
  assert.deepEqual(await world.readback(), { disposition: 'failed', hash: signed.hash, nonce: 1, noResend: true, resolved: false });
  assert.equal((await freeNonce()).resolved, false);
  assert.equal((await world.row()).stage, 'broadcast-accepted');
});
