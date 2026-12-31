// The receipt of an included payment also reads its balance entries. The wallet refuses a transaction whose entries differ from the approved
// payment before it is sent, so these transactions go to the transport directly, signed as they are.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { nativeWorld } from './helpers/native-effect-world.mjs';

const OTHER = `0x${'e'.repeat(64)}`;

async function sentWith(t, entriesOf) {
  const w = nativeWorld(t);
  w.open();
  const { content: { gcr_edits: entries, ...members }, ...rest } = w.signedTransfer(1);
  const content = { ...members, gcr_edits: entriesOf(entries) }, hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  const tx = { ...rest, content, hash, signature: { type: 'ed25519', data: await w.signRpc(hash) } };
  const { leaseId } = await w.lease(), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(leaseId, hash);
  await w.broadcast(confirmation);
  assert.deepEqual(w.node.broadcasts, [hash]);
  const lane = async () => (await w.journalEntries()).find(([key]) => key.startsWith('devnet/native-wallet/'))[1];
  return { w, hash, lane, readback: () => w.transport().binding({ phase: 'readback', address: w.address, hash }) };
}

test('an included payment that takes the amount from the payer and gives it to the payee is observed', async (t) => {
  const { hash, lane, readback } = await sentWith(t, (entries) => entries);
  const { disposition, receipt } = await readback();
  assert.deepEqual([disposition, receipt.hash, receipt.amount], ['included', hash, '2500000000']);
  assert.equal((await lane()).stage, 'observed');
});

for (const [label, entriesOf] of [
  ['take only the gas from the payer', ([, ...rest]) => rest],
  ['take the amount from another account', ([debit, ...rest]) => [{ ...debit, account: OTHER }, ...rest]],
  ['take another amount from the payer', ([debit, ...rest]) => [{ ...debit, amount: '1' }, ...rest]],
  ['give the amount to another account', ([debit, credit, ...rest]) => [debit, { ...credit, account: OTHER }, ...rest]],
  ['are missing', () => []],
]) {
  test(`an included payment whose balance entries ${label} gives no receipt and keeps the wallet number held`, async (t) => {
    const { w, lane, readback } = await sentWith(t, entriesOf);
    for (let read = 0; read < 2; read += 1) await assert.rejects(readback(), { code: 'readback_unverified', message: /^the balance entries of the included payment/ });
    assert.equal((await lane()).stage, 'broadcast-accepted');
    await assert.rejects(w.lease(), { code: 'outcome_unknown' });
    assert.equal(w.node.broadcasts.length, 1);
  });
}
