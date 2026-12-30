import { canonicalize, decodeDemosAnchorReceiptProof, demosSignedTransactionProofHash, sha256Hex } from '@kynesyslabs/dacs';
import { agreementTerms, plainJson } from './purchase-protocol.mjs';
import { assertRetainedProofUnchanged } from './retained-native-lane-proof.mjs';
import { pendingClosedPlan, settleClaimedAgreementCreate } from './demos-sr2-wallet-bridge.mjs';
import { walletLane, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { paymentWindow } from './retained-payment-end.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from './seller-sr2-agreement-consumer.mjs';

const contexts = new WeakMap();

/** The payment reader for the same active protocol and wallet that issued the Agreement. */
export const retainedPaymentWindow = (protocol, stores) => paymentWindow(contexts.get(protocol), stores);

/** Associate an internal protocol with the locks and store it uses to submit Agreements. */
export function registerAgreementSettlement(protocol, context) {
  contexts.set(protocol, context);
}

/** Only an active public protocol can finish a retained Agreement. */
export function shareAgreementSettlement(publicProtocol, internalProtocol) {
  if (publicProtocol.submitAgreement) contexts.set(publicProtocol, contexts.get(internalProtocol));
}

const requestKeys = new Set(['accountId', 'operationId', 'signal']);
const receiptOf = (row) => row?.state.protocol?.agreement?.anchorReceipt ?? row?.state.protocol?.walletAnchorReceipt;
const verified = (operation) => ({ operation, verification: { outcome: 'verified' } });

/** Authenticate a settlement request and bound the read of its purchase's retained proof. */
export function settlementRequest({ assertPurchaseOpen, assertPassiveRequest, passiveOwner, retainedRows, raceWithDeadline, chainReadTimeoutMs }) {
  return (request) => {
    assertPurchaseOpen();
    assertPassiveRequest(request, requestKeys);
    const { accountId, operationId, signal } = request;
    const owner = () => passiveOwner(accountId, operationId);
    const operation = owner(), readRows = () => retainedRows(accountId, operationId);
    const unavailable = { operation, verification: { outcome: 'chain_unavailable' } };
    const read = async (reader) => {
      try { return await raceWithDeadline((options) => reader(operation, options), { timeoutMs: chainReadTimeoutMs, signal }); }
      catch { return null; }
    };
    return { operation, owner, readRows, read, signal, unavailable, assertPurchaseOpen };
  };
}

// A saved receipt needs no new chain read. Only its exact accepted CREATE can inherit the journal key's lane.
async function settleSaved(context, { operation, owner, signal, unavailable, assertPurchaseOpen }) {
  const receipt = receiptOf(operation), claim = context?.createClaim.soleClaimOf(operation);
  if (!claim) return verified(operation);
  const { network, journal, sourceCapability } = context.walletConfig;
  const address = operation.terms.buyer.wallet, chainIdentity = sourceCapability.pins.chainIdentity;
  if (network !== operation.terms.network || chainIdentity !== operation.terms.domain?.chainIdentity) return unavailable;
  const lane = walletLane({ network, chainIdentity, address }), key = walletLaneKey(lane);
  try {
    return await journal.withWalletLock(key, async () => {
      const row = await journal.get(key), hash = receipt.transactionRef.value;
      if (row == null) return verified(operation);
      if (Object.hasOwn(row, 'lane') && row.lane !== lane) return unavailable;
      if (row.hash !== hash && /^[0-9a-f]{64}$/.test(row.hash) && Number.isSafeInteger(row.nonce) && row.nonce > claim.nonce) return verified(operation);
      if (row.stage !== 'broadcast-accepted' || row.hash !== hash || row.nonce !== claim.nonce || String(row.nonce) !== receipt.nonce
        || row.signedTransaction?.hash !== hash || demosSignedTransactionProofHash(row.signedTransaction) !== decodeDemosAnchorReceiptProof(receipt).signedTransactionHash) return unavailable;
      const plan = await journal.get('sr2/adapter/' + claim.planId);
      if (plan?.stage !== 'verified' || plan.owner !== address || plan.transactionHash !== hash || plan.nonce !== row.nonce
        || JSON.stringify(plan.authorizedTransaction) !== JSON.stringify(row.signedTransaction)) return unavailable;
      if (row.lane === lane) return verified(operation);
      assertPurchaseOpen();
      signal?.throwIfAborted();
      if (canonicalize(owner()) !== canonicalize(operation)) return unavailable;
      const repaired = { ...row, lane };
      await journal.put(key, repaired);
      return canonicalize(await journal.get(key)) === canonicalize(repaired) ? verified(operation) : unavailable;
    });
  } catch {
    assertPurchaseOpen();
    signal?.throwIfAborted();
    return unavailable;
  }
}

/** Finish only this purchase's included Agreement. Submission and settlement take the same locks in the same order. */
export async function settleAgreement(protocol, request, passiveAnchorRead) {
  const context = contexts.get(protocol);
  const { operation, read, readRows, owner, signal, unavailable, assertPurchaseOpen } = request;
  const repair = context && operation.state.protocol?.walletAnchorReceipt && await pendingClosedPlan(context.walletConfig, context.createClaim.readbackClaimOf(operation));
  if (receiptOf(operation) && !repair) return settleSaved(context, request);
  if (!context || !['agreement_pending', 'expired', 'cancelled', 'agreement_rejected', 'terms_changed'].includes(operation.status)) return unavailable;
  const { walletConfig, nativePayment, withAgreementLock, createClaim, note, now } = context;
  const snapshot = () => ({ snapshot: canonicalize([readRows().snapshot, createClaim.readbackClaimOf(owner()), createClaim.isWithdrawn(operation)]) });
  let before;
  try { before = snapshot(); } catch { return unavailable; }
  const answer = await read(passiveAnchorRead);
  if (answer?.status !== 'verified' || signal?.aborted) return unavailable;
  const { txHash } = answer.evidence;
  const check = () => {
    assertPurchaseOpen();
    signal?.throwIfAborted();
    assertRetainedProofUnchanged(snapshot, before);
  };
  const work = () => withAgreementLock(operation.id, async () => {
    assertPurchaseOpen();
    const latest = owner();
    if (!repair && receiptOf(latest)?.transactionRef?.value === txHash) return verified(latest);
    check();
    const intent = latest.state.protocol.walletAnchor, claim = createClaim.readbackClaimOf(latest);
    let receipt, signedProjection;
    try {
      receipt = await settleClaimedAgreementCreate(walletConfig, intent, claim, { found: answer.found, signal, now, check, saveClosed: createClaim.saveClosed(latest, check) });
      if (latest.status === 'agreement_pending' && latest.terms.protocol.sellerAgreementProjection === SELLER_SR2_PUBLIC_PROJECTION) {
        const proof = decodeDemosAnchorReceiptProof(receipt);
        const records = (await walletConfig.journal.entries()).filter(([key, r]) => key.startsWith('sr2/adapter/')
          && r.stage === 'verified' && r.authorizationProfile === 'embedded-storage-anchor-create'
          && r.logicalAddress === receipt.logicalAddress && r.writer === receipt.writer
          && r.transactionHash === receipt.transactionRef.value && r.hash === intent.receiptContentHash);
        if (records.length !== 1) throw new Error('the exact public signed CREATE is unavailable');
        signedProjection = plainJson(records[0][1].authorizedTransaction);
        if (signedProjection.hash !== receipt.transactionRef.value || sha256Hex(JSON.stringify(signedProjection.content)) !== signedProjection.hash
          || demosSignedTransactionProofHash(signedProjection) !== proof.signedTransactionHash) throw new Error('the public signed CREATE differs from the native receipt');
      }
    } catch {
      if (!repair && receiptOf(owner())?.transactionRef?.value === txHash) return { ...unavailable, operation: owner() };
      check();
      return unavailable;
    }
    const anchor = (row) => {
      const { artifact, logicalAddress, receiptContentHash: hash } = intent;
      const ref = { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: hash };
      return note(row, 'agreement', 'anchored', null, { stage: 'agreement-anchored',
        agreement: { artifact, hash, ref, anchorReceipt: plainJson(receipt), terms: agreementTerms(artifact),
          ...(signedProjection === undefined ? {} : { signedProjection }) } });
    };
    return verified(createClaim.saveReceipt(latest, { status: 'native-read-visible', receipt }, { anchor, check }));
  });
  return nativePayment ? nativePayment.withWorkflow(operation, work) : work();
}
