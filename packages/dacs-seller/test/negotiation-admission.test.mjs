import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { negotiation, usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks({ relay: true });
const { canonicalize, contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { capture } = await import('@kynesyslabs/dacs/ingress/v1');
const { bindTp1Profile, DACS_SELLER_DISCOVERY_PATH, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { createDiscoveryPublisher } = await import('../src/discovery-document.mjs');
const { createPublicRoutes } = await import('../src/public-routes.mjs');
const { SELLER_CONFIG_FORMAT, SELLER_KEY_FILE } = await import('../src/cli/config.mjs');
const { main } = await import('../src/cli/main.mjs');
const { snapshotTree } = await import('./helpers/status-read-spy.mjs');
const { renderDoctorReport } = await import('../src/cli/doctor.mjs');
const { TEST_CONNECTION, authorityReader } = await import('./helpers/wire-authority-fixture.mjs');
const { createAbandonedPurchaseState } = await import('../src/dacs/abandoned-purchase.mjs');
const { admissionFor } = await import('../src/dacs/negotiation/admission.mjs');
const { createSellerAuthority } = await import('../src/dacs/negotiation/authority.mjs');
const { createTalkReservations } = await import('../src/dacs/negotiation/reservations.mjs');
const { createTalkStore } = await import('../src/dacs/negotiation/store.mjs');
const { readSellerPaymentRecords, savedRequestFor } = await import('../src/dacs/seller-saved-request.mjs');
const { readSellerCapacityReport } = await import('../src/cli/doctor-reports.mjs');
const { world: authorityWorld } = await import('./helpers/negotiation-authority.mjs');
const { B, binding, clear, minute, ok, request, start, units, world } = await import('./helpers/negotiation-places.mjs');

const { createProfileGate } = await import('../../../dist/ingress/v1/profile/gate.js');

const { purchase } = JSON.parse(await readFile(new URL('./fixtures/negotiation/examples.json', import.meta.url)));
const refused = (code) => ({ ok: false, code });
const reviewTarget = row => ({ sequence: 1, hash: null, decisionId: 'review-' + row.jobId,
  revision: row.revision + 1, settingsRevision: row.settingsRevision, lifecycleRevision: null, expiresAt: row.B });
const pointer = ({ jobId }) => ({ jobId, operationId: jobId, agreementHash: sha256Hex(purchase.accepted) });

test('one place serializes first contacts, duplicate admission and a continuation before Vet', async t => {
  const w = await world(t, { maxOpenTalks: 1, maxOpenPerBuyer: 1 });
  const a = request(1);
  const { reserve, reserveTalk } = w.places;
  const create = w.talk.create;
  w.talk.create = async row => { w.events.push('create'); return create(row); };
  const vet = async input => {
    const result = await reserve(input);
    if (result.value?.created) {
      assert.equal((await w.row(input)).B, B);
      w.events.push('vet');
    }
    return result;
  };
  assert.equal(await reserveTalk({ ...a, continuation: true }), false);
  const [first, duplicate, other] = await Promise.all([vet(a), vet(a), vet(request(2))]);
  assert.equal(first.value.created, true);
  assert.equal(duplicate.value?.created, false);
  assert.deepEqual(other, refused('busy'));
  assert.deepEqual(w.events, ['create', 'vet']);
  assert.equal(await reserveTalk({ ...a, continuation: true }), true);
  assert.equal(await reserveTalk({ ...a, continuation: true, contextScopeHash: sha256Hex('other') }), false);
  assert.deepEqual(await reserve({ ...a, listingPin: request(2).listingPin }), refused('changed'));
  const saved = await w.row(a);
  assert.deepEqual(saved.binding, binding(a));
  assert.deepEqual([saved.reservation.at, saved.lastClock, saved.settingsRevision, saved.settings], [start, start, 'one', w.host.settings]);
});

test('one wallet and pair across pins, immutable operations and lower limits across restart', async t => {
  const w = await world(t);
  const a = request(1), other = request(3);
  const [first, sameBuyer] = await Promise.all([w.places.reserve(a), w.places.reserve(request(2, 1))]);
  assert.equal(first.ok, true);
  assert.deepEqual(sameBuyer, refused('busy'));
  assert.deepEqual(await w.places.reserve({ ...request(2), buyer: a.buyer.replace('did:', 'DID:') }), refused('busy'));
  assert.deepEqual(await w.places.reserve({ ...request(2), buyer: a.buyer + '?view=two' }), refused('busy'));
  await w.restart({ readBinding: async input => ok({ ...binding(input), operationId: binding(a).operationId }) });
  assert.deepEqual(await w.places.reserve(other), refused('busy'));
  await w.restart();
  assert.equal(await w.places.reserveTalk(other), true);
  await w.save(other, { reviewTarget: reviewTarget(await w.row(other)) });
  await w.restart({ maxOpenTalks: 1, maxOpenPerBuyer: 1, settingsRevision: 'two' });
  assert.deepEqual(await w.sweep(), [2, 0]);
  assert.equal(await w.places.reserveTalk(a), true);
  assert.equal((await w.row(a)).settingsRevision, 'one');
  assert.deepEqual(await w.places.reserve(request(4)), refused('busy'));
});

test('reservation and first admission enforce the same inclusive seller window', async t => {
  const w = await authorityWorld(t, false);
  const original = JSON.parse(w.live.binding.listingBytes);
  const { timeoutSec } = original.pipeline[0].parameters;
  const earliest = start + 30 * minute + timeoutSec * 1000 + 30_000;
  const latest = start + 120 * minute + 30_000;
  for (const [expiresAt, notAfter, allowed] of [
    [earliest - 1, latest, false], [earliest, latest, true], [latest, latest, true],
    [latest + 1, latest + 1, false], [latest, latest - 1, false],
  ]) {
    const live = structuredClone(w.live), b = live.binding;
    const listing = structuredClone(original);
    listing.validity.notAfter = notAfter;
    b.listingBytes = canonicalize(listing);
    b.listingPin.contentHash = contentHash(listing);
    b.session.expiresAt = expiresAt;
    const row = { ...w.row, binding: b, B: expiresAt - 30 * minute };
    assert.equal(Boolean(admissionFor(w.host, row, live, start)), allowed, 'first admission ' + expiresAt);
    const { buyer, seller, listingPin, jobId, contextScopeHash } = b;
    const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-window-'));
    t.after(() => rm(dataDirectory, { recursive: true, force: true }));
    const { talk } = await createTalkStore({ dataDirectory });
    const places = createTalkReservations(() => null, { now: () => start, talk, settings: live.settings,
      settingsRevision: 'one', maxOpenTalks: 2, maxOpenPerBuyer: 1, readBinding: () => ok(b),
      inspect: () => ok(clear), cleanup() {} });
    const answer = await places.reserve({ buyer, seller, listingPin, jobId, contextScopeHash, continuation: false });
    assert.equal(answer.ok, allowed, JSON.stringify(answer));
    if (!allowed) assert.equal(answer.code, 'late');
    assert.equal((await talk.load('seller', jobId)).status, allowed ? 'ok' : 'missing');
  }
  assert.deepEqual(w.events, []);
});

test('only an authenticated in-time session and complete inventory can start a job', async t => {
  const a = request(1);
  const w = await world(t);
  await w.restart({ readBinding: async input => ok({ ...binding(input), session: { id: 'one' } }) });
  assert.deepEqual(await w.places.reserve(a), refused('missing'));
  await w.restart({ inspect: undefined });
  assert.deepEqual(await w.places.reserve(a), refused('runtime'));
  await w.restart({ maxOpenPerBuyer: 4 });
  assert.deepEqual(await w.places.reserve(a), refused('invalid'));
  await w.restart();
  w.time = B + 1;
  assert.deepEqual(await w.places.reserve(a), refused('late'));
  assert.equal(await w.row(a), undefined);
  w.time = start;
  await w.begin(a);
  const inventory = w.talk.inventory;
  for (const result of [refused('store'), ok([]), ok([{ ...await w.row(a), B: 0 }])]) {
    w.talk.inventory = async () => result;
    assert.deepEqual(await w.places.reserve(request(2)), refused('store'));
    assert.equal(w.places.sessionState(a), null);
  }
  w.talk.inventory = inventory;
  assert.equal(await w.row(request(2)), undefined);
  assert.deepEqual(await w.sweep(), [1, 1]);
});

test('malformed scopes and binding claims refuse only the current request', async t => {
  const a = request(1), other = request(2);
  let claims = {};
  const w = await world(t, { readBinding: async input => ok({ ...binding(input), ...claims }) });
  assert.deepEqual(await w.sweep(), [0, 0]);
  for (const change of [{ extra: undefined }, { extra: NaN }, { extra: 1n },
    { listingPin: { ...a.listingPin, listingId: '\ud800' } }]) {
    assert.deepEqual(await w.places.reserve({ ...a, ...change }), refused('invalid'));
    assert.equal(w.places.sessionState(other), 'aborted-by-self');
  }
  for (claims of [{ buyer: 'bad' }, { seller: 'bad' }, { operationId: '\ud800' }]) {
    assert.deepEqual(await w.places.reserve(a), refused('invalid'));
    assert.equal(w.places.sessionState(other), 'aborted-by-self');
  }
  assert.equal(await w.row(a), undefined);
});

test('only a known fixed purchase uses the ordinary reader during incomplete inventory', async t => {
  const w = await world(t);
  const a = request(1), fixed = { ...request(2), price: purchase.accepted };
  await w.begin(a);
  w.allocate(fixed);
  w.time += 61 * minute;
  await w.restart();
  w.talk.inventory = async () => refused('store');
  assert.deepEqual(await w.places.reserve(request(3)), refused('store'));
  assert.equal(w.places.sessionState({ ...a, price: purchase.accepted }), null);
  assert.equal(w.places.sessionState(request(3)), null);
  w.capacity.releaseTerminalAllocations();
  assert.equal(w.closure(fixed), 'aborted-by-self');
  assert.equal(w.closure(a), undefined);
  assert.equal(w.capacity.capacityReport().allotted, units);
});

test('late evidence keeps its job counted and a late binding grants no reservation', async t => {
  const a = request(1), b = request(2);
  const w = await world(t);
  await w.begin(a);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const port of ['inspect', 'readBinding']) {
    const entered = Promise.withResolvers(), delayed = Promise.withResolvers();
    await w.restart({ [port]: () => { entered.resolve(); return delayed.promise; } });
    const waiting = port === 'inspect' ? w.places.sweep() : w.places.reserve(b);
    await entered.promise;
    t.mock.timers.tick(10_001);
    delayed.resolve(port === 'inspect' ? ok({ ...clear, terminalCause: 'aborted' }) : ok(binding(b)));
    assert.deepEqual(await waiting, port === 'inspect' ? ok({ used: 1, limit: 3 }) : refused('unknown'));
    assert.equal(w.closure(a), undefined);
    assert.equal(await w.row(b), undefined);
  }
  await w.restart();
  assert.equal(await w.places.reserveTalk(b), true);
});

test('unverified creates and invalid saved settings hold the inventory', async t => {
  const w = await world(t);
  const a = request(1);
  for (const status of ['existing', 'conflict']) {
    w.talk.create = async row => ({ status, record: { ...row, revision: 1 } });
    assert.deepEqual(await w.places.reserve(a), refused('store'));
    assert.equal(w.places.sessionState(request(2)), null);
  }
  await w.restart({ settings: true });
  assert.deepEqual(await w.places.reserve(a), refused('invalid'));
  await w.restart();
  await w.begin(a);
  const row = await w.row(a);
  for (const changes of [{ settings: 'bad' }, { closedAt: start + 1 }]) {
    w.talk.inventory = async () => ok([{ ...row, ...changes }]);
    assert.deepEqual(await w.places.sweep(), refused('store'));
  }
});

test('expiry alone cannot free a place when only the proof of no issue is missing', async t => {
  const w = await world(t);
  const a = request(1);
  assert.equal(await w.places.reserveTalk(a), true);
  w.time = B + 1;
  for (const noIssue of [undefined, false]) {
    w.proofs.set(a.jobId, ok({ ...clear, noIssue }));
    const swept = await w.places.sweep();
    assert.equal(swept.value.used, 1);
    assert.equal((await w.row(a)).terminalCause, undefined);
    assert.deepEqual(w.events, []);
  }
});

function proveEnd(w, input, terminalCause) {
  w.proofs.set(input.jobId, ok({ ...clear, terminalCause }));
}

test('status and approvals count the same places as a sweep across mixed saved endings', async t => {
  const w = await world(t);
  const { dataDirectory } = w;
  const config = { format: SELLER_CONFIG_FORMAT, dataDirectory, keyPath: join(dataDirectory, SELLER_KEY_FILE),
    rpcUrl: null, publicOrigin: null, listener: null, directoryOrigin: null, listing: null, service: null, sellerApproval: null, negotiation };
  await writeFile(join(dataDirectory, 'seller.json'), JSON.stringify(config));
  const command = async (...args) => {
    let output = '';
    const code = await main([...args, '--data-dir', dataDirectory], { stdout: { write(text) { output += text; } } });
    assert.equal(code, 0);
    return output;
  };
  const a = request(1), b = request(2);
  await w.begin(a);
  await w.begin(b);
  await w.save(a, { terminalCause: 'aborted' });
  await w.save(b, { terminalCause: 'aborted' });
  proveEnd(w, a, 'aborted');
  for (const used of [1, 0]) {
    if (!used) proveEnd(w, b, 'aborted');
    assert.deepEqual(await w.places.sweep(), ok({ used, limit: 3 }));
    const root = join(dataDirectory, 'seller', 'negotiation');
    const before = snapshotTree(root);
    assert.ok((await command('status')).includes('talks: ok open=' + used + ' questions=0 held=0 places=' + used + ' of 3'));
    assert.equal(JSON.parse(await command('approvals', 'list')).talks.open, used);
    assert.deepEqual(snapshotTree(root), before);
  }
});

test('uncertain attempts and review keep their place through expiry until proof permits one release', async t => {
  const a = request(1), b = request(2);
  const w = await world(t, { maxOpenTalks: 1, maxOpenPerBuyer: 1,
    readBinding: async input => ok(input.jobId === b.jobId ? { ...binding(input), session: { id: 'next', expiresAt: B + 60 * minute } } : binding(input)) });
  await w.begin(a);
  await w.save(a, { reviewTarget: reviewTarget(await w.row(a)) });
  w.time = B;
  assert.deepEqual(await w.sweep(), [1, 1]);
  assert.equal((await w.row(a)).lastClock, B);
  w.time++;
  for (const proof of [refused('unknown'), ...[{ openAttempt: true }, { noIssue: false }, { commitmentWork: true },
    { payment: true }, { payment: undefined }].map(change => ok({ ...clear, ...change }))]) {
    w.proofs.set(a.jobId, proof);
    assert.deepEqual(await w.places.reserve(b), refused('busy'));
    assert.equal(await w.places.reserveTalk(a), false);
    assert.equal(w.closure(a), undefined);
  }
  await w.restart();
  w.proofs.clear();
  assert.equal(await w.places.reserveTalk(b), true);
  assert.equal((await w.row(a)).terminalCause, 'late');
  assert.equal(w.closure(a), 'negotiate-failed');
  // Later inspections need their own confirmation of the saved end.
  assert.deepEqual(await w.places.sweep(), ok({ used: 2, limit: 1 }));
  proveEnd(w, a, 'late');
  assert.deepEqual(await w.sweep(), [1, 0]);
  assert.deepEqual(await w.sweep(), [1, 0]);
  assert.equal((await w.row(a)).revision, 3);
  assert.deepEqual(w.events, ['cleanup']);
});

test('both places return on every unpaid ending including a local end and a decline at minute fifteen', async t => {
  const w = await world(t);
  const empty = await w.sweep();
  assert.deepEqual(empty, [0, 0]);
  let index = 0;
  for (const cause of ['rejected', 'aborted', 'timeout', 'late', 'max-turns', 'channel-failure', 'stopped', 'denied']) {
    const input = request(++index, 1);
    await w.begin(input);
    assert.deepEqual(await w.sweep(), [1, 1]);
    w.time = start + 15 * minute;
    if (cause === 'stopped') await w.save(input, { stopped: true });
    else if (cause === 'channel-failure') await w.save(input, { terminalCause: cause });
    if (cause === 'channel-failure') {
      await w.restart();
      assert.deepEqual(await w.sweep(), [1, 1]);
      assert.equal(w.closure(input), undefined);
    }
    if (cause !== 'stopped') proveEnd(w, input, cause);
    assert.deepEqual(await w.places.sweep(), ok({ used: 0, limit: 3 }), cause);
    assert.equal(w.closure(input), 'negotiate-failed');
    assert.equal(w.capacity.capacityReport().allotted, 0);
    assert.equal((await w.row(input)).terminalCause, cause);
    await w.restart();
    assert.deepEqual(await w.sweep(), empty);
    assert.equal(await w.places.reserveTalk(input), false);
    assert.equal((await w.places.reserve(input)).value.terminalCause, cause);
  }
});

test('a verified local ending stands alongside a different unpaid peer ending', async t => {
  const w = await world(t);
  const a = request(1);
  await w.begin(a);
  await w.save(a, { terminalCause: 'channel-failure' });
  await w.restart();
  proveEnd(w, a, 'aborted');
  assert.deepEqual(await w.sweep(), [1, 1]);
  assert.equal(w.closure(a), undefined);
  assert.deepEqual(await w.places.reserve(a), refused('unknown'));
  assert.equal((await w.row(a)).terminalCause, 'channel-failure');
  proveEnd(w, a, 'channel-failure');
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.equal((await w.row(a)).terminalCause, 'channel-failure');
  assert.equal(w.closure(a), 'negotiate-failed');
  const b = request(2);
  await w.begin(b);
  // A peer abort ends an open talk. It cannot change a closed deal.
  const before = await w.row(b);
  assert.equal((await w.talk.compareAndSwap('seller', b.jobId, before.revision, {
    ...before, ...closedTalk(b, start), revision: before.revision + 1, terminalCause: 'aborted', stopped: true,
  })).status, 'corrupt');
  await w.save(b, { terminalCause: 'aborted', stopped: true });
  proveEnd(w, b, 'aborted');
  w.time = B + 21 * minute + 1;
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.equal((await w.row(b)).terminalCause, 'aborted');
});

test('cleanup preserves a durable unpaid closure and refuses an incompatible observation', async t => {
  const w = await world(t);
  const a = request(1);
  await w.begin(a);
  await w.save(a, { terminalCause: 'denied' });
  proveEnd(w, a, 'denied');
  w.internal.db.prepare('INSERT INTO kit_terminal_closures VALUES (?, ?, ?, ?)').run(a.jobId, 'vet-failed', start, 'session-observer');
  await w.restart();
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.equal(w.closure(a), 'vet-failed');
  assert.equal(await w.places.reserveTalk(request(2)), true);
  assert.deepEqual(w.events, ['cleanup']);
  for (const observed of ['finalised', 'pending', null]) {
    await w.restart({ cleanup: () => observed });
    assert.deepEqual(await w.places.sweep(), refused('store'));
  }
});

test('elapsed time and saved time bound reservations when the wall clock moves back', async t => {
  const proof = jobId => {
    const saved = w.proofs.get(jobId);
    return saved?.ok === true && saved.value.noIssue === true ? saved.value : null;
  };
  const w = await world(t, {
    wireOperationView: ({ jobId }) => proof(jobId)?.openAttempt === false ? { state: 'none' } : null,
    retainsCommitmentWork: jobId => proof(jobId)?.commitmentWork,
    holdsPayment: jobId => proof(jobId)?.payment,
  });
  const a = request(1);
  await w.begin(a);
  w.time = B - minute;
  w.elapsed = B - start;
  assert.equal(await w.places.reserveTalk(a), true);
  assert.equal((await w.row(a)).lastClock, B);
  w.elapsed++;
  assert.deepEqual(await w.places.reserve(request(2)), refused('late'));
  assert.equal(await w.row(request(2)), undefined);
  assert.equal((await w.row(a)).lastClock, B + 1);
  assert.equal(w.closure(a), 'negotiate-failed');
  w.internal.retireSlots(w.time);
  assert.equal(w.store.jobSlotReleased(a.jobId), false);
  proveEnd(w, a, 'late');
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.equal(w.store.jobSlotReleased(a.jobId), true);
  w.elapsed = 0;
  await w.restart();
  assert.equal(w.store.jobSlotReleased(a.jobId), true);
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.equal(w.store.jobSlotReleased(a.jobId), true);
  w.elapsed = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(await w.places.reserve(request(3)), refused('invalid'));
});

function closedTalk(a, closedAt, agreementHash = pointer(a).agreementHash) {
  const agreementApproval = { agreementHash, generatedAt: closedAt };
  const agreement = { bytes: 'agreement', domain: 'test', signer: a.seller ?? a.binding.seller, signature: 'signed',
    target: agreementApproval, approval: agreementApproval };
  return { agreementApproval, signatureSlots: { ...a.signatureSlots, agreement }, closedAt };
}

test('both session readers protect live talks and the inclusive commitment request wait', async t => {
  const a = request(1);
  const w = await world(t);
  await w.begin(a);
  w.time += 61 * minute;
  assert.deepEqual(await w.sweep(), [1, 1]);
  const ordinary = createAbandonedPurchaseState({ admissionRecord: () => ({ state: 'settled', admittedAt: start }),
    operationState: () => 'none', retainsOrder: () => false, retainsCommitmentWork: () => false, holdsPayment: () => false,
    agreementDeadline: () => null, now: () => w.time });
  assert.equal(createTalkReservations(ordinary).sessionState(a), 'aborted-by-self');
  w.ordinary = ordinary;
  await w.restart();
  assert.equal(w.places.sessionState(a), null);
  assert.deepEqual(await w.sweep(), [1, 1]);
  assert.equal(w.places.sessionState(request(2)), 'aborted-by-self');
  const closedAt = start + 70 * minute;
  w.time = closedAt;
  await w.save(a, closedTalk(a, closedAt));
  await w.restart();
  w.time = B + 1;
  assert.equal(await w.places.reserveTalk({ ...a, continuation: true }), true);
  w.time = B + 21 * minute;
  assert.equal(await w.places.reserveTalk(a), true);
  assert.deepEqual(await w.sweep(), [1, 1]);
  assert.equal(w.closure(a), undefined);
  w.time++;
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.equal((await w.row(a)).closedAt, closedAt);
});

test('a pointer releases the talk while the purchase waits for proof of no issue', async t => {
  const w = await world(t);
  const a = request(1);
  await w.begin(a);
  await w.save(a, closedTalk(a, start));
  await w.save(a, { purchase: pointer(a) });
  await w.restart();
  w.time = B + 21 * minute;
  assert.deepEqual(await w.sweep(), [0, 1]);
  w.time = B + 30 * minute + 1;
  for (const change of [{ noIssue: false }, { openAttempt: true }, { commitmentWork: true }, { payment: true }, { payment: undefined }]) {
    w.proofs.set(a.jobId, ok({ ...clear, ...change }));
    assert.deepEqual(await w.sweep(), [0, 1]);
    assert.equal(w.closure(a), undefined);
  }
  w.proofs.clear();
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.equal(w.closure(a), 'negotiate-failed');
  const final = await w.row(a);
  assert.equal(final.terminalCause, undefined);
  assert.deepEqual(final.purchase, pointer(a));
  await w.restart();
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.deepEqual(await w.row(a), final);
});

test('a commitment without payment retains only the purchase through all deadlines and restart', async t => {
  const w = await world(t);
  const a = request(1);
  await w.begin(a);
  w.time = start + 61 * minute;
  assert.deepEqual(await w.sweep(), [1, 1]);
  w.time = start + 70 * minute;
  await w.save(a, closedTalk(a, w.time));
  assert.deepEqual(await w.sweep(), [1, 1]);
  await w.save(a, { purchase: pointer(a) });
  assert.deepEqual(await w.sweep(), [0, 1]);
  const commitment = await w.commit(a, purchase.amountOs);
  await w.restart();
  for (const time of [B + 1, B + 30 * minute + 1, commitment.deadline + 1]) {
    w.time = time;
    assert.deepEqual(await w.sweep(), [0, 1]);
    assert.equal(w.closure(a), undefined);
    assert.equal(w.store.jobSlotReleased(a.jobId), false);
    assert.deepEqual(w.commitment(a), commitment);
  }
  assert.equal(await w.places.reserveTalk(a), false);
  assert.equal(w.capacity.capacityReport().allotted, units);
});

async function publicReadiness(t, w, { seller, listingPin }) {
  const readiness = { current: w.readiness };
  const local = () => ({ ...TEST_CONNECTION });
  const profile = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: local(), readAuthority: authorityReader() });
  const discovery = createDiscoveryPublisher({ seller, listingPin, readiness, binding: profile, local,
    publicOrigin: 'https://seller.example.invalid', now: () => w.time, monotonicNow: () => w.elapsed,
    readSigner: async () => ({ sign: async () => new Uint8Array(64) }) });
  t.after(() => discovery.close());
  const routes = createPublicRoutes({ readiness, discovery, listingPin });
  return async ready => {
    const expected = { ready, causes: ready ? [] : ['kit_capacity_drain'] };
    const answer = await routes.answer('/ready');
    assert.equal(answer.status, ready ? 200 : 503);
    assert.deepEqual(JSON.parse(answer.bytes), expected);
    const status = await routes.answer('/status');
    assert.equal(status.status, 200);
    const body = JSON.parse(status.bytes);
    assert.deepEqual({ ready: body.ready, causes: body.causes }, expected);
    const document = await routes.answer(DACS_SELLER_DISCOVERY_PATH);
    assert.equal(document.status, 200);
    assert.equal(JSON.parse(document.bytes).payload.ready, ready);
  };
}

