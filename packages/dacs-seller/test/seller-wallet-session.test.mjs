// The seller's production wallet-session port: stage one binds the host through the client's connection reader, finalize
// checks the host's boundary and binding before the key is loaded, builds the seller Node wallet under the state lock, zero-fills
// the key bytes on every outcome, and binds the one artifact anchor handle the operator gives the host.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { SELLER_FULFILMENT_VET_MODES } from '@kynesyslabs/dacs';
import { agreementRequest } from '../../dacs-client/test/helpers/tp1-node-fixture.mjs';
import { showDrop } from './helpers/dropped-create.mjs';
import { shippedBuildEvidence } from './helpers/shipped-build-evidence.mjs';
import { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL, ENDPOINT, T0, api, evidenceInput, finalization, jsonResponse, keyRecordBytes, ok, privateDataDirectory, replayNode, replyTo,
  sellerPublications, setPurchaseAdmission, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { PASS_WINDOW_MS, allZero, createSellerWalletSession, inSessionPass, jobCreate, passOver, portOptions, walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';
import { heldOperator, manualSellerApproval, PAYMENT_EVIDENCE_JOURNAL } from './helpers/payment-evidence-test-journals.mjs';

const guard = await import('../src/kit-operation-guard.mjs');
const { createEffectBoundary, effectBoundaryBinding } = await import('../src/dacs/effect-boundary.mjs');
const { createEffectHistory } = await import('../src/dacs/effect-history.mjs');
const { createOperationSuspensions, suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { isBoundedCallTimeout } = await import('../src/dacs/bounded-call.mjs');
const { acquireSellerStateLock } = await import('../src/devnet-demo/seller-state-lock.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { contextHostFixture } = await import('./helpers/host-context-client.mjs');
const { anchorOptions, importSpiedWalletSession } = await import('./helpers/artifact-anchor-spy.mjs');
const { isSellerCreatePass } = await import('../src/devnet-demo/create-pass.mjs');
const { HOST_CLOSED: HOST_CLOSED_REASON, createHostEffectGate: createGate } = await import('../src/host-effect-gate.mjs');
const { createHostOwnership } = await import('../src/dacs/host-ownership.mjs');
const { createOwnedWork } = await import('../src/host-owned-work.mjs');
const { createHostPhases } = await import('../src/host-phases.mjs');
const CRASH_CHILD = new URL('./helpers/seller-wallet-session-crash-child.mjs', import.meta.url);
const { default: Database } = await import('better-sqlite3');

const PORT_MEMBERS = ['authority', 'connectionAuthority', 'sessionAdmission', 'readCommitmentReceipt', 'observePayment', 'artifactAnchor', 'runCreate', 'finalize', 'close'];
const SESSION_MEMBERS = ['effectPass', 'runInEffectPass', 'walletFactory', 'transport', 'acquireConnectionFence', 'address', 'observer', 'artifactJournal',
  'journalRoom', 'paymentEvidence', 'nativePaymentEvidence', 'endApprovalWaits', 'readBalance', 'close'];
const ANCHOR_METHODS = ['publish', 'read', 'readRetained', 'retainedSignedCreate', 'hasIntent', 'verifyReceipt'];
const AUTHORITY_DEADLINE_MS = 10_000;
const JOB_ID = '01M5YKPJG0248H248H248H248H';
const OTHER_CHAIN = 'd'.repeat(64);
// Plain http carries no authentication, so a signing session refuses it.
const PLAIN_ENDPOINT = 'http://rpc.example.invalid/';
const SECOND_MNEMONIC = entropyToMnemonic(new Uint8Array(32).fill(4), wordlist);
const BOUNDARY_CLOCK = Object.freeze({ now: () => 0, after: () => () => {} });
// The only node reads the stage-one capability sends: the binding check's.
const AUTHORITY_READS = Object.freeze(['getBlockByNumber', 'getNetworkInfo']);

const refusalOf = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);
// The node answers each block read as another chain's node.
const otherChain = (row) => (row.body?.params[0].message === 'getBlockByNumber'
  ? jsonResponse(ok({ number: row.body.params[0].data.blockNumber, status: 'confirmed', hash: OTHER_CHAIN, content: { previousHash: OTHER_CHAIN } })) : undefined);
const flush = async () => { for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve)); };
const staticsOf = ({ source, authority, writer, vetMode }) => ({ source, authority, writer, vetMode });
// The error code of a failed wallet answer envelope, or null for any other answer.
const refusalCode = (answer) => (answer?.success === false ? answer.error?.code : null);

// A kit effect boundary over `binding`, with its history in `directory`.
const boundaryOver = (binding, directory) => createEffectBoundary({ assertLocalEffectAdmission: () => {}, stopped: () => false, binding, currentLocal: () => binding.local, feeCeilingOs: finalization.feeCeilingOs,
  history: createEffectHistory({ dataDirectory: directory }), clock: BOUNDARY_CLOCK, suspensions: createOperationSuspensions({ dataDirectory: directory, now: Date.now }) });

// The input the host's stages give the port's finalize, for `world`, with `changes`.
const finalizeInput = (world, changes = {}) => ({ binding: world.stages.binding, stopped: () => false, assertLocalEffectAdmission: () => {}, feeCeilingOs: finalization.feeCeilingOs, stateLock: world.lock,
  dataDirectory: world.directory, ...changes });

// A fresh port over `directory` finalizes once the first world's lock is released: the journals a refused finalize opened were closed.
async function reopens(t, world, overrides = {}) {
  world.lock.release();
  const journalMode = world.issuanceJournals().length > 0 ? 'open' : 'create';
  const fresh = await walletSessionWorld(t, { directory: world.directory, options: { journalMode, ...overrides } });
  const { session } = await fresh.finalize();
  assert.equal(typeof session.close, 'function', `a fresh port finalizes in ${journalMode} mode`);
  return journalMode;
}

test('the production wallet-session port binds through the host\'s stages and, finalized under the state lock with the host\'s boundary and binding, exposes effectPass, runInEffectPass, walletFactory, transport.recoverStorageWrite and the owner\'s acquireConnectionFence; a CREATE in a pass on that fence is confirmed and broadcast once, and the same CREATE outside a pass signs and sends nothing', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await walletSessionWorld(t);
  assert.ok(world.node.reads.length > 0, 'the host\'s reader bound through the port\'s connection reader before finalize');
  assert.deepEqual({ journals: world.issuanceJournals(), keyLoads: world.keyLoads }, { journals: [], keyLoads: 0 }, 'nothing is opened and no key is loaded before finalize');
  const { effectBoundary, session } = await world.finalize();
  assert.equal(effectBoundaryBinding(effectBoundary), world.stages.binding, 'the host\'s one boundary is over the stages\' binding');
  assert.deepEqual(world.issuanceJournals(), [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL], 'finalize built the wallet under the lock');
  assert.deepEqual(Object.keys(session).sort(), [...SESSION_MEMBERS].sort());
  assert.ok(Object.isFrozen(session));
  assert.equal(api.isDevnetDemoTransport(session.transport), true);
  assert.equal(typeof session.transport.recoverStorageWrite, 'function');
  assert.equal(world.returnedKeys.length, 1, 'the key was loaded once');
  assert.ok(world.returnedKeys.every(allZero), 'every key array the loader returned is zero-filled');

  const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
  const request = await agreementRequest({ session: { wallet }, node: world.node });
  assert.equal(refusalCode(await wallet.request(request)), 'effect_pass_required', 'outside a pass the CREATE is refused');
  assert.deepEqual({ stages: world.executeStages(), signatures: signatures.length }, { stages: 0, signatures: 0 }, 'outside a pass nothing is signed or sent');

  const answer = await inSessionPass(session, wallet, request);
  assert.equal(answer.success, true, JSON.stringify(answer));
  assert.deepEqual(world.node.reads.filter((read) => read === 'confirmTx' || read === 'broadcastTx'), ['confirmTx', 'broadcastTx'], 'confirmed and broadcast once');
  assert.equal(signatures.length, 1, 'signed once');
  assert.equal(world.options.approve.confirmed.length, 1, 'the operator\'s approval passed through: the confirmed-write policy ran once');
});

test('before finalization the port can neither sign, send nor anchor: every artifactAnchor method and authority.claim refuse wallet_session_not_finalized with zero node reads and no issuance journal; after close they and finalize refuse wallet_session_closed', async (t) => {
  const world = await walletSessionWorld(t);
  const { port } = world;
  assert.deepEqual(Object.keys(port), PORT_MEMBERS);
  assert.deepEqual(Object.keys(port.authority).filter((name) => /sign|send|broadcast/i.test(name)), [], 'the stage-one capability can neither sign nor send');
  const reads = world.node.calls.length;
  for (const name of ANCHOR_METHODS) await assert.rejects(port.artifactAnchor[name]({}), { code: 'wallet_session_not_finalized' }, name);
  assert.throws(() => port.authority.claim(), { code: 'wallet_session_not_finalized' });
  assert.deepEqual({ reads: world.node.calls.length - reads, journals: world.issuanceJournals() }, { reads: 0, journals: [] });

  await world.stages.close();
  for (const name of ANCHOR_METHODS) await assert.rejects(port.artifactAnchor[name]({}), { code: 'wallet_session_closed' }, name);
  assert.throws(() => port.authority.claim(), { code: 'wallet_session_closed' });
  await assert.rejects(port.finalize(finalizeInput(world, { effectBoundary: boundaryOver(world.stages.binding, world.directory) })), { code: 'wallet_session_closed' });
  assert.deepEqual({ reads: world.node.calls.length - reads, keyLoads: world.keyLoads, journals: world.issuanceJournals() }, { reads: 0, keyLoads: 0, journals: [] });
});

