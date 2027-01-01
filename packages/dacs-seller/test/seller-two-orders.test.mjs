// One running seller agent and policy wallet. Each buyer check uses the same Agreement and, once paid, the same transfer.
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import { withoutDiskWaits } from './helpers/without-waits.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fixedPriceAgreementLogicalAddress, finalizeFixedPriceAgreementContributions } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { jsonResponse, ok, refuseSignedConfirmation, blockAfterPayments, privateDataDirectory, replayNode, sellerPublications, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { APPROVAL_LEDGER, mnemonicSigner } from './helpers/seller-wallet-session-world.mjs';
import { paidState } from './helpers/seller-session-host-world.mjs';
import { policyApprovalFor } from './helpers/seller-node-wallet-ledger-world.mjs';
import { JOBS, sourceBinding } from './helpers/d5-policy-fixtures.mjs';
import { jobId, journalRows, roomWorld } from './helpers/wallet-journal-room-world.mjs';
import { openSignLineWorld, sellerFiles, signLines, writeKind } from './helpers/open-sign-line-world.mjs';
import { losingNode, SHOWN, spendNumber } from './helpers/lost-write-node.mjs';
import { buyer, JOB, NOW, fixtureRecord } from './helpers/protocol-fixture.mjs';
import { createDevnetPurchasedReportProducer, purchasedReportSize } from '../src/devnet-demo/deliverable.mjs';
import { createDevnetDemoDeliveryCapability } from '../src/devnet-demo/native-delivery.mjs';
import { WALLET_NUMBER_HELD } from '../src/devnet-demo/kept-unsent-number.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { listingPin, contributionVerifier, finalityCommitmentAddress, paymentEvidenceAddress, deliverableAddress, deliveryEvidenceAddress } from '../src/dacs/purchase-protocol.mjs';
import { bindCommitmentWindow } from '../src/devnet-demo/commitment-window.mjs';

const A = JOBS[0], B = JOB;
const commitment = finalityCommitmentAddress(B), payment = paymentEvidenceAddress(B, 'demos-native:DEM', 2);
const delivery = deliverableAddress(B), evidence = deliveryEvidenceAddress(B);
const writes = [commitment, payment, delivery, evidence];
const address = tx => tx.content.data[1].metadata?.logicalAddress;
const windowNode = { version: '1.0.0-rc.33', room10: true };

