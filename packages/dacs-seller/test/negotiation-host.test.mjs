import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '@kynesyslabs/dacs';
import { purchaseDeal } from '@kynesyslabs/dacs/wire';
import './helpers/kit-guard-fixture.mjs';
import { initial, jobId as baseJobId } from './helpers/negotiation-store.mjs';

const { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } = await import('./helpers/commitment-fixture.mjs');
const { privateModule } = await import('./helpers/private-module.mjs');
const { hostAuthority } = await import('./helpers/kit-wallet-session.mjs');
const { seller, buyer, NOW } = await import('./helpers/protocol-fixture.mjs');
const { KIT_TP1_VET_MODE } = await import('./helpers/seller-vet-mode.mjs');
const { signedBuyerClient } = await import('./helpers/signed-buyer-driver.mjs');
const { wireAuthentication, FIXTURE_ENDPOINT } = await import('./helpers/wire-buyer.mjs');
const { fetchAsHost, proxyListener } = await import('./helpers/listener-host.mjs');
const { setKitOperationGuardForTest: setGuard } = await import('../src/kit-operation-guard.mjs');
const { runTalks } = await import('../src/dacs/negotiation/worker.mjs');
const { createSellerTalk } = await import('../src/dacs/negotiation.mjs');

const defer = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

function fakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  const delays = [];
  return {
    delays,
    setTimer(fn, ms) {
      const id = nextId++;
      delays.push(ms);
      tasks.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    pendingCount: () => tasks.size,
    async flushNext() {
      const first = tasks.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      tasks.delete(id);
      await entry.fn();
      return true;
    },
    async flushMatching(predicate, max = 20) {
      let ran = 0;
      while (ran < max) {
        const match = [...tasks.entries()].find(([, entry]) => predicate(entry.ms));
        if (!match) break;
        const [id, entry] = match;
        tasks.delete(id);
        await entry.fn();
        await new Promise(r => setImmediate(r));
        ran++;
      }
      return ran;
    },
    async flushAll(max = 20) {
      let ran = 0;
      while (tasks.size > 0 && ran < max) {
        await this.flushNext();
        ran++;
      }
      return ran;
    },
  };
}

function makeSellerHostFixture(t, { patchHost = src => src, wrap = agent => agent, publicEndpoint = FIXTURE_ENDPOINT } = {}) {
  return (async () => {
    const f = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint });
    const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-neg-host-'));
    const { nativeArtifactAnchor, ...config } = f.config;
    delete config.durableDirectory;
    delete config.commitOnSignature;
    delete config.vetMode;
    delete config.challengeLedger;
    // The made-up runtime starts where the host starts a real talk. Nothing else of the fixed-price host changes.
    const TALK_START = 'if (talkHost !== null) startTalk(talkHost, lease, resumeJobs);';
    assert.equal((await readFile(new URL('../src/host.mjs', import.meta.url), 'utf8')).split(TALK_START).length, 2);
    const baseSrc = source => source
      .replace('const TIMEOUTS =', 'const hostEvents = []; let testTalkRuntime = null; function setTestTalkRuntime(rt) { testTalkRuntime = rt; } let testWrapper=agent=>agent; function setTestWrapper(value){const wrapped=new WeakMap();testWrapper=agent=>{if(!wrapped.has(agent))wrapped.set(agent,value(agent));return wrapped.get(agent);};}\nconst TIMEOUTS =')
      .replace(TALK_START, 'if (testTalkRuntime !== null) { hostEvents.push(\'listen-done\'); startTalk({ runtime: testTalkRuntime }, lease, []); }')
      .replace('now, agent, requireDelegation:', 'now, agent: testWrapper(agent), requireDelegation:')
      .replace('createSellerHttpHandler(agent,', 'createSellerHttpHandler(testWrapper(agent),');
    const api = await privateModule(
      new URL('../src/host.mjs', import.meta.url),
      ['setTestWrapper', 'setTestTalkRuntime', 'hostEvents'],
      source => patchHost(baseSrc(source)),
    );
    api.setTestWrapper(wrap);
    const options = { ...withoutPaymentEvidence(config), artifactAnchor: nativeArtifactAnchor, listener: proxyListener() };
    const hosts = [];
    const start = async (changes = {}) => {
      const h = await api.startSellerHost({
        dataDirectory,
        buildCapabilities: async lease => ({ ...options, ...paymentEvidenceFor(lease), ...hostAuthority(), ...changes }),
      });
      hosts.push(h);
      return h;
    };
    t.after(async () => {
      await chmod(dataDirectory, 0o700);
      for (const h of hosts) await h.close().catch(() => {});
      await rm(dataDirectory, { recursive: true, force: true });
    });
    const client = (host, request) => signedBuyerClient({
      url: host.url,
      authentication: wireAuthentication(
        { buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: seller.claim, sign: seller.signBytes }, listingPin: host.listingPin, clock: () => NOW },
        () => request.proposal.plan.agreementHash,
      ),
      timeoutMs: 60000,
      fetchImpl: fetchAsHost(),
    });
    return { ...f, api, start, dataDirectory, client };
  })();
}

