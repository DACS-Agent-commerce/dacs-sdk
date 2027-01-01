import { createHash } from 'node:crypto';
import { buyer, jobOf, PIN } from './delegated-custody-fixture.mjs';

// Only the columns read for admission carry data. These rows grant no command authority.
export function openCodes({ sessions, internals: { db, now } }, count, listingPin = PIN) {
  const expiresAt = now() + 60_000;
  const advance = db.prepare('UPDATE seller_delegated_keys SET generation = 1 WHERE jobId = ?');
  const insert = db.prepare("INSERT INTO seller_delegated_capabilities VALUES (?, ?, ?, 1, ?, 'test', NULL, X'00', X'00', X'00', ?, ?, '{}', 1)");
  return Array.from({ length: count }, (_, i) => {
    const jobId = jobOf(10_000 + i);
    const capability = createHash('sha256').update(jobId).digest('base64url');
    const digest = createHash('sha256').update(capability).digest('hex');
    sessions.begin({ jobId, buyer: buyer.claim, listingPin, expiresAt });
    advance.run(jobId);
    insert.run(digest, jobId, String(i), expiresAt, 'd'.repeat(64), expiresAt);
    return { jobId, capability };
  });
}
