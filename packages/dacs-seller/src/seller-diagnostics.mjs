import fs from 'node:fs';
import { types as nodeTypes } from 'node:util';
import { isCanonicalJobId } from '@kynesyslabs/dacs';
import { SUSPENSION_BOUNDARIES, SUSPENSION_CAUSES } from './dacs/operation-suspension.mjs';
import { approvalIdOfName } from './cli/approval-files.mjs';
import { REPORT_DIRECTORY_MAX_ENTRIES } from './cli/report-limits.mjs';

const DIAGNOSTIC_CODES = new Set([
  'seller_diagnostic_unknown', 'PROFILE-JOB-HELD', 'runtime_unsupported', 'commitment_failed',
  'seller_key_unavailable', 'seller_key_location_invalid', 'seller_key_format_invalid',
  'seller_key_derivation_failed', 'seller_key_claim_mismatch', 'seller_key_role_refused', 'seller_key_closed',
  // The delegated sessions key (cli/session-key.mjs): absent, refused by the loader, malformed, or outside the data directory.
  'seller_session_key_missing', 'seller_session_key_unavailable', 'seller_session_key_format_invalid', 'seller_session_key_location_invalid',
  'party_vet_writer_failed', 'party_vet_store_failed',
  'seller_policy_ledger_unreadable', 'seller_policy_sign_authorization_failed',
  'conflict', 'binding-changed', 'indeterminate', 'invalid', 'buyer_access_closed',
  'not-pending', 'not-authorized', 'journal-capacity', 'journal-busy', 'seller_wallet_journal_full',
  'seller_vet_receipt_invalid', 'seller_presentation_indeterminate',
  'data_directory_unsafe', 'data_directory_parent_missing', 'seller_identity_unavailable',
  // The refusals of the effect pass a Vet signature runs in, which a failed Vet step keeps.
  'kit_operation_guard_off', 'seller_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout', 'tp1_participant_refused', 'tp1_authority_timeout',
  'tp1_local_binding_changed', 'tp1_fence_timeout', 'context_admission_closed', 'effect_pass_invalid', 'eb_sign_timeout',
  // A change in what the KILL check observed (kill-switch.mjs).
  'seller_stop_observed',
  // An observed stop whose operation suspension could not be recorded, and an acknowledged resume whose clear was lost (dacs/effect-boundary.mjs).
  'seller_suspension_unrecorded', 'seller_suspension_resume_lost',
  // An order's record of payments to check that could not be changed (dacs/payments-to-check.mjs).
  'seller_payment_record_failed',
  // The Listing publication command and its records (cli/listing-publish.mjs), and the effect history it reads.
  'previous_purchase_open', 'seller_state_locked', 'listing_publication_unconfirmed', 'listing_already_published', 'listing_records_disagree', 'listing_stage_conflict',
  'listing_durability_failed', 'listing_publication_unresolved', 'eb_history_unavailable', 'eb_persist_failed',
  'listing_publication_held', 'listing_terms_differ_from_attempt', 'listing_pin_capacity', 'listing_evidence_unavailable', 'listing_evidence_invalid',
  'listing_too_large', 'listing_identity_session_nonce', 'deployment_unqualified',
  // A start's capability factory (cli/seller-composition.mjs): a capability it could not build, named in `capability`, and the
  // published Listing it could not confirm.
  'seller_capability_unavailable', 'seller_listing_unpublished', 'seller_listing_signature_invalid',
  'listing_expected_size_mismatch', 'service_report_size_required', 'service_report_size_mismatch', 'service_module_async', 'service_report_invalid',
  // Pre-sign deliverable check refusal (dacs/seller-agent.mjs).
  'deliverable_unavailable',
  // The operator's approval files and abort requests (cli/approval-channel.mjs), and a write whose approval no longer holds.
  'approval_not_open', 'approval_ambiguous', 'approval_already_decided', 'approval_host_not_running', 'approval_abort_already_requested',
  'approval_ask_cleanup_failed', 'operator_abort_pending', 'report_limit_exceeded', 'approval_request_changed', 'approval_ask_expired',
  // The terminal's ask source closed: its input ended, failed or closed (devnet-demo/terminal-approval-prompt.mjs).
  'approval_terminal_closed',
  // A start stopped during startup, a startup or stop that did not settle in time (cli/start.mjs).
  'host_start_aborted', 'host_start_unsettled', 'drain_deadline_exceeded',
  // A listener the host refuses, such as a certificate and key that are no pair (host.mjs), and an address it cannot listen on (host-listen.mjs).
  'listener_invalid', 'listener_unavailable',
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
    'listing-invalid', 'read-failed', 'absent', 'not-final', 'mismatch', 'reference-differs', 'reference-block-unproven', 'history-unavailable',
    // Why a Listing publication is held, unresolved or stopped, and which node build check refused the deployment evidence.
    'confirmation-unknown', 'confirmation-not-usable', 'broadcast-not-accepted', 'not-sent', 'listing-command-stopped', 'not-authorized', 'outcome_unknown',
    'native_confirmation_required', 'seller_stopped', 'write-fee-cap', 'confirm_not_acknowledged', 'node_build_unverified', 'node_build_drift',
    'node_build_unavailable', 'node_build_timeout', 'node_build_fixture',
    // A Listing rerun held before any send because the kit kept a signature back that it may not reuse, and report size diagnostics.
    'retained-signature', 'missing-size', 'size-varies', 'sample-refused',
    // Why the deliverable check refused a proposal or commitment, or logged a committed order (dacs/seller-agent.mjs).
    'producer-failed', 'producer-async', 'report-invalid', 'report-varies', 'size-mismatch', 'schema-invalid', 'schema-unavailable', 'agreement-mismatch'],
  operation: ['release', 'deletion'],
  category: ['transient', 'permanent', 'counterparty', 'substrate'],
  writerCause: ['conflict', 'binding-changed', 'denied', 'rejected', 'indeterminate', 'invalid', 'closed', 'not-pending', 'capacity', 'busy', 'failed'],
  stopCause: ['kill-present', 'kill-unreadable', 'data-directory-not-directory', 'data-directory-unreadable', ...SUSPENSION_CAUSES],
  boundary: SUSPENSION_BOUNDARIES,
  fsCode: ['EACCES', 'EPERM', 'EIO', 'ELOOP', 'ENAMETOOLONG', 'ENOTDIR', 'ENOENT', 'other'],
  proofCause: ['input_invalid', 'trust_pin_invalid', 'chain_mismatch', 'proof_malformed', 'checkpoint_mismatch', 'finality_unproven', 'head_mismatch',
    'proof_invalid', 'marker_address_determinism_unresolved', 'marker_mismatch'],
  capability: ['listener', 'buyerAccess', 'approval', 'deliverableProducer', 'enrollmentSource', 'walletSession', 'deploymentRecord', 'railAuthority', 'agreementAnchor',
    'nativeDemDelivery', 'demDeliveryContext', 'sessionAdmission', 'readCommitmentReceipt'],
  // The step a backup failed at, its bounded cause, and why its output was refused or the host could not listen.
  step: ['mkdir', 'copy', 'sqlite-backup', 'sqlite-close', 'chmod', 'file-sync', 'hash', 'dir-sync', 'manifest', 'rename', 'output-sync',
    'parent-sync', 'lock-release', 'response'],
  cause: ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG', 'EIO', 'filesystem-error', 'sqlite-readonly-rollback', 'sqlite-error',
    'source-invalid', 'source-changed', 'required-store-missing', 'output-mode-invalid', 'unknown-error'],
  reason: ['not-absolute', 'exists', 'inside-data-directory', 'parent-missing', 'not-canonical-parent',
    'address-in-use', 'not-permitted', 'address-not-available', 'other'],
  // What to do when the published Listing's report size is not the configured service's, or a stored Listing is too large to store.
  hint: ['restore-published-service', 'publish-with-new-listing-id'],
});
// Context reported as a positive integer: a ledger line, and sizes reported on listing_too_large and service_report_size_mismatch.
const POSITIVE_INTEGERS = ['ledgerLine', 'unsignedBytes', 'signedBytes', 'limitBytes', 'declaredBytes', 'measuredBytes'];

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
  for (const name of POSITIVE_INTEGERS) {
    const value = valueOf(name);
    if (Number.isSafeInteger(value) && value > 0) diagnostic[name] = value;
  }
  // The approval ids an ambiguous approval names: at most one directory's worth, each a v4 uuid, or none at all.
  const ids = valueOf('approvalIds');
  if (Array.isArray(ids) && !nodeTypes.isProxy(ids) && ids.length <= REPORT_DIRECTORY_MAX_ENTRIES && ids.every((id) => approvalIdOfName(`${id}.json`) === id)) diagnostic.approvalIds = [...ids];
  return diagnostic;
}

