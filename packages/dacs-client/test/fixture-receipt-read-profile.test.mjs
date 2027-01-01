// The test-only fixture read profile of buyer chain readers. The paid seller test world writes its Deliverable through a fixture
// adapter whose receipts carry fixture labels, while the buyer's own chain read carries the live ones. A reader that test code
// marks accepts exactly that pair, with every other receipt field equal; every other reader, and every production composition,
// compares receipts as before.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the buyer world installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { entryPointClosure, packageDir } = await import('./helpers/entry-point-closure.mjs');
const { retainedAnswerFixture } = await import('./helpers/retained-answer-fixture.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { DEMOS_SR2_FIXTURE_CHAIN_IDENTITY, DEMOS_SR2_FIXTURE_RECEIPT } = await import('../../dacs-seller/src/dacs/demos-sr2-adapter.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { readDemDeliveryReady } = await import('../src/dacs/dem-delivery-consumer.mjs');
const { createNativeDemDeliveryCapability } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { deliverableAddress, listingPin, SUPPORTED_PIPELINE } = await import('../src/dacs/purchase-protocol.mjs');
const { deliveryPointerDiffers, retainedAnswerProblem } = await import('../src/dacs/seller-session-lifecycle.mjs');
const { DEVNET_PURCHASED_REPORT_KIND } = await import('../src/devnet-demo/deliverable.mjs');
const { FIXTURE_DELIVERY_SUBSTRATE, FIXTURE_RECEIPT_LABELS, LIVE_RECEIPT_LABELS, RECEIPT_LABEL_KEYS, fixtureReceiptLabels, readsFixtureReceipts,
  useFixtureReceiptReadProfile } = await import('../src/dacs/receipt-label-read-profile.mjs');
const { workEnded } = await import('../../dacs-seller/test/helpers/payment-expiry-world.mjs');

const PAYMENTS = DACS_SELLER_HTTP_PATHS.payments;
const RECEIPT_DIFFERS = 'its Deliverable receipt differs from the verified delivery';
const BYTES_DIFFER = 'canonical deliverable bytes differ from the bound SDK delivery-ready result';
const labelsOf = (receipt) => Object.fromEntries(RECEIPT_LABEL_KEYS.map((key) => [key, receipt[key]]));
const protocolOf = (b, p) => b.stored(p.id).state.protocol;
const paymentAnswer = (b, p) => protocolOf(b, p).sellerAnswer
  ?? Object.values(protocolOf(b, p).delegatedCommandHandoffs).find((entry) => entry.route === PAYMENTS).answer.result.answer;

/** A paid purchase run through the public service until the wallet's transfer is reported. */
async function reportedPaidPurchase(b, ready) {
  const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: b.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: b.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
  const presentationSignature = b.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: presentationSignature });
  await p.call('agreementSubmit', { agreementSignature: b.walletSign(request.agreementMessage) });
  await b.handOff(p);
  if (ready) {
    // Let the seller finish the same command before returning its signed answer to the buyer.
    b.changeNext(PAYMENTS, async first => {
      const answer = JSON.parse(first.body).result?.answer;
      if (!['payment_in_progress', 'payment_evidence_pending'].includes(answer?.reason)) return first;
      await workEnded({ native: b.native, s: { jobId: p.jobId } });
      const path = DACS_SELLER_SESSION_PATHS.commands;
      const command = b.sent(path).findLast(request => JSON.parse(request.body).body.route === PAYMENTS);
      const reply = await b.post(path, command.body);
      const headers = Object.fromEntries([...reply.headers].filter(([name]) => name === 'content-type' || name.startsWith('x-dacs-')));
      return { status: reply.status, headers, body: Buffer.from(await reply.arrayBuffer()) };
    });
  }
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  if (ready) {
    const { answer } = b.relayed(PAYMENTS).at(-1);
    const receipt = JSON.parse(answer.body).result.answer.delivery.anchorReceipt;
    assert.deepEqual(labelsOf(receipt), labelsOf(DEMOS_SR2_FIXTURE_RECEIPT));
  }
  return p;
}