test('unit and journal limits drain readiness while the job limit alone leaves discovery ready', async t => {
  const w = await world(t, { maxReservationUnits: 2 * units });
  const a = request(1), running = request(2);
  const checkPublic = await publicReadiness(t, w, a);
  await w.begin(a);
  await w.save(a, closedTalk(a, start));
  await w.save(a, { purchase: pointer(a) });
  await w.commit(a, purchase.amountOs);
  await w.restart();
  await w.sweep();
  w.ordinary = () => null;
  w.allocate(running);
  assert.deepEqual(w.readiness(), { ready: false, causes: ['kit_capacity_drain'] });
  await checkPublic(false);
  w.consistent();
  t.mock.method(Date, 'now', () => w.time + minute);
  const doctor = readSellerCapacityReport(w.dataDirectory, { maxRecords: 2 * units });
  assert.equal(doctor.allotted, 2 * units);
  assert.deepEqual(doctor.allocations[0], { jobId: a.jobId, ageMs: minute });
  let output = '';
  const item = doctor.allocations.map(allocation => ({ kind: 'allocation', ...allocation }));
  renderDoctorReport([{ name: 'readiness', status: 'PASS', evidence: { used: doctor.used, allotted: doctor.allotted, item } }],
    { write: line => { output += line; } });
  assert.ok(output.includes('used=0 allotted=136'));
  for (const { jobId } of [a, running]) assert.ok(output.includes('kind=allocation jobId=' + jobId + ' ageMs=60000'));
  for (const input of [request(3), { ...request(4), price: purchase.accepted }]) {
    assert.throws(() => w.allocate(input), { code: 'seller_not_ready', status: 503 });
  }
  await w.restart({ maxReservationUnits: 3 * units });
  await checkPublic(true);
  w.ordinary = ({ jobId }) => jobId === running.jobId ? 'finalised' : null;
  assert.deepEqual(await w.sweep(), [0, 1]);
  assert.equal(w.closure(running), 'finalised');
  assert.equal(w.readiness().ready, true);
  await w.restart({ journalRoom: { bindOpenOrders() {}, fitsNewOrder: () => false } });
  assert.deepEqual(w.readiness(), { ready: false, causes: ['kit_capacity_drain'] });
  await checkPublic(false);
  assert.throws(() => w.allocate(request(3)), { code: 'seller_not_ready', status: 503 });
  await w.restart({ maxJobs: 1, maxReservationUnits: 4 * units });
  for (const input of [request(3), { ...request(4), price: purchase.accepted }]) {
    assert.throws(() => w.allocate(input), { code: 'peer_job_capacity', status: 503 });
  }
  assert.equal(w.readiness().ready, true);
  await checkPublic(true);
});

