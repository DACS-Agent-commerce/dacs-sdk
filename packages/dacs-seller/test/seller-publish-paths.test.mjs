// The publish trace over the real seller session: a direct seller CREATE pass through the port's runCreate, read by the
// trace's authority-read classes, its stop and check wrappers, its per-phase windows and its operation-id details; each
// seller signer site classed by the trace; and the world's stop-check and approval options. Then the connection, fence and
// restart paths of a publish through the port's own anchor: a connection that changes while the pass runs, a swap before the
// one resend, a fence another operation holds, a lane from an older pin version after a restart, and a connection change at
// each point before signing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { COMPOSITION_JOURNAL, T0, preparedWrite, settlingApproval, writesOf } from './helpers/seller-node-wallet-world.mjs';
import { walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';
import { GATED_PHASES, REPLACED_CONNECTION_ID, assertCalibratedTail, assertOwnRefusal, assertReadsClassified } from './helpers/seller-publish-trace.mjs';
import { assertTransmittedOnce, authorizedControl, createOperationOf, listingWorld, publishListing } from './helpers/seller-publish-listing.mjs';
import { seedPendingCreate } from './helpers/seller-publish-seeder.mjs';

const { createAgentEffectSigner } = await import('../src/dacs/agent-effect-signer.mjs');
const { effectBoundaryBinding, jobPassContext } = await import('../src/dacs/effect-boundary.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { DEMOS_NETWORK_BINDING_VERSION } = await import('../../dacs-client/src/dacs/network-binding.mjs');
const { nativeWalletLaneKey } = await import('../../dacs-client/src/wallet/effect-history.mjs');
const { signInPass, signRetainedInPass } = await import('../src/devnet-demo/wallet-signature-pass.mjs');
const { storageWriteRpcSigner } = await import('../src/devnet-demo/storage-write-recovery.mjs');
const { SELLER_WALLET_LANE } = await import('../src/devnet-demo/artifact-anchor.mjs');

const OPERATION_ID = 'TEST-direct-create';
const JOB_ID = '01M5YKPJG0248H248H248H248H';
const SIGNER_CLASSES = Object.freeze(['agent-sign', 'rpc-sign', 'listing-sign', 'vet-sign', 'presentation-sign', 'signer-other']);
const countOf = (events, name) => events.filter((event) => event === name).length;

// One seller CREATE request prepared over the finalized session's artifact journal.
const prepareCreate = (world, session) => preparedWrite({ wallet: session, node: world.node }, { anchorJournal: session.artifactJournal });

// `prepared` sent through a direct runCreate of the world's port under `operationId`, with the trace's wrapper over an
// always-true current-authorization check. Resolves the wallet's answer.
const sendCreate = (world, prepared, operationId = OPERATION_ID) => world.port.runCreate({ operationId, lane: SELLER_WALLET_LANE, operationClass: 'job-create',
  currentAuthorization: world.trace.wrapCheck(() => true) }, () => prepared.wallet.request(prepared.request, { authorize: () => true }));

// One prepared seller CREATE sent as above. Resolves the wallet's answer and the log index before the pass.
async function directCreate(world, session) {
  const prepared = await prepareCreate(world, session);
  const since = world.trace.baseline();
  return { answer: await sendCreate(world, prepared), since };
}

// The signer-class events after `since`, each with its operation id.
const signerEventsSince = (trace, since) => {
  const details = trace.eventDetails();
  return trace.events().flatMap((event, at) => (at >= since && SIGNER_CLASSES.includes(event) ? [[event, details[at].operationId]] : []));
};

test('the publish trace counts a direct seller CREATE pass over the real session: one fence read, one refresh read per gated phase and the calibrated tail after each', async (t) => {
  const world = await walletSessionWorld(t, { trace: true });
  const { session } = await world.finalize();
  const { answer, since } = await directCreate(world, session);
  assert.equal(answer.success, true, JSON.stringify(answer));
  const { trace } = world;

  assertReadsClassified(trace, { since });
  const windows = trace.createWindows(OPERATION_ID, { since });
  assertCalibratedTail(windows, { phases: ['confirmTx', 'broadcastTx'] });
  // The direct key path checks current authorization twice more than the two transmissions.
  const signing = windows.sign;
  assert.equal(signing.filter(event => event === 'kit-read').length, 1);
  assert.deepEqual(signing.slice(signing.indexOf('kit-read') + 1),
    ['node:getBlockByNumber', 'stop', 'ca', 'ca', 'ca', 'ca', 'sign']);
  for (const phase of GATED_PHASES) assert.equal(windows[phase].at(-1), phase === 'sign' ? 'sign' : `node:${phase}`, `the ${phase} window closes at its effect`);

  const events = trace.events(), details = trace.eventDetails();
  assert.equal(details.length, events.length, 'one detail entry per event');
  const pass = events.map((event, at) => ({ event, detail: details[at], at })).filter(({ at }) => at >= since);
  const signs = pass.filter(({ event }) => event === 'sign');
  assert.deepEqual(signs.map(({ detail }) => detail), [{ operationId: OPERATION_ID }], 'one transaction signature, under the pass\'s operation id');
  const kitReads = pass.filter(({ event }) => event === 'kit-read');
  assert.deepEqual(kitReads.map(({ detail }) => detail.operationId), [null, OPERATION_ID, OPERATION_ID, OPERATION_ID],
    'the admission read runs before the client pass opens; each gated refresh read runs in it');
  assert.ok(pass.filter(({ event }) => event === 'client-read').every(({ detail }) => detail.operationId === OPERATION_ID), 'the client reads run in the pass');
  assert.deepEqual(signerEventsSince(trace, since), [], 'the pass calls no seller signer site');
});

test('the publish trace classes each seller signer site by its stack or its pass operation id, and gives an agent signature the id its caller fixes', async (t) => {
  const world = await walletSessionWorld(t, { trace: true });
  const { effectBoundary: boundary } = await world.finalize();
  const { trace, port, signer } = world;
  const bytes = Buffer.from('TEST-signer-classifier-bytes');
  const inPass = (operationId, work) => port.runCreate({ operationId, lane: SELLER_WALLET_LANE, operationClass: 'job-create', currentAuthorization: () => true }, work);
  const signValue = async () => Buffer.from(await signer.sign(bytes)).toString('base64url');
  const rpcSigner = storageWriteRpcSigner(signer, signer.claim);
  const message = 'TEST-rpc-authentication-message';
  const listingId = `listing-signature-${sha256Hex(bytes)}`, vetId = `vet-signature-${sha256Hex(bytes)}`, rpcId = 'TEST-rpc-pass';
  const cases = [
    ['agent-sign', `signature-${sha256Hex(bytes)}`, () => createAgentEffectSigner({ effectBoundary: boundary, effectSigner: signer, durable: null,
      pinVersion: effectBoundaryBinding(boundary).profile.pinVersion })(bytes, { jobId: JOB_ID })],
    ['rpc-sign', rpcId, () => inPass(rpcId, () => rpcSigner(message))],
    ['listing-sign', listingId, () => signRetainedInPass({ runCreate: port.runCreate, operationId: listingId, lane: SELLER_WALLET_LANE, operationClass: 'job-create',
      currentAuthorization: () => true }, signValue)],
    ['vet-sign', vetId, () => signInPass({ runCreate: port.runCreate, operationId: vetId, lane: SELLER_WALLET_LANE, operationClass: 'job-create',
      currentAuthorization: () => true }, (signed) => signer.sign(signed), bytes)],
    ['presentation-sign', 'presentation-TEST-reservation', () => signRetainedInPass({ runCreate: port.runCreate, operationId: 'presentation-TEST-reservation',
      lane: SELLER_WALLET_LANE, operationClass: 'job-create', currentAuthorization: () => true }, signValue)],
    ['signer-other', null, () => signer.sign(bytes)],
  ];
  for (const [name, operationId, call] of cases) {
    const since = trace.baseline();
    await call();
    assert.deepEqual(signerEventsSince(trace, since), [[name, operationId]], `${name}: one signer event of its class with its operation id`);
  }
  const agentEntry = trace.eventDetails()[trace.events().indexOf('agent-sign')];
  assert.notEqual(agentEntry.operationId, null, 'an agent signature runs under no client pass but still carries its operation id');
  assert.equal(new Set(cases.map(([name]) => name)).size, SIGNER_CLASSES.length, 'every class is distinct');

  // A storage-write RPC signature made inside a pass whose operation id names a Listing signature is still an RPC signature.
  const since = trace.baseline();
  await inPass(`listing-signature-${sha256Hex(Buffer.from(message))}`, () => rpcSigner(message));
  assert.deepEqual(signerEventsSince(trace, since).map(([name]) => name), ['rpc-sign'], 'the signing site comes before the operation id');
});

test('the world keeps the exact synchronous stop check it uses, hands it to finalize, and logs each call the pass makes once', async (t) => {
  let calls = 0;
  const stopped = () => { calls += 1; return false; };
  const world = await walletSessionWorld(t, { trace: true, stopped });
  assert.equal(world.stopped, stopped, 'the world keeps the function it was given');
  assert.equal(world.stopped(), false, 'it answers synchronously');
  const { session } = await world.finalize();
  const stopEvents = () => countOf(world.trace.events(), 'stop');
  const callsBefore = calls, stopsBefore = stopEvents();
  const { answer: created } = await directCreate(world, session);
  assert.equal(created.success, true, JSON.stringify(created));
  assert.ok(calls - callsBefore > 0, 'the gate and the kit asked the world\'s stop check');
  assert.equal(calls - callsBefore, stopEvents() - stopsBefore, 'every call reached the stored function through the trace, once');

  // The request is prepared first, because preparing it asks the wallet for a message signature, which a stop refuses too.
  let stopping = false;
  const stoppedWorld = await walletSessionWorld(t, { trace: true, stopped: () => stopping });
  const { session: stoppedSession } = await stoppedWorld.finalize();
  const prepared = await prepareCreate(stoppedWorld, stoppedSession);
  stopping = true;
  const since = stoppedWorld.trace.baseline();
  await assert.rejects(sendCreate(stoppedWorld, prepared), { code: 'seller_stopped' }, 'a world stopped for the whole pass refuses it');
  assert.equal(countOf(stoppedWorld.trace.events().slice(since), 'sign'), 0, 'nothing was signed');

  const plain = await walletSessionWorld(t);
  assert.equal(typeof plain.stopped, 'function');
  assert.equal(plain.stopped(), false);
});

test('a top-level approve option is the double the real seller CREATE asks and settles through, and the trace logs each call once', async (t) => {
  const approve = settlingApproval();
  const world = await walletSessionWorld(t, { trace: true, approve });
  const { session } = await world.finalize();
  const { answer, since } = await directCreate(world, session);
  assert.equal(answer.success, true, JSON.stringify(answer));
  const { trace } = world, windows = trace.createWindows(OPERATION_ID, { since });
  assert.deepEqual(['sign', 'confirmTx', 'broadcastTx'].map((phase) => countOf(windows[phase], phase === 'sign' ? 'sign' : `node:${phase}`)), [1, 1, 1]);
  assert.ok(approve.accepted.length > 0 && approve.settled.length > 0, 'the given double was asked and settled');
  assert.equal(writesOf(approve).length, 1, 'one settled transaction write');
  const events = trace.events();
  assert.equal(countOf(events, 'approve'), approve.accepted.length, 'each approval was logged once');
  assert.equal(countOf(events, 'settle'), approve.settled.length, 'each settlement was logged once');
  assert.ok(events.indexOf('approve') < events.indexOf('sign'), 'the approval came before the signature');
});

// Event-loop turns that let a publish run every promise step left before it waits on a fence; no timer runs meanwhile.
const SETTLE_TURNS = 20;
// The events a CREATE pass makes: its reads, stop and check calls, approvals, signatures and execute stages.
const PASS_EVENTS = new Set(['kit-read', 'client-read', 'qualify-read', 'stop', 'ca', 'approve', 'settle', 'sign', 'rpc-sign', 'node:confirmTx', 'node:broadcastTx']);
const kitReadsSince = (trace, since) => countOf(trace.events().slice(since), 'kit-read');
const turns = async (count) => { for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve)); };

