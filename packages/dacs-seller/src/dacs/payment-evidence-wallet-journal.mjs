// The seller's payment evidence journal (DACS-4 PC-7(b)) keeps one live signed CREATE per address.
// Save the exact bytes before broadcast. A failed read or an account number alone leaves them held.
// Only proof for this hash and a readable account number allow supersession. Only execution is applied.
// A live CREATE uses the same bytes when confirmation is due. With approval ahead only ensureEvidence can send.
// Reconciliation returns unsigned only when there is no live signed CREATE.
//
// createPaymentEvidenceWalletJournal({ path, signCreate, broadcast,
//   readAccountNonce, readTransactionState, readNetworkInfo, now, readTimeoutMs,
//   approveAhead, approveSendAhead, approvalSignal }):
//  - path: absolute path of the journal's SQLite file (created 0600 when
//    missing), in a directory owned by this user that no one else can write,
//    reached through no symbolic link and no ancestor others can write (a
//    sticky one such as /tmp excepted); anything else is refused;
//  - signCreate(input, { signal }) -> { signedTransaction, txHash, nonce }: signs, and must
//    not send, the storage CREATE for input ({ logicalAddress, artifact, writer,
//    artifactKind, jobId, receiptContentHash }); nonce is the transaction's
//    account nonce (a positive safe integer). signedTransaction is the JSON of
//    exactly the public signed projection { hash, content, signature: { type,
//    data } } the SR-2 readback authenticates (of the SDK's signed transaction,
//    only those three members: no `status`, `blockNumber` or
//    `ed25519_signature`). It is checked before it is kept: hash is txHash and
//    the SHA-256 of JSON.stringify(content), its nonce is nonce, it is this
//    CREATE_STORAGE_PROGRAM of exactly input.artifact (salt '', encoding
//    'json'; metadata logicalAddress, artifactKind, contentHash =
//    receiptContentHash and envelopeHash = SHA-256 of the canonical artifact)
//    at input.logicalAddress, with `to` and the operation's storageAddress the
//    address the writer, the program name and the nonce derive, from the
//    writer's address (`from` and `from_ed25519_address`), with the writer's
//    Ed25519 signature as 0x and lower-case hex, over the message the node's
//    signature domain selects (signature-domain.mjs): the hash while the node's
//    signature-domain fork is inactive, `demos-tx:v1:<chain id>:<hash>` once it
//    is active (for a transaction included before the fork's activationHeight, the
//    hash). Its amount is 0,
//    its ACL public and its storage on-chain; its node fee and execution edits
//    are exactly those demosdk 4.0.35 sign writes (`transaction_fee`: network
//    and rpc fee, no additional fee or rpc address; `gcr_edits`: the storage fee
//    burn, the storage program, the gas burn and the nonce increment by 1), as
//    DEM numbers before the node's denomination fork and OS strings after it
//    (amount "0"). The node's fee amounts are compared only with the per-write
//    ceiling (WRITE_FEE_CEILING_OS, 50 DEM, effect-boundary.mjs): the whole
//    debit, the network, rpc and additional fee plus the storage and gas burns,
//    summed in OS (whole-DEM numbers before the fork), must not be above it, and
//    a fee that cannot be summed exactly is refused.
//    Anything else is refused (wallet_sign_invalid), and nothing is kept or
//    sent. A kept CREATE whose whole debit is above the ceiling is never broadcast
//    again: every call about its address is refused (write-fee-cap) before
//    any wallet read, so the agent holds it for the operator, who clears it
//    with clearHeldWrite once the chain shows it applied or unable to execute;
//  - broadcast({ signedTransaction, txHash }, { signal }): sends exactly these bytes. The
//    chain refuses a transaction hash it already has, so a repeat lands nothing new;
//  - approveAhead(input, { signal, authorize }) and approveSendAhead({ signedTransaction, txHash }, { signal, authorize })
//    go together. Each signature and send first asks outside the lock and readTimeoutMs. A signature takes
//    { signal, approval, authorize }, a send also takes jobId. An unused approval is released. The caller's
//    authorization is bound at send to the live row. Without it nothing is asked, signed or sent.
//  - approvalSignal: an AbortSignal (TypeError otherwise). It and close() end every
//    approval wait. After that every ask and every new signature at its pass's last
//    check is refused with the signal's reason, and nothing is signed or kept for that
//    call; a kept CREATE whose send approval is not held is not sent by that call,
//    which is refused operator_closing; a send whose approval is held still runs
//    unless a delegated CREATE stops before the sending commit or at broadcast;
//  - readAccountNonce({ signal }) -> a non-negative safe integer, or an authenticated
//    { nonce, blockHeight } snapshot from the qualified wallet reader;
//  - readTransactionState({ txHash, signedTransaction, nonce }, { signal }) -> 'applied', 'pending', or 'absent'.
//    Only proof for these exact bytes ({ state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false })
//    permits another signCreate attempt, at most three replacements (payment-evidence-replacements.mjs).
//    Every other answer keeps the original signed CREATE alive, and nothing is
//    signed in its place: 'pending', any 'absent', however many blocks it
//    covers, and an answer that names another transaction at its nonce. Once
//    the nonce is used, an 'absent' answer { state, checkedThroughBlock } that
//    covers the nonce snapshot's blockHeight also stops sending the kept bytes
//    (wallet_journal_conflict); it stays held until the proof.
//  - readNetworkInfo({ signal }) -> the configured node's getNetworkInfo answer
//    ({ forks: { osDenomination, signatureDomain: { activated, activationHeight } }, chainId }).
//    It is read on every call, before anything is signed, sent or decided, and
//    every new CREATE, and every kept CREATE that may still be sent, is checked
//    against the domain it selects. A read that fails, times
//    out or answers anything unreadable refuses the call (wallet_signature_domain_unreadable)
//    and nothing is signed or sent; a kept CREATE that may still be sent and was
//    signed under the other domain is refused (wallet_journal_conflict) and not
//    sent again. A bare-hash CREATE from before the fork activated is not over
//    because of the fork: it stays held in the form it was signed in, and
//    nothing is signed in its place, until readTransactionState proves its fate
//    as for any other CREATE; its replacement then counts among the three. A CREATE
//    the node already executed, or that was superseded, is not checked against the present domain.
//    Left out, nothing is read and only a signature over the bare hash is
//    accepted, so a CREATE signed for an active fork is refused (wallet_sign_invalid).
//    A `signatureChainId` option is refused (TypeError): no caller names the domain.
//  Each read, signCreate and broadcast (not an approval wait) is given readTimeoutMs (default 10 s) to
//  settle, and is passed { signal } to stop at the deadline. The broadcast budget
//  includes waiting for the writer lock and committing a delegated CREATE's
//  sending marker. The reads of superseded CREATEs share
//  one time per payment claim (payment-evidence-replacements.mjs). A signCreate that
//  does not (wallet_sign_timeout) keeps nothing and frees the journal; a
//  broadcast that does not (wallet_broadcast_timeout) leaves the kept CREATE
//  live for reconcilePaymentEvidence, which answers `pending` for it.
//  The reads of a kept CREATE are made before the writer lock is taken, so a
//  slow node does not make other handles of the file wait; the lock is held to
//  decide, write and sign. A read is used only for the CREATE it was made for.
// Returns { anchorEvidence, reconcilePaymentEvidence, readSignedProjection,
// clearHeldWrite, journalId, close }: the first goes into createNativePaymentEvidenceConsumer,
// the second is the host option (with the production wallet session the host
// takes it from the session). createSellerAgent (and so startSellerHost)
// takes the two only from one journal (isPaymentEvidenceWalletJournalPair):
// their answers are the only authority for a second signature of the same
// evidence. readSignedProjection({ logicalAddress }) answers the live kept
// CREATE's public signed projection (or null), or a replaced one's that the chain executed instead; read only. The agent
// reads the evidence back with it, so the consumer needs no reader of its own.
// journalId names the journal's file: it is made when the file is, so a lost
// or replaced file is another journal, which the agent never asks about an
// anchor the earlier one kept. reconcilePaymentEvidence refuses
// (wallet_journal_unknown_attempt) an attempt whose answer names a malformed
// txHash or one this journal never kept, a sent or applied attempt that names
// none, and any attempt other than a failure before signing that names none
// while this journal keeps no CREATE for the address: its fate is unknown, so
// it is never answered `unsigned`. A superseded named attempt with a live successor is
// refused as wallet_journal_stale_attempt; reconcile the successor separately (ensureEvidence accepts one this journal replaced).
// The seller's Deliverable journal (deliverable-wallet-journal.mjs) is this
// journal over its own table and file: createSignedCreateJournal is the body of
// both, and a Deliverable CREATE also carries (and is checked for) its delivery
// binding. Its only wallet operation is guardedCreate: owner-bound, and
// authorized right before each signature and broadcast. A delegated CREATE
// commits sending under the writer lock before broadcast. Only that call can restore a marker
// if its final check stops it before broadcast. Otherwise sending is read back only.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { activeRig, networkStamp } from '@kynesyslabs/dacs/rig';
import { FATE_UNPROVEN } from '@kynesyslabs/dacs/substrate';
import { rememberNetwork } from '@kynesyslabs/dacs/wire';
import { addressForClaim } from './demos-claims.mjs';
import { WRITE_FEE_CEILING_OS } from './effect-boundary.mjs';
import { assertNoCallerSignatureDomain, BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo } from './signature-domain.mjs';
import { verifyTransactionSignature } from './transaction-signature.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { preparedDelivery } from './prepared-delivery.mjs';
import { admittedScope, assertMarkerBound, createPaymentCreateMarkers, unresolvedSend } from './payment-create-markers.mjs';
import { createReplacements, NEVER_EXECUTED, neverExecutedAnswer, neverExecutedFate } from './payment-evidence-replacements.mjs';
import { evidenceConfirmation, confirmationTiming, confirmationWait } from './confirmation-wait.mjs';
import { paymentScopeRefused } from './seller-payment-resume.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from './wallet-transactions.mjs';

