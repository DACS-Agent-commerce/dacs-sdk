import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { provedCreateEnd, provedFailure, savedForks } from '../wallet/create-end.mjs';
import { lastRunBlock } from '../wallet/reference-block-window.mjs';
import { planRequestHash } from './agreement-create-delivery.mjs';
import { releasedAgreementPlan } from './released-agreement-plan.mjs';
import { savedCreateCall } from './create-call-journal.mjs';
import { integer, signedCreateMatchesPlan } from './sr2-create-comparison.mjs';

// Both purchase gates use the same terminal stages for a retained storage plan.
export const DEMOS_SR2_EVIDENCE_MODE = 'explicit-pinned-transport-single-node';

// The stages and reasons of a plan that ended, as the adapter saves them.
export const PURCHASE_ENDED = 'purchase-ended-before-handoff';
// The handoff was issued to the host, whose own record proves the request never left it.
export const PURCHASE_ENDED_UNFETCHED = 'purchase-ended-before-fetch';
// Its purchase ended after the handoff, and the wallet's own row proved that its key was never called for it.
export const PURCHASE_ENDED_KEY_NEVER_CALLED = 'purchase-ended-key-never-called';
// The wallet refused the write in the call that handed it over, before its key was called.
export const REFUSED_BEFORE_SIGNATURE = 'refused-before-signature';
// Terminal stage for an unsigned plan retired after wallet denial or before handoff.
export const DENIED_UNSIGNED = 'denied-unsigned';
// Terminal stage of an issued CREATE that can never be included any more. Its key may have been called, so it is not called unsigned.
export const NEVER_INCLUDED = 'never-included';

// The pending take belongs only to an issued handoff. A completed
// retirement carries its own evidence, including any proven take id.
export function withoutPendingTake(record) {
  if (![DENIED_UNSIGNED, NEVER_INCLUDED].includes(record.stage) || !Object.hasOwn(record, 'pendingTakenRequestId')) return record;
  const ended = { ...record };
  delete ended.pendingTakenRequestId;
  return ended;
}

export const endedAgreement = plan => plan.stage === 'failed' && plan.artifactKind === 'Agreement'
  && plan.authorizedTransaction?.hash === plan.transactionHash && /^[0-9a-f]{64}$/.test(plan.transactionHash)
  && provedFailure(plan);

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const walletDenials = new Set(['refused-before-signature', 'explicit-wallet-denial-without-signed-record']);

// The plan points to the durable closing block. Both wallet gates and repeat retirement check that record.
async function provenEnd(plan, journal, source) {
  const { reason, proof } = plan.retirement ?? {}, { nonce } = plan;
  if (!proof || !source?.pins || !Number.isSafeInteger(nonce) || nonce < 1) return false;
  let row, content;
  if (reason === 'key-call-ended') {
    if (proof.numberUsedBy !== null || proof.sameLogicalAddress !== false || plan.authorizedTransaction) return false;
    row = (await savedCreateCall(plan, journal, source))?.row;
    if (!provedCreateEnd(row) || row.requestHash !== planRequestHash(source.pins.network, plan)) return false;
    content = JSON.parse(row.contentJson);
  } else if (reason === 'signed-create-ended') {
    if (!hash(proof.hash) || proof.nonce !== nonce || proof.neverExecuted !== true) return false;
    row = await source.journal.get('devnet/native-transfer/' + proof.hash);
    const signed = row?.signedTransaction;
    if (row?.stage !== 'failed' || row.hash !== proof.hash || signed?.hash !== proof.hash || row.receipt
      || row.failure?.blockHash !== undefined || row.failure?.supersededByHash !== undefined || row.failure?.nonceFence !== nonce - 1
      || row.failure.blockNumber !== row.closing?.block?.number || row.failure.usedByFailure !== undefined
      || (plan.authorizedTransaction && plan.authorizedTransaction.hash !== row.hash)
      || row.networkBinding?.network !== source.pins.network || row.networkBinding.chainIdentity !== source.pins.chainIdentity
      || row.networkBinding.pinVersion !== source.pins.pinVersion) return false;
    content = signed.content;
    if (!content || sha256Hex(JSON.stringify(content)) !== proof.hash) return false;
  } else return false;
  if (Object.hasOwn(row, 'storageWriteReferenceBlock') && !integer(row.storageWriteReferenceBlock)) return false;
  const block = row.closing?.block, last = lastRunBlock(content.reference_block, row.storageWriteReferenceBlock);
  // A block saved without the node build it was read on proves nothing. Such a record stays held.
  return row.nonce === nonce && savedWindowBuild(row.closing?.build) && last !== null && Number.isSafeInteger(block?.number) && block.number >= last && hash(block.hash)
    && content.type === 'storageProgram' && content.network === source.pins.network && content.chainIdentity === source.pins.chainIdentity
    && signedCreateMatchesPlan(content, plan) && savedForks(row.closing);
}

