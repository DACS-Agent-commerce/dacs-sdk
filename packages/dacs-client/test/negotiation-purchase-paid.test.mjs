import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { canonicalize, canonicalSellerSettlementId, contentHash, logicalToStorageProgramName, paymentEvidenceAddress } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS } =await import('@kynesyslabs/dacs/wire');

const hook = registerHooks({ resolve(specifier, parent, next) {
  if (specifier === './purchase-protocol.mjs' && parent.parentURL.endsWith('/rfq-purchase-checks.mjs')) {
    const target = next(specifier, parent);
    return { ...target, url: target.url + '?paid' };
  }
  if (parent.parentURL.endsWith('/purchase-protocol.mjs?paid')) {
    const stub = {
      './listing.mjs': 'export const verifyComponent = () => true;',
      '@kynesyslabs/dacs/wire': 'export const assertTp1Binding = () => true;',
      '@kynesyslabs/dacs': `export async function commitRfqAgreement(_, provider) {
        const { anchored } = await provider.resolve();
        if (await provider.verifyAnchorReceipt(anchored) !== 'valid') throw Error('unverified');
        return { ...anchored, resumed: true, committedAt: anchored.anchorReceipt.blockRef.timestamp };
      }`,
    }[specifier];
    if (stub) {
      const source = 'export * from ' + JSON.stringify(next(specifier, parent).url) + '; ' + stub;
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    }
  }
  if (specifier !== './purchase-protocol.mjs' || !/(native-payment-evidence|dem-delivery)-consumer\.mjs$/.test(parent.parentURL)) return next(specifier, parent);
  const target = JSON.stringify(next(specifier, parent).url);
  const source = 'export * from ' + target + '; import { ed25519Deps as deps } from ' + target
    + '; export const ed25519Deps = { ...deps, verify: () => true };';
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
} });
const { buyer, digest, end, feeLimits, generatedAt, jobId, payee, pin, seller, terminal } = await import('./helpers/rfq-buyer.mjs');
const { prepared: preparedOrder, chain, sellerAnswer } = await import('./helpers/negotiation-purchase.mjs');
const { readPaidPurchase } = await import('../src/dacs/rfq-paid.mjs');
hook.deregister();
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders(), prepared = (t, options) => preparedOrder(t, { ...options, talk });
const { negotiatedPurchase } = await import('../src/dacs/rfq-purchase.mjs');
const { checkNativePaymentEvidence, createNativePaymentEvidenceConsumer } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } = await import('../src/wallet/devnet-native-transport.mjs');
const { readOnlyBoundary } = await import('./helpers/read-only-boundary.mjs');
const { readDemDeliveryReady } = await import('../src/dacs/dem-delivery-consumer.mjs');
const { POINTER_MISSING } = await import('../src/dacs/buyer-chain-readback.mjs');
const { createNativeDemDeliveryCapability } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { commandExpectation, delegatedCommandBody, pendingHandoffEntry } = await import('../src/dacs/delegated-commands.mjs');
const { DEVNET_PURCHASED_REPORT_KIND } = await import('../src/devnet-demo/deliverable.mjs');
const { finalDeliveryProblem, missingChainPointers, retainedAnswerProblem } = await import('../src/dacs/seller-session-lifecycle.mjs');
const { createDeliveryDeadlineWatch, deliveryDeadlineView } = await import('../src/dacs/delivery-deadline-watch.mjs');
const { transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');

const txHash = digest('transfer'), blockNumber = 17, observedAt = generatedAt + 5000;
const settlementId = canonicalSellerSettlementId({ kind: 'demos', txHash });
const rail = 'demos-native:DEM', address = paymentEvidenceAddress(jobId, rail, 2);
const unused = () => { throw new Error('unexpected effect'); };
const signature = { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 1).toString('base64url') };

