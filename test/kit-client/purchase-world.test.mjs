// The completed buyer world itself: what it opens, closes and refuses, its event file and approver, the shared node's nonce lanes and
// reply bound, the one test seller on the qualified port, the seller request route and the seller authority it carries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { ARTIFACT_SEPARATORS, canonicalize, sha256Hex, signComponentArtifact } from '@kynesyslabs/dacs';
import { isTp1AuthorityToken, tp1AuthorityLabel } from '../../packages/dacs-client/src/wallet/node-wallet-session.mjs';
import { createDevnetDemoDeliveryCapability } from '../../packages/dacs-seller/src/devnet-demo/native-delivery.mjs';
import { finalizedWorld } from '../../packages/dacs-client/test/helpers/finalized-node-world.mjs';
import { buyer as rawSeedBuyer, seller as rawSeedSeller } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { captureServers } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { integrityRoleOf, readOnlyRoleOf } from '../../packages/dacs-seller/test/helpers/agent-signing.mjs';
import { FIXTURE_ENDPOINT } from '../../packages/dacs-seller/test/helpers/wire-buyer.mjs';
import { fixtureListing } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { createProtocolPurchases } from '../../packages/dacs-client/src/index.mjs';
import { MAX_EVENT_FRAME_BYTES, NOW, assertSourcePins, beginCompletedPurchase, completedWorld, completedWorldBuyer, completedWorldFixture, disposeInReverse,
  driveCompletedPurchase, drivePurchase, fetchThroughNode, openCompletedBuyerWorld, payCompletedPurchase, protocolStatus, reachSellerHost, readBuyerEvents, recordHostRequests,
  savedOperation, sellerAuthorityOf, sellerCapabilities, signAsBuyer, submitCompletedAgreement, worldPaths, worldWireContext } from './client-purchase.mjs';
import { APPROVED_TP1_SELLER_LABEL, sharedPurchaseNode } from './shared-purchase-node.mjs';

const ALL_FOUR = ['wallet', 'host', 'journal', 'database'];
const OTHER_TP1_LABEL = `TP1-${'0123456789abcdef'.repeat(2)}`;

test('the purchase driver always completes delegated admission before planning', async () => {
  const calls = [], operation = { id: 'TEST-purchase' }, failure = new Error('TEST-plan');
  const steps = ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan'];
  const service = Object.fromEntries(steps.map((step) => [step, async () => {
    calls.push(step);
    if (step === 'agreementPlan') throw failure;
    return { message: 'TEST-presentation', delegation: { message: 'TEST-delegation' } };
  }]));
  const result = await drivePurchase({ prepare: async () => ({ operation }), service,
    ops: { handoffTokenFor: () => 'TEST-handoff', get: () => operation } });
  assert.deepEqual(calls, steps);
  assert.equal(result.retained, operation);
  assert.equal(result.failure.error, failure);
});

// A node with its seller host started, and the buyer and fixture of a world over it, on the kit's clock.
async function startedFixture(t, nodeOptions) {
  t.mock.method(Date, 'now', () => NOW);
  const node = sharedPurchaseNode(nodeOptions);
  t.after(() => node.close());
  const started = await node.startSellerHost(t);
  const buyer = await completedWorldBuyer();
  return { node, started, buyer, fixture: completedWorldFixture(started, buyer) };
}

