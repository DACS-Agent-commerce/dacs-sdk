// A purchase through the client's public entries against the composed kit host. The harness loader sets only the client's hold
// constant; the real admission wrapper and the original actions run. The Base stand-in world still stops at its first
// incompatibility, as the index's current observation records; the completed world runs a purchase to a verified Deliverable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, contentHash, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { DEM_DELIVERY_CONTEXT_SOURCE } from '../../packages/dacs-client/src/index.mjs';
import { addressForClaim } from '../../packages/dacs-client/src/dacs/read-only-address.mjs';
import { deliverableAddress } from '../../packages/dacs-client/src/dacs/purchase-protocol.mjs';
import { createOperatorBuyerAccess } from '../../packages/dacs-seller/src/devnet-demo/buyer-access.mjs';
import { DEMOS_SR2_FIXTURE_RECEIPT } from '../../packages/dacs-seller/src/dacs/demos-sr2-adapter.mjs';
import { buyer as rawSeedBuyer, seller as rawSeedSeller } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { captureServers } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { mnemonicSigner } from '../../packages/dacs-seller/test/helpers/seller-wallet-session-world.mjs';
import { integrityRoleOf, readOnlyRoleOf } from '../../packages/dacs-seller/test/helpers/agent-signing.mjs';
import { enrolled } from '../../packages/dacs-seller/test/helpers/kit-wallet-session.mjs';
import { NOW, beginCompletedPurchase, buyerCommitmentReceipts, committedKitReads, completedWorld, completedWorldBuyer, completedWorldFixture, drivePurchase, driveCompletedPurchase,
  fetchThroughNode, openCompletedBuyerWorld, payCompletedPurchase, proofReadsOf, purchaseWorld, savedOperation, sellerAuthorityOf, sellerRequestsOf, sellerRoutesOf, signAsBuyer,
  submitCompletedAgreement, worldPaths } from './client-purchase.mjs';
import { composedKitHost } from './kit-host.mjs';
import { progressProblems, purchaseCaseOf } from './index-rules.mjs';
import { sharedPurchaseNode } from './shared-purchase-node.mjs';

const PRESENTATION_DOMAIN = 'dacs-bundle-presentation:v1:';
const PURCHASE_CASE = purchaseCaseOf(JSON.parse(readFileSync(new URL('./harness-index.json', import.meta.url), 'utf8')));
const { current: CURRENT } = PURCHASE_CASE;
const REQUEST_COUNTERS = ['begin', 'bootstrap', 'identity', 'contextChallenge', 'context', 'proposals', 'commitments', 'commitmentSignature', 'payments'];
const HOST_PATHS = ['bootstrap', 'identity', 'context', 'proposals', 'commitments'];
const nodeAnswer = (value) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
const nodeCallOf = (row) => row.body?.params?.[0];
const routeFor = (name) => DACS_SELLER_HTTP_PATHS[name] ?? name;
const posts = (world, name) => {
  const entries = sellerRequestsOf(world), routes = sellerRoutesOf(entries);
  return entries.filter((entry, index) => routes[index] === routeFor(name));
};
const answerOf = (entry) => JSON.parse(entry.text).result.answer;
// Each request the host saw, with the route it names.
const routesOfHost = (seen) => sellerRoutesOf(seen).map((route, index) => ({ ...seen[index], route }));
const buyerTransfers = (node, buyerAddress) => node.broadcasts.filter((tx) => tx.content.type === 'native' && tx.content.from === buyerAddress);
const paymentQuestions = (world) => world.approver.contents.filter((content) => content?.action === 'native DEM transfer');