test('the port\'s runCreate refuses wallet_session_not_finalized before finalize and wallet_session_closed after close, before any read, and after finalize runs in the same pass builder the anchor uses', async (t) => {
  const { createSellerWalletSession: createSpiedPort } = await importSpiedWalletSession();
  const world = await walletSessionWorld(t, { createPort: createSpiedPort });
  const { port } = world;
  assert.equal(isSellerCreatePass(port.runCreate), true, 'the port\'s runCreate is one the kit issued');
  const op = { operationId: 'TEST-port-pass', lane: 'TEST-port-pass', operationClass: 'job-create', currentAuthorization: () => true };
  let worked = 0;
  const reads = world.node.calls.length;
  await assert.rejects(port.runCreate(op, () => { worked += 1; }), { code: 'wallet_session_not_finalized' });
  assert.deepEqual({ worked, reads: world.node.calls.length - reads, keyLoads: world.keyLoads }, { worked: 0, reads: 0, keyLoads: 0 }, 'refused before any read');

  const composed = anchorOptions.length;
  await world.finalize();
  const anchorRunCreate = anchorOptions[composed].runCreate;
  assert.equal(isSellerCreatePass(anchorRunCreate), true, 'the anchor got an issued runCreate');
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const order = [];
  const first = port.runCreate(op, async (members) => { order.push(['port', Object.keys(members).sort()]); await held; return 'TEST-port-answer'; });
  for (let turn = 0; turn < 50 && order.length === 0; turn++) await new Promise((resolve) => setImmediate(resolve));
  const second = anchorRunCreate({ ...op, operationId: 'TEST-anchor-pass', lane: 'TEST-anchor-pass' }, async () => { order.push(['anchor']); return 'TEST-anchor-answer'; });
  await flush();
  assert.deepEqual(order, [['port', ['guardedSigner', 'signPass']]], 'the anchor\'s pass waits on the fence the port\'s pass holds: one boundary and one pass builder');
  release();
  assert.deepEqual([await first, await second], ['TEST-port-answer', 'TEST-anchor-answer']);
  assert.deepEqual(order.at(-1), ['anchor']);

  await world.stages.close();
  await assert.rejects(port.runCreate(op, () => { worked += 1; }), { code: 'wallet_session_closed' });
  assert.equal(worked, 0, 'a closed port runs no work');
});

test('finalize refuses an effect boundary that is not the kit\'s or was built over another binding with wallet_session_boundary_mismatch, a binding bindTp1Profile did not make with tp1_binding_required and another connection\'s binding with tp1_local_binding_changed, each before the key is loaded or a journal opens; a second finalize refuses wallet_session_finalize_once', async (t) => {
  const other = await walletSessionWorld(t);
  const cases = [
    ['a boundary that is not the kit\'s', () => ({ effectBoundary: Object.freeze({}) }), 'wallet_session_boundary_mismatch'],
    ['a kit boundary over another binding', (world) => ({ effectBoundary: boundaryOver(other.stages.binding, world.directory) }), 'wallet_session_boundary_mismatch'],
    ['a copy of the binding', (world) => { const forged = structuredClone(world.stages.binding); return { binding: forged, effectBoundary: boundaryOver(forged, world.directory) }; }, 'tp1_binding_required'],
    ['another connection\'s binding', (world) => ({ binding: other.stages.binding, effectBoundary: boundaryOver(other.stages.binding, world.directory) }), 'tp1_local_binding_changed'],
  ];
  for (const [label, changes, code] of cases) {
    const world = await walletSessionWorld(t);
    const reads = world.node.calls.length;
    await assert.rejects(world.port.finalize(finalizeInput(world, changes(world))), { code }, label);
    assert.deepEqual({ keyLoads: world.keyLoads, journals: world.issuanceJournals(), stages: world.executeStages(), reads: world.node.calls.length - reads },
      { keyLoads: 0, journals: [], stages: 0, reads: 0 }, `${label}: refused before any read, key load or journal`);
    await assert.rejects(world.port.finalize(finalizeInput(world, { effectBoundary: boundaryOver(world.stages.binding, world.directory) })), { code: 'wallet_session_finalize_once' },
      `${label}: the first outcome stands`);
  }
  assert.equal(effectBoundaryBinding(boundaryOver(other.stages.binding, other.directory)), other.stages.binding);
  for (const value of [undefined, null, {}, Object.freeze({ withFence() {} })]) assert.equal(effectBoundaryBinding(value), undefined);

  const world = await walletSessionWorld(t);
  await world.finalize();
  await assert.rejects(world.port.finalize(finalizeInput(world, { effectBoundary: boundaryOver(world.stages.binding, world.directory) })), { code: 'wallet_session_finalize_once' },
    'a finalized port refuses a second finalize');
  assert.equal(world.keyLoads, 1);
});

test('the finalized session\'s pass needs a live fence from its own owner: a released lease, another port\'s lease and a copied lease refuse effect_pass_invalid, a request outside any pass refuses effect_pass_required, each with zero signatures and transmissions, and once the session closes acquireConnectionFence refuses wallet_session_closed', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await walletSessionWorld(t), other = await walletSessionWorld(t);
  const { session } = await world.finalize(), { session: otherSession } = await other.finalize();
  const released = await session.acquireConnectionFence();
  released.release();
  assert.throws(() => passOver(session, released), { code: 'effect_pass_invalid' }, 'a released lease');
  const foreign = await otherSession.acquireConnectionFence();
  assert.throws(() => passOver(session, foreign), { code: 'effect_pass_invalid' }, 'another port\'s lease');
  foreign.release();
  const live = await session.acquireConnectionFence();
  assert.throws(() => passOver(session, { ...live }), { code: 'effect_pass_invalid' }, 'a copy of a live lease');
  live.release();

  const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
  const request = await agreementRequest({ session: { wallet }, node: world.node });
  assert.equal(refusalCode(await wallet.request(request)), 'effect_pass_required', 'a request outside any pass');
  assert.deepEqual({ stages: world.executeStages(), signatures: signatures.length }, { stages: 0, signatures: 0 }, 'no refusal signed or sent');

  const answer = await inSessionPass(session, wallet, request);
  assert.equal(answer.success, true, `a lease from the session's own fence is accepted: ${JSON.stringify(answer)}`);
  assert.deepEqual({ stages: world.executeStages(), signatures: signatures.length }, { stages: 2, signatures: 1 });

  await session.close();
  await assert.rejects(session.acquireConnectionFence(), { code: 'wallet_session_closed' });
  await assert.rejects(world.port.artifactAnchor.hasIntent('dacs1:listing:TEST'), { code: 'wallet_session_closed' }, 'the handle closes with the session');
});

test('after finalization the port\'s artifactAnchor is the anchor composed over the finalized session: its writer, authority, source and Vet mode are unchanged from before finalization and match the session\'s address and declared publication; a Listing publish whose signing check is not a function refuses not-authorized and one with a signing check or without refuses deployment_unqualified, and a job\'s retained read with the default buyer access refuses buyer_access_closed, each before any artifact read, storing no intent and signing and sending nothing', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  // The host's deployment evidence names a commit no reviewed build has, so the publish preflight refuses.
  const unreviewed = () => ({ ...shippedBuildEvidence({ endpoint: ENDPOINT, observedAt: T0 }), commit: 'c'.repeat(40) });
  const world = await walletSessionWorld(t, { options: { readDeploymentEvidence: unreviewed } });
  const anchor = world.port.artifactAnchor;
  const before = staticsOf(anchor);
  assert.deepEqual(before, { source: 'dacs-devnet-demo-native-artifacts/v1', authority: sellerPublications().demoArtifactPublication.authority, writer: world.signer.claim,
    vetMode: SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator });
  const { session } = await world.finalize();
  assert.ok(Object.isFrozen(anchor));
  assert.deepEqual(staticsOf(anchor), before, 'the static members are fixed at stage one');
  assert.equal(anchor.writer, `did:demos:agent:${session.address.slice(2)}`, 'the writer is the session\'s address');
  assert.equal(anchor.authority, session.transport.demoArtifactPublication.authority, 'the authority is the declared publication\'s');

  const listing = fixtureListing(world.signer, { now: T0 });
  const input = { logicalAddress: 'dacs1:listing:fixture-report:1', artifact: listing, artifactKind: 'Listing', operationClass: 'job-create', currentAuthorization: () => true };
  const reads = world.node.calls.length;
  await assert.rejects(anchor.publish({ ...input, authorizeSigning: true }), { code: 'not-authorized' });
  await assert.rejects(anchor.publish({ ...input, authorizeSigning: () => true }), { code: 'deployment_unqualified' });
  await assert.rejects(anchor.publish(input), { code: 'deployment_unqualified' });
  await assert.rejects(anchor.readRetained({ logicalAddress: `dacs4:deliverable:${JOB_ID}`, artifactKind: 'Deliverable' }), { code: 'buyer_access_closed' });
  assert.equal(await anchor.hasIntent(input.logicalAddress), false, 'no intent was stored');
  assert.deepEqual(world.node.calls.slice(reads).map((call) => call.body.params[0].message), ['getBlockByNumber', 'getBlockByNumber']);
  assert.deepEqual({ stages: world.executeStages(), signatures: signatures.length }, { stages: 0, signatures: 0 });
});

test('after loadKeyRecord returns, finalize zero-fills the key bytes itself on every path: a close during the key load, a close during the wallet build, a value that is not a Uint8Array, malformed key bytes, a refused state lock and a key loader that throws each leave no live journal and no live anchor, and every array the loader returned is all zeros', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  // Every refusal leaves the key bytes zeroed, nothing signed or sent, and the handle closed once the stages closed the port.
  // A refusal before the wallet build also asked the node nothing but the binding check's authority reads.
  const readsOnlyTheBinding = (world, label) => assert.deepEqual(world.node.reads.filter((read) => !AUTHORITY_READS.includes(read)), [], `${label}: no node call but the binding read`);
  const leavesNothingLive = async (world, label) => {
    assert.ok(world.returnedKeys.every(allZero), `${label}: every byte array the loader returned is zeros`);
    assert.deepEqual({ stages: world.executeStages(), signatures: signatures.length }, { stages: 0, signatures: 0 }, `${label}: nothing signed or sent`);
    await assert.rejects(world.port.artifactAnchor.read({}), { code: 'wallet_session_closed' }, `${label}: the handle is closed`);
  };

  const loading = await walletSessionWorld(t, { gateKeyLoad: true });
  const pending = refusalOf(loading.finalize());
  await loading.keyLoadStarted;
  await loading.port.close();
  loading.releaseKeyLoad();
  assert.equal((await pending).code, 'wallet_session_closed', 'a close during the key load');
  assert.deepEqual(loading.issuanceJournals(), [], 'the wallet was never built');
  readsOnlyTheBinding(loading, 'close during the load');
  await leavesNothingLive(loading, 'close during the load');

  const building = await walletSessionWorld(t, { closeInsideWalletBuild: true });
  const closedInBuild = await refusalOf(building.finalize());
  assert.equal(closedInBuild.code, 'wallet_session_closed', 'a close during the wallet build');
  if (closedInBuild.cause !== undefined) assert.ok(closedInBuild.cause instanceof Error, 'the wallet build\'s own refusal is kept as the cause');
  await leavesNothingLive(building, 'close during the build');
  await reopens(t, building);

  for (const [label, keyBytes] of [['an ArrayBuffer', () => keyRecordBytes().buffer], ['a string', () => 'TEST-not-key-bytes']]) {
    const world = await walletSessionWorld(t, { keyBytes });
    await assert.rejects(world.finalize(), { name: 'SellerKeyError', code: 'seller_key_format_invalid' }, label);
    assert.deepEqual(world.issuanceJournals(), [], `${label}: the wallet was never built`);
    readsOnlyTheBinding(world, label);
    await leavesNothingLive(world, label);
  }

  const malformed = await walletSessionWorld(t, { keyBytes: () => new TextEncoder().encode('{"format":"other"}') });
  await assert.rejects(malformed.finalize(), { code: 'seller_key_format_invalid' }, 'malformed key bytes');
  await leavesNothingLive(malformed, 'malformed bytes');
  assert.equal(await reopens(t, malformed), 'open', 'the journals the wallet build opened were closed and reopen');

  const unlocked = await walletSessionWorld(t);
  unlocked.lock.release();
  await assert.rejects(unlocked.finalize(), { code: 'state_ownership_required' }, 'a released lock');
  assert.deepEqual(unlocked.issuanceJournals(), []);
  readsOnlyTheBinding(unlocked, 'released lock');
  await leavesNothingLive(unlocked, 'released lock');

  const loaderError = new Error('TEST-key-loader-failed');
  const throwing = await walletSessionWorld(t, { keyBytes: () => { throw loaderError; } });
  assert.equal(await refusalOf(throwing.finalize()), loaderError, 'the loader\'s own error');
  assert.deepEqual({ returned: throwing.returnedKeys.length, journals: throwing.issuanceJournals() }, { returned: 0, journals: [] });
  readsOnlyTheBinding(throwing, 'throwing loader');
  await leavesNothingLive(throwing, 'throwing loader');
});

