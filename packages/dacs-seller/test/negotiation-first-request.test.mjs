// The buyer's first commitment request on the real HTTP handler, transport store, request journal, talk host and talk files.
// The relay is the local stand-in. Three more parts are stand-ins here: the agent's record of the deal,
// the reader of the saved Agreement and the commitment itself. No socket leaves this process and nothing is paid.
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as signRaw } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { jobId, talkWorld, until } = await import('./helpers/talk-seller.mjs');

const { canonicalize, createFixedPriceAgreementSigningPlan, deriveRfqAgreement, finalityCommitmentAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { createDurableRfqLifecycleClient, directAgreement } = await import('@kynesyslabs/dacs/negotiate');
const { DACS_SELLER_HTTP_DOMAINS: domains, DACS_SELLER_HTTP_PATHS: paths, DACS_SELLER_SESSION_PATHS, inspectWireOperation, openWireRequestJournal } = await import('@kynesyslabs/dacs/wire');
const { openSellerNegotiation } = await import('../src/dacs/negotiation/host.mjs');
const { buildFourHooks } = await import('../src/dacs/negotiation/order.mjs');
const { createTalkPlacePorts } = await import('../src/dacs/negotiation/place-ports.mjs');
const { createTalkStore } = await import('../src/dacs/negotiation/store.mjs');
const { requestTalkAction } = await import('../src/cli/talk-approvals.mjs');
const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { createOrdinaryCompletionPort, createSellerHttpHandler } = await import('../src/dacs/seller-http.mjs');
const { createReservationCoordinator } = await import('../src/dacs/seller-reservation-accounting.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { createWireContext } = await import('../src/dacs/seller-wire-requests.mjs');
const { TEST_BINDING, readOnlyRoleOf, testEffectBoundary } = await import('./helpers/agent-signing.mjs');
const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
const { distinctHeaders } = await import('./helpers/listener-host.mjs');
const { TEST_CONNECTION } = await import('./helpers/wire-authority-fixture.mjs');

const { seeds } = JSON.parse(readFileSync(new URL('../../../test/fixtures/talkWire/examples.json', import.meta.url))).rules;
const keyOf = seed => createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]) });
const keys = { buyer: keyOf(seeds.buyer), seller: keyOf(seeds.seller), session: generateKeyPairSync('ed25519').privateKey };
const signText = (key, text) => signRaw(null, Buffer.from(text), key).toString('base64url');
const sessionPublicKey = Buffer.from(createPublicKey(keys.session).export({ format: 'jwk' }).x, 'base64url').toString('hex');
const AGREEMENT = 'dacs-payee-bound-agreement:v1:', MINUTE = 60_000, profile = TEST_BINDING.profile;
const ok = value => ({ ok: true, value });

