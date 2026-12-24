/** Preserve the JSON type. A textual pin must never authorize a numeric id. */
export function isDemosChainId(value: unknown): value is string | number | null {
  return value === null || (typeof value === "string" && value.trim().length > 0) ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0));
}