// Resolves once `trace` has logged a kit read after `since`, letting the event loop turn meanwhile.
async function kitReadLogged(trace, since) {
  while (kitReadsSince(trace, since) === 0) await turns(1);
}

// The anchor's retained intent of `listing`'s address in `session`'s artifact journal.
async function intentOf(session, listing) {
  const rows = [...await session.artifactJournal.entries()].map(([, row]) => row);
  return rows.find((row) => row?.input?.logicalAddress === listing.logicalAddress);
}

// The cause the client's effect history recorded for its last held, withheld or unknown record in `session`'s transport journal.
async function historyCause(session) {
  const rows = [...await session.transport.journal.entries()].map(([, row]) => row);
  return rows.findLast((row) => /-(held|withheld|unknown)$/.test(row?.state ?? ''))?.cause?.code ?? null;
}

// The settled outcome of `promise`: its answer, or the error it rejected with.
const outcomeOf = (promise) => promise.then((answer) => answer, (error) => error);

test('a reconnect that does not take the fence while a seller lane\'s signer is awaited leaves signed-held; a fenced replacement waits', async (t) => {
  const control = await authorizedControl(t);
  assert.equal(control.answer.status, 'present', JSON.stringify(control.answer));

  // Unfenced: the connection changes while the CREATE signature is still awaited. The confirmation's own refresh then refuses
  // at the binding check, before its kit read, inside the confirm stage: the wallet reports a confirmation that never reached
  // the node, and the client history keeps the signed bytes with an unfinished confirm stage, so they are only read back.
  const unfenced = await listingWorld(t);
  const since = unfenced.world.trace.baseline();
  unfenced.world.trace.when('sign', () => unfenced.world.trace.switchConnection());
  const outcome = await outcomeOf(publishListing(unfenced.world, unfenced.listing, () => true));
  assertOwnRefusal(outcome, 'upstream_unavailable', { trace: unfenced.world.trace, since, allow: { sign: 1 } });
  const windows = unfenced.world.trace.createWindows(createOperationOf(unfenced.world.trace, since), { since });
  assert.deepEqual([windows.S, windows.sign, windows.confirmTx].map((window) => countOf(window, 'kit-read')), [1, 1, 0], 'S = 1, F(sign) = 1, F(confirmTx) = 0');
  assert.equal(windows.confirmTx.filter((event) => PASS_EVENTS.has(event)).at(-1), 'stop', 'the confirmation ended at its refresh, after the stop check and before the read');
  const states = [...await unfenced.session.transport.journal.entries()].map(([, row]) => row?.state).filter(Boolean);
  assert.deepEqual(states, ['signed', 'confirm-started', 'confirm-unknown'], 'the signed bytes are kept and never confirmed or released');

  // Fenced: a replacement started while the pass waits on its sign read runs only after the pass and its approval settled.
  const fenced = await listingWorld(t, { approve: settlingApproval() });
  const { trace } = fenced.world;
  const before = trace.baseline();
  const hold = trace.holdKitRead('sign');
  const publishing = publishListing(fenced.world, fenced.listing, () => true);
  await hold.reached;
  const replacing = trace.asTest(() => fenced.effectBoundary.replaceConnection(() => { trace.mark('replaced'); }));
  hold.release();
  const [answer] = await Promise.all([publishing, replacing]);
  assert.equal(answer.status, 'present', JSON.stringify(answer));
  const events = trace.events().slice(before), marker = events.indexOf('mark:replaced');
  assert.equal(countOf(events, 'settle'), 1, 'the approval settled once');
  assert.ok(marker > events.lastIndexOf('node:broadcastTx') && marker > events.lastIndexOf('settle'), `the replacement ran after the pass and its settlement: ${events}`);
  // The anchor's readback after runCreate asks the host's stop check before it decides on a resend; that is not a pass event.
  assert.deepEqual(events.slice(marker + 1).filter((event) => PASS_EVENTS.has(event) && event !== 'stop'), [], 'no pass event follows the replacement');
});