test('with the guard off, createSellerWalletSession and a constructed port\'s finalize refuse kit_operation_guard_off before any read, key load or file', async (t) => {
  const node = replayNode();
  let keyLoads = 0;
  const options = await portOptions(node, async () => { keyLoads += 1; return keyRecordBytes(); });
  guard.setKitOperationGuardForTest('off');
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  assert.throws(() => createSellerWalletSession(options), { name: 'KitOperationGuardError', code: 'kit_operation_guard_off', entry: 'createSellerWalletSession' });
  assert.deepEqual({ calls: node.calls.length, keyLoads }, { calls: 0, keyLoads: 0 });

  guard.setKitOperationGuardForTest('testnet-tp1');
  const world = await walletSessionWorld(t);
  const input = finalizeInput(world, { effectBoundary: boundaryOver(world.stages.binding, world.directory) });
  const entries = readdirSync(world.directory).sort(), reads = world.node.calls.length;
  guard.setKitOperationGuardForTest('off');
  await assert.rejects(world.port.finalize(input), { name: 'KitOperationGuardError', code: 'kit_operation_guard_off', entry: 'sellerWalletSession.finalize' });
  assert.deepEqual({ reads: world.node.calls.length - reads, keyLoads: world.keyLoads, entries: readdirSync(world.directory).sort() }, { reads: 0, keyLoads: 0, entries });
});

// What a start refused after the state lock may leave: the lock's own holders entry and the factory's payment-evidence journal.
const hostOwnEntries = (directory) => readdirSync(directory).filter((name) => !['holders', 'TEST-payment-evidence.sqlite'].includes(name));

test('startSellerHost refuses a production port given with an artifactAnchor that is not the port\'s own with a TypeError before any node read or state of the host\'s own, closes the port unfinalized and releases the lock', async (t) => {
  const f = await contextHostFixture(t);
  const node = replayNode();
  let keyLoads = 0;
  const port = createSellerWalletSession(await portOptions(node, async () => { keyLoads += 1; return keyRecordBytes(); }));
  t.after(() => port.close());
  await assert.rejects(f.start({ walletSession: port }), (error) => error instanceof TypeError && /artifactAnchor must be walletSession\.artifactAnchor/.test(error.message));
  assert.deepEqual({ calls: node.calls.length, keyLoads, entries: hostOwnEntries(f.dataDirectory) }, { calls: 0, keyLoads: 0, entries: [] }, 'no node read, key load or state of the host\'s own, and the lock is released');
  await assert.rejects(port.artifactAnchor.read({}), { code: 'wallet_session_closed' }, 'the host closed the port it was given, which no key load ever finalized');
});

test('startSellerHost finalizes the production port under the state lock and hands the agent the port\'s anchor: a Listing seller other than the port\'s key refuses startup at the agent\'s writer check, after which the session, the port and the lock are closed and the anchor refuses wallet_session_closed', async (t) => {
  const f = await contextHostFixture(t);
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const node = replayNode();
  const port = createSellerWalletSession(await portOptions(node, async () => keyRecordBytes()));
  assert.notEqual(f.config.listing.seller.identity.presentedBy, port.artifactAnchor.writer, 'the fixture Listing\'s seller is not the port\'s key');
  const refused = await refusalOf(f.start({ walletSession: port, artifactAnchor: port.artifactAnchor, nativePaymentEvidence: undefined, reconcilePaymentEvidence: undefined }));
  assert.ok(refused instanceof TypeError, `the agent refuses the anchor's writer: ${refused?.stack}`);
  assert.match(refused.message, /belongs to another seller/, 'refused at the agent\'s writer check');
  const entries = readdirSync(f.dataDirectory);
  assert.ok(entries.includes(COMPOSITION_JOURNAL) && entries.includes(ARTIFACT_JOURNAL), 'finalize built the wallet under the lock');
  const lock = await acquireSellerStateLock(f.dataDirectory);
  lock.release();
  await assert.rejects(port.artifactAnchor.read({}), { code: 'wallet_session_closed' });
  assert.throws(() => port.authority.claim(), { code: 'wallet_session_closed' });
});

test('with the production wallet session the host refuses operator-supplied payment-evidence options with a TypeError after the state lock, closes factory resources and releases the lock, admits them left out and finalizes the port under the lock, and with any other walletSession still requires both from one journal', async (t) => {
  const f = await contextHostFixture(t);
  const node = replayNode();
  // Each production start gets its own port: the host closes the port it was given when it refuses the start.
  const production = async () => {
    const port = createSellerWalletSession(await portOptions(node, async () => keyRecordBytes()));
    t.after(() => port.close());
    return { walletSession: port, artifactAnchor: port.artifactAnchor };
  };
  const productionRefusal = { name: 'TypeError', message: 'with the production walletSession, the payment-evidence journal is the session\'s: do not pass nativePaymentEvidence or reconcilePaymentEvidence' };
  for (const pair of [{ reconcilePaymentEvidence: undefined }, { nativePaymentEvidence: undefined }, {}]) {
    const given = await production();
    await assert.rejects(f.start({ ...given, ...pair }), productionRefusal, `refused with ${JSON.stringify(Object.keys(pair))} left out`);
    assert.deepEqual({ calls: node.calls.length, entries: hostOwnEntries(f.dataDirectory) }, { calls: 0, entries: [] }, 'refused before any node read or state of the host\'s own, and the lock is released');
    await assert.rejects(given.artifactAnchor.read({}), { code: 'wallet_session_closed' }, 'the host closed the port it was given');
  }
  await assert.rejects(f.start({ walletSession: (await production()).walletSession }), /artifactAnchor must be walletSession\.artifactAnchor/, 'the anchor check stays first');

  await assert.rejects(f.start({ nativePaymentEvidence: undefined }), { name: 'TypeError', message: 'the seller host requires nativePaymentEvidence' });
  await assert.rejects(f.start({ reconcilePaymentEvidence: undefined }), { name: 'TypeError', message: 'the seller host requires reconcilePaymentEvidence' });
  await assert.rejects(f.start({ nativePaymentEvidence: undefined, reconcilePaymentEvidence: undefined }),
    { name: 'TypeError', message: 'the seller host requires nativePaymentEvidence, reconcilePaymentEvidence' });
  await assert.rejects(f.start({ reconcilePaymentEvidence: async () => ({ status: 'unsigned' }) }), /only from one createPaymentEvidenceWalletJournal/);

  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const refused = await refusalOf(f.start({ ...(await production()), nativePaymentEvidence: undefined, reconcilePaymentEvidence: undefined }));
  assert.match(refused?.message ?? '', /belongs to another seller/, `left out, the options pass and the agent's writer check refuses: ${refused?.stack}`);
  assert.ok(readdirSync(f.dataDirectory).includes(COMPOSITION_JOURNAL), 'finalize built the wallet under the lock');
});

test('createSellerWalletSession accepts a participantImplementations source and a sessionOf function, and refuses an unknown option and a missing or malformed signer, loadKeyRecord or demo artifact publication authority with a TypeError naming the option, before any node read, key load or file', async () => {
  const node = replayNode();
  let keyLoads = 0;
  const valid = await portOptions(node, async () => { keyLoads += 1; return keyRecordBytes(); });
  const { sign, claim } = valid.signer;
  const withAuthority = (authority) => ({ ...valid.publications, demoArtifactPublication: { ...valid.publications.demoArtifactPublication, authority } });
  const cases = [
    [{ ...valid, extra: 1 }, 'extra'],
    [{ ...valid, signer: undefined }, 'signer'],
    [{ ...valid, signer: { claim: 1, sign } }, 'signer'],
    [{ ...valid, signer: { claim, sign: 'x' } }, 'signer'],
    [{ ...valid, loadKeyRecord: undefined }, 'loadKeyRecord'],
    [{ ...valid, loadKeyRecord: 'x' }, 'loadKeyRecord'],
    [{ ...valid, publications: withAuthority(undefined) }, 'publications.demoArtifactPublication.authority'],
    [{ ...valid, publications: withAuthority(1) }, 'publications.demoArtifactPublication.authority'],
  ];
  for (const [options, name] of cases) {
    if (options.signer === undefined) delete options.signer;
    if (options.loadKeyRecord === undefined) delete options.loadKeyRecord;
    assert.throws(() => createSellerWalletSession(options), (error) => error instanceof TypeError && error.message.includes(name), name);
  }
  const accepted = createSellerWalletSession({ ...valid, participantImplementations: { entriesFor: () => [] }, sessionOf: () => null });
  await accepted.close();
  assert.deepEqual({ calls: node.calls.length, keyLoads }, { calls: 0, keyLoads: 0 });
});

test('trusted finality accepts only an absent or plain object option before finalization', async () => {
  const node = replayNode();
  let keyLoads = 0;
  const valid = await portOptions(node, async () => { keyLoads += 1; return keyRecordBytes(); });
  for (const trustedFinality of [undefined, {}, { checkpoint: { height: 1 }, source: 'TEST operator pin' }]) await createSellerWalletSession({ ...valid, trustedFinality }).close();
  class OperatorPin { checkpoint = { height: 1 }; }
  for (const trustedFinality of [null, [], 'TEST-pin', new OperatorPin()]) {
    assert.throws(() => createSellerWalletSession({ ...valid, trustedFinality }), (error) => error instanceof TypeError && error.message.includes('trustedFinality'), String(trustedFinality));
  }
  assert.deepEqual({ calls: node.calls.length, keyLoads }, { calls: 0, keyLoads: 0 });
});

