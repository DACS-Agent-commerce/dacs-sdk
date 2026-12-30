// A paid order whose Deliverable is signed and kept but not sent: a two-sided order reads the transfer again right before the
// kept bytes go out, across a restart too. An ordinary one-sided order sends its kept bytes as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { scriptedDemosNode } from './helpers/native-payment-node.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';
import { JOB, buyer, seller } from './helpers/protocol-fixture.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

// The two-sided seller of this file keeps its revision across a restart; these modules must load after that.
await loadRecoveryStart();
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { createDeliverableWalletJournal } = await import('../src/dacs/deliverable-wallet-journal.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');
const { createNativeDemDeliveryCapability } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { deliveryCheck, withDirectPaymentCreate } = await import('../src/dacs/seller-payment-resume.mjs');

const wallet = key => ({ ...key, signWallet: bytes => '0x' + key.signBytes(Buffer.from(bytes)).toString('hex') });

async function paidOrder(t, { twoSided }) {
  const f = await commitmentFixture(t, { ...(twoSided ? { vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE } : {}), deferPaymentEvidence: true });
  const sellerKey = wallet(seller), node = scriptedDemosNode(f.config.now, { buyer: wallet(buyer), onApply: () => f.advance(2_000) });
  const directory = mkdtempSync(join(tmpdir(), 'TEST-kept-delivery-')), signed = [], sent = [], hooks = { onSign: null, refuseSend: false }, passChecks = [];
  const chain = {
    readNetworkInfo: readInactiveForkNetworkInfo,
    readAccountNonce: async () => ({ nonce: node.accountNonce(sellerKey.address), blockHeight: node.blockHeight() }),
    readTransactionState: async ({ txHash }) => ({ state: node.transactionState(txHash), checkedThroughBlock: node.blockHeight() }),
  };
  const create = input => {
    const tx = node.create(sellerKey, input);
    return { signedTransaction: JSON.stringify(tx), txHash: tx.hash, nonce: tx.content.nonce };
  };
  const evidence = createPaymentEvidenceWalletJournal({ ...chain, path: join(directory, 'evidence.sqlite'),
    signCreate: async input => create(input), broadcast: async ({ signedTransaction }) => { node.receive(signedTransaction); } });
  const delivery = createDeliverableWalletJournal({ ...chain, path: join(directory, 'delivery.sqlite'),
    signCreate: async input => {
      // The shipped wallet's pass asks for this check at its last stop (create-pass.mjs).
      passChecks.push(typeof deliveryCheck());
      const kept = create(input);
      signed.push(sha256Hex(kept.signedTransaction));
      hooks.onSign?.();
      return kept;
    },
    broadcast: async ({ signedTransaction }) => {
      if (hooks.refuseSend) throw new Error('broadcast failed');
      sent.push(sha256Hex(signedTransaction));
      node.receive(signedTransaction);
    } });
  t.after(() => { evidence.close(); delivery.close(); rmSync(directory, { recursive: true, force: true }); });
  const read = async ({ logicalAddress, deliveryBinding }) => {
    const projection = await delivery.readSignedProjection({ logicalAddress });
    if (!projection || !node.hasTransaction(projection.hash)) return { status: 'absent', reason: 'not included' };
    return { ...await node.reader.read(logicalAddress, { expectedWriter: sellerKey.claim, expectedArtifactKind: 'Deliverable',
      expectedDeliveryBinding: deliveryBinding, signedProjection: projection }), signedProjection: projection };
  };
  Object.assign(f.config, {
    nativeDemDelivery: createNativeDemDeliveryCapability({ authority: 'TEST-admission', submitAuthorized: delivery.submitAuthorized, read,
      reconcile: async input => {
        const result = await read(input);
        return result.status !== 'present' ? result
          : { status: 'complete', reconciliationId: result.receipt.transactionRef.value, observedAt: result.receipt.observedAt };
      },
      verifyReceipt: async ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) =>
        node.reader.verifyReceipt({ logicalAddress, artifact: report, receipt, receiptContentHash, deliveryBinding,
          signedProjection: signedProjection ?? await delivery.readSignedProjection({ logicalAddress }),
          expectedWriter: sellerKey.claim, artifactKind: 'Deliverable' }) }),
    resumeDeliverableCreate: delivery.resume,
    nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: node.rpcUrl, fetchImpl: node.fetchImpl, anchorEvidence: evidence.anchorEvidence }),
    reconcilePaymentEvidence: evidence.reconcilePaymentEvidence,
    ...(twoSided ? { twoSided: () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 0 }), finalResultFrom: 'not-active', listed: async () => true }) } : {}),
  });
  const { agent, agreement } = await f.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  const [whole, fraction = ''] = agreement.terms.price.amount.split('.');
  const txHash = node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress,
    amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString() });
  f.advance(node.latestBlockMs() - f.config.now());
  const payment = { jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  const loseTransfer = () => { node.script.transferRead = (hash, record) => { if (hash === txHash) throw new Error('transfer unavailable'); return record; }; };
  const claim = async open => {
    try { return await open.submitPayment(payment); }
    catch (error) { return { status: 'refused', reason: error.code }; }
  };
  return { f, node, agent, delivery, writer: sellerKey.claim, signed, sent, hooks, passChecks, claim, loseTransfer, findTransfer: () => { node.script.transferRead = null; } };
}