function receipt(logicalAddress, artifact) {
  const proof = { proofVersion: '1', chainIdentity: chain, writer: payee, operation: 'create',
    signedTransactionHash: digest('signed'), finalityProofHash: digest('final'),
    nativeRead: { programName: logicalToStorageProgramName(logicalAddress), valueHash: digest('value'), observedAt } };
  return { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', logicalAddress,
    nativeAddress: 'storage', contentHash: contentHash(artifact), writer: seller, nonce: '1', observedAt,
    state: 'finalized', observationDisposition: 'established', transactionRef: { kind: 'demos-storage-program', value: digest('write') },
    blockRef: { id: digest('block'), height: '1', timestamp: observedAt },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
}

async function paid(t) {
  const w = prepared(t), local = await terminal(w);
  // The product's talk host gives every job of a price talk this mark.
  local.job.priceTalk = true;
  const before = w.read();
  before.state.protocol.sessionCommandCapability.token = 'cap';
  w.replace(before);
  const result = await negotiatedPurchase({ local: local.host, adoption: w.adoption }).adopt(w.operation, local.value.agreementHash);
  assert.equal(result.ok, true, result.code);
  const row = w.read(), p = row.state.protocol, agreementHash = p.agreement.hash;
  const command = delegatedCommandBody(p, 'request', DACS_SELLER_HTTP_PATHS.commitments, { jobId });
  const reply = sellerAnswer(row), { request } = commandExpectation(p, command);
  p.commitmentRequest = { requestId: 'request', generation: 1 };
  p.delegatedCommandHandoffs = { request: { ...pendingHandoffEntry(p, command), stage: 'answered',
    answer: { request, result: { answer: reply } } } };
  const f = { w, row, p, local, agreementHash, reports: 0, gates: 0, checks: 0, verified: true, claimed: true, reads: [] };
  const host = {
    feeLimits, holder: { withOperation: unused }, withOperation: (_, run) => run({ holder: { get: () => row } }),
    now: () => end + 1, authorized: unused, running: () => true, talkAllowed: () => { f.gates++; return false; },
    admitCommand: unused, runCommand: unused, reconcile: unused, binding: { profile: { chainIdentity: chain } },
    reader: Object.assign(() => 'valid', { chainIdentity: chain }),
    projectedCommitmentReceiptTime(c, projection, listing, reader, scope) {
      f.checks++;
      assert.deepEqual(c, reply.commitment);
      assert.equal(projection.agreementHash, agreementHash);
      assert.equal(reader(c), 'valid');
      assert.deepEqual(scope.request, { jobId, agreementHash, buyer });
      return c.anchorReceipt.blockRef.timestamp;
    },
    verifyAnswer: (_, expected, entry) => canonicalize(entry.answer) === canonicalize({ request: expected.request, result: { answer: reply } }),
    save(saved, patch, status) {
      assert.deepEqual(saved, row);
      Object.assign(p, patch);
      row.status = status;
      return true;
    },
  };
  const resultCommit = await negotiatedPurchase(host).commit(w.operation);
  assert.equal(resultCommit.ok, true, resultCommit.code);
  const report = { reportVersion: '1', kind: DEVNET_PURCHASED_REPORT_KIND, jobId, agreementHash, listing: pin, producer: seller,
    settlementId, title: 'Result', content: { mediaType: 'text/plain; charset=utf-8', text: 'Ready' } };
  const payment = { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', observedAt, signature,
    paymentTxRefs: [{ kind: 'demos', txHash, blockNumber }], paymentAmount: { currency: 'DEM', amount: '1.9' },
    settlementFinality: { model: 'bft-final', finalityObservedAt: observedAt } };
  const evidence = { evidenceVersion: '1', jobId, phase: 'deliver-storage-program', outcome: 'success', observedAt, signature,
    deliverableContentHash: digest(report), deliverableAnchor: { kind: 'storage-program', locator: deliverableAddress(jobId) } };
  const delivery = { status: 'delivered', logicalAddress: deliverableAddress(jobId), contentHash: contentHash(report),
    fulfilmentId: 'one', evidenceHash: contentHash(evidence), anchorReceipt: receipt(deliverableAddress(jobId), report) };
  const signedProjection = { hash: digest('write') };
  const answer = { settlementId, delivery, evidenceAddress: address, signedProjection };
  Object.assign(host, {
    verifiedPaid: () => f.verified, verifiedClaim: () => f.claimed,
    submitPayment(payload, binding) {
      f.reports++;
      assert.deepEqual(binding, p.agreementBinding);
      assert.equal(payload.payerPayingKey, buyer);
      assert.equal(payload.txHash, txHash);
      return answer;
    },
    nativeDemDelivery: createNativeDemDeliveryCapability({ authority: 'TEST-delivery', submit: unused, reconcile: unused, read: unused, verifyReceipt: unused }),
    evidence: { async readEvidence(input) {
      assert.equal(input.agreement, undefined);
      assert.equal(input.committedAt, p.commitment.committedAt);
      const check = await checkNativePaymentEvidence({ ...input, artifact: payment });
      f.verdict = check;
      if (check.decision !== 'pass') return { disposition: 'rejected' };
      return { disposition: 'present', signedProjection, receipt: receipt(address, payment),
        ref: { anchor: { kind: 'storage-program', locator: address }, contentHash: contentHash(payment) } };
    } },
    chainReadback: {
      readDeliverable(input) {
        f.reads.push(input);
        assert.equal(input.agreementHash, agreementHash);
        assert.deepEqual(input.deliveryBinding.purchaseAmount, payment.paymentAmount);
        return { status: 'present', artifact: report, receipt: delivery.anchorReceipt, signedProjection };
      },
      readDeliveryEvidence(input) {
        assert.equal(input.agreement, undefined);
        return { status: 'present', artifact: evidence, receipt: receipt(deliveryEvidenceAddress(jobId), evidence), signedProjection };
      },
    },
  });
  row.status = 'settled_verified';
  // The product replaces the mark of a new order when it hands the payment out, in the same write as the coordinates.
  p.paymentRequest = HANDED_TO_WALLET;
  p.transfer = { txHash, blockNumber };
  p.stage = 'payment-observed';
  return Object.assign(f, { host, answer, report, payment, evidence, read: () => readPaidPurchase(host, row) });
}

test('A stopped buyer can continue delivery only for the verified local purchase', async t => {
  const f = await paid(t);
  const { local, p, row, host, agreementHash } = f;
  const { record, nativeAddress, anchorTxRef, anchorReceipt } = p.commitment;
  const phase = { agreementHash, turnCount: local.value.rfqSession.turnCount };
  Object.assign(local.value, { output: phase, contextDelta: { 'negotiate-rfq': phase } });
  Object.assign(local.job, { stopped: true, adopted: { agreementHash, amountOs: row.terms.price.amountOs },
    commitment: { agreementHash, pattern: 'rfq', chain, anchorReceipt } });
  row.withdrawnAt = end;
  host.local = Object.assign(local.host, { binding: host.binding, talkAllowed: unused,
    readCommitment: () => Buffer.from(JSON.stringify({ record, nativeAddress, anchorTxRef, anchorReceipt })),
    readCommitmentReceipt: Object.assign(() => 'valid', { chainIdentity: chain }) });
  f.verified = false;
  assert.equal((await f.read()).code, 'payment');
  f.verified = true;
  const result = await f.read();
  assert.equal(result.ok, true, result.code);
  assert.equal(result.value.delivered.delivery.status, 'delivered');
  assert.equal(local.job.paid, undefined);
  assert.equal(f.gates, 0);
  local.job.operationId = 'other';
  local.job.talk.purchase.operationId = 'other';
  assert.equal((await f.read()).ok, false);
  assert.equal(f.reports, 1);
});

test('The evidence readers require the saved transfer hash and block', async t => {
  const f = await paid(t);
  const rpcUrl = 'https://rpc.invalid/';
  const sourceCapability = createDevnetSettlementTransport({ boundary: readOnlyBoundary,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem',
      railId: rail, phaseIndex: 2, authority: 'TEST-payment' },
    expected: { network: 'testnet', chainIdentity: digest('chain'), pinVersion: 'TEST-1', endpoint: rpcUrl, transportAuthority: 'TEST-owner' },
    transportOwner: { getContext: unused, acquireConnectionFence: unused },
    journal: { get: unused, put: unused, entries: unused, withWalletLock: unused } });
  const evidence = createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability, fetchImpl: unused });
  const input = { purchase: f.row, writer: seller, artifact: f.payment, txHash, blockNumber, committedAt: f.p.commitment.committedAt };
  assert.equal((await checkNativePaymentEvidence(input)).decision, 'pass');
  assert.equal((await evidence.readEvidence(input)).nativeReadStatus, 'public-projection-missing');
  for (const change of [{ txHash: digest('other') }, { blockNumber: blockNumber + 1 }]) {
    f.p.transfer = { txHash, blockNumber, ...change };
    assert.equal((await checkNativePaymentEvidence(input)).decision, 'fail');
    assert.equal((await evidence.readEvidence(input)).reason, 'native-payment-evidence-scope-mismatch');
  }
});