test('createSellerWalletSession refuses an endpoint that is not a canonical root, a transport authority that is not a plain token and a fetchImpl that is not a function with transport_mismatch, at construction and before any node read', async () => {
  const node = replayNode();
  let keyLoads = 0;
  const valid = await portOptions(node, async () => { keyLoads += 1; return keyRecordBytes(); });
  for (const changes of [{ endpoint: 'https://rpc.example.invalid/path' }, { endpoint: 'http://rpc.example.invalid/path' }, { endpoint: 'http://u:p@rpc.example.invalid/' },
    { endpoint: 'http://rpc.example.invalid/?x=1' }, { endpoint: 'http://rpc.example.invalid/#f' }, { endpoint: 'http://rpc.example.invalid' },
    { transportAuthority: 'vector authority' }, { fetchImpl: 'x' }]) {
    assert.throws(() => createSellerWalletSession({ ...valid, ...changes }), { code: 'transport_mismatch' }, JSON.stringify(changes));
  }
  assert.deepEqual({ calls: node.calls.length, keyLoads }, { calls: 0, keyLoads: 0 });
});

test('a plain-http node root, even under the approved chain, is refused at construction with transport_mismatch before any node read or key load', async () => {
  const node = replayNode();
  let keyLoads = 0;
  const valid = await portOptions(node, async () => { keyLoads += 1; return keyRecordBytes(); });
  assert.throws(() => createSellerWalletSession({ ...valid, endpoint: PLAIN_ENDPOINT }), { code: 'transport_mismatch' });
  assert.deepEqual({ calls: node.calls.length, keyLoads }, { calls: 0, keyLoads: 0 });
});

test('a node on another chain is refused at binding before any key load, and the failed binding closes the port and its transport owner', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  t.after(() => setPurchaseAdmission('held'));
  const node = replayNode();
  node.reply = otherChain;
  let keyLoads = 0, port;
  const loadKeyRecord = async () => { keyLoads += 1; return keyRecordBytes(); };
  const createPort = (options) => (port = createSellerWalletSession(options));
  await assert.rejects(walletSessionWorld(t, { node, createPort, options: { loadKeyRecord } }), { code: 'tp1_connection_unverified' });
  assert.ok(node.reads.includes('getBlockByNumber'), 'the node was read for its chain');
  assert.deepEqual({ keyLoads, signatures: signatures.length }, { keyLoads: 0, signatures: 0 });
  assert.ok(port, 'the world built the port');
  await assert.rejects(port.artifactAnchor.read({}), { code: 'wallet_session_closed' }, 'the failed binding closed the port');
  await assert.rejects(port.finalize({}), { code: 'wallet_session_closed' }, 'a closed port cannot be finalized');
  await assert.rejects(Promise.resolve().then(() => port.authority.context()), { code: 'transport_closed' }, 'the failed binding closed the transport owner too');
});

test('finalize refuses a binding whose authority is no longer current with tp1_connection_unverified, and one whose authority read stalls with tp1_authority_timeout at 10,000 ms but not at 9,999 ms, each before the key is loaded or an issuance journal opens', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const stale = await walletSessionWorld(t, { nodeScript: otherChain });
  await assert.rejects(stale.finalize(), { code: 'tp1_connection_unverified' });
  assert.deepEqual({ keyLoads: stale.keyLoads, journals: stale.issuanceJournals(), stages: stale.executeStages() }, { keyLoads: 0, journals: [], stages: 0 });

  const stalled = await walletSessionWorld(t, { nodeScript: () => new Promise(() => {}) });
  // The client's own read deadlines are computed from performance.now(); held still, only the mocked timers move time.
  const frozenNow = performance.now();
  const heldClock = t.mock.method(performance, 'now', () => frozenNow);
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { mock.timers.reset(); heldClock.mock.restore(); });
  let outcome = 'pending';
  const reads = stalled.node.calls.length;
  const finalizing = stalled.finalize().then(() => { outcome = 'finalized'; }, (error) => { outcome = error; });
  // The deadline starts with the read: wait until the node has been asked.
  for (let turn = 0; stalled.node.calls.length === reads && turn < 1000; turn++) await flush();
  assert.equal(stalled.node.calls.length, reads + 1, 'the binding check asked the node once');
  mock.timers.tick(AUTHORITY_DEADLINE_MS - 1);
  await flush();
  assert.equal(outcome, 'pending', 'still waiting at 9,999 ms');
  mock.timers.tick(1);
  await finalizing;
  mock.timers.reset();
  heldClock.mock.restore();
  assert.deepEqual({ code: outcome.code, deadline: isBoundedCallTimeout(outcome.cause) }, { code: 'tp1_authority_timeout', deadline: true });
  assert.deepEqual({ keyLoads: stalled.keyLoads, journals: stalled.issuanceJournals(), stages: stalled.executeStages(), signatures: signatures.length },
    { keyLoads: 0, journals: [], stages: 0, signatures: 0 });
});

test('finalize refuses a key whose address is not signer.claim with seller_key_claim_mismatch: nothing signed or sent, every journal it opened closed, the key bytes zero-filled, and the port closed by the stages', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await walletSessionWorld(t, { keyBytes: () => keyRecordBytes(SECOND_MNEMONIC) });
  await assert.rejects(world.finalize(), { code: 'seller_key_claim_mismatch' });
  assert.ok(world.returnedKeys.length === 1 && world.returnedKeys.every(allZero), 'the loaded key bytes are zero-filled');
  assert.deepEqual({ stages: world.executeStages(), signatures: signatures.length }, { stages: 0, signatures: 0 });
  await assert.rejects(world.port.artifactAnchor.read({}), { code: 'wallet_session_closed' });
  assert.equal(await reopens(t, world), 'open', 'the refused attempt left its journals closed and reopenable');
});

test('finalize passes journalMode, approvalMode and approve through unchanged and never infers create or open: open over a fresh directory refuses journal-absent and creates no journal, create over a used directory refuses journal-exists, and an omitted journalMode refuses the mode TypeError, each with the key bytes zero-filled', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const opened = await walletSessionWorld(t, { options: { journalMode: 'open' } });
  await assert.rejects(opened.finalize(), { code: 'journal-absent' });
  assert.deepEqual(opened.issuanceJournals(), [], 'no journal was created');

  const used = await walletSessionWorld(t);
  await used.finalize();
  await used.stages.close();
  used.lock.release();
  const created = await walletSessionWorld(t, { directory: used.directory, options: { journalMode: 'create' } });
  await assert.rejects(created.finalize(), { code: 'journal-exists' });

  const omitted = await walletSessionWorld(t, { options: { journalMode: undefined } });
  await assert.rejects(omitted.finalize(), (error) => error instanceof TypeError && /journalMode/.test(error.message));
  const noApproval = await walletSessionWorld(t, { options: { approvalMode: undefined } });
  await assert.rejects(noApproval.finalize(), (error) => error instanceof TypeError && /approvalMode/.test(error.message));

  for (const world of [opened, created, omitted, noApproval]) assert.ok(world.returnedKeys.length === 1 && world.returnedKeys.every(allZero), 'the key bytes are zero-filled');
  assert.equal(signatures.length, 0, 'nothing was signed');
});

// The identity observer the port composed its anchor with at finalize, read from a copy of the module whose anchor is spied.
async function composedObserver(t) {
  const { createSellerWalletSession: createSpiedPort } = await importSpiedWalletSession();
  const world = await walletSessionWorld(t, { createPort: createSpiedPort });
  const composed = anchorOptions.length;
  await world.finalize();
  assert.equal(anchorOptions.length, composed + 1, 'finalize composed one anchor');
  const { binding, observeIdentity, runCreate } = anchorOptions.at(-1);
  assert.equal(typeof runCreate, 'function', 'the anchor runs its wallet CREATEs through runCreate');
  assert.equal(binding, world.stages.binding, 'the anchor reads back against the host\'s binding');
  return { world, observeIdentity };
}

test('the anchor composed at finalize observes the chain identity of the port\'s connection decision, and observes undefined when the connection reader returns no decision', async (t) => {
  const { world, observeIdentity } = await composedObserver(t);
  assert.equal(await observeIdentity({ timeoutMs: AUTHORITY_DEADLINE_MS }), world.stages.binding.profile.chainIdentity);
  world.node.reply = otherChain;
  assert.equal(await world.port.connectionAuthority({ local: world.stages.binding.local, sessionId: null, participants: [] }), undefined, 'the reader has no decision');
  assert.equal(await observeIdentity({ timeoutMs: AUTHORITY_DEADLINE_MS }), undefined);
});

test('the anchor\'s identity observer stops waiting at the readback\'s remaining time, at most 10,000 ms, with tp1_authority_timeout, and an aborted signal refuses before any node read', async (t) => {
  const { world, observeIdentity } = await composedObserver(t);
  const reads = world.node.calls.length;
  const aborted = new Error('TEST-readback-aborted');
  assert.equal(await refusalOf(observeIdentity({ signal: AbortSignal.abort(aborted), timeoutMs: 50 })), aborted, 'the signal\'s reason');
  assert.equal(world.node.calls.length, reads, 'an aborted readback asks the node nothing');

  world.node.reply = () => new Promise(() => {});
  // The client's own read deadlines are computed from performance.now(); held still, only the mocked timers move time.
  const frozenNow = performance.now();
  const heldClock = t.mock.method(performance, 'now', () => frozenNow);
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { mock.timers.reset(); heldClock.mock.restore(); });
  for (const [timeoutMs, waitedMs] of [[50, 50], [60_000, AUTHORITY_DEADLINE_MS]]) {
    let outcome = 'pending';
    observeIdentity({ timeoutMs }).then(() => { outcome = 'resolved'; }, (error) => { outcome = error; });
    mock.timers.tick(waitedMs - 1);
    await flush();
    assert.equal(outcome, 'pending', `asked for ${timeoutMs} ms: still waiting at ${waitedMs - 1} ms`);
    mock.timers.tick(1);
    await flush();
    assert.deepEqual({ code: outcome.code, deadline: isBoundedCallTimeout(outcome.cause) }, { code: 'tp1_authority_timeout', deadline: true }, `asked for ${timeoutMs} ms`);
  }
});

