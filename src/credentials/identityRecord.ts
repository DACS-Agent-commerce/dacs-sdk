import { types as nodeTypes } from "node:util";

import { assertDemosCciResponseBounds, parseCciRecord } from "../identity/cci.js";
import type { DemosGcrResolution } from "../identity/domainClaimVerification.js";
import { isRecord } from "../internal/isRecord.js";

const HEX_32 = /^[0-9a-f]{64}$/;
const SOCIAL_REF = /^cci-web2:(twitter|github|discord|telegram):/;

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
 * cannot be read or is a non-200 envelope.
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
  if (Object.prototype.hasOwnProperty.call(raw, "result") && raw.result !== 200) {
    return null;
  }
  try {
    assertDemosCciResponseBounds(raw);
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
