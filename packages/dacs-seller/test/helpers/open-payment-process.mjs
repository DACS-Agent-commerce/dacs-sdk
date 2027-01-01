// One seller process over a scripted node. Recovery runs without a buyer before any next purchase.
import assert from 'node:assert/strict';
import { createFsSellerReceiptStore } from '@kynesyslabs/dacs';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import Database from 'better-sqlite3';
import { createSellerAgent } from '../../src/dacs/seller-agent.mjs';
import { createNativeDemDeliveryCapability, nativeDemDeliverySubmitsOf, provenUnsignedAbsence, readNativeDemDelivery,
  reconcileNativeDemDelivery, verifyNativeDemDeliveryReceipt } from '../../src/dacs/native-dem-delivery-consumer.mjs';
import { createOpenPaymentPass } from '../../src/dacs/seller-open-payments.mjs';
import { owesPaymentEvidence } from '../../src/dacs/payment-phase.mjs';
import { listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { createSellerDurableState } from '../../src/dacs/seller-durable-state.mjs';
import { sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { createSellerTransportStore, keepPurchaseProfileIfMissing } from './bound-transport-store.mjs';
import { PUBLIC_PROFILE } from './wire-authority-fixture.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../../src/dacs/native-payment-evidence-consumer.mjs';
const vetMode = 'counterparty';
import { agentSigning } from './agent-signing.mjs';
import { nativePaymentWorld } from './native-payment-wire-fixture.mjs';
import { demToOs } from './party-identity.mjs';
import { proposalAdmissionFixture, proposalForInput } from './proposal-admission-fixture.mjs';
import { JOB, NOW, buyer } from './protocol-fixture.mjs';
import { deliveryPaymentCheck } from './delivery-payment-check.mjs';
import { recoverAttempt } from './delivery-attempt.mjs';

const [root, cut, phase, output, format, nextHold] = process.argv.slice(2), file = join(root, 'node');
const nextJob = JOB.slice(0, -1) + 'B';
const directories = { data: join(root, 'data'), wallet: join(root, 'wallet') };
const cleanups = [], t = { after: (fn) => cleanups.push(fn) };
const previous = cut ? null : deserialize(readFileSync(file));
// The core lets go of a stopped process's lock by the age of its file, so a restart finds these files old (as own-run-host-child.mjs does).
if (previous) {
  const at = Date.now() / 1000 - 16 * 60;
  for (const store of ['sdk-fulfilment', 'sdk-receipts'].map((name) => join(directories.data, 'seller', name))) {
    for (const name of readdirSync(store, { recursive: true })) if (/\.(?:lock|reclaim)(?:$|\.)/.test(name)) utimesSync(join(store, name), at, at);
  }
}
const writes = previous?.writes ?? [], signed = previous?.signed ?? [];
const check = phase && !phase.startsWith('differs-') && deliveryPaymentCheck({ phase, directory: directories.wallet, current: () => world, signed, writes,
  onKept: () => stop(format ? cut : 'check'), state: previous?.check });
if (check) t.after(() => check.wallet.close());
let ledger, stateStoreParams;
const warningRun = cut === 'warning' || cut === 'repeat warning';
const ambiguous = cut === 'unclear delivery' || cut === 'unclear delivery after receipt' || warningRun;
let awaitingRead = false;
const stopBeforeDelivery = cut === 'receipt before delivery';
const receiptFirst = stopBeforeDelivery || cut === 'unclear delivery after receipt';
function loseDeliveryReply(delivery) {
  let unsigned = receiptFirst;
  return createNativeDemDeliveryCapability({
    authority: delivery.authority,
    submitAuthorized: async (...args) => {
      // The wallet's answer while another write holds its number: this Deliverable is not signed and may be asked for again.
      if (unsigned && !writes.includes('payment')) return { status: 'indeterminate', reason: 'sign-authorization-open: another write holds this wallet nonce' };
      unsigned = false;
      const answer = await nativeDemDeliverySubmitsOf(delivery).submitAuthorized(...args);
      assert.equal(answer.status, 'accepted');
      return { status: 'indeterminate', reason: 'no delivery reply' };
    },
    read: (...args) => awaitingRead ? { status: 'indeterminate', reason: 'read pending' }
      : unsigned ? provenUnsignedAbsence('not approved') : readNativeDemDelivery(delivery, ...args),
    reconcile: input => reconcileNativeDemDelivery(delivery, input),
    verifyReceipt: input => verifyNativeDemDeliveryReceipt(delivery, input),
  });
}
const startHost = async ({ dataDirectory, buildCapabilities }) => {
  const built = await buildCapabilities();
  if (check) {
    built.nativeDemDelivery = check.capability(built.nativeDemDelivery.authority);
    built.resumeDeliverableCreate = check.wallet.resume;
  }
  if (ambiguous || stopBeforeDelivery) built.nativeDemDelivery = loseDeliveryReply(built.nativeDemDelivery);
  mkdirSync(join(dataDirectory, 'transport'), { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: join(dataDirectory, 'transport', 'transport.sqlite'), now: built.now });
  ledger = store.challenges;
  const signing = agentSigning(built.signer, { historyDirectory: dataDirectory });
  stateStoreParams = { dir: join(dataDirectory, 'seller'), integritySigner: signing.integritySigner, listingPin: listingPin(built.listing) };
  const agent = await createSellerAgent({ ...built, ...signing,
    durableDirectory: join(dataDirectory, 'seller'), nativeArtifactAnchor: built.artifactAnchor, vetMode,
    // `finalResultFrom` as the host's own checks state it.
    twoSided: () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 0 }), finalResultFrom: 'not-active', listed: async () => true }),
    challengeLedger: ledger, closedBootstrapGate: () => null });
  // The product saves an order's profile with its first signed request. This world has no request route, and the seller's start reads it.
  sellerStoreInternals(store.boundStore).transaction(() => keepPurchaseProfileIfMissing(store.boundStore, JOB, PUBLIC_PROFILE, built.now()));
  if (output === 'next') sellerStoreInternals(store.boundStore).transaction(() => keepPurchaseProfileIfMissing(store.boundStore, nextJob, PUBLIC_PROFILE, built.now()));
  return { agent, integritySigner: signing.integritySigner, close: () => { agent.close(); store.close(); } };
};
const stop = (point) => {
  if (point !== cut) return;
  writeFileSync(file, serialize({ retained: world.retain(), writes, signed, counts: world.counts, now: world.clock(), check: check?.state }));
  process.kill(process.pid, 'SIGKILL');
};
const onEvent = (name, detail) => {
  if (name === 'walletSigned') signed.push(detail.bytesHash);
  if (name === 'evidenceSigned') stop('payment signed');
  if (name !== 'write') return;
  const kind = detail.address.split(':')[1];
  if (['deliverable', 'payment', 'evidence'].includes(kind)) {
    assert.equal(detail.bytesHash ?? world.node.applied.at(-1).hash, signed[writes.length]);
    writes.push(kind);
    stop(kind);
  }
};
let later = 0; // How far the wallet journal's own clock is moved on.
const world = await nativePaymentWorld(t, { walletNow: () => Date.now() + later, vetMode, directories, startHost, onEvent, retained: previous?.retained }).catch(error => {
  // A refused start never reaches `stop`: what it signed and sent until then is saved here.
  writeFileSync(join(root, 'refused'), serialize({ writes, signed, check: check?.state }));
  throw error;
});
const { agent } = world.host();
const journal = world.anchors.sourceJournal, put = journal.put.bind(journal);
journal.put = async (id, value) => {
  await put(id, value);
  const transaction = value.signedTransaction;
  if (transaction?.content.data[1].metadata.logicalAddress.startsWith('dacs4:')) signed.push(transaction.hash);
};