test('a connection swap between transmit and recovery leaves seller recovery readback-only while swapped', async (t) => {
  const { world, session, listing } = await listingWorld(t);
  const { hash } = await seedPendingCreate(world, listing);
  const since = world.trace.baseline();
  world.trace.switchConnection();
  for (const attempt of [1, 2]) {
    let asked = 0;
    const outcome = await outcomeOf(publishListing(world, listing, () => true, { authorize: () => { asked += 1; return true; } }));
    assertOwnRefusal(outcome, 'tp1_local_binding_changed', { trace: world.trace, since });
    assert.equal(asked, 1, `publish ${attempt}: the recovery preflight passed and the resend check was asked once`);
    assert.equal(await session.artifactJournal.get(`demo/recovery/${hash}`), undefined, `publish ${attempt}: no recovery row`);
    assert.equal((await session.transport.journal.get(`devnet/native-transfer/${hash}`)).storageWriteTries.count, 0, `publish ${attempt}: no try is counted`);
  }
  assert.equal(kitReadsSince(world.trace, since), 0, 'S = 0: the pre-check refused before its read');
});

test('a fence held by another seller operation for 10 s refuses tp1_fence_timeout with its cause and zero effects', async (t) => {
  const { world, session, effectBoundary, listing } = await listingWorld(t);
  const { trace } = world;
  let release, entered;
  const held = new Promise((resolve) => { release = resolve; }), holding = new Promise((resolve) => { entered = resolve; });
  const other = { operationId: 'TEST-other-operation', lane: 'TEST-other-lane', kind: 'seller-create', paidWrite: false, debitOs: null, approvalRef: null, k1Rev: null,
    pinVersion: effectBoundaryBinding(effectBoundary).profile.pinVersion };
  const holder = trace.asTest(() => effectBoundary.withFence(other, async () => { entered(); await held; }, { context: jobPassContext('job-create', () => true) }));
  t.after(() => release());
  await holding;
  const since = trace.baseline();
  // The clock is mocked once the anchor's own reads and the approval are done: on the check asked right before runCreate starts.
  let asked = 0;
  const authorize = () => { asked += 1; if (asked === 2) t.mock.timers.enable({ apis: ['setTimeout'] }); return true; };
  const publishing = outcomeOf(publishListing(world, listing, () => true, { authorize }));
  await kitReadLogged(trace, since);
  await turns(SETTLE_TURNS);
  t.mock.timers.tick(10_000);
  const outcome = await publishing;
  t.mock.timers.reset();
  release();
  await holder;
  assertOwnRefusal(outcome, 'tp1_fence_timeout', { trace, since });
  assert.equal(outcome.cause?.name, 'TimeoutError', 'the refusal keeps its timeout cause');
  const events = trace.events().slice(since);
  assert.deepEqual({ kitReads: countOf(events, 'kit-read'), approvals: countOf(events, 'approve') }, { kitReads: 1, approvals: 1 }, 'S = 1, F(sign) = 0 and the approval, which runs before the pass, was asked once');
  assert.equal(countOf(events, 'sign'), 0, 'nothing was signed');
  assert.equal((await intentOf(session, listing))?.stage, 'intent', 'the intent stays askable');
});

