// The seller side of the completed world: the test producer that admits the buyer from its own verified context request, the
// Agreement reader over the shared node's applied CREATE, a context retry through the host, and what closing the node revokes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { createDemDeliveryContext, demDeliveryContextHost } from '../../packages/dacs-seller/src/dacs/dem-delivery-context-consumer.mjs';
import { KIT_TP1_VET_MODE } from '../../packages/dacs-seller/test/helpers/seller-vet-mode.mjs';
import { JOB, NOW, buyer as walletA, testWallet } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { captureServers } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { mnemonicSigner } from '../../packages/dacs-seller/test/helpers/seller-wallet-session-world.mjs';
import { assertUnsigned } from '../../packages/dacs-seller/test/helpers/undecided-answer.mjs';
import { fixtureIdentityBundle, fixtureListing } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { beginCompletedPurchase, completedWorld, driveCompletedPurchase, reachSellerHost, recordHostRequests, savedOperation, sellerRequestsOf, sellerRoutesOf,
  submitCompletedAgreement } from './client-purchase.mjs';
import { HELD_CONTEXT, sellerContextProducer } from './seller-context-producer.mjs';
import { agreementAnchorOver } from './shared-purchase-node.mjs';

const walletB = testWallet(13);
// The requests on the route `name`, a delegated command counted by the route its body carries.
const onRoute = (entries, name) => { const routes = sellerRoutesOf(entries); return entries.filter((_entry, index) => routes[index] === DACS_SELLER_HTTP_PATHS[name]); };
const posts = (world, name) => onRoute(sellerRequestsOf(world), name);
const hostPosts = (seen, name) => onRoute(seen, name).filter((entry) => entry.method === 'POST');
// The seller's answer inside a command's answer body.
const answerOf = (entry) => JSON.parse(entry.text).result.answer;
// An answer as the buyer received it, for the check of an undecided one.
const received = (entry) => ({ ...entry, json: JSON.parse(entry.text), peer: entry.signed || null });
const paymentQuestions = (world) => world.approver.contents.filter((content) => content?.action === 'native DEM transfer');
const nativeTransfers = (node) => node.broadcasts.filter((tx) => tx.content.type === 'native');
const hostOptions = () => ({ writable: () => true, signal: new AbortController().signal });

test('the seller host admits the completed world\'s buyer through its own test producer and refuses the same proposal when the producer is removed', async (t) => {
  await t.test('the producer in place', async (run) => {
    const { world, seen, fixture } = await completedWorld(run, { created: captureServers(run) });
    assert.equal((await driveCompletedPurchase(world)).status, 'settled_verified');
    const [proposal, ...moreProposals] = posts(world, 'proposals'), [commitment] = posts(world, 'commitments');
    assert.deepEqual(moreProposals, []);
    assert.equal(proposal.status, 200);
    assert.ok(commitment, 'then the commitment request');
    assert.equal(posts(world, 'context')[0].status, 200);
    const routes = sellerRoutesOf(seen), named = [DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.commitments];
    const arrived = seen.filter((_entry, index) => named.includes(routes[index]));
    assert.deepEqual(routes.filter((route) => named.includes(route)).slice(0, 2), named, 'the host saw the proposal, then the commitment');
    assert.ok(arrived.every((entry) => entry.host === new URL(fixture.sellerPublicEndpoint).host));
  });
  await t.test('the producer removed', async (run) => {
    const p = sellerContextProducer({ now: () => NOW, seller: await mnemonicSigner() });
    const demDeliveryContext = createDemDeliveryContext({ authority: 'TEST-admission', vetMode: KIT_TP1_VET_MODE, resolveBuyer: p.resolveBuyer, resolveSeller: async () => structuredClone(HELD_CONTEXT),
      recoverBuyer: p.recoverBuyer, resumableBuyer: p.resumableBuyer, bindRetainedScope: p.bindRetainedScope });
    const { node, world, seen, fixture } = await completedWorld(run, { created: captureServers(run), changes: { demDeliveryContext, sessionAdmission: p.sessionAdmission } });
    p.useListing(fixture.listing);
    await assert.rejects(driveCompletedPurchase(world));
    assert.equal(posts(world, 'context')[0].status, 200, 'the buyer\'s own context step still passes');
    const proposal = posts(world, 'proposals').at(-1);
    assert.deepEqual({ disposition: answerOf(proposal).disposition, reason: answerOf(proposal).reason }, HELD_CONTEXT, 'the proposal is held for want of a seller context');
    assert.deepEqual(posts(world, 'commitments'), []);
    assert.ok(hostPosts(seen, 'proposals').length >= 1);
    assert.deepEqual(hostPosts(seen, 'commitments'), []);
    assert.deepEqual(paymentQuestions(world), []);
    assert.deepEqual(nativeTransfers(node), []);
  });
});

