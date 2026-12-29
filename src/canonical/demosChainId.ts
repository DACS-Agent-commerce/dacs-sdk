/**
 * Return true when `value` has a form a node may give its chain id: `null`, text, or a
 * non-negative safe integer (not `-0`). The JSON type counts: `7` and `"7"` are different ids.
 */
export function isDemosChainId(value: unknown): value is string | number | null {
  return value === null || typeof value === "string" ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0));
}
