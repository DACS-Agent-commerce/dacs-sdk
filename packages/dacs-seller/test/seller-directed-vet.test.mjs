import { inCodeSessionRegistry } from './helpers/session-registry-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { evaluationDigest, expectedEvaluations } from '../../../dist/identity/presentationContract.js';
import { createOwnRecord, signedRecord, vetKey } from '../../../dist/agent/directedVet/ownRecord.js';
import { keepCopy, otherSide } from '../../../dist/agent/directedVet/recordCopies.js';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { SELLER_PROFILE } from '../src/dacs/session-admission.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createContextAdmissionTransaction } from '../src/dacs/seller-admission-transaction.mjs';
import { openPartyVetStore } from '../src/devnet-demo/party-vet-store.mjs';
import { createSellerDirectedVet } from '../src/dacs/seller-directed-vet.mjs';

const { setKitOperationGuardForTest } = await import('../src/kit-operation-guard.mjs');
const buyer = 'did:demos:agent:' + 'b'.repeat(64), seller = 'did:demos:agent:' + '5'.repeat(64);
const jobId = '01K0000000000000000000000A', key = vetKey(seller, jobId);
const registry = await inCodeSessionRegistry(jobId);
const now = () => Date.UTC(2026, 9, 27);
const empty = { requirementVersion: '1', required: [] };
const didPresent = { requirementVersion: '1', required: [{ scheme: 'did', verificationRequired: false }], primaryClaimSelector: 'did' };
const lei = { requirementVersion: '1', required: [{ scheme: 'lei', verificationRequired: true }] };
const closed = { code: 'context_admission_closed' }, changed = { code: 'vet.record_changed' };
const textOf = body => 'dacs-composite:v1:' + contentHash(body);
const idOf = body => 'vet-signature-' + sha256Hex(textOf(body));
const answer = bytes => Buffer.from(sha256Hex(Buffer.from(bytes).toString())).toString('base64url');
const signatures = {
  resolvePublicKey: ({ signer }) => signer,
  verify: ({ signedBytes, signature, publicKey }) => publicKey === signature.signer && signature.value === answer(signedBytes),
};

function question(nonce, requirement = didPresent, direction = 'sellerAboutBuyer') {
  const session = { job: jobId, parties: { buyer, seller }, profile: '1'.repeat(64), chain: '2'.repeat(64) };
  const requirements = { buyerAboutSeller: lei, sellerAboutBuyer: lei, [direction]: requirement };
  const evaluation = expectedEvaluations(session, requirements).evaluations[direction];
  const ref = evaluation.subject;
  const bundle = { bundleVersion: '1', presentedBy: ref, presentedAt: now(), sessionNonce: nonce, claims: [{ ref }],
    presentation: { kind: 'per-claim', signatures: [{ ref, signature: 'A'.repeat(86) }] } };
  return { session, requirements, presented: { for: evaluation, challenge: sha256Hex('challenge'), bundle } };
}

async function start({ transport, admission, capacity }) {
  const challengeScopeHash = sha256Hex('challenge scope');
  const { sessionNonce: nonce } = transport.challenges.issue({ jobId, buyer }, challengeScopeHash);
  const input = question(nonce);
  const buyerBundleText = canonicalize(input.presented.bundle), buyerBundleHash = identityBundleHash(input.presented.bundle);
  const presentationHash = sha256Hex(buyerBundleText);
  const { owner } = transport.challenges.attempt({ nonce, jobId, buyer, challengeScopeHash, presentationHash, path: 'context' });
  const listingPin = { listingId: 'tp1-vector-listing', version: 1, contentHash: sha256Hex('listing') };
  const accepted = { buyerBundleText, buyerBundleHash, admission: {
    disposition: 'admitted', jobId, buyer, buyerBundleHash, listingPin,
    participants: [{ role: 'buyer', claim: buyer, ...SELLER_PROFILE }, { role: 'seller', claim: seller, ...SELLER_PROFILE }] },
    firstAdmission: { challengeExpiresAt: now() + 600000, generatedAt: now(), checkedAt: now() } };
  await admission.begin({ jobId, buyer, seller, listingPin, contextScopeHash: sha256Hex('context'), nonce, presentationHash,
    owner, accepted, sellerBundlePresentedBy: seller, delegationExpiresAt: null, purchaseProfile: FIXTURE_PROFILE });
  await admission.reserveContext(jobId, async () => ({ state: 'new', attempt: 0, operationId: sha256Hex('wire') }));
  assert.equal(admission.admissionRecord(jobId).state, 'running');
  assert.ok(capacity.capacityReport().allotted > 0);
  return input;
}

