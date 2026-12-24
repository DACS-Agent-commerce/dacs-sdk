// What the through-publish rows stand on: the seller session host world starts the production host over the registered
// wallet-session port with explicit receipt fee ceilings, and makes no CREATE, signature, broadcast or payment read doing so.
// Over the real session, a publish passes the qualification preflight, the signing-check gate and the nonce-lane gate and
// reaches the job's own check before its pass opens, and the anchor's one resend reaches its caller's check after the recovery preflight.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ENDPOINT, T0, api, inWalletPass, preparedWrite, replayNode } from './helpers/seller-node-wallet-world.mjs';
import { RECORDED_REVIEWED_BUILD, shippedEvidenceReader } from './helpers/shipped-build-evidence.mjs';
import { assertOwnRefusal, createPublishTrace } from './helpers/seller-publish-trace.mjs';
import { seedPendingCreate } from './helpers/seller-publish-seeder.mjs';
import { createSellerSessionHostWorld } from './helpers/seller-session-host-world.mjs';
import { walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';

const { isSellerWalletSession } = await import('../src/devnet-demo/seller-wallet-session.mjs');
const { nativeWalletLaneKey } = await import('../../dacs-client/src/wallet/effect-history.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const LISTING_ADDRESS = 'dacs1:listing:fixture-report:1';
const EVIDENCE_KEYS = Object.freeze(['artifactSha256', 'chainIdentity', 'commit', 'dirty', 'endpoint', 'observedAt', 'qualifiedOperations', 'reportedVersion']);
const countOf = (events, name) => events.filter((event) => event === name).length;
const probeCheck = () => { throw Object.assign(new Error('TEST-entry-probe'), { code: 'TEST-entry-probe' }); };

// A finalized traced world over the real session and its Listing input, signed by the world's seller key at T0.
async function entryWorld(t) {
  const world = await walletSessionWorld(t, { trace: true });
  const { session } = await world.finalize();
  return { world, session, listing: { logicalAddress: LISTING_ADDRESS, artifact: fixtureListing(world.signer, { now: T0 }), artifactKind: 'Listing' } };
}

// The entry probe: a publish whose job check refuses. The base wallet asks its approval ahead, then the anchor asks the job's
// check before it opens the pass and refuses under the check's own code, with no pass opened and nothing signed or sent.
async function entryProbe(world, listing) {
  const since = world.trace.baseline();
  const outcome = await world.port.artifactAnchor.publish({ ...listing, authorizeSigning: () => true, operationClass: 'job-create',
    currentAuthorization: world.trace.wrapCheck(probeCheck) }).then((answer) => answer, (error) => error);
  assert.ok(outcome instanceof Error, `the publish is refused: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.code, 'TEST-entry-probe', outcome.message);
  assertOwnRefusal(outcome, 'TEST-entry-probe', { trace: world.trace, since });
  const events = world.trace.events(), details = world.trace.eventDetails();
  const kitReads = events.flatMap((event, at) => (at >= since && event === 'kit-read' ? [details[at].operationId] : []));
  assert.deepEqual(kitReads, [], `the refused write opens no pass, so the pass's admission and refresh reads never run: ${kitReads}`);
  assert.ok(countOf(events.slice(since), 'approve') > 0, 'the base wallet asked its approval ahead of the pass');
  assert.equal(world.executeStages(), 0, 'nothing was executed');
}

// The node events that would show an effect: a transaction signature, an execute stage or a payment read.
const isEffectEvent = (event) => event === 'sign' || event === 'node:confirmTx' || event === 'node:broadcastTx' || event.startsWith('pay:');

test('the seller session host world starts with explicit receipt fee ceilings and the host refuses a world that omits them', async (t) => {
  const readDeploymentEvidence = shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } });
  const world = await createSellerSessionHostWorld(t, { readDeploymentEvidence });
  assert.deepEqual(Object.keys(world).sort(), ['addReply', 'authorityCalibration', 'close', 'contestSettlement', 'driver', 'holdAuthority', 'job', 'listing', 'node', 'payShared', 'port', 'renewBuyer',
    'replaceJobOwner', 'replaceK1Revision', 'replaceSignedJobRevision', 'reservationCount', 'secondJob', 'settlementRow', 'signer', 'startAnother', 'stopHost', 'trace', 'url', 'withdrawBuyer']);
  assert.equal(isSellerWalletSession(world.port), true, 'the host was given the registered production port');
  const events = world.trace.events();
  // The host's start signs with the seller key outside any pass and site (signer-other); no other signer class runs.
  assert.ok(events.length > 0 && events.every((event) => event.startsWith('node:') || event === 'signer-other'),
    `the host start only read the watched replay node and signed outside any signer site: ${events}`);
  assert.deepEqual(events.filter(isEffectEvent), [], 'no signature, execute stage or payment read');
  assert.deepEqual({ confirms: world.node.confirms.length, broadcasts: world.node.broadcasts.length }, { confirms: 0, broadcasts: 0 });

  const node = replayNode(), trace = createPublishTrace();
  await t.test('a host world given no receipt fee ceilings is refused by the host and cleaned up', async (refused) => {
    await assert.rejects(createSellerSessionHostWorld(refused, { node, readDeploymentEvidence, trace, receiptFeeCeilings: null }),
      { name: 'TypeError', message: 'the seller host requires receiptFeeCeilings' });
  });
  assert.equal(node.calls.length, 0, 'the host refused before any node read');
  await node.fetch(ENDPOINT, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getAddressNonce', data: {} }] }) });
  assert.deepEqual(trace.events(), [], 'the world\'s cleanup ran to its end and released the node');
});

test('over the real session a qualified publish passes the node gate and a resend that is due reaches its own check', async (t) => {
  const { world, listing } = await entryWorld(t);
  const evidence = await world.options.readDeploymentEvidence({});
  assert.deepEqual(Object.keys(evidence).sort(), EVIDENCE_KEYS, 'the shipped build evidence has the eight keys');
  assert.equal(evidence.reportedVersion, RECORDED_REVIEWED_BUILD.reportedVersion);
  const info = await (await world.node.fetch(ENDPOINT, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }) })).json();
  assert.equal(info.response.nodeVersion.version, RECORDED_REVIEWED_BUILD.reportedVersion, 'the node reports the reviewed build');
  // The probe reaches its pass, so the publish preflight's qualification passed.
  await entryProbe(world, listing);

  const pending = await entryWorld(t);
  const { hash } = await seedPendingCreate(pending.world, pending.listing);
  const since = pending.world.trace.baseline();
  let asked = 0;
  const authorizeResend = () => { asked += 1; return 'TEST-entry'; };
  await pending.world.port.artifactAnchor.read(pending.listing, { resend: true, authorizeResend });
  assert.equal(asked, 1, 'the recovery preflight passed and the resend check was asked once');
  assert.equal(await pending.session.artifactJournal.get(`demo/recovery/${hash}`), undefined, 'no recovery row');
  assertNoEffects(pending.world, since);
});

