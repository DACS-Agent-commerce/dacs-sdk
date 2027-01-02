import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize, contentHash, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan,
  deriveFixedPriceAgreement, ed25519Sign, finalizeFixedPriceAgreementContributions,
  privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, sha256Hex,
} from '@kynesyslabs/dacs';
import { fixtureListing, fixtureIdentityBundle } from './fixtures/listings.mjs';
import {
  createDurableRfqLifecycleClient, createInMemoryDurableRfqLifecycleStore, createInMemoryRfqLifecycleNetwork,
  deriveRfqAgreement, rfqLifecyclePacketId,
} from '@kynesyslabs/dacs/negotiate';
import './helpers/kit-guard-fixture.mjs';
import { initial, jobId, lifecycleRecord } from './helpers/negotiation-store.mjs';

const { agreementInput, contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { setKitOperationGuardForTest: setGuard } = await import('../src/kit-operation-guard.mjs');
const { createTalkWorker } = await import('../src/dacs/negotiation/worker.mjs');
const { advances } = await import('../src/dacs/negotiation/store.mjs');
const { world: schedulerWorld } = await import('./helpers/negotiation-scheduler.mjs');
const hash = value => sha256Hex(canonicalize(value));
const T = 300_000;
const A = initial().lastClock;
const B = A + 90 * 60_000;
const { buyer, seller } = initial().binding;
const listingPin = { listingId: 'quote', version: 1, contentHash: hash('listing') };
const peerKey = buyer.slice(-64);
const buyerOpening = {
  unsigned: { openVersion: '1', role: 'buyer', contextHash: hash('ctx'), fresh: hash('bf'), lockKey: hash('bk'), prior: null },
  signature: { algorithm: 'ed25519', signer: buyer, value: 'open-buyer' },
};
const sellerOpening = (ctxHash = hash('ctx')) => ({
  unsigned: { openVersion: '1', role: 'seller', contextHash: ctxHash,
    fresh: hash('sf'), lockKey: hash('sk'), prior: hash(buyerOpening) },
  signature: { algorithm: 'ed25519', signer: seller, value: 'open-seller' },
});

function turnPacket(sequence, type, sender = buyer, extra = {}) {
  const channelId = extra.channelId ?? hash('ch');
  const unsigned = {
    canonicalChannelMessageVersion: '1', channelId, sequence, sender, sentAt: extra.sentAt ?? A,
    type, body: { rfqBodyVersion: '1', ...extra.body },
    ...(extra.refs ? { refs: extra.refs } : {}),
  };
  const message = { ...unsigned, signature: { algorithm: 'ed25519', signer: sender, value: 'sig-' + sequence } };
  return {
    packet: { kind: 'turn', packetVersion: '1', packetId: extra.packetId ?? ('p' + sequence),
      jobId, channelId, sender, recipient: sender === buyer ? seller : buyer,
      message: Buffer.from(JSON.stringify(message)).toString('base64url') },
    unsigned,
    messageHash: hash(unsigned),
  };
}

function harness(overrides = {}) {
  const state = {
    now: A, wall: A, elapsed: 0, startWall: A, lockDepth: 0, joinLockDepth: null,
    allowed: true, calls: [], receipts: [], aborts: [], resumes: 0, received: [], decodes: 0,
    row: { ...initial(), binding: { jobId, buyer, seller, listingPin }, B,
      entry: { unsigned: { expiresAt: A + T } }, signatureSlots: { entry: { signature: 'entry-sig' } },
      lastClock: A, processedMessages: [], highestProcessed: 0, highestAuthentic: 0, highestReserved: 0,
      arrivals: {}, submissions: {}, proofs: {}, first: {}, staged: [], evidence: [], contradictions: [] },
    record: { storeVersion: 2, revision: 0, role: 'seller', jobId, channelId: null, numberGiven: 0,
      outbox: [], transcript: [], session: { status: 'open', timeoutMs: T, startedAt: A, awaitingSince: A } },
    crashOn: null,
    joinResult: null,
    verifyOpeningResult: { ok: true, peerKey, algorithm: 'ed25519' },
    verifyReceiptResult: null,
    verifyTurnFn: null,
    receiveFn: null,
    applySavedProofFn: null,
    decodeFn: null,
    sendAbortFn: null,
    resumeOutboxFn: null,
    casResult: null,
  };
  state.joinResult = { status: 'ready', buyerOpening, sellerOpening: sellerOpening() };

  const talk = {
    withJob: async (_id, run) => {
      state.lockDepth++;
      try { return await run(); } finally { state.lockDepth--; }
    },
    load: async () => ({ status: 'ok', record: structuredClone(state.row) }),
    compareAndSwap: async (_role, id, expected, next) => {
      if (state.casResult) {
        const overridden = state.casResult(next, expected);
        if (overridden) return overridden;
      }
      if (id !== jobId || expected !== state.row.revision || next.revision !== expected + 1) return { status: 'stale' };
      if (state.crashOn === 'before') throw new Error('crash-before');
      state.row = structuredClone(next);
      if (state.crashOn === 'after') throw new Error('crash-after');
      return { status: 'written', record: structuredClone(state.row) };
    },
  };
  const lifecycle = {
    load: async () => ({ status: state.record ? 'ok' : 'missing', record: state.record ? structuredClone(state.record) : undefined }),
  };
  const relay = {
    join: async () => { state.joinLockDepth = state.lockDepth; state.calls.push('join'); return state.joinResult; },
    received: async (id, seq, h) => { state.receipts.push({ id, seq, messageHash: h }); },
  };
  const client = {
    receive: async packet => {
      state.received.push(packet);
      if (state.receiveFn) return state.receiveFn(packet);
      return { status: 'ready', record: structuredClone(state.record) };
    },
    applySavedProof: async (id, packetId, proof) => {
      state.calls.push({ kind: 'applySavedProof', id, packetId, proof });
      if (state.applySavedProofFn) return state.applySavedProofFn(id, packetId, proof);
      return { status: 'ready', record: structuredClone(state.record) };
    },
    sendAbort: async (id, reason) => {
      state.aborts.push({ id, reason });
      if (state.sendAbortFn) return state.sendAbortFn(id, reason);
      return { status: 'ready', record: structuredClone(state.record) };
    },
    resumeOutbox: async () => {
      state.resumes++;
      if (state.resumeOutboxFn) return state.resumeOutboxFn();
      return { status: 'ready' };
    },
  };
  state.client = client;
  // Every message that waits in a saved row carries the finish of its first check.
  state.read = ({ unsigned: { sequence }, messageHash }, verifiedAt = A) => {
    state.row.first[messageHash] = { verdict: 'pass', verifiedAt, sequence, repliesTo: null };
  };

  const makeWorker = (extra = {}) => createTalkWorker({
    talk, lifecycle, relay,
    directAgreement: async (h, _id, _op, bytes) => {
      state.decodes++;
      state.lastDecodeHost = h;
      if (state.decodeFn) return state.decodeFn(bytes, h);
      return null;
    },
    createLifecycleClient: opts => { state.clientOpts = opts; return client; },
    talkAllowed: () => state.allowed,
    maySellerSign: async () => ({ ok: true, value: new Uint8Array(64) }),
    verifyOpening: async () => state.verifyOpeningResult,
    verifyReceipt: async (_row, _rec, input, peer) => {
      state.calls.push({ kind: 'verifyReceipt', peer });
      return state.verifyReceiptResult ?? { verdict: 'pass', channelId: state.row.channelId,
        receiver: seller, sequence: input.sequence, messageHash: input.messageHash, verifiedAt: state.now };
    },
    verifyTurn: async (row, rec, packet, parsed) => {
      if (state.verifyTurnFn) return state.verifyTurnFn(row, rec, packet, parsed);
      return { authenticated: true, reflected: false, peerAbort: parsed?.unsigned.type === 'abort',
        abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: state.now };
    },
    verifyAgreementContribution: async () => true,
    mayCosign: async () => true,
    deadlineOf: rec => rec.session.awaitingSince + rec.session.timeoutMs,
    now: () => state.now,
    wall: () => state.wall,
    elapsed: () => state.elapsed,
    startWall: state.startWall,
    setTimer: () => ({}),
    clearTimer: () => {},
    onError: err => state.calls.push({ kind: 'error', err }),
    ...extra,
  }).value;

  state.worker = makeWorker(overrides);
  state.restart = (extra = {}) => { state.worker = makeWorker(extra); return state.worker; };
  state.openChannel = async () => {
    const res = await state.worker.open(jobId, new AbortController().signal);
    assert.equal(res.ok, true);
    state.record.channelId = res.value.channelId;
    return res.value;
  };
  return state;
}

test('missing dependencies refuse before any effect and kit guard blocks worker methods', async t => {
  const missing = createTalkWorker({});
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'runtime');
  const h = harness();
  setGuard('off');
  t.after(() => setGuard('testnet-tp1'));
  assert.equal((await h.worker.open(jobId)).code, 'kit_operation_guard_off');
  assert.equal((await h.worker.ingest(jobId, { kind: 'turn' })).code, 'kit_operation_guard_off');
  assert.equal((await h.worker.markClosed(jobId)).code, 'kit_operation_guard_off');
  assert.equal((await h.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).code, 'kit_operation_guard_off');
  assert.deepEqual(h.calls, []);
});

test('opening releases lock during join, derives channel once and survives crash around save', async () => {
  const h = harness();
  h.joinResult = { status: 'waiting' };
  const waiting = await h.worker.open(jobId);
  assert.deepEqual(waiting, { ok: true, value: { status: 'waiting' } });
  assert.equal(h.joinLockDepth, 0);
  assert.equal(h.row.channelId, undefined);

  h.joinResult = { status: 'ready', buyerOpening, sellerOpening: sellerOpening() };
  h.crashOn = 'before';
  await assert.rejects(() => h.worker.open(jobId), /crash-before/);
  assert.equal(h.row.channelId, undefined);
  h.crashOn = null;
  h.restart();
  const opened = await h.openChannel();
  assert.match(opened.channelId, /^[a-f0-9]{64}$/);
  assert.equal(h.joinLockDepth, 0);
  assert.deepEqual(h.row.peerOpening, { key: peerKey, algorithm: 'ed25519' });
  h.restart();
  const replayed = await h.worker.open(jobId);
  assert.deepEqual(replayed.value, opened);
});

test('Proof: hooks, receipt peer key verification, first-read exhaustion, contradiction and number exhaustion', async () => {
  const h = harness();
  const own = turnPacket(2, 'counter', seller);
  h.record.outbox.push({ packet: own.packet, state: 'indeterminate' });
  h.row.submissions[own.packet.packetId] = A;
  h.row.arrivals.prop = A + 10;
  h.row.highestReserved = 5;
  const { channelId } = await h.openChannel();
  own.packet.channelId = channelId;
  h.record.outbox[0].packet.channelId = channelId;
  const hooks = h.clientOpts.hooks;
  assert.equal(hooks.numberFloor(jobId), 5);
  assert.equal(hooks.numberFloor('other'), 0);
  assert.equal(hooks.firstArrival('prop'), A + 10);
  assert.equal(hooks.firstSubmitted(own.packet.packetId), A);

  // Altered / failed / indeterminate receipt gives no credit and passes opening peer key.
  for (const verdict of ['error', 'fail', 'indeterminate']) {
    h.verifyReceiptResult = { verdict };
    assert.equal((await h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: own.messageHash })).code, verdict);
    assert.equal(h.row.proofs[own.packet.packetId], undefined);
    assert.deepEqual(h.calls.at(-1).peer, { key: peerKey, algorithm: 'ed25519' });
  }

  // First failed read exhausts reply even if a later read passes; separate timely receipt still confirms.
  const badReply = turnPacket(3, 'counter', buyer, { channelId, refs: { repliesTo: 2 } });
  h.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: false, abortWellFormed: true, firstReadVerdict: 'indeterminate', verifiedAt: A + 50 });
  await h.worker.ingest(jobId, { kind: 'turn', packet: badReply.packet });
  assert.equal(h.row.first[badReply.messageHash].verdict, 'indeterminate');
  h.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: false, abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + 60 });
  await h.worker.ingest(jobId, { kind: 'turn', packet: badReply.packet });
  assert.equal(h.row.first[badReply.messageHash].verdict, 'indeterminate');
  assert.equal(hooks.mayConfirmReply(badReply.messageHash), false);

  h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 2, messageHash: own.messageHash, verifiedAt: A + T };
  const confirmed = await h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: own.messageHash });
  assert.equal(confirmed.ok, true);
  assert.equal(h.row.proofs[own.packet.packetId].verifiedAt, A + T);

  // Number exhaustion ends locally and refuses retryRound.
  const h2 = harness();
  const ch2 = (await h2.openChannel()).channelId;
  h2.receiveFn = () => ({ status: 'rejected', reason: 'RFQ message has no number left' });
  const res = await h2.worker.ingest(jobId, { kind: 'turn', packet: turnPacket(1, 'offer', buyer, { channelId: ch2 }).packet });
  assert.equal(res.code, 'channel-failure');
  assert.equal(h2.row.outboxExhausted, true);
  assert.equal((await h2.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).code, 'changed');
});