test('the composed kit host reaches discovery and preserves the existing purchase assertions', async (t) => {
  // One clock for both sides: the client's portal capability also reads the real clock.
  t.mock.method(Date, 'now', () => NOW);
  const { fixture, host } = await composedKitHost(t, { delegatedSessions: true });
  const world = await purchaseWorld(t, { host, listing: fixture.listing });
  const sellerSignaturesBefore = fixture.signed.length;
  const { operation, identity, presentation, retained, failure } = await drivePurchase(world);

  // Active control: the Start read the host's own signed discovery document at the Listing's endpoint, apart from the seller POSTs.
  assert.deepEqual(world.discovery.reads.map(({ method, path, origin }) => ({ method, path, origin })), [{ method: 'GET', path: '/.well-known/dacs-seller.json', origin: fixture.listing.seller.publicEndpoint }]);
  assert.ok(discoverySignatures(fixture).some((payload) => payload.ready === true), 'the host signed a ready discovery document');

  // Control: the delegation and challenge steps ran for real. The wallet signed the returned delegation, the kit host issued the
  // challenge, and the presentation the wallet signed carries the kit's nonce.
  assert.equal(retained.id, operation.id);
  const kept = retained.state.protocol;
  assert.ok(identity.delegation.message.startsWith(DACS_SELLER_HTTP_DOMAINS.delegation), 'the first message is the delegation request');
  assert.equal(typeof kept.sessionDelegation.signature, 'string', 'the saved delegation is signed');
  assert.deepEqual(kept.sessionDelegation.payload, identity.delegation.payload);
  assert.ok(presentation.message.startsWith(PRESENTATION_DOMAIN), 'the second message is the presentation request');
  assert.equal(kept.identity.message, presentation.message, 'the retained state holds the presentation that was returned');
  const [challengeAnswer, ...laterChallenges] = world.challengeAnswers;
  assert.deepEqual(laterChallenges, [], 'one bootstrap answer');
  assert.equal(challengeAnswer.status, 200);
  assert.equal(challengeAnswer.signed, true);
  const issued = JSON.parse(challengeAnswer.text).sessionNonce;
  assert.equal(kept.challenge.sessionNonce, issued);
  assert.equal(kept.buyerBundle.sessionNonce, issued, 'the presentation carries the kit-issued nonce');

  // The first failing step and its request and wallet counters, exactly as the index records them, after the session begin,
  // bootstrap and identity ran once each. The seller answers the context command signed, and the buyer refuses the operator's
  // context input at the plan step. Every session answer is seller-signed, so the
  // index's count of seller signatures on the older wire path is not compared.
  assert.ok(failure, 'the purchase failed at its plan step');
  assert.deepEqual(world.contextFailures, [], 'the legacy context resolver reported no failed exchange');
  assert.deepEqual(world.contextAnswers.map(({ status, signed }) => ({ status, signed })), [{ status: 200, signed: true }], 'one signed context command answer');
  const routes = sellerRoutesOf(world.sellerRequests);
  const requests = Object.fromEntries(REQUEST_COUNTERS.map((name) => [name, routes.filter((route) => route === routeFor(name)).length]));
  assert.equal(world.sellerRequests.length, Object.values(requests).reduce((sum, count) => sum + count, 0), 'no seller request outside the counted routes');
  const { sellerSignatures, ...counters } = CURRENT.counters;
  assert.ok(fixture.signed.length - sellerSignaturesBefore >= sellerSignatures, 'the seller signed its answers');
  assert.deepEqual({ step: failure.step, code: failure.error.code, counters: { ...requests, walletEffects: world.native.writes.length + world.native.calls.length + world.chain.broadcasts } },
    { step: CURRENT.step, code: CURRENT.code, counters: { begin: 1, bootstrap: 1, identity: 1, ...counters } }, failure.error.message);
});

// The six progress rows of a finished run, as the index records them for its target flip.
function progressOf(world, node, result) {
  const operation = savedOperation(world, result.operationId), { delivery } = operation.state.protocol, requests = sellerRequestsOf(world);
  const routes = sellerRoutesOf(requests);
  const buyerAddress = world.wallet.getPublicAccount().address, seller = operation.terms.seller.claim, { listingId, version, contentHash: listingHash } = operation.terms.listing;
  const through = (count, walletEffects) => {
    const sent = requests.slice(0, count);
    return { sellerRoutes: sent.length, sellerSignatures: sent.filter((entry) => entry.signed).length, walletEffects };
  };
  const index = (name) => routes.findIndex((route) => route === routeFor(name)) + 1;
  const applied = node.broadcasts.filter((tx) => tx.content.from === buyerAddress).length;
  const row = (step, stage, source, counters) => ({ step, stage, source, counters });
  return [
    row('plan', 'agreement-signing', 'retained-agreement-plan', through(index('context'), 0)),
    row('agreement', 'agreement-anchored', 'authenticated-agreement-readback', through(index('commitments') - 1, applied - 1)),
    row('commitment', 'seller-committed', 'authenticated-commitment-readback', through(index('commitments'), applied - 1)),
    row('payment', 'payment-observed', 'verified-payment-observation', through(index('commitments'), applied)),
    row('payment-evidence', 'payment-evidenced', 'authenticated-payment-evidence-readback', through(requests.length, applied)),
    { ...row('deliverable', delivery.status, { kind: 'canonical-deliverable-readback', disposition: 'present', authenticated: true, logicalAddress: delivery.deliverableRef.anchor.locator,
      contentHash: delivery.deliverableRef.contentHash, writer: delivery.anchorReceipt.writer }, through(requests.length, applied)),
    purchase: { jobId: result.jobId, agreementHash: result.agreementHash, seller, listing: { listingId, version, contentHash: listingHash }, settlementId: delivery.report.settlementId,
      payloadHash: delivery.payloadHash },
    delivery: { deliverableRef: delivery.deliverableRef, anchorReceipt: delivery.anchorReceipt, report: delivery.report } },
  ];
}

