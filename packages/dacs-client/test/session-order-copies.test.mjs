import test from 'node:test';
import assert from 'node:assert/strict';
import { backup } from 'node:sqlite';
import '../../../test/wire/privateProfile.mjs';

const { buyer, now, reopen, world } = await import('./helpers/unpaid-world.mjs');
const { job, second, seller, profile, join } = await import('./helpers/two-sided-orders.mjs');
const { registerWalletBinding } = await import('../src/wallet/journal-identity.mjs');
const { sessionSignatureCheck } = await import('../src/wallet/purchase-peers.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs/canonical');

test('a copied operation cannot select the more permissive store by join order', async t => {
  const first = world(t), destination = world(t);
  const binding = { profile }, claim = claimForAddress(buyer);
  const key = { binding, pins: profile, journal: first.journal };
  registerWalletBinding(binding, key.journal, claim);
  const original = await join(first, { binding });
  original.list.add(seller, now());
  const row = await original.prepare(job);
  destination.db.close();
  destination.journal.close();
  await backup(first.db, destination.path);
  original.list.remove(seller);

  function atKey(jobId) {
    const message = 'dacs-session-begin:v1:' + canonicalize({ jobId, seller, buyer: claim, expiresAt: now() + 60000 });
    sessionSignatureCheck(key, message)?.(Buffer.from(message));
  }

  for (const repeat of [false, true]) {
    const copy = reopen(destination.dir);
    try {
      const current = await join({ ...copy, journal: key.journal }, { binding });
      for (let i = 0; i < 2; i++) assert.throws(() => atKey(job), { code: 'session_check_unavailable' });
      if (repeat) {
        // Only the copied row remains on the unpaid path after the original's handoff.
        first.ops.transition(row.id, row.status, 'payment_handoff');
        atKey(job);
        await current.prepare(second);
        atKey(second);
        current.list.remove(seller);
        assert.throws(() => atKey(second), { code: 'admission_ended' });
      }
    } finally { copy.db.close(); copy.journal.close(); }
  }
});