test('Broken order: gap alone passes, unseen lower turn records both proofs and sends one abort', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const p1 = turnPacket(1, 'offer', buyer, { channelId });
  const p5 = turnPacket(5, 'accept', buyer, { channelId, body: { acceptedSequence: 2 } });
  const p3 = turnPacket(3, 'counter', buyer, { channelId });
  assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: p1.packet })).ok, true);
  assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: p5.packet })).ok, true);
  assert.equal(h.row.highestProcessed, 5);
  assert.equal(h.aborts.length, 0);
  // Exact duplicate repeats eligible saved receipt.
  assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: p5.packet })).value.action, 'duplicate');
  assert.equal(h.receipts.filter(r => r.seq === 5).length, 2);
  // Collision at old number gives number_conflict without receipt.
  const hCol = harness();
  const chCol = (await hCol.openChannel()).channelId;
  const orig = turnPacket(2, 'offer', buyer, { channelId: chCol });
  const alt = turnPacket(2, 'counter', buyer, { channelId: chCol });
  await hCol.worker.ingest(jobId, { kind: 'turn', packet: orig.packet });
  const colRes = await hCol.worker.ingest(jobId, { kind: 'turn', packet: alt.packet });
  assert.equal(colRes.code, 'number_conflict');
  assert.equal(hCol.row.terminalCause, 'channel-failure');
  assert.equal(hCol.row.contradictions.length, 1);
  assert.equal(hCol.receipts.filter(r => r.seq === 2).length, 1);
  // Unseen lower turn 3 triggers order_conflict with both proofs and one abort/channel-failure.
  const ordRes = await h.worker.ingest(jobId, { kind: 'turn', packet: p3.packet });
  assert.equal(ordRes.code, 'order_conflict');
  assert.equal(h.row.terminalCause, 'channel-failure');
  assert.equal(h.row.stopped, true);
  assert.equal(h.row.contradictions.length, 1);
  assert.deepEqual(h.aborts, [{ id: jobId, reason: 'channel-failure' }]);
  assert.equal(h.receipts.filter(r => r.seq === 3).length, 0);
});

test('a buyer turn conflicts with the number already given to an unsigned seller draft', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  h.record.numberGiven = 2;
  h.record.draft = turnPacket(2, 'counter', seller, { channelId }).unsigned;
  const { packet } = turnPacket(2, 'counter', buyer, { channelId });
  const result = await h.worker.ingest(jobId, { kind: 'turn', packet });
  assert.equal(result.code, 'number_conflict');
  assert.equal(h.row.stopped, true);
  assert.equal(h.row.contradictions[0].code, 'number_conflict');
  assert.deepEqual(h.row.contradictions[0].proofs[0].draft, h.record.draft);
  assert.equal(h.row.staged?.length ?? 0, 0);
});

test('a staged turn cannot take the number of an unsigned seller draft on retry', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const peer = turnPacket(2, 'counter', buyer, { channelId });
  h.row.staged.push(peer.packet);
  h.read(peer);
  h.record.numberGiven = 2;
  h.record.draft = turnPacket(2, 'counter', seller, { channelId }).unsigned;
  const result = await h.worker.retryRound(jobId, { retry: () => ({ ok: true }) });
  assert.equal(result.code, 'number_conflict');
  assert.equal(h.row.stopped, true);
  assert.equal(h.row.contradictions[0].code, 'number_conflict');
  const [ours, theirs] = h.row.contradictions[0].proofs;
  assert.deepEqual(ours.draft, h.record.draft);
  assert.deepEqual(theirs.packet, peer.packet);
  assert.deepEqual(h.received, []);
  assert.deepEqual(h.receipts, []);
});

test('a verified withdrawal on our unsigned counter ends once even if the worker restarts during receipt', async () => {
  for (const staged of [false, 'staged', 'held']) {
    const h = harness();
    const { channelId } = await h.openChannel();
    const peer = turnPacket(2, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } });
    h.record.numberGiven = 2;
    h.record.draft = turnPacket(2, 'counter', seller, { channelId }).unsigned;
    h.casResult = next => { assert.equal(advances(h.row, next), true); };
    const retry = () => h.restart().retryRound(jobId, { retry: () => assert.fail('ended talk') });
    if (staged) {
      h.read(peer);
      if (staged === 'held') h.row.heldAbort = peer.packet;
      else h.row.staged.push(peer.packet);
      h.receiveFn = () => ({ status: 'unavailable' });
      assert.equal((await retry()).code, 'store');
      assert.deepEqual(h.row.heldAbort ?? h.row.staged[0], peer.packet);
    }
    h.receiveFn = () => ({ status: 'rejected', reason: 'negotiation.number_conflict', record: h.record });
    const result = await (staged ? retry() : h.worker.ingest(jobId, { kind: 'turn', packet: peer.packet }));
    assert.equal(result.code, 'number_conflict');
    assert.equal(h.row.terminalCause, 'channel-failure');
    assert.deepEqual(h.row.staged, []);
    assert.equal(h.row.heldAbort, undefined);
    assert.equal(h.row.contradictions.length, 1);
    assert.deepEqual(h.row.contradictions[0].proofs[1].packet, peer.packet);
    const revision = h.row.revision;
    assert.equal((await retry()).code, 'changed');
    assert.equal(h.row.revision, revision);
    assert.deepEqual([h.aborts, h.receipts], [[], []]);
  }
});

test('crossing an unsigned withdrawal consumes the buyer withdrawal with just its receipt', async () => {
  for (const staged of [false, true]) {
    const h = harness();
    const { channelId } = await h.openChannel();
    const options = { channelId, body: { reason: 'withdrawn' } };
    const peer = turnPacket(2, 'abort', buyer, options);
    h.record.numberGiven = 2;
    h.record.draft = turnPacket(2, 'abort', seller, options).unsigned;
    h.casResult = next => { assert.equal(advances(h.row, next), true); };
    const retry = () => h.restart().retryRound(jobId, { retry: () => assert.fail('ended talk') });
    if (staged) {
      h.row.staged.push(peer.packet);
      h.read(peer);
      await retry();
    } else await h.worker.ingest(jobId, { kind: 'turn', packet: peer.packet });
    assert.equal(h.row.terminalCause, 'aborted');
    assert.equal((await retry()).code, 'changed');
    assert.deepEqual([h.row.contradictions, h.row.staged, h.aborts], [[], [], []]);
    assert.deepEqual(h.received, [peer.packet]);
    assert.deepEqual(h.receipts, [{ id: jobId, seq: 2, messageHash: peer.messageHash }]);
  }
});

test('Contradictions: reserved Agreement slot ends silently and contradictory receipt conflicts', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const own = turnPacket(2, 'counter', seller, { channelId });
  h.record.outbox.push({ packet: own.packet, state: 'indeterminate' });
  h.row.submissions[own.packet.packetId] = A;
  h.row.signatureSlots.agreement = { bytes: 'slot' };
  h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 2, messageHash: hash('different'), verifiedAt: A + 50 };
  const res = await h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: hash('different') });
  assert.equal(res.code, 'number_conflict');
  assert.equal(h.row.terminalCause, 'channel-failure');
  assert.equal(h.row.contradictions.length, 1);
  assert.equal(h.aborts.length, 0);

  // After closedAt, contradiction is evidence only and preserves closedAt.
  const hClosed = harness();
  const chClosed = (await hClosed.openChannel()).channelId;
  hClosed.row.closedAt = A;
  hClosed.row.processedMessages.push({ sequence: 5, messageHash: hash('p5'), eligibleReceipt: true });
  hClosed.row.highestProcessed = 5;
  const late = turnPacket(3, 'offer', buyer, { channelId: chClosed });
  const ev = await hClosed.worker.ingest(jobId, { kind: 'turn', packet: late.packet });
  assert.deepEqual(ev, { ok: true, value: { action: 'evidence-only' } });
  assert.equal(hClosed.row.terminalCause, undefined);
  assert.equal(hClosed.row.closedAt, A);
  assert.equal(hClosed.aborts.length, 0);
});

test('Crossing stops: unsent vs submitted lower turn, malformed abort, and colliding own stop', async () => {
  // Unsent lower turn (firstSubmitted null) applies peer abort at once; receipt only for well-formed abort.
  for (const wellFormed of [true, false]) {
    const h = harness();
    const { channelId } = await h.openChannel();
    const lower = turnPacket(2, 'counter', seller, { channelId });
    h.record.outbox.push({ packet: lower.packet, state: 'pending' });
    h.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: true,
      abortWellFormed: wellFormed, firstReadVerdict: 'pass', verifiedAt: A + 10 });
    const abort = turnPacket(3, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } });
    const res = await h.worker.ingest(jobId, { kind: 'turn', packet: abort.packet });
    assert.deepEqual(res, { ok: true, value: { action: 'peer-abort', receipt: wellFormed } });
    assert.equal(h.row.stopped, true);
    assert.equal(h.row.heldAbort, undefined);
    assert.equal(h.receipts.length, wellFormed ? 1 : 0);
    assert.equal(h.received.length, 1);
  }

  // Submitted lower turn holds peer abort without receipt across restart.
  const h = harness();
  const { channelId } = await h.openChannel();
  const lower = turnPacket(2, 'counter', seller, { channelId });
  h.record.outbox.push({ packet: lower.packet, state: 'indeterminate' });
  h.row.submissions[lower.packet.packetId] = A;
  const abort = turnPacket(3, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } });
  const held = await h.worker.ingest(jobId, { kind: 'turn', packet: abort.packet });
  assert.deepEqual(held, { ok: true, value: { action: 'held-abort' } });
  h.restart();
  assert.equal(h.row.stopped, true);
  assert.deepEqual(h.row.heldAbort, abort.packet);
  assert.equal(h.receipts.length, 0);

  // Colliding peer abort at the same sequence as our pending signed stop ends channel-failure with both proofs and no receipt.
  const hc = harness();
  const chc = (await hc.openChannel()).channelId;
  const ownStop = turnPacket(102, 'abort', seller, { channelId: chc, body: { reason: 'withdrawn' } });
  hc.record.outbox.push({ packet: ownStop.packet, state: 'indeterminate' });
  const peerStop = turnPacket(102, 'abort', buyer, { channelId: chc, body: { reason: 'withdrawn' } });
  const col = await hc.worker.ingest(jobId, { kind: 'turn', packet: peerStop.packet });
  assert.equal(col.code, 'number_conflict');
  assert.equal(hc.row.terminalCause, 'channel-failure');
  assert.equal(hc.row.contradictions.length, 1);
  assert.equal(hc.received.length, 1);
  assert.equal(hc.receipts.length, 0);
});

const makeWallet = tag => {
  const seed = new Uint8Array(32).fill(tag);
  const priv = privateKeyFromSeed(seed);
  const hex = Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString('hex');
  return { claim: `did:demos:agent:${hex}`, address: `0x${hex}`, signBytes: bytes => Buffer.from(ed25519Sign(bytes, priv)) };
};

async function skewedProposal() {
  const h = harness();
  const b = makeWallet(21), s = makeWallet(22);
  const { authority, buyerNonce, sellerNonce } = await lifecycleRecord();
  const { listing, pin } = authority.verifiedListing;
  authority.buyer.identityBundle = fixtureIdentityBundle(b, A - 1);
  listing.seller.identity = authority.seller.identityBundle = fixtureIdentityBundle(s, A - 1, { sessionBound: false });
  listing.signature.signer = s.claim;
  pin.contentHash = contentHash(listing);
  const input = { ...authority, buyerNonce, sellerNonce, jobId };
  const network = createInMemoryRfqLifecycleNetwork();
  const store = createInMemoryDurableRfqLifecycleStore();
  const side = (role, wallet) => createDurableRfqLifecycleClient({
    role, store, nowMs: () => A, verifyAgreementContribution: contributionVerifier,
    numberFloor: () => 0, mayConfirmReply: () => false, firstArrival: () => A, firstSubmitted: () => A,
    signChannelMessage: ({ signedBytes }) => ({ signatureVersion: '1', signer: wallet.claim, algorithm: 'ed25519',
      value: wallet.signBytes(signedBytes).toString('base64url') }),
    agreementSigner: { party: wallet.claim, algorithm: 'ed25519', sign: wallet.signBytes },
    transport: { publish: async packet => ({ ...await network.transport.publish(packet), verifiedAt: A }), reconcile: network.transport.reconcile },
  });
  const ours = side('seller', s), theirs = side('buyer', b);
  const ready = result => { assert.equal(result.status, 'ready', result.reason); return result.record; };
  for (const client of [ours, theirs]) ready(await client.open(input));
  ready(await theirs.sendOffer(jobId, { rfqProposalVersion: '1', price: listing.pricing.bandCenter }));
  ready(await ours.receive(network.take(s.claim)));
  h.record = ready(await ours.sendAccept(jobId));
  const { session, channelId } = h.record;
  assert.equal(session.status, 'accepted');
  Object.assign(h.row, { channelId, binding: { jobId, buyer: b.claim, seller: s.claim, listingPin: pin } });
  const plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, generatedAt: A + 600_001 }));
  const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'buyer',
    { party: b.claim, algorithm: 'ed25519', sign: b.signBytes });
  const packet = { packetVersion: '1', kind: 'agreement-proposal', jobId, channelId, sender: b.claim, recipient: s.claim, plan, buyerContribution };
  const packetId = rfqLifecyclePacketId(packet);
  h.decodeFn = () => ({ ...packet, packetId });
  const effects = [], effect = () => { effects.push('unexpected'); throw new Error('unexpected effect'); };
  const restart = () => h.restart({ createLifecycleClient: ({ hooks }) => createDurableRfqLifecycleClient({
    role: 'seller', store, nowMs: () => h.wall, ...hooks, verifyAgreementContribution: contributionVerifier,
    transport: { publish: effect, reconcile: effect }, signChannelMessage: effect, mayCosign: effect,
    agreementSigner: { party: s.claim, algorithm: 'ed25519', sign: effect },
  }) });
  restart();
  return { h, effects, restart, store, packetId };
}

test('A clock difference holds the real hosted proposal without a receipt, signature or stop through restart', async () => {
  const { h, effects, restart, store, packetId } = await skewedProposal();
  const before = await store.load('seller', jobId);
  for (const at of [A, A + 1]) {
    h.wall = at;
    const result = await h.worker.ingest(jobId, { kind: 'propose', bytes: 'raw2', observedAt: at });
    assert.deepEqual(result, { ok: false, code: 'indeterminate', reason: "RFQ agreement generation time is too far from this side's clock" });
    assert.deepEqual(await store.load('seller', jobId), before);
    assert.equal(h.row.arrivals[packetId], A);
    const retained = h.row.staged.find(item => item.packetId === packetId);
    assert.deepEqual([retained.arrivedAt, retained.verdict], [A, undefined]);
    assert.deepEqual([h.row.terminalCause, h.row.preStopDeadline, h.row.proposalId, h.row.first[packetId]], Array(4).fill(undefined));
    assert.deepEqual([effects, h.receipts, h.aborts, h.resumes], [[], [], [], 0]);
    restart();
  }
});

