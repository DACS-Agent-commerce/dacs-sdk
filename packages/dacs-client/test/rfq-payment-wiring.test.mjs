import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useTP2 } from './helpers/next-profile.mjs';
import { saveClosedTalk } from './helpers/talked-order.mjs';

useTP2();
// The entry route of a talk exists only on the private Phase 1 wire. Select it before the SDK loads.
await import('../../../test/wire/privateProfile.mjs');

// The purchase service with a price talk host. The source keeps the switch off; only this file's copy in memory turns it on.
const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 9)]), format: 'der', type: 'pkcs8' });
const wallet = '0x' + createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const changes = [
  ['/test/helpers/rfq-buyer.mjs', 'dacsProtocol: { sellerTransport,', 'dacsProtocol: { twoSidedVet: { usePaymentClock() {} }, sellerTransport,'],
  ['/test/helpers/rfq-buyer.mjs', "const wallet = '0x' + 'cd'.repeat(32);", `const wallet = '${wallet}';`],
  ['/test/helpers/negotiation-payment.mjs', "substrate: 'source-pinned-native-rfq'", "partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq'"],
  ['/src/dacs/protocol-purchases.mjs?talk', "import { BUYER_TALKS } from './negotiation-switch.mjs';", 'const BUYER_TALKS = true;'],
];
const vet = `export { mutualAgreementInput, sellerIdentityMatches } from ${JSON.stringify(new URL('../src/dacs/two-sided-vet.mjs', import.meta.url).href)};`
  + 'export const isTwoSidedVet = () => true, joinTwoSidedVet = vet => vet, requireApprovedPolicy = () => {};';
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/src/purchases.mjs?talk') && specifier === './dacs/protocol-purchases.mjs') return next(specifier + '?talk', context);
    if (/\/protocol-purchases\.mjs(?:\?talk)?$/.test(context.parentURL) && specifier === './two-sided-vet.mjs')
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(vet) };
    return next(specifier, context);
  },
  load(url, context, next) {
    const loaded = next(url, context), own = changes.filter(([end]) => url.endsWith(end));
    if (!own.length) return loaded;
    let source = Buffer.from(loaded.source).toString('utf8');
    for (const [name, before, after] of own) {
      assert.equal(source.split(before).length, 2, name);
      source = source.replace(before, after);
    }
    return { ...loaded, source };
  },
});
const { expected, payment, unused } = await import('./helpers/negotiation-payment.mjs');
const { buyer, generatedAt, jobId, snapshot } = await import('./helpers/rfq-buyer.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
const { transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { buyerAdmission } = await import('../src/public-admission.mjs');
const { buyerTalkOf, createProtocolPurchases, unpaidProofOf } = await import('../src/dacs/protocol-purchases.mjs?talk');
const { createPurchaseService } = await import('../src/purchases.mjs?talk');
const { valuesDigest } = await import('../src/dacs/rfq-approval.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { createPurchaseChallenges } = await import('../src/host/purchase-challenges.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { registerPaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');

const limits = { feeCeilingOs: '1000000010', buyerMandateCapOs: '3400000000',
  receiptFeeCeilings: { payFeeCeilingOs: '1000000010', anchorFeeCeilingOs: '5000000000' } };
// The service's payment clock follows real time, so this clock runs too.
const start = generatedAt + 2000, tick = performance.now(), now = () => start + Math.floor(performance.now() - tick), purpose = 'approve-purchase';

test('The purchase service hands a talked price out through its own talk step, with one approval and one transfer record', async t => {
  const f = await payment(t), { store: w, row, p, before, source, sellerSr2Commitment } = f, { id: operationId, accountId } = row, { db, ops } = w;
  snapshot(row).valuesDigest = valuesDigest(before, limits);
  p.valuesDigest = valuesDigest(row, limits);
  p.paymentRequest = NO_PAYMENT_REQUEST;
  w.replace(row);
  db.prepare("UPDATE operations SET status = 'awaiting_approval' WHERE id = ?").run(operationId);
  const [adoption] = w.events();
  db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?')
    .run(JSON.stringify({ ...adoption.data, valuesDigest: p.valuesDigest }), operationId, adoption.seq);
  await saveClosedTalk(db, row, { buyer, at: generatedAt });
  w.state.time = start;
  const journal = openDurableWalletJournal({ path: w.file + '.wallet', mode: 'create' });
  t.after(() => journal.close());
  source.journal = journal;
  registerPaymentLane(source, { journal, laneLock: unused });
  const signed = [], store = { transaction, isUniqueViolation }, coordinates = createCoordinateStore({ db, now });
  const { chainIdentity } = expected;
  const chain = { network: 'testnet', pinnedIdentity: chainIdentity, networkIdentity: async () => ({ identity: chainIdentity, mode: 'public-chain-read' }),
    getTransactionFees: async () => 1000000005n, getAddressBalance: async () => 3300000005n, getAddressNonce: async () => 5 };
  const ports = { kind: 'node', withJob: (_, run) => run(), lease: () => ({ signWithinMs: 45000 }),
    spend: () => ({ dayRemainingOs: '3300000010', purchaseRemainingOs: '3300000010', remainingFeeOs: '1000000010' }),
    readRfqCommitment: () => ({ ok: true, value: { terms: p.agreement.terms, output: { agreementHash: row.terms.agreementHash }, commitment: p.commitment } }),
    sign(request) { signed.push(request); throw new Error('the key belongs to the next piece'); },
    confirm: unused, broadcast: unused, readPayment: () => ({ status: 'absent', used: false }), judge: () => 'not known' };
  const protocol = createProtocolPurchases({ db, ops, store, coordinates, buyerAccess: w.buyerAccess, chain, now, ...limits,
    admission: { binding: w.approval.read().binding }, fetchImpl: unused,
    dacsProtocol: { nativeAgreementPayment: source, nativeSellerCommitment: sellerSr2Commitment, rfqPaymentScreen: () => true,
      twoSidedVet: { usePaymentClock() {}, vetStep: unused, refreshCredentials: async () => true, step: async (_, save) => save() },
      buyerTalk: { accountId, buyer: 'did:demos:agent:' + wallet.slice(2), withJobLock: () => true, purchase: {}, payment: ports },
      walletAgreement: { sourceCapability: source, journal, rpcUrl: expected.endpoint, bridgeFor: unused } } });
  const purchaseChecks = { ...Object.fromEntries(['walletFactsSync', 'closeUnpaid', 'closingText', 'provePayment'].map(name => [name, unused])),
    admission: () => ({ status: 'ok' }), requiredCredentials: () => 'current', provenUnpaid: unpaidProofOf(protocol), proofStart: () => checkpoint(0) };
  const service = createPurchaseService({ db, ops, store, coordinates, chain, protocol, now, purchaseChecks, config: {},
    purposes: { APPROVE_PURCHASE: purpose }, accounts: { listWallets: () => [{ address: wallet }] }, 
    // As createListingVerifier answers for a price range: never transactable, and its verified Listing only on a fresh read.
    verifier: { verify: async ({ listingId, version, seller, fresh }) => ({ listingId, version, seller, contentHash: row.terms.listing.contentHash, disposition: 'verified',
      eligibility: 'not-transactable', transactable: false, chainAnswered: true, price: null, payee: row.terms.seller.payee,
      checks: [{ name: 'standard-reader-verified', ok: true }, { name: 'v0.1-purchase-support', ok: false }],
      ...(fresh === true && { verifiedListing: { disposition: 'verified', listing: p.listing, pin: { listingId, version, contentHash: row.terms.listing.contentHash } } }) }) },
    challenges: createPurchaseChallenges({ db, store, origin: 'https://portal.invalid', purpose, ttlMs: 300_000, now }) },
  () => false, false, buyerAdmission(buyerTalkOf(protocol))); // the admission that createPublicPurchaseService gives
  const step = (action, proof) => service.talkStep({ operationId, token: ops.handoffTokenFor(operationId), jobId, action, proof });

  const offer = await step('offer');
  assert.equal(offer.ok, true, offer.code);
  assert.equal(coordinates.get(operationId), null);
  const { challengeId, message, approvalHash } = offer.approval;
  await new Promise(resolve => setTimeout(resolve, 5));
  const proof = { purpose: 'pay', challengeId, signature: sign(null, Buffer.from(message), key).toString('base64url'), signer: wallet, approvedAt: now(), approvalHash };
  const checking = { ok: true, value: { stage: 'checking', txHash: null } };
  for (const action of ['pay', 'pay', 'recover']) assert.deepEqual(await step(action, proof), checking);

  const saved = ops.get(accountId, operationId), coords = coordinates.get(operationId);
  assert.equal(saved.status, 'payment_handoff');
  assert.equal(coords.amountOs, saved.state.protocol.agreement.terms.price.amountOs);
  assert.equal(coords.payloadHash, saved.state.protocol.nativePaymentRequestHash);
  assert.deepEqual(ops.history(operationId).filter(e => e.type === 'payment_handoff').map(e => [e.data.payloadHash, e.data.proofStart]),
    [[coords.payloadHash, checkpoint(0)]]);
  assert.deepEqual(signed.map(r => r.requestHash), [coords.payloadHash]);
  const held = await service.cancel({ accountId, operationId });
  assert.equal(held.cancelled, false);
  assert.equal(ops.get(accountId, operationId).status, 'payment_handoff');
});