// The next file this process opens would take the number of a closed stderr, and the operator's line would be written into it. A read-only
// file keeps the number, so every write to it fails as it does on a closed stderr (EBADF).
function closeStderr() {
  closeSync(2);
  assert.equal(openSync('/dev/null', 'r'), 2);
}

// The seller keeps a receipt of each line its operator got. This reads it and saves nothing. The line is written beside the answer.
async function assertTold(reason, told) {
  const until = Date.now() + 5000, known = () => !agent.firstDiagnostic(JOB, reason, false);
  while (known() !== told && Date.now() < until) await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal(known(), told, reason);
}

// Observe committed revisions, including the intent saved before the adapter returns.
function observeSaves() {
  if (cut === 'warning') {
    const prepare = Database.prototype.prepare;
    Database.prototype.prepare = function (sql) {
      if (this.name.endsWith('seller-state.sqlite') && sql.startsWith('INSERT INTO seller_meta (key,value) VALUES (?, \'\')')) stop('warning');
      return prepare.call(this, sql);
    };
  }
  const exec = Database.prototype.exec;
  let revision = 0;
  Database.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (sql !== 'COMMIT' || !this.name.endsWith('seller-state.sqlite')) return result;
    const row = this.prepare('SELECT revision, value FROM seller_jobs WHERE job=?').get(JOB);
    if (!row || row.revision === revision) return result;
    revision = row.revision;
    const session = JSON.parse(row.value).payload.body.session, work = session.nativeEvidenceWork;
    if (phase === 'held' && session.deliveryHold?.result?.code === 'delivery-submission-ambiguous') stop(cut);
    if (work?.deliveryFirst) {
      if (stopBeforeDelivery && work.nativeReceipt) {
        assert.equal(work.evidenceDue, true);
        assert.ok(!session.deliveryReady);
        assert.deepEqual(writes, ['payment']);
        stop(cut);
      }
      const state = work.evidenceDiffers ? 'differs' : session.deliveryEvidenceWork?.receipt ? 'done' : session.deliveryEvidenceWork ? 'publication' :
        work.nativeReceipt ? 'receipt' : work.anchorAnswer ? 'answer' : work.anchorAttempts ? 'attempt' :
        session.deliveryReady ? 'ready' : session.deliveryEvidenceSigning ? 'signing' :
        session.deliveryAdapter?.reconciliationId ? 'accepted' : session.deliverySubmitted ? 'submitted' : work.auditSource ? 'source' : 'marked';
      stop(state);
    }
    return result;
  };
}