test('the seller test producer refuses a bundle whose claim is not the request signer and writes no record', async () => {
  const seller = await mnemonicSigner(), listing = fixtureListing(seller, { now: NOW });
  const p = sellerContextProducer({ now: () => NOW, seller });
  p.useListing(listing);
  assert.deepEqual(p.retained().records, [], 'nothing before a request');
  const scope = { jobId: JOB, buyer: walletA.claim, generatedAt: NOW };
  const ofOther = fixtureIdentityBundle(walletB, NOW - 1000);
  const own = fixtureIdentityBundle(walletA, NOW - 1000), earlier = fixtureIdentityBundle(walletA, NOW - 2000);
  const unsigned = { ...own, presentation: structuredClone(earlier.presentation) };
  for (const [label, bundle] of [['a bundle presented by another wallet', ofOther], ['a bundle whose signature is another bundle\'s', unsigned]]) {
    assert.deepEqual(await p.resolveBuyer({ scope, buyerIdentityBundle: bundle }, hostOptions()), HELD_CONTEXT, `${label} is held`);
    assert.deepEqual(p.retained().records, [], `${label} writes no record`);
    assert.deepEqual(await p.resolveSeller({ jobId: JOB, buyerIdentityBundle: bundle, generatedAt: NOW }), HELD_CONTEXT);
  }
  const answer = await p.resolveBuyer({ scope, buyerIdentityBundle: own }, hostOptions());
  assert.equal(answer.disposition, 'present', 'control: the signer\'s own bundle is admitted');
  assert.deepEqual(Object.keys(answer.value.input).sort(), ['buyer', 'generatedAt', 'jobId', 'payoutBindings', 'selectedRail', 'seller', 'verifiedListing']);
  assert.equal(p.retained().records.length, 2, 'both Vet records were made from the request');
  assert.equal((await p.resolveSeller({ jobId: JOB, buyerIdentityBundle: own, generatedAt: NOW })).disposition, 'present');
  assert.equal(identityBundleHash(answer.value.input.buyer.identityBundle), identityBundleHash(own));
});

test('the seller commitment passes the Agreement read for the completed world\'s buyer and answers not anchored when the reader is removed or the CREATE is not applied', async (t) => {
  await t.test('the reader over the shared node', async (run) => {
    const { node, world } = await completedWorld(run);
    const result = await driveCompletedPurchase(world);
    assert.equal(result.preIssueStage, 'seller-committed');
    assert.equal(posts(world, 'commitments').at(-1).status, 200);
    assert.ok([...node.applied.values()].some((tx) => tx.content.data?.[1]?.metadata?.artifactKind === 'Agreement'), 'the buyer\'s CREATE is applied');
  });
  for (const [label, agreementAnchor] of [['the reader removed', { source: 'TEST-native-agreement', readAgreement: async () => ({ disposition: 'absent' }) }],
    ['the CREATE not applied', agreementAnchorOver({ applied: new Map() })]]) {
    await t.test(label, async (run) => {
      let reads = 0;
      const readAgreement = (query) => { reads++; return agreementAnchor.readAgreement(query); };
      const { node, world } = await completedWorld(run, { changes: { agreementAnchor: { ...agreementAnchor, readAgreement } } });
      const purchase = await beginCompletedPurchase(world);
      await assert.rejects(submitCompletedAgreement(world, purchase).then(() => driveRest(world, purchase)));
      assert.ok(reads > 0, 'refused at the Agreement read, after the job access passed');
      assertUnsigned(received(posts(world, 'commitments').at(-1)), 'the refusal of an Agreement that is not anchored');
      assert.deepEqual(Object.values(savedOperation(world, purchase.operationId).state.protocol.delegatedCommandHandoffs).filter((entry) => entry.route === DACS_SELLER_HTTP_PATHS.commitments && entry.refusal !== undefined), [], 'the buyer saves no refusal');
      assert.equal(node.buyerJobs.get(purchase.jobId), world.wallet.getPublicAccount().address);
      assert.notEqual(savedOperation(world, purchase.operationId).state.protocol.stage, 'seller-committed');
      assert.deepEqual(paymentQuestions(world), []);
      assert.deepEqual(nativeTransfers(node), []);
    });
  }
});