test('restart before and after each durable write recovers a single reservation, end and cleanup', async t => {
  const a = request(1);
  for (const cut of ['before-create', 'after-create', 'before-end', 'after-end', 'before-cleanup', 'after-cleanup']) {
    const w = await world(t);
    const interrupt = (owner, name, point) => {
      const original = owner[name];
      owner[name] = async (...args) => {
        if (cut === 'before-' + point) throw new Error(cut);
        const result = await original(...args);
        if (cut === 'after-' + point) throw new Error(cut);
        return result;
      };
    };
    interrupt(w.talk, 'create', 'create');
    if (cut.endsWith('create')) {
      assert.deepEqual(await w.places.reserve(a), refused('store'));
      await w.restart();
      assert.equal((await w.places.reserve(a)).value.created, cut === 'before-create');
      assert.deepEqual(await w.sweep(), [1, 0]);
      continue;
    }
    await w.begin(a);
    w.proofs.set(a.jobId, ok({ ...clear, terminalCause: 'aborted' }));
    interrupt(w.talk, 'compareAndSwap', 'end');
    const observe = w.internal.sessionState;
    w.internal = { ...w.internal, sessionState(target, source) {
      if (cut === 'before-cleanup') throw new Error(cut);
      const state = observe(target, source);
      if (cut === 'after-cleanup') throw new Error(cut);
      return state;
    } };
    assert.deepEqual(await w.places.sweep(), refused('store'));
    assert.equal((await w.row(a)).revision, cut === 'before-end' ? 0 : 1);
    assert.equal(w.closure(a), cut === 'after-cleanup' ? 'negotiate-failed' : undefined);
    await w.restart();
    assert.deepEqual(await w.sweep(), [0, 0]);
    assert.equal(w.closure(a), 'negotiate-failed');
    assert.equal((await w.row(a)).revision, 1);
  }
});