// Bounds on what signCreate answers before it is kept.
const MAX_SIGNED_TRANSACTION_BYTES = 1024 * 1024;
const LOCK_POLL_MS = 5;
const TX_HASH = /^[0-9a-f]{64}$/;
// demosdk encodes Ed25519 signatures as 0x followed by lower-case hex.
const SIGNATURE = /^0x[0-9a-f]{128}$/;
// The members the signer may leave on a storage CREATE: the SDK's own, and the source binding the SR-2 readback asks for.
const CONTENT_MEMBERS = new Set(['type', 'from', 'from_ed25519_address', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee', 'gcr_edits', 'reference_block', 'network', 'chainIdentity']);
const OPERATION_MEMBERS = new Set(['operation', 'storageAddress', 'programName', 'encoding', 'data', 'metadata', 'acl', 'salt', 'storageLocation']);
const METADATA_MEMBERS = new Set(['logicalAddress', 'artifactKind', 'contentHash', 'envelopeHash', 'networkBinding', 'deliveryBinding']);
// One table per kind of journal; a file made for the other kind is refused.
const TABLE_NAME = /^[a-z]+_creates$/;
const EVIDENCE_TABLE = 'evidence_creates';
// Zero as the SDK signs it: a number before the node's denomination fork, the string "0" after it.
const ZERO_AMOUNTS = [0, '0'];
// demosdk signs amounts as DEM numbers before the fork and as canonical OS strings (10^9 OS per DEM) after it.
const OS_PER_DEM = 1_000_000_000n;
const OS_AMOUNT = /^(0|[1-9][0-9]*)$/;
// The ceiling as this journal's refusals name it, in DEM.
const FEE_CEILING = `the ${WRITE_FEE_CEILING_OS / OS_PER_DEM} DEM ceiling per write`;
// Its storage CREATE burns 1 DEM of gas and 1 DEM of storage fee per started 10240 bytes of the program's JSON.
const GAS_DEM = 1;
const STORAGE_FEE_CHUNK_BYTES = 10_240;
// journal_meta key prefix of the mark clearHeldWrite leaves for a held row; its value is the outcome, 'applied' or 'superseded'.
const CLEARED_KEY = 'held-cleared:';
// The only attempt outcome that proves no CREATE was signed, so nothing was sent.
const PRE_SIGNING_FAILURE = 'failed-before-signing';
const TX_STATES = new Set(['applied', 'pending', 'absent']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const reason = (error) => String(error?.message ?? error).slice(0, 200);
const nonceOf = (value, least) => (Number.isSafeInteger(value) && value >= least ? value : null);
// The signed content of a kept CREATE's JSON, or undefined when it has none.
const signedContent = (signedTransaction) => { try { return JSON.parse(signedTransaction)?.content; } catch { return undefined; } };
const journalBusy = (cause) => Object.assign(new Error('the wallet journal is busy', { cause }), { code: 'wallet_journal_busy' });
// The kit's code for an approval or effect a shutdown ended (OPERATOR_CLOSING, devnet-demo/operator-approval.mjs).
const CLOSING = 'operator_closing';
const JOURNAL_CLOSED = 'the payment-evidence journal is closed: no new approval or signature is made, and nothing was signed or kept for this call';
const KEPT_UNSENT = 'payment-evidence approvals have ended because the seller host or this journal is closing: this call did not send the signed, kept evidence CREATE; '
  + 'it keeps the seller wallet reserved until it executes, and an authorized claim can send it';
// The approval wait ended (the seller host or this journal is closing) after this CREATE was signed and kept: this call does not send it.
const keptUnsent = (txHash, cause) => Object.assign(new Error(KEPT_UNSENT, { cause }), { code: CLOSING, txHash });
// A round under the writer lock that needs a new signature the journal must first ask the approval for. It never leaves the journal.
class ApprovalNeeded extends Error {}
// Each journal's own anchorEvidence and reconcilePaymentEvidence, mapped to it.
const journals = new WeakMap();
const resendChecks = new WeakMap();
export const evidenceResendCheck = journal => resendChecks.get(journal.anchorEvidence);
// True only for the two functions of one createPaymentEvidenceWalletJournal.
export function isPaymentEvidenceWalletJournalPair(anchorEvidence, reconcilePaymentEvidence) {
  const journal = typeof anchorEvidence === 'function' ? journals.get(anchorEvidence) : undefined;
  return journal !== undefined && journal.anchorEvidence === anchorEvidence && journal.reconcilePaymentEvidence === reconcilePaymentEvidence;
}
// The journal whose own anchorEvidence this is, or null.
export function paymentEvidenceWalletJournalOf(anchorEvidence) {
  const journal = typeof anchorEvidence === 'function' ? journals.get(anchorEvidence) : undefined;
  return journal?.anchorEvidence === anchorEvidence ? journal : null;
}

// The fee a CREATE debits its signer, in OS: the network, rpc and additional fee, as whole-DEM numbers before the
// node's denomination fork (amount 0) and canonical OS strings after it (amount "0"). Null when a field has any
// other form, which cannot be summed exactly.
function writeFeeOs(content) {
  const fee = content?.transaction_fee, postFork = content?.amount === '0';
  if (!object(fee)) return null;
  let total = 0n;
  for (const value of [fee.network_fee, fee.rpc_fee, fee.additional_fee]) {
    if (postFork ? typeof value !== 'string' || !OS_AMOUNT.test(value) : !Number.isSafeInteger(value) || value < 0) return null;
    total += postFork ? BigInt(value) : BigInt(value) * OS_PER_DEM;
  }
  return total;
}

// The storage fee in DEM a CREATE of this operation burns: 1 DEM per started chunk of its program's JSON.
const storageFeeDem = (op) => Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(op.data), 'utf8') / STORAGE_FEE_CHUNK_BYTES));

// The whole debit of a signed CREATE, in OS: its fees plus the storage fee and gas burns. Null when the fee cannot be
// summed exactly or the content has no operation. The one sum both ceiling checks compare.
function wholeDebitOs(content) {
  const feeOs = writeFeeOs(content), op = content?.data?.[1];
  if (feeOs === null || !object(op) || op.data === undefined) return null;
  return feeOs + BigInt(storageFeeDem(op) + GAS_DEM) * OS_PER_DEM;
}

