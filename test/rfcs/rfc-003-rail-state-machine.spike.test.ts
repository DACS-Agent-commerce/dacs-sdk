/**
 * RFC 003 spike. Executable rail transition table.
 * Production modules do not import this file.
 * See docs/rfcs/rfc-003-typed-rail-state-machine.md.
 */
import { describe, expect, it } from "vitest";

import type { SettleResult } from "../../src/agent/runSessionCore.js";
import type { VerificationDecision } from "../../src/artifacts/types.js";

const RAIL_STATES = [
  "open",
  "agreement-anchored",
  "committed",
  "settling",
  "settle-indeterminate",
  "settled",
  "settle-failed",
  "aborted",
  "delivered",
  "verified",
  "verify-rejected",
] as const;

type RailState = (typeof RAIL_STATES)[number];

const RAIL_EVENTS = [
  "anchor-agreement",
  "finalize-commitment",
  "abort",
  "claim-settle",
  "settle-success",
  "settle-permanent-failure",
  "observe-indeterminate",
  "mark-delivery",
  "verify-pass",
  "verify-non-pass",
] as const;

type RailEvent = (typeof RAIL_EVENTS)[number];

const TERMINAL_STATE_LIST = [
  "settle-failed",
  "aborted",
  "verified",
  "verify-rejected",
] as const satisfies readonly RailState[];

type TerminalState = (typeof TERMINAL_STATE_LIST)[number];

const RAIL_INVARIANT_CODES = [
  "double-settle",
  "settle-after-abort",
  "settle-before-commitment",
  "settle-before-intent",
  "abort-after-settlement-started",
  "delivery-without-success",
  "double-delivery",
  "verify-before-delivery",
  "non-pass-cannot-verify",
  "agreement-out-of-order",
  "commitment-out-of-order",
  "success-is-definitive",
  "permanent-failure-is-closed",
  "duplicate-observation",
  "settle-result-mismatch",
  "verification-decision-mismatch",
  "terminal-closed",
  "snapshot-invariant",
  "malformed-command",
] as const;

type RailInvariantCode = (typeof RAIL_INVARIANT_CODES)[number];

type SettleOutcomeProof = Pick<SettleResult, "ok" | "errorClass" | "txHash">;

type NonPassDecision = Exclude<VerificationDecision, "pass">;

type RailCommand =
  | { readonly event: "anchor-agreement" }
  | { readonly event: "finalize-commitment" }
  | { readonly event: "abort" }
  | { readonly event: "claim-settle" }
  | { readonly event: "settle-success"; readonly result: SettleOutcomeProof }
  | {
      readonly event: "settle-permanent-failure";
      readonly result: SettleOutcomeProof;
    }
  | {
      readonly event: "observe-indeterminate";
      readonly result: SettleOutcomeProof;
    }
  | { readonly event: "mark-delivery" }
  | { readonly event: "verify-pass"; readonly decision: "pass" }
  | { readonly event: "verify-non-pass"; readonly decision: NonPassDecision };

interface RailFlags {
  readonly agreementAnchored: boolean;
  readonly commitmentFinalized: boolean;
  readonly settleClaimCount: 0 | 1;
  readonly settlement: "absent" | "success" | "permanent-failure" | "indeterminate";
  readonly delivered: boolean;
}

interface RailSnapshot extends RailFlags {
  readonly state: RailState;
  readonly verification: "absent" | VerificationDecision;
}

type TransitionCell =
  | { readonly effect: "allow"; readonly to: RailState }
  | { readonly effect: "forbid"; readonly code: RailInvariantCode };

type RailRow = { readonly [E in RailEvent]: TransitionCell };

type RailTransitionTable = { readonly [S in RailState]: RailRow };

class RailInvariantError extends Error {
  readonly code: RailInvariantCode;
  readonly from: RailState | undefined;
  readonly event: RailEvent | undefined;

  constructor(code: RailInvariantCode, from?: RailState, event?: RailEvent) {
    super(
      event === undefined
        ? `rail invariant ${code}`
        : `rail invariant ${code} from ${from ?? "unknown"} on ${event}`,
    );
    this.name = "RailInvariantError";
    this.code = code;
    this.from = from;
    this.event = event;
  }
}

function allow<S extends RailState>(
  to: S,
): { readonly effect: "allow"; readonly to: S } {
  return { effect: "allow", to };
}

function forbid<C extends RailInvariantCode>(
  code: C,
): { readonly effect: "forbid"; readonly code: C } {
  return { effect: "forbid", code };
}

const doubleSettle = forbid("double-settle");
const settleAfterAbort = forbid("settle-after-abort");
const settleBeforeCommitment = forbid("settle-before-commitment");
const settleBeforeIntent = forbid("settle-before-intent");
const abortAfterStart = forbid("abort-after-settlement-started");
const deliveryWithoutSuccess = forbid("delivery-without-success");
const doubleDelivery = forbid("double-delivery");
const verifyBeforeDelivery = forbid("verify-before-delivery");
const nonPassCannotVerify = forbid("non-pass-cannot-verify");
const agreementOutOfOrder = forbid("agreement-out-of-order");
const commitmentOutOfOrder = forbid("commitment-out-of-order");
const successIsDefinitive = forbid("success-is-definitive");
const permanentFailureClosed = forbid("permanent-failure-is-closed");
const duplicateObservation = forbid("duplicate-observation");
const terminalClosed = forbid("terminal-closed");