// The files this process still holds open among `paths` and their SQLite sidecars.
function openFiles(...paths) {
  const watched = new Set(paths.flatMap((path) => [path, `${path}-wal`, `${path}-shm`]));
  return readdirSync('/proc/self/fd').map((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`); } catch { return null; } }).filter((target) => watched.has(target));
}
const sidecars = (...paths) => paths.flatMap((path) => [`${path}-wal`, `${path}-shm`]).filter((path) => existsSync(path));

// Every receiver of a typed-array fill during the test.
function recordFills(t) {
  const prototype = Object.getPrototypeOf(Uint8Array.prototype), fill = prototype.fill, receivers = [];
  t.mock.method(prototype, 'fill', function recordingFill(...args) { receivers.push(this); return Reflect.apply(fill, this, args); });
  return receivers;
}
const keyCopies = (receivers, mnemonic) => receivers.filter((value) => value !== mnemonic && value.length === mnemonic.length);

function writeCorruptEvents(path) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(MAX_EVENT_FRAME_BYTES + 1);
  writeFileSync(path, Buffer.concat([header, Buffer.alloc(MAX_EVENT_FRAME_BYTES + 1, 0x41)]));
}

test('a corrupt event file after the wallet opens leaves no open database or journal, zeroes the key copy and surfaces the original error', async (t) => {
  const { node, fixture } = await startedFixture(t);
  const paths = worldPaths(t), onClose = [], mnemonic = fixture.buyerFixtureIdentity.mnemonic, before = Uint8Array.from(mnemonic);
  writeCorruptEvents(paths.buyerEventsPath);
  const fills = recordFills(t);
  await assert.rejects(openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node, onClose }), { name: 'TypeError', message: 'buyerEventsPath holds a corrupt event frame' });
  assert.deepEqual(openFiles(paths.dbPath, paths.journalPath), [], 'no descriptor names the database or the journal');
  assert.deepEqual(sidecars(paths.dbPath, paths.journalPath), [], 'no SQLite sidecar is left');
  const copies = keyCopies(fills, mnemonic);
  assert.ok(copies.length >= 1, 'the composition zero-filled the key copy');
  assert.ok(copies.every((copy) => copy.every((byte) => byte === 0)), 'every key copy is zero');
  assert.deepEqual(mnemonic, before, 'the fixture bytes are intact');
  assert.deepEqual(onClose, ALL_FOUR, 'the four objects closed in reverse order of opening');
  const again = await openCompletedBuyerWorld({ ...paths, buyerEventsPath: join(paths.directory, 'events-valid.bin'), fixture, now: () => NOW, node });
  await again.close();
});

test('the source pin check refuses a transport without the pins or the opened journal', async (t) => {
  const w = await finalizedWorld(t);
  await w.build();
  const held = w.session.transport, journal = w.journal, pins = held.pins;
  assertSourcePins(held, journal);
  const refusal = { name: 'TypeError', message: 'the buyer transport does not expose the source pins' };
  const transport = (changes) => ({ journal, readRpc: held.readRpc, pins, ...changes });
  for (const changed of [transport({ pins: undefined }), transport({ pins: { ...pins, endpoint: undefined } }), transport({ pins: { ...pins, network: undefined } }),
    transport({ pins: { ...pins, chainIdentity: undefined } }), transport({ journal: {} }), transport({ readRpc: undefined })]) {
    assert.throws(() => assertSourcePins(changed, journal), refusal);
  }
});

test('a close that throws does not skip the remaining closes and the first error is reported', async () => {
  const closed = [], failure = new Error('TEST host close failed');
  const entries = ['wallet', 'host', 'journal', 'database'].reverse().map((name) => ({ name, close: async () => {
    closed.push(name);
    if (name === 'host') throw failure;
    if (name === 'journal') throw new Error('TEST a later close failed');
  } }));
  await assert.rejects(disposeInReverse(entries), failure);
  assert.deepEqual(closed, ['wallet', 'host', 'journal', 'database']);
  await disposeInReverse(entries);
  assert.equal(closed.length, 4, 'a second call closes nothing');
});

test('the key bytes handed to the wallet are zero-filled on success and after a throw while the fixture bytes stay intact', async (t) => {
  const { node, fixture } = await startedFixture(t);
  const mnemonic = fixture.buyerFixtureIdentity.mnemonic, before = Uint8Array.from(mnemonic);
  const fills = recordFills(t);
  const world = await openCompletedBuyerWorld({ ...worldPaths(t), fixture, now: () => NOW, node });
  await world.close();
  const opened = keyCopies(fills, mnemonic);
  assert.ok(opened.length >= 1 && opened.every((copy) => copy.every((byte) => byte === 0)), 'the copy of a successful open is zero');
  await assert.rejects(openCompletedBuyerWorld({ ...worldPaths(t), fixture: { ...fixture, buyerClaim: rawSeedBuyer.claim }, now: () => NOW, node }),
    { message: 'the buyer signer is not the composition wallet' });
  const all = keyCopies(fills, mnemonic);
  assert.ok(all.length > opened.length && all.every((copy) => copy.every((byte) => byte === 0)), 'the copy of a refused open is zero');
  assert.deepEqual(mnemonic, before, 'the fixture bytes are intact');
});

test('a finished world closes all four objects once and a second close does nothing', async (t) => {
  const { node, fixture } = await startedFixture(t);
  const paths = worldPaths(t), onClose = [];
  const world = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node, onClose });
  await world.close();
  const calls = node.calls.length;
  assert.deepEqual(onClose, ALL_FOUR);
  assert.deepEqual(openFiles(paths.dbPath, paths.journalPath), []);
  assert.deepEqual(sidecars(paths.dbPath, paths.journalPath), []);
  await world.close();
  assert.deepEqual(onClose, ALL_FOUR, 'each close ran once');
  assert.equal(node.calls.length, calls, 'the second close made no node request');
  assert.throws(() => signAsBuyer(world, 'TEST'), { name: 'TypeError', message: 'the world is closed' });
});

test('malformed world inputs are refused before anything is opened', async (t) => {
  const { node, fixture } = await startedFixture(t);
  const paths = worldPaths(t), missing = join(paths.directory, 'absent', 'wallet.sqlite');
  const valid = { ...paths, fixture, now: () => NOW, node };
  const endpointCases = ['https://seller.example.invalid/x', 'https://seller.example.invalid/', 'http://seller.example.invalid', 42]
    .map((sellerPublicEndpoint) => [{ fixture: { ...fixture, sellerPublicEndpoint } }, 'fixture.sellerPublicEndpoint must be a public origin']);
  let proofs = 0;
  const route = node.sellerRoute, routeWith = (changes) => Object.freeze({ ...route, ...changes });
  const access = { sellerEndpointProof: (input) => { proofs++; return node.sellerEndpointProof(input); }, sellerRoute: route };
  const noNode = (sellerAccess) => ({ node: undefined, buyerRpcEndpoint: 'https://127.0.0.1:1/', sellerAuthority: node.sellerAuthority, sellerAccess });
  const accessCases = [
    [{ sellerAccess: access }, 'sellerAccess is for a world without node'],
    ...[null, 'access', [], { sellerEndpointProof: access.sellerEndpointProof }, { ...access, extra: true }]
      .map((sellerAccess) => [noNode(sellerAccess), 'sellerAccess must have sellerEndpointProof and sellerRoute']),
    [noNode({ ...access, sellerEndpointProof: 'proof' }), 'sellerAccess.sellerEndpointProof must be a function'],
    ...[null, route.url, { ...route }, routeWith({ url: 'TEST not a url' }), routeWith({ url: route.url.replace('http:', 'https:') }), routeWith({ url: 'http://localhost:1/' }),
      routeWith({ url: 'http://127.0.0.1/' }), routeWith({ url: route.url.replace('http://', 'http://user:pw@') }), routeWith({ extra: true })]
      .map((sellerRoute) => [noNode({ ...access, sellerRoute }), 'sellerAccess.sellerRoute must be a loopback route']),
    [noNode({ ...access, sellerRoute: routeWith({ publicOrigin: 'https://other.example.invalid' }) }), 'sellerAccess.sellerRoute.publicOrigin must match fixture.sellerPublicEndpoint'],
  ];
  const cases = [
    [{ dbPath: 'purchases.sqlite' }, 'dbPath must be an absolute path'],
    [{ journalPath: missing }, 'journalPath has no parent directory'],
    [{ buyerEventsPath: paths.dbPath }, 'dbPath, journalPath and buyerEventsPath must be three different paths'],
    [{ node: undefined }, 'node or buyerRpcEndpoint is required'],
    [{ buyerRpcEndpoint: 'https://127.0.0.1:1' }, 'buyerRpcEndpoint must be a canonical root'],
    [{ buyerRpcEndpoint: 'http://127.0.0.1:1/' }, 'buyerRpcEndpoint must be an https root'],
    [{ onClose: {} }, 'onClose must be an array'],
    [{ now: () => NOW + 0.5 }, 'now must return an integer'],
    [{ fixture: { ...fixture, listing: undefined } }, 'fixture.listing is required'],
    [{ fixture: { ...fixture, buyerFixtureIdentity: { mnemonic: new Uint8Array() } } }, 'fixture.buyerFixtureIdentity is required'],
    ...endpointCases,
    [{ fixture: { ...fixture, sellerClaim: rawSeedSeller.claim } }, 'fixture.listing is not the seller Listing'],
    [{ node: undefined, buyerRpcEndpoint: 'https://127.0.0.1:1/' }, 'sellerAuthority is required without node'],
    [{ sellerAuthority: 'kit-seller' }, 'sellerAuthority is not a TEST-RUN- label or a TP-1 label'],
    [{ sellerAuthority: 'TEST-kit-seller' }, 'sellerAuthority is not a TEST-RUN- label or a TP-1 label'],
    [{ sellerAuthority: 'TEST-RUN-another-seller' }, 'sellerAuthority differs from node.sellerAuthority'],
    [{ sellerAuthority: APPROVED_TP1_SELLER_LABEL }, 'sellerAuthority differs from node.sellerAuthority'],
    [{ sellerAuthority: OTHER_TP1_LABEL }, 'sellerAuthority names another TP-1 binding'],
    ...accessCases,
  ];
  for (const [changes, message] of cases) {
    const onClose = [], calls = node.calls.length;
    await assert.rejects(openCompletedBuyerWorld({ ...valid, onClose, ...changes }), { name: 'TypeError', message });
    assert.deepEqual(onClose, [], `${message}: nothing was opened`);
    assert.ok(![paths.dbPath, paths.journalPath, paths.buyerEventsPath].some((path) => existsSync(path)), `${message}: no file was created`);
    assert.equal(node.calls.length, calls, `${message}: the node got no request`);
  }
  assert.equal(proofs, 0, 'no endpoint proof was made by a refused open');
});

test('the event file holds one guard frame per issued guard with rising seq and a torn final frame is ignored', async (t) => {
  const { world, paths } = await completedWorld(t);
  const result = await driveCompletedPurchase(world, { until: 'handoff' });
  const [guard, ...rest] = readBuyerEvents(paths.buyerEventsPath);
  assert.deepEqual(rest, [], 'one guard was issued, one frame was written');
  assert.deepEqual(guard, { seq: 1, kind: 'guard-issue', operationId: result.operationId, requestHash: sha256Hex(canonicalize(world.coordinates.get(result.operationId).payload)),
    approvalAttemptId: null, txHash: null });
  for (const kind of ['approval-attempt', 'approval-grant', 'send']) world.events.append({ kind, operationId: result.operationId, txHash: 'b'.repeat(64) });
  const torn = Buffer.alloc(10);
  torn.writeUInt32BE(200);
  appendFileSync(paths.buyerEventsPath, torn);
  assert.deepEqual(readBuyerEvents(paths.buyerEventsPath).map((frame) => frame.seq), [1, 2, 3, 4], 'the torn tail is not a frame');
  assert.equal(world.events.append({ kind: 'send', operationId: result.operationId }), 5);
  assert.deepEqual(readBuyerEvents(paths.buyerEventsPath).map((frame) => frame.seq), [1, 2, 3, 4, 5], 'the next append replaced the torn tail');
  const largest = { kind: 'approval-attempt', operationId: 'o'.repeat(128), requestHash: 'a'.repeat(64), approvalAttemptId: 'p'.repeat(128), txHash: 'b'.repeat(64) };
  assert.equal(world.events.append(largest), 6);
  assert.deepEqual(readBuyerEvents(paths.buyerEventsPath).at(-1), { seq: 6, ...largest });
  assert.throws(() => world.events.append({ kind: 'send', operationId: 'o'.repeat(129) }), { name: 'TypeError', message: 'event frame out of bounds' });
  assert.equal(readBuyerEvents(paths.buyerEventsPath).length, 6, 'a refused frame writes nothing');
});

test('the shared node gives each signer its own next nonce across interleaved buyer and seller writes', async (t) => {
  const { node, world } = await completedWorld(t);
  await driveCompletedPurchase(world);
  const lanes = new Map();
  for (const tx of node.applied.values()) lanes.set(tx.content.from, [...(lanes.get(tx.content.from) ?? []), tx.content.nonce]);
  const buyerAddress = world.wallet.getPublicAccount().address, sellerLane = [...lanes.keys()].find((address) => address !== buyerAddress);
  assert.equal(lanes.size, 2, 'the buyer and the seller wrote');
  assert.deepEqual(lanes.get(buyerAddress), [1, 2], 'the buyer\'s CREATE and payment');
  assert.deepEqual(lanes.get(sellerLane), [1, 2, 3], 'the seller\'s commitment, evidence and Deliverable');
  const order = [...node.applied.values()].map((tx) => (tx.content.from === buyerAddress ? 'buyer' : 'seller'));
  assert.deepEqual(order, ['buyer', 'seller', 'buyer', 'seller', 'seller'], 'the writes interleave');
});

test('a node reply over four mebibytes is refused and the purchase stays unresolved with the read error as cause', async (t) => {
  const { node, world } = await completedWorld(t);
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const { sent } = await payCompletedPurchase(world, purchase);
  const oversized = new Response(JSON.stringify({ result: 200, response: 'x'.repeat(4 * 1024 * 1024 + 1) }), { status: 200, headers: { 'content-type': 'application/json' } });
  node.reply = async (row) => (['getTxByHash', 'getTransactionStatus'].includes(row.body?.params?.[0]?.message) && row.body.params[0].data?.hash === sent.data.hash ? oversized.clone() : undefined);
  const result = await world.service.reportWalletResult({ operationId: purchase.operationId, token: purchase.token, txHash: sent.data.hash });
  node.reply = null;
  assert.equal(result.operation.status, 'broadcast_reported');
  const status = protocolStatus(world, purchase);
  assert.equal(Object.hasOwn(status, 'payment'), false, 'no receipt');
  assert.equal(result.verification.outcome, 'chain_unavailable');
  assert.deepEqual(result.verification.observation, { status: 'unavailable', reason: 'transaction status read failed' }, 'the failed read is the recorded cause');
  const later = await world.service.protocolRecheck({ operationId: purchase.operationId, token: purchase.token });
  assert.notEqual(later.operation.status, 'broadcast_reported', 'control: the same transfer verifies once the node answers within the bound');
});

test('the event append call accepts the four kinds, readBuyerEvents returns them in order and the next append after a torn tail replaces the tail', async (t) => {
  const { world, paths } = await completedWorld(t);
  const kinds = ['approval-attempt', 'guard-issue', 'approval-grant', 'send'];
  assert.deepEqual(kinds.map((kind) => world.events.append({ kind, operationId: 'pur_TEST', requestHash: 'c'.repeat(64) })), [1, 2, 3, 4]);
  assert.deepEqual(readBuyerEvents(paths.buyerEventsPath), kinds.map((kind, index) => ({ seq: index + 1, kind, operationId: 'pur_TEST', requestHash: 'c'.repeat(64), approvalAttemptId: null, txHash: null })));
  assert.throws(() => world.events.append({ kind: 'TEST-other', operationId: 'pur_TEST' }), { name: 'TypeError', message: 'unknown event kind' });
  assert.equal(readBuyerEvents(paths.buyerEventsPath).length, 4, 'an unknown kind writes nothing');
  const half = Buffer.alloc(40);
  half.writeUInt32BE(300);
  appendFileSync(paths.buyerEventsPath, half);
  assert.equal(world.events.append({ kind: 'send', operationId: 'pur_TEST' }), 5);
  const frames = readBuyerEvents(paths.buyerEventsPath);
  assert.deepEqual(frames.map((frame) => frame.seq), [1, 2, 3, 4, 5]);
  const bytes = frames.reduce((sum, frame) => sum + 4 + Buffer.byteLength(canonicalize(frame)), 0);
  assert.equal(statSync(paths.buyerEventsPath).size, bytes, 'no torn bytes are left between the frames');
});

test('the approver keeps a record for every question and refuses any other content without granting it', async (t) => {
  const { node, world, paths } = await completedWorld(t);
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const request = { operationId: purchase.operationId, token: purchase.token }, address = world.wallet.getPublicAccount().address;
  const challenge = await world.service.issueApprovalChallenge({ ...request, address });
  const handoff = await world.service.approve({ ...request, challengeId: challenge.challengeId, signature: signAsBuyer(world, challenge.message) });
  const changed = structuredClone(handoff.payload);
  changed.content.to = `0x${'1'.repeat(64)}`;
  changed.content.data[1].args[0] = changed.content.to;
  const answer = await world.wallet.request({ method: 'sendTransaction', params: [changed] });
  assert.equal(answer.success, false);
  assert.equal(answer.error.code, 'user_rejected');
  const [create, other] = world.approver.seen;
  assert.equal(create.granted, true, 'the Agreement CREATE was granted');
  assert.deepEqual(other, { requestHash: sha256Hex(canonicalize(world.approver.contents[1])), granted: false });
  assert.equal(world.approver.contents[1].to, changed.content.to);
  assert.equal(world.approver.seen.length, world.approver.contents.length);
  assert.ok(!readBuyerEvents(paths.buyerEventsPath).some((frame) => frame.kind === 'approval-grant'), 'no grant was written');
  assert.equal(node.broadcasts.filter((tx) => tx.content.type === 'native').length, 0, 'nothing was paid');
  assert.equal(savedOperation(world, purchase.operationId).status, 'payment_handoff', 'the purchase did not complete');
});

test('the world refuses to open and closes what it opened when the buyer claim is not the wallet the composition opens', async (t) => {
  const { node, fixture } = await startedFixture(t);
  const paths = worldPaths(t), onClose = [], broadcasts = node.broadcasts.length;
  await assert.rejects(openCompletedBuyerWorld({ ...paths, fixture: { ...fixture, buyerClaim: rawSeedBuyer.claim }, now: () => NOW, node, onClose }),
    { name: 'TypeError', message: 'the buyer signer is not the composition wallet' });
  assert.deepEqual(onClose, ALL_FOUR);
  assert.deepEqual(openFiles(paths.dbPath, paths.journalPath), []);
  assert.equal(node.broadcasts.length, broadcasts);
  const world = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node });
  await world.close();
});

test('the one test seller starts the host on the qualified seller port and publishes its commitment through the real deployment gate', async (t) => {
  const { node, started, world } = await completedWorld(t);
  assert.equal(started.seller.claim, node.sellerPort.artifactAnchor.writer);
  assert.equal(started.seller.listing.seller.identity.presentedBy, started.seller.claim);
  const result = await driveCompletedPurchase(world);
  assert.equal(result.status, 'settled_verified');
  // The commitment's native write ran the gate's three qualification reads: before confirmTx and between confirmTx and broadcastTx.
  const commitWrite = node.reads.indexOf('confirmTx', node.reads.indexOf('broadcastTx') + 1);
  const confirm = commitWrite, broadcast = node.reads.indexOf('broadcastTx', confirm);
  assert.ok(node.reads.slice(0, confirm).lastIndexOf('getNetworkInfo') > node.reads.indexOf('broadcastTx'), 'the node build was read before the commitment confirmTx');
  assert.ok(node.reads.slice(confirm, broadcast).includes('getNetworkInfo'), 'and again between confirmTx and broadcastTx');

  await t.test('the kit fixture\'s raw-seed Listing and signer refuse the start at the agent\'s writer check', async (control) => {
    const other = sharedPurchaseNode();
    control.after(() => other.close());
    const draft = fixtureListing(rawSeedSeller, { now: NOW });
    delete draft.signature;
    draft.seller.publicEndpoint = FIXTURE_ENDPOINT;
    draft.offering.deliverable.expectedSizeBytes = started.seller.listing.offering.deliverable.expectedSizeBytes;
    const listing = await signComponentArtifact(draft, ARTIFACT_SEPARATORS.Listing, { signer: rawSeedSeller.claim, algorithm: 'ed25519', sign: rawSeedSeller.signBytes });
    const signer = { claim: rawSeedSeller.claim, sign: rawSeedSeller.signBytes, signBytes: rawSeedSeller.signBytes };
    Object.assign(signer, { integritySigner: integrityRoleOf(signer), readOnlyAnswerSigner: readOnlyRoleOf(signer) });
    await assert.rejects(other.startSellerHost(control, { listing, signer }), (error) => error instanceof TypeError && /belongs to another seller/.test(error.message));
  });
});

test('a seller request for the public address reaches the started host with the Listing\'s Host and every other target is refused before a connection opens', async (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const created = captureServers(t);
  const node = sharedPurchaseNode();
  t.after(() => node.close());
  assert.equal(node.sellerRoute, null, 'no route before the first start');
  const started = await node.startSellerHost(t);
  const seen = recordHostRequests(created, started), buyer = await completedWorldBuyer(), fixture = completedWorldFixture(started, buyer);
  const reach = reachSellerHost({ node, fixture }), authority = new URL(fixture.sellerPublicEndpoint).host;
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  const answer = await reach(`${fixture.sellerPublicEndpoint}/TEST-no-route`, init);
  assert.equal(answer.status, 404);
  assert.deepEqual(await answer.json(), { error: 'not_found' });
  assert.deepEqual(seen, [{ method: 'POST', path: '/TEST-no-route', host: authority }]);
  assert.equal((await reach(`${fixture.sellerPublicEndpoint}/TEST-no-route?x=1`, init)).status, 404);
  assert.deepEqual(seen.at(-1), { method: 'POST', path: '/TEST-no-route', host: authority });
  const access = { sellerEndpointProof: node.sellerEndpointProof, sellerRoute: node.sellerRoute };
  const viaAccess = reachSellerHost({ sellerAccess: access, fixture });
  assert.equal((await viaAccess(`${fixture.sellerPublicEndpoint}/TEST-access-route`, init)).status, 404);
  assert.deepEqual(seen.at(-1), { method: 'POST', path: '/TEST-access-route', host: authority }, 'the access route reaches the same host with the Listing\'s Host');
  const otherOrigin = { ...access, sellerRoute: Object.freeze({ ...access.sellerRoute, publicOrigin: 'https://other.example.invalid' }) };
  const refusals = [
    [() => viaAccess('https://other.example.invalid/TEST-no-route', init), 'seller request is not for the seller public endpoint'],
    [() => viaAccess(`${fixture.sellerPublicEndpoint}/TEST-no-route`, { ...init, headers: { host: '127.0.0.1' } }), 'seller request must not set Host'],
    [() => reachSellerHost({ sellerAccess: otherOrigin, fixture })(`${fixture.sellerPublicEndpoint}/TEST-no-route`, init), 'the seller host serves another public origin'],
    [() => reachSellerHost({ sellerAccess: { ...access, sellerRoute: null }, fixture })(`${fixture.sellerPublicEndpoint}/TEST-no-route`, init), 'the buyer world has no seller host'],
    [() => reach('https://other.example.invalid/TEST-no-route', init), 'seller request is not for the seller public endpoint'],
    [() => reach(`http://${authority}/TEST-no-route`, init), 'seller request is not for the seller public endpoint'],
    [() => reach(`https://user:pw@${authority}/TEST-no-route`, init), 'seller request is not for the seller public endpoint'],
    [() => reach({ toString: () => 'TEST not a url' }, init), 'seller request is not for the seller public endpoint'],
    [() => reach(`${fixture.sellerPublicEndpoint}/TEST-no-route`, { ...init, headers: { host: '127.0.0.1' } }), 'seller request must not set Host'],
    [() => reach(`${fixture.sellerPublicEndpoint}/TEST-no-route`, { ...init, headers: new Headers({ Host: authority }) }), 'seller request must not set Host'],
    [() => reachSellerHost({ node: sharedPurchaseNode(), fixture })(`${fixture.sellerPublicEndpoint}/TEST-no-route`, init), 'the buyer world has no seller host'],
    [() => reachSellerHost({ fixture })(`${fixture.sellerPublicEndpoint}/TEST-no-route`, init), 'the buyer world has no seller host'],
    [() => reachSellerHost({ node, fixture: { ...fixture, sellerPublicEndpoint: 'https://other.example.invalid' } })('https://other.example.invalid/TEST-no-route', init),
      'the seller host serves another public origin'],
  ];
  for (const [send, message] of refusals) {
    const count = seen.length;
    await assert.rejects(send(), { name: 'TypeError', message });
    assert.equal(seen.length, count, `${message}: nothing reached the host`);
  }
  const unparsable = await reach('TEST not a url', init).catch((error) => error);
  assert.ok(unparsable.cause instanceof TypeError, 'an unparsable target keeps the parse error as its cause');
  await node.close();
  assert.equal(node.sellerRoute, null, 'the route is cleared by the node\'s close');
  await assert.rejects(reach(`${fixture.sellerPublicEndpoint}/TEST-no-route`, init), { name: 'TypeError', message: 'the buyer world has no seller host' });
});