test('a seller lane stamped with the revision-1 pin version after restart is readback-only', async (t) => {
  const { world, session, listing } = await listingWorld(t);
  const { hash } = await seedPendingCreate(world, listing);
  const { transport } = session, laneKey = nativeWalletLaneKey(transport.pins, session.address), oldPort = world.port;
  await world.stages.close();
  const journal = openDurableWalletJournal({ path: join(world.directory, COMPOSITION_JOURNAL), mode: 'open' });
  try {
    for (const key of [laneKey, `devnet/native-transfer/${hash}`]) {
      const row = await journal.get(key);
      assert.equal(row?.hash, hash, `${key} is the seeded CREATE's row`);
      await journal.put(key, { ...row, networkBinding: olderPinBinding(row.networkBinding) });
    }
  } finally { journal.close(); }

  await world.restart();
  await assert.rejects(oldPort.artifactAnchor.read({}), { code: 'wallet_session_closed' }, 'the old port is closed');
  assert.equal(world.lock.held(), true, 'the one new lock is held');
  const since = world.trace.baseline();
  const other = { logicalAddress: 'dacs1:listing:fixture-report-b:1', artifact: fixtureListing(world.signer, { now: T0, listingId: 'fixture-report-b' }), artifactKind: 'Listing' };
  const published = await outcomeOf(publishListing(world, other, () => true));
  assertOwnRefusal(published, 'binding_mismatch', { trace: world.trace, since });
  let asked = 0;
  const read = await outcomeOf(world.port.artifactAnchor.read(listing, { resend: true, authorizeResend: () => { asked += 1; return true; } }));
  assertOwnRefusal(read, 'binding_mismatch', { trace: world.trace, since });
  assert.equal(asked, 0, 'the resend check was never asked');
  assert.ok(![published, read].some((outcome) => outcome.code === 'pin_version_retired'), 'the refusal is the binder\'s, not the transport\'s retired pin');
  assert.equal(kitReadsSince(world.trace, since), 0, 'no CREATE or recovery pass started');
});

