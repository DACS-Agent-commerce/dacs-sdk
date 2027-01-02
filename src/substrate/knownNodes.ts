import { DacsError } from "../errors.js";
import { isRecord } from "../internal/isRecord.js";

interface NodeRules {
  readonly commit?: string;
  readonly heights: Readonly<Partial<Record<"active" | "inactive" | "unlisted", "room-10" | "room-1" | "height-unchecked">>>;
  // Reviewed block construction and acceptance both enforce the signed payment reference height.
  readonly paymentCountsFromSignedHeight: boolean;
  readonly failedNumber: string | null;
  readonly listedHash: string | null;
}

const windowRules = Object.freeze({
  heights: Object.freeze({ active: "room-10", inactive: "room-1" }),
  failedNumber: "nonceIntegrity",
  listedHash: "nonceEnforcement",
});

// Each version names the states of referenceBlockRoom10 it reports and the
// forks from which a failed transaction uses its number or a listed hash is final.
const KNOWN_NODES = new Map<string, NodeRules>([
  ["0.9.8", Object.freeze({
    heights: Object.freeze({ unlisted: "height-unchecked" }),
    paymentCountsFromSignedHeight: false,
    failedNumber: null,
    listedHash: null,
  })],
  ["1.0.0-rc.33", Object.freeze({ ...windowRules, paymentCountsFromSignedHeight: true })],
  ["1.0.0-rc.35", Object.freeze({
    ...windowRules,
    paymentCountsFromSignedHeight: false,
    commit: "6efbaae1d337adc89009955b59585dc25bee568a",
  })],
]);

/** Live answers must supply nodeVersion. Legacy version strings can only name unpinned rows. */
export function knownNode(nodeVersion: unknown): NodeRules | undefined {
  const node: Record<string, unknown> = isRecord(nodeVersion) ? nodeVersion : { version: nodeVersion };
  const rules = typeof node.version === "string" ? KNOWN_NODES.get(node.version) : undefined;
  if (rules?.commit && (node.commit !== rules.commit || node.dirty !== false)) return;
  return rules;
}

export function windowVersion(nodeVersion: unknown): boolean {
  const heights = knownNode(nodeVersion)?.heights;
  return !!(heights?.active || heights?.inactive);
}

// Only decode durable closing IDs here. A live version string cannot stand in for a clean commit.
export function savedNodeVersion(build: unknown) {
  if (typeof build !== "string") return;
  const [version, commit, extra] = build.split("@");
  if (!version || extra !== undefined || KNOWN_NODES.get(version)?.commit !== commit) return;
  return commit === undefined ? { version } : { version, commit, dirty: false };
}

export function savedWindowBuild(build: unknown): build is string {
  return windowVersion(savedNodeVersion(build));
}

/** Only different, known closing IDs sharing the very same window rules can start a new proof. */
export function canReclose(previous: unknown, current: unknown): boolean {
  if (previous === current || !savedWindowBuild(previous) || !savedWindowBuild(current)) return false;
  return knownNode(savedNodeVersion(previous))?.heights === knownNode(savedNodeVersion(current))?.heights;
}

export function closingVersion(info: unknown): string {
  const node = isRecord(info) && isRecord(info.nodeVersion) ? info.nodeVersion : undefined;
  const rules = knownNode(node);
  const forks = isRecord(info) && isRecord(info.forks) ? info.forks : undefined;
  const room = forks?.referenceBlockRoom10;
  if (!node || typeof node.version !== "string" || !forks || !isRecord(room) || typeof room.activated !== "boolean" ||
      !rules?.heights[room.activated ? "active" : "inactive"] ||
      Object.keys(forks).some(name => name.startsWith("referenceBlockRoom") && name !== "referenceBlockRoom10")) {
    throw new DacsError("The closing block needs a known node build with an execution window");
  }
  return rules.commit ? node.version + "@" + rules.commit : node.version;
}