function makePurchaseDealWorld({ amount = '2.3' } = {}) {
  const jobId = baseJobId;
  const generatedAt = Date.UTC(2026, 1, 1);
  const timeoutMs = 300_000;
  const end = generatedAt + timeoutMs + 30_000;
  const sessionEnd = end + 1_800_000;
  const closedAt = generatedAt + 30_000;
  const rail = { railId: 'demos-native:DEM', railVersion: 1 };
  const price = a => ({ amount: a, currency: 'DEM' });
  const pricing = { kind: 'negotiable', bandCenter: price('2.5'), minPct: 20, maxPct: 10 };
  const seeded = byte => {
    const seed = Uint8Array.from(Buffer.alloc(32, byte));
    const raw = Buffer.from(core.rawPublicKey(core.publicKeyFromSeed(seed))).toString('hex');
    return { claim: `did:demos:agent:${raw}`, sign: bytes => core.ed25519Sign(bytes, core.privateKeyFromSeed(seed)) };
  };
  const makeParty = (claim, locator) => {
    const identityBundle = {
      bundleVersion: '1', presentedBy: claim, presentedAt: generatedAt - 1000,
      claims: [{ ref: claim }],
      presentation: { kind: 'per-claim', signatures: [{ ref: claim, signature: 'proof' }] },
    };
    const vetRecordRef = { anchor: { kind: 'storage-program', locator }, contentHash: core.sha256Hex(locator) };
    return {
      input: { identityBundle, vetRecordRef },
      binding: { primaryClaim: claim, vetRecordRef, bundleHash: core.identityBundleHash(identityBundle) },
    };
  };
  const buyerKey = seeded(2);
  const sellerKey = seeded(3);
  const buyerParty = makeParty(buyerKey.claim, 'stor:buyer');
  const sellerParty = makeParty(sellerKey.claim, 'stor:seller');
  const unsigned = {
    dacsVersion: '1', listingVersion: 1, listingId: 'quote-1',
    seller: {
      identity: {
        bundleVersion: '1', presentedBy: sellerKey.claim, presentedAt: Date.UTC(2026, 0, 1),
        claims: [{ ref: sellerKey.claim }],
        presentation: { kind: 'per-claim', signatures: [{ ref: sellerKey.claim, signature: 'id-proof' }] },
      },
      displayName: 'Report', publicEndpoint: FIXTURE_ENDPOINT,
    },
    offering: {
      title: 'Report', description: 'Report', category: 'data.test', tags: ['report'],
      deliverable: { kind: 'storage-program', accessModel: 'public' },
    },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pricing,
    acceptedRails: [rail],
    pipeline: [
      { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: rail.railId } },
      { kind: 'deliver-storage-program' },
    ],
    terms: { deadlineSecAfterCommit: 21_600 },
    validity: { notBefore: Date.UTC(2026, 0, 1), notAfter: Date.UTC(2027, 0, 1) },
  };
  const listingHash = core.contentHash(unsigned);
  const listingDoc = {
    ...unsigned,
    signature: {
      algorithm: 'ed25519', signer: sellerKey.claim,
      value: Buffer.from(sellerKey.sign(Buffer.from(`dacs-listing:v1:${listingHash}`, 'utf8'))).toString('base64url'),
    },
  };
  const pin = { listingId: listingDoc.listingId, version: listingDoc.listingVersion, contentHash: listingHash };
  const verifiedListing = { disposition: 'verified', listing: listingDoc, pin };
  const authority = {
    verifiedListing, buyer: buyerParty.input, seller: sellerParty.input, selectedRail: rail,
    payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: 'destination' }],
  };
  const channelId = core.sha256Hex('ch-15');
  const lastMessageHash = core.sha256Hex(JSON.stringify([channelId, '2.1', amount, 'accept', 2]));
  const session = {
    rfqSessionVersion: '1', status: 'accepted', jobId, channelId, listingPin: pin,
    buyer: buyerParty.binding, seller: sellerParty.binding, pricing, initiator: 'buyer',
    maxTurns: 4, timeoutMs, startedAt: generatedAt - 1000, awaitingSince: generatedAt - 1,
    expectedSender: buyerKey.claim, turnCount: 2, lastSequence: 3, lastMessageHash,
    standingProposal: { rfqProposalVersion: '1', price: price(amount), proposer: sellerKey.claim, sequence: 2 },
    agreed: { ...price(amount), sequence: 3, messageHash: lastMessageHash },
  };
  const draft = core.deriveRfqAgreement({ ...authority, session, generatedAt });
  if (!('payeeBoundAgreementVersion' in draft)) throw new Error('expected draft');
  const agreement = { ...structuredClone(draft), signatures: [] };
  const unsignedHash = core.contentHash({ ...agreement });
  agreement.signatures = agreement.parties.map(({ primaryClaim }) => ({
    party: primaryClaim,
    algorithm: 'ed25519',
    value: Buffer.from(core.sha256Hex(primaryClaim + unsignedHash).repeat(2), 'hex').toString('base64url'),
  }));
  const agreementHash = core.contentHash({ ...agreement });
  const job = {
    role: 'seller', jobId, operationId: jobId, authority, priceTalk: true, // as the seller's purchase.mjs marks every job of a talk
    lifecycle: { revision: 1, session, finalized: structuredClone(agreement) },
    talk: { revision: 1, endsAt: end, closedAt },
    ends: { session: sessionEnd, delegation: sessionEnd, command: sessionEnd },
    stopped: false, arrivedAt: closedAt, boundHash: agreementHash,
    admission: { agreementHash, admittedAt: closedAt },
  };
  const resolved = {
    agreement: structuredClone(agreement), agreementHash, rfqSession: structuredClone(session),
    live: true, output: {}, contextDelta: {}, phaseSummary: [{ index: 0, kind: 'negotiate-rfq', outcome: 'ok' }],
  };
  const state = { clockNow: closedAt, swaps: 0, talkAllowedCalls: 0, allowTalk: true, throwOnTalkAllowed: false, authorize: true };
  const host = {
    withJob: async (id, run) => { assert.equal(id, jobId); return run(); },
    read: () => structuredClone(job),
    clock: () => state.clockNow,
    authorized: () => state.authorize,
    talkAllowed: () => {
      state.talkAllowedCalls += 1;
      if (state.throwOnTalkAllowed) throw new Error('talkAllowed must not be called post-commitment');
      return state.allowTalk;
    },
    resolve: async () => ({ ok: true, value: structuredClone(resolved) }),
    swap: (saved, purchase, through) => {
      if (state.clockNow > through) return false;
      if (saved.lifecycle.revision !== job.lifecycle.revision || saved.talk.revision !== job.talk.revision) return false;
      job.talk.purchase = purchase;
      job.talk.revision += 1;
      state.swaps += 1;
      return true;
    },
  };
  return { jobId, end, sessionEnd, closedAt, agreementHash, agreement, job, resolved, state, host };
}

