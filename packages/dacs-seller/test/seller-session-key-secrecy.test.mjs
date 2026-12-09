// A damaged delegated key row is reported and refused with one fixed reason; no seed, key or ciphertext byte reaches a result,
// an error, a stack or stderr.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { KEY, LIFETIME_MS, NOW, PIN, buyer, custodyWorld, jobOf, keyRows, requestFor, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';

// The documented row format: AES-256-GCM under the encryption key, the 16-byte tag after the ciphertext, and the canonical
// `{ label: 'session-seed', jobId, version: 1 }` as associated data.
function decryptSeed({ jobId, ciphertext, nonce }) {
  const decipher = createDecipheriv('aes-256-gcm', KEY, nonce, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(canonicalize({ label: 'session-seed', jobId, version: 1 })));
  decipher.setAuthTag(ciphertext.subarray(-16));
  return Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
}
const encodings = (bytes) => [bytes.toString('hex'), bytes.toString('base64'), bytes.toString('base64url')];
const flipped = (bytes, index) => { const copy = Buffer.from(bytes); copy[index] ^= 1; return copy; };

test('three damaged key rows report only the fixed redacted reason through sweep and signing', async (t) => {
  const first = await custodyWorld(t), expiresAt = NOW + LIFETIME_MS;
  const [intact, flippedCiphertext, flippedTag, otherClaim] = [1, 2, 3, 4].map(jobOf);
  for (const jobId of [intact, flippedCiphertext, flippedTag, otherClaim]) first.custody.sessions.begin({ jobId, buyer: buyer.claim, listingPin: PIN, expiresAt });
  first.close();
  const rows = Object.fromEntries(keyRows(first.path).map((row) => [row.jobId, row]));
  const seeds = [decryptSeed(rows[intact]), decryptSeed(rows[otherClaim])];
  withDatabase(first.path, (db) => {
    const update = (column, value, jobId) => db.prepare(`UPDATE seller_delegated_keys SET ${column} = ? WHERE jobId = ?`).run(value, jobId);
    update('ciphertext', flipped(rows[flippedCiphertext].ciphertext, 0), flippedCiphertext);
    update('ciphertext', flipped(rows[flippedTag].ciphertext, rows[flippedTag].ciphertext.length - 1), flippedTag);
    update('claim', testWallet(13).claim, otherClaim);
  });

  const stderr = [];
  t.mock.method(process.stderr, 'write', (chunk) => { stderr.push(String(chunk)); return true; });
  const world = await custodyWorld(t, { dataDirectory: first.dataDirectory });
  const { sessions, internals, hostLease } = world.custody;
  const results = [sessions.sweep(), sessions.reports()];
  assert.deepEqual(results[1].items.map(({ jobId, code }) => [jobId, code]), [[intact, 'seller_session_retirement_proof_unavailable'],
    [flippedCiphertext, 'seller_session_retirement_failed'], [flippedTag, 'seller_session_retirement_failed'], [otherClaim, 'seller_session_retirement_failed']]);
  const errors = [];
  for (const jobId of [flippedCiphertext, flippedTag, otherClaim]) {
    const sign = () => internals.signDelegatedRequest({ jobId, request: requestFor({ jobId }, expiresAt), generation: 0, lease: hostLease });
    for (const attempt of [sign, () => sessions.begin({ jobId, buyer: buyer.claim, listingPin: PIN, expiresAt })]) {
      assert.throws(attempt, (error) => { errors.push(error); return error.code === 'seller_session_row_invalid' && error.cause === undefined; });
    }
  }
  results.push(internals.signDelegatedRequest({ jobId: intact, request: requestFor({ jobId: intact }, expiresAt), generation: 0, lease: hostLease }).claim);
  const haystack = [...stderr, ...errors.flatMap((error) => [error.message, error.stack]), JSON.stringify(results)].join('\n');
  const needles = [...seeds, KEY, ...Object.values(rows).map((row) => row.ciphertext)].flatMap(encodings);
  for (const needle of needles) assert.equal(haystack.includes(needle), false, 'no seed, key or ciphertext appears');
});
