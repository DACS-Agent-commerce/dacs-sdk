// The seller's production wallet-session port for startSellerHost. Stage one opens the client's transport owner, its read-only
// authority capability and its connection reader, which the host binds through. Under the state lock the host finalizes the
// port with its binding and effect boundary: the port checks both, loads the key, builds the seller Node wallet over its own
// owner, binds the one artifact anchor handle the operator gave the host and builds the payment-evidence journal over its passes.
import { canonicalize, compositeVerificationAddress, demosSignedTransactionProofHash, isCanonicalJobId,
  logicalToStorageProgramName, rebuildDemosSignedTransaction, sha256Hex } from '@kynesyslabs/dacs';
import { EVIDENCE_HARD_LIMITS, nodeCanonicalJson } from '@kynesyslabs/dacs/evidence';
import { approvedSellerRelease } from '../dacs/two-sided-release.mjs';
import { deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { resolveWithDeadline } from '../util/bounded-resolution.mjs';
import { operationOf, signedCreateOf } from './retained-create-recovery.mjs';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { rememberNetwork } from '@kynesyslabs/dacs/wire';
import { join } from 'node:path';
import { assertTp1Binding } from '@kynesyslabs/dacs/wire';
import { admitTp1Authority, createNodeObserver, createNodeTransportOwner, tp1AuthorityLabel } from '@kynesyslabs/dacs-client/node-wallet';
// The host also imports this module. Read its live binding only when building the port and session.
import { KIT_TP1_VET_MODE } from '../host.mjs';
import { effectBoundaryBinding } from '../dacs/effect-boundary.mjs';
import { connectionIdentityObserver } from '../dacs/host-start-options.mjs';
import { createNativePaymentEvidenceConsumer } from '../dacs/native-payment-evidence-consumer.mjs';
import { createPaymentEvidencePass } from '../dacs/payment-evidence-pass.mjs';
import { createPaymentEvidenceWalletJournal, evidenceResendCheck } from '../dacs/payment-evidence-wallet-journal.mjs';
import { createSignatureDomainLatch } from '../dacs/signature-domain.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { OperationError } from '../operations.mjs';
import { SellerKeyError } from '../seller-key.mjs';
import { createDevnetDemoArtifactAnchor } from './artifact-anchor.mjs';
import { createConnectionAuthorityReader } from './connection-authority.mjs';
import { createSellerCreatePass, lateSellerCreatePass } from './create-pass.mjs';
import { readQualificationObservation } from './deployment-qualification.mjs';
import { createAnchorProjectionChecker, indexKeptSignatureDomains, savedSignatureDomainEntries } from './artifact-projection-check.mjs';
import { trackCommitments } from './commitment-close.mjs';
import { assertApprovedCreate } from './retained-resume.mjs';
import { agreementExclusion } from './agreement-exclusion.mjs';
import { createNeverSignedProof } from './never-signed-line.mjs';
import { createNodeChainReaders } from './node-chain-readers.mjs';
import { OPERATOR_CLOSING } from './operator-approval.mjs';
import { createSellerNodeWallet } from './seller-node-wallet.mjs';
import { keepVetCleanupReads, keptVetCleanupReads } from './vet-cleanup-read.mjs';

const OPTIONS = Object.freeze(['endpoint', 'transportAuthority', 'fetchImpl', 'signer', 'loadKeyRecord', 'approve', 'approvalMode', 'journalMode', 'publications',
  'diagnostics', 'clock', 'buyerAccess', 'participantImplementations', 'sessionOf', 'trustedFinality', 'readDeploymentEvidence']);
const NODE_AUTHORITY_READER_INPUTS = Object.freeze(['owner', 'claim', 'chain', 'participantImplementations', 'sessionOf', 'trustedFinality', 'diagnostics']);
const ANCHOR_METHODS = Object.freeze(['publish', 'read', 'readRetained', 'resumeRetained', 'withheldCreates', 'retainedSignedCreate', 'hasIntent', 'unsignedProof', 'verifyReceipt', 'readNetworkInfo']);
const ARTIFACT_SOURCE = 'dacs-devnet-demo-native-artifacts/v1';
const PAYMENT_EVIDENCE_JOURNAL = 'seller-payment-evidence.sqlite';
// Each wallet call has its own deadline. The proof covers the signed reference
// through the closing block and its confirmed successors. Earlier writes also
// share a time budget within the claim, including the check before signing.
const PAYMENT_EVIDENCE_READ_TIMEOUT_MS = 30 * 1_500;
const APPROVALS_ENDED = 'the seller host is closing: no new payment-evidence approval or signature is made, and nothing was signed or kept for this call';
const ports = new WeakSet();
// Each session finalize returned, to its wallet's one-use reopen of a withheld broadcast; never a member of the session or the port.
const withheldReopens = new WeakMap();

const sessionClosed = (cause) => Object.assign(new OperationError('wallet_session_closed', 'the wallet session is closed'), cause === undefined ? {} : { cause });
const notFinalized = () => new OperationError('wallet_session_not_finalized', 'the wallet session is not finalized yet');

// Clears every byte `value` holds when it is an ArrayBuffer or a view of one; any other value holds none the port can clear.
function zeroFill(value) {
  if (value instanceof ArrayBuffer) new Uint8Array(value).fill(0);
  else if (ArrayBuffer.isView(value)) new Uint8Array(value.buffer, value.byteOffset, value.byteLength).fill(0);
}

function checkOptions(options) {
  if (options === null || typeof options !== 'object') throw new TypeError('createSellerWalletSession options must be an object');
  const unknown = Object.keys(options).filter((name) => !OPTIONS.includes(name));
  if (unknown.length) throw new TypeError(`unknown createSellerWalletSession option: ${unknown.join(', ')}`);
  const { signer, loadKeyRecord, publications, diagnostics, participantImplementations, sessionOf, trustedFinality, readDeploymentEvidence } = options;
  if (typeof signer?.claim !== 'string' || typeof signer.sign !== 'function') throw new TypeError('signer must be { claim: string, sign: function }');
  if (diagnostics !== undefined && typeof diagnostics !== 'function') throw new TypeError('diagnostics must be a function');
  if (typeof loadKeyRecord !== 'function') throw new TypeError('loadKeyRecord must be a function');
  if (typeof readDeploymentEvidence !== 'function') throw new TypeError('readDeploymentEvidence must be a function');
  if (typeof publications?.demoArtifactPublication?.authority !== 'string') throw new TypeError('publications.demoArtifactPublication.authority must be a string');
  if (participantImplementations !== undefined && typeof participantImplementations?.entriesFor !== 'function') throw new TypeError('participantImplementations must be { entriesFor: function }');
  if (sessionOf !== undefined && typeof sessionOf !== 'function') throw new TypeError('sessionOf must be a function');
  if (trustedFinality !== undefined && (trustedFinality === null || typeof trustedFinality !== 'object' || Object.getPrototypeOf(trustedFinality) !== Object.prototype)) {
    throw new TypeError('trustedFinality must be a plain object');
  }
}

/**
 * Returns frozen `{ authority, connectionAuthority, sessionAdmission, readCommitmentReceipt, observePayment }` over a node
 * transport owner. The first two are the read-only pair createConnectionAuthorityReader builds (`claim` is the capability's claim
 * reader); they answer the connection scope only. The other three are createNodeChainReaders' over `claim`, the late-bound
 * `chain()` thunk, `participantImplementations`, `sessionOf`, `trustedFinality` and `diagnostics` (the sink of the revocation
 * proof verdicts), each optional: a reader whose input is missing rejects reader_input_missing. Building reads, signs and opens nothing.
 * Throws TypeError for an input other than these seven or a `diagnostics` that is not a function, and the client's TypeError for
 * a refused owner or claim.
 */
export function createNodeAuthorityReader(inputs) {
  const extra = Object.keys(inputs ?? {}).filter((name) => !NODE_AUTHORITY_READER_INPUTS.includes(name));
  if (extra.length) throw new TypeError(`unknown createNodeAuthorityReader input: ${extra.join(', ')}`);
  const { owner, claim, chain, participantImplementations, sessionOf, trustedFinality, diagnostics } = inputs;
  return Object.freeze({ ...createConnectionAuthorityReader({ owner, claim }),
    ...createNodeChainReaders({ claim, chain, participantImplementations, sessionOf, trustedFinality, diagnostics }) });
}

// The one place the kit builds the artifact anchor over a finalized session, with the host's binding and connection reader.
// Its wallet CREATEs and resends run through runCreate, the port's one pass over the host's effect boundary and this session;
// `stopped`, the host's stop check, keeps a read under a stop to its readback; `qualify` is the wallet's qualification step;
// `withheldReopen` sends retained bytes only on an explicit resume or an eligible job continuation. Each reads
// the CREATEs approved for this seller's claim, wallet address and transport binding. The anchor's
// own unsigned proof asks the same reader about every write to one address. Approval reconciliation gets, beside the anchor's inclusion reader, this wallet's proof that an open sign line was never signed or can never
// run; its chain part reads through `passiveSource` and, for a node build that does not report its block window, `readQualifiedBuild`.
function composeSellerArtifactAnchor({ session, evidenceResend, signer, buyerAccess, clock, binding, observeIdentity, runCreate, stopped, qualify, withheldReopen, approve, passiveSource, readQualifiedBuild, owner, stateLock, domainLatch }) {
  const approvedCreateRequests = typeof approve?.approvedCreateRequests === 'function'
    ? (write) => approve.approvedCreateRequests({ seller: signer.claim, address: session.address, sourceBinding: session.transport.transportBinding, ...write }) : null;
  const chain = { source: passiveSource, readQualifiedBuild,
    checkRoute: (signal, info) => owner.checkRoute({ chainIdentity: session.transport.pins.chainIdentity, signal }, info) };
  const checker = createAnchorProjectionChecker({ owner: session.address, sourceCapability: session.transport });
  const approvals = { owner: session.address, claim: signer.claim, approvedCreateRequests, createBinding: (tx) => tx.content.data[1].metadata.artifactBinding };
  async function authenticate(row, tx, sourceRows, walletRows) {
    checker.rememberKeptDomains(indexKeptSignatureDomains(sourceRows, walletRows));
    if (!checker.projectionAuthentic(tx, { transactionRef: { value: tx.hash } }, { domain: checker.domainFromRow(row, tx.hash) })) {
      throw new OperationError('indeterminate', 'the retained commitment does not authenticate');
    }
    return assertApprovedCreate(approvals, row, tx);
  }
  // The timed pass runs after this returns.
  trackCommitments({ session, claim: signer.claim, chain, stateLock, withheldReopen, approve, authenticate, unsignedProof: (request) => anchor.unsignedProof(request) });
  const journal = { withOwnedOrAcquiredLane: (key, work) => session.transport.journal.withOwnedOrAcquiredLane(key, work),
    entries: async () => [...await session.transport.journal.entries(),
    ...(await session.artifactJournal.entries()).filter(([key, row]) => key.startsWith('demo/') && savedSignatureDomainEntries(row).length > 0)] };
  const neverSigned = createNeverSignedProof({ journal, artifactJournal: session.artifactJournal, pins: session.transport.pins, address: session.address, stateLock, chain });
  const reconcileApprovals = typeof approve?.reconcile === 'function' ? (included, operationId) => approve.reconcile(included, neverSigned, operationId) : null;
  const anchor = createDevnetDemoArtifactAnchor({ sourceCapability: session.transport, journal: session.artifactJournal, walletFactory: session.walletFactory,
    network: session.transport.pins.network, signer, buyerAccess, now: () => clock.now(), vetMode: KIT_TP1_VET_MODE, binding, observeIdentity, runCreate, stopped, qualify, withheldReopen,
    approvedCreateRequests, reconcileApprovals, proveUnanswered: (line) => approve?.proveUnanswered?.(line, neverSigned), evidenceResend, journalRoom: session.journalRoom, passiveSource,
    readNetworkInfo: ({ signal } = {}) => session.observer.readNodeInfo('getNetworkInfo', { signal }), domainLatch });
  return anchor;
}

// The session's payment-evidence journal, which signs and sends only in runCreate passes and asks its approvals before them,
// and the native payment-evidence consumer that anchors through it. `endApprovalWaits()` ends every approval the journal waits
// for and refuses later ones and every new signature; it is idempotent and never throws.
function composeSellerPaymentEvidence({ runCreate, wallet, dataDirectory, clock, binding, observeIdentity, domainLatch }) {
  const approvalsEnd = new AbortController();
  const pass = createPaymentEvidencePass({ runCreate, adapter: wallet.paymentEvidenceAdapter });
  const journal = createPaymentEvidenceWalletJournal({
    path: join(dataDirectory, PAYMENT_EVIDENCE_JOURNAL),
    ...pass,
    readNetworkInfo: async ({ signal }) => {
      const info = await wallet.observer.readNodeInfo('getNetworkInfo', { signal });
      domainLatch.observe(info);
      return info;
    },
    approvalSignal: approvalsEnd.signal,
    now: () => clock.now(),
    readTimeoutMs: PAYMENT_EVIDENCE_READ_TIMEOUT_MS,
  });
  try {
    const nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl: wallet.sourceCapability.pins.endpoint, sourceCapability: wallet.sourceCapability, binding, observeIdentity,
      now: () => clock.now(), anchorEvidence: journal.anchorEvidence, readSignedProjection: journal.readSignedProjection });
    const endApprovalWaits = () => approvalsEnd.abort(new OperationError(OPERATOR_CLOSING, APPROVALS_ENDED));
    return { journal, nativePaymentEvidence, endApprovalWaits };
  } catch (error) { journal.close(); throw error; }
}

