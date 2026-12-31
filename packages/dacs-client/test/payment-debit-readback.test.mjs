// The receipt of an included payment of a two-sided order also reads its balance entries. The wallet refuses a transaction whose entries
// differ from the approved payment before it is sent, so these transactions go to the transport directly, signed as they are. The receipt of
// an ordinary order is read as in Phase 0, without that check. An order whose saved kind cannot be read needs it, and so does an ordinary
// payment at a wallet number that a two-sided order holds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { nativeWorld } from './helpers/native-effect-world.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { createOperationStore, openDatabase } from './helpers/composed-purchase-store.mjs';
import { savePaymentApproval } from './helpers/payment-approval.mjs';
import { checkpoint } from './helpers/payment-proof-world.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { bindPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';

const OTHER = `0x${'e'.repeat(64)}`;

// Saves the purchase that hands out `content`, as the purchase service saves an order of that kind.
function savedOrder(t, w, content, twoSided) {
  const db = openDatabase(`${w.journal().path}.purchases`, { twoSided });
  t.after(() => db.close());
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('local', 'local', 'local', new Date().toISOString());
  saveOrder(db, content, twoSided);
  return db;
}

function saveOrder(db, content, twoSided) {
  const now = Date.now();
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now: () => now });
  const { from, to, amount, nonce } = content;
  const terms = { network: 'testnet', buyer: { wallet: from }, seller: { payee: to }, price: { amountOs: String(amount) }, ...(twoSided ? { protocol: { partyCheck: 'two-sided' } } : {}) };
  const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: `debit-${to}`, status: 'approved', terms,
    termsHash: twoSided ? contentHash(terms) : sha256Hex(JSON.stringify(terms)), expiresAt: new Date(now + 3600000).toISOString() });
  savePaymentApproval(db, operation, now);
  const { payloadHash } = createCoordinateStore({ db, now: () => now }).save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from,
    nonceFence: nonce - 1, expectedNonce: nonce, target: to, amountOs: String(amount), payload: { content } });
  ops.transition(operation.id, 'approved', 'payment_handoff', twoSided ? { data: { expectedNonce: nonce, nonceFence: nonce - 1, payloadHash, proofStart: checkpoint(100) } } : undefined);
}

async function sentWith(t, entriesOf, { twoSided = true } = {}) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  const transport = w.open();
  const { content: { gcr_edits: entries, ...members }, ...rest } = w.signedTransfer(1);
  const content = { ...members, gcr_edits: entriesOf(entries) }, hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  const tx = { ...rest, content, hash, signature: { type: 'ed25519', data: await w.signRpc(hash) } };
  const { leaseId } = await w.lease(), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(leaseId, hash);
  await w.broadcast(confirmation);
  assert.deepEqual(w.node.broadcasts, [hash]);
  // The receipt is read with the purchases that the buyer saved.
  const db = savedOrder(t, w, members, twoSided);
  bindPaymentLane({}, transport, db);
  const lane = async () => (await w.journalEntries()).find(([key]) => key.startsWith('devnet/native-wallet/'))[1];
  return { w, db, hash, lane, content: members, readback: () => w.transport().binding({ phase: 'readback', address: w.address, hash }) };
}

for (const twoSided of [true, false]) {
  test(`an included payment that takes the amount from the payer and gives it to the payee is observed (two-sided ${twoSided})`, async (t) => {
    const { hash, lane, readback } = await sentWith(t, (entries) => entries, { twoSided });
    const { disposition, receipt } = await readback();
    assert.deepEqual([disposition, receipt.hash, receipt.amount], ['included', hash, '2500000000']);
    // The lane of a two-sided order ends with the payment proof, not with this read.
    assert.equal((await lane()).stage, twoSided ? 'broadcast-accepted' : 'observed');
  });
}

for (const [label, entriesOf] of [
  ['take only the gas from the payer', ([, ...rest]) => rest],
  ['take the amount from another account', ([debit, ...rest]) => [{ ...debit, account: OTHER }, ...rest]],
  ['take another amount from the payer', ([debit, ...rest]) => [{ ...debit, amount: '1' }, ...rest]],
  ['give the amount to another account', ([debit, credit, ...rest]) => [debit, { ...credit, account: OTHER }, ...rest]],
  ['are missing', () => []],
]) {
  for (const unreadable of [false, true]) {
    test(`an included payment of ${unreadable ? 'an order of unreadable kind' : 'a two-sided order'} whose balance entries ${label} gives no receipt and keeps the wallet number held`, async (t) => {
      const { w, db, lane, readback } = await sentWith(t, entriesOf, { twoSided: !unreadable });
      if (unreadable) db.prepare(`UPDATE operations SET terms = json_set(terms, '$.protocol', json('{"partyCheck":"TEST-unknown"}'))`).run();
      for (let read = 0; read < 2; read += 1) await assert.rejects(readback(), { code: 'readback_unverified', message: /^the balance entries of the included payment/ });
      assert.equal((await lane()).stage, 'broadcast-accepted');
      await assert.rejects(w.lease(), { code: 'outcome_unknown' });
      assert.equal(w.node.broadcasts.length, 1);
    });
  }

  test(`an included payment of an ordinary order whose balance entries ${label} is read as in Phase 0 and is sent once`, async (t) => {
    const { w, hash, lane, readback } = await sentWith(t, entriesOf, { twoSided: false });
    assert.deepEqual([(await readback()).disposition, (await lane()).stage], ['included', 'observed']);
    assert.deepEqual(w.node.broadcasts, [hash]);
  });
}

test('an ordinary payment without its balance entries gives no receipt while a two-sided order holds the same wallet number', async (t) => {
  const { w, db, lane, content, readback } = await sentWith(t, () => [], { twoSided: false });
  saveOrder(db, { ...content, to: OTHER }, true);
  await assert.rejects(readback(), { code: 'readback_unverified', message: /^the balance entries of the included payment/ });
  assert.equal((await lane()).stage, 'broadcast-accepted');
  assert.equal(w.node.broadcasts.length, 1);
});