test('runTalks and createSellerTalk refuse missing deps, guard off, and aborted signal before any effect', () => {
  assert.deepEqual(runTalks({}), { ok: false, code: 'runtime' });
  assert.deepEqual(createSellerTalk({}), { ok: false, code: 'runtime' });
  const timers = fakeTimers();
  const ac = new AbortController();
  ac.abort();
  let connected = 0;
  const cancelled = runTalks({
    account: 'acct-1', nodeKey: 'node-1', subnet: 'sub-1',
    connectSocket: async () => { connected++; return { ok: false, code: 'offline' }; },
    listJobs: async () => [], processJob: async () => ({ ok: true }),
    now: () => 1000, setTimer: timers.setTimer, clearTimer: timers.clearTimer, onError: () => {},
    signal: ac.signal,
  });
  assert.deepEqual(cancelled, { ok: false, code: 'cancelled' });
  assert.equal(connected, 0);

  setGuard('off');
  try {
    const blocked = runTalks({
      account: 'acct-1', nodeKey: 'node-1', subnet: 'sub-1',
      connectSocket: async () => { connected++; return { ok: false, code: 'offline' }; },
      listJobs: async () => [], processJob: async () => ({ ok: true }),
      now: () => 1000, setTimer: timers.setTimer, clearTimer: timers.clearTimer, onError: () => {},
    });
    assert.deepEqual(blocked, { ok: false, code: 'kit_operation_guard_off' });
    assert.equal(connected, 0);
  } finally {
    setGuard('testnet-tp1');
  }
});

test('runTalks shares one socket per account/node/subnet, backs off +5/+15/+30s, pauses on clock, and closes late sockets idempotently', async () => {
  const pool = new Map();
  const timers = fakeTimers();
  let connectCount = 0;
  let closeCount = 0;
  let clockReady = false;
  const hello = defer();
  const modes = ['hello', 'denied', 'clock', 'hang'];
  const statuses = [];

  const a = runTalks({
    account: 'acct-share', nodeKey: 'node-a', subnet: 'sub-a', socketPool: pool,
    connectSocket: async (_key, signal) => {
      const mode = modes[connectCount++] ?? 'ok';
      if (mode === 'hello' || mode === 'denied' || mode === 'clock') return { ok: false, code: mode };
      if (mode === 'hang') {
        await hello.promise;
        return { ok: true, value: { close: () => { closeCount++; } } };
      }
      signal.addEventListener('abort', () => {}, { once: true });
      return { ok: true, value: { close: () => { closeCount++; } } };
    },
    listJobs: async () => ['job-1'],
    processJob: async () => ({ ok: true }),
    now: () => 10_000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onError: () => {},
    onStatus: s => statuses.push(s),
    clockCaughtUp: () => clockReady,
    backoffMs: [5_000, 15_000, 30_000],
    sweepIntervalMs: 60_000,
  });
  assert.equal(a.ok, true);

  // Second handle for same account/node/subnet shares the single socket loop.
  const b = runTalks({
    account: 'acct-share', nodeKey: 'node-a', subnet: 'sub-a', socketPool: pool,
    connectSocket: async () => { connectCount += 100; return { ok: false, code: 'offline' }; },
    listJobs: async () => [],
    processJob: async () => ({ ok: true }),
    now: () => 10_000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onError: () => {},
    sweepIntervalMs: 60_000,
  });
  assert.equal(b.ok, true);
  assert.equal(a.value.socketState().refs, 2);

  await new Promise(r => setImmediate(r));
  // First connect returned 'hello' -> backoff 5000.
  assert.ok(timers.delays.includes(5_000));
  // Advance past 'denied' (15000) and 'clock' (30000) reconnect timers only.
  await timers.flushMatching(ms => ms <= 30_000, 3);
  assert.ok(timers.delays.includes(15_000));
  assert.ok(timers.delays.includes(30_000));
  assert.ok(statuses.some(s => s.state === 'clock' && s.reason === 'clock'));
  assert.equal(connectCount, 3, 'clock failure paused reconnect before catching up');

  // Release clock wait -> enters hanging connect.
  clockReady = true;
  await timers.flushMatching(ms => ms <= 30_000, 1);
  await new Promise(r => setImmediate(r));
  assert.equal(connectCount, 4);

  // Stopping only one handle keeps the shared socket open.
  await b.value.stop();
  assert.equal(a.value.socketState().refs, 1);
  assert.equal(closeCount, 0);

  // Stopping last handle cancels waits; late socket resolving afterward is closed once idempotently.
  const stopping = a.value.stop();
  hello.resolve();
  await stopping;
  await a.value.stop();
  assert.equal(closeCount, 1);
  assert.equal(pool.size, 0);
});

test('runTalks isolates per-job queues capped at 16 and wakes local sweeps without a socket', async () => {
  const pool = new Map();
  const timers = fakeTimers();
  const gate = defer();
  const started = [];
  const swept = [];
  const errors = [];

  const worker = runTalks({
    account: 'acct-iso', nodeKey: 'node-i', subnet: 'sub-i', socketPool: pool,
    connectSocket: async () => new Promise(() => {}), // hangs forever
    listJobs: async () => ['job-slow', 'job-fast'],
    processJob: async (id, event) => {
      started.push(`${id}:${event.kind}`);
      if (id === 'job-slow' && event.kind === 'push') await gate.promise;
      if (event.kind === 'timer') swept.push(id);
      return { ok: true };
    },
    now: () => 5000, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    onError: e => errors.push(e),
    sweepIntervalMs: 1000,
  });
  assert.equal(worker.ok, true);

  // Fill job-slow queue past cap of 16 while first push is in-flight.
  const first = worker.value.push('job-slow', { n: 0 });
  assert.equal(first.ok, true);
  await new Promise(r => setImmediate(r));
  for (let i = 1; i <= 16; i++) {
    assert.equal(worker.value.push('job-slow', { n: i }).ok, true);
  }
  assert.deepEqual(worker.value.push('job-slow', { n: 17 }), { ok: false, code: 'busy' });
  assert.equal(worker.value.queueSize('job-slow'), 16);

  // Independent job-fast runs immediately even though job-slow is flooded and socket hangs.
  assert.equal(worker.value.push('job-fast', { n: 1 }).ok, true);
  await new Promise(r => setImmediate(r));
  assert.ok(started.includes('job-fast:push'));

  // Sweep wakes jobs even with no socket.
  await timers.flushAll(1);
  await new Promise(r => setImmediate(r));
  assert.ok(swept.includes('job-fast'));

  // Stop waits for in-flight writer before resolving.
  let stopped = false;
  const stopping = worker.value.stop().then(() => { stopped = true; });
  await new Promise(r => setImmediate(r));
  assert.equal(stopped, false);
  gate.resolve();
  await stopping;
  assert.equal(stopped, true);
  assert.deepEqual(worker.value.push('job-fast', { n: 2 }), { ok: false, code: 'cancelled' });
  assert.equal(errors.length, 0);
});