test('a different saved entry slot blocks signing before the key pass', async t => {
  const w = await authorityWorld(t);
  await w.entry();
  w.cut = 'after reserve';
  assert.equal((await w.sign()).ok, false);
  w.cut = null;
  await w.restart();
  const load = w.talk.load;
  w.talk.load = async (...args) => {
    const loaded = await load(...args);
    loaded.record.signatureSlots.entry.bytes += 'different';
    return loaded;
  };
  assert.deepEqual(await w.sign(), refused('changed'));
  assert.deepEqual(w.events, ['reserve']);
  assert.equal(w.row.signatureSlots.entry.signature, undefined);
});

test('loss of authority inside the signing pass leaves the reserved slot unsigned', async t => {
  const w = await authorityWorld(t);
  await w.entry();
  w.beforeKey = () => { w.live.kill = true; };
  assert.deepEqual(await w.sign(), refused('denied'));
  assert.deepEqual(w.events, ['reserve', 'pass']);
  assert.equal(w.row.signatureSlots.entry.signature, undefined);
});

test('both current passes and every saved admission fact are required again for entry and release', async t => {
  const w = await authorityWorld(t, false);
  assert.equal(w.allowed(), false);
  const { live } = w;
  const { mutual } = live.decision;
  live.decision.mutual = null;
  assert.equal((await w.admit()).ok, false);
  assert.equal(w.row.admission, undefined);
  live.decision.mutual = mutual;
  assert.equal((await w.admit()).ok, true);
  assert.equal((await w.admit()).ok, true);
  assert.equal(w.enabled, 1);
  assert.equal(w.allowed(), true);
  await w.entry();
  assert.equal((await w.sign()).ok, true);
  w.events.length = 0;
  const send = () => { if (w.allowed()) w.events.push('send'); };
  const omit = async (object, name) => {
    const value = object[name];
    delete object[name];
    assert.equal(w.allowed(), false, name);
    assert.equal((await w.sign()).ok, false, name);
    send();
    object[name] = value;
  };
  for (const object of [live.binding, live.binding.session, live.binding.listingPin, live.binding.versions,
    live.binding.rail, live.facts, live.facts.saved, live.facts.admission, live.facts.payment, live.sessionAdmission,
    live.local, live.decision, mutual, ...Object.values(mutual), ...Object.values(mutual).flatMap(side => [side.record, side.receipt])]) {
    for (const name of Object.keys(object)) await omit(object, name);
  }
  for (const name of ['settled', 'authenticated', 'bundlesVerified', 'listingVerified', 'requestVerified', 'revoked', 'liveChain',
    'otherExecution', 'commitment', 'sellerListed', 'peer']) await omit(live, name);
  for (const [object, name, changed] of [
    [live.decision, 'mutual', null], [live.decision, 'refusal', 'held'], [live.facts.payment, 'started', { jobId: w.row.jobId }],
    [live, 'revoked', true], [live, 'sellerListed', false], [live, 'otherExecution', true], [live, 'commitment', true],
    [live, 'liveChain', 'other'], [live.facts.saved, 'bytes', Buffer.from('other')],
    [mutual.buyerAboutSeller.record.signature, 'signer', live.binding.seller],
    [mutual.sellerAboutBuyer.record, 'overallDecision', 'fail'], [live.binding, 'item', 'other'],
    [live.binding, 'payFeeCeilingOs', '200'], [live.binding, 'listingBytes', live.binding.listingBytes + ' '],
    [live.binding, 'operationId', 'other'], [w, 'at', live.binding.checkDeadline], [w, 'listed', false],
  ]) {
    const prior = object[name];
    object[name] = changed;
    assert.equal(w.allowed(), false, name);
    send();
    object[name] = prior;
  }
  assert.deepEqual(w.events, []);
  const socket = { action: 'history', live: true, session: sha256Hex('socket'), peerKey: live.binding.buyer.slice(-64),
    nodeKey: sha256Hex('node'), l2psUid: 'dacs-p2-testnet', timestamp: w.at };
  w.live.socket = socket;
  w.kind = 'proof';
  w.bytes = Buffer.from(['l2ps-im:v2', 'history', '0x' + socket.nodeKey, socket.session, socket.l2psUid, socket.peerKey, w.at].join(':'));
  w.approved = {};
  assert.equal((await w.sign()).ok, true);
  w.listed = false;
  assert.equal(w.allowed(), false);
  assert.equal((await w.sign()).ok, false);
  w.listed = true;
  send();
  assert.deepEqual(w.events, ['reserve', 'pass', w.bytes.toString(), 'attach', 'send']);
  assert.equal(w.enabled, 1);

  const origRead = w.host.ownList.read;
  w.host.ownList.read = () => undefined;
  assert.equal(w.allowed(), false);
  w.host.ownList.read = origRead;

  const savedAt = w.at;
  w.at = w.row.lastClock - 1;
  assert.equal(w.allowed(), false);
  w.at = savedAt;

  await w.save(closedTalk(w.row, w.at));
  w.at = w.row.B + 1_260_000;
  assert.equal(w.allowed(), true);
  w.at = w.row.B + 1_260_001;
  assert.equal(w.allowed(), false);
});

