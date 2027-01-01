// An ordinary order's session end and signature place in the seller's stores, as in Phase 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { durableFixture } from './helpers/durable-state-fixture.mjs';
import { buyer, seller, JOB } from './helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

const next = JOB.slice(0, -1) + 'B';

test('the ended session of an ordinary order is terminal for every route, also while its payment is not proven', t => {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-ordinary-end-')), now = () => 1_800_000_000_000;
  const store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now, contextSessionState: () => 'aborted-by-self',
    wireOperationView: ({ path }) => ({ state: path === PATHS.payments ? 'pending' : 'none' }) });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const internals = sellerStoreInternals(store), pin = canonicalize({ contentHash: 'c'.repeat(64) });
  createPurchaseCapacity({ store, now, sessionState: internals.sessionState });
  internals.db.prepare('INSERT INTO kit_job_owners(job, buyer, seller, pin, agreement_hash) VALUES (?, ?, ?, ?, ?)').run(JOB, buyer.claim, seller.claim, pin, 'a'.repeat(64));
  internals.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(JOB, canonicalize(FIXTURE_PROFILE), now());
  for (const route of [PATHS.state, PATHS.bundleRequest, PATHS.bundleCountersignature, PATHS.bundleBuyerCopy, PATHS.payments]) {
    assert.deepEqual(internals.terminalSession(JOB, route), { terminal: true, state: 'aborted-by-self' }, route);
  }
});

test('saving an ordinary order never takes, frees or checks a signature place, whatever its Vet mode', async t => {
  const f = await durableFixture(t);
  t.after(() => f.store.close());
  const order = jobId => ({ jobId, buyerBundle: { presentedBy: buyer.claim }, demDeliveryContext: { vetMode: 'counterparty' }, signatureCommitmentAttempt: true });
  const save = (row, ...rest) => f.store.withJob(row.jobId, () => f.store.saveSession(row, undefined, ...rest));
  await save(order(JOB));
  const db = new Database(f.path, { readonly: true });
  try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM seller_effects WHERE id LIKE 'signature-buyer:%'").get().n, 0); }
  finally { db.close(); }
  await f.store.withJob(next, () => f.store.reserveSignatureCommitment(buyer.claim, next));
  await save(order(JOB));
  await save({ ...order(JOB), commitment: { present: true } }, true);
  assert.equal(f.store.pendingSignatureCommitment(buyer.claim), next);
});
