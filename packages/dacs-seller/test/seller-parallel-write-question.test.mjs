import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize, compositeVerificationAddress, contentHash, identityBundleHash,
  logicalToStorageProgramName, sha256Hex,
} from '@kynesyslabs/dacs';
import { createDevnetDemoAgreementContextProvider } from '../src/devnet-demo/agreement-context.mjs';
import { resumeContext } from '../src/dacs/seller-context-recovery.mjs';
import { verifyComponent } from '../src/dacs/listing.mjs';
import { checkAnswer } from '../src/dacs/seller-presentation.mjs';
import { productionFixture, recordFor } from './helpers/vet-production-fixture.mjs';
import { inCodeSessionRegistry } from './helpers/session-registry-fixture.mjs';
import { NOW, buyer as buyerWallet, seller } from './helpers/protocol-fixture.mjs';

const hash = (value) => sha256Hex(canonicalize(value));
const signedRecord = (row) => row?.signature && { ...row.body, signature: row.signature };

function receiptFor(record, { state = 'finalized', observedAt = NOW } = {}) {
  const logicalAddress = compositeVerificationAddress(record.jobId, record.evaluatedParty);
  const writer = record.signature.signer;
  const proof = {
    proofVersion: '1',
    chainIdentity: hash('chain'),
    operation: 'create',
    writer: writer === seller.claim ? seller.address : buyerWallet.address,
    signedTransactionHash: hash(['signed', record]),
    finalityProofHash: hash('finality'),
    nativeRead: { observedAt, programName: logicalToStorageProgramName(logicalAddress), valueHash: hash(record) },
  };
  return {
    receiptVersion: '1',
    substrate: 'demos',
    finalityProfile: 'demos-bft-confirmed-native-read',
    writer,
    state,
    observationDisposition: 'established',
    observedAt,
    logicalAddress,
    nativeAddress: 'stor-' + hash(logicalAddress).slice(0, 40),
    nonce: '3',
    contentHash: contentHash(record),
    transactionRef: { kind: 'demos-storage-program', value: hash(['transaction', record]) },
    blockRef: { id: hash('block'), height: '3', timestamp: NOW - 1 },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') },
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks(count = 20) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

async function makeWorld({
  finishImpl,
  issueImpl,
  readImpl,
  evaluateImpl,
  onSignBytes,
  decision = 'pass',
  ownError = null,
  ownNull = false,
  otherReceiptState = 'finalized',
} = {}) {
  const w = productionFixture();
  const input = w.input();
  const { jobId, buyer } = input.scope;
  const base = w.listing.buyerRequirement;
  const events = [];
  const ends = [];
  const counts = { finish: 0, ownSigns: 0, issue: 0, read: 0, evaluate: 0, signs: 0, recordSaves: 0 };
  const storeRows = new Map();
  let buyerRecord = null;
  let issuedChallenge = null;
  let signature = null;
  let signedRequest = null;

  const { snapshotHash: registryHash } = await inCodeSessionRegistry(jobId);
  const { signature: fixtureSig, ...body } = await recordFor(
    { jobId, identityBundle: input.buyerIdentityBundle, requirement: base },
    seller,
    decision,
  );
  const own = ownNull ? null : {
    operationId: hash(body),
    body,
    signature: null,
    receipt: null,
    evaluator: seller.claim,
    registryHash,
    presence: { sessionRecipeRegistrySnapshotHash: registryHash },
  };
  const completeOwn = () => {
    if (!own.signature) {
      counts.ownSigns += 1;
      own.signature = fixtureSig;
      own.receipt = receiptFor(signedRecord(own));
    }
    return structuredClone(own);
  };

  const store = {
    entries: () => [...storeRows.entries()],
    read: (key) => (storeRows.has(key) ? structuredClone(storeRows.get(key)) : null),
    update: (key, change) => {
      const current = storeRows.has(key) ? structuredClone(storeRows.get(key)) : null;
      const next = change(current, () => [...storeRows.entries()]);
      if (next === null) storeRows.delete(key);
      else if (next !== undefined) {
        if ((!current?.directedRecord && next.directedRecord) || (!current?.counterpartyRecord && next.counterpartyRecord)) {
          counts.recordSaves += 1;
          events.push('state.update:records');
        }
        storeRows.set(key, structuredClone(next));
      }
      return storeRows.has(key) ? structuredClone(storeRows.get(key)) : null;
    },
  };

  const wallet = {
    claim: seller.claim,
    signBytes(bytes, request) {
      counts.signs += 1;
      events.push('wallet.signBytes');
      signature = Buffer.from(w.config.wallet.signBytes(bytes)).toString('base64url');
      signedRequest = structuredClone(request);
      onSignBytes?.(request);
      return signature;
    },
    reconcilePresentationSignature(request) {
      if (signature) assert.deepEqual(request, signedRequest);
      return Buffer.from(JSON.stringify({
        ...request,
        ...(signature ? { status: 'signed', signature } : { status: 'unsigned' }),
      }));
    },
  };

  const makeCounterparty = () => ({
    async issueChallenge(req, options) {
      counts.issue += 1;
      events.push('issueChallenge:start');
      if (issueImpl) return issueImpl(req, options, { events, jobId, buyer, seller: seller.claim, own });
      if (!issuedChallenge) {
        issuedChallenge = { issuer: buyer, jobId, seller: seller.claim, sessionNonce: 'a'.repeat(32), expiresAt: NOW + 60_000 };
      }
      events.push('issueChallenge:end');
      return issuedChallenge;
    },
    async readRecord(req, options) {
      counts.read += 1;
      events.push('readRecord:start');
      if (readImpl) return readImpl(req, options, { events, buyerRecord, jobId, buyer });
      if (buyerRecord) {
        events.push('readRecord:present');
        return { status: 'present', record: buyerRecord };
      }
      events.push('readRecord:unattempted');
      return {
        status: 'unattempted',
        issuer: buyer,
        jobId,
        bundleHash: identityBundleHash(req.identityBundle),
        requirementHash: hash(req.requirement),
      };
    },
    async evaluate(req, options) {
      counts.evaluate += 1;
      events.push('evaluate:start');
      if (evaluateImpl) return evaluateImpl(req, options, { events, makeBuyerRecord: async () => { buyerRecord = await recordFor(req); return buyerRecord; } });
      buyerRecord = await recordFor(req);
      events.push('evaluate:end');
      return buyerRecord;
    },
  });

  const makeDirectedVet = () => ({
    saved() {
      if (ownError) throw ownError;
      return own ? structuredClone(own) : null;
    },
    async finish(s, j) {
      counts.finish += 1;
      events.push('finish:start');
      if (finishImpl) return finishImpl(s, j, { events, own, completeOwn, signedRecord });
      const done = completeOwn();
      events.push('finish:end');
      return done;
    },
  });

  const makeProvider = () => {
    const provider = createDevnetDemoAgreementContextProvider({
      ...w.config,
      store,
      wallet,
      counterparty: null,
      anchor: { ...w.anchor, publish: () => assert.fail('unexpected publish'), verifyReceipt: () => 'valid' },
    });
    provider.bindCounterparty({
      directedVet: makeDirectedVet(),
      counterparty: makeCounterparty(),
      signedRecord,
      endCheck(id, action) {
        events.push('endCheck');
        ends.push({ jobId: id, ...action });
      },
      expectedEvaluations: (session) => ({
        ok: true,
        evaluations: { buyerAboutSeller: { session, subject: seller.claim, evaluator: buyer, requirement: hash(base) } },
      }),
      BASE_REQUIREMENT: base,
      possibleRequirements: () => new Map([[hash(base), base]]),
      prepareSellerAnswer(value, { evaluation, now, identity }) {
        const bundle = { ...identity, presentedAt: now, sessionNonce: value.sessionNonce };
        delete bundle.presentation;
        return {
          bundle,
          challenge: { for: evaluation, nonce: value.sessionNonce, until: value.expiresAt },
          signedBytes: Buffer.from('dacs-bundle-presentation:v1:' + identityBundleHash(bundle)),
        };
      },
      checkAnswer,
      deps: {
        nowMs: () => NOW,
        resolve: async () => null,
        resolveRecipe: async () => null,
        isRecipeSignerAuthorized: () => false,
        isVerifyResultSignerAuthorized: () => false,
        resolvePublicKey: (sig) => sig.signer,
        verify: verifyComponent,
        verifyAuthorityAttestation: () => 'unresolved',
      },
      receiptOf: (record) => ({ from: 'chain', receipt: receiptFor(record, { state: otherReceiptState, observedAt: NOW + 1 }) }),
      otherSide(_rows, [{ record }]) {
        events.push('otherSide');
        return { state: 'fetched', copies: [{ verification: { status: 'valid', record }, receipt: receiptFor(record, { state: otherReceiptState, observedAt: NOW }) }] };
      },
    });
    return provider;
  };

  return { w, input, jobId, events, ends, counts, own, completeOwn, makeProvider };
}

test('S1-1 normal: own write and buyer question start together and finish when own record lands first', async () => {
  const writeStarted = deferred();
  const questionStarted = deferred();
  const writeGate = deferred();
  const questionGate = deferred();
  const world = await makeWorld({
    async finishImpl(_s, _j, { events, completeOwn }) {
      writeStarted.resolve();
      await writeGate.promise;
      events.push('finish:end');
      return completeOwn();
    },
    async issueImpl(_req, _opts, { events, jobId, buyer, seller: sellerClaim }) {
      questionStarted.resolve();
      await questionGate.promise;
      events.push('issueChallenge:end');
      return { issuer: buyer, jobId, seller: sellerClaim, sessionNonce: 'a'.repeat(32), expiresAt: NOW + 60_000 };
    },
  });
  const provider = world.makeProvider();
  const run = provider.resolveBuyer(world.input, { writable: () => true });
  await Promise.all([writeStarted.promise, questionStarted.promise]);
  assert.equal(world.counts.recordSaves, 0);

  writeGate.resolve();
  await flushMicrotasks();
  assert.ok(world.events.includes('finish:end'));
  assert.equal(world.counts.recordSaves, 0, 'records are not saved while question is still open');

  questionGate.resolve();
  const answer = await run;
  assert.equal(answer.disposition, 'present');
  assert.deepEqual(world.ends, []);
  assert.equal(world.counts.recordSaves, 1);
  assert.ok(world.events.indexOf('finish:end') < world.events.indexOf('state.update:records'));
  assert.ok(world.events.indexOf('otherSide') < world.events.indexOf('state.update:records'));
});

test('one buyer: the own write holds the wallet\'s one place for 12 s on the real effect boundary, and the purchase finishes in the same attempt with one presentation signature', async () => {
  const placeTaken = deferred();
  let writing = false, signedDuringWrite = null;
  const world = await makeWorld({
    async finishImpl(_s, _j, { events, completeOwn }) {
      const op = { operationId: 'TEST-own-record-write', lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true };
      await world.w.config.runCreate(op, async () => {
        writing = true;
        placeTaken.resolve();
        await new Promise((resolve) => setTimeout(resolve, 12_000));
        writing = false;
      });
      events.push('finish:end');
      return completeOwn();
    },
    async issueImpl(_req, _opts, { jobId, buyer, seller: sellerClaim }) {
      await placeTaken.promise;
      return { issuer: buyer, jobId, seller: sellerClaim, sessionNonce: 'a'.repeat(32), expiresAt: NOW + 60_000 };
    },
    onSignBytes: () => { signedDuringWrite = writing; },
  });
  const answer = await world.makeProvider().resolveBuyer(world.input, { writable: () => true });
  assert.equal(answer.disposition, 'present');
  assert.deepEqual({ finish: world.counts.finish, issue: world.counts.issue, signs: world.counts.signs, recordSaves: world.counts.recordSaves },
    { finish: 1, issue: 1, signs: 1, recordSaves: 1 });
  assert.equal(signedDuringWrite, false, 'the presentation was signed after the write gave its place back');
});

test('one buyer: the wait for the wallet\'s place ends when the buyer\'s challenge can no longer be used, and nothing is signed', async () => {
  const placeTaken = deferred(), free = deferred();
  const world = await makeWorld({
    async finishImpl(_s, _j, { completeOwn }) {
      const op = { operationId: 'TEST-own-record-write', lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true };
      await world.w.config.runCreate(op, async () => { placeTaken.resolve(); await free.promise; });
      return completeOwn();
    },
    async issueImpl(_req, _opts, { jobId, buyer, seller: sellerClaim }) {
      await placeTaken.promise;
      setTimeout(free.resolve, 2_000);
      // One second more than the 15 s a presentation needs to reach the buyer in time.
      return { issuer: buyer, jobId, seller: sellerClaim, sessionNonce: 'a'.repeat(32), expiresAt: NOW + 16_000 };
    },
  });
  await assert.rejects(world.makeProvider().resolveBuyer(world.input, { writable: () => true }), { code: 'seller_challenge_expired' });
  assert.deepEqual({ signs: world.counts.signs, evaluate: world.counts.evaluate, recordSaves: world.counts.recordSaves }, { signs: 0, evaluate: 0, recordSaves: 0 });
});

test('S1-1 normal: own write and buyer question start together and finish when buyer record lands first', async () => {
  const writeStarted = deferred();
  const evaluateStarted = deferred();
  const writeGate = deferred();
  const questionGate = deferred();
  const otherSideDone = deferred();
  const world = await makeWorld({
    async finishImpl(_s, _j, { events, completeOwn }) {
      writeStarted.resolve();
      await writeGate.promise;
      events.push('finish:end');
      return completeOwn();
    },
    async evaluateImpl(_req, _opts, { events, makeBuyerRecord }) {
      evaluateStarted.resolve();
      await questionGate.promise;
      const rec = await makeBuyerRecord();
      events.push('evaluate:end');
      queueMicrotask(() => otherSideDone.resolve());
      return rec;
    },
  });
  const provider = world.makeProvider();
  const run = provider.resolveBuyer(world.input, { writable: () => true });
  await Promise.all([writeStarted.promise, evaluateStarted.promise]);

  questionGate.resolve();
  await otherSideDone.promise;
  await flushMicrotasks();
  assert.ok(world.events.includes('otherSide'));
  assert.equal(world.counts.recordSaves, 0, 'records are not saved while own write is still open');

  writeGate.resolve();
  const answer = await run;
  assert.equal(answer.disposition, 'present');
  assert.deepEqual(world.ends, []);
  assert.equal(world.counts.recordSaves, 1);
  assert.ok(world.events.indexOf('finish:end') < world.events.indexOf('state.update:records'));
});

for (const mode of ['null', 'vet.record_changed', 'other-body', 'other-operationId', 'throw']) {
  test(`S1-1 write fails (${mode}) while question waits: aborts question, waits for settlement, then endCheck or throw`, async () => {
    const writeStarted = deferred();
    const issueStarted = deferred();
    const writeGate = deferred();
    const questionAborted = deferred();
    const questionSettled = deferred();
    let sawAbort = false;
    const writeError = new Error('TEST write failed');
    const world = await makeWorld({
      async finishImpl(_s, _j, { completeOwn }) {
        writeStarted.resolve();
        await writeGate.promise;
        if (mode === 'null') return null;
        if (mode === 'vet.record_changed') throw Object.assign(new Error('changed'), { code: 'vet.record_changed' });
        if (mode === 'throw') throw writeError;
        const done = completeOwn();
        if (mode === 'other-body') return { ...done, body: { ...done.body, overallDecision: 'fail' } };
        return { ...done, operationId: '0'.repeat(64) };
      },
      issueImpl(_req, { signal }, { events }) {
        issueStarted.resolve();
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            sawAbort = true;
            events.push('issueChallenge:aborted');
            questionAborted.resolve();
            questionSettled.promise.then(() => {
              events.push('issueChallenge:settled');
              reject(signal.reason ?? new Error('aborted'));
            });
          }, { once: true });
        });
      },
    });
    const provider = world.makeProvider();
    const run = provider.resolveBuyer(world.input, { writable: () => true });
    await Promise.all([writeStarted.promise, issueStarted.promise]);

    let finishedEarly = false;
    run.then(() => { finishedEarly = true; }, () => { finishedEarly = true; });
    writeGate.resolve();
    await questionAborted.promise;
    await flushMicrotasks();
    assert.equal(sawAbort, true, 'question signal must be aborted when write fails');
    assert.equal(finishedEarly, false, 'produceDirected must wait for question settlement');
    assert.deepEqual(world.ends, [], 'endCheck must not run while question is still settling');

    questionSettled.resolve();
    if (mode === 'throw') {
      await assert.rejects(run, (error) => error === writeError);
      assert.deepEqual(world.ends, []);
    } else {
      const answer = await run;
      assert.equal(answer.disposition, 'indeterminate');
      assert.deepEqual(world.ends, [{ jobId: world.jobId, sign: false }]);
      assert.ok(world.events.indexOf('issueChallenge:settled') < world.events.indexOf('endCheck'));
    }
    assert.equal(world.counts.recordSaves, 0);
  });
}