test('Skew: missing arrival holds, future waits, bad decode sends nothing and storage failure holds', async () => {
  const h = harness();
  await h.openChannel();
  const id1 = sha256Hex('raw');
  // Missing arrival -> hold as indeterminate.
  assert.equal((await h.worker.ingest(jobId, { kind: 'propose', packetId: id1, bytes: 'raw', observedAt: null })).code, 'indeterminate');
  // An absent decoder result leaves the proposal undecided.
  h.decodeFn = () => null;
  assert.equal((await h.worker.ingest(jobId, { kind: 'propose', packetId: id1, bytes: 'raw', observedAt: A })).code, 'indeterminate');
  assert.equal(h.received.length, 0);
  // Future valid proposal within +600000 ms saves first arrival and waits without receiving.
  h.decodeFn = () => ({ kind: 'agreement-proposal', packetId: id1, plan: { draft: { generatedAt: A + 600_000 } } });
  const future = await h.worker.ingest(jobId, { kind: 'propose', packetId: id1, bytes: 'raw', observedAt: A });
  assert.deepEqual(future, { ok: true, value: { status: 'waiting', retryAt: A + 600_000 } });
  assert.equal(h.row.arrivals[id1], A);
  // Retry with later observedAt keeps original first arrival.
  h.now = A + 50;
  await h.worker.ingest(jobId, { kind: 'propose', packetId: id1, bytes: 'raw', observedAt: A + 50 });
  assert.equal(h.row.arrivals[id1], A);
  // Storage failure on stale proposal propagates store without resumeOutbox.
  const hStore = harness();
  await hStore.openChannel();
  const id3 = sha256Hex('raw3');
  hStore.decodeFn = () => ({ kind: 'agreement-proposal', packetId: id3, plan: { draft: { generatedAt: A + 600_001 } } });
  hStore.receiveFn = () => ({ status: 'unavailable', reason: 'store' });
  const storeErr = await hStore.worker.ingest(jobId, { kind: 'propose', packetId: id3, bytes: 'raw3', observedAt: A });
  assert.equal(storeErr.code, 'store');
  assert.equal(hStore.resumes, 0);
});

test('a stop arrives between our signature and closedAt, then a restart: no complete ever leaves', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  h.row.signatureSlots.agreement = { bytes: 'signed-final', signature: 'seller-sig' };
  h.record.agreement = { finalized: true };
  h.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'prop' } };
  h.record.updatedAt = A; // Pre-write updatedAt must never prove closure.
  h.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: true,
    abortWellFormed: false, firstReadVerdict: 'pass', verifiedAt: A + 10 });
  const stop = turnPacket(4, 'abort', buyer, { channelId, body: { reason: 'bad' } });
  const ingestRes = await h.worker.ingest(jobId, { kind: 'turn', packet: stop.packet });
  assert.equal(ingestRes.code, 'aborted');
  assert.equal(h.row.closedAt, undefined);
  assert.equal(h.receipts.length, 0);
  // Restart from saved state.
  h.restart();
  const closeRes = await h.worker.markClosed(jobId);
  assert.equal(closeRes.ok, false);
  assert.equal(closeRes.code, 'aborted');
  assert.equal(h.row.closedAt, undefined);

  // Also test fresh clock past firstArrival + T without a stop: never uses updatedAt.
  const hLate = harness();
  await hLate.openChannel();
  hLate.record.agreement = { finalized: true };
  hLate.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'prop' } };
  hLate.record.updatedAt = A;
  hLate.wall = A + T + 1;
  hLate.elapsed = T + 1;
  hLate.restart();
  assert.equal((await hLate.worker.markClosed(jobId)).code, 'timeout');
  assert.equal(hLate.row.closedAt, undefined);
});

test('a repeated propose after an ended talk: nothing is sent', async () => {
  for (const cause of ['aborted', 'channel-failure', 'timeout']) {
    const h = harness();
    await h.openChannel();
    h.row.terminalCause = cause;
    h.row.stopped = cause !== 'timeout';
    const res = await h.worker.ingest(jobId, { kind: 'propose', packetId: sha256Hex('raw'), bytes: 'raw', observedAt: A + 500 });
    assert.deepEqual(res, { ok: true, value: { action: 'evidence-only' } });
    assert.equal(h.decodes, 0);
    assert.equal(h.received.length, 0);
    assert.equal(h.aborts.length, 0);
    assert.equal(h.receipts.length, 0);
    assert.equal(h.row.closedAt, undefined);
    assert.equal(h.row.evidence.length, 1);
  }
});

test('retry round sends lowest unproven own message first, then own stop; indeterminate continues round', async () => {
  const h = harness();
  await h.openChannel();
  const sw = schedulerWorld();
  sw.queue('abort');
  sw.queue('counter', sw.wall, sw.wall);
  sw.send = id => ({ status: 'indeterminate', reason: id });
  const round = await h.worker.retryRound(jobId, sw.start());
  assert.equal(round.ok, true);
  assert.deepEqual(sw.sends.map(s => s.id), ['p2', 'p102']);
  assert.deepEqual(round.value, { status: 'indeterminate', reason: 'p2' });
});

test('peer abort checks collision and order, and live peer abort sets terminalCause', async () => {
  const hCol = harness();
  const chCol = (await hCol.openChannel()).channelId;
  const p5 = turnPacket(5, 'offer', buyer, { channelId: chCol });
  await hCol.worker.ingest(jobId, { kind: 'turn', packet: p5.packet });
  const colAbort = turnPacket(5, 'abort', buyer, { channelId: chCol, body: { reason: 'withdrawn' } });
  assert.equal((await hCol.worker.ingest(jobId, { kind: 'turn', packet: colAbort.packet })).code, 'number_conflict');
  assert.equal(hCol.receipts.filter(r => r.seq === 5).length, 1);
  assert.equal(hCol.row.contradictions.length, 1);
  assert.equal(hCol.received.length, 1);
  assert.deepEqual(hCol.aborts, [{ id: jobId, reason: 'channel-failure' }]);

  const hOrd = harness();
  const chOrd = (await hOrd.openChannel()).channelId;
  await hOrd.worker.ingest(jobId, { kind: 'turn', packet: turnPacket(5, 'offer', buyer, { channelId: chOrd }).packet });
  const ordAbort = turnPacket(3, 'abort', buyer, { channelId: chOrd, body: { reason: 'withdrawn' } });
  assert.equal((await hOrd.worker.ingest(jobId, { kind: 'turn', packet: ordAbort.packet })).code, 'order_conflict');
  assert.equal(hOrd.receipts.filter(r => r.seq === 3).length, 0);
  assert.equal(hOrd.received.length, 1);
  assert.deepEqual(hOrd.aborts, [{ id: jobId, reason: 'channel-failure' }]);

  const hLive = harness();
  const chLive = (await hLive.openChannel()).channelId;
  const liveAbort = turnPacket(2, 'abort', buyer, { channelId: chLive, body: { reason: 'withdrawn' } });
  assert.equal((await hLive.worker.ingest(jobId, { kind: 'turn', packet: liveAbort.packet })).ok, true);
  assert.equal(hLive.row.terminalCause, 'aborted');
});

test('reply confirmation uses saved first verifiedAt, matches repliesTo and enforces preStopDeadline', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const own = turnPacket(2, 'counter', seller, { channelId });
  const ownStop = turnPacket(102, 'abort', seller, { channelId, body: { reason: 'invalid-message' } });
  h.record.outbox.push({ packet: own.packet, state: 'indeterminate' }, { packet: ownStop.packet, state: 'indeterminate' });
  h.row.submissions[own.packet.packetId] = A;
  h.row.submissions[ownStop.packet.packetId] = A + 50_000;
  h.row.preStopDeadline = A + 60_000;

  const lateReply = turnPacket(3, 'counter', buyer, { channelId, refs: { repliesTo: 2 } });
  h.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: false, abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + T + 1 });
  await h.worker.ingest(jobId, { kind: 'turn', packet: lateReply.packet });
  h.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: false, abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + 100 });
  const retry = await h.worker.ingest(jobId, { kind: 'turn', packet: lateReply.packet });
  assert.equal(retry.value.action, 'evidence-only');
  assert.equal(h.row.proofs[own.packet.packetId], undefined);
  assert.equal(h.clientOpts.hooks.mayConfirmReply(lateReply.messageHash), false);

  const unrelated = turnPacket(4, 'counter', buyer, { channelId });
  await h.worker.ingest(jobId, { kind: 'turn', packet: unrelated.packet });
  assert.equal(h.clientOpts.hooks.mayConfirmReply(unrelated.messageHash), false);

  const stopReplyLate = turnPacket(103, 'counter', buyer, { channelId, refs: { repliesTo: 102 } });
  h.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: false, abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + 60_001 });
  await h.worker.ingest(jobId, { kind: 'turn', packet: stopReplyLate.packet });
  assert.equal(h.clientOpts.hooks.mayConfirmReply(stopReplyLate.messageHash), false);
});

test('unproven higher stop takes lower peer message without staging; reply drains waiting staged turn via applySavedProof', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const ownStop = turnPacket(102, 'abort', seller, { channelId, body: { reason: 'withdrawn' } });
  h.record.outbox.push({ packet: ownStop.packet, state: 'indeterminate' });
  h.row.submissions[ownStop.packet.packetId] = A;
  const lowerPeer = turnPacket(3, 'offer', buyer, { channelId });
  const lowerRes = await h.worker.ingest(jobId, { kind: 'turn', packet: lowerPeer.packet });
  assert.equal(lowerRes.value.action, 'consumed');
  assert.equal(lowerRes.value.noAnswer, true);
  assert.equal(h.receipts.filter(r => r.seq === 3).length, 1);

  const hs = harness();
  const chs = (await hs.openChannel()).channelId;
  const own2 = turnPacket(2, 'counter', seller, { channelId: chs });
  const peer3 = turnPacket(3, 'offer', buyer, { channelId: chs });
  const reply4 = turnPacket(4, 'counter', buyer, { channelId: chs, refs: { repliesTo: 2 } });
  hs.record.outbox.push({ packet: own2.packet, state: 'indeterminate' });
  hs.row.submissions[own2.packet.packetId] = A;
  hs.row.staged.push(peer3.packet);
  hs.read(peer3);
  const order = [];
  hs.applySavedProofFn = (_id, packetId) => { order.push('proof:' + packetId); return { status: 'ready', record: hs.record }; };
  hs.receiveFn = p => { order.push('recv:' + p.packetId); return { status: 'ready', record: hs.record }; };
  const res = await hs.worker.ingest(jobId, { kind: 'turn', packet: reply4.packet });
  assert.equal(res.value.action, 'consumed');
  assert.deepEqual(order, ['proof:' + own2.packet.packetId, 'recv:' + peer3.packet.packetId, 'recv:' + reply4.packet.packetId]);
  assert.equal(hs.row.staged.length, 0);
});

test('failed receive never marks processed or sends receipt; submitted colliding stop, abort slot and retryable contradiction', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  h.receiveFn = () => ({ status: 'unavailable', reason: 'store' });
  const t1 = turnPacket(1, 'offer', buyer, { channelId });
  assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: t1.packet })).code, 'store');
  assert.equal(h.row.processedMessages.length, 0);
  assert.equal(h.receipts.length, 0);

  const hc = harness();
  const chc = (await hc.openChannel()).channelId;
  const ownStop = turnPacket(102, 'abort', seller, { channelId: chc, body: { reason: 'withdrawn' } });
  hc.record.outbox.push({ packet: ownStop.packet, state: 'indeterminate' });
  hc.row.submissions[ownStop.packet.packetId] = A;
  const peerStop = turnPacket(102, 'abort', buyer, { channelId: chc, body: { reason: 'withdrawn' } });
  assert.equal((await hc.worker.ingest(jobId, { kind: 'turn', packet: peerStop.packet })).code, 'number_conflict');
  assert.equal(hc.row.heldAbort, undefined);
  assert.equal(hc.received.length, 1);

  const hs = harness();
  const chs = (await hs.openChannel()).channelId;
  hs.row.signatureSlots['turn:102'] = { target: { type: 'abort' } };
  await hs.worker.ingest(jobId, { kind: 'turn', packet: turnPacket(5, 'offer', buyer, { channelId: chs }).packet });
  await hs.worker.ingest(jobId, { kind: 'turn', packet: turnPacket(3, 'offer', buyer, { channelId: chs }).packet });
  assert.equal(hs.aborts.length, 0);

  const hr = harness();
  const chr = (await hr.openChannel()).channelId;
  hr.sendAbortFn = () => ({ status: 'indeterminate' });
  await hr.worker.ingest(jobId, { kind: 'turn', packet: turnPacket(5, 'offer', buyer, { channelId: chr }).packet });
  assert.equal((await hr.worker.ingest(jobId, { kind: 'turn', packet: turnPacket(3, 'offer', buyer, { channelId: chr }).packet })).code, 'order_conflict');
  assert.equal(hr.row.terminalCause, undefined);
  assert.equal((await hr.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).ok, true);
});

test('receipt rejects missing verifiedAt, enforces preStopDeadline and preserves saved proof', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const stop = turnPacket(102, 'abort', seller, { channelId, body: { reason: 'invalid-message' } });
  h.record.outbox.push({ packet: stop.packet, state: 'indeterminate' });
  h.row.submissions[stop.packet.packetId] = A;
  h.row.preStopDeadline = A + 1000;
  h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 102, messageHash: stop.messageHash, verifiedAt: undefined };
  assert.equal((await h.worker.ingest(jobId, { kind: 'receipt', sequence: 102, messageHash: stop.messageHash })).code, 'timeout');
  h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 102, messageHash: stop.messageHash, verifiedAt: A + 1001 };
  assert.equal((await h.worker.ingest(jobId, { kind: 'receipt', sequence: 102, messageHash: stop.messageHash })).code, 'timeout');
  h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 102, messageHash: stop.messageHash, verifiedAt: A + 500 };
  assert.equal((await h.worker.ingest(jobId, { kind: 'receipt', sequence: 102, messageHash: stop.messageHash })).ok, true);
  h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 102, messageHash: stop.messageHash, verifiedAt: A + 800 };
  await h.worker.ingest(jobId, { kind: 'receipt', sequence: 102, messageHash: stop.messageHash });
  assert.equal(h.row.proofs[stop.packet.packetId].verifiedAt, A + 500);
});