const CLIENT_PURCHASE = new URL('./client-purchase.mjs', import.meta.url).href, SHARED_NODE = new URL('./shared-purchase-node.mjs', import.meta.url).href;
const LISTENER_HOST = new URL('../../packages/dacs-seller/test/helpers/listener-host.mjs', import.meta.url).href;
const LOADER_OPTION = `--import=${new URL('./test-loader.mjs', import.meta.url).href}`;
const CHILD_DEADLINE_MS = 240_000;
// Each child uses the Base child pattern: a `t` whose cleanups run in reverse at the end, stdout for its protocol lines only.
const CHILD_FRAME = (body) => `import { createInterface } from 'node:readline';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
const cp = await import(${JSON.stringify(CLIENT_PURCHASE)});
const { sharedPurchaseNode } = await import(${JSON.stringify(SHARED_NODE)});
Date.now = () => cp.NOW;
const cleanups = [], t = { after: (cleanup) => cleanups.push(cleanup) };
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const plainFixture = ({ listing, listingPin, sellerClaim, sellerPublicEndpoint, buyerClaim }) => ({ listing, listingPin, sellerClaim, sellerPublicEndpoint, buyerClaim });
const digest = (fixture) => sha256Hex(canonicalize(plainFixture(fixture)));
const [dbPath, journalPath, buyerEventsPath, extra] = process.argv.slice(1);
try { ${body} } catch (error) { process.stderr.write(String(error?.stack ?? error)); process.exitCode = 1; }
finally { for (const cleanup of cleanups.reverse()) await cleanup(); }`;
const SERVING_CHILD = CHILD_FRAME(`
  const { key, cert } = JSON.parse((await import('node:fs')).readFileSync(extra, 'utf8'));
  const node = sharedPurchaseNode();
  t.after(() => node.close());
  const started = await node.startSellerHost(t);
  const served = await node.serve({ key, cert });
  t.after(() => served.close());
  const fixture = cp.completedWorldFixture(started, await cp.completedWorldBuyer());
  const world = await cp.openCompletedBuyerWorld({ dbPath, journalPath, buyerEventsPath, fixture, now: () => cp.NOW, node, buyerRpcEndpoint: served.endpoint });
  t.after(() => world.close());
  const result = await cp.driveCompletedPurchase(world);
  const { payment, paymentRecovery } = cp.protocolStatus(world, result);
  const pins = { buyer: cp.sellerAuthorityOf(world).built.settlement.pins.endpoint };
  await world.close();
  say({ endpoint: served.endpoint, operationId: result.operationId, token: result.token, status: result.status, paymentHash: result.paymentHash, receipts: { payment, paymentRecovery },
    pins, sellerAuthority: node.sellerAuthority, fixture: plainFixture(fixture), fixtureDigest: digest(fixture) });
  for await (const line of createInterface({ input: process.stdin })) if (line === 'counts') say({ broadcasts: node.broadcasts.length, requests: served.seen.requests, tlsClientErrors: served.seen.tlsClientErrors });`);