// The whole debit of a kept row when it is above the ceiling (the row is held), else null.
function heldDebitOs(row) {
  const debitOs = wholeDebitOs(signedContent(row.signed_transaction));
  return debitOs !== null && debitOs > WRITE_FEE_CEILING_OS ? debitOs : null;
}

// Why signCreate's answer is not the signed CREATE it names, or null. The fate
// of a kept CREATE is read by its hash and nonce, so both must be the bytes'.
// The bytes must also be what the node executes and the SR-2 readback
// (demos-sr2-adapter.mjs authenticate) reads back as this evidence: kept
// otherwise, they could never land, and they would stay held until the chain
// proves them over.
// Why the node fee and execution edits are not exactly those demosdk 4.0.35 sign writes for this CREATE, or null: the
// node's (or the SDK's own) network and rpc fee with no additional fee or rpc address, and the edits GCRGeneration makes,
// which the node regenerates and compares: storage fee burn, storage program, gas burn, nonce increment by 1. The whole
// debit (fee plus the storage and gas burns) is compared only with the per-write ceiling: a fee that cannot be summed
// exactly, or a debit above it, is refused.
function feeAndEditsProblem(content, from, op, ceilingCleared) {
  const zero = content.amount, postFork = zero === '0', fee = content.transaction_fee;
  const amount = (value) => (postFork ? typeof value === 'string' && OS_AMOUNT.test(value) : typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (!object(fee) || Object.keys(fee).join() !== 'network_fee,rpc_fee,additional_fee,rpc_address' || !amount(fee.network_fee) || !amount(fee.rpc_fee)
      || fee.additional_fee !== zero || fee.rpc_address !== null) return 'does not carry the node fee as the SDK signs it';
  const debitOs = wholeDebitOs(content);
  if (debitOs === null) return 'carries a fee that cannot be summed exactly';
  const dem = (value) => (postFork ? String(BigInt(value) * OS_PER_DEM) : value);
  const storageFee = storageFeeDem(op);
  if (debitOs > WRITE_FEE_CEILING_OS && !ceilingCleared) return `carries a debit of ${debitOs} OS (fee, storage fee and gas), above ${FEE_CEILING}`;
  const edits = [{ type: 'balance', operation: 'remove', isRollback: false, account: from, txhash: '', amount: dem(storageFee) },
    { type: 'storageProgram', target: op.storageAddress, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: from, data: { variables: op, metadata: op.metadata } } },
    { type: 'balance', account: from, operation: 'remove', amount: dem(GAS_DEM), txhash: '', isRollback: false },
    { type: 'nonce', operation: 'add', account: from, amount: 1, txhash: '', isRollback: false }];
  return JSON.stringify(content.gcr_edits) === JSON.stringify(edits) ? null : 'does not carry the execution edits the SDK signs, so the node cannot execute it';
}
// True when the CREATE's delivery binding is not exactly the input's: a Deliverable names its fulfilment, evidence names none.
// A signed binding with no canonical form is not the input's either.
function bindingProblem(metadata, input) {
  if (!('deliveryBinding' in metadata)) return input.deliveryBinding !== undefined;
  try { return input.deliveryBinding === undefined || canonicalize(metadata.deliveryBinding) !== canonicalize(input.deliveryBinding); } catch { return true; }
}
// A guarded call's authorization, asked synchronously: only `true` permits the next wallet effect.
function permitted(authorize) {
  let answer, thrown;
  try { answer = authorize(); } catch (cause) { thrown = { cause }; answer = cause; }
  // A promise is never `true`; its own rejection must not outlive the refusal as an unhandled one.
  if (typeof answer?.then === 'function') answer.then(undefined, () => {});
  if (thrown || answer !== true) throw Object.assign(new Error(`the wallet effect is no longer authorized${answer instanceof Error ? `: ${reason(answer)}` : ''}`, thrown), { code: 'wallet_not_authorized' });
}
// With a null `signatureDomain` the signature itself is not checked: a CREATE that
// will not be sent again (applied, or superseded) was signed under the domain of its
// own time, which the node's present answer no longer tells.
// `ceilingCleared` lifts only the per-write ceiling, for a kept row an operator cleared (clearHeldWrite).
function signedCreateProblem(answer, input, signatureDomain, ceilingCleared = false) {
  let signed;
  try { signed = JSON.parse(answer.signedTransaction); } catch { return 'is not JSON'; }
  const content = signed?.content, op = content?.data?.[1];
  if (!object(signed) || !object(content) || !Array.isArray(content.data) || !object(op) || !object(op.metadata)) return 'is not a signed Demos transaction { hash, content, signature }';
  // Only members the signature covers: node 61b8e75 refuses a truthy top-level `status`.
  if (Object.keys(signed).sort().join() !== 'content,hash,signature' || !object(signed.signature)
      || Object.keys(signed.signature).sort().join() !== 'data,type') return 'is not exactly the signed projection { hash, content, signature: { type, data } }';
  if (signed.hash !== answer.txHash || sha256Hex(JSON.stringify(content)) !== answer.txHash) return 'does not hash to its txHash';
  if (content.nonce !== answer.nonce) return 'carries another nonce';
  let from;
  try { from = addressForClaim(input.writer); } catch { return 'names no writer address'; }
  const programName = logicalToStorageProgramName(input.logicalAddress), metadata = op.metadata;
  if (content.type !== 'storageProgram' || content.data.length !== 2 || content.data[0] !== 'storageProgram' || op.operation !== 'CREATE_STORAGE_PROGRAM'
      || op.programName !== programName || op.salt !== '' || op.encoding !== 'json' || canonicalize(op.data) !== canonicalize(input.artifact)
      || metadata.logicalAddress !== input.logicalAddress || typeof input.artifactKind !== 'string' || metadata.artifactKind !== input.artifactKind
      || metadata.contentHash !== input.receiptContentHash || metadata.envelopeHash !== sha256Hex(canonicalize(input.artifact))
      || bindingProblem(metadata, input)) return `is not this ${input.artifactKind === 'Deliverable' ? 'Deliverable' : 'evidence'}'s storage CREATE`;
  if (content.from !== from || content.from_ed25519_address !== from || signed.signature.type !== 'ed25519' || typeof signed.signature.data !== 'string'
      || !SIGNATURE.test(signed.signature.data) || (signatureDomain !== null && !verifyTransactionSignature({ address: from, hash: answer.txHash, signature: signed.signature.data, domain: signatureDomain }))) return 'is not signed by the writer';
  const storageAddress = deriveStorageAddress(from, programName, answer.nonce, '');
  if (content.to !== storageAddress || op.storageAddress !== storageAddress) return `is not at the storage address its writer, name and nonce derive (${storageAddress})`;
  if (Object.hasOwn(content, 'reference_block') && (!Number.isSafeInteger(content.reference_block) || content.reference_block < 0)) return 'has an invalid reference block';
  if (nonceOf(content.timestamp, 0) === null) return 'has no valid timestamp';
  // The pre-signing builder bounds the artifact and checks the signed members.
  buildStorageProgramCreatePayload({ from, storageAddress, programName, logicalAddress: input.logicalAddress,
    signedListing: input.artifact, nonce: answer.nonce, timestamp: content.timestamp });
  // Around the node fee and the execution edits the signer adds (demosdk sign): the zero-value public on-chain CREATE.
  if (activeRig() && (content.chainIdentity !== activeRig().chain.genesisHash || !Number.isSafeInteger(content.reference_block) || content.reference_block < 0)) return 'does not bind a rig reference block';
  if (!Object.keys(content).every((key) => CONTENT_MEMBERS.has(key)) || !Object.keys(op).every((key) => OPERATION_MEMBERS.has(key))
      || !Object.keys(metadata).every((key) => METADATA_MEMBERS.has(key))) return 'carries a member a storage CREATE does not';
  if (!ZERO_AMOUNTS.includes(content.amount) || !object(op.acl) || Object.keys(op.acl).join() !== 'mode' || op.acl.mode !== 'public' || op.storageLocation !== 'onchain') return 'is not the public zero-value on-chain CREATE';
  return feeAndEditsProblem(content, from, op, ceilingCleared);
}

