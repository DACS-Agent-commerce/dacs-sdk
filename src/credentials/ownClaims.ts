import type { BundleClaim } from "../artifacts/types.js";
import { DacsError } from "../errors.js";
import { parseCciRecord } from "../identity/cci.js";
import { isCanonicalClaimReference } from "../identity/claimReference.js";
import {
  canonicalizeNativeDomainHostname,
  isCanonicalDomainHostname,
} from "../identity/domainHost.js";
import {
  DAY_SEC,
  DEFAULT_CREDENTIAL_AGE_DAYS,
} from "../ingress/v1/contract/compatibility.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { isRecord } from "../internal/isRecord.js";

const DOMAIN_LINK_NOTICE_DAYS = 14;
const DAY_MS = DAY_SEC * 1_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const HEX_32 = /^[0-9a-f]{64}$/;
const SOCIAL_REF = /^cci-web2:(twitter|github|discord|telegram):/;
const CONFLICT_PREFIX = "Demos GCR identity response contains conflicting claim ";
const MAX_HOST_DISPLAY = 64;

function conflictSentence(error: DacsError, chosen: readonly string[]): string {
  const chosenSet = new Set(chosen.filter((ref): ref is string => typeof ref === "string"));
  if (error.message.startsWith(CONFLICT_PREFIX)) {
    const ref = error.message.slice(CONFLICT_PREFIX.length);
    if (chosenSet.has(ref) && ref.startsWith("domain:")) {
      const host = ref.slice("domain:".length);
      if (isCanonicalDomainHostname(host)) {
        const shown =
          host.length <= MAX_HOST_DISPLAY
            ? host
            : `${host.slice(0, MAX_HOST_DISPLAY - 1)}…`;
        return `Your Demos account record has conflicting entries for ${shown}. Fix the link before showing it.`;
      }
    }
  }
  return "Your Demos account record has conflicting entries for a claim. Nothing from it can be shown until that is fixed.";
}

const UTC_MONTHS = Object.freeze([
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const);

export function isDisplayableTimestamp(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_DATE_MS
  );
}

/** Formats a Unix millisecond timestamp in UTC as "day month year", independent of machine time zone. */
export function formatUtcDate(timestampMs: number): string {
  const date = new Date(timestampMs);
  return `${date.getUTCDate()} ${UTC_MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

function unwrapPayload(raw: unknown): Record<string, unknown> {
  let current: unknown = raw;
  for (let depth = 0; depth < 6 && isRecord(current); depth += 1) {
    if (
      Object.prototype.hasOwnProperty.call(current, "result") &&
      current.result !== 200
    ) {
      return {};
    }
    if (
      "xm" in current ||
      "web2" in current ||
      "ud" in current ||
      "pqc" in current ||
      "nomis" in current ||
      "humanpassport" in current ||
      "ethos" in current ||
      "tlsn" in current ||
      "linkedWallets" in current ||
      "linkedSocials" in current
    ) {
      return current;
    }
    if (isRecord(current.response)) current = current.response;
    else if (isRecord(current.data)) current = current.data;
    else break;
  }
  return isRecord(current) ? current : {};
}

interface DomainLinkEntry {
  readonly hostname: string;
  readonly txHash: string;
  readonly blockNumber: number;
  readonly recordedAt: number;
}

function rawDomainHandle(entry: Record<string, unknown>): string {
  const value = entry.username ?? entry.handle ?? entry.userId;
  return typeof value === "string" ? value : "";
}

function extractDomainLinks(
  raw: unknown,
  account: string,
): Map<string, DomainLinkEntry> {
  const links = new Map<string, DomainLinkEntry>();
  const payload = unwrapPayload(raw);
  const web2 = payload.web2;
  if (!isRecord(web2)) return links;

  for (const [sourcePlatform, entries] of Object.entries(web2)) {
    if (sourcePlatform.toLowerCase() !== "domain") continue;
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      if (!isRecord(entry)) continue;
      const hostname = canonicalizeNativeDomainHostname(rawDomainHandle(entry));
      if (hostname === null) continue;
      if (entry.context !== undefined && entry.context !== "web2.domain") continue;
      if (entry.hostname !== undefined && entry.hostname !== hostname) continue;
      if (entry.account !== undefined && entry.account !== account) continue;
      const expectedProofUrl = `https://${hostname}/.well-known/demos-cci.txt`;
      if (entry.proofUrl !== undefined && entry.proofUrl !== expectedProofUrl) continue;

      const tx = entry.sourceTransaction;
      if (!isRecord(tx)) continue;
      if (typeof tx.txHash !== "string" || !HEX_32.test(tx.txHash)) continue;
      if (
        typeof tx.blockNumber !== "number" ||
        !Number.isSafeInteger(tx.blockNumber) ||
        tx.blockNumber < 0
      ) {
        continue;
      }
      if (!isDisplayableTimestamp(entry.recordedAt)) continue;

      const ref = `domain:${hostname}`;
      const candidate: DomainLinkEntry = {
        hostname,
        txHash: tx.txHash,
        blockNumber: tx.blockNumber,
        recordedAt: entry.recordedAt,
      };
      const existing = links.get(ref);
      if (
        existing === undefined ||
        candidate.recordedAt > existing.recordedAt ||
        (candidate.recordedAt === existing.recordedAt &&
          (candidate.blockNumber > existing.blockNumber ||
            (candidate.blockNumber === existing.blockNumber &&
              candidate.txHash < existing.txHash)))
      ) {
        links.set(ref, candidate);
      }
    }
  }
  return links;
}

