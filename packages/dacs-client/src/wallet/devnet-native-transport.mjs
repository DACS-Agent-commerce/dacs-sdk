import { domainReaders, journalDomains, noteDomain } from './journal-identity.mjs';
import { failedPaymentHeld, isTwoSidedPayment, paymentLaneHeld, paymentLaneReopenable, paymentStoreBound, paymentStoreRequiredForReopen, twoSidedPayment, sharePaymentLane } from './payment-proof-lane.mjs';
import { clearPaymentTime, paymentTimeLeft, retainedPayment, standaloneClock, timedPayment } from './payment-time.mjs';
import { registerPaymentLane } from './payment-proof-lane.mjs';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
const authorizations = new WeakMap();
const agreementKey = (writer, jobId, hash) => JSON.stringify([writer, jobId, hash]);

/** Register for the retained Agreement CREATE of this purchase. Returns a synchronous unsubscribe function. */
export function onCreateAuthorized(source, { writer, artifact, agreementHash }, notify) {
  const waiting = authorizations.get(source);
  const key = agreementKey(writer, artifact.jobId, agreementHash);
  waiting.set(key, notify);
  return () => { if (waiting.get(key) === notify) waiting.delete(key); };
}

function notifyAgreement(source, tx) {
  const waiting = authorizations.get(source);
  if (!waiting?.size) return;
  const { from, data } = tx.content, op = data?.[1];
  if (op?.metadata?.artifactKind !== 'Agreement') return;
  const key = agreementKey(`did:demos:agent:${from.replace(/^0x/,'')}`, op.data.jobId, op.metadata.contentHash);
  const notify = waiting.get(key);
  if (!notify) return;
  waiting.delete(key);
  const copy = clone(tx);
  void Promise.resolve().then(() => notify(copy)).catch(() => {});
}

export const transferClaimsKey = ({ network, chainIdentity }, address) => `devnet/transfer-claims/${JSON.stringify([network,chainIdentity,address])}`;
// Explicit source capability, DEFAULT ABSENT. No environment/model option,
// default chain pin, signer, key custody or review approval exists here.
// The caller supplies independently trusted pins, the actual transport owner
// and an existing durable public journal. Tests may supply labelled TEST
// authority; that is not provided live authority or independent validation.
import { emptyOrNull, rigReadReply } from '../util/node-read-envelope.mjs';
import { activeRig, committedRigInclusion, matchesRigDomain, rememberNetwork, selectedRig, trackNetworkWrite, validInclusionHeight } from '../util/network-selection.mjs';
import { FEE_MEMBERS, SDK_GAS_OS, signedFeeOs, signedFeesOs } from './signed-write-fees.mjs';
import { deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { isNativeDeliveryEvidence } from '../dacs/delivery-evidence.mjs';
import { classifyStorageWriteSubmission, storageWriteAbsent, storageWriteAccountNonce, storageWriteConfirmationMatches, storageWriteIdentityMatches, rpcEnvelope, STORAGE_WRITE_SUBMISSION_PROFILE } from '../devnet-demo/storage-write-recovery.mjs';
import { hasOnlyDataMembers } from '../util/ids.mjs';
import { broadcastTaken, confirmationTransaction, hasKeys, storageConfirmationShapeMatches, nativePayloadDigest } from './payload-helpers.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { paymentJournalCall, paymentJournalLock, paymentJournalReader } from '../dacs/payment-close-journal.mjs';
import { matchesNativePayment } from '../dacs/unpaid-closing.mjs';
import { isPurchaseStoreFailure } from '../dacs/purchase-store-failure.mjs';
import { isHostStopRefusal } from '../host-stop.mjs';
import { createDemosNetworkBinder, rigGenesisProjection } from '../dacs/network-binding.mjs';
import { chainIdentityRead } from './chain-identity-read.mjs';
import { fetchBoundedJson, observeWithDeadline, isStorageProgramReply, settleOnAbort, responseBytesOf } from '../util/http.mjs';
import { withSourceReadLock } from './read-queue.mjs';
import { createRequestChainChecks } from './request-chain-check.mjs';
import { verifyDemosSignature } from '../signatures.mjs';
import { readTransactionSignaturePrefix } from '../dacs/transaction-signature-domain.mjs';
import { SAFETY_MARGIN_BLOCKS, canReclose, closingForks, closingVersion, isDemosDroppedThrough, readOwnerPrograms, sellerWriteDroppedThrough } from '@kynesyslabs/dacs/substrate';
import { executionWindow, failureUsesNumber, lastRunBlock, namesReferenceBlockRule, neverAppliesAgain, referenceBlockWindow } from './reference-block-window.mjs';
import { canonicalChainIdentity, createEffectHistory, isNativeWalletLaneKey, matchesPaymentPair, nativeWalletLaneKey, operationMetadata } from './effect-history.mjs';
import { createRecoveryHistoryReady } from './effect-boundary.mjs';
import { assertCurrentAuthorization, currentPassContext, insideEffectPass, insideTalkedWork, notifyConnectionReleased, runInPassContext } from './pass-context.mjs';
import { classifyDispatchHistory, keepsUnsentNumber, validClosing, interruptedClose, closedEnd, isSignedHeldSendHistory, nothingSent, provenEnd, stoppedAtItsRows, interruptedWithholdHistory, withheldBroadcast, withheldRow, completePaymentPasses, highestConfirmation, highestConfirmedForHash, referenceBlockOf, unansweredConfirmation, unansweredClose } from './native-dispatch-history.mjs';
import { wasNotSent, requirePaymentPair, saveBroadcastRows } from './not-sent-refusal.mjs';
import { signerReservationKey } from './signer-reservation.mjs';
import { FATE_UNPROVEN, includedInBlock, noteHeld, proveNeverExecuted, writeAtAddress } from './storage-write-fate.mjs';
import { storageFailureAnswer } from './storage-failure-answer.mjs';
import { unprovenCreate } from './create-end.mjs';
import { confirmedFailure, endedAtNumber } from './failed-payment.mjs';
import { cancelledAtNumber } from './cancelled-at-number.mjs';
import { failedAgreementReads, readFailedAgreement, releaseFailedAgreement } from './failed-agreement-create.mjs';
import { retiringAgreement } from './signed-create-retirement.mjs';
import { MISSING_CLOSING_BUILD, withOpenCreate } from './key-calls.mjs';
import { LISTING_SIGNED_HELD } from './withheld-reopen-grants.mjs';
import { authorityLabel } from '../dacs/tp1-authority-token.mjs';
import { createDemosChainReader, nonceFromNode, nodeProjectedNonce, onlyWriteAtNonce } from '../dacs/chain.mjs';
import { decodeDemosCommittedInclusion, decodeDemosUnknownTransactionStatus, demosTransactionContentMatches, payDemConfirmedTotalDebitOs, withSignedReferenceBlock, withoutDemosFailureText } from '@kynesyslabs/dacs';
import { observedTransaction, withDisposition, withTransaction } from '../dacs/transfer-record.mjs';
import { observePayDemTransferCore } from '@kynesyslabs/dacs/seller';
import { readNativeSendAmount } from '@kynesyslabs/dacs/seller/pay-dem-observer';
import { canonicalize, contentHash, isCompositeVerificationRecord, isFinalityCommitmentRecord, isListing, isSettlementEvidence, logicalToStorageProgramName, paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';

export const DEVNET_NATIVE_RPC_PATH = '/portal/api/devnet-native-wallet-rpc';
export const DEVNET_NATIVE_BINDING_PATH = '/portal/api/devnet-native-wallet-binding';
export const DEVNET_NATIVE_PROFILE = 'devnet-native';
// Separate from the protected binder fallback policy: this exact token records
// the run-reviewed Node2 RPC representation which the transport may unwrap.
export const DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE = 'node2-result-400-error-require-reply-false-block-number-not-provided/v1';
export const DEVNET_NODE2_BLOCK_LAYOUT = 'node2-number-id-plus-one-empty-extra/v1';
// Reviewed hash of TP-1 block two. Its predecessor is the recorded block one;
// this pin is never learned from a live read.
export const TP1_REVIEWED_BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
const NODE2_CONTENT_FIELDS = ['ordered_transactions','encrypted_transactions_hashes','per_address_transactions','web2data','previousHash','timestamp','peerlist','l2ps_partecipating_nodes','l2ps_banned_nodes','native_tables_hashes'];
function reviewedNode2Block(answer) {
  const block = answer?.response, content = block?.content;
  return rpcEnvelope(answer,200,'') && storageWriteIdentityMatches(block)
    && content !== null && typeof content === 'object' && !Array.isArray(content)
    && Object.keys(content).length === NODE2_CONTENT_FIELDS.length && NODE2_CONTENT_FIELDS.every(key=>Object.hasOwn(content,key)) ? block : null;
}
const capabilities = new WeakSet();
const agreementCapabilities = new WeakSet();
const settlementCapabilities = new WeakSet();
const deliveryCapabilities = new WeakSet();
const demoCapabilities = new WeakSet();
export const DEVNET_AGREEMENT_PROFILE = 'devnet-agreement';
export const DEVNET_AGREEMENT_KIND = 'devnet-agreement-storage-create';
export const DEVNET_SETTLEMENT_KIND = 'devnet-settlement-evidence-storage-create';
export const DEVNET_SETTLEMENT_POLICY = 'dacs-native-settlement-publication/v1';
export const DEVNET_DELIVERY_KIND = 'devnet-deliverable-storage-create';
export const DEVNET_DELIVERY_POLICY = 'dacs-native-delivery-publication/v1';
export const DEVNET_DEMO_ARTIFACT_KIND = 'devnet-demo-artifact-storage-create';
export const DEVNET_DEMO_ARTIFACT_POLICY = 'dacs-devnet-demo-artifacts/v1';
export const DEVNET_DEMO_ARTIFACT_TYPES = Object.freeze(['CompositeVerificationRecord', 'Deliverable', 'FinalityCommitmentRecord', 'Listing']);
export const DEVNET_AGREEMENT_SOURCE = 'devnet-agreement-transport/v1';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const ADDRESS = /^0x[0-9a-f]{64}$/;
const HASH = /^[0-9a-f]{64}$/;
const ENDED_LEASE_LIMIT = 256;
// The stages in which a lost artifact CREATE may be sent again, and the first and the longest gap between two tries. A gap only
// spaces the sends: a passed one never proves that a write is dead.
const RESENDABLE_STAGES = new Set(['broadcast-started', 'broadcast-answered', 'broadcast-accepted']);
const RESEND_GAP_MS = 10 * 60_000;
const RESEND_GAP_MAX_MS = 24 * 60 * 60_000;
const CONTEXT = ['network', 'endpoint', 'transportAuthority', 'connectionId'];
const sameContext = (a,b) => CONTEXT.every((k) => a?.[k] === b?.[k]);
// RPC auth headers are fresh and single-use. Wallets stamp them with their own
// clock in ms and sign a new set for every request (the embedded wallet for
// bind and signature, the SDK for confirmTx and broadcastTx), so a set more
// than AUTH_WINDOW_MS from now() either way, or one already used, is refused.
// The window covers the SDK's own same-header transport retries (at most four,
// backoff capped at 8 s) and up to a minute and a half of wallet clock skew.
// Used sets are remembered per identity until they are stale. Past
// AUTH_PER_IDENTITY an identity forgets its own oldest, and nothing it stamped
// at or before that is accepted again; no other identity is affected. All
// identities share AUTH_MEMORY entries; when that is full, the identity holding
// the most forgets its oldest, and if none holds more than one, a new set is
// refused (wallet_auth_busy) until entries go stale. The operator's own wallets
// (reserveRpcAuth) keep their memory outside that shared pool.
const AUTH_WINDOW_MS = 120000, AUTH_PER_IDENTITY = 256, AUTH_MEMORY = 4096, AUTH_RESERVED = 4;
// Refused transfers kept per payer lane (refusedKey).
const REFUSALS_KEPT = 64;
// One passive observation's deadline (observePassiveTransfer): its lock wait,
// connection fence, binding reads and status, body and block reads.
const PASSIVE_TRANSFER_TIMEOUT_MS = 10_000;
// The largest reply any source read admits, identity blocks included. A caller's
// `maxBytes` (readRpc) can only lower it. The binder accepts a read up to a minute old.
const SOURCE_READ_MAX_BYTES = 4 * 1024 * 1024;
const IDENTITY_MAX_AGE_MS = 60000;
// A status counts as included once its block's result is recorded (or when the node does not report that field).
const verifiedInclusion = (status) => {
  const inclusion = decodeDemosCommittedInclusion(status);
  return inclusion?.state === 'committed' && (!activeRig() || committedRigInclusion(status, inclusion.blockNumber));
};
const isFailedStatus = (status) => status !== null && typeof status === 'object' && !Array.isArray(status)
  && Object.hasOwn(status, 'state') && status.state === 'failed';
// A failure in a named block needs the same commitment as an inclusion.
const failedInBlock = (status) => isFailedStatus(status) && verifiedInclusion({ ...withoutDemosFailureText(status), state: 'included' });
// A storage write can also be checked against its body and block on a bare failed status.
const verifiedFailure = (status) => isFailedStatus(status) && (Object.keys(status).length === 1 || failedInBlock(status));
function checkedRead(body, answer) {
  if (!activeRig() || body?.method !== 'nodeCall') return answer;
  const message = body.params?.[0]?.message;
  rigReadReply(message, answer);
  if (message === 'getNetworkInfo' && answer?.result === 200 && !matchesRigDomain(answer.response)) {
    fail('identity_mismatch', 'rig signature domain changed');
  }
  return answer;
}
// The node calls a source read may make: preparation and inclusion reads, and the storage-proof and finalized-head reads of the
// pinned node contract (`getStorageProof` with `{ storageAddresses }`, `getFinalizedHead` with no data).
const SOURCE_READ_MESSAGES = Object.freeze(['getBlockByNumber', 'getTxByHash', 'getTransactionStatus', 'getAddressNonce', 'getAddressInfo', 'getTransactionHistory',
  'searchStoragePrograms', 'getLastBlockNumber', 'getNetworkInfo', 'getNetworkParameters', 'getStorageProof', 'getFinalizedHead']);
// The one read that asks more than once: all storage programs of one wallet (ownPrograms), at most this many pages of this many entries.
const OWN_PROGRAMS_MESSAGE = 'getStorageProgramsByOwner';
const PROGRAM_ADDRESS = /^stor-[0-9a-f]{40}$/;
// What a transaction signature covers once the node's signatureDomain fork is active: this prefix, the node's chain id and the hash.
const SIGNATURE_DOMAIN_PREFIX = 'demos-tx:v1:';
// An answer that the fork is not active is reused for this long; an active fork never goes back.
const INACTIVE_SIGNATURE_DOMAIN_REUSE_MS = 60000;
// A refused header set is the wallet's to fix, usually its clock. Relays answer
// these codes with 409 (never a status the SDK resends) and this message only.
const AUTH_REFUSALS = Object.freeze({
  wallet_auth_stale:'the wallet\'s RPC auth timestamp is more than 2 minutes from the operator\'s clock, or older than headers this wallet already used; check this device\'s clock and try again. Nothing was read, signed or sent.',
  wallet_auth_replayed:'these RPC auth headers were already used; the wallet signs new ones for every request. Nothing was read, signed or sent.',
  wallet_auth_busy:'the operator is remembering too many recent wallet requests; try again in a few minutes. Nothing was read, signed or sent.',
});
export const rpcAuthRefusal = (error) => Object.hasOwn(AUTH_REFUSALS,error?.code ?? '')
  ? [409,{ error:error.code,message:AUTH_REFUSALS[error.code],result:409,response:AUTH_REFUSALS[error.code],require_reply:false,extra:null }] : null;
// A transfer with a cancelled payment's terms is refused before the node sees
// it (the signature lease, confirmTx, the wallet's pre-broadcast request or the
// broadcast claim), and so are a transfer other than the one its lease named
// and one whose settlement terms the source cannot read (confirmTx); the
// broadcast of a confirmation whose node fee view is not the signed fees is
// refused before it is sent. Each such attempt was not sent, so relays say so
// with 409, never the 500 that reads as an unknown outcome. The cancelled
// payment may be another purchase's with the same terms, so the refusal names
// the terms, not the purchase.
const PAYMENT_CANCELLED = 'this transfer has the terms of a cancelled payment; the operator\'s source refuses it, so this attempt was not sent (an earlier attempt may have been; readback shows it)';
const TRANSFER_REFUSALS = Object.freeze({
  pay_time_over: "The time to sign this payment is over or cannot be verified. This request signed and sent nothing. Check the purchase status and cancel only if it shows no payment.",
  payment_cancelled: PAYMENT_CANCELLED,
  transfer_mismatch: 'this transaction is not the transfer its signature lease named; the operator\'s source refuses it, so this attempt was not sent',
  transfer_unreadable: 'the operator\'s source cannot read one payer, payee and amount in this transfer, paid by its signer; it refuses it, so this attempt was not sent',
  fee_view_mismatch: 'the node confirmed this transaction with fees other than the fees it was signed with; the operator\'s source refuses it, so this attempt was not sent',
});
export const transferRefusal = (error) => Object.hasOwn(TRANSFER_REFUSALS,error?.code ?? '')
  ? [409,{ error:error.code,message:TRANSFER_REFUSALS[error.code],result:409,response:TRANSFER_REFUSALS[error.code],require_reply:false,extra:null }] : null;
const clone = (v) => structuredClone(v);
const isTestLabel = (value) => typeof value === 'string' && value.startsWith('TEST-');
const isTestRunLabel = (value) => typeof value === 'string' && /^TEST-RUN-[A-Za-z0-9._-]{8,80}$/.test(value);
// A publication policy as the transport declares it: a frozen copy whose authority is its label. A token counts only for `binding`.
const declaredPolicy = (policy, binding, isFixtureLabel, requirement) => Object.freeze(clone({ ...policy, authority: authorityLabel(policy.authority, binding, isFixtureLabel, requirement) }));
// What the transport calls on the effect boundary (the required `boundary` option of the transport constructors).
export const BOUNDARY_METHODS = ['holdFence', 'withOperation', 'signPass', 'dispatchPass', 'signAuthentication'];
// The lease's expiry timer fires this long after the lease expires, so a timer that fires early still finds it expired.
const LEASE_EXPIRY_MARGIN_MS = 1;
// The native-only server bind keeps its shorter queue. Wallet and Agreement
// calls have one deadline across settlement and connection acquisition.
const CONNECTION_WAIT_MS = 10_000;
const SERVER_BIND_MS = 5000;
const BIND_LOOK_MS = 250;
// The only own keys of a wallet nonce lane's scope.
const NONCE_LANE_SCOPE_KEYS = ['owner', 'network', 'chainIdentity'];
// How many of its own records (isSignedHeldSendHistory) the first send of a signed-held Listing CREATE has written when each
// guard reads its history: none at the start and the takeover, `p2 confirm-started` before the node confirmation,
// `p2 confirm-acknowledged` before the broadcast, and `p3 dispatch-started` at the transmission.
const HELD_SEND_RECORDS = Object.freeze({ start: 0, confirm: 2, broadcast: 3, transmit: 5 });
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const ONLY_ORIGINAL_SENDS = 'only the original signed native DEM send or explicitly admitted immutable CREATE is relayed';
const envelope = (response, result = 200) => ({ result, response, require_reply: false, extra: null });
// A node's reply without any top-level `writeProof`. Only this transport may add
// one, after it has read the inclusion itself; a reply of any other shape is
// returned unchanged.
const withoutNodeWriteProof = (answer) => {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer) || !Object.hasOwn(answer, 'writeProof')) return answer;
  const withoutProof = { ...answer };
  delete withoutProof.writeProof;
  return withoutProof;
};

export const isDevnetNativeTransport = (v) => Boolean(v && capabilities.has(v));
export const isDevnetAgreementTransport = (v) => Boolean(v && (agreementCapabilities.has(v) || settlementCapabilities.has(v) || deliveryCapabilities.has(v) || demoCapabilities.has(v)));
export const isDevnetSettlementTransport = (v) => Boolean(v && (settlementCapabilities.has(v) || deliveryCapabilities.has(v) || demoCapabilities.has(v)));
export const isDevnetDeliveryTransport = (v) => Boolean(v && (deliveryCapabilities.has(v) || demoCapabilities.has(v)));
export const isDevnetDemoTransport = (v) => Boolean(v && demoCapabilities.has(v));

/** Registers `facade` in the capability set that holds `inner`, so the is* checks accept it; throws TypeError unless `inner` is registered. Not in the package `exports` map. */
export function registerHeldTransportFacade(facade, inner) {
  const set = [capabilities, agreementCapabilities, settlementCapabilities, deliveryCapabilities, demoCapabilities].find(candidate => candidate.has(inner));
  if (!set) throw new TypeError('a registered inner transport is required');
  sharePaymentLane(facade, inner);
  if (authorizations.has(inner)) authorizations.set(facade, authorizations.get(inner));
  if (domainReaders.has(inner)) domainReaders.set(facade, domainReaders.get(inner));
  set.add(facade);
}

const pinnedFrom = (expected) => Object.freeze({ ...expected, chainIdentity:canonicalChainIdentity(expected.chainIdentity) });

// The declaration a transport signs into its terms and the profile it publishes. Both are built here, so a transport and a
// caller that only has the pins state byte-for-byte the same binding. `publications` holds the declared publication policies, if any.
const transportDeclaration = (pinned, publications) => Object.freeze({ source:DEVNET_AGREEMENT_SOURCE,bindingVersion:'dacs-demos-network-binding/v1',bindingId:sha(JSON.stringify(['dacs-demos-network-binding/v1',...['network','chainIdentity','pinVersion','endpoint','transportAuthority'].map(k=>pinned?.[k])])),...pinned,...publications });
function transportProfile({ pinned, publicOrigin, declaration, publications, agreement, settlement, delivery, demo }) {
  return { profile:agreement?DEVNET_AGREEMENT_PROFILE:DEVNET_NATIVE_PROFILE,network:pinned.network,
    rpcUrl:`${publicOrigin}${DEVNET_NATIVE_RPC_PATH}`,bindingUrl:`${publicOrigin}${DEVNET_NATIVE_BINDING_PATH}`,
    ...(agreement?{transportBinding:declaration,agreementBroker:{enabled:true,kind:'explicit-pinned-source'},...publications}:{}),
    capabilities:{ native:true,identity:false,publication:false,agreementCreate:agreement,settlementEvidenceCreate:settlement,deliverableCreate:delivery,demoArtifactCreate:demo },
    evidenceMode:'explicit-pinned-transport-single-node',authority:pinned.transportAuthority,
    limits:'source capability only; no default live authority, independent review, native purchase commitment or finality' };
}

/** Returns the public profile of a plain Agreement transport (no publication policy) pinned to `expected`, as that transport's own `profile(publicOrigin)` gives it. Pure: it opens nothing. */
export function agreementProfileFor(expected, publicOrigin) {
  const pinned = pinnedFrom(expected);
  return transportProfile({ pinned, publicOrigin, declaration:transportDeclaration(pinned, {}), publications:{}, agreement:true, settlement:false, delivery:false, demo:false });
}

/** nativeWalletLaneKey(pins, address) returns the journal key of the native write lane every native write of `address` takes (effect-history.mjs). */
export { nativeWalletLaneKey };

/** decodeSignedTransaction(bytes) returns the transaction a dispatch history `signed` record holds: its base64 bytes as UTF-8 JSON. Throws for bytes that are not. Package-internal. */
export const decodeSignedTransaction = (bytes) => JSON.parse(Buffer.from(bytes, 'base64').toString('utf8'));

const nativeAddress = (v) => { const m = typeof v === 'string' ? /^(?:0x)?([0-9a-fA-F]{64})$/.exec(v.trim()) : null; return m ? `0x${m[1].toLowerCase()}` : null; };
const decimalOs = (v) => typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v) && BigInt(v) > 0n ? v : null;
const settledAmountOs = (projected, argument) => { const amount = readNativeSendAmount(projected, argument); return amount.status === 'readable' ? amount.amountOs : null; };
/**
 * nativeTransferTerms(content) returns a native send's settlement terms `{ payer, nonce, to, amountOs }`. A payload prepared here
 * names its payer in `from` until `from_ed25519_address` is set. Settlement reads the payer of a transfer on the chain only from
 * `from_ed25519_address` (@kynesyslabs/dacs observePayDemTransferCore, which purchases.mjs settles on) and the other terms as
 * here: the nonce (an integer, or its decimal text as a node projects it), the payee (content.to, which
 * must equal the send's own payee argument) and the amount in OS (the send's amount argument with content.amount, read by
 * readNativeSendAmount as settlement reads them). Addresses are compared as 0x and lowercase hex. A term settlement cannot read
 * is null, which means unknown, never different; null for anything not native. Package-internal.
 */
export const nativeTransferTerms = (content) => {
  if (content?.type !== 'native') return null;
  const args = Array.isArray(content.data) && content.data[0] === 'native' && Array.isArray(content.data[1]?.args) && content.data[1].args.length === 2 ? content.data[1].args : null;
  const nonce = nodeProjectedNonce(content.nonce);
  const to = nativeAddress(content.to);
  return { payer:nativeAddress(content.from_ed25519_address === undefined ? content.from : content.from_ed25519_address),nonce,
    to:to !== null && args && nativeAddress(args[0]) === to ? to : null,amountOs:args ? settledAmountOs(content.amount,args[1]) : null };
};

