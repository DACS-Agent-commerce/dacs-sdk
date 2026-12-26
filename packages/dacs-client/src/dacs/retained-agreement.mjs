import { canonicalize } from '@kynesyslabs/dacs';
import { agreementTerms, plainJson } from './purchase-protocol.mjs';
import { assertRetainedProofUnchanged } from './retained-native-lane-proof.mjs';
import { settleClaimedAgreementCreate } from './demos-sr2-wallet-bridge.mjs';

const contexts = new WeakMap();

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

/** Finish only this purchase's included Agreement. Submission and settlement take the same locks in the same order. */
export async function settleAgreement(protocol, request, passiveAnchorRead) {
  const context = contexts.get(protocol);
  const { operation, read, readRows, owner, signal, unavailable, assertPurchaseOpen } = request;
  if (receiptOf(operation)) return verified(operation);
  if (!context || !['agreement_pending', 'expired', 'cancelled', 'agreement_rejected'].includes(operation.status)) return unavailable;
  const { walletConfig, nativePayment, withAgreementLock, createClaim, note, now } = context;
  const snapshot = () => ({ snapshot: canonicalize([readRows().snapshot, createClaim.soleClaimOf(owner()), createClaim.isWithdrawn(operation)]) });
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
    if (receiptOf(latest)?.transactionRef?.value === txHash) return verified(latest);
    check();
    const intent = latest.state.protocol.walletAnchor, claim = createClaim.soleClaimOf(latest);
    let receipt;
    try {
      receipt = await settleClaimedAgreementCreate(walletConfig, intent, claim, { found: answer.found, signal, now, check });
    } catch {
      check();
      return unavailable;
    }
    const anchor = (row) => {
      const { artifact, logicalAddress, receiptContentHash: hash } = intent;
      const ref = { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: hash };
      return note(row, 'agreement', 'anchored', null, { stage: 'agreement-anchored',
        agreement: { artifact, hash, ref, anchorReceipt: plainJson(receipt), terms: agreementTerms(artifact) } });
    };
    return verified(createClaim.saveReceipt(latest, { status: 'native-read-visible', receipt }, { anchor, check }));
  });
  return nativePayment ? nativePayment.withWorkflow(operation, work) : work();
}