test('proposal validates packetId, blocks stopped/heldAbort, checks B on repeat, stages behind accept, restricts host and enforces F', async () => {
  const h = harness();
  await h.openChannel();
  const bytes = 'valid-prop';
  const pid = sha256Hex(bytes);
  assert.equal((await h.worker.ingest(jobId, { kind: 'propose', packetId: 'forged', bytes, observedAt: A })).code, 'invalid');
  h.row.stopped = true;
  assert.equal((await h.worker.ingest(jobId, { kind: 'propose', packetId: pid, bytes, observedAt: A })).value.action, 'evidence-only');
  assert.equal(h.decodes, 0);

  const hc = harness();
  await hc.openChannel();
  hc.row.closedAt = A;
  hc.record.agreementProposal = { packet: { packetId: pid }, arrivedAt: A };
  hc.wall = B + 1;
  hc.elapsed = B + 1 - A;
  assert.equal((await hc.worker.ingest(jobId, { kind: 'propose', packetId: pid, bytes, observedAt: A })).value.action, 'evidence-only');

  const hs = harness();
  await hs.openChannel();
  const accept = turnPacket(2, 'accept', seller, { body: { acceptedSequence: 1 } });
  hs.record.outbox.push({ packet: accept.packet, state: 'indeterminate' });
  hs.decodeFn = () => ({ kind: 'agreement-proposal', packetId: pid, plan: { draft: { generatedAt: A } } });
  const staged = await hs.worker.ingest(jobId, { kind: 'propose', packetId: pid, bytes, observedAt: A });
  assert.equal(staged.value.action, 'staged');
  assert.equal(hs.received.length, 0);
  assert.equal(hs.lastDecodeHost.talk.compareAndSwap, undefined);
  assert.equal(hs.lastDecodeHost.talk.withJob, undefined);
  assert.equal(hs.lastDecodeHost.maySellerSign, undefined);

  const hf = harness();
  await hf.openChannel();
  const F = B - T - 30_000;
  hf.record.session.awaitingSince = F;
  hf.decodeFn = () => ({ kind: 'agreement-proposal', packetId: pid, plan: { draft: { generatedAt: F + 1 } } });
  hf.wall = F;
  hf.elapsed = F - A;
  assert.equal((await hf.worker.ingest(jobId, { kind: 'propose', packetId: pid, bytes, observedAt: F })).code, 'late');
  assert.equal(hf.row.terminalCause, undefined);

  const hAtF = harness();
  await hAtF.openChannel();
  hAtF.record.session.awaitingSince = F + 1;
  hAtF.decodeFn = () => ({ kind: 'agreement-proposal', packetId: pid, plan: { draft: { generatedAt: F } } });
  hAtF.wall = F + 1;
  hAtF.elapsed = F + 1 - A;
  assert.equal((await hAtF.worker.ingest(jobId, { kind: 'propose', packetId: pid, bytes, observedAt: F + 1 })).ok, true);
});

test('open enforces entry expiry and matching contextHash; markClosed checks staged evidence and non-terminal codes; CAS failures refuse', async () => {
  const hExp = harness();
  hExp.wall = A + T + 1;
  hExp.elapsed = T + 1;
  assert.equal((await hExp.worker.open(jobId)).code, 'timeout');

  const hCtx = harness();
  hCtx.joinResult = { status: 'ready', buyerOpening, sellerOpening: sellerOpening(hash('other-ctx')) };
  assert.equal((await hCtx.worker.open(jobId)).code, 'proof');

  const hRb = harness();
  await hRb.openChannel();
  hRb.record.agreement = { finalized: true };
  hRb.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'p' } };
  hRb.wall = A - 10;
  assert.equal((await hRb.worker.markClosed(jobId)).code, 'agreement');
  assert.equal(hRb.row.terminalCause, undefined);
  assert.equal(hRb.row.closedAt, undefined);

  const hInd = harness();
  await hInd.openChannel();
  hInd.record.agreement = { finalized: true };
  assert.equal((await hInd.worker.markClosed(jobId)).code, 'indeterminate');
  assert.equal(hInd.row.terminalCause, undefined);

  const hStaged = harness();
  const chSt = (await hStaged.openChannel()).channelId;
  hStaged.record.agreement = { finalized: true };
  hStaged.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'p' } };
  hStaged.row.staged.push(turnPacket(4, 'abort', buyer, { channelId: chSt, body: { reason: 'withdrawn' } }).packet);
  assert.equal((await hStaged.worker.markClosed(jobId)).code, 'indeterminate');
  assert.equal(hStaged.row.closedAt, undefined);

  const hUnver = harness();
  await hUnver.openChannel();
  hUnver.record.agreement = { finalized: true };
  hUnver.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'p' } };
  assert.equal((await hUnver.worker.markClosed(jobId)).code, 'agreement');
  assert.equal(hUnver.row.closedAt, undefined);

  const hCas = harness();
  const chCas = (await hCas.openChannel()).channelId;
  const own = turnPacket(2, 'counter', seller, { channelId: chCas });
  hCas.record.outbox.push({ packet: own.packet, state: 'indeterminate' });
  hCas.row.submissions[own.packet.packetId] = A;
  hCas.casResult = next => next.heldAbort ? { status: 'stale' } : null;
  const abort = turnPacket(3, 'abort', buyer, { channelId: chCas, body: { reason: 'withdrawn' } });
  assert.equal((await hCas.worker.ingest(jobId, { kind: 'turn', packet: abort.packet })).code, 'store');
});

test('post-closure contradiction keeps repeat-proposal active; local stopped stays refusing', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const pid = sha256Hex('closed-prop');
  const own = turnPacket(2, 'counter', seller, { channelId });
  h.record.outbox.push({ packet: own.packet, state: 'acknowledged' });
  h.row.closedAt = A + 100;
  h.record.agreement = { finalized: { signatures: [{ party: buyer }, { party: seller }] } };
  h.record.agreementProposal = { packet: { packetId: pid }, arrivedAt: A };
  h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 2, messageHash: hash('other-hash'), verifiedAt: A + 200 };
  const ev = await h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: hash('other-hash') });
  assert.deepEqual(ev, { ok: true, value: { action: 'evidence-only', code: 'number_conflict' } });
  assert.equal(h.row.contradictions.length, 1);
  assert.equal(h.row.terminalCause, undefined);
  assert.equal(h.row.stopped, false);
  assert.deepEqual(await h.worker.ingest(jobId, { kind: 'propose', packetId: pid, bytes: 'closed-prop', observedAt: A }),
    { ok: true, value: { action: 'repeat-proposal' } });
  assert.deepEqual(await h.worker.ingest(jobId, { kind: 'propose', packetId: sha256Hex('other'), bytes: 'other', observedAt: A }),
    { ok: true, value: { action: 'evidence-only' } });
  // Local Stop after closedAt stays refusing until clarified.
  h.row.stopped = true;
  assert.deepEqual(await h.worker.ingest(jobId, { kind: 'propose', packetId: pid, bytes: 'closed-prop', observedAt: A }),
    { ok: true, value: { action: 'evidence-only' } });
});

test('timely reply confirms lower pending turn before heldAbort and keeps reply as evidence-only', async () => {
  for (const wellFormed of [true, false]) {
    const h = harness();
    const { channelId } = await h.openChannel();
    const own2 = turnPacket(2, 'counter', seller, { channelId });
    const abort3 = turnPacket(3, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } });
    const reply4 = turnPacket(4, 'counter', buyer, { channelId, refs: { repliesTo: 2 } });
    h.record.outbox.push({ packet: own2.packet, state: 'indeterminate' });
    h.row.submissions[own2.packet.packetId] = A;
    h.row.stopped = true;
    h.row.heldAbort = abort3.packet;
    h.read(abort3);
    const order = [];
    h.applySavedProofFn = (_id, packetId) => { order.push('proof:' + packetId); return { status: 'ready', record: h.record }; };
    h.receiveFn = p => { order.push('recv:' + p.packetId); return { status: 'ready', record: h.record }; };
    h.verifyTurnFn = (_r, _rec, _p, parsed) => ({
      authenticated: true, reflected: false, peerAbort: parsed?.unsigned.type === 'abort',
      abortWellFormed: parsed?.unsigned.type === 'abort' ? wellFormed : true,
      firstReadVerdict: 'pass', verifiedAt: A + 50,
    });
    const res = await h.worker.ingest(jobId, { kind: 'turn', packet: reply4.packet });
    assert.deepEqual(res, { ok: true, value: { action: 'evidence-only' } });
    assert.deepEqual(order, ['proof:' + own2.packet.packetId, 'recv:' + abort3.packet.packetId]);
    assert.equal(h.row.heldAbort, undefined);
    assert.equal(h.row.terminalCause, 'aborted');
    assert.equal(h.row.highestProcessed, 3);
    assert.deepEqual(h.receipts.map(r => r.seq), wellFormed ? [3] : []);
    assert.equal(h.row.evidence.length, 1);
  }
});

test('timely reply saves proof for higher pending own stop while lower turn stays pending', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const own2 = turnPacket(2, 'counter', seller, { channelId });
  const own102 = turnPacket(102, 'abort', seller, { channelId, body: { reason: 'withdrawn' } });
  const reply103 = turnPacket(103, 'counter', buyer, { channelId, refs: { repliesTo: 102 } });
  h.record.outbox.push({ packet: own2.packet, state: 'indeterminate' }, { packet: own102.packet, state: 'indeterminate' });
  h.row.submissions[own2.packet.packetId] = A;
  h.row.submissions[own102.packet.packetId] = A + 100;
  h.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: false, abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + 200 });
  const res = await h.worker.ingest(jobId, { kind: 'turn', packet: reply103.packet });
  assert.deepEqual(res, { ok: true, value: { action: 'staged' } });
  assert.equal(h.row.proofs[own102.packet.packetId].packetId, reply103.packet.packetId);
  assert.equal(h.row.proofs[own2.packet.packetId], undefined);
  assert.equal(h.received.length, 0);
  assert.equal(h.calls.some(c => c.kind === 'applySavedProof'), false);
  // Expiry of lower send while higher stop proof arrives in time saves proof and ends channel-failure.
  const hExp = harness();
  const chExp = (await hExp.openChannel()).channelId;
  const e2 = turnPacket(2, 'counter', seller, { channelId: chExp });
  const e102 = turnPacket(102, 'abort', seller, { channelId: chExp, body: { reason: 'withdrawn' } });
  const e103 = turnPacket(103, 'counter', buyer, { channelId: chExp, refs: { repliesTo: 102 } });
  hExp.record.outbox.push({ packet: e2.packet, state: 'indeterminate' }, { packet: e102.packet, state: 'indeterminate' });
  hExp.row.submissions[e2.packet.packetId] = A;
  hExp.row.submissions[e102.packet.packetId] = A + 100;
  hExp.wall = A + T + 1;
  hExp.elapsed = T + 1;
  hExp.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: false, abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + 200 });
  const expRes = await hExp.worker.ingest(jobId, { kind: 'turn', packet: e103.packet });
  assert.equal(expRes.code, 'channel-failure');
  assert.equal(hExp.row.proofs[e102.packet.packetId].packetId, e103.packet.packetId);
  assert.equal(hExp.row.terminalCause, 'channel-failure');
  assert.equal(hExp.row.stopped, true);
});

test('drainStagedTurns uses updated record from applySavedProof, skips ineligible receipts and halts on staged peer abort', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const own2 = turnPacket(2, 'counter', seller, { channelId });
  const peer3 = turnPacket(3, 'offer', buyer, { channelId });
  const reply4 = turnPacket(4, 'counter', buyer, { channelId, refs: { repliesTo: 2 } });
  h.record.outbox.push({ packet: own2.packet, state: 'indeterminate' });
  h.row.submissions[own2.packet.packetId] = A;
  h.row.staged.push(peer3.packet);
  h.read(peer3);
  const seenRevs = [];
  h.applySavedProofFn = () => ({ status: 'ready', record: { ...h.record, revision: 9 } });
  h.verifyTurnFn = (_r, rec, _p, parsed) => {
    if (parsed?.unsigned.sequence === 3) seenRevs.push(rec.revision);
    return { authenticated: true, reflected: false, peerAbort: false,
      abortWellFormed: parsed?.unsigned.sequence !== 3, firstReadVerdict: 'pass', verifiedAt: A + 50 };
  };
  const res = await h.worker.ingest(jobId, { kind: 'turn', packet: reply4.packet });
  assert.equal(res.value.action, 'consumed');
  assert.deepEqual(seenRevs, [9]);
  assert.equal(h.receipts.filter(r => r.seq === 3).length, 0);
  assert.equal(h.row.processedMessages.find(e => e.sequence === 3).eligibleReceipt, false);
  assert.equal(h.receipts.filter(r => r.seq === 4).length, 1);

  const ha = harness();
  const cha = (await ha.openChannel()).channelId;
  const a2 = turnPacket(2, 'counter', seller, { channelId: cha });
  const a3 = turnPacket(3, 'abort', buyer, { channelId: cha, body: { reason: 'withdrawn' } });
  const a4 = turnPacket(4, 'counter', buyer, { channelId: cha, refs: { repliesTo: 2 } });
  ha.record.outbox.push({ packet: a2.packet, state: 'indeterminate' });
  ha.row.submissions[a2.packet.packetId] = A;
  ha.row.staged.push(a3.packet);
  ha.read(a3);
  ha.verifyTurnFn = (_r, _rec, _p, parsed) => ({
    authenticated: true, reflected: false, peerAbort: parsed?.unsigned.type === 'abort',
    abortWellFormed: false, firstReadVerdict: 'pass', verifiedAt: A + 50,
  });
  const halted = await ha.worker.ingest(jobId, { kind: 'turn', packet: a4.packet });
  assert.deepEqual(halted, { ok: true, value: { action: 'evidence-only' } });
  assert.equal(ha.row.terminalCause, 'aborted');
  assert.equal(ha.row.stopped, true);
  assert.equal(ha.row.highestProcessed, 3);
  assert.equal(ha.receipts.length, 0);
  assert.deepEqual(ha.received.map(p => p.packetId), [a3.packet.packetId]);
});