const RESUMING_CHILD = CHILD_FRAME(`
  const { fetchAsHost } = await import(${JSON.stringify(LISTENER_HOST)});
  const line = JSON.parse(extra), buyer = await cp.completedWorldBuyer();
  const fixture = { ...line.fixture, buyerFixtureIdentity: buyer.buyerFixtureIdentity, profileBinding: buyer.profileBinding, currentLocal: buyer.currentLocal, fetchAsHost };
  if (buyer.buyerClaim !== line.fixture.buyerClaim) { process.stderr.write('fixture_mismatch'); process.exit(2); }
  say({ fixtureDigest: digest(fixture), buyerClaim: buyer.buyerClaim });
  try {
    const world = await cp.openCompletedBuyerWorld({ dbPath, journalPath, buyerEventsPath, fixture, now: () => cp.NOW, buyerRpcEndpoint: line.endpoint, sellerAuthority: line.sellerAuthority });
    t.after(() => world.close());
    const resumed = await cp.resumeCompletedPurchase(world, line.operationId, line.token);
    const { payment, paymentRecovery } = cp.protocolStatus(world, line);
    say({ failed: false, resumed, receipts: { payment, paymentRecovery } });
  } catch (error) {
    const codes = [];
    for (let cause = error; cause; cause = cause.cause) codes.push(cause.code ?? null);
    say({ failed: true, codes });
  }`);