try {
  if (cut) {
    const paymentRequest = await order(JOB);
    const { txHash } = paymentRequest;
    const ask = () => agent.submitPayment(paymentRequest);
    if (!check) observeSaves();
    assert.deepEqual([writes, signed], [[], []]);
    if (check) await checkPayment(txHash);
    if (cut === 'differs' || cut === 'differs closed' || cut === 'differs legacy') {
      const other = 'f'.repeat(64);
      let incomplete = true;
      world.node.script.programRead = (record) => record?.metadata.logicalAddress.startsWith('dacs4:payment:')
        ? incomplete ? { ...record, interactionTxs: [] } : { ...record, createdByTx: other, interactionTxs: [other] }
        : record;
      assert.equal((await ask()).reason, 'payment_evidence_pending');
      assert.equal(agent.durableSessionOf(JOB).nativeEvidenceWork.evidenceDiffers, undefined);
      incomplete = false;
      if (cut === 'differs closed' || cut === 'differs legacy') {
        const beforeAttempts = agent.durableSessionOf(JOB).nativeEvidenceWork.anchorAttempts;
        const beforeWrites = writes.length, beforeSigned = signed.length;
        const beforeWalletSigs = world.counts.walletSignatures, beforeEvidenceSigs = world.counts.evidenceSignatures;
        if (cut === 'differs closed') closeStderr();
        const assertDiffers = async (answer, warned) => {
          assert.equal(answer.status, 'held');
          assert.equal(answer.reason, 'payment_evidence_differs');
          const session = agent.durableSessionOf(JOB), work = session.nativeEvidenceWork;
          assert.equal(owesPaymentEvidence(session), false);
          assert.equal(work.evidenceDiffers, true);
          await assertTold('payment_evidence_differs', warned);
          assert.equal(work.anchorAttempts, beforeAttempts);
          assert.equal(writes.length, beforeWrites);
          assert.equal(signed.length, beforeSigned);
          assert.equal(world.counts.walletSignatures, beforeWalletSigs);
          assert.equal(world.counts.evidenceSignatures, beforeEvidenceSigs);
        };
        await assertDiffers(await ask(), cut === 'differs legacy');
        await assertDiffers(await ask(), cut === 'differs legacy');
        if (cut === 'differs legacy') {
          agent.close();
          const store = await createSellerDurableState(stateStoreParams);
          await store.withJob(JOB, () => {
            const session = store.loadSession(JOB);
            delete session.nativeEvidenceWork.evidenceDiffersWarning;
            store.saveSession(session);
          });
          store.close();
        }
        writeFileSync(file, serialize({ retained: world.retain(), writes, signed, counts: world.counts, now: world.clock(), anchorAttempts: beforeAttempts }));
        process.kill(process.pid, 'SIGKILL');
      }
    }
    if (stopBeforeDelivery) {
      world.faults.walletSignature = 1;
      assert.equal((await ask()).status, 'held');
      assert.equal(agent.durableSessionOf(JOB).nativeEvidenceWork.evidenceDue, true);
      assert.deepEqual(writes, []);
    }
    if (ambiguous) {
      if (receiptFirst) {
        await ask();
        assert.deepEqual(writes, ['payment']);
        assert.ok(agent.durableSessionOf(JOB).nativeEvidenceWork.nativeReceipt);
      }
      await assert.rejects(ask, { code: 'native_delivery_reconciliation_required' });
      const session = agent.durableSessionOf(JOB);
      assert.equal(session.deliveryHold.result.code, 'delivery-submission-ambiguous');
      assert.equal(Boolean(session.nativeEvidenceWork.nativeReceipt), receiptFirst);
      await assertTold('delivery_unresolved', true);
      assert.deepEqual(writes, receiptFirst ? ['payment', 'deliverable'] : ['deliverable']);
      if (warningRun) {
        awaitingRead = true;
        assert.equal((await ask()).status, 'held');
        assert.deepEqual(writes, ['deliverable']);
      } else stop(cut);
    }
    if (!warningRun) {
      const answer = await ask();
      throw new Error(`unreached save ${cut}: ${answer.status} ${answer.reason ?? answer.delivery?.reason}`);
    }
  }
  if (previous && check) {
    world.advance(previous.now - world.clock() + (phase === 'lease' || output === 'matrix' ? 1000 : 61_000));
    await checkPayment();
  } else if (previous && phase?.startsWith('differs-')) await checkDiffers();
  else if (previous) await finish();
} finally {
  for (const fn of cleanups.reverse()) await fn();
}