test('markClosed uses the highest reading across verification and refuses invalid time and contradicting staged turns', async () => {
  // The earlier high reading still governs the final write.
  const bW = makeWallet(21);
  const sW = makeWallet(22);
  const listing = fixtureListing(sW, { now: A });
  const buyerBundle = fixtureIdentityBundle(bW, A - 1000);
  const draft = deriveFixedPriceAgreement(agreementInput({ jobId, listing, buyerBundle, generatedAt: A }));
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const contributions = await Promise.all([['buyer', bW], ['seller', sW]].map(([role, w]) =>
    createFixedPriceAgreementSignatureContribution(plan, role, { party: w.claim, algorithm: 'ed25519', sign: w.signBytes })));
  const finalized = await finalizeFixedPriceAgreementContributions(plan, contributions, () => 'valid');
  // Both signatures are saved, but the worker has yet to write closedAt.
  for (const conflict of ['draft', 'outbox', 'staged', 'withdrawal']) {
    const h = harness({ verifyAgreementContribution: async () => 'valid' });
    h.row.binding = { jobId, buyer: bW.claim, seller: sW.claim, listingPin };
    const { channelId } = await h.openChannel();
    h.record.agreement = { plan, contributions, finalized };
    h.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'p' } };
    h.casResult = next => { assert.equal(advances(h.row, next), true); };
    const own = turnPacket(2, 'counter', sW.claim, { channelId });
    if (conflict === 'outbox') h.record.outbox.push({ packet: own.packet, state: 'acknowledged' });
    else Object.assign(h.record, { draft: own.unsigned, numberGiven: 2 });
    const peer = turnPacket(2, conflict === 'withdrawal' ? 'abort' : 'counter', bW.claim, { channelId, packetId: 'other' });
    if (conflict === 'staged') {
      h.read(peer);
      h.row.staged.push(peer.packet);
      await h.worker.retryRound(jobId, { retry: () => ({ ok: true }) });
    } else {
      const result = await h.worker.ingest(jobId, { kind: 'turn', packet: peer.packet });
      assert.equal(result.value?.action, 'evidence-only', conflict);
    }
    assert.deepEqual(h.row.evidence.at(-1).proofs[1].packet, peer.packet);
    assert.deepEqual([h.row.staged, h.row.contradictions, h.receipts, h.aborts, h.received], [[], [], [], [], []]);
    assert.equal(h.row.terminalCause, undefined);
    assert.equal((await h.restart({ verifyAgreementContribution: async () => 'valid' }).markClosed(jobId)).ok, true);
  }
  const hRb = harness();
  hRb.row.binding = { jobId, buyer: bW.claim, seller: sW.claim, listingPin };
  await hRb.openChannel();
  hRb.record.agreement = { plan, contributions, finalized };
  hRb.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'p' } };
  let verifyCalls = 0;
  hRb.restart({
    verifyAgreementContribution: async () => { verifyCalls++; hRb.wall = A - 5; return 'valid'; },
  });
  const rbRes = await hRb.worker.markClosed(jobId);
  assert.ok(verifyCalls > 0);
  assert.deepEqual(rbRes, { ok: true, value: { closedAt: A } });
  assert.equal(hRb.row.closedAt, A);
  assert.equal(hRb.row.terminalCause, undefined);

  // Invalid rawWall during verifySavedAgreement returns invalid without saving closedAt.
  const hInvAfter = harness();
  hInvAfter.row.binding = { jobId, buyer: bW.claim, seller: sW.claim, listingPin };
  await hInvAfter.openChannel();
  hInvAfter.record.agreement = { plan, contributions, finalized };
  hInvAfter.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'p' } };
  hInvAfter.restart({
    verifyAgreementContribution: async () => { hInvAfter.wall = -1; return 'valid'; },
  });
  assert.equal((await hInvAfter.worker.markClosed(jobId)).code, 'invalid');
  assert.equal(hInvAfter.row.closedAt, undefined);

  // Invalid rawWall returns invalid without saving closedAt.
  const hInv = harness();
  await hInv.openChannel();
  hInv.record.agreement = { finalized: true };
  hInv.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'p' } };
  hInv.wall = -1;
  assert.equal((await hInv.worker.markClosed(jobId)).code, 'invalid');
  assert.equal(hInv.row.closedAt, undefined);

  // Contradicting staged offer (number_conflict and order_conflict) blocks closure.
  for (const seq of [5, 3]) {
    const hSt = harness();
    const chSt = (await hSt.openChannel()).channelId;
    hSt.record.agreement = { finalized: true };
    hSt.record.agreementProposal = { arrivedAt: A, packet: { packetId: 'p' } };
    hSt.row.processedMessages.push({ sequence: 5, messageHash: hash('orig5'), eligibleReceipt: true });
    hSt.row.highestProcessed = 5;
    hSt.row.staged.push(turnPacket(seq, 'offer', buyer, { channelId: chSt }).packet);
    assert.equal((await hSt.worker.markClosed(jobId)).code, 'indeterminate');
    assert.equal(hSt.row.closedAt, undefined);
  }
});

test('missing verifyTurn verifiedAt does not confirm reply; null record uses entry.unsigned.expiresAt', async () => {
  const h = harness();
  const { channelId } = await h.openChannel();
  const own = turnPacket(2, 'counter', seller, { channelId });
  const reply = turnPacket(3, 'counter', buyer, { channelId, refs: { repliesTo: 2 } });
  h.record.outbox.push({ packet: own.packet, state: 'indeterminate' });
  h.row.submissions[own.packet.packetId] = A;
  h.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: false, abortWellFormed: true, firstReadVerdict: 'pass' });
  const res = await h.worker.ingest(jobId, { kind: 'turn', packet: reply.packet });
  assert.equal(res.value.action, 'evidence-only');
  assert.equal(h.row.staged.length, 0);
  assert.equal(h.row.first[reply.messageHash].verifiedAt, null);
  assert.equal(h.row.proofs[own.packet.packetId], undefined);
  assert.equal(h.clientOpts.hooks.mayConfirmReply(reply.messageHash), false);

  const hn = harness();
  const chn = (await hn.openChannel()).channelId;
  hn.record = null;
  hn.now = A + T + 1;
  hn.wall = A + T + 1;
  hn.elapsed = T + 1;
  const late = await hn.worker.ingest(jobId, { kind: 'turn', packet: turnPacket(1, 'offer', buyer, { channelId: chn }).packet });
  assert.equal(late.code, 'timeout');
  assert.equal(hn.row.terminalCause, 'timeout');
});

test('settleNext drains heldAbort and staged turns after own2 is already confirmed on retry or post-receipt arrival', async () => {
  // Held abort case: applySavedProof commits own2, consumeHeldAbort fails, retry of reply4 consumes abort3 first.
  const h = harness();
  const { channelId } = await h.openChannel();
  const own2 = turnPacket(2, 'counter', seller, { channelId });
  const abort3 = turnPacket(3, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } });
  const reply4 = turnPacket(4, 'counter', buyer, { channelId, refs: { repliesTo: 2 } });
  h.record.outbox.push({ packet: own2.packet, state: 'indeterminate' });
  h.row.submissions[own2.packet.packetId] = A;
  h.row.stopped = true;
  h.row.heldAbort = abort3.packet;
  h.read(abort3);
  let failAbort = true;
  h.applySavedProofFn = (_id, packetId) => {
    const entry = h.record.outbox.find(e => e.packet.packetId === packetId);
    if (entry) entry.state = 'acknowledged';
    return { status: 'ready', record: structuredClone(h.record) };
  };
  h.receiveFn = p => {
    if (failAbort && p.packetId === abort3.packet.packetId) { failAbort = false; return { status: 'unavailable' }; }
    return { status: 'ready', record: structuredClone(h.record) };
  };
  assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: reply4.packet })).code, 'store');
  assert.deepEqual(h.row.heldAbort, abort3.packet);
  assert.equal(h.row.terminalCause, undefined);
  h.restart();
  const retried = await h.worker.ingest(jobId, { kind: 'turn', packet: reply4.packet });
  assert.deepEqual(retried, { ok: true, value: { action: 'evidence-only' } });
  assert.equal(h.row.heldAbort, undefined);
  assert.equal(h.row.terminalCause, 'aborted');
  assert.equal(h.row.highestProcessed, 3);
  assert.deepEqual(h.receipts.map(r => r.seq), [3]);
  assert.equal(h.row.evidence.length, 1);

  // Staged peer3 case: applySavedProof commits own2, peer3 receive fails, retry consumes peer3 before reply4.
  const hs = harness();
  const chs = (await hs.openChannel()).channelId;
  const s2 = turnPacket(2, 'counter', seller, { channelId: chs });
  const s3 = turnPacket(3, 'offer', buyer, { channelId: chs });
  const s4 = turnPacket(4, 'counter', buyer, { channelId: chs, refs: { repliesTo: 2 } });
  hs.record.outbox.push({ packet: s2.packet, state: 'indeterminate' });
  hs.row.submissions[s2.packet.packetId] = A;
  hs.row.staged.push(s3.packet);
  hs.read(s3);
  let failPeer3 = true;
  const order = [];
  hs.applySavedProofFn = (_id, packetId) => {
    const entry = hs.record.outbox.find(e => e.packet.packetId === packetId);
    if (entry) entry.state = 'acknowledged';
    return { status: 'ready', record: structuredClone(hs.record) };
  };
  hs.receiveFn = p => {
    if (failPeer3 && p.packetId === s3.packet.packetId) { failPeer3 = false; return { status: 'unavailable' }; }
    order.push(p.packetId);
    return { status: 'ready', record: structuredClone(hs.record) };
  };
  assert.equal((await hs.worker.ingest(jobId, { kind: 'turn', packet: s4.packet })).code, 'store');
  hs.restart();
  const sRetried = await hs.worker.ingest(jobId, { kind: 'turn', packet: s4.packet });
  assert.equal(sRetried.value.action, 'consumed');
  assert.deepEqual(order, [s3.packet.packetId, s4.packet.packetId]);
  assert.deepEqual(hs.receipts.map(r => r.seq), [3, 4]);
  assert.equal(hs.row.staged.length, 0);

  // Post-receipt arrival: own2 already acknowledged before turn4 arrives while heldAbort3 sits unconsumed.
  const hp = harness();
  const chp = (await hp.openChannel()).channelId;
  const p2 = turnPacket(2, 'counter', seller, { channelId: chp });
  const p3 = turnPacket(3, 'abort', buyer, { channelId: chp, body: { reason: 'withdrawn' } });
  const p4 = turnPacket(4, 'offer', buyer, { channelId: chp });
  hp.record.outbox.push({ packet: p2.packet, state: 'acknowledged' });
  hp.row.stopped = true;
  hp.row.heldAbort = p3.packet;
  hp.read(p3);
  const pRes = await hp.worker.ingest(jobId, { kind: 'turn', packet: p4.packet });
  assert.deepEqual(pRes, { ok: true, value: { action: 'evidence-only' } });
  assert.equal(hp.row.terminalCause, 'aborted');
  assert.equal(hp.row.highestProcessed, 3);
  assert.deepEqual(hp.receipts.map(r => r.seq), [3]);
});

test('expiry of lower pending turn records channel-failure when heldAbort or saved higher stop proof exists', async () => {
  // Case A: heldAbort already saved before lower turn expires; non-reply turn4 arrives after A + T.
  const ha = harness();
  const cha = (await ha.openChannel()).channelId;
  const a2 = turnPacket(2, 'counter', seller, { channelId: cha });
  const a3 = turnPacket(3, 'abort', buyer, { channelId: cha, body: { reason: 'withdrawn' } });
  const a4 = turnPacket(4, 'offer', buyer, { channelId: cha });
  ha.record.outbox.push({ packet: a2.packet, state: 'indeterminate' });
  ha.row.submissions[a2.packet.packetId] = A;
  assert.equal((await ha.worker.ingest(jobId, { kind: 'turn', packet: a3.packet })).value.action, 'held-abort');
  ha.wall = A + T + 1;
  ha.elapsed = T + 1;
  const aRes = await ha.worker.ingest(jobId, { kind: 'turn', packet: a4.packet });
  assert.equal(aRes.code, 'channel-failure');
  assert.equal(ha.row.terminalCause, 'channel-failure');
  assert.equal(ha.row.stopped, true);
  assert.equal(ha.receipts.length, 0);

  // Case B: higher own stop proof saved earlier; unrelated turn4 arrives after A + T.
  const hb = harness();
  const chb = (await hb.openChannel()).channelId;
  const b2 = turnPacket(2, 'counter', seller, { channelId: chb });
  const b102 = turnPacket(102, 'abort', seller, { channelId: chb, body: { reason: 'withdrawn' } });
  const b103 = turnPacket(103, 'counter', buyer, { channelId: chb, refs: { repliesTo: 102 } });
  const b4 = turnPacket(4, 'offer', buyer, { channelId: chb });
  hb.record.outbox.push({ packet: b2.packet, state: 'indeterminate' }, { packet: b102.packet, state: 'indeterminate' });
  hb.row.submissions[b2.packet.packetId] = A;
  hb.row.submissions[b102.packet.packetId] = A + 100;
  hb.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: false, abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + 200 });
  assert.equal((await hb.worker.ingest(jobId, { kind: 'turn', packet: b103.packet })).value.action, 'staged');
  hb.wall = A + T + 1;
  hb.elapsed = T + 1;
  const bRes = await hb.worker.ingest(jobId, { kind: 'turn', packet: b4.packet });
  assert.equal(bRes.code, 'channel-failure');
  assert.equal(hb.row.terminalCause, 'channel-failure');
  assert.equal(hb.row.stopped, true);
  assert.equal(hb.receipts.length, 0);

  // Case C: retryRound also settles crossing expiry as channel-failure and plain expiry as timeout.
  const hr = harness();
  const chr = (await hr.openChannel()).channelId;
  const r2 = turnPacket(2, 'counter', seller, { channelId: chr });
  const r3 = turnPacket(3, 'abort', buyer, { channelId: chr, body: { reason: 'withdrawn' } });
  hr.record.outbox.push({ packet: r2.packet, state: 'indeterminate' });
  hr.row.submissions[r2.packet.packetId] = A;
  hr.row.stopped = true;
  hr.row.heldAbort = r3.packet;
  hr.now = A + T + 1;
  hr.wall = A + T + 1;
  hr.elapsed = T + 1;
  assert.equal((await hr.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).code, 'channel-failure');
  assert.equal(hr.row.terminalCause, 'channel-failure');
  assert.equal(hr.receipts.length, 0);

  const ht = harness();
  const cht = (await ht.openChannel()).channelId;
  const t2 = turnPacket(2, 'counter', seller, { channelId: cht });
  ht.record.outbox.push({ packet: t2.packet, state: 'indeterminate' });
  ht.row.submissions[t2.packet.packetId] = A;
  ht.now = A + T + 1;
  ht.wall = A + T + 1;
  ht.elapsed = T + 1;
  assert.equal((await ht.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).code, 'timeout');
  assert.equal(ht.row.terminalCause, 'timeout');
});

