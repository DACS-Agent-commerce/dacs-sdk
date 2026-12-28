// The seller host's Vet evidence for a fenced context row, on the composed host (`startSellerHost`). Compensation reads the row's two Vet
// addresses through the operator's artifact anchor: an address with no write, a Vet that landed (a present readback whose receipt is
// finalized and verifies) and a Vet the node refused that can never land end the row and release its slot; any other answer keeps the row
// compensating with its slot. Each way a row is fenced is covered: the startup sweep, a delegated request's fence at its expiry plus the
// 30,000 ms grace, a direct request's fence 300,000 ms after its admission, and a provider that fails by itself after a Vet write. The
// anchor is the fixture's local anchor answering the Vet addresses as the stock anchor does; the requests are signed HTTP exchanges over loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { contentHash } from '@kynesyslabs/dacs';
import { deadRefusedCreate, provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import '../../dacs-client/test/helpers/effect-boundary-fixture.mjs';
import { NEVER_DISPATCHED } from '../src/devnet-demo/withheld-vet.mjs';
import { keepVetCleanupReads } from '../src/devnet-demo/vet-cleanup-read.mjs';
import { contextHostFixture } from './helpers/host-context-client.mjs';
import { ADDRESS, VET, vetHostProcess, vetProvider } from './helpers/host-context-vet-fixture.mjs';
import { signAnchorWrite } from './helpers/local-anchor-fixture.mjs';
import { JOB, NOW, seller } from './helpers/protocol-fixture.mjs';

const SWEEP_INTERVAL_MS = 60_000, CONTEXT_DEADLINE_MS = 240_000;
const DELEGATION_LIFETIME_MS = 3_600_000, DELEGATION_GRACE_MS = 30_000, DIRECT_LIFETIME_MS = 300_000;
// The last statement of a sweep pass: its slot retirement read.
const SWEEP_END_SQL = /SELECT job FROM \(SELECT jobId AS job FROM kit_context_admissions WHERE state = 'settled'/;

const flush = async () => { for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve)); };
// Waits for `entered`, and fails at once when the request ends first.
const reached = (entered, request) => Promise.race([entered.promise, request.then((answer) => { throw new Error(`TEST the request ended before the work was reached: ${answer.status} ${answer.text}`); })]);
async function until(predicate, what) {
  for (let waited = 0; waited < 20_000; waited += 5) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`TEST timed out waiting for ${what}`);
}

/** The job's admission row state, its private record and its allocation state, as the host's store holds them. */
function storeState(directory) {
  const db = new Database(join(directory, 'transport', 'transport.sqlite'), { readonly: true });
  try {
    const row = db.prepare('SELECT state, record FROM kit_context_admissions WHERE jobId = ?').get(JOB);
    const allocation = db.prepare('SELECT state, rev FROM kit_allocations WHERE jobId = ?').get(JOB);
    return { row: row?.state ?? null, record: row ? JSON.parse(row.record) : null, revision: allocation?.rev, allocation: allocation?.state ?? null };
  } finally { db.close(); }
}
const held = (directory) => { const { row, allocation } = storeState(directory); return [row, allocation]; };

/** Keeps the host's 60 s sweep timer; `sweep()` runs one periodic sweep and resolves once its pass has ended. */
function sweepDriver(t) {
  const callbacks = [], ends = { count: 0 };
  const setInterval = globalThis.setInterval, prepare = Database.prototype.prepare;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { if (ms === SWEEP_INTERVAL_MS) callbacks.push(callback); return setInterval(callback, ms, ...rest); });
  t.mock.method(Database.prototype, 'prepare', function (sql) { if (SWEEP_END_SQL.test(sql)) ends.count++; return prepare.call(this, sql); });
  return {
    async sweep() {
      const before = ends.count;
      callbacks.at(-1)();
      await until(() => ends.count > before, 'the end of the sweep pass');
      await flush();
    },
  };
}

