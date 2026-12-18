import { types as nodeTypes } from 'node:util';
import { isCanonicalJobId } from '@kynesyslabs/dacs';
import { SUSPENSION_BOUNDARIES, SUSPENSION_CAUSES } from './dacs/operation-suspension.mjs';
import { approvalIdOfName } from './cli/approval-files.mjs';
import { REPORT_DIRECTORY_MAX_ENTRIES } from './cli/report-limits.mjs';

const DIAGNOSTIC_CODES = new Set([
  'seller_diagnostic_unknown', 'upstream_unavailable', 'substrate_error', 'runtime_unsupported', 'commitment_failed',
  'seller_key_unavailable', 'seller_key_location_invalid', 'seller_key_format_invalid',
  'seller_key_derivation_failed', 'seller_key_claim_mismatch', 'seller_key_role_refused', 'seller_key_closed',
  // The delegated sessions key (cli/session-key.mjs): absent, refused by the loader, malformed, or outside the data directory.
  'seller_session_key_missing', 'seller_session_key_unavailable', 'seller_session_key_format_invalid', 'seller_session_key_location_invalid',
  'party_vet_writer_failed', 'party_vet_store_failed',
  'seller_policy_ledger_unreadable', 'seller_policy_sign_authorization_failed',
  'conflict', 'binding-changed', 'indeterminate', 'invalid', 'buyer_access_closed',
  'not-pending', 'not-authorized', 'journal-capacity', 'journal-busy',
  'seller_vet_receipt_invalid', 'seller_presentation_indeterminate',
  'data_directory_unsafe', 'data_directory_parent_missing', 'seller_identity_unavailable',
  // The refusals of the effect pass a Vet signature runs in, which a failed Vet step keeps.
  'kit_operation_guard_off', 'seller_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout', 'tp1_participant_refused', 'tp1_authority_timeout',
  'tp1_local_binding_changed', 'tp1_fence_timeout', 'context_admission_closed', 'effect_pass_invalid', 'eb_sign_timeout',
  // A change in what the KILL check observed (kill-switch.mjs).
  'seller_stop_observed',
  // An observed stop whose operation suspension could not be recorded, and an acknowledged resume whose clear was lost (dacs/effect-boundary.mjs).
  'seller_suspension_unrecorded', 'seller_suspension_resume_lost',
  // The Listing publication command and its records (cli/listing-publish.mjs), and the effect history it reads.
  'seller_state_locked', 'listing_publication_unconfirmed', 'listing_already_published', 'listing_records_disagree', 'listing_stage_conflict',
  'listing_durability_failed', 'listing_publication_unresolved', 'eb_history_unavailable', 'eb_persist_failed',
  'listing_publication_held', 'listing_terms_differ_from_attempt', 'listing_pin_capacity', 'listing_evidence_unavailable', 'listing_evidence_invalid',
  'deployment_unqualified',
  // A start's capability factory (cli/seller-composition.mjs): a capability it could not build, named in `capability`, and the
  // published Listing it could not confirm.
  'seller_capability_unavailable', 'seller_listing_unpublished', 'seller_listing_signature_invalid', 'listing_expected_size_mismatch',
  // The operator's approval files and abort requests (cli/approval-channel.mjs), and a write whose approval no longer holds.
  'approval_not_open', 'approval_ambiguous', 'approval_already_decided', 'approval_host_not_running', 'approval_abort_already_requested',
  'approval_ask_cleanup_failed', 'operator_abort_pending', 'report_limit_exceeded', 'approval_request_changed', 'approval_ask_expired',
  // The terminal's ask source closed: its input ended, failed or closed (devnet-demo/terminal-approval-prompt.mjs).
  'approval_terminal_closed',
  // A start stopped during startup, a startup or stop that did not settle in time (cli/start.mjs).
  'host_start_aborted', 'host_start_unsettled', 'drain_deadline_exceeded',
  // The revocation proof verifier's verdict on a node's storage proof of an authenticated marker (node-chain-readers.mjs).
  'revocation_proof_present', 'revocation_proof_unproven',
  // A backup's refused output, a failure before its manifest was published, and one after (cli/backup.mjs).
  'backup_output_invalid', 'backup_failed', 'backup_durability_uncertain',
  // Why a TLS connection to a public origin was refused, timed out or cancelled (cli/public-tls.mjs).
  'public-tls-origin-invalid', 'public-tls-dns-unavailable', 'public-tls-dns-empty', 'public-tls-dns-oversized', 'public-tls-address-unsafe',
  'public-tls-dns-timeout', 'public-tls-handshake-timeout', 'public-tls-timeout', 'public-tls-cancelled',
  // Why doctor's Listing check and its running checks failed (cli/doctor-listing-check.mjs, cli/doctor-running.mjs).
  'listing_publication_incomplete', 'listing_terms_differ', 'listing_records_unavailable', 'certificate_unavailable', 'certificate_wrong_host',
  'certificate_near_expiry', 'certificate_connection_failed', 'discovery_timeout', 'discovery_body_too_large', 'discovery_body_unreadable',
  'discovery_http_refused', 'discovery_unreachable', 'seller_not_ready',
]);
const CONTEXT_VALUES = Object.freeze({
  role: ['buyer', 'seller'],
  detail: ['owner-permissions', 'not-private', 'not-canonical',
    'listing-invalid', 'read-failed', 'absent', 'not-final', 'mismatch', 'reference-differs', 'history-unavailable',
    // Why a Listing publication is held, unresolved or stopped, and which node build check refused the deployment evidence.
    'confirmation-unknown', 'confirmation-not-usable', 'broadcast-not-accepted', 'listing-command-stopped', 'not-authorized', 'outcome_unknown',
    'native_confirmation_required', 'seller_stopped', 'write-fee-cap', 'confirm_not_acknowledged', 'node_build_unverified', 'node_build_drift',
    'node_build_unavailable', 'node_build_timeout', 'node_build_fixture',
    // A Listing rerun held before any send because the kit kept a signature back that it may not reuse.
    'retained-signature'],
  nodeCall: ['getNetworkInfo', 'getNetworkParameters', 'getAddressNonce'],
  operation: ['release', 'deletion'],
  category: ['transient', 'permanent', 'counterparty', 'substrate'],
  writerCause: ['conflict', 'binding-changed', 'denied', 'rejected', 'indeterminate', 'invalid', 'closed', 'not-pending', 'capacity', 'busy', 'failed'],
  stopCause: ['kill-present', 'kill-unreadable', 'data-directory-not-directory', 'data-directory-unreadable', ...SUSPENSION_CAUSES],
  boundary: SUSPENSION_BOUNDARIES,
  fsCode: ['EACCES', 'EPERM', 'EIO', 'ELOOP', 'ENAMETOOLONG', 'ENOTDIR', 'ENOENT', 'other'],
  proofCause: ['input_invalid', 'trust_pin_invalid', 'chain_mismatch', 'proof_malformed', 'checkpoint_mismatch', 'finality_unproven', 'head_mismatch',
    'proof_invalid', 'marker_address_determinism_unresolved', 'marker_mismatch'],
  capability: ['listener', 'buyerAccess', 'approval', 'deliverableProducer', 'enrollmentSource', 'walletSession', 'railAuthority', 'agreementAnchor',
    'nativeDemDelivery', 'demDeliveryContext', 'sessionAdmission', 'readCommitmentReceipt'],
  // The step a backup failed at, its bounded cause, and why its output was refused.
  step: ['mkdir', 'copy', 'sqlite-backup', 'sqlite-close', 'chmod', 'file-sync', 'hash', 'dir-sync', 'manifest', 'rename', 'output-sync',
    'parent-sync', 'lock-release', 'response'],
  cause: ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG', 'EIO', 'filesystem-error', 'sqlite-readonly-rollback', 'sqlite-error',
    'source-invalid', 'source-changed', 'required-store-missing', 'output-mode-invalid', 'unknown-error'],
  reason: ['not-absolute', 'exists', 'inside-data-directory', 'parent-missing', 'not-canonical-parent'],
});