test('own packet confirmation uses firstSubmitted/queuedAt+T from clock.mjs, never deadlineOf, and reports late when B is earlier', async () => {
  const lateSub = A + 5_000;
  // Submitted later than queueing: still open between deadlineOf (A + T) and firstSubmitted + T (A + T + 5_000).
  const h = harness();
  const { channelId } = await h.openChannel();
  const own2 = turnPacket(2, 'counter', seller, { channelId });
  const peer3 = turnPacket(3, 'offer', buyer, { channelId });
  let deadlineCalls = 0;
  h.restart({ deadlineOf: rec => { deadlineCalls++; return rec.session.awaitingSince + rec.session.timeoutMs; } });
  h.record.outbox.push({ packet: own2.packet, state: 'indeterminate', queuedAt: A });
  h.row.submissions[own2.packet.packetId] = lateSub;
  h.wall = A + T + 2_000;
  h.elapsed = T + 2_000;
  assert.equal((await h.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).ok, true);
  assert.equal(h.row.terminalCause, undefined);
  assert.equal(deadlineCalls, 0);
  assert.equal((await h.worker.open(jobId)).ok, true);
  assert.equal(h.row.terminalCause, undefined);
  assert.equal(deadlineCalls, 0);
  assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: peer3.packet })).value.action, 'staged');
  assert.equal(h.row.terminalCause, undefined);
  assert.equal(deadlineCalls, 0);
  h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 2, messageHash: own2.messageHash, verifiedAt: A + T + 3_000 };
  assert.equal((await h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: own2.messageHash })).value.action, 'proof-saved');
  assert.equal(h.row.proofs[own2.packet.packetId].verifiedAt, A + T + 3_000);

  // Non-reply peer abort arriving between deadlineOf and firstSubmitted + T is held, not expired.
  const ha = harness();
  const cha = (await ha.openChannel()).channelId;
  const a2 = turnPacket(2, 'counter', seller, { channelId: cha });
  const a3 = turnPacket(3, 'abort', buyer, { channelId: cha, body: { reason: 'withdrawn' } });
  ha.record.outbox.push({ packet: a2.packet, state: 'indeterminate', queuedAt: A });
  ha.row.submissions[a2.packet.packetId] = lateSub;
  ha.wall = A + T + 2_000;
  ha.elapsed = T + 2_000;
  assert.deepEqual(await ha.worker.ingest(jobId, { kind: 'turn', packet: a3.packet }), { ok: true, value: { action: 'held-abort' } });
  assert.equal(ha.row.stopped, true);
  assert.deepEqual(ha.row.heldAbort, a3.packet);
  assert.equal(ha.row.terminalCause, undefined);

  // B strictly between deadlineOf (A + T) and firstSubmitted + T (A + T + 5_000): equality passes, +1 records late.
  const hb = harness();
  const chb = (await hb.openChannel()).channelId;
  const b2 = turnPacket(2, 'counter', seller, { channelId: chb });
  hb.record.outbox.push({ packet: b2.packet, state: 'indeterminate', queuedAt: A });
  hb.row.submissions[b2.packet.packetId] = lateSub;
  hb.row.B = A + T + 2_000;
  hb.wall = hb.row.B;
  hb.elapsed = hb.row.B - A;
  assert.equal((await hb.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).ok, true);
  assert.equal(hb.row.terminalCause, undefined);
  hb.wall = hb.row.B + 1;
  hb.elapsed = hb.row.B + 1 - A;
  assert.equal((await hb.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).code, 'late');
  assert.equal(hb.row.terminalCause, 'late');

  // Unsent own packet with queuedAt > awaitingSince stays open past deadlineOf(record) until max(awaitingSince, queuedAt) + T.
  const hu = harness();
  const chu = (await hu.openChannel()).channelId;
  const u2 = turnPacket(2, 'counter', seller, { channelId: chu });
  let unsentDeadlineCalls = 0;
  hu.restart({ deadlineOf: rec => { unsentDeadlineCalls++; return rec.session.awaitingSince + rec.session.timeoutMs; } });
  hu.record.outbox.push({ packet: u2.packet, state: 'pending', queuedAt: lateSub });
  hu.wall = A + T + 2_000;
  hu.elapsed = T + 2_000;
  assert.equal((await hu.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).ok, true);
  assert.equal(hu.row.terminalCause, undefined);
  assert.equal(unsentDeadlineCalls, 0);
  hu.wall = lateSub + T + 1;
  hu.elapsed = lateSub + T + 1 - A;
  assert.equal((await hu.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).code, 'timeout');
  assert.equal(hu.row.terminalCause, 'timeout');
});

test('authenticated peer abort after deadline saves stop and heldAbort before reply decision and blocks proposals', async () => {
  // Timely reply abort after until with staged peer3: applySavedProof failure still leaves stopped + heldAbort saved.
  const h = harness();
  const { channelId } = await h.openChannel();
  const own2 = turnPacket(2, 'counter', seller, { channelId });
  const peer3 = turnPacket(3, 'offer', buyer, { channelId });
  const abort4 = turnPacket(4, 'abort', buyer, { channelId, body: { reason: 'withdrawn' }, refs: { repliesTo: 2 } });
  h.record.outbox.push({ packet: own2.packet, state: 'indeterminate', queuedAt: A });
  h.row.submissions[own2.packet.packetId] = A;
  h.row.staged.push(peer3.packet);
  h.read(peer3);
  h.wall = A + T + 1;
  h.elapsed = T + 1;
  h.verifyTurnFn = (_r, _rec, _p, parsed) => ({
    authenticated: true, reflected: false, peerAbort: parsed?.unsigned.type === 'abort',
    abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + 50,
  });
  let failProof = true;
  h.applySavedProofFn = (_id, packetId) => {
    if (failProof) { failProof = false; return { status: 'unavailable' }; }
    const entry = h.record.outbox.find(e => e.packet.packetId === packetId);
    if (entry) entry.state = 'acknowledged';
    return { status: 'ready', record: structuredClone(h.record) };
  };
  assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: abort4.packet })).code, 'store');
  assert.equal(h.row.stopped, true);
  assert.deepEqual(h.row.heldAbort, abort4.packet);
  assert.equal(h.row.terminalCause, undefined);
  const propRes = await h.worker.ingest(jobId, { kind: 'propose', packetId: sha256Hex('p'), bytes: 'p', observedAt: A + 60 });
  assert.deepEqual(propRes, { ok: true, value: { action: 'evidence-only' } });
  assert.equal(h.decodes, 0);
  // Recovery via retryRound confirms own2, consumes peer3, then consumes abort4 (ending aborted -> changed).
  assert.equal((await h.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).code, 'changed');
  assert.equal(h.row.terminalCause, 'aborted');
  assert.equal(h.row.heldAbort, undefined);
  assert.deepEqual(h.receipts.map(r => r.seq), [3, 4]);

  // Colliding timely-reply peer abort after until reports number_conflict before saving any proof.
  const hc = harness();
  const chc = (await hc.openChannel()).channelId;
  const c2 = turnPacket(2, 'counter', seller, { channelId: chc });
  const held4 = turnPacket(4, 'abort', buyer, { channelId: chc, body: { reason: 'withdrawn' } });
  const col4 = turnPacket(4, 'abort', buyer, { channelId: chc, body: { reason: 'other' }, refs: { repliesTo: 2 } });
  hc.record.outbox.push({ packet: c2.packet, state: 'indeterminate', queuedAt: A });
  hc.row.submissions[c2.packet.packetId] = A;
  hc.row.stopped = true;
  hc.row.heldAbort = held4.packet;
  hc.wall = A + T + 1;
  hc.elapsed = T + 1;
  hc.verifyTurnFn = () => ({ authenticated: true, reflected: false, peerAbort: true, abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + 50 });
  assert.equal((await hc.worker.ingest(jobId, { kind: 'turn', packet: col4.packet })).code, 'number_conflict');
  assert.equal(hc.row.proofs[c2.packet.packetId], undefined);
  assert.equal(hc.row.stopped, true);

  // Non-reply peer abort after until with no pending own turn saves stopped + heldAbort and times out without receipt.
  const hn = harness();
  const chn = (await hn.openChannel()).channelId;
  const n3 = turnPacket(3, 'abort', buyer, { channelId: chn, body: { reason: 'withdrawn' } });
  hn.now = A + T + 1;
  hn.wall = A + T + 1;
  hn.elapsed = T + 1;
  assert.equal((await hn.worker.ingest(jobId, { kind: 'turn', packet: n3.packet })).code, 'timeout');
  assert.equal(hn.row.stopped, true);
  assert.deepEqual(hn.row.heldAbort, n3.packet);
  assert.equal(hn.row.terminalCause, 'timeout');
  assert.equal(hn.receipts.length, 0);

  // Non-reply peer abort after until with expired pending own turn ends channel-failure with stopped + heldAbort and no receipt.
  const hx = harness();
  const chx = (await hx.openChannel()).channelId;
  const x2 = turnPacket(2, 'counter', seller, { channelId: chx });
  const x3 = turnPacket(3, 'abort', buyer, { channelId: chx, body: { reason: 'withdrawn' } });
  hx.record.outbox.push({ packet: x2.packet, state: 'indeterminate', queuedAt: A });
  hx.row.submissions[x2.packet.packetId] = A;
  hx.wall = A + T + 1;
  hx.elapsed = T + 1;
  assert.equal((await hx.worker.ingest(jobId, { kind: 'turn', packet: x3.packet })).code, 'channel-failure');
  assert.equal(hx.row.stopped, true);
  assert.deepEqual(hx.row.heldAbort, x3.packet);
  assert.equal(hx.row.terminalCause, 'channel-failure');
  assert.equal(hx.receipts.length, 0);

  // Retrying the same receipt finishes settleAll when the earlier call failed after saving proof.
  const hr = harness();
  const chr = (await hr.openChannel()).channelId;
  const r2 = turnPacket(2, 'counter', seller, { channelId: chr });
  const r3 = turnPacket(3, 'abort', buyer, { channelId: chr, body: { reason: 'withdrawn' } });
  hr.record.outbox.push({ packet: r2.packet, state: 'indeterminate', queuedAt: A });
  hr.row.submissions[r2.packet.packetId] = A;
  hr.row.stopped = true;
  hr.row.heldAbort = r3.packet;
  hr.read(r3);
  let failOnce = true;
  hr.applySavedProofFn = (_id, packetId) => {
    if (failOnce) { failOnce = false; return { status: 'unavailable' }; }
    const entry = hr.record.outbox.find(e => e.packet.packetId === packetId);
    if (entry) entry.state = 'acknowledged';
    return { status: 'ready', record: structuredClone(hr.record) };
  };
  hr.verifyReceiptResult = { verdict: 'pass', channelId: chr, receiver: seller, sequence: 2, messageHash: r2.messageHash, verifiedAt: A + 40 };
  assert.equal((await hr.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: r2.messageHash })).code, 'store');
  assert.equal(hr.row.terminalCause, undefined);
  assert.equal((await hr.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: r2.messageHash })).value.action, 'evidence-only');
  assert.equal(hr.row.terminalCause, 'aborted');
  assert.equal(hr.row.heldAbort, undefined);
  assert.deepEqual(hr.receipts.map(r => r.seq), [3]);
});