/** The extra claims that this party has chosen to show, from its own account's record. */
export function ownCredentialClaims(input: {
  readonly account: string;
  readonly record: unknown;
  readonly chosen: readonly string[];
}): readonly BundleClaim[] {
  if (typeof input.account !== "string" || !HEX_32.test(input.account)) {
    throw new TypeError("account must be 64 lower-case hex digits");
  }
  if (!isRecord(input.record)) return Object.freeze([]);

  let parsed;
  try {
    parsed = parseCciRecord(`did:demos:agent:${input.account}`, input.record);
  } catch (error) {
    if (error instanceof DacsError && error.code === "identity.cci_claim_conflict") {
      throw new DacsError(conflictSentence(error, input.chosen), {
        code: "identity.cci_claim_conflict",
      });
    }
    return Object.freeze([]);
  }

  const socialRefs = new Set<string>();
  for (const claim of parsed.web2) {
    if (claim.platform !== "domain" && SOCIAL_REF.test(claim.ref)) {
      socialRefs.add(claim.ref);
    }
  }
  const domainLinks = extractDomainLinks(parsed.raw, input.account);

  const seen = new Set<string>();
  const claims: BundleClaim[] = [];
  for (const ref of input.chosen) {
    if (typeof ref !== "string" || seen.has(ref)) continue;
    seen.add(ref);
    if (ref.startsWith("domain:")) {
      const host = ref.slice("domain:".length);
      if (!isCanonicalDomainHostname(host)) continue;
      const link = domainLinks.get(ref);
      if (!link) continue;
      claims.push({
        ref,
        metadata: {
          demosGcrDomain: {
            context: "web2.domain",
            hostname: link.hostname,
            account: input.account,
            proofUrl: `https://${link.hostname}/.well-known/demos-cci.txt`,
            sourceTransaction: {
              txHash: link.txHash,
              blockNumber: link.blockNumber,
            },
            recordedAt: link.recordedAt,
          },
        },
      });
    } else if (SOCIAL_REF.test(ref) && isCanonicalClaimReference(ref)) {
      if (!socialRefs.has(ref)) continue;
      claims.push({ ref });
    }
  }

  return deepFreeze(claims);
}

/** What a party is told about its own domain links, one text for each link that needs something. */
export function domainLinkNotices(
  links: readonly { readonly host: string; readonly recordedAt: number | null }[],
  now: number,
): readonly string[] {
  if (!isDisplayableTimestamp(now)) {
    throw new TypeError("now must be a valid Unix timestamp in milliseconds");
  }
  const defaultAgeMs = DEFAULT_CREDENTIAL_AGE_DAYS * DAY_MS;
  const warnAtAgeMs = (DEFAULT_CREDENTIAL_AGE_DAYS - DOMAIN_LINK_NOTICE_DAYS) * DAY_MS;

  const notices: string[] = [];
  for (const link of links) {
    if (!isCanonicalDomainHostname(link.host)) {
      throw new TypeError("domain host must be a canonical hostname");
    }
    if (link.recordedAt === null || !isDisplayableTimestamp(link.recordedAt)) {
      notices.push(
        `This program couldn't read when ${link.host} was linked. A buyer who asks for a domain may refuse a link without a date.`,
      );
      continue;
    }
    const expiresAt = link.recordedAt + defaultAgeMs;
    if (!isDisplayableTimestamp(expiresAt)) {
      notices.push(
        `This program couldn't read when ${link.host} was linked. A buyer who asks for a domain may refuse a link without a date.`,
      );
      continue;
    }
    const ageMs = now - link.recordedAt;
    if (ageMs < warnAtAgeMs) continue;
    const date = formatUtcDate(expiresAt);
    const relation = ageMs <= defaultAgeMs ? "reaches" : "reached";
    notices.push(
      `Your domain link for ${link.host} ${relation} the default age limit of ${DEFAULT_CREDENTIAL_AGE_DAYS} days on ${date}. Link the domain again. A buyer may ask for a fresher link.`,
    );
  }
  return Object.freeze(notices);
}
