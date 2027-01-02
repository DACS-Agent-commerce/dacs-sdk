import { isUint } from "./validate.js";

const refuse = (code: string) => ({ ok: false as const, code });
type Role = "buyer" | "seller";
type Ends = { session: number; approval?: number; delegation: number; command: number };

export function rangeEnds(role: Role, ends: Ends, deadline: number) {
  const times = [ends.session, ends.delegation, ends.command];
  if (role === "buyer") {
    if (!isUint(ends.approval)) return refuse("missing");
    times.push(ends.approval);
  }
  if (!isUint(deadline) || times.some(end => !isUint(end) || end >= deadline)) return refuse("agreement");
  return { ok: true as const, times };
}