async function signDelivery(w) {
  const answer = await w.claim(w.agent);
  assert.deepEqual([w.signed.length, w.sent.length], [1, 0], JSON.stringify(answer));
}

async function deliverOnce(w, agent) {
  let done = await w.claim(agent);
  for (let ask = 0; ask < 2 && done.delivery?.status !== 'delivery-ready'; ask += 1) done = await w.claim(agent);
  assert.equal(done.delivery?.status, 'delivery-ready', JSON.stringify(done));
  assert.equal(w.signed.length, 1, 'the Deliverable is signed once');
  assert.deepEqual([...new Set(w.sent)], w.signed, 'only the kept bytes are sent');
  assert.equal(w.node.applied.filter(row => row.artifactKind === 'Deliverable').length, 1);
}

test('two-sided: after a restart the kept Deliverable waits until the transfer verifies again, then is sent once', async t => {
  const w = await paidOrder(t, { twoSided: true });
  w.hooks.refuseSend = true;
  await signDelivery(w);
  w.agent.close();
  w.hooks.refuseSend = false;
  const next = await w.f.open();
  w.loseTransfer();
  const answer = await w.claim(next);
  assert.equal(w.sent.length, 0, 'nothing is sent for a transfer that cannot be read');
  assert.deepEqual([answer.status, answer.reason], ['held', 'payment_readback_required']);
  w.findTransfer();
  await deliverOnce(w, next);
});

test('two-sided: a transfer that stops verifying while the Deliverable is signed keeps the bytes unsent', async t => {
  const w = await paidOrder(t, { twoSided: true });
  w.hooks.onSign = w.loseTransfer;
  const answer = await w.claim(w.agent);
  assert.deepEqual([w.signed.length, w.sent.length], [1, 0]);
  assert.deepEqual([answer.status, answer.reason], ['held', 'payment_readback_required']);
  assert.deepEqual(w.passChecks, ['function'], 'the wallet pass gets the check');
  assert.equal(w.agent.deliveryStateOf(JOB).reason, 'payment_readback_required', 'the saved reason names the check, not a send');
  w.hooks.onSign = null;
  w.findTransfer();
  await deliverOnce(w, w.agent);
});

test('one-sided: the kept Deliverable is sent after a restart without another read of the transfer', async t => {
  const w = await paidOrder(t, { twoSided: false });
  w.hooks.refuseSend = true;
  await signDelivery(w);
  assert.deepEqual(w.passChecks, ['undefined']);
  w.agent.close();
  w.hooks.refuseSend = false;
  await deliverOnce(w, await w.f.open());
});

test('the wallet journal tells a refused payment check from a send whose outcome is unknown', async t => {
  const w = await paidOrder(t, { twoSided: true });
  w.hooks.refuseSend = true;
  await signDelivery(w);
  const logicalAddress = `dacs4:deliverable:${JOB}`, { data: report, metadata } = (await w.delivery.readSignedProjection({ logicalAddress })).content.data[1];
  const resume = check => withDirectPaymentCreate({ jobId: JOB }, () => w.delivery.resume({ logicalAddress, report, writer: w.writer, jobId: JOB, expectedJournalId: w.delivery.journalId,
    receiptContentHash: sha256Hex(canonicalize(report)), deliveryBinding: metadata.deliveryBinding, paymentCreateAdmission: 'direct' }, () => true, check));
  const refusal = Object.assign(new Error('the transfer cannot be read'), { code: 'payment_readback_required' });
  await assert.rejects(resume(async () => { throw refusal; }), error => error === refusal, 'nothing was sent, so this is no pending send');
  assert.equal((await resume(async () => {})).status, 'pending', 'a send that failed on its way stays unknown');
  w.hooks.refuseSend = false;
  assert.equal((await resume(async () => {})).status, 'rebroadcast');
  assert.deepEqual(w.sent, w.signed, 'the kept bytes went out once');
});