const TRANSITIONS = {
  open: {
    "anchor-agreement": allow("agreement-anchored"),
    "finalize-commitment": commitmentOutOfOrder,
    abort: allow("aborted"),
    "claim-settle": settleBeforeCommitment,
    "settle-success": settleBeforeCommitment,
    "settle-permanent-failure": settleBeforeCommitment,
    "observe-indeterminate": settleBeforeCommitment,
    "mark-delivery": deliveryWithoutSuccess,
    "verify-pass": verifyBeforeDelivery,
    "verify-non-pass": verifyBeforeDelivery,
  },
  "agreement-anchored": {
    "anchor-agreement": agreementOutOfOrder,
    "finalize-commitment": allow("committed"),
    abort: allow("aborted"),
    "claim-settle": settleBeforeCommitment,
    "settle-success": settleBeforeCommitment,
    "settle-permanent-failure": settleBeforeCommitment,
    "observe-indeterminate": settleBeforeCommitment,
    "mark-delivery": deliveryWithoutSuccess,
    "verify-pass": verifyBeforeDelivery,
    "verify-non-pass": verifyBeforeDelivery,
  },
  committed: {
    "anchor-agreement": agreementOutOfOrder,
    "finalize-commitment": commitmentOutOfOrder,
    abort: allow("aborted"),
    "claim-settle": allow("settling"),
    "settle-success": settleBeforeIntent,
    "settle-permanent-failure": settleBeforeIntent,
    "observe-indeterminate": settleBeforeIntent,
    "mark-delivery": deliveryWithoutSuccess,
    "verify-pass": verifyBeforeDelivery,
    "verify-non-pass": verifyBeforeDelivery,
  },
  settling: {
    "anchor-agreement": agreementOutOfOrder,
    "finalize-commitment": commitmentOutOfOrder,
    abort: abortAfterStart,
    "claim-settle": doubleSettle,
    "settle-success": allow("settled"),
    "settle-permanent-failure": allow("settle-failed"),
    "observe-indeterminate": allow("settle-indeterminate"),
    "mark-delivery": deliveryWithoutSuccess,
    "verify-pass": verifyBeforeDelivery,
    "verify-non-pass": verifyBeforeDelivery,
  },
  "settle-indeterminate": {
    "anchor-agreement": agreementOutOfOrder,
    "finalize-commitment": commitmentOutOfOrder,
    abort: abortAfterStart,
    "claim-settle": doubleSettle,
    "settle-success": allow("settled"),
    "settle-permanent-failure": allow("settle-failed"),
    "observe-indeterminate": duplicateObservation,
    "mark-delivery": deliveryWithoutSuccess,
    "verify-pass": verifyBeforeDelivery,
    "verify-non-pass": verifyBeforeDelivery,
  },
  settled: {
    "anchor-agreement": agreementOutOfOrder,
    "finalize-commitment": commitmentOutOfOrder,
    abort: abortAfterStart,
    "claim-settle": doubleSettle,
    "settle-success": doubleSettle,
    "settle-permanent-failure": successIsDefinitive,
    "observe-indeterminate": successIsDefinitive,
    "mark-delivery": allow("delivered"),
    "verify-pass": verifyBeforeDelivery,
    "verify-non-pass": verifyBeforeDelivery,
  },
  "settle-failed": {
    "anchor-agreement": terminalClosed,
    "finalize-commitment": terminalClosed,
    abort: terminalClosed,
    "claim-settle": doubleSettle,
    "settle-success": doubleSettle,
    "settle-permanent-failure": permanentFailureClosed,
    "observe-indeterminate": permanentFailureClosed,
    "mark-delivery": deliveryWithoutSuccess,
    "verify-pass": terminalClosed,
    "verify-non-pass": terminalClosed,
  },
  aborted: {
    "anchor-agreement": terminalClosed,
    "finalize-commitment": terminalClosed,
    abort: terminalClosed,
    "claim-settle": settleAfterAbort,
    "settle-success": settleAfterAbort,
    "settle-permanent-failure": settleAfterAbort,
    "observe-indeterminate": settleAfterAbort,
    "mark-delivery": deliveryWithoutSuccess,
    "verify-pass": terminalClosed,
    "verify-non-pass": terminalClosed,
  },
  delivered: {
    "anchor-agreement": agreementOutOfOrder,
    "finalize-commitment": commitmentOutOfOrder,
    abort: abortAfterStart,
    "claim-settle": doubleSettle,
    "settle-success": doubleSettle,
    "settle-permanent-failure": successIsDefinitive,
    "observe-indeterminate": successIsDefinitive,
    "mark-delivery": doubleDelivery,
    "verify-pass": allow("verified"),
    "verify-non-pass": allow("verify-rejected"),
  },
  verified: {
    "anchor-agreement": terminalClosed,
    "finalize-commitment": terminalClosed,
    abort: terminalClosed,
    "claim-settle": doubleSettle,
    "settle-success": doubleSettle,
    "settle-permanent-failure": successIsDefinitive,
    "observe-indeterminate": successIsDefinitive,
    "mark-delivery": doubleDelivery,
    "verify-pass": terminalClosed,
    "verify-non-pass": terminalClosed,
  },
  "verify-rejected": {
    "anchor-agreement": terminalClosed,
    "finalize-commitment": terminalClosed,
    abort: terminalClosed,
    "claim-settle": doubleSettle,
    "settle-success": doubleSettle,
    "settle-permanent-failure": successIsDefinitive,
    "observe-indeterminate": successIsDefinitive,
    "mark-delivery": doubleDelivery,
    "verify-pass": nonPassCannotVerify,
    "verify-non-pass": terminalClosed,
  },
} satisfies RailTransitionTable;