test('a purchase through the public entries on the fixture node reaches a verified Deliverable', async (t) => {
  const created = captureServers(t);
  const { node, fixture, world, seen } = await completedWorld(t, { created });
  const result = await driveCompletedPurchase(world);
  const operation = savedOperation(world, result.operationId), kept = operation.state.protocol;

  assert.equal(result.status, 'settled_verified');
  assert.equal(result.checkpoint, 'delivery-ready');
  assert.equal(kept.stage, 'delivery-ready');
  assert.equal(kept.delivery.status, 'delivery-ready');
  assert.equal(PURCHASE_CASE.flippedBy, PURCHASE_CASE.owner, 'the index flips the case to its target');
  assert.deepEqual({ step: CURRENT.step, code: CURRENT.code }, { step: 'plan', code: 'agreement_context_held' }, 'the stand-in world\'s observation stays');
  assert.deepEqual(progressProblems(progressOf(world, node, result)), [], 'this run passes the progress checks the index flip carries');

  // The plan step went through the delegated chain: the session begin and bootstrap, then one context command whose answer the seller signed.
  const record = sellerRequestsOf(world), routes = sellerRoutesOf(record);
  assert.deepEqual(routes.slice(0, 2), ['begin', 'bootstrap'], 'the delegated start begins with the session begin and bootstrap');
  const [context, ...laterContexts] = posts(world, 'context');
  assert.deepEqual(laterContexts, [], 'one context request');
  assert.equal(context.status, 200);
  assert.ok(answerOf(context).value, 'the context answer carries the seller context');
  assert.equal(operation.terms.protocol.agreementContext, DEM_DELIVERY_CONTEXT_SOURCE);
  assert.equal(kept.agreementContext.source, DEM_DELIVERY_CONTEXT_SOURCE, 'the planned purchase kept the checked context');
  const knownRoutes = new Set([...Object.values(DACS_SELLER_HTTP_PATHS), 'begin', 'bootstrap', 'identity', 'commands']);
  assert.deepEqual(routes.filter((route) => !knownRoutes.has(route)), [], 'no discovery or other request was sent');
  assert.ok(record.every((entry) => entry.status !== 421), 'no request was sent with another Host');
  for (const name of ['begin', 'bootstrap', 'identity']) assert.equal(sellerRoutesOf(seen).filter((route) => route === name).length, 1, `the host saw one ${name}`);
  assert.deepEqual(seen.filter((entry) => [DACS_SELLER_HTTP_PATHS.contextChallenge, DACS_SELLER_HTTP_PATHS.context].includes(entry.path)), [],
    'no POST on the old context paths');

  // Every send reached the started host, with the Listing's authority as Host.
  const authority = new URL(fixture.sellerPublicEndpoint).host, hostRoutes = routesOfHost(seen);
  for (const name of HOST_PATHS) {
    const arrived = hostRoutes.filter((entry) => entry.route === routeFor(name) && entry.method === 'POST');
    assert.ok(arrived.length >= 1, `the host received a POST to ${name}`);
    assert.equal(arrived.length, posts(world, name).length, `every ${name} request the world sent reached the host`);
  }
  assert.ok(seen.every((entry) => entry.host === authority), 'every request carried the Listing\'s Host');

  // The payee the buyer prepared, planned, saved and paid is the Listing seller's own address.
  const payee = addressForClaim(fixture.sellerClaim);
  assert.equal(operation.terms.seller.payee, payee);
  assert.equal(kept.agreement.terms.payee, payee);
  assert.equal(kept.planned.draft.terms.payoutBindings[0].payeeAddress, payee);
  assert.equal(world.coordinates.get(result.operationId).target, payee);
  assert.equal(world.approver.contents[1].to, payee);

  // The Deliverable came from the payments answer's own pointer.
  const [payment] = posts(world, 'payments');
  assert.ok(answerOf(payment).publicSignedCreates?.[deliverableAddress(result.jobId)], 'the payments answer offers the signed Deliverable CREATE');
});

