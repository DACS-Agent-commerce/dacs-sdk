import { createHash } from "node:crypto";

type Trace = readonly { step: number; call: string; argsDigest: string; outcome: string }[];

/** Encodes trace lines as compact UTF-8 JSON in their original order. */
export function traceBytes(trace: Trace): Uint8Array {
  const json = JSON.stringify(trace, (_, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1));
  });
  return new TextEncoder().encode(json);
}

/** Returns the lowercase SHA-256 digest of the canonical trace. */
export function traceDigest(trace: Trace): string {
  return createHash("sha256").update(traceBytes(trace)).digest("hex");
}
