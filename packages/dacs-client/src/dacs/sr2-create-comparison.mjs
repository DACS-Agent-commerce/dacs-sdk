import { canonicalize } from '@kynesyslabs/dacs';
import { DemosSr2Error } from './sr2-program-lookup.mjs';

export const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const integer = (v) => Number.isSafeInteger(v) && v >= 0;
export const wireInteger = (v) => integer(v) ? v : typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v) && integer(Number(v)) ? Number(v) : null;

/** Whether the signed content `c` is the CREATE of the retained `plan`: signer, address, nonce, time, amount 0, chain and data. The SDK adds the fees and four edits, whose values are not read here. */
export function signedCreateMatchesPlan(c, plan) {
  const initial = plan.payload.content;
  return c.from === plan.owner && c.from_ed25519_address === plan.owner && c.to === plan.nativeAddress && c.nonce === plan.nonce
    && c.timestamp === initial.timestamp && wireInteger(c.amount) === 0 && c.network === initial.network && c.chainIdentity === initial.chainIdentity
    && canonicalize(c.data) === canonicalize(initial.data) && Array.isArray(c.gcr_edits) && c.gcr_edits.length === 4;
}

// Node2's confirmed storageProgram projection can omit the two source-binding
// properties that remain present in the original signed CREATE. Restore that
// exact pair only in a fresh comparison copy, and only when an authentic
// projected/retained authorization binds the current source admission. Raw
// content is never a source of missing authorization and no input is mutated.
export function sourceBoundStorageComparison({ sourceCapability, expectedIdentity, authenticContent, executedContent, authenticated }) {
  if (!sourceCapability || !authenticated || !object(authenticContent) || !object(executedContent)) return executedContent;
  const authenticBinding = typeof authenticContent.network === 'string' && authenticContent.network.length > 0
    && authenticContent.network === sourceCapability.pins.network
    && typeof authenticContent.chainIdentity === 'string' && authenticContent.chainIdentity.length > 0
    && authenticContent.chainIdentity === expectedIdentity;
  if (!authenticBinding) return executedContent;
  const hasNetwork = Object.hasOwn(executedContent, 'network');
  const hasChainIdentity = Object.hasOwn(executedContent, 'chainIdentity');
  return !hasNetwork && !hasChainIdentity
    ? { ...executedContent, network: authenticContent.network, chainIdentity: authenticContent.chainIdentity }
    : executedContent;
}

// Node2's public storage object can omit both creation-provenance properties.
// The omission is comparison-only: an independently retained/projected signed
// CREATE still supplies the hash, and the transaction plus containing block
// are authenticated below. Rich public projections remain byte-for-byte
// strict, while partial or present-invalid projections are never upgraded.
/**
 * Whether a storage program's creation provenance names the CREATE `txHash`: `createdByTx` is that hash and `interactionTxs`
 * lists it, both present. With neither member, returns `allowPairedAbsence`; one member alone is false.
 */
export function creationProvenanceMatches(native, txHash, allowPairedAbsence) {
  const hasCreatedByTx = Object.hasOwn(native, 'createdByTx');
  const hasInteractionTxs = Object.hasOwn(native, 'interactionTxs');
  if (!hasCreatedByTx && !hasInteractionTxs) return allowPairedAbsence;
  return hasCreatedByTx && hasInteractionTxs
    && native.createdByTx === txHash
    && Array.isArray(native.interactionTxs)
    && native.interactionTxs.includes(txHash);
}

/**
 * `reader`'s receipt verdict for `input` as `{ verdict, cause? }`: `cause` is the error a failed source read threw,
 * from a reader with `verifyReceiptDiagnostic`; a reader with only `verifyReceipt` gives the verdict alone.
 */
export const verifyReceiptWithCause = async (reader, input) => (typeof reader.verifyReceiptDiagnostic === 'function'
  ? reader.verifyReceiptDiagnostic(input) : { verdict: await reader.verifyReceipt(input) });
// An authenticated contradiction: the exact writer's signed CREATE, named by
// the caller (not chosen by the node), verifies (its hash and signature, and
// its source binding) and its content contradicts what the caller pinned. Its
// code is `invalid` like every other refusal; the
// `contradiction` mark is what verifyReceipt answers `invalid` for, and what a
// purchase may end on (the source change). A node answer that does not authenticate, or is
// missing or unconfirmed, is refused unmarked: not established.
export const contradict = (message) => { throw demosSr2Contradiction(message); };
export const demosSr2Contradiction = (message) => Object.assign(new DemosSr2Error('invalid', message), { contradiction: true });
export const isDemosSr2Contradiction = (error) => error instanceof DemosSr2Error && error.code === 'invalid' && error.contradiction === true;