test('on the completed kit world, state and buyer-copy reads of a committed purchase carry its commitment evidence, are answered by the kit seller host after the Listing window ends, and use a newly fetched production proof with no call to the harness endpointProofFor', { timeout: 120_000 }, async (t) => {
  // The delegated seller verifies its own discovery bytes for each late read, using retained commitment evidence.
  let at = NOW, operationId, world;
  const clock = { now: () => at }, proofs = [], signing = await mnemonicSigner(), readOnly = readOnlyRoleOf(signing);
  const signer = { ...signing, integritySigner: integrityRoleOf(signing), readOnlyAnswerSigner: async (request) => {
    const role = await readOnly(request);
    return { claim: role.claim, sign: (bytes) => {
      if (request.purpose === 'discovery') proofs.push({ at, route: world && sellerRoutesOf(sellerRequestsOf(world)).at(-1), text: Buffer.from(bytes).toString('utf8') });
      return role.sign(bytes);
    } };
  } };
  const opened = await completedWorld(t, { clock, changes: { listingNotAfter: NOW + 600_000, now: clock.now, signer } });
  ({ world } = opened);
  const { started } = opened;
  const reads = committedKitReads(world, { beforeReads: () => { at = NOW + 660_000; }, beforePayment: () => { at = NOW; } });
  const drive = await driveCompletedPurchase(world, { onPrepared: (prepared) => { operationId = prepared.operationId; reads.onPrepared(prepared); } });
  const settled = await reads.settled;
  assert.equal(drive.checkpoint, 'delivery-ready', 'the purchase completed to a verified Deliverable');
  assert.ok(settled.at > started.seller.listing.validity.notAfter, 'the reads were sent after the Listing window ended');
  assert.deepEqual(sellerRoutesOf(settled.requests), [DACS_SELLER_HTTP_PATHS.state, DACS_SELLER_HTTP_PATHS.bundleBuyerCopy]);
  for (const entry of settled.requests) assert.equal(entry.signed, true, `the seller host signed its ${entry.path} answer`);
  assert.equal(settled.state.error, undefined, String(settled.state.error));
  // The seller holds no bundle yet, so its own buyer-copy answer may refuse; no refusal may come from the commitment or the proof.
  const refusedFor = [settled.state.error, settled.buyerCopy.error].flatMap((error) => [error?.code, error?.cause?.code]).filter(Boolean);
  for (const code of refusedFor) assert.ok(!/^commitment_|^continuation_commitment_|^discovery_/.test(code), `a read was refused for its commitment or proof: ${code}`);
  for (const route of [DACS_SELLER_HTTP_PATHS.state, DACS_SELLER_HTTP_PATHS.bundleBuyerCopy]) {
    const fresh = proofs.filter((proof) => proof.at === settled.at && proof.route === route);
    assert.ok(fresh.length > 0, `${route}: the seller freshly signed discovery bytes for its production proof`);
    assert.ok(fresh.every((proof) => proof.text.startsWith(DACS_SELLER_HTTP_DOMAINS.discovery)));
  }
  assert.equal(proofReadsOf(world).endpointProofCalls, 0, 'no proof came from endpointProofFor');
  // Each signed read names the purchase's own job, Agreement, seller-signed Listing pin and buyer: the continuation evidence the
  // wire authenticated against the retained commitment. The kept commitment tuple hashes to the hash its row stored.
  const operation = savedOperation(world, operationId), kept = operation.state.protocol;
  const { listingId, version, contentHash } = operation.terms.listing;
  const members = { jobId: operation.terms.protocol.jobId, agreementHash: kept.agreement.hash, buyer: kept.sessionDelegation.payload.buyer, listingPin: { listingId, version, contentHash } };
  assert.equal(sha256Hex(Buffer.from(kept.commitment.anchoredB64, 'base64')), kept.commitment.anchoredHash, 'the reads used the retained commitment tuple');
  for (const entry of settled.requests) {
    assert.equal(entry.path, DACS_SELLER_SESSION_PATHS.commands, 'the read used the delegated command route');
    const command = JSON.parse(entry.init.body), { envelope: { payload } } = JSON.parse(Buffer.from(entry.derived, 'base64url'));
    assert.equal(payload.path, command.body.route);
    assert.deepEqual({ path: payload.path, jobId: payload.jobId, agreementHash: payload.agreementHash, buyer: payload.buyer, listingPin: payload.listingPin },
      { path: command.body.route, ...members }, `${entry.path}: the signed read names the purchase's commitment, Agreement and Listing members`);
  }
  const [payment] = posts(world, 'payments');
  assert.deepEqual({ status: payment?.status, signed: payment?.signed }, { status: 200, signed: true }, 'the committed payment after the window was signed, sent and answered');
});

test('public buyer entries carry the saved Agreement plan through its exact native CREATE', async (t) => {
  const { node, world } = await completedWorld(t);
  const result = await driveCompletedPurchase(world);
  const { agreement } = savedOperation(world, result.operationId).state.protocol;
  const applied = node.applied.get(agreement.signedProjection.hash);
  assert.ok(applied, 'the saved signed CREATE is the one applied on the node');
  assert.equal(canonicalize(applied.content), canonicalize(agreement.signedProjection.content), 'the node applied the saved bytes');
  const op = applied.content.data[1];
  assert.equal(canonicalize(op.data), canonicalize(agreement.artifact), 'the CREATE carries the saved Agreement');
  const [signed] = world.approver.contents;
  assert.deepEqual({ programName: signed.programName, storageAddress: signed.storageAddress, contentHash: signed.contentHash },
    { programName: op.programName, storageAddress: applied.content.to, contentHash: agreement.hash }, 'the wallet signed the CREATE the plan saved');
});

