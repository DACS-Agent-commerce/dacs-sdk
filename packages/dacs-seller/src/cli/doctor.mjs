// `dacs-seller doctor`: the read-only preflight. It runs its checks in a fixed order, prints one bounded line for each and says
// whether every applicable check passed. It signs nothing, takes no state lock, opens no store for writing and creates no file: the
// seller key is loaded only to derive its claim and then cleared, the node is only read, the TLS files are only parsed, the
// Listing's stage records, transport store and suspension records are only read, and `--running` only reads the public origin.
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { DACS_STANDARD_PIN } from '@kynesyslabs/dacs';
import { MODULE_NAMES, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION, capture, profileGate } from '@kynesyslabs/dacs/ingress/v1';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { TP1_APPROVED_IDENTITY_RECORD, TP1_PROFILE_ID, TP1_PROFILE_REVISION, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { DEVNET_DEMO_ARTIFACT_TYPES, createQualificationObserverSource } from '@kynesyslabs/dacs-client/node-wallet';
import { addressForClaim, claimForAddress } from '../dacs/demos-claims.mjs';
import { suspensionState } from '../dacs/operation-suspension.mjs';
import { createVerifiedDeploymentEvidenceReader, readPackagedDeploymentRecord, readQualificationObservation } from '../devnet-demo/deployment-qualification.mjs';
import { openDoctorNode, readSellerBalance } from '../devnet-demo/doctor-node.mjs';
import { SELLER_ISSUANCE_JOURNALS, SELLER_POLICY_DEFAULTS } from '../devnet-demo/operator-approval.mjs';
import { freeDiskBytes, journalRowFacts, walletJournalReport } from '../devnet-demo/wallet-journal-room.mjs';
import { killState } from '../kill-switch.mjs';
import { kitOperationAdmitted } from '../kit-operation-guard.mjs';
import { OperationError } from '../operations.mjs';
import { isPrivateDirectory } from '../private-directory.mjs';
import { SellerKeyError, loadKeyFile, parseSellerKeyRecord } from '../seller-key.mjs';
import { KIT_TP1_VET_MODE } from '../host.mjs';
import { runtimeSupported } from '../seller-runtime.mjs';
import { SELLER_KEY_FILE, SellerConfigError, assertSellerConfigComplete, readBoundSellerConfig, sellerApprovalFromConfig, sellerEnrollmentTrustPin,
  sellerClockBounds, sellerReceiptFeeCeilings, verifyPackagedProfile } from './config.mjs';
import { checkPublishedListing } from './doctor-listing-check.mjs';
import { MAX_REPORT_BYTES, MAX_REPORT_ROWS, readAdmissionCleanupReport, readOpenOrders, readSellerCapacityReport } from './doctor-reports.mjs';
import { CERT_RENEWAL_MARGIN_DAYS, RECORD_NOTICE_DAYS, certificateDaysLeft, checkResult as result } from './doctor-result.mjs';
import { PROFILE_FILE_HINT } from './config-error.mjs';
import { checkRunningSeller } from './doctor-running.mjs';
import { paymentReviewLines } from './status.mjs';

export { CERT_RENEWAL_MARGIN_DAYS };
const TLS_FILE_MAX_BYTES = 65_536;
const DEPLOYMENT_EVIDENCE_MAX_AGE_MS = 2_592_000_000;
const MAX_DETAIL_LENGTH = 128;
// How many `cause` links below a failure the pin result is looked for in.
const PIN_CAUSE_LINKS = 3;
const SYSTEM_CLOCK = Object.freeze({ now: () => Date.now() });
const NO_FOLLOW_READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FILESYSTEM_CODES = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG', 'EIO'];
// PEM headers of an encrypted private key, PKCS#8 and the legacy form; Node reports both only as a cancelled passphrase prompt.
const ENCRYPTED_KEY_MARKERS = ['ENCRYPTED PRIVATE KEY', 'Proc-Type: 4,ENCRYPTED'];
const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const NODE_CHECKS = ['node-pin', 'node-qualification', 'balance'];
const RUNNING_CHECKS = ['served-certificate', 'signed-discovery'];
const LISTING = 'listing';
const READINESS = 'readiness';
const WALLET_JOURNALS = 'wallet-journals';
// The wallet's transport journal and artifact journal, and how many whole orders must still fit for a pass without a code.
const [TRANSPORT_JOURNAL, ARTIFACT_JOURNAL] = SELLER_ISSUANCE_JOURNALS;
const ENOUGH_ORDERS = 10;
// The profile check belongs to two-sided orders. Without them doctor reports as it did before Phase 1.
const twoSided = () => KIT_TP1_VET_MODE === 'counterparty';
const checksAfter = (name) => { const order = twoSided() ? CHECK_ORDER : CHECK_ORDER.filter((entry) => entry !== 'profile'); return order.slice(order.indexOf(name) + 1); };
const CHECK_ORDER = ['config', 'profile', 'data-directory', 'seller-key', 'operation-guard', 'kill', 'runtime', ...NODE_CHECKS, 'tls', LISTING, READINESS, WALLET_JOURNALS, ...RUNNING_CHECKS];
const SUPPORTED_PROFILE_KINDS = new Set(['profile']);
const HEX64_RE = /^[0-9a-f]{64}$/;
const PROFILE_VERSION_TEXT = MODULE_NAMES.map((name) => `${name}:${PHASE1_MODULE_VERSIONS[name]}`).join(',');
const ALLOWED_CONFIG_FIELDS = new Set([
  '$', 'PROFILE.json', 'format', 'dataDirectory', 'keyPath', 'rpcUrl', 'rpcChainIdentity', 'publicOrigin', 'directoryOrigin',
  'listener', 'listener.mode', 'listener.host', 'listener.port', 'listener.certificatePath', 'listener.privateKeyPath',
  'listing', 'listing.listingId', 'listing.displayName', 'listing.title', 'listing.description', 'listing.category', 'listing.tags', 'listing.priceDem', 'listing.deadlineSecAfterCommit',
  'service', 'service.kind', 'service.text', 'service.modulePath', 'service.expectedSizeBytes',
  'sellerApproval', 'sellerApproval.mode', 'sellerApproval.maxWriteTotalOs', 'sellerApproval.maxWritesPerHour', 'sellerApproval.maxTotalOsPerHour',
  'enrollmentAttestationKey', 'receiptFeeCeilings', 'receiptFeeCeilings.payFeeCeilingOs', 'receiptFeeCeilings.anchorFeeCeilingOs',
  'clockUncertaintyMs', 'maxFutureSkewMs',
  'delegatedSessions', 'delegatedSessions.encryptionKeyPath', 'maxRecords', 'maxJobs',
  'negotiation', 'negotiation.relay',
  'networkProfile', 'networkProfile.kind', 'networkProfile.file',
  'profile', 'profile.id', 'profile.revision', 'profile.standardRevision', 'profile.documentVersions', 'profile.chainIdentity', 'profile.policyDigest', 'profile.enabled',
]);
const LOCAL_PROFILE_META = Object.freeze({
  profile_id_mismatch: Object.freeze({ cause: 'conflict', next: 'stop' }),
  profile_revision_mismatch: Object.freeze({ cause: 'conflict', next: 'stop' }),
  profile_standard_revision_mismatch: Object.freeze({ cause: 'conflict', next: 'stop', packagedNext: 'operator' }),
  profile_versions_mismatch: Object.freeze({ cause: 'conflict', next: 'stop', packagedNext: 'operator' }),
  profile_chain_mismatch: Object.freeze({ cause: 'conflict', next: 'stop' }),
  profile_policy_mismatch: Object.freeze({ cause: 'conflict', next: 'operator' }),
  profile_candidate_not_enabled: Object.freeze({ cause: 'denied', next: 'stop' }),
  profile_file_unavailable: Object.freeze({ cause: 'unavailable', next: 'operator' }),
  profile_file_invalid: Object.freeze({ cause: 'invalid', next: 'operator' }),
  seller_config_invalid: Object.freeze({ cause: 'invalid', next: 'stop' }),
});
// The closed details a seller key refusal may show, by code; any other refusal is seller_key_unavailable with no detail.
const KEY_DETAILS = Object.freeze({
  seller_key_unavailable: ['secret-file-path-invalid', 'secret-file-unavailable', 'secret-file-symlink', 'secret-file-not-regular', 'secret-empty', 'secret-too-large',
    'secret-file-permissions-unsafe', 'secret-file-owner-mismatch', 'secret-file-changed-during-open', 'secret-source-not-file'],
  seller_key_format_invalid: ['utf8', 'json', 'validate'],
  seller_key_derivation_failed: ['derive'],
});
const UNREACHABLE = 'tp1_node_unreachable', MALFORMED = 'tp1_node_malformed', OVERSIZED = 'tp1_node_oversized';
// A typed `code` or `kind` met in a pin failure or its causes, and the pin result it shows. An unlisted one is malformed.
const PIN_CODES = Object.freeze({
  identity_mismatch: 'tp1_wrong_chain', tp1_identity_refused: 'tp1_refused_chain',
  unavailable: UNREACHABLE, upstream_unavailable: UNREACHABLE, 'not-found': UNREACHABLE,
  invalid: MALFORMED, malformed_observation: MALFORMED, tp1_connection_unverified: MALFORMED,
  timeout: 'tp1_node_timeout', tp1_authority_timeout: 'tp1_node_timeout',
  response_byte_limit: OVERSIZED, authority_reply_too_large: OVERSIZED, authority_list_too_large: OVERSIZED,
  connection_changed: 'tp1_connection_changed', tp1_local_binding_changed: 'tp1_connection_changed',
});
const QUALIFICATION_CODES = ['node_build_unverified', 'node_build_drift', 'node_build_unavailable', 'node_build_timeout', 'node_build_fixture'];
const BALANCE_CODES = Object.freeze({ seller_balance_malformed: 'seller_balance_invalid', seller_balance_timeout: 'seller_balance_timeout' });

const passed = (name, code, evidence) => result(name, 'PASS', code, undefined, evidence);
const failed = (name, code, detail, evidence) => result(name, 'FAIL', code, detail, evidence);
const notRun = (name, because) => result(name, 'NOT-RUN', because);
const notYet = (name, reason) => result(name, 'NOT-APPLICABLE-YET', reason);

// Check 1: seller.json, read with its byte bound, parsed, bound to this directory and complete. Returns { result, config, mismatch, profileRefusal }.
async function checkConfig(dataDirectory) {
  let bound;
  try {
    bound = await readBoundSellerConfig(dataDirectory);
    if (twoSided()) sellerClockBounds(bound);
    assertStartFieldsSet(bound);
  } catch (error) {
    const isProfileError = error instanceof SellerConfigError && (
      error.code.startsWith('profile_')
      || error.code.startsWith('PROFILE-')
      || (error.code === 'seller_config_invalid' && (error.field === 'profile' || error.field.startsWith('profile.')))
    );
    const profileRefusal = isProfileError ? { code: error.code, field: error.field } : null;
    return { result: configFailure(error), config: null, mismatch: error?.code === 'seller_config_directory_mismatch', profileRefusal };
  }
  // A null approval setting is the seller policy defaults, as in `start` and `listing publish`.
  const config = Object.freeze({ ...bound, sellerApproval: sellerApprovalFromConfig(bound) });
  return { result: passed('config'), config, mismatch: false, profileRefusal: null };
}

// The first MAX_DETAIL_LENGTH characters of `value`, each one outside visible ASCII shown as `?`, so it cannot add a line to the report.
const visibleText = (value) => value.slice(0, MAX_DETAIL_LENGTH).replace(/[^\x21-\x7e]/g, '?');

// The fields `start` and `listing publish` need set: every operator field, the enrollment attestation key and both receipt fee
// ceilings. Every unset field is named in one seller_config_incomplete refusal.
function assertStartFieldsSet(config) {
  const unset = [];
  for (const check of [assertSellerConfigComplete, sellerEnrollmentTrustPin, sellerReceiptFeeCeilings]) {
    try { check(config); } catch (error) {
      if (!(error instanceof SellerConfigError) || error.code !== 'seller_config_incomplete') throw error;
      unset.push(error.field);
    }
  }
  if (unset.length > 0) throw new SellerConfigError('seller_config_incomplete', unset.join(','));
}

function safeConfigField(code, rawField) {
  if (typeof rawField !== 'string' || rawField.length === 0) return '$';
  if (ALLOWED_CONFIG_FIELDS.has(rawField)) return rawField;
  if (code === 'seller_config_incomplete') {
    const parts = rawField.split(',');
    if (parts.every((part) => ALLOWED_CONFIG_FIELDS.has(part))) {
      const kept = [];
      let length = 0;
      for (const part of parts) {
        const added = (kept.length === 0 ? 0 : 1) + part.length;
        if (length + added > MAX_DETAIL_LENGTH) break;
        kept.push(part);
        length += added;
      }
      if (kept.length > 0) return kept.join(',');
    }
  }
  return '$';
}

// With two-sided orders a config refusal reports only closed allowlisted field names. Otherwise its field can name a key
// seller.json supplied, so it is shown only as visible text.
function configFailure(error) {
  if (error instanceof SellerConfigError) return failed('config', error.code, twoSided() ? safeConfigField(error.code, error.field) : visibleText(error.field));
  return failed('config', 'seller_config_unavailable', FILESYSTEM_CODES.includes(error?.cause?.code) ? error.cause.code : 'filesystem-error');
}

function profileEvidence(state, enabled, extra) {
  return { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, standard: DACS_STANDARD_PIN, versions: PROFILE_VERSION_TEXT, state, enabled, ...extra };
}

function refuseProfile(code, detail, cause, next) {
  return failed('profile', code, detail, profileEvidence('refused', false, {
    cause, effect: 'none', next, ...(detail === 'PROFILE.json' ? { hint: PROFILE_FILE_HINT } : {}),
  }));
}

// Check 2 (index 1): packaged PROFILE.json, local profile block, local policy digests, peer profile, and kind before any key/store/lock/network access.
async function checkProfile({ configured, enable, testDependencies }) {
  if (testDependencies.profileKind !== undefined && (typeof testDependencies.profileKind !== 'string' || !SUPPORTED_PROFILE_KINDS.has(testDependencies.profileKind))) {
    return result('profile', 'UNSUPPORTED', 'unsupported-kind', undefined, profileEvidence('refused', false, { cause: 'unsupported', effect: 'none', next: 'stop' }));
  }
  if (configured.profileRefusal !== null) {
    const { code, field } = configured.profileRefusal;
    const safeField = safeConfigField(code, field);
    const meta = Object.hasOwn(LOCAL_PROFILE_META, code) ? LOCAL_PROFILE_META[code] : { cause: 'invalid', next: 'stop' };
    const next = safeField === 'PROFILE.json' && meta.packagedNext ? meta.packagedNext : meta.next;
    return refuseProfile(code, safeField, meta.cause, next);
  }
  const packagedRefusal = await verifyPackagedProfile(testDependencies.profilePath);
  if (packagedRefusal !== null) return refuseProfile(packagedRefusal.code, packagedRefusal.field, packagedRefusal.cause, packagedRefusal.next);
  let expectedPolicyDigest;
  if (testDependencies.localPolicyDigests !== undefined) {
    const digestsList = testDependencies.localPolicyDigests;
    if (!Array.isArray(digestsList) || !digestsList.every((digest) => typeof digest === 'string' && HEX64_RE.test(digest))) {
      return refuseProfile('profile_policy_invalid', undefined, 'invalid', 'operator');
    }
    const digests = new Set(digestsList);
    if (digests.size > 1) return refuseProfile('profile_policy_mismatch', undefined, 'conflict', 'operator');
    if (digests.size === 1) expectedPolicyDigest = digestsList[0];
    const configDigest = configured.config?.profile?.policyDigest;
    if (configDigest !== undefined && expectedPolicyDigest !== undefined && configDigest !== expectedPolicyDigest) {
      return refuseProfile('profile_policy_mismatch', 'profile.policyDigest', 'conflict', 'operator');
    }
  }
  if (testDependencies.peerProfile !== undefined) {
    const captured = capture(testDependencies.peerProfile);
    if (!captured.ok) return refuseProfile(captured.error.code, undefined, captured.error.cause, captured.error.next);
    const expected = {
      id: TP1_PROFILE_ID, revision: PHASE1_PROFILE_REVISION, base: DACS_STANDARD_PIN,
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
      modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1',
    };
    const peerRes = profileGate.checkPeer(captured.value, expected);
    if (!peerRes.ok) return refuseProfile(peerRes.error.code, undefined, peerRes.error.cause, peerRes.error.next);
  }
  if (enable === true) return refuseProfile('PROFILE-CANDIDATE-NOT-ENABLED', undefined, 'denied', 'stop');
  return passed('profile', 'profile_candidate', profileEvidence('candidate', false));
}

// Check 3: the key file through the custody loader and the record parser, then the claim it derives. Every owned copy of the
// secret is cleared whatever happens; only the claim is kept. Returns { result, sellerClaim } (sellerClaim null on failure).
async function checkSellerKey(dataDirectory, identity) {
  if (typeof identity?.validateMnemonic !== 'function' || typeof identity?.deriveWalletIdentity !== 'function') {
    return { result: failed('seller-key', 'seller_identity_unavailable'), sellerClaim: null };
  }
  let loader, recordBytes, derived;
  try {
    loader = await loadKeyFile(join(dataDirectory, SELLER_KEY_FILE));
    recordBytes = loader.bytes();
    const { mnemonic } = parseSellerKeyRecord(recordBytes, identity.validateMnemonic);
    try { derived = await identity.deriveWalletIdentity(mnemonic); } catch { derived = null; }
    const sellerClaim = derivedClaim(derived);
    if (sellerClaim === null) throw new SellerKeyError('seller_key_derivation_failed', 'derive');
    return { result: passed('seller-key'), sellerClaim };
  } catch (error) {
    return { result: keyFailure(error), sellerClaim: null };
  } finally {
    recordBytes?.fill(0);
    loader?.destroy();
    if (derived?.privateKey instanceof Uint8Array) derived.privateKey.fill(0);
  }
}

// The derived claim when it is canonical and names the derived address; otherwise null.
function derivedClaim(derived) {
  try {
    return claimForAddress(addressForClaim(derived.claim)) === derived.claim && claimForAddress(derived.address) === derived.claim ? derived.claim : null;
  } catch { return null; }
}

/** The seller-key check result for a failure: its own code and closed detail, else `seller_key_unavailable` or no detail. */
export function keyFailure(error) {
  const details = error instanceof SellerKeyError && Object.hasOwn(KEY_DETAILS, error.code) ? KEY_DETAILS[error.code] : null;
  if (details === null) return failed('seller-key', 'seller_key_unavailable');
  return failed('seller-key', error.code, details.includes(error.details) ? error.details : undefined);
}

// Check 5: KILL as the kit's stop check reads it; any present state, an unreadable one included, fails.
function checkKill(dataDirectory) {
  const state = killState(dataDirectory);
  return state.present ? failed('kill', 'kill_present', state.cause) : passed('kill');
}

// Check 6: whether `start` and `listing publish` can run on this Node, from the one runtime predicate.
function checkRuntime() {
  const supported = runtimeSupported(process.version);
  const evidence = { start: supported, listingPublish: supported };
  return supported ? passed('runtime', undefined, evidence) : failed('runtime', 'runtime_unsupported', undefined, evidence);
}

// Check 7: the node is observed on its own connection, then bound to the approved TP-1 record with the production authority
// reader. Returns { result, binding } (binding null on failure).
async function checkPin(node) {
  try {
    await node.observer.observe();
    const binding = await bindTp1Profile({ record: networkIdentityRecord(), local: node.owner.currentLocal(), readAuthority: node.readAuthority });
    return { result: passed('node-pin', 'tp1_pin_ok'), binding };
  } catch (error) {
    return { result: failed('node-pin', pinFailureCode(error)), binding: null };
  }
}

// The pin result of a failure: the first specific result found in it or its first PIN_CAUSE_LINKS causes, else unreachable when an
// `unavailable` was found, else malformed. Only typed `code` and `kind` values are read, never a message.
function pinFailureCode(error) {
  const found = [];
  const seen = new Set();
  for (let link = error, depth = 0; link instanceof Error && !seen.has(link) && depth <= PIN_CAUSE_LINKS; link = link.cause, depth += 1) {
    seen.add(link);
    const code = [link.code, link.kind].find((value) => typeof value === 'string' && Object.hasOwn(PIN_CODES, value));
    if (code !== undefined) found.push(PIN_CODES[code]);
  }
  return found.find((code) => code !== UNREACHABLE) ?? found[0] ?? MALFORMED;
}

// Check 8: the packaged signed deployment record, verified, against the build the node serves on the pinned connection. A pass with
// at most RECORD_NOTICE_DAYS left of the record says how many.
async function checkQualification(node, binding) {
  let recordBytes;
  try {
    recordBytes = await readPackagedDeploymentRecord();
    const readDeploymentEvidence = createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: DEPLOYMENT_EVIDENCE_MAX_AGE_MS, clock: SYSTEM_CLOCK });
    const { observer, source, currentLocal } = await createQualificationObserverSource({ owner: node.owner, binding, clock: SYSTEM_CLOCK });
    const observation = await readQualificationObservation({ binding, currentLocal, observer, readDeploymentEvidence, source, clock: SYSTEM_CLOCK });
    if (observation.authorityClass !== 'live') return failed('node-qualification', 'node_build_fixture');
    const { observedAt, maxAgeMs } = observation.evidence, daysLeft = certificateDaysLeft(observedAt + maxAgeMs, observation.observedAt);
    return daysLeft <= RECORD_NOTICE_DAYS ? passed('node-qualification', 'deployment_record_near_expiry', { daysLeft }) : passed('node-qualification');
  } catch (error) {
    const reason = error instanceof OperationError && error.code === 'deployment_unqualified' && QUALIFICATION_CODES.includes(error.details) ? error.details : 'node_build_unavailable';
    return failed('node-qualification', reason);
  } finally {
    recordBytes?.fill(0);
  }
}