/**
 * The fixture's native anchor, answering the two Vet addresses as the stock anchor does. `publish` makes the Vet write with the fate
 * `writes` gives its party: `landed` (anchored, its receipt finalized), `included` (anchored, its receipt not finalized but authentic, so
 * `verifyReceipt` answers valid), `refused` (the node refused the CREATE and its nonce has passed, so it can never land) or `unreadable` (the
 * readback has no answer). An address with no write reads as the proven unsigned absence when the read asks for that proof. `published`
 * lists the address of every Vet publish.
 */
function vetAnchor(f, writes) {
  const fates = new Map(Object.entries(writes).map(([party, fate]) => [ADDRESS[party], fate])), written = new Map(), published = [];
  const readVet = async (input) => {
    const fate = written.get(input.logicalAddress);
    if (fate === undefined) return input.proofOfNoIntent === true ? provenUnsignedAbsence('TEST no CREATE intent is kept for this address') : { status: 'absent', reason: 'TEST no CREATE intent' };
    if (fate === 'refused') return deadRefusedCreate('TEST the node refused the CREATE, its nonce has passed and it can no longer be included');
    if (fate === 'unreadable') return { status: 'indeterminate', reason: 'TEST the readback has no answer', noResend: true };
    return f.native.readRetained(input);
  };
  const publish = async (input) => {
    if (input?.artifactKind !== VET) return f.native.publish(input);
    const { logicalAddress, artifact } = input, fate = fates.get(logicalAddress);
    published.push(logicalAddress);
    if (fate === 'landed' || fate === 'included') {
      f.local.controls.state = fate === 'landed' ? 'finalized' : 'included';
      try { await f.local.write({ logicalAddress, artifact, writer: seller.claim, writerSignature: signAnchorWrite(seller.signBytes, logicalAddress, contentHash(artifact)) }); } finally { f.local.controls.state = 'finalized'; }
    }
    written.set(logicalAddress, fate);
    return readVet({ logicalAddress, artifactKind: VET });
  };
  const readRetained = (input, options) => (input?.artifactKind === VET ? readVet(input) : f.native.readRetained(input, options));
  const verifyReceipt = async (input) => (written.get(input?.logicalAddress) === 'included' && input.receipt?.state === 'included' ? 'valid' : f.native.verifyReceipt(input));
  return { anchor: { ...f.native, readRetained, publish, verifyReceipt }, published };
}

/** The host fixture with the stand-in anchor and provider; `start()` starts a host over them in this process. */
async function vetWorld(t, writes, { stall }) {
  const f = await contextHostFixture(t), sweeps = sweepDriver(t);
  const vet = vetAnchor(f, writes), provider = vetProvider(vet.anchor, writes, { stall });
  const start = () => f.start({ artifactAnchor: vet.anchor, demDeliveryContext: provider.capability });
  return { f, sweeps, vet, provider, start };
}

/** A started host over the stand-in anchor and provider, and its buyer; `direct` makes the buyer sign its own requests. */
async function vetHost(t, writes, { stall, direct = false }) {
  const w = await vetWorld(t, writes, { stall }), host = await w.start();
  return { ...w, host, buyer: await w.f.buyerFor(host, { direct }) };
}

/** A provider that fails by itself after its Vet writes: the route ends the accepted row (trigger a) before it answers. */
async function failedStart(t, writes) {
  const w = await vetHost(t, writes, { stall: false });
  w.issued = await w.buyer.challenge();
  assert.equal(w.issued.status, 200, w.issued.text);
  const answer = await w.buyer.context(JOB, w.issued.body.sessionNonce);
  assert.equal(answer.status, 503, answer.text);
  assert.deepEqual(storeState(w.f.dataDirectory).record.vetAddresses, ADDRESS, 'the stand-in answers the row\'s own Vet addresses');
  assert.deepEqual(w.vet.published, Object.keys(writes).map((party) => ADDRESS[party]));
  return w;
}

/**
 * A host stopped abruptly (its process killed) while its provider worked after its Vet writes leaves the row running with its slot; the next
 * start's startup sweep fences it. The killed host runs in a child process over this test's anchor, and the calls its provider took are
 * added to `w.provider.seen`.
 */