test('a seller process killed after finalize opens the issuance journals and before the anchor handle binds has confirmed and broadcast nothing, and a restart in open mode over the same directory finalizes, binds the handle and confirms and broadcasts a CREATE once', async (t) => {
  const directory = privateDataDirectory(t), stateFile = join(privateDataDirectory(t), 'node-state.json');
  const child = fork(CRASH_CHILD, [directory, stateFile], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL'], `the child died inside finalize: ${stderr}`);
  assert.deepEqual([COMPOSITION_JOURNAL, ARTIFACT_JOURNAL].filter((name) => existsSync(join(directory, name))), [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL], 'the journals were open');
  assert.equal(existsSync(stateFile), false, 'the killed process confirmed and broadcast nothing');

  const signatures = await spyTransactionSignatures(t.mock);
  const restarted = await walletSessionWorld(t, { directory, node: replayNode(stateFile), options: { journalMode: 'open' } });
  const { session } = await restarted.finalize();
  assert.equal(await restarted.port.artifactAnchor.hasIntent('dacs1:listing:fixture-report:1'), false, 'the restarted port bound its anchor handle');
  const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
  const answer = await inSessionPass(session, wallet, await agreementRequest({ session: { wallet }, node: restarted.node }));
  assert.equal(answer.success, true, JSON.stringify(answer));
  assert.deepEqual({ confirms: restarted.node.confirms.length, broadcasts: restarted.node.broadcasts.length, signatures: signatures.length }, { confirms: 1, broadcasts: 1, signatures: 1 });
});

// ---- The session's payment-evidence journal ----

const KEPT_UNSENT = 'payment-evidence approvals have ended because the seller host or this journal is closing: this call did not send the signed, kept evidence CREATE; '
  + 'it keeps the seller wallet reserved until it executes, and an authorized claim can send it';
// An authorized ensureEvidence of the session's journal for the evidence `label`, written by the session's own address.
const ensureOver = (session, label = 'a') => session.paymentEvidence.ensureEvidence({ ...evidenceInput({ wallet: session }, label), expectedJournalId: session.paymentEvidence.journalId,
  authorize: () => true });
const keptOf = (session, label = 'a') => session.paymentEvidence.readSignedProjection(evidenceInput({ wallet: session }, label));
const transmissions = (node) => node.reads.filter((read) => read === 'confirmTx' || read === 'broadcastTx').length;
// A finalized session in manual mode, whose operator holds every request until the test answers it.
async function manualSession(t) {
  const directory = privateDataDirectory(t), operator = heldOperator();
  const world = await walletSessionWorld(t, { directory, options: { approvalMode: 'manual', approve: manualSellerApproval({ directory, operator: operator.operator, t }) } });
  const { session } = await world.finalize();
  return { world, session, operator };
}
// Starts an ensureEvidence of `session` and, once the operator holds its approval request, resolves `{ outcome }`: the call's
// settled `{ value }` or `{ error }`, still pending.
async function waitingForTheOperator({ session, operator }) {
  const asked = operator.nextAsk();
  const outcome = ensureOver(session).then((value) => ({ value }), (error) => ({ error }));
  await asked;
  return { outcome };
}

test('the finalized session builds its payment-evidence journal and consumer over the session\'s own passes; ending its approval waits ends a pending approval and refuses later ones while the journal stays open, and its close closes the journal and the wallet once', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await walletSessionWorld(t);
  const { session } = await world.finalize();
  assert.equal(session.nativePaymentEvidence.anchorEvidence, session.paymentEvidence.anchorEvidence, 'the consumer anchors with the session journal\'s own anchorEvidence');
  assert.equal((await ensureOver(session)).status, 'submitted', 'with no test pass around it, the journal signs and sends in the session\'s own passes');
  assert.deepEqual({ signatures: signatures.length, transmissions: transmissions(world.node), asked: world.options.approve.retained.prepared.length },
    { signatures: 1, transmissions: 2, asked: 1 }, 'asked once, signed once, confirmed and broadcast once');
  const closing = session.close();
  await closing;
  assert.equal(session.close(), closing, 'a second close returns the same promise');
  for (const file of [PAYMENT_EVIDENCE_JOURNAL, COMPOSITION_JOURNAL]) {
    const raw = new Database(join(world.directory, file), { timeout: 0 });
    raw.exec('BEGIN IMMEDIATE; COMMIT');
    raw.close();
  }

  // The worlds run one after another: each session is closed before the next one starts.
  const manual = await manualSession(t);
  const { outcome: pending } = await waitingForTheOperator(manual);
  manual.session.endApprovalWaits();
  assert.equal((await pending).error?.code, 'signer_reservation_uncertain', 'the pending approval ended without the operator\'s answer');
  assert.equal(await keptOf(manual.session), null, 'nothing was kept, and the journal is still open');
  const later = await refusalOf(ensureOver(manual.session));
  assert.equal(later.code, 'operator_closing');
  assert.match(later.message, /nothing was signed or kept for this call$/);
  assert.equal(manual.operator.asked.length, 1, 'a later call asks the operator nothing');
  manual.session.endApprovalWaits();
  await manual.session.close();

  // The journal's own close ends a wait too.
  const second = await manualSession(t);
  const { outcome: waiting } = await waitingForTheOperator(second);
  await second.session.close();
  assert.equal((await waiting).error?.code, 'signer_reservation_uncertain', 'the close ended the wait without the operator\'s answer');
  second.operator.asked[0].answer(true);
  await flush();
  const raw = new Database(join(second.world.directory, PAYMENT_EVIDENCE_JOURNAL), { readonly: true });
  assert.equal(raw.prepare('SELECT COUNT(*) AS kept FROM evidence_creates').get().kept, 0, 'no row was kept');
  raw.close();
  assert.equal(signatures.length, 1, 'a yes given after the close signs nothing');
});

test('the host\'s close with a deadline, while a payment-evidence approval waits for the operator, ends it undecided before anything else is awaited, signs and sends nothing new, settles and releases the lock', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const manual = await manualSession(t), { outcome: pending } = await waitingForTheOperator(manual);
  const before = { signatures: signatures.length, transmissions: transmissions(manual.world.node) };
  const hostDirectory = privateDataDirectory(t), gate = createGate(() => false), phases = createHostPhases({ dataDirectory: hostDirectory, gate, writers: createOwnedWork() });
  phases.own(createHostOwnership(await acquireSellerStateLock(hostDirectory)));
  let ended = 0;
  // The host's hook for a production port is the session's own endApprovalWaits (host.mjs).
  const host = phases.serve({ markDraining: async () => {}, endApprovalWaits: () => { ended += 1; manual.session.endApprovalWaits(); }, endUnstarted: () => {}, endIdle: () => {},
    servingWindow: async () => {}, setClosingGate: () => {}, stopSweep: () => {}, stopAccepting: async () => {}, backgroundWork: async () => {} });
  const closing = host.close({ deadlineMs: 60_000 });
  assert.equal(ended, 1, 'the approval waits ended inside the call, before anything was awaited');
  assert.equal((await pending).error?.code, 'signer_reservation_uncertain', 'the pending approval ended without the operator\'s answer');
  assert.deepEqual(await closing, { settled: true }, 'the close settles before its deadline');
  assert.equal(await keptOf(manual.session), null, 'nothing was kept');
  assert.equal(manual.operator.asked.length, 1, 'the operator was asked once');
  manual.operator.asked[0].answer(true);
  await flush();
  assert.deepEqual({ signatures: signatures.length, transmissions: transmissions(manual.world.node) }, before, 'a yes given after the close signs and sends nothing');
  assert.throws(() => gate.assertLocalEffectAdmission(), { code: 'seller_stopped', reason: HOST_CLOSED_REASON }, 'the gate is closed');
  (await acquireSellerStateLock(hostDirectory)).release();
});

test('a signed CREATE kept unsent is not sent once the approval waits have ended, and says so', async (t) => {
  for (const ended of [true, false]) {
    const world = await walletSessionWorld(t);
    const { session } = await world.finalize();
    replyTo(world.node, 'broadcastTx', () => jsonResponse({ result: 400, response: 'TEST-refused' }));
    await refusalOf(ensureOver(session));
    world.node.reply = null;
    const kept = await keptOf(session);
    assert.ok(kept, 'the refused send left the signed CREATE kept');
    // Both arms have identical positive drop evidence for these bytes.
    // Only the control can still obtain approval for the resend.
    showDrop(world.node, kept.hash);
    const before = transmissions(world.node);
    if (ended) session.endApprovalWaits();
    const outcome = await ensureOver(session).then((value) => value, (error) => error);
    if (ended) {
      assert.deepEqual({ code: outcome.code, message: outcome.message, txHash: outcome.txHash }, { code: 'operator_closing', message: KEPT_UNSENT, txHash: kept.hash });
      assert.equal(transmissions(world.node), before, 'nothing more was confirmed or broadcast');
    } else {
      assert.deepEqual(outcome, { status: 'submitted', txHash: kept.hash }, 'the control sends the kept bytes');
      assert.equal(transmissions(world.node) - before, 2, 'confirmed and broadcast once');
      assert.deepEqual(world.node.broadcasts.at(-1), kept, 'the exact kept bytes');
    }
    assert.deepEqual(await keptOf(session), kept, 'the row is still the kept one');
    await session.close();
  }
});

test('the session\'s payment-evidence journal gives a readback time for all of its node reads: when two of them take 6 s each, the executed CREATE is read back as applied and is not sent again', async (t) => {
  const world = await walletSessionWorld(t);
  const { session } = await world.finalize();
  const { status, txHash } = await ensureOver(session), before = transmissions(world.node);
  assert.equal(status, 'submitted');
  // The client's own read deadlines are computed from performance.now(); held still, only the mocked timers move time.
  const frozenNow = performance.now();
  const heldClock = t.mock.method(performance, 'now', () => frozenNow);
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { mock.timers.reset(); heldClock.mock.restore(); });
  world.node.reply = (row) => (['getTransactionStatus', 'getTxByHash'].includes(row.body?.params[0].message) ? new Promise((resolve) => { setTimeout(resolve, 6_000); }) : undefined);
  let outcome = null, waitedMs = 0;
  ensureOver(session).then((value) => { outcome = value; }, (error) => { outcome = error; });
  for (; outcome === null && waitedMs < 120_000; waitedMs += 1_000) { await flush(); mock.timers.tick(1_000); }
  assert.deepEqual(outcome, { status: 'applied', txHash });
  assert.ok(waitedMs > 10_000, `the two reads took ${waitedMs} ms together`);
  assert.equal(transmissions(world.node), before, 'nothing more was confirmed or broadcast');
});

