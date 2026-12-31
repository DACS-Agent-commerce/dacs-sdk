import { DacsError } from "../errors.js";
import { isRecord } from "../internal/isRecord.js";

interface NodeRules {
  readonly heights: Readonly<Partial<Record<"active" | "inactive" | "unlisted", "room-10" | "room-1" | "height-unchecked">>>;
  // Reviewed block construction and acceptance both enforce the signed payment reference height.
  readonly paymentCountsFromSignedHeight: boolean;
  readonly failedNumber: string | null;
  readonly listedHash: string | null;
}

// Each version names the states of referenceBlockRoom10 it reports and the
// forks from which a failed transaction uses its number or a listed hash is final.
const KNOWN_NODES = new Map<string, NodeRules>([
  ["0.9.8", Object.freeze({
    heights: Object.freeze({ unlisted: "height-unchecked" }),
    paymentCountsFromSignedHeight: false,
    failedNumber: null,
    listedHash: null,
  })],
  ["1.0.0-rc.33", Object.freeze({
    heights: Object.freeze({ active: "room-10", inactive: "room-1" }),
    paymentCountsFromSignedHeight: true,
    failedNumber: "nonceIntegrity",
    listedHash: "nonceEnforcement",
  })],
]);

/** The node rules for an exact version reported by getNetworkInfo. */
export function knownNode(version: unknown): NodeRules | undefined {
  return typeof version === "string" ? KNOWN_NODES.get(version) : undefined;
}

export function windowVersion(version: unknown): version is string {
  const heights = knownNode(version)?.heights;
  return !!(heights?.active || heights?.inactive);
}

export function closingVersion(info: unknown): string {
  const version = isRecord(info) && isRecord(info.nodeVersion) ? info.nodeVersion.version : undefined;
  const forks = isRecord(info) && isRecord(info.forks) ? info.forks : undefined;
  const room = forks?.referenceBlockRoom10;
  if (!windowVersion(version) || !forks || !isRecord(room) || typeof room.activated !== "boolean" ||
      !knownNode(version)?.heights[room.activated ? "active" : "inactive"] ||
      Object.keys(forks).some(name => name.startsWith("referenceBlockRoom") && name !== "referenceBlockRoom10")) {
    throw new DacsError("The closing block needs a known node build with an execution window");
  }
  return version;
}