const transactionLimits = Object.freeze({ maxBytes: EVIDENCE_HARD_LIMITS.maxInputBytes, timeoutMs: 15_000 });
const exactHash = value => sha256Hex(canonicalize(value));

// The source-bound RPC enforces the byte cap before parsing. Give both lookups one deadline.
async function transactionFacts(transport, hash, signal) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new TypeError('invalid transaction hash');
  return resolveWithDeadline(async limits => {
    const stop = signal ? AbortSignal.any([signal, limits.signal]) : limits.signal;
    async function read(message) {
      stop.throwIfAborted();
      const answer = await transport.readRpc('/', { method: 'nodeCall', params: [{ message, data: { hash } }] },
        { maxBytes: limits.maxBytes, signal: stop });
      stop.throwIfAborted();
      if (answer?.result !== 200 || !Object.hasOwn(answer, 'response')) throw new TypeError('missing transaction answer');
      return answer.response;
    }
    const status = await read('getTransactionStatus'), row = await read('getTxByHash');
    // RPC can omit the network pair and move the reference block to attrs. Restore only a
    // projection that hashes to the requested transaction. Keep the node's execution fields.
    const { network, chainIdentity } = transport.pins;
    const signed = rebuildDemosSignedTransaction({ hash, transaction: row, network, chainIdentity });
    if (row?.hash !== hash || !signed || signed.content.network !== network || signed.content.chainIdentity !== chainIdentity
      || (row.attrs?.reference_block !== undefined && row.attrs.reference_block !== signed.content.reference_block)) {
      throw new TypeError('unverified transaction projection');
    }
    return { status, row: { ...row, content: signed.content } };
  }, transactionLimits);
}