for (const check of ['pin-mismatch', 'missing-record', 'bad-receipt']) {
  test(`S1-1 write fails post-check (${check}): aborts question, waits for settlement, throws unsettled before state.update`, async () => {
    const writeStarted = deferred();
    const issueStarted = deferred();
    const writeGate = deferred();
    const questionAborted = deferred();
    const questionSettled = deferred();
    let sawAbort = false;
    const world = await makeWorld({
      async finishImpl(_s, _j, { completeOwn }) {
        writeStarted.resolve();
        await writeGate.promise;
        const done = completeOwn();
        if (check === 'pin-mismatch') return { ...done, registryHash: '0'.repeat(64) };
        if (check === 'missing-record') return { ...done, signature: null };
        return { ...done, receipt: { ...done.receipt, state: 'accepted' } };
      },
      issueImpl(_req, { signal }, { events }) {
        issueStarted.resolve();
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            sawAbort = true;
            questionAborted.resolve();
            questionSettled.promise.then(() => {
              events.push('issueChallenge:settled');
              reject(signal.reason ?? new Error('aborted'));
            });
          }, { once: true });
        });
      },
    });
    const provider = world.makeProvider();
    const run = provider.resolveBuyer(world.input, { writable: () => true });
    await Promise.all([writeStarted.promise, issueStarted.promise]);
    let settled = false;
    run.then(() => { settled = true; }, () => { settled = true; });
    writeGate.resolve();
    await questionAborted.promise;
    await flushMicrotasks();
    assert.equal(sawAbort, true);
    assert.equal(settled, false);
    questionSettled.resolve();
    await assert.rejects(run, { code: 'seller_vet_reconciliation_required' });
    assert.deepEqual(world.ends, []);
    assert.equal(world.counts.recordSaves, 0);
  });
}