export async function holdsLane(plan, writer, journal, source) {
  if (plan.writer !== writer || plan.stage === 'verified') return false;
  if (endedAgreement(plan)) {
    try {
      const intent = await source.journal.get('devnet/native-transfer/' + plan.transactionHash);
      return !provedCreateEnd(intent, source.pins, plan.authorizedTransaction) || intent.nonce !== plan.nonce
        || canonicalize(intent.failure) !== canonicalize(plan.failure);
    } catch { return true; }
  }
  if (plan.stage === 'denied-unsigned') {
    if (plan.artifactKind !== 'Agreement' && plan.artifactKind !== 'CompositeVerificationRecord' && walletDenials.has(plan.retirement?.reason)) return false;
    try { return !await releasedAgreementPlan(plan, journal, source); } catch { return true; }
  }
  if (plan.stage !== 'never-included') return true;
  try { return !await provenEnd(plan, journal, source); } catch { return true; }
}

export function descriptor(record) {
  const { planId, logicalAddress, nativeAddress, writer, nonce, hash, envelopeHash, stage, transactionHash } = record;
  return { planId, logicalAddress, nativeAddress, writer, nonce, contentHash: hash, envelopeHash, stage,
    ...(transactionHash ? { transactionHash } : {}), evidenceMode: record.evidenceMode ?? DEMOS_SR2_EVIDENCE_MODE };
}

export function planReaders({ journal, sourceInputs, scope, walletKey, ownRecords, clone, sourceCapability }) {
  const held = (plan, writer) => holdsLane(plan, writer, journal.wallet, sourceCapability);
  async function holders(writer) {
    const open = [];
    for (const plan of await ownRecords()) if (await held(plan, writer)) open.push(plan);
    return open;
  }

  async function retainedPlan(planId, input) {
    const wanted = { ...sourceInputs(input), scope }, saved = await journal.get(planId);
    return saved && ['scope', 'writer', 'logicalAddress', 'hash', 'envelopeHash', 'artifactKind'].every((name) => saved[name] === wanted[name]) ? descriptor(saved) : null;
  }

  // Only retirement sees a held plan as issued. Its durable stage still prevents another handoff.
  async function retirementPlan(plan) {
    if (plan.stage !== 'never-included' || !['nonce-passed', 'key-call-ended'].includes(plan.retirement?.reason)
      || plan.handoffMark !== 1 || plan.authorizationProfile !== 'embedded-storage-anchor-create' || !await held(plan, plan.writer)) return plan;
    return { ...plan, stage: 'authorizedTransaction' in plan ? 'authorization-issued' : 'handoff-issued' };
  }

  const preparedPlans = (writer) => journal.withWalletLock(walletKey(writer), async () => {
    const candidates = [];
    for (const saved of await ownRecords()) {
      if (saved.writer !== writer || saved.artifactKind !== 'Agreement') continue;
      const plan = saved.retirement?.reason === 'nonce-passed' ? await retirementPlan(saved) : saved;
      if (['prepared', 'handoff-issued'].includes(plan.stage)) candidates.push(clone(plan));
    }
    return candidates;
  });

  return { retainedPlan, preparedPlans, holders, held, retirementPlan };
}
