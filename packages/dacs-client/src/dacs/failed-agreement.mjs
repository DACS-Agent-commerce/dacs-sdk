import { canonicalize } from '@kynesyslabs/dacs';
import { provedCreateEnd } from '../wallet/create-end.mjs';
import { failedAgreementReads } from '../wallet/failed-agreement-create.mjs';
import { endedAgreement } from './sr2-plan.mjs';

// A bridge refusal by itself cannot end a purchase. Only its own saved proof can.
export const failedCreates = new WeakMap();

// The native intent and lane are written first. A stopped reader can finish the anchor,
// then the plan, then the purchase. Once the plan ends the lane may name a newer order.
export async function finishFailedAgreement({ input, claim, journal, source, key, adapterJournal, exactPut,
  requestHash, retained, result }) {
  if (!claim || input.artifactKind !== 'Agreement' || claim.logicalAddress !== input.logicalAddress
    || claim.agreementHash !== input.receiptContentHash) return;
  return journal.withWalletLock(key, async () => {
    const plan = await adapterJournal.get(claim.planId);
    if (!plan || plan.planId !== claim.planId || plan.nonce !== claim.nonce || plan.nativeAddress !== claim.nativeAddress
      || plan.logicalAddress !== claim.logicalAddress || plan.hash !== claim.agreementHash || requestHash(plan) !== claim.requestHash) return;
    const { hash } = plan.authorizedTransaction ?? {};
    const answer = (failure) => {
      const rejected = result('rejected', { code: 'agreement_create_failed' });
      failedCreates.set(rejected, { planId: plan.planId, transactionHash: hash, ...failure });
      return rejected;
    };
    if (endedAgreement(plan)) {
      const intent = await source.journal.get('devnet/native-transfer/' + hash);
      if (provedCreateEnd(intent, source.pins, plan.authorizedTransaction)
        && canonicalize(intent.failure) === canonicalize(plan.failure)) return answer(plan.failure);
      return;
    }
    if (plan.stage !== 'authorization-issued' || plan.transactionHash || !hash) return;
    const record = await journal.get(key);
    if (record?.hash !== hash || record.nonce !== claim.nonce || record.anchorReceipt
      || !['broadcast-started', 'sr2-readback-pending', 'broadcast-accepted'].includes(record.stage)
      || JSON.stringify(record.signedTransaction) !== JSON.stringify(plan.authorizedTransaction)) return;
    const kept = await retained(hash);
    if (!kept || canonicalize(kept.plan) !== canonicalize(plan)
      || JSON.stringify(kept.signedProjection) !== JSON.stringify(record.signedTransaction)) return;
    const writeProof = {};
    failedAgreementReads.set(writeProof, { plan, journal, requestHash: claim.requestHash });
    const read = await source.binding({ phase: 'readback', address: plan.owner, hash, writeProof });
    if (read?.disposition !== 'failed' || !read.resolved || read.hash !== hash || read.nonce !== plan.nonce || !read.failure) return;
    const { failure } = read;
    const closed = { ...record, stage: 'broadcast-accepted', observation: 'failed', included: false, failure };
    if (canonicalize(record) !== canonicalize(closed)) await exactPut(key, closed);
    await adapterJournal.put({ ...plan, stage: 'failed', transactionHash: hash, failure });
    return answer(failure);
  });
}
