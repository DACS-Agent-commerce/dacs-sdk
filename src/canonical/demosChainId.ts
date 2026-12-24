/**
 * Return true when `value` is a valid Demos chain id: `null`, non-empty text,
 * or a non-negative safe integer (excluding `-0`). Preserves JSON type identity.
 */
export function isDemosChainId(value: unknown): value is string | number | null {
  return value === null || (typeof value === "string" && value.trim().length > 0) ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0));
}
