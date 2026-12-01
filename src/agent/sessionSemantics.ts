import type { BundlePhaseErrorClass } from "../artifacts/types.js";
import { DacsError } from "../errors.js";
import type { SessionOutcome } from "./reputationDerivation.js";

/** DACS-5 §10.3.1 session states, distinct from SR-2 transaction finality. */
export type Dacs5SessionState =
  | "draft"
  | "vet-pending"
  | "vet-completed"
  | "vet-failed"
  | "negotiate-pending"
  | "negotiate-completed"
  | "negotiate-failed"
  | "commit-pending"
  | "commit-completed"
  | "commit-failed"
  | "settle-pending"
  | "settle-asymmetric"
  | "settle-completed"
  | "settle-failed"
  | "rate-pending"
  | "rate-completed"
  | "audit-pending"
  | "finalised"
  | "aborted-by-self"
  | "aborted-by-other"
  | "substrate-failure-paused"
  | "failed-substrate";

export type Dacs5ResumableSessionState =
  | "vet-pending"
  | "negotiate-pending"
  | "commit-pending"
  | "settle-pending"
  | "settle-asymmetric"
  | "audit-pending";

export interface Dacs5SessionTransitionContext {
  /** ST-7 state recorded when entering a substrate-failure pause. */
  pausedFrom?: Dacs5ResumableSessionState;
  /**
   * ST-3 permits a settle-stage abort only before payment/delivery becomes
   * irreversible. It must be supplied explicitly for that conditional edge.
   */
  settlementIrreversible?: boolean;
}

const RESUMABLE = new Set<Dacs5SessionState>([
  "vet-pending",
  "negotiate-pending",
  "commit-pending",
  "settle-pending",
  "settle-asymmetric",
  "audit-pending",
]);

const DACS5_SESSION_STATES: ReadonlySet<string> = new Set<Dacs5SessionState>([
  "draft",
  "vet-pending",
  "vet-completed",
  "vet-failed",
  "negotiate-pending",
  "negotiate-completed",
  "negotiate-failed",
  "commit-pending",
  "commit-completed",
  "commit-failed",
  "settle-pending",
  "settle-asymmetric",
  "settle-completed",
  "settle-failed",
  "rate-pending",
  "rate-completed",
  "audit-pending",
  "finalised",
  "aborted-by-self",
  "aborted-by-other",
  "substrate-failure-paused",
  "failed-substrate",
]);

export function isDacs5SessionState(value: string): value is Dacs5SessionState {
  return DACS5_SESSION_STATES.has(value);
}

export function isDacs5ResumableSessionState(
  value: string,
): value is Dacs5ResumableSessionState {
  return RESUMABLE.has(value as Dacs5SessionState);
}

const NEXT: Readonly<Partial<Record<Dacs5SessionState, ReadonlySet<Dacs5SessionState>>>> = {
  draft: new Set(["vet-pending"]),
  "vet-pending": new Set([
    "vet-completed",
    "vet-failed",
    "aborted-by-self",
    "aborted-by-other",
  ]),
  "vet-completed": new Set(["negotiate-pending"]),
  "negotiate-pending": new Set([
    "negotiate-completed",
    "negotiate-failed",
    "aborted-by-self",
    "aborted-by-other",
  ]),
  "negotiate-completed": new Set(["commit-pending"]),
  "commit-pending": new Set([
    "commit-completed",
    "commit-failed",
    "aborted-by-self",
    "aborted-by-other",
  ]),
  "commit-completed": new Set(["settle-pending"]),
  "settle-pending": new Set([
    "settle-completed",
    "settle-asymmetric",
    "settle-failed",
    "aborted-by-self",
    "aborted-by-other",
  ]),
  "settle-asymmetric": new Set(["settle-completed", "settle-failed"]),
  "settle-completed": new Set(["rate-pending", "audit-pending"]),
  "rate-pending": new Set(["rate-completed", "audit-pending"]),
  "rate-completed": new Set(["audit-pending"]),
  "audit-pending": new Set(["finalised"]),
};

/**
 * DACS-5 ST-1/ST-7 exact transition-table predicate.
 *
 * A pause or resume is accepted only with the exact persisted `pausedFrom`
 * state. This prevents the table's one backward edge from becoming a generic
 * escape to a different pending phase.
 */