async function stoppedHost(t, writes) {
  const w = await vetWorld(t, writes, { stall: true });
  const stopped = await vetHostProcess(t, w.f, w.vet.anchor, writes);
  w.buyer = await w.f.buyerFor(stopped.host);
  w.issued = await w.buyer.challenge();
  assert.equal(w.issued.status, 200, w.issued.text);
  const pending = w.buyer.context(JOB, w.issued.body.sessionNonce);
  const seen = await reached(stopped.entered, pending);
  await stopped.kill();
  await assert.rejects(pending, { code: 'ECONNRESET' }, 'the killed host sends no answer');
  for (const [call, count] of Object.entries(seen)) w.provider.seen[call] += count;
  // The provider of the next starts does not hold: a call they should not make fails the test instead of stalling it.
  w.provider.gate.resolve();
  assert.deepEqual(held(w.f.dataDirectory), ['running', 'live'], 'the stopped host leaves the row running with its slot');
  w.host = await w.start();
  w.buyer = await w.f.buyerFor(w.host);
  return w;
}

/** An attempt ended by the 240,000 ms context deadline after its Vet writes: the row stays running with its slot for the buyer's retry. */
async function deadlineLeftover(t, writes, direct) {
  const clock = { monotonic: 0 };
  t.mock.method(performance, 'now', () => clock.monotonic);
  const w = await vetHost(t, writes, { stall: true, direct });
  const issued = await w.buyer.challenge();
  assert.equal(issued.status, 200, issued.text);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = w.buyer.context(JOB, issued.body.sessionNonce);
  await reached(w.provider.entered, pending);
  clock.monotonic = CONTEXT_DEADLINE_MS;
  t.mock.timers.tick(CONTEXT_DEADLINE_MS);
  const answer = await pending;
  t.mock.timers.reset();
  assert.equal(answer.status, 503, answer.text);
  w.provider.gate.resolve();
  await flush();
  const { record } = storeState(w.f.dataDirectory);
  assert.deepEqual([record.state, record.admittedAt, record.delegationExpiresAt], ['running', NOW, direct ? null : NOW + DELEGATION_LIFETIME_MS]);
  assert.deepEqual(held(w.f.dataDirectory), ['running', 'live']);
  return w;
}

/** A periodic sweep 1 ms before the row's fence keeps it running with its slot; the sweep at the fence fences it. */
async function sweepAcrossFence(w, direct) {
  const fence = direct ? NOW + DIRECT_LIFETIME_MS : NOW + DELEGATION_LIFETIME_MS + DELEGATION_GRACE_MS;
  w.f.advance(fence - 1 - NOW);
  await w.sweeps.sweep();
  assert.deepEqual(held(w.f.dataDirectory), ['running', 'live'], 'a sweep 1 ms before the fence keeps the row running with its slot');
  w.f.advance(1);
  await w.sweeps.sweep();
}

// The Vet writes of each case, by party, with each write's fate, and the state a released row ends in: a landed Vet settles the row with
// no context outcome, and a Vet that can never land aborts it, as no write at all does.
const RELEASED = [
  { name: 'the seller Vet landed', writes: { seller: 'landed' }, ends: 'settled' },
  { name: 'the buyer Vet landed', writes: { buyer: 'landed' }, ends: 'settled' },
  { name: 'the node refused the seller Vet and it can never land', writes: { seller: 'refused' }, ends: 'aborted' },
];
const KEPT = [
  { name: 'the seller Vet reads back present with a receipt that is not finalized', writes: { seller: 'included' } },
  { name: 'the seller Vet readback has no answer', writes: { seller: 'unreadable' } },
];

for (const { name, writes, ends } of RELEASED) {
  test(`startup sweep, ${name}: the running row a stopped host left ends at the next start and its slot is released`, async (t) => {
    const w = await stoppedHost(t, writes);
    assert.deepEqual(held(w.f.dataDirectory), [ends, 'released']);
  });
  for (const [kind, direct] of [['delegated', false], ['direct', true]]) {
    test(`${kind} fence, ${name}: a row the context deadline left running ends at the sweep at its fence, not 1 ms before, and its slot is released`, async (t) => {
      const w = await deadlineLeftover(t, writes, direct);
      await sweepAcrossFence(w, direct);
      assert.deepEqual(held(w.f.dataDirectory), [ends, 'released']);
    });
  }
  test(`provider failure, ${name}: the provider's own failure after the Vet write ends the row and releases its slot`, async (t) => {
    const w = await failedStart(t, writes);
    assert.deepEqual(held(w.f.dataDirectory), [ends, 'released']);
  });
}

