/**
 * RFC 004 spike. The pipeline lives in this file so the draft can run without
 * a production export. Fixtures are synthetic strings, never wallet material.
 */
import { describe, expect, it } from "vitest";

const PHASES = [
  "negotiate",
  "reserve",
  "broadcast",
  "settle",
  "verify",
  "deliver",
] as const;

const DISPOSITIONS = ["started", "succeeded", "failed"] as const;

type AuditPhase = (typeof PHASES)[number];
type AuditDisposition = (typeof DISPOSITIONS)[number];
type FaultCategory = "transient" | "permanent" | "counterparty" | "substrate";

interface AuditEvent {
  phase: AuditPhase;
  disposition: AuditDisposition;
  jobId: string;
  observedAt: string;
  faultCategory?: FaultCategory;
  attributes: Record<string, unknown>;
}

type AuditHook = (event: AuditEvent) => void | PromiseLike<void>;

type HookFailureReason = "threw" | "rejected" | "redaction-failed";

interface AuditHookFailure {
  phase: AuditPhase | "unknown";
  disposition: AuditDisposition | "unknown";
  reason: HookFailureReason;
}

interface AuditPipeline {
  emit(event: AuditEvent): void;
  failures(): readonly AuditHookFailure[];
}

const REDACTED = "[redacted]";
const INVALID_URL = "[redacted-invalid-rpc-url]";
const NEEDLE_FLOOR = 8;

const SENSITIVE_KEYS = new Set([
  "secret",
  "walletsecret",
  "privatekey",
  "evmprivatekey",
  "mnemonic",
  "seed",
  "seedphrase",
  "password",
  "authorization",
  "bearer",
  "apikey",
  "accesstoken",
  "token",
  "rpc",
  "rpcurl",
]);

const SENSITIVE_QUERY = new Set([
  "token",
  "key",
  "apikey",
  "accesstoken",
  "password",
  "secret",
  "auth",
  "authorization",
  "sig",
  "signature",
  "bearer",
]);

const HEX_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;
const HEX_SECRET =
  /(?<![0-9a-fA-F])(?:0x[0-9a-fA-F]{64}|[0-9a-fA-F]{128})(?![0-9a-fA-F])/g;
const LABELED_HEX =
  /(private[_ -]?key|secret|seed|mnemonic)\s*[:=]?\s*[0-9a-fA-F]{64}(?![0-9a-fA-F])/gi;
const MNEMONIC = /\b(?:[a-z]{3,8})(?:[ \t]+[a-z]{3,8}){11,23}\b/g;
const BEARER = /\bBearer\s+\S+/gi;
const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s<>"']+/gi;
const URL_WHOLE = /^(?:https?|wss?):\/\//i;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(normalizeKey(key));
}

function isDigestKey(key: string): boolean {
  const norm = normalizeKey(key);
  return norm === "hash" || norm.endsWith("hash");
}

function isPhase(value: string): value is AuditPhase {
  return (PHASES as readonly string[]).includes(value);
}