// Refuses a journal path whose directory another user could write to: they could unlink or replace the file and with it the kept signatures.
function assertPrivateDirectory(directory) {
  if (realpathSync(directory) !== directory) throw new TypeError('the wallet journal directory must be a real path without symbolic links');
  for (let current = directory; ; current = dirname(current)) {
    const { uid, mode } = lstatSync(current), own = current !== directory || uid === process.getuid?.();
    // Others may write only a sticky ancestor (/tmp), where they cannot remove what they do not own.
    if (!own || ((mode & 0o022) !== 0 && (current === directory || (mode & 0o1000) === 0))) throw new TypeError(`the wallet journal directory ${current} must be owned by this user and not writable by others`);
    if (dirname(current) === current) return;
  }
}

/**
 * The journal of signed storage CREATEs both kinds of seller wallet journal are
 * made of (createPaymentEvidenceWalletJournal, createDeliverableWalletJournal):
 * the options the header describes, and `table`, the one SQLite table of its
 * kind (a file made for another kind is refused). Returns { anchor, reconcile,
 * ensureEvidence } for evidence and { guardedCreate, readWithheldCreateScope,
 * requireWithheldCreateScope } for any other kind, with
 * readSignedProjection, journalId and close. Throws TypeError for an unusable
 * option, path or file.
 */