test('createSellerTalk exposes entry, passive status, act, and resume with guard checks', async () => {
  let writes = 0;
  let resumeCalls = 0;
  const row = { ...initial(), B: initial().lastClock + 90 * 60_000 };
  const talk = {
    load: async () => ({ status: 'ok', record: structuredClone(row) }),
    withJob: async (_id, run) => run(),
    compareAndSwap: async () => { writes++; return { status: 'written', record: row }; },
  };
  const lifecycle = { load: async () => ({ status: 'missing' }) };
  const facade = createSellerTalk({
    account: 'acct-f', nodeKey: 'node-f', subnet: 'sub-f', listJobs: async () => [row.jobId],
    talk, lifecycle,
    entry: async input => ({ ok: true, value: { input } }),
    act: async (id, rev, action) => ({ ok: true, value: { id, rev, action } }),
    resume: async id => { resumeCalls++; return { ok: true, value: { id } }; },
    connectSocket: async () => ({ ok: false, code: 'offline' }),
    processJob: async () => ({ ok: true }),
    now: () => row.lastClock,
    setTimer: () => 1,
    clearTimer: () => {},
    onError: () => {},
    socketPool: new Map(),
  });
  assert.equal(facade.ok, true);
  const view = await facade.value.status(baseJobId);
  assert.equal(view.ok, true);
  assert.equal(view.value.state, 'opening');
  assert.equal(writes, 0);
  assert.equal(resumeCalls, 0);
  assert.equal((await facade.value.entry({ jobId: baseJobId })).ok, true);
  assert.equal((await facade.value.act(baseJobId, 0, { kind: 'stop' })).ok, true);
  assert.equal((await facade.value.resume(baseJobId)).ok, true);
  assert.equal(resumeCalls, 1);

  setGuard('off');
  try {
    assert.deepEqual(await facade.value.entry({}), { ok: false, code: 'kit_operation_guard_off' });
    assert.deepEqual(await facade.value.act(baseJobId, 0, {}), { ok: false, code: 'kit_operation_guard_off' });
    assert.deepEqual(await facade.value.resume(baseJobId), { ok: false, code: 'kit_operation_guard_off' });
    assert.deepEqual(facade.value.start(), { ok: false, code: 'kit_operation_guard_off' });
    // Passive status stays available while guard is off.
    assert.equal((await facade.value.status(baseJobId)).ok, true);
  } finally {
    setGuard('testnet-tp1');
  }
  await facade.value.stop();
});

test('Neighbours with real startSellerHost: hanging hello, validator/RPC failures, and push flood leave fixed purchase unaffected, and close settles writers before store close', async t => {
  const hello = defer();
  const writerGate = defer();
  const writerStarted = defer();
  let socketCloses = 0;
  let storeClosed = false;
  let connectStep = 0;
  let runtimeHandle;

  const f = await makeSellerHostFixture(t, {
    patchHost: source => source
      .replace('ownership.adopt(\'store\', () => store.close());', 'ownership.adopt(\'store\', () => { hostEvents.push(\'store-close\'); return store.close(); });'),
  });
  const events = f.api.hostEvents;
  const pool = new Map();
  let workerRef = null;
  const timers = fakeTimers();
  runtimeHandle = {
    start(signal) {
      events.push('talk-start');
      const started = runTalks({
        account: 'acct-real', nodeKey: 'node-real', subnet: 'sub-real', socketPool: pool, signal,
        connectSocket: async () => {
          const step = connectStep++;
          events.push(`connect-${step}`);
          if (step === 0) {
            await hello.promise;
            return { ok: false, code: 'denied' };
          }
          if (step === 1) return { ok: false, code: 'offline' };
          return { ok: true, value: { close: () => { socketCloses++; events.push('socket-close'); } } };
        },
        listJobs: async () => [baseJobId],
        processJob: async (_id, event) => {
          if (event.kind === 'push') {
            writerStarted.resolve();
            await writerGate.promise;
            storeClosed = events.includes('store-close');
            events.push(storeClosed ? 'writer-after-store-close' : 'writer-settled');
          }
          return { ok: true };
        },
        now: () => NOW, setTimer: timers.setTimer, clearTimer: timers.clearTimer, onError: () => {},
        sweepIntervalMs: 60_000,
      });
      workerRef = started.value;
      return started;
    },
    stop: async () => {
      events.push('talk-stop');
      await workerRef?.stop();
    },
  };
  f.api.setTestTalkRuntime(runtimeHandle);

  const host = await f.start();
  assert.ok(events.indexOf('listen-done') >= 0);
  assert.ok(events.indexOf('talk-start') > events.indexOf('listen-done'));
  assert.ok(events.includes('connect-0'));

  // Flood the talk queue while hello hangs.
  for (let i = 0; i < 17; i++) workerRef.push(baseJobId, { i });
  assert.deepEqual(workerRef.push(baseJobId, { i: 99 }), { ok: false, code: 'busy' });
  await writerStarted.promise;

  // Release hanging hello through validator failure ('denied') and RPC failure ('offline').
  hello.resolve();
  await new Promise(r => setImmediate(r)); // the refusal is answered with a wait, which must be there before it is ended
  assert.equal(await timers.flushMatching(ms => ms <= 30_000, 2), 2);
  assert.ok(events.includes('connect-2'));

  // Fixed-price HTTP proposal still completes normally across relay failures and push flood.
  const request = await f.proposal(host);
  const answer = await f.client(host, request).propose(request);
  assert.equal(answer.disposition, 'complete');

  // Drain and close: socket closes idempotently and writer finishes BEFORE store closes.
  await host.drain();
  let closed = false;
  const closing = host.close().then(() => { closed = true; });
  await new Promise(r => setImmediate(r));
  assert.equal(closed, false);
  writerGate.resolve();
  await closing;
  assert.equal(closed, true);
  assert.equal(socketCloses, 1);
  assert.ok(!events.includes('writer-after-store-close'));
  assert.ok(events.includes('writer-settled'));
  assert.ok(events.includes('store-close'));
  assert.ok(events.indexOf('writer-settled') < events.indexOf('store-close'));
  await runtimeHandle.stop();
  assert.equal(socketCloses, 1);
});

