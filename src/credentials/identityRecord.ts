import { types as nodeTypes } from "node:util";

import { assertDemosCciResponseBounds, parseCciRecord } from "../identity/cci.js";
import type { DemosGcrResolution } from "../identity/domainClaimVerification.js";
import { isRecord } from "../internal/isRecord.js";

const HEX_32 = /^[0-9a-f]{64}$/;
const SOCIAL_REF = /^cci-web2:(twitter|github|discord|telegram):/;
const SOCIAL_PLATFORMS = new Set(["twitter", "github", "discord", "telegram"]);
const IDENTITY_KEYS = [
  "xm",
  "web2",
  "ud",
  "pqc",
  "nomis",
  "humanpassport",
  "ethos",
  "tlsn",
  "linkedWallets",
  "linkedSocials",
] as const;
const DID_ACCOUNT_FIELDS = ["did", "primaryClaim"] as const;
const HEX_ACCOUNT_FIELDS = ["account", "address", "pubkey", "publicKey", "owner"] as const;

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function accountFieldsMatch(object: Record<string, unknown>, account: string): boolean {
  const expectedDid = `did:demos:agent:${account}`;
  for (const field of DID_ACCOUNT_FIELDS) {
    if (!hasOwn(object, field) || object[field] === undefined || object[field] === null) continue;
    if (object[field] !== expectedDid) return false;
  }
  for (const field of HEX_ACCOUNT_FIELDS) {
    if (!hasOwn(object, field) || object[field] === undefined || object[field] === null) continue;
    const value = object[field];
    if (typeof value !== "string") return false;
    const normalized = value.replace(/^0x/i, "").toLowerCase();
    if (normalized !== account) return false;
  }
  return true;
}

function hasBadEnvelope(object: Record<string, unknown>): boolean {
  if (hasOwn(object, "result") && object.result !== 200) return true;
  if (hasOwn(object, "error") && object.error !== undefined && object.error !== null) return true;
  if (hasOwn(object, "ok") && object.ok === false) return true;
  if (
    hasOwn(object, "truncated") &&
    object.truncated !== false &&
    object.truncated !== undefined &&
    object.truncated !== null
  ) {
    return true;
  }
  return false;
}

function isValidSocialEntry(entry: unknown): boolean {
  if (typeof entry === "string") return entry.trim().length > 0;
  if (!isRecord(entry)) return false;
  for (const key of ["username", "handle"] as const) {
    if (hasOwn(entry, key) && entry[key] !== undefined && entry[key] !== null) {
      if (typeof entry[key] !== "string") return false;
    }
  }
  if (hasOwn(entry, "userId") && entry.userId !== undefined && entry.userId !== null) {
    if (
      typeof entry.userId !== "string" &&
      !(typeof entry.userId === "number" && Number.isSafeInteger(entry.userId))
    ) {
      return false;
    }
  }
  return true;
}

function unwrapValidatedIdentityPayload(
  account: string,
  raw: Record<string, unknown>,
): Record<string, unknown> | null {
  let current: unknown = raw;
  for (let depth = 0; depth < 6; depth += 1) {
    if (!isRecord(current) || nodeTypes.isProxy(current)) return null;
    if (hasBadEnvelope(current) || !accountFieldsMatch(current, account)) return null;
    if (IDENTITY_KEYS.some((key) => hasOwn(current as Record<string, unknown>, key))) {
      return current;
    }
    if (hasOwn(current, "response")) {
      current = current.response;
    } else if (hasOwn(current, "data")) {
      current = current.data;
    } else {
      return null;
    }
  }
  return null;
}

function hasValidSocialSections(payload: Record<string, unknown>): boolean {
  if (hasOwn(payload, "web2") && payload.web2 !== undefined) {
    if (!isRecord(payload.web2)) return false;
    for (const [platform, entries] of Object.entries(payload.web2)) {
      if (!SOCIAL_PLATFORMS.has(platform.toLowerCase())) continue;
      if (Array.isArray(entries)) {
        if (!entries.every(isValidSocialEntry)) return false;
      } else if (!isValidSocialEntry(entries)) {
        return false;
      }
    }
  }
  if (hasOwn(payload, "linkedSocials") && payload.linkedSocials !== undefined) {
    if (!isRecord(payload.linkedSocials)) return false;
    for (const [platform, value] of Object.entries(payload.linkedSocials)) {
      if (!SOCIAL_PLATFORMS.has(platform.toLowerCase())) continue;
      if (typeof value !== "string") return false;
    }
  }
  return true;
}

/** Fixed domain-link resolver while Demos nodes cannot provide verifiable account-record proofs. */
export async function unprovenDomainLink(): Promise<DemosGcrResolution> {
  return Object.freeze({
    status: "indeterminate" as const,
    reason: "record-not-provable" as const,
  });
}

/**
 * Reads the canonical social-account claim references from one Demos node's
 * `getIdentities` response. This output is an unproven note only and never
 * proves domain ownership or account control. Returns `null` when the answer
 * cannot be read, is cut, is an error envelope, has the wrong type, or names
 * another account.
 */
export function readListedSocialLinks(
  account: string,
  raw: unknown,
): ReadonlySet<string> | null {
  if (typeof account !== "string" || !HEX_32.test(account)) {
    throw new TypeError("account must be 64 lower-case hex digits");
  }
  if (!isRecord(raw) || nodeTypes.isProxy(raw)) {
    return null;
  }
  try {
    assertDemosCciResponseBounds(raw);
    const payload = unwrapValidatedIdentityPayload(account, raw);
    if (payload === null || !hasValidSocialSections(payload)) {
      return null;
    }
    const parsed = parseCciRecord(`did:demos:agent:${account}`, raw);
    const listed = new Set<string>();
    for (const claim of parsed.web2) {
      if (claim.platform !== "domain" && SOCIAL_REF.test(claim.ref)) {
        listed.add(claim.ref);
      }
    }
    return listed;
  } catch {
    return null;
  }
}
