import { phaseOneWire } from "../wire/revision.js";
import { isRecord } from "../internal/isRecord.js";
import { DACS_STANDARD_PIN, VERSION } from "../version.js";
import { PAY_D402_AVAILABILITY } from "../rails/index.js";
import { readBoundedDemosJson } from "../rails/demosRpc.js";
import { capture } from "../ingress/v1/bytes/capture.js";
import type { Cause, NextStep } from "../ingress/v1/contract/types.js";
import { profileGate } from "../ingress/v1/profile/gate.js";
import {
  MODULE_NAMES, PHASE1_MODULE_VERSIONS, PHASE1_POLICY, PHASE1_RECORD_WRITES,
  type ModuleVersions, type Profile,
} from "../ingress/v1/profile/policy.js";
import {
  TP1_APPROVED_IDENTITY_RECORD, TP1_PROFILE_ID, TP1_PROFILE_REVISION, TP1_REFUSED_CHAIN_IDENTITIES, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES,
} from "../wire/profile.js";
import nodeBuildPin from "../substrate/demosNodeBuild.json" with { type: "json" };
import { readFileSync } from "node:fs";

export type DoctorStatus = "pass" | "warn" | "fail" | "skip" | "blocked" | "unsupported";
export type DoctorMode = "offline" | "read-only";

export interface DoctorProfileRefusal {
  readonly code: string;
  readonly cause: Cause;
  readonly effect: "none";
  readonly next: NextStep;
  readonly field?: string;
}

export interface DoctorProfileSummary {
  readonly id: string;
  readonly revision: string;
  readonly standardRevision: string;
  readonly versions: Readonly<Record<string, string>>;
  readonly state: "candidate" | "qualified-testnet" | "refused";
  readonly enabled: boolean;
  readonly refusal?: DoctorProfileRefusal;
}

export interface DoctorProfileInput {
  readonly id?: unknown;
  readonly revision?: unknown;
  readonly standardRevision?: unknown;
  readonly documentVersions?: unknown;
  readonly chainIdentity?: unknown;
  readonly policyDigest?: unknown;
  readonly enabled?: unknown;
}

export interface DoctorCheck {
  id: string;
  status: DoctorStatus;
  summary: string;
  detail?: string;
  remediation?: string;
  data?: Record<string, unknown>;
}

export interface DoctorReport {
  tool: "dacs-doctor";
  sdkVersion: string;
  generatedAt: string;
  mode: DoctorMode;
  profile?: DoctorProfileSummary;
  checks: DoctorCheck[];
  exitCode: number;
}

export interface DoctorAdapter {
  connect(): Promise<void>;
  getAddress(): string;
}

export interface DoctorOptions {
  json?: boolean;
  offline?: boolean;
  rpc?: string;
  walletSecret?: string;
  rail?: string;
  now?: () => Date;
  nodeVersion?: string;
  adapterFactory?: (config: { rpc: string; secret?: string }) => DoctorAdapter;
  /** Fetch used for the node build read; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Optional local profile settings to compare against the compiled active profile. Never overrides it. */
  profile?: DoctorProfileInput;
  /** Optional peer profile input evaluated by the profile gate. */
  peerProfile?: Uint8Array;
  /** Optional pair/list of local component policy digests; any disagreement refuses with next="operator". */
  localPolicyDigests?: readonly unknown[];
  /** When true, asks whether the active profile may be enabled for live use; a candidate profile refuses. */
  enable?: boolean;
  /** Optional kind label when evaluating an ingress record kind; unread kinds report status "unsupported". */
  profileKind?: string;
}