test('S1-1 question fails while write is open: never cuts write, waits for write end, then throws question error', async () => {
  const writeStarted = deferred();
  const questionFailed = deferred();
  const writeGate = deferred();
  const questionError = new Error('TEST question exploded');
  const world = await makeWorld({
    async finishImpl(_s, _j, { events, completeOwn }) {
      writeStarted.resolve();
      await writeGate.promise;
      events.push('finish:end');
      return completeOwn();
    },
    async issueImpl(_req, { signal }, { events }) {
      assert.equal(signal.aborted, false);
      events.push('issueChallenge:fail');
      questionFailed.resolve();
      throw questionError;
    },
  });
  const provider = world.makeProvider();
  const run = provider.resolveBuyer(world.input, { writable: () => true });
  let settled = false;
  run.then(() => { settled = true; }, () => { settled = true; });
  await Promise.all([writeStarted.promise, questionFailed.promise]);
  await flushMicrotasks();
  assert.ok(world.events.includes('issueChallenge:fail'));
  assert.equal(settled, false, 'must wait for open write even after question failed');
  assert.deepEqual(world.ends, []);

  writeGate.resolve();
  await assert.rejects(run, { code: 'counterparty_vet_unavailable' });
  assert.ok(world.events.includes('finish:end'), 'write must finish without being cut');
  assert.deepEqual(world.ends, []);
  assert.equal(world.counts.recordSaves, 0);
});

