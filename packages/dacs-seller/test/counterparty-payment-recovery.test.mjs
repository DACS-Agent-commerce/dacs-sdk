import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { mkdirSync } from 'node:fs';
import { scriptedDemosNode } from './helpers/native-payment-node.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';
import { JOB, buyer, seller } from './helpers/protocol-fixture.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

// The seller goes on with this order after a restart, so its start check must know the order's revision.
await loadRecoveryStart();
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { host } = await import('./helpers/buyer-credential-host.mjs');
const { until } = await import('./helpers/buyer-credential-world.mjs');
const { deliveryPaymentCheck } = await import('./helpers/delivery-payment-check.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');
const { SELLER_EFFECT_ROUTES } = await import('../src/dacs/seller-effect-routes.mjs');
const { hasEveryPaymentRecord } = await import('../src/dacs/payment-phase.mjs');

const wallet = key => ({ ...key, signWallet: bytes => '0x' + key.signBytes(Buffer.from(bytes)).toString('hex') });

for (const [deliveryEvidenceEnabled, expires] of [[false, false], [true, false], [true, true]]) {
  test(expires ? '5. the seller delivers exactly once after the buyer check expires across restart' : `a checked transfer delivers once while payment evidence is unreadable, then finishes on restart (delivery evidence ${deliveryEvidenceEnabled})`, async t => {
    const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE, deferPaymentEvidence: true });
    const sellerKey = wallet(seller), node = scriptedDemosNode(f.config.now, { buyer: wallet(buyer), onApply: () => f.advance(2_000) });
    const signed = [], evidence = [], directory = join(f.dir, '..');
    const delivery = deliveryPaymentCheck({ phase: 'included', directory, current: () => ({ node, sellerKey }),
      signed, onKept() {} });
    const journal = createPaymentEvidenceWalletJournal({
      path: join(directory, 'evidence.sqlite'), readNetworkInfo: readInactiveForkNetworkInfo,
      readAccountNonce: async () => ({ nonce: node.accountNonce(sellerKey.address), blockHeight: node.blockHeight() }),
      readTransactionState: async ({ txHash }) => ({ state: node.transactionState(txHash), checkedThroughBlock: node.blockHeight() }),
      signCreate: async input => {
        const tx = node.create(sellerKey, input);
        evidence.push(tx.hash);
        return { signedTransaction: JSON.stringify(tx), txHash: tx.hash, nonce: tx.content.nonce };
      },
      broadcast: async ({ signedTransaction }) => { node.receive(signedTransaction); },
    });
    t.after(() => { journal.close(); delivery.wallet.close(); });
    let checks, bundleHash;
    const checkDir = join(directory, 'buyer-check');
    if (expires) {
      mkdirSync(checkDir, { mode: 0o700 });
      checks = host(checkDir);
      t.after(() => checks.close());
      bundleHash = await checks.check(JOB);
      await checks.warm();
    }
    Object.assign(f.config, {
      deliveryEvidenceEnabled, nativeDemDelivery: delivery.capability('TEST-admission'), resumeDeliverableCreate: delivery.wallet.resume,
      nativePaymentEvidence: createNativePaymentEvidenceConsumer({
        rpcUrl: node.rpcUrl, fetchImpl: node.fetchImpl, anchorEvidence: journal.anchorEvidence,
      }),
      reconcilePaymentEvidence: journal.reconcilePaymentEvidence,
      twoSided: () => ({
        beforeSigning(id) { checks?.wire.agent.beforeSigning(id, bundleHash); },
        commitmentStart(id) { return checks ? checks.wire.agent.commitmentStart(id, bundleHash) : { height: 0 }; },
        finalResultFrom: 'not-active', // As the host's own checks state it.
        listed: async () => true,
      }),
    });
    const { agent, agreement } = await f.prepare();
    assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
    if (expires) {
      checks.close();
      checks = host(checkDir, { now: until + 1, committed: true });
      assert.equal(checks.admission.credentialRead(JOB).countsUntil, until);
      assert.ok(checks.state.now > until);
    }
    const [whole, fraction = ''] = agreement.terms.price.amount.split('.');
    const txHash = node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress,
      amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString() });
    f.advance(node.latestBlockMs() - f.config.now());
    const payment = { jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
    node.script.programRead = record => {
      if (record?.metadata?.artifactKind === 'SettlementEvidence') throw new Error('evidence read unavailable');
      return record;
    };
    const path = '/dacs/v1/payments';
    let outcome;
    const pending = await agent.submitPayment(payment, { transport: { path, check() {}, settle(value) { outcome = value; } } });
    assert.equal(pending.status, 'held');
    assert.equal(pending.reason, 'payment_evidence_pending');
    assert.equal(SELLER_EFFECT_ROUTES[path].endAfter({ ...outcome, text: JSON.stringify(pending) }, { retained: 'work' }).kind, 'open');
    const saved = agent.durableSessionOf(JOB);
    assert.equal(pending.deliveredEvidencePending.delivery.fulfilmentId, saved.deliveryReady.fulfilmentId);
    assert.equal(hasEveryPaymentRecord(saved), false);
    assert.deepEqual(node.applied.map(row => row.artifactKind), ['Deliverable', 'SettlementEvidence']);
    agent.close();

    delete node.script.programRead;
    const next = await f.open();
    const result = deliveryEvidenceEnabled ? await next.submitPayment(payment) : await next.resume({ jobId: JOB });
    assert.equal(result.status, 'payment-evidenced');
    assert.equal(result.delivery.status, deliveryEvidenceEnabled ? 'delivered' : 'delivery-ready', result.delivery.reason);
    assert.equal(f.local.writes.length, deliveryEvidenceEnabled ? 2 : 1);
    assert.equal(result.delivery.fulfilmentId, saved.deliveryReady.fulfilmentId);
    assert.equal(hasEveryPaymentRecord(next.durableSessionOf(JOB)), true);
    assert.deepEqual([signed.length, delivery.state.sends, evidence.length, node.applied.length], [1, 1, 1, 2]);
  });
}