/** A talk both sides signed and the seller closed, with the command key bound: the state another part leaves behind. */
async function closedTalk(t) {
  const w = await talkWorld(t), { peer, live: { authority, binding } } = w;
  await w.open();
  await peer.sendOpening();
  await peer.gotReply();
  await peer.offer('10');
  const [turn] = await until(() => peer.turns.length && peer.turns, 'accept', 40_000);
  const { session } = await peer.take(turn);
  await peer.receipt(turn);
  await until(async () => (await w.life()).outbox[0]?.state === 'acknowledged', 'confirmed accept', 40_000);
  await w.stop();
  const generatedAt = w.now(), { agreementHash } = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...structuredClone(authority), session, generatedAt }));
  const started = await peer.client.startAgreement(jobId, { generatedAt, approvedAgreementHash: agreementHash });
  const proposal = started.record?.outbox.find(item => item.packet.kind.startsWith('agreement'))?.packet;
  assert.ok(proposal, JSON.stringify([started.status, started.reason, started.record?.outbox.map(item => [item.packet.kind, item.state])]));
  const { talk, lifecycle } = await createTalkStore({ dataDirectory: w.dataDirectory }), unused = () => { throw new Error('unused'); };
  const row = (await talk.load('seller', jobId)).record, arrived = { ...row, arrivals: { ...row.arrivals, [proposal.packetId]: w.now() } }, life = (await lifecycle.load('seller', jobId)).record;
  let signature;
  const client = createDurableRfqLifecycleClient({ role: 'seller', store: lifecycle, nowMs: w.now, signChannelMessage: unused, verifyAgreementContribution: contributionVerifier,
    // The talk was saved by the seller's own host, so it is opened with the same four hooks. The host notes the arrival of the
    // proposal before it takes it. No first answer is left to confirm here.
    ...buildFourHooks({ jobId, getRow: () => arrived, getRecord: () => life, verifyFirstRead: unused }),
    transport: { publish: async () => ({ disposition: 'indeterminate', reason: 'not sent here' }), reconcile: async () => ({ disposition: 'indeterminate', reason: 'not sent here' }) },
    agreementSigner: { party: w.seller, algorithm: 'ed25519', sign(bytes) { const raw = signRaw(null, bytes, keys.seller); signature = raw.toString('base64url'); return new Uint8Array(raw); } }, mayCosign: () => true });
  const taken = await client.receive(proposal);
  assert.ok(taken.record?.agreement?.finalized, JSON.stringify(taken).slice(0, 400));
  const target = { generatedAt, agreementHash }, closedAt = w.now(), slot = { bytes: AGREEMENT + agreementHash, domain: AGREEMENT, signer: w.seller, target, approval: target };
  w.save = async (change, store = talk) => {
    const row = (await store.load('seller', jobId)).record, next = { ...row, ...change, revision: row.revision + 1, lastClock: Math.max(row.lastClock, w.now()) };
    assert.equal((await store.compareAndSwap('seller', jobId, row.revision, next)).status, 'written');
  };
  const { signatureSlots } = await w.row(), copies = mkdtempSync(join(tmpdir(), 'TEST-signed-talk-'));
  t.after(() => rmSync(copies, { recursive: true, force: true }));
  // What a stop leaves behind after each save between the decision to sign and the closing time.
  const keep = name => { w.stops[name] = join(copies, name); cpSync(w.dataDirectory, w.stops[name], { recursive: true }); };
  w.stops = {};
  await w.save({ signatureSlots: { ...signatureSlots, agreement: slot }, agreementApproval: target });
  keep('reserved');
  await w.save({ signatureSlots: { ...signatureSlots, agreement: { ...slot, signature } } });
  keep('signed');
  await w.save({ closedAt });
  await w.save({ boundHash: agreementHash, boundGeneration: 1 });
  return Object.assign(w, { agreementHash, binding, finalized: taken.record.agreement.finalized });
}

// Stand-in for the reader of the saved Agreement: the talk in the converter's form, then the real converter.
const resolveAgreement = ends => (host, id, operation, input) => directAgreement({ ...host, talk: { ...host.talk, async load(role, job) {
  const { status, record: row } = await host.talk.load(role, job), { record: life } = await host.lifecycle.load(role, job);
  if (status !== 'ok') return { status };
  const { target, signature } = row.signatureSlots.agreement, { binding: { seller }, revision, openings, settings, B, lastClock, paused, stopped, closedAt, agreementApproval, boundHash, boundGeneration: generation } = row;
  const saved = ['purchase', 'terminalCause'].filter(name => row[name] !== undefined).map(name => [name, row[name]]);
  return { status, record: { storeVersion: 1, revision, operationId: job, binding: { role: 'seller', jobId: job, authority: life.authority }, openings, settings, B, lastClock, paused, stopped, closedAt, agreementApproval, ends,
    entry: { ...row.entry.unsigned, signature: { signatureVersion: '1', signer: seller, algorithm: 'ed25519', value: row.signatureSlots.entry.signature } }, ...Object.fromEntries(saved),
    signatureSlots: { agreement: { ...target, signature: { party: seller, algorithm: 'ed25519', value: signature } } }, generation, agreementBinding: { agreementHash: boundHash, generation } } };
} } }, id, operation, input);