async function recheckUntilSettled(b, p) {
  for (let turn = 0; turn < 12; turn++) {
    await p.call('protocolRecheck');
    const protocol = protocolOf(b, p);
    if (!['delivered-evidence-pending', 'native-payment-evidence-held'].includes(protocol.stage)) return;
    await workEnded({ native: { dataDirectory: b.native.dataDirectory, listing: b.native.listing }, s: { jobId: p.jobId } }).catch(() => {});
    const retryAt = protocol.deliveredPending?.retryAt;
    if (retryAt && retryAt > b.now()) b.advanceBoth(retryAt - b.now());
    else await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// A live-labelled Deliverable receipt as the buyer reads it, and the same receipt with other labels or fields as an answer carries it.
const JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SELLER = 'did:demos:agent:' + 'a'.repeat(64);
const LIVE_READ = Object.freeze({ receiptVersion: '1', ...LIVE_RECEIPT_LABELS, logicalAddress: deliverableAddress(JOB), nativeAddress: `stor-${'0'.repeat(40)}`,
  contentHash: 'f'.repeat(64), writer: SELLER, nonce: '1', observationDisposition: 'established', transactionRef: { kind: 'demos-storage-program', value: '1'.repeat(64) },
  blockRef: { id: 'c'.repeat(64), height: '1', timestamp: 1 } });
const answeredAs = (change) => ({ ...structuredClone(LIVE_READ), ...FIXTURE_RECEIPT_LABELS, ...change });
// Receipt pairs a marked reader must refuse, by what differs: `read` is the buyer's read, `answered` the answer's receipt.
const REFUSED_PAIRS = [
  ...RECEIPT_LABEL_KEYS.map((key) => [`the fixture labels with ${key} changed`, LIVE_READ, answeredAs({ [key]: 'TEST-other' })]),
  ['a live answer against a fixture read', answeredAs({}), structuredClone(LIVE_READ)],
  ['the fixture labels with another nonce', LIVE_READ, answeredAs({ nonce: '2' })],
  ['the fixture labels with another block', LIVE_READ, answeredAs({ blockRef: { ...LIVE_READ.blockRef, height: '2' } })],
  ['the fixture labels with another writer', LIVE_READ, answeredAs({ writer: 'TEST-other-writer' })],
];

/** A verified delivery whose receipt is `read`, saved under `substrate`, and a retained answer whose Deliverable receipt is `answered`. */
function retainedRow({ substrate, read = LIVE_READ, answered }) {
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet(), fields = retainedAnswerFixture({ buyer, seller, jobId: JOB, deliveryReceipt: structuredClone(read) });
  fields.delivery.substrate = substrate;
  fields.sellerAnswer.delivery.anchorReceipt = answered;
  return { operation: { status: 'settled_verified', terms: { seller: { claim: seller.claim }, protocol: { jobId: JOB } }, state: { protocol: fields } }, fields };
}
const receiptProblem = (row) => retainedAnswerProblem(row.operation, { projection: false });

/** `readDemDeliveryReady` over a reader double that reads `read` back, for an answer whose Deliverable receipt is `answered`. */
function deliverableRead({ read, answered, marked }) {
  const seller = SELLER, buyer = 'did:demos:agent:' + 'b'.repeat(64);
  const listing = { listingId: 'TEST-listing', listingVersion: 1, offering: { deliverable: { kind: 'storage-program' } }, pricing: { kind: 'fixed', price: { amount: '2.5', currency: 'DEM' } },
    pipeline: SUPPORTED_PIPELINE.map((kind) => kind === 'pay-dem' ? { kind, parameters: { rail: 'demos-native:DEM' } } : { kind }) };
  const agreement = { jobId: JOB, listingRef: listingPin(listing), parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }],
    terms: { price: { amount: '2.5', currency: 'DEM' }, payoutBindings: [{ railId: 'demos-native:DEM', phaseIndex: 2, payeeAddress: '0x' + 'a'.repeat(64) }], deadline: 1 } };
  const report = { reportVersion: '1', kind: DEVNET_PURCHASED_REPORT_KIND, jobId: JOB, agreementHash: contentHash(agreement), listing: listingPin(listing), producer: seller,
    settlementId: 'TEST-settlement', title: 'TEST report', content: { mediaType: 'text/plain; charset=utf-8', text: 'TEST' } };
  const answer = { settlementId: 'TEST-settlement', delivery: { status: 'delivery-ready', logicalAddress: deliverableAddress(JOB), contentHash: contentHash(report), evidenceHash: 'e'.repeat(64),
    fulfilmentId: 'TEST-fulfilment', anchorReceipt: structuredClone(answered) } };
  const unused = async () => { throw new Error('TEST not used'); };
  const nativeDemDelivery = createNativeDemDeliveryCapability({ authority: 'TEST-fixture-profile', submit: unused, reconcile: unused, read: unused, verifyReceipt: unused });
  const chainReadback = {
    readDeliverable: async () => ({ status: 'present', artifact: structuredClone(report), receipt: structuredClone(read), signedProjection: {} }),
    readDeliveryEvidence: async () => ({ status: 'indeterminate', reason: 'TEST evidence later' }),
  };
  if (marked) useFixtureReceiptReadProfile(chainReadback);
  return readDemDeliveryReady({ anchors: null, nativeDemDelivery, agreement, listing, seller, answer, chainReadback });
}