async function checkPayment(txHash) {
  if (output === 'attempt' || format) {
    if (phase === 'held') observeSaves();
    await recoverAttempt({ agent, world, root, phase, check, signed, writes, txHash, format, nextHold });
    return stop(cut);
  }
  if (output === 'closed') closeStderr();
  const decision = await check.claim(agent, txHash);
  // The line and its receipt are written beside the answer. A process stopped between them gives the line again, so the stop waits for the receipt.
  if (output) await assertTold('delivery_unresolved', output === 'restored');
  else if (phase !== 'unsigned') await assertTold('delivery_unresolved', true);
  writeFileSync(join(root, 'decision'), JSON.stringify({ seller: agent.claim, decision }));
  if (phase !== 'complete' || output) stop(cut);
}

async function checkDiffers() {
  world.advance(previous.now - world.clock() + 61_000);
  if (output === 'closed') closeStderr();
  const { txHash } = agent.durableSessionOf(JOB).nativeEvidenceWork;
  const other = 'f'.repeat(64);
  world.node.script.programRead = (record) => record?.metadata.logicalAddress.startsWith('dacs4:payment:')
    ? { ...record, createdByTx: other, interactionTxs: [other] } : record;
  const ask = () => agent.submitPayment({ jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  const assertKept = async (answer, expectedWarned) => {
    assert.equal(answer.status, 'held');
    assert.equal(answer.reason, 'payment_evidence_differs');
    const session = agent.durableSessionOf(JOB), work = session.nativeEvidenceWork;
    assert.equal(owesPaymentEvidence(session), false);
    assert.equal(work.evidenceDiffers, true);
    await assertTold('payment_evidence_differs', expectedWarned);
    assert.equal(work.anchorAttempts, previous.anchorAttempts);
    assert.equal(writes.length, previous.writes.length);
    assert.equal(signed.length, previous.signed.length);
    assert.equal(world.counts.walletSignatures, 0);
    assert.equal(world.counts.evidenceSignatures, 0);
  };
  await assertKept(await ask(), output === 'closed' ? false : true);
  if (output === 'closed') {
    const sweep = createOpenPaymentPass({ agent, commands: null, wire: { stopped: () => false, now: world.clock }, trackWork: (run) => run() });
    await sweep();
    await assertKept(await ask(), false);
  }
  if (output === 'restored') await assertKept(await ask(), true);
  if (phase === 'differs-closed' && (output === 'closed' || output === 'restored')) {
    writeFileSync(file, serialize({ retained: world.retain(), writes, signed, counts: world.counts, now: world.clock(), anchorAttempts: previous.anchorAttempts }));
    process.kill(process.pid, 'SIGKILL');
  }
}

async function order(jobId) {
  const cleanup = [], fixture = await proposalAdmissionFixture({ after: (fn) => cleanup.push(fn) }, { ledger: () => ledger });
  fixture.advance(world.clock() - NOW);
  const { buyerIdentityBundle } = await fixture.input(agent, jobId);
  for (const fn of cleanup.reverse()) await fn();
  world.takeBuyerBundle(jobId, buyerIdentityBundle);
  const request = await proposalForInput(await world.inputOf(jobId));
  const { contribution } = await agent.receiveProposal(request);
  const agreement = await world.takeAgreement(jobId, request.proposal.plan, [request.proposal.buyerContribution, contribution]);
  await agent.commit({ jobId });
  const txHash = world.node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress, amountOs: demToOs(agreement.terms.price.amount) });
  return { jobId, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
}

async function finish() {
  if (output === 'next') {
    const saved = agent.durableSessionOf(JOB);
    const store = await createFsSellerReceiptStore({ dir: join(directories.data, 'seller', 'sdk-receipts') });
    const permit = await store.inspectPermit(saved.nativeEvidenceWork.intake.permitId);
    assert.equal(permit.status, 'already-consumed');
    assert.equal(permit.claim.jobId, JOB);
    assert.equal(saved.deliveryReady, undefined);
    if (saved.deliveryEvidenceSigning) {
      assert.deepEqual(writes, ['deliverable']);
      const db = new Database(join(directories.data, 'seller', 'seller-state.sqlite'), { readonly: true });
      try {
        const id = 'signature:' + saved.deliveryEvidenceSigning.bytesHash;
        assert.equal(db.prepare('SELECT id FROM seller_effects WHERE id = ?').get(id), undefined);
      } finally { db.close(); }
    } else assert.deepEqual(writes, []);
  }
  world.advance(previous.now - world.clock() + 61_000);
  if (output === 'permit') {
    const { txHash } = agent.durableSessionOf(JOB).nativeEvidenceWork;
    const { status, readback, reason } = await agent.submitPayment({ jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    const { evidenceSignatures, walletSignatures, walletBroadcasts, resends } = world.counts;
    return console.log(JSON.stringify({ status, readback, reason, writes, signed, evidenceSignatures, walletSignatures, walletBroadcasts, resends }));
  }
  const sweep = createOpenPaymentPass({ agent, commands: null, wire: { stopped: () => false, now: world.clock }, trackWork: (run) => run() });
  if (agent.durableSessionOf(JOB).nativeEvidenceWork.evidenceDiffers) {
    const { txHash, anchorAttempts } = agent.durableSessionOf(JOB).nativeEvidenceWork;
    const ask = () => agent.submitPayment({ jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    const other = 'f'.repeat(64);
    let response = 'different';
    world.node.script.programRead = (record) => record?.metadata.logicalAddress.startsWith('dacs4:payment:')
      ? response === 'different' ? { ...record, createdByTx: other, interactionTxs: [other] } : null
      : record;
    assert.equal((await ask()).reason, 'payment_evidence_differs');
    response = 'missing';
    const unknown = await ask();
    assert.equal(unknown.status, 'held');
    assert.equal(unknown.readback, 'indeterminate');
    assert.notEqual(unknown.reason, 'payment_evidence_differs');
    assert.equal(agent.durableSessionOf(JOB).nativeEvidenceWork.evidenceDiffers, true);
    assert.equal(agent.durableSessionOf(JOB).nativeEvidenceWork.anchorAttempts, anchorAttempts);
    delete world.node.script.programRead;
    assert.equal((await ask()).status, 'payment-evidenced');
    assert.equal(agent.durableSessionOf(JOB).nativeEvidenceWork.evidenceDiffers, undefined);
  }
  if (writes.length === 1 && writes[0] === 'payment') {
    const { txHash } = agent.durableSessionOf(JOB).nativeEvidenceWork;
    const claim = () => agent.submitPayment({ jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    const first = await claim();
    assert.equal(first.delivery.status, 'delivered');
    for (let i = 0; i < 2; i++) assert.deepEqual((await claim()).delivery, first.delivery);
  } else if (writes.length === 1) {
    world.node.script.transferRead = (hash, record) => {
      if (hash === signed[0]) throw new Error('delivery unavailable');
      return record;
    };
    await sweep();
    assert.equal(writes.length, 1);
    assert.equal(world.counts.walletSignatures, 0);
    delete world.node.script.transferRead;
    world.advance(60_000);
  }
  if (output === 'asks') {
    // The seller alone never sends a payment record again that is signed and kept. Only the buyer's ask does, and the wallet journal lets
    // ten minutes pass before it sends the same bytes (`confirmation-wait.mjs`). Phase 0 has both rules.
    await sweep();
    await sweep();
    assert.deepEqual([writes, signed.length], [['deliverable'], 2]);
    later = 600_000;
    const { txHash } = agent.durableSessionOf(JOB).nativeEvidenceWork;
    const answer = await agent.submitPayment({ jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    assert.equal(answer.delivery?.status, 'delivered', answer.reason);
  }
  await sweep();
  await sweep();
  assert.equal(signed.length, writes.length);
  assert.equal(new Set(signed).size, signed.length);
  const count = (name) => previous.counts[name] + world.counts[name];
  const session = agent.durableSessionOf(JOB);
  const summary = JSON.stringify({ writes, stage: session.stage, permits: world.grantedReceipts(), signatures: count('evidenceSignatures'),
    paymentCreates: count('walletSignatures'), resends: count('resends') });
  if (output === 'next') {
    assert.equal(session.stage, 'delivered');
    const next = await order(nextJob);
    const answer = await agent.submitPayment(next);
    assert.equal(answer.delivery?.status, 'delivered', answer.reason);
    await sweep();
    assert.deepEqual(writes, ['deliverable', 'payment', 'evidence', 'deliverable', 'payment', 'evidence']);
    assert.equal(world.grantedReceipts(), 2);
    assert.equal(agent.durableSessionOf(JOB).stage, 'delivered');
  }
  console.log(summary);
}