function isDisposition(value: string): value is AuditDisposition {
  return (DISPOSITIONS as readonly string[]).includes(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function isSecretToken(value: string): boolean {
  return HEX_KEY.test(value) || /^[0-9a-fA-F]{128}$/.test(value) || isMnemonicPhrase(value);
}

function isMnemonicPhrase(value: string): boolean {
  return /^(?:[a-z]{3,8})(?:[ \t]+[a-z]{3,8}){11,23}$/.test(value);
}

function applyNeedles(value: string, secrets: readonly string[]): string {
  const needles = secrets
    .filter((secret) => secret.length >= NEEDLE_FLOOR)
    .slice()
    .sort((left, right) => right.length - left.length);
  let out = value;
  for (const secret of needles) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  return out;
}

function decodeOrKeep(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function redactWholeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return INVALID_URL;
  }
  const path = url.pathname
    .split("/")
    .map((segment) => {
      if (segment.length === 0) return segment;
      return isSecretToken(decodeOrKeep(segment)) ? REDACTED : segment;
    })
    .join("/");
  const params: string[] = [];
  for (const [key, queryValue] of url.searchParams) {
    const decoded = decodeOrKeep(queryValue);
    const hide =
      SENSITIVE_QUERY.has(normalizeKey(key)) ||
      isSecretToken(decoded) ||
      BEARER.test(decoded);
    BEARER.lastIndex = 0;
    params.push(
      `${encodeURIComponent(key)}=${hide ? REDACTED : encodeURIComponent(queryValue)}`,
    );
  }
  const query = params.length > 0 ? `?${params.join("&")}` : "";
  const hash = url.hash.length > 1 ? "#[redacted]" : "";
  return `${url.protocol}//${url.host}${path}${query}${hash}`;
}

function redactString(
  value: string,
  digestField: boolean,
  secrets: readonly string[],
): string {
  const needled = applyNeedles(value, secrets);
  if (digestField && HEX_KEY.test(needled)) return needled;
  if (URL_WHOLE.test(needled)) return redactWholeUrl(needled);
  let out = needled.replace(URL_IN_TEXT, (match) => redactWholeUrl(match));
  out = out.replace(BEARER, "Bearer [redacted]");
  out = out.replace(MNEMONIC, REDACTED);
  out = out.replace(LABELED_HEX, REDACTED);
  if (!digestField && HEX_KEY.test(out)) return REDACTED;
  return out.replace(HEX_SECRET, REDACTED);
}

function redactValue(
  value: unknown,
  key: string | undefined,
  secrets: readonly string[],
): unknown {
  if (key !== undefined && isSensitiveKey(key)) return REDACTED;
  if (typeof value === "string") return redactString(value, key !== undefined && isDigestKey(key), secrets);
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, undefined, secrets));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [childKey, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (!descriptor.enumerable) continue;
      if (descriptor.get || descriptor.set) {
        out[childKey] = REDACTED;
        continue;
      }
      out[childKey] = redactValue(descriptor.value, childKey, secrets);
    }
    return out;
  }
  return REDACTED;
}

function redactEvent(event: AuditEvent, secrets: readonly string[]): AuditEvent {
  const attributes = redactValue(event.attributes, undefined, secrets);
  if (!isPlainRecord(attributes)) {
    throw new TypeError("redacted attributes were not an object");
  }
  return {
    phase: event.phase,
    disposition: event.disposition,
    jobId: redactString(event.jobId, false, secrets),
    observedAt: redactString(event.observedAt, false, secrets),
    ...(event.faultCategory === undefined ? {} : { faultCategory: event.faultCategory }),
    attributes,
  };
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && "value" in descriptor) deepFreeze(descriptor.value);
  }
  Object.freeze(value);
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function createAuditPipeline(
  hooks: readonly AuditHook[],
  knownSecrets: readonly string[] = [],
): AuditPipeline {
  const bound = [...hooks];
  const failures: AuditHookFailure[] = [];
  return {
    emit(event: AuditEvent): void {
      const phase = isPhase(event.phase) ? event.phase : "unknown";
      const disposition = isDisposition(event.disposition) ? event.disposition : "unknown";
      if (phase === "unknown" || disposition === "unknown") {
        failures.push({ phase, disposition, reason: "redaction-failed" });
        return;
      }
      let safe: AuditEvent;
      try {
        safe = redactEvent(event, knownSecrets);
        deepFreeze(safe);
      } catch {
        failures.push({ phase, disposition, reason: "redaction-failed" });
        return;
      }
      for (const hook of bound) {
        try {
          const result = hook(safe);
          if (isPromiseLike(result)) {
            void Promise.resolve(result).then(
              () => undefined,
              () => {
                failures.push({ phase, disposition, reason: "rejected" });
              },
            );
          }
        } catch {
          failures.push({ phase, disposition, reason: "threw" });
        }
      }
    },
    failures(): readonly AuditHookFailure[] {
      return failures.slice();
    },
  };
}

