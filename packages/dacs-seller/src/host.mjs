// Standalone seller host: one seller agent for one signed Listing, behind the
// authenticated seller transport and its durable journal, on a public listener.
//
// The operator picks one of two listener modes (`listener`, admitListener below). In
// `proxy` mode the host listens on literal loopback over plain HTTP and a reverse proxy
// that terminates TLS forwards to it. In `tls` mode the host listens on an IP address
// with the operator's certificate and key. Either way `listener.publicOrigin` is the
// Listing's `seller.publicEndpoint` byte for byte, and a request is served only under
// the `Host` that origin names. No option other than `listener` and no environment
// variable changes the mode.
//
// The host only composes package modules. It takes the data directory's state
// lock first, then calls the operator's capability factory, which opens its
// journals and capabilities under that lock. The factory supplies the signer
// (the seller key's signing roles: the agent signs its
// effects with `sign` inside the host's effect boundary, its durable state
// signs its journal with `integritySigner`, and discovery, read answers and
// refusals are signed with `readOnlyAnswerSigner`) and the native capabilities, which are required:
// the host never builds a fixture substrate, and it starts only with the whole
// chain to delivery (native payment evidence anchored by one
// createPaymentEvidenceWalletJournal, with that journal's
// `reconcilePaymentEvidence`, so an anchor whose outcome is unknown always has
// a way to land and is never signed twice: with the production wallet session
// the host takes that journal and its consumer from the finalized session and
// refuses operator-supplied ones, and with any other `walletSession` the
// operator passes both and any other pair is refused; the DEM
// delivery context, whose Vet references the Agreement carries, and native DEM
// delivery) and the steward-signed rail authority each session pins, so it
// never commits an Agreement it cannot settle or holds a paid order with no
// way on. The optional `resumeDeliverableCreate` is the Deliverable journal's
// guarded resume (createDeliverableWalletJournal, whose guarded submitAuthorized
// the delivery capability must be made with): with it a signed Deliverable
// CREATE whose answer was lost is sent again, unchanged and only while the order
// is still authorized, instead of holding the paid order for good.
// The optional `afterPaymentObservation({ jobId, txHash, observation })` is
// awaited after a payment claim's transfer observation and before its
// settlement claim; one that rejects makes the claim answer indeterminate.
// Each new session is opened only for a presentation that carries a
// challenge this host issued for its job and buyer (through the signed
// challenge route; the first attempt, on the context route, consumes it) into
// the transport store's one challenge ledger, on a
// Listing the agent's own revocation check (core checkListingRevocation over
// the operator's readings) finds not revoked, and under the operator's
// seller-owned sessionAdmission (session-admission.mjs): both parties' exact
// profile and the Vet records the Agreement references.
// The host mounts the challenge route and the context route on the wire, once
// the startup sweep of unfinished context rows is done. The context route runs
// the operator's `demDeliveryContext` provider for each admitted request. That
// work can outlive its answer, so `close()` waits for it before it releases
// the stores and the state lock. The host takes no policy hold for a context step.
// After the lock and the factory, the production authority reader over walletSession and participantImplementations
// binds the SDK's approved TP-1 identity. The host checks kit-format.json and finalizes the wallet session with
// its one effect boundary over <dataDirectory>/effects. The production artifact anchor must be the port's own
// handle. The factory's optional afterFinalize hook runs before the host opens <dataDirectory>/wire-journal
// under a 300 s lease. An unusable journal refuses startup. The wire context holds the binding, journal and
// signer. It authenticates every request and signs each answer (seller-wire-requests.mjs). The transport store
// journals the routes.
import { existsSync, mkdirSync, opendirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { SELLER_FULFILMENT_VET_MODES, isCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, admitWireArtifact, isPublicEndpoint, completeWireEffect, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { createAbandonedPurchaseState, operationStateForAbandonment } from './dacs/abandoned-purchase.mjs';
import { twoSidedProfile } from './dacs/session-admission.mjs';
import { hasEveryPaymentRecord } from './dacs/payment-phase.mjs';
import { createAccountingReconciler } from './dacs/accounting-reconciliation.mjs';
import { admissionBuyerReader } from './dacs/admission-buyer-reader.mjs';
import { commitOnSignatureConfig } from './dacs/commit-on-signature.mjs';
import { createDiscoveryPublisher } from './discovery-document.mjs';
import { sellerPolicyDigest, wireTwoSidedHost } from './dacs/two-sided-host.mjs';
import { assertTwoSidedStart } from './dacs/two-sided-release.mjs';
import { createContextWorkRegistry } from './dacs/context-work-registry.mjs';
import { deliverableJournalFor } from './dacs/deliverable-wallet-journal.mjs';
import { demDeliveryContextHost, demDeliveryContextVetMode } from './dacs/dem-delivery-context-consumer.mjs';
import { addressForClaim } from './dacs/demos-claims.mjs';
import { createExplicitResume } from './dacs/explicit-resume.mjs';
import { createHostOwnership, hostStartUnsettled } from './dacs/host-ownership.mjs';
import { openSellerStages } from './dacs/host-stages.mjs';
import { JOURNAL_ACCOUNTING_FILE } from './dacs/journal-accounting-file.mjs';
import { admitCapabilityNames, admitFinalizedCapabilities, admitStartOptions, connectionIdentityObserver, newOrdersUntilOption, productionPaymentPairOptionError } from './dacs/host-start-options.mjs';
import { assertKitDataFormat } from './dacs/kit-data-format.mjs';
import { activeRig } from '@kynesyslabs/dacs/rig';
import { PASSIVE_RETAINED_READ, isDeadRefusedCreate, isProvenUnsignedAbsence } from './dacs/native-dem-delivery-consumer.mjs';
import { isPaymentEvidenceWalletJournalPair } from './dacs/payment-evidence-wallet-journal.mjs';
import { publicSignedCreatesFor } from './dacs/public-signed-creates.mjs';
import { listingPin } from './dacs/purchase-protocol.mjs';
import { createResumeProofLedger } from './dacs/resume-proof-ledger.mjs';
import { admissionRecordReader, admissionVetRowReader, createContextAdmissionTransaction } from './dacs/seller-admission-transaction.mjs';
import { createOperatorAbort } from './dacs/operator-abort.mjs';
import { PAYMENTS_TO_CHECK_DIRECTORY, recordPaymentToCheck, reviewMissingDeliveries } from './dacs/payments-to-check.mjs';
import { createSellerAgent, receiptFeeCeilingsConfig } from './dacs/seller-agent.mjs';
import { createClosedBootstrapGate } from './dacs/closed-bootstrap-gate.mjs';
import { DEFAULT_SELLER_MAX_JOBS } from './dacs/seller-capacity-defaults.mjs';
import { completedContextOutcome, contextOperationView, createSellerContextRecords, createSellerContextRoute, createWireSellerContextRoute, savedEvaluationFor } from './dacs/seller-context-route.mjs';
import { SELLER_HTTP_MAX_SCOPES, createOrdinaryCompletionPort, createSellerHttpHandler } from './dacs/seller-http.mjs';
import { createPurchaseCapacity } from './dacs/seller-purchase-capacity.mjs';
import { createLiveAttemptGate, createReservationCoordinator } from './dacs/seller-reservation-accounting.mjs';
import { sellerCapabilityStore } from './dacs/seller-delegated-capabilities.mjs';
import { createDelegatedCommand, keptPaymentCommands, mergedCommandRows } from './dacs/seller-delegated-command.mjs';
import { createOpenPaymentPass } from './dacs/seller-open-payments.mjs';
import { createContextCommandRows } from './dacs/seller-delegated-context.mjs';
import { createEffectCommandRows } from './dacs/seller-effect-rows.mjs';
import { copyDelegatedKey, openDelegatedCustody, sellerSessionStore } from './dacs/seller-delegated-keys.mjs';
import { createDelegatedSessionRoutes } from './dacs/seller-delegated-sessions.mjs';
import { createSellerEndpointProof } from './dacs/seller-endpoint-proof.mjs';
import { PROFILE_JOB_HELD } from './dacs/seller-saved-request.mjs';
import { SellerTransportError, createSellerTransportStore, sellerStoreInternals } from './dacs/seller-transport-auth.mjs';
import { createWireContext } from './dacs/seller-wire-requests.mjs';
import { createVerifiedDeploymentEvidenceReader, lastNewOrderAt, readPackagedDeploymentRecord } from './devnet-demo/deployment-qualification.mjs';
import { operatorBuyerAccessConfig } from './devnet-demo/buyer-access.mjs';
import { DURABLE_SYNC } from './devnet-demo/durable-file.mjs';
import { watchUnpaidCommitments } from './devnet-demo/unpaid-commitment.mjs';
import { expiredAgreement, sweepCommitments } from './devnet-demo/commitment-close.mjs';
import { bindCommitmentExpiry } from './dacs/seller-durable-state.mjs';
import { bindCommitmentWindow } from './devnet-demo/commitment-window.mjs';
import { isSellerWalletSession } from './devnet-demo/seller-wallet-session.mjs';
import { NEVER_DISPATCHED } from './devnet-demo/withheld-vet.mjs';
import { vetCleanupReader } from './devnet-demo/vet-cleanup-read.mjs';
import { createStopCheck, killState, readStopPredicate } from './kill-switch.mjs';
import { acquireSellerStateLock } from './devnet-demo/seller-state-lock.mjs';
import { trackConnections } from './host-connections.mjs';
import { createHostEffectGate } from './host-effect-gate.mjs';
import { listenOrRefuse } from './host-listen.mjs';
import { createOwnedWork, startDeadline } from './host-owned-work.mjs';
import { createHostPhases } from './host-phases.mjs';
import { watchStartupAbort } from './host-startup-abort.mjs';
import { wireJournalState } from './journal-directory-state.mjs';
import { assertKitOperationAdmitted, kitOperationAdmitted } from './kit-operation-guard.mjs';
import { codedError } from './dacs/coded-error.mjs';
import { createPublicRoutes } from './public-routes.mjs';
import { createHostReadiness } from './readiness.mjs';
import { boundedArtifactReads } from './bounded-artifact-reads.mjs';

/** The one Vet mode the kit host runs its agent in: the TP-1 G3 orchestrator mode,
 * in which the seller verifies and signs both Vet records. No option, environment
 * variable, Listing member or request field selects another. */
export const KIT_TP1_VET_MODE = SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator;
// One journal for every seller route; its lease must exceed the 240 s context step.
const KIT_JOURNAL_LEASE_MS = 300000;
// The reservation budget of the wire accounting rows that still count.
const DEFAULT_MAX_RECORDS = 10000;
const JOURNAL_DIRECTORY = 'wire-journal';
const TRANSPORT_STORE_FILE = join('transport', 'transport.sqlite');
const LOOPBACK = new Set(['127.0.0.1', '::1']);
// Deadlines for reading a request; the handler bounds the body itself.
const TIMEOUTS = Object.freeze({ headersTimeout: 10000, requestTimeout: 15000, keepAliveTimeout: 5000 });
const MAX_HEADER_SIZE = 16384;
const MAX_HEADERS_COUNT = 64;
// Node checks connections for a stalled header every 30 s unless told otherwise, which would let one outlive `headersTimeout`.
const CONNECTIONS_CHECKING_INTERVAL_MS = 1000;
// Node waits 120 s for a TLS handshake unless told otherwise; a client gets the header deadline to finish it.
const TLS_HANDSHAKE_TIMEOUT_MS = TIMEOUTS.headersTimeout;
const MAX_PORT = 65535;
const LISTENER_KEYS = Object.freeze({ proxy: Object.freeze(['mode', 'host', 'port', 'publicOrigin']), tls: Object.freeze(['mode', 'host', 'port', 'publicOrigin', 'tls']) });
const TLS_KEYS = Object.freeze(['cert', 'key']);
// The admission transaction bounds its policy call; the host takes no policy hold, so the call answers at once.
const CONTEXT_POLICY_DEADLINE_MS = 10000;
const NO_HOLD_POLICY = Object.freeze({ reserve: async () => null, release: async () => {} });
// How often a running host re-runs the admission sweep over unfinished context rows.
const SWEEP_INTERVAL_MS = 60000;

// Compensation's evidence for the two Vet sink addresses of a context row. The seller's own journals are asked first (`unsignedProof`, when the
// anchor has it): their proof that nothing was signed or saved for the address needs no buyer access, as a compensating row names no buyer. Without
// that proof the anchor's own fresh, passive readback answers: its proof that the node refused the CREATE and it can no longer be included, or a
// present Vet whose receipt for this address is finalized and verifies. Its proof that no CREATE intent was kept reads no approval ledger, so it
// counts only from an anchor without `unsignedProof`, which the reader of the kit's own anchor (vetCleanupReader) always has. Any other answer
// proves nothing, so the row keeps its hold and its slot.
const vetAddressEvidence = (anchor, kitCleanup, store) => (row) => Promise.all([row.vetAddresses.buyer, row.vetAddresses.seller].map(async (address) => {
  const artifactKind = 'CompositeVerificationRecord';
  if (isProvenUnsignedAbsence(await anchor.unsignedProof?.({ logicalAddress: address, artifactKind }))) return { address, kind: 'proven-unsigned' };
  const read = await anchor.readRetained({ logicalAddress: address, artifactKind, fresh: true, proofOfNoIntent: true }, PASSIVE_RETAINED_READ);
  // An ordinary seller can save an opening too. The admission transaction checks the job's profile and peer before release.
  if (kitCleanup && read === NEVER_DISPATCHED) {
    const { saved, admission } = store.readSavedRequest(row.jobId);
    if (saved !== undefined && admission === null) return { address, kind: 'never-dispatched' };
  }
  if (!anchor.unsignedProof && isProvenUnsignedAbsence(read)) return { address, kind: 'proven-unsigned' };
  if (isDeadRefusedCreate(read)) return { address, kind: 'retired' };
  const landed = read?.status === 'present' && read.receipt?.logicalAddress === address && read.receipt.state === 'finalized'
    && await anchor.verifyReceipt({ logicalAddress: address, artifact: read.artifact, artifactKind, receipt: read.receipt, fresh: true }) === 'valid';
  return { address, kind: landed ? 'executed' : 'undetermined' };
}));
// Verify the record at observation so the host can reopen existing orders on any clock.
// The order clock and the buyer's generatedAt must both respect the earlier cutoff.
async function lastOrderFor(listing, value) {
  if (listing.pricing?.price?.currency !== 'DEM') return newOrdersUntilOption(value);
  const deadlineSecAfterCommit = listing.terms?.deadlineSecAfterCommit;
  if (!Number.isSafeInteger(deadlineSecAfterCommit) || deadlineSecAfterCommit < 0) throw new TypeError('a DEM Listing needs a deadline in seconds');
  const limit = await lastNewOrderAt({ deadlineSecAfterCommit, readDeploymentEvidence: async ({ signal }) => {
    const recordBytes = await readPackagedDeploymentRecord({ signal });
    const recordTime = () => JSON.parse(Buffer.from(recordBytes).toString('utf8')).payload.observedAt;
    const read = createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: 2_592_000_000, clock: { now: recordTime } });
    return read({ signal });
  } });
  return newOrdersUntilOption(value, limit);
}