// Match the artifact intent to the pre-dispatch effect history, including any replacement.
// A verified readback or a passive reader's cache is never a substitute for the signed bytes.
async function ownRecordEntry(wallet, seller, jobId, logicalAddress, txHash) {
  const { sourceCapability: transport, artifactJournal, address: owner } = wallet;
  const { pins } = transport;
  const key = 'demo/artifact/' + exactHash([pins.network, pins.chainIdentity, seller, logicalAddress]);
  const artifacts = await artifactJournal.entries();
  const intent = artifacts.find(([name]) => name === key)?.[1];
  const input = intent?.input, record = input?.artifact;
  if (!isCanonicalJobId(jobId) || record?.jobId !== jobId || record.signature?.signer !== seller
    || compositeVerificationAddress(jobId, record.evaluatedParty) !== logicalAddress
    || input.logicalAddress !== logicalAddress || input.writer !== seller || input.artifactKind !== 'CompositeVerificationRecord'
    || intent.inputHash !== exactHash(input) || (intent.hash !== undefined && intent.hash !== txHash)) return;
  const { operationId } = operationOf(key, intent.supersedes);
  const history = await transport.journal.entries();
  const entries = async () => [...history, ...artifacts.filter(([name, row]) =>
    name.startsWith('demo/') && savedSignatureDomainEntries(row).length > 0)];
  const verified = await signedCreateOf({ entries }, { pins, owner, operationId });
  if (!verified || verified.hash !== txHash) return;
  const signed = history.find(([name, row]) => name.startsWith('eb/') && row.state === 'signed' && row.operationId === operationId);
  if (!signed) return;
  const signedTransaction = Buffer.from(signed[1].bytes, 'base64').toString('utf8');
  const tx = JSON.parse(signedTransaction), { content } = verified;
  const op = content.data[1], { metadata, programName, storageAddress } = op;
  const binding = metadata.artifactBinding;
  if (tx.hash !== txHash || content.network !== pins.network || content.chainIdentity !== pins.chainIdentity
    || content.type !== 'storageProgram' || content.data[0] !== 'storageProgram' || content.nonce < 0 || op.operation !== 'CREATE_STORAGE_PROGRAM'
    || programName !== logicalToStorageProgramName(logicalAddress) || content.to !== storageAddress
    || deriveStorageAddress(owner, programName, content.nonce) !== storageAddress
    || metadata.logicalAddress !== logicalAddress || binding.logicalAddress !== logicalAddress || binding.jobId !== jobId
    || binding.writer !== seller || binding.artifactKind !== input.artifactKind || metadata.artifactKind !== input.artifactKind
    || canonicalize(content.data) !== canonicalize(intent.transaction.content.data) || canonicalize(op.data) !== canonicalize(record)) return;
  const signedTransactionHash = demosSignedTransactionProofHash(tx);
  for (const kept of [intent.signedTransaction, intent.signedProjection]) {
    if (kept !== undefined && demosSignedTransactionProofHash(kept) !== signedTransactionHash) return;
  }
  return { operation: 'create', logicalName: logicalAddress, owner, programName, nativeAddress: storageAddress,
    nonce: content.nonce, txRef: txHash, signedTransaction, signedTransactionHash,
    valueHash: sha256Hex(nodeCanonicalJson(record)), metadataHash: sha256Hex(nodeCanonicalJson(metadata)) };
}