test('changed saved admission facts and mismatched item refuse while listing validity bounds hold', async t => {
  const w = await authorityWorld(t, true);
  const { mutual } = w.live.decision;
  const altered = structuredClone(mutual);
  altered.sellerAboutBuyer.checked = 'other';
  w.live.decision.mutual = altered;
  w.live.decision.pair = altered;
  assert.equal(w.allowed(), false);
  w.live.decision.mutual = mutual;
  w.live.decision.pair = mutual;
  assert.equal(w.allowed(), true);

  const mismatchedItem = structuredClone(w.live.binding);
  mismatchedItem.item = mismatchedItem.item + ' other';
  const saved = w.row;
  const mismatched = { ...saved, binding: mismatchedItem };
  assert.equal((await w.talk.compareAndSwap('seller', saved.jobId, saved.revision,
    { ...mismatched, revision: saved.revision + 1 })).status, 'corrupt');
  // Inject the same wrong item at both readers to exercise the Listing check.
  w.row = mismatched;
  w.live.binding = mismatchedItem;
  assert.equal(w.allowed(), false);
  assert.deepEqual((await w.talk.load('seller', saved.jobId)).record, saved);

  const noEndWorld = await authorityWorld(t, false);
  const listing = JSON.parse(noEndWorld.live.binding.listingBytes);
  if (listing.validity.notAfter !== undefined) {
    const end = Math.min(listing.validity.notAfter, noEndWorld.row.B);
    assert.equal((await noEndWorld.admit()).ok, true);
    const savedAt = noEndWorld.at;
    noEndWorld.at = end;
    assert.equal(noEndWorld.allowed(), end <= listing.validity.notAfter && end < noEndWorld.live.binding.checkDeadline);
    noEndWorld.at = listing.validity.notAfter + 1;
    assert.equal(noEndWorld.allowed(), false);
    noEndWorld.at = savedAt;
  } else {
    assert.equal((await noEndWorld.admit()).ok, true);
  }
});