for (const { name, writes } of KEPT) {
  test(`startup sweep, ${name}: the fenced row stays compensating with its slot across the startup sweep and a periodic sweep`, async (t) => {
    const w = await stoppedHost(t, writes);
    assert.deepEqual(held(w.f.dataDirectory), ['compensating', 'live'], 'after the startup sweep');
    await w.sweeps.sweep();
    assert.deepEqual(held(w.f.dataDirectory), ['compensating', 'live'], 'after a periodic sweep');
  });
  for (const [kind, direct] of [['delegated', false], ['direct', true]]) {
    test(`${kind} fence, ${name}: the row fenced at its fence stays compensating with its slot across two sweeps`, async (t) => {
      const w = await deadlineLeftover(t, writes, direct);
      await sweepAcrossFence(w, direct);
      assert.deepEqual(held(w.f.dataDirectory), ['compensating', 'live'], 'after the sweep at the fence');
      w.f.advance(SWEEP_INTERVAL_MS);
      await w.sweeps.sweep();
      assert.deepEqual(held(w.f.dataDirectory), ['compensating', 'live'], 'after the next sweep');
    });
  }
  test(`provider failure, ${name}: the row the provider's own failure fenced stays compensating with its slot across two sweeps`, async (t) => {
    const w = await failedStart(t, writes);
    assert.deepEqual(held(w.f.dataDirectory), ['compensating', 'live'], 'after the failed start');
    await w.sweeps.sweep();
    await w.sweeps.sweep();
    assert.deepEqual(held(w.f.dataDirectory), ['compensating', 'live'], 'after two sweeps');
  });
}

// The kit's anchor proves by itself (`unsignedProof`) whether nothing was signed for an address, its approval ledger included. The readback's
// proof that no intent was kept reads no ledger, so beside that proof it ends no row.
for (const [name, proof, ends] of [
  ['answers null', null, ['compensating', 'live']],
  ['proves both addresses', provenUnsignedAbsence('TEST nothing was signed for this address'), ['aborted', 'released']],
]) {
  test(`provider failure before any Vet write, the anchor's own unsigned proof ${name}: the readback's proof that no intent was kept does not decide the row`, async (t) => {
    const w = await vetWorld(t, {}, { stall: false });
    w.vet.anchor.unsignedProof = async () => proof;
    const buyer = await w.f.buyerFor(await w.start()), issued = await buyer.challenge();
    assert.equal(issued.status, 200, issued.text);
    const answer = await buyer.context(JOB, issued.body.sessionNonce);
    assert.equal(answer.status, 503, answer.text);
    assert.deepEqual([held(w.f.dataDirectory), w.vet.published], [ends, []], 'after the failed start');
    await w.sweeps.sweep();
    assert.deepEqual(held(w.f.dataDirectory), ends, 'after a periodic sweep');
  });
}