/** The proof cancelNativeTransfer answers with for a payment that was closed before signing. */
export const CLOSED_BEFORE_SIGNING = 'closed-before-signing';
const CANCELLED_PAYMENTS = 'dacs-chatgpt-plugin/cancelled-native-payments/v2';
const CANCEL_GATES = ['signature', 'pre-broadcast', 'confirmTx', 'broadcast'];
const isText = (v) => typeof v === 'string' && v !== '';
const isIsoTime = (v) => isText(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
// A row of one of the payer's three lists exactly as this source writes it: the transfer's normalized terms and digest, then `rest`.
const isTransferRow = (row, rest) => hasKeys(row, ['nonce', 'to', 'amountOs', 'payloadDigest', ...rest]) && Number.isSafeInteger(row.nonce) && row.nonce >= 0
  && isText(row.to) && nativeAddress(row.to) === row.to && decimalOs(row.amountOs) !== null && isText(row.payloadDigest) && HASH.test(row.payloadDigest);
export const isClaimRow = (row) => isTransferRow(row, ['leaseId', 'expiresAt', ...(Object.hasOwn(row ?? {}, 'confirmTxAt') ? ['confirmTxAt'] : [])])
  && isText(row.leaseId) && isIsoTime(row.expiresAt) && (row.confirmTxAt === undefined || isIsoTime(row.confirmTxAt));
const isRefusalRow = (row) => isTransferRow(row, ['gate', 'refusedAt']) && CANCEL_GATES.includes(row.gate) && isIsoTime(row.refusedAt);
const isCancelledRow = (row) => isTransferRow(row, ['operationId', 'cancelledAt']) && isText(row.operationId) && isIsoTime(row.cancelledAt);
export const retainedTransferClaims = (list) => wholeList(list,'transferClaims','dacs-chatgpt-plugin/native-transfer-claims/v1','claims',isClaimRow);
export const retainedCancellations = (list) => wholeList(list ?? undefined,'cancelledPayments',CANCELLED_PAYMENTS,'transfers',isCancelledRow);
export const cancelledPaymentsKey = (pins, address) => `devnet/cancelled-payments/${JSON.stringify([pins.network,pins.chainIdentity,address])}`;
// All rows of such a list. An absent list is empty; one with another version, shape or row refuses, so no row is ever passed over.
function wholeList(list, name, version, member, isRow) {
  if (list === undefined) return [];
  if (!hasKeys(list, [name, member]) || list[name] !== version || !Array.isArray(list[member]) || !list[member].every(isRow)) fail('journal_error', `the payer's ${member} list is malformed`);
  return list[member];
}

// transportOwner owns the ACTUAL endpoint/connection. acquireConnectionFence()
// returns { context, release() }, holding that connection until release; its
// { address } argument names the wallet the fence is for, if any. The
// consumer retains it across browser-local signature, SDK confirm and one
// broadcast. Copying expected values into getContext is not authority; the
// independently trusted caller must bind these methods to its actual egress.
//
// The required `boundary` option is the client's effect boundary (effect-boundary.mjs),
// built over the same journal and over a fence that acquires the owner's. A missing or
// malformed one is a TypeError. The signature lease holds the boundary's fence from the
// lease to the broadcast, and each confirmation is retained as its own stage in the
// dispatch history (the exact signed bytes, `confirm-started`, then
// `confirm-acknowledged` or `confirm-unknown`) before and after the node sees it. An
// acknowledged confirmation is final for its bytes: the node is not asked to confirm them again, except by the reopen of a
// job's first CREATE.
// While nothing may have sent the bytes, a new lease for them continues their operation and is
// answered from that retained confirmation; after a possible send they are read back only.
// The seller policy, if any, is asked after the acknowledgement is retained; its refusal
// leaves the acknowledgement and nothing is broadcast.
// The broadcast then carries that retained confirmation, byte for byte with its gas, as the
// boundary's dispatch stage: its fees (the amount it sends is not counted; the SDK gas and the signed fees of the confirmed
// transaction) are checked against the fee ceiling first, and a
// refusal leaves `dispatch-withheld`. The journal commits the lane and intent together. A refusal at the last check
// finishes both as `failed` (withheld). A new lease can use these bytes only until readback closes them.
// Closed payments need the chain proof even when the reply is lost. CREATE recovery holds the boundary's fence for the
// artifact's own operation and runs its confirmation and resend as the
// `recovery-confirm` and `recovery-dispatch` stages. Every effectful request is made by
// `transmit`, which finishes all its awaits (the transport context included) first and then
// calls the boundary's final check and `fetchImpl` in one synchronous run; the check includes
// the pass's current-authorization check from the private context in `pass-context.mjs`,
// which also names the job's operation id.
//
// The optional `readReservedWrite({ txHash })` option reads a stored payment-evidence CREATE back from the chain, which ends its hold of the
// signer when the chain proves it executed or never can.
// The optional `reopenGrants` option is `{ consume(capability) }` over the trusted composition's registry of one-use
// capabilities (withheld-reopen-grants.mjs). With it the transport has `reopenWithheldBroadcast({ capability, signRpc })`, the
// one explicit send of a broadcast whose whole dispatch history shows it never reached the node (a withheld pass,
// not an acknowledged, unknown or unpaired one): the lease, the retained confirmation (or a new one; always a new one for a
// capability of class `job-create`) and the broadcast of the retained bytes, under the retained operation's id. Every other
// issued native hash stays readback-only. It also has
// `reopenEligibility({ operationId, lane, hash })`, the read-only classification that reopen reads first.
//
// A demo transport also has `withWalletNonceLock({owner, network, chainIdentity}, work)`, the wallet nonce lane: it runs `work`
// holding the lock row of `nativeWalletLaneKey(pins, owner)` in this journal, the row every native write of that wallet takes,
// a buyer's included. Inside it, this transport's readback, CREATE recovery and broadcast claim for that wallet continue in the
// held lane; a lease that names a transfer, a transfer's confirmation claim and a cancellation still refuse journal-reentrant.
// It is taken before the connection fence, so it is refused inside an effect pass (nonce_lane_order), and a fence holder that
// then needs the lane waits at most the journal's lock timeout. Every Agreement transport also has
// `inspectWalletNonceLane({owner, network, chainIdentity})`, which reads that lane's retained stage under the same lock and the
// same refusals, and takes no work; the held facade does not carry it.
//
// Two options belong to the Agreement constructor alone (every other constructor refuses them), for a relay of a wallet's own
// signed bytes. `networkFeeCeilingOnly` compares the fee ceiling with the sum of the three signed fees at signing, confirmation
// and broadcast, and with zero at the lease holds, never with the amount. `noRepeatUnknownConfirm` refuses `eb_readback_required`
// for bytes whose confirmation may have reached the node unanswered, also after a restart, and serializes confirmations on the
// wallet's lane. Both default to false.
export function createDevnetNativeTransport(options) { return constructTransport(options,false); }
export function createDevnetAgreementTransport(options) { return constructTransport(options,true); }
// Separate opt-in composition. The Agreement-only constructor above remains
// incapable of publishing SettlementEvidence. This TEST/operator capability
// declares one exact SDK pay-dem publication policy in signed terms/metadata.
export function createDevnetSettlementTransport(options) { return constructTransport(options,true,true); }
// Narrowest source profile that additionally admits the already prepared SDK
// storage-program deliverable. Its policy is explicit and absent by default.
export function createDevnetDeliveryTransport(options) { return constructTransport(options,true,true,true); }
export function createDevnetDemoTransport(options) { return constructTransport(options,true,true,true,true); }
// The identity block reader behind every binder: the transport's, in normal and strict recovery
// modes, the observer's and the production authority reader's. Each dependency is a parameter and
// strictEnvelope has no default.
export function sourceBlockReader({ chainIdentity, reviewedReads, fallback, blockZeroErrorEnvelope, blockOneLayout, reviewedBlockTwoHash, strictEnvelope, signal, context, post, now }) {
  if (typeof strictEnvelope !== 'boolean') throw new TypeError('the identity reader requires an explicit strictEnvelope');
  return {
    getContext: context,
    getChainIdentity: chainIdentityRead({ context, post, signal, now }),
    async getBlockByNumber(height, policy) {
      if (policy.cache !== 'no-store' || policy.redirect !== 'error') fail('invalid_policy','fresh bounded identity observation is required');
      signal?.throwIfAborted();
      const c = await context();
      const answer = await post({ method:'nodeCall', params:[{ message:'getBlockByNumber', data:{ blockNumber:height } }] }, {}, { signal });
      // The binder owns the reviewed block-one predecessor policy and accepts
      // only its literal `error` marker. Legacy admissions retain their exact
      // two-field representation. A separately recorded/reviewed envelope
      // token admits only Node2's observed four-field representation; it does
      // not make the two shapes interchangeable. Normalize no other height,
      // status, response shape, transport failure or malformed answer. A
      // non-null fallback reached here has already been synchronously schema-
      // checked and snapshotted by createDemosNetworkBinder above.
      const plain = answer !== null && typeof answer === 'object' && !Array.isArray(answer);
      const legacyTwoField = plain && Object.keys(answer).length === 2 && Object.hasOwn(answer,'result') && Object.hasOwn(answer,'response')
        && answer.result === 400 && answer.response === 'error';
      const observedFourField = rpcEnvelope(answer,400,'Block number not provided') && answer.response === 'error';
      const reviewedShape = blockZeroErrorEnvelope === null ? legacyTwoField
        : blockZeroErrorEnvelope === DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE && observedFourField;
      if (height === 0 && blockZeroErrorEnvelope !== null && (answer === 'error' || answer?.response === 'error') && !reviewedShape) fail('malformed_observation','the reviewed Node2 block-zero error envelope differs');
      const node2LiteralBlockZeroError = height === 0 && fallback !== null && reviewedShape;
      if(strictEnvelope && !rpcEnvelope(answer,200,'') && !(node2LiteralBlockZeroError && observedFourField)) fail('malformed_observation','storage recovery requires an exact identity RPC envelope');
      // String zero is the two-field genesis projection, which the binder validates field by field;
      // every numeric height keeps the full block schema (numeric zero on a rig also accepts that projection).
      if(strictEnvelope && height !== '0' && !node2LiteralBlockZeroError && !storageWriteIdentityMatches(answer.response) && !rigGenesisProjection(height, answer)) fail('malformed_observation','storage recovery requires an exact identity block shape');
      let value = node2LiteralBlockZeroError ? 'error' : answer;
      if (height === 1 && blockOneLayout === DEVNET_NODE2_BLOCK_LAYOUT) {
        const first = reviewedNode2Block(answer);
        const firstIdentity = first?.content?.previousHash;
        if (first?.number !== 1 || first?.id !== 2 || first?.status !== 'confirmed' || !HASH.test(first?.hash ?? '') || !HASH.test(firstIdentity ?? '') || first.hash === firstIdentity
          || (Object.hasOwn(first,'previousHash') && first.previousHash !== firstIdentity)
          || ['chainIdentity','genesisHash'].some((key)=>Object.hasOwn(first,key)&&first[key]!==firstIdentity)) fail('malformed_observation','the reviewed Node2 block-one layout differs');
        signal?.throwIfAborted();
        const secondAnswer = await post({ method:'nodeCall', params:[{ message:'getBlockByNumber', data:{ blockNumber:2 } }] }, {}, { signal });
        if(strictEnvelope && !storageWriteIdentityMatches(secondAnswer?.response)) fail('malformed_observation','storage recovery requires an exact identity block shape');
        const second = reviewedNode2Block(secondAnswer);
        const secondPrevious = second?.content?.previousHash;
        if (second?.number !== 2 || second?.id !== 3 || second?.status !== 'confirmed' || !HASH.test(second?.hash ?? '') || second.hash === first.hash || secondPrevious !== first.hash
          || (Object.hasOwn(second,'previousHash') && second.previousHash !== first.hash)
          || ['chainIdentity','genesisHash'].some((key)=>Object.hasOwn(second,key)&&second[key]!==firstIdentity)) fail('malformed_observation','the reviewed Node2 block-two continuation differs');
        if (second.hash !== reviewedBlockTwoHash) fail('identity_mismatch','the fresh Node2 block-two hash differs from exact admission review');
        if (firstIdentity !== chainIdentity) fail('identity_mismatch','the fresh Node2 block-one predecessor differs from the pinned chain identity');
        const reads = canonicalize([first,second]);
        if (reviewedReads.value !== undefined && reads !== reviewedReads.value) fail('identity_mismatch','the reviewed Node2 blocks changed between identity reads');
        reviewedReads.value = reads;
        const { id:_databaseId, ...binderBlock } = first;
        value = { ...answer, response:binderBlock };
      }
      return { value, context:c, observedAt:now(), fromCache:false, redirected:false };
    },
  };
}
/**
 * Returns the fence-free, read-only identity observer for the SDK-approved `record` over an
 * unopened transport `owner`: `bind({signal})` resolves a fresh network binding and
 * `post(body, headers, {signal})` one bounded node reply (4 MiB before decoding, `timeoutMs`
 * per read). Neither takes a connection fence or a journal lock, and neither signs. Both reject
 * with the reader's or fetch's own error, or the caller's abort reason. Throws TypeError for an
 * owner without currentLocal, getContext and fetchImpl, or a `timeoutMs` that is not a positive integer.
 * The pin names its genesis representation: the literal-error fallback taken from `record`, or, with
 * `stabilisedGenesis` (see `createDemosNetworkBinder`), the stabilised one in its place.
 */
// The block-zero error envelope, block-one layout and reviewed block-two hash options, shared by the transport and the source
// observer: each is admitted only with the literal-error binder fallback (never a stabilised genesis) and with the others.
function assertFallbackLayoutOptions({ fallback, blockZeroErrorEnvelope, blockOneLayout, reviewedBlockTwoHash }) {
  const refuse = (message) => { throw new TypeError(message); };
  if (blockZeroErrorEnvelope !== null && blockZeroErrorEnvelope !== DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE) refuse('the native block-zero error envelope policy is unsupported');
  if (blockZeroErrorEnvelope !== null && fallback === null) refuse('the native block-zero error envelope requires an explicit binder fallback');
  if (blockOneLayout !== null && blockOneLayout !== DEVNET_NODE2_BLOCK_LAYOUT) refuse('the native block-one layout policy is unsupported');
  if (blockOneLayout !== null && (fallback === null || blockZeroErrorEnvelope !== DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE)) refuse('the native block-one layout requires the exact observed block-zero fallback');
  if (reviewedBlockTwoHash !== null && !HASH.test(reviewedBlockTwoHash)) refuse('the reviewed native block-two hash must be canonical');
  if (blockOneLayout === DEVNET_NODE2_BLOCK_LAYOUT && reviewedBlockTwoHash === null) refuse('the native block-one layout requires the exact reviewed block-two hash');
  if (reviewedBlockTwoHash !== null && blockOneLayout !== DEVNET_NODE2_BLOCK_LAYOUT) refuse('the reviewed block-two hash requires the exact native block-one layout');
}
export function createSourceObserver({ record, owner, stabilisedGenesis = null, blockZeroErrorEnvelope = null, blockOneLayout = null, reviewedBlockTwoHash = null, now = () => Date.now(), timeoutMs }) {
  if (typeof owner?.currentLocal !== 'function' || typeof owner.getContext !== 'function' || typeof owner.fetchImpl !== 'function') throw new TypeError('an unopened transport owner is required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('the observer read deadline must be a positive integer of milliseconds');
  const network = rememberNetwork();
  const { endpoint, transportAuthority } = owner.currentLocal();
  const expected = { network:record.network, chainIdentity:canonicalChainIdentity(record.chainIdentity), pinVersion:record.pinVersion, endpoint, transportAuthority };
  const fallback = stabilisedGenesis === null ? { blockZeroUnavailable:'literal-error', documentation:record.provenance.documentation } : null;
  const post = async (body, headers = {}, { signal } = {}) => {
    network.assertSame();
    return checkedRead(body, await fetchBoundedJson(endpoint, { method:'POST', body, headers, fetchImpl:(...args) => owner.fetchImpl(...args),
      timeoutMs, signal, maxBytes:SOURCE_READ_MAX_BYTES, expectedOrigin:new URL(endpoint).origin }));
  };
  const reviewedReads = {};
  const bind = ({ signal } = {}) => {
    network.assertSame();
    return createDemosNetworkBinder({ expected, fallback, stabilisedGenesis, now, timeoutMs, maxAgeMs:IDENTITY_MAX_AGE_MS,
      reader:sourceBlockReader({ chainIdentity:expected.chainIdentity, reviewedReads, fallback, blockZeroErrorEnvelope, blockOneLayout, reviewedBlockTwoHash, strictEnvelope:false, signal, context:async () => owner.getContext(), post, now }) }).bind();
  };
  assertFallbackLayoutOptions({ fallback, blockZeroErrorEnvelope, blockOneLayout, reviewedBlockTwoHash });
  return Object.freeze({ bind, post });
}
// The HTTP deadline may settle before the fetch does. Report the timeout on
// time, but keep the journal lock the seller checks before marking a close.
function sendCommitment(journal, hash, fetchImpl, send) {
  return new Promise((resolve, reject) => {
    journal.withWalletLock(`devnet/commitment-send/${hash}`, async () => {
      let pending;
      try {
        return await send((...args) => {
          pending = Promise.resolve(fetchImpl(...args));
          return pending;
        });
      } catch (error) {
        if (pending) {
          reject(error);
          await pending.catch(() => {});
        }
        throw error;
      }
    }).then(resolve, reject);
  });
}

function constructTransport({ expected, transportOwner, journal, fallback = null, stabilisedGenesis = null, blockZeroErrorEnvelope = null, blockOneLayout = null, reviewedBlockTwoHash = null,
  fetchImpl = globalThis.fetch, now = () => Date.now(), stamps = { next: () => now() }, monotonicNow = () => performance.now(), timeoutMs = 10000, beforeTransmit = null,
  leaseMs = 30000, inclusionWaitMs = 120000, inclusionPollMs = 500, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  settlementPublication = null, deliveryPublication = null, demoArtifactPublication = null, authorityBinding, approveConfirmedWrite = null, boundary, reopenGrants = null, readReservedWrite = null,
  checkBuyerRecord, networkFeeCeilingOnly = false, noRepeatUnknownConfirm = false } = {}, agreement = false, settlement = false, delivery = false, demo = false) {
  const relayOptions = [networkFeeCeilingOnly, noRepeatUnknownConfirm];
  if (relayOptions.some((option) => typeof option !== 'boolean') || (relayOptions.includes(true) && (!agreement || settlement))) throw new TypeError('networkFeeCeilingOnly and noRepeatUnknownConfirm are boolean options of the Agreement transport only');
  if (!BOUNDARY_METHODS.every((name) => typeof boundary?.[name] === 'function')) throw new TypeError(`the effect boundary needs ${BOUNDARY_METHODS.join(', ')}`);
  if (reopenGrants !== null && typeof reopenGrants?.consume !== 'function') throw new TypeError('reopenGrants is null or an object with a consume function');
  if (!transportOwner || typeof transportOwner.getContext !== 'function' || typeof transportOwner.acquireConnectionFence !== 'function') throw new TypeError('actual transport-owner context and connection fencing are required');
  if (!journal || !['get','put','entries','withWalletLock'].every((k) => typeof journal[k] === 'function')) throw new TypeError('an explicit durable public native-transfer journal is required');
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 60000) throw new TypeError('native connection lease must be bounded from1000 to60000ms');
  if (!Number.isSafeInteger(inclusionWaitMs) || inclusionWaitMs < 0 || inclusionWaitMs > 300000 || !Number.isSafeInteger(inclusionPollMs) || inclusionPollMs < 1 || typeof sleep !== 'function') throw new TypeError('the accepted-broadcast inclusion wait must be bounded from0 to300000ms');
  const leases = new Map();
  const byAddress = new Map();
  const inFlight = new Set();
  const network = rememberNetwork(), rigSelection = selectedRig();
  // A write is drained by close() like every other call, and also tracked by the selected network's scope.
  const trackedWrite = (work) => tracked(() => trackNetworkWrite(network, rigSelection, work));
  const stepListeners = new Set(), resendListeners = new Set(), writeProofs = new Map();
  const step = (tx, name, phase, started) => {
    const op=tx?.content?.data?.[1], fields={timestampMs:now(),step:name,phase,hash:tx.hash,writer:tx.content.from,nonce:tx.content.nonce,jobId:op?.data?.jobId ?? op?.metadata?.artifactBinding?.jobId ?? null,artifactKind:op?.metadata?.artifactKind ?? 'native-transfer'};
    if(started!==undefined) fields.durationMs=Math.max(0,monotonicNow()-started);
    for(const listener of stepListeners) { try { listener(fields); } catch { /* telemetry cannot authorize or interrupt a write */ } }
  };
  let closed = false;
  // close() aborts the cancellable reads it drains (observePassiveTransfer).
  const closing = new AbortController();
  // The protected binder validates the exact source-supplied HTTPS pin schema.
  // There is no observed-node pin admission or default fallback here.
  // The chain identity is canonicalised here once; every key, binding and comparison below uses this form.
  const pinned = expected ? pinnedFrom(expected) : expected;
  assertFallbackLayoutOptions({ fallback, blockZeroErrorEnvelope, blockOneLayout, reviewedBlockTwoHash });
  if(agreement && new URL(pinned?.endpoint ?? 'https://held.invalid').pathname !== '/') throw new TypeError('the explicit Agreement source supports the SDK root RPC contract only');
  if (settlement && (!settlementPublication || JSON.stringify(Object.keys(settlementPublication).sort()) !== JSON.stringify(['artifactKind','authority','phase','phaseIndex','policy','railId'])
    || settlementPublication.policy !== DEVNET_SETTLEMENT_POLICY || settlementPublication.artifactKind !== 'SettlementEvidence'
    || settlementPublication.phase !== 'pay-dem' || settlementPublication.railId !== 'demos-native:DEM' || settlementPublication.phaseIndex !== 2)) throw new TypeError('an exact explicit SettlementEvidence publication policy is required');
  if (!settlement && settlementPublication !== null) throw new TypeError('SettlementEvidence policy requires the separate settlement transport constructor');
  const publication = settlement ? declaredPolicy(settlementPublication, authorityBinding, isTestLabel, 'a TEST or token authority is required for the SettlementEvidence publication policy') : null;
  if (delivery && (!deliveryPublication || JSON.stringify(Object.keys(deliveryPublication).sort()) !== JSON.stringify(['artifactKind','authority','phase','phaseIndex','policy'])
    || deliveryPublication.policy !== DEVNET_DELIVERY_POLICY || deliveryPublication.artifactKind !== 'Deliverable'
    || deliveryPublication.phase !== 'deliver-storage-program' || !Number.isSafeInteger(deliveryPublication.phaseIndex) || deliveryPublication.phaseIndex < 0)) throw new TypeError('an exact explicit Deliverable publication policy is required');
  if (!delivery && deliveryPublication !== null) throw new TypeError('Deliverable policy requires the separate delivery transport constructor');
  const deliveryDeclaration = delivery ? declaredPolicy(deliveryPublication, authorityBinding, isTestLabel, 'a TEST or token authority is required for the Deliverable publication policy') : null;
  if (demo && (!demoArtifactPublication || JSON.stringify(Object.keys(demoArtifactPublication).sort()) !== JSON.stringify(['artifactKinds','authority','policy'])
    || demoArtifactPublication.policy !== DEVNET_DEMO_ARTIFACT_POLICY
    || ![DEVNET_DEMO_ARTIFACT_TYPES,[...DEVNET_DEMO_ARTIFACT_TYPES,'SettlementEvidence']].some(kinds=>canonicalize(demoArtifactPublication.artifactKinds)===canonicalize(kinds)))) throw new TypeError('an exact demo artifact publication policy is required');
  if (!demo && demoArtifactPublication !== null) throw new TypeError('demo artifact policy requires the separate demo transport constructor');
  const demoDeclaration = demo ? declaredPolicy(demoArtifactPublication, authorityBinding, isTestRunLabel, 'a run-scoped TEST or token authority is required for the demo artifact publication policy') : null;
  // Keep the binder's established identity unchanged: the separate signed
  // publication declaration narrows what this capability may relay, but does
  // not invent a different observed network.
  const publications = { ...(publication?{settlementPublication:publication}:{}),...(deliveryDeclaration?{deliveryPublication:deliveryDeclaration}:{}),...(demoDeclaration?{demoArtifactPublication:demoDeclaration}:{}) };
  const declaration = agreement ? transportDeclaration(pinned, publications) : null;
  const context = async () => {
    if (closed) fail('transport_closed', 'the native transport is closed');
    const c = await transportOwner.getContext();
    if (c?.network !== pinned?.network || c?.endpoint !== pinned?.endpoint || c?.transportAuthority !== pinned?.transportAuthority) fail('transport_mismatch', 'actual egress differs from the supplied trusted binding');
    return c;
  };
  const post = (body, headers, signal, send = fetchImpl) => fetchBoundedJson(pinned.endpoint, { method:'POST', body, headers, fetchImpl:send,
    timeoutMs, signal, maxBytes:SOURCE_READ_MAX_BYTES, expectedOrigin:new URL(pinned.endpoint).origin });
  // A read: no effect boundary check, nothing it sends changes state.
  const raw = async (body, headers = {}, { signal } = {}) => {
    signal?.throwIfAborted();
    await context();
    const answer = checkedRead(body, await post(body, headers, signal));
    if (activeRig() && body?.params?.[0]?.message === 'getNetworkInfo' && answer?.result === 200) {
      await checkRoute(answer.response, signal);
    }
    return answer;
  };
  // `beforeTransmit(stage)` is the wallet gate's own wait for a held payment. It ends before the last reads and the request's time.
  // All four requests hold the wallet lane through the reply. Under the CREATE lock, both rows are read before final, which runs the
  // boundary's last checks and invokes the request in the same synchronous turn.
  const transmit = async (body, headers, { final, pass, tx, started }) => {
    return withOpenCreate(journal, pinned, tx, async () => {
      await beforeTransmit?.(body.params[0].extra);
      await context();
      const row=await journal.get(lane(tx.content.from)), kept=await journal.get(intent(tx.hash));
      if(kept?.closing!==undefined || (row?.hash===tx.hash && row.closing!==undefined)) fail('outcome_unknown','the signed write is closed');
      if(body.params[0].extra==='broadcastTx' && ![row,kept].every(r=>r?.hash===tx.hash && JSON.stringify(r.signedTransaction)===JSON.stringify(tx))) fail('journal_error','both rows must retain the signed write');
      if(started && ![row,kept].every(r=>JSON.stringify(r)===started)) fail('journal_error','the started payment rows changed before dispatch');
      const send = (request) => final(() => assertCurrentAuthorization(pass), () => post(body, headers, undefined, request));
      if (!demo || tx.content.data?.[1]?.metadata?.artifactKind !== 'FinalityCommitmentRecord') return send();
      return sendCommitment(journal, tx.hash, fetchImpl, send);
    });
  };
  const rawWithoutWriteProof = async (body, headers) => withoutNodeWriteProof(await raw(body, headers));
  const transmitWithoutWriteProof = async (body, headers, send) => withoutNodeWriteProof(await transmit(body, headers, send));
  // The pinned observer reads transaction and block facts concurrently.
  // Serialize their actual connection fences; this creates no write permit.
  // The work runs under the journal lock and the connection fence. An abort rejects the caller
  // at once, even while it still waits for either; the locked work then starts no request, and
  // a request in flight is abandoned at the abort, so both are released then. close() still
  // waits for the locked work, which is the tracked promise.
  const sourceRead = (signal, work) => {
    const read = () => { signal?.throwIfAborted(); return fenced(async()=>{ signal?.throwIfAborted(); return work(); }); };
    // Recovery mode opens the journal read-only, so it cannot take the lock; the connection fence still orders the reads.
    const lock = (id, run) => withSourceReadLock(journal,id,(key,inside)=>journal.withWalletLock(key,inside),run);
    const locked = tracked(() => paymentJournalLock({ withWalletLock:lock },declaration?.bindingId,read));
    return signal ? settleOnAbort(locked, signal) : locked;
  };
  const requestChecks = createRequestChainChecks({ context, now, monotonicNow });
  const observe = async (path,body,{signal,maxBytes=SOURCE_READ_MAX_BYTES,chainCheck,connectionId,excluded}={}) => {
    network.assertSame();
    if(!Number.isSafeInteger(maxBytes) || maxBytes<1 || maxBytes>SOURCE_READ_MAX_BYTES) fail('invalid_params','a read byte limit is an integer from 1 to 4 MiB');
    const message = body?.params?.[0]?.message;
    const own = path === '/' && body?.method === 'nodeCall' && message === OWN_PROGRAMS_MESSAGE;
    if(path !== '/' && !/^\/storage-program\/stor-[0-9a-f]{40}$/.test(path)) fail('readonly_only','only bounded native storage reads are supported');
    if(body !== undefined && !own && (path !== '/' || body?.method !== 'nodeCall' || (!SOURCE_READ_MESSAGES.includes(message) && !(activeRig() && message === 'getChainIdentity')))) fail('readonly_only','only source-bound preparation/inclusion reads and bounded proof/finality reads are supported');
    const request = own ? chainCheck ?? {} : chainCheck;
    const read = (body, limit) => sourceRead(signal,async()=>{
      const binding = await requestChecks.check(request,()=>makeBinder(false,signal).bind());
      if(own) connectionId ??= binding.connectionId;
      if(connectionId !== undefined && binding.connectionId !== connectionId) fail('connection_changed','the storage lookup connection changed');
      try {
        const answer = checkedRead(body, await fetchBoundedJson(path==='/'?pinned.endpoint:`${new URL(pinned.endpoint).origin}${path}`,{method:body===undefined?'GET':'POST',body,fetchImpl,timeoutMs,signal,maxBytes:limit,expectedOrigin:new URL(pinned.endpoint).origin}));
        // Issued and seller receipt readers use this source directly.
        // Check the actual owner without taking another source lock or fence.
        if (activeRig() && ['getNetworkInfo','getTransactionStatus','getTxByHash','getAddressNonce'].includes(message)) {
          const info = message === 'getNetworkInfo' && answer?.result === 200 ? answer.response : undefined;
          if (await checkRoute(info, signal) !== binding.connectionId) fail('connection_changed','the proof connection changed');
        }
        return answer;
      } catch(error) {
        // Only a reply to the program GET can be settled by listing. Binding and connection faults stay failures.
        if(path !== '/' && isStorageProgramReply(error)) error.storageProgramReply = true;
        throw error;
      } finally {
        if(connectionId !== undefined && (await context()).connectionId !== connectionId) fail('connection_changed','the storage lookup connection changed');
      }
    });
    if(!own) return read(body,maxBytes);
    const { owner, known = [], ...rest } = body.params[0].data ?? {};
    if(!ADDRESS.test(owner ?? '') || Object.keys(rest).length > 0 || !Array.isArray(known) || known.length > 1000
      || !known.every((address) => PROGRAM_ADDRESS.test(address))) fail('invalid_params','the programs of one native address are read, with at most 1000 known ones');
    return tracked(async()=>{
      try {
        let first = true;
        return await readOwnerPrograms(owner,maxBytes,async (data,remaining)=>{
          signal?.throwIfAborted();
          // The durable journal polls every 20 ms. A restart or one-row overlap can also ask at zero.
          if(!first) await new Promise(resolve=>setTimeout(resolve,25));
          first = false;
          signal?.throwIfAborted();
          const answer = await read({ method:'nodeCall', params:[{ message:OWN_PROGRAMS_MESSAGE, data }] },remaining);
          return { answer, bytes:responseBytesOf(answer) };
        },known,excluded);
      } catch(cause) {
        signal?.throwIfAborted();
        throw Object.assign(new Error("the wallet's programs could not be read", { cause }), { code:'indeterminate' });
      }
    });
  };
  const node = async (message, data, options) => {
    const answer = await raw({ method:'nodeCall', params:[{ message, data }] }, {}, options);
    if (answer?.result !== 200) fail('upstream_unavailable', 'the pinned node did not return a usable observation');
    return answer.response;
  };
  // Failure recovery already holds the journal lock and connection fence. Do not reacquire them via observe.
  // The actual owner pins the signed deployment for its lifetime. Recheck under
  // the wallet lock before publishing either half of a closing decision.
  const checkRoute = (info, signal = closing.signal) => activeRig()
    ? transportOwner.checkRoute({ chainIdentity: pinned.chainIdentity, signal }, info)
    : context().then(local => local.connectionId);
  const proofReads = { endpoint: pinned.endpoint, checkRoute };
  const failedOwnerList = connectionId => async (owner, excluded) => {
    const checkConnection = async () => {
      if(!connectionId || (await context()).connectionId !== connectionId) fail('indeterminate','the storage lookup connection changed');
    };
    const result = await readOwnerPrograms(owner,SOURCE_READ_MAX_BYTES,async (data,remaining)=>{
      const body = { method:'nodeCall', params:[{ message:OWN_PROGRAMS_MESSAGE, data }] };
      await checkConnection();
      try {
        const answer = checkedRead(body,await fetchBoundedJson(pinned.endpoint,{ method:'POST', body, fetchImpl,
          timeoutMs, maxBytes:remaining, expectedOrigin:new URL(pinned.endpoint).origin }));
        return { answer, bytes:responseBytesOf(answer) };
      } finally { await checkConnection(); }
    },[],excluded);
    return result.response;
  };
  const buyerPayment = row => row.signedTransaction?.content?.type === 'native' && row.signedTransaction.hash === row.hash
    && row.signedTransaction.content.data?.[1]?.nativeOperation === 'send' && (RESENDABLE_STAGES.has(row.stage) || closedEnd(row) !== null);
  const endedPayment = row => buyerPayment(row) && provenEnd(row,row.signedTransaction,pinned,row.signedTransaction.content.nonce) && row.failure.usedByFailure === undefined;
  // A local drop can start closing only after the signed window and a current search for these same bytes.
  async function closingDrop(hash, answer, row, options) {
    const last = lastRunBlock(row.signedTransaction.content.reference_block, row.storageWriteReferenceBlock);
    if (last === null) return false;
    const head = await node('getLastBlockNumber',{},options);
    if (!Number.isSafeInteger(head) || head < last) return false;
    // A saved payment proof already names the closing build. The current hash search must still agree.
    if (!endedPayment(row)) {
      const info = await node('getNetworkInfo',{},options);
      if (!['room-1','room-10'].includes(referenceBlockWindow(info).rule)) return false;
      const build = closingVersion(info);
      if (row.closing?.block && row.closing.build !== build && !canReclose(row.closing.build, build)) return false;
    }
    const body = await raw({ method:'nodeCall', params:[{ message:'getTxByHash', data:{ hash } }] },{},options);
    return sellerWriteDroppedThrough(answer,body,head);
  }
  const readStatus = async (hash, options, closingRow) => {
    const answer = await raw({ method:'nodeCall', params:[{ message:'getTransactionStatus', data:{ hash } }] }, {}, options);
    if (decodeDemosUnknownTransactionStatus(answer) !== null) return { state:'unknown' };
    if (answer?.result !== 200 || answer.response?.state === 'unknown') fail('upstream_unavailable', 'the pinned node did not return a usable observation');
    if (closingRow?.hash === hash && answer.response?.state === 'dropped' &&
        await closingDrop(hash,answer,closingRow,options)) return { state:'unknown' };
    // A drop that also names the transaction as confirmed, or comes in another envelope, is no answer.
    if (answer.response?.state === 'dropped' && !isDemosDroppedThrough(answer,0)) return { state:'unreadable' };
    return answer.response;
  };
  const reviewedReads = {};
  const makeBinder = (strictEnvelope=false, signal, bindTimeoutMs=timeoutMs) => createDemosNetworkBinder({ expected:pinned, fallback, stabilisedGenesis, now, timeoutMs:bindTimeoutMs, maxAgeMs:IDENTITY_MAX_AGE_MS, exclusive:true,
    reader:sourceBlockReader({ chainIdentity:pinned.chainIdentity, reviewedReads, fallback, blockZeroErrorEnvelope, blockOneLayout, reviewedBlockTwoHash, strictEnvelope, signal, context, post:raw, now }) });
  const binder = makeBinder(),storageRecoveryBinder = makeBinder(true);
  const lane = (address) => nativeWalletLaneKey(pinned, address);
  // The wallet's lane for readback, confirmation, CREATE recovery or broadcast: continued when this context already holds it (a caller's nonce lane), else acquired.
  const laneLock = (address, work) => (typeof journal.withOwnedOrAcquiredLane === 'function'
    ? journal.withOwnedOrAcquiredLane(lane(address), work) : journal.withWalletLock(lane(address), work));
  /**
   * Runs `work` holding the native lane of `scope.owner`, exactly `{owner, network, chainIdentity}` on the pinned network and chain, and
   * resolves or rejects as `work` does once the lane is released. Rejects before `work` runs: invalid_params, nonce_lane_unavailable (a
   * journal without owned lanes), nonce_lane_order (inside an effect pass), the journal's own refusals (journal-busy after its lock wait,
   * journal-reentrant, journal-closed, journal-integrity) and transport_closed. A hold lost while `work` runs rejects journal-fenced.
   */
  async function withWalletNonceLock(scope, work) {
    if (typeof work !== 'function') fail('invalid_params','the nonce lane work is a function');
    const owner = nonceLaneOwner(scope);
    if (typeof journal.withOwnedOrAcquiredLane !== 'function') fail('nonce_lane_unavailable','this journal cannot keep the wallet lane through the wallet\'s own writes');
    refuseInsidePass();
    return journal.withWalletLock(lane(owner), () => {
      if (closed) fail('transport_closed','the native transport is closed');
      return work();
    });
  }
  // The owner of a nonce lane scope: exactly {owner, network, chainIdentity}, a native address on the pinned network and chain.
  function nonceLaneOwner(scope) {
    const keys = scope !== null && typeof scope === 'object' ? Reflect.ownKeys(scope) : [];
    if (keys.length !== NONCE_LANE_SCOPE_KEYS.length || !NONCE_LANE_SCOPE_KEYS.every((key) => keys.includes(key))) fail('invalid_params','the nonce lane scope is exactly {owner, network, chainIdentity}');
    const { owner, network, chainIdentity } = scope;
    if (typeof owner !== 'string' || !ADDRESS.test(owner) || network !== pinned.network || canonicalChainIdentity(chainIdentity) !== pinned.chainIdentity) fail('invalid_params','the nonce lane scope names a native address on the pinned network and chain');
    return owner;
  }
  const refuseInsidePass = () => { if (insideEffectPass()) fail('nonce_lane_order','the wallet nonce lane is taken before an effect pass, never inside one'); };
  /**
   * Resolves the stage of the wallet's retained native lane row as a frozen `{stage}` (null for a row without a string stage), or null when there is
   * none, read under the lane's lock with no network read and no record write. Rejects as `withWalletNonceLock` does before its work runs, except that
   * any journal with `withWalletLock` serves it.
   */
  async function inspectWalletNonceLane(scope) {
    const owner = nonceLaneOwner(scope);
    refuseInsidePass();
    return journal.withWalletLock(lane(owner), async () => {
      if (closed) fail('transport_closed','the native transport is closed');
      const retained = await journal.get(lane(owner));
      return retained == null ? null : Object.freeze({ stage: typeof retained.stage === 'string' && !unprovenCreate(retained,pinned) ? retained.stage : null });
    });
  }
  const intent = (hash) => `devnet/native-transfer/${hash}`;
  // A retained lane or intent stamped by another pin version belongs to a retired
  // pin: it is read back only, never reconfirmed, resent or re-keyed.
  const refuseRetiredPin = (retained) => {
    if (retained?.networkBinding && retained.networkBinding.pinVersion !== pinned.pinVersion) fail('pin_version_retired','the retained native transfer was issued under another pin version; it is read back only, never resent');
  };
  // The scope `{ operationId, lane, hash }` of the explicit reopen that is running, set only by reopenWithheldBroadcast. Each
  // entry point reads it once, as it reads the pass context, and hands it to the guards: it is never read inside a lock's callback.
  const reopening = new AsyncLocalStorage();
  const unfinished = row => row && (!['observed','failed'].includes(row.stage) || unprovenCreate(row,pinned));
  const refuseUnfinished = async (retained, message, scope) => {
    if (!unfinished(retained)) return;
    refuseRetiredPin(retained);
    await refuseIssued(retained.hash,message,scope);
  };
  // Only an explicit reopen of this hash with its unsent history can pass an issued guard.
  async function refuseIssued(hash, message, scope, records = HELD_SEND_RECORDS.start) {
    if(scope?.hash !== hash) fail('outcome_unknown',message);
    await requireNeverTransmitted(scope,message,records);
  }
  // The retained signed transaction of `scope`, or `outcome_unknown` with the classification's cause. The send of a signed-held
  // Listing CREATE is checked against its own bound history instead (requireHeldListingUnsent).
  async function requireNeverTransmitted(scope, message, records = HELD_SEND_RECORDS.start) {
    if(scope?.heldPass) return (await requireHeldListingUnsent(scope,records,message)).tx;
    const { status, message:why, cause, tx, missingPayment }=await nativeEligibility(scope,Boolean(scope?.transfer));
    // An earlier cancellation is conclusive even when the wallet rows are gone. It never grants a lease.
    if(missingPayment && !reopening.getStore()) {
      const transfer=await identityOf(missingPayment);
      if(await cancelledTransfer(missingPayment.from,transfer)) await refuseCancelled(missingPayment.from,transfer,'signature');
    }
    if(status !== 'never-transmitted') throw Object.assign(new Error(`${why}; ${message}`,cause === undefined ? undefined : { cause }),{ code:'outcome_unknown',eligibility:status });
    return tx;
  }
  // Read in commit order. A later signature for this publication keeps the earlier bytes on readback.
  async function currentSellerCreate(tx, recovery) {
    if(!sellerArtifactCreate(tx.content)) return true;
    const records=await createEffectHistory({ journal }).readLane({ lane:lane(tx.content.from) });
    if(recovery) {
      // The artifact history used to take the fence must still be the whole operation.
      const { signed, records:before }=recovery;
      const current=records.filter(row => row.artifactHash===signed.artifactHash || row.operationId===signed.operationId);
      if(JSON.stringify(current)!==JSON.stringify(before) || !createRecoveryHistoryReady(current,signed,pinned.pinVersion)) return false;
    }
    let found=false;
    for(const record of records) {
      if(record.state!=='signed') continue;
      let signed;
      try { signed=decodeSignedTransaction(record.bytes); } catch { return false; }
      if(!signed?.content || sha(JSON.stringify(signed))!==record.artifactHash) return false;
      if(signed.hash===tx.hash) found=true;
      else if(found && signed.content.data?.[1]?.metadata?.logicalAddress===tx.content.data[1].metadata.logicalAddress) return false;
    }
    return found;
  }
  // A held Listing needs its original held pass, exactly the current send's records and no row suggesting a dispatch.
  async function requireHeldListingUnsent(scope, records, message) {
    const refuse = (why, cause, eligibility) => {
      throw Object.assign(new Error(`${why}; ${message}`,cause === undefined ? undefined : { cause }),{ code:'outcome_unknown',...(eligibility ? { eligibility } : {}) });
    };
    let history;
    try { history=await createEffectHistory({ journal }).readOperation({ lane:scope.lane,operationId:scope.operationId }); }
    catch(cause) { refuse('the dispatch history cannot be read',cause,'unavailable'); }
    const heldPass=history.slice(0,2);
    if(!isSignedHeldSendHistory(history,records) || (scope.heldPass && JSON.stringify(heldPass) !== JSON.stringify(scope.heldPass))) refuse('the history is not the held pass followed by this send\'s own records');
    if(heldPass[0].pinVersion !== pinned.pinVersion) fail('pin_version_retired','the history was written under another pin version; it is read back only, never resent');
    let tx;
    try { tx=decodeSignedTransaction(heldPass[0].bytes); } catch(cause) { refuse('the signed record is not a transaction',cause); }
    const write=tx?.content?.data?.[1];
    if(tx?.hash !== scope.hash || sha(JSON.stringify(tx)) !== heldPass[0].artifactHash || tx.content.type !== 'storageProgram' || write?.operation !== 'CREATE_STORAGE_PROGRAM'
      || write.metadata?.artifactKind !== 'Listing' || !ADDRESS.test(tx.content.from ?? '') || lane(tx.content.from) !== scope.lane) fail('reopen_scope_invalid','the capability names no retained Listing CREATE of this operation and lane');
    const row=await journal.get(scope.lane);
    if(await journal.get(intent(scope.hash)) || (row && (row.hash === scope.hash || unfinished(row)))) refuse('a lane or intent row may mean a dispatch was attempted');
    if(!await currentSellerCreate(tx)) refuse('the held Listing is no longer current');
    return { tx,heldPass };
  }
  // Refuse a changed held pass through the boundary so it records the refusal before transmission.
  const guardHeldSend = async (reopen, tx, records, final) => {
    if(!reopen?.heldPass || reopen.hash !== tx.hash) return;
    try { await requireHeldListingUnsent(reopen,records,'the held Listing CREATE is not sent'); } catch(refusal) {
      if(final) await final(() => { throw refusal; },() => {});
      throw refusal;
    }
  };
  const unavailable = (message, cause) => ({ status:'unavailable',message,cause });
  // Lane and intent rows that hold no broadcast answer: still at broadcast-started, or finished at the last check as withheld.
  const unanswered = (stored) => stored.closing === undefined && ((stored.stage === 'broadcast-started' && !stored.storageWriteReopened) || withheldRow(stored));
  // The same content can be signed more than once. A foreign dispatch is
  // unrelated only when its earlier signature identifies a different payment.
  function separatePaymentHistory(records, operationId, artifact, hash, laneKey) {
    const passes=new Map();
    for(const record of records) {
      if(record.operationId===operationId) continue;
      if(record.artifactHash===artifact || typeof record.operationId!=='string' || !record.operationId) return false;
      const key=JSON.stringify([record.artifactHash,record.passId]);
      if(record.state==='signed') {
        const other=decodeSignedTransaction(record.bytes), text=JSON.stringify(other);
        if(!other?.content || !ADDRESS.test(other.content.from ?? '') || lane(other.content.from)!==laneKey
          || !Number.isSafeInteger(other.content.nonce) || other.hash===hash || other.hash!==sha(JSON.stringify(other.content))
          || Buffer.from(text).toString('base64')!==record.bytes || sha(text)!==record.artifactHash || passes.has(key)) return false;
        passes.set(key,operationMetadata(record));
      } else if(!isDeepStrictEqual(passes.get(key),operationMetadata(record))) return false;
    }
    return true;
  }
  // A reopen needs one artifact, one pin and consistent open rows. An unavailable history never authorizes a request.
  async function nativeEligibility({ operationId, lane:laneKey, hash }, pairedPayment = false) {
    if(typeof operationId!=='string' || !operationId) return unavailable('the reopen needs an operation');
    let all, records;
    try {
      const reader=createEffectHistory({ journal });
      if(pairedPayment) {
        all=await reader.readLane({ lane:laneKey });
        records=all.filter(record=>record.operationId===operationId);
      } else records=await reader.readOperation({ lane:laneKey,operationId });
    } catch(cause) { return unavailable('the dispatch history cannot be read',cause); }
    const signed=records.find((record) => record.state === 'signed');
    if(!signed) return unavailable('the history holds no signed record of this operation on this lane');
    let tx;
    try { tx=decodeSignedTransaction(signed.bytes); } catch(cause) { return unavailable('the signed record is not a transaction',cause); }
    if(tx?.hash !== hash || !ADDRESS.test(tx.content?.from ?? '') || lane(tx.content.from) !== laneKey) fail('reopen_scope_invalid','the capability names no retained native transaction of this operation and lane');
    const artifactHash=sha(JSON.stringify(tx));
    if(records.some((record) => record.artifactHash !== artifactHash)) return unavailable('the operation holds more than one artifact on this lane');
    if(records.some((record) => record.pinVersion !== pinned.pinVersion)) fail('pin_version_retired','the history was written under another pin version; it is read back only, never resent');
    const row=await journal.get(lane(tx.content.from)), retained=await journal.get(intent(hash));
    const names=(stored) => stored?.hash === hash && JSON.stringify(stored.signedTransaction) === JSON.stringify(tx);
    if(retained || row?.hash === hash) {
      // Once this transaction has ended, another write may hold the lane row. An ended row is never sent again.
      if(names(retained) && (closedEnd(retained) || (supersededRow(retained) && tx.content.data?.[1]?.metadata?.artifactKind==='FinalityCommitmentRecord')) && HASH.test(row?.hash ?? '') && row.hash !== hash) {
        refuseRetiredPin(retained);
        return { status:'earlier-possible',message:'another write holds the lane, and the retained transaction is read back only' };
      }
      if(!names(row) || !names(retained)) return unavailable('the lane and intent rows do not name the one retained transaction');
      refuseRetiredPin(row); refuseRetiredPin(retained);
      if(sellerArtifactCreate(tx.content) && conflictingFirstSend(row,retained)) return unavailable('the lane and intent rows disagree on the first CREATE send time');
      if(!unanswered(row) || !unanswered(retained)) return { status:'earlier-possible',message:'a broadcast answer is retained' };
      // One row at broadcast-started and the other finished as withheld conflict: a reopen keeps rows at broadcast-started as they
      // are, so the withheld row would still say nothing was sent while the bytes are on the wire.
      if(row.stage !== retained.stage) return unavailable('the lane and intent rows are at different stages');
      if(tx.content.type==='native' && row.stage==='broadcast-started' &&
          (!matchesPaymentPair(laneKey,intent(hash),row) || JSON.stringify(row)!==JSON.stringify(retained)))
        return unavailable('the payment needs two matching starts bound to its wallet lane');
    } else if(unfinished(row)) return unavailable('the lane holds another unfinished transfer');
    const history=classifyDispatchHistory(records);
    if(history.status==='never-transmitted' && tx.content.type==='native') {
      // A two-sided payment also needs its two wallet rows and a matching confirmation. For an ordinary one the history alone
      // decides, as in Phase 0; its send still reads the history, the confirmation, the fees and the account number again.
      const missing=retained ? {} : { missingPayment:tx.content };
      let twoSided=pairedPayment;
      try {
        const transfer=!twoSided && paymentStoreBound(capability) ? await identityOf(tx.content) : null;
        if(transfer) twoSided=await twoSidedPayment(capability,tx.content.from,transfer);
      } catch(cause) { return { ...unavailable('the saved payment cannot be checked',cause), ...missing }; }
      if(twoSided && !retained) return { ...unavailable('the payment needs its own lane and intent rows'), ...missing };
      for(const { state, confirmation, gasOperation } of twoSided ? records : []) {
        if(state!=='confirm-acknowledged') continue;
        try {
          if(!acceptsConfirmation(confirmation,tx) || !isDeepStrictEqual(gasOperation,confirmation.response.data.gas_operation ?? null)
            || !feeViewIsSigned(gasOperation,tx.content.transaction_fee)) return unavailable('the retained payment confirmation or fees do not match');
        } catch(cause) { return unavailable('the payment confirmation cannot be verified',cause); }
      }
      if(pairedPayment) {
        // The payment hash covers content. A different encoding of the envelope has its own artifact history.
        const seenSigned = new Set();
        for(const record of all) {
          if(record.artifactHash===artifactHash) {
            if(record.operationId!==operationId) return unavailable('another operation holds the same payment');
          } else if(record.state==='signed') {
            let other;
            try { other=decodeSignedTransaction(record.bytes); }
            catch(cause) { return unavailable('a signed transaction on the lane cannot be read',cause); }
            const text=other && typeof other==='object' && !Array.isArray(other) ? JSON.stringify(other) : null;
            if(!text || Buffer.from(text).toString('base64')!==record.bytes || sha(text)!==record.artifactHash
              || !other.content || typeof other.content!=='object' || Array.isArray(other.content)
              || !HASH.test(other.hash ?? '') || sha(JSON.stringify(other.content))!==other.hash) {
              return unavailable('a signed transaction on the lane is malformed');
            }
            if(other.hash===hash) return unavailable('another artifact holds the same payment');
            seenSigned.add(record.artifactHash);
          } else if(!seenSigned.has(record.artifactHash)) return unavailable('a dispatch record on the lane has no signed record');
        }
        try {
          if(!separatePaymentHistory(all,operationId,artifactHash,hash,laneKey))
            return unavailable('the lane cannot rule out another dispatch of this payment');
        } catch(cause) { return unavailable('the dispatch history cannot be read',cause); }
      }
    }
    if(history.status==='never-transmitted' && retained && sellerArtifactCreate(tx.content)) {
      if(row.storageWriteResends!==undefined || retained.storageWriteResends!==undefined) return unavailable('a resend was reserved for this CREATE');
      if(row.storageWriteTries!==undefined || retained.storageWriteTries!==undefined) {
        const wallet=triesOf(row), intentTries=triesOf(retained);
        if(!wallet || !intentTries || ((wallet.count || intentTries.count) && JSON.stringify(row)!==JSON.stringify(retained)))
          return unavailable('the counted CREATE needs two matching rows');
      }
    }
    if(history.status==='never-transmitted' && !await currentSellerCreate(tx)) return unavailable('the retained CREATE is no longer current');
    return { ...history,tx };
  }
  // A stored evidence CREATE owns the signer's next nonce until its reservation has ended: a write sent before could take it and leave
  // that CREATE unexecutable. A nonce the chain has used does not end it. The reserved CREATE itself is not refused. Before the broadcast this only tells the wallet early that nothing
  // was sent; the broadcast claim runs it again under the signer's reservation lock, which decides. Before the broadcast the stored
  // CREATE is also read back once (`readReservedWrite`), which ends its reservation when the chain shows it executed, or proves that it never can be.
  const refuseWhileReserved = async (from, hash, readBack = null) => {
    const reserved = (await journal.get(signerReservationKey(pinned, from)))?.active;
    if (!reserved || reserved.signed?.txHash === hash) return;
    if (!readBack || !reserved.signed) fail('signer_lane_busy', 'a stored payment-evidence write holds this signer; nothing was sent');
    await readBack({ txHash: reserved.signed.txHash });
    await refuseWhileReserved(from, hash);
  };
  // A broadcast holds the signer's reservation lock inside the lane lock through its send, so a process killed there leaves both lock
  // rows. Readback, holding the lane, takes and releases the reservation lock once: the journal takes a row over only when its holder
  // is proven dead. A live holder, such as an evidence CREATE in progress, keeps the lock, and readback goes on without it. No
  // reservation record is read or written. Only for a talked price does the broadcast itself go on too, when its last check reads the
  // commitment back.
  const clearDeadReservationLock = (from) => paymentJournalLock(journal,signerReservationKey(pinned, from), () => {})
    .catch((error) => { if (error?.code !== 'journal-busy' && !(error?.code === 'journal-reentrant' && insideTalkedWork())) throw error; });
  // Cancelled native payments. The plugin cancels a payment handoff only
  // through cancelNativeTransfer, which keeps its transfer on the payer's lane
  // in this durable journal: its settlement terms (below), the digest of the
  // exact payload the plugin prepared (evidence only) and the purchase.
  // Cancelling and sending exclude each other under the lane lock:
  // cancelNativeTransfer refuses once the source, in any process on this
  // journal, has claimed a transfer with those terms (a lease's durable claim,
  // below, or a retained unobserved transfer), and from then on a signature
  // lease that names those terms, its confirmTx, its pre-broadcast request
  // and its broadcast claim are refused, also after a restart and in another
  // process. Every other write on the lane (an Agreement CREATE, another
  // nonce, payee or amount) is unaffected. None of these records (this one,
  // the claims and the refused transfers below) holds a hash or signed
  // transaction, so journal readers that look for issued writes never see them.
  const cancelledKey = (address) => cancelledPaymentsKey(pinned,address);
  // Transfer claims. A signature lease that names its transfer is claimed
  // here, durably, before the lease is returned; a lease that names none
  // claims the transfer it confirms, before the node sees it. Each claim is
  // marked before its confirmTx goes out. Release removes it; expiry ends it,
  // also after its confirmTx: an expired lease starts no confirm or broadcast
  // (claimLease). One it started before may still run: it looks at the
  // cancellations a last time and keeps its `confirm-started` record or its
  // issued transfer in one hold of the lane lock, before the network send, so
  // a cancellation comes first and refuses it, or sees that record. Marked or
  // not, an expired claim without such a record has sent nothing. Written
  // only under this record's own lock, taken inside the lane lock to add a
  // claim, so no process loses another's claim.
  const claimsKey = (address) => transferClaimsKey(pinned, address);
  // Refused transfers. Each gate that refuses a transfer for a cancelled
  // payment's terms first keeps that refusal here: the exact transfer (its
  // terms and payload digest, which name one handoff's payload), the gate and
  // the time, nothing being broadcast at any gate. So the plugin can tell
  // that a handoff's transfer was refused, and sent nothing
  // (nativeTransferRefused). One entry per payload, the
  // last REFUSALS_KEPT; only the payer's own signed requests reach a gate.
  const refusedKey = (address) => `devnet/refused-transfers/${JSON.stringify([pinned.network,pinned.chainIdentity,address])}`;
  // Every term read, and paid by the transaction's own signer, whose lane the
  // source keeps its records and claims on.
  const readable = (transfer, from) => !!transfer && transfer.payer !== null && transfer.payer === nativeAddress(from) && transfer.nonce !== null && transfer.to !== null && transfer.amountOs !== null;
  // A prepared payload's or a signed transaction's transfer: its settlement
  // terms with its payload digest (sdk-provider.mjs nativePayloadDigest;
  // signing keeps it); null for anything else. Only the Agreement capability
  // is cancelled through (cancelNativeTransfer), so only it keeps records and
  // claims: the native-only capability names, claims and refuses nothing.
  const identityOf = async (content) => {
    const transfer = agreement ? nativeTransferTerms(content) : null;
    if (!transfer) return null;
    const { payer, ...terms } = transfer;
    return { ...terms,payloadDigest:await nativePayloadDigest(content),readable:readable(transfer,content.from) };
  };
  const termsOf = ({ nonce, to, amountOs, payloadDigest }) => ({ nonce,to,amountOs,payloadDigest });
  // The transfer a wallet names with its signature-phase request
  // (sdk-provider.mjs sendTransaction), its terms normalized as above;
  // anything malformed names none.
  const exactTransfer = (t) => hasKeys(t,['nonce','to','amountOs','payloadDigest']) && Number.isSafeInteger(t.nonce) && t.nonce > 0
    && nativeAddress(t.to) !== null && decimalOs(t.amountOs) !== null && typeof t.payloadDigest === 'string' && HASH.test(t.payloadDigest);
  const declaredTransfer = (t) => agreement && t && typeof t === 'object' && Number.isSafeInteger(t.nonce) && nativeAddress(t.to) !== null && decimalOs(t.amountOs) !== null && HASH.test(t.payloadDigest ?? '')
    ? { nonce:t.nonce,to:nativeAddress(t.to),amountOs:t.amountOs,payloadDigest:t.payloadDigest } : null;
  // The same settlement terms: any transfer that settles one settles the
  // other (its time, data encoding, address case, fee and signature aside), so
  // cancellations and claims match on these alone. The payload digest is kept
  // as evidence and binds a lease to the exact payload it named (samePayload).
  const sameTransfer = (a, b) => !!a && !!b && a.nonce === b.nonce && a.to === b.to && a.amountOs === b.amountOs;
  // A retained write whose readable terms all equal `transfer`'s: it may be the same transfer, as an unreadable term says nothing.
  const mayBeTransfer = (retained, transfer) => !!retained && ['nonce','to','amountOs'].every((term) => retained[term] === null || retained[term] === transfer[term]);
  const samePayload = (a, b) => sameTransfer(a,b) && a.payloadDigest === b.payloadDigest;
  // The payer's cancelled payments, always read whole: a list that cannot be read lets nothing go out and frees nothing.
  const paymentRow = (key) => paymentJournalCall(() => journal.get(key));
  const cancelledPayments = async (address) => retainedCancellations(await paymentRow(cancelledKey(address)));
  const cancelledTransfer = async (address, transfer) => (transfer ? (await cancelledPayments(address)).find((t) => sameTransfer(t,transfer)) ?? null : null);
  // Keeps the refusal (refusedKey), then refuses. A refusal that cannot be
  // kept still refuses: the plugin then has only the cancellation record.
  const refuseCancelled = async (address, transfer, gate) => {
    try {
      await journal.withWalletLock(refusedKey(address),async () => {
        const refusals = (await journal.get(refusedKey(address)))?.refusals ?? [];
        if (refusals.some((r) => samePayload(r,transfer))) return;
        await retain(refusedKey(address),{ refusedTransfers:'dacs-chatgpt-plugin/refused-native-transfers/v1',refusals:[...refusals,{ ...termsOf(transfer),gate,refusedAt:new Date(now()).toISOString() }].slice(-REFUSALS_KEPT) });
      });
    } catch { /* the refusal stands */ }
    clearPaymentTime(journal,address,transfer.payloadDigest);
    fail('payment_cancelled',PAYMENT_CANCELLED);
  };
  const live = (claim) => Date.parse(claim.expiresAt) > now();
  const writeClaims = (address, change) => journal.withWalletLock(claimsKey(address),async () => {
    const claims = (await journal.get(claimsKey(address)))?.claims ?? [];
    const next = change(claims.filter(live));
    if (JSON.stringify(next) !== JSON.stringify(claims)) await retain(claimsKey(address),{ transferClaims:'dacs-chatgpt-plugin/native-transfer-claims/v1',claims:next });
  });
  // Adds the lease's claim, or marks it before its confirmTx goes out.
  const claimTransfer = async (lease, transfer, confirming = false) => {
    await writeClaims(lease.address,(claims) => [...claims.filter((c) => c.leaseId !== lease.id),
      { leaseId:lease.id,...termsOf(transfer),expiresAt:new Date(lease.expiresAt).toISOString(),...(confirming ? { confirmTxAt:new Date(now()).toISOString() } : {}) }]);
    lease.transfer = termsOf(transfer);
  };
  // The claims on a transfer that has run can do nothing more. Tidying
  // only: a claim left behind keeps one cancellation from answering true.
  const pruneClaims = async (address, transfer) => {
    try { if ((await journal.get(claimsKey(address)))?.claims?.some((c) => sameTransfer(c,transfer))) await writeClaims(address,(claims) => claims.filter((c) => !sameTransfer(c,transfer))); }
    catch { /* the claims stay */ }
  };
  // A dispatch can start before its intent exists. An unanswered start holds the
  // payment beyond lease expiry. Once issued, the intent and lane govern readback.
  // A withheld intent names no attempt, so it answers no start that is still open.
  const interruptedDispatch = async (address, transfer) => {
    if (!await twoSidedPayment(capability, address, transfer)) return false;
    const records=await createEffectHistory(paymentJournalReader({ journal })).readLane({ lane:lane(address) }).catch(error => {
      if (interruptsReadback(error?.cause)) throw error.cause;
      throw error;
    });
    const pending=new Map();
    for (const record of records) {
      if (record.kind === 'create') continue;
      const pass=JSON.stringify([record.operationId,record.artifactHash,record.passId]);
      if (record.state === 'dispatch-started') pending.set(pass,record);
      if (record.state === 'dispatch-withheld' || record.state === 'dispatch-acknowledged') pending.delete(pass);
    }
    for (const { operationId,artifactHash } of pending.values()) {
      const signed=records.find(r=>r.state === 'signed' && r.operationId === operationId && r.artifactHash === artifactHash);
      if (!signed) return true;
      let tx;
      try { tx=decodeSignedTransaction(signed.bytes); } catch { return true; }
      if (sha(JSON.stringify(tx)) !== artifactHash || tx?.content?.from !== address || tx.content.type !== 'native') return true;
      if (!mayBeTransfer(nativeTransferTerms(tx.content),transfer)) continue;
      const issued=await paymentRow(intent(tx.hash));
      if (!issued || withheldBroadcast(issued)) return true;
    }
    return false;
  };
  // A live claim on this transfer's terms, or a retained transfer that has, or
  // for an unreadable term may have, those terms and is not yet read back. A
  // withheld broadcast still needs proof of its end before purchase cancellation.
  // Another retained write is no claim on this transfer: the plugin's proof
  // (unissued) refuses the cancellation.
  const transferClaimed = async (address, transfer) => {
    if ((await paymentRow(claimsKey(address)))?.claims?.some((c) => sameTransfer(c,transfer) && live(c))) return 'signature-lease';
    if (await interruptedDispatch(address,transfer)) return 'dispatch-started';
    const latest = await paymentRow(lane(address));
    return latest && !['observed','failed'].includes(latest.stage) && mayBeTransfer(nativeTransferTerms(latest.signedTransaction?.content),transfer) ? latest.stage : null;
  };
  // The cancellation of a payment that must be closed first (cancelNativeTransfer, `closing`), under the payer's lane lock. Every row of
  // the payer's three lists must read whole, and no two cancellations may give one purchase or one digest different terms. A claim on
  // this transfer holds it, also an expired one, and so does a refusal of it after its signature or one without the cancellation it
  // names. `unissued` closes the payment between that and the one own row, which a repeated cancel finds and keeps; no other row changes.
  const cancelClosed = async (address, transfer, operationId, unissued) => {
    const held = { cancelled:false,claimed:null }, names = (row) => sameTransfer(row,transfer) || row.payloadDigest === transfer.payloadDigest;
    const claims = wholeList(await paymentRow(claimsKey(address)),'transferClaims','dacs-chatgpt-plugin/native-transfer-claims/v1','claims',isClaimRow);
    const refusals = wholeList(await paymentRow(refusedKey(address)),'refusedTransfers','dacs-chatgpt-plugin/refused-native-transfers/v1','refusals',isRefusalRow).filter(names);
    const cancelled = wholeList(await paymentRow(cancelledKey(address)),'cancelledPayments',CANCELLED_PAYMENTS,'transfers',isCancelledRow);
    const [ownEntry = null, ...more] = cancelled.filter((t) => t.operationId === operationId);
    const contradicts = (t) => [...cancelled,{ ...transfer,operationId }].some((other) => (other.operationId === t.operationId || other.payloadDigest === t.payloadDigest) && !samePayload(other,t));
    if (claims.some(names) || refusals.some((r) => r.gate !== 'signature')) return held;
    if (more.length || cancelled.some(contradicts) || (refusals.length && !cancelled.some((t) => sameTransfer(t,transfer)))) return held;
    if (await unissued({ payloadDigest:transfer.payloadDigest,ownEntry }) !== true) return held;
    if (!ownEntry) await retain(cancelledKey(address),{ cancelledPayments:CANCELLED_PAYMENTS,transfers:[...cancelled,{ ...termsOf(transfer),operationId,cancelledAt:new Date(now()).toISOString() }] });
    return { cancelled:true,claimed:null,proof:CLOSED_BEFORE_SIGNING };
  };
  // released: the wallet released the lease, or its broadcast was claimed or
  // refused, so its claim goes. Expiry ends it at the next write (writeClaims)
  // and close() keeps it until then. A claim that cannot be removed stays,
  // which only keeps a cancellation from answering cancelled: true.
  const stopLease = async (lease, released = false) => {
    if (!lease || leases.get(lease.id) !== lease) return;
    leases.delete(lease.id); byAddress.delete(lease.address);
    clearTimeout(lease.expiryTimer);
    try { if (released && lease.transfer) await writeClaims(lease.address,(claims) => claims.filter((c) => c.leaseId !== lease.id)); }
    catch { /* fail closed: the claim stays */ }
    finally {
      // Only the last user reaches here, even if a different call finishes after the broadcast.
      const { fence } = lease;
      await fence.release();
      fence.notifyReleased?.();
    }
  };
  // A wallet's explicit release, or the end of its broadcast, never frees the
  // fence under another running confirm or broadcast: the lease refuses new
  // work at once and stops when the last running call exits. Only close(),
  // after draining, stops it outright.
  const releaseLease = async (lease) => {
    if (lease.returning) return;
    if (lease.busy > 0) { lease.releaseRequested = true; return; }
    await stopLease(lease,true);
  };
  // An expired lease frees its connection fence unless a confirm or broadcast
  // call is running under it. Nothing can be confirmed or sent under an
  // expired lease (claimLease refuses it), and no journal or lane changes, so
  // a retained unknown outcome stays fenced for readback.
  const releaseExpiredLeases = async () => { for (const l of [...leases.values()]) if (l.expiresAt <= now() && l.busy === 0 && !l.returning) await stopLease(l); };
  // The caller must call release() once its work under the lease settles; a further release() of the same call counts nothing.
  const claimLease = async (address, broadcast) => {
    const l = byAddress.get(address);
    const current = () => l && leases.get(l.id) === l && l.expiresAt > now() && !l.releaseRequested && !l.returning && !l.returnFailed;
    if (current()) {
      if (broadcast && l.id !== broadcast.leaseId) fail('native_confirmation_required','the exact signed native confirmation is required');
      // Even a refused attempt on this lease is use. Mark it before yielding to the context read.
      l.used = true;
    } else fail('network_binding_required','the signature/broadcast connection fence is absent or changed');
    if (!current() || !sameContext(await context(),l.fence.context) || !current()) fail('network_binding_required','the signature/broadcast connection fence is absent or changed');
    l.busy++;
    let counted = 1;
    return { l, release: async () => { l.busy -= counted; counted = 0; if (l.busy === 0 && (l.releaseRequested || l.expiresAt <= now())) await stopLease(l,l.releaseRequested === true); } };
  };
  // Only for replies to retries on this transport. Reading a receipt never touches a live lease.
  const endedLeases = new Set();
  // Ordinary release can acknowledge a miss or defer cleanup. Give-back needs
  // a live match, no use (including failed calls), and readable durable evidence.
  const heldLease = reason => ({ ended:false, reason });
  async function giveBackLease(request) {
    const unknown = heldLease('unknown-lease'), unreadable = heldLease('unreadable');
    if (!hasOnlyDataMembers(request, ['address','leaseHash'])) return unknown;
    const { address, leaseHash } = request;
    if (typeof address !== 'string' || !ADDRESS.test(address) || typeof leaseHash !== 'string' || !HASH.test(leaseHash)) return unknown;
    const receipt = address + ':' + leaseHash;
    if (endedLeases.has(receipt)) return { ended:true };
    const l = byAddress.get(address);
    const liveMatch = () => l && leases.get(l.id) === l && byAddress.get(address) === l && l.expiresAt > now();
    if (!liveMatch() || sha(l.id) !== leaseHash) return unknown;
    const busy = () => l.busy || l.returning || l.releaseRequested;
    if (l.releasing) return unreadable;
    if (busy()) return heldLease('in-use');
    const key = lane(address), claims = claimsKey(address), proven = {};
    let committing = false;
    try {
      const result = await journal.withWalletLock(key, () => journal.withWalletLock(claims, async () => {
        const records = await createEffectHistory({ journal }).readLane({ lane:key });
        const row = await journal.get(key);
        const list = await journal.get(claims);
        const all = wholeList(list,'transferClaims','dacs-chatgpt-plugin/native-transfer-claims/v1','claims',isClaimRow);
        const own = all.filter(c => c.leaseId === l.id);
        if (!liveMatch()) return unknown;
        if (l.releasing) return unreadable;
        if (busy()) return heldLease('in-use');
        if (l.confirmed || l.readyHash || records.some(r => r.operationId === l.operationId && r.state === 'signed')) return heldLease('signed');
        if (l.used || own.some(c => c.confirmTxAt)) return heldLease('in-use');
        // A failed readback or unlock may follow a committed removal. Only
        // this live lease knows the exact list it attempted to leave behind.
        const removed = l.returnFailed && l.transfer && !own.length && typeof l.afterReturn === 'string' && l.afterReturn === JSON.stringify(list);
        if (records.some(r => !isText(r.operationId) || r.operationId === l.operationId)
          || row === null || (row && sha(JSON.stringify(row))) !== l.laneAtGrant || unfinished(row)
          || own.length !== (l.transfer && !removed ? 1 : 0)
          || (l.transfer && !removed && (!samePayload(own[0],l.transfer) || Date.parse(own[0].expiresAt) !== l.expiresAt))) return unreadable;
        // No await between the last check and excluding confirmations, releases and expiry.
        committing = l.returning = true;
        // If a write or unlock fails, a verified return can be retried, never a send.
        l.returnFailed = true;
        if (l.transfer && !removed) {
          const next = { ...list,claims:all.filter(c => c.leaseId !== l.id) };
          l.afterReturn = JSON.stringify(next);
          await retain(claims,next);
        }
        return proven;
      }));
      if (result !== proven || !committing) return result?.ended === false ? result : unreadable;
      l.releasing = true;
      await l.fence.release();
      clearTimeout(l.expiryTimer);
      leases.delete(l.id);
      byAddress.delete(address);
      // Remember only proven returns after cleanup and release have both succeeded.
      if (endedLeases.size >= ENDED_LEASE_LIMIT) endedLeases.delete(endedLeases.values().next().value);
      endedLeases.add(receipt);
      return { ended:true };
    } catch (error) {
      return !committing && ['journal-busy','journal-reentrant'].includes(error?.code) ? heldLease('lane-busy') : unreadable;
    } finally { if (committing) l.returning = false; }
  }
  // The SDK's RPC authentication: the sender's ed25519 signature over
  // sha256("ed25519:<address>:<timestamp>"). It proves control of the key, and
  // each set is accepted once while fresh (AUTH_WINDOW_MS above). Memory is per
  // identity: its used timestamps and a floor at or below which nothing it
  // stamped is accepted. Sets are forgotten only from an identity keeping at
  // least one more, so its floor stays below a remembered set and goes stale
  // no later than they do; an identity with none left needs no record.
  const authRecords = new Map();
  let sharedAuth = 0;
  const forget = (r, at) => { r.used.delete(at); if (!r.reserved) sharedAuth--; };
  const forgetOldest = (r) => {
    let oldest=Infinity;
    for (const at of r.used) if (at < oldest) oldest=at;
    forget(r,oldest); r.floor=Math.max(r.floor,oldest);
  };
  const pruneAuth = (identity, r, t) => {
    for (const at of r.used) if (at < t - AUTH_WINDOW_MS) forget(r,at);
    if (r.used.size === 0 && !r.reserved) authRecords.delete(identity);
  };
  const senderAuth = (address, headers) => {
    const identity=headers?.identity, timestamp=headers?.timestamp;
    if (identity !== `ed25519:${address}` || !/^[0-9]{1,16}$/.test(timestamp ?? '')
      || !verifyDemosSignature({ address,message:sha(`${identity}:${timestamp}`),signature:headers.signature })) fail('wallet_auth_required','the SDK request signature must belong to the native sender');
    const at=Number(timestamp), t=now();
    if (Math.abs(at - t) > AUTH_WINDOW_MS) fail('wallet_auth_stale',AUTH_REFUSALS.wallet_auth_stale);
    let r=authRecords.get(identity);
    if (r) { pruneAuth(identity,r,t); r=authRecords.get(identity); }
    if (r && at <= r.floor) fail('wallet_auth_stale',AUTH_REFUSALS.wallet_auth_stale);
    // Keyed by the signed identity and timestamp, not by the signature's encoding.
    if (r?.used.has(at)) fail('wallet_auth_replayed',AUTH_REFUSALS.wallet_auth_replayed);
    if (r && r.used.size >= AUTH_PER_IDENTITY) forgetOldest(r);
    if (!r?.reserved && sharedAuth >= AUTH_MEMORY) {
      for (const [k,v] of [...authRecords]) pruneAuth(k,v,t);
      r=authRecords.get(identity);
      // Make room from the identity holding the most; if none holds two, refuse.
      while (sharedAuth >= AUTH_MEMORY) {
        let most=null;
        for (const v of authRecords.values()) if (!v.reserved && (!most || v.used.size > most.used.size)) most=v;
        if (!most || most.used.size < 2) fail('wallet_auth_busy',AUTH_REFUSALS.wallet_auth_busy);
        forgetOldest(most);
      }
    }
    // Either eviction may have raised this identity's own floor past this set.
    if (r && at <= r.floor) fail('wallet_auth_stale',AUTH_REFUSALS.wallet_auth_stale);
    if (!r) { r={ used:new Set(),floor:-Infinity,reserved:false }; authRecords.set(identity,r); }
    r.used.add(at); if (!r.reserved) sharedAuth++;
  };
  // The operator's own wallets (custody buyer, in-process seller) keep their
  // used sets outside the shared memory: no other identity can make them stale
  // or busy. Each still forgets only its own oldest, past its own quota.
  const reserveRpcAuth = (address) => {
    if (!ADDRESS.test(address ?? '')) throw new TypeError('a native wallet address is required');
    const identity=`ed25519:${address}`, r=authRecords.get(identity);
    if (r?.reserved) return;
    if ([...authRecords.values()].filter((v)=>v.reserved).length >= AUTH_RESERVED) throw new TypeError('reserved RPC auth memory is only for the operator\'s own wallets');
    if (r) { sharedAuth-=r.used.size; r.reserved=true; }
    else authRecords.set(identity,{ used:new Set(),floor:-Infinity,reserved:true });
  };
  // Ends a wait for a lock or a connection fence with the abort reason as soon
  // as `signal` aborts. `wait` receives a function to call when the grant
  // arrives; an abort after that no longer ends the wait, so granted work runs
  // to completion. After an abort the wait itself goes on in the background
  // until the lock or fence is granted or the journal gives up on the lock
  // with 'journal-busy' (after its lockTimeoutMs). No work runs after the
  // abort, and a lock or fence granted after it is released without any.
  function untilAborted(signal, wait) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const giveUp = () => reject(signal.reason);
      const granted = () => signal.removeEventListener('abort', giveUp);
      signal.addEventListener('abort', giveUp, { once: true });
      wait(granted).then(resolve, reject).finally(granted);
    });
  }
  const lockUnlessAborted = (signal, key, work) => untilAborted(signal, granted =>
    journal.withWalletLock(key, () => { granted(); signal.throwIfAborted(); return work(); }));
  const fenceUnlessAborted = (signal, address) => untilAborted(signal, granted =>
    Promise.resolve().then(() => transportOwner.acquireConnectionFence({ address })).then(f => {
      granted();
      if (!signal.aborted) return f;
      // The caller already has the abort reason; a failed release has no one to report to.
      Promise.resolve().then(() => f?.release?.()).catch(() => {});
    }));
  async function fenced(work, address, signal) {
    await releaseExpiredLeases();
    const f = await (signal ? fenceUnlessAborted(signal, address) : transportOwner.acquireConnectionFence({ address }));
    return underFence(f, work);
  }
  async function underFence(f, work) {
    if (!f || typeof f.release !== 'function') fail('invalid_transport_owner','actual connection fence acquisition failed');
    try {
      if (!sameContext(await context(),f.context)) fail('connection_changed','the acquired connection differs from actual egress');
      return await work();
    } finally { await f.release(); }
  }
  // A signal belongs to the calling host, never to wallet JSON or RPC authorization.
  function waitSignal(request, options) {
    if (options === undefined) return;
    if (!['bind','signature'].includes(request?.phase)) fail('invalid_params','only connection waits take options');
    if (hasOnlyDataMembers(options, [])) return;
    if (!hasOnlyDataMembers(options, ['signal'])) fail('invalid_params','expected only a wait signal');
    const { signal } = options;
    if (signal === undefined) return;
    try { Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get.call(signal); }
    catch { fail('invalid_params','the wait signal must be an AbortSignal'); }
    AbortSignal.prototype.throwIfAborted.call(signal);
    return signal;
  }
  // An accepted broadcast frees the connection before its inclusion read.
  // Remember which transaction a waiter saw even after the read finishes.
  const settling = new Map();
  const unknownOutcome = () => fail('outcome_unknown','read back the earlier wallet transaction before another write');
  async function connectionWait(address, phase, signal, wallet, acquire) {
    const earlier = settling.get(address), reopen = reopening.getStore();
    const local = !wallet && !agreement && !reopen && !signal;
    const timeout = new AbortController(), started = monotonicNow();
    const stop = AbortSignal.any([timeout.signal, closing.signal, ...(signal ? [signal] : [])]);
    const expired = () => {
      const code = reopen ? 'unavailable' : earlier || settling.has(address) ? 'outcome_unknown' : 'binding_busy';
      timeout.abort(Object.assign(new Error('the wallet connection wait expired'), { code }));
    };
    const limit = local && phase === 'bind' && !earlier ? SERVER_BIND_MS : CONNECTION_WAIT_MS;
    const checkTime = () => { if (monotonicNow() - started >= limit) expired(); };
    const timer = setTimeout(expired, limit);
    const look = setInterval(checkTime, BIND_LOOK_MS);
    const wait = async () => {
      stop.throwIfAborted();
      if (earlier) {
        await earlier.done;
        stop.throwIfAborted();
        if (phase === 'signature') unknownOutcome();
      }
      await releaseExpiredLeases();
      stop.throwIfAborted();
      return acquire(stop);
    };
    // Only the fence may arrive late. No binder, grant, claim or RPC runs
    // under it, and losing the race always gives it back.
    const discard = f => { void Promise.resolve().then(() => f.release()).catch(() => {}); };
    try {
      const fence = await settleOnAbort(wait(), stop, discard);
      checkTime();
      if (stop.aborted) { discard(fence); throw stop.reason; }
      return { fence, prior:earlier ?? settling.get(address) };
    } catch (error) {
      if (!stop.aborted && error?.code === 'tp1_fence_timeout' && !local) {
        expired();
        throw timeout.signal.reason;
      }
      throw error;
    } finally { clearInterval(look); clearTimeout(timer); }
  }
  async function bindWallet(address, signal, wallet) {
    const { fence, prior } = await connectionWait(address,'bind',signal,wallet,() => transportOwner.acquireConnectionFence({ address }));
    const binding = await underFence(fence, async () => {
      const observed = await binder.bind();
      await checkRoute(undefined,signal);
      return observed;
    });
    let row;
    try {
      row = await journal.get(lane(address));
      if (prior && JSON.stringify(row) !== JSON.stringify(await journal.get(intent(prior.hash)))) unknownOutcome();
    } catch (error) { if (prior) unknownOutcome(); throw error; }
    if (prior) {
      if (row?.hash !== prior.hash || row.signedTransaction?.hash !== prior.hash
        || row.signedTransaction.content?.from !== address || row.nonce !== prior.nonce || row.signedTransaction.content.nonce !== prior.nonce) unknownOutcome();
      // The waiter can finish after readback has already saved the inclusion.
      // Only accept the original signed bytes and their matching receipt in both rows.
      const { receipt, signedTransaction: { content }, networkBinding } = row;
      const included = row.stage === 'observed' && JSON.stringify(row.signedTransaction) === prior.signed
        && networkBinding?.network === pinned.network && networkBinding.chainIdentity === pinned.chainIdentity && networkBinding.pinVersion === pinned.pinVersion
        && receipt?.hash === prior.hash && receipt.nonce === prior.nonce && receipt.payer === address
        && receipt.payee === content.to && receipt.amount === content.amount && receipt.network === pinned.network
        && receipt.chainIdentity === pinned.chainIdentity && validInclusionHeight(receipt.blockNumber) && HASH.test(receipt.blockHash ?? '');
      if (!included && (!unfinished(row) || !['broadcast-started','broadcast-accepted'].includes(row.stage))) unknownOutcome();
    }
    return { binding, ...(await timedPayment(journal,address,null) === null ? {} : { timedPayment: true }), pending:unfinished(row) ? { hash:row.hash,nonce:row.nonce,stage:row.stage } : null };
  }
  // The signature lease's connection fence. With a boundary it is the boundary's hold on the
  // owner's fence: admission, stop, fee and binding are checked before the wait and again once
  // it is held, and the lease's confirmation passes run inside the hold. No fee is known yet, and the amount sent is
  // not a fee, so the hold checks no debit; the fees are checked at confirmation and at broadcast.
  const acquireLeaseFence = async (address, operationId, signal) => {
    const hold = await boundary.holdFence({ operationId, lane:lane(address), kind:'native', paidWrite:true, debitOs:'0', pinVersion:pinned.pinVersion });
    try {
      signal?.throwIfAborted();
      const current = await (signal ? settleOnAbort(context(),signal) : context());
      const saved = Object.freeze(Object.fromEntries(CONTEXT.map(key => [key, current[key]])));
      return { hold, context:saved, release:() => hold.release(), notifyReleased:null };
    }
    catch (error) { await hold.release().catch(() => {}); throw error; }
  };
  async function retain(key, record, checkDelivery) {
    if (checkDelivery) await checkDelivery();
    return paymentJournalCall(async () => {
      await journal.put(key,record);
      if (JSON.stringify(await journal.get(key)) !== JSON.stringify(record)) fail('journal_error','the public issued transfer was not retained exactly');
    });
  }
  // The node's signature domain for the connection a request runs on: null while the signatureDomain fork is inactive,
  // else its chain id. The answer is evidence for that connection only. An active one is kept and never replaced by an
  // inactive one, an inactive one is reused for a minute, and a read that fails or is malformed is never kept. Under a selected
  // profile nothing is kept: each request asks the node, and an answer that differs from the profile is refused. Called only under a lease, so a request
  // refused before it holds one reads nothing. `reused` tells a kept answer from one just read; `fresh` passes over a kept inactive one.
  let signatureDomainEvidence = null;
  const readSignatureDomain = async ({ fresh = false, record = true } = {}) => {
    const rig = activeRig(), connection = await context(), kept = signatureDomainEvidence;
    if (record && !rig && kept && sameContext(kept.connection, connection) && (kept.chainId !== null || (!fresh && now() - kept.readAt < INACTIVE_SIGNATURE_DOMAIN_REUSE_MS))) return { chainId:kept.chainId, reused:true };
    let info;
    try { info = await node('getNetworkInfo', {}); } catch (cause) {
      throw Object.assign(new Error('the node\'s signature domain could not be read', { cause }), { code:'signature_domain_unreadable' });
    }
    const active = info?.forks?.signatureDomain?.activated, chainId = info?.chainId;
    if (rig && !matchesRigDomain(info)) fail('signature_domain_malformed','the node\'s getNetworkInfo does not match the selected profile signature domain');
    if (typeof active !== 'boolean' || (active && !(Number.isSafeInteger(chainId) && chainId >= 0))) fail('signature_domain_malformed','the node\'s getNetworkInfo does not say whether the signature domain is active, or gives no chain id for it');
    if (!sameContext(await context(), connection)) fail('connection_changed','the connection changed while the signature domain was read');
    if (rig || !record) return { chainId:active ? chainId : null, reused:false, connection, info };
    // Another request may have kept an active answer for this connection while this read was in flight. The fork does
    // not deactivate, so a late inactive answer never replaces it: the kept active domain is the one that applies.
    const current = signatureDomainEvidence;
    if (!active && current && current.chainId !== null && sameContext(current.connection, connection)) return { chainId:current.chainId, reused:false };
    signatureDomainEvidence = { connection, readAt:now(), chainId:active ? chainId : null };
    return { chainId:signatureDomainEvidence.chainId, reused:false };
  };
  // Refuses unless the signature is the sender's over what the node's signature domain says it covers: the hash while the
  // fork is inactive, `demos-tx:v1:<chain id>:<hash>` once it is active. No other form is accepted. The fork may have
  // become active since a kept inactive answer was read, so a signature that answer does not cover is checked once more
  // against a fresh one; only the form the fresh answer names lets the write go on.
  const verifyTransactionSignature = async (tx) => {
    const signedUnder = (chainId) => verifyDemosSignature({ address:tx.content.from, message:chainId === null ? tx.hash : `${SIGNATURE_DOMAIN_PREFIX}${chainId}:${tx.hash}`, signature:tx.signature.data });
    const { chainId, reused } = await readSignatureDomain();
    if (signedUnder(chainId)) return chainId;
    if (chainId !== null || !reused) fail('native_only',ONLY_ORIGINAL_SENDS);
    const fresh = await readSignatureDomain({ fresh:true });
    if (!signedUnder(fresh.chainId)) fail('native_only',ONLY_ORIGINAL_SENDS);
    return fresh.chainId;
  };
  function signedTransaction(body, headers) {
    const call=body.params?.[0], tx=call.extra === 'confirmTx' ? call.data : confirmationTransaction(call.data?.response?.data, Boolean(activeRig()));
    if (activeRig() && tx && Object.hasOwn(tx, 'attrs')) fail('signed_bytes_changed','node attributes cannot be part of the signed transaction');
    const c=tx?.content;
    const native=c?.type === 'native' && c.data?.[0] === 'native' && c.data?.[1]?.nativeOperation === 'send' && Array.isArray(c.data[1].args) && c.data[1].args.length === 2 && c.data[1].args[0] === c.to;
    const op=c?.data?.[1];
    const createKind=op?.metadata?.artifactKind;
    const buyerRecord = createKind === 'CompositeVerificationRecord' && !demo
      && checkBuyerRecord?.(c) === true
      && c.amount === '0' && c.transaction_fee?.rpc_address === null && c.transaction_fee.additional_fee === '0'
      && op.metadata.envelopeHash === sha(canonicalize(op.data))
      && Number.isSafeInteger(c.nonce) && c.nonce > 0 && ADDRESS.test(c.from)
      && op.programName === logicalToStorageProgramName(op.metadata.logicalAddress)
      && op.storageAddress === deriveStorageAddress(c.from, op.programName, c.nonce);
    const evidence=createKind==='SettlementEvidence' && settlement && signingBytesFor(op.data,'SettlementEvidence',isSettlementEvidence);
    const ev=evidence && evidence.ok ? evidence.value.record : null;
    const settlementArtifact=ev && !Object.hasOwn(ev,'artifactType')
      && ev.phase===publication.phase && ev.outcome==='success' && ev.paymentAmount?.currency==='DEM'
      && op.metadata.logicalAddress===paymentEvidenceAddress(ev.jobId,publication.railId,publication.phaseIndex)
      && evidence.value.recordHash===op.metadata.contentHash && ev.signature?.signer===`did:demos:agent:${c?.from?.replace(/^0x/,'')}`
      && verifyDemosSignature({address:c?.from,message:Buffer.from(evidence.value.bytes).toString('utf8'),signature:ev.signature?.value});
    const db=op?.metadata?.deliveryBinding;
    const deliveryArtifact=createKind==='Deliverable' && delivery && !Object.hasOwn(op.data ?? {},'artifactType')
      && op.data?.reportVersion==='1' && op.data?.kind==='dacs-chatgpt-plugin/fixture-test-report'
      && canonicalize(db)===canonicalize({ version:'1',profile:DEVNET_DELIVERY_POLICY,jobId:op.data?.jobId,phase:deliveryDeclaration.phase,
        phaseIndex:deliveryDeclaration.phaseIndex,listing:op.data?.listing,agreementHash:op.data?.agreementHash,fulfilmentId:db?.fulfilmentId,
        purchaseAmount:db?.purchaseAmount,payloadHash:op.metadata?.contentHash })
      && typeof db?.fulfilmentId==='string' && db.fulfilmentId.length>0 && db.fulfilmentId.length<=128
      && db.purchaseAmount?.currency==='DEM' && typeof db.purchaseAmount?.amount==='string'
      && contentHash(op.data)===op.metadata.contentHash && op.metadata.logicalAddress===`dacs4:deliverable:${op.data.jobId}`;
    const ab=op?.metadata?.artifactBinding;
    const demoShape=createKind==='Listing' ? isListing(op?.data)
      : createKind==='CompositeVerificationRecord' ? isCompositeVerificationRecord(op?.data)
      : createKind==='FinalityCommitmentRecord' ? isFinalityCommitmentRecord(op?.data)
      : createKind==='SettlementEvidence' ? isNativeDeliveryEvidence(op?.data,`did:demos:agent:${c?.from?.replace(/^0x/,'')}`,op?.metadata?.logicalAddress)
      : createKind==='Deliverable' && op?.data?.reportVersion==='1' && op?.data?.kind==='dacs-chatgpt-plugin/devnet-purchased-report'
        && typeof op.data?.content?.mediaType==='string' && typeof op.data?.content?.text==='string';
    const demoArtifact=demo && demoDeclaration.artifactKinds.includes(createKind) && demoShape
      && canonicalize(ab)===canonicalize({version:'1',policy:DEVNET_DEMO_ARTIFACT_POLICY,authority:demoDeclaration.authority,
        artifactKind:createKind,jobId:op.data?.jobId ?? `listing:${op.data?.listingId}`,logicalAddress:op.metadata?.logicalAddress,writer:`did:demos:agent:${c?.from?.replace(/^0x/,'')}`})
      && contentHash(op.data)===op.metadata.contentHash
      && (createKind!=='CompositeVerificationRecord' || op.data?.signature?.signer===ab.writer)
      && (createKind!=='FinalityCommitmentRecord' || op.data?.signature?.signer===ab.writer)
      && (createKind!=='Listing' || op.data?.seller?.identity?.presentedBy===ab.writer)
      && (createKind!=='Deliverable' || (op.data?.producer===ab.writer && op.metadata.logicalAddress===`dacs4:deliverable:${op.data.jobId}`
        && canonicalize(db)===canonicalize({version:'1',profile:DEVNET_DELIVERY_POLICY,jobId:op.data.jobId,phase:deliveryDeclaration.phase,
          phaseIndex:deliveryDeclaration.phaseIndex,listing:op.data.listing,agreementHash:op.data.agreementHash,fulfilmentId:db?.fulfilmentId,
          purchaseAmount:db?.purchaseAmount,payloadHash:op.metadata.contentHash}) && typeof db?.fulfilmentId==='string' && db.fulfilmentId.length>0 && db.fulfilmentId.length<=128
        && db.purchaseAmount?.currency==='DEM' && typeof db.purchaseAmount?.amount==='string'));
    const create=agreement && c?.type==='storageProgram' && c.data?.[0]==='storageProgram' && op?.operation==='CREATE_STORAGE_PROGRAM' && (createKind==='Agreement' || buyerRecord || settlementArtifact || deliveryArtifact || demoArtifact)
      && op.storageAddress===c.to && op.salt==='' && op.encoding==='json' && op.acl?.mode==='public' && c.network===pinned.network && c.chainIdentity===pinned.chainIdentity
      && canonicalize(op.metadata.networkBinding)===canonicalize(declaration);
    if (!c || !ADDRESS.test(c.from ?? '') || (!native && !create)
      || !HASH.test(tx.hash ?? '') || sha(JSON.stringify(c)) !== tx.hash || tx.signature?.type !== 'ed25519') fail('native_only',ONLY_ORIGINAL_SENDS);
    senderAuth(c.from, headers);
    return tx;
  }
  // Whether the node's answer is a valid confirmation of these exact bytes. Any other answer
  // is not one; a changed byte throws. The seller policy is asked after the answer is retained.
  const acceptsConfirmation = (answer, tx) => {
    if (answer?.result !== 200 || answer.response?.data?.valid !== true) return false;
    const confirmed = confirmationTransaction(answer.response.data, Boolean(activeRig()));
    if (!confirmed || JSON.stringify(confirmed) !== JSON.stringify(tx)) fail('signed_bytes_changed','the new native transport requires byte-identical signed confirmation');
    return true;
  };
  // Throws `approval_required` unless the seller policy, if any, approves this confirmation.
  const approveConfirmation = async (answer) => {
    if (approveConfirmedWrite && (await approveConfirmedWrite(answer)) !== true) fail('approval_required','the seller policy refused the confirmed write');
  };
  const retainSigned = async (operation, bytes, feeView) => {
    try { return await boundary.signPass(operation, async () => bytes, feeView); } catch (error) {
      if (error?.code === 'eb_operation_signed' && error.details?.artifactHash === sha(bytes)) return { ...operation, artifactHash:error.details.artifactHash };
      throw error;
    }
  };
  // The boundary's operation for a lease's transaction: the lease's operation, on the sender's lane.
  const operationOf = (lease, tx) => ({ operationId:lease.operationId, lane:lane(tx.content.from), kind:tx.content.type === 'native' ? 'native' : 'create', paidWrite:true,
    debitOs:tx.content.type === 'native' ? signedDebitOs(tx.content.transaction_fee) : '0', pinVersion:pinned.pinVersion });
  const requireOpenLease = lease => {
    if(lease.broadcastEnded) fail('network_binding_required','the lease of this broadcast has ended; bind and sign again');
  };
  // Hold the lane through confirmation and its history write. `refuseIfCancelled` looks at the cancelled payments in the same hold that saves
  // `confirm-started`, so a cancellation, which decides and saves under this lock too, comes first and refuses this confirmation, or sees
  // that record. A relay rechecks uncertain and acknowledged confirmations under that lock.
  const confirmAsStage = async (lease, tx, refuseIfCancelled, confirmOnce, accepted, ownRetained) => {
    const feeView = networkFeeCeilingOnly ? { confirmedDebitOs:feeCeilingDebitOs(tx) } : undefined;
    const confirm = async () => ({ answer:await lease.fence.hold.run(async () => boundary.dispatchPass(await withOpenCreate(journal, pinned, tx, async () => {
      const signed = await retainSigned(operationOf(lease, tx), Buffer.from(JSON.stringify(tx)), feeView);
      notifyAgreement(capability, tx);
      return signed;
    }), confirmOnce,
      { explicit:true, stage:'confirm', ...feeView, material:(answer) => accepted() ? { confirmation:answer, gasOperation:answer.response.data.gas_operation ?? null } : undefined })) });
    return laneLock(tx.content.from, async () => {
      requireOpenLease(lease);
      await refuseIfCancelled();
      if (!noRepeatUnknownConfirm) return confirm();
      await refuseUnsureConfirm(tx);
      const retained = await ownRetained();
      if (retained) return { retained };
      await refuseUnsureConfirm(tx, { acknowledged:true });
      return confirm();
    });
  };
  // Continue the retained operation only for the same unsent bytes. An acknowledged confirmation is reusable within that operation.
  const continueSignedOperation = async (lease, tx) => {
    const records=await historyOf({ lane:lane(tx.content.from),artifactHash:sha(JSON.stringify(tx)) });
    const earlier=records.find((record) => record.state === 'signed');
    if (!earlier || earlier.operationId === lease.operationId || !nothingSent(records)) return;
    const connection=lease.fence.context;
    await lease.fence.release();
    lease.operationId=earlier.operationId;
    lease.fence=await acquireLeaseFence(lease.address,earlier.operationId);
    if (!sameContext(lease.fence.context,connection)) fail('connection_changed','the connection changed before the signed bytes were confirmed');
  };
  // The artifact's records in the boundary's dispatch history, in commit order.
  const historyOf = (artifact) => createEffectHistory({ journal }).read(artifact);
  // The latest confirm-acknowledged record of an artifact, exactly as retained, or undefined. With `current`, a later
  // confirm-unknown ends it: an unknown confirmation never counts as confirmed, so the artifact has none.
  const retainedConfirmation = async (artifact, { current = false } = {}) => {
    const latest = (await historyOf(artifact)).findLast((record) => record.state === 'confirm-acknowledged' || (current && record.state === 'confirm-unknown'));
    return latest?.state === 'confirm-acknowledged' ? latest : undefined;
  };
  // A storage write's kept reference block for a caller, or nothing for a native transfer.
  const keptReferenceBlock = (row) => row.signedTransaction.content.type === 'storageProgram' ? { referenceBlock:row.storageWriteReferenceBlock ?? null } : {};
  const isPaymentEvidence = (op) => op?.metadata?.artifactKind==='SettlementEvidence' && op?.data?.phase==='pay-dem';
  // The seller's own artifact CREATE (its Listing, Vet record, commitment, delivery or delivery evidence), never payment evidence.
  const sellerArtifactCreate = (content) => Boolean(demo) && content?.type==='storageProgram'
    && content.data?.[1]?.metadata?.artifactBinding?.authority===demoDeclaration.authority && !isPaymentEvidence(content.data[1]);
  const filingBlockHash = value => typeof value==='string' && HASH.test(value) ? value : null;
  // `storageWriteTries` of such a CREATE's row: how often its same bytes were tried again, and when a send or try last started. A
  // row without exactly these two integers has no mark, and its bytes are never sent again.
  const triesOf = ({ storageWriteTries:tries }) => tries && Object.keys(tries).length===2 && [tries.count,tries.lastAt].every((value) => Number.isSafeInteger(value) && value>=0) ? tries : null;
  const conflictingFirstSend = ({ storageWriteTries:a }, { storageWriteTries:b }) => a?.count===0 && b?.count===0 && a.lastAt!==b.lastAt;
  // When the bytes of a row may go out again: the gap doubles with each try, up to a day. A last time in the future gives now, so
  // that a try can save the new time. Null when they may never go out again, as once they are closed, or the clock gives no valid timestamp.
  const nextTryAt = (row, at = now()) => {
    const tries=triesOf(row);
    if(!tries || row.storageWriteReopened || row.closing !== undefined || !RESENDABLE_STAGES.has(row.stage) || !Number.isSafeInteger(at) || at<0) return null;
    return tries.lastAt>at ? at : tries.lastAt+Math.min(RESEND_GAP_MS*2**tries.count,RESEND_GAP_MAX_MS);
  };
  // Payment evidence goes out again once at most: while the node accepted it under this profile and no second send was reserved.
  const acceptedFirstSend = (row) => row.stage==='broadcast-accepted' && row.storageWriteSubmission==='accepted' && row.storageWriteSubmissionProfile===STORAGE_WRITE_SUBMISSION_PROFILE && (row.storageWriteResends ?? 0)===0;
  // Only an own artifact reports tries. Payment evidence saves confirmation tries internally and reports a final stop.
  const keptTries = (row,intentKept) => sellerArtifactCreate(row.signedTransaction.content)
    ? { tries:{ count:triesOf(row)?.count ?? null,nextAt:intentKept ? nextTryAt(row) : null } } : isPaymentEvidence(row.signedTransaction.content.data?.[1]) && !(intentKept && acceptedFirstSend(row)) ? { noFurtherSend:true } : {};
  // The fees a signed transaction commits the sender to, in OS: the SDK's fixed gas charge plus the three fees of its
  // own signed `transaction_fee` (each a decimal OS string, or a whole-DEM number as an amount is read). The amount it
  // sends is not a fee and is not counted, and the node's fee view never enters it. `null` when any fee cannot be
  // read, which refuses the broadcast or the recovery resend.
  const signedDebitOs = (transactionFee, gasOs = SDK_GAS_OS) => {
    const fees = signedFeesOs(transactionFee);
    return fees === null ? null : String(fees + gasOs);
  };
  // The fee view `networkFeeCeilingOnly` compares with the ceiling: the sum of the three signed fees alone, or `null`
  // (refused). Neither the amount sent nor the SDK's gas charge is part of it.
  const feeCeilingDebitOs = (tx) => signedDebitOs(tx.content.transaction_fee, 0n);
  // Whether the history may hold a confirmation the node received without its answer being kept: a confirm-unknown after the
  // last acknowledgement, or a confirm-started after it whose pass was not withheld (refused before its request).
  const confirmUnsure = (records) => {
    const later = records.slice(records.findLastIndex((record) => record.state === 'confirm-acknowledged') + 1);
    return later.some((record) => record.state === 'confirm-unknown'
      || (record.state === 'confirm-started' && !later.some((other) => other.passId === record.passId && other.state === 'confirm-withheld')));
  };
  // With `noRepeatUnknownConfirm`, bytes whose confirmation may have reached the node are read back only, never confirmed again;
  // with `acknowledged`, so are bytes with any acknowledged confirmation.
  const refuseUnsureConfirm = async (tx, { acknowledged = false } = {}) => {
    if (!noRepeatUnknownConfirm) return;
    const records = await historyOf({ lane:lane(tx.content.from),artifactHash:sha(JSON.stringify(tx)) });
    if (confirmUnsure(records)) fail('eb_readback_required','confirmation outcome unknown; do not reuse these bytes');
    if (acknowledged && records.some((record) => record.state === 'confirm-acknowledged')) fail('eb_readback_required','another operation confirmed these bytes; read them back, do not reuse them');
  };
  // Whether a confirmation's fee view is absent (`null`), or names each signed fee exactly as a canonical decimal OS string.
  const feeViewIsSigned = (gasOperation, transactionFee) => gasOperation === null || FEE_MEMBERS.every((member) => {
    const fee = gasOperation?.fees?.[member];
    return canonicalDecimal(fee) && fee === signedFeeOs(transactionFee?.[member]);
  });
  // Execution projection only: nonce/timestamp may be normalized
  // by RPC, post-fork root amount/fee OS strings may be returned as safe JSON
  // numbers, and empty GCR txhash carriers may become the original hash. The
  // numeric exception is directional and path-specific: it never applies to
  // data, GCR edits or arbitrary amount-like fields, and ambiguous/unsafe
  // numeric forms remain different. This does not alter any signed or
  // confirmed bytes sent to the node.
  const canonicalDecimal = (value) => typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value);
  const projectedDecimal = (actual, expected) => Number.isSafeInteger(actual) && actual >= 0 && !Object.is(actual,-0)
    && canonicalDecimal(expected) && String(actual) === expected;
  function executedMatches(actual, expected, hash, path=[]) {
    const key=path.at(-1) ?? '';
    if (path.length === 1 && ['nonce','timestamp'].includes(key) && typeof actual === 'string' && canonicalDecimal(actual)
      && Number.isSafeInteger(expected) && expected >= 0 && actual === String(expected)) return true;
    if (path.length === 1 && key === 'amount' && projectedDecimal(actual,expected)) return true;
    if (path.length === 2 && path[0] === 'transaction_fee' && ['network_fee','rpc_fee','additional_fee'].includes(key)
      && projectedDecimal(actual,expected)) return true;
    if (path.length === 3 && path[0] === 'gcr_edits' && /^(?:0|[1-9][0-9]*)$/.test(path[1])
      && key === 'txhash' && expected === '' && actual === hash) return true;
    if (actual === expected) return true;
    if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object' || Array.isArray(actual) !== Array.isArray(expected)) return false;
    const a=Object.keys(actual).sort(), b=Object.keys(expected).sort();
    return JSON.stringify(a) === JSON.stringify(b) && b.every((k) => executedMatches(actual[k],expected[k],hash,[...path,k]));
  }
  // The answer's content for these comparisons. A reference block the node returns in `attrs`, beside the content, is put
  // in only when the transaction hash and the retained sender's signature prove that value was signed. `kept` is the retained signed
  // transaction: its signature is read in the one form the wallet made it in, whatever block lists it. A payment's form is also read
  // from the node: without a clear answer nothing is proved. Under a selected profile the bare hash is no form.
  const signedBare=({hash,content,signature})=>!activeRig() && verifyDemosSignature({address:content.from,message:hash,signature:signature?.data});
  const keptMessage=async(kept)=>{
    if(signedBare(kept)) return kept.hash;
    const chainId=(await node('getNetworkInfo',{}))?.chainId;
    return Number.isSafeInteger(chainId) && chainId>=0 ? `${SIGNATURE_DOMAIN_PREFIX}${chainId}:${kept.hash}` : null;
  };
  const comparedContent=(tx,content,kept,hash,read=node)=>withSignedReferenceBlock({ hash,sender:kept.content.from,
    signedContent:kept.content,content,transaction:tx,signedMessage:async()=>{
      if(kept.content.type==='storageProgram') return keptMessage(kept);
      const prefix=await readTransactionSignaturePrefix(read,tx.blockNumber);
      if(prefix===null) return null;
      return signedBare(kept)?hash:prefix+hash;
    } });
  const nativeExecutionMatches=async(tx,kept,hash,read=node)=>executedMatches(await comparedContent(tx,tx.content,kept,hash,read),kept.content,hash);
  // Whether the node's body of the retained payment `hash` is of its signed bytes, whatever status it has. A read only: nothing is stored.
  const retainedBodyMatches=(issued,hash,tx,signal)=>sourceRead(signal,async()=>{
    await makeBinder(false,signal).recover(issued.networkBinding);
    const read=(message,data)=>node(message,data,{signal});
    return tx?.hash===hash && nativeExecutionMatches(tx,issued.signedTransaction,hash,read);
  });
  async function storageExecutionMatches(tx,kept,hash,binding){
    const actual=tx.content,expected=kept.content;
    const retainedBinding=typeof expected?.network==='string'&&expected.network.length>0&&expected.network===pinned.network
      &&typeof expected?.chainIdentity==='string'&&expected.chainIdentity.length>0&&expected.chainIdentity===pinned.chainIdentity
      &&binding?.network===pinned.network&&binding?.chainIdentity===pinned.chainIdentity;
    if(!retainedBinding)return false;
    const hasNetwork=Object.hasOwn(actual??{},'network'),hasChainIdentity=Object.hasOwn(actual??{},'chainIdentity');
    // Node2's confirmed storageProgram projection omits this exact pair. Restore
    // it only in a comparison copy after the fresh binder has recovered the
    // same active admission. Partial omission and every other difference stay
    // visible to the SDK matcher; retained and fetched bytes are untouched.
    const comparison=!hasNetwork&&!hasChainIdentity?{...actual,network:expected.network,chainIdentity:expected.chainIdentity}:actual;
    const compared=await comparedContent(tx,comparison,kept,hash);
    return compared!==null&&demosTransactionContentMatches(expected,compared,hash);
  }
  const readProgram=(to) => fetchBoundedJson(`${new URL(pinned.endpoint).origin}/storage-program/${to}`,{fetchImpl,timeoutMs,maxBytes:1024*1024,expectedOrigin:new URL(pinned.endpoint).origin});
  // Whether the balance entries of the included payment take the amount from the payer and give it to the payee. The node's entries are the
  // signed ones by then (nativeExecutionMatches), so the signed form is read. A transfer to the own account pays nobody.
  function paymentDebited(tx,{ signedTransaction:{ content } }) {
    const { payer,nonce,to,amountOs }=nativeTransferTerms(content);
    if(payer!==null && payer===to) return true;
    return payDemConfirmedTotalDebitOs({ ...tx,content },{ txHash:tx.hash,nonce,blockNumber:tx.blockNumber,payer,payee:to,amountOs })!==null;
  }
  // Whether the payment must show those entries: a two-sided one must, and so must any payment at a number a two-sided order holds and one
  // whose saved order cannot be read. An ordinary payment is judged by its reader, as in Phase 0. With no store bound there is no order
  // to read, so the build decides.
  async function debitRequired(address,{ nonce,signedTransaction:{ content } }) {
    if(!paymentStoreBound(capability)) return TP1_PROFILE_REVISION!=='TP-1';
    try { return await twoSidedPayment(capability,address,await identityOf(content)) || paymentLaneHeld(capability,address,nonce); }
    catch { return true; }
  }
  async function inclusionReceipt(address,hash,r,binding,status,body) {
    const tx=body === undefined ? await node('getTxByHash',{ hash }) : body, block=await node('getBlockByNumber',{ blockNumber:status.blockNumber });
    const create=r.signedTransaction.content.type==='storageProgram';
    const included=tx?.hash===hash&&tx.status==='confirmed'&&tx.blockNumber===status.blockNumber&&includedInBlock(block,hash,status.blockNumber);
    if (!included || !(await (create?storageExecutionMatches(tx,r.signedTransaction,hash,binding):nativeExecutionMatches(tx,r.signedTransaction,hash)))) fail('readback_unverified','the included native transfer differs from the retained original signed transaction');
    if(!create && !paymentDebited(tx,r) && await debitRequired(address,r)) fail('readback_unverified','the balance entries of the included payment do not show that the payer paid the amount to the payee');
    if(create){
      const c=r.signedTransaction.content,op=c.data[1];
      const native=await readProgram(c.to);
      // Node2's public storage-object projection may omit both transaction
      // provenance fields. This is accepted only as a pair after the
      // admitted status/tx/block/full signed CREATE checks above. A rich
      // projection remains exact; partial omission and wrong present
      // values stay fail-closed. Fetched and retained bytes are untouched.
      const hasCreatedByTx=Object.hasOwn(native??{},'createdByTx'),hasInteractionTxs=Object.hasOwn(native??{},'interactionTxs');
      const creationProvenance=(!hasCreatedByTx&&!hasInteractionTxs)||(hasCreatedByTx&&hasInteractionTxs&&native.createdByTx===hash&&Array.isArray(native.interactionTxs)&&native.interactionTxs.includes(hash));
      if(native?.success!==true || native.owner!==address || native.storageAddress!==c.to || native.programName!==op.programName || !creationProvenance
        || canonicalize(native.data)!==canonicalize(op.data) || canonicalize(native.metadata)!==canonicalize(op.metadata)) fail('readback_unverified','the native Agreement CREATE/provenance differs from its original signed bytes');
    }
    const blockHash=sellerArtifactCreate(r.signedTransaction.content) ? filingBlockHash(block.hash) : block.hash ?? null;
    const receipt={ hash,nonce:r.nonce,blockNumber:status.blockNumber,blockHash,
      payer:r.signedTransaction.content.from,payee:r.signedTransaction.content.to,amount:r.signedTransaction.content.amount,
      network:pinned.network,chainIdentity:pinned.chainIdentity,attribution:'tuple-only',finality:'not-established',commitmentOnChain:false };
    return receipt;
  }
  // A failed storage CREATE applies nothing. This read never resends, re-makes or releases it.
  // The body must name this hash, sit in the status block when the status
  // names one, and match the retained signed bytes; otherwise it differs.
  // The named confirmed block is then read and must list the hash. A block that
  // cannot be read, or does not list it, leaves the write pending, not failed.
  async function failedStorageWrite(hash,r,binding,status,tx,intentKept,noteBlock) {
    if(tx.hash!==hash || !validInclusionHeight(tx.blockNumber) || (status.blockNumber!==undefined && status.blockNumber!==tx.blockNumber)
      || !(await storageExecutionMatches(tx,r.signedTransaction,hash,binding))) fail('readback_unverified','the failed storage write differs from the retained signed transaction');
    const block=await node('getBlockByNumber',{ blockNumber:tx.blockNumber }).catch(() => null);
    if(!includedInBlock(block,hash,tx.blockNumber)) return { disposition:'pending',hash,nonce:r.nonce,noResend:true,...keptReferenceBlock(r),...keptTries(r,intentKept) };
    noteBlock?.(block);
    return storageFailureAnswer(tx,hash,r.nonce);
  }
  async function otherSignedWrite(address,r,atNumber,required) {
    const own=nativeTransferTerms(r.signedTransaction.content),may=(a,b)=>a===null || b===null || a===b;
    const clashes=(content)=>{
      const number=nodeProjectedNonce(content?.nonce),terms=nativeTransferTerms(content);
      return number===null || number===r.nonce || (number>r.nonce && terms!==null && may(terms.to,own.to) && may(terms.amountOs,own.amountOs));
    };
    const entries=await journal.entries(),intents=new Map(entries);
    const sameNumberEnded=(row,tx)=>{
      const saved=intents.get(intent(tx.hash)),terms=nativeTransferTerms(tx.content);
      if(row.hash!==tx.hash || row.nonce!==r.nonce || row.networkBinding?.pinVersion!==pinned.pinVersion || saved?.stage!==row.stage)return false;
      atNumber.push(row);
      return row.stage==='observed' ? !may(terms.to,own.to) || !may(terms.amountOs,own.amountOs) : provenEnd(row,tx,pinned,r.nonce);
    };
    for(const [key,row] of entries){
      if(!key.startsWith('devnet/native-') || row?.hash===r.hash)continue;
      const content=row?.signedTransaction?.content,bound=row?.networkBinding;
      if(!content){ if(key.startsWith(intent('')))return true; continue; }
      if(content.from!==address || (bound && (bound.network!==pinned.network || bound.chainIdentity!==pinned.chainIdentity)))continue;
      if(!clashes(content))continue;
      if(content.type==='native' && ((key.startsWith(intent('')) && key!==intent(row.hash))
        || !sameNumberEnded(row,row.signedTransaction)))return true;
      if(!await endedAtNumber({journal,pins:pinned,fateReads},r.nonce,row.signedTransaction))return true;
    }
    const records=await createEffectHistory({ journal }).readLane({ lane:lane(address) });
    for(const record of records){
      if(record.state!=='signed')continue;
      let tx;
      try { tx=decodeSignedTransaction(record.bytes); } catch { return true; }
      if(tx?.hash!==r.hash && clashes(tx?.content) && !await endedAtNumber({journal,pins:pinned,fateReads},r.nonce,tx,record)){
        if(r.failure?.supersededByHash!==undefined || !await cancelledAtNumber({ records, record, transaction:tx, pins:pinned, payment:r.signedTransaction,
          termsOf:nativeTransferTerms, cancellations:retainedCancellations(intents.get(cancelledKey(address))) }))return true;
        required.usedByFailure=true;
      }
    }
    return false;
  }
  // Read the same failed payment again under the rule for its block.
  async function failedForGood(r,status,binding) {
    const { hash }=r,info=failedInBlock(status) ? await node('getNetworkInfo',{}) : null;
    if(!neverAppliesAgain(info,status.blockNumber))return null;
    const again=await readStatus(hash),tx=await node('getTxByHash',{hash});
    const same=failedInBlock(again) && again.blockNumber===status.blockNumber && tx?.hash===hash && tx.status==='failed' && tx.blockNumber===status.blockNumber
      && await nativeExecutionMatches(tx,r.signedTransaction,hash) && (await context()).connectionId===binding.connectionId;
    return same ? { info,blockHash:tx.blockHash } : null;
  }
  const listedInBlock=async(hash,blockNumber,failure)=>{
    const block=await node('getBlockByNumber',{blockNumber}).catch(()=>null);
    return includedInBlock(block,hash,blockNumber) && (!failure?.blockHash || (blockNumber===failure.blockNumber && block.hash===failure.blockHash));
  };
  const missingBuild = row => row.closing?.block && row.closing.build === undefined;
  function heldWithoutBuild({ hash, nonce }) {
    return noteHeld({ disposition:'pending',hash,nonce,noResend:true,reason:MISSING_CLOSING_BUILD },
      { code:FATE_UNPROVEN,cause:new Error(MISSING_CLOSING_BUILD) });
  }
  async function releaseFailedPayment({ address,r,status,binding,latest,used=false }) {
    const { hash }=r,atNumber=[],required=used?{usedByFailure:true}:{},match=await otherSignedWrite(address,r,atNumber,required) ? null : await failedForGood(r,status,binding);
    if(match===null){
      if(!(await listedInBlock(hash,status.blockNumber)))return {disposition:'pending',hash,nonce:r.nonce,noResend:true};
      return {disposition:'failed',hash,nonce:r.nonce,noResend:true,resolved:false};
    }
    const block=await node('getBlockByNumber',{blockNumber:status.blockNumber});
    if(!includedInBlock(block,hash,status.blockNumber) || typeof block.hash!=='string' || !HASH.test(block.hash))fail('readback_unverified','the failed native transfer needs a confirmed block and its hash');
    const { info,blockHash }=match,usesNumber=failureUsesNumber(info,status.blockNumber);
    // Before saving the first intent, check the wallet fence and read the block listing a second time.
    if(r.stage===undefined && ((blockHash!==undefined && blockHash!==block.hash)
        || (usesNumber && !await onlyWriteAtNonce(node,{address,nonce:r.nonce,hash,blockNumber:status.blockNumber}))
        || nonceFromNode(await node('getAddressNonce',{address}))!==(usesNumber ? r.nonce : r.nonce-1)
        || !await listedInBlock(hash,status.blockNumber,{blockNumber:status.blockNumber,blockHash:block.hash})))
      return {disposition:'pending',hash,nonce:r.nonce,noResend:true};
    const saved=r.closing?.failure ?? r.failure;
    if(saved?.blockHash && (saved.blockNumber!==status.blockNumber || saved.blockHash!==block.hash))return {disposition:'pending',hash,nonce:r.nonce,noResend:true};
    await checkRoute(info);
    const end=await confirmedFailure(info,block,atNumber,binding,{node,context,recover:binder.recover});
    if(!end || (required.usedByFailure && !end.usedByFailure))return {disposition:'failed',hash,nonce:r.nonce,noResend:true,resolved:false};
    const user=r.failure?.supersededByHash,proof={blockNumber:status.blockNumber,blockHash:block.hash,nonceFence:r.nonce-1,...end};
    // Keep a named transfer for the purchase check, alongside the payment's own proof.
    const build=closingVersion(info),forks=closingForks(info,r.signedTransaction.content.reference_block,r.closing?.forks);
    if(missingBuild(r)) return heldWithoutBuild(r);
    if(!forks || (r.closing?.block && r.closing.build!==build)) return {disposition:'pending',hash,nonce:r.nonce,noResend:true};
    const closing={...r.closing,build,forks,block:{number:block.number,hash:block.hash},...(user===undefined?{}:{failure:proof})};
    const failed={...r,stage:'failed',failure:user===undefined?proof:r.failure,closing,networkBinding:binding};
    await retain(intent(hash),failed,() => checkRoute());
    if(latest?.hash===hash)await retain(lane(address),failed,() => checkRoute());
    return {disposition:'failed',hash,nonce:r.nonce,noResend:true,resolved:true,...(end.usedByFailure?end:{neverExecuted:true}),...(user===undefined?{}:{consumedByHash:user})};
  }
  const interruptsReadback = error => isPurchaseStoreFailure(error) || isHostStopRefusal(error) || error?.code === 'profile_not_admitted' || error?.code === 'journal_error';
  // The signed write `hash` of `address` when the lane's whole dispatch history shows no possible send of it, or passes `unsentBy`; else null.
  // The native-only capability knows payments alone. The lane is one chain's, so bytes signed under an earlier pin version count too.
  async function unissuedWrite(address,hash,unsentBy=(records) => isSignedHeldSendHistory(records,0) || classifyDispatchHistory(records).status==='never-transmitted' || stoppedAtItsRows(records)) {
    const records=await createEffectHistory(paymentJournalReader({ journal })).readLane({ lane:lane(address) }).catch(error => { if(interruptsReadback(error?.cause)) throw error.cause; return []; });
    const passes=new Map(), operations=new Map();
    let found;
    for(const record of records) {
      const { operationId,artifactHash,passId,state,bytes }=record,key=`${artifactHash}/${passId}`;
      if(typeof operationId!=='string' || !operationId || (operations.has(operationId) && operations.get(operationId)!==artifactHash)) return null;
      operations.set(operationId,artifactHash);
      if(state!=='signed') {
        if(passes.get(key)!==operationId) return null;
        continue;
      }
      let tx;
      try { tx=decodeSignedTransaction(bytes); } catch { return null; }
      if(sha(JSON.stringify(tx))!==artifactHash || Buffer.from(JSON.stringify(tx)).toString('base64')!==bytes || tx?.content?.from!==address || !Number.isSafeInteger(tx.content.nonce)) return null;
      passes.set(key,operationId);
      if(tx.hash!==hash) continue;
      if(sha(JSON.stringify(tx.content))!==hash || (found && found.artifactHash!==artifactHash)) return null;
      found={ tx,artifactHash };
    }
    if(!found) return null;
    const history=records.filter(entry=>entry.artifactHash===found.artifactHash);
    if(!unsentBy(history)) return null;
    const { tx }=found;
    return tx.content.type==='native' || (agreement && tx.content.type==='storageProgram') ? { hash,nonce:tx.content.nonce,signedTransaction:tx,storageWriteReferenceBlock:highestConfirmation(history) } : null;
  }
  // Older writers could save the answer on the intent before updating the lane.
  const splitAnswer=(r,latest) => latest?.stage==='broadcast-started' && ['broadcast-accepted','broadcast-answered'].includes(r.stage);
  // Only a matching history supplies the broadcast payment's confirmation height.
  async function broadcastPayment(r,latest,stage=r.stage) {
    const tx=r.signedTransaction, hash=r.hash;
    if(latest?.hash!==hash || (latest.stage!==r.stage && !splitAnswer(r,latest)) || latest.nonce!==r.nonce || tx.content.nonce!==r.nonce || tx.signature?.type!=='ed25519' || !tx.signature.data
      || JSON.stringify(latest.signedTransaction)!==JSON.stringify(tx) || latest.networkBinding?.chainIdentity!==pinned.chainIdentity
      || latest.networkBinding?.network!==pinned.network || latest.networkBinding.pinVersion!==r.networkBinding.pinVersion || (latest.closing?.block && canonicalize(latest.closing)!==canonicalize(r.closing))) return false;
    let refused=false;
    const signed=await unissuedWrite(tx.content.from,hash,records=>{
      const last=records.at(-1)?.state;
      refused=last==='dispatch-withheld';
      if(JSON.stringify({ ...latest,stage:r.stage })!==JSON.stringify(r)) {
        if(latest.stage!==r.stage || !interruptedClose(latest,r,pinned,r.nonce)
          || (r.storageWriteReferenceBlock ?? null)!==highestConfirmation(records)) return false;
      }
      return completePaymentPasses(records,answer=>acceptsConfirmation(answer,tx),stage,{ forWindowProof:true });
    });
    return JSON.stringify(signed?.signedTransaction)===JSON.stringify(tx) ? { ...signed,refused } : null;
  }
  const finalEnd=(r,proof=closedEnd(r)) => ({ disposition:'failed',hash:r.hash,nonce:r.nonce,noResend:true,resolved:proof!==null,...proof });
  // A verified closing block. Only bytes proven never sent may close at the end of their own execution window.
  async function confirmedHead(first,neverSent=false) {
    const head=await node('getLastBlockNumber',{});
    if(!Number.isSafeInteger(head) || head<first) return null;
    const number=neverSent ? first : head;
    const block=await node('getBlockByNumber',{ blockNumber:number });
    return block?.number===number && block.status==='confirmed' && HASH.test(block.hash ?? '') ? { number,hash:block.hash } : null;
  }
  // The reads of the shared proof, over this transport's connection. `failedBody` is the node's record that the write failed, as
  // failedStorageWrite just checked it; any other failed record proves nothing.
  const fateReads=(failedBody,build) => ({
    ...proofReads,
    call:async(message,data,signal) => {
      const answer=await raw({ method:'nodeCall',params:[{ message,data }] },{},{ signal });
      if(message==='getNetworkInfo' && closingVersion(answer?.response)!==build) fail('readback_unverified','the node build differs from the closing block');
      if(message==='getTransactionStatus' && answer?.response?.state==='included' && !verifiedInclusion(answer.response)) fail('readback_unverified','the inclusion is not committed');
      return answer;
    },
    connection:async() => (await context()).connectionId,
    failedMatches:(record) => failedBody!==null && canonicalize(record)===canonicalize(failedBody),
  });
  // A write that was signed and never sent, by its own row.
  const unsentRow=(r) => r.stage==='failed' && (withheldRow(r) || r.failure?.unsent===true);
  const supersededRow=(r) => r.stage==='failed' && r.failure?.supersededByHash!==undefined;
  // Save the closing mark first. A CREATE needs its signed window and a clear address. Record any missing evidence in why.error.
  async function closeUnrun(address,r,latest,binding,{ changes={},failedBody=null,broadcast=false,fresh=false,replacing,verify,retirement,why={} }={}) {
    let row=r,saved=null;
    const { content }=row.signedTransaction,native=content.type==='native',reproved=supersededRow(row) || (native && row.stage==='failed' && !unsentRow(row));
    // A row at `failed` frees its lane, so without its own proof it is saved there only when the lane already says so.
    const opens=() => r.stage==='failed' && !unsentRow(r) && latest?.stage!=='failed' && closedEnd(row)===null;
    const mark=block=>({ block,...(broadcast ? { stage:r.stage } : {}) });
    const unproven=(message) => Object.assign(new Error(message),{ code:FATE_UNPROVEN,cause:new Error(message) });
    try {
      const unsent=changes.failure?.unsent || unsentRow(row);
      if(unsent && !native && !changes.failure?.unsent && JSON.stringify((await unissuedWrite(address,r.hash))?.signedTransaction)!==JSON.stringify(r.signedTransaction)) return null;
      if((unsent || reproved) && (row.nonce!==content.nonce || row.hash!==row.signedTransaction.hash || sha(JSON.stringify(content))!==row.hash)) return null;
      // A replacement checks the saved pair and original dispatch stage before proving the candidate block.
      const proofRow=broadcast ? await broadcastPayment(replacing ?? row,latest,replacing?.closing.stage) : row;
      if(!proofRow || (broadcast && content.data?.[1]?.nativeOperation!=='send')) return null;
      const checkClosing = async () => {
        await retirement?.checkDelivery?.();
        if (await checkRoute() !== binding.connectionId) throw unproven('the proof connection changed');
      };
      const save=async(more) => {
        const before=saved ? row : replacing ?? row;
        row={ ...row,...more };
        // An unsent intent may already have repaired the lane in this read.
        // Check for its block before renewing the intent alone, keeping latest for the pair comparison.
        const renewPair=renew && latest?.hash===row.hash &&
          Boolean(latest.closing?.block || (await paymentRow(lane(address)))?.closing?.block);
        if(renewPair && (opens() || (verify && row.stage==='failed'))) throw unproven('the lane cannot take the new closing block');
        if(renew ? renewPair : broadcast || (native && replacing && withheldRow(replacing))) {
          // Compare the interrupted pair first, then both copies of each closing mark.
          await checkClosing();
          await paymentJournalCall(() => saveBroadcastRows(journal,intent(row.hash),lane(address),row,JSON.stringify({ lane:saved ?? latest,intent:before }),checkClosing,renewPair));
        } else {
          await retain(intent(row.hash),row,checkClosing);
          if(!renew && latest?.hash===row.hash && !(verify && row.stage==='failed') && !opens()) await retain(lane(address),row,checkClosing);
        }
        saved=row;
      };
      const referenceBlock=reproved || unsent || !native
        ? await highestConfirmedForHash(paymentJournalReader({ journal }).journal,lane(address),row.hash,proofRow.storageWriteReferenceBlock)
        : proofRow.storageWriteReferenceBlock;
      const ref=Number.isSafeInteger(referenceBlock) && referenceBlock!==row.storageWriteReferenceBlock ? { storageWriteReferenceBlock:referenceBlock } : {};
      const last=lastRunBlock(content.reference_block,referenceBlock);
      if(last===null) throw unproven(`the signed write ${row.hash} names no reference block, so it stays held`);
      const unanswered=native && (unsent || row.closing?.head!==undefined) && await unissuedWrite(address,row.hash,unansweredConfirmation);
      if(row.closing?.head!==undefined && !unanswered) return null;
      if(unanswered && row.closing && (!unansweredClose(row.closing,last) || row.storageWriteReferenceBlock!==content.reference_block)) return null;
      if(!binding.connectionId || (await context()).connectionId!==binding.connectionId) return null;
      const info=await node('getNetworkInfo',{});
      if(!namesReferenceBlockRule(info)) throw unproven(`the node build ${referenceBlockWindow(info).version ?? 'is unknown and'} names no last block for a signed write, so ${row.hash} stays held there`);
      const build=closingVersion(info);
      // An unanswered confirmation keeps its first head and the build that qualified it.
      if(unanswered && row.closing && row.closing.build!==build) return null;
      const renew=row.closing?.block && canReclose(row.closing.build,build);
      // A new window reads the fork facts again. A block saved without them stays held.
      const forks=closingForks(info,content.reference_block,renew ? undefined : row.closing?.forks ?? (row.closing?.block ? null : undefined));
      if(!forks) throw unproven(`the node or the saved closing block does not name both fork facts, so ${row.hash} stays held`);
      if(!row.closing?.block || row.closing.block.number<last || renew) {
        if(replacing) return null;
        if(row.closing?.block && row.closing.build!==build && !renew) return null;
        const floor=renew ? Math.max(last,row.closing.block.number+1) : last;
        const seen=await confirmedHead(floor);
        if(!seen) return null;
        if(unanswered) {
          // The lane lock covers both the intent read and the first mark. Later reads keep its head and build.
          const closing={ ...(row.closing ?? { ...mark(null),head:seen.number,build }),forks };
          if(!unansweredClose(closing,last) || closing.build!==build || seen.number<closing.head
            || closingVersion(await node('getNetworkInfo',{}))!==build || (await context()).connectionId!==binding.connectionId) return null;
          await save({ ...changes,storageWriteReferenceBlock:content.reference_block,networkBinding:binding,
            closing:row.closing ? { ...closing,block:seen } : closing });
          return saved;
        }
        if(verify) await verify();
        if(!row.closing) await save({ ...changes,...ref,networkBinding:binding,closing:mark(null) });
        const held=(unsent || supersededRow(row)) && await unissuedWrite(address,row.hash,
          records=>isSignedHeldSendHistory(records,0) || classifyDispatchHistory(records).status==='never-transmitted');
        const block=await confirmedHead(floor,!renew && Boolean(held) && !(native && latest?.nonce===row.nonce && latest.hash!==row.hash) && JSON.stringify(held.signedTransaction)===JSON.stringify(row.signedTransaction));
        if(block && closingVersion(await node('getNetworkInfo',{}))===build && (await context()).connectionId===binding.connectionId)
          await save({ ...ref,closing:{ ...mark(block),build,forks } });
        return saved;
      }
      if(broadcast && !latest.closing?.block) await save({});
      // Older payments have no dispatch stage. A replacement still needs
      // the final status, body and build check after reading history.
      const recheckPayment = broadcast || (native && (Boolean(unanswered) || replacing !== undefined));
      await proveNeverExecuted({ fresh,sellerWrite:sellerArtifactCreate(content),buyerPayment:recheckPayment,hash:row.hash,nonce:row.nonce,signedReference:content.reference_block,referenceBlock,closingBlock:row.closing.block,
        address,pins:pinned,reads:fateReads(failedBody,row.closing.build),signal:closing.signal });
      const other=native ? null : await writeAtAddress(() => readProgram(content.to),{ hash:row.hash,storageAddress:content.to });
      if(other?.sameLogicalAddress) throw unproven(`the storage address of the signed write ${row.hash} has the program of ${other.numberUsedBy ?? 'another write'}, so it stays held`);
      // The connection still answers for the same chain after the last read of the proof.
      if((await binder.recover(binding)).connectionId!==binding.connectionId) throw unproven('the connection changed during the proof');
      // The refusal never proves a broadcast. Only after the full scan can it
      // retain the same never-transmitted end as a completed withheld pair.
      const withheldEnd=broadcast && proofRow.refused ? { closing:{ block:row.closing.block,build:row.closing.build,forks } } : {};
      await save({ ...changes,...ref,...withheldEnd,networkBinding:binding,stage:'failed',failure:verify ? await verify() : { blockNumber:row.closing.block.number,nonceFence:row.nonce-1 } });
    } catch(error) { if(interruptsReadback(error)) throw error; if(interruptsReadback(error?.cause)) throw error.cause; if(error?.code?.startsWith('journal')) throw error; why.error=error; }
    return saved;
  }
  const recordActiveDomain = async (b, before, kept = signatureDomainEvidence) => {
    const { chainId, connection, info } = await readSignatureDomain({ record:false }), after = await b.beforeBroadcast(before);
    if (!sameContext(after, before) || !sameContext(after, connection)) fail('connection_changed', 'the connection changed before the domain was recorded');
    if (chainId === null || Object.is(chainId, -0)) { if (activeRig()) fail('signature_domain_malformed', 'the signature domain is not active for the selected profile'); return info; }
    const d = journalDomains.get(journal) ?? new Map();
    journalDomains.set(journal, noteDomain(kept?.chainId != null && sameContext(kept.connection, after) && kept.chainId !== chainId ? noteDomain(d, after.chainIdentity, kept.chainId) : d, after.chainIdentity, chainId));
    return info;
  };
  const loadActiveDomain = async (before) => {
    try { await recordActiveDomain(makeBinder(false), before); }
    catch (error) { if (interruptsReadback(error)) throw error; }
  };
  async function readback(address, hash, writeProof, failedNonceFence, consumedByHash, closingPair, keepUsed) {
    if (!ADDRESS.test(address ?? '') || !HASH.test(hash ?? '')) fail('invalid_params','a public native writer and hash are required');
    await checkRoute();
    return fenced(() => paymentJournalLock({ withWalletLock:laneLock },address,async () => {
      await checkRoute();
      const retainChecked = (key,row,delivery) => retain(key,row,async () => {
        if (delivery) await delivery();
        await checkRoute();
      });
      await clearDeadReservationLock(address);
      const latest=await paymentRow(lane(address)),kept=await paymentRow(intent(hash));
      if (closingPair && (JSON.stringify(kept)!==JSON.stringify(closingPair.intent) || JSON.stringify(latest)!==JSON.stringify(closingPair.laneRow)))
        fail('readback_unverified','the retained payment changed before closing');
      const retirement=agreement && writeProof && await retiringAgreement(writeProof,{ journal,address,hash,kept,latest,consumedByHash,unissuedWrite });
      let r=kept ?? (latest?.hash === hash ? latest : retirement?.record);
      const order=failedAgreementReads.get(writeProof);
      if(order) network.assertWrite();
      if(order && (!agreement || !kept || consumedByHash!==undefined || r.hash!==order.plan.authorizedTransaction.hash)) fail('readback_unverified','the claimed CREATE needs its original intent');
      const unissued=r || consumedByHash!==undefined ? null : await unissuedWrite(address,hash);
      if (unissued) {
        const changes={ stage:'failed',failure:{ unsent:true },...(sellerArtifactCreate(unissued.signedTransaction.content) ? { storageWriteTries:{ count:0,lastAt:now() } } : {}) };
        const binding=await binder.bind();
        // A direct payment read can arrive without a prior purchase lookup.
        // Check the hash before creating an unsent mark, even without an intent.
        if(changes.storageWriteTries || unissued.signedTransaction.content.type==='native') {
          const status=await readStatus(hash,undefined,unissued);
          if(verifiedInclusion(status)) {
            const receipt=await inclusionReceipt(address,hash,unissued,binding,status);
            await retainChecked(intent(hash),{ ...unissued,stage:'observed',receipt,networkBinding:binding });
            return { disposition:'included',receipt,noResend:true };
          }
          if(agreement && unissued.signedTransaction.content.type==='native' && failedInBlock(status)
              && Number.isSafeInteger(failedNonceFence) && failedNonceFence>=0 && unissued.nonce===failedNonceFence+1) {
            // As for a saved intent, record a held lane's used number before trying to close the payment.
            let used=false;
            if(keepUsed!==undefined || paymentLaneHeld(capability,address,unissued.nonce)) {
              if(typeof keepUsed!=='function') return { disposition:'pending',hash,nonce:unissued.nonce,noResend:true };
              const nonce=nonceFromNode(await node('getAddressNonce',{address}));
              used=nonce>failedNonceFence;
              if(used) await keepUsed(nonce);
            }
            return releaseFailedPayment({ address,r:unissued,status,binding,latest,used });
          }
          if(status?.state!=='unknown') return { disposition:'pending',hash,nonce:unissued.nonce,noResend:true };
        }
        const closed=await closeUnrun(address,unissued,latest,binding,{ changes });
        if(closed) return closedEnd(closed) ? finalEnd(closed) : { disposition:'pending',hash,nonce:closed.nonce,noResend:true };
      }
      if (!r || r.hash !== hash || r.signedTransaction?.content?.from !== address) fail('not_issued','this hash is not the retained native transfer by this writer');
      // A two-sided handoff requires proof for its own hash, even if the number is taken.
      if(consumedByHash!==undefined && r.signedTransaction.content.type==='native' && paymentLaneHeld(capability,address,r.nonce))
        fail('readback_unverified','another transaction cannot resolve a payment');
      if(latest?.hash===hash && latest.closing!==undefined && r.closing===undefined) fail('readback_unverified',
        missingBuild(latest) ? MISSING_CLOSING_BUILD : 'the wallet holds a closing mark absent from the intent');
      const sameLane=latest?.hash===hash;
      if(missingBuild(r) || (sameLane && missingBuild(latest))) return heldWithoutBuild(r);
      if(!validClosing(r.closing) || (sameLane && (!validClosing(latest.closing) ||
         (latest.closing?.block && (!r.closing?.block || latest.closing.build!==r.closing.build)))))
        return {disposition:'pending',hash,nonce:r.nonce,noResend:true};
      if(!agreement && r.signedTransaction.content.type!=='native') fail('native_only','the native-only capability does not read or release Agreement CREATE');
      const lostArtifact=sellerArtifactCreate(r.signedTransaction.content);
      // Disputed send times rule out a retry, but the chain can still settle this hash.
      const conflictingTimes=lostArtifact && sameLane && kept && conflictingFirstSend(kept,latest);
      const retryIntent=Boolean(kept) && !conflictingTimes;
      const commitment=lostArtifact && r.signedTransaction.content.data[1].metadata.artifactKind==='FinalityCommitmentRecord';
      if(r.failure?.supersededByHash!==undefined && r.signedTransaction.content.type==='storageProgram' && !retirement) {
        const signed=await unissuedWrite(address,hash);
        if(signed && JSON.stringify(signed.signedTransaction)!==JSON.stringify(r.signedTransaction)) return {disposition:'pending',hash,nonce:r.nonce,noResend:true};
        if(signed && !commitment) r={...r,failure:{unsent:true}};
      }
      // The transaction that holds the number decides nothing here: `consumedByHash` is checked, and the retained bytes are read back by their own hash.
      if(consumedByHash!==undefined){
        if(!agreement || (lostArtifact ? r.stage!=='failed' && !triesOf(r) : r.signedTransaction.content.type!=='native') || !HASH.test(consumedByHash ?? '') || consumedByHash===hash || !Number.isSafeInteger(r.nonce) || r.nonce<0)fail('invalid_params','supersession requires a different native hash at the retained nonce');
        if(r.stage==='observed')fail('readback_unverified','an observed intent cannot be superseded');
      }
        const binding=await binder.recover(r.networkBinding);
        const reads={pins:pinned,binding,context,node,readStatus,failedInBlock,verifiedInclusion,failedStorageWrite,kept};
        if(order) return releaseFailedAgreement(order,{ ...reads,journal,row:r,latest,closeUnrun,fateReads,fetchImpl,timeoutMs,failedOwnerList:failedOwnerList(binding.connectionId),recover:()=>binder.recover(r.networkBinding),
          checkRoute,saveIntent:row=>retain(intent(hash),row,() => checkRoute()),saveLane:row=>retain(lane(address),row,() => checkRoute()) });
        if(r.stage==='failed' && r.signedTransaction.content.data?.[1]?.metadata?.artifactKind==='Agreement'
          && typeof r.failure?.usedByFailure==='boolean') return readFailedAgreement(r,reads);
        // A conflicting unsent mark cannot release a broadcast lane. The chain can still prove inclusion.
        const nativeUnsent=unsentRow(r) && r.signedTransaction.content.type==='native';
        let inclusionOnly=nativeUnsent && sameLane && RESENDABLE_STAGES.has(latest.stage);
        if(nativeUnsent && withheldRow(r) && latest?.stage==='broadcast-started') {
          const matches=sameLane && latest.failure===undefined && latest.closing===undefined && buyerPayment(latest)
            && canonicalize(r)===canonicalize({ ...latest,stage:'failed',failure:{ withheld:true } })
            && JSON.stringify(r.signedTransaction)===JSON.stringify(latest.signedTransaction);
          let singleRefusal=false;
          const signed=matches && await unissuedWrite(address,hash,records=>{
            singleRefusal=records.at(-1)?.state==='dispatch-withheld' && records.filter(record=>record.state==='dispatch-started').length===1;
            return interruptedWithholdHistory(records,pinned.pinVersion);
          });
          inclusionOnly=JSON.stringify(signed?.signedTransaction)!==JSON.stringify(r.signedTransaction);
          // Only a single durable refusal can repair the failed lane before the window proof.
          if(!inclusionOnly && !singleRefusal) {
            const checkPair = async () => {
              if (await checkRoute() !== binding.connectionId) fail('readback_unverified','the proof connection changed');
            };
            await checkPair();
            await paymentJournalCall(() => saveBroadcastRows(journal,intent(hash),lane(address),latest,JSON.stringify({ lane:latest,intent:r }),checkPair));
            r=latest;
          }
        }
        const status=await readStatus(hash,undefined,lostArtifact || (kept && buyerPayment(r) && !closedEnd(r)) ? r : undefined);
        const storageWrite=r.signedTransaction.content.type==='storageProgram';
        const why={},ended=closedEnd(r)!==null,reprove=!ended && (supersededRow(r) || ((!storageWrite || consumedByHash!==undefined) && r.stage==='failed' && !unsentRow(r)));
        const pending=(row) => noteHeld({ disposition:'pending',hash,nonce:row.nonce,noResend:true,...keptReferenceBlock(row),...keptTries(row,retryIntent) },why.error);
        const heldFailure=agreement && !storageWrite && failedNonceFence!==undefined
          && (keepUsed!==undefined || failedPaymentHeld(capability,address,r.nonce,hash));
        if(inclusionOnly && !verifiedInclusion(status)) return pending(r);
        const unsent=unsentRow(r);
        const laneConflict=() => sameLane && ((!RESENDABLE_STAGES.has(latest.stage) && latest.stage!=='failed') ||
          latest.nonce!==r.nonce || JSON.stringify(latest.signedTransaction)!==JSON.stringify(r.signedTransaction));
        // A sent record of the seller's own ends by the never-run proof, but only with its intent row and the mark of its tries.
        const ownRecord=retirement || lostArtifact && Boolean(kept) && (ended || reprove || (RESENDABLE_STAGES.has(r.stage) && triesOf(r)!==null));
        if ((unsent || ended || (ownRecord && status?.state==='unknown')) && laneConflict()) return pending(r);
        // A saved end stays proven. Only a node that contradicts it holds: one that still names bytes that never ran, or no longer names their failed block.
        // A drop that names no block says that a payment did not run, as its saved end does.
        const droppedEnd=status?.state==='dropped' && status.blockNumber===undefined && endedPayment(r);
        if(ended && !droppedEnd && !verifiedInclusion(status) && (r.failure.usedByFailure===undefined ? status?.state!=='unknown' : !failedInBlock(status))) return pending(r);
        const provenCreateEnd=() => provenEnd(kept,r.signedTransaction,pinned,r.signedTransaction.content.nonce) &&
          r.closing.block && r.failure.blockNumber===r.closing.block.number && r.failure.usedByFailure===undefined;
        const failedCreate=async(tx) => {
          if(ownRecord && !ended && laneConflict()) return pending(r);
          const answer=await failedStorageWrite(hash,r,binding,status,tx,retryIntent);
          if(!ownRecord || answer.disposition!=='failed') return answer;
          if(ended) {
            if(!provenCreateEnd()) return pending(r);
            if(sameLane && !closedEnd(latest)) await retainChecked(lane(address),r,retirement?.checkDelivery);
            return finalEnd(r);
          }
          const row=await closeUnrun(address,r,latest,binding,{ failedBody:tx,retirement }) ?? r;
          return closedEnd(row) ? finalEnd(row) : answer;
        };
        if (storageWrite && verifiedFailure(status)) {
          const tx=await node('getTxByHash',{hash});
          if(tx?.status==='failed') return failedCreate(tx);
        }
        // A native payment that the node calls failed in a named block is judged by its body and that block, as one it calls included is.
        const failedTransfer=agreement && r.signedTransaction.content.type==='native' && failedInBlock(status);
        if (!verifiedInclusion(status) && !failedTransfer) {
          if(heldFailure) return pending(r);
          // A withheld broadcast waits for the result while closing or listed in a block.
          if (['included','failed'].includes(status?.state)) return pending(r);
          const stopped=r.stage==='broadcast-started' && !r.closing?.stage && (!kept || r.closing!==undefined) && await unissuedWrite(address,hash,stoppedAtItsRows);
          const broadcast=!storageWrite && !stopped && RESENDABLE_STAGES.has(r.stage);
          if(broadcast) {
            if(!kept || latest?.hash!==hash || (latest.stage!==r.stage && !splitAnswer(r,latest)) || (r.closing?.stage && r.closing.stage!==r.stage)) return pending(r);
          } else if(!storageWrite && !ended && !reprove && latest?.hash===hash && latest.stage==='broadcast-accepted') return pending(r);
          else if(!(unsent || ended || ownRecord || stopped || reprove)) return pending(r);
          if (ended && ownRecord && !provenCreateEnd()) return pending(r);
          // Readback can finish a matching close. The seller starts the commitment proof on either lane.
          if (commitment && (supersededRow(r) || (latest?.hash===hash && supersededRow(latest)))) {
            if (!kept || !supersededRow(r) || !r.closing?.block) return pending(r);
            if (latest?.hash===hash && JSON.stringify(latest)!==JSON.stringify(r)) return pending(r);
          }
          if (commitment && ended && latest?.hash===hash && !closedEnd(latest)) {
            const checked=await closeUnrun(address,{ ...r,failure:{} },latest,binding,{ why });
            return closedEnd(checked) ? finalEnd(checked) : pending(r);
          }
          // Do not copy an unproven unsent mark onto an open lane with a different send time.
          if (conflictingTimes && unsent && latest.stage!=='failed') return pending(r);
          // A replacement is only a candidate. Re-run the wallet proof against it before saving anything.
          const replacement=closingPair?.replacement;
          const openBroadcast=broadcast && r.closing?.stage===r.stage && !r.failure;
          const heldPair=withheldRow(r) && !ended && r.closing?.stage===undefined
            && Object.keys(r.failure).length===1 && kept && JSON.stringify(latest)===JSON.stringify(r);
          if(replacement && status?.state==='unknown' && !storageWrite && (heldPair || openBroadcast || ended || r.failure?.unsent===true)
            && r.failure?.usedByFailure===undefined && replacement.number===r.closing?.block?.number && replacement.hash!==r.closing.block.hash) {
            const closing={ ...r.closing,block:{ number:replacement.number,hash:replacement.hash } };
            const sent=closing.stage!==undefined;
            if(sent && (!RESENDABLE_STAGES.has(closing.stage) || !latest?.closing?.block)) return pending(r);
            await closeUnrun(address,{ ...r,closing,failure:ended ? {} : r.failure },latest,binding,{ fresh:true,broadcast:sent,replacing:r,why });
            return pending(r);
          }
          if (replacement) return pending(r);
          if ((unsent || ended) && latest?.hash === hash && (latest.stage !== 'failed' || (ended && !closedEnd(latest)))) await retainChecked(lane(address),r,retirement?.checkDelivery);
          if (ended) return finalEnd(r);
          const row=(status?.state === 'unknown' ? await closeUnrun(address,r,latest,binding,{ broadcast,retirement,why }) : null) ?? r;
          return closedEnd(row) || withheldBroadcast(row) ? finalEnd(row) : pending(row);
        }
        const proofStarted=monotonicNow(),cached=writeProofs.get(hash);
        writeProofs.delete(hash);
        const reused=cached && writeProof && canonicalize(writeProof)===canonicalize({disposition:'included',receipt:cached.receipt,noResend:true}) && sameContext(cached.context,await context()) && cached.signed===JSON.stringify(r.signedTransaction) && cached.receipt.blockNumber===status.blockNumber;
        const tx=reused?null:await node('getTxByHash',{hash});
        if(inclusionOnly && tx?.status==='failed') return pending(r);
        if(storageWrite && tx?.status==='failed') return failedCreate(tx);
        if(failedTransfer && tx?.status!=='failed') return {disposition:'pending',hash,nonce:r.nonce,noResend:true};
        if(agreement && r.signedTransaction.content.type==='native' && tx?.status==='failed'){
          if(!Number.isSafeInteger(status.blockNumber) || status.blockNumber<0 || tx.hash!==hash || tx.blockNumber!==status.blockNumber || !(await nativeExecutionMatches(tx,r.signedTransaction,hash)))fail('readback_unverified','the failed native transfer differs from the retained signed transaction');
          if(failedNonceFence!==undefined && (!Number.isSafeInteger(failedNonceFence) || failedNonceFence<0 || r.nonce!==failedNonceFence+1))fail('invalid_params','the failed transfer must match the saved nonce fence');
          if(heldFailure){
            // A used number is a warning. Never read past it without saving it or close on that evidence.
            // The payment ends only by the full proof of its own failure, which must also explain a used number.
            if(typeof keepUsed!=='function') return pending(r);
            const nonce=nonceFromNode(await node('getAddressNonce',{address})),used=nonce>failedNonceFence;
            if(used) await keepUsed(nonce);
            if(!ended) return releaseFailedPayment({ address,r,status,binding,latest,used });
          } else if(failedNonceFence!==undefined || consumedByHash!==undefined) return releaseFailedPayment({ address,r,status,binding,latest });
          if((ended && r.failure.usedByFailure===undefined) || !await listedInBlock(hash,status.blockNumber,r.closing?.failure ?? r.failure))return {disposition:'pending',hash,nonce:r.nonce,noResend:true};
          if(ended && latest?.hash===hash && !closedEnd(latest))await retainChecked(lane(address),r);
          return finalEnd(r);
        }
        if(heldFailure) return pending(r);
        const receipt=reused?clone(cached.receipt):await inclusionReceipt(address,hash,r,binding,status,tx);
        if(retirement) return { disposition:'included',receipt,noResend:true };
        if(!reused)step(r.signedTransaction,'readback-verified','complete',proofStarted);
        // An active CREATE can gain the block hash needed to resolve a lost dispatch answer. Keep filed bytes unchanged.
        let observed={ ...r,stage:'observed',receipt,networkBinding:binding };
        // A confirmed execution of these exact bytes supersedes the earlier
        // unsent mark. Keeping it would block the next evidence claim forever.
        if(r.signedTransaction.content.type==='native' && r.failure?.unsent===true) delete observed.failure;
        const twoSided=agreement && !storageWrite && await isTwoSidedPayment(capability,address,hash,
          { ...await identityOf(r.signedTransaction.content), network:pinned.network, chainIdentity:pinned.chainIdentity });
        if (twoSided) {
          // A held lane keeps its row until the payment is proven. A later reading of the same network and node differs in its
          // time only, so keep the reading the payment was sent under. Both rows then still name one binding.
          if (sameLane && latest.networkBinding?.bindingId === binding.bindingId) observed.networkBinding = latest.networkBinding;
          // A two-sided observed payment must pass the strict receipt shape check.
          if (r.stage === 'failed') delete observed.failure;
          const matches = () => matchesNativePayment(r, receipt, journal, { allowRotatedEndpoint: true })
            && matchesNativePayment(observed, receipt, journal)
            && (!sameLane || matchesNativePayment(latest, receipt, journal, { allowRotatedEndpoint: true }));
          if (!matches()) {
            if (!activeRig() && !(journalDomains.get(journal)?.has(receipt.chainIdentity))
              && (!Object.hasOwn(r, 'signatureChainId') || (sameLane && !Object.hasOwn(latest, 'signatureChainId')))) {
              await loadActiveDomain(binding);
            }
            if (!matches()) fail('readback_unverified','the receipt does not match the retained payment');
          }
          // The intent can be observed while the lane still holds the dispatch.
          // A fresh readback connection must not split their original binding.
          if (sameLane && kept && RESENDABLE_STAGES.has(kept.stage) && isDeepStrictEqual(kept, latest)) {
            const retained = { ...observed, networkBinding: kept.networkBinding };
            if (!matchesNativePayment(retained, receipt, journal)) fail('readback_unverified','the receipt does not match the retained payment');
            observed = retained;
          }
        }
        if(lostArtifact && kept?.stage==='observed' && kept.receipt) {
          const comparable={ ...kept,networkBinding:binding,receipt:{ ...kept.receipt,blockHash:receipt.blockHash } };
          if(canonicalize(observed)!==canonicalize(comparable))
            fail('readback_unverified','the observed CREATE differs from the saved observation');
          const previous=filingBlockHash(kept.receipt.blockHash);
          const changesHash=receipt.blockHash!=null && previous!==receipt.blockHash;
          if(changesHash && previous!=null) {
            const block=sameContext(binding,await context())
              ? await node('getBlockByNumber',{blockNumber:receipt.blockNumber}).catch(()=>null) : null;
            if(!includedInBlock(block,hash,receipt.blockNumber) || block.hash!==receipt.blockHash || !sameContext(binding,await context()))
              fail('readback_unverified','the observed CREATE has a different block hash');
          }
          if(!changesHash)observed=kept;
          else if(journal.usage?.(()=>null).rows.some(row=>row.key===intent(hash) && row.archived===true))
            return { disposition:'included',receipt,noResend:true };
        }
        const held = () => agreement && !storageWrite && paymentLaneHeld(capability,address,r.nonce);
        if (!twoSided && held()) return { disposition:'included',receipt,noResend:true };
        if (twoSided) {
          if (kept?.stage !== 'observed') await retainChecked(intent(hash),observed);
          if (sameLane && !paymentLaneHeld(capability,address,r.nonce) && latest.stage !== 'observed') await retainChecked(lane(address),observed);
        } else {
          await retainChecked(intent(hash),observed);
          if(sameLane && !held())await retainChecked(lane(address),observed);
        }
        if(agreement) await pruneClaims(address,nativeTransferTerms(r.signedTransaction.content));
        const clock = standaloneClock(journal,address);
        if (clock && r.signedTransaction.content.type === 'native' && clock.payloadDigest === await nativePayloadDigest(r.signedTransaction.content))
          clock.finished = true;
        return { disposition:'included',receipt,noResend:true };
    }));
  }
  async function requireOpenPayment(address, hash, transfer, message) {
    const open = await paymentLaneReopenable(capability, address, hash, transfer);
    if (!open) fail('outcome_unknown', message);
  }
  // Consume one grant. Each request uses its original operation and checks the rows under the wallet lock.
  async function reopenWithheldBroadcast({ capability: grant, signRpc } = {}) {
    const { operationId, lane:laneKey, hash, privateContext, kind }=reopenGrants.consume(grant);
    if(typeof signRpc !== 'function') fail('invalid_params','a reopen signs its RPC authentication with signRpc');
    const named=Object.freeze({ operationId,lane:laneKey,hash }), message='the retained native broadcast cannot be reopened';
    const held=kind === LISTING_SIGNED_HELD ? await requireHeldListingUnsent(named,HELD_SEND_RECORDS.start,message) : null;
    const scope=held ? Object.freeze({ ...named,heldPass:held.heldPass }) : named;
    const tx=held?.tx ?? await requireNeverTransmitted(scope,message), address=tx.content.from;
    const payment = tx.content.type === 'native', bound = paymentStoreBound(capability);
    // A store bound later cannot have checked this attempt. Retry with a fresh grant.
    const checkStore = () => {
      if (payment && !bound && paymentStoreRequiredForReopen(capability)) {
        fail('outcome_unknown', 'not known yet: no purchase store is bound for this payment');
      }
    };
    checkStore();
    if(tx.content.type==='native') requirePaymentPair(journal);
    const authenticate=async () => {
      checkStore();
      const identity=`ed25519:${address}`,timestamp=String(stamps.next(identity));
      return { identity,timestamp,signature:await signRpc(sha(`${identity}:${timestamp}`)) };
    };
    // Without a store there is no purchase to match. Do not start a digest
    // before waiting for the Phase 0 connection fence.
    const transfer = bound ? await identityOf(tx.content) : null;
    const guarded = transfer && await twoSidedPayment(capability, address, transfer);
    if (guarded) await requireOpenPayment(address, hash, transfer, message);
    // Only a two-sided payment names its transfer. Its lease is granted under the wallet lock after the same proof again.
    // Any other reopen is granted without that lock, as in Phase 0; its broadcast proves under the lock that nothing was sent.
    const retainedScope = Object.freeze({ ...scope, transfer:guarded ? transfer : null, payment, checkStore });
    if (guarded) await requireNeverTransmitted(retainedScope,message);
    return reopening.run(retainedScope,() => runInPassContext(privateContext,async () => {
      const { binding }=await implementation.binding({ phase:'bind',address });
      const { leaseId }=await implementation.binding({ phase:'signature',address,binding });
      try {
        const confirmation=await implementation.rpc({ method:'execute',params:[{ extra:'confirmTx',data:clone(tx) }] },await authenticate());
        if(confirmation?.result !== 200 || confirmation.response?.data?.valid !== true) fail('native_confirmation_required','the node did not confirm the retained transaction');
        if (guarded) await requireOpenPayment(address, hash, transfer, message);
        await implementation.binding({ phase:'broadcast',address,leaseId,hash });
        return await implementation.rpc({ method:'execute',params:[{ extra:'broadcastTx',data:confirmation }] },await authenticate());
      } finally { await implementation.binding({ phase:'release',address,leaseId }); }
    }));
  }
  // Report eligibility without exposing the retained transaction.
  async function reopenEligibility(scope) {
    const { operationId, lane, hash }=scope ?? {};
    const named={ operationId,lane,hash };
    let result=await nativeEligibility(named);
    if(result.status==='never-transmitted' && result.tx.content.type==='native' && paymentStoreBound(capability)) {
      const transfer=await identityOf(result.tx.content);
      let paired;
      try { paired=transfer && await twoSidedPayment(capability,result.tx.content.from,transfer); }
      catch(cause) { result=unavailable('the saved payment cannot be checked',cause); }
      if(paired) result=await nativeEligibility(named,true);
    }
    const { status, message, cause }=result;
    return Object.freeze({ status,message,...(cause === undefined ? {} : { cause }) });
  }
  // Only retained seller CREATEs may be tried again. Payment evidence allows one resend and reports no reason.
  async function recoverStorageWrite({ signedTransaction:tx, signRpc }) {
    const address=tx?.content?.from,hash=tx?.hash,op=tx?.content?.data?.[1];
    const operatorArtifact=demo && op?.metadata?.artifactBinding?.authority===demoDeclaration.authority;
    const sellerEvidence=settlement && isPaymentEvidence(op),own=sellerArtifactCreate(tx?.content);
    if(tx?.content?.type!=='storageProgram' || (!operatorArtifact&&!sellerEvidence) || typeof signRpc!=='function'
      || !ADDRESS.test(address ?? '') || !HASH.test(hash ?? '')) fail('storage_recovery_only','only an original operator storage CREATE may be recovered');
    const record=own && ['Listing','FinalityCommitmentRecord'].includes(op.metadata.artifactKind);
    const answered=(reason) => ({disposition:'pending',hash,noResend:true,...(own ? { reason } : {})});
    const pass=currentPassContext(), pending=answered('not_sent_again');
    // Recovery holds the original operation's fence and uses its signed history.
    const records=await historyOf({ lane:lane(address),artifactHash:sha(JSON.stringify(tx)) }).catch(() => []),signed=records.find((record) => record.state === 'signed');
    if(!signed) return pending;
    // Bytes withheld at their last check and never sent go out only by an explicit reopen, also while their rows say broadcast-started.
    if(records.some((record) => record.state === 'dispatch-withheld') && (own || classifyDispatchHistory(records).status === 'never-transmitted')) return pending;
    const underConnection=(work) => boundary.withOperation(signed,work).catch((error) => { if(error?.code?.startsWith('journal')) throw error; return pending; });
    return underConnection(()=>laneLock(address,async()=>{
      let r=await journal.get(intent(hash));
      const latest=await journal.get(lane(address));
      if(!r || r.hash!==hash || JSON.stringify(r.signedTransaction)!==JSON.stringify(tx) || latest?.hash!==hash
        || JSON.stringify(latest.signedTransaction)!==JSON.stringify(tx) || r.nonce!==tx.content.nonce || !Object.hasOwn(r,'storageWriteGas')) return pending;
      if(r.closing!==undefined || latest.closing!==undefined || (!own && !acceptedFirstSend(r))) return pending;
      if(record && (!r.networkBinding || canonicalize(r)!==canonicalize(latest) || (r.storageWriteResends!==undefined && r.storageWriteResends!==0)
        || !Number.isSafeInteger(r.storageWriteReferenceBlock) || r.storageWriteReferenceBlock<0)) return pending;
      if(own && (r.storageWriteReopened || latest.storageWriteReopened || conflictingFirstSend(r,latest) || !await currentSellerCreate(tx))) return pending;
      // The intent row first: it decides, also after a crash between the two.
      const save=async(changes) => { r={...r,...changes}; await retain(intent(hash),r); await retain(lane(address),r); };
      // Payment evidence keeps the same count under a name of its own from its first try on; without it that try is due at once.
      const mark=own ? 'storageWriteTries' : 'storageWriteConfirmTries',tried=own || r[mark]!==undefined;
      if(tried) {
        const marked={ ...r,storageWriteTries:r[mark] },tries=triesOf(marked);
        if(!tries || !RESENDABLE_STAGES.has(r.stage)) return tries ? pending : answered('saved_before_resend_rule');
        const at=now();
        if(!Number.isSafeInteger(at) || at<0) return pending;
        const due=nextTryAt(marked,at);
        if(due===null) return pending;
        // The clock was set back: the gap starts now, and that is saved, or it would start again at every read.
        if(tries.lastAt>at) await save({ [mark]:{ count:tries.count,lastAt:at } });
        if(tries.lastAt>at || due>at) return answered('resend_not_due');
      }
        let binding,sent=false;
        const originalContext=await context();
        const readNonce=async()=>{
          const answer=await raw({method:'nodeCall',params:[{message:'getAddressNonce',data:{address}}]});
          return rpcEnvelope(answer,200,activeRig()?emptyOrNull:null)?storageWriteAccountNonce(answer.response):null;
        };
        const unchanged=async()=>[await journal.get(intent(hash)),await journal.get(lane(address))].every(row=>
          JSON.stringify(row?.signedTransaction)===JSON.stringify(tx) && canonicalize(row)===canonicalize(r));
        // Save eligibility before the resend consumes it. The last check reads the updated rows.
        const firstListingSend=record && op.metadata.artifactKind==='Listing' && acceptedFirstSend(r);
        let windowRule, firstHead;
        // The block at which the window these bytes were signed for is over, once the node said that it dropped them.
        let droppedBefore=null, fiveDrop=false;
        // A seller record that the node itself calls dropped may go again inside that window, on a known build that has one, when the
        // node searched for it through its head. The window never moves with a later confirmation.
        const droppedInWindow=async(status,found)=>{
          const signedAt=tx.content.reference_block;
          if(!own || !Number.isSafeInteger(signedAt) || !sellerWriteDroppedThrough(status,found,signedAt)
            || referenceBlockWindow(await node('getNetworkInfo',{})).rule!=='room-10') return false;
          const head=await node('getLastBlockNumber',{}),end=lastRunBlock(signedAt),margin=Object.hasOwn(status.response,'reason')?SAFETY_MARGIN_BLOCKS:0;
          if(!Number.isSafeInteger(head) || head<signedAt || head>=end-margin || !sellerWriteDroppedThrough(status,found,head)) return false;
          droppedBefore=end; fiveDrop=margin>0;
          return true;
        };
        const absent=async()=>{
          const status=await raw({method:'nodeCall',params:[{message:'getTransactionStatus',data:{hash}}]});
          const found=await raw({method:'nodeCall',params:[{message:'getTxByHash',data:{hash}}]});
          const nonce=await readNonce();
          if(nonce!==storageWriteAccountNonce(r.nonce)-1 || !(storageWriteAccountNonce(r.nonce)>0)) return false;
          const reference=tx.content.reference_block;
          if(!record) return storageWriteAbsent(status,found,r.storageWriteReferenceBlock,reference) || await droppedInWindow(status,found);
          // A drop permits one resend of these bytes. It never proves the end of the CREATE.
          if(!sellerWriteDroppedThrough(status,found,reference)) return false;
          const read=async message=>{
            const reply=await raw({method:'nodeCall',params:[{message,data:{}}]});
            return rpcEnvelope(reply,200,emptyOrNull) ? reply.response : null;
          };
          const info=await read('getNetworkInfo'), rule=referenceBlockWindow(info);
          // On 0.9.8 only an accepted Listing with an exact drop can repeat here, and only while the
          // head stays at the signed height. If it advances during the wait, the Listing stays held.
          // There is no closing block. Never use a drop to close the write or free the number.
          const legacy=firstListingSend && rule.version==='0.9.8' && rule.rule==='height-unchecked'
            && !Object.keys(info.forks).some(name=>name.startsWith('referenceBlockRoom'));
          const build=legacy ? rule.version : closingVersion(info);
          const head=await read('getLastBlockNumber');
          windowRule??={build,rule:rule.rule};
          firstHead??=head;
          const end=lastRunBlock(reference,r.storageWriteReferenceBlock),margin=Object.hasOwn(status.response,'reason')?SAFETY_MARGIN_BLOCKS:0;
          return windowRule.build===build && windowRule.rule===rule.rule && rule.surelyAccepted(reference,head)
            && head>=firstHead && head>=r.storageWriteReferenceBlock && end!==null && head<end-margin
            && sellerWriteDroppedThrough(status,found,head) && found.extra.checkedThroughBlock===head
            && binding.connectionId===originalContext.connectionId
            && sameContext(originalContext,await context());
        };
        try {
          // Dropped seller records repeat the index, number and window checks immediately before broadcast.
          binding=await storageRecoveryBinder.recover(r.networkBinding);
          if(!await absent() || (record && !await unchanged())) return answered('write_not_clearly_unknown');
          // Recheck under the lane lock after the node reads, before counting or signing a try.
          if(own && !await currentSellerCreate(tx,{ records,signed })) return pending;
          // Saved before the node is asked to confirm: a crash, a refusal or a lost answer from here on costs one gap, and no other
          // process starts a try in it.
          const tryAt=now();
          if(!Number.isSafeInteger(tryAt) || tryAt<0) return pending;
          await save({ [mark]:{ count:tried ? r[mark].count+1 : 0,lastAt:tryAt } });
          // A first dispatch can be withheld while recovery waits for the fence. Check again before its first request.
          if(own && r.stage==='broadcast-started' && (await historyOf(signed)).some(record=>record.state==='dispatch-withheld')) return pending;
          const headers=async()=>{
            const identity=`ed25519:${address}`,timestamp=String(stamps.next(identity));
            return {identity,timestamp,signature:await boundary.signAuthentication(()=>signRpc(sha(`${identity}:${timestamp}`)))};
          };
          const confirmBody={method:'execute',params:[{extra:'confirmTx',data:clone(tx)}]},auth=await headers();
          signedTransaction(confirmBody,auth);
          await verifyTransactionSignature(tx);
          const confirms=(answer) => {
            const confirmed = confirmationTransaction(answer?.response?.data, Boolean(activeRig()));
            return rpcEnvelope(answer,200,activeRig()?emptyOrNull:null) && storageWriteConfirmationMatches(answer.response)
              && answer.response.data.valid===true
              && storageConfirmationShapeMatches(answer.response.data, confirmed)
              && JSON.stringify(confirmed)===JSON.stringify(tx)
              && canonicalize(answer.response.data.gas_operation ?? null)===canonicalize(r.storageWriteGas);
          };
          const confirmation=await boundary.dispatchPass(signed,(bytes,final) => transmit(confirmBody,auth,{ final,pass,tx }),{ explicit:true,stage:'recovery-confirm',repeat:own,material:(answer) => confirms(answer) ? {} : undefined });
          if(!confirms(confirmation) || (droppedBefore!==null && confirmation.response.data.reference_block>=droppedBefore-(fiveDrop?SAFETY_MARGIN_BLOCKS:0))) return answered('resend_not_confirmed');
          const broadcastAuth=await headers();
          if(!sameContext(originalContext,await context())) return pending;
          const resendOnce=async(bytes,final)=>{
            // Recheck the domain immediately before reserving the send.
            await verifyTransactionSignature(tx);
            if(record && !await unchanged()) fail('recovery_not_resendable','the saved CREATE changed during confirmation');
            // Count the exact-byte resend and its reference block before the request.
            await save({ storageWriteResends:(r.storageWriteResends ?? 0)+1,networkBinding:binding,storageWriteReferenceBlock:referenceBlockOf(confirmation,r.storageWriteReferenceBlock) });
            if(!sameContext(originalContext,await context())) fail('recovery_not_resendable','the connection changed after the resend was reserved');
            // Notify listeners under the lane lock. Telemetry cannot authorize a request.
            const notice={hash,writer:address,jobId:op?.metadata?.artifactBinding?.jobId ?? op?.data?.jobId ?? null,artifactKind:op?.metadata?.artifactKind ?? null};
            // An async listener runs here too; its rejection is consumed, never left unhandled.
            for(const listener of resendListeners) { try { const result=listener({...notice}); void Promise.resolve(result).catch(()=>{}); } catch { /* telemetry cannot authorize or interrupt a write */ } }
            return transmit({method:'execute',params:[{extra:'broadcastTx',data:confirmation}]},broadcastAuth,{ tx,pass,final:async(check,effect)=>{
              if(record && (!await absent() || !await unchanged() || !sameContext(originalContext,await context()))) fail('recovery_not_resendable','the dropped CREATE no longer meets the resend checks');
              if(!record && fiveDrop) {
                const head=await node('getLastBlockNumber',{});
                if(!Number.isSafeInteger(head) || head<tx.content.reference_block || head>=droppedBefore-SAFETY_MARGIN_BLOCKS) fail('recovery_not_resendable','the dropped CREATE is inside the safety margin');
              }
              return final(check,() => { sent=true; return effect(); });
            }});
          };
          // The resend's fee ceiling reads the debit of the signed transaction it resends, as the broadcast's does;
          // a refusal there comes before the attempt is reserved, and nothing is sent.
          const answer=await boundary.dispatchPass(signed,resendOnce,{ explicit:true,stage:'recovery-dispatch',repeat:own,confirmedDebitOs:signedDebitOs(tx.content.transaction_fee) });
          const submission=classifyStorageWriteSubmission(answer,hash);
          // Only an accepted answer changes the rows of an own artifact: any other proves nothing about the write.
          if(!own) await save({ storageWriteSubmission:submission });
          else if(submission==='accepted') await save({ stage:'broadcast-accepted',storageWriteSubmission:submission,storageWriteSubmissionProfile:STORAGE_WRITE_SUBMISSION_PROFILE });
          return answered('sent_again');
        } catch(error) {
          // Journal failures must reach the caller; uncertain reads/dispatch
          // leave the original nonce lane fenced for authenticated readback.
          if(error?.code?.startsWith('journal')) throw error;
          return sent && !wasNotSent(error) ? answered('sent_again') : pending;
        }
    }));
  }
  const implementation = {
    profile(publicOrigin) { return transportProfile({ pinned, publicOrigin, declaration, publications, agreement, settlement, delivery, demo }); },
    async binding(request, signal, wallet = false) {
      const { phase,address }=request ?? {};
      if (!ADDRESS.test(address ?? '')) fail('invalid_params','the native wallet address is required');
      if (phase === 'readback') { network.assertSame(); return readback(address,request.hash,request.writeProof,request.failedNonceFence,request.consumedByHash,request.closingPair,request.keepUsed); }
      // A release sends nothing and must free the connection even after its network scope has closed.
      if (phase === 'release') { const l=byAddress.get(address); if(l?.id === request.leaseId) await releaseLease(l); return { released:true }; }
      network.assertWrite();
      await checkRoute(undefined,signal);
      if (phase === 'bind') return bindWallet(address,signal,wallet);
      if (phase === 'signature') {
        const reopen=reopening.getStore();
        // A talked price names its transfer exactly, or it is refused before the payment clock and the fence.
        if (agreement && request.transfer !== undefined && insideTalkedWork() && !exactTransfer(request.transfer)) fail('transfer_unreadable',TRANSFER_REFUSALS.transfer_unreadable);
        const transfer=declaredTransfer(request.transfer);
        if(transfer || !agreement) requirePaymentPair(journal);
        // A standalone wallet clock may accompany a CREATE. Its lease must never carry a native transaction.
        // While a two-sided payment waits, only the exact four members with a positive number name a transfer.
        const exact = transfer && hasKeys(request.transfer,['nonce','to','amountOs','payloadDigest']) && transfer.nonce > 0 && typeof transfer.payloadDigest === 'string';
        // A reopen of a retained payment names its bytes by their hash, so the time of another order does not apply to it.
        const unnamed = exact || reopen?.payment ? null : await timedPayment(journal,address,null);
        if (unnamed !== null && request.transfer !== undefined) fail('transfer_unreadable',TRANSFER_REFUSALS.transfer_unreadable);
        const storageOnly = unnamed === true && wallet && agreement && request.storageOnly === true;
        if (unnamed !== null && !storageOnly) fail('pay_time_over',TRANSFER_REFUSALS.pay_time_over);
        // A seller job's pass names the job's own operation id; any other lease is its own operation.
        const leaseId=randomBytes(16).toString('hex'), operationId=currentPassContext().operationId ?? leaseId;
        const { fence, prior } = await connectionWait(address,phase,signal,wallet,async stop => {
          if (byAddress.has(address)) fail('wallet_fenced','a signature connection lease already exists');
          const previous=await journal.get(lane(address));
          await refuseUnfinished(previous,'the retained native transfer must be read back; it is never resent',reopen);
          const cancelled=await cancelledTransfer(address,transfer ?? reopen?.transfer);
          stop.throwIfAborted();
          if (cancelled) return refuseCancelled(address,transfer ?? reopen?.transfer,'signature');
          return acquireLeaseFence(address,operationId,stop);
        });
        let l;
        try {
          if (prior) unknownOutcome();
          if (!fence || typeof fence.release !== 'function' || !sameContext(await context(),fence.context)) fail('invalid_transport_owner','actual signature connection fence is unavailable');
          const retained=await journal.get(lane(address));
          await refuseUnfinished(retained,'an issued native transfer appeared while acquiring the connection fence',reopen);
          const binding=await binder.beforeSignature(await binder.recover(request.binding));
          const grant=async () => {
            if (byAddress.has(address)) fail('wallet_fenced','a signature connection lease already exists');
            if (reopen?.transfer && await cancelledTransfer(address,reopen.transfer)) await refuseCancelled(address,reopen.transfer,'signature');
            const latest=await journal.get(lane(address));
            if (reopen?.payment) reopen.checkStore();
            if (!reopen?.transfer) await refuseUnfinished(latest,'an issued native transfer appeared while acquiring the connection fence',reopen);
            else {
              await requireNeverTransmitted(reopen,'the retained native broadcast cannot be reopened');
              await requireOpenPayment(address, reopen.hash, reopen.transfer, 'the retained native payment is no longer open for reopening');
            }
            if (await cancelledTransfer(address,transfer ?? reopen?.transfer)) await refuseCancelled(address,transfer ?? reopen?.transfer,'signature');
            // A reopen names its transfer in its scope: another operation's start on the same terms holds it too.
            const named=transfer ?? reopen?.transfer;
            if (named && await interruptedDispatch(address,named)) fail('outcome_unknown','the native payment has an unanswered dispatch');
            // Manual sellers have no policy reservation. The durable lane still owns an unsent job's number.
            if (demo && !approveConfirmedWrite && !reopen && currentPassContext().operationClass==='job-create') {
              const kept=await keepsUnsentNumber({journal,lane:lane(address)});
              if(kept) fail('signer_lane_busy',`an unsent transaction ${kept===true?'whose hash is unknown':kept} still holds the seller number`);
            }
            let signWithinMs = null;
            if (named && named.to !== address) {
              try {
                const timed = reopen?.transfer ? await retainedPayment(journal,address,named) : await timedPayment(journal,address,named);
                if (timed === true) signWithinMs = paymentTimeLeft(journal,address,named.payloadDigest,leaseMs);
                else if (timed !== null) {
                  signWithinMs = 0;
                  if (timed && await nativePayloadDigest(JSON.parse(timed.row.payload).content) === named.payloadDigest) {
                    const left = timed.read(timed.row, named);
                    if (Number.isSafeInteger(left) && left > 0) signWithinMs = Math.min(left,leaseMs);
                  }
                }
              } catch { signWithinMs = 0; }
            }
            if (signWithinMs === 0) fail('pay_time_over',TRANSFER_REFUSALS.pay_time_over);
            await checkRoute(undefined,signal);
            const lease={ id:leaseId,operationId,address,fence,binding,laneAtGrant:latest && sha(JSON.stringify(latest)),expiresAt:now()+leaseMs,confirmed:null,readyHash:null,signStarted:monotonicNow(),busy:0,transfer:null,storageOnly };
            // Claimed durably before it is returned: a cancellation in any
            // process sees it (transferClaimed).
            if (transfer || reopen?.transfer?.readable) await claimTransfer(lease,transfer ?? reopen.transfer);
            // Expiry refuses further actions. Its connection is freed by the next
            // fence acquisition (releaseExpiredLeases) or by the
            // lease's own timer, and when the last running call ends, never
            // underneath a running confirm or broadcast. Provider release / app
            // close ends it earlier.
            l=lease; leases.set(l.id,l); byAddress.set(address,l);
            // Other operations take the owner's fence directly, so an abandoned lease frees it at its expiry.
            l.expiryTimer=setTimeout(() => { void releaseExpiredLeases().catch(() => {}); },leaseMs+LEASE_EXPIRY_MARGIN_MS).unref();
            return { binding,leaseId:l.id,expiresAt:l.expiresAt,...(signWithinMs === null ? {} : { timedPayment: true, signWithinMs }) };
          };
          // A lease that names its transfer is granted under the lane lock: a
          // cancellation (cancelNativeTransfer) either sees its claim or the
          // lease sees the cancellation's record. One that names none (an
          // Agreement CREATE, a seller write, an older page) claims nothing
          // until its confirmTx, so it is granted as before, without the lock.
          if (transfer) return await journal.withWalletLock(lane(address),grant);
          // A two-sided reopen may already run inside its own nonce lane. Any other reopen takes no lock here, as in Phase 0.
          return await (reopen?.transfer ? laneLock(address,grant) : grant());
        } catch(error) { if(!l) await fence?.release?.(); throw error; }
      }
      if (phase === 'broadcast') {
        const { l, release }=await claimLease(address,request);
        try {
          if(!HASH.test(request.hash ?? '') || l.confirmed?.hash !== request.hash) fail('native_confirmation_required','the exact signed native confirmation is required');
          // Told here, before the wallet broadcasts, the wallet knows nothing
          // was sent (the SDK reports any broadcastTx refusal as unknown). The
          // broadcast claim below still decides, under the lane lock.
          const confirmed=await identityOf(l.confirmed.content);
          if(await cancelledTransfer(address,confirmed)) await refuseCancelled(address,confirmed,'pre-broadcast');
          await refuseWhileReserved(address,request.hash,readReservedWrite);
          // A CREATE's chain read ran before its confirmation; under a rig profile recheck before broadcast too.
          if(l.confirmed.content.type !== 'storageProgram' || activeRig())l.binding=await binder.beforeBroadcast(l.binding);
          if(!sameContext(await context(),l.fence.context)) fail('connection_changed','the connection changed before broadcast');
          if (l.domain && sameContext(l.binding, l.domain.connection)) {
            const domains = journalDomains.get(journal) ?? new Map();
            journalDomains.set(journal, noteDomain(domains, l.binding.chainIdentity, l.domain.chainId));
          }
          l.readyHash=request.hash;
          return { binding:l.binding,leaseId:l.id };
        } finally { await release(); }
      }
      fail('invalid_params','unknown native binding phase');
    },
    async rpc(body, headers) {
      const call=body?.params?.length === 1 ? body.params[0] : null;
      if(body?.method === 'nodeCall' && ['getNetworkInfo','getNetworkParameters','getAddressNonce','getLastBlockNumber'].includes(call?.message)) { network.assertSame(); return rawWithoutWriteProof(body,headers); }
      network.assertWrite();
      if(body?.method !== 'execute' || !['confirmTx','broadcastTx'].includes(call?.extra)) fail('native_only','this transport exposes only native sends and their preparation reads');
      // The pass's private context, read once here: it alone says which job class and current-authorization check the transmission has.
      const pass=currentPassContext(), reopen=reopening.getStore();
      const tx=signedTransaction(body,headers), { l, release }=await claimLease(tx.content.from);
      let settle;
      try {
      const priorDomain = signatureDomainEvidence;
      const signatureChainId = await verifyTransactionSignature(tx);
      const create=tx.content.type === 'storageProgram';
      if (l.storageOnly && !create) fail('pay_time_over',TRANSFER_REFUSALS.pay_time_over);
      if(!create) requirePaymentPair(journal);
      if(call.extra === 'confirmTx') {
        const domain = signatureDomainEvidence;
        l.domain = domain !== priorDomain && signatureChainId !== null && !Object.is(signatureChainId, -0)
          && domain?.chainId === signatureChainId && sameContext(l.binding, domain.connection) ? { connection:l.binding, chainId:signatureChainId } : null;
        l.confirmed=null;l.readyHash=null;l.confirmedAgain=false;
        // Read before the issued intent, so uncertain bytes refuse with this code even when an intent exists too.
        await refuseUnsureConfirm(tx);
        const issuedBefore=await journal.get(intent(tx.hash));
        requireOpenLease(l);
        if(issuedBefore && !withheldBroadcast(issuedBefore)){refuseRetiredPin(issuedBefore);await refuseIssued(tx.hash,'an issued native hash is readback-only, never reconfirmed or resent',reopen);}
        const transfer=await identityOf(tx.content);
        // A transfer whose settlement terms cannot be read, or whose payer is
        // not its signer, is not one the cancellation records can name.
        if(transfer && !transfer.readable)fail('transfer_unreadable',TRANSFER_REFUSALS.transfer_unreadable);
        // Exactly the payload the lease named, if it named one: a wallet
        // cannot name one transfer and sign another.
        if(l.transfer && !samePayload(l.transfer,transfer))fail('transfer_mismatch',TRANSFER_REFUSALS.transfer_mismatch);
        // Before the node sees a transfer, under the lane lock: refused if
        // cancelled, otherwise claimed (a lease that named none) and marked as
        // having reached confirmTx, so a cancellation in any process sees it
        // while the lease runs. confirmAsStage looks again: the lease can end first.
        const refuseIfCancelled=async()=>{
          if(await cancelledTransfer(tx.content.from,transfer))await refuseCancelled(tx.content.from,transfer,'confirmTx');
          if((await journal.get(intent(tx.hash)))?.closing!==undefined) fail('outcome_unknown','the signed write is closed');
        };
        if(transfer) {
          const claim=async()=>{
            await refuseIfCancelled();
            if(await interruptedDispatch(tx.content.from,transfer)) fail('outcome_unknown','the native payment has an unanswered dispatch');
            await claimTransfer(l,transfer,true);
          };
          if(reopen?.transfer) await laneLock(tx.content.from,claim);
          else await journal.withWalletLock(lane(tx.content.from),claim);
        }
        step(tx,'sign','complete',l.signStarted);
        await guardHeldSend(reopen,tx,HELD_SEND_RECORDS.start);
        await continueSignedOperation(l,tx);
        // A CREATE's chain read happens here, under the operation's fence and before its confirmation. Between the confirmation and
        // the broadcast the node receives reads only: one getNetworkInfo for the broadcast's signature-domain check, made when the kept
        // answer is older than a minute or is inactive and does not cover the signature, or a profile is selected; and, while a stored
        // evidence CREATE holds the signer, the reads that judge whether that CREATE is over.
        if(create)l.binding=await binder.beforeBroadcast(l.binding);
        // An acknowledged confirmation is final for its bytes: in the operation that holds it, a repeated
        // confirmation is answered from the retained record and the node is not asked again.
        const ownRetained=async() => {
          const found=await retainedConfirmation({ lane:lane(tx.content.from),artifactHash:sha(JSON.stringify(tx)) },{ current:reopen?.hash === tx.hash });
          return found?.operationId === l.operationId ? found : undefined;
        };
        const answerRetained=async(found) => {
          requireOpenLease(l);
          await approveConfirmation(found.confirmation);
          l.confirmed=clone(tx);
          return found.confirmation;
        };
        if(reopen?.hash===tx.hash && sellerArtifactCreate(tx.content) && tx.content.data[1].metadata.artifactKind!=='Listing') {
          const head=await node('getLastBlockNumber',{}),reference=tx.content.reference_block;
          const window=executionWindow();
          if(!Number.isSafeInteger(reference) || reference<0 || !Number.isSafeInteger(head) || head<reference || (window!==null && head-reference>=window)) fail('native_confirmation_required','the signed CREATE reference block is outside the confirmation window');
          const info=await node('getNetworkInfo',{}),rule=referenceBlockWindow(info).rule;
          const inRoom=rule==='room-10' ? head-reference<=10 : rule==='room-1' && head-reference<=1;
          if(!namesReferenceBlockRule(info) || !inRoom) fail('native_confirmation_required','the signed CREATE reference block is outside the confirmation window');
        }
        // The reopen of a job's first CREATE (class `job-create`) is the exception: an earlier answer cannot authorize its
        // broadcast, so it asks the node once more. Any other reopen restores the retained answer.
        const retained=reopen?.hash === tx.hash && pass.operationClass === 'job-create' ? undefined : await ownRetained();
        if(retained) {
          if(transfer)await laneLock(tx.content.from,refuseIfCancelled);
          return answerRetained(retained);
        }
        const started=monotonicNow();
        let accepted=false;
        const confirmOnce=async(bytes,final)=>{
          await guardHeldSend(reopen,tx,HELD_SEND_RECORDS.confirm,final);
          const last=(check,effect)=>final(()=>{ requireOpenLease(l); check(); },effect);
          const answer=await transmitWithoutWriteProof(body,headers,{ final:last,pass,tx });
          step(tx,'validate','complete',started);
          accepted=acceptsConfirmation(answer,tx);
          return answer;
        };
        const staged=await confirmAsStage(l,tx,refuseIfCancelled,confirmOnce,() => accepted,ownRetained);
        if(staged.retained) return answerRetained(staged.retained);
        const { answer }=staged;
        // The node's acknowledgement is retained first, so a refusal here never sends the bytes to the node again.
        if(accepted) { await approveConfirmation(answer); l.confirmed=clone(tx); l.confirmedAgain=true; }
        return answer;
      }
      if(l.readyHash !== tx.hash || JSON.stringify(l.confirmed) !== JSON.stringify(tx)) fail('native_confirmation_required','the original signed transaction and fresh broadcast binding are required');
      // The broadcast carries the retained confirmation exactly, gas included, and its signed debit is checked against the ceiling.
      const artifact={ ...operationOf(l,tx),artifactHash:sha(JSON.stringify(tx)) };
      const retained=await retainedConfirmation(artifact);
      if(JSON.stringify(call.data) !== JSON.stringify(retained?.confirmation)) fail('native_confirmation_required','the retained node confirmation, gas included, is required');
      let accepted, dispatched;
      try {
        // A node fee view other than the signed fees is refused before any lane or dispatch record; the lease ends.
        if(!feeViewIsSigned(retained.gasOperation,tx.content.transaction_fee)) fail('fee_view_mismatch',TRANSFER_REFUSALS.fee_view_mismatch);
        accepted = await laneLock(tx.content.from,async () => {
          // Keep the reservation lock inside the lane lock through dispatch so evidence cannot claim this nonce.
          return journal.withWalletLock(signerReservationKey(pinned,tx.content.from),async () => {
            await refuseWhileReserved(tx.content.from,tx.hash);
            const previous=await journal.get(lane(tx.content.from));
            const issuedBefore=await journal.get(intent(tx.hash));
            const before=create ? undefined : JSON.stringify({ lane:previous,intent:issuedBefore });
            if(previous?.closing!==undefined && previous.hash!==tx.hash && (await journal.get(intent(previous.hash)))?.closing===undefined) fail('outcome_unknown','the closing wallet row needs its own intent');
            const rowsIssued=(previous && (unfinished(previous) || (previous.hash === tx.hash && !withheldBroadcast(previous)))) || (issuedBefore && !withheldBroadcast(issuedBefore));
            if(rowsIssued) { refuseRetiredPin(previous); refuseRetiredPin(issuedBefore); }
            // Inside a reopen the history is read again under the lane lock, with or without rows; outside one, issued rows refuse.
            if(rowsIssued || reopen?.hash === tx.hash) await refuseIssued(tx.hash,'issued native transfers cannot be resent',reopen,HELD_SEND_RECORDS.broadcast);
            // A reopen keeps its existing broadcast-started rows through the request, but for the time of a seller CREATE's send.
            const rowsKept=rowsIssued && previous?.hash === tx.hash;
            // Under the lock of the journal claim below: a cancelled transfer is never claimed.
            const claiming=await identityOf(tx.content);
            if(await cancelledTransfer(tx.content.from,claiming)) await refuseCancelled(tx.content.from,claiming,'broadcast');
            // Another process may have started a dispatch of this payment since the confirmation, and stopped without an answer.
            if(claiming && await interruptedDispatch(tx.content.from,claiming)) fail('outcome_unknown','the native payment has an unanswered dispatch');
            // One lease carries one broadcast: another one that waited for it does not go out, also when the first was refused.
            requireOpenLease(l);
            const binding=create && !activeRig() ? l.binding : await binder.beforeBroadcast(l.binding);
            network.assertWrite();
            if(!sameContext(await context(),l.fence.context)) fail('connection_changed','the fenced connection changed');
            if(tx.content.type==='native' && nonceFromNode(await node('getAddressNonce',{address:tx.content.from}))>=tx.content.nonce) fail('nonce_consumed','the bound sender nonce was already consumed; no native intent was issued');
            const issued=rowsKept ? clone(previous) : { stage:'broadcast-started',hash:tx.hash,nonce:tx.content.nonce,signedTransaction:clone(tx),networkBinding:clone(binding) };
            if(!rowsKept && signatureChainId!==null) issued.signatureChainId=signatureChainId;
            let referenceUpdated=false;
            if(!rowsKept && create) {
              issued.storageWriteGas=clone(call.data?.response?.data?.gas_operation ?? null);
              issued.storageWriteReferenceBlock=referenceBlockOf(call.data,issuedBefore?.storageWriteReferenceBlock);
            } else if(rowsKept && create && l.confirmedAgain) {
              const confirmed=referenceBlockOf(call.data,null);
              if(confirmed===null) fail('native_confirmation_required','the new CREATE confirmation carries no readable reference block');
              const next=Math.max(confirmed,...[issued.storageWriteReferenceBlock,issuedBefore?.storageWriteReferenceBlock].filter((n)=>Number.isSafeInteger(n)&&n>=0));
              referenceUpdated=next!==issued.storageWriteReferenceBlock;
              if(referenceUpdated) issued.storageWriteReferenceBlock=next;
            }
            // Kept rows get the time of this send too, so that no timed try starts inside its gap. Rows without a mark stay without one.
            const marked=sellerArtifactCreate(tx.content) && (!rowsKept || triesOf(issued) !== null);
            // A last check that withheld a reopen also leaves its count on the finished intent.
            const count=reopen?.hash===tx.hash ? issuedBefore?.storageWriteTries?.count ?? 0 : 0;
            if(marked) issued.storageWriteTries={ count,lastAt:now() };
            if(reopen?.hash===tx.hash && sellerArtifactCreate(tx.content)) issued.storageWriteReopened=true;
            const paymentStart=create ? undefined : JSON.stringify(issued);
            let finishWithheld;
            // The one transmission, with the lane's intent retained just before it.
            const dispatch=async(bytes,final)=>{
              // Before the rows: in the send of a signed-held Listing CREATE they would be the first sign of a dispatch.
              await guardHeldSend(reopen,tx,HELD_SEND_RECORDS.transmit,final);
              const finishUnsent=() => {
                const finished={ ...issued,stage:'failed',failure:{ withheld:true } };
                if(!create) return saveBroadcastRows(journal,intent(tx.hash),lane(tx.content.from),finished,JSON.stringify({lane:issued,intent:issued}));
                return retain(intent(tx.hash),finished).then(() => retain(lane(tx.content.from),finished)).catch(() => {});
              };
              if(!rowsKept || marked || referenceUpdated || issued.storageWriteReopened) await withOpenCreate(journal, pinned, tx, () => saveBroadcastRows(journal,intent(tx.hash),lane(tx.content.from),issued,before));
              const started=monotonicNow();
              let answer,sending=false,withheld=false;
              // Notes a refusal by the last check, which comes before the request, or by the host's local admission in the wallet's gate before its transport ran:
              // then nothing was sent.
              const last=async(check,effect)=>{
                try { return await final(check,() => { sending=true; return effect(); }); } catch(error) { withheld=!sending || wasNotSent(error); throw error; }
              };
              try { answer=await transmitWithoutWriteProof(body,headers,{ final:last,pass,tx,started:paymentStart }); } // one call, never retry on unknown; the inclusion poll below is the only source of a writeProof
              catch(error){
                if(withheld && !create) finishWithheld=finishUnsent;
                else if(withheld) await finishUnsent();
                else step(tx,'broadcast','unknown',started);
                throw error;
              }
              step(tx,'broadcast','complete',started);
              const answered={ ...issued,stage:broadcastTaken(answer,tx.hash) ? 'broadcast-accepted' : 'broadcast-answered' };
              if(tx.content.type==='storageProgram') {
                answered.storageWriteSubmission=classifyStorageWriteSubmission(answer,tx.hash);
                answered.storageWriteSubmissionProfile=STORAGE_WRITE_SUBMISSION_PROFILE;
              }
              if(!create) await paymentJournalCall(() => saveBroadcastRows(journal,intent(tx.hash),lane(tx.content.from),answered));
              else { await retain(intent(tx.hash),answered); await retain(lane(tx.content.from),answered); }
              return answer;
            };
            // The wallet's broadcast is a fresh request of its own: a dispatch an earlier lease withheld before its send goes on.
            // The pass's authority is checked before the lane and intent are retained, so a job withdrawn by now leaves the lane free.
            const confirmedDebitOs=networkFeeCeilingOnly ? feeCeilingDebitOs(tx) : signedDebitOs(tx.content.transaction_fee);
            // A Listing CREATE the node answered with result 200 is followed by one more stop check, so a stop during its answer ends
            // the run before readback; the acknowledgement stays recorded and the bytes are never sent again.
            const listingCreate=create && tx.content.data?.[1]?.metadata?.artifactKind==='Listing';
            const postAcknowledgedStop=listingCreate ? (answer) => answer?.result === 200 : undefined;
            dispatched=l.fence;
            return dispatched.hold.run(() => boundary.dispatchPass(artifact,dispatch,{ explicit:true,stage:'dispatch',confirmedDebitOs,authorize:() => assertCurrentAuthorization(pass),afterWithheld:() => finishWithheld?.(),postAcknowledgedStop }));
          });
        });
        if (accepted?.result === 200) {
          const done = new Promise(resolve => {
            settle=() => { settling.delete(l.address); resolve(); };
          });
          settling.set(l.address,{ done, hash:tx.hash, nonce:tx.content.nonce, signed:JSON.stringify(tx) });
        }
        if (Object.hasOwn(pass,'onConnectionReleased') && pass.onConnectionReleased && broadcastTaken(accepted,tx.hash)) {
          const event=Object.freeze({ operationId:artifact.operationId, leaseId:l.id, address:l.address, hash:tx.hash, connection:dispatched.context });
          dispatched.notifyReleased=() => notifyConnectionReleased(pass,event);
        }
      } finally { l.broadcastEnded=l.releaseRequested=true; await release(); } // the lane journal holds whatever was sent
      // The connection is free from here on, or once the last other call under this lease ends: the wait for the block only reads, each
      // read is of the connection the write went out on, and the proof has a binder of its own, so it never meets another wallet's binding.
        if (accepted?.result === 200) {
          const started=monotonicNow(),deadline=started+inclusionWaitMs;
          for (let polls = Math.ceil(inclusionWaitMs / inclusionPollMs); !closed && polls > 0 && monotonicNow()<deadline; polls--) {
            let status;
            try {
              if (!sameContext(await context(),dispatched.context)) break;
              status = await readStatus(tx.hash);
            } catch { break; }
            if (verifiedInclusion(status)) {
              step(tx,'inclusion','complete',started);
              try {
                // Bind the proof to the connection it is read on: capture the
                // context before the reads (still the one of the lease) and
                // keep the proof only if that connection is current after them.
                const observedContext=dispatched.context;
                if(!sameContext(await context(),observedContext)) fail('connection_changed','the fenced connection changed before the inclusion proof');
                const proofStarted=monotonicNow(),issued=await journal.get(intent(tx.hash));
                const binding=await makeBinder().recover(issued.networkBinding);
                const receipt=await inclusionReceipt(tx.content.from,tx.hash,issued,binding,status);
                if(!sameContext(await context(),observedContext)) fail('connection_changed','the connection changed while the inclusion proof was read');
                step(tx,'readback-verified','complete',proofStarted);
                if(writeProofs.size>=256)writeProofs.delete(writeProofs.keys().next().value);
                writeProofs.set(tx.hash,{receipt:clone(receipt),context:clone(observedContext),signed:JSON.stringify(tx)});
                accepted={...accepted,writeProof:{disposition:'included',receipt,noResend:true}};
              } catch { /* accepted hash remains readback-only if proof is unavailable */ }
              break;
            }
            const remaining=deadline-monotonicNow();
            if(remaining>0)await sleep(Math.min(inclusionPollMs,remaining));
          }
        }
      return create ? { ...accepted,referenceBlock:referenceBlockOf(retained.confirmation) } : accepted;
      } finally { settle?.(); await release(); }
    },
    // Binding requests from a wallet, through any HTTP relay. bind and
    // signature need the sender's own RPC auth headers, as confirmTx and
    // broadcastTx do; broadcast and release need the lease's secret id, and
    // readback only reads. Server-side callers use binding() directly; only
    // they may pass the lane proofs failedNonceFence and consumedByHash.
    async walletBinding(request, headers, options) {
      const signal=waitSignal(request,options);
      if (request && typeof request === 'object' && ['failedNonceFence','keepUsed','consumedByHash'].some((k) => Object.hasOwn(request,k))) fail('invalid_params','server-only lane proofs are not accepted from a wallet relay');
      if (['bind','signature'].includes(request?.phase)) senderAuth(request.address, headers);
      return implementation.binding(request,signal,true);
    },
  };
  function tracked(work) {
    if(closed) return Promise.reject(Object.assign(new Error('the native transport is closed'),{code:'transport_closed'}));
    const task=Promise.resolve().then(work);
    inFlight.add(task);
    void task.then(()=>inFlight.delete(task),()=>inFlight.delete(task));
    return task;
  }
  // Passive diagnostics: one closed read-only sequence. It writes no journal
  // record or claim and does no lane or nonce recovery; it only recovers the
  // retained network binding (or binds afresh) under the source-read lock and
  // one connection fence, then reads status, body and block once each through
  // the SDK core. Included facts need this exact hash's retained native intent,
  // and the one body the core validated must match its signed content. Only an
  // explicit allowUnretained:true (non-native diagnostics) permits an absent
  // intent, returning unqualified core facts without sourceDisposition.
  // Resolves the core observation, a retained included one as {...,sourceDisposition:
  // 'included'}; rejects invalid_params, readback_unverified, a binding
  // failure, or the abort reason (caller, close(), or OutboundError 'timeout').
  // Abort contract: fetchImpl and transportOwner honour AbortSignal and settle.
  // An abort stops new steps and aborts requests, and close() aborts and then
  // waits for reads that are running. An abort or the deadline ends a wait for
  // the source-read lock or the connection fence at once. After that, no read
  // runs, and a lock or fence granted after the abort is released without a
  // read. close() does not wait for an ended lock or fence wait, which goes on
  // until the lock or fence is granted or the journal gives up on the lock
  // with 'journal-busy'.
  async function observePassiveTransfer(hash, options) {
    return readWithDeadline(hash,options ?? {});
  }
  function readWithDeadline(hash,options,issued,purchase=false) {
    if(typeof hash!=='string' || !HASH.test(hash)) fail('invalid_params','a canonical native transaction hash is required');
    const stop=AbortSignal.any([closing.signal,...(options.signal?[options.signal]:[])]);
    return tracked(()=>observeWithDeadline(({signal})=>passiveRead(hash,signal,options.allowUnretained===true,issued?.signedTransaction,issued,purchase),{timeoutMs:PASSIVE_TRANSFER_TIMEOUT_MS,signal:stop}));
  }
  // The same read for the one transfer whose exact signed bytes the dispatch
  // history on `from`'s lane kept for this saved payload; no hash is given. It
  // rejects readback_unverified unless every signed record of the payload is
  // one artifact under this source's pin version, and a lane or intent row
  // under its hash holds the same bytes on the pinned network and chain.
  async function observeRetainedTransfer({ from, payload }, options={}) {
    const stop=AbortSignal.any([closing.signal,...(options.signal?[options.signal]:[])]);
    return tracked(()=>observeWithDeadline(async({signal})=>{
      signal.throwIfAborted();
      const tx=await retainedTransaction(from,payload);
      return passiveRead(tx.hash,signal,false,tx);
    },{timeoutMs:PASSIVE_TRANSFER_TIMEOUT_MS,signal:stop}));
  }
  async function retainedTransaction(from, payload) {
    const refuse=(why,cause)=>{ throw Object.assign(new Error(`the retained signed transfer cannot be read: ${why}`,{cause}),{code:'readback_unverified'}); };
    // The digest covers the payload's own payer, not the address asked for.
    const transfer=await identityOf(payload?.content).catch((cause)=>refuse('its payload is not readable',cause));
    if(!transfer?.readable || payload.content.from!==from) refuse('no exact native transfer by this payer is named');
    const records=await createEffectHistory({ journal }).readLane({ lane:lane(from) }).catch((cause)=>refuse('its history is unavailable',cause));
    const signed=[];
    for(const record of records.filter((r)=>r.state==='signed')) {
      let tx, same;
      try { tx=decodeSignedTransaction(record.bytes); same=samePayload(await identityOf(tx?.content),transfer); } catch(cause) { refuse('a signed record is not a transaction',cause); }
      if(same) signed.push({ record,tx });
    }
    if(!signed.length) refuse('nothing signed carries this payload');
    const { tx, record:{ artifactHash } }=signed[0];
    if(signed.some(({ record })=>record.artifactHash!==artifactHash || record.pinVersion!==pinned.pinVersion)) refuse('its signed records are not one artifact under this pin version');
    if(!HASH.test(tx.hash ?? '') || sha(JSON.stringify(tx))!==artifactHash) refuse('its bytes do not match their record');
    const held=await journal.get(lane(from));
    for(const row of [await journal.get(intent(tx.hash)),held?.hash===tx.hash ? held : null]) {
      if(row && (row.hash!==tx.hash || JSON.stringify(row.signedTransaction)!==JSON.stringify(tx)
        || ['network','chainIdentity','pinVersion'].some((k)=>row.networkBinding?.[k]!==pinned[k]))) refuse('a retained row under its hash differs');
    }
    return tx;
  }
  // The saved signature selects exactly one message. The node still has to place
  // that transaction in a committed block and give a readable signature domain.
  async function observeKept(hash, signed, client) {
    const unavailable={status:'unavailable',reason:'the retained payment cannot be verified'};
    const refuse=()=>fail('readback_unverified','the included native transfer differs from the retained original signed transaction');
    // Keep the ordinary non-inclusion answers. No replay of a read can establish
    // inclusion without the comparison below.
    const notIncluded=async(facts)=>{
      const result=await observePayDemTransferCore(hash,{...client,...facts});
      if(result.status==='included') refuse();
      return result;
    };
    let status, body, block;
    try { status=await client.getTransactionStatus(hash); }
    catch { return {status:'unavailable',reason:'transaction status read failed'}; }
    try {
      if(!verifiedInclusion(status)) return notIncluded({getTransactionStatus:async()=>status});
      [body,block]=await Promise.all([client.getTxByHash(hash),client.getBlockByNumber(status.blockNumber)]);
    } catch { return unavailable; }
    const {blockNumber}=status;
    const tx=body && Object.hasOwn(body,'response') ? body.response : body;
    const facts={getTransactionStatus:async()=>status,getTxByHash:async()=>body,getBlockByNumber:async()=>block};
    if(!tx?.content || tx.hash!==hash || tx.blockNumber!==blockNumber || typeof tx.status!=='string' ||
        !['confirmed','included','finalized'].includes(tx.status.toLowerCase()) ||
        !includedInBlock(block,hash,blockNumber) || !nativeAddress(tx.content.from_ed25519_address)) return notIncluded(facts);
    const {content,signature}=signed;
    if(body!==tx || signed.hash!==hash || sha(JSON.stringify(content))!==hash || signature?.type!=='ed25519' ||
        tx.signature?.type!==signature.type || tx.signature.data!==signature.data) refuse();
    const info=await client.getNetworkInfo().catch(()=>null);
    if(!info || Object.hasOwn(info,'error')) return unavailable;
    const prefix=await readTransactionSignaturePrefix(client.getNetworkInfo,blockNumber);
    if(prefix===null) return unavailable;
    const bare=signedBare(signed);
    if(!bare && (!prefix || !verifyDemosSignature({address:content.from,message:prefix+hash,signature:signature.data}))) refuse();
    if(!await nativeExecutionMatches(tx,signed,hash,client.getNetworkInfo)) refuse();
    // In the inclusion domain the ordinary reader can also report the fee edits.
    if(!bare || !prefix) return observePayDemTransferCore(hash,{...client,...facts,getTxByHash:async()=>({...tx,content})});
    if(tx.status!=='confirmed') return unavailable;
    const terms=nativeTransferTerms(content), timestamp=block.content.timestamp;
    if(!readable(terms,content.from) || content.data.length!==2 || content.data[1].nativeOperation!=='send' ||
        !Number.isSafeInteger(timestamp) || timestamp<0) return unavailable;
    return {status:'included',execution:'executed',nonce:terms.nonce,txHash:hash,payer:terms.payer.slice(2),payee:terms.to.slice(2),
      amountOs:terms.amountOs,blockNumber,includedAt:timestamp<1_000_000_000_000 ? timestamp*1000 : timestamp};
  }
  // Keep the signed bytes and binding selected by the reader when only the wallet lane holds the transfer.
  async function passiveRead(hash, signal, allowUnretained, original, saved, purchase) {
    const issued=await journal.get(intent(hash)) ?? saved;
    const retained=Boolean(issued?.hash===hash && issued.signedTransaction?.hash===hash && issued.signedTransaction.content?.type==='native' && issued.networkBinding);
    if(original && issued && (!retained || JSON.stringify(original)!==JSON.stringify(issued.signedTransaction)))
      fail('readback_unverified','the retained transaction changed during observation');
    const signed=original ?? (retained ? issued.signedTransaction : null);
    const reads=[]; let body, nestedEnvelope=false, dropped=false;
    const refuseEnvelope=()=>fail('readback_unverified','the passive observation has an additional response envelope');
    const read=(message,data)=>{ const answer=(message==='getTransactionStatus'
      ? raw({method:'nodeCall',params:[{message,data}]},{},{signal}).then(envelope=>{
          if(decodeDemosUnknownTransactionStatus(envelope)!==null) return {state:'unknown'};
          if(envelope?.result!==200) fail('upstream_unavailable','the pinned node did not return a usable observation');
          if(envelope.response && Object.hasOwn(envelope.response,'response')) { nestedEnvelope=true; refuseEnvelope(); }
          if(envelope.response?.state==='unknown') fail('upstream_unavailable','the pinned node did not return a usable observation');
          // Only a retained purchase can ask for locked readback. Passive and seller observations stay unchanged.
          if(purchase && retained && buyerPayment(issued) && envelope.response?.state==='dropped') {
            // Still cross-check the hash on a malformed report. Only the paired check in closingDrop can return unknown.
            dropped=isDemosDroppedThrough(envelope,0);
            return closingDrop(hash,envelope,issued,{signal}).then(ready=>({state:ready?'unknown':'pending'}));
          }
          return envelope.response;
        })
      : node(message,data,{signal}).then(value=>{
          if(message!=='getTxByHash' && value && Object.hasOwn(value,'response')) { nestedEnvelope=true; refuseEnvelope(); }
          return value;
        })); reads.push(answer); return answer; };
    let domain;
    const client={ getNetworkInfo:()=>domain??=read('getNetworkInfo',{}), getTransactionStatus:(h)=>read('getTransactionStatus',{hash:h}), getBlockByNumber:(n)=>read('getBlockByNumber',{blockNumber:n}),
      getTxByHash:async(h)=>{ const tx=await read('getTxByHash',{hash:h}); body=clone(tx); return tx; } };
    const result=await withSourceReadLock(journal,declaration?.bindingId,(key,run)=>lockUnlessAborted(signal,key,run),()=>fenced(async()=>{
      signal.throwIfAborted();
      const c=await context(), binder=makeBinder(false,signal);
      await (retained ? binder.recover(issued.networkBinding) : binder.bind());
      // The core reads body and block together; the fence is held until both settle.
      const observation=await (signed ? observeKept(hash,signed,client) : observePayDemTransferCore(hash,client)).finally(()=>Promise.allSettled(reads));
      signal.throwIfAborted();
      if(!sameContext(await context(),c)) fail('connection_changed','the connection changed during passive observation');
      return observation;
    },undefined,signal));
    // The core converts read errors to observations; keep this boundary's refusal after draining reads.
    if(nestedEnvelope) refuseEnvelope();
    if(dropped && ['pending','not-found'].includes(result.status)) return {...result,reason:'transaction state is dropped'};
    if(result.status!=='included'){
      if(!allowUnretained && !signed && result.status==='unavailable' && body?.status==='confirmed' && body.hash===hash){
        const address=nativeAddress(body.content?.from);
        if(address && (await journal.get(lane(address)))?.hash===hash)
          fail('readback_unverified','the native transfer has no retained intent');
      }
      return withTransaction(result,body);
    }
    if(!validInclusionHeight(result.blockNumber)) fail('readback_unverified','the transfer inclusion height is outside the signature domain');
    if(allowUnretained && issued==null) return withTransaction(result,body);
    if(!signed || body===undefined) fail('readback_unverified','the included native transfer has no retained original signed transaction');
    // node() removed the RPC envelope; the core must interpret this same body.
    if(Object.hasOwn(body,'response')) fail('readback_unverified','the included native transfer has an additional response envelope');
    return withTransaction({...result,sourceDisposition:'included'},body);
  }
  const capability = Object.freeze({
    ...(agreement && !settlement ? { giveBackLease:request => trackedWrite(() => giveBackLease(request)).catch(() => heldLease('unreadable')) } : {}),
    ...(reopenGrants?{reopenWithheldBroadcast:(request)=>trackedWrite(()=>reopenWithheldBroadcast(request)),
      reopenEligibility:(scope)=>tracked(()=>{ network.assertSame(); return reopenEligibility(scope); })}:{}),
    ...(demo?{withWalletNonceLock:(scope,work)=>trackedWrite(()=>withWalletNonceLock(scope,work))}:{}),
    ...(settlement?{recoverStorageWrite:(request)=>trackedWrite(()=>recoverStorageWrite(request)),
      onStorageWriteResend(listener) { if(typeof listener!=='function')throw new TypeError('resend listener required');resendListeners.add(listener);return()=>resendListeners.delete(listener); }}:{}),
    ...(agreement?{pins:pinned,transportBinding:declaration,journal,...publications,
      inspectWalletNonceLane:(scope)=>tracked(()=>{ network.assertSame(); return inspectWalletNonceLane(scope); }),
      // What the source, in any process on this journal, has claimed of one
      // prepared transfer (payload: the unsigned transfer the plugin handed
      // to the wallet), with no network read: 'signature-lease', the stage of
      // a retained transfer with its terms, or null.
      nativeTransferClaimed:(address,payload)=>tracked(async()=>{
        const transfer=await identityOf(payload?.content);
        if(!transfer?.readable || !ADDRESS.test(address ?? '')) fail('invalid_params','an exact native transfer is required');
        return transferClaimed(address,transfer);
      }),
      // Whether this source keeps a cancelled payment (cancelNativeTransfer)
      // with the settlement terms of one prepared transfer by this payer, so
      // it refuses that transfer at every gate: the same records and
      // comparison as those refusals (cancelledTransfer), read from this
      // durable journal with no network read, lock or write.
      nativeTransferCancelled:(address,payload)=>tracked(async()=>{
        const transfer=await identityOf(payload?.content);
        if(!transfer?.readable || !ADDRESS.test(address ?? '') || payload.content.from!==address) fail('invalid_params','an exact native transfer by this payer is required');
        return (await cancelledTransfer(address,transfer)) !== null;
      }),
      // Whether this source refuses one prepared transfer by this payer for a
      // cancelled payment's terms, read from this durable journal with no
      // network read, lock or write: { cancelled, refusal }, cancelled while
      // it keeps such a cancellation (as nativeTransferCancelled), refusal
      // ({ gate, refusedAt }) once it refused this exact payload for one
      // (refusedKey), which outlives that record; null when neither. Either
      // way nothing with these terms was sent through this source: such a
      // record is kept only while nothing with them is claimed or retained
      // unread (cancelNativeTransfer), every gate refuses them while it is
      // kept, and it is never pruned.
      nativeTransferRefused:(address,payload)=>tracked(async()=>{
        const transfer=await identityOf(payload?.content);
        if(!transfer?.readable || !ADDRESS.test(address ?? '') || payload.content.from!==address) fail('invalid_params','an exact native transfer by this payer is required');
        const refused=(await paymentRow(refusedKey(address)))?.refusals?.find((r)=>samePayload(r,transfer)) ?? null;
        const cancelled=(await cancelledTransfer(address,transfer)) !== null;
        return refused || cancelled ? { cancelled,refusal:refused ? { gate:refused.gate,refusedAt:refused.refusedAt } : null } : null;
      }),
      // What used the nonce of one prepared transfer by this payer, as this
      // source retained and reads it back, sending nothing: { hash, sameTerms }
      // for its retained write by this payer at that nonce on the pinned
      // network that reads back included (readback; an observed one already
      // did), sameTerms when that write has this transfer's settlement terms;
      // 'pending' while such a write is retained but not read back included
      // or failed, or is included with an unreadable term and may be this
      // transfer; null when it retained none but failed ones (the nonce was
      // used outside this source).
      nativeNonceConsumer:(address,payload)=>tracked(async()=>{
        const transfer=await identityOf(payload?.content);
        if(!transfer?.readable || !ADDRESS.test(address ?? '') || payload.content.from!==address) fail('invalid_params','an exact native transfer by this payer is required');
        const retained=new Map();
        for(const [key,r] of await paymentJournalCall(() => journal.entries())) {
          const issued=key.startsWith('devnet/native-transfer/');
          if((issued || key===lane(address)) && r?.signedTransaction?.content?.from===address && r.nonce===transfer.nonce && HASH.test(r.hash ?? '')
            && r.networkBinding?.network===pinned.network && r.networkBinding.chainIdentity===pinned.chainIdentity && (issued || !retained.has(r.hash))) retained.set(r.hash,r);
        }
        let pending=false;
        for(const [hash,r] of retained) {
          if(r.stage==='failed'){ if(unfinished(r))pending=true; continue; }
          const read=r.stage==='observed' ? { disposition:'included' } : await readback(address,hash).catch(error => { if(interruptsReadback(error)) throw error; return { disposition:'pending' }; });
          if(read.disposition==='included') {
            const terms=nativeTransferTerms(r.signedTransaction.content),sameTerms=sameTransfer(terms,transfer);
            if(sameTerms || !mayBeTransfer(terms,transfer)) return { hash,sameTerms };
            pending=true;
          } else if(read.disposition!=='failed') pending=true;
        }
        return pending ? 'pending' : null;
      }),
      // The plugin's cancellation of one native payment handoff (operationId,
      // and payload as above), under the payer's lane lock. Once the source
      // has claimed that transfer it is not cancelled: a payment may be on its
      // way. Otherwise unissued(), the plugin's proof that nothing was sent,
      // decides, and a cancellation keeps the transfer's settlement terms
      // (and its payload digest), durably, before it is reported, so the
      // source never confirms or sends a transfer that could settle it,
      // however it was re-signed. The payload must carry its own time, as the
      // one the wallet names does. With `closing`, unissued({ payloadDigest,
      // ownEntry }) also closes the payment first (cancelClosed).
      cancelNativeTransfer:({address,operationId,payload,unissued,closing=false,expiredClaim})=>trackedWrite(async()=>{
        const transfer=await identityOf(payload?.content);
        if(!transfer?.readable || !Number.isSafeInteger(payload.content.timestamp) || payload.content.timestamp<=0 || !ADDRESS.test(address ?? '') || payload.content.from!==address
          || typeof operationId!=='string' || !operationId || typeof unissued!=='function' || typeof closing!=='boolean') fail('invalid_params','an exact prepared native transfer by this payer is required');
        return paymentJournalLock(journal,lane(address),async()=>{
          const claimed=await transferClaimed(address,transfer);
          if(claimed) return { cancelled:false,claimed };
          if(closing) return cancelClosed(address,transfer,operationId,unissued);
          if(await unissued()!==true) return { cancelled:false,claimed:null };
          // Keep every cancellation and record a repeated decision only once.
          const held=await cancelledPayments(address);
          if(!held.some((t)=>t.operationId===operationId && samePayload(t,transfer))) {
            await retain(cancelledKey(address),{ cancelledPayments:CANCELLED_PAYMENTS,transfers:[...held,{ ...termsOf(transfer),operationId,cancelledAt:new Date(now()).toISOString() }] });
          }
          // Keep the durable refusal first. A stop before either remaining save leaves the purchase counted.
          if(expiredClaim) await journal.withWalletLock(claimsKey(address),async()=>{
            const list=await paymentRow(claimsKey(address));
            const claims=wholeList(list,'transferClaims','dacs-chatgpt-plugin/native-transfer-claims/v1','claims',isClaimRow);
            if(claims.length!==1 || live(claims[0]) || !samePayload(transfer,claims[0]) || canonicalize(claims[0])!==canonicalize(expiredClaim))
              fail('journal_error','the expired payment claim changed');
            await retain(claimsKey(address),{ ...list,claims:[] });
          });
          return { cancelled:true,claimed:null };
        });
      }),
      // Server-only, read-free proof: even an acquiring lease or finishing RPC can still issue evidence.
      // An expired lease with no running confirm/broadcast can issue nothing (claimLease); fenced() frees it.
      isWalletIdle:(address)=>{ const l=byAddress.get(address); return ADDRESS.test(address??'') && !closed && (!l || (l.expiresAt<=now() && l.busy===0)) && inFlight.size===0; },
      // Only a current binding for this request and connection lets observeBinding answer without a node read, journal lock
      // or fence. A miss or expiry goes through sourceRead, as does each readRpc. Both enforce the transport's limits.
      checkRoute,
      observeBinding:async({signal,timeoutMs:bindTimeoutMs=timeoutMs,chainCheck}={})=>{
        network.assertSame();
        if(!Number.isSafeInteger(bindTimeoutMs) || bindTimeoutMs<1 || bindTimeoutMs>timeoutMs) fail('invalid_params','an observation deadline is an integer from 1 to the transport timeout');
        if(chainCheck!==undefined){
          signal?.throwIfAborted();
          const pending=requestChecks.kept(chainCheck);
          const kept=await (signal ? settleOnAbort(pending,signal) : pending);
          signal?.throwIfAborted();
          if(kept)return kept;
        }
        return sourceRead(signal,()=>requestChecks.check(chainCheck,()=>makeBinder(false,signal,bindTimeoutMs).bind()));
      },
      readRpc:(path,body,options)=>observe(path,body,options),
      // `chainCheck()`, asked at each read, names the request that read belongs to, or undefined.
      chainReader:({chainCheck=()=>undefined}={})=>{
        const reader=createDemosChainReader({rpcUrl:pinned.endpoint,network:pinned.network,pinnedIdentity:pinned.chainIdentity,fetchImpl:async(url,options={})=>new Response(JSON.stringify(await capability.readRpc(new URL(url).pathname,options.body?JSON.parse(options.body):undefined,{signal:options.signal,chainCheck:chainCheck()})),{status:200,headers:{'content-type':'application/json'}})});
        async function observeTransfer(hash,purchase=false,options){
          options?.signal?.throwIfAborted();
          // A stopped write can leave just the lane, and a failed answer need not name its payer.
          let issued=await journal.get(intent(hash));
          if(!issued && journal.entries){
            const rows=(await journal.entries()).filter(([key])=>isNativeWalletLaneKey(key)).map(([,row])=>row);
            issued=rows.find((row)=>row?.hash===hash && row.networkBinding?.network===pinned.network && row.networkBinding?.chainIdentity===pinned.chainIdentity && row.networkBinding?.pinVersion===pinned.pinVersion);
          }
          const kept=issued?.signedTransaction;
          const retained=issued?.hash===hash && kept?.hash===hash && kept.content?.type==='native' && issued.networkBinding;
          const result=retained ? await readWithDeadline(hash,{signal:options?.signal},issued,purchase).then((read)=>withDisposition(read))
            : await reader.observeTransfer(hash,options);
          options?.signal?.throwIfAborted();
          // A purchase also counts a placed answer that is no valid transfer, as a used nonce, and acts on one that calls the
          // payment failed. For a payment retained here, such an answer must be of the signed bytes too: otherwise it stays unread.
          const included=result.status==='included';
          if(included && !validInclusionHeight(result.blockNumber)) fail('readback_unverified','the transfer inclusion height is outside the signature domain');
          if(included || (purchase && ['invalid','failed'].includes(result.status))){
            if(issued?.signedTransaction?.content?.type==='native'){
              if(!included && result.blockNumber===undefined){
                if(!(await retainedBodyMatches(issued,hash,observedTransaction(result),options?.signal)))fail('readback_unverified','the answer about the retained payment is not of its original signed transfer');
                return result;
              }
              const observed=await capability.binding({phase:'readback',address:issued.signedTransaction.content.from,hash});
              if(observed.disposition!=='included' && !(purchase && included && observed.disposition==='failed'))fail('readback_unverified','included payment facts do not resolve the retained original signed transfer');
              if(purchase && included)return withDisposition(result,observed.disposition);
            }
          }
          return result;
        }
        // Buyer verification also requires the retained source verdict for an included payment.
        return {...reader,observeTransfer:(hash,options)=>observeTransfer(hash,false,options),observePurchaseTransfer:(hash,options)=>observeTransfer(hash,true,options),observePassiveTransfer,observeRetainedTransfer};
      }}:{}),
    onPurchaseStep(listener) { if(typeof listener!=='function')throw new TypeError('timeline listener required');stepListeners.add(listener);return()=>stepListeners.delete(listener); },
    profile:implementation.profile,
    binding(request,options) {
      const bind = () => implementation.binding(request,waitSignal(request,options));
      if (request?.phase === 'release') return tracked(bind);
      if (request?.phase === 'readback') return tracked(() => { network.assertSame(); return bind(); });
      return trackedWrite(bind);
    },
    walletBinding:(request,headers,options)=>request?.phase==='release' ? tracked(()=>implementation.walletBinding(request,headers,options)) : request?.phase==='readback' ? tracked(()=>{ network.assertSame(); return implementation.walletBinding(request,headers,options); }) : trackedWrite(()=>implementation.walletBinding(request,headers,options)),
    rpc:(body,headers)=>body?.method==='nodeCall' ? tracked(()=>{ network.assertSame(); return implementation.rpc(body,headers); }) : trackedWrite(()=>implementation.rpc(body,headers)),
    reserveRpcAuth,
    async close() {
      closed=true; // admit no new work while draining bounded in-flight RPC
      closing.abort(Object.assign(new Error('the native transport is closed'),{code:'transport_closed'}));
      await Promise.allSettled([...inFlight]);
      for(const l of [...leases.values()]) await stopLease(l);
    },
  });
  const readActiveDomain = target => target !== journal ? undefined : (network.assertSame(), sourceRead(undefined, async () => {
    const b = makeBinder(false), before = await b.bind();
    return recordActiveDomain(b, before);
  }));
  if (agreement) authorizations.set(capability, new Map());
  domainReaders.set(capability, readActiveDomain);
  if (agreement) registerPaymentLane(capability, { journal, laneLock, lane, intent, retain });
  (demo?demoCapabilities:delivery?deliveryCapabilities:settlement?settlementCapabilities:agreement?agreementCapabilities:capabilities).add(capability); return capability;
}