test('the approval entry rechecks the chain identity and the handoff rechecks the seller commitment before a payment prompt', async (t) => {
  await t.test('the chain identity at the approval entry', async (leg) => {
    const { node, world } = await completedWorld(leg);
    const purchase = await beginCompletedPurchase(world);
    await submitCompletedAgreement(world, purchase);
    const asked = world.approver.seen.length, buyerAddress = world.wallet.getPublicAccount().address;
    node.reply = async (row) => {
      if (nodeCallOf(row)?.message !== 'getBlockByNumber' || nodeCallOf(row).data?.blockNumber !== 0) return undefined;
      return nodeAnswer({ result: 200, response: { number: 0, status: 'confirmed', hash: 'e'.repeat(64), content: {} }, require_reply: false, extra: null });
    };
    const refusal = await world.service.issueApprovalChallenge({ operationId: purchase.operationId, token: purchase.token, address: buyerAddress }).then(() => null, (error) => error);
    node.reply = null;
    // The entry's admission check reads the binding again first, and refuses a connection to another chain before the entry runs.
    assert.equal(refusal?.code, 'profile_not_admitted', `refused by the binding check: ${refusal?.cause?.code ?? refusal?.message}`);
    assert.ok(refusal.cause, 'the binding refusal is kept as the cause');
    assert.equal(savedOperation(world, purchase.operationId).status, 'awaiting_approval', 'nothing moved');
    assert.equal(world.approver.seen.length, asked, 'no wallet question was asked');
    assert.deepEqual(buyerTransfers(node, buyerAddress), []);
  });
  await t.test('the seller commitment at the handoff', async (leg) => {
    const { node, world } = await completedWorld(leg);
    const purchase = await beginCompletedPurchase(world);
    await submitCompletedAgreement(world, purchase);
    const asked = world.approver.seen.length, buyerAddress = world.wallet.getPublicAccount().address, request = { operationId: purchase.operationId, token: purchase.token };
    const challenge = await world.service.issueApprovalChallenge({ ...request, address: buyerAddress });
    const commitmentCreate = savedOperation(world, purchase.operationId).state.protocol.chainReadback[finalityCommitmentAddress(purchase.jobId)].hash;
    node.reply = async (row) => (nodeCallOf(row)?.message === 'getTxByHash' && nodeCallOf(row).data?.hash === commitmentCreate ? nodeAnswer({ result: 400, response: 'error' }) : undefined);
    const handoff = await world.service.approve({ ...request, challengeId: challenge.challengeId, signature: signAsBuyer(world, challenge.message) });
    node.reply = null;
    assert.equal(handoff.payload, null);
    assert.equal(handoff.refused, 'commitment_unverified');
    assert.equal(savedOperation(world, purchase.operationId).status, 'approved');
    assert.ok(world.ops.history(purchase.operationId).some((event) => event.type === 'handoff_refused'));
    assert.equal(world.coordinates.get(purchase.operationId), null, 'no coordinates were saved');
    assert.equal(world.approver.seen.length, asked, 'no wallet question was asked');
    assert.deepEqual(buyerTransfers(node, buyerAddress), []);
  });
});

test('one approved handoff saves exact coordinates before the wallet sees the payload', async (t) => {
  const { fixture, world } = await completedWorld(t);
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const wallet = world.wallet, calls = [];
  world.wallet = { request: (request) => { calls.push({ request, saved: world.coordinates.get(purchase.operationId) }); return wallet.request(request); } };
  const { handoff } = await payCompletedPurchase(world, purchase);
  const [{ request, saved }, ...later] = calls;
  assert.deepEqual(later, [], 'the wallet was asked once');
  assert.ok(saved, 'the coordinates were saved before the wallet call');
  const payee = addressForClaim(fixture.sellerClaim), { content } = handoff.payload;
  assert.deepEqual({ from: saved.from, expectedNonce: saved.expectedNonce, target: saved.target, amountOs: saved.amountOs },
    { from: content.from, expectedNonce: content.nonce, target: payee, amountOs: savedOperation(world, purchase.operationId).terms.price.amountOs });
  assert.deepEqual(saved.payload, request.params[0], 'the wallet got the saved payload');
  assert.deepEqual(saved.payload, handoff.payload, 'the payload approve returned is the saved one');
  const kept = savedOperation(world, purchase.operationId);
  for (const value of [kept.terms.seller.payee, kept.state.protocol.agreement.terms.payee, kept.state.protocol.planned.draft.terms.payoutBindings[0].payeeAddress, content.to,
    world.approver.contents[1].to]) assert.equal(value, payee);
});