test('The delivery pointer must settle the retained transfer before readback', async t => {
  const f = await paid(t);
  f.p.transfer.txHash = digest('other');
  const result = await readDemDeliveryReady({ purchase: f.row, listing: f.p.listing, seller, answer: f.answer,
    nativeDemDelivery: f.host.nativeDemDelivery, chainReadback: f.host.chainReadback });
  assert.equal(result.disposition, 'indeterminate');
  assert.equal(f.reads.length, 0);
});

test('Only established final storage evidence permits delivery', async t => {
  const f = await paid(t);
  const read = f.host.evidence.readEvidence;
  for (const change of [
    proof => { proof.ref.anchor.kind = 'other'; },
    proof => { proof.receipt.state = 'pending'; },
    proof => { proof.receipt.observationDisposition = 'other'; },
  ]) {
    f.host.evidence.readEvidence = async input => {
      const proof = await read(input);
      change(proof);
      return proof;
    };
    assert.equal((await f.read()).code, 'proof', String(change));
    assert.equal(f.reads.length, 0);
  }
});

test('A transfer change during commitment verification holds the payment report', async t => {
  const f = await paid(t);
  const verify = f.host.projectedCommitmentReceiptTime;
  f.host.projectedCommitmentReceiptTime = (...args) => {
    f.p.transfer.blockNumber++;
    return verify(...args);
  };
  assert.equal((await f.read()).ok, false);
  assert.equal(f.reports, 0);
});

