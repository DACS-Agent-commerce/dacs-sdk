// Checks that each signed profile's "modules" member appears in its exact canonical form
// inside the received UTF-8 JSON bytes of a captured message.
import { canonicalize } from "../../../canonical/jcs.js";
import type { Captured } from "../bytes/capture.js";

interface MemberSpan {
  readonly keyStart: number;
  readonly valStart: number;
  readonly valEnd: number;
}

const SIGNED_PROFILE_PATHS: readonly (readonly string[])[] = [
  ["payload", "profile"],
  ["delegation", "payload", "profile"],
];

const skipWs = (text: string, index: number): number => {
  while (index < text.length) {
    const c = text.charCodeAt(index);
    if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
    index += 1;
  }
  return index;
};

const scanStringEnd = (text: string, start: number): number => {
  let i = start + 1;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x5c) i += 2;
    else if (c === 0x22) return i + 1;
    else i += 1;
  }
  return -1;
};

// Iterative value skip so deeply nested admitted JSON cannot overflow the stack.
const scanValueEnd = (text: string, start: number): number => {
  let i = skipWs(text, start);
  const stack: ("key" | "val" | "arr")[] = [];
  for (;;) {
    if (stack[stack.length - 1] === "key") {
      if (text[i] !== '"') return -1;
      i = scanStringEnd(text, i);
      if (i < 0) return -1;
      i = skipWs(text, i);
      if (text[i] !== ":") return -1;
      i = skipWs(text, i + 1);
      stack[stack.length - 1] = "val";
      continue;
    }
    const c = text[i];
    if (c === "{") {
      i = skipWs(text, i + 1);
      if (text[i] === "}") i += 1;
      else {
        stack.push("key");
        continue;
      }
    } else if (c === "[") {
      i = skipWs(text, i + 1);
      if (text[i] === "]") i += 1;
      else {
        stack.push("arr");
        continue;
      }
    } else if (c === '"') {
      i = scanStringEnd(text, i);
      if (i < 0) return -1;
    } else {
      const begin = i;
      while (i < text.length && !",}] \t\n\r".includes(text[i]!)) i += 1;
      if (i === begin) return -1;
    }
    for (;;) {
      if (stack.length === 0) return i;
      i = skipWs(text, i);
      const top = stack[stack.length - 1]!;
      if (text[i] === ",") {
        i = skipWs(text, i + 1);
        if (top === "val") stack[stack.length - 1] = "key";
        break;
      }
      if (text[i] === (top === "arr" ? "]" : "}")) {
        stack.pop();
        i += 1;
        continue;
      }
      return -1;
    }
  }
};

const findMemberSpan = (text: string, objStart: number, targetKey: string): MemberSpan | undefined => {
  let i = skipWs(text, objStart);
  if (text[i] !== "{") return undefined;
  i = skipWs(text, i + 1);
  if (text[i] === "}") return undefined;
  for (;;) {
    if (text[i] !== '"') return undefined;
    const keyStart = i;
    const keyEnd = scanStringEnd(text, keyStart);
    if (keyEnd < 0) return undefined;
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    i = skipWs(text, keyEnd);
    if (text[i] !== ":") return undefined;
    const valStart = skipWs(text, i + 1);
    const valEnd = scanValueEnd(text, valStart);
    if (valEnd < 0) return undefined;
    if (key === targetKey) return { keyStart, valStart, valEnd };
    i = skipWs(text, valEnd);
    if (text[i] === "}") return undefined;
    if (text[i] !== ",") return undefined;
    i = skipWs(text, i + 1);
  }
};

const checkExactModulesAtPath = (text: string, path: readonly string[]): boolean => {
  let objStart = skipWs(text, 0);
  for (const segment of path) {
    const span = findMemberSpan(text, objStart, segment);
    if (span === undefined) return true;
    objStart = span.valStart;
  }
  const modulesSpan = findMemberSpan(text, objStart, "modules");
  if (modulesSpan === undefined) return true;
  const rawMember = text.slice(modulesSpan.keyStart, modulesSpan.valEnd);
  const parsed = JSON.parse(text.slice(modulesSpan.valStart, modulesSpan.valEnd)) as unknown;
  return rawMember === `"modules":${canonicalize(parsed)}`;
};

/**
 * Whether every signed profile (`payload.profile` and `delegation.payload.profile`)
 * that carries `modules` writes it as `"modules":` followed immediately by `canonicalize(modules)`.
 * Returns `true` when no signed profile in the message carries `modules`.
 */
export function hasExactModules(message: Captured): boolean {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(message.original());
  return SIGNED_PROFILE_PATHS.every((path) => checkExactModulesAtPath(text, path));
}