for (const ready of [true, false]) {
  const label = ready ? 'receipt ready, one recheck - ' : 'pending work allowed - ';
  test(label + 'a paid delegated purchase reads its fixture Deliverable back and ends delivered', async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true, chainIdentity: DEMOS_SR2_FIXTURE_CHAIN_IDENTITY }), p = await reportedPaidPurchase(b, ready);
    if (!ready) await recheckUntilSettled(b, p);
    assert.ok(Object.keys(paymentAnswer(b, p).publicSignedCreates ?? {}).length > 0, 'the payment answer carries the signed CREATE pointers');
    assert.deepEqual(labelsOf(paymentAnswer(b, p).delivery.anchorReceipt), labelsOf(DEMOS_SR2_FIXTURE_RECEIPT), 'the seller answered with its fixture receipt');
    const assertDelivered = (leg) => {
      const { stage, delivery, nativeEvidence } = protocolOf(b, p);
      assert.deepEqual([b.stored(p.id).status, stage, delivery.substrate], ['settled_verified', 'delivered', FIXTURE_DELIVERY_SUBSTRATE], `${leg}: the purchase is delivered`);
      assert.deepEqual(labelsOf(delivery.anchorReceipt), LIVE_RECEIPT_LABELS, `${leg}: the verified delivery keeps the buyer's own read`);
      assert.deepEqual(labelsOf(paymentAnswer(b, p).delivery.anchorReceipt), labelsOf(DEMOS_SR2_FIXTURE_RECEIPT), `${leg}: the saved answer's receipt is not relabelled`);
      assert.notEqual(nativeEvidence.sellerAnswerNotRetained, RECEIPT_DIFFERS, `${leg}: retention does not refuse the answer's fixture receipt`);
    };
    if (ready) await p.call('protocolRecheck');
    assertDelivered('after a recheck');
    b.restart();
    await p.call('protocolRecheck');
    assertDelivered('after a restart');
  });

  test(label + 'the production buyer reader still rejects a fixture-labelled Deliverable receipt', async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true, fixtureReceipts: false, chainIdentity: DEMOS_SR2_FIXTURE_CHAIN_IDENTITY }), p = await reportedPaidPurchase(b, ready);
    if (ready) await p.call('protocolRecheck');
    else await recheckUntilSettled(b, p);
    const delivery = b.events(p.id).filter(({ type }) => type === 'protocol_delivery').at(-1)?.data;
    assert.deepEqual([protocolOf(b, p).stage, delivery?.outcome, delivery?.reason, protocolOf(b, p).sellerAnswer], ['delivery-rejected', 'rejected', BYTES_DIFFER, undefined],
      'the purchase rejects the fixture Deliverable and keeps no seller answer');

    const { operation, fields } = retainedRow({ substrate: 'source-native-one-node-delivery', answered: answeredAs({}) });
    assert.equal(receiptProblem({ operation }), RECEIPT_DIFFERS, 'retention refuses a fixture receipt against a live delivery');
    assert.equal(deliveryPointerDiffers(fields.delivery, fields.sellerAnswer), 'Deliverable receipt', 'the pointer check names the fixture receipt');
  });
}

