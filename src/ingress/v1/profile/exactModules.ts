// Verifies that every signed profile's "modules" member uses its exact canonical JSON text.
import { canonicalize } from "../../../canonical/jcs.js";
import type { Captured } from "../bytes/capture.js";

const PATHS: readonly (readonly string[])[] = [["payload", "profile"], ["delegation", "payload", "profile"]];
const skipWs = (t: string, i: number): number => { while (i < t.length && " \t\n\r".includes(t[i]!)) i += 1; return i; };
const scanStr = (t: string, s: number): number => {
  for (let i = s + 1; i < t.length; i += 1) {
    const c = t.charCodeAt(i);
    if (c === 0x5c) i += 1;
    else if (c === 0x22) return i + 1;
  }
  return -1;
};

// Iterative value skip so deeply nested admitted JSON cannot overflow the stack.
const scanValue = (t: string, start: number): number => {
  let i = skipWs(t, start);
  const stack: ("key" | "val" | "arr")[] = [];
  for (;;) {
    if (stack[stack.length - 1] === "key") {
      if (t[i] !== '"' || (i = scanStr(t, i)) < 0 || t[(i = skipWs(t, i))] !== ":") return -1;
      i = skipWs(t, i + 1);
      stack[stack.length - 1] = "val";
      continue;
    }
    const c = t[i];
    if (c === "{" || c === "[") {
      i = skipWs(t, i + 1);
      if (t[i] === (c === "{" ? "}" : "]")) i += 1;
      else { stack.push(c === "{" ? "key" : "arr"); continue; }
    } else if (c === '"') {
      if ((i = scanStr(t, i)) < 0) return -1;
    } else {
      const begin = i;
      while (i < t.length && !",}] \t\n\r".includes(t[i]!)) i += 1;
      if (i === begin) return -1;
    }
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (t[(i = skipWs(t, i))] === ",") {
        i = skipWs(t, i + 1);
        if (top === "val") stack[stack.length - 1] = "key";
        break;
      }
      if (t[i] !== (top === "arr" ? "]" : "}")) return -1;
      stack.pop();
      i += 1;
    }
    if (stack.length === 0) return i;
  }
};

const findMember = (t: string, start: number, target: string) => {
  let i = skipWs(t, start);
  if (t[i] !== "{" || t[(i = skipWs(t, i + 1))] === "}") return undefined;
  for (;;) {
    if (t[i] !== '"') return undefined;
    const keyStart = i, keyEnd = scanStr(t, keyStart);
    if (keyEnd < 0 || t[(i = skipWs(t, keyEnd))] !== ":") return undefined;
    const key = JSON.parse(t.slice(keyStart, keyEnd)) as string;
    const valStart = skipWs(t, i + 1), valEnd = scanValue(t, valStart);
    if (valEnd < 0) return undefined;
    if (key === target) return { keyStart, valStart, valEnd };
    if (t[(i = skipWs(t, valEnd))] !== ",") return undefined;
    i = skipWs(t, i + 1);
  }
};

const exactAt = (t: string, path: readonly string[]): boolean => {
  let at = skipWs(t, 0);
  for (const seg of path) {
    const span = findMember(t, at, seg);
    if (span === undefined) return true;
    at = span.valStart;
  }
  const mod = findMember(t, at, "modules");
  if (mod === undefined) return true;
  const parsed = JSON.parse(t.slice(mod.valStart, mod.valEnd)) as unknown;
  return t.slice(mod.keyStart, mod.valEnd) === `"modules":${canonicalize(parsed)}`;
};

/**
 * True when every signed profile (`payload.profile` and `delegation.payload.profile`)
 * that carries `modules` writes it as `"modules":` followed immediately by `canonicalize(modules)`.
 */
export function hasExactModules(message: Pick<Captured, "original">): boolean {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(message.original());
  return PATHS.every((path) => exactAt(text, path));
}
