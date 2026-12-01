// The publish trace over the real seller session: a direct seller CREATE pass through the port's runCreate, read by the
// trace's authority-read classes, its stop and check wrappers, its per-phase windows and its operation-id details; each
// seller signer site classed by the trace; and the world's stop-check and approval options.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { preparedWrite, settlingApproval, writesOf } from './helpers/seller-node-wallet-world.mjs';
import { walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';
import { GATED_PHASES, assertCalibratedTail, assertReadsClassified } from './helpers/seller-publish-trace.mjs';

const { createAgentEffectSigner } = await import('../src/dacs/agent-effect-signer.mjs');
const { effectBoundaryBinding } = await import('../src/dacs/effect-boundary.mjs');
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
  assertCalibratedTail(windows);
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
