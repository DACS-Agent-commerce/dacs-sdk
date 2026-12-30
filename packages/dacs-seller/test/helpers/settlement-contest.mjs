// A settlement contested while the seller runs. One job never claims a second payment phase over HTTP, and another job's claim is refused
// without a trace, so a test that needs a job to lose its settlement credit writes the contest into the seller's store itself.
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import DatabaseSync from 'better-sqlite3';
import { SELLER_STATE_SIGNING_DOMAIN } from '../../src/dacs/seller-durable-state.mjs';

/** The answer to a job whose transfer `keptBy`, another job of the same buyer, keeps. */
export const refusedForAnotherOrder = (keptBy) => ({ status: 'rejected', reason: 'payment_belongs_to_another_order', otherJobId: keptBy,
  message: `This payment already belongs to your order ${keptBy}. It cannot pay for this order too.` });

/**
 * Contests the one settlement `jobId` holds in the seller state at `path`: its row gets a second claim of the same job, for another
 * payment phase, as `bindSettlement` writes it, signed with `sign`. One statement on its own connection, so the seller may be running
 * and the job locked. Returns the row's new body; throws when the job does not hold exactly one settlement, uncontested.
 */
export function contestSettlement({ path, sign }, jobId) {
  const db = new DatabaseSync(path);
  try {
    const rows = db.prepare('SELECT id, value FROM seller_settlements WHERE job = ?').all(jobId);
    const { payload } = rows.length === 1 ? JSON.parse(rows[0].value) : {};
    if (payload?.body.claims.length !== 1) throw new TypeError(`TEST job ${jobId} does not hold one uncontested settlement`);
    const [held] = payload.body.claims, phaseIndex = held.phaseIndex + 1;
    payload.body = { ...payload.body, claims: [held, { jobId, phaseIndex, claim: { ...held.claim, phaseIndex } }], contested: true };
    const signature = Buffer.from(sign(Buffer.from(SELLER_STATE_SIGNING_DOMAIN + canonicalize(payload)))).toString('base64url');
    const { changes } = db.prepare('UPDATE seller_settlements SET value = ? WHERE id = ? AND value = ?').run(JSON.stringify({ payload, signature }), rows[0].id, rows[0].value);
    if (changes !== 1) throw new TypeError(`TEST the settlement of job ${jobId} changed before it was contested`);
    return payload.body;
  } finally { db.close(); }
}

// The durable receipt claim can land before the job has any verified payment work.
export function seedSettlement(r, jobId, txHash, sourceJob = jobId) {
  const db = new DatabaseSync(join(r.files.dataDirectory, 'seller', 'seller-state.sqlite'));
  try {
    const { payload } = JSON.parse(db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(sourceJob).value);
    const id = 'demos:' + txHash, claim = { jobId, phaseIndex: 0 };
    Object.assign(payload, { kind: 'settlement', id, body: { job: jobId, claims: [{ ...claim, claim }] } });
    const signature = Buffer.from(r.world.signer.sign(Buffer.from(SELLER_STATE_SIGNING_DOMAIN + canonicalize(payload)))).toString('base64url');
    db.prepare('INSERT INTO seller_settlements VALUES (?, ?, ?)').run(id, jobId, JSON.stringify({ payload, signature }));
  } finally { db.close(); }
}