// A submitted purchase that has no seller commitment cannot be approved.
const driveRest = (world, purchase) => world.service.issueApprovalChallenge({ operationId: purchase.operationId, token: purchase.token, address: world.wallet.getPublicAccount().address });

test('the seller Agreement reader refuses a CREATE written by another wallet, a wrong hash and a failed signature, and answers present only for the buyer\'s own applied CREATE', async (t) => {
  const { node, world } = await completedWorld(t);
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const logicalAddress = fixedPriceAgreementLogicalAddress(purchase.jobId), writer = `did:demos:agent:${world.wallet.getPublicAccount().address.slice(2)}`;
  const entry = [...node.applied.values()].find((tx) => tx.content.data?.[1]?.metadata?.logicalAddress === logicalAddress);
  const reader = agreementAnchorOver(node), query = { logicalAddress, writer, agreementHash: purchase.agreementHash };
  const present = await reader.readAgreement(query);
  assert.equal(present.disposition, 'present');
  assert.equal(contentHash(present.artifact), purchase.agreementHash);
  assert.equal((await reader.readAgreement({ ...query, signedProjection: { hash: entry.hash } })).disposition, 'present');
  const rejected = { disposition: 'rejected' };
  assert.deepEqual(await reader.readAgreement({ ...query, writer: walletB.claim }), rejected, 'another writer');
  assert.deepEqual(await reader.readAgreement({ ...query, agreementHash: '0'.repeat(64) }), rejected, 'another hash');
  assert.deepEqual(await reader.readAgreement({ ...query, signedProjection: { hash: '0'.repeat(64) } }), rejected, 'another signed projection');
  const forged = structuredClone(entry);
  forged.signature.data = `0x${'5'.repeat(128)}`;
  const forgedNode = { endpoint: node.endpoint, fetch: node.fetch, blockOf: node.blockOf, applied: new Map([[forged.hash, forged]]) };
  assert.deepEqual(await agreementAnchorOver(forgedNode).readAgreement(query), rejected, 'a failed signature');
  assert.deepEqual(await reader.readAgreement({ ...query, logicalAddress: fixedPriceAgreementLogicalAddress(JOB) }), { disposition: 'absent' });
});

