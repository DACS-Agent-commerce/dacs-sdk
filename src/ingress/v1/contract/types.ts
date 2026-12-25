// The types and fixed words that every check of incoming data shares. They stay local; only PROFILE-JOB-HELD
// may be sent, as a hint in the answer about a held job.

/** Why something was refused. */
export const CAUSES = Object.freeze(["invalid", "conflict", "missing", "unavailable", "unsupported", "expired", "denied"] as const);
export type Cause = (typeof CAUSES)[number];

/** Whether the refused step may already have changed something outside this process. */
export const EFFECTS = Object.freeze(["none", "possible", "known"] as const);
export type Effect = (typeof EFFECTS)[number];

/** The only thing the caller may do next. */
export const NEXT_STEPS = Object.freeze(["stop", "read-only", "wait", "fresh-consent", "new-unpaid-job", "operator"] as const);
export type NextStep = (typeof NEXT_STEPS)[number];

/** What a refusal says. It never repeats any part of the refused input. */
export interface Problem {
  readonly code: string;
  readonly cause: Cause;
  readonly effect: Effect;
  readonly next: NextStep;
  /** One sentence for a person, made only of fixed text and of names and versions this program knows. */
  readonly reason?: string;
}
export interface Refusal { readonly ok: false; readonly error: Problem }
export type Result<T> = { readonly ok: true; readonly value: T } | Refusal;

/**
 * Names of settings that say what this program trusts. A Directory answer that has a member of such a name is refused.
 * Compared without case, `-` and `_`.
 */
export const AUTHORITY_MEMBER_NAMES: readonly string[] = Object.freeze([
  "trustedNode", "trustedBlock", "trustRoot", "trustRoots", "trustSource",
]);