// A Vet CREATE the node refused may be published again (`mayPublishAgain`), and a Vet that landed has already been written, so a row ended
// on either must leave nothing on the host that could publish another: no retry of the buyer's presentation (the request that resumes an
// unfinished context step), no new challenge, no later sweep and no restart may reach the provider or the anchor for that job again. A
// refused Vet aborts the row; a landed one settles it with context outcome `none`.
const CLOSED = [
  { name: 'a Vet the node refused for good', writes: { seller: 'refused' }, ends: 'aborted' },
  { name: 'a Vet that landed', writes: { seller: 'landed' }, ends: 'settled', contextOutcome: 'none' },
];
for (const { name, writes, ends, contextOutcome } of CLOSED) for (const [path, ended] of [['the provider\'s own failure', failedStart], ['the startup sweep', stoppedHost]]) {
  test(`a row ${path} ended on ${name} gets no further Vet from a retry, a new challenge, later sweeps or a restart`, async (t) => {
    const w = await ended(t, writes);
    assert.deepEqual(held(w.f.dataDirectory), [ends, 'released'], `the row ended on ${name}`);
    if (contextOutcome !== undefined) assert.equal(storeState(w.f.dataDirectory).record.contextOutcome, contextOutcome);
    const calls = () => ({ ...w.provider.seen, published: [...w.vet.published] });
    const before = calls();
    assert.deepEqual(before, { resolves: 1, recovers: 0, resumes: 0, published: [ADDRESS.seller] });
    // An ended row answers its own buyer the same signed refusals, aborted or settled.
    const retry = async () => {
      const same = await w.buyer.context(JOB, w.issued.body.sessionNonce);
      assert.deepEqual([same.status, same.body.error, same.signed], [409, 'context_admission_closed', true], same.text);
      const again = await w.buyer.challenge();
      assert.deepEqual([again.status, again.body.error, again.signed], [409, 'context_job_closed', true], again.text);
    };
    await retry();
    await w.sweeps.sweep();
    await w.sweeps.sweep();
    await w.host.close();
    w.host = await w.start();
    w.buyer = await w.f.buyerFor(w.host);
    await retry();
    await w.sweeps.sweep();
    assert.deepEqual(calls(), before, 'the provider and the anchor were not reached for this job again');
    assert.deepEqual(held(w.f.dataDirectory), [ends, 'released']);
  });
}

for (const restart of [false, true]) {
  test(`a saved withheld Vet releases the allocation once on the ${restart ? 'startup' : 'periodic'} sweep`, async t => {
    const { withheldVet } = await import('./helpers/withheld-vet.mjs');
    const w = await vetWorld(t, { seller: 'unreadable' }, { stall: false });
    const v = await withheldVet({ writer: seller.claim, logicalAddress: ADDRESS.seller });
    let buyerClear = false;
    v.register(w.vet.anchor, undefined, async (_, { logicalAddress }) =>
      buyerClear && logicalAddress === ADDRESS.buyer ? provenUnsignedAbsence('TEST no buyer Vet') : null);
    const counts = () => [v.history().filter(r => r.state === 'signed').length,
      v.history().filter(r => r.state === 'dispatch-started').length, v.sent.broadcasts.length];
    assert.deepEqual(counts(), [1, 0, 0]);
    const host = await w.start(), buyer = await w.f.buyerFor(host), issued = await buyer.challenge();
    assert.equal(issued.status, 200, issued.text);
    assert.equal((await buyer.context(JOB, issued.body.sessionNonce)).status, 503);
    assert.deepEqual(held(w.f.dataDirectory), ['compensating', 'live']);
    assert.equal(v.source.rows.get(v.transfer)?.vetClose?.hash, v.hash);
    const revision = storeState(w.f.dataDirectory).revision;
    if (restart) await host.close();
    buyerClear = true;
    if (restart) await w.start();
    else await w.sweeps.sweep();
    for (let pass = 0; pass < 2; pass++) {
      assert.deepEqual(held(w.f.dataDirectory), ['aborted', 'released']);
      assert.equal(storeState(w.f.dataDirectory).revision, revision + 1);
      assert.deepEqual(counts(), [1, 0, 0]);
      assert.deepEqual(w.vet.published, [ADDRESS.seller]);
      await w.sweeps.sweep();
    }
  });
}

for (const [name, reply, kit] of [
  ['another anchor', NEVER_DISPATCHED, false],
  ['a copy', { ...NEVER_DISPATCHED }, true],
  ['a similar status', { status: 'withheld' }, true],
]) {
  test(`the host keeps the Vet slot on ${name}`, async t => {
    const w = await vetWorld(t, {}, { stall: false });
    if (kit) keepVetCleanupReads(w.vet.anchor, () => ({ writer: seller.claim, unsignedProof: async () => null, readRetained: async () => reply }));
    else w.vet.anchor.readRetained = async () => reply;
    const buyer = await w.f.buyerFor(await w.start()), issued = await buyer.challenge();
    assert.equal(issued.status, 200, issued.text);
    assert.equal((await buyer.context(JOB, issued.body.sessionNonce)).status, 503);
    await w.sweeps.sweep();
    assert.deepEqual(held(w.f.dataDirectory), ['compensating', 'live']);
  });
}