// Runs `entry` as a child process with `args`; resolves its stdout lines as they come, a writer to its stdin and its exit.
function startChild(entry, args, env) {
  const child = spawn(process.execPath, [LOADER_OPTION, '--input-type=module', '--eval', entry, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_DEADLINE_MS);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = new Promise((resolve) => child.on('exit', (code) => { clearTimeout(timer); resolve({ code, stderr }); }));
  const next = async () => { const { value, done } = await lines.next(); if (done) throw new Error(`the child ended early: ${(await exited).stderr}`); return JSON.parse(value); };
  return { next, send: (line) => child.stdin.write(`${line}\n`), end: () => child.stdin.end(), exited };
}

test('the world opens in a second process over the same three paths through the endpoint alone and resumes a finished purchase with no send', async (t) => {
  const { createLoopbackTestCa } = await import('../../packages/dacs-client/test/helpers/loopback-test-ca.mjs');
  const paths = worldPaths(t), pki = createLoopbackTestCa(paths.directory), leaf = pki.issue(Date.now() + 3_600_000);
  const caPath = join(paths.directory, 'ca.pem'), leafPath = join(paths.directory, 'leaf.json');
  writeFileSync(caPath, pki.ca, { mode: 0o600 });
  writeFileSync(leafPath, JSON.stringify({ key: leaf.key, cert: leaf.cert }), { mode: 0o600 });
  // The loader is passed to each child once, on its command line.
  const nodeOptions = (process.env.NODE_OPTIONS ?? '').split(' ').filter((option) => option && option !== LOADER_OPTION).join(' ');
  const trusted = { ...process.env, NODE_OPTIONS: nodeOptions, NODE_EXTRA_CA_CERTS: caPath };
  assert.equal(trusted.NODE_TLS_REJECT_UNAUTHORIZED, undefined, 'TLS verification stays on');
  const files = [paths.dbPath, paths.journalPath, paths.buyerEventsPath];

  const serving = startChild(SERVING_CHILD, [...files, leafPath], trusted);
  const line = await serving.next();
  const counts = async () => { serving.send('counts'); return serving.next(); };
  assert.equal(line.status, 'settled_verified');
  assert.equal(line.pins.buyer, line.endpoint, 'the serving world read through the served root');
  const beforeResume = await counts();
  assert.ok(beforeResume.requests > 0);

  const resuming = startChild(RESUMING_CHILD, [...files, JSON.stringify(line)], trusted);
  const resumeDigest = await resuming.next(), resumed = await resuming.next();
  assert.equal((await resuming.exited).code, 0);
  const afterResume = await counts();
  assert.deepEqual(resumeDigest, { fixtureDigest: line.fixtureDigest, buyerClaim: line.fixture.buyerClaim }, 'the resuming child rebuilt the same fixture');
  assert.equal(resumed.failed, false);
  assert.deepEqual({ status: resumed.resumed.status, paymentHash: resumed.resumed.paymentHash, receipts: resumed.receipts },
    { status: line.status, paymentHash: line.paymentHash, receipts: line.receipts });
  assert.ok(afterResume.requests > beforeResume.requests, 'the resume read the node through the served root');
  assert.equal(afterResume.broadcasts, beforeResume.broadcasts, 'the resume sent nothing');

  const untrustedEnv = { ...trusted };
  delete untrustedEnv.NODE_EXTRA_CA_CERTS;
  const untrusted = startChild(RESUMING_CHILD, [...files, JSON.stringify(line)], untrustedEnv);
  const untrustedDigest = await untrusted.next(), refused = await untrusted.next();
  assert.equal((await untrusted.exited).code, 0);
  const afterUntrusted = await counts();
  assert.equal(untrustedDigest.fixtureDigest, line.fixtureDigest);
  assert.equal(refused.failed, true);
  assert.ok(refused.codes.includes('SELF_SIGNED_CERT_IN_CHAIN'), `the untrusted root is refused: ${refused.codes}`);
  assert.equal(afterUntrusted.requests, afterResume.requests, 'no request reached the listener');
  assert.ok(afterUntrusted.tlsClientErrors > afterResume.tlsClientErrors, 'the handshake failed');
  serving.end();
  assert.equal((await serving.exited).code, 0);
});

test('a TP-1 seller authority of another binding is refused before anything opens', async (t) => {
  const { node, fixture } = await startedFixture(t);
  const paths = worldPaths(t), onClose = [], calls = node.calls.length;
  await assert.rejects(openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node, sellerAuthority: OTHER_TP1_LABEL, onClose }),
    { name: 'TypeError', message: 'sellerAuthority names another TP-1 binding' });
  assert.deepEqual(onClose, []);
  assert.deepEqual(openFiles(paths.dbPath, paths.journalPath), []);
  assert.deepEqual(sidecars(paths.dbPath, paths.journalPath), []);
  assert.equal(node.calls.length, calls, 'the node got no request');
});