test('the seller host reads the buyer\'s native payment evidence in source mode with the seller\'s own finality receipt labels', async (t) => {
  const { node, started, world } = await completedWorld(t);
  const result = await driveCompletedPurchase(world);
  const { paymentEvidence } = savedOperation(world, result.operationId).state.protocol;
  assert.equal(paymentEvidence.anchorReceipt.state, 'finalized');
  for (const [name, label] of Object.entries({ substrate: DEMOS_SR2_FIXTURE_RECEIPT.substrate, finalityProfile: DEMOS_SR2_FIXTURE_RECEIPT.finalityProfile, kind: DEMOS_SR2_FIXTURE_RECEIPT.evidenceKind })) {
    assert.notEqual(name === 'kind' ? paymentEvidence.anchorReceipt.evidence.kind : paymentEvidence.anchorReceipt[name], label, `the receipt's ${name} is not the fixture label`);
  }
  assert.ok(existsSync(join(started.dataDirectory, 'seller-payment-evidence.sqlite')), 'the production session journalled the evidence in the host\'s own directory');
  assert.equal(sellerAuthorityOf(world).built.settlement.pins.endpoint, node.endpoint, 'the buyer read the evidence over the shared node');
});

test('the seller host\'s job access lets the completed world\'s buyer reach the seller commitment and refuses the same purchase when its job has no retained buyer', async (t) => {
  await t.test('the job-aware access', async (run) => {
    const { node, world } = await completedWorld(run);
    const result = await driveCompletedPurchase(world);
    assert.equal(result.preIssueStage, 'seller-committed');
    assert.equal(result.status, 'settled_verified');
    const buyerAddress = world.wallet.getPublicAccount().address;
    assert.equal(node.buyerJobs.get(result.jobId), buyerAddress);
    assert.notEqual(buyerAddress, rawSeedBuyer.address);
  });
  await t.test('an access with no retained buyer', async (run) => {
    const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: () => null });
    const { node, world } = await completedWorld(run, { changes: { buyerAccess } });
    const purchase = await beginCompletedPurchase(world);
    await assert.rejects(submitCompletedAgreement(world, purchase).then(() => payCompletedPurchase(world, purchase)));
    assert.notEqual(savedOperation(world, purchase.operationId).state.protocol.stage, 'seller-committed');
    assert.equal(answerOf(posts(world, 'commitments').at(-1)).error, 'buyer_access_closed');
    assert.deepEqual(paymentQuestions(world), []);
    assert.deepEqual(buyerTransfers(node, world.wallet.getPublicAccount().address), []);
  });
});

test('a world without node makes its supplied proof once, at open', async (run) => {
  run.mock.method(Date, 'now', () => NOW);
  const node = sharedPurchaseNode();
  run.after(() => node.close());
  const started = await node.startSellerHost(run), buyer = await completedWorldBuyer(), fixture = completedWorldFixture(started, buyer);
  fetchThroughNode(run, node);
  const proofs = [], sellerEndpointProof = (input) => { proofs.push(input); return node.sellerEndpointProof(input); };
  const world = await openCompletedBuyerWorld({ ...worldPaths(run), fixture, now: () => NOW, buyerRpcEndpoint: node.endpoint, sellerAuthority: node.sellerAuthority,
    sellerAccess: { sellerEndpointProof, sellerRoute: node.sellerRoute } });
  run.after(() => world.close());
  const { binding, parts } = sellerAuthorityOf(world), [input] = proofs;
  assert.equal(proofs.length, 1, 'the proof was made at open');
  assert.equal(input.binding, binding, 'under the composition binding');
  assert.deepEqual(input.local, parts.owner.currentLocal(), 'and its current local state');
  assert.deepEqual({ listingPin: input.listingPin, publicEndpoint: input.publicEndpoint, now: input.now }, { listingPin: fixture.listingPin, publicEndpoint: fixture.sellerPublicEndpoint, now: NOW });
  assert.equal(typeof input.readCommitmentReceipt, 'function', 'with the buyer\'s commitment receipt reader');
  // The seller side admits this buyer and its job, as a world with node does on its own.
  node.buyerEnrollment.entries.set(buyer.buyerClaim, [enrolled(buyer.buyerClaim)]);
  const address = world.wallet.getPublicAccount().address;
  await beginCompletedPurchase(world, { onPrepared: ({ operationId }) => node.buyerJobs.set(savedOperation(world, operationId).terms.protocol.jobId, address) });
  const [context] = posts(world, 'context');
  assert.equal(context?.status, 200, 'the plan reached the seller through the supplied route');
  assert.ok(answerOf(context).value, 'the seller answered the context command');
  assert.equal(proofs.length, 1, 'later seller requests make no second proof');
});