// A CREATE through `session`'s walletFactory in one pass whose steps record their order in `order`; resolves the wallet's answer.
async function orderedCreate(world, session, order) {
  const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
  const request = await agreementRequest({ session: { wallet }, node: world.node });
  const lease = await session.acquireConnectionFence();
  try {
    const pass = session.effectPass({ fence: lease, deadline: T0 + PASS_WINDOW_MS, refreshAuthority() { order.push('refreshAuthority'); }, finalStop() { order.push('finalStop'); },
      synchronousChecks: [], feeCeilingOs: finalization.feeCeilingOs, context: jobCreate() });
    return await session.runInEffectPass(pass, () => wallet.request(request));
  } finally { lease.release(); }
}

test('the session refuses a missing or non-function readDeploymentEvidence with a TypeError before it opens the connection, and its gate runs qualification first', async (t) => {
  const node = replayNode();
  const valid = await portOptions(node, async () => keyRecordBytes());
  for (const [label, value] of [['missing', undefined], ['a record', shippedBuildEvidence({ endpoint: ENDPOINT, observedAt: T0 })], ['a string', 'TEST']]) {
    const options = { ...valid, readDeploymentEvidence: value };
    if (value === undefined) delete options.readDeploymentEvidence;
    assert.throws(() => createSellerWalletSession(options), { name: 'TypeError', message: 'readDeploymentEvidence must be a function' }, label);
  }
  assert.equal(node.calls.length, 0, 'no connection read');
  const order = [];
  const world = await walletSessionWorld(t, { options: { readDeploymentEvidence: () => { order.push('qualify'); return shippedBuildEvidence({ endpoint: ENDPOINT, observedAt: T0 }); } } });
  const { session } = await world.finalize();
  assert.equal((await orderedCreate(world, session, order)).success, true);
  assert.deepEqual(order.slice(0, 3), ['qualify', 'refreshAuthority', 'finalStop'], 'qualification is the first step of the signature\'s pass');
  assert.deepEqual(order, Array(3).fill(['qualify', 'refreshAuthority', 'finalStop']).flat(), 'and of the confirmation\'s and the broadcast\'s');
});

test('the session with a readDeploymentEvidence function returning the bounded record opens, and a native write on it passes qualification on the shipped entry; the same option set without the function throws the TypeError before any connection', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  let reads = 0;
  const bytes = () => { reads += 1; return new TextEncoder().encode(JSON.stringify(shippedBuildEvidence({ endpoint: ENDPOINT, observedAt: T0 }))); };
  const world = await walletSessionWorld(t, { options: { readDeploymentEvidence: bytes } });
  const { session } = await world.finalize();
  assert.equal((await orderedCreate(world, session, [])).success, true);
  assert.deepEqual({ signatures: signatures.length, executes: world.executeStages(), reads }, { signatures: 1, executes: 2, reads: 3 });
  const node = replayNode();
  const options = await portOptions(node, async () => keyRecordBytes());
  delete options.readDeploymentEvidence;
  assert.throws(() => createSellerWalletSession(options), { name: 'TypeError', message: 'readDeploymentEvidence must be a function' });
  assert.equal(node.calls.length, 0, 'no connection read');
});

test('the real seller stages finalize with both required gate inputs', async (t) => {
  const { HOST_CLOSED, createHostEffectGate } = await import('../src/host-effect-gate.mjs');
  for (const missing of ['stopCheck', 'assertLocalEffectAdmission']) {
    const world = await walletSessionWorld(t), calls = world.node.calls.length;
    const inputs = { stopCheck: async () => false, assertLocalEffectAdmission: () => {}, [missing]: undefined };
    await assert.rejects(world.finalize(undefined, inputs), { name: 'TypeError', message: `${missing} must be a function` }, missing);
    assert.deepEqual([world.keyLoads, world.node.calls.length - calls], [0, 0], `${missing}: no key load and no node call, so nothing is signed or sent`);
  }
  // The control: both inputs from a host gate finalize, and the boundary built refuses once that gate closes.
  const world = await walletSessionWorld(t), gate = createHostEffectGate(() => false);
  const { effectBoundary } = await world.finalize(undefined, gate);
  const op = { operationId: 'gate-inputs', lane: 'gate-inputs', kind: 'seller-create', paidWrite: false, approvalRef: null, k1Rev: null, pinVersion: world.stages.binding.profile.pinVersion };
  assert.equal(await effectBoundary.withFence(op, async () => 'ran'), 'ran', 'the boundary admits a pass while the gate is open');
  gate.close();
  let signed = 0;
  await assert.rejects(effectBoundary.signPass(op, () => { signed += 1; return new Uint8Array([1]); }),
    (error) => error.code === 'seller_stopped' && error.reason === HOST_CLOSED);
  assert.equal(signed, 0, 'nothing is signed once the gate is closed');
});

// The host gate inputs of a real seller wallet world: a gate that closes at its n-th local admission from `closeAfter(n)`. `log` lists, in
// order, each admission, each inner signature (`sign`) and each node call (`node:<message>`) the world's wallet makes.
async function admissionLog(world, stop = () => false) {
  const gate = createGate(stop), seen = { count: 0, closeAt: Infinity };
  const hook = { gate, log: [], refusals: [], onAdmit: null, stopCheck: gate.stopCheck, closeAfter: (n) => { seen.closeAt = seen.count + n; } };
  hook.assertLocalEffectAdmission = () => {
    hook.onAdmit?.();
    hook.log.push('admit');
    seen.count += 1;
    if (seen.count === seen.closeAt) gate.close();
    try { gate.assertLocalEffectAdmission(); } catch (error) { hook.refusals.push(error.reason); throw error; }
  };
  world.node.reply = (row) => { hook.log.push(`node:${row.body?.params?.[0]?.message || row.body?.params?.[0]?.extra || 'rpc'}`); return undefined; };
  return hook;
}

const hostClosedOnChain = (error) => { for (let link = error, depth = 0; link && depth < 8; link = link.cause, depth++) if (link.reason === HOST_CLOSED_REASON) return true; return false; };
// What the wallet itself signs or sends: an inner signature, and the nonce read and the two execute stages through its transport.
const EFFECTS = ['sign', 'node:getAddressNonce', 'node:confirmTx', 'node:broadcastTx'];
const effectsAfter = (log, admission) => log.slice(log.map((entry, index) => (entry === 'admit' ? index : -1)).filter((index) => index >= 0)[admission - 1]).filter((entry) => EFFECTS.includes(entry));

// The states of the transactions (not the general message signatures) in the client's own history, one list per transaction in order.
const STARTED_STATE = /-(started|unknown|acknowledged)$/, HELD_STATE = /^(signed-held|dispatch-withheld)$/;
// A CREATE that goes through in the client's history: the confirm stage, then the dispatch stage, each signed, started and acknowledged.
const CREATE_STATES = ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-acknowledged'];
function transactionStates(directory) {
  const db = new Database(join(directory, COMPOSITION_JOURNAL), { readonly: true }), byOperation = new Map();
  try {
    for (const { value } of db.prepare('SELECT value FROM records ORDER BY seq').all()) {
      const record = JSON.parse(value);
      if (typeof record?.operationId === 'string' && !record.operationId.startsWith('wallet-message:')) byOperation.set(record.operationId, [...(byOperation.get(record.operationId) ?? []), record.state]);
    }
  } finally { db.close(); }
  return [...byOperation.values()];
}

// The direct Agreement gate records a key call separately from the transaction
// history. Even an empty history cannot authorize reuse of a closed or called key.
function agreementCall(session, request) {
  const { network, chainIdentity, from, to } = request.params[0].transaction.content;
  return session.artifactJournal.get(JSON.stringify([network, chainIdentity, from, to]));
}

