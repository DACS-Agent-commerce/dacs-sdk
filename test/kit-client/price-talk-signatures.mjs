// Counts what each side's key signed for a talk, at the key itself. Nothing here changes a signature or a decision.
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { readTurn } from './price-talk-evidence.mjs';
import { line } from './price-talk-relay-fixture.mjs';

const domains = {
  entry: 'dacs-x-rfq-entry:v1:', opening: 'dacs-x-rfq-open:v1:', turn: 'dacs-canonical-channel-message:v1:',
  receipt: 'dacs-channel-receipt:v1:', agreement: 'dacs-agreement:v1:', boundAgreement: 'dacs-payee-bound-agreement:v1:',
};
const signed = [];

/** Both sides sign with node:crypto. Call this before each signature. Only the public key is kept. */
export function noteSignature(data, key) {
  const bytes = Buffer.from(data), text = bytes.toString('latin1');
  const kind = Object.keys(domains).find(name => text.startsWith(domains[name]));
  if (!kind) return;
  const signer = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('hex');
  // A side cut off by the test counts as ended. Its old program can reach nobody any more.
  if (!line.ended.has(signer)) signed.push({ signer, kind, bytes: bytes.toString('hex') });
}
export const signatureCount = () => signed.length;

/** The talk signatures of one party, by its claim. */
export const signaturesOf = (claim, kind) => signed.filter(item => claim.endsWith(':' + item.signer) && (!kind || item.kind === kind));

/**
 * Every message has one signature and each turn in the record has its own. Each side signs an Agreement at most once and only at
 * an agreed price. The seller's signature must also be in the record, unless `sellerMaySign` says when it may come before that.
 */
export function checkSignedOnce(input, start = 0, sellerMaySign = record => record.agreement?.finalized) {
  const records = Array.isArray(input) ? input : [input];
  const senders = records.flatMap(record => record.transcript.map((_, index) => readTurn(record, index).sender));
  for (const side of ['buyer', 'seller']) {
    const claimOf = record => record.session[side].primaryClaim;
    for (const claim of new Set(records.map(claimOf))) {
      const jobs = records.filter(record => claimOf(record) === claim);
      const own = signed.slice(start).filter(item => claim.endsWith(':' + item.signer));
      const count = kind => own.filter(item => item.kind === kind).length;
      assert.equal(new Set(own.map(item => item.bytes)).size, own.length, side + ' signed a message twice');
      assert.equal(count('turn'), senders.filter(sender => sender === claim).length, side + ' turns');
      assert.equal(count('opening'), jobs.length, side + ' opening');
      assert.equal(count('entry'), side === 'seller' ? jobs.length : 0, side + ' entry');
      assert.equal(count('agreement'), 0, side + ' Agreement of another form');
      assert.ok(count('boundAgreement') <= jobs.filter(r => r.session.agreed && (side === 'buyer' || sellerMaySign(r))).length, side + ' Agreement');
    }
  }
}
