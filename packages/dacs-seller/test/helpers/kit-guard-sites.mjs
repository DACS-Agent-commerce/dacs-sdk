// The kit operation guard's inventory and the probe runner the guard suites share: every module that calls
// assertKitOperationAdmitted with the entries it guards, the entries the off-state probe cannot reach, and runProbe, which
// starts helpers/kit-guard-probe.mjs in a child under the guard state a test names.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const packageDirectory = fileURLToPath(new URL('../../', import.meta.url));
const probePath = fileURLToPath(new URL('./kit-guard-probe.mjs', import.meta.url));
const FIXTURE_FILES = ['kit-guard-fixture.mjs', 'kit-guard-fixture-held.mjs'];
// The preload each probe guard state starts the child with. Both guard fixtures bring the order deployment hook of the worlds that take an
// order; the shipped state gets that hook alone.
const GUARD_PRELOADS = { held: [new URL('./kit-guard-fixture-held.mjs', import.meta.url).href], admitted: [new URL('./kit-guard-fixture.mjs', import.meta.url).href],
  shipped: [new URL('./order-deployment-register.mjs', import.meta.url).href] };
const CLIENT_ADMISSION_PRELOAD = new URL('./kit-guard-client-admitted.mjs', import.meta.url).href;
const CLIENT_SHIPPED_PRELOAD = new URL('./kit-guard-client-shipped.mjs', import.meta.url).href;
const PROBE_TIMEOUT_MS = 120000;

const PROVIDER_ENTRIES = ['agreementContextProvider.resolveBuyer', 'agreementContextProvider.recoverBuyer', 'agreementContextProvider.resolveSeller'];
const VET_RESUME_ENTRY = 'agreementContextProvider.resumeWithheldVet';
const CLIENT_METHODS = ['propose', 'agreementState', 'commit', 'commitOnSignature', 'submitPayment', 'bundleRequest', 'countersign', 'confirmBuyerCopy', 'agreementContext',
  'contextChallenge'].map((method) => `sellerAgentClient.${method}`);
const TOKEN_CONSTRUCTORS = ['createDemDeliveryContext', 'createNativeDemDeliveryCapability', 'createDevnetDemoDeliveryCapability'];
const EVIDENCE_EFFECTS = ['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast'];
const WALLET_ADAPTER_ENTRIES = EVIDENCE_EFFECTS.map((member) => `paymentEvidenceAdapter.${member}`);
const WITHHELD_REOPEN_ENTRIES = ['withheldReopen.register', 'withheldReopen.registerListingSignedHeld', 'withheldReopen.reopen'];
// The issued seller Node wallet's own approveAhead, apart from the two qualified payment-evidence approveAhead entries.
const WALLET_APPROVE_AHEAD = 'approveAhead';
// The issued wallet's new approval of a recorded request, and its release of what that request's earlier decision left unsent.
const RECORDED_APPROVAL_ENTRIES = ['approveRecorded', 'releaseRecordedUnsent'];

/** The entries each module guards, named as the guard error's `entry`. */
export const GUARD_SITES = {
  'src/host.mjs': ['startSellerHost'],
  'src/cli/listing-publish.mjs': ['runListingPublish'],
  'src/cli/main.mjs': ['runListingPublish'],
  'src/cli/directory-hint.mjs': ['postDirectoryHint'],
  'src/cli/seller-enrollment-source.mjs': ['createSellerEnrollmentSource'],
  'src/cli/seller-composition.mjs': ['createSellerCapabilityFactory'],
  'src/cli/start.mjs': ['runStart'],
  'src/cli/testnet-admission.mjs': ['createTestnetAdmission'],
  'src/dacs/seller-agent.mjs': ['createSellerAgent'],
  'src/dacs/seller-directed-vet.mjs': ['sellerDirectedVet'],
  'src/dacs/seller-admission-transaction.mjs': ['begin', 'runningCheck', 'reserveContext', 'complete', 'compensate', 'recheckBuyer'],
  'src/dacs/seller-challenge-ledger.mjs': ['issue'],
  'src/dacs/seller-delegated-keys.mjs': ['sellerDelegatedKey.sign'],
  'src/dacs/seller-http.mjs': ['createSellerHttpHandler', 'createSellerAgentClient', ...CLIENT_METHODS],
  'src/dacs/seller-transport-auth.mjs': ['terminalSession'],
  'src/dacs/two-sided-host.mjs': ['twoSidedHost.readVetPair'],
  'src/dacs/seller-reservation-accounting.mjs': ['reserveAccounted', 'reserveCoordinated'],
  'src/dacs/seller-durable-state.mjs': ['signOnce', 'anchor'],
  'src/dacs/effect-boundary.mjs': ['effectBoundary'],
  'src/dacs/payment-evidence-wallet-journal.mjs': ['anchorEvidence', 'reconcilePaymentEvidence', 'ensureEvidence', 'guardedCreate'],
  'src/dacs/payment-evidence-pass.mjs': EVIDENCE_EFFECTS.map((member) => `paymentEvidence.${member}`),
  'src/dacs/native-payment-evidence-consumer.mjs': ['createNativePaymentEvidenceConsumer'],
  'src/dacs/dem-delivery-context-consumer.mjs': ['createDemDeliveryContext'],
  'src/dacs/native-dem-delivery-consumer.mjs': ['submitNativeDemDelivery', 'createNativeDemDeliveryCapability'],
  'src/dacs/fixture-anchors.mjs': ['signAnchorWrite'],
  'src/dacs/commit-on-signature.mjs': ['signatureCommitmentAnchor'],
  'src/devnet-demo/agreement-context.mjs': ['createDevnetDemoAgreementContextProvider', ...PROVIDER_ENTRIES, VET_RESUME_ENTRY],
  'src/devnet-demo/artifact-anchor.mjs': ['publish'],
  'src/devnet-demo/retained-resume.mjs': ['resumeRetained'],
  'src/devnet-demo/listing.mjs': ['createDevnetDemoListingPublisher', 'resumeDevnetDemoListingPublication'],
  'src/devnet-demo/native-delivery.mjs': ['createDevnetDemoDeliveryCapability', 'createDevnetDemoDeliveryCapability.submit'],
  'src/devnet-demo/seller-node-wallet.mjs': ['createSellerNodeWallet', ...WALLET_ADAPTER_ENTRIES, ...WITHHELD_REOPEN_ENTRIES, WALLET_APPROVE_AHEAD,
    ...RECORDED_APPROVAL_ENTRIES],
  'src/devnet-demo/seller-wallet-session.mjs': ['createSellerWalletSession', 'sellerWalletSession.finalize'],
  'src/devnet-demo/storage-write-recovery.mjs': ['storageWriteRpcSigner'],
  'src/seller-key.mjs': ['sellerKey.sign', 'sellerKey.readOnlyAnswerSigner'],
};