export function isDacs5SessionTransitionAllowed(
  from: Dacs5SessionState,
  to: Dacs5SessionState,
  context: Readonly<Dacs5SessionTransitionContext> = {},
): boolean {
  if (
    from === "settle-pending" &&
    (to === "aborted-by-self" || to === "aborted-by-other")
  ) {
    return context.settlementIrreversible === false;
  }
  if (to === "substrate-failure-paused") {
    return RESUMABLE.has(from) && context.pausedFrom === from;
  }
  if (from === "substrate-failure-paused") {
    return (
      context.pausedFrom !== undefined &&
      RESUMABLE.has(context.pausedFrom) &&
      (to === context.pausedFrom || to === "failed-substrate")
    );
  }
  return (
    Object.prototype.hasOwnProperty.call(NEXT, from) &&
    NEXT[from]?.has(to) === true
  );
}

/**
 * A session write moved a DACS-5 state off the §10.3.1 table, or tried to
 * rewrite the persisted pause origin / settlement latch that guards that table.
 */
export class IllegalDacs5SessionTransitionError extends DacsError {
  readonly from: string | undefined;
  readonly to: string;
  readonly context: Readonly<Dacs5SessionTransitionContext>;

  constructor(
    from: string | undefined,
    to: string,
    context: Dacs5SessionTransitionContext = {},
  ) {
    const edge = from === undefined ? `start at ${to}` : `from ${from} to ${to}`;
    super(`illegal DACS-5 session transition ${edge}`);
    this.name = "IllegalDacs5SessionTransitionError";
    this.from = from;
    this.to = to;
    this.context = Object.freeze({ ...context });
  }
}

/** ST-7 / ST-3 facts already stored on the session, not the caller's wish. */
export interface PersistedDacs5SessionGuard {
  pausedFrom?: Dacs5ResumableSessionState;
  /** Only the latched-true value is persisted. Absence means "not yet latched". */
  settlementIrreversible?: true;
}

export interface Dacs5SessionPhaseWrite {
  /** Omitted when the write creates the session and there is no predecessor. */
  fromPhase?: string;
  /** Omitted when the write keeps the current phase. */
  toPhase?: string;
  persisted?: PersistedDacs5SessionGuard;
  supplied?: Dacs5SessionTransitionContext;
}

export interface Dacs5SessionPhaseWritePlan {
  phase: string;
  pausedFrom?: Dacs5ResumableSessionState;
  settlementIrreversible?: true;
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function rejectTransition(
  from: string | undefined,
  to: string,
  context: Dacs5SessionTransitionContext = {},
): never {
  throw new IllegalDacs5SessionTransitionError(from, to, context);
}

/**
 * Read ST-7 / ST-3 fields off an untrusted session object.
 * A present but non-resumable `pausedFrom` is an illegal transition, not a
 * shape error that a caller could treat as a different failure.
 */
export function readDacs5SessionTransitionContext(
  source: object,
  edge: { readonly from?: string; readonly to: string },
): Dacs5SessionTransitionContext {
  const record = source as Record<string, unknown>;
  const context: Dacs5SessionTransitionContext = {};
  if (hasOwn(record, "pausedFrom") && record.pausedFrom !== undefined) {
    if (
      typeof record.pausedFrom !== "string" ||
      !isDacs5ResumableSessionState(record.pausedFrom)
    ) {
      rejectTransition(edge.from, edge.to);
    }
    context.pausedFrom = record.pausedFrom;
  }
  if (
    hasOwn(record, "settlementIrreversible") &&
    record.settlementIrreversible !== undefined
  ) {
    if (typeof record.settlementIrreversible !== "boolean") {
      rejectTransition(edge.from, edge.to);
    }
    context.settlementIrreversible = record.settlementIrreversible;
  }
  return context;
}

function normalizePausedFrom(
  value: unknown,
  from: string | undefined,
  to: string,
): Dacs5ResumableSessionState | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isDacs5ResumableSessionState(value)) {
    rejectTransition(from, to);
  }
  return value;
}

function settlementContext(
  from: string | undefined,
  to: string,
  persisted: PersistedDacs5SessionGuard,
  supplied: Dacs5SessionTransitionContext,
): Pick<Dacs5SessionTransitionContext, "settlementIrreversible"> {
  if (
    persisted.settlementIrreversible === true &&
    supplied.settlementIrreversible === false
  ) {
    rejectTransition(from, to, { ...supplied, settlementIrreversible: true });
  }
  if (persisted.settlementIrreversible === true) {
    return { settlementIrreversible: true };
  }
  if (supplied.settlementIrreversible !== undefined) {
    return { settlementIrreversible: supplied.settlementIrreversible };
  }
  return {};
}

function finishPlan(
  to: string,
  context: Dacs5SessionTransitionContext,
): Dacs5SessionPhaseWritePlan {
  const plan: Dacs5SessionPhaseWritePlan = { phase: to };
  if (to === "substrate-failure-paused" && context.pausedFrom !== undefined) {
    plan.pausedFrom = context.pausedFrom;
  }
  if (context.settlementIrreversible === true) plan.settlementIrreversible = true;
  return plan;
}

