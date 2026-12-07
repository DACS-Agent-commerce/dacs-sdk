// The seller wallet's journal for the payment-evidence anchor (DACS-4 PC-7(b),
// write-once): the operator's wallet primitives composed so that what the
// agent relies on from anchorEvidence, ensureEvidence and reconciliation holds
// by construction. The exact signed CREATE is kept durably, with its nonce,
// before it is broadcast, and an address has at most one live signed CREATE.
// Every later question about it is answered from that record checked against
// the chain: the kept CREATE is broadcast again as the same bytes
// (`rebroadcast`) while it can still be executed (a journal that approves
// ahead re-sends only through an authorized ensureEvidence; its reconcile
// answers `pending`); an authenticated `applied`
// result retains the row and hash without broadcasting. It is superseded (kept,
// never sent again) only once it provably cannot: the account nonce has reached
// its nonce (the node never executes a transaction whose nonce is not above
// the account's: it refuses it, or includes it as failed), read first, and
// then a complete transaction index proves non-execution through the same
// block height. An ordinary unknown/not-found is not proof. Only an
// address with no live signed CREATE is `unsigned`, and only then is it signed
// anew. A read that fails, times out or answers anything else keeps the same
// bytes alive. An included-but-failed CREATE is `absent` (not executed),
// never `applied`; only successful execution is `applied`.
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
//    are exactly those demosdk 4.0.18 sign writes (`transaction_fee`: network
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
//  - approveAhead(input, { signal, authorize }) and approveSendAhead({ signedTransaction,
//    txHash }, { signal, authorize }), both or neither (TypeError otherwise): with them
//    the journal approves ahead. Every new signature and every send first asks the
//    operator's approval, with no writer lock held and outside readTimeoutMs, then
//    makes the call as signCreate(input, { signal, approval, authorize }) or
//    broadcast({ signedTransaction, txHash }, { signal, approval, authorize, jobId })
//    and releases an approval it did not use. authorize is the caller's check (at a
//    send, bound to the live kept row); a call with none asks, signs and sends nothing;
//  - approvalSignal: an AbortSignal (TypeError otherwise). It and close() end every
//    approval wait. After that every ask and every new signature at its pass's last
//    check is refused with the signal's reason, and nothing is signed or kept for that
//    call; a kept CREATE whose send approval is not held is not sent by that call,
//    which is refused operator_closing; a send whose approval is held still runs;
//  - readAccountNonce({ signal }) -> a non-negative safe integer, or an authenticated
//    { nonce, blockHeight } snapshot from the qualified wallet reader;
//  - readTransactionState({ txHash, signedTransaction, nonce }, { signal }) -> 'applied', 'pending', or 'absent'.
//    The journal passes the signed bytes and nonce it keeps for that hash, so a
//    reader can compare the chain with them after its own record of the write ended.
//    An ordinary absent/unknown answer is indeterminate and cannot supersede.
//    To prove non-execution, a qualified reader must return
//    { state: 'absent', checkedThroughBlock } from a complete authenticated
//    transaction index (including failed transactions) on the same chain.
//    Its coverage must reach the nonce snapshot's blockHeight. A bare nonce
//    or an unfenced absence keeps the original signed CREATE alive. A CREATE the
//    node still holds as pending may carry the same proof,
//    { state: 'pending', checkedThroughBlock }: no block through that height
//    includes it. It never supersedes a CREATE by itself; it only lets a
//    bare-hash CREATE be replaced once the signature-domain fork is active (below).
//  - readNetworkInfo({ signal }) -> the configured node's getNetworkInfo answer
//    ({ forks: { osDenomination, signatureDomain?: { activated, activationHeight } }, chainId }).
//    It is read on every call, before anything is signed, sent or decided, and
//    every new CREATE, and every kept CREATE that may still be sent, is checked
//    against the domain it selects. A read that fails, times
//    out or answers anything unreadable refuses the call (wallet_signature_domain_unreadable)
//    and nothing is signed or sent; a kept CREATE that may still be sent and was
//    signed under the other domain is refused as another evidence
//    (wallet_journal_conflict) and not sent again. The exception is a bare-hash
//    CREATE once the fork is active, which the node proves it did not execute
//    through the fork's activationHeight itself, whether it is absent or still
//    pending (a fenced answer of readTransactionState, whose nonce is not yet
//    reached): it can no longer be executed, so it is superseded,
//    its nonce is free, and the next signCreate may answer that same nonce. A CREATE
//    the node already executed, or that was superseded, is not checked against the present domain.
//    Left out, nothing is read and only a signature over the bare hash is
//    accepted, so a CREATE signed for an active fork is refused (wallet_sign_invalid).
//    A `signatureChainId` option is refused (TypeError): no caller names the domain.
//  Each read, signCreate and broadcast (not an approval wait) is given readTimeoutMs (default 10 s) to
//  settle, and is passed { signal } to stop at the deadline. A signCreate that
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
// CREATE's public signed projection (or null), read only; the agent reads the
// evidence back with it, so the consumer needs no reader of its own.
// journalId names the journal's file: it is made when the file is, so a lost
// or replaced file is another journal, which the agent never asks about an
// anchor the earlier one kept. reconcilePaymentEvidence refuses
// (wallet_journal_unknown_attempt) an attempt whose answer names a malformed
// txHash or one this journal never kept, a sent or applied attempt that names
// none, and any attempt other than a failure before signing that names none
// while this journal keeps no CREATE for the address: its fate is unknown, so
// it is never answered `unsigned`. A superseded named attempt with a live successor is
// refused as wallet_journal_stale_attempt; reconcile the successor separately.
// The seller's Deliverable journal (deliverable-wallet-journal.mjs) is this
// journal over its own table and file: createSignedCreateJournal is the body of
// both, and a Deliverable CREATE also carries (and is checked for) its delivery
// binding. Its only wallet operation is guardedCreate: owner-bound, and
// authorized right before each signature and broadcast.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { addressForClaim } from './demos-claims.mjs';
import { WRITE_FEE_CEILING_OS } from './effect-boundary.mjs';
import { assertNoCallerSignatureDomain, BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo } from './signature-domain.mjs';
import { verifyTransactionSignature } from './transaction-signature.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { paymentScopeRefused, readDelegatedPaymentCreate, readPaymentCreateAdmission } from './seller-payment-resume.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from './wallet-transactions.mjs';

