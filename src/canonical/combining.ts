import { DacsError } from "../errors.js";
import { ranges } from "./combiningData.js";

// Negative counts extend the run, positive
// counts start a new one with the trailing non-starters of a decomposition.
const contributions = new Int8Array(0x110000);
for (const [count, group] of ranges) {
  for (const range of group.split(" ")) {
    const [start, end = start] = range.split("-").map((hex) => parseInt(hex, 16));
    // Entries in ranges with count 31 or unassigned under \p{Cn} extend the run by one;
    // code points absent from ranges remain zero.
    contributions.fill(count === 31 ? -1 : count, start!, end! + 1);
    if (count === 31) continue;
    for (let point = start!; point <= end!; point++) {
      if (/\p{Cn}/u.test(String.fromCodePoint(point))) contributions[point] = -1;
    }
  }
}

const limitError = (message: string) => new DacsError(message, { code: "canonical.combining_mark_limit" });

export function assertCombiningMarkLimit(text: string): void {
  if (typeof text !== "string") throw new TypeError("expected a primitive string");
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    const point = text.codePointAt(i)!;
    const count = contributions[point]!;
    run = count < 0 ? run - count : count;
    if (run > 30) {
      throw limitError("more than 30 combining marks in a row at offset " + i);
    }
    if (point > 0xffff) i++;
  }
}

/** Check JSON data before its first NFC operation. Leave shape validation to the caller. */
export function assertNewText(input: unknown): void {
  if (typeof input === "string") return assertCombiningMarkLimit(input);
  // Only inspect object trees on a host that can identify proxies without invoking traps.
  const types = globalThis.process?.getBuiltinModule?.("node:util")?.types;
  if (!types) throw new TypeError("only strings can be checked without host proxy detection");
  const pending = [input];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      assertCombiningMarkLimit(value);
    } else if (value && typeof value === "object" && !seen.has(value) && !types.isProxy(value)) {
      seen.add(value);
      for (const key of Object.keys(value)) {
        assertCombiningMarkLimit(key);
        const field = Object.getOwnPropertyDescriptor(value, key);
        if (field && "value" in field) pending.push(field.value);
      }
    }
  }
}
export function normalizeNfc(value: string): string {
  // TP-1 limits only new text, which assertNewText checks where it comes in. Here it normalizes any text.
  if (phaseOneWire) assertCombiningMarkLimit(value);
  return value.normalize("NFC");
}
// The packaged copies end above normalizeNfc, so they carry neither the switch nor this import.
import { phaseOneWire } from "../wire/revision.js";

/** The NFC form, or null for text over the limit of Phase 1. */
export function tryNormalizeNfc(value: string): string | null {
  try {
    return normalizeNfc(value);
  } catch (error) {
    if (error instanceof DacsError) return null;
    throw error;
  }
}

export function isNfc(value: string): boolean {
  return tryNormalizeNfc(value) === value;
}