const RUNTIME_NODE = "runtime.node";
const PROFILE_ACTIVE = "profile.active";
const RPC_REACHABLE = "rpc.reachable";
const SUBSTRATE_ADAPTER_LOAD = "substrate.adapter-load";
const NODE_BUILD = "node.build";
const NODE_BUILD_UNKNOWN_SUMMARY = "node build unknown (no build RPC)";
const NODE_BUILD_TIMEOUT_MS = 5_000;
const NODE_BUILD_MAX_BYTES = 4 * 1024;
const COMMIT_SHA_SUFFIX_RE = /([0-9a-f]{40})$/i;
/** The Node range `supportsNode` enforces; the package engines admit a wider range for installation. */
const SUPPORTED_NODE_RANGE = "^22.22.2 || ^24.15.0";
const SUPPORTED_PROFILE_KINDS = new Set(["profile"]);
const PROFILE_INPUT_KEYS = new Set(["id", "revision", "standardRevision", "documentVersions", "chainIdentity", "policyDigest", "enabled"]);
const VISIBLE_ASCII_RE = /^[!-~]{1,160}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const REFUSED_CHAIN_IDENTITIES = new Set([...TP1_REFUSED_CHAIN_IDENTITIES, ...TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES, ...PHASE1_POLICY.refusedChainIdentities]);
const PROFILE_REMEDIATION: Readonly<Record<NextStep, string>> = {
  stop: "Stop until local settings and peer profile match this SDK's active profile.",
  "read-only": "Continue in read-only mode only; do not start a new purchase.",
  wait: "Wait for the blocking condition to clear before retrying.",
  "fresh-consent": "Obtain fresh consent before retrying.",
  "new-unpaid-job": "Start a new unpaid job under the active profile.",
  operator: "Have the operator align the local profile and policy settings with this SDK.",
};

function check(
  id: string,
  status: DoctorStatus,
  summary: string,
  extra: Omit<DoctorCheck, "id" | "status" | "summary"> = {},
): DoctorCheck {
  return { id, status, summary, ...extra };
}

function parseNodeVersion(version: string): { major: number; minor: number; patch: number } | null {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return match
    ? {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
      }
    : null;
}

function supportsNode(version: string): boolean {
  const parsed = parseNodeVersion(version);
  if (!parsed) return false;
  if (parsed.major === 22) {
    return parsed.minor > 22 || (parsed.minor === 22 && parsed.patch >= 2);
  }
  if (parsed.major === 24) {
    return parsed.minor >= 15;
  }
  return false;
}

interface PackageMetadata {
  type?: unknown;
}

function packageMetadata(): PackageMetadata | null {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    return JSON.parse(raw) as PackageMetadata;
  } catch {
    return null;
  }
}

function packageType(pkg: PackageMetadata | null): string | null {
  return typeof pkg?.type === "string" ? pkg.type : null;
}

export function redactSecret(secret: string): string {
  return secret ? "[redacted]" : "";
}

export function redactRpcUrl(rpc: string): string {
  try {
    const url = new URL(rpc);
    const pathname = url.pathname && url.pathname !== "/" ? "/[redacted]" : url.pathname;
    return `${url.protocol}//${url.host}${pathname}${url.search ? "?[redacted]" : ""}${
      url.hash ? "#[redacted]" : ""
    }`;
  } catch {
    return "[redacted-invalid-rpc-url]";
  }
}

export function sanitizeText(raw: string, secrets: Array<string | undefined> = []): string {
  let out = raw;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

export function rpcSensitiveNeedles(rpc?: string): string[] {
  if (!rpc) return [];
  const decoded = (value: string): string[] => {
    try {
      const out = decodeURIComponent(value);
      return out === value ? [value] : [value, out];
    } catch {
      return [value];
    }
  };
  try {
    const url = new URL(rpc);
    const searchParts = [...url.searchParams.entries()].flatMap(([key, value]) => [
      ...decoded(key),
      ...decoded(value),
    ]);
    return [
      rpc,
      url.username,
      url.password,
      ...url.pathname.split("/").filter((part) => part.length > 0).flatMap(decoded),
      url.search.startsWith("?") ? url.search.slice(1) : url.search,
      ...searchParts,
      url.hash.startsWith("#") ? url.hash.slice(1) : url.hash,
    ].flatMap(decoded).filter((part) => part.length > 0);
  } catch {
    return [rpc];
  }
}

/**
 * Drop control, format, line-separator and paragraph-separator characters (Unicode
 * categories Cc, Cf, Zl and Zp) from text that comes from a node reply.
 */
function stripControlChars(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
}

function sanitizeError(err: unknown, secrets: Array<string | undefined> = []): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeText(raw, secrets);
}

function exitCodeFor(checks: DoctorCheck[]): number {
  if (checks.some((c) => (c.status === "fail" && c.id !== RPC_REACHABLE) || c.status === "unsupported")) return 1;
  if (checks.some((c) => c.id === RPC_REACHABLE && c.status === "fail")) return 3;
  if (checks.some((c) => c.status === "blocked")) return 5;
  return 0;
}