// An unsigned refusal can wrap an arbitrary exception. Keep only known codes and error classes,
// never the error's name, detail, message or an unrecognised property supplied by the caller.
// Every 5xx refusal of the wire (src/wire), so a line names what the seller could not do.
const WIRE_REFUSAL_CODES = [
  'body_too_large', 'commitment_reader_chain_mismatch', 'commitment_reader_invalid', 'commitment_reader_required', 'commitment_unverified',
  'continuation_agreement_invalid', 'continuation_capability_invalid', 'continuation_commitment_invalid', 'continuation_listing_invalid',
  'continuation_phase_unsupported', 'discovery_capabilities_unsupported', 'discovery_endpoint_mismatch', 'discovery_expired', 'discovery_invalid',
  'discovery_listing_missing', 'discovery_signature_invalid', 'discovery_signer_wrong', 'discovery_too_large', 'endpoint_proof_mismatch',
  'endpoint_proof_required', 'explicit_resume_ledger_failed', 'explicit_resume_ledger_full', 'listing_eligibility_mismatch',
  'listing_eligibility_required', 'listing_unsupported', 'outgoing_body_rejected', 'peer_delegation_invalid', 'peer_envelope_invalid',
  'peer_envelope_too_large', 'peer_request_unverified', 'peer_response_too_large', 'peer_signature_invalid', 'peer_signer_wrong',
  'response_json_rejected', 'seller_commitment_required', 'seller_configuration_invalid', 'seller_effect_conflict', 'seller_effect_pending',
  'seller_effect_superseded', 'seller_effect_unresolved', 'seller_not_ready', 'seller_readiness_required', 'seller_replay_guard_invalid',
  'seller_replay_guard_required', 'seller_retained_agreement_required', 'tp1_authority_required', 'tp1_binding_required',
  'tp1_connection_unverified', 'tp1_identity_fixture', 'tp1_identity_pin_missing', 'tp1_identity_record_invalid', 'tp1_identity_record_missing',
  'tp1_identity_refused', 'tp1_identity_unapproved', 'tp1_local_binding_changed', 'tp1_local_binding_invalid', 'tp1_participant_profile_mismatch',
  'tp1_profile_missing', 'tp1_purchase_profile_mismatch', 'wire_input_invalid', 'wire_route_requires_preagreement',
];
const REFUSAL_CODES = new Set([...WIRE_REFUSAL_CODES,'operation_uncertain', 'seller_session_unavailable', 'session_admission_unavailable',
  'context_challenge_already_ended', 'refused_message_limit', 'seller_session_answer_unavailable',
  'seller_command_store_unavailable', 'seller_source_unavailable', 'seller_response_too_large', 'signed_create_unavailable',
  'seller_effect_pending', 'seller_replay_guard_invalid', 'seller_replay_guard_unavailable', 'seller_configuration_invalid',
  'late_payment_after_end', 'late_payment_other_order', 'late_payment_unproven', 'late_payment_withheld', 'late_payment_read_timeout', 'late_payment_busy',
  'seller_native_evidence_conflict', 'payment_readback_required', 'seller_state_busy', 'seller_stopped', 'session_scope_refused',
  'seller_endpoint_proof_unavailable', 'peer_reconciliation_conflict', 'response_closed', 'eb_send_in_flight',
  'tp1_authority_timeout', 'upstream_unavailable', 'transport_closed', 'transport_mismatch', 'connection_changed', 'connection_in_use', 'invalid-chain',
  'ENOENT', 'EACCES', 'EIO', 'ENOSPC', 'ETIMEDOUT', 'ECONNRESET', 'SQLITE_BUSY', 'SQLITE_FULL']);