test('an admitted TP-1 seller authority reaches the settlement transport, the seller transport and the commitment capability as the token with the binding, and the raw label string is refused for each', async (t) => {
  const node = sharedPurchaseNode({ sellerAuthority: APPROVED_TP1_SELLER_LABEL });
  const { started, world } = await completedWorld(t, { node, sellerAuthority: APPROVED_TP1_SELLER_LABEL });
  assert.equal(node.sellerPort.artifactAnchor.authority, APPROVED_TP1_SELLER_LABEL, 'the port\'s anchor keeps the raw label');
  assert.equal(started.seller.claim, node.sellerPort.artifactAnchor.writer);
  const { authority, binding, parts, built } = sellerAuthorityOf(world);
  assert.ok(isTp1AuthorityToken(authority));
  assert.equal(authority.label, tp1AuthorityLabel(binding));
  assert.equal(authority.label, node.sellerAuthority);
  for (const label of [built.commitment.authority, built.transport.declaration.authority, built.settlement.settlementPublication.authority, parts.anchor.authority]) assert.equal(label, authority.label);
  const result = await driveCompletedPurchase(world);
  assert.equal(result.status, 'settled_verified');
  for (const changes of [{ settlement: authority.label }, { transport: authority.label }, { commitment: authority.label }]) {
    assert.throws(() => sellerCapabilities({ settlement: authority, transport: authority, commitment: authority, ...changes }, parts), { code: 'authority_unbound' });
  }
  assert.throws(() => createDevnetDemoDeliveryCapability({ authority: node.sellerAuthority, anchor: node.sellerPort.artifactAnchor }), { code: 'authority_unbound' });
  await world.close();
  assert.throws(() => sellerAuthorityOf(world), { name: 'TypeError', message: 'the world is closed' });
  await started.host.close();
  const again = await node.startSellerHost(t);
  assert.notEqual(again.dataDirectory, started.dataDirectory, 'the second host has its own data directory');
  assert.ok(again.host.url, 'a second start on the same node admits its own token');
});