test('S1-1 question fails while write ends null: waits for write then calls endCheck and returns indeterminate', async () => {
  const writeStarted = deferred();
  const questionFailed = deferred();
  const writeGate = deferred();
  const world = await makeWorld({
    async finishImpl(_s, _j, { events }) {
      writeStarted.resolve();
      await writeGate.promise;
      events.push('finish:null');
      return null;
    },
    async issueImpl(_req, _opts, { events }) {
      events.push('issueChallenge:fail');
      questionFailed.resolve();
      throw new Error('TEST question failed');
    },
  });
  const provider = world.makeProvider();
  const run = provider.resolveBuyer(world.input, { writable: () => true });
  let settled = false;
  run.then(() => { settled = true; }, () => { settled = true; });
  await Promise.all([writeStarted.promise, questionFailed.promise]);
  await flushMicrotasks();
  assert.equal(settled, false);
  assert.deepEqual(world.ends, []);

  writeGate.resolve();
  const answer = await run;
  assert.equal(answer.disposition, 'indeterminate');
  assert.deepEqual(world.ends, [{ jobId: world.jobId, sign: false }]);
  assert.ok(world.events.indexOf('finish:null') < world.events.indexOf('endCheck'));
});

test('S1-1 bad buyer receipt proof fails before state.update', async () => {
  const world = await makeWorld({ otherReceiptState: 'accepted' });
  const provider = world.makeProvider();
  await assert.rejects(provider.resolveBuyer(world.input, { writable: () => true }), { code: 'seller_vet_reconciliation_required' });
  assert.equal(world.counts.recordSaves, 0);
  assert.deepEqual(world.ends, []);
});