// The saved network binding `binding` restamped with a revision-1 pin version and the binding id the binder derives for it.
function olderPinBinding(binding) {
  const restamped = { ...binding, pinVersion: 'TEST-revision-1-pin' };
  const id = createHash('sha256').update(JSON.stringify([DEMOS_NETWORK_BINDING_VERSION,
    ...['network', 'chainIdentity', 'pinVersion', 'endpoint', 'transportAuthority'].map((key) => restamped[key])])).digest('hex');
  return { ...restamped, bindingId: id };
}

// Changes the connection while `publishing` waits for `fence`, which the test holds, then calls `free`: the holder logs
// `fence-freed` and lets the fence go. `askNext(granted)` asks for the same fence and calls `granted` once it has it. A fence is
// granted in request order, so the publish makes its next stop check after `fence-freed` and before `next-granted` only if it
// was already waiting when the connection changed. A publish that ended before it waited fails that order too. Resolves its outcome.
async function switchWhileWaiting(trace, publishing, { fence, askNext, free }) {
  let ended = false;
  publishing.then(() => { ended = true; });
  while (!ended && trace.fenceReached() !== fence) await turns(1);
  const switched = trace.baseline();
  trace.switchConnection();
  const asked = askNext(() => trace.mark('next-granted'));
  free();
  const [outcome] = await Promise.all([publishing, asked]);
  const events = trace.events().slice(switched);
  const [freed, resumed, next] = ['mark:fence-freed', 'stop', 'mark:next-granted'].map((event) => events.indexOf(event));
  assert.ok(freed >= 0 && freed < resumed && resumed < next, `the publish was waiting for the ${fence} when the connection changed: ${events.join(' ')}`);
  return outcome;
}