// Check 9: the seller address's exact balance on the pinned connection, against the per-write ceiling in force.
async function checkBalance(node, config, sellerClaim) {
  const address = addressForClaim(sellerClaim);
  let answer;
  try { answer = await readSellerBalance({ owner: node.owner, address }); } catch (error) {
    return failed('balance', BALANCE_CODES[error?.code] ?? 'seller_balance_unavailable');
  }
  if (answer?.address !== address || typeof answer.balanceOs !== 'string' || !CANONICAL_DECIMAL.test(answer.balanceOs)) return failed('balance', 'seller_balance_invalid');
  return BigInt(answer.balanceOs) >= perWriteCeilingOs(config.sellerApproval) ? passed('balance') : failed('balance', 'seller_balance_insufficient');
}

// The largest single write the seller may approve: the policy's own ceiling when lower than the default, else the default.
function perWriteCeilingOs(sellerApproval) {
  const ceiling = BigInt(SELLER_POLICY_DEFAULTS.maxWriteTotalOs);
  if (sellerApproval.mode !== 'policy') return ceiling;
  const policy = BigInt(sellerApproval.maxWriteTotalOs);
  return policy < ceiling ? policy : ceiling;
}

// One TLS file, opened without following a link: a regular file of at most TLS_FILE_MAX_BYTES. Resolves { bytes } (the caller
// zeroes them) or { problem } as `missing`, `unreadable` or `too_large`.
async function readTlsFile(path) {
  let handle;
  try {
    handle = await open(path, NO_FOLLOW_READ);
    if (!(await handle.stat()).isFile()) return { problem: 'unreadable' };
    const buffer = Buffer.alloc(TLS_FILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead <= TLS_FILE_MAX_BYTES) return { bytes: buffer.subarray(0, bytesRead) };
    buffer.fill(0);
    return { problem: 'too_large' };
  } catch (error) {
    return { problem: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  } finally {
    await handle?.close();
  }
}

// Check 10: in tls mode, the configured certificate and private key are read, parsed and matched without signing, and the
// certificate must cover the public origin's host and be valid now with more than CERT_RENEWAL_MARGIN_DAYS left.
async function checkLocalTls(config, nowMs) {
  if (config.listener.mode !== 'tls') return notYet('tls', 'served certificate checked by doctor --running');
  const [certificate, key] = await Promise.all([readTlsFile(config.listener.certificatePath), readTlsFile(config.listener.privateKeyPath)]);
  try {
    if (certificate.problem) return failed('tls', `tls_certificate_${certificate.problem}`);
    if (key.problem) return failed('tls', `tls_key_${key.problem}`);
    return verifyTlsPair(certificate.bytes, key.bytes, new URL(config.publicOrigin).hostname, nowMs);
  } finally {
    certificate.bytes?.fill(0);
    key.bytes?.fill(0);
  }
}

function verifyTlsPair(certificateBytes, keyBytes, host, nowMs) {
  let certificate, key;
  try { certificate = new X509Certificate(certificateBytes); } catch { return failed('tls', 'tls_certificate_malformed'); }
  if (ENCRYPTED_KEY_MARKERS.some((marker) => keyBytes.includes(marker))) return failed('tls', 'tls_key_encrypted');
  try { key = createPrivateKey(keyBytes); } catch { return failed('tls', 'tls_key_malformed'); }
  let matches;
  try { matches = certificate.checkPrivateKey(key); } catch { matches = false; }
  if (!matches) return failed('tls', 'tls_key_mismatch');
  const validTo = Date.parse(certificate.validTo);
  if (nowMs < Date.parse(certificate.validFrom)) return failed('tls', 'tls_certificate_not_yet_valid');
  if (!(nowMs <= validTo)) return failed('tls', 'tls_certificate_expired');
  if (certificate.checkHost(host) === undefined) return failed('tls', 'tls_certificate_wrong_host');
  const evidence = { daysLeft: certificateDaysLeft(validTo, nowMs) };
  return evidence.daysLeft <= CERT_RENEWAL_MARGIN_DAYS ? failed('tls', 'tls_certificate_near_expiry', undefined, evidence) : passed('tls', undefined, evidence);
}

// Checks 7–10 for a complete config and a derived claim, then `later({ binding, local })`, the checks that need the pinned
// connection, all on one node connection that is closed before this resolves. A failed pin stops every later node read and gives
// `later` a null binding and local. Returns the results in order.
async function nodeChecks(config, sellerClaim, later) {
  const pinFailed = async (pin) => [pin, ...NODE_CHECKS.slice(1).map((name) => notRun(name, 'pin_failed')), await checkLocalTls(config, Date.now()),
    ...(await later({ binding: null, local: null }))];
  let node;
  try { node = openDoctorNode({ rpcUrl: config.rpcUrl, sellerClaim, fetchImpl: globalThis.fetch }); } catch {
    return pinFailed(failed('node-pin', 'rpc_url_not_canonical_root'));
  }
  try {
    const pin = await checkPin(node);
    if (pin.binding === null) return await pinFailed(pin.result);
    const local = node.owner.currentLocal();
    const qualification = await checkQualification(node, pin.binding);
    const balance = await checkBalance(node, config, sellerClaim);
    return [pin.result, qualification, balance, await checkLocalTls(config, Date.now()), ...(await later({ binding: pin.binding, local }))];
  } finally {
    node.close();
  }
}

// Checks 11 to 13, then the running checks (not yet applicable unless `running`), for `reached`, the pinned `{ binding, local }`
// (both null without a pin, when check 11 is NOT-RUN for `listingNotRun`). Only a passing check 11's Listing reaches the running
// checks. Records `reached` and the readiness rows in `context`; returns the results in order.
async function laterChecks(context, { dataDirectory, privateDirectory, running, dependencies }, reached, listingNotRun) {
  Object.assign(context, reached);
  const { config, sellerClaim } = context;
  const listing = reached.binding === null ? { result: notRun(LISTING, listingNotRun), authenticatedListing: null }
    : await checkPublishedListing({ dataDirectory, config, sellerClaim, fetchImpl: dependencies.listingFetchImpl ?? globalThis.fetch });
  const readiness = privateDirectory ? await checkReadiness(dataDirectory, config) : { result: notRun(READINESS, 'data_directory_unsafe'), causes: context.localReadinessCauses };
  context.localReadinessCauses = readiness.causes;
  const walletJournals = privateDirectory ? await checkWalletJournals(dataDirectory) : notRun(WALLET_JOURNALS, 'data_directory_unsafe');
  const runningResults = running
    ? await checkRunningSeller({ config, listing: listing.authenticatedListing, ...reached, now: Date.now(), localReadinessCauses: readiness.causes },
      { discoveryDependencies: dependencies.discoveryDependencies, tlsDependencies: dependencies.tlsDependencies })
    : RUNNING_CHECKS.map((name) => notYet(name, 'running_check'));
  return [listing.result, readiness.result, walletJournals, ...runningResults];
}

// One suspension item as check 12 shows it: no stored cause, and each string only as visible text.
const suspensionItem = ({ operationId, state, acknowledged, problem }) => Object.freeze({ kind: 'suspension',
  operationId: typeof operationId === 'string' ? visibleText(operationId) : 'none', state: visibleText(String(state)), acknowledged: acknowledged === true,
  problem: problem === null ? 'none' : visibleText(String(problem)) });

// The suspension items check 12 reads: a resume read back whole is clean and not shown. Past MAX_REPORT_ROWS shown items, MAX_REPORT_BYTES
// or the producer's entry limit is `limit`; a problem, an unacknowledged resume or an unknown state is `unavailable`.
function projectSuspensions(items) {
  if (!Array.isArray(items)) return { limit: false, unavailable: true, suspended: [], shown: [] };
  const shown = items.filter((item) => !(item.state === 'resumed' && item.acknowledged === true && item.problem === null));
  const limit = shown.length > MAX_REPORT_ROWS || shown.some((item) => item.problem === 'entry-limit') || Buffer.byteLength(JSON.stringify(shown)) > MAX_REPORT_BYTES;
  const suspended = shown.filter((item) => item.state === 'suspended' && item.problem === null);
  return { limit, unavailable: suspended.length < shown.length, suspended: suspended.map(suspensionItem), shown: limit ? [] : shown.map(suspensionItem) };
}

// The rows a report in status `ok` shows beside the verdict; a report in any other status shows none.
function reportItems(cleanup, capacity) {
  const items = cleanup.status === 'ok' ? cleanup.causes.map((row) => ({ kind: 'cleanup', ...row })) : [];
  if (capacity.status !== 'ok') return items;
  const { reconciliation } = capacity;
  if (reconciliation.state === 'mismatch') items.push({ kind: 'reconciliation', code: reconciliation.cause.code, status: reconciliation.cause.status ?? 'none' });
  return [...items, ...capacity.exhausted.map((row) => ({ kind: 'exhausted', ...row })), ...capacity.allocations.map((row) => ({ kind: 'allocation', ...row }))];
}

// Check 12's verdict as [status, code, detail]: the first matching hold wins, so a report that could not be read whole is never a pass.
function readinessVerdict(cleanup, capacity, suspensions) {
  const reports = [cleanup, capacity], statuses = new Set(reports.map(({ status }) => status));
  if (statuses.has('report-limit') || suspensions.limit) return ['FAIL', 'report_limit_exceeded'];
  const dirty = reports.find(({ status }) => status === 'dirty');
  if (dirty !== undefined) return ['FAIL', 'readiness_report_dirty', dirty.reason];
  if ([...statuses].some((status) => status !== 'ok' && status !== 'missing')) return ['FAIL', 'readiness_report_unavailable'];
  if (statuses.size > 1) return ['FAIL', 'readiness_report_dirty', 'store_changed_during_read'];
  if (suspensions.unavailable) return ['FAIL', 'suspension_unavailable'];
  if (suspensions.suspended.length > 0) return ['FAIL', 'operation_suspended', suspensions.suspended[0].operationId];
  if (cleanup.status === 'missing') return ['NOT-APPLICABLE-YET', 'store_not_initialized'];
  if (cleanup.cleanupPending) return ['FAIL', 'kit_admission_cleanup_pending', cleanup.causes[0].code];
  if (capacity.reconciliation.state === 'mismatch') return ['FAIL', 'kit_journal_accounting_mismatch', capacity.reconciliation.cause.code];
  if (capacity.accountingMismatch) return ['FAIL', 'capacity_accounting_mismatch'];
  return capacity.exhausted.length > 0 ? ['FAIL', 'peer_store_capacity'] : ['PASS'];
}

// Check 12: the transport store's cleanup and capacity reports and the suspension records, all read only. Returns { result, causes }:
// `causes` the frozen rows shown under the result, which are also its `item` evidence.
async function checkReadiness(dataDirectory, config) {
  const cleanup = readAdmissionCleanupReport(dataDirectory);
  const capacity = readSellerCapacityReport(dataDirectory, { maxRecords: config.maxRecords });
  const suspensions = projectSuspensions(await suspensionState(dataDirectory).catch(() => null));
  const causes = Object.freeze([...reportItems(cleanup, capacity).map((item) => Object.freeze(item)), ...suspensions.shown]);
  const [status, code, detail] = readinessVerdict(cleanup, capacity, suspensions);
  const evidence = { ...(capacity.status === 'ok' ? { used: capacity.used, allotted: capacity.allotted } : {}),
    ...(capacity.reason === 'store_start_incomplete' ? { hint: 'run-start' } : {}), ...(causes.length > 0 ? { item: causes } : {}) };
  return { result: result(READINESS, status, code, detail, Object.keys(evidence).length > 0 ? evidence : undefined), causes };
}

// Check 13: what the two wallet journals hold and keep for the open orders, read only. It fails when no whole new order fits, or when a
// journal or the open orders cannot be read; a low count passes with its own code. Each store is one `item` line under the result.
async function checkWalletJournals(dataDirectory) {
  // The journal reader needs the Node version `start` needs.
  if (!runtimeSupported(process.version)) return notRun(WALLET_JOURNALS, 'runtime_unsupported');
  const paths = [TRANSPORT_JOURNAL, ARTIFACT_JOURNAL].map((name) => join(dataDirectory, name));
  if (!paths.some((path) => existsSync(path))) return notYet(WALLET_JOURNALS, 'journals_not_initialized');
  const open = readOpenOrders(dataDirectory);
  if (open.status !== 'ok') return failed(WALLET_JOURNALS, 'open_orders_unavailable', open.reason ?? undefined);
  let report;
  try {
    const { readDurableWalletJournalUsage } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
    const [transport, artifacts] = paths.map((path) => readDurableWalletJournalUsage({ path, describe: journalRowFacts }));
    report = walletJournalReport({ transport, artifacts, openOrders: open.orders, artifactKinds: DEVNET_DEMO_ARTIFACT_TYPES, freeDisk: freeDiskBytes(dataDirectory) });
  } catch (error) {
    return failed(WALLET_JOURNALS, 'wallet_journals_unreadable', visibleText(String(error?.code ?? 'unknown')));
  }
  const { ordersFit, short, freeDisk, stores } = report, evidence = { ordersFit, short, freeDisk, item: stores };
  if (ordersFit === 0) return failed(WALLET_JOURNALS, 'not_accepting_new_orders', undefined, evidence);
  return passed(WALLET_JOURNALS, ordersFit < ENOUGH_ORDERS ? 'few_new_orders_fit' : undefined, evidence);
}

/**
 * Writes one line per check to `stdout`, `<name>: <STATUS>[ <code>][{<detail>}][ <key>=<value>…]`, each entry of an array in its
 * evidence on a line of its own below it, `  <key>:[ <field>=<value>…]`, then `doctor: passed` or `doctor: failed`, in one write.
 * Returns true when every check is PASS or NOT-APPLICABLE-YET; FAIL, NOT-RUN and any other status make it false. Only the checks'
 * fixed codes and bounded values are written.
 */
export function renderDoctorReport(checks, stdout, payments = []) {
  const allPassed = checks.every(({ status }) => status === 'PASS' || status === 'NOT-APPLICABLE-YET');
  const pairs = (entries) => entries.map(([key, value]) => ` ${key}=${value}`).join('');
  const line = ({ name, status, code, detail, evidence }) => {
    const entries = Object.entries(evidence ?? {}), lists = entries.filter(([, value]) => Array.isArray(value));
    return `${name}: ${[status, code].filter(Boolean).join(' ')}${detail === undefined ? '' : `{${detail}}`}${pairs(entries.filter(([, value]) => !Array.isArray(value)))}\n`
      + lists.flatMap(([key, items]) => items.map((item) => `  ${key}:${pairs(Object.entries(item))}\n`)).join('');
  };
  const review = payments.length && payments[1] !== '  none' ? payments.join('\n') + '\n' : '';
  stdout.write(`${checks.map(line).join('')}${review}doctor: ${allPassed ? 'passed' : 'failed'}\n`);
  return allPassed;
}

/** The command's exit code for renderDoctorReport's answer: 0 exactly when `passed` is true, otherwise 1. */
export function doctorExitCode(passed) {
  return passed === true ? 0 : 1;
}

/**
 * Runs the preflight checks for `dataDirectory` in order (config, data directory, seller key, operation guard, KILL, runtime,
 * node pin, node qualification, balance, local TLS, the published Listing, readiness, the wallet journals, then the served
 * certificate and signed discovery, which only a running seller answers and which run only when `running` is true), renders them
 * once to `stdout` and resolves `{ passed, context }`. `context` is `{ config, sellerClaim, binding, local, checks, localReadinessCauses }`: the parsed
 * config, the derived seller claim, the TP-1 binding and the connection it was made on (null unless the pin passed; the
 * connection is closed by then), the frozen results and the frozen rows the readiness check shows. `identity` is the wallet
 * identity seam. A failed check never throws. `testDependencies`, `{ listingFetchImpl, discoveryDependencies, tlsDependencies }`,
 * replaces the Listing check's fetch and the running checks' public fetch and TLS pairs; the command never passes it.
 */
export async function runDoctor({ dataDirectory, stdout, identity, running = false, enable = false }, testDependencies = {}) {
  const configured = await checkConfig(dataDirectory);
  const context = { config: configured.config, sellerClaim: null, binding: null, local: null, checks: [configured.result], localReadinessCauses: Object.freeze([]) };
  if (configured.mismatch) {
    context.checks.push(...checksAfter('config').map((name) => notRun(name, 'config_directory_mismatch')));
  } else {
    const profile = twoSided() ? await checkProfile({ configured, enable, testDependencies }) : null;
    if (profile !== null) context.checks.push(profile);
    if (profile !== null && profile.status !== 'PASS') {
      context.checks.push(...checksAfter('profile').map((name) => notRun(name, 'profile_refused')));
    } else {
      const key = await checkSellerKey(dataDirectory, identity);
      const privateDirectory = isPrivateDirectory(dataDirectory);
      context.sellerClaim = key.sellerClaim;
      context.checks.push(privateDirectory ? passed('data-directory') : failed('data-directory', 'data_directory_unsafe'), key.result,
        kitOperationAdmitted() ? passed('operation-guard') : failed('operation-guard', 'kit_operation_guard_off'), checkKill(dataDirectory), checkRuntime());
      const options = { dataDirectory, privateDirectory, running, dependencies: testDependencies };
      if (context.config === null) {
        context.checks.push(...[...NODE_CHECKS, 'tls', LISTING, READINESS, WALLET_JOURNALS].map((name) => notRun(name, 'config_unavailable')),
          ...RUNNING_CHECKS.map((name) => (running ? notRun(name, 'config_unavailable') : notYet(name, 'running_check'))));
      } else if (key.sellerClaim === null) {
        context.checks.push(...NODE_CHECKS.map((name) => notRun(name, 'seller_key_unavailable')), await checkLocalTls(context.config, Date.now()),
          ...(await laterChecks(context, options, { binding: null, local: null }, 'seller_key_unavailable')));
      } else {
        context.checks.push(...(await nodeChecks(context.config, key.sellerClaim, (reached) => laterChecks(context, options, reached, 'pin_failed'))));
      }
    }
  }
  Object.freeze(context.checks);
  const payments = context.config && isPrivateDirectory(dataDirectory) ? await paymentReviewLines(dataDirectory, Date.now()) : [];
  return { passed: renderDoctorReport(context.checks, stdout, payments), context: Object.freeze(context) };
}
