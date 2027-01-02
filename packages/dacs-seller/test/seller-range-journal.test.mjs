import assert from 'node:assert/strict';
import test from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { canonicalize, contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS: paths, completeWireEffect, inspectWireOperation, openWireRequestJournal } = await import('@kynesyslabs/dacs/wire');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { accountingFixture, BUYER, JOB, PIN, SELLER, T0 } = await import('./helpers/reservation-accounting-fixture.mjs');
const { PUBLIC_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

test('Entry journals the accepted context once and the first matching commitment owns the Agreement', async t => {
  const f = await accountingFixture(t);
  const buyer = BUYER.claim, seller = SELLER.claim, jobId = JOB, listingPin = PIN;
  const agreement = { jobId, listingRef: listingPin, derivedFromPattern: 'rfq',
    signatures: [buyer, seller].map((party, index) => ({ party, algorithm: 'ed25519', value: Buffer.alloc(64, index + 1).toString('base64url') })),
    parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }] };
  const agreementHash = contentHash(agreement), contextScopeHash = sha256Hex('full context');
  const bind = () => f.store().bind({ seller, listingPin, kind: 'rfq', notAfter: T0 + 60_001, transportAgreementOf: () => agreement, boundAgreementHashOf: () => agreementHash });
  bind();
  const rawBody = Buffer.from(canonicalize({ jobId }));
  const payload = f.payload({ path: paths.entry, agreementHash: contextScopeHash, bodyHash: sha256Hex(rawBody) });
  const retained = { jobId, buyer, seller, agreementHash: contextScopeHash, accepted: true };
  const input = await f.admitContext(payload, { rawBody, route: 'entry', retained, ready: false, requireDelegation: true }, true);
  assert.equal(input.checked.route, 'entry');
  await assert.rejects(f.reserve(input), { code: 'peer_job_conflict' });
  assert.equal(f.nonces().length, 0);
  const record = { jobId, buyer, seller, listingPin, contextScopeHash, state: 'settled', contextOutcome: 'success' };
  const store = sellerStoreInternals(f.store());
  store.transaction(() => {
    store.keepPurchaseProfileWithin(jobId, PUBLIC_PROFILE);
    store.db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, ?, 'settled', 1, ?)").run(jobId, buyer, T0, canonicalize(record));
  });
  const effect = await f.reserve(input);
  const outcome = { status: 200, text: canonicalize({ jobId }) };
  completeWireEffect(f.journal, effect, outcome);
  f.reopen();
  const resumed = sellerStoreInternals(f.store()).range;
  assert.equal(resumed.notAfter, T0 + 60_001);
  assert.throws(() => f.store().bind({ seller, listingPin, kind: 'rfq', notAfter: T0 + 60_002 }), /another seller, Listing or schema/);
  bind();
  const journal = openWireRequestJournal(f.journalDir, { clock: f.now, leaseMs: 300000 });
  assert.equal(inspectWireOperation(journal, payload).state, 'completed');
  assert.equal(f.nonces().length, 1);
  assert.equal(f.rows().length, 1);
  assert.deepEqual(f.jobRows(), []);
  const owner = () => f.db.prepare('SELECT agreement_hash FROM kit_job_owners WHERE job = ?').get(jobId).agreement_hash;
  assert.equal(owner(), null);
  const commit = async value => f.reserve(await f.admit(f.payload({ path: paths.commitments, bodyHash: sha256Hex(rawBody), agreementHash: value }),
    { rawBody, artifacts: [{ ...agreement, terms: { deadline: T0 + 60_001 } }], requestJournal: journal, requireDelegation: true }, true));
  await assert.rejects(commit(contextScopeHash), { code: 'peer_unknown_job' });
  assert.equal(owner(), null);
  await commit(agreementHash);
  assert.equal(f.jobRows().length, 1);
  assert.equal(owner(), agreementHash);
});
