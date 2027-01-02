import assert from 'node:assert/strict';
import test from 'node:test';
import { ARTIFACT_SEPARATORS, signComponentArtifact } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { fixture } from './helpers/bilateral-vet-fixture.mjs';
import { NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { band } from './helpers/range-listing.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { createTalkPlacePorts } from '../src/dacs/negotiation/place-ports.mjs';
import { provenEnd } from '../src/dacs/negotiation/proven-end.mjs';

async function rangeFixture() {
  const f = fixture(), draft = structuredClone(f.config.listing);
  delete draft.signature;
  const { maxTurns, timeoutSec, rfqInitiator, ...price } = band();
  draft.pricing = { kind: 'negotiable', ...price };
  draft.pipeline[0] = { kind: 'negotiate-rfq', parameters: { maxTurns, timeoutSec, rfqInitiator } };
  draft.terms.deadlineSecAfterCommit = 21600;
  // A range offer needs the seller's plain public origin and a public delivery.
  draft.seller.publicEndpoint = 'https://seller.example.invalid';
  draft.offering.deliverable.accessModel = 'public';
  f.config.listing = await signComponentArtifact(draft, ARTIFACT_SEPARATORS.Listing, { signer: seller.claim, algorithm: 'ed25519', sign: seller.signBytes });
  const pin = listingPin(f.config.listing), { scope, buyerIdentityBundle } = f.input();
  const { price: fixed, generatedAt, ...open } = scope;
  return { ...f, pin, fixed, generatedAt, input: { scope: { ...open, listingPin: pin }, buyerIdentityBundle } };
}

test('both parties of a range order are checked without a price or a time', async () => {
  const f = await rangeFixture(), provider = f.provider();
  const answer = await provider.resolveBuyer(f.input);
  assert.equal(answer.disposition, 'present');
  assert.deepEqual(answer.value.scope, f.input.scope);
  assert.deepEqual(Object.keys(answer.value.input).sort(),
    ['buyer', 'jobId', 'payoutBindings', 'seller', 'selectedRail', 'verifiedListing'].sort());
  assert.equal(f.records.size, 2);

  // A second provider on the same store reads the saved checks and writes nothing.
  const again = f.provider(), signs = f.controls.signs;
  assert.deepEqual(await again.recoverBuyer(f.input), answer);
  const { jobId } = f.input.scope, request = { jobId, listingPin: f.pin, buyerIdentityBundle: f.input.buyerIdentityBundle };
  const own = await again.resolveSeller(request);
  assert.equal(own.disposition, 'present');
  assert.deepEqual(own.value.input, answer.value.input);
  assert.equal(f.controls.signs, signs);
  await assert.rejects(again.resolveSeller({ ...request, generatedAt: NOW }), { code: 'context_time_invalid' });
});

test('a range order that names a price or a time is refused before any record', async () => {
  const f = await rangeFixture(), provider = f.provider(), { scope } = f.input;
  await assert.rejects(provider.resolveBuyer({ ...f.input, scope: { ...scope, generatedAt: f.generatedAt } }), { code: 'context_time_invalid' });
  const priced = await provider.resolveBuyer({ ...f.input, scope: { ...scope, price: f.fixed } });
  assert.equal(priced.disposition, 'rejected');
  assert.equal(priced.code, 'context_conflict');
  assert.equal(f.records.size, 0);
  // A fixed-price order still needs both.
  const fixed = fixture(), input = fixed.input(), timeless = { ...input.scope }, unpriced = { ...input.scope };
  delete timeless.generatedAt;
  delete unpriced.price;
  await assert.rejects(fixed.provider().resolveBuyer({ ...input, scope: timeless }), { code: 'context_time_invalid' });
  assert.equal((await fixed.provider().resolveBuyer({ ...input, scope: unpriced })).code, 'context_conflict');
});

test('a talk place is bound and inspected from saved records only', async () => {
  const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAW', pin = { listingId: 'text', version: 1, contentHash: 'ab'.repeat(32) };
  const scope = { jobId, buyer: buyer.claim, seller: seller.claim, listingPin: pin }, contextScopeHash = 'cd'.repeat(32);
  let time = 100, session = { status: 'live', scope, claim: 'did:demos:agent:' + 'ef'.repeat(32), expiresAt: 200 }, admitted = null;
  const states = {}, held = { commitment: false, payment: false };
  let life = { status: 'missing' };
  const ports = createTalkPlacePorts({ account: 'account', seller: seller.claim, now: () => time, readSession: () => session, lifecycle: { load: async () => life },
    admissionRecord: () => admitted, records: { retainsCommitmentWork: () => held.commitment, retainsPaymentWork: () => held.payment,
      holdsRecordedPayment: () => false, inspectWireOperation: ({ path }) => ({ state: states[path] ?? 'none' }) } });
  const request = { ...scope, contextScopeHash, continuation: false };

  const first = ports.readBinding(request);
  assert.equal(first.ok, true);
  assert.deepEqual(first.value.session, { id: session.claim, expiresAt: 200 });
  assert.equal(ports.readBinding({ ...request, continuation: true }).code, 'changed');
  admitted = { ...scope, contextScopeHash };
  assert.deepEqual(ports.readBinding({ ...request, continuation: true }), first);
  assert.equal(ports.readBinding({ ...request, contextScopeHash: 'ee'.repeat(32) }).code, 'changed');
  assert.equal(ports.readBinding({ ...request, buyer: seller.claim }).code, 'changed');
  time = 200;
  assert.equal(ports.readBinding(request).code, 'missing');
  time = 100;
  session = null;
  assert.equal(ports.readBinding(request).code, 'missing');

  const row = { jobId, signatureSlots: {}, B: 150 };
  assert.deepEqual((await ports.inspect(row)).value, { noIssue: true, openAttempt: false, commitmentWork: false, payment: false });
  assert.equal((await ports.inspect({ ...row, signatureSlots: { agreement: {} } })).value.noIssue, false);
  held.payment = true;
  assert.equal((await ports.inspect(row)).value.payment, true);
  held.payment = undefined;
  assert.equal((await ports.inspect(row)).code, 'unknown');
  held.payment = false;
  states[DACS_SELLER_HTTP_PATHS.entry] = 'pending';
  assert.equal((await ports.inspect(row)).value.openAttempt, true);
  states[DACS_SELLER_HTTP_PATHS.entry] = 'other';
  assert.equal((await ports.inspect(row)).code, 'unknown');
  delete states[DACS_SELLER_HTTP_PATHS.entry];
  // An unreadable record of the turns proves nothing.
  for (const status of ['corrupt', 'unavailable']) {
    life = { status };
    assert.equal((await ports.inspect(row)).code, 'unknown', status);
  }
  life = { status: 'missing' };
  // A saved ending frees a place only when these records prove it.
  const cause = async patch => (await ports.inspect({ ...row, ...patch })).value.terminalCause;
  assert.equal(await cause({ terminalCause: 'late' }), undefined);
  assert.equal(await cause({ terminalCause: 'stopped', stopped: false }), undefined);
  assert.equal(await cause({ terminalCause: 'stopped', stopped: true }), 'stopped');
  const ends = ['rejected', 'aborted', 'max-turns', 'timeout', 'channel-failure'];
  for (const terminalCause of ends) assert.equal(await cause({ terminalCause }), undefined, terminalCause);
  // The talk's last time is over: whatever end was saved, nothing can follow it.
  time = 151;
  for (const terminalCause of ['late', ...ends]) assert.equal(await cause({ terminalCause }), terminalCause);
  // A closed talk still waits for the buyer's first commitment request.
  assert.equal(await cause({ terminalCause: 'late', closedAt: 120 }), undefined);
  assert.equal(await cause({ closedAt: 120 }), undefined);

  // A signed talk that was never closed: only the last time together with every missing trace of a commitment is the proof.
  const signed = { ...row, signatureSlots: { agreement: {} }, agreementApproval: {}, terminalCause: 'timeout' }, last = row.B + 21 * 60_000;
  const unproven = async (text, change = {}) => {
    const { noIssue, terminalCause } = (await ports.inspect({ ...signed, ...change })).value;
    assert.deepEqual([noIssue, terminalCause], [false, undefined], text);
  };
  time = last;
  await unproven('the last time itself');
  time = last + 1;
  assert.deepEqual((await ports.inspect(signed)).value, { noIssue: true, openAttempt: false, commitmentWork: false, payment: false, terminalCause: 'timeout' });
  for (const name of ['purchase', 'commitmentRequest', 'commitmentIntent']) await unproven(name, { [name]: {} });
  for (const path of [DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature]) {
    for (const state of ['pending', 'ended']) {
      states[path] = state;
      await unproven(path + ' ' + state);
    }
    delete states[path];
  }
  held.commitment = true;
  assert.equal((await ports.inspect(signed)).value.commitmentWork, true);
});

test('an entry request that was cut off keeps the place until B + 21 min, and longer unless no signature was ever begun', async () => {
  const B = 1_000_000, last = B + 21 * 60_000, jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  let time = last, payments = 'none', view;
  const cut = { state: 'pending', attempt: 0, leaseUntil: 5000 }, row = { jobId, signatureSlots: {}, B };
  const ports = createTalkPlacePorts({ account: 'account', seller: seller.claim, now: () => time, readSession: () => null, admissionRecord: () => null,
    lifecycle: { load: async () => ({ status: 'missing' }) }, records: { retainsCommitmentWork: () => false, retainsPaymentWork: () => false, holdsRecordedPayment: () => false,
      inspectWireOperation: ({ path }) => path === DACS_SELLER_HTTP_PATHS.entry ? view : { state: path === DACS_SELLER_HTTP_PATHS.payments ? payments : 'none' } } });
  const open = async (change = {}, seen = {}) => {
    view = { ...cut, ...seen };
    return (await ports.inspect({ ...row, ...change })).value.openAttempt;
  };
  assert.equal(await open(), true, 'the last time itself');
  time = last + 1;
  assert.equal(await open(), false);
  assert.deepEqual((await ports.inspect({ ...row, terminalCause: 'timeout' })).value,
    { noIssue: true, openAttempt: false, commitmentWork: false, payment: false, terminalCause: 'timeout' });
  // Each of these leaves open whether the key was asked or an answer is still on its way.
  for (const kind of ['entry', 'opening', 'abort']) {
    assert.equal(await open({ signatureSlots: { [kind]: {} } }), true, kind + ' begun');
    assert.equal(await open({ signatureSlots: { [kind]: { signature: 'x' } } }), true, kind + ' signed');
  }
  assert.equal(await open({ agreementApproval: {} }), true);
  assert.equal(await open({}, { attempt: 1 }), true, 'a later attempt may have dropped a slot');
  assert.equal(await open({}, { leaseUntil: time + 1 }), true, 'the attempt still runs');
  assert.equal(await open({}, { leaseUntil: undefined }), true);
  assert.equal(await open({}, { attempt: undefined }), true);
  payments = 'pending';
  assert.equal(await open(), true, 'another open request');
});

test('each end without a deal is proved by the two saved records, and an open talk never is', () => {
  const T = 1000, B = 100_000, at = 5000;
  const life = (status, more) => ({ role: 'seller', outbox: [],
    session: { status, awaitingSince: 4500, timeoutMs: T, expectedSender: buyer.claim, buyer: { primaryClaim: buyer.claim }, seller: { primaryClaim: seller.claim } }, ...more });
  const row = { B, lastClock: 0, stopped: false };
  for (const [status, cause] of [['rejected', 'rejected'], ['aborted', 'aborted'], ['max-turns', 'max-turns'], ['timed-out', 'timeout']]) {
    assert.equal(provenEnd(row, life(status), at), cause);
    // The worker may have saved its own name for the same end.
    assert.equal(provenEnd({ ...row, terminalCause: 'channel-failure' }, life(status), at), 'channel-failure');
    // Something is still to be sent or taken, so the worker goes first.
    assert.equal(provenEnd(row, life(status, { draft: { type: 'abort' } }), at), undefined);
    assert.equal(provenEnd({ ...row, staged: [{}] }, life(status), at), undefined);
    assert.equal(provenEnd({ ...row, heldAbort: {} }, life(status), at), undefined);
    // A closed or handed over talk has left these rules.
    assert.equal(provenEnd({ ...row, closedAt: 4000 }, life(status), at), undefined);
    assert.equal(provenEnd({ ...row, closedAt: 4000, purchase: {} }, life(status), B * 100), undefined);
  }
  for (const status of ['open', 'accepted']) {
    assert.equal(provenEnd(row, life(status), at), undefined);
    for (const terminalCause of ['rejected', 'aborted', 'max-turns', 'timeout', 'channel-failure', 'late']) {
      assert.equal(provenEnd({ ...row, terminalCause }, life(status), at), undefined, terminalCause);
    }
    // The wait for the buyer ran out, also by the time saved with the end.
    assert.equal(provenEnd({ ...row, terminalCause: 'timeout' }, life(status), 4500 + T), undefined);
    assert.equal(provenEnd({ ...row, terminalCause: 'timeout' }, life(status), 4501 + T), 'timeout');
    assert.equal(provenEnd({ ...row, terminalCause: 'timeout', lastClock: 4501 + T }, life(status), at), 'timeout');
    // A broken channel leaves its proof in the talk.
    assert.equal(provenEnd({ ...row, terminalCause: 'channel-failure', contradictions: [{}] }, life(status), at), 'channel-failure');
    assert.equal(provenEnd({ ...row, terminalCause: 'channel-failure', outboxExhausted: true }, life(status), at), 'channel-failure');
    assert.equal(provenEnd({ ...row, contradictions: [{}] }, life(status), at), undefined);
  }
  // Before the talk opened, the entry's own limit counts.
  const entry = { unsigned: { expiresAt: 5200 } };
  assert.equal(provenEnd({ ...row, entry, terminalCause: 'timeout' }, null, 5200), undefined);
  assert.equal(provenEnd({ ...row, entry, terminalCause: 'timeout' }, null, 5201), 'timeout');
});