test('Session retirement requires the seller report and canonical transfer coordinates', async t => {
  const f = await paid(t);
  const { paymentEvidence, sellerAnswer, delivered } = (await f.read()).value;
  Object.assign(f.p, { paymentEvidence, sellerAnswer, delivery: delivered.delivery, stage: 'delivered' });
  assert.equal(retainedAnswerProblem(f.row, { projection: false }), null);
  for (const change of [
    p => { p.delivery.report.producer = buyer; },
    p => { p.transfer.blockNumber = p.paymentEvidence.blockNumber = -1; },
    p => { p.transfer.txHash = p.paymentEvidence.txHash = 'other'; p.delivery.report.settlementId = null; },
  ]) {
    const row = structuredClone(f.row);
    change(row.state.protocol);
    assert.ok(retainedAnswerProblem(row, { projection: false }), String(change));
  }
  f.p.commitment.signer = buyer;
  assert.ok(retainedAnswerProblem(f.row, { projection: false }));
  assert.ok(missingChainPointers(f.row).includes(address));
});

test('A boolean deadline consumes no overdue query slot', async t => {
  const { w, row, p } = await paid(t);
  p.stage = 'payment-evidenced';
  p.agreement.terms.deadline = false;
  w.replace(row);
  w.db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(row.id);
  let candidates = 0;
  const watch = createDeliveryDeadlineWatch({ db: w.db, ops: { get() { candidates++; return row; } },
    store: { transaction, isUniqueViolation }, now: () => row.terms.deadline + 120_001,
    enabled: true, coordinates: { get: () => ({ verifiedAt: observedAt }) } });
  watch.setDeliveryCheck(unused);
  await watch.sweep();
  assert.equal(candidates, 0);
});

test('Payment evidence, delivery and session retirement use the verified price and hash without a public Agreement', async t => {
  const f = await paid(t);
  const { row, p } = f;
  row.withdrawnAt = end;
  const result = await f.read();
  assert.equal(result.ok, true, JSON.stringify([result.code, f.verdict]));
  const { paymentEvidence, sellerAnswer, delivered, chainReadback } = result.value;
  assert.equal(delivered.delivery?.status, 'delivered', JSON.stringify(delivered.delivery?.evidenceHold ?? delivered.reason));
  assert.equal(f.gates, 0);
  assert.equal(f.checks, 2);
  assert.equal(f.reports, 1);
  assert.equal(p.agreement.artifact, undefined);
  assert.equal(p.agreement.ref, undefined);
  Object.assign(p, { paymentEvidence, sellerAnswer, chainReadback, delivery: delivered.delivery, stage: 'delivered' });
  assert.equal(finalDeliveryProblem(row), null);
  assert.equal(retainedAnswerProblem(row, { projection: false }), null);
  assert.deepEqual(missingChainPointers(row), []);
  delete p.chainReadback[address];
  assert.deepEqual(missingChainPointers(row), [address]);
  assert.equal((await f.read()).ok, true);
  assert.equal(f.reports, 1);
  p.delivery.report.agreementHash = digest('different');
  assert.ok(retainedAnswerProblem(row, { projection: false }));
});

test('A talked price keeps whether its seller writes a receipt of the delivery', async t => {
  const f = await paid(t);
  const read = { status: 'indeterminate', pointer: POINTER_MISSING, reason: 'no receipt is there' };
  const hold = async (evidencePublication, readDeliveryEvidence = () => read) => {
    const { disposition, delivery } = await readDemDeliveryReady({ purchase: f.row, listing: f.p.listing, seller,
      answer: { ...f.answer, delivery: { ...f.answer.delivery, status: 'delivery-ready', evidencePublication } },
      nativeDemDelivery: f.host.nativeDemDelivery, chainReadback: { ...f.host.chainReadback, readDeliveryEvidence } });
    assert.deepEqual([disposition, delivery.status, delivery.report], ['present', 'delivery-ready', f.report]);
    return [delivery.evidenceHold.status, delivery.evidenceHold.sellerWritesNone];
  };
  assert.deepEqual(await hold('deferred-to-explicit-sdk-finaliser'), ['pending', true]);
  for (const said of ['held-readback-only', 'native-read-back', undefined]) assert.deepEqual(await hold(said), ['pending', undefined], String(said));
  // What the chain shows goes before what the seller says.
  const found = f.host.chainReadback.readDeliveryEvidence;
  assert.deepEqual(await hold('deferred-to-explicit-sdk-finaliser', () => ({ status: 'rejected', authenticated: true, reason: 'differs' })), ['rejected', undefined]);
  assert.deepEqual(await hold('deferred-to-explicit-sdk-finaliser', input => ({ ...found(input), artifact: { ...f.evidence, jobId: 'other' } })), ['rejected', undefined]);
});

async function reported(t, evidencePublication = 'deferred-to-explicit-sdk-finaliser', read = () => ({ status: 'indeterminate', pointer: POINTER_MISSING })) {
  const f = await paid(t);
  Object.assign(f.answer.delivery, { status: 'delivery-ready', evidencePublication });
  f.host.chainReadback.readDeliveryEvidence = read;
  const result = await f.read();
  assert.equal(result.ok, true, result.code);
  const { paymentEvidence, sellerAnswer, delivered, chainReadback } = result.value;
  assert.equal(delivered.disposition, 'present');
  Object.assign(f.p, { paymentEvidence, sellerAnswer, chainReadback, delivery: delivered.delivery, stage: delivered.delivery.status });
  return f;
}