// Bounds on what signCreate answers before it is kept.
const MAX_SIGNED_TRANSACTION_BYTES = 1024 * 1024;
const LOCK_POLL_MS = 5;
const TX_HASH = /^[0-9a-f]{64}$/;
// demosdk 4.0.18 (demosclass.js sign): Ed25519 is 0x and lower-case hex.
const SIGNATURE = /^0x[0-9a-f]{128}$/;
// The members the signer may leave on a storage CREATE: the SDK's own, and the source binding the SR-2 readback asks for.
const CONTENT_MEMBERS = new Set(['type', 'from', 'from_ed25519_address', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee', 'gcr_edits', 'network', 'chainIdentity']);
const OPERATION_MEMBERS = new Set(['operation', 'storageAddress', 'programName', 'encoding', 'data', 'metadata', 'acl', 'salt', 'storageLocation']);
const METADATA_MEMBERS = new Set(['logicalAddress', 'artifactKind', 'contentHash', 'envelopeHash', 'networkBinding', 'deliveryBinding']);
// One table per kind of journal; a file made for the other kind is refused.
const TABLE_NAME = /^[a-z]+_creates$/;
const EVIDENCE_TABLE = 'evidence_creates';
// Zero as the SDK signs it: a number before the node's denomination fork, the string "0" after it.
const ZERO_AMOUNTS = [0, '0'];
// demosdk 4.0.18 signs amounts as DEM numbers before the fork and as canonical OS strings (10^9 OS per DEM) after it.
const OS_PER_DEM = 1_000_000_000n;
const OS_AMOUNT = /^(0|[1-9][0-9]*)$/;
// The ceiling as this journal's refusals name it, in DEM.
const FEE_CEILING = `the ${WRITE_FEE_CEILING_OS / OS_PER_DEM} DEM ceiling per write`;
// Its storage CREATE burns 1 DEM of gas and 1 DEM of storage fee per started 10240 bytes of the program's JSON.
const GAS_DEM = 1;
const STORAGE_FEE_CHUNK_BYTES = 10_240;
// journal_meta key prefix of the mark clearHeldWrite leaves for a held row; its value is the outcome, 'applied' or 'superseded'.
const CLEARED_KEY = 'held-cleared:';
// journal_meta key prefix of a delegated Deliverable CREATE's marker, by logical address. Its value is `{ jobId, hash, disposition }`:
// `prepared` (kept, no broadcast invoked), `withheld` (its send stopped before the broadcast was invoked), `sending` (the broadcast
// was about to be invoked, so its fate is read back only) or `applied` (read back applied).
const PAYMENT_CREATE_KEY = 'payment-create:';
const MAX_PAYMENT_CREATE_MARKER_BYTES = 4096;
// The dispositions whose CREATE provably never reached a broadcast: only the buyer's matching explicit resume sends one.
const RESUMABLE = new Set(['prepared', 'withheld']);
const PAYMENT_MODES = new Set(['direct', 'delegated']);
const markerText = (jobId, hash, disposition) => JSON.stringify({ jobId, hash, disposition });
const sameScope = (a, b) => a !== null && b !== null && a.operationId === b.operationId && a.lane === b.lane && a.hash === b.hash;
const resumeRequired = (txHash) => Object.assign(new Error(`the kept signed CREATE ${txHash} was withheld before any broadcast; only the buyer's explicit resume sends it`), { code: 'explicit_resume_required' });
const unresolvedSend = (txHash) => Object.assign(new Error(`the kept signed CREATE ${txHash} may have reached the node; it is read back, never sent again`), { code: 'payment_create_unresolved' });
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
// otherwise, they could never land, and while their nonce is not overtaken
// they would never be superseded.
// Why the node fee and execution edits are not exactly those demosdk 4.0.18 sign writes for this CREATE, or null: the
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
  let answer;
  try { answer = authorize(); } catch (error) { answer = error; }
  // A promise is never `true`; its own rejection must not outlive the refusal as an unhandled one.
  if (typeof answer?.then === 'function') answer.then(undefined, () => {});
  if (answer !== true) throw Object.assign(new Error(`the wallet effect is no longer authorized${answer instanceof Error ? `: ${reason(answer)}` : ''}`), { code: 'wallet_not_authorized' });
}
// The explicit resume scope of a Deliverable call that names payment admission `mode` for `jobId`: null for a fresh call. Refuses
// session_scope_refused unless the seller's private admission of the call running now is exactly that mode and job, and only a
// delegated call holds the delegated reader.
function admittedScope(mode, jobId) {
  const admission = readPaymentCreateAdmission(), delegated = readDelegatedPaymentCreate();
  if (!PAYMENT_MODES.has(mode) || admission?.mode !== mode || admission.jobId !== jobId) throw paymentScopeRefused();
  if (mode === 'delegated' ? delegated?.jobId !== jobId : delegated !== null) throw paymentScopeRefused();
  return mode === 'delegated' ? delegated.explicitResumeScope : null;
}
// Refuses (TypeError) a delegated call whose marker could pass its bound, checked with the longest hash and disposition.
function assertMarkerBound(mode, jobId) {
  if (mode === 'delegated' && (typeof jobId !== 'string' || Buffer.byteLength(markerText(jobId, '0'.repeat(64), 'withheld'), 'utf8') > MAX_PAYMENT_CREATE_MARKER_BYTES)) {
    throw new TypeError(`a delegated Deliverable CREATE needs a job id whose marker fits ${MAX_PAYMENT_CREATE_MARKER_BYTES} bytes`);
  }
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
  if (nonceOf(content.timestamp, 0) === null) return 'has no valid timestamp';
  // The pre-signing builder bounds the artifact and checks the signed members.
  buildStorageProgramCreatePayload({ from, storageAddress, programName, logicalAddress: input.logicalAddress,
    signedListing: input.artifact, nonce: answer.nonce, timestamp: content.timestamp });
  // Around the node fee and the execution edits the signer adds (demosdk sign): the zero-value public on-chain CREATE.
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
    if (db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'signed_creates'").get()) {
      throw new TypeError('the wallet journal file has the earlier format, which kept no nonce; it is not read');
    }
    const initialized = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'journal_meta'").get();
    journalId = initialized ? db.prepare("SELECT value FROM journal_meta WHERE key = 'journal-id'").get()?.value : undefined;
    if (!journalId) {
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
        }
      }).immediate();
      journalId = db.prepare("SELECT value FROM journal_meta WHERE key = 'journal-id'").get().value;
    }
    const own = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const foreign = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '*_creates' AND name <> ?").get(table);
    if (!own || foreign) throw new TypeError('the wallet journal file was made for another kind of journal; it is not read');
  } catch (error) { db.close(); throw error.code === 'SQLITE_BUSY' ? journalBusy(error) : error; }
  // SQLite's writer lock is the signing lease across handles and processes.
  // A crash releases it. Commit the signed bytes before any broadcast.
  db.exec('PRAGMA busy_timeout=0');
  let queue = Promise.resolve();
  async function locked(change) {
    const previous = queue;
    let release;
    queue = new Promise((resolve) => { release = resolve; });
    await previous;
    let begun = false;
    const deadline = performance.now() + readTimeoutMs;
    try {
      while (!begun) {
        try { db.exec('BEGIN IMMEDIATE'); begun = true; }
        catch (cause) {
          if (cause.code !== 'SQLITE_BUSY') throw cause;
          if (performance.now() >= deadline) throw journalBusy(cause);
          await delay(LOCK_POLL_MS);
        }
      }
      const answer = await change();
      db.exec('COMMIT'); begun = false;
      return answer;
    } catch (error) { if (begun) db.exec('ROLLBACK'); throw error; }
    finally { release(); }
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
    return { live: live ? { signedTransaction: live.signed_transaction, txHash: live.tx_hash, nonce: Number(live.nonce) } : null, highestNonce: taken.length ? Number(taken.at(-1).nonce) : 0 };
  };
  // Every wallet call has readTimeoutMs to settle. A call that does not is told to stop (its AbortSignal) and rejected with timedOut().
  const withDeadline = async (call, timedOut) => {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([Promise.resolve().then(() => call(controller.signal)), new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(timedOut()); }, readTimeoutMs); })]);
    } finally { clearTimeout(timer); }
  };
  // A wallet read with a deadline, given its signal: a throw, a timeout or an answer of another shape is null.
  const read = async (call, accept) => {
    try {
      const value = accept(await withDeadline((signal) => call(signal), () => new Error('timed out')));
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
  const broadcastTimedOut = (txHash) => () => Object.assign(new Error(`broadcasting the kept signed CREATE ${txHash} did not settle in ${readTimeoutMs} ms; its fate is not known`), { code: 'wallet_broadcast_timeout' });
  // Sends the kept bytes once. `beforeSend` (the caller's awaited re-check) runs right before the send's pass. A journal that
  // approves ahead first asks the send approval, outside the writer lock and the deadline, and uses it once in the pass.
  // `marked` (markedSend) records a delegated CREATE's send: `sending` right before the broadcast is invoked, `withheld` after a
  // refusal that came before it.
  async function sendSigned(signed, permit = allow, input, beforeSend, marked = null) {
    const retained = { signedTransaction: signed.signedTransaction, txHash: signed.txHash };
    let invoking = false;
    const invoke = (options) => { permit(); invoking = true; marked?.sending(); return broadcast(retained, options); };
    try {
      if (!approvesAhead) {
        await beforeSend?.();
        return await withDeadline((signal) => invoke({ signal }), broadcastTimedOut(retained.txHash));
      }
      const authorize = authorizationOf(permit, { logicalAddress: input.logicalAddress, txHash: retained.txHash });
      if (approvalWait.aborted) throw keptUnsent(retained.txHash, approvalWait.reason);
      permit();
      let approval;
      try { ({ approval } = await approveSendAhead(retained, { signal: approvalWait, authorize })); }
      catch (error) { throw approvalWait.aborted ? keptUnsent(retained.txHash, error) : error; }
      try {
        await beforeSend?.();
        return await withDeadline((signal) => invoke({ signal, approval, authorize, jobId: input.jobId }), broadcastTimedOut(retained.txHash));
      } finally { await approval.release(); }
    } catch (error) { if (!invoking) marked?.withheld(); throw error; }
  }
  // Read the nonce snapshot before the transaction index. The latter must
  // have indexed at least that snapshot, closing the nonce-before-tx-row race.
  async function fate(signed) {
    const account = await read((signal) => readAccountNonce({ signal }), (value) => {
      const nonce = nonceOf(object(value) ? value.nonce : value, 0);
      return nonce === null ? null : { nonce, blockHeight: object(value) ? nonceOf(value.blockHeight, 0) : null };
    });
    const state = await read((signal) => readTransactionState({ txHash: signed.txHash, signedTransaction: signed.signedTransaction, nonce: signed.nonce }, { signal }), (value) => {
      if (TX_STATES.has(value)) return { state: value, checkedThroughBlock: null };
      return object(value) && TX_STATES.has(value.state) ? { state: value.state, checkedThroughBlock: nonceOf(value.checkedThroughBlock, 0) } : null;
    });
    // Execution is authoritative even if the account nonce is stale or unreadable.
    if ('value' in state && state.value.state === 'applied') return { alive: true, applied: true };
    if (!('value' in account)) return { alive: true, reason: `the account nonce could not be read: ${account.cause}` };
    if (!('value' in state)) return { alive: true, reason: `the kept CREATE's state could not be read: ${state.cause}` };
    const fenced = account.value.blockHeight !== null && state.value.checkedThroughBlock !== null && state.value.checkedThroughBlock >= account.value.blockHeight;
    // `absentThrough`: the CREATE, absent or still pending in the node's queue, is proven not executed through this
    // block, though its nonce is still free.
    if (account.value.nonce < signed.nonce) return fenced ? { alive: true, absentThrough: state.value.checkedThroughBlock } : { alive: true };
    if (state.value.state !== 'absent') return { alive: true };
    if (!fenced) return { alive: true, reason: 'the kept CREATE has no complete absence observation through the account nonce snapshot' };
    return { alive: false, reason: `the kept signed CREATE ${signed.txHash} (nonce ${signed.nonce}) is not executed through block ${state.value.checkedThroughBlock} and the account nonce is ${account.value.nonce}; it can no longer be executed` };
  }
  // The fate of the address's live kept CREATE, read before the writer lock is
  // taken so a slow node does not hold it. It is a hint for one transaction:
  // `undefined` when nothing is live, the address holds a write above the
  // ceiling (keptFor refuses it under the lock before any wallet read), or the
  // file is busy at this moment, which leaves the read to the lock holder.
  async function observeFate(input) {
    if (!object(input) || typeof input.logicalAddress !== 'string') return undefined;
    let live;
    try {
      live = db.prepare(`SELECT tx_hash, nonce, signed_transaction FROM ${table} WHERE logical_address = ? AND superseded_at IS NULL`).get(input.logicalAddress);
      if (live && rows(input.logicalAddress).some((row) => heldDebit(row) !== null)) return undefined;
    } catch (error) { if (error.code === 'SQLITE_BUSY') return undefined; throw error; }
    return live ? { txHash: live.tx_hash, checked: await fate({ txHash: live.tx_hash, signedTransaction: live.signed_transaction, nonce: Number(live.nonce) }) } : undefined;
  }
  // The signature domain the node's getNetworkInfo answer selects, read on each call
  // (a fork can activate while a CREATE is kept). Anything but a readable answer
  // within the deadline refuses the call before it signs, sends or decides anything.
  // With no reader, only the bare hash is accepted.
  async function readSignatureDomain() {
    if (readNetworkInfo === undefined) return BARE_HASH_DOMAIN;
    try { return signatureDomainFromNetworkInfo(await withDeadline((signal) => readNetworkInfo({ signal }), () => new Error('timed out'))); }
    catch (cause) { throw Object.assign(new Error(`the node's signature domain could not be read: ${reason(cause)}`, { cause }), { code: 'wallet_signature_domain_unreadable' }); }
  }
  // Runs `change({ signatureDomain, observedFate })` under the writer lock, after the node was read for it.
  async function lockedAfterObserving(input, change) {
    const signatureDomain = await readSignatureDomain();
    const observedFate = await observeFate(input);
    return locked(() => change({ signatureDomain, observedFate }));
  }
  // The live kept CREATE after its fate is known; one that can no longer be
  // included is superseded (compare-and-swap on its live row) and none is live.
  // `observed.observedFate` is used only for the very CREATE it was read for.
  async function liveFor(input, observed) {
    const { live, highestNonce } = keptFor(input);
    if (!live) return { live: null, highestNonce };
    // A write cleared as applied stays applied, whatever the chain answers now.
    let checked = clearedOutcome(live.txHash) === 'applied' ? { alive: true, applied: true }
      : observed.observedFate?.txHash === live.txHash ? observed.observedFate.checked : await fate(live);
    // Only a CREATE that may still be sent must be signed under the domain the node selects now.
    let nonceFree = false;
    const cleared = clearedOutcome(live.txHash) !== undefined;
    if (checked.alive && !checked.applied && signedCreateProblem(live, input, observed.signatureDomain, cleared)) {
      // A bare-hash CREATE the node has not executed through the block the active fork begins at, whether it is absent
      // or still pending in the node's queue, can never be executed: the node takes only the chain-bound message from
      // that block on. Its nonce is free for a new signature.
      const { chainId, activationHeight } = observed.signatureDomain;
      if (chainId === null || checked.absentThrough === undefined || checked.absentThrough < activationHeight
          || signedCreateProblem(live, input, BARE_HASH_DOMAIN, cleared)) throw Object.assign(new Error('the wallet journal holds another evidence at this address'), { code: 'wallet_journal_conflict' });
      checked = { alive: false, reason: `the kept signed CREATE ${live.txHash} (nonce ${live.nonce}) is signed over the bare hash and is not executed through block ${checked.absentThrough}, and the node's signature-domain fork is active from block ${activationHeight}; it can no longer be executed` };
      nonceFree = true;
    }
    if (checked.alive) return { live, highestNonce, applied: checked.applied, reason: checked.reason };
    const swap = db.prepare(`UPDATE ${table} SET superseded_at = ?, nonce_free = ? WHERE logical_address = ? AND tx_hash = ? AND superseded_at IS NULL`).run(now(), nonceFree ? 1 : 0, input.logicalAddress, live.txHash);
    if (swap.changes !== 1) throw Object.assign(new Error('the wallet journal row changed while it was checked'), { code: 'wallet_journal_conflict' });
    return { live: null, highestNonce: nonceFree ? keptFor(input).highestNonce : highestNonce, superseded: { txHash: live.txHash, reason: checked.reason } };
  }

  // The signature for `input` when nothing is live: the bytes the adapter already holds (`ahead.answer`), or signCreate's,
  // with the approval taken ahead when the journal approves ahead.
  function signatureFor(input, permit, ahead) {
    if (ahead?.answer !== undefined) { permit(); return ahead.answer; }
    const options = (signal) => (ahead ? { signal, approval: ahead.approval, authorize: authorizationOf(permit) } : { signal });
    return withDeadline((signal) => { permit(); return signCreate(structuredClone(input), options(signal)); },
      () => Object.assign(new Error(`signCreate did not settle in ${readTimeoutMs} ms; nothing was kept`), { code: 'wallet_sign_timeout' }));
  }
  async function prepareAnchor(input, observed, permit = allow, ahead = null) {
    let { live: signed, highestNonce, applied } = await liveFor(input, observed);
    if (!signed) {
      // Rolls this round back: the operator is asked with no lock held, and the next round decides again.
      if (approvesAhead && ahead === null) throw new ApprovalNeeded();
      const answer = await signatureFor(input, permit, ahead);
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
    try { return await lockedAfterObserving(input, (observed) => change(observed, null)); }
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
        if (namedRow.superseded_at !== null && retained.live) {
          throw Object.assign(new Error('the named CREATE was superseded; reconcile the live successor separately'), { code: 'wallet_journal_stale_attempt' });
        }
      }
  }
  // Owner-bound recovery is refused for another journal before anything is read,
  // then inspects and prepares under the signing lease. A
  // crashed caller's unnamed attempt cannot override this journal's facts.
  // expectedJournalId must be the immutable checkpoint owner; generic
  // reconciliation still refuses unnamed ambiguous and unkept attempts.
  const assertOwner = (expectedJournalId) => {
    if (expectedJournalId !== journalId) throw Object.assign(new Error('the original wallet journal is required'), { code: 'wallet_journal_changed' });
  };
  // recheck() is the awaited part of the authorization: it runs after all of the
  // wallet's own reads and signing, outside the lease, and a throw sends nothing
  // (the kept row stays). The broadcast follows it with no wallet wait in between.
  async function ensureEvidence({expectedJournalId,attempt,authorize,recheck,...input}) {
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
      return prepareAnchor(input,observed,permit,ahead);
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
  // The answer for what liveFor found: nothing live is `unsigned`, an applied
  // CREATE is not sent, and a live one is broadcast again as the kept bytes.
  async function answerFor(input, named, { live: signed, superseded, applied, reason: unread }, permit = allow, marked = null) {
    if (!signed) {
      // Replay the transaction-bound decision after a crash between this
      // journal's supersession and the agent's checkpoint of that answer.
      const prior = rows(input.logicalAddress).filter((row) => row.superseded_at !== null).at(-1);
      return { status: 'unsigned', ...(prior ? { txHash: typeof named === 'string' ? named : prior.tx_hash } : {}), reason: superseded?.reason ?? 'the wallet journal keeps no live signed CREATE for this address' };
    }
    if (applied) return { status: 'applied', txHash: signed.txHash };
    try { await sendSigned(signed, permit, input, undefined, marked); }
    catch (error) {
      if (error?.code === 'wallet_not_authorized') throw error;
      return { status: 'pending', txHash: signed.txHash, reason: `the same signed CREATE was not broadcast again: ${reason(error)}` };
    }
    return { status: 'rebroadcast', txHash: signed.txHash, ...(unread ? { reason: unread } : {}) };
  }

  // The marker of a delegated CREATE kept at `logicalAddress`, or null; unreadable bytes are refused as a storage failure.
  const readMarker = (logicalAddress) => {
    const row = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(PAYMENT_CREATE_KEY + logicalAddress);
    if (row === undefined) return null;
    try { const { jobId, hash, disposition } = JSON.parse(row.value); if (markerText(jobId, hash, disposition) === row.value) return { jobId, hash, disposition }; } catch { /* refused below */ }
    throw Object.assign(new Error('the payment CREATE marker of this address cannot be read'), { code: 'wallet_journal_unreadable' });
  };
  // Moves a marker on by compare-and-swap of its exact stored value.
  const moveMarker = (logicalAddress, from, disposition) => {
    if (db.prepare('UPDATE journal_meta SET value = ? WHERE key = ? AND value = ?').run(markerText(from.jobId, from.hash, disposition),
      PAYMENT_CREATE_KEY + logicalAddress, markerText(from.jobId, from.hash, from.disposition)).changes !== 1) throw Object.assign(new Error('the payment CREATE marker changed while it was sent'), { code: 'wallet_journal_conflict' });
  };
  const scopeFor = (logicalAddress, hash) => Object.freeze({ operationId: journalId, lane: logicalAddress, hash });
  // A delegated CREATE's send records: `sending` (its failed write keeps the broadcast from being invoked), and `withheld`, whose
  // failed write leaves the marker as it was, which still reads as never invoked.
  const markedSend = (logicalAddress, marker) => (marker === null ? null : {
    sending: () => moveMarker(logicalAddress, marker, 'sending'),
    withheld: () => { try { moveMarker(logicalAddress, marker, 'withheld'); } catch { /* left as it was */ } },
  });
  // Under the writer lock, what a call with resume scope `scope` may do with the live kept CREATE: send it (with the marker its send
  // records), or read it back only (`readback`). A scope that does not name this resumable CREATE is refused session_scope_refused; a
  // resumable CREATE without one is refused explicit_resume_required. An applied one completes its marker.
  function sendDecision(input, { live, applied }, scope) {
    const marker = readMarker(input.logicalAddress), own = marker?.hash === live.txHash ? marker : null;
    if (own !== null && own.jobId !== input.jobId) throw paymentScopeRefused();
    const resumable = own !== null && RESUMABLE.has(own.disposition);
    if (scope !== null && !(resumable && sameScope(scope, scopeFor(input.logicalAddress, live.txHash)))) throw paymentScopeRefused();
    if (applied) { if (own !== null && own.disposition !== 'applied') moveMarker(input.logicalAddress, own, 'applied'); return { marker: null }; }
    if (own?.disposition === 'sending') return { readback: true };
    if (resumable && scope === null) throw resumeRequired(live.txHash);
    return { marker: own };
  }

  // The only wallet operation of a non-evidence (Deliverable) journal. The
  // caller names this journal (else wallet_journal_changed) and authorize()
  // must answer true, synchronously, under the lease and right before
  // signCreate and each broadcast, with no await in between (else
  // wallet_not_authorized; a kept row stays). `paymentCreateAdmission`
  // ('direct' or 'delegated') must be the seller's private admission of the
  // call running now for input.jobId (seller-payment-resume.mjs), checked at
  // entry, under the lock and before each signature and broadcast (else
  // session_scope_refused). A delegated CREATE is kept with its `prepared`
  // marker; a kept CREATE that never reached a broadcast is sent only under the
  // call's matching resume scope (else explicit_resume_required), one whose
  // broadcast may have been invoked is read back only, and a resume scope never
  // signs anew. `resume` never signs and answers as reconcileCreate (`pending`
  // for a read-back-only CREATE); otherwise it answers { status: 'submitted' |
  // 'applied', txHash }, or throws payment_create_unresolved for a read-back-only one.
  async function guardedCreate({ expectedJournalId, authorize, paymentCreateAdmission: mode, ...input }, { resume }) {
    assertKitOperationAdmitted('guardedCreate');
    if (typeof authorize !== 'function') throw new TypeError('a guarded wallet journal call needs its authorization callback');
    assertOwner(expectedJournalId);
    assertMarkerBound(mode, input.jobId);
    admittedScope(mode, input.jobId);
    const permit = () => { admittedScope(mode, input.jobId); permitted(authorize); };
    const kept = await keptWithApproval(input, permit, async (observed, ahead) => {
      permit();
      const scope = admittedScope(mode, input.jobId), found = await liveFor(input, observed);
      if (found.live) return { ...found, send: sendDecision(input, found, scope) };
      if (resume) return found;
      if (scope !== null) throw paymentScopeRefused();
      const { applied: _applied, ...live } = await prepareAnchor(input, observed, permit, ahead);
      if (mode !== 'delegated') return { live, send: { marker: null } };
      const marker = { jobId: input.jobId, hash: live.txHash, disposition: 'prepared' };
      db.prepare('INSERT OR REPLACE INTO journal_meta VALUES (?, ?)').run(PAYMENT_CREATE_KEY + input.logicalAddress, markerText(marker.jobId, marker.hash, marker.disposition));
      return { live, send: { marker } };
    });
    const marked = markedSend(input.logicalAddress, kept.send?.marker ?? null);
    if (kept.send?.readback && resume) return { status: 'pending', txHash: kept.live.txHash, reason: unresolvedSend(kept.live.txHash).message };
    if (kept.send?.readback) throw unresolvedSend(kept.live.txHash);
    if (resume) return answerFor(input, undefined, kept, permit, marked);
    if (!kept.applied) await sendSigned(kept.live, permit, input, undefined, marked);
    return { status: kept.applied ? 'applied' : 'submitted', txHash: kept.live.txHash };
  }

  // Read only: the resume scope `{ operationId, lane, hash }` of the live delegated CREATE at `logicalAddress` that never reached a
  // broadcast, or null. Refuses session_scope_refused for another journal or another job's marker.
  async function readWithheldCreateScope({ logicalAddress, jobId, expectedJournalId }) {
    if (expectedJournalId !== journalId) throw paymentScopeRefused();
    const marker = readMarker(logicalAddress);
    if (marker !== null && marker.jobId !== jobId) throw paymentScopeRefused();
    const live = db.prepare(`SELECT tx_hash FROM ${table} WHERE logical_address = ? AND superseded_at IS NULL`).get(logicalAddress);
    return marker !== null && live?.tx_hash === marker.hash && RESUMABLE.has(marker.disposition) ? scopeFor(logicalAddress, marker.hash) : null;
  }
  // Resolves when `scope` is exactly that resume scope; refuses session_scope_refused otherwise.
  async function requireWithheldCreateScope({ scope, ...where }) {
    if (!sameScope(await readWithheldCreateScope(where), scope ?? null)) throw paymentScopeRefused();
  }

  // Read only: the live kept CREATE's public signed projection, as signCreate gave it.
  async function readSignedProjection(input) {
    if (!object(input) || typeof input.logicalAddress !== 'string') throw new TypeError('the wallet journal is asked about no journal address');
    const live = db.prepare(`SELECT signed_transaction FROM ${table} WHERE logical_address = ? AND superseded_at IS NULL`).get(input.logicalAddress);
    return live ? JSON.parse(live.signed_transaction) : null;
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
  // any kept CREATE): applied, or its nonce overtaken with a complete absence observation. The mark and the supersession
  // commit together, so a crash leaves it held or cleared. Returns { status: 'applied' | 'superseded', txHash }, the
  // same answer on a repeat. Throws TypeError for a request without a logicalAddress and a txHash, held_write_unknown,
  // held_write_not_held, and held_write_still_live (nothing changed) when the chain does not prove either.
  async function clearHeldWrite(request) {
    if (!object(request) || typeof request.logicalAddress !== 'string' || typeof request.txHash !== 'string' || !TX_HASH.test(request.txHash)) {
      throw new TypeError('clearHeldWrite needs the logicalAddress and the txHash of the held write');
    }
    const { logicalAddress, txHash } = request, before = heldRowToClear(request);
    if (before.outcome !== undefined) return { status: before.outcome, txHash };
    const checked = await fate({ txHash, signedTransaction: before.row.signed_transaction, nonce: Number(before.row.nonce) });
    if (checked.alive && !checked.applied) throw Object.assign(new Error(`the held signed CREATE ${txHash} is not proven applied or unable to execute${checked.reason ? `: ${checked.reason}` : ''}; it stays held`), { code: 'held_write_still_live' });
    const outcome = checked.applied ? 'applied' : 'superseded';
    return locked(() => {
      const { outcome: recorded } = heldRowToClear(request);
      if (recorded !== undefined) return { status: recorded, txHash };
      if (outcome === 'superseded') {
        const swap = db.prepare(`UPDATE ${table} SET superseded_at = ? WHERE logical_address = ? AND tx_hash = ? AND superseded_at IS NULL`).run(now(), logicalAddress, txHash);
        if (swap.changes !== 1) throw Object.assign(new Error('the wallet journal row changed while it was checked'), { code: 'wallet_journal_conflict' });
      }
      db.prepare('INSERT INTO journal_meta VALUES (?, ?)').run(`${CLEARED_KEY}${txHash}`, outcome);
      return { status: outcome, txHash };
    });
  }

  const operations = table === EVIDENCE_TABLE ? { anchor: anchorCreate, reconcile: reconcileCreate, ensureEvidence } : { guardedCreate, readWithheldCreateScope, requireWithheldCreateScope };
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
