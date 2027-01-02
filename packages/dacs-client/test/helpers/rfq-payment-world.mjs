// The payment of a negotiated price through the real purchase service, wallet journal, keystore wallet, transport and chain reader.
// Only the node, the seller's checks and the later pieces' ports are simulated. The source keeps the price talk switch off;
// only this world's copy in memory turns it on.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { installPurchaseAdmissionHook } from './purchase-admission-hook.mjs';

import { useTP2 } from './next-profile.mjs';

useTP2();
// Select the negotiated entry route profile before loading the SDK.
await import('../../../../test/wire/privateProfile.mjs');
installPurchaseAdmissionHook();
const { api, networkInfo, scriptedNode, T0 } = await import('./tp1-node-fixture.mjs');
const { finalizedWorld } = await import('./finalized-node-world.mjs');
const { addressOfFixture, buildCountingSigns, keystoreDir, PASSPHRASE } = await import('./keystore-world.mjs');
const { OWNER_AUTHORITY, OWNER_ENDPOINT } = await import('./queued-owner.mjs');

// The talk fixture gets the address and the network pins of the keystore wallet used here.
const cleanup = [], first = await finalizedWorld({ after: run => cleanup.push(run) });
await first.build();
const { pins } = first.session.transport, wallet = await addressOfFixture({ after: run => cleanup.push(run) });
for (const run of cleanup.reverse()) await run();
const changes = [
  ['/test/helpers/rfq-buyer.mjs', 'dacsProtocol: { sellerTransport,', 'dacsProtocol: { twoSidedVet: { usePaymentClock() {} }, sellerTransport,'],
  ['/test/helpers/rfq-buyer.mjs', "const wallet = '0x' + 'cd'.repeat(32);", `const wallet = '${wallet}';`],
  ['/test/helpers/rfq-buyer.mjs', "network: 'testnet', rail: rail.railId, domain: { network: 'testnet',", `network: '${pins.network}', rail: rail.railId, domain: { network: '${pins.network}',`],
  ['/test/helpers/negotiation-payment.mjs', "substrate: 'source-pinned-native-rfq'", "partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq'"],
  ['/test/helpers/negotiation-payment.mjs', "{ network: 'testnet', chainIdentity: chain, pinVersion: 'TEST-pin',\n  endpoint: 'https://payment.invalid/', transportAuthority: 'TEST-owner' }", JSON.stringify(pins)],
  ['/test/helpers/negotiation-payment.mjs', '1_000_000_010n', '2_000_000_010n'],
  ['/src/dacs/protocol-purchases.mjs?talk', "import { BUYER_TALKS } from './negotiation-switch.mjs';", 'const BUYER_TALKS = true;'],
];
// The checks of the seller are played here, so this vet has no policy of its own. The real refusal without an approved policy is
// tested in two-sided-composition.test.mjs.
const vet = `export { mutualAgreementInput, sellerIdentityMatches } from ${JSON.stringify(new URL('../../src/dacs/two-sided-vet.mjs', import.meta.url).href)};`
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
const { expected, payment, unused } = await import('./negotiation-payment.mjs');
const { end, generatedAt, snapshot } = await import('./rfq-buyer.mjs');
const { checkpoint } = await import('./payment-proof-world.mjs');
const { transaction, isUniqueViolation } = await import('./purchase-integrity-database.mjs');
const { buyerAdmission } = await import('../../src/public-admission.mjs');
const { buyerTalkOf, createProtocolPurchases, unpaidProofOf } = await import('../../src/dacs/protocol-purchases.mjs?talk');
const { createPurchaseService } = await import('../../src/purchases.mjs?talk');
const { createDemosChainReader } = await import('../../src/dacs/chain.mjs');
const { valuesDigest } = await import('../../src/dacs/rfq-approval.mjs');
const { NO_PAYMENT_REQUEST } = await import('../../src/dacs/unpaid-closing.mjs');
const { createCoordinateStore } = await import('../../src/dacs/wallet-transactions.mjs');
const { createPurchaseChallenges } = await import('../../src/host/purchase-challenges.mjs');
const { RECHECK, WITHDRAWN } = await import('../../src/dacs/negotiation-view.mjs');
const { OperationError } = await import('../../src/client-errors.mjs');
const { checkPaymentEvents } = await import('../../src/wallet/payment-proof.mjs');
const { paymentLaneHeld } = await import('../../src/wallet/payment-proof-lane.mjs');