// The session and capability stores register their tables under the host lease, which a host started under KILL or a stop request
// does not hold, so each store over the custody's handle is made by `make()` for the first request that reaches it (a stopped host
// refuses before that).
function deferredStore(make) {
  let store = null;
  return new Proxy(Object.freeze({}), { get: (_, member) => (store ??= make())[member] });
}

// The startup pass over the delegated session keys, before the host listens. Under KILL or a stop request it writes nothing and
// the start goes on, as every other effect refuses then; any other failure fails the start.
function sweepDelegatedKeysAtStartup(sessions, isStopped) {
  try { sessions.sweep(); } catch (error) {
    if (!(error instanceof SellerTransportError && error.code === 'seller_stopped' && isStopped())) throw error;
  }
}

// The early commitment setting: undefined when absent (an existing folder keeps its saved choice), else exactly true or false; any other value is refused with `commit_on_signature_invalid`.
const admitCommitOnSignature = (value) => {
  if (value === undefined) return undefined;
  try { return commitOnSignatureConfig(value); } catch (cause) { throw Object.assign(new TypeError(cause.message, { cause }), { code: 'commit_on_signature_invalid' }); }
};

const journalAccountingMismatch = (detail, cause) => codedError('kit_journal_accounting_mismatch', detail, { cause });

// Until startup reconciles the journal with the store, a fresh kit store must not meet a journal
// that already holds reservations. Stops at the first such entry; nothing is deleted. A journal that
// cannot be listed refuses with its cause. A missing or non-directory path is left to the journal's own checks.
function assertJournalHoldsNoAccounting(journalDirectory) {
  let directory;
  try { directory = opendirSync(journalDirectory); } catch (cause) {
    if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') return;
    throw journalAccountingMismatch('the wire journal cannot be listed', cause);
  }
  let held = null;
  try {
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        if (JOURNAL_ACCOUNTING_FILE.test(entry.name)) { held = entry.name; break; }
      }
    } finally { directory.closeSync(); }
  } catch (cause) { throw journalAccountingMismatch('the wire journal cannot be listed', cause); }
  if (held !== null) throw journalAccountingMismatch(`${JOURNAL_DIRECTORY}/${held} exists but the kit store is new`);
}