// Each case of the connection change before signing, in a fresh world: `arrange(world)` starts the publish with the change set
// up and resolves its outcome; `reads` is the kit reads it makes (S, then F(sign)); `stage` is the anchor's intent afterwards:
// `unsigned` when the wallet answered that it signed nothing, `intent` when the pass refused before the wallet was asked.
// Either one is asked again from a fresh nonce.
const CONNECTION_CASES = Object.freeze([
  { name: 'kit fence', reads: 1, stage: 'unsigned', async arrange({ world, effectBoundary, listing }) {
    let release, entered;
    const held = new Promise((resolve) => { release = resolve; }), holding = new Promise((resolve) => { entered = resolve; });
    const other = { operationId: 'TEST-fence-holder', lane: 'TEST-other-lane', kind: 'seller-create', paidWrite: false, debitOs: null, approvalRef: null, k1Rev: null,
      pinVersion: effectBoundaryBinding(effectBoundary).profile.pinVersion };
    const holder = world.trace.asTest(() => effectBoundary.withFence(other, async () => { entered(); await held; world.trace.mark('fence-freed'); },
      { context: jobPassContext('job-create', () => true) }));
    await holding;
    // The connection changes while the publish waits for the kit fence, after its pre-check read.
    const outcome = await switchWhileWaiting(world.trace, outcomeOf(publishListing(world, listing, () => true)),
      { fence: 'kit fence', askNext: (granted) => effectBoundary.replaceConnection(granted), free: release });
    await holder;
    return outcome;
  } },
  { name: 'session fence', reads: 1, stage: 'unsigned', async arrange({ world, session, listing }) {
    // The approval runs before the pass, so the caller's check is asked twice: the fence is taken on the second ask, right before runCreate.
    let release, asked = 0;
    const held = new Promise((resolve) => { release = resolve; });
    const holdFence = async () => { const lease = await session.acquireConnectionFence(); held.then(() => { world.trace.mark('fence-freed'); lease.release(); }); };
    const authorize = async () => { asked += 1; if (asked === 2) await holdFence(); return true; };
    // The connection changes while the publish, which already owns the kit fence, waits for the session's.
    return switchWhileWaiting(world.trace, outcomeOf(publishListing(world, listing, () => true, { authorize })),
      { fence: 'session fence', askNext: (granted) => session.acquireConnectionFence().then((next) => { granted(); next.release(); }), free: release });
  } },
  { name: 'final authority read', reads: 2, stage: 'unsigned', async arrange({ world, listing }) {
    const hold = world.trace.holdKitRead('sign');
    const publishing = outcomeOf(publishListing(world, listing, () => true));
    await hold.reached;
    world.trace.switchConnection();
    hold.release();
    return publishing;
  } },
  // The approval runs before the pass, so the connection changes on the second ask of the caller's check, after the approval.
  { name: 'admission after intent persistence', reads: 0, stage: 'intent', arrange({ world, listing }) {
    let asked = 0;
    return outcomeOf(publishListing(world, listing, () => true, { authorize: () => { asked += 1; if (asked === 2) world.trace.switchConnection(); return true; } }));
  } },
]);