interface LifecycleTelemetry {
  spanName: `dacs.lifecycle.${AuditPhase}`;
  spanAttributes: {
    "dacs.phase": AuditPhase;
    "dacs.disposition": AuditDisposition;
    "dacs.job_id": string;
    "dacs.fault_category": FaultCategory | "none";
  };
  counter: {
    name: "dacs_lifecycle_events_total";
    labels: { phase: AuditPhase; disposition: AuditDisposition };
  };
}

function projectLifecycleTelemetry(event: AuditEvent): LifecycleTelemetry {
  return {
    spanName: `dacs.lifecycle.${event.phase}`,
    spanAttributes: {
      "dacs.phase": event.phase,
      "dacs.disposition": event.disposition,
      "dacs.job_id": event.jobId,
      "dacs.fault_category": event.faultCategory ?? "none",
    },
    counter: {
      name: "dacs_lifecycle_events_total",
      labels: { phase: event.phase, disposition: event.disposition },
    },
  };
}

function projectPhaseDuration(
  phase: AuditPhase,
  startedAtMs: number,
  finishedAtMs: number,
): {
  name: "dacs_lifecycle_phase_duration_seconds";
  labels: { phase: AuditPhase };
  valueSeconds: number;
} {
  return {
    name: "dacs_lifecycle_phase_duration_seconds",
    labels: { phase },
    valueSeconds: Math.max(0, finishedAtMs - startedAtMs) / 1000,
  };
}

function projectHookFailure(failure: AuditHookFailure): {
  name: "dacs_audit_hook_failures_total";
  labels: { phase: AuditHookFailure["phase"]; reason: HookFailureReason };
} {
  return {
    name: "dacs_audit_hook_failures_total",
    labels: { phase: failure.phase, reason: failure.reason },
  };
}

const JOB_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OBSERVED_AT = "2026-12-01T00:00:00.000Z";
const HEX64 = "a".repeat(64);
const HEX_DIGEST = "c".repeat(64);
const EXPANDED_HEX = "e".repeat(128);
const EVM_KEY = `0x${"b".repeat(64)}`;
const MNEMONIC_PHRASE = Array.from({ length: 12 }, () => "zzzzzz").join(" ");
const WALLET_NEEDLE = "test-redaction-fixture-wallet";
const BEARER_BODY = "test-redaction-fixture-bearer";
const QUERY_TOKEN = "test-redaction-fixture-query";
const URL_USER = "test-redaction-fixture-user";
const URL_PASS = "test-redaction-fixture-pass";
const URL_FRAGMENT = "test-redaction-fixture-fragment";

function fixtureAttributes(): Record<string, unknown> {
  const session: Record<string, unknown> = {
    amountOs: 1n,
    replayed: false,
    txHash: HEX_DIGEST,
    material: HEX64,
    expanded: EXPANDED_HEX,
    backup: MNEMONIC_PHRASE,
    detail: `wallet ${WALLET_NEEDLE} sent Bearer ${BEARER_BODY}`,
    note: `included ${HEX_DIGEST} evm key ${EVM_KEY}`,
    endpoint:
      `https://${URL_USER}:${URL_PASS}@rpc.example.test/v2` +
      `?token=${QUERY_TOKEN}&chain=demos#${URL_FRAGMENT}`,
    pathStyleRpc: `https://rpc.example.test/v2/${HEX64}`,
    attempts: [{ body: `private key ${HEX64}` }],
  };
  let getterReads = 0;
  Object.defineProperty(session, "walletSecret", {
    enumerable: true,
    get() {
      getterReads += 1;
      return HEX64;
    },
  });
  Object.defineProperty(session, "hidden", {
    enumerable: false,
    value: HEX64,
  });
  session.getterReads = {
    current: () => getterReads,
  };
  return { session };
}