type CellOf<S extends RailState, E extends RailEvent> = (typeof TRANSITIONS)[S][E];

type AllowEvent<S extends RailState> = {
  [E in RailEvent]: CellOf<S, E> extends { readonly effect: "allow" } ? E : never;
}[RailEvent];

type TerminalExit = {
  [S in TerminalState]: AllowEvent<S>;
}[TerminalState];

type NonTerminal = Exclude<RailState, TerminalState>;

type StuckNonTerminal = {
  [S in NonTerminal]: AllowEvent<S> extends never ? S : never;
}[NonTerminal];

type Expect<T extends true> = T;

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const terminalExitsClosed: Expect<Equal<TerminalExit, never>> = true;
const noStuckNonTerminal: Expect<Equal<StuckNonTerminal, never>> = true;
const tableStatesMatch: Expect<Equal<keyof typeof TRANSITIONS, RailState>> = true;
const openExits: Expect<Equal<AllowEvent<"open">, "anchor-agreement" | "abort">> = true;
const committedExits: Expect<Equal<AllowEvent<"committed">, "claim-settle" | "abort">> = true;
const settlingExits: Expect<
  Equal<
    AllowEvent<"settling">,
    "settle-success" | "settle-permanent-failure" | "observe-indeterminate"
  >
> = true;
const settledExits: Expect<Equal<AllowEvent<"settled">, "mark-delivery">> = true;
const abortedExits: Expect<Equal<AllowEvent<"aborted">, never>> = true;

function unhandled(value: never, label: string): never {
  throw new Error(`unhandled ${label} ${String(value)}`);
}

function isTerminal(state: RailState): state is TerminalState {
  switch (state) {
    case "settle-failed":
    case "aborted":
    case "verified":
    case "verify-rejected":
      return true;
    case "open":
    case "agreement-anchored":
    case "committed":
    case "settling":
    case "settle-indeterminate":
    case "settled":
    case "delivered":
      return false;
    default:
      return unhandled(state, "rail state");
  }
}

function blankFlags(): RailFlags {
  return {
    agreementAnchored: false,
    commitmentFinalized: false,
    settleClaimCount: 0,
    settlement: "absent",
    delivered: false,
  };
}

function flagsFor(state: RailState): RailFlags {
  const anchored = {
    ...blankFlags(),
    agreementAnchored: true,
    commitmentFinalized: true,
    settleClaimCount: 1 as const,
  };
  switch (state) {
    case "open":
    case "aborted":
      return blankFlags();
    case "agreement-anchored":
      return { ...blankFlags(), agreementAnchored: true };
    case "committed":
      return { ...blankFlags(), agreementAnchored: true, commitmentFinalized: true };
    case "settling":
      return { ...anchored, settlement: "absent", delivered: false };
    case "settle-indeterminate":
      return { ...anchored, settlement: "indeterminate", delivered: false };
    case "settled":
      return { ...anchored, settlement: "success", delivered: false };
    case "settle-failed":
      return { ...anchored, settlement: "permanent-failure", delivered: false };
    case "delivered":
    case "verified":
    case "verify-rejected":
      return { ...anchored, settlement: "success", delivered: true };
    default:
      return unhandled(state, "rail state");
  }
}

function snapshotFor(
  state: RailState,
  verification: RailSnapshot["verification"],
): RailSnapshot {
  const flags = flagsFor(state);
  return Object.freeze({
    state,
    agreementAnchored: flags.agreementAnchored,
    commitmentFinalized: flags.commitmentFinalized,
    settleClaimCount: flags.settleClaimCount,
    settlement: flags.settlement,
    delivered: flags.delivered,
    verification,
  });
}

function assertRailInvariants(snapshot: RailSnapshot): void {
  const expected = flagsFor(snapshot.state);
  const flagsMatch =
    snapshot.agreementAnchored === expected.agreementAnchored &&
    snapshot.commitmentFinalized === expected.commitmentFinalized &&
    snapshot.settleClaimCount === expected.settleClaimCount &&
    snapshot.settlement === expected.settlement &&
    snapshot.delivered === expected.delivered;
  if (!flagsMatch) {
    throw new RailInvariantError("snapshot-invariant", snapshot.state);
  }
  if (snapshot.state === "verified") {
    if (snapshot.verification !== "pass") {
      throw new RailInvariantError("snapshot-invariant", snapshot.state);
    }
    return;
  }
  if (snapshot.state === "verify-rejected") {
    if (snapshot.verification === "absent" || snapshot.verification === "pass") {
      throw new RailInvariantError("snapshot-invariant", snapshot.state);
    }
    return;
  }
  if (snapshot.verification !== "absent") {
    throw new RailInvariantError("snapshot-invariant", snapshot.state);
  }
}