/**
 * Admit one session phase write against the DACS-5 table.
 *
 * Recipe phases that are not DACS-5 states stay free-form. Creating a session
 * records its current DACS-5 state as an observation (this store may not have
 * held the predecessor). Every later change, including a pause, a resume, and
 * a settle-stage abort, must pass `isDacs5SessionTransitionAllowed` with the
 * persisted `pausedFrom` and the monotonic `settlementIrreversible` latch.
 */
export function planDacs5SessionPhaseWrite(
  write: Dacs5SessionPhaseWrite,
): Dacs5SessionPhaseWritePlan {
  const persisted = write.persisted ?? {};
  const supplied = write.supplied ?? {};
  const fromPhase = write.fromPhase;
  const toPhase = write.toPhase ?? fromPhase;
  if (toPhase === undefined || toPhase.length === 0) {
    throw new DacsError("DACS-5 session write is missing a phase");
  }
  const fromIs = fromPhase !== undefined && isDacs5SessionState(fromPhase);
  const toIs = isDacs5SessionState(toPhase);
  const latched = () => settlementContext(fromPhase, toPhase, persisted, supplied);

  if (!fromIs && !toIs) {
    if (
      supplied.pausedFrom !== undefined ||
      supplied.settlementIrreversible !== undefined ||
      persisted.pausedFrom !== undefined ||
      persisted.settlementIrreversible !== undefined
    ) {
      rejectTransition(fromPhase, toPhase, supplied);
    }
    return { phase: toPhase };
  }

  if (fromPhase === undefined) {
    const pausedFrom = normalizePausedFrom(supplied.pausedFrom, undefined, toPhase);
    if (toPhase === "substrate-failure-paused") {
      if (pausedFrom === undefined) rejectTransition(undefined, toPhase, supplied);
      return finishPlan(toPhase, { pausedFrom, ...latched() });
    }
    if (pausedFrom !== undefined) rejectTransition(undefined, toPhase, supplied);
    return finishPlan(toPhase, latched());
  }

  if (fromIs !== toIs) rejectTransition(fromPhase, toPhase, supplied);

  const from = fromPhase as Dacs5SessionState;
  const to = toPhase as Dacs5SessionState;
  if (from === "substrate-failure-paused" && persisted.pausedFrom === undefined) {
    rejectTransition(from, to, supplied);
  }
  if (from !== "substrate-failure-paused" && persisted.pausedFrom !== undefined) {
    rejectTransition(from, to, supplied);
  }

  let pausedFrom: Dacs5ResumableSessionState | undefined;
  if (to === "substrate-failure-paused" && from !== "substrate-failure-paused") {
    pausedFrom = normalizePausedFrom(supplied.pausedFrom, from, to);
  } else if (from === "substrate-failure-paused") {
    const suppliedPaused = normalizePausedFrom(supplied.pausedFrom, from, to);
    if (suppliedPaused !== undefined && suppliedPaused !== persisted.pausedFrom) {
      rejectTransition(from, to, { pausedFrom: suppliedPaused, ...latched() });
    }
    pausedFrom = persisted.pausedFrom;
  } else if (supplied.pausedFrom !== undefined) {
    rejectTransition(from, to, supplied);
  }

  const context: Dacs5SessionTransitionContext = {
    ...(pausedFrom !== undefined ? { pausedFrom } : {}),
    ...latched(),
  };
  if (from !== to && !isDacs5SessionTransitionAllowed(from, to, context)) {
    rejectTransition(from, to, context);
  }
  return finishPlan(to, context);
}

/** DACS-5 §10.3.1 terminal-state → bundle-outcome projection. */
export function dacs5BundleOutcomeForTerminalState(
  state: Dacs5SessionState,
  errorClass?: BundlePhaseErrorClass,
): SessionOutcome | null {
  if (state === "finalised") {
    return errorClass === undefined ? "completed" : null;
  }
  if (state === "aborted-by-self" || state === "aborted-by-other") {
    return errorClass === undefined ? state : null;
  }
  if (state === "failed-substrate") {
    return errorClass === "substrate" ? "failed-substrate" : null;
  }
  if (
    state !== "vet-failed" &&
    state !== "negotiate-failed" &&
    state !== "commit-failed" &&
    state !== "settle-failed"
  ) {
    return null;
  }
  if (errorClass === "permanent" || errorClass === "transient") {
    return "failed-perm";
  }
  if (errorClass === "counterparty" || errorClass === "settlement-atomicity") {
    return "failed-counterparty";
  }
  return null;
}