const limits = { feeCeilingOs: '2000000010', buyerMandateCapOs: '4400000000',
  receiptFeeCeilings: { payFeeCeilingOs: '2000000010', anchorFeeCeilingOs: '5000000000' } };
const purpose = 'approve-purchase', checking = { ok: true, value: { stage: 'checking', txHash: null } };
// This world has no seller to report to, so the order beside the settled payment answers 'runtime'.
export const settledAt = txHash => ({ ok: true, value: { stage: 'settled_verified', txHash }, order: { ok: false, code: 'runtime' } });

export async function world(t, previous) {
  const f = await payment(t, false, { ...previous, twoSided: true }), { store: w, row, p, before } = f, { id: operationId, accountId } = row;
  const { jobId } = row.terms.protocol;
  const tick = performance.now(), s = { ahead: 0, stopped: false, talk: true, listing: 'same', admission: 'ok', credentials: 'current', refreshed: true, preview: true, asked: [], proven: [], outOfReach: false };
  const commitment = () => ({ ok: true, value: { terms: p.agreement.terms, output: { agreementHash: row.terms.agreementHash }, commitment: p.commitment } });
  const stopped = () => s.stopped, now = () => generatedAt + 2000 + s.ahead + Math.floor(performance.now() - tick);
  snapshot(row).valuesDigest = valuesDigest(before, limits);
  p.valuesDigest = valuesDigest(row, limits);
  p.paymentRequest = NO_PAYMENT_REQUEST;
  w.replace(row);
  w.db.prepare("UPDATE operations SET status = 'awaiting_approval' WHERE id = ?").run(operationId);
  const [adoption] = w.events();
  w.db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?')
    .run(JSON.stringify({ ...adoption.data, valuesDigest: p.valuesDigest }), operationId, adoption.seq);

  // The saved talk of this purchase, closed by its finalized Agreement. A Stop is saved in it and the payment reads it.
  const { agreementHash, price, listing: pin } = row.terms, { amount } = price;
  const closed = { revision: 1, operationId, jobId, accountId, paused: false, lastClock: generatedAt, closedAt: generatedAt, end: generatedAt,
    limits: { topPrice: amount, listing: pin }, terms: { preparedAt: Date.parse(row.terms.preparedAt) }, plan: { agreementHash, draft: { terms: { price: { amount, currency: 'DEM' } } } },
    purchase: { operationId, jobId, agreementHash }, binding: { operationId, accountId, jobId, seller: row.terms.seller.claim,
      authority: { verifiedListing: { pin, listing: p.listing } } } };
  w.db.exec('CREATE TABLE IF NOT EXISTS buyer_talks (operation_id TEXT, account_id TEXT, talk TEXT)');
  w.db.prepare('INSERT INTO buyer_talks VALUES (?, ?, ?)').run(operationId, accountId, JSON.stringify(closed));
  function closedTalk(db) {
    const talk = () => JSON.parse(db.prepare('SELECT talk FROM buyer_talks WHERE operation_id = ?').get(operationId).talk);
    // The stop step saves the talk, so this world also has its clock and its store.
    return { clock: { read: now }, store: { talk: { compareAndSwap(_, job, revision, record) {
      assert.deepEqual([job, talk().revision], [jobId, revision]);
      db.prepare('UPDATE buyer_talks SET talk = ? WHERE operation_id = ?').run(JSON.stringify(record), operationId);
      return { status: 'written', record };
    } } }, withJobLock: async (_, run) => s.talk && run({ talk: talk(), lifecycle: { agreement: { finalized: {} } }, stopped: s.stopped, unclearMessage: false,
      payment: { payment_handoff: 'checking', broadcast_reported: 'checking', payment_uncertain: 'checking', settled_verified: 'paid' }[
        db.prepare('SELECT status FROM operations WHERE id = ?').get(operationId).status] }) };
  }

  // A payment is only handed out on a node that shows the settlement rule in force, so this node speaks as the reviewed build.
  const node = previous?.node ?? Object.assign(scriptedNode(), { version: '1.0.0-rc.35', room10: true }), keystorePath = previous?.keystorePath ?? keystoreDir(t).file(), counts = previous?.counts ?? [];
  node.blockAt = now();
  node.intercept = row => {
    const call = row.body?.params?.[0];
    if (call?.message === 'getAddressInfo') return Response.json({ result: 200, response: { balance: '9000000000' }, require_reply: false, extra: null });
    return s.intercept?.(row, call);
  };
  async function open(connection, path, change = {}) {
    const { db, ops } = connection;
    Object.defineProperty(connection.state, 'time', { get: now });
    const owner = api.createNodeTransportOwner({ endpoint: OWNER_ENDPOINT, transportAuthority: OWNER_AUTHORITY, fetchImpl: node.fetch });
    const jobs = db.prepare('SELECT id, account_id FROM operations WHERE job_id = ?');
    const composed = await finalizedWorld(t, { path, node, input: { owner, keystorePath, passphrase: PASSPHRASE, expectedAddress: wallet, clock: { now }, stopped,
      purchases: { findByJobId(job) { const found = jobs.get(job); return found ? ops.get(found.account_id, found.id) : null; } } },
    compose: options => api.openKeystoreWalletSession(Object.fromEntries(Object.entries(options).filter(([name]) => name !== 'key'))) });
    t.after(() => owner.close());
    const signs = await buildCountingSigns(t, composed), { session, journal } = composed, source = session.transport;
    counts.push(signs);
    const stores = { transaction, isUniqueViolation }, coordinates = createCoordinateStore({ db, now });
    // As with the real source reader, a read waits for the wallet's one connection.
    const turn = async () => { (await owner.acquireConnectionFence()).release(); };
    const reader = createDemosChainReader({ rpcUrl: OWNER_ENDPOINT, network: pins.network, pinnedIdentity: expected.chainIdentity, fetchImpl: node.fetch });
    // A purchase reads its payment back through the wallet's source, as in the program. Only that read takes the node's word about a drop.
    const { observePurchaseTransfer } = source.chainReader();
    const chain = { ...reader, observePurchaseTransfer, async getAddressBalance(address) { await turn(); return reader.getAddressBalance(address); } };
    const nodeWallet = { session, owner, now, stopped, refreshAuthority: step => s.onAuthority?.(step),
      async approval(content) { s.asked.push(content); await s.onPreview?.(); return s.preview; } };
    const ports = { withJob: (_, run) => run(), spend: () => ({ dayRemainingOs: '4300000010', purchaseRemainingOs: '4300000010', remainingFeeOs: '2000000010' }),
      async readRfqCommitment() { await turn(); return commitment(); },
      wallet: nodeWallet, ...change.ports };
    const newProgram = () => {
      const protocol = createProtocolPurchases({ db, ops, store: stores, coordinates, buyerAccess: connection.buyerAccess, chain, now, ...limits,
        admission: { binding: connection.approval.read().binding }, fetchImpl: unused, stopped,
        dacsProtocol: { nativeAgreementPayment: source, nativeSellerCommitment: f.sellerSr2Commitment, rfqPaymentScreen: () => true,
          twoSidedVet: { usePaymentClock() {}, vetStep: unused, refreshCredentials: async () => s.refreshed,
            // The real step refuses a purchase that is not proven unpaid, so that is asked of the real wallet journal at each new proof.
            async step(row, save) {
              assert.deepEqual([row.id, unpaidProofOf(protocol)(row)], [operationId, true]);
              s.proven.push(row.status);
              if (s.outOfReach) throw s.outOfReach === 'gone' ? new OperationError('withdrawn', WITHDRAWN) : new OperationError('recheck', RECHECK);
              return save();
            } },
          buyerTalk: { accountId, buyer: 'did:demos:agent:' + wallet.slice(2), ...closedTalk(db), purchase: {}, payment: ports },
          walletAgreement: { sourceCapability: source, journal, rpcUrl: OWNER_ENDPOINT, bridgeFor: unused } } });
      const purchaseChecks = { admission: () => ({ status: s.admission }), requiredCredentials: () => s.credentials, walletFactsSync: () => ({ signed: 'none', claim: 'none' }),
        closeUnpaid({ id }) { ops.transition(id, ops.get(accountId, id).status, 'cancelled', { data: { reason: 'TEST seller check ended' } }); return { closed: true }; },
        closingText: () => 'The seller check ended.', provePayment: unused, provenUnpaid: unpaidProofOf(protocol), proofStart: () => checkpoint(0), finalResultFrom: 1_000_000 };
      const service = createPurchaseService({ db, ops, store: stores, coordinates, chain, protocol, now, purchaseChecks, config: { demAmountEncoding: 'os-string' }, stopped,
        paymentInclusionMarginMs: change.marginMs === undefined ? 1000 : change.marginMs, purposes: { APPROVE_PURCHASE: purpose }, accounts: { listWallets: () => [{ address: wallet }] },
        verifier: { verify: async () => (s.listing === 'unanswered' ? { transactable: false, chainAnswered: false, checks: [] }
          : { transactable: true, contentHash: s.listing === 'same' ? row.terms.listing.contentHash : 'e'.repeat(64), listing: p.listing, payee: row.terms.seller.payee, checks: [] }) },
        challenges: createPurchaseChallenges({ db, store: stores, origin: 'https://portal.invalid', purpose, ttlMs: 300_000, now }) },
      () => false, false, buyerAdmission(buyerTalkOf(protocol)));
      return service;
    };
    const service = newProgram();
    const step = (action, proof) => service.talkStep({ operationId, token: ops.handoffTokenFor(operationId), jobId, action, proof });
    async function approved() {
      const offer = await step('offer');
      assert.equal(offer.ok, true, offer.code);
      const { challengeId, message, approvalHash } = offer.approval, hex = await signs.signHex(message);
      await new Promise(resolve => setTimeout(resolve, 5));
      return { purpose: 'pay', challengeId, signature: Buffer.from(hex.slice(2), 'hex').toString('base64url'), signer: wallet, approvedAt: now(), approvalHash };
    }
    const record = () => db.prepare('SELECT * FROM buyer_payments WHERE operation_id = ?').get(operationId);
    async function agreeAgain(jobId) {
      await composed.close();
      return world(t, { jobId, file: w.file, path: composed.path, node, keystorePath, counts });
    }
    return { newProgram, agreeAgain, db, ops, coordinates, source, composed, nodeWallet, service, step, approved, record, saved: () => JSON.parse(record().payment), read: () => ops.get(accountId, operationId),
      coords: () => coordinates.get(operationId), events: type => ops.history(operationId).filter(e => e.type === type),
      async restart(more) { await composed.close(); return open(w.reopen(), composed.path, more); } };
  }
  return { s, node, now, commitment, operationId, accountId, open: change => open(w, previous?.path, change), signatures: () => counts.reduce((sum, c) => sum + c.inSign, 0) };
}