test('the buyer does not approve or pay when the seller offers no signed commitment', async (t) => {
  await t.test('the product path', async (run) => {
    const { node, world } = await completedWorld(run, { changes: { publishSignedCreates: false } });
    const purchase = await beginCompletedPurchase(world);
    await assert.rejects(submitCompletedAgreement(world, purchase).then(() => payCompletedPurchase(world, purchase)));
    const commit = posts(world, 'commitments').at(-1);
    assert.equal(answerOf(commit).publicSignedCreates, undefined, 'the commit answer offers no signed CREATE');
    const kept = savedOperation(world, purchase.operationId).state.protocol;
    assert.equal(kept.commitment, undefined);
    assert.equal(kept.chainReadback?.[finalityCommitmentAddress(purchase.jobId)], undefined);
    assert.notEqual(savedOperation(world, purchase.operationId).status, 'approved');
    assert.deepEqual(buyerTransfers(node, world.wallet.getPublicAccount().address), []);
    assert.deepEqual(posts(world, 'payments'), []);
  });
  await t.test('the reader alone', async () => {
    const calls = [];
    let answer = 'valid';
    const recording = { verifyReceipt: async (input) => { calls.push(input); return answer; } };
    const receipts = buyerCommitmentReceipts({ sourceCapability: null, now: () => NOW, sellerClaim: rawSeedSeller.claim, chainIdentity: 'c'.repeat(64), adapter: recording });
    const jobId = '01KSR49200VG6P2ARHHFV104M9', address = finalityCommitmentAddress(jobId), record = { jobId, TEST: 'commitment' };
    const anchored = { record, nativeAddress: 'stor-TEST', anchorTxRef: {}, anchorReceipt: { TEST: 'receipt' } };
    const created = { hash: 'a'.repeat(64), content: { TEST: 'create' }, signature: { type: 'ed25519', data: 'TEST' }, status: 'confirmed' };
    assert.equal(await receipts.reader(anchored), 'indeterminate');
    assert.equal(calls.length, 0, 'no entry reads nothing');
    receipts.keep({ terms: { protocol: { jobId } }, state: { protocol: { chainReadback: { [address]: created } } } });
    for (const value of ['valid', 'invalid', 'indeterminate']) {
      answer = value;
      assert.equal(await receipts.reader(anchored), value, 'the adapter\'s verdict is returned unchanged');
    }
    assert.deepEqual(Object.keys(calls[0]).sort(), ['artifact', 'artifactKind', 'expectedWriter', 'logicalAddress', 'receipt', 'receiptContentHash', 'signedProjection']);
    assert.deepEqual(calls[0], { receipt: anchored.anchorReceipt, logicalAddress: address, artifact: record, expectedWriter: rawSeedSeller.claim, artifactKind: 'FinalityCommitmentRecord',
      receiptContentHash: contentHash(record), signedProjection: { hash: created.hash, content: created.content, signature: created.signature } });
    receipts.keep({ terms: { protocol: { jobId } }, state: { protocol: { chainReadback: {} } } });
    assert.equal(await receipts.reader(anchored), 'indeterminate', 'a row without the CREATE leaves no entry');
    assert.equal(Object.getOwnPropertyDescriptor(receipts.reader, 'chainIdentity').value, 'c'.repeat(64));
    assert.throws(() => buyerCommitmentReceipts({ sourceCapability: null, now: () => NOW, sellerClaim: rawSeedSeller.claim, chainIdentity: 'c'.repeat(64), adapter: {} }),
      { name: 'TypeError', message: 'an SR-2 adapter with verifyReceipt is required' });
  });
});

