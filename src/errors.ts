/**
 * Fault classification for SDK operations. Blame and retry behaviour
 * differ by category, so callers must be able to tell them apart:
 *
 * - `transient`    — retry may succeed (timeout, nonce race, rate limit).
 * - `permanent`    — retry will not help (bad input, validation, unregistered).
 * - `counterparty` — the other party misbehaved (terms mismatch, bad signature).
 * - `substrate`    — the chain/anchor layer is down — blameless, NOT the
 *                    counterparty's fault; never settle blame on a party for a
 *                    substrate outage.
 */
export type FaultCategory = "transient" | "permanent" | "counterparty" | "substrate";

/**
 * The error code catalog: each code names a reason and the category it belongs to.
 * Codes are lower case, shaped `domain.reason`, and stay the same when a message is reworded.
 * `tools/lint/error-codes.mjs` reads this table; `sdk.unclassified` is reserved for that check and never goes in it.
 *
 * Four subclasses own their `code` and keep it outside this catalog:
 * - `WireError`: lower-case words joined by underscores, such as `bad_sig`, chosen at each `fail()` call;
 * - `RawJsonAdmissionError`: upper-case words joined by dashes, such as `INVALID-JSON`, chosen at each `reject()` call;
 * - `AnchorWaitError`: one of the `AnchorWaitFailureCode` values;
 * - `DemosChainIdentityError`: one of the network identity codes, such as `chain_identity_mismatch`, chosen at each throw.
 */
const codeCategory = {
  "anchor.native_address_empty": "substrate",
  "anchor.owner_address_empty": "substrate",
  "binding.anchor_metadata_invalid": "permanent",
  "binding.artifact_invalid": "permanent",
  "binding.logical_address_invalid": "permanent",
  "binding.storage_name_invalid": "permanent",
  "canonical.combining_mark_limit": "permanent",
  "canonical.container_not_plain": "permanent",
  "canonical.decimal_invalid": "permanent",
  "canonical.json_unstable": "permanent",
  "canonical.nesting_too_deep": "permanent",
  "canonical.number_non_finite": "permanent",
  "canonical.number_out_of_range": "permanent",
  "canonical.object_required": "permanent",
  "canonical.structure_cyclic": "permanent",
  "canonical.token_decimals_invalid": "permanent",
  "canonical.type_unsupported": "permanent",
  "canonical.unicode_invalid": "permanent",
  "canonical.wire_json_unstable": "permanent",
  "catalog.config_invalid": "permanent",
  "catalog.endpoint_insecure": "permanent",
  "catalog.endpoint_invalid": "permanent",
  "catalog.query_invalid": "permanent",
  "channel.message_already_signed": "permanent",
  "channel.message_malformed": "permanent",
  "identity.agent_public_key_invalid": "permanent",
  "identity.cci_claim_conflict": "permanent",
  "identity.cci_evaluation_predates_resolution": "permanent",
  "identity.cci_freshness_policy_invalid": "permanent",
  "identity.cci_record_unauthenticated": "permanent",
  "identity.cci_response_limit_exceeded": "permanent",
  "identity.cci_response_not_wire_json": "permanent",
  "identity.cci_tlsn_request_invalid": "permanent",
  "identity.claim_reference_noncanonical": "permanent",
  "identity.siwd_bundle_hash_invalid": "permanent",
  "job.id_entropy_invalid": "permanent",
  "job.id_noncanonical": "permanent",
  "job.id_timestamp_invalid": "permanent",
  "key.public_key_length_invalid": "permanent",
  "key.seed_length_invalid": "permanent",
  "listing.identity_session_nonce": "permanent",
  "payment.amount_nonpositive": "permanent",
  "payment.amount_precision_exceeded": "permanent",
  "rfq.transcript_invalid": "permanent",
  "schema.invalid_field": "permanent",
  "sealed.commit_deadline_too_soon": "permanent",
  "sealed.mode_unresolved": "permanent",
  "sealed.reveal_window_too_short": "permanent",
  "sealed.salt_entropy_low": "permanent",
  "settlement.unjournaled_rail": "permanent",
  "signature.algorithm_unsupported": "permanent",
  "signature.artifact_already_signed": "permanent",
  "signature.framed_hex_invalid": "permanent",
  "signature.separator_composite": "permanent",
  "signature.separator_unregistered": "permanent",
  "signature.signer_callback_invalid": "permanent",
  "signature.signer_claim_invalid": "permanent",
  "signature.signer_inputs_mutated": "permanent",
  "signature.signer_output_invalid": "permanent",
  "substrate.signature_domain_required": "substrate",
  "vet.record_changed": "permanent",
  "vet.signature_unresolved": "transient",
} as const satisfies Record<string, FaultCategory>;