async function orders(t, now = () => NOW) {
  await withoutDiskWaits(t); // The stop is a single session check. Both orders run in this process.
  const directory = privateDataDirectory(t), signer = await mnemonicSigner(), { payments } = paidState();
  const node = Object.assign(replayNode(), windowNode, { blockAt: NOW, blockOf: blockAfterPayments });
  payments.joinBlocks(node);
  node.reply = payments.answer;
  const control = losingNode({ node }, { next: 'lands' });
  const signatures = await spyTransactionSignatures(t.mock);
  const purchases = new Map(), hashes = new Map(), asks = [];
  const history = () => journalRows(directory).history.filter(({ value }) => value.state === 'signed');
  // Arm the session's stop check for one call, at the first check after its signature is durable.
  let stopAfter = null;
  const stopped = () => stopAfter !== null && history().length > stopAfter;
  let listing;
  const inputs = { address: '0x' + signer.claim.slice('did:demos:agent:'.length), seller: signer.claim, sourceBinding: { ...sourceBinding },
    artifactAuthority: sellerPublications().demoArtifactPublication.authority, listingPin: () => listing,
    paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3, deliveredPayloadHash: job => hashes.get(job) ?? null,
    resolvePurchase: async job => purchases.get(job) ?? null };
  const { approve: policy } = policyApprovalFor({ t, evidencePath: join(directory, APPROVAL_LEDGER), inputs, now });
  // The payment record uses the retained approval interface. The other three use ordinary policy approval.
  const approve = Object.assign(async request => {
    asks.push(request.content.logicalAddress);
    const accepted = await policy(request);
    if (accepted && request.content.artifactKind === 'Deliverable') hashes.set(request.content.jobId, request.content.deliveryBinding.payloadHash);
    return accepted;
  }, policy, { retained: { ...policy.retained, prepare(request) {
    asks.push(request.content.logicalAddress);
    return policy.retained.prepare(request);
  } } });
  const world = await roomWorld(t, { directory, node, stopped, deliveryEvidence: true, options: { approve, ...windowDeployment(t), clock: { now } } });
  const { session } = await world.finalize(), anchor = world.port.artifactAnchor;
  inputs.sourceBinding = structuredClone(session.transport.transportBinding);
  const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
  const fixture = await commitmentFixture(t, { publisher: anchor, seller: signer, deferPaymentEvidence: true });
  listing = listingPin(fixture.listing);
  const { offering, listingId, listingVersion } = fixture.listing;
  const size = purchasedReportSize({ listingId, title: offering.title }, listingVersion, '');
  Object.assign(fixture.config, {
    nativePaymentEvidence: session.nativePaymentEvidence, reconcilePaymentEvidence: session.paymentEvidence.reconcilePaymentEvidence,
    nativeDemDelivery: createDevnetDemoDeliveryCapability({ authority: anchor.authority, anchor, deliveryEvidenceEnabled: true }),
    deliverableProducer: createDevnetPurchasedReportProducer({ producer: signer.claim, produce: () => 'x'.repeat(offering.deliverable.expectedSizeBytes - size) }),
    deliveryEvidenceEnabled: true,
  });
  const { request, agreement, agent: first } = await fixture.prepare();
  let agent = first;
  const proposal = await fixture.proposal(agent, A);
  const accepted = await agent.receiveProposal(proposal);
  assert.equal(accepted.disposition, 'complete');
  const earlier = await finalizeFixedPriceAgreementContributions(proposal.proposal.plan, [proposal.proposal.buyerContribution, accepted.contribution], contributionVerifier);
  for (const { transportIdentity } of [request, proposal]) {
    const { jobId, agreementHash } = transportIdentity;
    purchases.set(jobId, { jobId, seller: signer.claim, buyer: buyer.claim, listingPin: listing, sourceBinding: inputs.sourceBinding,
      verifiedAgreementBinding: { ...inputs.sourceBinding }, agreementHash, amountOs: '2500000000', paymentObserved: false, paymentTxRef: null, prePaymentOpen: true });
  }
  bindCommitmentWindow(session.artifactJournal, job => ({ agreementHash: purchases.get(job).agreementHash, agreement: job === B ? agreement : earlier }), now);
  const commit = () => agent.commit({ jobId: B });
  const pay = () => {
    const [payout] = agreement.terms.payoutBindings, purchase = purchases.get(B);
    const txHash = payments.include({ payee: payout.payeeAddress, amountOs: purchase.amountOs, includedAt: NOW });
    Object.assign(purchase, { paymentObserved: true, paymentTxRef: { kind: 'demos', txHash, blockNumber: 7 }, prePaymentOpen: false });
    return () => agent.submitPayment({ jobId: B, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  };

  // The node accepts into its mempool. The submitting call loses the first observation. Later reads see pending until inclusion.
  const pending = async (target, submit) => {
    const reply = node.reply;
    node.reply = row => {
      if (row.body?.params[0]?.extra === 'broadcastTx' && address(node.broadcasts.at(-1)) === target) control.next = 'forgotten';
      return reply(row);
    };
    try { await submit(); } finally { node.reply = reply; control.next = 'lands'; }
    const tx = node.broadcasts.at(-1);
    assert.equal(address(tx), target);
    assert.equal(node.applied.has(tx.hash), false);
    control.shown.set(tx.hash, SHOWN.pending);
    return tx;
  };
  const include = tx => {
    control.shown.delete(tx.hash);
    node.applied.set(tx.hash, tx);
    node.nonce = tx.content.nonce;
  };

  // Let B reach the preceding CREATE, then include that write before A takes the next number.
  async function readyFor(target) {
    if (target === commitment) return commit;
    assert.equal((await commit()).status, 'committed');
    const claim = pay();
    if (target === delivery) include(await pending(payment, async () => assert.equal((await claim()).status, 'held')));
    if (target === evidence) {
      // B's own signed Deliverable still requires reconciliation when its inclusion is unknown.
      include(await pending(delivery, () => assert.rejects(claim, { code: 'native_delivery_reconciliation_required', status: 503 })));
    }
    return claim;
  }

  async function startA(unsent) {
    const saved = fixture.controls.agreement;
    fixture.controls.agreement = fixtureRecord(fixedPriceAgreementLogicalAddress(A), earlier, buyer);
    const issue = () => assert.rejects(() => agent.commit({ jobId: A }), { code: 'commitment_failed', status: 503 });
    try {
      if (!unsent) return await pending(finalityCommitmentAddress(A), issue);
      stopAfter = history().length;
      await issue();
      const savedWrites = history();
      assert.equal(savedWrites.length, stopAfter + 1);
      const tx = JSON.parse(Buffer.from(savedWrites.at(-1).value.bytes, 'base64'));
      assert.equal(address(tx), finalityCommitmentAddress(A));
      assert.equal(await transfer(tx), undefined);
      losingNode({ node }, { next: 'lands', unsent: tx.hash });
      return tx;
    } finally { stopAfter = null; fixture.controls.agreement = saved; }
  }
  const restart = async () => {
    agent.close();
    const { session: reopened } = await world.restart(), anchor = world.port.artifactAnchor;
    bindCommitmentWindow(reopened.artifactJournal, job => ({ agreementHash: purchases.get(job).agreementHash, agreement: job === B ? agreement : earlier }), now);
    agent = await fixture.open({ nativeArtifactAnchor: anchor, nativePaymentEvidence: reopened.nativePaymentEvidence,
      reconcilePaymentEvidence: reopened.paymentEvidence.reconcilePaymentEvidence,
      nativeDemDelivery: createDevnetDemoDeliveryCapability({ authority: anchor.authority, anchor, deliveryEvidenceEnabled: true }) });
  };
  const transfer = tx => world.session.transport.journal.get('devnet/native-transfer/' + tx.hash);
  const paymentError = () => {
    const work = agent.durableSessionOf(B).nativeEvidenceWork;
    return work.anchorRetryError ?? work.anchorError;
  };
  const effects = () => ({ asks: [...asks], signs: [...signatures], confirms: node.confirms.map(address), sends: node.broadcasts.map(address),
    authorizations: signLines(directory).signed.length, payments: payments.saved().transfers.length });
  return { node, control, restart, directory, readyFor, startA, transfer, include, effects, paymentError };
}

for (const [kind, target] of [['FinalityCommitmentRecord', commitment], ['payment evidence', payment], ['Deliverable', delivery], ['SettlementEvidence', evidence]]) {
  for (const unsent of [false, true]) {
    test(kind + ' resumes on the next buyer check after ' + (unsent ? 'proof that an unsent commitment never executed' : 'inclusion of a pending commitment'), async t => {
      const seller = await orders(t), { node, effects, transfer } = seller;
      const check = await seller.readyFor(target);
      const a = await seller.startA(unsent), before = effects();
      const earlier = writes.slice(0, writes.indexOf(target));
      assert.deepEqual(before.asks, [...earlier, address(a)]);
      assert.deepEqual(before.sends, unsent ? earlier : before.asks);
      assert.deepEqual(before.confirms, before.sends);
      assert.equal(before.signs.length, before.asks.length);
      assert.equal(before.payments, target === commitment ? 0 : 1);
      if (!unsent) assert.equal((await transfer(a)).stage, 'broadcast-accepted');

      const wait = async () => {
        if (target === commitment) await assert.rejects(check, { status: 503, code: 'commitment_failed' });
        else {
          const answer = await check();
          if (target === payment) {
            assert.equal(answer.status, 'held');
            assert.equal(answer.anchorError.code, 'signer_lane_busy');
            assert.equal(seller.paymentError().blockingHash, a.hash);
          } else {
            assert.equal(answer.status, 'payment-evidenced');
            assert.equal(answer.delivery.status, target === delivery ? 'held' : 'delivery-ready');
            assert.ok(answer.delivery.reason.includes(a.hash));
            if (target === delivery) assert.ok(answer.delivery.reason.includes(WALLET_NUMBER_HELD));
          }
        }
        assert.deepEqual(effects(), before);
      };
      await wait();
      if (unsent) {
        node.head = a.content.reference_block + EXECUTION_WINDOW_BLOCKS;
        await wait();
        const { closing } = await transfer(a);
        assert.equal(closing.block.number, node.head);
        assert.equal(closing.block.hash, node.blockHash(node.head));
        node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS - 1;
        await wait();
        node.head++;
      } else {
        await wait();
        seller.include(a);
      }

      const answer = await check();
      if (target === commitment) assert.equal(answer.status, 'committed');
      else assert.deepEqual([answer.status, answer.delivery.status], ['payment-evidenced', 'delivered']);
      if (unsent) {
        const proof = await transfer(a);
        assert.equal(proof.hash, a.hash);
        assert.equal(proof.failure.blockNumber, proof.closing.block.number);
      }
      const remaining = target === commitment ? [commitment] : writes.slice(earlier.length);
      const after = effects();
      assert.deepEqual(after.asks, [...before.asks, ...remaining]);
      assert.deepEqual(after.signs, [...before.signs, ...remaining.map((_, i) => a.content.nonce + (unsent ? 0 : 1) + i)]);
      assert.deepEqual(after.sends, [...before.sends, ...remaining]);
      assert.deepEqual(after.confirms, after.sends);
      assert.equal(after.payments, before.payments);
      assert.equal(node.broadcasts.filter(tx => tx.hash === a.hash).length, unsent ? 0 : 1);
      assert.equal([...node.applied.values()].filter(tx => address(tx) === target).length, 1);
    });
  }
}

test('a new CREATE reads no finished transaction by hash', async t => {
  await withoutDiskWaits(t);
  const reads = [];
  const seller = await openSignLineWorld(t, sellerFiles(t), {
    deployment: windowDeployment(t),
    script(node) {
      Object.assign(node, windowNode);
      losingNode({ node }, { next: 'lands' });
      const reply = node.reply;
      node.reply = row => {
        const { message, data } = row.body?.params[0] ?? {};
        if (message && data?.hash) reads.push(data.hash);
        return reply(row);
      };
    },
  });
  const create = async index => {
    const answer = await writeKind(seller, 'commitment', jobId(index));
    assert.equal(answer.status, 'present', answer.reason);
    return answer.receipt.transactionRef.value;
  };
  const finished = new Set();
  for (let i = 0; i < 12; i++) finished.add(await create(i));
  assert.equal(finished.size, 12);
  for (const hash of finished) {
    const row = await seller.session.transport.journal.get('devnet/native-transfer/' + hash);
    assert.equal(row.stage, 'observed');
  }
  reads.length = 0;
  const next = await create(12);
  assert.ok(reads.includes(next));
  assert.equal(reads.filter(hash => finished.has(hash)).length, 0);
});

for (const target of [delivery, payment]) for (const restart of [false, true]) {
  const name = target === delivery ? 'Deliverable' : 'payment evidence';
  test(`reopened ${name} lost at the node, ${restart ? 'with' : 'without'} restart`, { timeout: 180_000 }, async t => {
    let at = NOW;
    const seller = await orders(t, () => at), { node, control, effects, transfer } = seller;
    const claim = await seller.readyFor(payment), reply = node.reply;
    const writesAt = list => list.filter(tx => address(tx) === target);
    const sends = () => writesAt(node.broadcasts);
    let refused = false, missing = null, blocked = false;
    node.reply = async row => {
      const call = row.body.params[0];
      if (!refused && call.extra === 'confirmTx' && address(call.data) === target) {
        refused = true;
        return refuseSignedConfirmation(call.data);
      }
      if (call.extra === 'broadcastTx' && sends().length === 1 && address(node.broadcasts.at(-1)) === target) {
        control.next = 'forgotten';
        try { return await reply(row); } finally { control.next = 'lands'; }
      }
      if (call.message === 'getBlockByNumber' && call.data.blockNumber === missing) {
        blocked = true;
        return jsonResponse(ok(null));
      }
      return reply(row);
    };
    const held = async () => {
      const answer = await claim().catch(error => {
        assert.deepEqual([target, error.code, error.status], [delivery, 'native_delivery_reconciliation_required', 503]);
        return null;
      });
      if (answer) assert.equal(answer.delivery?.status ?? answer.status, 'held', answer.anchorError?.code);
      assert.equal(effects().payments, 1);
      assert.equal(writesAt([...node.applied.values()]).length, 0);
    };
    await held();
    const [original] = writesAt(node.confirms), signed = effects().signs;
    assert.deepEqual([refused, sends().length], [true, 0]);
    at += 600_000;
    await held();
    assert.deepEqual(writesAt(node.confirms), [original, original]);
    assert.deepEqual(sends(), [original]);
    if (target === delivery) assert.equal((await transfer(original)).storageWriteReopened, true);
    else assert.ok(journalRows(seller.directory).native.some(({ value }) => value.active?.finalDispatch === original.hash));
    if (restart) await seller.restart();

    // The second confirmation gap is twenty minutes. Leave the chain inside the window.
    at += 1_200_000;
    await held();
    // A different transaction taking this number cannot decide the lost hash's fate.
    if (restart) spendNumber(node, original.content.from);
    node.head = original.content.reference_block + EXECUTION_WINDOW_BLOCKS;
    await held();
    const closing = node.head;
    node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS - 1;
    await held();
    node.head++;
    missing = closing + 2;
    await held();
    assert.equal(blocked, true);
    assert.deepEqual(effects().signs, signed);
    assert.deepEqual(sends(), [original]);

    missing = null;
    // Let the interval saved by the in-window claim expire as well.
    at += 600_000;
    const ready = await claim();
    assert.deepEqual([ready.status, ready.delivery?.status], ['payment-evidenced', 'delivered']);
    assert.deepEqual((await claim()).delivery, ready.delivery);
    assert.equal(effects().payments, 1);
    assert.deepEqual(writesAt([...node.applied.values()]), [sends()[1]]);
    assert.equal(sends().length, 2);
    assert.notEqual(sends()[1].hash, original.hash);
    assert.equal(sends()[1].content.nonce, original.content.nonce + Number(restart));
    assert.equal(effects().signs.length, writes.length + 1);
    for (const item of writes) assert.equal([...node.applied.values()].filter(tx => address(tx) === item).length, 1);
  });
}