function trimmedTx(value: string): boolean {
  return value.length > 0 && value.trim() === value;
}

function isSuccessProof(result: SettleOutcomeProof): boolean {
  return result.ok === true && result.errorClass === undefined && trimmedTx(result.txHash);
}

function isPermanentFailureProof(result: SettleOutcomeProof): boolean {
  return (
    result.ok === false &&
    result.errorClass === "permanent" &&
    result.txHash.trim() === result.txHash
  );
}

function isIndeterminateProof(result: SettleOutcomeProof): boolean {
  return result.ok === false && result.errorClass === undefined && trimmedTx(result.txHash);
}

function isNonPassDecision(decision: VerificationDecision): decision is NonPassDecision {
  switch (decision) {
    case "fail":
    case "indeterminate":
    case "error":
      return true;
    case "pass":
      return false;
    default:
      return unhandled(decision, "verification decision");
  }
}

function assertCommandPayload(snapshot: RailSnapshot, command: RailCommand): void {
  switch (command.event) {
    case "settle-success":
      if (!isSuccessProof(command.result)) {
        throw new RailInvariantError("settle-result-mismatch", snapshot.state, command.event);
      }
      return;
    case "settle-permanent-failure":
      if (!isPermanentFailureProof(command.result)) {
        throw new RailInvariantError("settle-result-mismatch", snapshot.state, command.event);
      }
      return;
    case "observe-indeterminate":
      if (!isIndeterminateProof(command.result)) {
        throw new RailInvariantError("settle-result-mismatch", snapshot.state, command.event);
      }
      return;
    case "verify-non-pass":
      if (!isNonPassDecision(command.decision)) {
        throw new RailInvariantError(
          "verification-decision-mismatch",
          snapshot.state,
          "verify-non-pass",
        );
      }
      return;
    case "anchor-agreement":
    case "finalize-commitment":
    case "abort":
    case "claim-settle":
    case "mark-delivery":
    case "verify-pass":
      return;
    default:
      unhandled(command, "rail command");
  }
}

function verificationFor(
  to: RailState,
  command: RailCommand,
): RailSnapshot["verification"] {
  if (to === "verified") return "pass";
  if (to === "verify-rejected") {
    if (command.event !== "verify-non-pass") {
      throw new RailInvariantError("snapshot-invariant", to, command.event);
    }
    return command.decision;
  }
  return "absent";
}

function apply(snapshot: RailSnapshot, command: RailCommand): RailSnapshot {
  const cell = TRANSITIONS[snapshot.state][command.event];
  if (cell.effect === "forbid") {
    throw new RailInvariantError(cell.code, snapshot.state, command.event);
  }
  assertCommandPayload(snapshot, command);
  const next = snapshotFor(cell.to, verificationFor(cell.to, command));
  assertRailInvariants(next);
  return next;
}

