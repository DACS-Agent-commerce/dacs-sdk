import { types as nodeTypes } from "node:util";

import {
  CREDENTIAL_AGE_DAYS,
  DAY_SEC,
  DEFAULT_CREDENTIAL_AGE_DAYS,
  type CredentialAgeDays,
} from "../ingress/v1/contract/compatibility.js";
import { refusalsOf, type RefusalWords } from "../ingress/v1/contract/refusals.js";
import type { Result } from "../ingress/v1/contract/types.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import type { AgeLimits } from "./types.js";

/** Refusal words for requirements and credential age settings. */
export const REQUIREMENT_REFUSALS: RefusalWords = deepFreeze({
  "REQUIREMENT-NOT-OFFERED": ["unsupported", "stop"], // asks for something this program can't check now
  "REQUIREMENT-AGE-NOT-OFFERED": ["invalid", "stop"], // an age that isn't one of the six, or longer than the recipe allows
  "REQUIREMENT-MALFORMED": ["invalid", "stop"], // not the Standard's form
  "REQUIREMENT-WEAKER": ["conflict", "stop"], // a member of the base is missing
});

export const requirementRefusal = refusalsOf(REQUIREMENT_REFUSALS);

/** How old a credential check may be, in days. `domain` and `lei` are null while they follow `all`. */
export interface AgeSetting {
  readonly all: CredentialAgeDays;
  readonly domain: CredentialAgeDays | null;
  readonly lei: CredentialAgeDays | null;
}

/** Nobody chose: 90 days for all, nothing apart. The same on the buyer's and the seller's side. */
export const DEFAULT_AGES: Readonly<AgeSetting> = deepFreeze({
  all: DEFAULT_CREDENTIAL_AGE_DAYS,
  domain: null,
  lei: null,
});

const ALLOWED_KEYS = new Set(["all", "domain", "lei"]);
const ALLOWED_AGES = new Set<number>(CREDENTIAL_AGE_DAYS);
const MAX_AGE_DAYS = CREDENTIAL_AGE_DAYS[CREDENTIAL_AGE_DAYS.length - 1]!;
const AGE_LIST_TEXT = `${CREDENTIAL_AGE_DAYS.slice(0, -1).join(", ")} or ${MAX_AGE_DAYS}`;
const UNKNOWN_PART_REASON = "This age setting has a part that this program doesn't know.";

const HOUR_SEC = 3_600;

function daysText(days: number): string {
  return days === 1 ? "1 day" : `${days} days`;
}