test('a retried context request for the same job replays the stored outcome after the seller reads its records back, and refuses when they cannot be read back', async (t) => {
  const created = captureServers(t);
  const { node, started, world, seen, fixture } = await completedWorld(t, { created });
  const reach = reachSellerHost({ node, fixture }), p = node.sellerProducer, authority = new URL(fixture.sellerPublicEndpoint).host;
  await beginCompletedPurchase(world);
  const [context] = posts(world, 'context');
  const before = p.retained(), ref = answerOf(context).value.input.buyer.vetRecordRef;
  // Each retry is the same context command for the same job under a request ID of its own, so it reaches the seller's context route.
  let retries = 0;
  const retry = async () => {
    const { capability, scope, delegation, body } = JSON.parse(context.init.body);
    const unhashed = { capability, requestId: `00000000-0000-4000-8000-${String(++retries).padStart(12, '0')}`, scope, delegation, body };
    const answer = await reach(context.url, { ...context.init, body: canonicalize({ ...unhashed, bodyHash: sha256Hex(canonicalize(unhashed)) }) });
    return { status: answer.status, signed: answer.headers.has(DACS_SELLER_HTTP_HEADER), text: await answer.text() };
  };
  const replayed = async () => { const { text, ...answer } = await retry(); return { ...answer, answer: answerOf({ text }) }; };

  const first = await replayed();
  assert.deepEqual(first, { status: context.status, signed: true, answer: answerOf(context) }, 'the retry replays the stored answer');
  assert.deepEqual(p.retained(), before, 'no Vet record was added');
  assert.deepEqual(hostPosts(seen, 'context').map((entry) => entry.host), [authority, authority], 'the first request and the retry reached the host');

  await started.host.close();
  const again = await node.startSellerHost(t, { dataDirectory: started.dataDirectory, journalMode: 'open' });
  assert.equal(new URL(again.host.url).protocol, 'http:', 'the restarted host listens');
  assert.equal(node.sellerProducer, p, 'the node keeps its one producer');
  assert.equal(node.sellerRoute.url, again.host.url);
  const seenAgain = recordHostRequests(created, again), seenBefore = seen.length;
  assert.deepEqual(await replayed(), first, 'the restarted host replays the same answer');
  assert.deepEqual(p.retained(), before);
  assert.deepEqual(hostPosts(seenAgain, 'context').map((entry) => entry.host), [authority]);
  assert.equal(seen.length, seenBefore, 'the first host got nothing more');

  p.forgetVetRecord(ref);
  assertUnsigned(received(await retry()), 'the refusal of a source that cannot be read');
  assert.deepEqual(p.retained(), before, 'nothing was written');

  await again.host.close();
  await assert.rejects(node.startSellerHost(t, { dataDirectory: started.dataDirectory, journalMode: 'create' }), { code: 'journal-exists' });
});

test('closing the shared node revokes every capability it gave out', async (t) => {
  const created = captureServers(t);
  const { node, world, seen, fixture, buyer } = await completedWorld(t, { created });
  await beginCompletedPurchase(world);
  const proof = node.sellerEndpointProof, producer = node.sellerProducer, port = node.sellerPort, reach = reachSellerHost({ node, fixture });
  const view = demDeliveryContextHost(producer.capability), [context] = posts(world, 'context');
  const ref = answerOf(context).value.input.buyer.vetRecordRef, body = JSON.parse(context.init.body).body.payload;
  const retained = producer.retained(), broadcasts = node.broadcasts.length, calls = node.calls.length, arrived = seen.length;
  await node.close();
  await node.close();

  const closedProducer = { name: 'TypeError', message: 'the seller context producer is closed' };
  await assert.rejects(proof({ binding: buyer.profileBinding, local: buyer.currentLocal(), listingPin: fixture.listingPin, publicEndpoint: fixture.sellerPublicEndpoint, now: NOW }),
    { name: 'TypeError', message: 'the seller endpoint signer is closed' });
  await assert.rejects(reach(context.url, context.init), { name: 'TypeError', message: 'the buyer world has no seller host' });
  for (const call of [() => view.resolveBuyer({}, hostOptions()), () => view.recoverBuyer({}, hostOptions()), () => view.resumableBuyer({}, hostOptions()),
    () => view.bindRetainedScope(() => undefined), () => producer.recoverBuyer(body, hostOptions()), () => producer.resumableBuyer(body), () => producer.bindRetainedScope(),
    () => producer.sessionAdmission.resolveVetRecord({ ref }), () => producer.useListing(fixture.listing), () => producer.forgetVetRecord(ref)]) {
    await assert.rejects(async () => call(), closedProducer);
  }
  const anchored = { record: { jobId: 'TEST' }, nativeAddress: 'stor-TEST', anchorTxRef: {}, anchorReceipt: {} };
  for (const call of [() => port.readCommitmentReceipt(anchored, {}), () => port.observePayment({}), () => port.runCreate({}, async () => null),
    () => port.artifactAnchor.retainedSignedCreate({ logicalAddress: finalityCommitmentAddress(JOB), artifactKind: 'FinalityCommitmentRecord' })]) {
    await assert.rejects(async () => call(), { code: 'wallet_session_closed' });
  }
  assert.deepEqual([node.sellerEndpointProof, node.sellerProducer, node.sellerRoute, node.sellerPort], [null, null, null, null]);
  assert.deepEqual(producer.retained(), retained, 'the producer wrote nothing');
  assert.deepEqual([node.broadcasts.length, node.calls.length, seen.length], [broadcasts, calls, arrived], 'nothing was sent');
});