test('Bind, Fence, Transfer, and Paid without copy with real purchaseDeal', async () => {
  // Bind: missing closedAt refuses; altered hash argument refuses; mismatched boundHash refuses; valid closedAt adopts once.
  const bindWorld = makePurchaseDealWorld();
  const savedClosedAt = bindWorld.job.talk.closedAt;
  delete bindWorld.job.talk.closedAt;
  assert.deepEqual(await purchaseDeal(bindWorld.host, bindWorld.jobId, bindWorld.agreementHash, 'adopt'), { ok: false, code: 'missing' });
  bindWorld.job.talk.closedAt = savedClosedAt;
  assert.deepEqual(await purchaseDeal(bindWorld.host, bindWorld.jobId, core.sha256Hex('wrong'), 'adopt'), { ok: false, code: 'commitment' });
  const savedBound = bindWorld.job.boundHash;
  bindWorld.job.boundHash = core.sha256Hex('wrong');
  assert.deepEqual(await purchaseDeal(bindWorld.host, bindWorld.jobId, bindWorld.agreementHash, 'adopt'), { ok: false, code: 'commitment' });
  bindWorld.job.boundHash = savedBound;
  const bound = await purchaseDeal(bindWorld.host, bindWorld.jobId, bindWorld.agreementHash, 'adopt');
  assert.equal(bound.ok, true);
  assert.equal(bindWorld.state.swaps, 1);
  assert.deepEqual(bindWorld.job.talk.purchase, { operationId: bindWorld.jobId, jobId: bindWorld.jobId, agreementHash: bindWorld.agreementHash });

  // Fence: personal Stop blocks adoption before pointer swap (no pointer, no price).
  const fenceWorld = makePurchaseDealWorld();
  fenceWorld.job.stopped = true;
  assert.deepEqual(await purchaseDeal(fenceWorld.host, fenceWorld.jobId, fenceWorld.agreementHash, 'adopt'), { ok: false, code: 'stopped' });
  assert.equal(fenceWorld.job.talk.purchase, undefined);
  assert.equal(fenceWorld.state.swaps, 0);

  // Transfer: first matching request at B + 21 min with live === false succeeds; B + 21 min + 1 ms fails late; wrong boundHash fails commitment.
  const lateWorld = makePurchaseDealWorld();
  lateWorld.resolved.live = false;
  lateWorld.state.clockNow = lateWorld.end + 1_260_000;
  lateWorld.job.admission = { agreementHash: lateWorld.agreementHash, admittedAt: lateWorld.closedAt };
  assert.equal((await purchaseDeal(lateWorld.host, lateWorld.jobId, lateWorld.agreementHash, 'adopt')).ok, true);
  assert.equal(lateWorld.state.swaps, 1);
  // Retry after adoption reuses pointer without a second swap.
  assert.equal((await purchaseDeal(lateWorld.host, lateWorld.jobId, lateWorld.agreementHash, 'adopt')).ok, true);
  assert.equal(lateWorld.state.swaps, 1);

  const tooLateWorld = makePurchaseDealWorld();
  tooLateWorld.state.clockNow = tooLateWorld.end + 1_260_000 + 1;
  assert.deepEqual(await purchaseDeal(tooLateWorld.host, tooLateWorld.jobId, tooLateWorld.agreementHash, 'adopt'), { ok: false, code: 'late' });
  assert.equal(tooLateWorld.job.talk.purchase, undefined);

  const wrongBindWorld = makePurchaseDealWorld();
  wrongBindWorld.job.boundHash = core.sha256Hex('other-hash');
  assert.deepEqual(await purchaseDeal(wrongBindWorld.host, wrongBindWorld.jobId, wrongBindWorld.agreementHash, 'adopt'), { ok: false, code: 'commitment' });
  assert.equal(wrongBindWorld.job.talk.purchase, undefined);

  // Paid without copy: pre-commitment calls talkAllowed and checks liveChain; post-commitment never calls talkAllowed.
  const paidWorld = makePurchaseDealWorld();
  assert.equal((await purchaseDeal(paidWorld.host, paidWorld.jobId, paidWorld.agreementHash, 'adopt')).ok, true);
  assert.ok(paidWorld.state.talkAllowedCalls > 0);
  paidWorld.job.commitment = { agreementHash: paidWorld.agreementHash, pattern: 'rfq', chain: 'chain-1' };
  paidWorld.job.liveChain = 'chain-wrong';
  paidWorld.state.throwOnTalkAllowed = true;
  assert.deepEqual(await purchaseDeal(paidWorld.host, paidWorld.jobId, paidWorld.agreementHash, 'deliver'), { ok: false, code: 'commitment' });
  paidWorld.job.liveChain = 'chain-1';
  const originalSessionEnd = paidWorld.job.ends.session;
  paidWorld.state.clockNow = originalSessionEnd + 10_000;
  assert.equal((await purchaseDeal(paidWorld.host, paidWorld.jobId, paidWorld.agreementHash, 'deliver')).ok, true);
});

