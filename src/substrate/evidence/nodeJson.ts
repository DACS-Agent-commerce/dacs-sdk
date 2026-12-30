import { tryNormalizeNfc } from "../../canonical/combining.js";
// The two JSON encodings a Demos node hashes in storage and finality proofs. Storage records are hashed over the
// node's canonical JSON (sorted keys, no Unicode normalization, any finite number); validator sets are hashed over
// its JCS form (RFC 8785 with string values NFC-normalized and only safe integers). Both throw a fixed short message
// for a value the node refuses.

const CANONICAL_JSON_UNSUPPORTED = "canonical_json_unsupported";
const JCS_UNSUPPORTED = "jcs_unsupported";

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortedKeys = (object: Record<string, unknown>): string[] => Object.keys(object).sort(byCodeUnits);

function isPlainContainer(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return Array.isArray(value) || prototype === Object.prototype || prototype === null;
}

/** Canonical JSON text of `value`, or undefined for a member value JSON leaves out. */
function canonicalText(value: unknown, ancestors: object[]): string | undefined {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(CANONICAL_JSON_UNSUPPORTED);
      return JSON.stringify(value);
    case "object":
      break;
    case "bigint":
      throw new TypeError(CANONICAL_JSON_UNSUPPORTED);
    default:
      return undefined;
  }
  if (!isPlainContainer(value) || ancestors.includes(value)) {
    throw new TypeError(CANONICAL_JSON_UNSUPPORTED);
  }
  ancestors.push(value);
  let text: string;
  if (Array.isArray(value)) {
    text = `[${Array.from(value, (item: unknown) => canonicalText(item, ancestors) ?? "null").join(",")}]`;
  } else {
    const record = value as Record<string, unknown>;
    const members: string[] = [];
    for (const key of sortedKeys(record)) {
      const member = canonicalText(record[key], ancestors);
      if (member !== undefined) members.push(`${JSON.stringify(key)}:${member}`);
    }
    text = `{${members.join(",")}}`;
  }
  ancestors.pop();
  return text;
}

/**
 * The node's canonical JSON of a storage record or other JSON value: object keys sorted by UTF-16 code units, arrays
 * in order, strings and numbers as `JSON.stringify` spells them, with no Unicode normalization.
 */
export function nodeCanonicalJson(value: unknown): string {
  const text = canonicalText(value, []);
  if (text === undefined) throw new TypeError(CANONICAL_JSON_UNSUPPORTED);
  return text;
}

function jcsText(value: unknown, ancestors: object[]): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string": {
      const normalized = tryNormalizeNfc(value);
      if (normalized === null) throw new TypeError(JCS_UNSUPPORTED);
      return JSON.stringify(normalized);
    }
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(value)) throw new TypeError(JCS_UNSUPPORTED);
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new TypeError(JCS_UNSUPPORTED);
  }
  if (!isPlainContainer(value) || ancestors.includes(value)) {
    throw new TypeError(JCS_UNSUPPORTED);
  }
  ancestors.push(value);
  const text = Array.isArray(value)
    ? `[${value.map((item: unknown) => jcsText(item, ancestors)).join(",")}]`
    : `{${sortedKeys(value as Record<string, unknown>)
        .map((key) => `${JSON.stringify(key)}:${jcsText((value as Record<string, unknown>)[key], ancestors)}`)
        .join(",")}}`;
  ancestors.pop();
  return text;
}

/**
 * The node's JCS text of a JSON value: RFC 8785 key order (UTF-16 code units, keys as received), string values
 * NFC-normalized, and only safe integers as numbers.
 */
export function nodeJcs(value: unknown): string {
  return jcsText(value, []);
}
