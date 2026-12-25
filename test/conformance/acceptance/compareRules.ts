import type { Counted } from "./trace.js";

/** True when `actual` fits `expected` even if events of any kind in `mayMiss` may be absent. */
export function orderFits(
  expected: readonly Counted[], actual: readonly Counted[], unbounded: ReadonlySet<Counted>, mayMiss: ReadonlySet<Counted>,
): boolean {
  const cols = actual.length + 1;
  const seen = new Uint8Array((expected.length + 1) * cols);
  const stack = [0];
  seen[0] = 1;
  const visit = (ei: number, ai: number): void => {
    const idx = ei * cols + ai;
    if (seen[idx] === 0) { seen[idx] = 1; stack.push(idx); }
  };
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const ei = Math.floor(cur / cols);
    const ai = cur - ei * cols;
    if (ei === expected.length && ai === actual.length) return true;
    if (ei >= expected.length) continue;
    const exp = expected[ei]!;
    if (mayMiss.has(exp)) visit(ei + 1, ai);
    if (ai < actual.length && exp === actual[ai]) {
      visit(ei + 1, ai + 1);
      if (unbounded.has(exp)) visit(ei, ai + 1);
    }
  }
  return false;
}