test('purchaseDeal adopts, delivers after payment and refuses after the drain, with a made-up purchase host beside a started seller host', async t => {
  const f = await makeSellerHostFixture(t);
  let draining = false;
  const world = makePurchaseDealWorld();
  const baseAuth = world.host.authorized;
  world.host.authorized = (...args) => !draining && baseAuth(...args);
  f.api.setTestTalkRuntime({
    start: () => ({ ok: true, value: {} }),
    stop: async () => { draining = true; return Promise.reject(new Error('stop-boom')); },
  });
  const host = await f.start();
  t.after(() => host.close().catch(() => {}));

  // The purchase host is made up; only the drain comes from the started seller host.
  assert.equal(typeof host.seller, 'string');
  assert.equal((await purchaseDeal(world.host, world.jobId, world.agreementHash, 'adopt')).ok, true);
  assert.equal(world.state.swaps, 1);

  // Paid without copy succeeds after commitment without calling talkAllowed.
  world.job.commitment = { agreementHash: world.agreementHash, pattern: 'rfq', chain: 'chain-1' };
  world.job.liveChain = 'chain-1';
  world.state.throwOnTalkAllowed = true;
  world.state.clockNow = world.job.ends.session + 10_000;
  assert.equal((await purchaseDeal(world.host, world.jobId, world.agreementHash, 'deliver')).ok, true);

  // Drain sets draining and rejects stop without an unhandled rejection; Fence blocks new adoption.
  await host.drain();
  const fenced = makePurchaseDealWorld();
  assert.equal(draining, true);
  // A stopped seller loses the right to adopt, and its saved stop is read with the job.
  fenced.host.authorized = (...args) => !draining && baseAuth(...args);
  assert.deepEqual(await purchaseDeal(fenced.host, fenced.jobId, fenced.agreementHash, 'adopt'), { ok: false, code: 'denied' });
  fenced.job.stopped = draining;
  assert.deepEqual(await purchaseDeal(fenced.host, fenced.jobId, fenced.agreementHash, 'adopt'), { ok: false, code: 'stopped' });
  assert.equal(fenced.state.swaps, 0);
});

test('runTalks clock pause without clockCaughtUp keeps highest clock and uses backoff schedule', async () => {
  const pool = new Map();
  const timers = fakeTimers();
  const statuses = [];
  let clock = 100_000;
  let connects = 0;

  const worker = runTalks({
    account: 'acct-clk', nodeKey: 'node-clk', subnet: 'sub-clk', socketPool: pool,
    connectSocket: async () => {
      connects += 1;
      if (connects === 1) {
        clock = 50_000;
        return { ok: false, code: 'clock' };
      }
      return { ok: true, value: { close: () => {} } };
    },
    listJobs: async () => [],
    processJob: async () => ({ ok: true }),
    now: () => clock,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onError: () => {},
    onStatus: s => statuses.push(s),
    backoffMs: [5_000, 15_000, 30_000],
    sweepIntervalMs: 60_000,
  });
  assert.equal(worker.ok, true);
  await new Promise(r => setImmediate(r));
  assert.equal(connects, 1);
  assert.deepEqual(timers.delays.filter(d => d <= 30_000), [5_000]);

  // Still rolled back at 50_000 and 99_999: must NOT reconnect; uses 15_000 then 30_000 backoff.
  await timers.flushMatching(ms => ms <= 30_000, 1);
  assert.equal(connects, 1);
  assert.deepEqual(timers.delays.filter(d => d <= 30_000), [5_000, 15_000]);
  clock = 99_999;
  await timers.flushMatching(ms => ms <= 30_000, 1);
  assert.equal(connects, 1);
  assert.deepEqual(timers.delays.filter(d => d <= 30_000), [5_000, 15_000, 30_000]);
  assert.ok(statuses.some(s => s.state === 'clock' && s.reason === 'clock'));

  // Caught up at 100_000: clears pause and reconnects.
  clock = 100_000;
  await timers.flushMatching(ms => ms <= 30_000, 1);
  await new Promise(r => setImmediate(r));
  assert.equal(connects, 2);
  await worker.value.stop();
});

test('createSellerTalk.stop waits for in-flight entry/act/resume and reacts to external signal abort', async () => {
  const entryGate = defer();
  const actGate = defer();
  const resumeGate = defer();
  const row = { ...initial(), B: initial().lastClock + 90 * 60_000 };
  const talk = {
    load: async () => ({ status: 'ok', record: structuredClone(row) }),
    withJob: async (_id, run) => run(),
  };
  const lifecycle = { load: async () => ({ status: 'missing' }) };
  const facade = createSellerTalk({
    account: 'acct-wait', nodeKey: 'node-wait', subnet: 'sub-wait', listJobs: async () => [row.jobId],
    talk, lifecycle,
    entry: async () => { await entryGate.promise; return { ok: true, value: 'e' }; },
    act: async () => { await actGate.promise; return { ok: true, value: 'a' }; },
    resume: async () => { await resumeGate.promise; return { ok: true, value: 'r' }; },
    connectSocket: async () => ({ ok: false, code: 'offline' }),
    processJob: async () => ({ ok: true }),
    now: () => row.lastClock,
    setTimer: () => 1, clearTimer: () => {}, onError: () => {},
    socketPool: new Map(),
  });
  assert.equal(facade.ok, true);
  const p1 = facade.value.entry({ jobId: baseJobId });
  const p2 = facade.value.act(baseJobId, 0, { kind: 'stop' });
  const p3 = facade.value.resume(baseJobId);
  let stopped = false;
  const stopping = facade.value.stop().then(() => { stopped = true; });
  await new Promise(r => setImmediate(r));
  assert.equal(stopped, false);
  entryGate.resolve();
  actGate.resolve();
  await new Promise(r => setImmediate(r));
  assert.equal(stopped, false);
  resumeGate.resolve();
  await stopping;
  assert.equal(stopped, true);
  assert.equal((await p1).ok, true);
  assert.equal((await p2).ok, true);
  assert.equal((await p3).ok, true);

  // External abort stops facade, updates running(), and cancels new calls.
  const ac = new AbortController();
  const facade2 = createSellerTalk({
    account: 'acct-abort', nodeKey: 'node-abort', subnet: 'sub-abort', listJobs: async () => [row.jobId],
    talk, lifecycle,
    entry: async () => ({ ok: true, value: 'e' }),
    act: async () => ({ ok: true, value: 'a' }),
    resume: async () => ({ ok: true, value: 'r' }),
    connectSocket: async () => ({ ok: false, code: 'offline' }),
    processJob: async () => ({ ok: true }),
    now: () => row.lastClock,
    setTimer: () => 1, clearTimer: () => {}, onError: () => {},
    socketPool: new Map(),
  });
  assert.equal(facade2.value.start(ac.signal).ok, true);
  assert.equal(facade2.value.running(), true);
  ac.abort();
  await new Promise(r => setImmediate(r));
  assert.equal(facade2.value.running(), false);
  assert.deepEqual(await facade2.value.entry({ jobId: baseJobId }), { ok: false, code: 'cancelled' });
  assert.deepEqual(await facade2.value.act(baseJobId, 0, {}), { ok: false, code: 'cancelled' });
  assert.deepEqual(await facade2.value.resume(baseJobId), { ok: false, code: 'cancelled' });
});