test('arrival order table: all 720 orders of own2, proof2, peer3, abort3, reply4 and own102 match with restarts, failing saves and time variants', async () => {
  const events = ['own2', 'proof2', 'peer3', 'abort3', 'reply4', 'own102'];
  const perms = arr => arr.length <= 1 ? [arr] : arr.flatMap((v, i) => perms([...arr.slice(0, i), ...arr.slice(i + 1)]).map(rest => [v, ...rest]));
  const noopScheduler = { retry: () => ({ ok: true }) };
  const timeVariants = [
    { id: 'base', subOffset: 0, bValue: B, clockFor: () => A, verifyAt: 50, receiptAt: 40 },
    { id: 'lateSubmit', subOffset: 5_000, bValue: B, clockFor: () => A + T + 2_000, verifyAt: T + 2_000, receiptAt: T + 2_000 },
    { id: 'bBetween', subOffset: 5_000, bValue: A + T + 2_000, clockFor: () => A + T + 2_001, verifyAt: 5_050, receiptAt: 5_040 },
    { id: 'abortAfterEnd', subOffset: 0, bValue: B, clockFor: name => (name === 'abort3' ? A + T + 1 : A), verifyAt: 50, receiptAt: 40 },
  ];
  async function runOrder(order, mode, failStep, tv) {
    const h = harness();
    h.row.B = tv.bValue;
    const { channelId } = await h.openChannel();
    const pkts = {
      own2: turnPacket(2, 'counter', seller, { channelId }),
      peer3: turnPacket(3, 'offer', buyer, { channelId }),
      abort3: turnPacket(3, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } }),
      reply4: turnPacket(4, 'counter', buyer, { channelId, refs: { repliesTo: 2 } }),
      own102: turnPacket(102, 'abort', seller, { channelId, body: { reason: 'withdrawn' } }),
    };
    const consumed = new Set();
    h.verifyTurnFn = (_r, _rec, _p, parsed) => ({
      authenticated: true, reflected: false, peerAbort: parsed?.unsigned.type === 'abort',
      abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + tv.verifyAt,
    });
    h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 2, messageHash: pkts.own2.messageHash, verifiedAt: A + tv.receiptAt };
    // The lifecycle saves confirmation and the new wait together, including on a joint reply.
    const advanceWait = () => {
      h.record.session.awaitingSince = Math.max(h.record.session.awaitingSince, h.row.lastClock, h.wall);
    };
    const confirm = packetId => {
      const entry = h.record.outbox.find(e => e.packet.packetId === packetId);
      assert.ok(entry);
      if (entry.state === 'acknowledged') return;
      entry.state = 'acknowledged';
      advanceWait();
    };
    h.applySavedProofFn = (_id, packetId) => {
      confirm(packetId);
      return { status: 'ready', record: structuredClone(h.record) };
    };
    h.receiveFn = p => {
      const ownId = pkts.own2.packet.packetId;
      if (h.row.proofs[ownId]?.message === p.message) confirm(ownId);
      if (p.message !== pkts.abort3.packet.message) advanceWait();
      consumed.add(p.packetId);
      return { status: 'ready', record: structuredClone(h.record) };
    };
    let failedOnce = false;
    const stepFn = async name => {
      const at = tv.clockFor(name);
      h.wall = at;
      h.elapsed = at - A;
      if (name === 'own2') {
        if (!h.record.outbox.some(e => e.packet.packetId === pkts.own2.packet.packetId)) {
          h.record.outbox.push({ packet: pkts.own2.packet, state: 'indeterminate', queuedAt: A });
          h.row.submissions[pkts.own2.packet.packetId] = A + tv.subOffset;
        }
        return { ok: true };
      }
      if (name === 'own102') {
        if (!h.record.outbox.some(e => e.packet.packetId === pkts.own102.packet.packetId)) {
          h.record.outbox.push({ packet: pkts.own102.packet, state: 'indeterminate', queuedAt: A });
          h.row.submissions[pkts.own102.packet.packetId] = A + tv.subOffset + 10;
        }
        return { ok: true };
      }
      if (name === 'proof2') return h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: pkts.own2.messageHash });
      return h.worker.ingest(jobId, { kind: 'turn', packet: pkts[name].packet });
    };
    for (let i = 0; i < order.length; i++) {
      const name = order[i];
      if (mode === 'fail' && i === failStep && !failedOnce) {
        h.casResult = () => { if (!failedOnce) { failedOnce = true; return { status: 'stale' }; } return null; };
        await stepFn(name);
        h.casResult = null;
        h.restart();
        await stepFn(name);
      } else {
        await stepFn(name);
      }
      if (mode === 'restart') {
        h.restart();
        await h.worker.retryRound(jobId, noopScheduler);
      }
    }
    return {
      terminalCause: h.row.terminalCause ?? null,
      stopped: Boolean(h.row.stopped),
      heldAbort: Boolean(h.row.heldAbort),
      highestProcessed: h.row.highestProcessed,
      processed: (h.row.processedMessages ?? []).map(e => `${e.sequence}:${e.messageHash.slice(0, 8)}:${e.eligibleReceipt}`).sort(),
      contradictions: (h.row.contradictions ?? []).map(c => c.code).sort(),
      receipts: [...new Set(h.receipts.map(r => r.seq))].sort((a, b) => a - b),
      consumed: [...consumed].sort(),
      stagedCount: h.row.staged.length,
    };
  }
  const allOrders = perms(events);
  assert.equal(allOrders.length, 720);
  for (let idx = 0; idx < allOrders.length; idx++) {
    const order = allOrders[idx];
    const failAt = idx % events.length;
    for (const tv of timeVariants) {
      const base = await runOrder(order, 'clean', -1, tv);
      const restarted = await runOrder(order, 'restart', -1, tv);
      const failed = await runOrder(order, 'fail', failAt, tv);
      assert.deepEqual(failed, base, `fail@${failAt} mismatch (${tv.id}) for ${order.join(',')}`);
      const alwaysOwnOpen = order.indexOf('own2') === 0 && order.indexOf('own102') < Math.min(order.indexOf('proof2'), order.indexOf('reply4'));
      if (tv.id === 'bBetween') {
        if (alwaysOwnOpen) {
          assert.notEqual(base.terminalCause, 'timeout', `bBetween recorded timeout while own packet open for ${order.join(',')}`);
          assert.notEqual(restarted.terminalCause, 'timeout', `bBetween restart recorded timeout while own packet open for ${order.join(',')}`);
        }
      } else {
        assert.deepEqual(restarted, base, `restart mismatch (${tv.id}) for ${order.join(',')}`);
      }
      if (tv.id === 'lateSubmit' && alwaysOwnOpen) {
        assert.notEqual(base.terminalCause, 'timeout', `lateSubmit expired while own packet open for ${order.join(',')}`);
      }
      if (tv.id === 'abortAfterEnd') assert.equal(base.stopped, true, `abortAfterEnd did not stop for ${order.join(',')}`);
    }
  }
});

test('late non-reply peer abort after receipt proof or different reply proof ends by time limit without receipt', async () => {
  // Receipt proof saved earlier; non-reply abort arrives at B + 1 with B earlier than deadlineOf.
  const hb = harness();
  const chb = (await hb.openChannel()).channelId;
  const own2 = turnPacket(2, 'counter', seller, { channelId: chb });
  const abort3 = turnPacket(3, 'abort', buyer, { channelId: chb, body: { reason: 'withdrawn' } });
  hb.record.outbox.push({ packet: own2.packet, state: 'indeterminate', queuedAt: A });
  hb.row.submissions[own2.packet.packetId] = A;
  hb.row.B = A + 30_000;
  hb.row.proofs[own2.packet.packetId] = {
    disposition: 'acknowledged', verifiedAt: A + 40,
    receipt: { verdict: 'pass', channelId: chb, receiver: seller, sequence: 2, messageHash: own2.messageHash, verifiedAt: A + 40 },
  };
  hb.applySavedProofFn = (_id, packetId) => {
    const entry = hb.record.outbox.find(e => e.packet.packetId === packetId);
    if (entry) entry.state = 'acknowledged';
    return { status: 'ready', record: structuredClone(hb.record) };
  };
  hb.now = hb.row.B + 1;
  hb.wall = hb.row.B + 1;
  hb.elapsed = 30_001;
  const resB = await hb.worker.ingest(jobId, { kind: 'turn', packet: abort3.packet });
  assert.equal(resB.code, 'late');
  assert.equal(hb.row.terminalCause, 'late');
  assert.equal(hb.row.stopped, true);
  assert.equal(hb.receipts.length, 0);

  // Receipt proof saved earlier; non-reply abort arrives past deadlineOf while B is later (applySavedProof keeps awaitingSince).
  const ht = harness();
  const cht = (await ht.openChannel()).channelId;
  const t2 = turnPacket(2, 'counter', seller, { channelId: cht });
  const t3 = turnPacket(3, 'abort', buyer, { channelId: cht, body: { reason: 'withdrawn' } });
  ht.record.outbox.push({ packet: t2.packet, state: 'indeterminate', queuedAt: A });
  ht.row.submissions[t2.packet.packetId] = A;
  ht.row.proofs[t2.packet.packetId] = {
    disposition: 'acknowledged', verifiedAt: A + 40,
    receipt: { verdict: 'pass', channelId: cht, receiver: seller, sequence: 2, messageHash: t2.messageHash, verifiedAt: A + 40 },
  };
  ht.applySavedProofFn = (_id, packetId) => {
    const entry = ht.record.outbox.find(e => e.packet.packetId === packetId);
    if (entry) entry.state = 'acknowledged';
    return { status: 'ready', record: structuredClone(ht.record) };
  };
  ht.now = A + T + 1;
  ht.wall = A + T + 1;
  ht.elapsed = T + 1;
  const resT = await ht.worker.ingest(jobId, { kind: 'turn', packet: t3.packet });
  assert.equal(resT.code, 'timeout');
  assert.equal(ht.row.terminalCause, 'timeout');
  assert.equal(ht.receipts.length, 0);

  // A different timely reply (reply4) does not exempt a late non-reply abort3.
  const hr = harness();
  const chr = (await hr.openChannel()).channelId;
  const r2 = turnPacket(2, 'counter', seller, { channelId: chr });
  const r3 = turnPacket(3, 'abort', buyer, { channelId: chr, body: { reason: 'withdrawn' } });
  const r4 = turnPacket(4, 'counter', buyer, { channelId: chr, refs: { repliesTo: 2 } });
  hr.record.outbox.push({ packet: r2.packet, state: 'indeterminate', queuedAt: A });
  hr.row.submissions[r2.packet.packetId] = A;
  hr.row.first[r4.messageHash] = { verdict: 'pass', verifiedAt: A + 50, sequence: 4, repliesTo: 2 };
  hr.row.proofs[r2.packet.packetId] = r4.packet;
  hr.applySavedProofFn = (_id, packetId) => {
    const entry = hr.record.outbox.find(e => e.packet.packetId === packetId);
    if (entry) entry.state = 'acknowledged';
    return { status: 'ready', record: structuredClone(hr.record) };
  };
  hr.now = A + T + 1;
  hr.wall = A + T + 1;
  hr.elapsed = T + 1;
  const resR = await hr.worker.ingest(jobId, { kind: 'turn', packet: r3.packet });
  assert.equal(resR.code, 'timeout');
  assert.equal(hr.row.terminalCause, 'timeout');
  assert.equal(hr.receipts.length, 0);

  // Staged late peer abort behind a dropped heldAbort ends by time limit without receipt.
  const hs = harness();
  const chs = (await hs.openChannel()).channelId;
  const s3 = turnPacket(3, 'abort', buyer, { channelId: chs, body: { reason: 'withdrawn' } });
  const s4 = turnPacket(4, 'abort', buyer, { channelId: chs, body: { reason: 'withdrawn' } });
  hs.row.stopped = true;
  hs.row.heldAbort = s3.packet;
  hs.read(s3, A + 10);
  hs.wall = A + T + 1;
  hs.elapsed = T + 1;
  hs.row.staged.push(s4.packet);
  hs.row.first[s4.messageHash] = { verdict: 'pass', verifiedAt: A + T + 1, sequence: 4, repliesTo: null };
  hs.verifyTurnFn = (_r, _rec, p) => p.packetId === s3.packet.packetId
    ? { authenticated: false, reflected: false, peerAbort: false, abortWellFormed: false, firstReadVerdict: 'fail', verifiedAt: A + 10 }
    : { authenticated: true, reflected: false, peerAbort: true, abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: A + T + 1 };
  assert.equal((await hs.worker.retryRound(jobId, { retry: () => ({ ok: true }) })).code, 'dropped');
  const resS = await hs.worker.retryRound(jobId, { retry: () => ({ ok: true }) });
  assert.equal(resS.code, 'timeout');
  assert.equal(hs.row.terminalCause, 'timeout');
  assert.equal(hs.receipts.length, 0);
});

test('transient save failures after late peer abort keep expiry across retryRound, open and ingestReceipt', async () => {
  const noopScheduler = { retry: () => ({ ok: true }) };
  // Case A1: no pending own turn; abort arrives past T. Even if heldAbort is saved without terminalCause, follow-up calls expire it.
  for (const follow of ['retryRound', 'open', 'ingestReceipt']) {
    const h = harness();
    const { channelId } = await h.openChannel();
    const abort3 = turnPacket(3, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } });
    h.now = A + T + 1;
    h.wall = A + T + 1;
    h.elapsed = T + 1;
    h.casResult = next => next.terminalCause ? { status: 'stale' } : null;
    assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: abort3.packet })).code, 'store');
    assert.equal(h.row.terminalCause, undefined);
    assert.equal(h.row.heldAbort, undefined);
    h.casResult = null;
    // Also exercise recovery when an earlier state already stored stopped + heldAbort + late first read without terminalCause.
    h.row.stopped = true;
    h.row.heldAbort = abort3.packet;
    if (follow === 'retryRound') assert.equal((await h.worker.retryRound(jobId, noopScheduler)).code, 'timeout');
    else if (follow === 'open') assert.equal((await h.worker.open(jobId)).code, 'timeout');
    else {
      const own2 = turnPacket(2, 'counter', seller, { channelId });
      h.record.outbox.push({ packet: own2.packet, state: 'acknowledged' });
      h.row.proofs[own2.packet.packetId] = { disposition: 'acknowledged', verifiedAt: A + 40 };
      assert.equal((await h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: own2.messageHash })).code, 'timeout');
    }
    assert.equal(h.row.terminalCause, 'timeout');
    assert.equal(h.receipts.length, 0);
  }

  // Case A2: receipt proof applied, then terminalCause save fails transiently; retryRound/open/ingestReceipt still record late without receipt.
  for (const follow of ['retryRound', 'open', 'ingestReceipt']) {
    const h = harness();
    const { channelId } = await h.openChannel();
    const own2 = turnPacket(2, 'counter', seller, { channelId });
    const abort3 = turnPacket(3, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } });
    h.record.outbox.push({ packet: own2.packet, state: 'indeterminate', queuedAt: A });
    h.row.submissions[own2.packet.packetId] = A;
    h.row.B = A + 30_000;
    h.row.proofs[own2.packet.packetId] = {
      disposition: 'acknowledged', verifiedAt: A + 40,
      receipt: { verdict: 'pass', channelId, receiver: seller, sequence: 2, messageHash: own2.messageHash, verifiedAt: A + 40 },
    };
    h.applySavedProofFn = (_id, packetId) => {
      const entry = h.record.outbox.find(e => e.packet.packetId === packetId);
      if (entry) entry.state = 'acknowledged';
      return { status: 'ready', record: structuredClone(h.record) };
    };
    h.now = h.row.B + 1;
    h.wall = h.row.B + 1;
    h.elapsed = 30_001;
    h.casResult = next => next.terminalCause ? { status: 'stale' } : null;
    assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: abort3.packet })).code, 'store');
    assert.equal(h.row.terminalCause, undefined);
    assert.deepEqual(h.row.heldAbort, abort3.packet);
    h.casResult = null;
    if (follow === 'retryRound') assert.equal((await h.worker.retryRound(jobId, noopScheduler)).code, 'late');
    else if (follow === 'open') assert.equal((await h.worker.open(jobId)).code, 'late');
    else assert.equal((await h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: own2.messageHash })).code, 'late');
    assert.equal(h.row.terminalCause, 'late');
    assert.equal(h.receipts.length, 0);
  }

  // Case B: unsent pending own turn with late abort; atomic save blocks terminalCause omission, and follow-up calls still record channel-failure.
  for (const follow of ['retryRound', 'open', 'ingestReceipt']) {
    const h = harness();
    const { channelId } = await h.openChannel();
    const own2 = turnPacket(2, 'counter', seller, { channelId });
    const abort3 = turnPacket(3, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } });
    h.record.outbox.push({ packet: own2.packet, state: 'pending', queuedAt: A });
    h.now = A + T + 1;
    h.wall = A + T + 1;
    h.elapsed = T + 1;
    h.casResult = next => next.terminalCause ? { status: 'stale' } : null;
    assert.equal((await h.worker.ingest(jobId, { kind: 'turn', packet: abort3.packet })).code, 'store');
    assert.equal(h.row.terminalCause, undefined);
    assert.equal(h.row.heldAbort, undefined);
    h.casResult = null;
    h.row.stopped = true;
    h.row.heldAbort = abort3.packet;
    if (follow === 'retryRound') assert.equal((await h.worker.retryRound(jobId, noopScheduler)).code, 'channel-failure');
    else if (follow === 'open') assert.equal((await h.worker.open(jobId)).code, 'channel-failure');
    else {
      h.row.proofs[own2.packet.packetId] = { disposition: 'acknowledged', verifiedAt: A + 40 };
      assert.equal((await h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: own2.messageHash })).code, 'channel-failure');
    }
    assert.equal(h.row.terminalCause, 'channel-failure');
    assert.equal(h.receipts.length, 0);
  }
});