interface ActiveProfileDescriptor {
  readonly id: string;
  readonly revision: string;
  readonly enabled: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function profileRefusal(
  active: ActiveProfileDescriptor,
  refusal: DoctorProfileRefusal,
  status: "fail" | "unsupported" = "fail",
): { readonly summary: DoctorProfileSummary; readonly check: DoctorCheck; readonly passed: boolean } {
  const summary: DoctorProfileSummary = {
    id: active.id, revision: active.revision, standardRevision: DACS_STANDARD_PIN,
    versions: PHASE1_MODULE_VERSIONS, state: "refused", enabled: false, refusal,
  };
  const detail = `code=${refusal.code} cause=${refusal.cause} effect=none next=${refusal.next}${refusal.field ? ` field=${refusal.field}` : ""}`;
  const data = summary as unknown as Record<string, unknown>;
  return status === "unsupported"
    ? { summary, check: check(PROFILE_ACTIVE, "unsupported", "Profile kind is unsupported in this release", { detail, data }), passed: false }
    : { summary, check: check(PROFILE_ACTIVE, "fail", `Profile refused (${refusal.code})`, { detail, remediation: PROFILE_REMEDIATION[refusal.next], data }), passed: false };
}

function checkLocalProfileBlock(
  input: unknown,
  active: ActiveProfileDescriptor,
  expectedPolicyDigest: string | undefined,
): DoctorProfileRefusal | null {
  const invalid = (field: string): DoctorProfileRefusal => ({ code: "seller_config_invalid", cause: "invalid", effect: "none", next: "stop", field });
  const conflict = (code: string, field: string, next: NextStep = "stop"): DoctorProfileRefusal => ({ code, cause: "conflict", effect: "none", next, field });
  if (!isPlainObject(input) || Object.keys(input).some((k) => !PROFILE_INPUT_KEYS.has(k))) return invalid("profile");
  const get = (key: string): unknown => (Object.hasOwn(input, key) ? input[key] : undefined);
  const strFields: readonly [string, RegExp][] = [
    ["id", VISIBLE_ASCII_RE], ["revision", VISIBLE_ASCII_RE], ["standardRevision", HEX40_RE],
  ];
  for (const [key, re] of strFields) {
    const val = get(key);
    if (val !== undefined && (typeof val !== "string" || !re.test(val))) return invalid(`profile.${key}`);
  }
  const documentVersions = get("documentVersions");
  if (documentVersions !== undefined) {
    const ok = isPlainObject(documentVersions)
      && Object.keys(documentVersions).length === MODULE_NAMES.length
      && MODULE_NAMES.every((name) => Object.hasOwn(documentVersions, name) && typeof documentVersions[name] === "string" && VISIBLE_ASCII_RE.test(documentVersions[name]));
    if (!ok) return invalid("profile.documentVersions");
  }
  for (const key of ["chainIdentity", "policyDigest"]) {
    const val = get(key);
    if (val !== undefined && (typeof val !== "string" || !HEX64_RE.test(val))) return invalid(`profile.${key}`);
  }
  const enabled = get("enabled");
  if (enabled !== undefined && typeof enabled !== "boolean") return invalid("profile.enabled");

  const id = get("id"), revision = get("revision"), standardRevision = get("standardRevision");
  const chainIdentity = get("chainIdentity") as string | undefined;
  const policyDigest = get("policyDigest") as string | undefined;
  if (id !== undefined && id !== active.id) return conflict("profile_id_mismatch", "profile.id");
  if (revision !== undefined && revision !== active.revision) return conflict("profile_revision_mismatch", "profile.revision");
  if (standardRevision !== undefined && standardRevision !== DACS_STANDARD_PIN) return conflict("profile_standard_revision_mismatch", "profile.standardRevision");
  if (documentVersions !== undefined && MODULE_NAMES.some((name) => (documentVersions as Record<string, string>)[name] !== PHASE1_MODULE_VERSIONS[name])) {
    return conflict("profile_versions_mismatch", "profile.documentVersions");
  }
  if (chainIdentity !== undefined && (REFUSED_CHAIN_IDENTITIES.has(chainIdentity) || chainIdentity !== TP1_APPROVED_IDENTITY_RECORD.chainIdentity)) {
    return conflict("profile_chain_mismatch", "profile.chainIdentity");
  }
  if (policyDigest !== undefined && expectedPolicyDigest !== undefined && policyDigest !== expectedPolicyDigest) {
    return conflict("profile_policy_mismatch", "profile.policyDigest", "operator");
  }
  if (enabled === true && !active.enabled) {
    return { code: "PROFILE-CANDIDATE-NOT-ENABLED", cause: "denied", effect: "none", next: "stop", field: "profile.enabled" };
  }
  return null;
}

type ProfileOptions = Pick<DoctorOptions, "profile" | "peerProfile" | "localPolicyDigests" | "enable" | "profileKind">;

export function doctorProfileRequested(options: ProfileOptions): boolean {
  return phaseOneWire || options.profile !== undefined || options.peerProfile !== undefined ||
    options.localPolicyDigests !== undefined || options.enable !== undefined || options.profileKind !== undefined;
}

export function evaluateDoctorProfile(
  options: ProfileOptions,
  testActiveProfile?: Readonly<{ id: string; revision: string; enabled: boolean }>,
): { readonly summary: DoctorProfileSummary; readonly check: DoctorCheck; readonly passed: boolean } {
  const active: ActiveProfileDescriptor = testActiveProfile ?? {
    id: TP1_PROFILE_ID,
    revision: TP1_PROFILE_REVISION,
    enabled: PHASE1_POLICY.declared.some((e) => e.id === TP1_PROFILE_ID && e.revision === TP1_PROFILE_REVISION),
  };

  if (options.profileKind !== undefined && (typeof options.profileKind !== "string" || !SUPPORTED_PROFILE_KINDS.has(options.profileKind))) {
    return profileRefusal(active, { code: "unsupported-kind", cause: "unsupported", effect: "none", next: "stop" }, "unsupported");
  }

  let expectedPolicyDigest: string | undefined;
  if (options.localPolicyDigests !== undefined) {
    if (!Array.isArray(options.localPolicyDigests) || !options.localPolicyDigests.every((d) => typeof d === "string" && HEX64_RE.test(d))) {
      return profileRefusal(active, { code: "profile_policy_invalid", cause: "invalid", effect: "none", next: "operator" });
    }
    const digests = new Set(options.localPolicyDigests as string[]);
    if (digests.size > 1) return profileRefusal(active, { code: "profile_policy_mismatch", cause: "conflict", effect: "none", next: "operator" });
    if (digests.size === 1) expectedPolicyDigest = options.localPolicyDigests[0] as string;
  }

  if (options.profile !== undefined) {
    const localRefusal = checkLocalProfileBlock(options.profile, active, expectedPolicyDigest);
    if (localRefusal !== null) return profileRefusal(active, localRefusal);
  }

  if (options.peerProfile !== undefined) {
    const captured = capture(options.peerProfile);
    if (!captured.ok) {
      return profileRefusal(active, { code: captured.error.code, cause: captured.error.cause, effect: "none", next: captured.error.next });
    }
    const expected: Profile = {
      id: active.id, revision: active.revision, base: DACS_STANDARD_PIN,
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
      modules: PHASE1_MODULE_VERSIONS as ModuleVersions,
      recordWrites: PHASE1_RECORD_WRITES,
    };
    const peerRes = profileGate.checkPeer(captured.value, expected);
    if (!peerRes.ok) {
      return profileRefusal(active, { code: peerRes.error.code, cause: peerRes.error.cause, effect: "none", next: peerRes.error.next });
    }
  }

  if (options.enable === true && !active.enabled) {
    return profileRefusal(active, { code: "PROFILE-CANDIDATE-NOT-ENABLED", cause: "denied", effect: "none", next: "stop" });
  }

  const summary: DoctorProfileSummary = {
    id: active.id, revision: active.revision, standardRevision: DACS_STANDARD_PIN,
    versions: PHASE1_MODULE_VERSIONS,
    state: active.enabled ? "qualified-testnet" : "candidate",
    enabled: active.enabled,
  };
  const label = active.enabled ? "Active profile is qualified-testnet (enabled)" : "Active profile is candidate (not enabled)";
  return {
    summary,
    check: check(PROFILE_ACTIVE, active.enabled ? "pass" : "warn", label, { data: summary as unknown as Record<string, unknown> }),
    passed: true,
  };
}

async function defaultAdapterFactory(config: {
  rpc: string;
  secret?: string;
}): Promise<DoctorAdapter> {
  const { DemosAdapter } = await import("../substrate/index.js");
  return new DemosAdapter(config);
}

interface NodeBuildReply {
  version: string | undefined;
  commitSha: string;
}

/**
 * Read the node build from `GET <rpc origin>/version` (redirects are not followed).
 * The caller only uses it for RPC URLs that are a bare origin: no path, query or credentials.
 * Bytes are limited before decoding and the whole read stops at a short deadline.
 * Throws with the real cause (HTTP status, timeout, byte limit, bad JSON) when the
 * reply is not usable; the commit must end in a 40-hex sha or the reply is refused.
 */
async function readNodeBuild(rpc: string, fetchImpl: typeof fetch): Promise<NodeBuildReply> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error("node build read timed out");
      reject(error);
      controller.abort(error);
    }, NODE_BUILD_TIMEOUT_MS);
  });
  const read = async (): Promise<NodeBuildReply> => {
    const response = await fetchImpl(`${new URL(rpc).origin}/version`, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`node /version redirected (HTTP ${response.status}), so it is not tied to the RPC backend`);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`node /version returned HTTP ${response.status}`);
    }
    let reply: unknown;
    try {
      reply = await readBoundedDemosJson(response, NODE_BUILD_MAX_BYTES, controller.signal);
    } catch (err) {
      // A deadline that fires mid-body can surface as a truncated-JSON error.
      if (controller.signal.aborted) throw controller.signal.reason;
      // Never pass on the parse error: it quotes bytes of the reply.
      if (err instanceof SyntaxError) throw new Error("version reply is not JSON");
      throw err;
    }
    const fields = typeof reply === "object" && reply !== null && !Array.isArray(reply)
      ? (reply as { version?: unknown; commit?: unknown })
      : {};
    const commitSha = typeof fields.commit === "string"
      ? COMMIT_SHA_SUFFIX_RE.exec(fields.commit)?.[1]?.toLowerCase()
      : undefined;
    if (commitSha === undefined) {
      throw new Error("node /version reply has no commit ending in a 40-hex sha");
    }
    return {
      version: typeof fields.version === "string" ? stripControlChars(fields.version) : undefined,
      commitSha,
    };
  };
  try {
    return await Promise.race([read(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Compare the node's build to the pin: `pass` on a match, `warn` on a difference, `skip` when unknown. */
async function nodeBuildCheck(
  rpc: string,
  fetchImpl: typeof fetch,
  secrets: Array<string | undefined>,
): Promise<DoctorCheck> {
  let build: NodeBuildReply;
  try {
    // `/version` is on the origin; with a routed RPC URL it may be a different backend.
    const { pathname, search, username, password } = new URL(rpc);
    if ((pathname !== "" && pathname !== "/") || search !== "") {
      return check(NODE_BUILD, "skip", NODE_BUILD_UNKNOWN_SUMMARY, {
        detail: "The RPC URL is routed (it has a path or query), so the origin's /version may come from a different backend; no request was made.",
      });
    }
    // The origin drops user information, so the build may belong to another backend.
    if (username !== "" || password !== "") {
      return check(NODE_BUILD, "skip", NODE_BUILD_UNKNOWN_SUMMARY, {
        detail: "The RPC URL has credentials, which the origin's /version request would drop, so the build may come from a different backend; no request was made.",
      });
    }
    build = await readNodeBuild(rpc, fetchImpl);
  } catch (err) {
    // fetch reports refused, DNS and TLS failures only as the cause of "fetch failed".
    const cause = err instanceof Error && err.cause !== undefined
      ? `: ${sanitizeError(err.cause, secrets)}`
      : "";
    return check(NODE_BUILD, "skip", NODE_BUILD_UNKNOWN_SUMMARY, {
      detail: stripControlChars(`${sanitizeError(err, secrets)}${cause}`),
    });
  }
  const data = { version: build.version, commit: build.commitSha, pinned: nodeBuildPin.commitSha };
  return build.commitSha === nodeBuildPin.commitSha
    ? check(NODE_BUILD, "pass", "Node build matches the pinned build", { data })
    : check(NODE_BUILD, "warn", "Node build differs from the pinned build", {
        data,
        remediation: `This node runs a different build than the one this SDK was tested against (${nodeBuildPin.repository}). Nothing to change if calls work; if node discovery or calls fail, report it with this check's output.`,
      });
}

export function runDoctor(options: DoctorOptions & (
  { profile: DoctorProfileInput } | { peerProfile: Uint8Array } | { localPolicyDigests: readonly unknown[] } |
  { enable: boolean } | { profileKind: string }
)): Promise<DoctorReport & { profile: DoctorProfileSummary }>;
export function runDoctor(options?: DoctorOptions): Promise<DoctorReport>;
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const generatedAt = (options.now?.() ?? new Date()).toISOString();
  const nodeVersion = options.nodeVersion ?? process.version;
  const nodeSupported = supportsNode(nodeVersion);
  const pkg = packageMetadata();
  const packageModuleType = packageType(pkg);

  checks.push(
    check(
      RUNTIME_NODE,
      nodeSupported ? "pass" : "fail",
      nodeSupported ? "Node runtime is supported" : "Node runtime is unsupported",
      {
        data: { version: nodeVersion, required: SUPPORTED_NODE_RANGE },
        remediation:
          nodeSupported ? undefined : `Use Node ${SUPPORTED_NODE_RANGE}.`,
      },
    ),
  );

  checks.push(
    packageModuleType === "module"
      ? check("runtime.module", "pass", "Package is configured for ESM", {
          data: { type: packageModuleType },
        })
      : check("runtime.module", "fail", "Package module configuration could not be verified", {
          data: { type: packageModuleType },
          remediation: "Install from a package that preserves package.json with type=module.",
        }),
  );

  checks.push(
    check("package.version", "pass", "SDK version detected", {
      data: { version: VERSION },
    }),
  );

  const profileEvaluation = doctorProfileRequested(options) ? evaluateDoctorProfile(options) : undefined;
  if (profileEvaluation) checks.push(profileEvaluation.check);

  checks.push(
    options.walletSecret
      ? check("config.secrets", "pass", "Wallet secret was provided and redacted", {
          data: { walletSecret: redactSecret(options.walletSecret) },
        })
      : check("config.secrets", "skip", "No wallet secret provided"),
  );

  let adapter: DoctorAdapter | null = null;
  if (profileEvaluation && !profileEvaluation.passed) {
    const skipSummary =
      profileEvaluation.check.status === "unsupported"
        ? "Profile unsupported; network and wallet checks not run"
        : "Profile refused; network and wallet checks not run";
    checks.push(check(RPC_REACHABLE, "skip", skipSummary));
    checks.push(check("wallet.identity", "skip", skipSummary));
  } else {
    if (options.offline) {
      checks.push(check(RPC_REACHABLE, "skip", "Offline mode skips RPC reachability"));
    } else if (!options.rpc) {
      checks.push(check(RPC_REACHABLE, "skip", "No RPC URL provided"));
    } else {
      let made: DoctorAdapter | null = null;
      try {
        made = options.adapterFactory
          ? options.adapterFactory({
              rpc: options.rpc,
              secret: options.walletSecret,
            })
          : await defaultAdapterFactory({
              rpc: options.rpc,
              secret: options.walletSecret,
            });
        checks.push(check(SUBSTRATE_ADAPTER_LOAD, "pass", "Demos adapter loaded"));
      } catch (err) {
        checks.push(
          check(SUBSTRATE_ADAPTER_LOAD, "fail", "Demos adapter could not be loaded", {
            detail: sanitizeError(err, [options.walletSecret, ...rpcSensitiveNeedles(options.rpc)]),
            remediation: "Check the installed demosdk package and ESM compatibility.",
          }),
        );
      }

      if (made) {
        try {
          await made.connect();
          adapter = made;
          checks.push(
            check(RPC_REACHABLE, "pass", "Demos RPC is reachable", {
              data: { rpc: redactRpcUrl(options.rpc) },
            }),
          );
        } catch (err) {
          checks.push(
            check(RPC_REACHABLE, "fail", "Demos RPC check failed", {
              detail: sanitizeError(err, [options.walletSecret, ...rpcSensitiveNeedles(options.rpc)]),
              remediation: "Check the RPC URL and network reachability.",
            }),
          );
        }
      }
    }

    if (!options.offline && options.rpc) {
      checks.push(
        await nodeBuildCheck(options.rpc, options.fetchImpl ?? fetch, [
          options.walletSecret,
          ...rpcSensitiveNeedles(options.rpc),
        ]),
      );
    }

    if (!options.walletSecret) {
      checks.push(check("wallet.identity", "skip", "No wallet secret provided"));
    } else if (options.offline) {
      checks.push(check("wallet.identity", "skip", "Offline mode skips wallet connection"));
    } else if (!adapter) {
      checks.push(
        check("wallet.identity", "skip", "Wallet identity skipped because RPC did not connect"),
      );
    } else {
      checks.push(
        check("wallet.identity", "pass", "Wallet address derived from connected adapter", {
          data: { address: adapter.getAddress() },
        }),
      );
    }
  }

  checks.push(
    check("wallet.balance", "blocked", "Wallet balance is not checked by doctor", {
      remediation: "Not checked here; doctor has no stable balance API to read from.",
    }),
  );
  checks.push(
    check("wallet.nonce", "blocked", "Wallet nonce is not checked by doctor", {
      remediation: "Not checked here; anchoring computes the writer's next nonce at write time.",
    }),
  );
  checks.push(
    check(
      "storage.binding-resolution",
      "blocked",
      "Binding-aware StorageProgram resolution is not checked by doctor",
      {
        remediation: "Not checked here; resolve artifacts through a published binding index, not by program name.",
      },
    ),
  );
  checks.push(
    check("anchor.completion", "blocked", "Read-visible anchor completion is not checked by doctor", {
      remediation: "Not checked here; use anchorAndWait to wait for an explicit completion level.",
    }),
  );

  if (!options.rail) {
    checks.push(check("rail.availability", "skip", "No rail selected"));
  } else if (options.rail === "pay-d402") {
    checks.push(
      check("rail.availability", "warn", "pay-d402 is experimental, not live", {
        data: { availability: PAY_D402_AVAILABILITY },
      }),
    );
  } else if (options.rail === "x402" || options.rail === "evm-erc20") {
    checks.push(
      check("rail.availability", "warn", "Rail requires external config to validate", {
        data: { rail: options.rail },
      }),
    );
  } else {
    checks.push(
      check("rail.availability", "fail", "Unknown rail selected", {
        data: profileEvaluation ? { code: "unknown_rail", field: "rail" } : { rail: options.rail },
        remediation: "Use x402, evm-erc20, or pay-d402.",
      }),
    );
  }

  checks.push(
    check("cost.estimate", "blocked", "Cost estimate needs fee and funding APIs", {
      remediation: "Not checked here; doctor has no fee or funding source to estimate from.",
    }),
  );

  return {
    tool: "dacs-doctor",
    sdkVersion: VERSION,
    generatedAt,
    mode: options.offline ? "offline" : "read-only",
    ...(profileEvaluation && { profile: profileEvaluation.summary }),
    checks,
    exitCode: exitCodeFor(checks),
  };
}

function formatProfileLines(profile: DoctorProfileSummary): string[] {
  const versions = MODULE_NAMES.map((name) => `${name}:${profile.versions[name]}`).join(",");
  const lines = [
    `profile: ${profile.id}@${profile.revision} state=${profile.state} enabled=${profile.enabled} standard=${profile.standardRevision} versions=${versions}`,
  ];
  if (profile.refusal) {
    const { code, cause, effect, next, field } = profile.refusal;
    const fieldPart = field ? ` field=${field}` : "";
    lines.push(`refusal: code=${code} cause=${cause} effect=${effect} next=${next}${fieldPart}`);
  }
  return lines;
}

export function formatDoctorText(report: DoctorReport): string {
  const lines = [
    "dacs doctor",
    `mode: ${report.mode}`,
    `sdk: ${report.sdkVersion}`,
    ...(report.profile ? formatProfileLines(report.profile) : []),
    ...report.checks.flatMap((c) => [
      `${c.id}: ${c.status} - ${c.summary}`,
      ...(c.detail ? [`  detail: ${c.detail}`] : []),
      ...(c.remediation ? [`  remediation: ${c.remediation}`] : []),
    ]),
    `exit: ${report.exitCode}`,
  ];
  return `${lines.join("\n")}\n`;
}