/** A code from the catalog. */
export type DacsErrorCode = keyof typeof codeCategory;

/** The catalog codes that belong to one fault category. */
type DacsErrorCodeIn<C extends FaultCategory> = {
  [K in DacsErrorCode]: (typeof codeCategory)[K] extends C ? K : never;
}[DacsErrorCode];

/** True when `code` is a catalog code; names inherited from `Object.prototype` are not. */
export function isDacsErrorCode(code: string): code is DacsErrorCode {
  return Object.hasOwn(codeCategory, code);
}

/** Base error for everything this SDK throws. */
export class DacsError extends Error {
  /**
   * Fault classification. A category given in the options is used as is (the category classes below fix theirs);
   * otherwise a coded error takes the catalog's category and an uncoded one defaults to `permanent` (safe: don't auto-retry).
   * Do not pass a `category` beside a `code` to the base class: `tools/lint/error-codes.mjs` refuses it in migrated files.
   */
  readonly category: FaultCategory;
  /**
   * What went wrong, when the error is coded. An uncoded error has no `code` property at all.
   * Subclasses that own their code use other strings, so narrow with `isDacsErrorCode` before a `switch`.
   */
  declare readonly code?: DacsErrorCode | (string & {});

  constructor(
    message: string,
    options?: { cause?: unknown; category?: FaultCategory; code?: DacsErrorCode },
  ) {
    super(message, options);
    this.name = "DacsError";
    if (options?.code === undefined) {
      this.category = options?.category ?? "permanent";
    } else {
      this.code = options.code;
      this.category = options.category ?? codeCategory[options.code];
    }
  }
}

/** A transient fault — a retry may succeed. Its `code`, if given, must be a catalog code of the transient category. */
export class TransientError extends DacsError {
  constructor(message: string, options?: { cause?: unknown; code?: DacsErrorCodeIn<"transient"> }) {
    super(message, { ...options, category: "transient" });
    this.name = "TransientError";
  }
}

/** The counterparty misbehaved (terms mismatch, invalid signature, …). Its `code`, if given, must be a catalog code of the counterparty category. */
export class CounterpartyError extends DacsError {
  constructor(message: string, options?: { cause?: unknown; code?: DacsErrorCodeIn<"counterparty"> }) {
    super(message, { ...options, category: "counterparty" });
    this.name = "CounterpartyError";
  }
}

/** The substrate (chain / anchor layer) faulted — blameless, not a party's fault. Its `code`, if given, must be a catalog code of the substrate category. */
export class SubstrateError extends DacsError {
  constructor(message: string, options?: { cause?: unknown; code?: DacsErrorCodeIn<"substrate"> }) {
    super(message, { ...options, category: "substrate" });
    this.name = "SubstrateError";
  }
}

/**
 * The requested operation is valid, but this SDK component cannot execute the
 * required capability. This is a local implementation boundary, not evidence
 * that a counterparty artifact is nonconformant.
 */
export class UnsupportedCapabilityError extends DacsError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { ...options, category: "permanent" });
    this.name = "UnsupportedCapabilityError";
  }
}

/** The fault category of any thrown value (non-DacsError defaults to transient). */
export function faultCategory(err: unknown): FaultCategory {
  if (err instanceof DacsError) return err.category;
  // Unknown/foreign errors (network throws, RPC client errors) are treated as
  // transient: safe to surface for a retry decision rather than blame a party.
  return "transient";
}

/**
 * Thrown by an operation that is declared but not available. `feature` names
 * what is unavailable. The error is `permanent`: retrying does not help.
 */
export class NotImplementedError extends DacsError {
  constructor(feature: string) {
    super(`Not implemented: ${feature}`);
    this.name = "NotImplementedError";
  }
}