/** One seller over a copy of the closed talk's files. `s.open()` again is a restart on the same files. */
async function sellerOver(t, w, name, from = w.dataDirectory) {
  const base = mkdtempSync(join(tmpdir(), 'TEST-first-request-')), dataDirectory = join(base, name);
  cpSync(from, dataDirectory, { recursive: true });
  mkdirSync(join(base, 'journal'), { mode: 0o700 });
  const { buyer, seller, binding, agreementHash } = w, { listingPin, contextScopeHash, session: { expiresAt, id: claim } } = binding, parties = { jobId, buyer, seller, listingPin };
  const s = { dataDirectory, live: { ...w.live }, kept: { bound: true, adopted: null, saves: 0, failSave: false, commitment: false }, commits: 0, part: true, swaps: 0 };
  // Stand-in for the seller agent's own record of the deal. It outlives a restart, as its files do.
  const agent = { claim: seller, listingPin, retainsPaymentWork: () => false, assertSettlementCredit() {}, continuationEvidenceOf: assert.fail,
    transportAgreementOf: () => structuredClone(w.finalized), boundAgreementHashOf: () => s.kept.bound ? agreementHash : null, retainTalkAgreement: assert.fail,
    readAdoptedSession: () => structuredClone(s.kept.adopted), retainsCommitmentWork: () => s.kept.commitment, revalidateCompletedAnswer() {},
    saveAdoptedSession(_job, values) { if (s.kept.failSave) throw new Error('disk'); s.kept.adopted = structuredClone(values); s.kept.saves += 1; return { ok: true }; },
    commit: assert.fail };
  // Stand-in for the commitment of the talk host. `s.answer` of the route shows what it gave.
  const commitTalk = async () => {
    s.commits += 1;
    const saved = s.commitResult ?? { ok: true, value: { commitment: { n: 1 }, receipt: { n: 1 }, sellerReceipt: { n: 1 } } };
    if (s.signing) await w.save({ commitmentIntent: { jobId, logicalAddress: finalityCommitmentAddress(jobId), agreementHash, createdAt: w.now(), signingStarted: true, publishAsked: false } }, s.talk);
    s.signing = false;
    return saved;
  };
  // The command right names the challenge of the session. The accepted context has another hash, and the talk is saved under it.
  const command = { jobId, generation: 1, scope: { ...parties, contextScopeHash: sha256Hex('challenge'), agreementHash }, acceptedContextHash: contextScopeHash, session: { claim, status: 'live', expiresAt } };
  const readSession = () => ({ status: 'live', claim, expiresAt, scope: parties });
  const capabilities = { readCapabilityJob: () => ({ jobId, capabilityDigest: 'c'.repeat(64), generation: 1, agreementHash, expiresAt, delegationExpiresAt: expiresAt }) };
  const signer = { claim: seller, sign: bytes => new Uint8Array(signRaw(null, bytes, keys.seller)) }, { admission } = w.live.facts;
  s.close = async () => { await s.host?.runtime.stop(); s.store?.close(); s.host = s.store = null; };
  s.open = async () => {
    await s.close();
    const store = s.store = createSellerTransportStore({ path: join(base, 'transport'), now: w.now });
    const journal = s.journal = openWireRequestJournal(join(base, 'journal'), { clock: w.now, leaseMs: 300_000 });
    const inspect = payload => inspectWireOperation(journal, payload), { effectBoundary } = testEffectBoundary();
    const wire = s.wire = createWireContext({ binding: TEST_BINDING, tp1Network: { connection: () => TEST_CONNECTION }, signer: { ...signer, readOnlyAnswerSigner: readOnlyRoleOf(signer) }, effectBoundary, store, journal,
      ready: () => true, now: w.now, agent, requireDelegation: true, signedListing: JSON.parse(binding.listingBytes), readCommitmentReceipt: assert.fail, stopped: () => false,
      reservations: createReservationCoordinator({ accounting: store.reservationAccounting, capacity: store.boundCapacity, inspectOperation: inspect }),
      completion: createOrdinaryCompletionPort({ journal, store, capacity: store.boundCapacity }) });
    const port = sellerStoreInternals(store), settled = { ...parties, contextScopeHash, admittedAt: w.start, rev: 1, state: 'settled', contextOutcome: 'success' };
    if (store.purchaseProfile(jobId) === null) port.transaction(() => {
      port.keepPurchaseProfileWithin(jobId, profile);
      port.db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, ?, 'settled', 1, ?)").run(jobId, buyer, w.start, canonicalize(settled));
    });
    s.count = table => port.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
    const placesOver = lifecycle => createTalkPlacePorts({ account: binding.account, seller, now: w.now, lifecycle, readSession, admissionRecord: () => settled,
      records: { retainsCommitmentWork: agent.retainsCommitmentWork, retainsPaymentWork: agent.retainsPaymentWork, holdsRecordedPayment: () => false, inspectWireOperation: inspect } });
    // The talk's saved facts carry the test pin version, so the talk host sees that one.
    const talkWire = { range: wire.range, now: w.now, stopped: wire.stopped, signer, binding: { profile: { ...profile, pinVersion: binding.versions.pinVersion } } };
    s.host = await openSellerNegotiation({ lease: { dataDirectory, manualApprovalSignal: new AbortController().signal }, wire: talkWire, effectBoundary, capabilityOf: () => capabilities,
      config: { relay: { origin: 'wss://relay.purchase.test', nodeKey: w.entry.nodeKey, l2psUid: w.entry.l2psUid }, settings: w.settings, maxOpenTalks: 2, maxOpenPerBuyer: 1 }, ordinary: () => null, cleanup: () => 'negotiate-failed',
      openPorts({ talk, lifecycle }) {
        const write = talk.compareAndSwap;
        s.talk = talk;
        talk.compareAndSwap = async (...args) => { const before = (await talk.load('seller', jobId)).record, result = await write(...args); if (result.status === 'written' && args[3].purchase && !before.purchase) s.swaps += 1; return result; };
        return { ...placesOver(lifecycle), current: () => ok(s.live), readPayment: () => s.live.facts.payment, readSavedRequest: () => s.live.facts, connectSocket: async () => ({ ok: false, code: 'offline' }), processJob() {},
          profileGate: { verify: () => ok({ scope: 'admit', jobId, role: 'seller', profile: w.live.local.profile }), enable: ok }, ownList: { read: () => [{ party: buyer, pin: admission.pin, addedAt: w.start }] },
          ...(!s.noDeal && { deal: { agent, readSession, lease: () => ({}) } }), resolveAgreement: resolveAgreement({ session: expiresAt, delegation: expiresAt, command: expiresAt }), ...(s.part && { commitTalk }) };
      } });
    assert.ok(s.host.runtime.start().ok);
    const delegatedCommands = { handlers: { [paths.commitments]: ({ run }) => run() }, async command({ dispatchSellerCommand, body: { requestId } }) {
      s.answer = await dispatchSellerCommand({ path: paths.commitments, requestId, body: { jobId }, jobId, request: s.envelope, command: s.command ?? command });
      throw new Error('test command stopped after dispatch'); // No command proof is made here.
    } };
    s.handler = createSellerHttpHandler(agent, { wire, delegatedCommands, talkHost: s.host });
  };
  s.request = () => {
    const payload = { version: '1', kind: 'request', method: 'POST', path: paths.commitments, bodyHash: sha256Hex(canonicalize({ jobId })), ...parties, profile, agreementHash, nonce: randomBytes(24).toString('base64url'), expiresAt: w.now() + 30_000 };
    const delegation = { version: '1', kind: 'seller-session-delegation', ...parties, profile, sessionPublicKey, notBefore: w.start, expiresAt };
    return { payload, signature: signText(keys.session, domains.request + canonicalize(payload)), delegation: { payload: delegation, signature: signText(keys.buyer, domains.delegation + canonicalize(delegation)) } };
  };
  s.send = async (envelope = s.request()) => {
    Object.assign(s, { envelope, answer: null });
    const headers = { 'content-type': 'application/json' };
    const req = Object.assign(new PassThrough(), { url: DACS_SELLER_SESSION_PATHS.commands, method: 'POST', headers, headersDistinct: distinctHeaders(headers), socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' } });
    req.end(canonicalize({ requestId: 'commitment' }));
    await s.handler(req, { writeHead() {}, end() {}, once() {}, off() {}, destroy() {} });
    assert.ok(s.answer, 'the request reached the route');
    const { error } = JSON.parse(s.answer.text);
    return error ? [s.answer.status, error] : [s.answer.status];
  };
  s.asked = () => inspectWireOperation(s.journal, { jobId, seller, path: paths.commitments }).state;
  s.row = async () => (await s.talk.load('seller', jobId)).record;
  s.pointer = { operationId: jobId, jobId, agreementHash };
  t.after(async () => { await s.close(); rmSync(base, { recursive: true, force: true }); });
  await s.open();
  return s;
}

const NOT_READY = [503, 'seller_not_ready'];

test('the first commitment request of a talk', { timeout: 600_000 }, async t => {
  const w = await closedTalk(t);
  const untouched = async (s, name) => {
    const row = await s.row();
    assert.deepEqual([row.purchase, row.commitmentRequest, row.placeReleased, s.kept.adopted, s.commits, s.asked(), s.count('kit_reservations'), s.count('peer_jobs')], [undefined, undefined, undefined, null, 0, 'none', 0, 0], name);
  };

  await t.test('a refusal before the record is ready is not kept; the same request then makes one purchase, also after a repeat and a restart', async t => {
    const s = await sellerOver(t, w, 'normal'), request = s.request();
    s.kept.bound = false;
    assert.deepEqual(await s.send(request), NOT_READY);
    await untouched(s, 'not ready');
    s.kept.bound = true;
    assert.deepEqual(await s.send(request), [200]);
    const row = await s.row();
    assert.deepEqual(row.purchase, s.pointer);
    assert.equal(row.placeReleased, true);
    assert.deepEqual([row.commitmentRequest.agreementHash, row.commitmentRequest.generation], [w.agreementHash, 1]);
    assert.deepEqual([s.kept.adopted.agreementHash, s.kept.adopted.price.amountOs, s.kept.adopted.deadline], [w.agreementHash, '10000000000', w.finalized.terms.deadline]);
    assert.deepEqual((await s.host.places.sweep()).value, { used: 0, limit: 2 });
    assert.deepEqual([s.swaps, s.kept.saves, s.commits, s.asked()], [1, 1, 1, 'completed']);
    // The wire's own rule for a completed signed request. The command store above it, a stand-in here, gives the saved answer.
    const replayed = [409, 'peer_request_replayed'];
    assert.deepEqual(await s.send(request), replayed);
    await s.open();
    assert.deepEqual(await s.send(request), replayed);
    assert.deepEqual([s.swaps, s.kept.saves, s.commits, s.asked()], [1, 1, 1, 'completed'], 'nothing runs twice');
    assert.deepEqual((await s.row()).purchase, s.pointer);
  });

  await t.test('a purchase whose save was cut off is finished after a restart with the same pointer', async t => {
    const s = await sellerOver(t, w, 'cut'), request = s.request();
    s.kept.failSave = true;
    assert.deepEqual(await s.send(request), NOT_READY);
    assert.deepEqual((await s.row()).purchase, s.pointer);
    assert.deepEqual([s.kept.adopted, s.commits, s.asked()], [null, 0, 'none']);
    s.kept.failSave = false;
    await s.open();
    assert.deepEqual(await s.send(request), [200]);
    assert.deepEqual([s.swaps, s.kept.saves, s.commits], [1, 1, 1]);
  });

  await t.test('without the commitment part the purchase waits and no refusal is kept', async t => {
    const s = await sellerOver(t, w, 'waiting'), request = s.request();
    s.part = false;
    await s.open();
    assert.deepEqual(await s.send(request), NOT_READY);
    assert.deepEqual([s.commits, s.asked(), s.count('kit_reservations'), s.kept.saves], [0, 'none', 0, 1]);
    s.part = true;
    await s.open();
    assert.deepEqual(await s.send(request), [200]);
    assert.deepEqual([s.swaps, s.kept.saves, s.commits], [1, 1, 1]);
  });

  await t.test('a missing port, another generation or session, and a Stop make no purchase', async t => {
    const s = await sellerOver(t, w, 'refused'), { acceptedContextHash, session } = { acceptedContextHash: w.binding.contextScopeHash, session: { claim: w.binding.session.id } };
    s.noDeal = true;
    await s.open();
    assert.deepEqual(await s.send(), NOT_READY);
    await untouched(s, 'no record of the deal');
    s.noDeal = false;
    await s.open();
    for (const [name, change] of [['generation', { generation: 2 }], ['session', { session: { claim: 'other' } }], ['context', { acceptedContextHash: 'f'.repeat(64) }], ['no context', { acceptedContextHash: undefined }]]) {
      s.command = { generation: 1, acceptedContextHash, session, ...change };
      assert.deepEqual(await s.send(), NOT_READY, name);
      await untouched(s, name);
    }
    s.command = undefined;
    s.live.stop = true;
    assert.deepEqual(await s.send(), NOT_READY, 'Stop read before it is saved');
    await untouched(s, 'Stop');
    await w.save({ stopped: true }, s.talk);
    assert.deepEqual(await s.send(), [409, 'not_agreed'], 'a saved Stop is final');
    await untouched(s, 'saved Stop');
  });

  // Its end needs the time past the talk's last time, so the case for that time below reads this seller again.
  const stopped = await sellerOver(t, w, 'stopped');
  await t.test('the operator\'s Stop on a closed deal without a purchase refuses the purchase and keeps the place, also after a restart', async () => {
    const { revision } = await stopped.row();
    assert.deepEqual(await requestTalkAction(stopped.dataDirectory, { kind: 'stop', jobId }), { ok: true });
    for (const name of ['running', 'restarted']) {
      assert.deepEqual(await stopped.send(), NOT_READY, name);
      await untouched(stopped, name);
      assert.deepEqual((await stopped.host.places.sweep()).value, { used: 1, limit: 2 }, name);
      const row = await stopped.row();
      assert.deepEqual([row.revision, row.terminalCause, row.stopped], [revision, undefined, false], name + ': the Stop ends nothing by itself');
      if (name === 'running') await stopped.open();
    }
  });

  await t.test('a refusal before any signature ends the attempt, one after it stays open until a later request settles it, and a repeat is read again', async t => {
    const s = await sellerOver(t, w, 'route');
    s.commitResult = { ok: false, code: 'budget' };
    assert.deepEqual(await s.send(), NOT_READY);
    assert.deepEqual([s.commits, s.asked()], [1, 'ended'], 'nothing was signed, so the attempt is over');
    Object.assign(s, { signing: true, commitResult: { ok: false, code: 'commitment' } });
    assert.deepEqual(await s.send(), [503, 'operation_uncertain']);
    assert.equal(s.asked(), 'pending');
    assert.deepEqual(await s.send(), [503, 'seller_effect_pending'], 'the open attempt keeps its time');
    w.advance(300_001);
    s.commitResult = undefined;
    assert.deepEqual(await s.send(), [200]);
    assert.deepEqual(JSON.parse(s.answer.text), { commitment: { n: 1 }, receipt: { n: 1 }, sellerReceipt: { n: 1 } });
    assert.equal(s.asked(), 'completed');
    const { commits } = s;
    assert.deepEqual(await s.send(), [200]);
    assert.equal(s.commits, commits + 1, 'the repeat reads the commitment again');
    s.commitResult = { ok: true, value: { commitment: { n: 2 }, receipt: { n: 1 }, sellerReceipt: { n: 1 } } };
    assert.deepEqual(await s.send(), [503, 'seller_source_unavailable']);
  });

  // The next two move the time past the talk's end, so they come last.
  await t.test('a closed deal nobody asked for keeps its place through B + 21 min and gives it back after it, once', async t => {
    const s = await sellerOver(t, w, 'unasked'), held = await sellerOver(t, w, 'held'), { B } = await s.row();
    held.kept.commitment = true;
    w.advance(B + 21 * MINUTE - w.now() - 5000);
    for (const each of [s, held, stopped]) assert.equal((await each.host.places.sweep()).value.used, 1, 'before the last time');
    w.advance(6000);
    assert.equal((await held.host.places.sweep()).value.used, 1, 'possible commitment work keeps the place');
    assert.equal((await held.row()).terminalCause, undefined);
    assert.equal((await s.host.places.sweep()).value.used, 0);
    const { terminalCause, revision, purchase } = await s.row();
    assert.deepEqual([terminalCause, purchase], ['late', undefined]);
    await s.open();
    assert.equal((await s.host.places.sweep()).value.used, 0);
    assert.equal((await s.row()).revision, revision, 'the end is saved once');
    assert.deepEqual(await s.send(), [409, 'not_agreed']);
    assert.deepEqual([s.swaps, s.commits, s.asked()], [0, 0, 'none']);
    assert.equal((await stopped.host.places.sweep()).value.used, 0, 'a stopped deal gives its place back at the same time');
    const end = await stopped.row();
    assert.deepEqual([end.terminalCause, end.purchase, stopped.swaps, stopped.commits, stopped.asked()], ['late', undefined, 0, 0, 'none']);
  });

  await t.test('a first request after the last time ends the deal unpaid and frees the place itself', async t => {
    const s = await sellerOver(t, w, 'late');
    assert.deepEqual(await s.send(), [409, 'not_agreed']);
    const { terminalCause, placeReleased, purchase } = await s.row();
    assert.deepEqual([terminalCause, placeReleased, purchase], ['late', true, undefined]);
    assert.deepEqual([s.swaps, s.commits, s.asked()], [0, 0, 'none']);
  });
});

test('a talk that was signed but never closed', { timeout: 600_000 }, async t => {
  const w = await closedTalk(t), used = async s => (await s.host.places.sweep()).value?.used;
  const reason = async s => (await s.host.runtime.status(jobId)).value.detail;
  const stops = { reserved: await sellerOver(t, w, 'reserved', w.stops.reserved), signed: await sellerOver(t, w, 'signed', w.stops.signed) };
  const ended = await sellerOver(t, w, 'ended', w.stops.signed), held = await sellerOver(t, w, 'held', w.stops.signed), cut = await sellerOver(t, w, 'cut', w.stops.signed);
  await w.save({ terminalCause: 'timeout' }, ended.talk);
  const all = [stops.reserved, stops.signed, ended, held, cut], { B } = await held.row(), last = new Date(B + 21 * MINUTE).toISOString();
  w.advance(B + 21 * MINUTE - w.now() - 5000);

  await t.test('before the last time its place stays taken and the seller reads why', async () => {
    for (const s of all) {
      assert.equal((await s.row()).closedAt, undefined);
      assert.equal(await used(s), 1);
      assert.equal(await reason(s), `You signed this Agreement, but the talk was not closed. Its place stays taken until ${last}, and after that until the saved records show no commitment request, no commitment and no payment.`);
    }
  });

  // Every running seller also reads its places by itself every five seconds. What holds these two is there before the time passes.
  held.kept.commitment = true;
  cut.talk.compareAndSwap = async () => { throw new Error('disk'); };
  w.advance(6000);
  for (const [name, s] of Object.entries(stops)) {
    await t.test(`stopped after the save '${name}', the place is given back once, also over a restart`, async () => {
      assert.equal(await used(s), 0);
      const { terminalCause, revision, purchase } = await s.row();
      assert.deepEqual([terminalCause, purchase], ['late', undefined]);
      await s.open();
      assert.equal(await used(s), 0);
      assert.equal((await s.row()).revision, revision, 'the end is saved once');
      assert.deepEqual(await s.send(), [409, 'not_agreed']);
      assert.deepEqual([s.swaps, s.commits, s.asked()], [0, 0, 'none']);
    });
  }

  await t.test('an ending saved earlier for another reason stays as it is and frees the place by the same proof', async () => {
    const { revision } = await ended.row();
    assert.equal(await used(ended), 0);
    const row = await ended.row();
    assert.deepEqual([row.terminalCause, row.revision], ['timeout', revision]);
  });

  await t.test('possible or unreadable commitment work keeps the place until the records show that there is none', async () => {
    for (const commitment of [true, undefined]) {
      held.kept.commitment = commitment;
      assert.equal(await used(held), 1);
      assert.equal((await held.row()).terminalCause, undefined);
      assert.equal(await reason(held), 'You signed this Agreement, but the talk was not closed. Its place stays taken until the saved records show no commitment request, no commitment and no payment.');
    }
    held.kept.commitment = false;
    assert.equal(await used(held), 0);
  });

  await t.test('a stop before the end is saved leaves the place taken; the next start gives it back', async () => {
    const { revision } = await cut.row();
    assert.equal((await cut.host.places.sweep()).ok, false);
    assert.deepEqual([(await cut.row()).terminalCause, (await cut.row()).revision], [undefined, revision]);
    await cut.open();
    assert.equal(await used(cut), 0);
    assert.equal((await cut.row()).terminalCause, 'late');
  });
});