test('one durable admission survives either side of the write and two restarts', async t => {
  for (const edge of ['before', 'after']) {
    const w = await authorityWorld(t, false);
    w.cut = edge + ' admit';
    assert.equal((await w.admit()).ok, false);
    w.cut = null;
    await w.restart();
    assert.equal(w.allowed(), edge === 'after');
    assert.equal((await w.admit()).ok, true);
    await w.restart();
    assert.equal(w.allowed(), true);
    assert.deepEqual(w.events, ['admit']);
    assert.equal(w.row.revision, 1);
  }
});

test('closed talk accepts only late or stopped without a purchase during sweep', async t => {
  for (const cause of ['late', 'stopped']) {
    const w = await world(t);
    const a = request(1);
    await w.begin(a);
    const closedAt = start + 70 * minute;
    w.time = closedAt;
    await w.save(a, closedTalk(a, closedAt));
    if (cause === 'late') w.time = B + 21 * minute + 1;
    await w.save(a, { terminalCause: cause });
    proveEnd(w, a, cause);
    await w.restart();
    assert.deepEqual(await w.sweep(), [0, 0]);
    const saved = await w.row(a);
    assert.equal(saved.closedAt, closedAt);
    assert.equal(saved.terminalCause, cause);
  }

  for (const patch of [
    { terminalCause: 'aborted' },
    { terminalCause: 'late', purchase: pointer(request(1)) },
  ]) {
    const w = await world(t);
    const a = request(1);
    await w.begin(a);
    w.time = start + 70 * minute;
    await w.save(a, closedTalk(a, w.time));
    if (patch.purchase) await w.save(a, { purchase: patch.purchase });
    await w.save(a, { terminalCause: patch.terminalCause });
    await w.restart();
    assert.deepEqual(await w.places.sweep(), refused('store'));
  }
});