function eventFor(
  phase: AuditPhase,
  disposition: AuditDisposition,
  attributes: Record<string, unknown>,
): AuditEvent {
  return { phase, disposition, jobId: JOB_ID, observedAt: OBSERVED_AT, attributes };
}

async function runObservedPayment(
  pipeline: AuditPipeline,
  attributes: Record<string, unknown>,
): Promise<{ paid: true }> {
  for (const phase of PHASES) {
    pipeline.emit(eventFor(phase, "started", attributes));
    pipeline.emit(eventFor(phase, "succeeded", attributes));
  }
  return { paid: true };
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) collectStrings(value[key], out);
  }
  return out;
}

describe("RFC 004 audit-hook spike", () => {
  it("redacts nested secrets and RPC URLs while keeping digest fields", () => {
    const attributes = fixtureAttributes();
    const session = attributes.session as Record<string, unknown>;
    const reads = session.getterReads as { current: () => number };
    const redacted = redactValue(attributes, undefined, [WALLET_NEEDLE]);
    const seen = isPlainRecord(redacted) ? redacted : {};
    const nested = isPlainRecord(seen.session) ? seen.session : {};
    const text = collectStrings(redacted).join("\n");

    expect(reads.current()).toBe(0);
    expect(session.material).toBe(HEX64);
    expect(nested.txHash).toBe(HEX_DIGEST);
    expect(nested.amountOs).toBe(1n);
    expect(nested.replayed).toBe(false);
    expect(nested.material).toBe(REDACTED);
    expect(nested.expanded).toBe(REDACTED);
    expect(nested.backup).toBe(REDACTED);
    expect(nested.walletSecret).toBe(REDACTED);
    expect(Object.hasOwn(nested, "hidden")).toBe(false);
    expect(nested.endpoint).toBe(
      "https://rpc.example.test/v2?token=[redacted]&chain=demos#[redacted]",
    );
    expect(nested.pathStyleRpc).toBe("https://rpc.example.test/v2/[redacted]");
    expect(nested.detail).toBe(`wallet ${REDACTED} sent Bearer [redacted]`);
    expect(nested.note).toBe(`included ${HEX_DIGEST} evm key ${REDACTED}`);
    expect(text).not.toContain(HEX64);
    expect(text).not.toContain(EXPANDED_HEX);
    expect(text).not.toContain(EVM_KEY);
    expect(text).not.toContain("zzzzzz");
    expect(text).not.toContain(WALLET_NEEDLE);
    expect(text).not.toContain(BEARER_BODY);
    expect(text).not.toContain(QUERY_TOKEN);
    expect(text).not.toContain(URL_USER);
    expect(text).not.toContain(URL_PASS);
    expect(text).not.toContain(URL_FRAGMENT);
    expect(text).toContain(HEX_DIGEST);
    expect(text).toContain("chain=demos");
  });

  it("keeps a throwing hook off the payment result", async () => {
    const attributes = fixtureAttributes();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: AuditEvent[] = [];
    const pipeline = createAuditPipeline(
      [
        () => {
          throw new Error(`test-redaction-fixture-hook ${HEX64}`);
        },
        (event) => {
          seen.push(event);
        },
        () => Promise.reject(new Error(BEARER_BODY)),
        () => gate,
        (event) => {
          (event.attributes as { session?: { txHash?: string } }).session!.txHash = "mutated";
        },
      ],
      [WALLET_NEEDLE],
    );

    const outcome = await Promise.race([
      runObservedPayment(pipeline, attributes).then(() => "paid" as const),
      new Promise<"blocked">((resolve) => {
        setTimeout(() => resolve("blocked"), 100);
      }),
    ]).finally(() => {
      release();
    });

    expect(outcome).toBe("paid");
    expect(seen).toHaveLength(PHASES.length * 2);
    expect(seen.map((event) => event.phase)).toEqual(
      PHASES.flatMap((phase) => [phase, phase]),
    );
    expect(seen.every((event) => event.disposition === "started" || event.disposition === "succeeded")).toBe(true);
    const view = collectStrings(seen).join("\n");
    expect(view).not.toContain(HEX64);
    expect(view).not.toContain(BEARER_BODY);
    expect(view).not.toContain(WALLET_NEEDLE);
    expect(view).not.toContain("zzzzzz");
    expect(view).toContain(HEX_DIGEST);
    const first = seen[0];
    const recorded = first?.attributes.session;
    expect(first !== undefined && Object.isFrozen(first)).toBe(true);
    expect(isPlainRecord(recorded) ? recorded.txHash : undefined).toBe(HEX_DIGEST);
    expect((attributes.session as { material?: string }).material).toBe(HEX64);

    const failures = pipeline.failures();
    const threw = failures.filter((failure) => failure.reason === "threw");
    const rejected = failures.filter((failure) => failure.reason === "rejected");
    expect(threw).toHaveLength(PHASES.length * 2 * 2);
    expect(rejected).toHaveLength(PHASES.length * 2);
    expect(JSON.stringify(failures)).not.toContain(HEX64);
    expect(JSON.stringify(failures)).not.toContain(BEARER_BODY);
    expect(projectHookFailure(threw[0]!).name).toBe("dacs_audit_hook_failures_total");
    expect(projectHookFailure(threw[0]!).labels).toEqual({
      phase: "negotiate",
      reason: "threw",
    });
  });

  it("projects redacted events onto low-cardinality telemetry", () => {
    const attributes = fixtureAttributes();
    const pipeline = createAuditPipeline([], [WALLET_NEEDLE]);
    const seen: AuditEvent[] = [];
    const recording = createAuditPipeline(
      [(event) => {
        seen.push(event);
      }],
      [WALLET_NEEDLE],
    );
    recording.emit(eventFor("settle", "failed", attributes));
    pipeline.emit(eventFor("broadcast", "succeeded", attributes));

    const failed = seen[0];
    expect(failed).toBeDefined();
    const projected = projectLifecycleTelemetry({
      ...failed!,
      faultCategory: "substrate",
    });
    expect(projected.spanName).toBe("dacs.lifecycle.settle");
    expect(Object.keys(projected.spanAttributes).sort()).toEqual([
      "dacs.disposition",
      "dacs.fault_category",
      "dacs.job_id",
      "dacs.phase",
    ]);
    expect(projected.spanAttributes["dacs.job_id"]).toBe(JOB_ID);
    expect(projected.spanAttributes["dacs.fault_category"]).toBe("substrate");
    expect(projected.counter).toEqual({
      name: "dacs_lifecycle_events_total",
      labels: { phase: "settle", disposition: "failed" },
    });
    expect(JSON.stringify(projected)).not.toContain(HEX64);
    expect(JSON.stringify(projected)).not.toContain(QUERY_TOKEN);
    expect(projectPhaseDuration("broadcast", 0, 1500)).toEqual({
      name: "dacs_lifecycle_phase_duration_seconds",
      labels: { phase: "broadcast" },
      valueSeconds: 1.5,
    });
    expect(projectPhaseDuration("verify", 50, 10).valueSeconds).toBe(0);

    const invalid = createAuditPipeline([(event) => {
      seen.push(event);
    }]);
    invalid.emit({
      phase: "nope" as AuditPhase,
      disposition: "started",
      jobId: JOB_ID,
      observedAt: OBSERVED_AT,
      attributes,
    });
    expect(seen).toHaveLength(1);
    expect(invalid.failures()).toEqual([
      { phase: "unknown", disposition: "started", reason: "redaction-failed" },
    ]);
    expect(pipeline.failures()).toEqual([]);
  });
});