export function sellerRecordProof({ wallet, seller, clock, release }) {
  return Object.freeze({
    clock: () => ({ evaluatedAtMs: clock?.now(), clockUncertaintyMs: clock?.clockUncertaintyMs }),
    maxFutureSkewMs: clock?.maxFutureSkewMs,
    finalResultFrom: release?.finalResultFrom,
    readTransaction: (hash, signal) => transactionFacts(wallet.sourceCapability, hash, signal),
    async journalFor(jobId, logicalAddress, txHash) {
      try { return await ownRecordEntry(wallet, seller, jobId, logicalAddress, txHash); }
      catch { return undefined; }
    },
  });
}

// The finalized session with its payment-evidence pieces. Its close() closes the journal once, then the wallet.
function withPaymentEvidence(finalized, { journal, nativePaymentEvidence, endApprovalWaits }) {
  let journalOpen = true;
  const close = () => {
    if (journalOpen) { journalOpen = false; journal.close(); }
    return finalized.close();
  };
  return Object.freeze({ ...finalized, paymentEvidence: journal, nativePaymentEvidence, endApprovalWaits, close });
}

/**
 * Builds the seller's production wallet-session port. The guard is checked first; then the options, a closed set: `endpoint`,
 * `transportAuthority`, `fetchImpl` (the node connection), `signer` `{ claim, sign }` (the seller signer the host takes),
 * `loadKeyRecord()` (resolves fresh `dacs-seller-key/v1` bytes), `approve`, `approvalMode`, `journalMode`, `publications` and
 * `diagnostics` (a function, passed to the seller Node wallet and to the chain readers, which report the revocation proof verdicts
 * to it; see finalize for a `TP1-` label), `clock` (wall-clock milliseconds, `Date.now` by default),
 * `buyerAccess` (the anchor's, `null` by default), and the chain readers' optional host inputs `participantImplementations`
 * `{ entriesFor(claim, { sessionId, signal }) }` (the host's enrollment source), `sessionOf(jobId)` (the seller's durable session view)
 * and `trustedFinality` (a plain object: the operator's pinned finality checkpoint from the seller's configuration; without it the
 * revocation reader asks the node for no storage proof or finalized head).
 * `readDeploymentEvidence({ signal })` (required, no default) goes to the seller Node wallet's node qualification.
 * Returns a frozen port `{ authority, connectionAuthority, sessionAdmission, readCommitmentReceipt, observePayment, artifactAnchor, runCreate,
 * finalize(input), close() }`:
 * - `authority` is the read-only capability (no sign or send); its `claim()` throws wallet_session_not_finalized until finalize.
 * - `connectionAuthority` is the client's authority reader over it; only its connection scope answers.
 * - `sessionAdmission` (the agent's six admission reads), `readCommitmentReceipt` (the wire's receipt reader) and `observePayment`
 *   (the approval policy's payment observer) read through the finalized session on every call (see createNodeChainReaders). Each
 *   rejects wallet_session_not_finalized before finalize and wallet_session_closed after a close, before any read, and
 *   reader_input_missing when the option it reads was not given; `observePayment` rejects payment_unverified for a payment it
 *   cannot prove verified or absent, which the agent's admission refusal and the policy treat as unavailable.
 * - `artifactAnchor` is the one anchor handle for the host, the Vet provider and the delivery capability. Its `source`, `authority`,
 *   `writer` and `vetMode` are fixed now; its methods reject wallet_session_not_finalized until finalize binds it to the anchor
 *   composed over the finalized session, and wallet_session_closed after a close, each before any read.
 * - `runCreate(op, work)` is the one pass finalize builds over the host's effect boundary and the finalized session, the one
 *   the anchor uses too (createSellerCreatePass); it rejects wallet_session_not_finalized before finalize and wallet_session_closed
 *   after a close, each before any read. The Vet provider and the Listing publisher take it as their `runCreate`.
 * - `finalize({ binding, effectBoundary, stopped, assertLocalEffectAdmission, feeCeilingOs, stateLock, dataDirectory })`, called once by the host's stages
 *   under the state lock (`stopped` answers true or false synchronously, as createSellerNodeWallet requires, and the required
 *   `assertLocalEffectAdmission` goes to the wallet), checks that the boundary was built over `binding` and that `binding` is current on this port's connection,
 *   gives a publication naming `tp1AuthorityLabel(binding)` one token for `binding` in the wallet build's copy (the anchor keeps the label),
 *   then calls `loadKeyRecord` once, zero-fills what it returned on every outcome, builds the seller Node wallet and resolves the
 *   frozen session `{ effectPass, runInEffectPass, walletFactory, transport, acquireConnectionFence, address, observer, artifactJournal,
 *   journalRoom, paymentEvidence, nativePaymentEvidence, endApprovalWaits, readBalance, close }`:
 *   - `journalRoom` is the wallet journals' room (createWalletJournalRoom), which the host gives its purchase capacity;
 *   - `paymentEvidence` is the session's payment-evidence journal. It signs and sends only in `runCreate` passes and asks the
 *     operator's approval before each pass. `nativePaymentEvidence` is the native payment-evidence consumer anchoring through it;
 *   - `endApprovalWaits()` ends every approval that journal waits for and refuses later ones and every new signature
 *     (operator_closing), with the journal left open. A kept CREATE not yet sent stays unsent, and its call says so; a send whose
 *     approval is held still runs;
 *   - `close()` closes the journal and the wallet, once; the port keeps its owner.
 * - `close()` closes a live session, then the owner, once.
 * `endpoint` is a canonical root URL over https: the session signs and sends, and plain http carries no authentication, so a
 * plain-http root refuses transport_mismatch. Binding then refuses a node whose live chain is another before any key load or signature.
 * Throws KitOperationGuardError, TypeError naming a malformed option (a `participantImplementations` without `entriesFor`, a
 * `sessionOf` or `readDeploymentEvidence` that is not a function, a `trustedFinality` that is not a plain object, among others) before the connection opens, or the client's transport_mismatch. `finalize` rejects with
 * KitOperationGuardError, wallet_session_finalize_once, wallet_session_closed (the wallet build's refusal as `cause` when it failed),
 * wallet_session_boundary_mismatch, the wire's tp1_* refusal (also the token admission's, before the key load), SellerKeyError(seller_key_format_invalid) for a key value that is not a
 * Uint8Array, the key loader's own error, the seller Node wallet's refusal (authority_unbound, or profile_not_admitted while purchase actions are held),
 * or the payment-evidence journal's refusal (a TypeError for its file, wallet_journal_busy).
 */
