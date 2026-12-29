import { createHash } from "node:crypto";
import { decode } from "../../../contracts/src/recovery/v1/decode.js";
import type { Expected, Problem, RecoveryValue } from "../../../contracts/src/recovery/v1/types.js";

type SqlProblem = "invalid_export" | "invalid_operation" | "unknown_status" |
  "invalid_event" | "foreign_event" | "unknown_event";
type Reason = SqlProblem | Problem | "insufficient_recovery_evidence" | "revision_mismatch";
type Result =
  | { ok: true; value: RecoveryValue; rawDigest: string }
  | { ok: false; quarantine: { reason: Reason; rawDigest: string } };

const operationColumns = [
  "id", "account_id", "kind", "idempotency_key", "request_hash", "status", "subject_id",
  "terms", "terms_hash", "state", "handoff_token_hash", "handoff_expires_at", "expires_at",
  "created_at", "updated_at", "job_id",
] as const;
const eventColumns = ["operation_id", "seq", "at", "type", "data"] as const;
const bindingFields = [
  "operationId", "subject", "revision", "request", "journalId", "laneKey", "entryKey", "prior",
] satisfies (keyof Expected)[];

// These tables recognize the client vocabulary only. A transition can log the
// destination status or a named event, including when the status stays the same.
const statuses = new Set([
  "agreement_pending", "agreement_rejected", "awaiting_approval", "approved", "payment_handoff",
  "broadcast_reported", "payment_uncertain", "settled_verified", "payment_failed",
  "payment_mismatch", "expired", "terms_changed", "superseded", "cancelled",
]);
const eventTypes = new Set([
  ...statuses, "created", "commitment_recheck_refused", "handoff_readback_only", "handoff_refused",
  "handoff_reissued", "handoff_nonce_consumed", "wallet_error", "reported_hash_replaced",
  "native_supersession_resolved", "native_supersession_pending", "native_nonce_resolved",
  "native_nonce_pending", "readback_refused", "pointer_rejected", "cancel_deferred", "cancel_refused",
  "seller_request_recorded", "seller_request_failed", "seller_suspended", "seller_resumed",
  "seller_dispatch_recorded", "protocol_step", "protocol_check_not_saved", "protocol_chain_pointer_kept",
  "protocol_chain_readback_held", "protocol_chain-readback", "protocol_identity_requested",
  "protocol_identity_presented", "protocol_context-challenge", "protocol_agreement-context",
  "protocol_agreement-context-readback", "protocol_agreement", "protocol_agreement_identity_kept",
  "protocol_agreement_planned", "protocol_agreement_signed", "protocol_agreement_public_projection_retained",
  "protocol_proposal_result_saved", "protocol_commit-request", "protocol_commitment",
  "protocol_commitment_tuple_kept", "protocol_native-evidence", "protocol_native_transfer_observed",
  "protocol_native_wallet_guard_issued", "protocol_delivery", "protocol_delivery_deadline_overdue",
  "protocol_wallet_anchor_intent", "protocol_wallet_anchor_not_issued", "protocol_seller_agreement_bound",
  "protocol_seller_context_accepted", "protocol_seller_context_challenged", "protocol_seller_command_saved",
  "protocol_seller_command_answered", "protocol_seller_resume_included", "protocol_seller_resume_restored",
  "protocol_seller_resume_unresolved", "protocol_seller_session_requested", "protocol_seller_session_refused",
  "protocol_seller_session_delegated", "protocol_seller_session_message_saved", "protocol_seller_session_begun",
  "protocol_seller_session_begin_requested", "protocol_seller_session_begin_signed",
  "protocol_seller_session_capability_saved", "protocol_seller_approval_saved",
]);
const reads = new Set(["none", "readOperation", "readSourceEvent", "readJournal", "requestProof"]);

function hasColumns<K extends string>(value: unknown, names: readonly K[]): value is Record<K, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

// JSON.parse keeps the last value for duplicate keys. Check names in each
// object of the syntactically valid text, including escaped spellings.
function uniqueKeys(text: string): boolean {
  const scopes: Set<string>[] = [];
  for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === "{") scopes.push(new Set());
    else if (token === "}") scopes.pop();
    else if (colon && quoted) {
      const key: string = JSON.parse(quoted);
      const names = scopes.at(-1);
      if (!names || names.has(key)) return false;
      names.add(key);
    }
  }
  return true;
}