test('the saved result distinguishes a seller statement from a verified delivery receipt', async t => {
  const { p } = await reported(t);
  const saved = JSON.parse(JSON.stringify(p.delivery));
  assert.match(saved.evidenceHold.notice, /report was checked.*seller says.*no delivery receipt.*not proven/i);
  assert.equal(saved.evidenceReceipt, undefined);
  assert.equal(saved.status, 'delivery-ready');
});

test('an announced or refused receipt cannot turn into a no-receipt delivery', async t => {
  const { deliveryIsFinal } = await import('../src/dacs/purchase-protocol.mjs');
  const { p, row, answer, host } = await reported(t, 'held-readback-only');
  for (const read of [() => ({ status: 'indeterminate' }), () => { throw Error('unreadable'); },
    () => ({ status: 'rejected' }), () => ({ status: 'rejected', authenticated: true })]) {
    const { delivery } = await readDemDeliveryReady({ purchase: row, listing: p.listing, seller, answer,
      nativeDemDelivery: host.nativeDemDelivery, chainReadback: { ...host.chainReadback, readDeliveryEvidence: read } });
    assert.equal(deliveryIsFinal({ ...p, delivery }), false);
  }
  for (const status of ['delivery-ready', 'delivered']) {
    const delivery = { ...answer.delivery, status, evidencePublication: 'deferred-to-explicit-sdk-finaliser' };
    const retry = await readDemDeliveryReady({ purchase: row, listing: p.listing, seller, answer: { ...answer, delivery },
      nativeDemDelivery: host.nativeDemDelivery, chainReadback: host.chainReadback });
    assert.equal(retry.delivery.evidenceHold.sellerWritesNone, undefined);
  }
});

test('only the checked report for this transfer ends a paid talk and both command paths agree', async t => {
  const { deliveryIsFinal } = await import('../src/dacs/purchase-protocol.mjs');
  const { classifySavedPurchase } = await import('../../../scripts/testnet-buy/resume.mjs');
  const { resolveNextStep } = await import('../../../scripts/testnet-buy/steps.mjs');
  const { row, p } = await reported(t);
  assert.equal(deliveryIsFinal(p), true);
  assert.equal(classifySavedPurchase(row).code, 'purchase_already_delivered');
  assert.equal(resolveNextStep(row, 'verify-deal-poll'), 'success');
  assert.equal(finalDeliveryProblem(row), 'delivery is not final', 'session retirement still requires evidence');
  for (const change of [q => { q.chainReadbackHeld = true; }, q => { delete q.delivery.report; },
    q => { q.delivery.report.jobId = 'other'; }, q => { q.delivery.anchorReceipt.writer = buyer; },
    q => { q.transfer.txHash = digest('other'); }, q => { q.delivery.evidenceHold.status = 'rejected'; }]) {
    const other = structuredClone(row);
    change(other.state.protocol);
    assert.equal(deliveryIsFinal(other.state.protocol), false, String(change));
    assert.equal(classifySavedPurchase(other).state, 'open');
    assert.notEqual(resolveNextStep(other, 'verify-deal-poll'), 'success');
  }
});

test('both buyer start checks accept the saved report without changing any payment record', async t => {
  const { checkBuyerStart } = await import('../src/dacs/buyer-start.mjs');
  const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
  const { row, w, p } = await reported(t);
  const { db } = w, { id, terms } = row, { wallet } = terms.buyer, { amountOs } = terms.price;
  const coords = createCoordinateStore({ db });
  coords.save({ operationId: id, kind: 'payment', network: terms.network, from: wallet, target: payee, amountOs,
    nonceFence: 1, expectedNonce: 2, payload: { amount: amountOs } });
  coords.reportHash(id, txHash);
  coords.recordObservation(id, { txHash, chainMode: 'public-chain-read', txStatus: 'confirmed', txNonce: 2,
    slotConsumed: true, mismatches: [], observation: { status: 'included', txHash, blockNumber, payer: wallet, payee, amountOs } }, true);
  w.ops.appendEvent(id, 'broadcast_reported', { txHash, source: 'portal' });
  w.replace(row);
  db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(id);
  const before = db.prepare('SELECT total_changes() AS n').get();
  checkBuyerStart(db, {}, () => observedAt);
  checkBuyerStart(db, {}, () => observedAt, []);
  assert.deepEqual(db.prepare('SELECT total_changes() AS n').get(), before);
  const { leadPaidOrder } = await import('../src/host/rfq-paid-order.mjs');
  const { NO_RECEIPT_NOTICE } = await import('../src/dacs/purchase-protocol.mjs');
  const paidOrder = leadPaidOrder({ recover: () => ({ ok: true }) }, {
    lane: { keepTransfer: saved => saved }, purchase: {}, coordinates: coords, read: () => row,
    continueOrder: ({ operation }) => ({ operation }),
  });
  assert.deepEqual((await paidOrder.recover(row)).order, { ok: true, value: {
    stage: 'delivery-ready', delivered: true, sellerWritesNone: true, notice: NO_RECEIPT_NOTICE,
  } });
  delete p.delivery.evidenceHold.sellerWritesNone;
  assert.deepEqual((await paidOrder.recover(row)).order, { ok: true, value: {
    stage: 'delivery-ready', delivered: false, sellerWritesNone: false, notice: null,
  } });
  assert.deepEqual(db.prepare('SELECT total_changes() AS n').get(), before);
  w.replace(row);
  assert.throws(() => checkBuyerStart(db, {}, () => observedAt, []), { code: 'previous_purchase_open' });
});