export function createSignedCreateJournal({ table, path, signCreate, broadcast, readAccountNonce, readTransactionState, now = () => Date.now(), readTimeoutMs = 10_000, readNetworkInfo, signatureChainId,
  approveAhead, approveSendAhead, approvalSignal } = {}) {
  const network = rememberNetwork();
  assertNoCallerSignatureDomain({ signatureChainId });
  const approvesAhead = approveAhead !== undefined || approveSendAhead !== undefined;
  if (approvesAhead && (typeof approveAhead !== 'function' || typeof approveSendAhead !== 'function')) throw new TypeError('the wallet journal takes approveAhead and approveSendAhead together, or neither');
  if (approvalSignal !== undefined && !(approvalSignal instanceof AbortSignal)) throw new TypeError('the wallet journal approvalSignal must be an AbortSignal');
  if (!TABLE_NAME.test(table)) throw new TypeError('the wallet journal table must be named for its kind of artifact');
  if (typeof path !== 'string' || !isAbsolute(path)) throw new TypeError('the wallet journal path must be absolute');
  if (typeof signCreate !== 'function' || typeof broadcast !== 'function' || typeof now !== 'function') throw new TypeError('the wallet journal needs signCreate, broadcast and now functions');
  if (typeof readAccountNonce !== 'function' || typeof readTransactionState !== 'function') throw new TypeError('the wallet journal needs readAccountNonce and readTransactionState, to tell a kept CREATE that can no longer be executed');
  if (readNetworkInfo !== undefined && typeof readNetworkInfo !== 'function') throw new TypeError('the wallet journal readNetworkInfo must be a function that answers the node\'s getNetworkInfo, or be left out');
  if (!Number.isSafeInteger(readTimeoutMs) || readTimeoutMs < 1) throw new TypeError('the wallet journal readTimeoutMs must be a positive integer');
  assertPrivateDirectory(dirname(path));
  try { closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const file = lstatSync(path);
  if (!file.isFile() || file.isSymbolicLink() || file.uid !== process.getuid?.() || (file.mode & 0o077)) throw new TypeError('the wallet journal must be a private (0600) file owned by this user');
  const db = new DatabaseSync(path);
  // One row per signed CREATE; superseded rows are kept, and an address has at most one live row.
  let journalId;
  try {
    // Another opener's initialization is waited for as long as a wallet read is.
    db.exec(`PRAGMA synchronous=FULL; PRAGMA busy_timeout=${readTimeoutMs}`);
    if (db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'signed_creates'").get()) throw new TypeError('the wallet journal file has the earlier format, which kept no nonce; it is not read');
    const initialized = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'journal_meta'").get();
    journalId = initialized ? db.prepare("SELECT value FROM journal_meta WHERE key = 'journal-id'").get()?.value : undefined;
    if (!journalId) {
      network.assertWrite();
      db.exec('PRAGMA journal_mode=DELETE');
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS ${table} (logical_address TEXT NOT NULL, receipt_content_hash TEXT NOT NULL,
          tx_hash TEXT NOT NULL UNIQUE, nonce INTEGER NOT NULL, signed_transaction TEXT NOT NULL, signed_at INTEGER NOT NULL,
          superseded_at INTEGER, nonce_free INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (logical_address, tx_hash));
        CREATE UNIQUE INDEX IF NOT EXISTS ${table}_live ON ${table} (logical_address) WHERE superseded_at IS NULL;
        CREATE TABLE IF NOT EXISTS journal_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
        // One file holds one journal kind. A concurrent first opener of the other
        // kind can commit its table before this transaction gets the writer lock;
        // that table is visible here, so refuse and roll this opener back.
        const foreign = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '*_creates' AND name <> ?").get(table);
        if (foreign) throw new TypeError('the wallet journal file was made for another kind of journal; it is not read');
        // Another first opener may have initialized while this one waited for the writer lock.
        if (!db.prepare("SELECT value FROM journal_meta WHERE key = 'journal-id'").get()) {
          if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw new TypeError('the wallet journal lost its identity while retaining signed CREATEs');
          db.prepare("INSERT INTO journal_meta VALUES ('journal-id', ?)").run(randomBytes(16).toString('hex'));
          if (networkStamp()) db.prepare("INSERT INTO journal_meta VALUES ('network_profile', ?)").run(networkStamp());
        }
      }).immediate();
      journalId = db.prepare("SELECT value FROM journal_meta WHERE key = 'journal-id'").get().value;
    }
    if (db.prepare("SELECT value FROM journal_meta WHERE key = 'network_profile'").get()?.value !== networkStamp()) throw Object.assign(new TypeError('wallet journal network profile mismatch'), { code: 'network_profile_mismatch' });
    const own = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const foreign = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '*_creates' AND name <> ?").get(table);
    if (!own || foreign) throw new TypeError('the wallet journal file was made for another kind of journal; it is not read');
  } catch (error) { db.close(); throw error.code === 'SQLITE_BUSY' ? journalBusy(error) : error; }
  // SQLite's writer lock is the signing lease across handles and processes.
  // A crash releases it. Commit the signed bytes before any broadcast.
  db.exec('PRAGMA busy_timeout=0');
  let queue;
  async function locked(change, wait, progress) {
    const immediate = wait === true, checkWait = typeof wait === 'function' ? wait : undefined;
    network.assertWrite();
    if (immediate && queue) throw journalBusy();
    const previous = queue;
    let release;
    const turn = new Promise((resolve) => { release = resolve; });
    queue = turn;
    if (previous) await previous;
    let begun = false;
    const deadline = performance.now() + readTimeoutMs;
    try {
      while (!begun) {
        checkWait?.();
        try { db.exec('BEGIN IMMEDIATE'); begun = true; }
        catch (cause) {
          if (cause.code !== 'SQLITE_BUSY') throw cause;
          if (immediate || performance.now() >= deadline) { checkWait?.(); throw journalBusy(cause); }
          await delay(LOCK_POLL_MS);
        }
      }
      const answer = await change();
      db.exec('COMMIT'); begun = false;
      return answer;
    } catch (error) {
      if (begun) db.exec('ROLLBACK');
      // Still own this handle's turn. Each conditional proof save commits
      // independently of the abandoned replacement and of the other windows.
      if (progress?.length && (error instanceof ApprovalNeeded || error?.code === 'wallet_journal_conflict')) {
        network.assertWrite();
        try {
          for (const save of progress) save();
        } catch {
          // Keep the original claim outcome. The next claim rechecks unsaved windows.
        }
      }
      throw error;
    }
    finally { if (queue === turn) queue = undefined; release(); }
  }

  const rows =(logicalAddress) => db.prepare(`SELECT receipt_content_hash, tx_hash, nonce, signed_transaction, superseded_at, nonce_free FROM ${table} WHERE logical_address = ? ORDER BY nonce, rowid`).all(logicalAddress);
  // The outcome clearHeldWrite recorded for this kept CREATE, or undefined while it is not cleared.
  const clearedOutcome = (txHash) => db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(`${CLEARED_KEY}${txHash}`)?.value;
  // The whole debit of a kept row that is held: above the ceiling and not cleared by an operator, else null.
  const heldDebit = (row) => (clearedOutcome(row.tx_hash) === undefined ? heldDebitOs(row) : null);
  // One evidence per address: a question about other bytes at a kept address is refused.
  const keptFor = (input) => {
    if (!object(input) || typeof input.logicalAddress !== 'string' || typeof input.receiptContentHash !== 'string') throw new TypeError('the wallet journal is asked about no journal address');
    const kept = rows(input.logicalAddress);
    // A kept CREATE whose whole debit is above the ceiling is never sent again, and nothing more is signed for its address.
    for (const row of kept) {
      const debitOs = heldDebit(row);
      if (debitOs !== null) throw Object.assign(new Error(`the wallet journal keeps the signed CREATE ${row.tx_hash}, whose debit of ${debitOs} OS (fee, storage fee and gas) is above ${FEE_CEILING}; it is held and never broadcast again`), { code: 'write-fee-cap' });
    }
    if (kept.some((row) => row.receipt_content_hash !== input.receiptContentHash || signedCreateProblem({ signedTransaction: row.signed_transaction, txHash: row.tx_hash, nonce: Number(row.nonce) }, input, null, clearedOutcome(row.tx_hash) !== undefined))) throw Object.assign(new Error('the wallet journal holds another evidence at this address'), { code: 'wallet_journal_conflict' });
    const live = kept.find((row) => row.superseded_at === null);
    // A row freed for its nonce (nonce_free) can never be executed, so a new signature may take that nonce.
    const taken = kept.filter((row) => !row.nonce_free);
    return { live: live ? { logicalAddress: input.logicalAddress, signedTransaction: live.signed_transaction, txHash: live.tx_hash, nonce: Number(live.nonce) } : null, highestNonce: taken.length ? Number(taken.at(-1).nonce) : 0 };
  };
  // Every wallet call has readTimeoutMs to settle, or `ms`. A call that does not is told to stop (its AbortSignal) and rejected with timedOut().
  const withDeadline = async (call, timedOut, ms = readTimeoutMs) => {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([Promise.resolve().then(() => call(controller.signal)), new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(timedOut()); }, ms); })]);
    } finally { clearTimeout(timer); }
  };
  // A wallet read with a deadline, given its signal: a throw, a timeout or an answer of another shape is null.
  const read = async (call, accept, ms, timeout = 'timed out') => {
    try {
      const value = accept(await withDeadline((signal) => call(signal), () => new Error(timeout), ms));
      return value === null ? { cause: 'answered no valid value' } : { value };
    } catch (error) { return { cause: reason(error) }; }
  };
  // permit() runs in the same synchronous step as the wallet call it guards.
  const allow = () => {};
  // The approval waits end when this journal closes or `approvalSignal` aborts; from then on no new signature is made.
  const closingJournal = new AbortController();
  const approvalWait = approvalSignal === undefined ? closingJournal.signal : AbortSignal.any([closingJournal.signal, approvalSignal]);
  // Throws unless `row` is still the live kept CREATE of its address; a busy file answers at once (busy_timeout=0).
  function assertLiveRow({ logicalAddress, txHash }) {
    let live;
    try { live = db.prepare(`SELECT tx_hash FROM ${table} WHERE logical_address = ? AND superseded_at IS NULL`).get(logicalAddress); }
    catch (error) { throw error.code === 'SQLITE_BUSY' ? journalBusy(error) : error; }
    if (live?.tx_hash !== txHash) throw Object.assign(new Error(`the kept signed CREATE ${txHash} is no longer the live one for its address; nothing was sent`), { code: 'wallet_journal_conflict' });
  }
  // The current-authorization check a pass runs right before its signature or request: the caller's check (none for `allow`),
  // bound at a send to the exact live kept row, and at a new signature refused once the approval waits have ended.
  function authorizationOf(permit, row) {
    if (permit === allow) return undefined;
    if (row) return () => { permit(); assertLiveRow(row); return true; };
    return () => { approvalWait.throwIfAborted(); permit(); return true; };
  }
  const markers = createPaymentCreateMarkers({ db, table, journalId });
  const sendOptions = { activeRig, network, locked, assertLiveRow, authorizationOf, approvalWait, keptUnsent,
    approvesAhead, approveSendAhead, readSignatureDomain, readTimeoutMs, withDeadline, broadcast };
  const sendCreate = markers.markedSend(sendOptions);
  function confirmationDue(hash) {
    const mark = confirmationWait(db, hash);
    return !(mark?.code || mark?.waiting) || confirmationTiming(mark, now()) === 'due';
  }
  // Another publication can encounter this record while reconciling its wallet lane.
  // Leave a paused attempt to the evidence journal, which reserves its next interval.
  if (table === EVIDENCE_TABLE) resendChecks.set(anchorCreate, projection => {
    const row = db.prepare('SELECT signed_transaction, superseded_at FROM evidence_creates WHERE tx_hash = ?').get(projection.hash);
    const mark = confirmationWait(db, projection.hash);
    if (mark?.code || mark?.waiting || (mark && confirmationTiming(mark, now()) !== 'due') || clearedOutcome(projection.hash) !== undefined) return false;
    if (row) return row.superseded_at === null && row.signed_transaction === JSON.stringify(projection);
    // A wallet bridge uses the transport's own intent and lane. It never writes an evidence journal row.
    const address = projection.content?.data?.[1]?.metadata?.logicalAddress;
    return !mark && typeof address === 'string' && rows(address).length === 0 ? 'bridge' : false;
  });
  async function sendSigned(signed, permit, input, beforeSend, marker) {
    if (table !== EVIDENCE_TABLE) return sendCreate(signed, permit, input, beforeSend, marker);
    const confirmation = evidenceConfirmation({ db, locked, now }, signed);
    await confirmation.reserve();
    let invoked = false;
    // Approval stays outside the lock. Only the final bounded request records a confirmation outcome.
    const sendEvidence = markers.markedSend({ ...sendOptions,
      withDeadline: (call, timeout) => confirmation.run(() => withDeadline(call, timeout), Boolean(beforeSend), () => invoked),
      broadcast(retained, options) {
        assertLiveRow({ logicalAddress: input.logicalAddress, txHash: retained.txHash });
        invoked = true;
        // The confirmation transaction still holds the exact hash's reserved wait at dispatch.
        return broadcast(retained, confirmationWait(db, retained.txHash)?.code ? { ...options, afterRefusal: true } : options);
      },
    });
    return sendEvidence(signed, permit, input, beforeSend);
  }
  const acceptState = (value) => {
    if (value?.state === 'pending' && value.cause?.code === FATE_UNPROVEN) return { state: 'pending', reason: reason(value.cause) };
    if (TX_STATES.has(value)) return { state: value, checkedThroughBlock: null };
    if (object(value) && TX_STATES.has(value.state)) {
      return { state: value.state, checkedThroughBlock: nonceOf(value.checkedThroughBlock, 0), waitReason: value.confirmationWaitReason };
    }
    return neverExecutedAnswer(value) ?? (value?.state === NEVER_EXECUTED ? { state: 'unproven' } : null);
  };
  const readState = async (signed, ms, executionOnly = false, projected) => {
    const closing = !executionOnly && (replacements.finished(signed) ?? projected?.proof), { txHash, signedTransaction, nonce } = signed;
    const state = await read(signal => readTransactionState({ txHash, signedTransaction, nonce }, { signal, closing, executionOnly }),
      acceptState, ms, 'timed out. If the fresh chain checks take longer than one call, the write stays held on every check');
    if (closing && !['applied', NEVER_EXECUTED].includes(state.value?.state)) return { value: { state: 'unproven' } };
    if (projected && closing === projected.proof && state.value.state === NEVER_EXECUTED) state.value.saveProof = projected.saveProof;
    if (!closing && state.value?.proof) state.value.saveProof = replacements.prepareSave(signed, state.value);
    return state;
  };
  const readAccount = () => read((signal) => readAccountNonce({ signal }), (value) => {
    const nonce = nonceOf(object(value) ? value.nonce : value, 0);
    return nonce === null ? null : { nonce, blockHeight: object(value) ? nonceOf(value.blockHeight, 0) : null };
  });
  const replacements = createReplacements({ db, table, now, network, readTimeoutMs, readState: async (...args) => (await readState(...args)).value });
  // Only the reader's proof for this very hash ends a kept CREATE. The account nonce, read before the transaction state, ends nothing: it
  // decides whether the kept bytes may go out again (while their nonce is free) or are held without a send (once it is used).
  async function fate(signed, projected) {
    const account = await readAccount(), accountNonce = account.value?.nonce;
    const from = performance.now(), state = await readState(signed, undefined, false, projected);
    // Execution is authoritative even if the account nonce is stale or unreadable.
    if ('value' in state && state.value.state === 'applied') return { alive: true, applied: true };
    if (state.value?.reason) return { alive: true, conflict: true, reason: state.value.reason };
    // An ended CREATE's nonce can be signed again only while it is not used.
    if (state.value?.state === NEVER_EXECUTED && !account.value) return { alive: true, conflict: true, reason: `the account nonce could not be read: ${account.cause}` };
    if (state.value?.state === NEVER_EXECUTED) return { ...neverExecutedFate(signed, state.value, accountNonce), saveProof: state.value.saveProof, readMs: performance.now() - from };
    if (state.value?.state === 'unproven') return { alive: true, conflict: true, reason: 'the retained CREATE needs its own proof' };
    // A missing account or transaction observation cannot authorize another evidence send.
    if (!('value' in account) || !('value' in state)) {
      const reason = !('value' in account) ? `the account nonce could not be read: ${account.cause}`
        : `the kept CREATE's state could not be read: ${state.cause}`;
      return { alive: true, reason, pending: table === EVIDENCE_TABLE ? reason : undefined };
    }
    const fenced = account.value.blockHeight !== null && state.value.checkedThroughBlock !== null && state.value.checkedThroughBlock >= account.value.blockHeight;
    if (table === EVIDENCE_TABLE && accountNonce >= signed.nonce && state.value.state === 'pending') {
      return { alive: true, pending: `the kept signed CREATE ${signed.txHash} awaits its own proof at account number ${signed.nonce}` };
    }
    // While its nonce is free the CREATE stays alive, however far the node has not found it.
    if (accountNonce < signed.nonce || state.value.state !== 'absent') return { alive: true, waitReason: state.value.waitReason };
    if (!fenced) return { alive: true, reason: 'the kept CREATE has no complete absence observation through the account nonce snapshot' };
    return { alive: true, conflict: true, reason: `the kept signed CREATE ${signed.txHash} stays held, nothing is signed again: its account number ${signed.nonce} is used and it is in no block through ${state.value.checkedThroughBlock}, which does not prove its end` };
  }
  // The fate of the address's live kept CREATE, read before the writer lock is
  // taken so a slow node does not hold it. It is a hint for one transaction:
  // `undefined` when nothing is live, the address holds a write above the
  // ceiling (keptFor refuses it under the lock before any wallet read), or the
  // file is busy at this moment, which leaves the read to the lock holder. `signs` is whether that transaction may sign anew.
  async function observeFate(input, signs) {
    if (!object(input) || typeof input.logicalAddress !== 'string') return undefined;
    let live, ended;
    try {
      live = replacements.live(input.logicalAddress);
      if (live && rows(input.logicalAddress).some((row) => heldDebit(row) !== null)) return undefined;
      ended = replacements.ended(input.logicalAddress);
    } catch (error) { if (error.code === 'SQLITE_BUSY') return undefined; throw error; }
    const projected = live ? replacements.takeProjected(live) : undefined;
    const checked = live ? await fate(live, signs ? undefined : projected) : null;
    return { txHash: live?.txHash, checked, ended: await replacements.readBack(ended, live, checked, signs) };
  }
  // The signature domain the node's getNetworkInfo answer selects, read on each call
  // (a fork can activate while a CREATE is kept). Anything but a readable answer
  // within the deadline refuses the call before it signs, sends or decides anything.
  // With no reader, only the bare hash is accepted.
  async function readSignatureDomain() {
    if (readNetworkInfo === undefined) { if (activeRig()) throw Object.assign(new Error('a rig wallet journal requires readNetworkInfo'), { code: 'wallet_signature_domain_unreadable' }); return BARE_HASH_DOMAIN; }
    try { return signatureDomainFromNetworkInfo(await withDeadline((signal) => readNetworkInfo({ signal }), () => new Error('timed out'))); }
    catch (cause) { throw Object.assign(new Error(`the node's signature domain could not be read: ${reason(cause)}`, { cause }), { code: 'wallet_signature_domain_unreadable' }); }
  }
  // Runs `change({ signatureDomain, observedFate })` under the writer lock, after the node was read for it.
  async function lockedAfterObserving(input, change, signs = true) {
    network.assertWrite(); const signatureDomain = await readSignatureDomain(), observedFate = await observeFate(input, signs);
    const progress = signs ? undefined : [];
    return locked(() => change({ signatureDomain, observedFate, progress }), undefined, progress);
  }
  // The live kept CREATE after its fate is known; one that can no longer be
  // included is superseded (compare-and-swap on its live row) and none is live.
  // `observed.observedFate` is used only for the very CREATE it was read for.
  async function liveFor(input, observed) {
    const { live, highestNonce } = keptFor(input), hint = observed.observedFate;
    // A write cleared as applied stays applied, whatever the chain answers now.
    const checked = !live ? null : clearedOutcome(live.txHash) === 'applied' ? { alive: true, applied: true }
      : hint?.txHash === live.txHash ? hint.checked : await fate(live);
    const landed = await replacements.landedAfterAll(input.logicalAddress, live, checked, hint?.txHash === live?.txHash ? hint?.ended : undefined, observed.progress);
    if (landed) return { live: landed, highestNonce, applied: true };
    if (!live) return { live: null, highestNonce };
    // Only a CREATE that may still be sent must be signed under the domain the node selects now.
    const cleared = clearedOutcome(live.txHash) !== undefined;
    if (checked.alive && !checked.applied && signedCreateProblem(live, input, observed.signatureDomain, cleared)) {
      // A CREATE signed over the bare hash before the node's form changed stays held in that form: the change ends nothing. It is
      // not sent again, and nothing is signed in its place, until the chain proves its fate. Any other mismatch is another evidence.
      const message = signedCreateProblem(live, input, BARE_HASH_DOMAIN, cleared) ? 'the wallet journal holds another evidence at this address'
        : `the kept signed CREATE ${live.txHash} (nonce ${live.nonce}) is signed in the node's earlier signature form; it stays held until the chain proves that it can never be executed`;
      throw Object.assign(new Error(message), { code: 'wallet_journal_conflict' });
    }
    if (checked.waitReason) live.waitReason = checked.waitReason;
    if (checked.alive) return { live, highestNonce, applied: checked.applied, reason: checked.reason, pending: checked.pending };
    replacements.supersede(input.logicalAddress, live.txHash, observed.progress ? { ...checked, saveProof: undefined } : checked);
    return { live: null, highestNonce: keptFor(input).highestNonce, superseded: { txHash: live.txHash, reason: checked.reason } };
  }

  // The signature for `input` when nothing is live: the bytes the adapter already holds (`ahead.answer`), or signCreate's,
  // with the approval taken ahead when the journal approves ahead.
  function signatureFor(input, permit, ahead, attempt, beforeSignature) {
    network.assertWrite();
    if (ahead?.answer !== undefined) { permit(); beforeSignature(); return ahead.answer; }
    const options = (signal) => ({ signal, ...(ahead ? { approval: ahead.approval, authorize: authorizationOf(permit) } : {}), ...(attempt > 1 ? { attempt } : {}) });
    return withDeadline((signal) => { network.assertWrite(); permit(); beforeSignature(); return signCreate(structuredClone(input), options(signal)); },
      () => Object.assign(new Error(`signCreate did not settle in ${readTimeoutMs} ms; nothing was kept`), { code: 'wallet_sign_timeout' }));
  }
  async function prepareAnchor(input, observed, permit = allow, ahead = null, beforeSignature = () => {}, found) {
    let { live: signed, highestNonce, applied, pending } = found ?? await liveFor(input, observed);
    if (pending) throw Object.assign(new Error(pending), { code: 'wallet_journal_conflict' });
    if (!signed) {
      if (replacements.ended(input.logicalAddress).some(({ txHash }) => !confirmationDue(txHash))) {
        throw Object.assign(new Error('the previous CREATE is waiting for its next confirmation'), { code: 'outcome_unknown' });
      }
      const attempt = replacements.nextAttempt(input.logicalAddress);
      // Rolls this round back: the operator is asked with no lock held, and the next round decides again.
      if (approvesAhead && ahead === null) throw new ApprovalNeeded();
      const answer = await signatureFor(input, permit, ahead, attempt, beforeSignature);
      if (!object(answer) || typeof answer.signedTransaction !== 'string' || answer.signedTransaction.length === 0 || Buffer.byteLength(answer.signedTransaction, 'utf8') > MAX_SIGNED_TRANSACTION_BYTES
          || typeof answer.txHash !== 'string' || !TX_HASH.test(answer.txHash) || nonceOf(answer.nonce, 1) === null) throw Object.assign(new Error('signCreate answered no signed transaction, hash and nonce'), { code: 'wallet_sign_invalid' });
      const problem = signedCreateProblem(answer, input, observed.signatureDomain);
      if (problem) throw Object.assign(new Error(`signCreate's signed transaction ${problem}`), { code: 'wallet_sign_invalid' });
      // A new signature must be able to land where the kept ones cannot.
      if (answer.nonce <= highestNonce) throw Object.assign(new Error(`signCreate answered nonce ${answer.nonce}, not above the kept nonce ${highestNonce}`), { code: 'wallet_sign_invalid' });
      signed = { signedTransaction: answer.signedTransaction, txHash: answer.txHash, nonce: answer.nonce };
      // Kept before it can be sent; a second live row for the address is refused, never replaced.
      db.prepare(`INSERT INTO ${table} (logical_address, receipt_content_hash, tx_hash, nonce, signed_transaction, signed_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(input.logicalAddress, input.receiptContentHash, signed.txHash, signed.nonce, signed.signedTransaction, now());
    }
    return { ...signed, applied };
  }
  // Runs `change(observed, ahead)` under the writer lock. When it needs a new signature the journal approves ahead for, that
  // round is rolled back, the approval is asked with no lock held, and a second round runs with it; an unused hold is released.
  async function keptWithApproval(input, permit, change) {
    try { return await lockedAfterObserving(input, (observed) => change(observed, null), !approvesAhead); }
    catch (error) { if (!(error instanceof ApprovalNeeded)) throw error; }
    approvalWait.throwIfAborted();
    permit();
    const ahead = await approveAhead(structuredClone(input), { signal: approvalWait, authorize: authorizationOf(permit) });
    try { return await lockedAfterObserving(input, (observed) => change(observed, ahead)); }
    finally { await ahead.approval?.release(); }
  }
  async function anchorCreate(input) {
    assertKitOperationAdmitted('anchorEvidence');
    const signed = await keptWithApproval(input, allow, (observed, ahead) => prepareAnchor(input, observed, allow, ahead));
    if (!signed.applied) await sendSigned(signed, allow, input);
    return { status: signed.applied ? 'applied' : 'submitted', txHash: signed.txHash };
  }

  // True when a supplied attempt cannot be tied to what this journal kept: a
  // malformed or unkept hash, a sent or applied attempt without one, or an
  // attempt that did not fail before signing while nothing is kept for the address.
  function attemptIsUnbound({ attempt, named, sent }, input) {
    if (named !== undefined) {
      return typeof named !== 'string' || !TX_HASH.test(named)
        || !db.prepare(`SELECT 1 AS found FROM ${table} WHERE logical_address = ? AND tx_hash = ?`).get(input.logicalAddress, named);
    }
    if (sent) return true;
    return attempt != null && attempt.outcome !== PRE_SIGNING_FAILURE && rows(input.logicalAddress).length === 0;
  }

  function inspectAttempt(input,attempt,ownerChecked=false,acceptedLegacy=false) {
    const named=attempt?.answer?.txHash;
    const sent=attempt?.outcome==='sent'||['submitted','applied'].includes(attempt?.answer?.status);
      if ((!ownerChecked || named !== undefined || sent) && attemptIsUnbound({ attempt, named, sent }, input)) {
        throw Object.assign(new Error(`the wallet journal kept no signed CREATE ${String(named).slice(0, 64)} for this address`), { code: 'wallet_journal_unknown_attempt' });
      }
      if (typeof named === 'string'&&!acceptedLegacy) {
        const namedRow = db.prepare(`SELECT superseded_at FROM ${table} WHERE logical_address = ? AND tx_hash = ?`).get(input.logicalAddress, named);
        const retained = keptFor(input);
        if (namedRow.superseded_at !== null && retained.live && !(ownerChecked && replacements.isEnded(input.logicalAddress, named))) {
          throw Object.assign(new Error('the named CREATE was superseded; reconcile the live successor separately'), { code: 'wallet_journal_stale_attempt' });
        }
      }
  }
  // Require the checkpoint owner before reading. Recovery uses the journal under the signing lease.
  // Generic reconciliation still refuses ambiguous and unkept attempts.
  const assertOwner = (expectedJournalId) => {
    if (expectedJournalId !== journalId) throw Object.assign(new Error('the original wallet journal is required'), { code: 'wallet_journal_changed' });
  };
  // recheck() is the awaited part of the authorization: it runs after all of the
  // wallet's own reads and signing, outside the lease, and a throw sends nothing
  // (the kept row stays). The broadcast follows it with no wallet wait in between.
  // beforeSignature() is the caller's own record that the wallet is asked to sign; an approval that is refused never reaches it.
  async function ensureEvidence({expectedJournalId,attempt,authorize,recheck,beforeSignature,...input}) {
    assertKitOperationAdmitted('ensureEvidence');
    if(authorize!==undefined&&typeof authorize!=='function')throw new TypeError('evidence authorization must be a function');
    if(recheck!==undefined&&typeof recheck!=='function')throw new TypeError('evidence re-check must be a function');
    // Asked synchronously with the wallet effect it guards. A refusal the caller throws (a lost job fence) keeps its own
    // code; any other answer than `true` is wallet_not_authorized.
    const permit=authorize?()=>{const answer=authorize();permitted(()=>answer);}:allow;
    assertOwner(expectedJournalId);
    const signed=await keptWithApproval(input,permit,async(observed,ahead)=>{
      permit();
      const key=`ensure:${input.logicalAddress}`,binding=JSON.stringify([input.receiptContentHash,attempt?.answer?.txHash??null]);
      const accepted=db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(key);
      // Remember an accepted legacy name in the same commit as its successor:
      // a lost broadcast answer cannot leave the caller naming a stale row.
      inspectAttempt(input,attempt,true,accepted?.value===binding);
      db.prepare('INSERT OR IGNORE INTO journal_meta VALUES (?, ?)').run(key,binding);
      return prepareAnchor(input,observed,permit,ahead,beforeSignature);
    });
    if(!signed.applied)await sendSigned(signed,permit,input,recheck);
    return {status:signed.applied?'applied':'submitted',txHash:signed.txHash};
  }

  async function reconcileCreate(input) {
    assertKitOperationAdmitted('reconcilePaymentEvidence');
    // An attempt whose answer names a transaction this journal never kept was
    // anchored through another journal (a lost or replaced file): its fate is
    // not this journal's to answer, and `unsigned` would allow a second CREATE.
    const attempt = input?.attempt, named = attempt?.answer?.txHash;
    const kept = await lockedAfterObserving(input, async (observed) => {
      inspectAttempt(input,attempt);
      return liveFor(input, observed);
    });
    return answerFor(input, named, kept);
  }
  // The answer for what liveFor found: nothing live is `unsigned`, applied
  // and pending evidence at a used number stays with its own readback.
  async function answerFor(input, named, { live: signed, superseded, applied, pending, reason: unread }, permit = allow, marked = null) {
    if (!signed) {
      // Replay the transaction-bound decision after a crash between this
      // journal's supersession and the agent's checkpoint of that answer.
      const prior = rows(input.logicalAddress).filter((row) => row.superseded_at !== null).at(-1);
      return { status: 'unsigned', ...(prior ? { txHash: typeof named === 'string' ? named : prior.tx_hash } : {}), reason: superseded?.reason ?? 'the wallet journal keeps no live signed CREATE for this address' };
    }
    if (applied) return { status: 'applied', txHash: signed.txHash };
    if (pending) return { status: 'pending', txHash: signed.txHash, reason: pending };
    try { await sendSigned(signed, permit, input, undefined, marked); }
    catch (error) {
      if (error?.code === 'wallet_not_authorized') throw error;
      return { status: 'pending', txHash: signed.txHash, reason: `the same signed CREATE was not broadcast again: ${reason(error)}` };
    }
    return { status: 'rebroadcast', txHash: signed.txHash, ...(unread ? { reason: unread } : {}) };
  }

  // The only wallet operation of a non-evidence (Deliverable) journal. The caller names this journal (else wallet_journal_changed)
  // and authorize() must answer true, synchronously, under the lease and before each signature and broadcast (else wallet_not_authorized;
  // a kept row stays). `paymentCreateAdmission` must be this call's and job's private admission (admittedScope), checked at entry and
  // before each signature and broadcast; the saved admission and marker govern sends (payment-create-markers.mjs). `resume` never signs.
  async function guardedCreate({ expectedJournalId, authorize, paymentCreateAdmission: mode, ...input }, { resume }) {
    assertKitOperationAdmitted('guardedCreate');
    if (typeof authorize !== 'function') throw new TypeError('a guarded wallet journal call needs its authorization callback');
    assertOwner(expectedJournalId);
    assertMarkerBound(mode, input.jobId); admittedScope(mode, input.jobId);
    const permit = () => { admittedScope(mode, input.jobId); permitted(authorize); };
    const kept = await keptWithApproval(input, permit, async (observed, ahead) => {
      permit();
      preparedDelivery.checkReplacement(input, replacements.live(input.logicalAddress), observed.observedFate);
      // Resume may commit a supersession directly, without asking for a signature.
      if (resume) observed.progress = undefined;
      const found = await liveFor(input, observed);
      const scope = admittedScope(mode, input.jobId) ?? (resume && mode === 'direct' ? preparedDelivery.scope(input, journalId, markers, found) : null);
      const send = markers.sendDecision(input, found, scope, replacements.ended);
      if (found.live || resume) return { ...found, send };
      if (scope !== null) throw paymentScopeRefused();
      const live = await prepareAnchor(input, observed, permit, ahead, undefined, found);
      if (live.applied) return { live, applied: true, send: markers.sendDecision(input, { live, applied: true }, scope, replacements.ended) };
      return { live, send: { marker: markers.keepPrepared(input, live.txHash, mode, send.replacement) } };
    });
    const marked = kept.send?.marker ?? null;
    if (kept.send?.readback) { if (!resume) throw unresolvedSend(kept.live.txHash); return { status: 'pending', txHash: kept.live.txHash, reason: unresolvedSend(kept.live.txHash).message }; }
    if (resume) return answerFor(input, undefined, kept, permit, marked);
    if (!kept.applied) await sendSigned(kept.live, permit, input, undefined, marked);
    return { status: kept.applied ? 'applied' : 'submitted', txHash: kept.live.txHash };
  }

  // Read only: the live kept CREATE's public signed projection, as signCreate gave it, or a replaced one's that the chain executed instead.
  async function readSignedProjection(input) {
    network.assertSame(); if (!object(input) || typeof input.logicalAddress !== 'string') throw new TypeError('the wallet journal is asked about no journal address');
    const signed = await replacements.bytesToReadBack(input.logicalAddress);
    return signed === null ? null : JSON.parse(signed);
  }

  // The kept row clearHeldWrite is asked about, and the outcome it already recorded (undefined before). Refuses a hash
  // this journal never kept for the address and a row that is not held.
  function heldRowToClear({ logicalAddress, txHash }) {
    const row = rows(logicalAddress).find((kept) => kept.tx_hash === txHash);
    if (!row) throw Object.assign(new Error(`the wallet journal kept no signed CREATE ${txHash} for this address`), { code: 'held_write_unknown' });
    const outcome = clearedOutcome(txHash);
    if (outcome === undefined && heldDebitOs(row) === null) throw Object.assign(new Error(`the signed CREATE ${txHash} is not held: its debit is not above ${FEE_CEILING}`), { code: 'held_write_not_held' });
    return { row, outcome };
  }
  // The operator's step for a held write. It clears the write only on the chain's proof (the same fate() that supersedes
  // any kept CREATE): applied, or never to be executed; a used nonce clears nothing. The mark and the supersession
  // commit together, so a crash leaves it held or cleared. Returns { status: 'applied' | 'superseded', txHash }, the
  // same answer on a repeat. Throws TypeError for a request without a logicalAddress and a txHash, held_write_unknown,
  // held_write_not_held, and held_write_still_live (nothing changed) when the chain does not prove either.
  async function clearHeldWrite(request) {
    if (!object(request) || typeof request.logicalAddress !== 'string' || typeof request.txHash !== 'string' || !TX_HASH.test(request.txHash)) {
      throw new TypeError('clearHeldWrite needs the logicalAddress and the txHash of the held write');
    }
    const { logicalAddress, txHash } = request, before = heldRowToClear(request);
    if (before.outcome !== undefined) return { status: before.outcome, txHash };
    const checked = await fate({ logicalAddress, txHash, signedTransaction: before.row.signed_transaction,
      nonce: Number(before.row.nonce), superseded: before.row.superseded_at });
    if (checked.alive && !checked.applied) throw Object.assign(new Error(`the held signed CREATE ${txHash} is not proven applied or unable to execute${checked.reason ? `: ${checked.reason}` : ''}; it stays held`), { code: 'held_write_still_live' });
    const outcome = checked.applied ? 'applied' : 'superseded';
    return locked(() => {
      const { outcome: recorded } = heldRowToClear(request);
      if (recorded !== undefined) return { status: recorded, txHash };
      if (outcome === 'superseded') replacements.supersede(logicalAddress, txHash, checked);
      db.prepare('INSERT INTO journal_meta VALUES (?, ?)').run(`${CLEARED_KEY}${txHash}`, outcome);
      return { status: outcome, txHash };
    });
  }

  const operations = table === EVIDENCE_TABLE ? { anchor: anchorCreate, reconcile: reconcileCreate, ensureEvidence } : { guardedCreate, readWithheldCreateScope: markers.readWithheldCreateScope, requireWithheldCreateScope: markers.requireWithheldCreateScope, withheldMarkerOf: markers.withheldMarkerOf };
  const close = () => { closingJournal.abort(Object.assign(new Error(JOURNAL_CLOSED), { code: CLOSING })); db.close(); };
  return Object.freeze({ ...operations, readSignedProjection, clearHeldWrite, journalId, close });
}

export function createPaymentEvidenceWalletJournal(options) {
  const { anchor: anchorEvidence, reconcile: reconcilePaymentEvidence, ...rest } = createSignedCreateJournal({ ...options, table: EVIDENCE_TABLE });
  const journal = Object.freeze({ anchorEvidence, reconcilePaymentEvidence, ...rest });
  journals.set(anchorEvidence, journal);
  journals.set(reconcilePaymentEvidence, journal);
  return journal;
}