const listenerInvalid = (detail, cause) => Object.assign(new TypeError(`listener_invalid: ${detail}`, cause === undefined ? undefined : { cause }), { code: 'listener_invalid' });
const listenerOriginMismatch = (detail) => Object.assign(new TypeError(`listener_origin_mismatch: ${detail}`), { code: 'listener_origin_mismatch' });
const hasExactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// The listener capability, checked after the state lock and the capability factory, before a socket or any state of the host's own: a closed set of members for the mode, a bind host the mode allows, a port,
// a `publicOrigin` that the wire accepts as an endpoint and that is the Listing's own endpoint byte for byte, and for `tls` a certificate and
// key that make a usable pair. Returns the mode's bind address, the `Host` the Listing's endpoint names, and the TLS options.
function admitListener(listener, listing) {
  const keys = typeof listener?.mode === 'string' && Object.hasOwn(LISTENER_KEYS, listener.mode) ? LISTENER_KEYS[listener.mode] : undefined;
  if (keys === undefined || !hasExactKeys(listener, keys)) throw listenerInvalid('the listener is { mode: "proxy", host, port, publicOrigin } or { mode: "tls", host, port, publicOrigin, tls: { cert, key } }');
  const { mode, host, port, publicOrigin } = listener;
  if (mode === 'proxy' && !LOOPBACK.has(host)) throw listenerInvalid('a proxy listener binds only literal loopback (127.0.0.1 or ::1)');
  if (mode === 'tls' && (typeof host !== 'string' || isIP(host) === 0)) throw listenerInvalid('a tls listener binds an IP address literal');
  if (!Number.isSafeInteger(port) || port < 0 || port > MAX_PORT) throw listenerInvalid('port must be an integer from 0 to 65535');
  if (!isPublicEndpoint(publicOrigin)) throw listenerOriginMismatch('publicOrigin is not a public endpoint: https, an authority and nothing after it');
  if (publicOrigin !== listing.seller.publicEndpoint) throw listenerOriginMismatch('publicOrigin differs from the Listing\'s seller.publicEndpoint');
  const admitted = { mode, host, port, publicOrigin, expectedHost: new URL(publicOrigin).host, tls: undefined };
  if (mode === 'proxy') return admitted;
  const pem = (value) => (typeof value === 'string' || Buffer.isBuffer(value)) && value.length > 0;
  if (!hasExactKeys(listener.tls, TLS_KEYS) || !TLS_KEYS.every((key) => pem(listener.tls[key]))) throw listenerInvalid('a tls listener needs tls: { cert, key }');
  try { createSecureContext(listener.tls); } catch (cause) { throw listenerInvalid('the certificate and key are not a usable pair', cause); }
  return { ...admitted, tls: { cert: listener.tls.cert, key: listener.tls.key } };
}