test('the protocol and audit show the checked report and leave receipt proof unavailable', async t => {
  const { protocolStageHelp, protocolView } = await import('../src/dacs/protocol-purchases.mjs');
  const { evaluateCompletionReadiness } = await import('../src/dacs/completion-readiness.mjs');
  const { row } = await reported(t);
  const view = protocolView(row), audit = evaluateCompletionReadiness(row, view);
  assert.match(protocolStageHelp(row), /seller says.*no delivery receipt.*not proven/i);
  const binding = audit.requirements.find(item => item.id === 'delivery.binding');
  assert.match(binding.reason, /seller says.*no delivery receipt.*not proven/i);
  assert.equal(binding.status, 'unavailable');
  assert.equal(audit.status, 'held');
});

test('Fresh commitment, transfer, unique claim and evidence are separate requirements for delivery', async t => {
  const f = await paid(t);
  f.verified = false;
  assert.equal((await f.read()).code, 'payment');
  f.verified = true;
  f.host.binding.profile.chainIdentity = 'other';
  assert.equal((await f.read()).ok, false);
  assert.equal(f.reports, 0);
  f.host.binding.profile.chainIdentity = chain;
  f.claimed = false;
  assert.equal((await f.read()).code, 'payment');
  f.claimed = true;
  f.payment.paymentAmount.amount = '2.1';
  assert.equal((await f.read()).code, 'proof');
  assert.equal(f.reads.length, 0);
  f.payment.paymentAmount.amount = '1.9';
  f.report.agreementHash = digest('other');
  const held = await f.read();
  assert.deepEqual(held, { ok: false, code: 'proof' });
  assert.equal(f.gates, 0);
});

test('The overdue query and second read require the retained deadline and finalized commitment', async t => {
  const { w, row, p } = await paid(t);
  p.stage = 'payment-evidenced';
  const now = () => row.terms.deadline + 120_001;
  const seen = [];
  const watch = createDeliveryDeadlineWatch({ db: w.db, ops: w.ops, store: { transaction, isUniqueViolation }, now,
    enabled: true, coordinates: { get: () => ({ verifiedAt: observedAt }) } });
  watch.setDeliveryCheck(saved => seen.push(saved.id));
  const persist = () => {
    w.replace(row);
    w.db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(row.id);
  };
  persist();
  await watch.sweep();
  assert.deepEqual(seen, [row.id]);
  assert.ok(deliveryDeadlineView(row, { enabled: true, now }));
  p.commitment.signer = buyer;
  persist();
  await watch.sweep();
  assert.deepEqual(seen, [row.id]);
  assert.equal(deliveryDeadlineView(row, { enabled: true, now }), null);
});

test('A six hour deadline and a price of 2.3 DEM reach the purchase as five fields at both adoption times', async t => {
  const { start, snapshot } = await import('./helpers/rfq-buyer.mjs');
  const { valuesDigest } = await import('../src/dacs/rfq-approval.mjs');
  const { agreementChallengeScope } = await import('../src/dacs/agreement-context-consumer.mjs');
  for (const minutes of [11, 70]) {
    const time = start + minutes * 60_000, w = prepared(t, { duration: 21600, time });
    const row = w.read(), p = row.state.protocol;
    Object.assign(p.listing.pricing, { bandCenter: { currency: 'DEM', amount: '2.5' }, minPct: 20, maxPct: 12 });
    row.terms.listing.contentHash = contentHash(p.listing);
    row.termsHash = contentHash(row.terms);
    Object.assign(snapshot(row), { termsHash: row.termsHash, valuesDigest: valuesDigest(row, feeLimits) });
    p.challengeScope = agreementChallengeScope({ operation: row, buyer, listing: p.listing });
    p.contextScopeHash = digest(p.challengeScope);
    p.sessionBegin.challengeScope = p.challengeScope;
    for (const { scope } of [p.sessionBegin, p.sessionCommandCapability]) Object.assign(scope, { listingPin: row.terms.listing, contextScopeHash: p.contextScopeHash });
    w.replace(row);
    const input = { jobId, agreementHash: digest('agreed'), price: { amount: '2.3', currency: 'DEM' }, payee, deadline: time + 21_600_000 };
    const seen = [];
    const holder = { withOperation: (_, id, run) => run((scope, body) => {
      seen.push(body);
      return scope.operationId === id && scope.generation === 1;
    }) };
    const result = await negotiatedPurchase({ holder, adoption: w.adoption }).adopt(w.operation, input);
    assert.equal(result.ok, true, result.code);
    assert.deepEqual(seen, [input]);
    assert.equal(w.read().terms.price.amountOs, '2300000000');
    assert.equal(w.state.walletCalls, 0);
  }
});

