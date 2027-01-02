import { isProxy, snapshotCanonicalJsonRead } from "../canonical/snapshot.js";
import { DacsError, type FaultCategory } from "../errors.js";
import type { ListingPin } from "../artifacts/types.js";
import { canonicalize } from "../canonical/jcs.js";
/**
 * Who a refusal blames follows its status: 500 is this host's own
 * configuration or input (`permanent`), 503 a state that may clear
 * (`transient`, such as `seller_not_ready`), and every other status the peer
 * (`counterparty`, including 502 for a seller's malformed answer).
 */
export function wireFaultCategory(status: number): FaultCategory {
  if (status === 500) return "permanent";
  if (status === 503) return "transient";
  return "counterparty";
}

/** Wire refusal: `code` is stable, `status` is the HTTP status a seller answers with. */
export class WireError extends DacsError {
  constructor(
    override readonly code: string,
    readonly status: number = 401,
    readonly detail?: string,
    cause?: unknown,
  ) {
    super(detail === undefined ? code : `${code}: ${detail}`, { category: wireFaultCategory(status), ...(cause === undefined ? {} : { cause }) });
    this.name = "WireError";
  }
}

/** Refuse with `code`; `cause`, when given, is the underlying error, kept as the refusal's cause. */
export function fail(code: string, status = 401, detail?: string, cause?: unknown): never {
  throw new WireError(code, status, detail, cause);
}

export const HASH = /^[0-9a-f]{64}$/;

export type JsonRecord = Record<string, unknown>;
export const isRecord = (v: unknown): v is JsonRecord =>
  v !== null && typeof v === "object" && !isProxy(v) && !Array.isArray(v);
/** Exactly these own keys, no more, no fewer. */
export const hasKeys = (v: unknown, expected: readonly string[]): v is JsonRecord =>
  isRecord(v) && Reflect.ownKeys(v).length === expected.length && expected.every((k) => {
    const descriptor = Object.getOwnPropertyDescriptor(v, k);
    return descriptor !== undefined && "value" in descriptor;
  });
export const isUint = (v: unknown): v is number =>
  Number.isSafeInteger(v) && (v as number) >= 0 && !Object.is(v, -0);
export const isHash = (v: unknown): v is string => typeof v === "string" && HASH.test(v);
export const sameCanonical = (a: unknown, b: unknown): boolean => canonicalize(a) === canonicalize(b);
/** The owned copy, or `undefined` when the value is not data: what a predicate tests. */
export function ownedOrNothing(value: unknown): unknown {
  try { return snapshotCanonicalJsonRead(value, "wire value"); } catch { return undefined; }
}
/**
 * One read of each named field of a caller's options object, through its own
 * data properties, so no getter or Proxy trap runs. A Proxy, an accessor or a
 * prototype other than this realm's Object.prototype (or null) is refused.
 * Absent fields come back `undefined`. A field that is itself a record is
 * copied by the entry point that reads it.
 */
export function ownedFields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (isProxy(value) || !isRecord(value)) return fail("wire_input_invalid", 500);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail("wire_input_invalid", 500);
  const fields = {} as Record<K, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && !("value" in descriptor)) return fail("wire_input_invalid", 500);
    Object.defineProperty(fields, key, { value: descriptor?.value, enumerable: true, writable: true, configurable: true });
  }
  return fields;
}

/** Whether a value is the exact Listing pin tuple with a supported identifier, version and hash. */
export function isListingPin(pin: unknown): pin is ListingPin {
  return hasKeys(pin, ["listingId", "version", "contentHash"]) &&
    typeof pin.listingId === "string" && pin.listingId.length > 0 && pin.listingId.length <= 128 && !/[^A-Za-z0-9._~-]/.test(pin.listingId) &&
    isUint(pin.version) && pin.version > 0 && isHash(pin.contentHash);
}