// No effect after `since`: no transaction or RPC-authentication signature and no execute stage.
function assertNoEffects(world, since) {
  const events = world.trace.events().slice(since);
  assert.deepEqual(['sign', 'rpc-sign', 'node:confirmTx', 'node:broadcastTx'].map((name) => countOf(events, name)), [0, 0, 0, 0], events.join(' '));
}

test('over the real session the composed seller wallet guards signing: a walletFactory view says guardsSigning is true, a CREATE whose authorize answers anything but true is refused not-authorized with nothing signed or sent, and a publish with authorizeSigning passes the signing-check gate', async (t) => {
  const { world, session, listing } = await entryWorld(t);
  const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
  assert.equal(wallet.guardsSigning, true);
  const prepared = await preparedWrite({ wallet: session, node: world.node }, { anchorJournal: session.artifactJournal });
  const since = world.trace.baseline();
  const answer = await inWalletPass({ owner: session, wallet: session }, () => prepared.wallet.request(prepared.request, { authorize: () => 'TEST-withdrawn' }),
    { context: api.passContext({ operationClass: 'job-create', currentAuthorization: () => true }) });
  assert.equal(answer?.error?.code, 'not-authorized', JSON.stringify(answer));
  assertNoEffects(world, since);
  await entryProbe(world, listing);
});

test('over the real session the held transport offers withWalletNonceLock on the seller\'s native lane: while it is held, the lane row is the wallet\'s native lane key, a second holder refuses journal-busy with its work never run, and a publish passes the nonce-lane gate', async (t) => {
  const { world, session, listing } = await entryWorld(t);
  const { transport } = session;
  assert.equal(typeof transport.withWalletNonceLock, 'function');
  const lane = { owner: session.address, network: transport.pins.network, chainIdentity: transport.pins.chainIdentity };
  let entered, release, secondRuns = 0;
  const inside = new Promise((resolve) => { entered = resolve; }), held = new Promise((resolve) => { release = resolve; });
  const first = transport.withWalletNonceLock(lane, async () => { entered(); await held; });
  await inside;
  assert.deepEqual(transport.journal.inspectLocks().map(({ key }) => key), [nativeWalletLaneKey(transport.pins, session.address)], 'the lock row is the native lane key');
  await assert.rejects(transport.withWalletNonceLock(lane, () => { secondRuns += 1; }), { code: 'journal-busy' });
  assert.equal(secondRuns, 0, 'the second holder\'s work never ran');
  release();
  await first;
  assert.deepEqual(transport.journal.inspectLocks(), [], 'no lock row is left');
  await entryProbe(world, listing);
});