test('the buyer checks the commitment receipt itself, on its own node reads', async (t) => {
  await t.test('a withdrawn commitment after the payment', async (run) => {
    const { node, world, seen } = await completedWorld(run, { created: captureServers(run) });
    const buyerAddress = () => world.wallet.getPublicAccount().address;
    const purchase = await beginCompletedPurchase(world);
    await submitCompletedAgreement(world, purchase);
    const commitmentCreate = savedOperation(world, purchase.operationId).state.protocol.chainReadback[finalityCommitmentAddress(purchase.jobId)].hash;
    // From the payment's broadcast on, the node no longer finds the commitment CREATE.
    node.reply = async (row) => (buyerTransfers(node, buyerAddress()).length > 0 && nodeCallOf(row)?.message === 'getTxByHash' && nodeCallOf(row).data?.hash === commitmentCreate
      ? nodeAnswer({ result: 400, response: 'error' }) : undefined);
    await payAndRecheck(world, purchase);
    assert.equal(buyerTransfers(node, buyerAddress()).length, 1, 'the payment was broadcast once');
    assert.deepEqual(posts(world, 'payments'), [], 'the payments request was never sent');
    assert.deepEqual(routesOfHost(seen).filter((entry) => entry.route === routeFor('payments')), []);
    assert.notEqual(savedOperation(world, purchase.operationId).state.protocol.stage, 'delivery-ready');
    // The refusal is the buyer's own, before any payments command was saved.
    assert.ok(world.ops.history(purchase.operationId).some((event) => event.type === 'protocol_native-evidence' && event.data.code === 'commitment_unverified'));
    assert.deepEqual(Object.values(savedOperation(world, purchase.operationId).state.protocol.delegatedCommandHandoffs).filter((entry) => entry.route === routeFor('payments')), []);
  });
  await t.test('the seller port closed after the payment', async (run) => {
    const { node, world, seen, fixture } = await completedWorld(run, { created: captureServers(run) });
    const buyerAddress = world.wallet.getPublicAccount().address;
    let closing = null;
    node.reply = async (row) => {
      if (nodeCallOf(row)?.extra === 'broadcastTx' && nodeCallOf(row).data.response.data.transaction.content.from === buyerAddress
        && nodeCallOf(row).data.response.data.transaction.content.type === 'native') closing ??= node.sellerPort.close();
      await closing;
      return undefined;
    };
    const purchase = await beginCompletedPurchase(world);
    await submitCompletedAgreement(world, purchase);
    const { sent } = await payCompletedPurchase(world, purchase);
    await world.service.reportWalletResult({ operationId: purchase.operationId, token: purchase.token, txHash: sent.data.hash }).catch(() => null);
    const arrived = routesOfHost(seen).filter((entry) => entry.route === routeFor('payments'));
    assert.ok(arrived.length >= 1, 'the buyer\'s own reader let the payments request go to the host');
    assert.ok(arrived.every((entry) => entry.host === new URL(fixture.sellerPublicEndpoint).host));
    assert.notEqual(savedOperation(world, purchase.operationId).state.protocol.stage, 'delivery-ready');
  });
});

// Pays a submitted purchase once, reports the wallet's answer and rechecks it a few times; refusals are left to the caller's assertions.
async function payAndRecheck(world, purchase) {
  const { sent } = await payCompletedPurchase(world, purchase);
  const request = { operationId: purchase.operationId, token: purchase.token };
  await world.service.reportWalletResult({ ...request, txHash: sent.data.hash }).catch(() => null);
  for (let attempt = 0; attempt < 3; attempt++) await world.service.protocolRecheck(request).catch(() => null);
}

// The seller's signatures over discovery documents, in the order it made them.
const discoverySignatures = (fixture) => fixture.signed.filter((text) => text.startsWith(DACS_SELLER_HTTP_DOMAINS.discovery)).map((text) => JSON.parse(text.slice(DACS_SELLER_HTTP_DOMAINS.discovery.length)));

test('a seller readiness change gives the next discovery GET newly signed `ready` bytes and refuses a new purchase before signing when false', async (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const { fixture, host, dataDirectory } = await composedKitHost(t, { delegatedSessions: true });
  // Each buyer world prepares one purchase and runs its delegated begin; the identity step then reads discovery.
  const start = async (world) => {
    const { operation } = await world.prepare();
    const token = world.ops.handoffTokenFor(operation.id), request = { operationId: operation.id, token };
    const signText = (text) => `0x${rawSeedBuyer.signBytes(Buffer.from(text, 'utf8')).toString('hex')}`;
    const begin = await world.service.agreementBeginRequest({ ...request, address: rawSeedBuyer.address });
    await world.service.agreementBeginAccept({ ...request, buyerProofSignature: signText(begin.message) });
    return { world, operation, request };
  };
  const identity = (started) => started.world.service.agreementIdentity({ ...started.request, address: rawSeedBuyer.address })
    .then(() => undefined, (refusal) => refusal);
  const first = await purchaseWorld(t, { host, listing: fixture.listing });
  const firstStarted = await start(first);
  assert.equal(await identity(firstStarted), undefined, 'a ready seller: the purchase reaches its delegation message');
  const next = await purchaseWorld(t, { host, listing: fixture.listing });
  const nextStarted = await start(next);
  // The operator's stop file holds the host's readiness, so its next discovery document is signed again with ready false.
  writeFileSync(join(dataDirectory, 'KILL'), '');
  const refused = await identity(nextStarted);
  assert.equal(refused?.code, 'seller_not_ready');
  assert.deepEqual([first.discovery.reads.length, next.discovery.reads.length], [1, 1]);
  assert.deepEqual(discoverySignatures(fixture).map((payload) => payload.ready), [true, false], 'the next read carries newly signed ready:false bytes');
  assert.equal(next.ops.get('TEST-buyer', nextStarted.operation.id).state.protocol.delegationMessage, undefined, 'no wallet delegation message for the refused purchase');
});
