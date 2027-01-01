import { types as nodeTypes } from "node:util";

import { isCanonicalDomainHostname } from "../identity/domainHost.js";
import { isRecord } from "../internal/isRecord.js";
import { formatFloorDuration } from "./ages.js";
import { isLeiClaim, leiWords, type LeiCredential } from "./lei.js";
import { formatUtcDate, isDisplayableTimestamp } from "./ownClaims.js";
import { recipePhaseSentence } from "./recipes.js";
import { credentialAt } from "./saved.js";
import {
  CREDENTIAL_REASONS,
  type CheckedCredential,
  type Credential,
  type CredentialReason,
} from "./types.js";

const HEX_32 = /^[0-9a-f]{64}$/;
const DECISIONS = new Set(["pass", "fail", "indeterminate", "error"]);
const REASONS = new Set<string>(CREDENTIAL_REASONS);

export const NOT_GIVEN = Object.freeze({
  domain: "Web domain: not given.",
  social: "Linked account (Twitter/X, GitHub, Discord, Telegram): not given.",
  lei: "Company number (LEI): not given.",
});

function canonicalDomainHost(claim: unknown): string | null {
  if (typeof claim !== "string" || !claim.startsWith("domain:")) return null;
  const host = claim.slice("domain:".length);
  return isCanonicalDomainHostname(host) ? host : null;
}