/**
 * Guarded entries the off-state probe cannot reach, each pinned off by its own test after the capability exists.
 * `complete` and `terminalSession` exist only on a capability the guarded `reserveContext` issues, or on the store's
 * internal adapter (context-admission-transaction.test.mjs, helpers/coordinator-guard-off-probe.mjs). The wallet-session
 * port's `finalize` exists only on a port built while the guard is on (seller-wallet-session.test.mjs). The three delivery
 * constructors guard only a TP-1 token, which the off-state probe cannot make (tp1-authority.test.mjs). The Vet provider's
 * entries, the kit client's methods, the seller Node wallet's `paymentEvidenceAdapter` and its `withheldReopen` members exist
 * only on a capability built while the guard is on (seller-effect-paths.test.mjs), and so do the wallet's own `approveAhead`,
 * `approveRecorded` and `releaseRecordedUnsent` (the last two pinned off by kit-operation-switch.test.mjs). The two-sided host's
 * `readVetPair` needs the host's stores (preswitch-guards.test.mjs).
 */
export const SEPARATELY_PROBED_GUARD_ENTRIES = ['sellerDirectedVet', 'twoSidedHost.readVetPair', 'complete', 'terminalSession', 'sellerWalletSession.finalize', ...TOKEN_CONSTRUCTORS, ...PROVIDER_ENTRIES, ...CLIENT_METHODS,
  ...WALLET_ADAPTER_ENTRIES, VET_RESUME_ENTRY, ...WITHHELD_REOPEN_ENTRIES, WALLET_APPROVE_AHEAD, ...RECORDED_APPROVAL_ENTRIES];

/**
 * A probe child's NODE_OPTIONS: whatever the runner passed, minus both guard fixture preloads, plus the one `guard` selects:
 * 'held' (switch off), 'admitted' (switch on) or 'shipped' (no guard fixture, so the shipped switch decides). Throws TypeError for
 * any other state.
 */
export function probeNodeOptions(guard) {
  if (!Object.hasOwn(GUARD_PRELOADS, guard)) throw new TypeError(`unknown probe guard state ${guard}`);
  const kept = (process.env.NODE_OPTIONS ?? '').split(' ').filter((option) => option !== '' && !FIXTURE_FILES.some((file) => option.includes(file)));
  return [...kept, ...GUARD_PRELOADS[guard].map((url) => `--import=${url}`)].join(' ');
}

/**
 * The node arguments and environment `runProbe` starts the child with. `clientAdmission` adds kit-guard-client-admitted.mjs,
 * which admits the client's purchase gate before any module links, unless `guard` is 'shipped': a shipped child links the
 * client's real state, whatever the caller asks for, through kit-guard-client-shipped.mjs before any fixture loads. Only
 * `clientSeam` starts a shipped child with the client admitted through its test seam instead, for a world whose setup
 * re-holds the client through that seam; its kit guard still reads as shipped.
 */
export function probeCommand(name, { guard, environment = {}, args = [], clientAdmission = false, clientSeam = false }) {
  const shippedClient = clientSeam ? CLIENT_ADMISSION_PRELOAD : CLIENT_SHIPPED_PRELOAD;
  const client = guard === 'shipped' ? [shippedClient] : clientAdmission ? [CLIENT_ADMISSION_PRELOAD] : [];
  const entry = [...client.map((url) => `--import=${url}`), probePath];
  return { args: ['--experimental-vm-modules', ...entry, name, ...args], env: { ...process.env, ...environment, NODE_OPTIONS: probeNodeOptions(guard) } };
}

/**
 * Runs the probe case `name` in a child under `guard` and returns the last line it printed, parsed. `environment` adds
 * variables, `args` follow the case name, and `clientAdmission` and `clientSeam` start a child with the client admitted
 * (see probeCommand). Fails the calling test when the child does not exit 0.
 */
export function runProbe(name, options) {
  const { args, env } = probeCommand(name, options);
  const child = spawnSync(process.execPath, args, { cwd: packageDirectory, encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, env });
  assert.equal(child.status, 0, `probe ${name} failed\n${child.stdout}\n${child.stderr}`);
  return JSON.parse(child.stdout.trim().split('\n').at(-1));
}
