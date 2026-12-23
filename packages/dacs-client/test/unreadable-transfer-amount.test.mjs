// What the source does with a native transfer whose amount it cannot read, on the offline scripted node world: the amount is
// unknown, never different, so a retained transfer keeps its hold. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { nativeTransferTerms } from '../src/wallet/devnet-native-transport.mjs';
import { createWorld, NOW } from './helpers/native-create-world.mjs';

const BLOCK = 74004;
const NONCE = 3;
const PAYEE = `0x${'d'.repeat(64)}`;
const OTHER_PAYEE = `0x${'e'.repeat(64)}`;
const HASH = '5'.repeat(64);
const AMOUNT_OS = '2000000000';
const reply = (response) => ({ result: 200, response, require_reply: false, extra: '' });

/** The content of a native transfer whose send says `send` and whose content.amount says `projected`. */
const content = (from, { send = AMOUNT_OS, projected = send, to = PAYEE, nonce = NONCE } = {}) => ({ type: 'native', from, to, amount: projected, nonce, timestamp: NOW,
  data: ['native', { nativeOperation: 'send', args: [to, send] }] });

// Amounts the source cannot read, each in the send, beside it, or as two that do not agree.
const UNREADABLE = [['the same number twice', { send: 2, projected: 2 }], ['a number of OS in the send', { send: 2000000000, projected: AMOUNT_OS }],
  ['no content.amount', { projected: null }], ['a number that agrees in no unit', { projected: 3 }], ['a fraction in the send', { send: '2.5' }]];

/** A world over a durable journal whose node has `retained`, when given, included in a confirmed block. */
async function openWorld(t, { retained = null, stage = 'broadcast-accepted' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'unreadable-transfer-amount-'));
  const journal = openDurableWalletJournal({ path: join(directory, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const answers = {};
  const world = createWorld({ journal, answer: (message, call) => answers[message]?.(call) });
  const { address } = world.wallet;
  if (retained !== null) {
    const tx = { hash: HASH, content: content(address, retained), signature: { type: 'ed25519', data: `0x${'33'.repeat(64)}` } };
    await world.retain(tx, stage);
    answers.getTransactionStatus = () => reply({ state: 'included', blockNumber: BLOCK });
    answers.getTxByHash = () => reply({ hash: HASH, blockNumber: BLOCK, status: 'confirmed', content: structuredClone(tx.content) });
    answers.getBlockByNumber = (call) => (call.data?.blockNumber === BLOCK
      ? reply({ number: BLOCK, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [HASH] } }) : undefined);
  }
  return { world, address, source: world.capability, payment: { content: content(address) } };
}

test('a transfer\'s amount is the send\'s OS text with the same amount in content.amount, and is unreadable otherwise', () => {
  const amountOf = (amounts) => nativeTransferTerms(content(PAYEE, amounts)).amountOs;
  assert.equal(amountOf({}), AMOUNT_OS);
  assert.equal(amountOf({ projected: Number(AMOUNT_OS) }), AMOUNT_OS);
  assert.equal(amountOf({ projected: 2 }), AMOUNT_OS);
  assert.equal(amountOf({ send: '9007199254740993' }), '9007199254740993');
  for (const [name, amounts] of UNREADABLE) assert.equal(amountOf(amounts), null, name);
  assert.equal(amountOf({ send: '0' }), null, 'zero');
});

for (const [name, amounts] of UNREADABLE) {
  test(`a retained transfer with ${name} keeps its claim on a payment with the same nonce and payee, so that payment is not cancelled`, async (t) => {
    const { source, address, payment } = await openWorld(t, { retained: amounts });
    assert.equal(await source.nativeTransferClaimed(address, payment), 'broadcast-accepted');
    let asked = 0;
    const cancelled = await source.cancelNativeTransfer({ address, operationId: 'TEST-operation', payload: payment, unissued: async () => { asked += 1; return true; } });
    assert.deepEqual(cancelled, { cancelled: false, claimed: 'broadcast-accepted' });
    assert.equal(asked, 0, 'the claim answers before any proof is asked for');
    assert.equal(await source.nativeTransferCancelled(address, payment), false);
  });

  test(`an included transfer with ${name} is reported neither as the payment nor as another transfer`, async (t) => {
    for (const stage of ['broadcast-accepted', 'observed']) {
      const { source, address, payment } = await openWorld(t, { retained: amounts, stage });
      assert.equal(await source.nativeNonceConsumer(address, payment), 'pending', stage);
    }
  });

  test(`a prepared payment with ${name} is refused by every question about its transfer`, async (t) => {
    const { source, address, world } = await openWorld(t);
    const payload = { content: content(address, amounts) }, refused = { code: 'invalid_params' };
    for (const question of ['nativeTransferClaimed', 'nativeTransferCancelled', 'nativeTransferRefused', 'nativeNonceConsumer']) await assert.rejects(source[question](address, payload), refused, question);
    await assert.rejects(source.cancelNativeTransfer({ address, operationId: 'TEST-operation', payload, unissued: async () => true }), refused);
    assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
  });
}

test('a retained transfer with an unreadable amount and another nonce or payee is no claim and reads as another transfer', async (t) => {
  const elsewhere = await openWorld(t, { retained: { send: 2, projected: 2, to: OTHER_PAYEE } });
  assert.equal(await elsewhere.source.nativeTransferClaimed(elsewhere.address, elsewhere.payment), null);
  assert.deepEqual(await elsewhere.source.nativeNonceConsumer(elsewhere.address, elsewhere.payment), { hash: HASH, sameTerms: false });
  const later = await openWorld(t, { retained: { send: 2, projected: 2, nonce: NONCE + 1 } });
  assert.equal(await later.source.nativeTransferClaimed(later.address, later.payment), null);
  assert.equal(await later.source.nativeNonceConsumer(later.address, later.payment), null);
});

test('a retained transfer with a readable amount is the payment or another transfer as its terms say', async (t) => {
  const same = await openWorld(t, { retained: { projected: 2 } });
  assert.equal(await same.source.nativeTransferClaimed(same.address, same.payment), 'broadcast-accepted');
  assert.deepEqual(await same.source.nativeNonceConsumer(same.address, same.payment), { hash: HASH, sameTerms: true });
  const other = await openWorld(t, { retained: { send: '2000000001' } });
  assert.equal(await other.source.nativeTransferClaimed(other.address, other.payment), null);
  assert.deepEqual(await other.source.nativeNonceConsumer(other.address, other.payment), { hash: HASH, sameTerms: false });
});

test('a payment signed with a whole-DEM number is refused at its confirmation, before the node sees it', async (t) => {
  const { world, source, address } = await openWorld(t);
  const signed = (amounts) => {
    const body = { ...content(address, { ...amounts, nonce: 1 }), from_ed25519_address: address }, hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    return { content: body, hash, signature: { type: 'ed25519', data: world.wallet.signHex(hash) } };
  };
  const lease = await world.lease();
  await assert.rejects(world.confirm(signed({ send: 2, projected: 2 })), { code: 'transfer_unreadable' });
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
  await world.release(lease);
  assert.equal(await source.nativeTransferClaimed(address, { content: content(address, { nonce: 1 }) }), null, 'nothing was claimed for sending');
});