function jsonObject(text: unknown): unknown {
  if (typeof text !== "string") return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) && uniqueKeys(text) ? value : null;
  } catch {
    return null;
  }
}

function nonempty(field: unknown): field is string {
  return typeof field === "string" && field.length > 0;
}

function digest(field: unknown): boolean {
  return typeof field === "string" && /^[0-9a-f]{64}$/.test(field);
}

function timestamp(field: unknown): boolean {
  if (typeof field !== "string") return false;
  const date = new Date(field);
  return Number.isFinite(date.getTime()) && date.toISOString() === field;
}

function checkEvents(events: unknown, operationId: string): SqlProblem | undefined {
  if (!Array.isArray(events) || !events.length) return "invalid_event";
  for (const [index, event] of events.entries()) {
    if (!hasColumns(event, eventColumns) || !nonempty(event.operation_id) || event.seq !== index + 1 ||
        !timestamp(event.at) || !nonempty(event.type) || !jsonObject(event.data)) return "invalid_event";
    if (event.operation_id !== operationId) return "foreign_event";
    if (!eventTypes.has(event.type)) return "unknown_event";
    if ((index === 0) !== (event.type === "created")) return "invalid_event";
  }
}

function readSql(bytes: Uint8Array) {
  let envelope: unknown;
  try {
    envelope = jsonObject(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return "invalid_export";
  }
  if (!hasColumns(envelope, ["operation", "events"])) return "invalid_export";
  const row = envelope.operation;
  if (!hasColumns(row, operationColumns) || row.kind !== "purchase" || !nonempty(row.id) ||
      !nonempty(row.account_id) || !nonempty(row.job_id) || !nonempty(row.idempotency_key) ||
      !nonempty(row.status) || (row.subject_id !== null && !nonempty(row.subject_id)) ||
      !digest(row.request_hash) || !digest(row.terms_hash) || !digest(row.handoff_token_hash) ||
      !jsonObject(row.terms) || !jsonObject(row.state) || !timestamp(row.created_at) ||
      !timestamp(row.updated_at) || !timestamp(row.expires_at) ||
      (row.handoff_expires_at !== null && !timestamp(row.handoff_expires_at))) return "invalid_operation";
  if (!statuses.has(row.status)) return "unknown_status";
  return checkEvents(envelope.events, row.id) ?? row;
}

/**
 * Check one exported purchase against an independently bound recovery event.
 * Returns the decoded value or a quarantine reason with the original SQL digest.
 * SQL history does not establish a recovery revision or prove payment.
 */
export function readPurchaseExport(
  operationExport: Uint8Array,
  purchaseExpected: Expected,
  recoveryBytes: Uint8Array,
): Result {
  const rawDigest = createHash("sha256").update(operationExport).digest("hex");
  const quarantine = (reason: Reason): Result => ({ ok: false, quarantine: { reason, rawDigest } });
  const row = readSql(operationExport);
  if (typeof row === "string") return quarantine(row);
  if (recoveryBytes == null || !purchaseExpected ||
      !bindingFields.every(field => Object.hasOwn(purchaseExpected, field))) {
    return quarantine("insufficient_recovery_evidence");
  }
  const decoded = decode(recoveryBytes, purchaseExpected);
  if (!decoded.ok) return quarantine(decoded.problem);
  const { value } = decoded;
  // The decoder checks a floor. A purchase read needs the current revision.
  if (value.revision !== purchaseExpected.revision) return quarantine("revision_mismatch");
  const { subject, operationId, request } = purchaseExpected;
  if (subject.role !== "buyer" || row.id !== operationId || row.account_id !== subject.accountId ||
      row.job_id !== subject.jobId || row.request_hash !== request) return quarantine("wrong_identity");
  if ((value.state !== "blocked" && value.state !== "unresolved") ||
      !value.permittedCalls.every(call => reads.has(call))) {
    return quarantine("invalid_transition");
  }
  return { ok: true, value, rawDigest };
}