const EVIDENCE_NODE_CALL_MESSAGES = Object.freeze(new Set([
  'getFinalizedHead',
  'getBlockSegment',
  'getValidatorSet',
  'getTransactionProof',
  'getStorageProof',
]));
const EVIDENCE_READ_HTTP_METHODS = Object.freeze(new Set(['GET', 'POST']));
const refuseEvidenceFetch = (reason) => {
  throw new OperationError('evidence_fetch_refused', reason);
};

function isAllowedEvidenceGetPath(targetUrl, rootUrl) {
  const prefix = `${rootUrl.pathname.replace(/\/+$/, '')}/storage-program/`;
  if (!targetUrl.pathname.startsWith(prefix)) return false;
  const rest = targetUrl.pathname.slice(prefix.length);
  return rest.length > 0 && !rest.includes('/') && !targetUrl.search && !targetUrl.hash;
}

function assertAllowedEvidencePostBody(body) {
  if (typeof body !== 'string') refuseEvidenceFetch('evidence fetch requires a JSON string body for POST reads');
  let parsed;
  try { parsed = JSON.parse(body); } catch { refuseEvidenceFetch('evidence fetch refused invalid JSON body'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    refuseEvidenceFetch('evidence fetch refused non-object JSON body');
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !Object.hasOwn(parsed, 'method') || !Object.hasOwn(parsed, 'params') ||
      !Array.isArray(parsed.params) || parsed.params.length !== 1) {
    refuseEvidenceFetch('evidence fetch refused unexpected RPC shape');
  }
  const param = parsed.params[0];
  if (!param || typeof param !== 'object' || Array.isArray(param)) {
    refuseEvidenceFetch('evidence fetch refused invalid RPC parameters');
  }
  if (parsed.method === 'nodeCall') {
    if (!Object.hasOwn(param, 'message') || typeof param.message !== 'string' || !EVIDENCE_NODE_CALL_MESSAGES.has(param.message)) {
      refuseEvidenceFetch('evidence fetch refused disallowed nodeCall message');
    }
    return;
  }
  if (parsed.method === 'gcr_routine') {
    if (!Object.hasOwn(param, 'method') || param.method !== 'getIdentities' || !Object.hasOwn(param, 'params') || !Array.isArray(param.params)) {
      refuseEvidenceFetch('evidence fetch refused disallowed gcr_routine method');
    }
    return;
  }
  refuseEvidenceFetch('evidence fetch refused disallowed RPC method');
}

/**
 * Wraps the transport owner's fetch implementation so evidence callers can issue only
 * the read-only HTTP and RPC requests they require (`GET /storage-program/<address>`
 * and allowlisted `POST` read calls to the pinned node root).
 */
export function createReadOnlyEvidenceFetch(owner) {
  return async function evidenceFetch(input, init = {}) {
    if (typeof input !== 'string' && !(input instanceof URL)) {
      refuseEvidenceFetch('evidence fetch accepts only a URL string or URL object');
    }
    const local = owner.currentLocal();
    const rootUrl = new URL(local.endpoint);
    const targetUrl = new URL(input);
    if (targetUrl.origin !== rootUrl.origin) {
      refuseEvidenceFetch('evidence fetch refused a different origin');
    }
    if (!init || typeof init !== 'object') {
      refuseEvidenceFetch('evidence fetch init must be an object');
    }
    const rawMethod = init.method === undefined ? 'GET' : init.method;
    if (typeof rawMethod !== 'string') refuseEvidenceFetch('evidence fetch method must be a string');
    const method = rawMethod.toUpperCase();
    if (!EVIDENCE_READ_HTTP_METHODS.has(method)) {
      refuseEvidenceFetch(`evidence fetch refused HTTP method ${method}`);
    }
    if (method === 'GET') {
      if (init.body !== undefined && init.body !== null) {
        refuseEvidenceFetch('evidence fetch refused body on GET request');
      }
      if (!isAllowedEvidenceGetPath(targetUrl, rootUrl)) {
        refuseEvidenceFetch('evidence fetch refused disallowed GET path');
      }
      return owner.fetchImpl(targetUrl.href, { ...init, method: 'GET', redirect: 'error' });
    }
    if (targetUrl.pathname !== rootUrl.pathname || targetUrl.search || targetUrl.hash) {
      refuseEvidenceFetch('evidence fetch refused disallowed POST path');
    }
    assertAllowedEvidencePostBody(init.body);
    return owner.fetchImpl(targetUrl.href, { ...init, method: 'POST', redirect: 'error', body: init.body });
  };
}

export function createSellerWalletSession(options) {
  assertKitOperationAdmitted('createSellerWalletSession');
  checkOptions(options);
  const network = rememberNetwork();
  const { endpoint, transportAuthority, fetchImpl, signer, loadKeyRecord, approve, approvalMode, journalMode, publications, diagnostics,
    clock = { now: () => Date.now() }, buyerAccess = null, participantImplementations, sessionOf, trustedFinality, readDeploymentEvidence } = options;
  const owner = createNodeTransportOwner({ endpoint, transportAuthority, fetchImpl });
  let finalizeCalled = false, closed = false, closing = null, session = null, anchor = null, finalizedRunCreate = null, finalizedChain = null;
  // The finalized session the chain readers read through: wallet_session_closed after a close, wallet_session_not_finalized before finalize.
  const chain = () => {
    if (closed) throw sessionClosed();
    if (finalizedChain === null) throw notFinalized();
    return finalizedChain;
  };
  const { authority, connectionAuthority, sessionAdmission, readCommitmentReceipt, observePayment } = createNodeAuthorityReader({ owner, claim: () => {
    if (closed) throw sessionClosed();
    if (anchor === null) throw notFinalized();
    return signer.claim;
  }, chain, participantImplementations, sessionOf, trustedFinality, diagnostics });
  // The anchor readback's observeIdentity({ signal, timeoutMs }): the chain identity of this port's connection decision, which the
  // readback compares with the binding; the host gives its afterFinalize hook the same observer.
  const observeConnectionIdentity = connectionIdentityObserver({ connectionAuthority, local: owner.currentLocal });
  // The port's connection for reads that take no fence and no journal lock. Its identity is what both the node's own first blocks, read
  // under the same reviewed policy as the binding's, and the connection decision answer; two answers are no authenticated identity.
  const observer = createNodeObserver({ owner, clock, reviewedNodeReplies: true });
  const passiveSource = Object.freeze({ checkRoute: owner.checkRoute, fetchImpl: owner.fetchImpl, currentLocal: owner.currentLocal, observeIdentity: async (limits) => {
    const { chainIdentity } = await observer.observe({ signal: limits?.signal });
    return await observeConnectionIdentity(limits) === chainIdentity ? chainIdentity : undefined;
  } });
  const boundAnchor = () => {
    network.assertSame();
    if (closed) throw sessionClosed();
    if (anchor === null) throw notFinalized();
    return anchor;
  };
  const boundRunCreate = () => {
    network.assertWrite();
    if (closed) throw sessionClosed();
    if (finalizedRunCreate === null) throw notFinalized();
    return finalizedRunCreate;
  };
  let agreementPins;
  const artifactAnchor = Object.freeze({ source: ARTIFACT_SOURCE, authority: publications.demoArtifactPublication.authority, writer: signer.claim, vetMode: KIT_TP1_VET_MODE,
    agreementExclusion(signed) {
      boundAnchor();
      return agreementExclusion(passiveSource, agreementPins, signed);
    },
    ...Object.fromEntries(ANCHOR_METHODS.map((name) => [name, async (...args) => boundAnchor()[name](...args)])) });
  // The bound anchor's reads for the host's Vet cleanup, under the same checks as the handle's methods and never a member of it.
  keepVetCleanupReads(artifactAnchor, () => keptVetCleanupReads(boundAnchor()));

  // The publications the wallet build gets: each one whose authority is the binding's own TP1- label carries one token admitted
  // for that binding instead. Any other label stays as it is, so a TP1- label of another record is refused by the build.
  async function publicationsFor(binding) {
    const label = tp1AuthorityLabel(binding);
    const named = Object.keys(publications).filter((name) => publications[name]?.authority === label);
    if (named.length === 0) return publications;
    const token = await admitTp1Authority({ binding, currentLocal: owner.currentLocal });
    return { ...publications, ...Object.fromEntries(named.map((name) => [name, { ...publications[name], authority: token }])) };
  }

  // Builds the seller Node wallet; a close while it is built closes what it built and refuses wallet_session_closed.
  async function buildWallet({ binding, stopped, assertLocalEffectAdmission, feeCeilingOs, stateLock, dataDirectory, keyRecord, publications }) {
    const wallet = await createSellerNodeWallet({ admission: { binding, currentLocal: owner.currentLocal }, owner, dataDirectory, stateLock, stopped, assertLocalEffectAdmission, feeCeilingOs, keyRecord,
      signer, approve, approvalMode, journalMode, publications, clock, diagnostics, readDeploymentEvidence }).catch((error) => { throw closed ? sessionClosed(error) : error; });
    if (closed) {
      await wallet.close().catch(() => { /* the close is the refusal reported */ });
      throw sessionClosed();
    }
    return wallet;
  }

  function sessionOver(wallet) {
    let sessionClosing = null;
    return Object.freeze({
      effectPass: wallet.effectPass, runInEffectPass: wallet.runInEffectPass, walletFactory: wallet.walletFactory, transport: wallet.sourceCapability,
      ...(KIT_TP1_VET_MODE === 'counterparty' && { evidenceFetch: createReadOnlyEvidenceFetch(owner),
        recordProof: sellerRecordProof({ wallet, seller: signer.claim, clock: options.clock,
          release: approvedSellerRelease(wallet.sourceCapability.pins.chainIdentity) }) }),
      async acquireConnectionFence() {
        if (closed) throw sessionClosed();
        return owner.acquireConnectionFence();
      },
      address: wallet.address, observer: wallet.observer, artifactJournal: wallet.artifactJournal, journalRoom: wallet.journalRoom, readBalance: wallet.readBalance,
      close() {
        closed = true;
        sessionClosing ??= wallet.close();
        return sessionClosing;
      },
    });
  }

  async function finalize({ binding, effectBoundary, stopped, assertLocalEffectAdmission, feeCeilingOs, stateLock, dataDirectory }) {
    assertKitOperationAdmitted('sellerWalletSession.finalize');
    if (finalizeCalled) throw new OperationError('wallet_session_finalize_once', 'the wallet session finalizes once');
    if (closed) throw sessionClosed();
    if (typeof assertLocalEffectAdmission !== 'function') throw new TypeError('assertLocalEffectAdmission must be a function');
    finalizeCalled = true;
    if (effectBoundaryBinding(effectBoundary) !== binding) throw new OperationError('wallet_session_boundary_mismatch', 'the effect boundary was not built over this binding');
    await assertTp1Binding(binding, owner.currentLocal());
    const walletPublications = await publicationsFor(binding);
    await owner.checkRoute({ chainIdentity: networkIdentityRecord().chainIdentity });
    const keyRecord = await loadKeyRecord();
    try {
      if (closed) throw sessionClosed();
      if (!(keyRecord instanceof Uint8Array)) throw new SellerKeyError('seller_key_format_invalid');
      const wallet = await buildWallet({ binding, stopped, assertLocalEffectAdmission, feeCeilingOs, stateLock, dataDirectory, keyRecord, publications: walletPublications });
      let evidence = null;
      try {
        const finalized = sessionOver(wallet);
        const domainLatch = createSignatureDomainLatch();
        const { runCreate } = createSellerCreatePass({ effectBoundary, session: finalized, stopped, feeCeilingOs, clock });
        evidence = composeSellerPaymentEvidence({ runCreate, wallet, dataDirectory, clock, binding, observeIdentity: observeConnectionIdentity, domainLatch });
        const readQualifiedBuild = ({ signal }) => readQualificationObservation({ binding, currentLocal: owner.currentLocal, observer: wallet.observer, source: wallet.sourceCapability, readDeploymentEvidence, clock, signal });
        const composedAnchor = composeSellerArtifactAnchor({ session: finalized, evidenceResend: evidenceResendCheck(evidence.journal), signer, buyerAccess, clock, binding, observeIdentity: observeConnectionIdentity, runCreate, stopped, qualify: wallet.qualify,
          withheldReopen: wallet.withheldReopen, approve, passiveSource, readQualifiedBuild, owner, stateLock, domainLatch });
        await composedAnchor.reconcileApprovals();
        const composed = withPaymentEvidence(finalized, evidence);
        agreementPins = finalized.transport.pins;
        anchor = composedAnchor;
        finalizedRunCreate = runCreate;
        finalizedChain = Object.freeze({ anchor: composedAnchor, transport: finalized.transport, binding, observeIdentity: observeConnectionIdentity, clock });
        withheldReopens.set(composed, wallet.withheldReopen);
        session = composed;
        return composed;
      } catch (error) {
        evidence?.journal.close();
        await wallet.close().catch(() => { /* the composition error is the one reported */ });
        throw error;
      }
    } finally {
      zeroFill(keyRecord);
    }
  }

  const port = Object.freeze({
    authority, connectionAuthority, sessionAdmission, readCommitmentReceipt, observePayment, artifactAnchor, runCreate: lateSellerCreatePass(boundRunCreate), finalize,
    close: () => closing ??= (async () => {
      closed = true;
      try { await session?.close(); } finally { owner.close(); }
    })(),
  });
  ports.add(port);
  return port;
}

/** True when `value` is a port `createSellerWalletSession` returned. Never throws. */
export const isSellerWalletSession = (value) => ports.has(value);

/**
 * Returns `{ register(scope), reopen({ capability, signRpc }) }`, the client composition's one-use reopen of a withheld broadcast,
 * for the exact session a port's finalize resolved, and null for any other value. Never throws.
 */
export const sellerWithheldReopen = (session) => withheldReopens.get(session) ?? null;