function world(directory, mode, stop) {
  const file = name => join(directory, name);
  const log = name => existsSync(file(name)) ? readFileSync(file(name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const note = (name, value) => appendFileSync(file(name), JSON.stringify(value) + '\n');
  function saved(step) {
    if (stop !== step) return;
    process.send(step);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  const w = { directory, log, listed: true, writes: [], checks: [], close() { w.store.close(); w.transport.close(); },
    reopen: () => open('open'), restart() { w.close(); w.reopen(); },
    effects: () => [log('requests').length, log('writes').length],
    finish: () => w.vet.finish(seller, jobId), sweep: () => w.admission.sweep({ startup: true }) };
  function open(mode) {
    const store = openPartyVetStore({ path: file('vet.sqlite'), mode });
    // As in the host, the store reads that no payment step, commitment or payment exists for this job.
    const transport = createSellerTransportStore({ path: file('transport.sqlite'), now, wireOperationView: () => ({ state: 'none' }),
      retainsCommitmentWork: () => false, holdsPayment: () => false, readPaymentState: () => ({ started: false, paid: false }) });
    const capacity = createPurchaseCapacity({ store: transport, now, sessionState: sellerStoreInternals(transport).sessionState });
    const admission = createContextAdmissionTransaction({ store: transport, capacity, now, ready: () => true, stopped: () => false,
      policy: { reserve: async () => null, release: async ({ hold }) => note('releases', hold) },
      effectEvidence: async row => Object.values(row.vetAddresses).map(address => ({ address, kind: 'no-intent' })),
      inspectContextOutcome: () => ({ state: 'none' }), completeWire: () => {}, deadlines: { policyMs: 10000 } });
    const ports = { createOwnRecord, now, signatures,
      store: { ...store, async update(...args) {
        const row = await store.update(...args);
        if (row) saved(row.receipt ? 'receipt' : row.writing ? 'writing' : row.signature ? 'signature' : 'body');
        return row;
      } },
      admission: { ...admission, keepVetOperation(...args) { admission.keepVetOperation(...args); saved('mark'); } },
      purchaseOpen(id) {
        if (admission.admissionRecord(id)?.state !== 'running') throw new Error('reservation ended');
      },
      buyerListed(id) {
        w.checks.push(id);
        if (!w.listed) throw new Error('ADMISSION-NOT-LISTED');
      },
      async sign({ operationId, bytes, lastCheck }) {
        const request = { operationId, text: Buffer.from(bytes).toString() };
        const [kept] = log('requests');
        if (kept) assert.deepEqual(request, kept);
        else {
          lastCheck();
          note('requests', request);
          saved('answer');
        }
        return answer(bytes);
      },
      async write({ logicalAddress, record, lastCheck }) {
        w.writes.push(record);
        assert.deepEqual(log('writes'), []);
        w.beforeWrite?.();
        lastCheck();
        if (w.refuse) throw new Error('purchase-closed');
        if (w.expired) return null;
        note('writes', record);
        saved('sent');
        return receiptFor(logicalAddress, record);
      },
      // The host only looks up a write that was begun. It never sends it again.
      async recover({ logicalAddress, record }) {
        const [kept] = log('writes');
        if (!kept) return null;
        assert.deepEqual(record, kept);
        return receiptFor(logicalAddress, record);
      },
    };
    const receiptFor = (logicalAddress, record) => ({ receiptVersion: '1', substrate: 'demos', finalityProfile: 'test', logicalAddress,
      nativeAddress: 'stor-' + '0'.repeat(40), writer: seller, contentHash: contentHash(record),
      transactionRef: { kind: 'transaction-hash', value: sha256Hex(canonicalize(record)) },
      state: 'finalized', observationDisposition: 'established', observedAt: now(),
      blockRef: { id: 'TEST-block' }, evidence: { kind: 'local-only', value: contentHash(record) } });
    Object.assign(w, { store, transport, capacity, admission, ports, vet: createSellerDirectedVet(ports) });
  }
  open(mode);
  return w;
}

// Each case gets private copies of both closed databases at the same running reservation.
let snapshot;
async function setup(t, running = true) {
  const directory = mkdtempSync(join(tmpdir(), 'seller-vet-'));
  if (running) {
    if (!snapshot) {
      const seed = world(mkdtempSync(join(tmpdir(), 'seller-admission-')), 'create');
      try { snapshot = { directory: seed.directory, input: await start(seed) }; } finally { seed.close(); }
    }
    for (const name of ['vet.sqlite', 'transport.sqlite']) copyFileSync(join(snapshot.directory, name), join(directory, name));
  }
  const w = world(directory, running ? 'open' : 'create');
  t.after(() => { w.close(); rmSync(directory, { recursive: true, force: true }); });
  if (running) w.input = { ...structuredClone(snapshot.input), registry };
  return w;
}

function ended(w) {
  assert.equal(w.admission.admissionRecord(jobId).state, 'aborted');
  assert.equal(w.capacity.capacityReport().allotted, 0);
  assert.equal(w.log('releases').length, 1);
}

async function killAt(w, step) {
  w.close();
  const child = fork(new URL(import.meta.url), [w.directory, step, JSON.stringify({ ...w.input, registry: undefined })], { execArgv: [] });
  const exit = once(child, 'exit');
  const event = await Promise.race([once(child, 'message'), exit]);
  child.kill('SIGKILL');
  assert.deepEqual(await exit, [null, 'SIGKILL'], step);
  assert.deepEqual(event, [step, undefined]);
  w.reopen();
}

if (process.send && process.argv[3]) {
  const [, , directory, step, input] = process.argv;
  const w = world(directory, 'open', step);
  if (step === 'mark' || step === 'body') await w.vet.decide({ ...JSON.parse(input), registry });
  else await w.finish();
  assert.fail('the requested save was not reached');
} else {
  tests();
}

function tests() {
  test.after(() => { if (snapshot) rmSync(snapshot.directory, { recursive: true, force: true }); });
  test('the seller signs the saved decision about the buyer and recovers one write', async t => {
    const w = await setup(t);
    const { row } = await w.vet.decide(w.input);
    assert.equal(row.body.overallDecision, 'pass');
    assert.equal(row.body.evaluatedParty, buyer);
    assert.equal(row.evaluator, seller);
    assert.equal(row.signature, null);
    w.restart();
    const result = await w.finish();
    assert.deepEqual(result.body, row.body);
    assert.equal(result.signature.signer, seller);
    assert.deepEqual(w.log('requests'), [{ operationId: idOf(row.body), text: textOf(row.body) }]);
    assert.deepEqual(w.log('writes'), [signedRecord(result)]);
    assert.equal(result.receipt.contentHash, contentHash(signedRecord(result)));
    w.restart();
    assert.deepEqual(await w.finish(), result);
    assert.deepEqual(w.effects(), [1, 1]);
  });

  test('a stop after each save resumes the same operation, signature and write', async t => {
    const w = await setup(t);
    let body;
    for (const step of ['body', 'answer', 'signature', 'sent', 'receipt']) {
      await killAt(w, step);
      const row = await w.vet.saved(seller, jobId);
      body ??= row.body;
      assert.deepEqual(row.body, body);
      assert.equal(row.operationId, idOf(body));
      assert.equal(row.signature !== null, !['body', 'answer'].includes(step));
      assert.equal(row.writing, ['sent', 'receipt'].includes(step));
      assert.equal(row.receipt !== null, step === 'receipt');
      assert.deepEqual(w.effects(), [Number(step !== 'body'), Number(['sent', 'receipt'].includes(step))]);
    }
    const result = await w.finish();
    assert.deepEqual(w.log('writes'), [signedRecord(result)]);
    assert.deepEqual(w.effects(), [1, 1]);
  });

  test('a stop after the write was claimed and before it was sent keeps the signed record and sends nothing', async t => {
    const w = await setup(t);
    await w.vet.decide(w.input);
    await killAt(w, 'writing');
    const row = await w.vet.saved(seller, jobId);
    assert.deepEqual([row.signature !== null, row.writing, row.receipt], [true, true, null]);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await w.finish(), row);
      assert.deepEqual(w.effects(), [1, 0]);
      w.restart();
    }
  });

  test('a stop between commits preserves the id and returns the unpaid share once', async t => {
    const w = await setup(t);
    await killAt(w, 'mark');
    const kept = w.admission.vetOperation(jobId);
    assert.match(kept, /^vet-signature-[0-9a-f]{64}$/);
    assert.equal(await w.store.read(key), null);
    await assert.rejects(w.vet.decide(w.input), changed);
    await assert.rejects(w.finish(), changed);
    await w.sweep();
    ended(w);
    w.restart();
    await w.sweep();
    ended(w);
    await assert.rejects(w.vet.decide(w.input), changed);
    assert.equal(w.admission.vetOperation(jobId), kept);
    assert.equal(await w.store.read(key), null);
    assert.deepEqual(w.effects(), [0, 0]);
  });

  for (const change of ['body', 'body and id', 'missing body', 'missing row', 'new store']) {
    test(`the seller leaves a damaged decision untouched after a restart (${change})`, async t => {
      const w = await setup(t);
      await w.vet.decide(w.input);
      if (change === 'new store') {
        w.store.close();
        rmSync(w.store.path);
        openPartyVetStore({ path: w.store.path, mode: 'create' }).close();
      } else {
        await w.store.update(key, row => {
          if (change === 'missing row') return null;
          if (change === 'missing body') return { ...row, body: null };
          const body = { ...row.body, generatedAt: now() + 1 };
          return { ...row, body, operationId: change === 'body' ? row.operationId : idOf(body) };
        });
      }
      w.restart();
      const before = await w.store.entries();
      await assert.rejects(w.vet.decide(w.input), changed);
      await assert.rejects(w.finish(), changed);
      assert.deepEqual(await w.store.entries(), before);
      assert.deepEqual(w.effects(), [0, 0]);
    });
  }

  test('only a live admission can keep one operation id and its projection stays unchanged', async t => {
    const w = await setup(t, false);
    await assert.rejects(w.vet.decide(question(sha256Hex('nonce'))), closed);
    await assert.rejects(w.finish(), closed);
    assert.equal(await w.store.read(key), null);
    const input = { ...await start(w), registry };
    const before = w.admission.admissionRecord(jobId);
    assert.equal(w.admission.vetOperation(jobId), null);
    assert.throws(() => w.admission.keepVetOperation(jobId, null), closed);
    const { row } = await w.vet.decide(input);
    assert.deepEqual(w.admission.admissionRecord(jobId), before);
    assert.equal('vetOperationId' in before, false);
    assert.throws(() => w.admission.keepVetOperation(jobId, 'another'), closed);
    assert.equal(w.admission.vetOperation(jobId), row.operationId);
    assert.ok((await w.finish()).receipt);
  });

  test('a reservation that ended takes no id, decision, signature or write', async t => {
    const w = await setup(t);
    await w.sweep();
    ended(w);
    await assert.rejects(w.vet.decide(w.input), /reservation ended/);
    assert.throws(() => w.admission.keepVetOperation(jobId, 'another'), closed);
    assert.equal(await w.finish(), null);
    assert.deepEqual(w.effects(), [0, 0]);
  });

  test('an admission without a Vet field gives no permission to start a decision', async t => {
    const w = await setup(t);
    const { db } = sellerStoreInternals(w.transport);
    db.prepare("UPDATE kit_context_admissions SET record = json_remove(record, '$.vetOperationId') WHERE jobId = ?").run(jobId);
    await assert.rejects(w.vet.decide(w.input), closed);
    await assert.rejects(w.finish(), closed);
    assert.equal(await w.store.read(key), null);
  });

  test('the seller never evaluates itself', async t => {
    const w = await setup(t);
    w.input.session.parties.buyer = seller;
    assert.deepEqual(await w.vet.decide(w.input), { ok: false, refusal: 'same-party' });
    assert.equal(await w.finish(), null);
  });

  test('a write whose reference expired keeps the same signed record and is only looked up again', async t => {
    const w = await setup(t);
    await w.vet.decide(w.input);
    w.expired = true;
    const pending = await w.finish();
    assert.equal(pending.receipt, null);
    w.restart();
    w.expired = false;
    assert.deepEqual(await w.finish(), pending);
    assert.deepEqual(w.writes, [signedRecord(pending)]);
    assert.deepEqual(w.effects(), [1, 0]);
  });

  test('a demanded credential without a registry leaves no decision', async t => {
    const w = await setup(t);
    await assert.rejects(w.vet.decide(question(w.input.presented.bundle.sessionNonce, lei)), /authenticated session registry/);
    assert.equal(w.admission.vetOperation(jobId), null);
    assert.equal(await w.finish(), null);
    assert.deepEqual(w.effects(), [0, 0]);
  });

  for (const decision of ['fail', 'indeterminate', 'error']) {
    test(`a saved ${decision} is signed and written once after the reservation ends`, async t => {
      const w = await setup(t);
      const row = await saveResult(w, decision);
      w.restart();
      await w.sweep();
      ended(w);
      assert.deepEqual(await w.vet.unsigned(), [{ evaluator: seller, jobId }]);
      const result = await w.finish();
      assert.deepEqual(result.body, row.body);
      assert.equal(result.signature.signer, seller);
      assert.equal(result.receipt.contentHash, contentHash(signedRecord(result)));
      w.restart();
      assert.deepEqual(await w.vet.unsigned(), []);
      assert.deepEqual(await w.finish(), result);
      assert.deepEqual(w.effects(), [1, 1]);
      ended(w);
    });
  }

  test('a refused write leaves the signed failure listed and the share free', async t => {
    const w = await setup(t);
    await saveResult(w, 'fail');
    w.refuse = true;
    for (let i = 0; i < 2; i++) {
      w.restart();
      await w.sweep();
      assert.deepEqual(await w.vet.unsigned(), [{ evaluator: seller, jobId }]);
      if (i === 0) await assert.rejects(w.finish(), /purchase-closed/);
      else assert.equal((await w.finish()).receipt, null);
      const row = await w.vet.saved(seller, jobId);
      assert.equal(row.signature.signer, seller);
      assert.equal(row.receipt, null);
      assert.deepEqual(w.effects(), [1, 0]);
      ended(w);
    }
  });

  test('the seller checks its own list before deciding, signing and writing', async t => {
    const w = await setup(t);
    const removed = /ADMISSION-NOT-LISTED/;
    w.listed = false;
    await assert.rejects(w.vet.decide(w.input), removed);
    assert.equal(await w.finish(), null);
    w.listed = true;
    const { row } = await w.vet.decide(w.input);
    w.listed = false;
    await assert.rejects(w.finish(), removed);
    assert.deepEqual(w.effects(), [0, 0]);
    w.listed = true;
    w.beforeWrite = () => { w.listed = false; };
    await assert.rejects(w.finish(), removed);
    assert.deepEqual(w.effects(), [1, 0]);
    w.listed = true;
    w.beforeWrite = undefined;
    const result = await w.finish();
    assert.deepEqual(result.body, row.body);
    assert.deepEqual([result.writing, result.receipt], [true, null]);
    assert.deepEqual(w.effects(), [1, 0]);
    assert.ok(w.checks.every(id => id === jobId));
  });

  test('the seller requires its own list', () => {
    assert.throws(() => createSellerDirectedVet({ createOwnRecord, admission: {} }), TypeError);
  });

  test('an unreadable or pending check holds the saved record', async t => {
    const w = await setup(t);
    const { row } = await w.vet.decide(w.input);
    for (const port of ['buyerListed', 'purchaseOpen']) {
      for (const check of [() => { throw new Error('unreadable'); }, () => false, () => Promise.resolve(true)]) {
        const vet = createSellerDirectedVet({ ...w.ports, [port]: check });
        await assert.rejects(vet.finish(seller, jobId), /unreadable|synchronous Vet check/);
        assert.deepEqual(await vet.saved(seller, jobId), row);
        assert.deepEqual(w.effects(), [0, 0]);
      }
    }
    assert.equal(w.admission.admissionRecord(jobId).state, 'running');
  });

  test('the seller retains only the hash of the presented bundle', async t => {
    const w = await setup(t);
    await w.vet.decide(w.input);
    const result = await w.finish();
    const { bundle } = w.input.presented;
    assert.equal(result.body.bundleHash, identityBundleHash(bundle));
    assert.equal(JSON.stringify(await w.store.entries()).includes(bundle.sessionNonce), false);
  });

  test('the operation switch stops the decision and signature before the list is read', async t => {
    const w = await setup(t);
    const off = { code: 'kit_operation_guard_off', entry: 'sellerDirectedVet' };
    t.after(() => setKitOperationGuardForTest('testnet-tp1'));
    setKitOperationGuardForTest('off');
    await assert.rejects(w.vet.decide(w.input), off);
    assert.equal(await w.finish(), null);
    assert.deepEqual(w.checks, []);
    setKitOperationGuardForTest('testnet-tp1');
    const { row } = await w.vet.decide(w.input);
    setKitOperationGuardForTest('off');
    await assert.rejects(w.finish(), off);
    assert.deepEqual(await w.vet.saved(seller, jobId), row);
    assert.deepEqual(w.checks, [jobId]);
    assert.deepEqual(w.effects(), [0, 0]);
  });

  test('the seller keeps two proven records alongside a full allowance of unproven copies', copyLimit);
  test('a proven copy too large for a row remains outstanding after a restart', outstandingCopy);
}

// The registry supplies these decisions. Start at its saved, unsigned result.
function bodyFor({ presented }, overallDecision, generatedAt = now()) {
  return { recordVersion: '1', jobId, evaluatedParty: presented.for.subject, bundleHash: identityBundleHash(presented.bundle),
    requirementHash: presented.for.requirement, freshness: [], supplementary: [], dealSpecific: [], overallDecision, generatedAt };
}
async function saveResult(w, decision) {
  const input = question(w.input.presented.bundle.sessionNonce, lei);
  const body = bodyFor(input, decision), operationId = idOf(body);
  return w.store.update(key, () => {
    w.admission.keepVetOperation(jobId, operationId);
    return { evaluator: seller, evaluation: evaluationDigest(input.presented.for), operationId, body, signature: null, writing: false, receipt: null };
  });
}

function copyFixture(w) {
  const { presented } = question(sha256Hex('peer nonce'), empty, 'buyerAboutSeller');
  const ask = { evaluation: presented.for, requirement: empty, presented, sessionRecipeRegistrySnapshotHash: null };
  const unused = () => assert.fail('an empty requirement needs no recipe');
  const deps = { ...signatures, nowMs: () => now() + 1, resolve: unused, resolveRecipe: unused,
    isRecipeSignerAuthorized: unused, isVerifyResultSignerAuthorized: unused, verifyAuthorityAttestation: unused };
  const signed = (offset, extra = {}) => {
    const body = { ...bodyFor(ask, 'pass', now() + offset), ...extra };
    return { ...body, signature: { algorithm: 'ed25519', signer: buyer, value: answer(textOf(body)) } };
  };
  return { signed, listKey: vetKey(buyer, jobId) + '/copies', keep: record => keepCopy(w.store, record, ask, deps),
    read: (arrived = []) => otherSide(w.store, arrived, ask, deps, async () => null) };
}

async function copyLimit(t) {
  const w = await setup(t);
  const { signed, listKey, keep, read } = copyFixture(w);
  const label = { jobId, evaluatedParty: seller, signature: { signer: buyer } };
  for (let i = 0; i < 4; i++) {
    const record = { ...label, i, padding: '' };
    record.padding = 'x'.repeat(262144 - Buffer.byteLength(canonicalize(record)));
    assert.equal(await keep(record), true);
  }
  const full = await w.store.read(listKey);
  assert.equal(full.unproven.reduce((n, entry) => n + entry.bytes, 0), 1048576);
  assert.equal(full.leftOut, false);
  const proven = [signed(0), signed(1)];
  assert.deepEqual(await Promise.all([{ ...label, i: 4 }, ...proven].map(keep)), [false, true, true]);
  w.restart();
  const list = await w.store.read(listKey);
  assert.equal(list.leftOut, true);
  assert.deepEqual(list.unproven, full.unproven);
  assert.deepEqual(list.notKept, []);
  assert.deepEqual(list.proven.map(p => p.content).sort(), proven.map(record => contentHash(record)).sort());
  const side = await read();
  assert.equal(side.state, 'fetched');
  assert.equal(side.copies.length, 6);
  assert.deepEqual(side.copies.map(copy => copy.verification.status).sort(), ['invalid', 'invalid', 'invalid', 'invalid', 'valid', 'valid']);
  assert.ok(side.copies.every(copy => copy.signed === null && copy.receipt === null));
}

async function outstandingCopy(t) {
  const w = await setup(t);
  const { signed, listKey, keep, read } = copyFixture(w);
  const record = signed(0, { warnings: [{ claimRef: seller, code: 'n'.repeat(262144), retryable: false }] });
  assert.equal(await keep(record), false);
  w.restart();
  const list = await w.store.read(listKey);
  assert.deepEqual(list.notKept, [contentHash(record)]);
  assert.equal(list.proven[0].pending, true);
  assert.equal((await read()).state, 'unavailable');
  const side = await read([{ from: 'evaluator', record }]);
  assert.equal(side.state, 'fetched');
  assert.deepEqual(side.copies.map(copy => copy.verification.record), [record]);
  w.restart();
  assert.equal((await read()).state, 'unavailable');
  assert.deepEqual(w.effects(), [0, 0]);
}
