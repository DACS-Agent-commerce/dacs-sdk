// A second command executor over the first executor's files, between its claim and dispatch. The live seller supplies the
// admitted session and payment. This process has no signer and must refuse the competing request in the store transaction.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize } from '@kynesyslabs/dacs';
import { openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { createPaymentCreateMarkers } from '../../src/dacs/payment-create-markers.mjs';
import { createDelegatedCommand } from '../../src/dacs/seller-delegated-command.mjs';

const { directory, wallet, body, pointer, original, at, endpoint } = JSON.parse(readFileSync(0, 'utf8'));
const db = new Database(join(directory, 'transport', 'transport.sqlite'), { fileMustExist: true });
const delivery = new Database(wallet, { readonly: true });
const journalId = delivery.prepare("SELECT value FROM journal_meta WHERE key = 'journal-id'").get().value;
const markers = createPaymentCreateMarkers({ db: delivery, table: 'deliverable_creates', journalId });
const { jobId, route, expiresAt, agreementHash } = body.scope, { capabilityDigest, generation } = original;
const query = { logicalAddress: `dacs4:deliverable:${jobId}`, jobId, expectedJournalId: journalId };
const now = () => at, session = { generation, expiresAt, status: 'live' };
const journal = openWireRequestJournal(join(directory, 'wire-journal'), { leaseMs: 300_000, clock: now });
const agent = {
  paymentWithheldNeverInvoked(job, includePrepared = false) {
    if (job !== jobId) return false;
    try { const marker = markers.withheldMarkerOf(query); return marker === 'withheld' || (includePrepared && marker === 'prepared'); } catch { return false; }
  },
  retainedPaymentCreate: () => markers.readWithheldCreateScope(query),
  retainsPaymentClaim: (job, payload) => job === jobId && canonicalize(payload) === original.wireBody,
};
let inserting = false;
const handle = { registerSchema() {}, transaction: db.transaction((run) => run({ db, assertLease() {}, readSession() { inserting = true; return session; } })).immediate };
const { command } = createDelegatedCommand({
  handle, now, hostLease: { assertCurrent() {} }, sessions: { state: () => session }, sessionStore: { delegatedDigest: () => capabilityDigest },
  capabilities: { requireDelegatedCapability: () => ({ jobId, generation, scope: { ...body.scope, endpoint } }) },
  listing: { seller: { publicEndpoint: endpoint } }, endpointProof: { current() {}, signEnvelope: () => assert.fail('a second signer was asked') },
  rows: { payment: { path: route, rebuild: ({ payload }) => ({ agreementHash, wireBody: payload }) } },
});
await assert.rejects(command({ agent, wire: { journal, binding: { profile: JSON.parse(original.envelope).payload.profile } },
  body, rawBody: canonicalize(body), explicitResumeScope: pointer }), { status: 403, code: 'session_scope_refused' });
assert.equal(inserting, true);
delivery.close();
db.close();
