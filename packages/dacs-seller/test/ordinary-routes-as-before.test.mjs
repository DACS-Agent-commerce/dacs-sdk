// What an ordinary order's context route, transport store and signed texts do, as in Phase 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { signedProjectionOfText } from '../src/dacs/commit-on-signature.mjs';
import { carryResumeScope, EXPLICIT_RESUME_SCOPE_HEADER } from '../src/dacs/explicit-resume.mjs';
import { createWireSellerContextRoute } from '../src/dacs/seller-context-route.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { contextWireWorld } from './helpers/context-wire-world.mjs';
import { buyer, seller, JOB } from './helpers/protocol-fixture.mjs';

test('the context route needs no saved question, and an ordinary challenge keeps none', async t => {
  const w = await contextWireWorld(t);
  const { savedEvaluation, ...options } = w.routeOptions;
  assert.equal(typeof savedEvaluation, 'function');
  const wire = w.makeWire({ capacity: w.capacity, reservations: w.coordinator });
  assert.equal(typeof createWireSellerContextRoute({ ...options, wire }).handleContext, 'function');
  const { nonce } = await w.startContext();
  assert.equal(w.internals.db.prepare('SELECT evaluationInputs FROM kit_challenges WHERE nonce = ?').get(nonce).evaluationInputs, null);
});

test('an ordinary context route skips attemptBuyerAnswer and catches PROFILE-JOB-HELD as JSON', async t => {
  const w = await contextWireWorld(t);
  let hooked = 0;
  const wire = w.makeWire({ capacity: w.capacity, reservations: w.coordinator });
  const route = createWireSellerContextRoute({
    ...w.routeOptions,
    wire,
    attemptBuyerAnswer() { hooked += 1; throw new Error('attemptBuyerAnswer should not run'); },
    assertBuyerAccess() { throw Object.assign(new Error('held'), { code: 'PROFILE-JOB-HELD', status: 503 }); },
  });
  const signed = await w.startContext();
  const answer = await route.handleContext({ rawBody: Buffer.from(signed.text), header: signed.header, method: 'POST', path: signed.url });
  assert.equal(hooked, 0);
  assert.equal(answer.status, 503);
  assert.equal(JSON.parse(answer.text).error, 'session_admission_unavailable');
});

test('the end of an ordinary session gives its place back while a payment step is open, and a missing profile does not hold it', t => {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-ordinary-place-')), now = () => 1_800_000_000_000, released = [];
  const store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now, contextSessionState: () => 'aborted-by-self',
    wireOperationView: ({ path }) => ({ state: path === PATHS.payments ? 'pending' : 'none' }) });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const internals = sellerStoreInternals(store), { db } = internals, pin = canonicalize({ contentHash: 'c'.repeat(64) });
  internals.bindTerminalCleanup(jobId => { released.push(jobId); });
  db.prepare('INSERT INTO kit_job_owners(job, buyer, seller, pin, agreement_hash) VALUES (?, ?, ?, ?, ?)').run(JOB, buyer.claim, seller.claim, pin, 'a'.repeat(64));
  db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 0)').run(JOB, buyer.claim, seller.claim, pin);
  db.prepare("INSERT INTO kit_reservations (key, buyer, jobId, operationId, route, class, requestHash, at, state, rev) VALUES ('k', ?, ?, 'o', ?, 'general', 'h', ?, 'new', 1)")
    .run(buyer.claim, JOB, PATHS.payments, now());
  assert.equal(internals.orderKind(JOB), 'ordinary');
  assert.equal(internals.heldWithoutProfile(JOB), false);
  assert.equal(internals.sessionState({ jobId: JOB }), 'aborted-by-self');
  assert.deepEqual(released, [JOB]);
});

test('a signed CREATE and a resume pointer are read as JSON text', () => {
  const text = '{"b":1.50,"a":"e\u0301"}';
  assert.deepEqual(signedProjectionOfText(text), JSON.parse(text));
  assert.equal(signedProjectionOfText('[1]'), undefined);
  assert.equal(signedProjectionOfText('{'), undefined);
  const scope = { operationId: 'o', lane: 'l', hash: 'a'.repeat(64) };
  const carried = value => carryResumeScope({ [EXPLICIT_RESUME_SCOPE_HEADER]: Buffer.from(value).toString('base64url') });
  assert.deepEqual(carried(canonicalize(scope)), scope);
  assert.throws(() => carried(JSON.stringify(scope)), { code: 'bad_request' });
});
