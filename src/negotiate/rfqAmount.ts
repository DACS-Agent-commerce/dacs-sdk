/** Positive canonical DEM amount, with at most 18 whole and 9 fractional digits. */
export function isRfqAmount(value: unknown): value is string {
  return typeof value === "string" && value !== "0" &&
    /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/.test(value);
}