const ERROR_CLASSES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AggregateError', 'WireError',
  'SellerTransportError', 'SellerKeyError', 'OperationError', 'DacsError', 'SqliteError', 'SubstrateError', 'DemosSr2Error', 'OutboundError', 'DOMException']);
const own = (object, key) => object && !nodeTypes.isProxy(object) ? Object.getOwnPropertyDescriptor(object, key)?.value : undefined;
/** What an operator's line may say of `error`: its code, or `seller_diagnostic_unknown` for one that is not known, and its class, each null when it has none. */
export function refusalIdentity(error) {
  const code = own(error, 'code'), known = error !== null && typeof error === 'object' && !nodeTypes.isProxy(error);
  const name = known ? own(own(Object.getPrototypeOf(error), 'constructor'), 'name') : undefined;
  return { code: code === undefined ? null : REFUSAL_CODES.has(code) ? code : sellerDiagnostic(code).code,
    class: ERROR_CLASSES.has(name) ? name : null };
}

/** One bounded diagnostic per known path and refusal code per ten seconds, with omissions since its previous line. A clock set back starts a new period. */
export function createRefusalDiagnostics(paths, now) {
  const recent = new Map();
  return (path, status, error) => {
    const route = paths.has(path) ? path : null;
    const errors = [];
    for (let i = 0; i <= 4 && error && typeof error === 'object' && !nodeTypes.isProxy(error); i++) {
      errors.push(refusalIdentity(error));
      error = own(error, 'cause');
    }
    const first = errors.shift() ?? { code: null, class: null };
    const key = JSON.stringify([route, first.code]), last = recent.get(key), at = now();
    if (last && at >= last.at && at - last.at < 10_000) { last.omitted++; return null; }
    recent.set(key, { at, omitted: 0 });
    return { route, status, ...first, causes: errors, omitted: last?.omitted ?? 0 };
  };
}

const STDERR = 2;
/** How many lines may wait while an earlier one is still being written; a line that finds no place is dropped. */
export const DIAGNOSTIC_LINES_WAITING_MAX = 32;
const waitingLines = [];
let writingLine = false;
function writeNextLine() {
  const next = waitingLines.shift();
  writingLine = next !== undefined;
  // A failed or short write loses its line only.
  if (writingLine) fs.write(STDERR, next.line, (error, bytes) => { writeNextLine(); next.answered(!error && !(bytes < Buffer.byteLength(next.line))); });
}
/**
 * Writes `line` to the operator's log without waiting for it, one line at a time, so a slow or stuck stderr delays no answer.
 * `answered(written)` is told once whether the whole line was written; a line that finds no place is answered false at once.
 */
export function writeDiagnosticLine(line, answered = () => {}) {
  if (waitingLines.length >= DIAGNOSTIC_LINES_WAITING_MAX) { answered(false); return; }
  waitingLines.push({ line: `${line}\n`, answered });
  if (!writingLine) writeNextLine();
}