test('the connection changing at fence acquisition, the final authority read and intent persistence signs nothing where signing had not begun', async (t) => {
  const control = await authorizedControl(t);
  assert.equal(control.answer.status, 'present', JSON.stringify(control.answer));
  let last = null;
  for (const connectionCase of CONNECTION_CASES) {
    const opened = await listingWorld(t);
    const original = opened.world.stages.local().connectionId;
    const since = opened.world.trace.baseline();
    const outcome = await connectionCase.arrange(opened);
    assertOwnRefusal(outcome, 'tp1_local_binding_changed', { trace: opened.world.trace, since, historyCause: await historyCause(opened.session) });
    assert.equal(kitReadsSince(opened.world.trace, since), connectionCase.reads, `${connectionCase.name}: the kit reads before the refusal`);
    assert.equal((await intentOf(opened.session, opened.listing))?.stage, connectionCase.stage, `${connectionCase.name}: the intent stays askable`);
    last = { ...opened, original, since };
  }
  const lastEvents = last.world.trace.events().slice(last.since);
  assert.equal(countOf(lastEvents, 'approve'), 1, 'admission after intent persistence: the approval, which runs before the pass, was asked once');
  assert.equal(countOf(lastEvents, 'sign'), 0, 'admission after intent persistence: nothing was signed');

  // The proven-unsigned retry, after the last case: the connection switches back and the same input is asked again once.
  const { world, listing, original } = last;
  world.trace.restoreConnection();
  assert.equal(world.stages.local().connectionId, original, 'the stages read the original connection again');
  assert.notEqual(world.stages.local().connectionId, REPLACED_CONNECTION_ID);
  const since = world.trace.baseline();
  const answer = await publishListing(world, listing, () => true);
  assert.equal(answer.status, 'present', JSON.stringify(answer));
  assertTransmittedOnce(world, since);
  assertCalibratedTail(world.trace.createWindows(createOperationOf(world.trace, since), { since }), { approvalHold: true });
  assert.equal(countOf(world.trace.events().slice(since), 'approve') > 0, true, 'the retry asked approval again');
});