test('talk status uses the checked purchase and explains the missing receipt', async t => {
  const { buyerTalkService } = await import('../src/dacs/rfq-adoption.mjs');
  const { NO_RECEIPT_NOTICE, deliveryIsFinal } = await import('../src/dacs/purchase-protocol.mjs');
  const { row, local, p } = await reported(t);
  Object.assign(row.terms.protocol, { partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq' });
  row.termsHash = contentHash(row.terms);
  const { id: operationId, accountId } = row;
  const talk = { ...local.job.talk, operationId, jobId, limits: { listing: pin },
    binding: { operationId, accountId, jobId, seller, authority: local.job.authority },
    terms: { preparedAt: Date.parse(row.terms.preparedAt) } };
  const host = { buyer, accountId, withJobLock: (_, run) => run({ talk, payment: 'paid' }) };
  const service = buyerTalkService({ host, read: () => row });
  const status = async () => {
    const result = await service.talkStep({ action: 'status', jobId, operationId });
    assert.equal(result.ok, true, result.code);
    return result.value;
  };
  const shown = await status();
  assert.equal(shown.state, 'delivered');
  assert.equal(shown.sentence, NO_RECEIPT_NOTICE);
  p.agreement.hash = p.delivery.report.agreementHash = digest('other');
  p.delivery.deliverableRef.contentHash = p.delivery.anchorReceipt.contentHash = p.delivery.payloadHash = contentHash(p.delivery.report);
  p.sellerAnswer.delivery.contentHash = p.delivery.payloadHash;
  assert.equal(deliveryIsFinal(p), true, 'the report alone still checks out');
  assert.equal((await status()).state, 'paid');
});

const malformed = [null, '', false, 0, [], {}];
test('only a clean missing CREATE permits a fresh no-receipt result', async t => {
  const { row, p, answer, host } = await paid(t);
  const address = deliveryEvidenceAddress(jobId);
  const delivery = { ...answer.delivery, status: 'delivery-ready', evidencePublication: 'deferred-to-explicit-sdk-finaliser' };
  const mismatches = [];
  async function check(label, { read, offered, retained, pointer, prior } = {}, expected = false) {
    const purchase = structuredClone(row);
    Object.assign(purchase.state.protocol, prior);
    const result = await readDemDeliveryReady({ purchase, listing: p.listing, seller,
      answer: { ...answer, ...offered, delivery: { ...delivery, ...pointer } },
      retainedSignedCreates: retained, nativeDemDelivery: host.nativeDemDelivery,
      chainReadback: { ...host.chainReadback, readDeliveryEvidence: () => ({ status: 'indeterminate', pointer: POINTER_MISSING, ...read }) } });
    assert.equal(result.delivery.status, 'delivery-ready');
    assert.equal(contentHash(result.delivery.report), delivery.contentHash);
    if ((result.delivery.evidenceHold.sellerWritesNone === true) !== expected) mismatches.push(label);
  }
  await check('missing CREATE', { read: { pointer: POINTER_MISSING, authenticated: false } }, true);
  await check('unknown retained CREATEs', { retained: null });
  await check('empty retained CREATEs', { retained: {} }, true);
  await check('unmarked', { read: { pointer: undefined } });
  await check('timeout', { read: { pointer: undefined, reason: 'timeout' } });
  await check('unknown pointer', { read: { pointer: 'unreadable' } });
  for (const value of malformed) {
    const name = JSON.stringify(value);
    for (const field of ['code', 'authenticated', 'pointer']) {
      if (field !== 'authenticated' || value !== false) await check(field + name, { read: { [field]: value } });
    }
    await check('create map' + name, { offered: { publicSignedCreates: value } }, value !== null && typeof value === 'object' && !Array.isArray(value));
    await check('offered' + name, { offered: { publicSignedCreates: { [address]: value } } });
    await check('retained' + name, { retained: { [address]: value } });
    for (const field of ['evidenceReceipt', 'evidenceRef', 'evidenceHold']) {
      await check(field + name, { pointer: { [field]: value } });
      await check('previous ' + field + name, { prior: { sellerAnswer: { delivery: { ...delivery, [field]: value } } } });
    }
  }
  assert.deepEqual(mismatches, []);
});

test('a seller delivery receipt agrees with the chain on fresh reads and saved orders', async t => {
  const { purchaseDelivered } = await import('../src/dacs/purchase-protocol.mjs');
  const f = await paid(t);
  const { paymentEvidence, delivered, chainReadback } = (await f.read()).value;
  const { evidenceReceipt, evidencePublication, evidenceRef } = delivered.delivery;
  Object.assign(f.answer.delivery, { evidenceReceipt: structuredClone(evidenceReceipt), evidencePublication, evidenceRef });
  Object.assign(f.p, { paymentEvidence, sellerAnswer: f.answer, chainReadback, delivery: delivered.delivery, stage: 'delivered' });
  assert.equal(purchaseDelivered(f.row), true);
  const accepted = [];
  for (const key of ['receiptVersion', 'substrate', 'finalityProfile', 'nativeAddress', 'nonce', 'state',
    'observationDisposition', 'transactionRef', 'blockRef']) {
    const field = evidenceReceipt[key];
    f.answer.delivery.evidenceReceipt[key] = typeof field === 'object' ? { ...field, extra: true } : 'other';
    const result = await f.read();
    if (result.value.delivered.delivery.evidenceHold?.status !== 'rejected') accepted.push('fresh ' + key);
    if (purchaseDelivered(f.row)) accepted.push('saved ' + key);
    f.answer.delivery.evidenceReceipt[key] = field;
  }
  assert.deepEqual(accepted, []);
});

test('saved delivery requires the checked hold or the receipt for this exact job and hash', async t => {
  const { purchaseDelivered } = await import('../src/dacs/purchase-protocol.mjs');
  const pending = (await reported(t)).row, f = await paid(t);
  const { paymentEvidence, sellerAnswer, delivered, chainReadback } = (await f.read()).value;
  Object.assign(f.p, { paymentEvidence, sellerAnswer, chainReadback, delivery: delivered.delivery, stage: 'delivered' });
  const mismatches = [];
  function reject(row, path, value) {
    const copy = structuredClone(row), fields = path.split('.'), field = fields.pop();
    const target = fields.reduce((item, key) => item[key], copy.state.protocol);
    if (value === undefined) delete target[field];
    else target[field] = value;
    if (purchaseDelivered(copy)) mismatches.push([row.state.protocol.stage, path, value]);
  }
  for (const row of [pending, f.row]) {
    assert.equal(purchaseDelivered(row), true);
    for (const path of ['delivery.deliverableRef.anchor.kind', 'delivery.deliverableRef.anchor.locator',
      'delivery.evidenceHash', 'delivery.evidencePublication', 'sellerAnswer.delivery', 'sellerAnswer.delivery.evidenceHash',
      'sellerAnswer.delivery.status', 'sellerAnswer.delivery.logicalAddress', 'sellerAnswer.delivery.contentHash']) {
      for (const value of [undefined, ...malformed, 'other']) reject(row, path, value);
    }
    for (const field of ['evidenceHold', 'evidenceReceipt', 'evidenceRef']) {
      for (const value of malformed) reject(row, 'delivery.' + field, value);
    }
  }
  reject(pending, 'delivery.evidenceHold');
  for (const value of [...malformed, 'unknown']) {
    reject(f.row, 'sellerAnswer.delivery.evidencePublication', value);
    reject(pending, 'sellerAnswer.delivery.evidencePublication', value);
    reject(pending, 'sellerAnswer.publicSignedCreates', { [deliveryEvidenceAddress(jobId)]: value });
    reject(pending, 'chainReadback.' + deliveryEvidenceAddress(jobId), value);
  }
  reject(pending, 'sellerAnswer.delivery.status', 'delivered');
  reject(pending, 'sellerAnswer.delivery.evidencePublication', 'held-readback-only');
  for (const field of ['evidenceReceipt', 'evidenceRef']) {
    for (const row of [pending, f.row]) {
      for (const value of malformed) reject(row, 'sellerAnswer.delivery.' + field, value);
    }
    reject(f.row, 'delivery.' + field);
    reject(f.row, 'delivery.' + field + '.contentHash', digest('other'));
  }
  for (const field of ['evidenceRef.anchor.locator', 'evidenceRef.anchor.kind', 'evidenceReceipt.writer', 'evidenceReceipt.logicalAddress']) {
    reject(f.row, 'delivery.' + field, 'other');
  }
  assert.deepEqual(mismatches, []);
});

test('ordinary settled purchases retain the baseline stage-only command result', async () => {
  const { purchaseDelivered } = await import('../src/dacs/purchase-protocol.mjs');
  const { classifySavedPurchase } = await import('../../../scripts/testnet-buy/resume.mjs');
  const protocol = { listing: { pricing: { kind: 'fixed' } }, chainReadbackHeld: true, delivery: { evidenceHold: { status: 'pending' } } };
  const operation = { status: 'settled_verified', state: { protocol } };
  for (const stage of ['delivery-ready', 'delivered']) {
    protocol.stage = stage;
    const before = JSON.stringify(operation);
    assert.equal(purchaseDelivered(operation), true);
    assert.equal(JSON.stringify(classifySavedPurchase(operation)), JSON.stringify({
      state: 'ended', code: 'purchase_already_delivered', status: 'delivered',
      message: 'The saved purchase is already delivered; a new purchase needs a new state directory.',
    }));
    assert.equal(JSON.stringify(operation), before);
  }
});