function isValidRules(
  value: unknown,
): value is { source: "in-code" | "signed"; version: number; signedBy: string | null } {
  if (!isRecord(value) || nodeTypes.isProxy(value)) return false;
  if (value.source !== "in-code" && value.source !== "signed") return false;
  if (
    typeof value.version !== "number" ||
    !Number.isSafeInteger(value.version) ||
    value.version < 1
  ) {
    return false;
  }
  if (value.signedBy === null) return value.source === "in-code";
  return typeof value.signedBy === "string" && HEX_32.test(value.signedBy);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function formatDetail(
  credential: {
    readonly limitSec: unknown;
    readonly countsUntil: unknown;
    readonly fetchedAt: unknown;
    readonly rules: unknown;
  },
  isProvenPass: boolean,
): string | null {
  const parts: string[] = [];
  if (isPositiveSafeInt(credential.limitSec)) {
    parts.push(`You accept checks up to ${formatFloorDuration(credential.limitSec)} old.`);
  }
  if (isProvenPass && isDisplayableTimestamp(credential.countsUntil)) {
    parts.push(`This one counts until ${formatUtcDate(credential.countsUntil)}.`);
  }
  if (isProvenPass && isDisplayableTimestamp(credential.fetchedAt)) {
    parts.push(
      `This program last looked at it on ${formatUtcDate(credential.fetchedAt)}. If the domain was sold since then, it doesn't show here.`,
    );
  }
  if (isValidRules(credential.rules) && credential.rules.source === "in-code") {
    parts.push(recipePhaseSentence(credential.rules.signedBy));
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

function hasValidPassDates(
  credential: {
    readonly verifiedAt: unknown;
    readonly validUntil: unknown;
    readonly countsUntil: unknown;
    readonly fetchedAt: unknown;
    readonly limitSec: unknown;
  },
  at: number,
): credential is {
  readonly verifiedAt: number;
  readonly validUntil: number;
  readonly countsUntil: number;
  readonly fetchedAt: number;
  readonly limitSec: number;
} {
  if (
    !isDisplayableTimestamp(credential.verifiedAt) ||
    !isDisplayableTimestamp(credential.validUntil) ||
    !isDisplayableTimestamp(credential.countsUntil) ||
    !isDisplayableTimestamp(credential.fetchedAt) ||
    !isDisplayableTimestamp(at) ||
    !isPositiveSafeInt(credential.limitSec)
  ) {
    return false;
  }
  const limitMs = credential.limitSec * 1_000;
  if (!Number.isSafeInteger(limitMs)) return false;
  const maxCountsUntil = credential.verifiedAt + limitMs;
  if (!Number.isSafeInteger(maxCountsUntil)) return false;
  return (
    credential.verifiedAt <= credential.fetchedAt &&
    credential.fetchedAt <= at &&
    credential.verifiedAt <= credential.validUntil &&
    credential.verifiedAt <= credential.countsUntil &&
    credential.countsUntil <= credential.validUntil &&
    credential.countsUntil <= maxCountsUntil
  );
}

/** The words for one credential at one time. `side` is the party that presented it. */
export function credentialWords(
  credential: Credential | LeiCredential,
  side: "seller" | "buyer",
  at: number,
): Readonly<{ words: string; detail: string | null }> {
  if (side !== "seller" && side !== "buyer") {
    throw new TypeError("side must be 'seller' or 'buyer'");
  }
  if (!isRecord(credential) || nodeTypes.isProxy(credential)) {
    return Object.freeze({ words: "Couldn't be checked now.", detail: null });
  }

  if (credential.standing === "claimed") {
    if (isLeiClaim(credential.claim)) {
      return Object.freeze({
        words: "Claimed only. It wasn't looked up.",
        detail: null,
      });
    }
    const base = `Claimed only. The ${side} says this is its account. There is no check for it yet.`;
    if (credential.note === "listed") {
      return Object.freeze({
        words: `${base} One Demos node lists this account for the ${side}.`,
        detail: null,
      });
    }
    if (credential.note === "not-listed") {
      return Object.freeze({
        words: `${base} The Demos node we asked doesn't list it.`,
        detail: null,
      });
    }
    return Object.freeze({ words: base, detail: null });
  }

  if (credential.standing === "checked" && isLeiClaim(credential.claim)) {
    return leiWords(credential as LeiCredential, side, at);
  }

  if (
    credential.standing !== "checked" ||
    !("rules" in credential) ||
    typeof credential.decision !== "string" ||
    !DECISIONS.has(credential.decision) ||
    typeof credential.reason !== "string" ||
    !REASONS.has(credential.reason)
  ) {
    return Object.freeze({ words: "Couldn't be checked now.", detail: null });
  }

  const checked = credential as CheckedCredential;
  const host = canonicalDomainHost(checked.claim);
  const rulesValid = isValidRules(checked.rules);
  const effective = credentialAt(
    {
      decision: checked.decision,
      reason: checked.reason as CredentialReason,
      validUntil: checked.validUntil,
      countsUntil: checked.countsUntil,
    },
    at,
  );
  const detail = formatDetail(checked, false);

  if (effective.decision === "pass") {
    if (
      host === null ||
      checked.reason !== "authenticated" ||
      checked.controlled !== true ||
      !rulesValid ||
      !hasValidPassDates(checked, at)
    ) {
      return Object.freeze({ words: "Couldn't be checked now.", detail });
    }
    const date = formatUtcDate(checked.verifiedAt);
    return Object.freeze({
      words: `Proven. ${host} was linked to this Demos account on ${date}. The Demos network checked it then.`,
      detail: formatDetail(checked, true),
    });
  }

  if (
    effective.decision === "fail" &&
    (effective.reason === "proof-out-of-date" || effective.reason === "older-than-limit")
  ) {
    if (host === null || !isDisplayableTimestamp(checked.verifiedAt)) {
      return Object.freeze({ words: "Couldn't be checked now.", detail });
    }
    const date = formatUtcDate(checked.verifiedAt);
    return Object.freeze({
      words: `Proof is out of date. ${host} was linked on ${date}. The owner has to link it again.`,
      detail,
    });
  }

  if (effective.decision === "fail") {
    if (effective.reason === "claim-malformed" || effective.reason === "check-failed") {
      return Object.freeze({
        words: "Couldn't be checked now.",
        detail,
      });
    }
    const body =
      effective.reason === "other-account"
        ? "The domain is linked to another Demos account."
        : `The proven record doesn't match what the ${side} says.`;
    return Object.freeze({
      words: `Checked, and not right. ${body}`,
      detail,
    });
  }

  const suffix =
    effective.reason === "no-longer-recorded"
      ? " The Demos record doesn't have this link any more."
      : effective.reason === "record-not-provable"
        ? " This network can't prove the link yet."
        : effective.reason === "recipe-not-usable" && rulesValid && checked.rules.signedBy === null
          ? " This program has no signed rules for this check yet."
          : "";
  return Object.freeze({
    words: `Couldn't be checked now.${suffix}`,
    detail,
  });
}