test('S1-1 own check not passed starts neither write nor any counterparty call', async () => {
  for (const kind of ['fail', 'indeterminate', 'error', 'null', 'vet.record_changed']) {
    const world = await makeWorld({
      decision: ['fail', 'indeterminate', 'error'].includes(kind) ? kind : 'pass',
      ownNull: kind === 'null',
      ownError: kind === 'vet.record_changed' ? Object.assign(new Error('changed'), { code: 'vet.record_changed' }) : null,
    });
    const provider = world.makeProvider();
    const answer = await provider.resolveBuyer(world.input, { writable: () => true });
    assert.equal(answer.disposition, 'indeterminate');
    assert.equal(world.counts.finish, 0, kind);
    assert.equal(world.counts.issue, 0, kind);
    assert.equal(world.counts.read, 0, kind);
    assert.equal(world.counts.evaluate, 0, kind);
    assert.equal(world.counts.signs, 0, kind);
    assert.deepEqual(world.ends, [{ jobId: world.jobId, sign: kind !== 'null' && kind !== 'vet.record_changed' }]);
  }
});

for (const stopAt of ['finish', 'issueChallenge', 'signPresentation', 'readRecord', 'evaluate', 'late-evaluate-and-unknown-write']) {
  test(`S1-1 stop at ${stopAt} and restart signs, issues, writes, and evaluates at most once`, async () => {
    const stopController = new AbortController();
    let firstRun = true;
    let savedChallenge = null;
    let savedBuyerRecord = null;
    let evaluationAttempts = 0;
    const finishStarted = deferred();
    const issueStarted = deferred();
    const stopGate = deferred();
    const world = await makeWorld({
      async finishImpl(_s, _j, { events, completeOwn }) {
        finishStarted.resolve();
        if (firstRun && stopAt === 'finish') {
          await stopGate.promise;
          events.push('finish:end-late');
          return completeOwn();
        }
        if (firstRun && stopAt === 'late-evaluate-and-unknown-write') {
          events.push('finish:unknown');
          throw Object.assign(new Error('TEST write unknown'), { code: 'indeterminate' });
        }
        events.push('finish:end');
        return completeOwn();
      },
      async issueImpl(_req, { signal }, { events, jobId, buyer, seller: sellerClaim }) {
        issueStarted.resolve();
        if (!savedChallenge) {
          savedChallenge = { issuer: buyer, jobId, seller: sellerClaim, sessionNonce: 'b'.repeat(32), expiresAt: NOW + 60_000 };
        }
        if (firstRun && stopAt === 'issueChallenge') {
          stopController.abort(new Error('TEST stop during issueChallenge'));
          assert.equal(signal.aborted, true);
          events.push('issueChallenge:late');
        }
        return savedChallenge;
      },
      async readImpl(req, { signal }) {
        if (firstRun && stopAt === 'readRecord') {
          stopController.abort(new Error('TEST stop during readRecord'));
          assert.equal(signal.aborted, true);
        }
        if (savedBuyerRecord) return { status: 'present', record: savedBuyerRecord };
        return {
          status: 'unattempted',
          issuer: req.buyer,
          jobId: req.jobId,
          bundleHash: identityBundleHash(req.identityBundle),
          requirementHash: hash(req.requirement),
        };
      },
      onSignBytes() {
        if (firstRun && stopAt === 'signPresentation') {
          stopController.abort(new Error('TEST stop during signPresentation'));
        }
      },
      async evaluateImpl(req, { signal }, { events, makeBuyerRecord }) {
        if (savedBuyerRecord) assert.fail('must not evaluate twice');
        evaluationAttempts += 1;
        savedBuyerRecord = await makeBuyerRecord();
        if (firstRun && (stopAt === 'evaluate' || stopAt === 'late-evaluate-and-unknown-write')) {
          if (stopAt === 'evaluate') stopController.abort(new Error('TEST stop during evaluate'));
          if (stopAt === 'evaluate') assert.equal(signal.aborted, true);
          events.push('evaluate:late');
        }
        return savedBuyerRecord;
      },
    });

    const firstProvider = world.makeProvider();
    const first = firstProvider.resolveBuyer(world.input, { writable: () => !stopController.signal.aborted, signal: stopController.signal });
    if (stopAt === 'finish') {
      await Promise.all([finishStarted.promise, issueStarted.promise]);
      stopController.abort(new Error('TEST stop during finish'));
      stopGate.resolve();
    }
    await assert.rejects(first);
    assert.deepEqual(world.ends, []);

    firstRun = false;
    const secondProvider = world.makeProvider();
    const resumed = await resumeContext(secondProvider, world.input, { twoSided: true })({ writable: () => true });
    assert.equal(resumed.disposition, 'present');
    assert.equal(world.counts.signs, 1, `${stopAt}: presentation signed once`);
    assert.equal(world.counts.ownSigns, 1, `${stopAt}: own record signed once`);
    assert.equal(evaluationAttempts, 1, `${stopAt}: buyer evaluation ran once`);
    assert.equal(world.counts.recordSaves, 1);
  });
}