test('runTalks hands off shared socket loop callbacks when first caller stops', async () => {
  const pool = new Map();
  const timersA = fakeTimers();
  const timersB = fakeTimers();
  const statusesA = [];
  const statusesB = [];
  const eventsA = [];
  const eventsB = [];
  let onCloseA = null;
  let sharedCloseCount = 0;

  const a = runTalks({
    account: 'acct-ho', nodeKey: 'node-ho', subnet: 'sub-ho', socketPool: pool,
    connectSocket: async () => {
      eventsA.push('connect');
      return { ok: true, value: { close: () => { sharedCloseCount += 1; }, onClose: fn => { onCloseA = fn; } } };
    },
    listJobs: async () => [], processJob: async () => ({ ok: true }),
    now: () => { eventsA.push('now'); return 1_000; },
    setTimer: (fn, ms) => { eventsA.push('setTimer'); return timersA.setTimer(fn, ms); },
    clearTimer: id => { eventsA.push('clearTimer'); timersA.clearTimer(id); },
    onError: () => {}, onStatus: s => statusesA.push(s.state),
    sweepIntervalMs: 60_000,
  });
  assert.equal(a.ok, true);
  await new Promise(r => setImmediate(r));
  assert.equal(typeof onCloseA, 'function');

  const b = runTalks({
    account: 'acct-ho', nodeKey: 'node-ho', subnet: 'sub-ho', socketPool: pool,
    connectSocket: async () => {
      eventsB.push('connect');
      return { ok: true, value: { close: () => { sharedCloseCount += 1; } } };
    },
    listJobs: async () => [], processJob: async () => ({ ok: true }),
    now: () => { eventsB.push('now'); return 2_000; },
    setTimer: (fn, ms) => { eventsB.push('setTimer'); return timersB.setTimer(fn, ms); },
    clearTimer: id => { eventsB.push('clearTimer'); timersB.clearTimer(id); },
    onError: () => {}, onStatus: s => statusesB.push(s.state),
    sweepIntervalMs: 60_000,
  });
  assert.equal(b.ok, true);

  await a.value.stop();
  const aCountAfterStop = eventsA.length;
  const aStatusCountAfterStop = statusesA.length;
  assert.equal(sharedCloseCount, 0);

  // Disconnect triggers reconnect using B's timer, clock, status, and connectSocket only.
  onCloseA();
  await new Promise(r => setImmediate(r));
  assert.ok(statusesB.includes('offline'));
  await timersB.flushMatching(ms => ms <= 30_000, 1);
  await new Promise(r => setImmediate(r));
  assert.equal(eventsA.length, aCountAfterStop);
  assert.equal(statusesA.length, aStatusCountAfterStop);
  assert.equal(eventsB.filter(e => e === 'connect').length, 1);
  assert.ok(statusesB.includes('connected'));
  await b.value.stop();
  assert.equal(sharedCloseCount, 2);
});

test('runTalks preserves queued events when kitOperationAdmitted turns false mid-drain', async () => {
  const pool = new Map();
  const gate = defer();
  const processed = [];
  const errors = [];
  const worker = runTalks({
    account: 'acct-g', nodeKey: 'node-g', subnet: 'sub-g', socketPool: pool,
    connectSocket: async () => new Promise(() => {}),
    listJobs: async () => [],
    processJob: async (_id, event) => {
      processed.push(event.input.n);
      if (event.input.n === 1) {
        await gate.promise;
      }
      return { ok: true };
    },
    now: () => 1_000, setTimer: () => 1, clearTimer: () => {},
    onError: e => errors.push(e),
    sweepIntervalMs: 60_000,
  });
  assert.equal(worker.ok, true);
  assert.equal(worker.value.push('job-q', { n: 1 }).ok, true);
  await new Promise(r => setImmediate(r));
  assert.equal(worker.value.push('job-q', { n: 2 }).ok, true);
  assert.equal(worker.value.push('job-q', { n: 3 }).ok, true);
  assert.equal(worker.value.queueSize('job-q'), 2);

  setGuard('off');
  try {
    gate.resolve();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.deepEqual(processed, [1]);
    assert.equal(worker.value.queueSize('job-q'), 2);
    assert.deepEqual(errors, ['kit_operation_guard_off']);
  } finally {
    setGuard('testnet-tp1');
  }
  assert.equal(worker.value.wake('job-q').ok, true);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.deepEqual(processed, [1, 2, 3]);
  await worker.value.stop();
});