/** Formats a positive whole number of seconds as exact days, hours, or seconds. */
export function formatExactDuration(seconds: number): string {
  if (seconds % DAY_SEC === 0) return daysText(seconds / DAY_SEC);
  if (seconds % HOUR_SEC === 0) {
    const hours = seconds / HOUR_SEC;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

/** Formats a positive whole number of seconds rounded down to one unit, never "0 days". */
export function formatFloorDuration(seconds: number): string {
  if (seconds >= DAY_SEC) return daysText(Math.floor(seconds / DAY_SEC));
  if (seconds >= HOUR_SEC) {
    const hours = Math.floor(seconds / HOUR_SEC);
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

function isAllowedAge(value: unknown): value is CredentialAgeDays {
  return typeof value === "number" && ALLOWED_AGES.has(value);
}

function refuseAgeValue(value: unknown): Result<never> {
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    !Object.is(value, -0) &&
    value >= 0 &&
    value <= 99_999
  ) {
    if (value > MAX_AGE_DAYS) {
      return requirementRefusal(
        "REQUIREMENT-AGE-NOT-OFFERED",
        `${value} days can't be chosen. The longest is ${MAX_AGE_DAYS} days.`,
      );
    }
    return requirementRefusal(
      "REQUIREMENT-AGE-NOT-OFFERED",
      `${value} days can't be chosen. Choose ${AGE_LIST_TEXT} days.`,
    );
  }
  return requirementRefusal(
    "REQUIREMENT-AGE-NOT-OFFERED",
    `This age can't be chosen. Choose ${AGE_LIST_TEXT} days.`,
  );
}

/** Reads a setting from a page, a command or a file. Any other value is refused with a reason, never changed. */
export function readAgeSetting(value: unknown): Result<Readonly<AgeSetting>> {
  if (value === undefined) return deepFreeze({ ok: true, value: DEFAULT_AGES });
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    nodeTypes.isProxy(value)
  ) {
    return requirementRefusal("REQUIREMENT-AGE-NOT-OFFERED", UNKNOWN_PART_REASON);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return requirementRefusal("REQUIREMENT-AGE-NOT-OFFERED", UNKNOWN_PART_REASON);
  }

  const keys = Reflect.ownKeys(value);
  if (keys.length === 0) return deepFreeze({ ok: true, value: DEFAULT_AGES });
  if (keys.length > ALLOWED_KEYS.size) {
    return requirementRefusal("REQUIREMENT-AGE-NOT-OFFERED", UNKNOWN_PART_REASON);
  }

  const fields = new Map<string, unknown>();
  for (const key of keys) {
    if (typeof key !== "string" || !ALLOWED_KEYS.has(key)) {
      return requirementRefusal("REQUIREMENT-AGE-NOT-OFFERED", UNKNOWN_PART_REASON);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      return requirementRefusal("REQUIREMENT-AGE-NOT-OFFERED", UNKNOWN_PART_REASON);
    }
    fields.set(key, descriptor.value);
  }

  const allRaw = fields.has("all") ? fields.get("all") : DEFAULT_CREDENTIAL_AGE_DAYS;
  if (!isAllowedAge(allRaw)) return refuseAgeValue(allRaw);

  let domain: CredentialAgeDays | null = null;
  if (fields.has("domain")) {
    const domainRaw = fields.get("domain");
    if (domainRaw !== null) {
      if (!isAllowedAge(domainRaw)) return refuseAgeValue(domainRaw);
      domain = domainRaw;
    }
  }

  let lei: CredentialAgeDays | null = null;
  if (fields.has("lei")) {
    const leiRaw = fields.get("lei");
    if (leiRaw !== null) {
      if (!isAllowedAge(leiRaw)) return refuseAgeValue(leiRaw);
      lei = leiRaw;
    }
  }

  return deepFreeze({
    ok: true,
    value: {
      all: allRaw,
      domain,
      lei,
    },
  });
}

/** The limits in seconds: `domain ?? all` and `lei ?? all`, times 86,400. */
export function ageLimits(ages: Readonly<AgeSetting>): Readonly<AgeLimits> {
  return Object.freeze({
    domain: (ages.domain ?? ages.all) * DAY_SEC,
    lei: (ages.lei ?? ages.all) * DAY_SEC,
  });
}

/** The setting in plain words, with what is given up. `demandable` is false until something can be demanded. */
export function ageWords(ages: Readonly<AgeSetting>, demandable: boolean): readonly string[] {
  const lines: string[] = [
    `Accept credential checks up to ${daysText(ages.all)} old. Shorter is safer; longer means fewer checks.`,
  ];
  if (ages.domain !== null) {
    lines.push(`Web domain: up to ${daysText(ages.domain)}.`);
  }
  if (ages.lei !== null) {
    lines.push(
      demandable
        ? `Company number (LEI): up to ${daysText(ages.lei)}.`
        : `Company number (LEI): up to ${daysText(ages.lei)}. It isn't looked up yet.`,
    );
  }
  lines.push("A credential that was withdrawn or sold within this time can still show as proven.");
  if (!demandable) {
    lines.push("For now this only changes what you see. It can't stop a purchase yet.");
  }
  lines.push("A change counts for new purchases only.");
  return Object.freeze(lines);
}