function openRail(): RailSnapshot {
  const snapshot = snapshotFor("open", "absent");
  assertRailInvariants(snapshot);
  return snapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRailEvent(value: unknown): value is RailEvent {
  switch (value) {
    case "anchor-agreement":
    case "finalize-commitment":
    case "abort":
    case "claim-settle":
    case "settle-success":
    case "settle-permanent-failure":
    case "observe-indeterminate":
    case "mark-delivery":
    case "verify-pass":
    case "verify-non-pass":
      return true;
    default:
      return false;
  }
}

function isVerificationDecision(value: unknown): value is VerificationDecision {
  switch (value) {
    case "pass":
    case "fail":
    case "indeterminate":
    case "error":
      return true;
    default:
      return false;
  }
}

function readSettleProof(value: unknown): SettleOutcomeProof | undefined {
  if (!isRecord(value) || typeof value.ok !== "boolean" || typeof value.txHash !== "string") {
    return undefined;
  }
  if (value.errorClass !== undefined && value.errorClass !== "permanent") return undefined;
  if (value.errorClass === "permanent") {
    return { ok: value.ok, txHash: value.txHash, errorClass: "permanent" };
  }
  return { ok: value.ok, txHash: value.txHash };
}

function parseRailCommand(input: unknown): RailCommand {
  if (!isRecord(input) || !isRailEvent(input.event)) {
    throw new RailInvariantError("malformed-command");
  }
  switch (input.event) {
    case "anchor-agreement":
    case "finalize-commitment":
    case "abort":
    case "claim-settle":
    case "mark-delivery":
      return { event: input.event };
    case "settle-success":
    case "settle-permanent-failure":
    case "observe-indeterminate": {
      const result = readSettleProof(input.result);
      if (result === undefined) throw new RailInvariantError("malformed-command");
      return { event: input.event, result };
    }
    case "verify-pass":
      if (input.decision !== "pass") {
        throw new RailInvariantError("verification-decision-mismatch", "delivered", "verify-pass");
      }
      return { event: "verify-pass", decision: "pass" };
    case "verify-non-pass": {
      if (!isVerificationDecision(input.decision) || !isNonPassDecision(input.decision)) {
        throw new RailInvariantError(
          "verification-decision-mismatch",
          "delivered",
          "verify-non-pass",
        );
      }
      return { event: "verify-non-pass", decision: input.decision };
    }
    default:
      return unhandled(input.event, "rail event");
  }
}

interface RailPath {
  readonly states: readonly RailState[];
  readonly events: readonly RailEvent[];
}

function enumerateTerminalPaths(): readonly RailPath[] {
  const paths: RailPath[] = [];
  const walk = (
    state: RailState,
    states: readonly RailState[],
    events: readonly RailEvent[],
  ): void => {
    if (isTerminal(state)) {
      paths.push({ states, events });
      return;
    }
    let moved = false;
    for (const event of RAIL_EVENTS) {
      const cell = TRANSITIONS[state][event];
      if (cell.effect !== "allow") continue;
      if (states.includes(cell.to)) {
        throw new Error(`cycle from ${state} on ${event}`);
      }
      moved = true;
      walk(cell.to, [...states, cell.to], [...events, event]);
    }
    if (!moved) throw new Error(`non-terminal ${state} has no exit`);
  };
  walk("open", ["open"], []);
  return paths;
}

const SUCCESS_PROOF: SettleOutcomeProof = { ok: true, txHash: "tx-1" };
const PERMANENT_PROOF: SettleOutcomeProof = {
  ok: false,
  errorClass: "permanent",
  txHash: "tx-1",
};
const INDETERMINATE_PROOF: SettleOutcomeProof = { ok: false, txHash: "tx-1" };

const ANCHOR: RailCommand = { event: "anchor-agreement" };
const COMMIT: RailCommand = { event: "finalize-commitment" };
const CLAIM: RailCommand = { event: "claim-settle" };
const ABORT: RailCommand = { event: "abort" };
const SUCCESS: RailCommand = { event: "settle-success", result: SUCCESS_PROOF };
const PERMANENT: RailCommand = {
  event: "settle-permanent-failure",
  result: PERMANENT_PROOF,
};
const INDETERMINATE: RailCommand = {
  event: "observe-indeterminate",
  result: INDETERMINATE_PROOF,
};
const DELIVER: RailCommand = { event: "mark-delivery" };
const PASS: RailCommand = { event: "verify-pass", decision: "pass" };
const NON_PASS: RailCommand = { event: "verify-non-pass", decision: "fail" };

const REACH = {
  open: [],
  "agreement-anchored": [ANCHOR],
  committed: [ANCHOR, COMMIT],
  settling: [ANCHOR, COMMIT, CLAIM],
  "settle-indeterminate": [ANCHOR, COMMIT, CLAIM, INDETERMINATE],
  settled: [ANCHOR, COMMIT, CLAIM, SUCCESS],
  "settle-failed": [ANCHOR, COMMIT, CLAIM, PERMANENT],
  aborted: [ABORT],
  delivered: [ANCHOR, COMMIT, CLAIM, SUCCESS, DELIVER],
  verified: [ANCHOR, COMMIT, CLAIM, SUCCESS, DELIVER, PASS],
  "verify-rejected": [ANCHOR, COMMIT, CLAIM, SUCCESS, DELIVER, NON_PASS],
} satisfies { readonly [S in RailState]: readonly RailCommand[] };

function fold(commands: readonly RailCommand[]): RailSnapshot {
  let snapshot = openRail();
  for (const command of commands) snapshot = apply(snapshot, command);
  return snapshot;
}

function reach(state: RailState): RailSnapshot {
  return fold(REACH[state]);
}

function commandFor(event: RailEvent): RailCommand {
  switch (event) {
    case "anchor-agreement":
    case "finalize-commitment":
    case "abort":
    case "claim-settle":
    case "mark-delivery":
      return { event };
    case "settle-success":
      return { event, result: SUCCESS_PROOF };
    case "settle-permanent-failure":
      return { event, result: PERMANENT_PROOF };
    case "observe-indeterminate":
      return { event, result: INDETERMINATE_PROOF };
    case "verify-pass":
      return { event, decision: "pass" };
    case "verify-non-pass":
      return { event, decision: "fail" };
    default:
      return unhandled(event, "rail event");
  }
}

function codeOf(run: () => void): RailInvariantCode {
  try {
    run();
  } catch (error) {
    if (error instanceof RailInvariantError) return error.code;
    throw error;
  }
  throw new Error("expected RailInvariantError");
}

function isSettleFamily(event: RailEvent): boolean {
  switch (event) {
    case "claim-settle":
    case "settle-success":
    case "settle-permanent-failure":
    case "observe-indeterminate":
      return true;
    case "anchor-agreement":
    case "finalize-commitment":
    case "abort":
    case "mark-delivery":
    case "verify-pass":
    case "verify-non-pass":
      return false;
    default:
      return unhandled(event, "rail event");
  }
}

function isPostClaim(state: RailState): boolean {
  switch (state) {
    case "settling":
    case "settle-indeterminate":
    case "settled":
    case "delivered":
    case "verified":
    case "verify-rejected":
    case "settle-failed":
      return true;
    case "open":
    case "agreement-anchored":
    case "committed":
    case "aborted":
      return false;
    default:
      return unhandled(state, "rail state");
  }
}

function isSuccessState(state: RailState): boolean {
  switch (state) {
    case "settled":
    case "delivered":
    case "verified":
    case "verify-rejected":
      return true;
    case "open":
    case "agreement-anchored":
    case "committed":
    case "settling":
    case "settle-indeterminate":
    case "settle-failed":
    case "aborted":
      return false;
    default:
      return unhandled(state, "rail state");
  }
}

/**
 * Forbidden-transition rules from RFC 003, in the same order.
 * `apply` reads `TRANSITIONS`. This function is the independent check.
 */
function classifyForbidden(state: RailState, event: RailEvent): TransitionCell {
  if (state === "open" && event === "anchor-agreement") return allow("agreement-anchored");
  if (state === "open" && event === "abort") return allow("aborted");
  if (state === "agreement-anchored" && event === "finalize-commitment") {
    return allow("committed");
  }
  if (state === "agreement-anchored" && event === "abort") return allow("aborted");
  if (state === "committed" && event === "claim-settle") return allow("settling");
  if (state === "committed" && event === "abort") return allow("aborted");
  if (state === "settling" && event === "settle-success") return allow("settled");
  if (state === "settling" && event === "settle-permanent-failure") {
    return allow("settle-failed");
  }
  if (state === "settling" && event === "observe-indeterminate") {
    return allow("settle-indeterminate");
  }
  if (state === "settle-indeterminate" && event === "settle-success") return allow("settled");
  if (state === "settle-indeterminate" && event === "settle-permanent-failure") {
    return allow("settle-failed");
  }
  if (state === "settled" && event === "mark-delivery") return allow("delivered");
  if (state === "delivered" && event === "verify-pass") return allow("verified");
  if (state === "delivered" && event === "verify-non-pass") return allow("verify-rejected");

  if (state === "aborted" && isSettleFamily(event)) return forbid("settle-after-abort");
  if (
    isPostClaim(state) &&
    (event === "claim-settle" || event === "settle-success")
  ) {
    return forbid("double-settle");
  }
  if (
    (state === "open" || state === "agreement-anchored") &&
    isSettleFamily(event)
  ) {
    return forbid("settle-before-commitment");
  }
  if (state === "committed" && isSettleFamily(event)) return forbid("settle-before-intent");
  if (
    event === "abort" &&
    (state === "settling" ||
      state === "settle-indeterminate" ||
      state === "settled" ||
      state === "delivered")
  ) {
    return forbid("abort-after-settlement-started");
  }
  if (
    event === "mark-delivery" &&
    (state === "delivered" || state === "verified" || state === "verify-rejected")
  ) {
    return forbid("double-delivery");
  }
  if (event === "mark-delivery") return forbid("delivery-without-success");
  if (event === "verify-pass" && state === "verify-rejected") {
    return forbid("non-pass-cannot-verify");
  }
  if (event === "observe-indeterminate" && state === "settle-indeterminate") {
    return forbid("duplicate-observation");
  }
  if (
    isSuccessState(state) &&
    (event === "settle-permanent-failure" || event === "observe-indeterminate")
  ) {
    return forbid("success-is-definitive");
  }
  if (
    state === "settle-failed" &&
    (event === "settle-permanent-failure" || event === "observe-indeterminate")
  ) {
    return forbid("permanent-failure-is-closed");
  }
  if (
    !isTerminal(state) &&
    (event === "verify-pass" || event === "verify-non-pass")
  ) {
    return forbid("verify-before-delivery");
  }
  if (isTerminal(state)) return forbid("terminal-closed");
  if (event === "anchor-agreement") return forbid("agreement-out-of-order");
  if (event === "finalize-commitment") return forbid("commitment-out-of-order");
  throw new Error(`unclassified ${state} ${event}`);
}

const EXPECTED_PATHS: readonly (readonly RailEvent[])[] = [
  ["anchor-agreement", "finalize-commitment", "claim-settle", "settle-success", "mark-delivery", "verify-pass"],
  ["anchor-agreement", "finalize-commitment", "claim-settle", "settle-success", "mark-delivery", "verify-non-pass"],
  ["anchor-agreement", "finalize-commitment", "claim-settle", "settle-permanent-failure"],
  ["anchor-agreement", "finalize-commitment", "claim-settle", "observe-indeterminate", "settle-success", "mark-delivery", "verify-pass"],
  ["anchor-agreement", "finalize-commitment", "claim-settle", "observe-indeterminate", "settle-success", "mark-delivery", "verify-non-pass"],
  ["anchor-agreement", "finalize-commitment", "claim-settle", "observe-indeterminate", "settle-permanent-failure"],
  ["anchor-agreement", "finalize-commitment", "abort"],
  ["anchor-agreement", "abort"],
  ["abort"],
];

const EXPECTED_TERMINALS: readonly RailState[] = [
  "verified",
  "verify-rejected",
  "settle-failed",
  "verified",
  "verify-rejected",
  "settle-failed",
  "aborted",
  "aborted",
  "aborted",
];

describe("RFC 003 rail state machine", () => {
  it("keeps the transition table closed under the compiler", () => {
    expect(terminalExitsClosed).toBe(true);
    expect(noStuckNonTerminal).toBe(true);
    expect(tableStatesMatch).toBe(true);
    expect(openExits).toBe(true);
    expect(committedExits).toBe(true);
    expect(settlingExits).toBe(true);
    expect(settledExits).toBe(true);
    expect(abortedExits).toBe(true);
  });

  it("matches the RFC forbid rules on every state and event", () => {
    let allows = 0;
    let forbids = 0;
    for (const state of RAIL_STATES) {
      for (const event of RAIL_EVENTS) {
        const actual = TRANSITIONS[state][event];
        const expected = classifyForbidden(state, event);
        expect(actual, `${state} + ${event}`).toEqual(expected);
        if (actual.effect === "allow") allows += 1;
        else forbids += 1;
      }
    }
    expect(RAIL_STATES.length * RAIL_EVENTS.length).toBe(110);
    expect(allows).toBe(14);
    expect(forbids).toBe(96);
  });

  it("treats only aborted, settle-failed, verified, and verify-rejected as terminal", () => {
    const fromTable = RAIL_STATES.filter((state) =>
      RAIL_EVENTS.every((event) => TRANSITIONS[state][event].effect === "forbid"),
    );
    expect(fromTable).toEqual([...TERMINAL_STATE_LIST]);
  });

  it("walks every legal terminal path", () => {
    const pathKey = (events: readonly RailEvent[]): string => events.join(">");
    const paths = enumerateTerminalPaths();
    expect(paths).toHaveLength(9);
    expect(paths.map((path) => pathKey(path.events)).sort()).toEqual(
      EXPECTED_PATHS.map(pathKey).sort(),
    );
    for (const path of paths) {
      const seen = new Set<RailState>();
      for (const state of path.states) {
        expect(seen.has(state)).toBe(false);
        seen.add(state);
      }
    }
    EXPECTED_PATHS.forEach((events, index) => {
      const finalSnapshot = fold(events.map((event) => commandFor(event)));
      const expectedTerminal = EXPECTED_TERMINALS[index];
      expect(expectedTerminal).toBeDefined();
      expect(finalSnapshot.state).toBe(expectedTerminal);
      expect(isTerminal(finalSnapshot.state)).toBe(true);
    });
    const covered = new Set<string>();
    for (const events of EXPECTED_PATHS) {
      let state: RailState = "open";
      for (const event of events) {
        covered.add(`${state}>${event}`);
        const cell: TransitionCell = TRANSITIONS[state][event];
        if (cell.effect !== "allow") throw new Error(`expected allow ${state} ${event}`);
        state = cell.to;
      }
    }
    for (const state of RAIL_STATES) {
      for (const event of RAIL_EVENTS) {
        const cell = TRANSITIONS[state][event];
        if (cell.effect === "allow") {
          expect(covered.has(`${state}>${event}`), `${state} + ${event}`).toBe(true);
        }
      }
    }
  });

  it("reaches every state by a legal prefix", () => {
    for (const state of RAIL_STATES) {
      expect(reach(state).state).toBe(state);
      assertRailInvariants(reach(state));
    }
  });

  it("applies every allowed edge and throws RailInvariantError on every forbidden edge", () => {
    for (const state of RAIL_STATES) {
      const snapshot = reach(state);
      for (const event of RAIL_EVENTS) {
        const cell = TRANSITIONS[state][event];
        const command = commandFor(event);
        if (cell.effect === "allow") {
          const next = apply(snapshot, command);
          expect(next.state, `${state} + ${event}`).toBe(cell.to);
          assertRailInvariants(next);
          continue;
        }
        expect(codeOf(() => apply(snapshot, command)), `${state} + ${event}`).toBe(cell.code);
        let thrown: unknown;
        try {
          apply(snapshot, command);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(RailInvariantError);
        if (thrown instanceof RailInvariantError) {
          expect(thrown.from).toBe(state);
          expect(thrown.event).toBe(event);
          expect(thrown.code).toBe(cell.code);
        }
      }
    }
  });

  it("rejects a second settle", () => {
    const repeatFrom = [
      "settled",
      "delivered",
      "verified",
      "verify-rejected",
      "settle-failed",
    ] as const satisfies readonly RailState[];
    for (const state of repeatFrom) {
      const snapshot = reach(state);
      expect(codeOf(() => apply(snapshot, commandFor("claim-settle")))).toBe("double-settle");
      expect(codeOf(() => apply(snapshot, commandFor("settle-success")))).toBe("double-settle");
    }
    expect(codeOf(() => apply(reach("settling"), commandFor("claim-settle")))).toBe(
      "double-settle",
    );
    expect(
      codeOf(() => apply(reach("settle-indeterminate"), commandFor("claim-settle"))),
    ).toBe("double-settle");
  });

  it("rejects settle after abort", () => {
    const snapshot = reach("aborted");
    const settleEvents = [
      "claim-settle",
      "settle-success",
      "settle-permanent-failure",
      "observe-indeterminate",
    ] as const satisfies readonly RailEvent[];
    for (const event of settleEvents) {
      expect(codeOf(() => apply(snapshot, commandFor(event)))).toBe("settle-after-abort");
    }
  });

  it("rejects abort once a settle claim exists", () => {
    for (const state of ["settling", "settle-indeterminate", "settled", "delivered"] as const) {
      expect(codeOf(() => apply(reach(state), ABORT))).toBe("abort-after-settlement-started");
    }
  });

  it("requires a success proof to carry ok and a non-empty txHash", () => {
    const settling = reach("settling");
    expect(apply(settling, SUCCESS).state).toBe("settled");
    expect(
      codeOf(() =>
        apply(settling, { event: "settle-success", result: { ok: false, txHash: "tx-1" } }),
      ),
    ).toBe("settle-result-mismatch");
    expect(
      codeOf(() =>
        apply(settling, { event: "settle-success", result: { ok: true, txHash: "" } }),
      ),
    ).toBe("settle-result-mismatch");
    expect(
      codeOf(() =>
        apply(settling, {
          event: "settle-success",
          result: { ok: true, txHash: "tx-1", errorClass: "permanent" },
        }),
      ),
    ).toBe("settle-result-mismatch");
  });

  it("accepts a permanent failure without a txHash and rejects an ambiguous failure", () => {
    const settling = reach("settling");
    const failed = apply(settling, {
      event: "settle-permanent-failure",
      result: { ok: false, errorClass: "permanent", txHash: "" },
    });
    expect(failed.state).toBe("settle-failed");
    expect(failed.settlement).toBe("permanent-failure");
    expect(
      codeOf(() =>
        apply(settling, {
          event: "settle-permanent-failure",
          result: { ok: false, txHash: "" },
        }),
      ),
    ).toBe("settle-result-mismatch");
    expect(
      codeOf(() =>
        apply(settling, {
          event: "observe-indeterminate",
          result: { ok: false, txHash: "" },
        }),
      ),
    ).toBe("settle-result-mismatch");
    expect(
      codeOf(() =>
        apply(settling, {
          event: "observe-indeterminate",
          result: { ok: false, errorClass: "permanent", txHash: "tx-1" },
        }),
      ),
    ).toBe("settle-result-mismatch");
  });

  it("reconciles an indeterminate observation to success or permanent failure", () => {
    const pending = reach("settle-indeterminate");
    expect(pending.settlement).toBe("indeterminate");
    expect(apply(pending, SUCCESS).state).toBe("settled");
    expect(apply(pending, PERMANENT).state).toBe("settle-failed");
    expect(codeOf(() => apply(pending, INDETERMINATE))).toBe("duplicate-observation");
  });

  it("records fail, indeterminate, and error as verify-rejected", () => {
    const delivered = reach("delivered");
    const decisions = ["fail", "indeterminate", "error"] as const satisfies readonly NonPassDecision[];
    for (const decision of decisions) {
      const next = apply(delivered, { event: "verify-non-pass", decision });
      expect(next.state).toBe("verify-rejected");
      expect(next.verification).toBe(decision);
      expect(next.verification).not.toBe("pass");
    }
    const passed = apply(delivered, PASS);
    expect(passed.state).toBe("verified");
    expect(passed.verification).toBe("pass");
    expect(codeOf(() => apply(reach("verify-rejected"), PASS))).toBe("non-pass-cannot-verify");
  });

  it("rejects snapshots whose fields disagree with the state", () => {
    const illegal: readonly RailSnapshot[] = [
      { ...reach("verified"), verification: "indeterminate" },
      { ...reach("aborted"), settlement: "success", settleClaimCount: 1 },
      { ...reach("settled"), settleClaimCount: 0, settlement: "absent" },
      { ...reach("verify-rejected"), verification: "pass" },
      { ...reach("open"), agreementAnchored: true },
      { ...reach("delivered"), settlement: "permanent-failure" },
      { ...reach("settle-indeterminate"), settlement: "success" },
    ];
    for (const snapshot of illegal) {
      expect(codeOf(() => assertRailInvariants(snapshot))).toBe("snapshot-invariant");
    }
    expect(reach("verified").verification).toBe("pass");
    expect(reach("aborted").settlement).toBe("absent");
    expect(reach("aborted").settleClaimCount).toBe(0);
  });

  it("parses unknown commands at the boundary", () => {
    expect(parseRailCommand({ event: "abort" })).toEqual(ABORT);
    expect(parseRailCommand({ event: "settle-success", result: SUCCESS_PROOF })).toEqual(SUCCESS);
    expect(codeOf(() => parseRailCommand({ event: "pay-again" }))).toBe("malformed-command");
    expect(codeOf(() => parseRailCommand({ event: "verify-pass", decision: "fail" }))).toBe(
      "verification-decision-mismatch",
    );
    expect(codeOf(() => parseRailCommand({ event: "verify-non-pass", decision: "pass" }))).toBe(
      "verification-decision-mismatch",
    );
    expect(
      codeOf(() => parseRailCommand({ event: "settle-success", result: { ok: true } })),
    ).toBe("malformed-command");
  });
});