test('a malformed endpoint, request timeout or chain reader is refused after the open and the world closes what it had opened', async (t) => {
  const { node, fixture } = await startedFixture(t);
  const cases = [
    [{ buyerRpcEndpoint: `${node.endpoint}x` }, { code: 'transport_mismatch' }, ['journal', 'database']],
    [{ sellerRequestTimeoutMs: 999 }, { name: 'TypeError', message: 'sellerRequestTimeoutMs must be an integer from 1000 through 300000' }, ALL_FOUR],
    [{ sellerRequestTimeoutMs: 300001 }, { name: 'TypeError', message: 'sellerRequestTimeoutMs must be an integer from 1000 through 300000' }, ALL_FOUR],
    [{ sellerRequestTimeoutMs: 1000.5 }, { name: 'TypeError', message: 'sellerRequestTimeoutMs must be an integer from 1000 through 300000' }, ALL_FOUR],
    [{ chainFor: () => ({}) }, { name: 'TypeError', message: 'chainFor must return a chain reader' }, ALL_FOUR],
  ];
  for (const [changes, refusal, closed] of cases) {
    const paths = worldPaths(t), onClose = [], broadcasts = node.broadcasts.length;
    await assert.rejects(openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node, onClose, ...changes }), refusal);
    assert.deepEqual(onClose, closed);
    assert.deepEqual(openFiles(paths.dbPath, paths.journalPath), []);
    assert.deepEqual(sidecars(paths.dbPath, paths.journalPath), []);
    assert.ok(existsSync(paths.dbPath) && existsSync(paths.journalPath), 'the database and journal were created, then closed');
    assert.equal(existsSync(paths.buyerEventsPath), false, 'the event file opens last');
    assert.equal(node.broadcasts.length, broadcasts);
    const world = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node });
    await world.close();
  }
  for (const sellerRequestTimeoutMs of [1000, 300000]) {
    const world = await openCompletedBuyerWorld({ ...worldPaths(t), fixture, now: () => NOW, node, sellerRequestTimeoutMs });
    await world.close();
  }
  fetchThroughNode(t, node);
  const paths = worldPaths(t), onClose = [], failure = new Error('TEST endpoint proof refused'), proofs = [];
  const sellerAccess = { sellerEndpointProof: async (input) => { proofs.push(input); throw failure; }, sellerRoute: node.sellerRoute };
  await assert.rejects(openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, buyerRpcEndpoint: node.endpoint, sellerAuthority: node.sellerAuthority, sellerAccess, onClose }),
    (error) => error === failure);
  assert.equal(proofs.length, 1, 'the world without node asked its own proof once');
  assert.deepEqual(onClose, ALL_FOUR, 'a rejected proof closes what was opened, last to first');
  assert.deepEqual(openFiles(paths.dbPath, paths.journalPath), []);
  assert.deepEqual(sidecars(paths.dbPath, paths.journalPath), []);
});