// Resolves once the host listens: { url, publicOrigin, listingPin, seller, timeouts, drain(), close(options), idle({ deadlineMs }), phase() } (host-phases.mjs),
// plus `sessions` { begin, state, sweep, reports, retireNow } when `delegatedSessions` is given; `retireNow` records one job's report and deletes no key. Once the host is closed every effect refuses `seller_stopped` with `reason` 'host-closed'.
// `delegatedSessions: { encryptionKey }` requires a 32-byte Uint8Array; any other value throws TypeError
// `seller_session_key_invalid` before the lock. The host copies it before locking and seals delegated keys with it in the transport store.
// Keys are reported at startup and after each periodic sweep. The copy is zeroed on start failure, or after the store closes and before unlocking.
// Delegated hosts serve `/dacs/v1/sessions/begin`: wallet proof gets a session claim signed by the seller's read-only role; ordinary hosts return not found.
// Direct nonpublic Base requests refuse 403 seller_session_identity_required; `/dacs/v1/sessions/commands` serves state, buyer-copy, context, proposal, commitment, payment and bundle commands.
// `url` is the local listener's address (http in proxy mode, https in tls mode) and
// `publicOrigin` the origin the Listing advertises.
// It takes two options, `{ dataDirectory, buildCapabilities }`, and four optional ones: an AbortSignal `signal` with
// `abortDeadlineMs` (milliseconds; each refused alone or malformed with a TypeError before the lock), a `beforeListen`
// function and `delegatedSessions` (above). The host awaits `beforeListen({ requestAdmissionCompensation, register })` under the lock, after its startup sweep and
// before it listens: `requestAdmissionCompensation(jobId, { trigger: 'operator-abort' })` is the operator's abort of one job
// (operator-abort.mjs) and `register` is the lease's. A hook that rejects fails the start with its error. When `signal` aborts, the start
// stops at its next awaited step, the effect gate and request gate close, the host enters `closed` and closes what it opened,
// within `abortDeadlineMs`, then rejects `host_start_aborted` (cause: the signal's reason); one already aborted rejects so before the
// lock. Work that has not settled by then, or a closer that fails, rejects `host_start_unsettled` with the lock kept, and the caller
// owns ending the process. The signal reaches only the start: the running host it returns stops through drain() and close().
// It starts in this order: the kit's operation guard, the Node
// runtime, those options and the private data directory, the directory's state lock, then one call of
// `buildCapabilities(lease)`. The factory runs only while this host holds the lock, so it is where every writable journal and
// live capability is opened. `lease` is frozen `{ dataDirectory, register(close, settled, { stop }), ... }` (host-phases.mjs): `register` hands the host
// a closer for what the factory opened (with an optional promise for its work still running), and the host closes
// registrations newest first, before its own store, and releases the lock last. The factory resolves the capabilities
// object (every member the host takes, but never `dataDirectory`); the host owns its `walletSession` port from the
// factory's return, before it checks the rest, and may call the port's close() twice, so a second call must return the first outcome.
// The result's optional `afterFinalize({ session, binding, observeIdentity, lease })` supplies the session capabilities instead:
// `agreementAnchor`, `demDeliveryContext`, `railAuthority`, `sessionAdmission` and `readCommitmentReceipt`, and with the production
// wallet session also `nativeDemDelivery`; the factory's result then must not carry them. The host calls it once, under the lock,
// after it finalized the wallet session and before any store of its own, with that finalized session, the TP-1 binding, an
// identity observer (connectionIdentityObserver over the port's `connectionAuthority`) and the factory's lease. What the hook
// registers closes before the wallet session. A hook that throws, or whose result is refused with a TypeError, fails the start.
// Rejects with KitOperationGuardError (kit_operation_guard_off) first of all,
// before reading the options, while the kit's operation guard is off; then with
// OperationError `runtime_unsupported` on an unsupported Node; then, before any file, with a TypeError of code
// `host_capability_factory_required` when the options are anything but those six (a capability passed beside them
// included), and a TypeError for a data directory that is not private. A second host on a held
// directory is refused `seller_state_locked` and its factory never runs. A factory's error is the startup error
// itself. After the lock and the factory, and before any state of the host's own, it refuses with a TypeError a result
// member that is missing, unknown, malformed or not private (`listener_invalid` or `listener_origin_mismatch` for the listener).
// A host that cannot listen on its address refuses with `listener_unavailable` and a `reason` (host-listen.mjs).
// It rejects with the startup error, unchanged, once every registered stop settled and everything opened before it closed. A
// failed start whose cleanup also fails, or one of whose registered stops rejected, rejects with an AggregateError of code
// `host_start_unsettled`: its `cause` is the startup error, its `errors` the cleanup failures and its `pending` the names still
// held (`stop` for a stop that rejected), the state lock last, which stays held; the caller owns ending the process.
// The host runs in KIT_TP1_VET_MODE only: a `demDeliveryContext` made in another
// mode is refused with a TypeError (code `vet_mode_mismatch`) before any state of the host's own.
// `publishSignedCreates: true` (default false) puts the seller's own retained signed
// CREATEs, read from `artifactAnchor.retainedSignedCreate`, in its answers: the job's
// commitment in the commit answer, and the job's Deliverable and delivery evidence in a
// payments answer that reports its delivery ready. A value that is not a boolean, and `true` over an anchor without
// `retainedSignedCreate`, are refused with a TypeError before any state of the host's own.
// `commitOnSignature: true` (default false) mounts the early commitment route, `commitments/signature`, and allots each purchase
// a slot for it. A value that is not a boolean is refused with a TypeError of code `commit_on_signature_invalid`, after the lock and
// the factory and before any state of the host's own. When absent, an existing data directory keeps its saved choice and a new one defaults
// to false. Switching an existing directory from false to true replaces the marker once, forward only, under the lock; false on true is refused.
// The startup errors include the binding's own (`tp1_*`, with the reader's
// error kept as the cause; `tp1_authority_timeout` after 10,000 ms), which come
// after the lock and the factory and before any state of the host's own; the effect history's or the wallet
// session's finalization error, after the lock; `kit_store_format_unsupported` for a data
// directory from an older kit format; `kit_journal_accounting_mismatch` for a
// new kit store over a journal that already holds reservations; and the
// journal's own `seller_replay_guard_invalid` with its detail. A store that already
// exists is reconciled with the journal before the host listens: a journal that cannot be
// read whole, or a nonce key that names no accounting row, starts the host not ready
// with the same `kit_journal_accounting_mismatch`, and a store that cannot commit its
// reconciliation refuses startup. A demDeliveryContext that is not a complete
// constructed capability (it needs `recoverBuyer`, `resumableBuyer` and
// `bindRetainedScope`) is refused with a TypeError before any state of the host's own (after the afterFinalize hook when it
// supplies the capability), and a startup
// sweep that cannot record a row it visited refuses startup with its AggregateError.
// The host takes a new purchase only while none of its readiness causes holds, and its admission transaction, signed routes and
// discovery document all read that one answer: `draining` (drain() or close() has begun), `kill_present`, `journal_unavailable` (the journal
// directory is gone, replaced or unreadable), `kit_admission_cleanup_pending`, `kit_journal_accounting_mismatch`, `kit_capacity_drain`,
// `deployment_record_ending` (the time is past the last new order time) and `kit_operation_guard_off`. A new purchase is refused `seller_not_ready` while one holds.
// The host serves the signed discovery document, cached and signed again when readiness changes, and the unsigned `/health`,
// `/ready` and `/status` routes, which report that readiness and its causes.
// While `<dataDirectory>/KILL` exists (any entry, or one the host cannot inspect) every effect refuses `seller_stopped`;
// signed reads, refusals and readback stay available.
export async function startSellerHost(options) {
  assertKitOperationAdmitted('startSellerHost');
  const { dataDirectory, buildCapabilities, signal, abortDeadlineMs, beforeListen } = admitStartOptions(options);
  if (KIT_TP1_VET_MODE === SELLER_FULFILMENT_VET_MODES.counterparty) await assertTwoSidedStart();
  // The seller's key option is read once, here: the admission helper admits its name and hands its value to no one.
  const { delegatedSessions } = options;
  // The caller's startup abort; a signal already aborted refuses here, before the lock.
  const startup = watchStartupAbort({ signal, abortDeadlineMs });
  // The process stop flag or `<dataDirectory>/KILL`, read again at every boundary that makes or admits an effect.
  const isStopped = createStopCheck(dataDirectory);
  // The effect gate every boundary built under the lease takes, the host's own writers, and its phases.
  const gate = createHostEffectGate(isStopped);
  const writers = createOwnedWork();
  const phases = createHostPhases({ dataDirectory, gate, writers });
  // Set by close() once its serving window ends, or at once by a startup abort, also before the server exists: from then on a
  // request reaches no handler, and a connection closes after its last response.
  let closingGate = false;
  const setClosingGate = () => { closingGate = true; };
  startup.attach({ gate, phases, writers, setClosingGate });
  let lock = null, ownership = null, lease = null, delegatedKey = null;
  try {
    delegatedKey = delegatedSessions === undefined ? null : copyDelegatedKey(delegatedSessions);
    // One live process owns the state for its lifetime (this one too, for a second start); taken before the capability factory
    // runs or any state is opened, and released after all of it. A refused lock runs no factory and leaves nothing to close.
    // The controller owns the lock and everything opened under it from the moment the lock arrives, also after an abort.
    await startup.step('lock', acquireSellerStateLock(dataDirectory), (held) => {
      lock = held;
      ownership = createHostOwnership(held);
      // The factory and the afterFinalize hook register what they open through this one lease.
      lease = phases.own(ownership);
    });
    // Adopted first, so it closes last: after the store, before the lock.
    if (delegatedKey !== null) ownership.adopt('delegated-key', delegatedKey.zero);
    let walletSession, productionPort = false, stagesOpening = null;
    // The host owns the returned port as the factory returns, before it reads anything else of the result, and closes it on every
    // path: itself until the stages own it, then through the stages. A port's close() may be called twice and returns its first outcome.
    // The policy reads only the stored tuple for the job it is about to sign.
    // No decision is possible before this host has opened its transport store.
    const purchaseProfile = jobId => store.challenges.purchaseProfile(jobId);
    const capabilities = await startup.step('factory', buildCapabilities(lease, purchaseProfile), (built) => {
      walletSession = built !== null && typeof built === 'object' ? built.walletSession : undefined;
      productionPort = isSellerWalletSession(walletSession);
      const closePort = () => (typeof walletSession?.close === 'function' ? walletSession.close() : undefined);
      ownership.adopt('wallet-session', () => (stagesOpening === null ? closePort() : stagesOpening.then((opened) => opened.close(), (error) => {
        // The stages closed the port when the binding failed; a failed close there is the one to report.
        if (error?.cleanupError !== undefined) throw error.cleanupError;
        return closePort();
      })));
    });
    const admitted = admitCapabilityNames(capabilities, { productionPort });
    const { signer, listing, listener, buyerAccess, artifactAnchor, deliverableProducer, observeDemosTransfer, afterPaymentObservation = null, afterFinalize = null,
      nativePaymentEvidence, reconcilePaymentEvidence, resumeDeliverableCreate = null, participantImplementations, deliveryEvidenceEnabled = false, deliverySchemaVerifier = null, maxJobs = DEFAULT_SELLER_MAX_JOBS, maxRecords = DEFAULT_MAX_RECORDS,
      maxReservationUnits = maxRecords, now = () => Date.now(), contextSessionState = null, publishSignedCreates = false, maxStartsPerHour } = capabilities;
    if (typeof signer.sign !== 'function' || typeof signer.integritySigner?.sign !== 'function' || typeof signer.readOnlyAnswerSigner !== 'function') {
      throw new TypeError('signer must be the seller key\'s signing roles (sign, integritySigner and readOnlyAnswerSigner)');
    }
    // The ceilings every committed answer's seller receipt adds to the Agreement price; there is no default.
    const receiptFeeCeilings = receiptFeeCeilingsConfig(capabilities.receiptFeeCeilings);
    // One early commitment setting for the capacity, the agent and the handler, checked here, before any state of the host's own.
    const commitOnSignatureSetting = admitCommitOnSignature(capabilities.commitOnSignature);
    if (commitOnSignatureSetting && !activeRig()) throw Object.assign(new TypeError('commitOnSignature requires an own-network profile'), { code: 'commit_on_signature_invalid' });
    if (contextSessionState !== null && typeof contextSessionState !== 'function') throw new TypeError('contextSessionState must be a function');
    if (typeof publishSignedCreates !== 'boolean') throw new TypeError('publishSignedCreates must be boolean');
    if (publishSignedCreates && typeof artifactAnchor.retainedSignedCreate !== 'function') throw new TypeError('publishSignedCreates needs an artifactAnchor with retainedSignedCreate');
    // The wire accepts the Listing of a continuing request only as its own admission returned it: admitted once per start.
    const signedListing = admitWireArtifact(Buffer.from(JSON.stringify(listing), 'utf8'));
    const listenerPolicy = admitListener(listener, listing);
    const newOrdersUntil = await startup.step('deploymentRecord', lastOrderFor(signedListing, admitted.newOrdersUntil));
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1) throw new TypeError('maxRecords must be a positive integer');
    if (!Number.isSafeInteger(maxReservationUnits) || maxReservationUnits < 1) throw new TypeError('maxReservationUnits must be a positive integer');
    if ((observeDemosTransfer !== undefined && typeof observeDemosTransfer !== 'function') || typeof now !== 'function') throw new TypeError('now and any supplied observeDemosTransfer must be functions');
    if (afterPaymentObservation !== null && typeof afterPaymentObservation !== 'function') throw new TypeError('afterPaymentObservation must be a function');
    // DACS-4 PC-7(b): the answers that let the agent sign the same evidence
    // again (`unsigned`) come only from the package's wallet journal,
    // which keeps every signed CREATE and reads its fate from the chain.
    if (!productionPort && !isPaymentEvidenceWalletJournalPair(nativePaymentEvidence?.anchorEvidence, reconcilePaymentEvidence)) {
      throw new TypeError('the seller host takes the payment-evidence anchor and reconcilePaymentEvidence only from one createPaymentEvidenceWalletJournal: nativePaymentEvidence must anchor with its anchorEvidence');
    }
    // The session capabilities, checked where they arrive: from the factory's result before the stages, or from the afterFinalize
    // hook's result once it is admitted. Returns them with the context route's provider.
    const admitSessionCapabilities = ({ agreementAnchor, demDeliveryContext, railAuthority, sessionAdmission, readCommitmentReceipt, nativeDemDelivery }) => {
      if (typeof readCommitmentReceipt !== 'function') throw new TypeError('readCommitmentReceipt must be a function');
      // CORE §5.1: the Deliverable resume, when there is one, comes only from the journal whose guarded submit the capability is.
      deliverableJournalFor(nativeDemDelivery, resumeDeliverableCreate);
      if (demDeliveryContextVetMode(demDeliveryContext) !== KIT_TP1_VET_MODE) {
        throw Object.assign(new TypeError(`the seller host runs in the ${KIT_TP1_VET_MODE} Vet mode: demDeliveryContext must be created with vetMode: KIT_TP1_VET_MODE`), { code: 'vet_mode_mismatch' });
      }
      // The context route's provider handoff: a copied or incomplete capability is refused here, before any state of the host's own.
      const provider = demDeliveryContextHost(demDeliveryContext);
      return { agreementAnchor, demDeliveryContext, railAuthority, sessionAdmission, readCommitmentReceipt, nativeDemDelivery, provider };
    };
    let sessionCapabilities = afterFinalize === null ? admitSessionCapabilities(capabilities) : null;
    // The production port's anchor handle is bound when the port is finalized; no other anchor can stand in for it.
    if (productionPort && artifactAnchor !== walletSession.artifactAnchor) {
      throw new TypeError('with the production walletSession, artifactAnchor must be walletSession.artifactAnchor');
    }
    if (productionPort && (nativePaymentEvidence != null || reconcilePaymentEvidence != null)) throw productionPaymentPairOptionError();
    const sellerClaim = listing.seller.identity.presentedBy;
    const sellerListingPin = listingPin(listing);
    // The production reader reads a job's context admission row; the transaction that keeps those rows exists only under
    // the lock, and no request is served before it does.
    let admissionRecord = () => null;
    // Stages one to three refuse an unbindable connection after the lock and the factory, before any state of the host's own;
    // the signed routes keep the binding.
    stagesOpening = openSellerStages({ walletSession, participantImplementations, sellerClaim, listingPin: sellerListingPin,
      retainedJob: (jobId) => admissionRecord(jobId),
      maxConcurrent: Math.min(Number.MAX_SAFE_INTEGER, SELLER_HTTP_MAX_SCOPES * Math.ceil(maxJobs / DEFAULT_SELLER_MAX_JOBS)) });
    const stages = await startup.step('stages', stagesOpening);
    const { binding } = stages;
    const generation = randomBytes(16).toString('hex');
    if (!lock.held()) throw Object.assign(new Error('seller state lock was lost before checking the kit format'), { code: 'seller_state_locked', reason: 'held' });
    const commitOnSignature = await startup.step('format', assertKitDataFormat(dataDirectory, DURABLE_SYNC, commitOnSignatureSetting));
    // Stages four and five: the effect history, the host's one effect boundary and the finalized wallet session, under the lock.
    // The stages close the finalized session; the host reads its payment-evidence members for the production port and hands it to
    // the afterFinalize hook, when there is one.
    const { effectBoundary, session } = await startup.step('finalize', stages.finalize({ dataDirectory, stopped: isStopped, stopCheck: gate.stopCheck,
      assertLocalEffectAdmission: gate.assertLocalEffectAdmission, stateLock: lock, now }));
    // The afterFinalize hook runs once here, under the lock and before any store of the host's own, with the finalized session, the
    // binding, an identity observer over the port's connection reader and the factory's lease. What it registers closes before
    // the wallet session. Its result supplies the session capabilities.
    if (afterFinalize !== null) {
      const observeIdentity = connectionIdentityObserver({ connectionAuthority: walletSession.connectionAuthority, local: stages.local });
      const finalized = admitFinalizedCapabilities(await startup.step('afterFinalize', afterFinalize({ session, binding, observeIdentity, lease })), { productionPort });
      // The production hook supplies all six session capabilities. Other ports keep the factory's delivery capability.
      const delivery = !productionPort && Object.prototype.propertyIsEnumerable.call(capabilities, 'nativeDemDelivery')
        ? { nativeDemDelivery: capabilities.nativeDemDelivery } : {};
      sessionCapabilities = admitSessionCapabilities({ ...delivery, ...finalized });
    }
    const { agreementAnchor, demDeliveryContext, railAuthority, sessionAdmission, readCommitmentReceipt, nativeDemDelivery, provider } = sessionCapabilities;
    // Explicit resume proofs are used up once in <dataDirectory>/resume-proofs, made and synced before any request is served.
    const resumeProofs = createResumeProofLedger({ dataDirectory });
    await startup.step('resume-proofs', resumeProofs.init());
    const transport = join(dataDirectory, 'transport');
    const journalDirectory = join(dataDirectory, JOURNAL_DIRECTORY);
    if (!existsSync(join(dataDirectory, TRANSPORT_STORE_FILE))) assertJournalHoldsNoAccounting(journalDirectory);
    // The store comes first: its one challenge ledger is the agent's only challenge store, and the agent checks the
    // sessions it restores against that ledger.
    mkdirSync(transport, { recursive: true, mode: 0o700 });
    // Without an operator reader the host reads abandoned purchases itself; the reader is set once the admission records and the journal exist.
    let abandonedPurchaseState = () => null;
    const counterparty = KIT_TP1_VET_MODE === SELLER_FULFILMENT_VET_MODES.counterparty;
    const finishedOrder = (jobId) => {
      const session = agent.durableSessionOf(jobId);
      if (session?.settlementBound !== true || !session.deliveryReady) return false;
      const work = session.nativeEvidenceWork;
      // Phase 0 recorded payment first and saved neither flow flag. Never infer a delivery from that.
      const olderOrdinary = work && !Object.hasOwn(work, 'deliveryFirst') && !Object.hasOwn(work, 'deliveryEvidenceRequired') &&
        !Object.hasOwn(session, 'twoSidedProfile') && !Object.hasOwn(session, 'proofStart') &&
        !twoSidedProfile(store.challenges.purchaseProfile(jobId));
      return hasEveryPaymentRecord(session, false, olderOrdinary) &&
        (!(deliveryEvidenceEnabled || session.deliveryEvidenceWork) || Boolean(session.deliveryEvidenceWork?.receipt));
    };
    // Set once the admission records exist, below. No reader answers on it before.
    let unpaid = null;
    const commitmentEnded = (jobId) => {
      const hash = productionPort && expiredAgreement(session.artifactJournal, jobId,
        path => inspectWireOperation(journal, { jobId, seller: sellerClaim, path }));
      if (!hash) return false;
      const order = agent.durableSessionOf(jobId);
      return Boolean(order && order.agreementHash === hash && !order.commitment && !order.settlementBound
        && !agent.holdsRecordedPayment(jobId));
    };
    const retainsUnfinishedWork = (target) => {
      if ([DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature].includes(target.path) && commitmentEnded(target.jobId)) return false;
      return agent.retainsUnfinishedWork(target);
    };
    // The agent's own records of an order, less a commitment proven absent or unpaid: the store reads them before an ended order gives
    // its place back, and so does the host's reader.
    const orderReaders = { retainsCommitmentWork: (jobId) => !commitmentEnded(jobId) && agent.retainsCommitmentWork(jobId) && !unpaid?.ended(jobId),
      holdsPayment: (jobId) => agent.retainsPaymentWork(jobId) || agent.holdsRecordedPayment(jobId), retainsOrder: (jobId) => agent.stageOf(jobId) !== null };
    const wireOperationView = target => {
      const view = inspectWireOperation(journal, target);
      // A proven closed commitment has no work for an expired attempt.
      if (view.state === 'pending' && target.seller === sellerClaim
        && [DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature].includes(target.path)
        && view.leaseUntil <= now() && commitmentEnded(target.jobId)) return { ...view, state: 'ended' };
      if (view.state === 'completed' && target.seller === sellerClaim
        && [DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature].includes(target.path)
        && unpaid?.ended(target.jobId) === true) return { ...view, closed: true };
      if (target.path !== DACS_SELLER_HTTP_PATHS.payments || !['none', 'ended', 'completed'].includes(view.state)) return view;
      if (!finishedOrder(target.jobId)) return view;
      const session = agent.durableSessionOf(target.jobId);
      if (!session?.nativeEvidenceWork || !session.deliveryReady || session.settlementCredit === 'indeterminate') return view;
      if ((deliveryEvidenceEnabled || session.deliveryEvidenceWork) && !session.deliveryEvidenceWork?.receipt) return view;
      return { ...view, delivered: true };
    };
    const store = createSellerTransportStore({ readPaymentState: jobId => ({ started: orderReaders.retainsCommitmentWork(jobId), paid: orderReaders.holdsPayment(jobId) }),
      buyerAdmission: counterparty ? { expected: (...args) => checks.buyerAdmission.expected(...args), admitted: (...args) => checks.buyerAdmission.admitted(...args) } : null,
      path: join(dataDirectory, TRANSPORT_STORE_FILE), maxJobs, maxRecords, now, generation, stopped: isStopped,
      contextSessionState: contextSessionState ?? ((target) => abandonedPurchaseState(target)), operatorEndsSessions: contextSessionState !== null,
      wireOperationView, retainsUnfinishedWork, ...orderReaders,
      // A proven unpaid order keeps its details: a payment included before the deadline can still be reported late.
      keepsPurchase: (jobId) => !commitmentEnded(jobId) && agent.retainsCommitmentWork(jobId), delegatedKeys: delegatedKey !== null, ...(maxStartsPerHour === undefined ? {} : { contextStartLimits: { maxStartsPerHour, maxStartsPerBuyerPerHour: 5 } }) });
    ownership.adopt('store', () => store.close());
    // The lease's admission buyer reader reads the store's committed admission rows, so it is bound before the agent restores its
    // retained sessions: restoring a session past Vet reads its buyer's Vet record through buyer access over this reader.
    ownership.bindAdmissionBuyerLookup(admissionBuyerReader({ admissionRecord: admissionRecordReader(store), sellerClaim, sellerListingPin }));
    // The store reads the raw port only through its one observation adapter, which the capacity binds its cleanup to and then shares.
    // Without an operator reader its cleanup also closes a paid order that has its delivery and every record it asks for.
    const capacity = createPurchaseCapacity({ store, now, maxRecords: maxReservationUnits, commitOnSignature, sessionState: sellerStoreInternals(store).sessionState, journalRoom: session.journalRoom,
      finishedOrder: contextSessionState === null ? finishedOrder : null });
    // This host holds the state lock, so a validator left by an earlier process has no run left: it closes as lost.
    // The admission transaction's startup sweep, below, ends the context steps an earlier process left running.
    store.challenges.closeLostValidations();
    const artifact = boundedArtifactReads(artifactAnchor, { signal: lease.signal, timeoutMs: TIMEOUTS.requestTimeout });
    // A row in cleanup names no buyer, so its evidence is read through the reader of its own two Vet addresses, which only the admission
    // transaction below is given. An anchor that keeps no such reads is the operator's own and is read as every other read is.
    const cleanupReader = vetCleanupReader(artifactAnchor, admissionVetRowReader(store));
    const cleanupReads = cleanupReader === null ? artifact : boundedArtifactReads(cleanupReader, { signal: lease.signal, timeoutMs: TIMEOUTS.requestTimeout });
    // The host's own work beside its requests (provider work, payments that outlast their command, the sweep, readbacks), stopped once by stopHostWork.
    const contextWork = createContextWorkRegistry();
    let sweeping = null, checking = null;
    // Set as close() begins, before its first wait; the sweep stops then too.
    let closeCalled = false;
    let hostWorkStopped = null;
    // The agent asks which context requests were admitted through these records; the admission transaction and the journal they read are
    // opened below, before any request is served.
    const records = createSellerContextRecords({ listing, admission: (jobId) => admission.admissionRecord(jobId), contextOutcome: (jobId) => completedContextOutcome(journal, sellerClaim)(jobId) });
    // One gate, registered with the coordinator and asked by the agent: a purchase starts only from a successful context admission.
    const closedBootstrapGate = createClosedBootstrapGate({ admission: (jobId) => admission.admissionRecord(jobId), purchaseProfile: (jobId) => store.purchaseProfile(jobId), profile: binding.profile });
    const evidencePair = productionPort
      ? { nativePaymentEvidence: session.nativePaymentEvidence, reconcilePaymentEvidence: session.paymentEvidence.reconcilePaymentEvidence }
      : { nativePaymentEvidence, reconcilePaymentEvidence };
    const durableDirectory = join(dataDirectory, 'seller');
    const agent = await startup.step('agent', createSellerAgent({ twoSided: counterparty ? () => checks.agent : null, effectSigner: signer, integritySigner: signer.integritySigner, readOnlyAnswerSigner: signer.readOnlyAnswerSigner, effectBoundary, listing, observeDemosTransfer,
      afterPaymentObservation, now, durableDirectory, jobSlotReleased: store.jobSlotReleased, closedBootstrapGate, agreementAnchor, nativeArtifactAnchor: artifact.anchor, deliverableProducer, buyerAccess,
      ...evidencePair, demDeliveryContext, nativeDemDelivery, railAuthority, sessionAdmission, challengeLedger: store.challenges, resumeDeliverableCreate, deliveryEvidenceEnabled, deliverySchemaVerifier, maxJobs, vetMode: KIT_TP1_VET_MODE,
      contextRequest: records.exactRequest, receiptFeeCeilings, commitOnSignature, purchaseProfile: store.challenges.purchaseProfile }), (made) => {
      ownership.adopt('agent', () => made.close());
      // The lease's seller sessions read the agent's own read-only copies from here until release begins.
      ownership.bindSellerSessions(made.durableSessionOf);
    });
    if (productionPort) {
      bindCommitmentWindow(session.artifactJournal, agent.durableSessionOf, now);
      bindCommitmentExpiry(store.jobSlotReleased, commitmentEnded);
    }
    // Runs once, from close() after the requests drained or from release(), and before the agent and the store close.
    const stopHostWork = () => hostWorkStopped ??= (async () => {
      // No provider step starts from here on. The lease's signal has aborted the underlying native work: a capability that
      // honours it stops early; one that does not keeps ownership until it finishes.
      contextWork.stop();
      // Provider work outlives its answer when the attempt's deadline sent it; its checkpoint persistence still writes to the stores.
      await Promise.allSettled([sweeping, checking, contextWork.drain()]);
      await Promise.all([artifact.drain(), cleanupReads.drain()]);
    })();
    ownership.adopt('host-work', stopHostWork);
    // This host holds the state lock, so a job lock row left by an earlier process has no holder: release it.
    for (const { job, reason } of agent.releaseStaleLocks()) {
      process.stderr.write(`seller-state: released the lock on job ${job} left by a holder that is gone (${reason})\n`);
    }
    // An existing path is left to the journal's own checks, which refuse a symlink, a
    // file or a directory others can write, with their detail.
    try { mkdirSync(journalDirectory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    // Opened so that a journal the wire refuses stops startup with its detail; the signed routes take the handle. The directory's
    // identity, taken before and after the open, is what readiness compares the path with from now on.
    const journalState = wireJournalState(journalDirectory, () => openWireRequestJournal(journalDirectory, { leaseMs: KIT_JOURNAL_LEASE_MS, clock: now }));
    const { journal } = journalState;
    // Before anything is served the store and the journal are reconciled: every nonce key names its accounting row, a charge that
    // never saw its result is told what the journal holds, and a completed operation returns its slot once. A mismatch keeps the host not ready.
    const reconciliation = await startup.step('reconciliation', createAccountingReconciler({ store, capacity, journal, inspectOperation: target => inspectWireOperation(journal, target) }).reconcileStartup());
    // The cause is otherwise only a row in the store, so the one start that refuses purchases for it says why.
    if (!reconciliation.ready) process.stderr.write(`seller-state: not accepting new purchases: ${reconciliation.code}: ${String(reconciliation.cause?.message ?? '').replace(/\s+/g, ' ').trim()}\n`);
    await startup.step('delivery-review', reviewMissingDeliveries({ db: sellerStoreInternals(store).db, stopped: () => startup.aborted() || isStopped(),
      hasRestoredDelivery: agent.hasRestoredDelivery,
      recordReview: payment => recordPaymentToCheck({ directory: join(durableDirectory, PAYMENTS_TO_CHECK_DIRECTORY), ...payment, at: now() }),
      inspectPayment: jobId => inspectWireOperation(journal, { jobId, seller: sellerClaim, path: DACS_SELLER_HTTP_PATHS.payments }) }));
    // The host's one readiness: the admission transaction, the wire context and the context route all read `hostReady`. The providers
    // read `admission`, made just below; nothing asks before the routes are mounted. KILL and the process stop flag (`isStopped`) also
    // refuse effects `seller_stopped` at their own checks; an ordinary close only holds readiness.
    const readiness = createHostReadiness({
      draining: () => phases.phase() !== 'running',
      kill_present: () => killState(dataDirectory).present,
      journal_unavailable: () => journalState.current().usable !== true,
      kit_admission_cleanup_pending: () => admission.readinessCleanupPending(),
      kit_journal_accounting_mismatch: () => reconciliation.ready !== true,
      // Runs the slot retirement first, unless a store transaction is open.
      kit_capacity_drain: () => !admission.fitsNewPurchase(),
      deployment_record_ending: () => !(now() <= newOrdersUntil),
      kit_operation_guard_off: () => !kitOperationAdmitted(),
    });
    const hostReady = () => readiness.current().ready;
    const checks = counterparty ? wireTwoSidedHost({ context: demDeliveryContext, db: sellerStoreInternals(store).db, store, dataDirectory,
      seller: sellerClaim, listing, profile: binding.profile, admission: () => admission, agent, inspectWireOperation: target => inspectWireOperation(journal, target),
      track: contextWork.track, stopped: () => closeCalled || isStopped(), signal: lease.signal, now }) : null;
    const admission = createContextAdmissionTransaction({ ...checks?.admission, store, policy: NO_HOLD_POLICY, capacity, effectEvidence: vetAddressEvidence(cleanupReads.anchor, cleanupReader !== null, store), inspectContextOutcome: contextOperationView(journal, sellerClaim),
      completeWire: (effect, outcome) => completeWireEffect(journal, effect, outcome), now, ready: hostReady, stopped: isStopped, deadlines: { policyMs: CONTEXT_POLICY_DEADLINE_MS } });
    const vet = checks?.bind();
    if (checks && agent.restoreDirectedSessions) await agent.restoreDirectedSessions();
    admissionRecord = (jobId) => admission.admissionRecord(jobId);
    unpaid = productionPort && reconciliation.ready && contextSessionState === null
      ? watchUnpaidCommitments({ agent, admissionRecord, db: sellerStoreInternals(store).db, journal, seller: sellerClaim,
        profile: binding.profile, now, held: lock.held, deliveryEvidenceEnabled }) : null;
    if (unpaid) sellerStoreInternals(store).closeUnpaidOrder(unpaid.lineFor);
    if (productionPort && reconciliation.ready) session.journalRoom?.bindFiling?.({ db: sellerStoreInternals(store).db, seller: sellerClaim, held: lock.held, agent, wireOperationView });
    abandonedPurchaseState = createAbandonedPurchaseState({ admissionRecord: admission.admissionRecord, now, agreementDeadline: agent.retainedAgreementDeadline,
      operationState: ({ jobId, path }) => {
        const operation = wireOperationView({ jobId, seller: sellerClaim, path });
        // Only the session reader counts a verified delivery as a completed payment step.
        if (path === DACS_SELLER_HTTP_PATHS.payments && operation.delivered === true) return 'completed';
        // Only a two-sided order needs a verified delivery behind its completed payment answer.
        if (twoSidedProfile(store.challenges.purchaseProfile(jobId))) return operationStateForAbandonment(path, operation);
        return operation.closed === true ? 'closed' : operation.state;
      },
      ...orderReaders });
    // Every effect route reserves through the coordinator and ends its attempt through the completion port. The agent's own record
    // of unfinished work lets a payment retry finish a payment the agent recorded, even after the job's session ended.
    const reservations = createReservationCoordinator({ accounting: store.reservationAccounting, capacity, inspectOperation: target => inspectWireOperation(journal, target), admissionTransaction: admission,
      retainsUnfinishedWork });
    reservations.addPreAccountingGate(closedBootstrapGate);
    // A retry inside the lease of its operation's unfinished attempt is refused before it is charged or its nonce is published.
    reservations.addPreAccountingGate(createLiveAttemptGate({ accounting: store.reservationAccounting, now: journal.now }));
    const completion = createOrdinaryCompletionPort({ journal, store, capacity });
    // The one context every signed route on `./wire` uses, with SQL accounting before wire reservation. Each signed request and answer reads the
    // wallet session's connection again through it, under its own bootstrap scope, and reads authority fresh through `binding` (at most 10,000 ms for each
    // read, `tp1_authority_timeout`). A delegated host's requests all come from its own dispatched commands, each signed under the buyer's delegation, so it requires one.
    const wire = createWireContext({ policyDigest: sellerPolicyDigest(demDeliveryContext), binding, tp1Network: { connection: stages.local }, bootstrap: stages.bootstrap, signer, effectBoundary, store, journal, ready: hostReady, stopped: isStopped, now, agent, requireDelegation: delegatedKey !== null, signedListing, readCommitmentReceipt, capacity, reservations, completion });
    // The discovery document is signed through the read-only role and cached; its closer runs on a failed start and in close().
    const discovery = createDiscoveryPublisher({ seller: signer.claim, readSigner: wire.readSigner, binding, local: stages.local, publicOrigin: listenerPolicy.publicOrigin,
      listingPin: agent.listingPin, readiness, now, monotonicNow: () => performance.now() });
    ownership.adopt('readiness', () => discovery.close());
    const buyerWalletAccess = operatorBuyerAccessConfig(buyerAccess);
    const assertBuyerAccess = (buyerClaim) => buyerWalletAccess.assertWallet(addressForClaim(buyerClaim));
    // The route binds the provider's retained-scope reader once, as it is built, before any request or provider work.
    const explicitResume = createExplicitResume({ wire, ledger: resumeProofs });
    const contextRoute = createWireSellerContextRoute({ ...vet, listing, wire, store, ledger: store.challenges, savedEvaluation: savedEvaluationFor({ store }), admissionTransaction: admission, coordinator: reservations, capacity, provider, assertBuyerAccess,
      knownJob: null, ready: hostReady, stopped: isStopped, now, monotonicNow: () => performance.now(), trackContextWork: contextWork.track, explicitResume, newOrdersUntil });
    const context = { ...createSellerContextRoute({ listing, now, assertBuyerAccess, newOrdersUntil }), ...contextRoute };
    // A purchase whose session already ended gives its unspent units back before anything is served, unless its job holds a recorded
    // payment and has neither a completed payments answer nor a verified delivery: that job's paid retry still needs its session and
    // allocation. The store itself keeps the units of a committed order until its delivery or the full proof that nothing was paid.
    const keepPaidJobOpen = ({ jobId, seller }) => {
      try { if (!agent.holdsRecordedPayment(jobId)) return false; }
      catch (error) {
        // The restore fence keeps this allocation out of observation until the matching profile is restored.
        if (error instanceof SellerTransportError && error.code === PROFILE_JOB_HELD && error.status === 503 && error.jobId === jobId) return true;
        throw error;
      }
      const payment = wireOperationView({ jobId, seller, path: DACS_SELLER_HTTP_PATHS.payments });
      return payment.delivered !== true;
    };
    const checkCommitments = async (startupPass = false) => {
      if (productionPort) await sweepCommitments(session.artifactJournal, unpaid, startupPass, lease.signal);
    };
    // Recheck finished proofs before cleanup. Unfinished unpaid marks wait for a timed sweep.
    await startup.step('commitments', checkCommitments(true).catch(() => {}));
    capacity.releaseTerminalAllocations(keepPaidJobOpen);
    // Rows an earlier process left unfinished are settled or fenced before any route is mounted.
    await startup.step('sweep', checks ? checks.recover() : admission.sweep({ startup: true }));
    // The delegated session keys' lease ends when close() is called, the lock is lost, or KILL or a stop request is seen.
    const custodyOptions = { store, lockHeld: lock.held, stopped: isStopped, closing: () => closeCalled || phases.phase() === 'closed', now,
      encryptionKey: delegatedKey?.bytes, seller: sellerClaim, listingPin: sellerListingPin };
    const custody = delegatedKey === null ? null : openDelegatedCustody(custodyOptions);
    if (custody !== null) sweepDelegatedKeysAtStartup(custody.sessions, isStopped);
    const retireNow = (jobId) => {
      if (typeof jobId !== 'string' || !isCanonicalJobId(jobId)) throw new SellerTransportError('seller_session_request_invalid', 400);
      const stop = readStopPredicate(() => custodyOptions.closing() || custodyOptions.stopped());
      if (stop.stopped) throw new SellerTransportError('seller_stopped', 503, stop.cause === null ? undefined : { cause: stop.cause });
      if (custody.internals.readSession(jobId) === null) throw new SellerTransportError('seller_session_unknown_job', 404);
      return custody.internals.reportRetirement(jobId, now());
    };
    // The session routes and the command path are mounted only with delegated custody, over the one session store and the one
    // capability store made from the custody's handle; bootstrap runs its context challenge through the host's own challenge route.
    const sessionStore = custody === null ? null : deferredStore(() => sellerSessionStore(custody.internals));
    const capabilityStore = custody === null ? null : deferredStore(() => sellerCapabilityStore(custody.internals));
    const sessionRoutes = custody === null ? null : createDelegatedSessionRoutes({ twoSided: counterparty, ...(checks && { replies: checks.replies }), listing, wire, store: sessionStore,
      internals: custody.internals, sessions: custody.sessions, readBalance: session.readBalance, maxStartsPerHour: sellerStoreInternals(store).limits.maxStartsPerHour, hostLease: custody.hostLease, publicEndpoint: listing.seller.publicEndpoint, now, context,
      capabilityStore, commitOnSignature, newOrdersUntil });
    // The caller's last step before anything is served, such as delivering the operator's queued abort requests.
    if (beforeListen !== undefined) await startup.step('beforeListen', beforeListen({ requestAdmissionCompensation: createOperatorAbort(admission), register: lease.register }));
    // The state directories and the new transport database entry are durable
    // before listen permits an answer. SQLite's FULL synchronous mode syncs the
    // database file, not the directory entry naming it, so an answer sent before
    // the parents are synced could come back, after power loss, to state the host
    // believes was never created and start again empty: transport/ and
    // wire-journal/ were created here, seller/ by the durable state, and no
    // parent entry has been synced yet.
    await startup.step('directory-sync', DURABLE_SYNC.directory(transport));
    await startup.step('directory-sync', DURABLE_SYNC.directory(dataDirectory));
    // The commit answer's signed CREATE comes only from the seller's own anchor journal, never from the caller.
    const publicSignedCreates = publishSignedCreates ? publicSignedCreatesFor(artifact.anchor) : null;
    // A delegated host refuses direct Base requests and mounts the command route over its command path, which dispatches to the
    // state, buyer-copy and context routes. Its internal requests are signed only under its own endpoint proof: the discovery document it
    // serves, verified against its Listing, with the same custody handle and lease the command path holds.
    const endpointProof = custody === null ? null : createSellerEndpointProof({ wire, listing, publicEndpoint: listing.seller.publicEndpoint,
      readDiscovery: () => discovery.serve(), handle: custody.internals, hostLease: custody.hostLease });
    // The context and effect rows, each effect row joined with the Agreement gates of its label, join the command path and its handlers.
    let delegatedCommands = null, releaseOpenUnits;
    if (custody !== null) {
      const rows = mergedCommandRows(createContextCommandRows({ context, wire, agent, listing, sessionStore, capabilityStore, lease: custody.hostLease,
        admissionRecord: (jobId) => admissionRecord(jobId), endpointProof }), createEffectCommandRows({ agent, publicSignedCreates, commitOnSignature }));
      // An order that a late payment report finished gives its unspent units back, once.
      const releaseUnits = (jobId) => sellerStoreInternals(store).transaction(() => {
        const held = capacity.allocationWithin(jobId);
        if (held?.state === 'live') capacity.releaseAllWithin({ allocationId: held.allocationId, allocationRev: held.rev });
      });
      const { command, handlers } = createDelegatedCommand({ handle: custody.internals, hostLease: custody.hostLease,
        sessions: custody.sessions, sessionStore, capabilities: capabilityStore, listing, now, endpointProof, rows, trackWork: contextWork.track, releaseUnits });
      releaseOpenUnits = releaseUnits;
      delegatedCommands = { command, handlers: { ...handlers, ...Object.fromEntries(Object.values(rows).map((row) => [row.path, row.handler])) } };
    }
    const hostClosing = () => closeCalled || phases.phase() === 'closed';
    const handler = createSellerHttpHandler(agent, { wire, context, listener: { mode: listenerPolicy.mode, expectedHost: listenerPolicy.expectedHost }, commitOnSignature, publicSignedCreates, now: () => performance.now(), explicitResume, sessionRoutes,
      delegatedCommands, trackPaymentWork: contextWork.track, hostClosing, publicRoutes: createPublicRoutes({ readiness, discovery, listingPin: agent.listingPin, nextStartFreeInMs: sessionRoutes?.nextStartFreeInMs }) });
    const finishOpenPayments = custody === null && !counterparty ? () => {} : createOpenPaymentPass({ agent, wire, direct: counterparty, releaseUnits: releaseOpenUnits, commands: custody === null ? null : keptPaymentCommands(custody.internals), finishAccepted: handler.finishAccepted, trackWork: contextWork.track, hostClosing }); // Runs once the host listens and with every sweep.
    // close()'s serving window, while it is open: called each time dispatched work settles or an owed response is handed off.
    let windowIdle = null;
    const servingIdle = () => connections.owedCount() === 0 && ownership.trackedCount() === 0;
    const checkIdle = () => { if (windowIdle !== null && servingIdle()) windowIdle(); };
    const serverOptions = { maxHeaderSize: MAX_HEADER_SIZE, connectionsCheckingInterval: CONNECTIONS_CHECKING_INTERVAL_MS,
      ...(listenerPolicy.tls === undefined ? {} : { ...listenerPolicy.tls, handshakeTimeout: TLS_HANDSHAKE_TIMEOUT_MS }) };
    const server = (listenerPolicy.mode === 'tls' ? createHttpsServer : createHttpServer)(serverOptions, (req, res) => {
      if (closingGate) { res.writeHead(503, { connection: 'close' }); res.end(); return; }
      connections.requestStarted(req, res);
      const work = Promise.resolve().then(() => handler(req, res));
      ownership.track(work).catch(() => res.destroy()).finally(checkIdle);
    });
    const connections = trackConnections(server, { closingGate: () => closingGate, onOwedChange: checkIdle });
    ownership.adopt('listener', connections.closeServer);
    Object.assign(server, { headersTimeout: TIMEOUTS.headersTimeout, requestTimeout: TIMEOUTS.requestTimeout, keepAliveTimeout: TIMEOUTS.keepAliveTimeout, maxHeadersCount: MAX_HEADERS_COUNT });
    await startup.step('listen', listenOrRefuse(server, listenerPolicy));
    // An abort that arrived as the listen resolved: the abort branch below cleans up instead of returning a running host.
    if (startup.aborted()) throw new Error('startup aborted after listen');
    finishOpenPayments();
    // One sweep at a time: unfinished context rows run again, a row that cannot finish keeps its cause, and ended purchases give their units back.
    const sweepTimer = setInterval(() => {
      sweeping ??= (async () => {
        try { capacity.releaseTerminalAllocations(keepPaidJobOpen); } catch { /* the next tick tries again */ }
        try { await admission.sweep({ startup: false }); } catch { /* the next tick tries again */ }
        await custody?.sessions.sweep();
      })().catch(() => {}).finally(() => { sweeping = null; });
      // Local cleanup runs on every tick, including while a chain read is pending.
      // An order that this pass proved ended gives its units back, and newly proven retirements go through the ordinary capacity check.
      checking ??= Promise.all([sweeping, checkCommitments().then(() => {
        if (!productionPort || lease.signal.aborted) return;
        try { capacity.releaseTerminalAllocations(keepPaidJobOpen); }
        finally { admission.fitsNewPurchase(); }
      }).catch(() => {})]).finally(() => { checking = null; });
      finishOpenPayments();
      return checking;
    }, SWEEP_INTERVAL_MS).unref();
    ownership.adopt('sweep', () => clearInterval(sweepTimer));
    // The serving window of close(): resolves at once when no dispatched request is active or owes a response, and otherwise at the first
    // moment both are empty or after one request deadline, whichever comes first. It sets the closing gate in the same turn.
    const servingWindow = () => new Promise((resolve) => {
      const end = () => { windowIdle = null; closingGate = true; resolve(); };
      if (servingIdle()) { end(); return; }
      const deadline = setTimeout(end, TIMEOUTS.requestTimeout);
      deadline.unref();
      windowIdle = () => { clearTimeout(deadline); end(); };
    });
    // Holds readiness at once, so new purchases are refused `seller_not_ready`
    // while the listener keeps serving: a retained context or purchase stage
    // still reaches its outcome while dispatched work holds the serving window
    // open (at most one request deadline; an idle host closes at once). Then
    // it stops accepting, waits for the requests in progress, stops the
    // provider work, the sweep and the readbacks and waits for them, and
    // closes the listener, the discovery publisher, the agent, the store and
    // the wallet session, newest first, before it releases the state lock. A
    // context step already admitted runs to its own outcome or deadline. With
    // the production wallet session it first ends the payment-evidence
    // approvals the operator has not answered and refuses new payment-evidence
    // signatures. A closer that fails keeps the state lock: close() then
    // rejects with an AggregateError whose `pending` names what is still held.
    const { drain, close, idle } = phases.serve({ markDraining: () => discovery.serve(), endApprovalWaits: () => { if (productionPort) session.endApprovalWaits(); },
      endUnstarted: () => connections.endUnstarted(), endIdle: () => connections.endIdle(), servingWindow, setClosingGate,
      stopSweep: () => { closeCalled = true; clearInterval(sweepTimer); }, stopAccepting: () => connections.closeServer(), backgroundWork: stopHostWork });
    return Object.freeze({
      url: `${listenerPolicy.mode === 'tls' ? 'https' : 'http'}://${listenerPolicy.host.includes(':') ? `[${listenerPolicy.host}]` : listenerPolicy.host}:${server.address().port}`,
      publicOrigin: listenerPolicy.publicOrigin,
      listingPin: structuredClone(agent.listingPin),
      seller: agent.claim,
      timeouts: { ...TIMEOUTS },
      drain,
      close,
      idle,
      phase: phases.phase,
      ...(custody === null ? {} : { sessions: Object.freeze({ ...custody.sessions, retireNow }) }),
    });
  } catch (error) {
    // No host is returned, so nothing uses the key copy again.
    delegatedKey?.zero();
    // An aborted start answers with its cleanup's outcome: host_start_aborted, or host_start_unsettled with the lock kept.
    if (startup.aborted()) throw await startup.settle();
    // A refused lock opened nothing.
    if (ownership === null) throw error;
    // Every registered stop is called; the stores close once each settled, and not at all when one failed: its work may still run.
    phases.markStartFailed();
    await writers.settled(startDeadline(null));
    const stopCauses = writers.failures().filter((failure) => failure.name === 'stop').map((failure) => failure.cause);
    if (stopCauses.length > 0) {
      throw hostStartUnsettled(error, Object.assign(new AggregateError(stopCauses, 'a registered stop failed'), { pending: Object.freeze(['stop', 'state-lock']) }));
    }
    await ownership.release().catch((cleanupError) => { throw hostStartUnsettled(error, cleanupError); });
    throw error;
  } finally {
    // From here the caller's startup signal reaches nothing: a running host is closed only through its own drain() and close().
    startup.done();
  }
}