test('runTalks reconnects on connectRelay return shape without onClose and preserves wake alongside full push queue', async () => {
  const pool = new Map();
  const timers = fakeTimers();
  const statuses = [];
  let connects = 0;
  let closes = 0;
  let currentTarget = null;
  const makeSocket = () => {
    const target = new EventTarget();
    target.readyState = 1;
    currentTarget = target;
    return target;
  };
  const gate = defer();
  const seen = [];
  const worker = runTalks({
    account: 'acct-dom', nodeKey: 'node-dom', subnet: 'sub-dom', socketPool: pool,
    connectSocket: async () => {
      connects += 1;
      const socket = makeSocket();
      return { ok: true, value: Object.freeze({ socket, session: {}, guard: {}, close: () => { closes += 1; socket.readyState = 3; } }) };
    },
    listJobs: async () => [],
    processJob: async (_id, event) => {
      seen.push(event.kind);
      if (event.kind === 'push') await gate.promise;
      return { ok: true };
    },
    now: () => 1_000, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    onError: () => {}, onStatus: s => statuses.push(s.state),
    backoffMs: [5_000, 15_000, 30_000], sweepIntervalMs: 60_000,
  });
  await new Promise(r => setImmediate(r));
  assert.equal(connects, 1);

  // Trigger real WebSocket-style 'close' event on opened.value.socket.
  currentTarget.dispatchEvent(new Event('close'));
  await new Promise(r => setImmediate(r));
  assert.ok(statuses.includes('offline'));
  await timers.flushMatching(ms => ms <= 30_000, 1);
  await new Promise(r => setImmediate(r));
  assert.equal(connects, 2);
  assert.equal(closes, 1);

  // Fill push queue to cap (1 in-flight + 16 deferred); wake still queues without 'busy'.
  assert.equal(worker.value.push('job-w', { n: 0 }).ok, true);
  await new Promise(r => setImmediate(r));
  for (let i = 1; i <= 16; i++) assert.equal(worker.value.push('job-w', { n: i }).ok, true);
  assert.deepEqual(worker.value.push('job-w', { n: 17 }), { ok: false, code: 'busy' });
  assert.equal(worker.value.wake('job-w').ok, true);
  gate.resolve();
  await worker.value.stop();
  assert.equal(closes, 2);
});

test('runTalks resumes socket loop after brief guard off, and createSellerTalk uses withJob and surfaces an error of the job list', async () => {
  const pool = new Map();
  const timers = fakeTimers();
  let connects = 0;
  let withJobCalls = 0;
  const errors = [];
  setGuard('off');
  const poolCheck = runTalks({
    account: 'acct-resume', nodeKey: 'node-r', subnet: 'sub-r', socketPool: pool,
    connectSocket: async () => { connects += 1; return { ok: true, value: { close: () => {} } }; },
    listJobs: async () => [], processJob: async () => ({ ok: true }),
    now: () => 1_000, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    onError: () => {}, backoffMs: [5_000, 15_000, 30_000], sweepIntervalMs: 60_000,
  });
  assert.deepEqual(poolCheck, { ok: false, code: 'kit_operation_guard_off' });
  setGuard('testnet-tp1');

  const worker = runTalks({
    account: 'acct-resume', nodeKey: 'node-r', subnet: 'sub-r', socketPool: pool,
    connectSocket: async () => {
      connects += 1;
      if (connects === 1) return { ok: false, code: 'offline' };
      return { ok: true, value: { close: () => {} } };
    },
    listJobs: async () => [], processJob: async () => ({ ok: true }),
    now: () => 1_000, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    onError: () => {}, backoffMs: [5_000, 15_000, 30_000], sweepIntervalMs: 60_000,
  });
  await new Promise(r => setImmediate(r));
  assert.equal(connects, 1);
  setGuard('off');
  await timers.flushMatching(ms => ms <= 30_000, 1);
  assert.equal(worker.value.socketState().state, 'blocked');
  setGuard('testnet-tp1');
  await timers.flushMatching(ms => ms <= 30_000, 1);
  await new Promise(r => setImmediate(r));
  assert.equal(connects, 2);
  await worker.value.stop();

  const row = { ...initial(), B: initial().lastClock + 90 * 60_000 };
  const sweepTimers = fakeTimers();
  const facade = createSellerTalk({
    account: 'acct-inv', nodeKey: 'node-inv', subnet: 'sub-inv', listJobs: async () => { throw new Error('store'); },
    talk: {
      load: async () => ({ status: 'ok', record: structuredClone(row) }),
      withJob: async (_id, run) => { withJobCalls += 1; return run(); },
    },
    lifecycle: { load: async () => ({ status: 'missing' }) },
    entry: async () => ({ ok: true }), act: async () => ({ ok: true }), resume: async () => ({ ok: true }),
    connectSocket: async () => ({ ok: false, code: 'offline' }),
    processJob: async () => ({ ok: true }),
    now: () => row.lastClock, setTimer: sweepTimers.setTimer, clearTimer: sweepTimers.clearTimer,
    onError: e => errors.push(e?.message ?? e), sweepIntervalMs: 1_000, socketPool: new Map(),
  });
  assert.equal((await facade.value.status(baseJobId)).ok, true);
  assert.equal(withJobCalls, 1);
  assert.equal(facade.value.start().ok, true);
  await sweepTimers.flushMatching(ms => ms === 1_000, 1);
  assert.ok(errors.includes('store'));
  await facade.value.stop();

  // Bad record thrown by talkView is caught and returned as store error.
  const badFacade = createSellerTalk({
    account: 'acct-bad', nodeKey: 'node-bad', subnet: 'sub-bad', listJobs: async () => [],
    talk: {
      load: async () => ({ status: 'ok', record: {} }),
      withJob: async (_id, run) => run(),
    },
    lifecycle: { load: async () => ({ status: 'missing' }) },
    entry: async () => ({ ok: true }), act: async () => ({ ok: true }), resume: async () => ({ ok: true }),
    connectSocket: async () => ({ ok: false, code: 'offline' }),
    processJob: async () => ({ ok: true }),
    now: () => row.lastClock, setTimer: () => 1, clearTimer: () => {},
    onError: () => {}, socketPool: new Map(),
  });
  assert.deepEqual(await badFacade.value.status(baseJobId), { ok: false, code: 'store' });
});