test('the wire oracle uses the completed world\'s admission and live clock', async (t) => {
  const { node, fixture } = await startedFixture(t);
  const closedWorld = { name: 'TypeError', message: 'the world is closed' };
  let time = NOW;
  const now = () => time, forwarded = [], built = [];
  const protocolFor = (options) => { forwarded.push(options); built.push(createProtocolPurchases(options)); return built.at(-1); };
  const world = await openCompletedBuyerWorld({ ...worldPaths(t), fixture, now, node, protocolFor });
  t.after(() => world.close());
  const context = worldWireContext(world);
  assert.equal(forwarded.length, 1, 'the protocol was built once, through the given factory');
  assert.equal(world.protocol, built[0], 'the world serves the protocol the real public factory built');
  assert.equal(context.admission, forwarded[0].admission, 'the same admission object the factory got');
  assert.equal(context.now, forwarded[0].now, 'the same clock function the factory got');
  assert.equal(context.now, now, 'the clock is the one the world was given');
  assert.equal(context.admission.binding, sellerAuthorityOf(world).binding);
  assert.equal(worldWireContext(world), context, 'each call returns the same wrapper');
  assert.ok(Object.isFrozen(context), 'the wrapper is frozen');
  assert.deepEqual(Object.keys(context).sort(), ['admission', 'now']);
  time = NOW + 60_000;
  assert.equal(context.now(), NOW + 60_000, 'the clock is read live, not cached at open');

  const other = await openCompletedBuyerWorld({ ...worldPaths(t), fixture, now: () => NOW, node });
  const otherContext = worldWireContext(other);
  assert.notEqual(otherContext, context);
  assert.notEqual(otherContext.admission, context.admission, 'each world has its own admission');
  assert.notEqual(otherContext.now, context.now, 'and its own clock');
  for (const value of [undefined, null, {}, world.service, context]) assert.throws(() => worldWireContext(value), closedWorld);
  await other.close();
  assert.throws(() => worldWireContext(other), closedWorld, 'a closed world gives no context');
  assert.equal(worldWireContext(world), context, 'closing one world leaves the other');

  const malformedPaths = worldPaths(t), malformedClosed = [], calls = node.calls.length;
  await assert.rejects(openCompletedBuyerWorld({ ...malformedPaths, fixture, now, node, protocolFor: 'factory', onClose: malformedClosed }),
    { name: 'TypeError', message: 'protocolFor must be a function' });
  assert.deepEqual(malformedClosed, [], 'a malformed factory opens nothing');
  assert.equal(existsSync(malformedPaths.dbPath), false);
  assert.equal(node.calls.length, calls, 'and makes no node request');

  const throwingPaths = worldPaths(t), throwingClosed = [], failure = new Error('TEST protocol factory failed');
  await assert.rejects(openCompletedBuyerWorld({ ...throwingPaths, fixture, now, node, onClose: throwingClosed, protocolFor: () => { throw failure; } }), (error) => error === failure);
  assert.deepEqual(throwingClosed, ALL_FOUR, 'a throwing factory closes what was opened, last to first');
  assert.deepEqual(openFiles(throwingPaths.dbPath, throwingPaths.journalPath), []);
});