test('ingestTurn checks minimum cutoff across sorted unproven pending turns', async () => {
  for (const reverse of [false, true]) {
    const h = harness();
    const { channelId } = await h.openChannel();
    const own2 = turnPacket(2, 'counter', seller, { channelId });
    const stop102 = turnPacket(102, 'abort', seller, { channelId, body: { reason: 'invalid-message' } });
    const peer3 = turnPacket(3, 'offer', buyer, { channelId });
    const entries = [
      { packet: own2.packet, state: 'indeterminate', queuedAt: A },
      { packet: stop102.packet, state: 'indeterminate', queuedAt: A },
    ];
    h.record.outbox.push(...(reverse ? entries.reverse() : entries));
    h.row.submissions[own2.packet.packetId] = A + 5_000;
    h.row.submissions[stop102.packet.packetId] = A;
    h.row.preStopDeadline = A + 1_000;
    h.now = A + 1_001;
    h.wall = A + 1_001;
    h.elapsed = 1_001;
    const res = await h.worker.ingest(jobId, { kind: 'turn', packet: peer3.packet });
    assert.equal(res.code, 'timeout');
    // Rule "New but out of time. Save timeout without credit.": the answer and the saved cause agree.
    assert.equal(h.row.terminalCause, 'timeout');
    assert.equal(h.row.staged.length, 0);
    const expiredStop = async () => {
      const hs = harness();
      const chs = (await hs.openChannel()).channelId;
      const s2 = turnPacket(2, 'counter', seller, { channelId: chs });
      const s102 = turnPacket(102, 'abort', seller, { channelId: chs, body: { reason: 'invalid-message' } });
      const sEntries = [
        { packet: s2.packet, state: 'indeterminate', queuedAt: A },
        { packet: s102.packet, state: 'indeterminate', queuedAt: A },
      ];
      hs.record.outbox.push(...(reverse ? sEntries.reverse() : sEntries));
      hs.row.submissions[s2.packet.packetId] = A + 5_000;
      hs.row.submissions[s102.packet.packetId] = A;
      hs.row.preStopDeadline = A + 1_000;
      hs.now = A + 1_001;
      hs.wall = A + 1_001;
      hs.elapsed = 1_001;
      return { hs, chs, s2 };
    };
    const ha = await expiredStop();
    const s3 = turnPacket(3, 'abort', buyer, { channelId: ha.chs, body: { reason: 'withdrawn' } });
    // Rule "New but out of time. Save timeout without credit." holds for a peer abort too.
    assert.equal((await ha.hs.worker.ingest(jobId, { kind: 'turn', packet: s3.packet })).code, 'timeout');
    assert.equal(ha.hs.row.stopped, true);
    assert.equal(ha.hs.row.terminalCause, 'timeout');
    // Once own2 has a proof and stop102 is past preStopDeadline, a non-reply turn expires immediately.
    const { hs, chs, s2 } = await expiredStop();
    hs.row.proofs[s2.packet.packetId] = {
      disposition: 'acknowledged', verifiedAt: A + 5_040,
      receipt: { verdict: 'pass', channelId: chs, receiver: seller, sequence: 2, messageHash: s2.messageHash, verifiedAt: A + 5_040 },
    };
    hs.applySavedProofFn = (_id, packetId) => {
      const entry = hs.record.outbox.find(e => e.packet.packetId === packetId);
      if (entry) entry.state = 'acknowledged';
      return { status: 'ready', record: structuredClone(hs.record) };
    };
    const s4 = turnPacket(4, 'offer', buyer, { channelId: chs });
    assert.equal((await hs.worker.ingest(jobId, { kind: 'turn', packet: s4.packet })).code, 'timeout');
    assert.equal(hs.row.terminalCause, 'timeout');
    assert.equal(hs.receipts.length, 0);
  }
});

test('abort boundary table: all 720 orders at +-1ms of own time, peer T and B with proof saved earlier or in the same run', async () => {
  const events = ['own2', 'proof2', 'peer3', 'abort3', 'reply4', 'own102'];
  const perms = arr => arr.length <= 1 ? [arr] : arr.flatMap((v, i) => perms([...arr.slice(0, i), ...arr.slice(i + 1)]).map(rest => [v, ...rest]));
  const boundaries = [
    { id: 'own-1', subOffset: 5_000, bValue: B, abortAt: A + T + 4_999, receiptAt: A + 5_040, after: false },
    { id: 'own+1', subOffset: 5_000, bValue: B, abortAt: A + T + 5_001, receiptAt: A + 5_040, after: true },
    { id: 'peerT-1', subOffset: 0, bValue: B, abortAt: A + T - 1, receiptAt: A + 40, after: false },
    { id: 'peerT+1', subOffset: 0, bValue: B, abortAt: A + T + 1, receiptAt: A + 40, after: true },
    { id: 'B-1', subOffset: 0, bValue: A + 30_000, abortAt: A + 29_999, receiptAt: A + 40, after: false },
    { id: 'B+1', subOffset: 0, bValue: A + 30_000, abortAt: A + 30_001, receiptAt: A + 40, after: true },
  ];
  const allOrders = perms(events);
  assert.equal(allOrders.length, 720);
  for (const order of allOrders) {
    for (const bd of boundaries) {
      for (const proofEarlier of [true, false]) {
        const h = harness();
        h.row.B = bd.bValue;
        const { channelId } = await h.openChannel();
        const pkts = {
          own2: turnPacket(2, 'counter', seller, { channelId }),
          peer3: turnPacket(3, 'offer', buyer, { channelId }),
          abort3: turnPacket(3, 'abort', buyer, { channelId, body: { reason: 'withdrawn' } }),
          reply4: turnPacket(4, 'counter', buyer, { channelId, refs: { repliesTo: 2 } }),
          own102: turnPacket(102, 'abort', seller, { channelId, body: { reason: 'withdrawn' } }),
        };
        let curAt = A;
        h.verifyTurnFn = (_r, _rec, _p, parsed) => ({
          authenticated: true, reflected: false, peerAbort: parsed?.unsigned.type === 'abort',
          abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt: curAt,
        });
        h.verifyReceiptResult = { verdict: 'pass', channelId, receiver: seller, sequence: 2, messageHash: pkts.own2.messageHash, verifiedAt: bd.receiptAt };
        h.applySavedProofFn = (_id, packetId) => {
          const entry = h.record.outbox.find(e => e.packet.packetId === packetId);
          if (entry) entry.state = 'acknowledged';
          return { status: 'ready', record: structuredClone(h.record) };
        };
        if (proofEarlier) {
          h.row.proofs[pkts.own2.packet.packetId] = {
            disposition: 'acknowledged', verifiedAt: bd.receiptAt,
            receipt: { verdict: 'pass', channelId, receiver: seller, sequence: 2, messageHash: pkts.own2.messageHash, verifiedAt: bd.receiptAt },
          };
        }
        for (const name of order) {
          curAt = name === 'abort3' ? bd.abortAt : A;
          h.wall = curAt;
          h.elapsed = curAt - A;
          if (name === 'own2') {
            h.record.outbox.push({ packet: pkts.own2.packet, state: 'indeterminate', queuedAt: A });
            h.row.submissions[pkts.own2.packet.packetId] = A + bd.subOffset;
          } else if (name === 'own102') {
            h.record.outbox.push({ packet: pkts.own102.packet, state: 'indeterminate', queuedAt: A });
            h.row.submissions[pkts.own102.packet.packetId] = A + bd.subOffset + 10;
          } else if (name === 'proof2') {
            await h.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: pkts.own2.messageHash });
          } else {
            await h.worker.ingest(jobId, { kind: 'turn', packet: pkts[name].packet });
          }
        }
        if (bd.after) {
          const abortIdx = order.indexOf('abort3');
          const peerIdx = order.indexOf('peer3');
          const abortIsNewAndFirst = abortIdx < peerIdx && !h.row.processedMessages.some(e => e.sequence === 3);
          if (abortIsNewAndFirst || h.row.terminalCause !== 'aborted') {
            assert.notEqual(h.row.terminalCause, 'aborted', `${bd.id} earlier=${proofEarlier} aborted for ${order.join(',')}`);
            assert.equal(h.receipts.some(r => r.seq === 3 && r.hash === pkts.abort3.messageHash), false, `${bd.id} earlier=${proofEarlier} receipted abort3 for ${order.join(',')}`);
          }
          const own2Idx = order.indexOf('own2');
          const proof2Idx = order.indexOf('proof2');
          const reply4Idx = order.indexOf('reply4');
          const own102Idx = order.indexOf('own102');
          const provenBeforeAbort = own2Idx < abortIdx && (proofEarlier || (own2Idx < proof2Idx && proof2Idx < abortIdx));
          if (provenBeforeAbort && peerIdx > abortIdx && reply4Idx > abortIdx && own102Idx > abortIdx) {
            if (bd.id === 'B+1') assert.equal(h.row.terminalCause, 'late', `${bd.id} earlier=${proofEarlier} expected late for ${order.join(',')}`);
            if (bd.id === 'peerT+1') assert.equal(h.row.terminalCause, 'timeout', `${bd.id} earlier=${proofEarlier} expected timeout for ${order.join(',')}`);
          }
          if (!proofEarlier && bd.id === 'own+1' && own2Idx < abortIdx && proof2Idx > abortIdx && peerIdx > abortIdx && reply4Idx > abortIdx && own102Idx > abortIdx) {
            assert.equal(h.row.terminalCause, 'channel-failure', `${bd.id} expected channel-failure for ${order.join(',')}`);
          }
        }
      }
    }
  }
});

test('Proposal decoding reads the current seller clock throughout the check', async () => {
  const h = harness();
  await h.openChannel();
  const bytes = 'proposal', packetId = sha256Hex(bytes);
  const readings = [];
  h.decodeFn = (_bytes, host) => {
    readings.push(host.nowMs());
    h.wall += 1;
    readings.push(host.nowMs());
    return { kind: 'agreement-proposal', packetId, plan: { draft: { generatedAt: A + 100 } } };
  };
  const result = await h.worker.ingest(jobId, { kind: 'propose', packetId, bytes, observedAt: A });
  assert.deepEqual(readings, [A, A + 1]);
  assert.deepEqual(result, { ok: true, value: { status: 'waiting', retryAt: A + 100 } });
  assert.equal(h.row.arrivals[packetId], A);
});

test('two saved proposal labels recover the first lifecycle arrival across a worker restart', async () => {
  const h = harness();
  await h.openChannel();
  const packetId = sha256Hex('packet'), labels = ['first', 'second'];
  h.record.session.status = 'accepted';
  h.record.agreementProposal = { packet: { packetId }, arrivedAt: A };
  h.row.proposalId = packetId;
  h.row.staged = labels.map((bytes, index) => ({ kind: 'propose', bytes, packetId, label: sha256Hex(bytes), arrivedAt: A + index }));
  h.decodeFn = () => ({ kind: 'agreement-proposal', packetId, plan: { draft: { generatedAt: A } } });
  h.wall = A + 5;
  for (const bytes of labels.reverse()) {
    h.restart();
    const result = await h.worker.ingest(jobId, { kind: 'propose', bytes, observedAt: h.wall });
    assert.equal(result.value.action, 'proposal-received');
    assert.equal(h.row.arrivals[packetId], A);
    assert.equal(h.clientOpts.hooks.firstArrival(packetId), A);
    assert.equal(h.row.staged.length, 2);
    assert.deepEqual(h.aborts, []);
  }
});

test('a saved stop denied on restart stays pending without a submission or a send', async () => {
  const h = harness();
  await h.openChannel();
  const sw = schedulerWorld();
  const stop = sw.queue('abort');
  sw.denied = stop.packetId;
  for (let attempt = 0; attempt < 2; attempt++) {
    h.restart();
    assert.deepEqual(await h.worker.retryRound(jobId, sw.start()), { ok: false, code: 'denied' });
    assert.equal(sw.saved.submissions[stop.packetId], undefined);
    assert.equal(sw.record.outbox[0].state, 'pending');
    assert.deepEqual(sw.record.outbox[0].packet, stop);
    assert.deepEqual(sw.sends, []);
  }
});