test('the real seller wallet refuses signatures and transmissions when the host gate closes', async (t) => {
  let current = null;
  const signatures = await spyTransactionSignatures(t.mock, undefined, { onInnerSign: () => current?.log.push('sign') });
  const worldOf = async () => {
    const world = await walletSessionWorld(t), hook = await admissionLog(world);
    current = hook;
    const { session } = await world.finalize(undefined, hook);
    hook.log.length = 0;
    const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
    return { world, hook, session, wallet, request: () => agreementRequest({ session: { wallet }, node: world.node }) };
  };
  // The control: with the gate open a CREATE is confirmed and broadcast, and every inner signature and node call comes straight after an admission.
  const control = await worldOf();
  const controlRequest = await control.request();
  control.hook.log.length = 0;
  // What the client's history holds at each admission of the pass, in order: the closed runs below repeat the control up to their own close.
  const heldAtAdmission = [], seenLabels = new Set(), retryStages = new Set();
  control.hook.onAdmit = () => heldAtAdmission.push(transactionStates(control.world.directory).flat());
  assert.equal((await inSessionPass(control.session, control.wallet, controlRequest)).success, true, 'the control signs and sends');
  assert.deepEqual(transactionStates(control.world.directory), [CREATE_STATES], 'the control records the confirm stage and the dispatch stage, each signed and acknowledged');
  const log = control.hook.log, effectAdmissions = new Set();
  log.forEach((entry, index) => {
    if (!EFFECTS.includes(entry)) return;
    assert.equal(log[index - 1], 'admit', `${entry} comes straight after an admission`);
    effectAdmissions.add(log.slice(0, index).filter((seen) => seen === 'admit').length);
  });
  for (const effect of EFFECTS) assert.ok(log.includes(effect), `the control made a ${effect}`);
  // Closing at the admission before each signature or send in turn: that effect and every later one is refused, and the pass does not succeed.
  for (const n of effectAdmissions) {
    const closed = await worldOf(), request = await closed.request();
    closed.hook.log.length = 0;
    closed.hook.closeAfter(n);
    const outcome = await inSessionPass(closed.session, closed.wallet, request).then((answer) => answer, (error) => error);
    assert.deepEqual(effectsAfter(closed.hook.log, n), [], `closed at admission ${n}: nothing signed or sent after it`);
    assert.notEqual(outcome?.success, true, `closed at admission ${n}: the pass does not succeed`);
    // An outcome the wallet reports as unknown means an execute stage went out; a send the close refused first is never reported as one.
    const sentStage = closed.hook.log.some((entry) => entry === 'node:confirmTx' || entry === 'node:broadcastTx');
    assert.equal(outcome?.error?.code === 'outcome_unknown', sentStage, `closed at admission ${n}: the outcome is unknown exactly when an execute stage was sent`);
    // The refusal is the host's own, with its reason, on the first admission after the close, and a close records no suspension.
    assert.ok(closed.hook.refusals.length > 0 && closed.hook.refusals.every((reason) => reason === HOST_CLOSED_REASON), `closed at admission ${n}: every refusal carries the host-closed reason`);
    assert.deepEqual(await suspensionState(closed.world.directory), [], `closed at admission ${n}: no suspension is recorded`);
    // The client's own history of the transaction holds everything it held when the close came, whatever that was (the closed run repeats
    // the control up to the close). An empty history is accepted only where the control's was empty at that admission. What the close adds
    // is one label ending the stage that had started, never a dispatch no stage started, and a held record is never followed by a send.
    const history = transactionStates(closed.world.directory), states = history.flat(), held = heldAtAdmission[n - 1];
    assert.deepEqual(states.slice(0, held.length), held, `closed at admission ${n}: the history keeps what it held at the close`);
    const added = states.slice(held.length), stageStarted = /-started$/.test(held.at(-1) ?? '');
    if (stageStarted) {
      const stage = held.at(-1).replace(/-started$/, '');
      assert.equal(added.length, 1, `closed at admission ${n}: the started ${stage} stage gets one closing label`);
      assert.match(added[0], new RegExp(`^${stage}-(unknown|withheld|acknowledged)$`), `closed at admission ${n}: the closing label is the stage's own`);
      if (added[0].endsWith('-acknowledged')) assert.ok(sentStage, `closed at admission ${n}: only a stage the node saw is acknowledged`);
      if (!sentStage) assert.notEqual(added[0], `${stage}-acknowledged`, `closed at admission ${n}: nothing was sent, so nothing is acknowledged`);
      // A stage whose own request never reached the node is withheld, never unknown.
      if (!closed.hook.log.includes(stage === 'confirm' ? 'node:confirmTx' : 'node:broadcastTx')) assert.equal(added[0], `${stage}-withheld`, `closed at admission ${n}: the node never saw the ${stage} stage`);
    } else assert.deepEqual(added, [], `closed at admission ${n}: no stage was started, so the close adds no record`);
    seenLabels.add(added[0] ?? 'none');
    if (sentStage) seenLabels.add('sent');
    for (const operation of history) assert.equal(operation.findIndex((state, at) => HELD_STATE.test(state) && operation.slice(at + 1).some((later) => STARTED_STATE.test(later))), -1, `closed at admission ${n}: nothing is sent after a held record`);
    // One clean restart over the same journals and node: the same attempt is not replayed, so no signature, no send and no new history.
    const before = { stages: closed.world.executeStages(), signatures: signatures.length };
    const reopened = await closed.world.restart();
    await flush();
    assert.deepEqual([closed.world.executeStages() - before.stages, signatures.length - before.signatures], [0, 0], `closed at admission ${n}: the restart signs and sends nothing`);
    assert.deepEqual(transactionStates(closed.world.directory), history, `closed at admission ${n}: the restart adds nothing to the transaction's history`);
    // Replay the exact request. Only an unsigned request-taken row can be
    // replaced. The first call above still reports every sent stage as unknown.
    const wallet = reopened.session.walletFactory({ anchorJournal: reopened.session.artifactJournal });
    const saved = await agreementCall(reopened.session, request);
    retryStages.add(saved.stage);
    if (sentStage || states.length) assert.equal(saved.stage, 'key-called');
    const beforeRetry = { stages: closed.world.executeStages(), signatures: signatures.length };
    const retried = await inSessionPass(reopened.session, wallet, request);
    const deltas = [closed.world.executeStages() - beforeRetry.stages, signatures.length - beforeRetry.signatures];
    if (saved.stage === 'request-taken') {
      assert.equal(retried.success, true, `closed at admission ${n}: the unsigned request completes`);
      assert.deepEqual(deltas, [2, 1], `closed at admission ${n}: one signature, confirmation and broadcast`);
      assert.deepEqual(transactionStates(closed.world.directory), [CREATE_STATES]);
    } else {
      assert.deepEqual([retried.success, retried.error?.code], [false, 'paid_approval_used'], `closed at admission ${n}`);
      assert.deepEqual([deltas, transactionStates(closed.world.directory)], [[0, 0], history], `closed at admission ${n}: the refused retry signs, sends and records nothing`);
      assert.deepEqual(await agreementCall(reopened.session, request), saved);
    }
    assert.ok(closed.world.node.reads.filter((read) => read === 'broadcastTx').length <= 1, `closed at admission ${n}: the CREATE is broadcast at most once in all`);
  }
  assert.deepEqual([...retryStages].sort(), ['key-called', 'key-closed', 'request-taken']);
  // Every kind of close point showed up: before any record, a confirm stage and a dispatch stage each withheld by the refusal, and a
  // stage the node had already seen.
  assert.deepEqual([...seenLabels].sort(), ['confirm-withheld', 'dispatch-withheld', 'none', 'sent'], 'the close points leave each of the labels the wallet writes');
});

// The rows in the client's journal that carry a signed transaction and a stage: `{ key, stage, failure }`, in write order.
function signedTransactionRows(directory) {
  const db = new Database(join(directory, COMPOSITION_JOURNAL), { readonly: true });
  try {
    return db.prepare('SELECT key, value FROM records ORDER BY seq').all().map(({ key, value }) => ({ key, row: JSON.parse(value) }))
      .filter(({ row }) => row?.signedTransaction !== undefined && typeof row.stage === 'string').map(({ key, row }) => ({ key, stage: row.stage, failure: row.failure ?? null }));
  } finally { db.close(); }
}

test("a host close at the wallet's own broadcast admission records dispatch-withheld, finishes the broadcast lane and intent withheld, and one restart sends nothing by itself", async (t) => {
  let current = null;
  const signatures = await spyTransactionSignatures(t.mock, undefined, { onInnerSign: () => current?.log.push('sign') });
  const worldOf = async () => {
    const world = await walletSessionWorld(t), hook = await admissionLog(world);
    current = hook;
    const { session } = await world.finalize(undefined, hook);
    const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
    const request = await agreementRequest({ session: { wallet }, node: world.node });
    hook.log.length = 0;
    return { world, hook, session, wallet, request };
  };
  // The control finds the wallet's own admission of the broadcast: the one straight before broadcastTx.
  const control = await worldOf();
  assert.equal((await inSessionPass(control.session, control.wallet, control.request)).success, true, 'the control signs and sends');
  const log = control.hook.log, broadcastAdmission = log.slice(0, log.indexOf('node:broadcastTx')).filter((entry) => entry === 'admit').length;
  const closed = await worldOf();
  closed.hook.closeAfter(broadcastAdmission);
  const outcome = await inSessionPass(closed.session, closed.wallet, closed.request).then((answer) => answer, (error) => error);
  assert.notEqual(outcome?.success, true, 'the pass does not succeed');
  assert.ok(closed.hook.log.includes('node:confirmTx'), 'the confirm stage reached the node before the close');
  assert.equal(closed.hook.log.includes('node:broadcastTx'), false, 'the broadcast never reached the node');
  assert.ok(closed.hook.refusals.length > 0 && closed.hook.refusals.every((reason) => reason === HOST_CLOSED_REASON), 'the refusal is the host\'s, with its reason');
  // The client's history and the native transport's rows say the broadcast was withheld, never unknown.
  const history = transactionStates(closed.world.directory), rows = signedTransactionRows(closed.world.directory);
  assert.deepEqual(history, [['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-withheld']], 'the dispatch stage is withheld');
  assert.deepEqual(rows.map(({ key, stage, failure }) => [key.split('/').slice(0, 2).join('/'), stage, failure]),
    [['devnet/native-wallet', 'failed', { withheld: true }], ['devnet/native-transfer', 'failed', { withheld: true }]], 'the broadcast lane and its intent are finished withheld');
  assert.deepEqual(await suspensionState(closed.world.directory), [], 'a close records no suspension');
  // One clean restart over the same journals and node: nothing is signed or sent, and the history and rows stay as they were.
  const before = { stages: closed.world.executeStages(), signatures: signatures.length };
  await closed.world.restart();
  await flush();
  assert.deepEqual([closed.world.executeStages() - before.stages, signatures.length - before.signatures], [0, 0], 'the restart signs and sends nothing');
  assert.deepEqual([transactionStates(closed.world.directory), signedTransactionRows(closed.world.directory)], [history, rows], 'the restart changes no record');
  assert.equal(closed.world.node.reads.filter((read) => read === 'broadcastTx').length, 0, 'the CREATE was never broadcast');
});

// The host's own deadline close, through the phase controller over `gate`, with every other hook a no-op.
async function hostOver(t, gate) {
  const directory = privateDataDirectory(t), phases = createHostPhases({ dataDirectory: directory, gate, writers: createOwnedWork() });
  phases.own(createHostOwnership(await acquireSellerStateLock(directory)));
  const host = phases.serve({ markDraining: async () => {}, endApprovalWaits: () => {}, endUnstarted: () => {}, endIdle: () => {}, servingWindow: async () => {},
    setClosingGate: () => {}, stopSweep: () => {}, stopAccepting: async () => {}, backgroundWork: async () => {} });
  return { host, phases };
}

test('the real seller wallet, closed by the host while its transaction signature completes, keeps the key call and refuses the same request after restart', async (t) => {
  let closing = null;
  const signatures = await spyTransactionSignatures(t.mock, () => closing?.());
  const world = await walletSessionWorld(t), hook = await admissionLog(world);
  const { session } = await world.finalize(undefined, hook);
  const { host, phases } = await hostOver(t, hook.gate);
  let closed = null;
  closing = () => { closing = null; closed = host.close({ deadlineMs: 60_000 }); return closed; };
  const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
  const request = await agreementRequest({ session: { wallet }, node: world.node });
  hook.log.length = 0;
  const outcome = await inSessionPass(session, wallet, request).then((answer) => answer, (error) => error);
  assert.deepEqual(await closed, { settled: true }, 'the host closed during the client signature');
  assert.equal(phases.phase(), 'closed');
  assert.notEqual(outcome?.success, true, 'the pass does not succeed');
  assert.ok(hook.refusals.length > 0 && hook.refusals.every((reason) => reason === HOST_CLOSED_REASON), 'every refusal carries the host-closed reason');
  assert.equal(signatures.length, 1, 'the one signature was made before the close');
  assert.deepEqual([world.executeStages(), hook.log.filter((entry) => entry === 'node:confirmTx' || entry === 'node:broadcastTx')], [0, []], 'nothing was sent after the close');
  assert.deepEqual(await suspensionState(world.directory), [], 'a close records no suspension');
  // The client's history holds nothing that went out: no stage started, and a signature it kept is never followed by a send.
  const history = transactionStates(world.directory);
  // The close came before the boundary retained the signature: the history and the transport keep nothing that could send it,
  // and the caller is told the CREATE was not broadcast, never that its outcome is unknown.
  assert.deepEqual([history, signedTransactionRows(world.directory)], [[], []], 'nothing was retained, so nothing can send it later');
  assert.notEqual(outcome?.error?.code, 'outcome_unknown', 'the outcome is not reported as unknown');
  assert.match(outcome?.error?.message ?? '', /it was not broadcast/, 'the caller is told the CREATE was not broadcast');
  assert.equal(history.flat().some((state) => STARTED_STATE.test(state)), false, 'no stage of the transaction started');
  for (const states of history) assert.equal(states.findIndex((state, at) => HELD_STATE.test(state) && states.slice(at + 1).some((later) => STARTED_STATE.test(later))), -1, 'nothing is sent after a held record');
  // One clean restart: the reopened wallet signs and sends nothing by itself and adds nothing to the history.
  const before = { stages: world.executeStages(), signatures: signatures.length };
  const reopened = await world.restart();
  await flush();
  assert.deepEqual([world.executeStages() - before.stages, signatures.length - before.signatures], [0, 0], 'the restart signs and sends nothing');
  assert.deepEqual(transactionStates(world.directory), history, 'the restart adds nothing to the history');
  // The wallet saved the key call before signing, even though no signed bytes
  // reached the boundary. The unsigned restart path is exercised above.
  const reopenedWallet = reopened.session.walletFactory({ anchorJournal: reopened.session.artifactJournal });
  const saved = await agreementCall(reopened.session, request);
  assert.equal(saved.stage, 'key-called');
  const retried = await inSessionPass(reopened.session, reopenedWallet, request);
  assert.deepEqual([retried.success, retried.error?.code], [false, 'paid_approval_used']);
  assert.deepEqual(await agreementCall(reopened.session, request), saved);
  assert.deepEqual([world.executeStages() - before.stages, signatures.length - before.signatures], [0, 0]);
  assert.equal(world.node.reads.filter((read) => read === 'broadcastTx').length, 0);
  assert.deepEqual([transactionStates(world.directory), signedTransactionRows(world.directory)], [[], []]);
});