test('pre-issue check accepts only this job saved commitment intent with the commitment reader and profile gate', async t => {
  const base = await authorityWorld(t, false);
  const { live } = base;
  const { jobId, buyer, seller, versions, listingPin, contextScopeHash } = live.binding;
  const otherJob = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const tx = sha256Hex('tx');
  const settlement = `demos:${tx}`;
  const realGate = createProfileGate({
    active: { id: versions.id, revision: versions.revision, base: versions.base, modules: versions.modules, recordWrites: versions.recordWrites },
    declared: [versions],
    kept: [],
    earlierRevisions: [],
    refusedChainIdentities: [],
  });
  const payload = { jobId, buyer, seller, profile: versions };
  const sig = 'A'.repeat(86);
  const header = Buffer.from(JSON.stringify({ payload, signature: sig })).toString('base64url');
  const realSaved = savedRequestFor(live.local.policyDigest, { payload, delegation: null }, header);
  const realPeer = capture(new Uint8Array(Buffer.from(canonicalize({ payload, signature: sig })))).value;
  live.binding = { ...live.binding, requestHash: realSaved.hash };
  live.facts.saved = realSaved;
  live.peer = realPeer;

  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-intent-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const { talk: rawTalk, lifecycle } = await createTalkStore({ dataDirectory });
  let row;
  const talk = {
    ...rawTalk,
    async compareAndSwap(...args) {
      const result = await rawTalk.compareAndSwap(...args);
      if (result.status === 'written') row = result.record;
      return result;
    },
  };
  const places = createTalkReservations(() => null, {
    now: base.host.now, talk, settings: live.settings, settingsRevision: 'one',
    maxOpenTalks: 2, maxOpenPerBuyer: 1, readBinding: () => ok(live.binding), inspect: () => null, cleanup() {},
  });
  assert.equal(await places.reserveTalk({ buyer, seller, jobId, listingPin, contextScopeHash, continuation: false }), true);
  row = (await talk.load('seller', jobId)).record;
  const save = async patch => {
    const next = { ...row, ...patch, revision: row.revision + 1 };
    assert.equal((await talk.compareAndSwap('seller', jobId, row.revision, next)).status, 'written');
  };
  const makeHost = (profileGate = realGate) => ({
    ...base.host, talk, lifecycle, profileGate, read: () => row,
    readPayment: () => live.facts.payment, readSavedRequest: () => live.facts,
    current: () => ok({ ...live, revision: { talk: row.revision, lifecycle: null } }),
  });
  let gate = createSellerAuthority(makeHost());
  assert.deepEqual(await gate.admit(jobId), ok(true));
  row = (await talk.load('seller', jobId)).record;

  const readPayment = overrides => readSellerPaymentRecords({
    jobId,
    retainsCommitmentWork: () => true,
    hasFinalizedCommitment: () => false,
    commitmentProvenUnsigned: async () => false,
    retainsPaymentWork: () => false,
    settlementBoundTo: () => false,
    paymentInfo: () => null,
    settlementJob: () => null,
    inspectPermit: async () => ({ status: 'invalid' }),
    ...overrides,
  });
  const ownIntent = await readPayment({});
  assert.deepEqual(ownIntent, { started: { jobId }, proof: null });

  const rawVerify = realGate.verify({
    jobId, buyer, seller, role: 'seller', local: live.local, peer: realPeer,
    saved: realSaved, jobSaved: true, payment: ownIntent, admission: live.facts.admission,
  });
  assert.equal(rawVerify.ok, true);
  assert.equal(rawVerify.value.scope, 'read-back');

  const purchase = { jobId, operationId: jobId, agreementHash: sha256Hex('closed') };
  await save(closedTalk(row, base.at, purchase.agreementHash));
  live.facts.payment = ownIntent;
  assert.equal(gate.talkAllowed(jobId), false);

  const closed = row;
  const other = { ...closed, purchase: { ...purchase, jobId: otherJob } };
  assert.equal((await talk.compareAndSwap('seller', jobId, closed.revision,
    { ...other, revision: closed.revision + 1 })).status, 'corrupt');
  row = other;
  assert.equal(gate.talkAllowed(jobId), false);
  row = closed;

  await save({ purchase });
  assert.equal(gate.talkAllowed(jobId), true);

  gate = createSellerAuthority(makeHost({
    ...realGate,
    verify: input => ({ ok: true, value: { ...realGate.verify(input).value, scope: 'read-back' } }),
  }));
  assert.equal(gate.talkAllowed(jobId), false);
  gate = createSellerAuthority(makeHost());

  live.commitment = true;
  assert.equal(gate.talkAllowed(jobId), false);
  live.commitment = undefined;
  assert.equal(gate.talkAllowed(jobId), false);
  live.commitment = false;

  const paid = await readPayment({
    retainsPaymentWork: () => true,
    settlementBoundTo: () => true,
    settlementJob: id => (id === settlement ? jobId : null),
    paymentInfo: () => ({ settlementId: settlement, permitId: 'p1', txHash: tx }),
    inspectPermit: async () => ({ status: 'already-consumed', claim: { jobId } }),
  });
  const unknownProof = await readPayment({ retainsPaymentWork: () => true });
  const badStarted = await readPayment({ retainsCommitmentWork: () => 'bad' });
  const noIntent = await readPayment({ retainsCommitmentWork: () => false });

  for (const payment of [
    { started: { jobId: otherJob }, proof: null },
    { started: { jobId, extra: 1 }, proof: null },
    { started: null, proof: { jobId, txHash: tx } },
    paid,
    unknownProof,
    badStarted,
  ]) {
    live.facts.payment = payment;
    assert.equal(gate.talkAllowed(jobId), false, JSON.stringify(payment));
  }

  live.facts.payment = noIntent;
  assert.deepEqual(noIntent, { started: null, proof: null });
  assert.equal(gate.talkAllowed(jobId), true);
});

test('a later talk stop preserves both places through the commitment wait', async t => {
  const w = await world(t);
  const a = request(1);
  await w.begin(a);
  const closedAt = start + 70 * minute;
  w.time = closedAt;
  await w.save(a, closedTalk(a, closedAt));
  await w.save(a, { stopped: true });
  await w.restart();
  w.time = B + 21 * minute;
  assert.deepEqual(await w.sweep(), [1, 1]);
  assert.equal(w.closure(a), undefined);
  assert.equal(await w.places.reserveTalk({ ...a, continuation: true }), true);
  w.time++;
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.equal((await w.row(a)).terminalCause, 'late');
});