export const halt = (w, stage) => w.db.exec(`CREATE TEMP TRIGGER halt BEFORE UPDATE ON buyer_payments WHEN json_extract(NEW.payment, '$.stage') = '${stage}' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
export const sent = f => [f.signatures(), f.node.confirms.length, f.node.broadcasts.length];
// A node build whose rules are known: until which block signed bytes can run, and that a hash of a confirmed block never runs again.
// For a hash it does not have it names the block through which it searched. With `s.silent` it names none.
export function knownBuild({ node, s }, answers = {}) {
  Object.assign(node, { version: '1.0.0-rc.35', room10: true });
  s.intercept = (_, call) => {
    if (call?.message === 'getNetworkInfo') return Response.json(networkInfo(node));
    if (!s.silent && ['getTransactionStatus', 'getTxByHash'].includes(call?.message) && !node.applied.has(call.data.hash)) {
      const searched = { checkedThroughBlock: node.head }, status = call.message === 'getTransactionStatus';
      return Response.json({ result: 404, response: status ? { state: 'unknown', ...searched } : null, require_reply: false,
        extra: { reason: 'not_found', ...(status ? {} : searched) } });
    }
    const answer = answers[call?.message]?.(call.data);
    return answer && Response.json({ result: 200, response: answer, require_reply: false, extra: null });
  };
}
export { checking, checkPaymentEvents, end, generatedAt, networkInfo, paymentLaneHeld, pins, purpose, RECHECK, T0, wallet, WITHDRAWN };