test('the fixture read profile accepts exactly the fixture labels', async () => {
  assert.deepEqual([FIXTURE_RECEIPT_LABELS, RECEIPT_LABEL_KEYS], [labelsOf(DEMOS_SR2_FIXTURE_RECEIPT), ['substrate', 'finalityProfile', 'state']], 'the labels are the seller fixture\'s');
  for (const notReader of [null, {}, { readDeliverable: 'TEST' }, () => {}]) assert.throws(() => useFixtureReceiptReadProfile(notReader), TypeError);

  const accepted = await deliverableRead({ read: LIVE_READ, answered: answeredAs({}), marked: true });
  assert.deepEqual([accepted.disposition, accepted.delivery?.substrate], ['present', FIXTURE_DELIVERY_SUBSTRATE], 'a marked reader accepts the exact fixture labels');
  assert.deepEqual(labelsOf(accepted.delivery.anchorReceipt), LIVE_RECEIPT_LABELS, 'and keeps its own read as the delivery receipt');
  const live = await deliverableRead({ read: LIVE_READ, answered: LIVE_READ, marked: true });
  assert.deepEqual([live.disposition, live.delivery?.substrate], ['present', 'source-native-one-node-delivery'], 'an equal receipt is the production comparison');
  const refused = { disposition: 'rejected', reason: BYTES_DIFFER, authenticated: true };
  for (const [name, read, answered] of REFUSED_PAIRS) assert.deepEqual(await deliverableRead({ read, answered, marked: true }), refused, `a marked reader: ${name}`);
  assert.deepEqual(await deliverableRead({ read: LIVE_READ, answered: answeredAs({}), marked: false }), refused, 'an unmarked reader refuses the fixture labels');
  // Equal receipts pass the unchanged production comparison whatever their labels, so this pair is decided by the label rule alone.
  assert.deepEqual([fixtureReceiptLabels(answeredAs({}), answeredAs({})), fixtureReceiptLabels(LIVE_READ, answeredAs({}))], [false, true], 'a fixture read is never taken for a live one');

  assert.notEqual(receiptProblem(retainedRow({ substrate: FIXTURE_DELIVERY_SUBSTRATE, answered: answeredAs({}) })), RECEIPT_DIFFERS, 'retention takes the exact fixture labels');
  assert.notEqual(receiptProblem(retainedRow({ substrate: FIXTURE_DELIVERY_SUBSTRATE, answered: structuredClone(LIVE_READ) })), RECEIPT_DIFFERS, 'and an equal receipt');
  for (const [name, read, answered] of REFUSED_PAIRS) {
    assert.equal(receiptProblem(retainedRow({ substrate: FIXTURE_DELIVERY_SUBSTRATE, read, answered })), RECEIPT_DIFFERS, `retention: ${name}`);
  }
});

test('no production entry point can turn on the fixture read profile', async (t) => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const targets = JSON.stringify(manifest.exports);
  assert.ok(entryPointClosure().includes('src/dacs/receipt-label-read-profile.mjs') && !targets.includes('receipt-label-read-profile'), 'the module ships only as an import');
  const sources = (dir) => readdirSync(join(packageDir, dir), { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith('.mjs') ? [join(dir, entry.name)] : []);
  assert.deepEqual(sources('src').filter((path) => readFileSync(join(packageDir, path), 'utf8').includes('useFixtureReceiptReadProfile')),
    ['src/dacs/receipt-label-read-profile.mjs'], 'no shipped module marks a reader');
  const b = await delegatedBuyerWorld(t, { paid: true, fixtureReceipts: false });
  assert.ok(b.protocol.chainReadback && b.internalProtocol.chainReadback, 'the production composition has buyer chain readers');
  assert.deepEqual([readsFixtureReceipts(b.protocol.chainReadback), readsFixtureReceipts(b.internalProtocol.chainReadback)], [false, false], 'neither reads fixture receipts');
});
