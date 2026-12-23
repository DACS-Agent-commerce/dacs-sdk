/** A bounded ASCII identifier for one part of a recovery operation. */
export type Id = string;
/** A profile identifier may also contain slashes. */
export type ProfileId = string;
/** Printable wallet key compared without interpreting its contents. */
export type OpaqueKey = string;
/** Non-negative safe integer identifying a saved version or occurrence. */
export type Revision = number;
/** Lowercase SHA-256 digest of the caller's request. */
export type RequestDigest = string;

/** Participant and job to which the evidence belongs. */
export type Subject = { role: "buyer" | "seller"; accountId: Id; jobId: Id; profileId: ProfileId };
/** Identifies one occurrence of an effect in a plan. */
export type EffectPosition = { phase: Id; leg: Id; occurrence: Revision };
/** The decoder freezes the plan and all of its contents. */
export type Plan = { key: EffectPosition; exact: RequestDigest; resources: OpaqueKey[] };
/** Identifies the selected entry within its wallet journal. */
export type SourceIdentity = { journalId: Id; laneKey: OpaqueKey; entryKey: OpaqueKey };

/** How much exposure the evidence requires us to retain. */
export type Exposure = "none" | "possible" | "exposed";
/** Settlement is reserved for authenticated evidence. */
export type RecoveryState = "clear" | "blocked" | "pending-proof" | "settled" | "unresolved";
/** State the caller carries between observations. */
export type Snapshot = { state: Exclude<RecoveryState, "settled">; exposure: Exposure };
/** Permitted evidence lookups. A proof request reads existing evidence. */
export type ReadAction = "readOperation" | "readJournal" | "readSourceEvent" | "requestProof" | "none";

type Transfer = { kind: "transfer"; hash: Id };
type Proof = { kind: "proof"; digest: RequestDigest };
/** One finding. Retaining a proof does not authenticate it. */
export type Observation =
  | { kind: "unknown"; why: "no-handoff" | "refused" | "handoff" | "saved-pointer"
      | "missing-source" | "missing-entry" | "missing-proof" }
  | { kind: "withheld"; source: SourceIdentity; artifacts: [] }
  | { kind: "conflict"; why: "mismatch" | "rejected" | "contradiction"; source: SourceIdentity; artifacts: [] }
  | { kind: "issued" | "recorded"; source: SourceIdentity; artifacts: [Transfer] | [Transfer, Proof] };
/** Names the observation at the recovery boundary. */
export type RecoveryObservation = Observation;
/** The observation and its proposed exposure after the transition. */
export type EvidenceEvent = { observation: Observation; nextExposure: Exposure };

/** A single untrusted step supplied as canonical JSON. */
export type RecoveryInput = {
  format: "dacs-recovery";
  version: 1;
  operationId: Id;
  subject: Subject;
  revision: Revision;
  requestDigest: RequestDigest;
  journalId: Id;
  plan: Plan;
  prior: Snapshot;
  event: EvidenceEvent;
};

/** Independent caller binding with a revision floor and the last accepted snapshot. */
export type Expected = {
  operationId: Id;
  subject: Subject;
  revision: Revision;
  request: RequestDigest;
  journalId: Id;
  laneKey: OpaqueKey;
  entryKey: OpaqueKey | null;
  prior: Snapshot;
};

/** Checked evidence, resulting snapshot and ordered lookups. */
export type RecoveryValue = RecoveryInput & Snapshot & { permittedCalls: ReadAction[] };
/** The first check that refused an observation. */
export type Problem =
  | "invalid_expected" | "invalid_bytes" | "too_large" | "malformed"
  | "invalid_shape" | "unsupported_version" | "noncanonical"
  | "stale_revision" | "changed_request" | "different_wallet" | "wrong_identity" | "wrong_prior"
  | "invalid_transition" | "invalid_exposure";
/** A refusal carries no partial state or permissions. */
export type DecodeResult = { ok: true; value: RecoveryValue } | { ok: false; problem: Problem };