// The states of the general message signatures in the client's own history, which the seller wallet keeps in its composition journal.
function messageSignatureStates(directory) {
  const db = new Database(join(directory, COMPOSITION_JOURNAL), { readonly: true });
  try {
    return db.prepare('SELECT value FROM records ORDER BY seq').all().map((row) => JSON.parse(row.value))
      .filter((record) => typeof record?.operationId === 'string' && record.operationId.startsWith('wallet-message:')).map((record) => record.state);
  } finally { db.close(); }
}

test('a signature completed after host close causes no later seller-host send', async (t) => {
  let current = null, innerSigns = 0;
  const signatures = await spyTransactionSignatures(t.mock, undefined, { onInnerSign: () => { innerSigns += 1; current?.log.push('sign'); } });
  // The seller host's own boundary: a signature held until the host closes, then released, is retained and never sent.
  const host = await walletSessionWorld(t), gate = createGate(() => false);
  const { effectBoundary } = await host.finalize(undefined, gate);
  const op = { operationId: 'late-signature', lane: 'late-signature', kind: 'seller-create', paidWrite: false, approvalRef: null, k1Rev: null, pinVersion: host.stages.binding.profile.pinVersion };
  let sends = 0, reached, release;
  const atSigner = new Promise((resolve) => { reached = resolve; }), held = new Promise((resolve) => { release = resolve; });
  const pass = effectBoundary.pass(op, async () => { reached(); await held; return new Uint8Array([1]); }, () => { sends += 1; }).then(() => null, (error) => error);
  await atSigner;
  gate.close();
  release();
  const refusal = await pass;
  assert.ok(hostClosedOnChain(refusal), `the late signature is refused as host-closed: ${refusal}`);
  assert.equal(sends, 0, 'no send after the signature');
  assert.deepEqual((await createEffectHistory({ dataDirectory: host.directory }).read('late-signature')).map((record) => record.state), ['signed', 'signed-held'], 'the signature is retained, held');
  boundaryOver(host.stages.binding, host.directory);
  await flush();
  assert.equal(sends, 0, 'a restart sends nothing for that lane');

  // The real seller wallet's general message signature, through the client's boundary.
  const messageSignature = async (world, hook, closeAt) => {
    const { session } = world.finalized;
    if (closeAt !== undefined) hook.closeAfter(closeAt);
    const sign = () => session.walletFactory({ anchorJournal: session.artifactJournal }).request({ method: 'sign', params: ['TEST general message'] });
    return world.port.runCreate({ operationId: `demo/artifact/TEST-message-${hook.log.length}`, lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true }, sign)
      .then((answer) => answer, (error) => error);
  };
  const worldOf = async () => {
    const world = await walletSessionWorld(t), hook = await admissionLog(world);
    current = hook;
    world.finalized = await world.finalize(undefined, hook);
    hook.log.length = 0;
    return { world, hook };
  };
  const control = await worldOf();
  const signed = await messageSignature(control.world, control.hook);
  assert.equal(signed?.success, true, `the control signs: ${JSON.stringify(signed)}`);
  const at = control.hook.log.indexOf('sign'), beforeSigner = control.hook.log.slice(0, at).filter((entry) => entry === 'admit').length;
  assert.ok(at > 0 && control.hook.log[at - 1] === 'admit', 'the inner signature comes straight after an admission');
  assert.deepEqual(messageSignatureStates(control.world.directory), ['signed', 'dispatch-started'], 'the control is recorded signed and released');
  // Closed before the signer ran: no inner signature, host-closed, and no suspension.
  const early = await worldOf(), refused = await messageSignature(early.world, early.hook, beforeSigner);
  assert.equal(early.hook.log.includes('sign'), false, 'no inner signature when the gate closed first');
  assert.notEqual(refused?.success, true);
  assert.ok(early.hook.refusals.length > 0 && early.hook.refusals.every((reason) => reason === HOST_CLOSED_REASON), 'the early refusal carries the host-closed reason');
  assert.deepEqual(await suspensionState(early.world.directory), [], 'no suspension is recorded');
  assert.deepEqual(messageSignatureStates(early.world.directory).filter((state) => state === 'signed'), [], 'nothing was signed');
  // Closed with the signer already running: the signature is retained, held, and nothing is signed or sent after it.
  const late = await worldOf(), held2 = await messageSignature(late.world, late.hook, beforeSigner + 1);
  assert.equal(late.hook.log.filter((entry) => entry === 'sign').length, 1, 'the signer ran once');
  assert.notEqual(held2?.success, true, 'the late signature is not returned');
  assert.deepEqual(messageSignatureStates(late.world.directory).slice(-1), ['signed-held'], 'the client retains it signed-held');
  assert.deepEqual(await suspensionState(late.world.directory), [], 'no suspension is recorded');
  assert.deepEqual(late.hook.log.slice(late.hook.log.indexOf('sign') + 1).filter((entry) => EFFECTS.includes(entry)), [], 'nothing is signed or sent after it');
  assert.ok(late.hook.refusals.length > 0 && late.hook.refusals.every((reason) => reason === HOST_CLOSED_REASON), 'the refusal after the late signature carries the host-closed reason');
  // One clean restart over the same journals and node: the held signature is neither released, sent nor signed again.
  const before = { stages: late.world.executeStages(), inner: innerSigns, signatures: signatures.length }, states = messageSignatureStates(late.world.directory);
  await late.world.restart();
  await flush();
  assert.deepEqual([late.world.executeStages() - before.stages, innerSigns - before.inner, signatures.length - before.signatures], [0, 0, 0], 'the restart signs and sends nothing');
  assert.deepEqual(messageSignatureStates(late.world.directory), states, 'and the held signature stays as it was in the history');
});

test('the real seller wallet\'s final stop read, held while the host closes, ends host-closed with no inner signature and no send, and a restart of its journals sends nothing', async (t) => {
  let current = null, innerSigns = 0;
  const signatures = await spyTransactionSignatures(t.mock, undefined, { onInnerSign: () => { innerSigns += 1; current?.log.push('sign'); } });
  let answerStop, reads = 0;
  const heldStop = new Promise((resolve) => { answerStop = resolve; });
  const world = await walletSessionWorld(t), hook = await admissionLog(world, () => { reads += 1; return reads === 1 ? heldStop : false; });
  current = hook;
  const { session } = await world.finalize(undefined, hook);
  hook.log.length = 0;
  const sign = () => session.walletFactory({ anchorJournal: session.artifactJournal }).request({ method: 'sign', params: ['TEST general message'] });
  const pass = world.port.runCreate({ operationId: 'demo/artifact/TEST-held-stop', lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true }, sign)
    .then((answer) => answer, (error) => error);
  for (let turn = 0; turn < 100 && reads === 0; turn++) await flush();
  assert.equal(reads, 1, 'the wallet\'s final stop read is pending');
  // The host's own deadline close, over the gate the wallet was finalized with, while the stop read is still pending.
  const hostDirectory = privateDataDirectory(t), phases = createHostPhases({ dataDirectory: hostDirectory, gate: hook.gate, writers: createOwnedWork() });
  phases.own(createHostOwnership(await acquireSellerStateLock(hostDirectory)));
  const host = phases.serve({ markDraining: async () => {}, endApprovalWaits: () => {}, endUnstarted: () => {}, endIdle: () => {}, servingWindow: async () => {},
    setClosingGate: () => {}, stopSweep: () => {}, stopAccepting: async () => {}, backgroundWork: async () => {} });
  assert.deepEqual(await host.close({ deadlineMs: 60_000 }), { settled: true }, 'the host closes while the stop read is pending');
  assert.equal(reads, 1, 'the stop read is still the one pending');
  answerStop(false);
  const outcome = await pass;
  assert.notEqual(outcome?.success, true, 'the signature is not returned');
  assert.ok(hostClosedOnChain(outcome) || hostClosedOnChain(outcome?.error), `the caller gets the host-closed refusal: ${JSON.stringify(outcome)}`);
  assert.equal(hook.log.includes('sign'), false, 'no inner signature after the close');
  assert.deepEqual(hook.log.filter((entry) => EFFECTS.includes(entry)), [], 'nothing is signed or sent');
  assert.ok(hook.refusals.length > 0 && hook.refusals.every((reason) => reason === HOST_CLOSED_REASON), 'the refusal is the host\'s, with its reason');
  assert.deepEqual(messageSignatureStates(world.directory).filter((state) => state === 'signed'), [], 'nothing was signed');
  assert.deepEqual(await suspensionState(world.directory), [], 'no suspension is recorded');
  // One clean restart over the same journals and node: the reopened wallet signs and sends nothing of that operation.
  const before = { stages: world.executeStages(), inner: innerSigns, signatures: signatures.length }, states = messageSignatureStates(world.directory);
  await world.restart();
  await flush();
  assert.deepEqual([world.executeStages() - before.stages, innerSigns - before.inner, signatures.length - before.signatures], [0, 0, 0], 'the restart signs and sends nothing');
  assert.deepEqual(messageSignatureStates(world.directory), states, 'and adds nothing to the history');
});