/**
 * Returns a bounded public diagnostic: an allowlisted code and validated
 * nonsecret context. Unknown codes become seller_diagnostic_unknown. Ignores
 * arbitrary error text, causes, key objects, accessors and proxies; never
 * coerces their values or retains a redactor. Does not throw for unknown input.
 */
export function sellerDiagnostic(code, context) {
  const diagnostic = { code: typeof code === 'string' && DIAGNOSTIC_CODES.has(code) ? code : 'seller_diagnostic_unknown' };
  if (context === null || typeof context !== 'object' || nodeTypes.isProxy(context)) return diagnostic;
  const valueOf = name => Object.getOwnPropertyDescriptor(context, name)?.value;
  const jobId = valueOf('jobId');
  if (typeof jobId === 'string' && isCanonicalJobId(jobId)) diagnostic.jobId = jobId;
  for (const [name, values] of Object.entries(CONTEXT_VALUES)) {
    const value = valueOf(name);
    if (typeof value === 'string' && values.includes(value)) diagnostic[name] = value;
  }
  const ledgerLine = valueOf('ledgerLine');
  if (Number.isSafeInteger(ledgerLine) && ledgerLine > 0) diagnostic.ledgerLine = ledgerLine;
  // The approval ids an ambiguous approval names: at most one directory's worth, each a v4 uuid, or none at all.
  const ids = valueOf('approvalIds');
  if (Array.isArray(ids) && !nodeTypes.isProxy(ids) && ids.length <= REPORT_DIRECTORY_MAX_ENTRIES && ids.every((id) => approvalIdOfName(`${id}.json`) === id)) diagnostic.approvalIds = [...ids];
  return diagnostic;
}


// The Listing adapter retains a failed wallet response as a bounded "code: message"
// Error. Recognize only the wallet's fixed read refusals. Never copy a cause or
// arbitrary message text, and never invoke an accessor on the cause chain.
export function sellerCauseDiagnostic(error, fallback) {
  if (!['seller_diagnostic_unknown', 'upstream_unavailable'].includes(fallback.code)) return fallback;
  let code = fallback.code;
  for (let depth = 0; depth < 8 && error && typeof error === 'object' && !nodeTypes.isProxy(error); depth++) {
    const own = name => Object.getOwnPropertyDescriptor(error, name)?.value;
    if (own('name') === 'SubstrateError' && code === 'seller_diagnostic_unknown') code = 'substrate_error';
    const upstream = own('code') === 'upstream_unavailable';
    if (upstream) code = 'upstream_unavailable';
    const message = own('message');
    if (typeof message === 'string') {
      const match = /^(upstream_unavailable: )?the configured Demos node did not answer (getNetworkInfo|getNetworkParameters|getAddressNonce); nothing was signed$/.exec(message);
      if (match && (upstream || match[1])) return sellerDiagnostic('upstream_unavailable', { nodeCall: match[2] });
    }
    error = own('cause');
  }
  return code === fallback.code ? fallback : sellerDiagnostic(code);
}
