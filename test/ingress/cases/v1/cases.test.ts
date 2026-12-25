import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { ARTIFACT_SEPARATORS } from "../../../../src/artifacts/registry.js";
import { isIdentityBundle } from "../../../../src/artifacts/validators.js";
import { contentHash } from "../../../../src/canonical/hash.js";
import { canonicalize } from "../../../../src/canonical/jcs.js";
import { ed25519Verify, publicKeyFromRaw } from "../../../../src/crypto/ed25519Verify.js";
import { SIGNATURE_DOMAIN_SEPARATORS } from "../../../../src/crypto/signedBytes.js";
import { autoAcceptInstanceBytes, sessionBindingBytes } from "../../../../src/crypto/signing.js";
import { identityBundleHash } from "../../../../src/identity/bundle.js";
import { checkPresentation } from "../../../../src/identity/presentationControl.js";
import { REFUSALS } from "../../../../src/ingress/v1/contract/refusals.js";
import { CAUSES, NEXT_STEPS } from "../../../../src/ingress/v1/contract/types.js";
import { DACS_STANDARD_PIN } from "../../../../src/version.js";
import { DACS_SELLER_HTTP_DOMAINS } from "../../../../src/wire/routes.js";

// @ts-expect-error stand-in.mjs is a plain Node ESM test helper without a separate declaration file
import * as rawStandIn from "./stand-in.mjs";

interface PublicTestActor {
  readonly role: string;
  readonly claim: string;
  readonly publicKeyHex: string;
  readonly account?: string;
  readonly keyRevision?: string;
  readonly invalidPoint?: "off-curve" | "small-order";
}

interface RuleEntry {
  readonly text: string;
  readonly consumers: readonly string[];
  readonly source: string;
}

// "accepted" says that the rule gives an answer, and want holds that answer.
interface SharedExample {
  readonly id: string;
  readonly rule: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly expected: "accepted" | "refused";
  readonly word: string | null;
  readonly wordOpen?: true;
  readonly wordList?: string;
  readonly cause?: string;
  readonly next?: string;
  readonly want?: Readonly<Record<string, unknown>>;
  readonly consumers: readonly string[];
  readonly source: string;
  readonly note?: string;
}

interface CaseSetManifest {
  readonly format: string;
  readonly version: string;
  readonly supersedes: string | null;
  readonly standardRevision: string;
  readonly contracts: Readonly<Record<string, string>>;
  readonly files: Readonly<Record<string, { readonly sha256: string; readonly bytes: number }>>;
  readonly count: number;
  readonly rules: Readonly<Record<string, { readonly count: number; readonly sha256: string }>>;
  readonly examplesSha256: string;
}

interface StandInModule {
  readonly CASE_SET_VERSION: string;
  readonly STAND_IN_PENDING_WORD: string;
  readonly STAND_IN_REFUSALS: Readonly<Record<string, readonly [string, string]>>;
  manifest(): CaseSetManifest;
  actors(): Readonly<Record<string, PublicTestActor>>;
  rules(): Readonly<Record<string, RuleEntry>>;
  examples(rule?: string): readonly SharedExample[];
  example(id: string): SharedExample;
  answerFor(rule: string, input: unknown):
    | { readonly ok: true; readonly value: { readonly id: string; readonly rule: string; readonly want: Readonly<Record<string, unknown>> | null } }
    | { readonly ok: false; readonly error: { readonly code: string; readonly cause: string; readonly effect: string; readonly next: string } };
}

const {
  CASE_SET_VERSION,
  STAND_IN_PENDING_WORD,
  STAND_IN_REFUSALS,
  actors,
  answerFor,
  example,
  examples,
  manifest,
  rules,
} = rawStandIn as StandInModule;

const V1_DIR = fileURLToPath(new URL("./", import.meta.url));
const SDK_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

const PLAIN_CONSUMERS = new Set([
  "contract",
  "bytes",
  "signing",
  "profile-gate",
  "listing-validator",
  "prompt-approval",
  "directory-reader",
  "identity-presentation",
  "challenge-ledger",
  "own-list",
  "credential-reader",
  "credential-requirement",
]);

const EXTERNAL_WORD_LISTS = new Map([
  ["POLICY_REFUSALS", 4],
  ["ADMISSION_REFUSALS", 7],
  ["REQUIREMENT_REFUSALS", 4],
]);

const OFF_IN_PHASE_1 = new Set([
  "sign.pair/channelmsg",
  "sign.pair/agreement",
  "sign.pair/identity-bound-agreement",
  "sign.pair/identity-bound-payee-agreement",
  "sign.pair/commitment",
  "sign.pair/transcript",
  "sign.pair/amendment",
  "sign.pair/entitlement",
  "sign.pair/payload-attestation",
  "sign.pair/prior-payment-disposition",
  "sign.pair/bundle",
  "sign.pair/fault-bundle",
  "sign.pair/evidence-bound-fault-bundle",
  "sign.pair/bundle-binding",
  "sign.pair/fault-bundle-pointer",
  "sign.pair/evidence-bound-fault-bundle-pointer",
  "sign.pair/rating",
  "sign.pair/auto-accept-commitment",
  "sign.two-part/session-binding",
  "sign.two-part/auto-accept-instance",
  "sign.hash-tag/signature-separator",
]);

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function stableKey(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);
  if (Array.isArray(value)) return "[" + value.map(stableKey).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableKey(record[k])).join(",") + "}";
}

function inputLookupKey(input: Record<string, unknown>): string {
  const keys = Object.keys(input);
  if (keys.length === 1 && keys[0] === "rawHex" && typeof input.rawHex === "string") {
    return "raw:" + input.rawHex.toLowerCase();
  }
  if (keys.length === 1 && keys[0] === "rawUtf8Text" && typeof input.rawUtf8Text === "string") {
    return "raw:" + Buffer.from(input.rawUtf8Text, "utf8").toString("hex");
  }
  return stableKey(input);
}

function assertDeepFrozen(value: unknown, seen = new Set<object>()): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  expect(Object.isFrozen(value)).toBe(true);
  for (const key of Object.keys(value)) {
    assertDeepFrozen((value as Record<string, unknown>)[key], seen);
  }
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function withTempCopy(subpath: string, run: (dir: string) => Promise<void>, copyFiles: readonly string[] = []): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "dacs-cases-"));
  const target = join(root, subpath);
  mkdirSync(target, { recursive: true });
  const toCopy = new Set(copyFiles);
  for (const name of ["cases.json", "manifest.json", "stand-in.mjs"]) {
    const src = join(V1_DIR, name);
    const dst = join(target, name);
    if (toCopy.has(name)) copyFileSync(src, dst);
    else symlinkSync(src, dst);
  }
  return run(target).finally(() => rmSync(root, { recursive: true, force: true }));
}

describe("shared ingress example set", () => {
  it("manifest hashes match every file, rule group and total count", () => {
    const m = manifest();
    expect(m.version).toBe(CASE_SET_VERSION);
    expect(m.standardRevision).toBe(DACS_STANDARD_PIN);
    expect(m.supersedes).toBeNull();

    for (const name of ["cases.json", "stand-in.mjs"]) {
      const bytes = readFileSync(join(V1_DIR, name));
      expect(m.files[name]).toStrictEqual({
        sha256: sha256Hex(bytes),
        bytes: bytes.length,
      });
    }

    for (const [rel, expectedSha] of Object.entries(m.contracts)) {
      const bytes = readFileSync(join(SDK_ROOT, rel));
      expect(sha256Hex(bytes), rel).toBe(expectedSha);
    }

    const all = examples();
    expect(all.length).toBe(m.count);
    expect(sha256Hex(stableKey(all))).toBe(m.examplesSha256);

    const ruleNames = Object.keys(rules());
    expect(Object.keys(m.rules).sort()).toEqual([...ruleNames].sort());
    for (const ruleName of ruleNames) {
      const list = examples(ruleName);
      expect(m.rules[ruleName]).toStrictEqual({
        count: list.length,
        sha256: sha256Hex(stableKey(list)),
      });
    }
  });

  it("every example has a valid shape, unique id and unique input within its rule", () => {
    const ruleMap = rules();
    const all = examples();
    const seenIds = new Set<string>();
    const seenByRule = new Map<string, Set<string>>();
    const causeSet = new Set<string>(CAUSES);
    const nextSet = new Set<string>(NEXT_STEPS);

    for (const [ruleName, entry] of Object.entries(ruleMap)) {
      expect(entry.text.length).toBeGreaterThan(0);
      expect(entry.consumers.length).toBeGreaterThan(0);
      for (const c of entry.consumers) expect(PLAIN_CONSUMERS.has(c), `${ruleName}:${c}`).toBe(true);
      expect(entry.source.length).toBeGreaterThan(0);
      seenByRule.set(ruleName, new Set());
    }

    for (let i = 0; i < all.length; i += 1) {
      const row = all[i]!;
      expect(ruleMap[row.rule], row.id).toBeDefined();
      expect(row.id.startsWith(row.rule + "/"), row.id).toBe(true);
      expect(seenIds.has(row.id), row.id).toBe(false);
      seenIds.add(row.id);
      if (i > 0) {
        const prev = all[i - 1]!;
        expect(prev.id < row.id, `${prev.id} < ${row.id}`).toBe(true);
      }

      const lk = inputLookupKey(row.input);
      const rset = seenByRule.get(row.rule)!;
      expect(rset.has(lk), `duplicate input in ${row.rule}: ${row.id}`).toBe(false);
      rset.add(lk);

      expect(row.consumers.length, row.id).toBeGreaterThan(0);
      for (const c of row.consumers) expect(PLAIN_CONSUMERS.has(c), `${row.id}:${c}`).toBe(true);

      if (row.expected === "accepted") {
        expect(row.word, row.id).toBeNull();
        expect(row.wordOpen, row.id).toBeUndefined();
        expect(row.wordList, row.id).toBeUndefined();
        expect(row.cause, row.id).toBeUndefined();
        expect(row.next, row.id).toBeUndefined();
        if (
          row.rule.startsWith("bytes.") ||
          (row.rule.startsWith("sign.") && row.rule !== "sign.value" && !OFF_IN_PHASE_1.has(row.id))
        ) {
          const w = row.want ?? {};
          const hasDigest =
            "canonicalSha256" in w ||
            "canonicalUtf8Hex" in w ||
            "signedBytesHex" in w ||
            "recordHash" in w;
          expect(hasDigest, `missing digest in ${row.id}`).toBe(true);
        }
      } else {
        expect(row.expected, row.id).toBe("refused");
        expect(causeSet.has(row.cause ?? ""), row.id).toBe(true);
        expect(nextSet.has(row.next ?? ""), row.id).toBe(true);
        if (row.word === null) {
          expect(row.wordOpen, row.id).toBe(true);
          expect(row.wordList, row.id).toBeUndefined();
        } else if (row.word in REFUSALS) {
          expect(row.wordOpen, row.id).toBeUndefined();
          expect(row.wordList, row.id).toBeUndefined();
        } else {
          expect(row.wordOpen, row.id).toBeUndefined();
          expect(EXTERNAL_WORD_LISTS.has(row.wordList ?? ""), row.id).toBe(true);
        }
      }
    }
  });

  it("no private key, seed or secret appears anywhere in the shared example set", () => {
    const pemHeader = new RegExp(["BEGIN", "(?:[A-Z0-9]+\\s+)*", "PRIVATE", "KEY"].join("\\s*"));
    const forbidden = /\b(seed|mnemonic|privateKey|secret)\b/i;

    for (const file of ["cases.json", "manifest.json", "stand-in.mjs"]) {
      const content = readFileSync(join(V1_DIR, file), "utf8");
      expect(pemHeader.test(content), `${file} pem`).toBe(false);
      expect(forbidden.test(content), `${file} keyword`).toBe(false);
    }
    const testSource = readFileSync(join(V1_DIR, "cases.test.ts"), "utf8");
    expect(pemHeader.test(testSource), "cases.test.ts pem").toBe(false);

    const allowedKeys = new Set(["role", "claim", "publicKeyHex", "account", "keyRevision", "invalidPoint"]);
    for (const [name, actor] of Object.entries(actors())) {
      expect(/^[0-9a-f]{64}$/.test(actor.publicKeyHex), name).toBe(true);
      expect(actor.claim, name).toBe(`did:demos:agent:${actor.publicKeyHex}`);
      for (const k of Object.keys(actor)) {
        expect(allowedKeys.has(k), `${name}.${k}`).toBe(true);
      }
    }
  });

  it("every recorded refusal word matches the contract catalogue with its cause and next step", () => {
    const covered = new Set<string>();
    const externalSeen = new Map<string, Set<string>>();
    const causeSet = new Set<string>(CAUSES);
    const nextSet = new Set<string>(NEXT_STEPS);

    for (const row of examples()) {
      if (row.expected !== "refused" || row.word === null) continue;
      if (row.wordList === undefined) {
        expect(Object.hasOwn(REFUSALS, row.word), row.id).toBe(true);
        const [cause, next] = REFUSALS[row.word]!;
        expect(row.cause, row.id).toBe(cause);
        expect(row.next, row.id).toBe(next);
        covered.add(row.word);
      } else {
        expect(Object.hasOwn(REFUSALS, row.word), `collision ${row.id}`).toBe(false);
        expect(EXTERNAL_WORD_LISTS.has(row.wordList), row.id).toBe(true);
        expect(causeSet.has(row.cause ?? ""), row.id).toBe(true);
        expect(nextSet.has(row.next ?? ""), row.id).toBe(true);
        let words = externalSeen.get(row.wordList);
        if (!words) {
          words = new Set();
          externalSeen.set(row.wordList, words);
        }
        words.add(row.word);
      }
    }

    expect(covered.size).toBe(Object.keys(REFUSALS).length);
    for (const word of Object.keys(REFUSALS)) {
      expect(covered.has(word), `missing REFUSALS word ${word}`).toBe(true);
    }
    for (const [listName, expectedCount] of EXTERNAL_WORD_LISTS.entries()) {
      expect(externalSeen.get(listName)?.size ?? 0, listName).toBe(expectedCount);
    }
  });

  it("the stand-in answers only for exact recorded inputs and refuses everything else", () => {
    expect(STAND_IN_REFUSALS).toStrictEqual({
      "STAND-IN-UNKNOWN-RULE": ["invalid", "stop"],
      "STAND-IN-UNRECORDED-INPUT": ["unsupported", "stop"],
    });

    const acceptedRow = example("bytes.raw/whitespace-and-nfc");
    expect(answerFor(acceptedRow.rule, acceptedRow.input)).toStrictEqual({
      ok: true,
      value: { id: acceptedRow.id, rule: acceptedRow.rule, want: acceptedRow.want ?? null },
    });

    const refusedRow = example("job.id/lowercase");
    expect(answerFor(refusedRow.rule, refusedRow.input)).toStrictEqual({
      ok: false,
      error: { code: refusedRow.word, cause: refusedRow.cause, effect: "none", next: refusedRow.next },
    });

    const pendingRow = example("bytes.listing-size/one-over");
    expect(answerFor(pendingRow.rule, pendingRow.input)).toStrictEqual({
      ok: false,
      error: { code: STAND_IN_PENDING_WORD, cause: pendingRow.cause, effect: "none", next: pendingRow.next },
    });

    for (const badRule of ["no.such.rule", "constructor", "__proto__"]) {
      expect(answerFor(badRule, {})).toStrictEqual({
        ok: false,
        error: { code: "STAND-IN-UNKNOWN-RULE", cause: "invalid", effect: "none", next: "stop" },
      });
      expect(() => examples(badRule)).toThrow(TypeError);
      expect(() => example(badRule)).toThrow(TypeError);
    }

    const recordedDir = example("directory.row/active-valid").input;
    const proxiedNested = { row: new Proxy(recordedDir.row as object, {}) };
    expect(answerFor("directory.row", proxiedNested)).toStrictEqual({
      ok: false,
      error: { code: "STAND-IN-UNRECORDED-INPUT", cause: "unsupported", effect: "none", next: "stop" },
    });

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const altered = { jobId: "01arz3ndektsv4rrffq69g5fa0" };
    const extraKey = { jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", extra: true };
    const sentinel = "never-echo-this-sentinel";

    for (const badInput of [altered, extraKey, undefined, cyclic, 1n, Number.NaN, { jobId: sentinel }]) {
      const res = answerFor("job.id", badInput);
      expect(res).toStrictEqual({
        ok: false,
        error: { code: "STAND-IN-UNRECORDED-INPUT", cause: "unsupported", effect: "none", next: "stop" },
      });
      expect(JSON.stringify(res)).not.toContain(sentinel);
    }
  });

  it("raw byte inputs match exact bytes without decoding UTF-8 or parsing JSON", () => {
    const bomBytes = Buffer.from("efbbbf7b7d", "hex");
    expect(answerFor("bytes.raw", new Uint8Array(bomBytes))).toStrictEqual({
      ok: false,
      error: { code: "BOM", cause: "invalid", effect: "none", next: "stop" },
    });

    const invalidUtf8 = Buffer.from("22ff22", "hex");
    expect(answerFor("bytes.raw", new Uint8Array(invalidUtf8))).toStrictEqual({
      ok: false,
      error: { code: "INVALID-UTF8", cause: "invalid", effect: "none", next: "stop" },
    });

    const dupBytes = Buffer.from('{"a":1,"a":1}', "utf8");
    expect(answerFor("bytes.raw", new Uint8Array(dupBytes))).toStrictEqual({
      ok: false,
      error: { code: "DUPLICATE-MEMBER", cause: "invalid", effect: "none", next: "stop" },
    });

    const nfcBytes = Buffer.from('{ "b": 1, "a": "e\u0301" }', "utf8");
    const nfcRes = answerFor("bytes.raw", new Uint8Array(nfcBytes));
    expect(nfcRes.ok).toBe(true);
    if (nfcRes.ok) expect(nfcRes.value.id).toBe("bytes.raw/whitespace-and-nfc");

    const proxiedBytes = new Proxy(new Uint8Array(bomBytes), {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(answerFor("bytes.raw", proxiedBytes)).toStrictEqual({
      ok: false,
      error: { code: "STAND-IN-UNRECORDED-INPUT", cause: "unsupported", effect: "none", next: "stop" },
    });

    const forged = Object.create(Uint8Array.prototype);
    expect(answerFor("bytes.raw", forged)).toStrictEqual({
      ok: false,
      error: { code: "STAND-IN-UNRECORDED-INPUT", cause: "unsupported", effect: "none", next: "stop" },
    });
  });

  it("tampered files or manifests are refused on load", async () => {
    const load = (dir: string) =>
      import(/* @vite-ignore */ (pathToFileURL(join(dir, "stand-in.mjs")).href + "?t=" + Math.random()));

    await withTempCopy("case-a/test/ingress/cases/v1", async (dir) => {
      const p = join(dir, "cases.json");
      writeFileSync(p, readFileSync(p, "utf8") + " ");
      await expect(load(dir)).rejects.toMatchObject({ code: "STAND-IN-INTEGRITY-FAILED" });
    }, ["cases.json"]);

    await withTempCopy("case-b/test/ingress/cases/v1", async (dir) => {
      const p = join(dir, "stand-in.mjs");
      const text = readFileSync(p, "utf8");
      writeFileSync(p, text.replace("Read-only test", "Read-only Xest"));
      await expect(load(dir)).rejects.toMatchObject({ code: "STAND-IN-INTEGRITY-FAILED" });
    }, ["stand-in.mjs"]);

    await withTempCopy("case-c/test/ingress/cases/v1", async (dir) => {
      const mp = join(dir, "manifest.json");
      const m = JSON.parse(readFileSync(mp, "utf8"));
      m.rules["job.id"].count += 1;
      writeFileSync(mp, JSON.stringify(m));
      await expect(load(dir)).rejects.toMatchObject({ code: "STAND-IN-INTEGRITY-FAILED" });
    }, ["manifest.json"]);

    await withTempCopy("case-d/test/ingress/cases/v1", async (dir) => {
      const mp = join(dir, "manifest.json");
      const m = JSON.parse(readFileSync(mp, "utf8"));
      m.examplesSha256 = "0".repeat(64);
      writeFileSync(mp, JSON.stringify(m));
      await expect(load(dir)).rejects.toMatchObject({ code: "STAND-IN-INTEGRITY-FAILED" });
    }, ["manifest.json"]);

    await withTempCopy("case-e/test/ingress/cases/v1", async (dir) => {
      const cp = join(dir, "cases.json");
      const mp = join(dir, "manifest.json");
      const c = JSON.parse(readFileSync(cp, "utf8"));
      const m = JSON.parse(readFileSync(mp, "utf8"));
      const dup = { ...c.examples[0], id: c.examples[0].rule + "/dup-copy" };
      c.examples.push(dup);
      const newBytes = Buffer.from(JSON.stringify(c) + "\n", "utf8");
      writeFileSync(cp, newBytes);
      m.files["cases.json"] = { sha256: sha256Hex(newBytes), bytes: newBytes.length };
      m.count = c.examples.length;
      const list = c.examples.filter((e: { rule: string }) => e.rule === dup.rule);
      m.rules[dup.rule] = { count: list.length, sha256: sha256Hex(stableKey(list)) };
      m.examplesSha256 = sha256Hex(stableKey(c.examples));
      writeFileSync(mp, JSON.stringify(m));
      await expect(load(dir)).rejects.toMatchObject({ code: "STAND-IN-INTEGRITY-FAILED" });
    }, ["cases.json", "manifest.json"]);
  });

  it("the stand-in refuses to load from a package or build directory", async () => {
    const load = (dir: string) =>
      import(/* @vite-ignore */ (pathToFileURL(join(dir, "stand-in.mjs")).href + "?t=" + Math.random()));

    for (const subpath of [
      "node_modules/@kynesyslabs/dacs/test/ingress/cases/v1",
      "dist/test/ingress/cases/v1",
      "other",
    ]) {
      await withTempCopy(subpath, async (dir) => {
        await expect(load(dir)).rejects.toMatchObject({ code: "STAND-IN-RELEASE-LOAD-FORBIDDEN" });
      }, ["stand-in.mjs"]);
    }
  });

  it("every returned object and array is deeply frozen", () => {
    assertDeepFrozen(manifest());
    assertDeepFrozen(actors());
    assertDeepFrozen(rules());
    assertDeepFrozen(examples());
    assertDeepFrozen(examples("bytes.raw"));
    assertDeepFrozen(example("bytes.raw/bom"));
    assertDeepFrozen(answerFor("bytes.raw", { rawHex: "efbbbf7b7d" }));
    assertDeepFrozen(answerFor("bytes.raw", { rawUtf8Text: '{ "b": 1, "a": "e\u0301" }' }));

    expect(() => {
      (manifest() as { count: number }).count = 999;
    }).toThrow(TypeError);
    expect(() => {
      (examples("bytes.raw") as unknown[]).push({});
    }).toThrow(TypeError);
  });

  it("no shipped source or package manifest references the shared examples or stand-in", () => {
    const srcDirs = [join(SDK_ROOT, "src")];
    for (const entry of readdirSync(join(SDK_ROOT, "packages"), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgSrc = join(SDK_ROOT, "packages", entry.name, "src");
      try {
        readdirSync(pkgSrc);
        srcDirs.push(pkgSrc);
      } catch {
        // package has no src directory
      }
    }
    const needle = /test\/ingress\/cases|stand-in\.mjs/;
    for (const dir of srcDirs) {
      for (const file of listFilesRecursive(dir)) {
        const text = readFileSync(file, "utf8");
        expect(needle.test(text), file).toBe(false);
      }
    }

    const pkgJsonPaths = [
      join(SDK_ROOT, "package.json"),
      ...readdirSync(join(SDK_ROOT, "packages"), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(SDK_ROOT, "packages", e.name, "package.json")),
    ];
    for (const p of pkgJsonPaths) {
      const text = readFileSync(p, "utf8");
      expect(needle.test(text), p).toBe(false);
      const parsed = JSON.parse(text) as { files?: string[]; exports?: Record<string, unknown> };
      for (const f of parsed.files ?? []) expect(f.startsWith("test"), `${p}:files:${f}`).toBe(false);
      for (const [k, v] of Object.entries(parsed.exports ?? {})) {
        expect(JSON.stringify(v).includes("test/"), `${p}:exports:${k}`).toBe(false);
      }
    }

    const policyText = readFileSync(join(SDK_ROOT, "scripts/release-policy.json"), "utf8");
    expect(needle.test(policyText)).toBe(false);
  });

  it("version and domain examples match the pinned Standard revision", () => {
    const casesJson = JSON.parse(readFileSync(join(V1_DIR, "cases.json"), "utf8")) as {
      standardRevision: string;
      moduleVersions: Record<string, string>;
    };
    expect(casesJson.standardRevision).toBe(DACS_STANDARD_PIN);
    expect(casesJson.moduleVersions).toStrictEqual({
      CORE: "0.3",
      "DACS-1": "0.7",
      "DACS-2": "0.6",
      "DACS-3": "0.5",
      "DACS-4": "0.8",
      "DACS-5": "0.5",
    });

    const registry = new Set<string>(SIGNATURE_DOMAIN_SEPARATORS);
    const seen = new Set<string>();
    for (const row of examples()) {
      if (!row.rule.startsWith("sign.") || row.rule === "sign.value") continue;
      if (row.id === "sign.pair/recorded-listing-and-bundle") continue;
      const dom = row.input.domain as string;
      if (row.expected === "accepted") {
        expect(registry.has(dom), `${row.id} domain ${dom}`).toBe(true);
        seen.add(dom);
      }
    }
    for (const sep of SIGNATURE_DOMAIN_SEPARATORS) {
      expect(seen.has(sep), `missing separator ${sep}`).toBe(true);
    }
  });

  it("challenge replacement matrix, own list, credential and signature-limit examples are complete", () => {
    const replaceRows = examples("challenge.replace");
    expect(replaceRows.some((r) => r.id === "challenge.replace/late-answer-after-replacement")).toBe(true);
    for (const dir of ["b2s", "s2b"]) {
      for (const kind of ["late", "stranger"]) {
        for (const st of ["while-open", "while-checked", "after-accepted", "after-expired"]) {
          expect(replaceRows.some((r) => r.id === `challenge.replace/${dir}-${kind}-${st}`), `${dir}-${kind}-${st}`).toBe(true);
        }
      }
    }

    const decisions = new Set<string>();
    const reasons = new Set<string>();
    for (const row of examples("credential.result")) {
      const w = row.want ?? {};
      if (typeof w.decision === "string") decisions.add(w.decision);
      if (typeof w.reason === "string") reasons.add(w.reason);
      const counts = w.counts as { reason?: string } | undefined;
      if (counts?.reason) reasons.add(counts.reason);

      const inp = row.input;
      if (inp.proven === false || inp.nodeAnswered === false || inp.recipeUsable === false || inp.domainPresent === false || inp.httpStatus === 500) {
        if ("decision" in w) {
          expect(w.decision !== "pass" && w.decision !== "fail", row.id).toBe(true);
        }
      }
    }
    for (const d of ["pass", "fail", "error", "indeterminate"]) {
      expect(decisions.has(d), `missing decision ${d}`).toBe(true);
    }
    expect(reasons.has("proof-out-of-date")).toBe(true);
    expect(reasons.has("older-than-limit")).toBe(true);

    expect(example("bytes.listing-size/exactly-16384").expected).toBe("accepted");
    expect(example("bytes.listing-size/one-over").expected).toBe("refused");
    expect(example("bytes.listing-size/long-signer-name").expected).toBe("accepted");
    expect(example("sign.value/canonical-base64url").expected).toBe("accepted");
    expect(example("sign.value/wrong-length-65").expected).toBe("refused");
    expect(example("sign.value/ecdsa-secp256k1-value-96").expected).toBe("accepted");
    expect(example("sign.value/ecdsa-secp256k1-value-over-96").expected).toBe("refused");
    expect(example("sign.value/sr1-aggregate-long-value").expected).toBe("accepted");
  });

  it("profile modules spacing and default age setting examples match their rules", () => {
    const exactModules = '"modules":{"CORE":"0.3","DACS-1":"0.7","DACS-2":"0.6","DACS-3":"0.5","DACS-4":"0.8","DACS-5":"0.5"}';
    const outerExact = example("profile.peer/noncanonical-outer-exact-modules");
    const outerExactText = (outerExact.input.peer as { rawUtf8Text: string }).rawUtf8Text;
    expect(outerExact.expected).toBe("accepted");
    expect(outerExactText).toContain("\n");
    expect(outerExactText).toContain(exactModules);

    const spacedModules = example("profile.peer/spaces-inside-modules");
    const spacedText = (spacedModules.input.peer as { rawUtf8Text: string }).rawUtf8Text;
    expect(spacedModules.expected).toBe("refused");
    expect(spacedModules.word).toBe("PROFILE-PEER-UNKNOWN");
    expect(spacedModules.cause).toBe("unsupported");
    expect(spacedModules.next).toBe("stop");
    expect(spacedText).not.toContain(exactModules);
    expect(spacedText).toContain('"modules": {\n');
    expect(JSON.parse(spacedText)).toStrictEqual(JSON.parse(outerExactText));

    const ageDefault = example("credential.requirement/age-default");
    expect(ageDefault.expected).toBe("accepted");
    expect("setting" in ageDefault.input).toBe(false);
    expect(ageDefault.input).toStrictEqual({ settingSaved: false });
    expect(ageDefault.want).toStrictEqual({ domainSec: 7_776_000, leiSec: 7_776_000 });
    expect(typeof ageDefault.note).toBe("string");
    expect((ageDefault.note ?? "").length).toBeGreaterThan(0);
  });

  it("two-part signing examples match sessionBindingBytes and autoAcceptInstanceBytes", () => {
    const sb = example("sign.two-part/session-binding");
    const sbBytes = sessionBindingBytes(
      sb.input.sessionKeyHex as string,
      sb.input.bundleHash as string,
    );
    expect(sb.want?.signedBytesHex).toBe(Buffer.from(sbBytes).toString("hex"));
    expect(sb.want?.recordHash).toBeUndefined();
    expect(sb.note).toContain("Two framed 64-hex values, never one hash");
    const sbSignerKey = (sb.want?.signer as string).slice("did:demos:agent:".length);
    expect(
      ed25519Verify(
        sbBytes,
        Buffer.from(sb.want?.signature as string, "base64url"),
        publicKeyFromRaw(Buffer.from(sbSignerKey, "hex")),
      ),
    ).toBe(true);

    const aa = example("sign.two-part/auto-accept-instance");
    const aaBytes = autoAcceptInstanceBytes(
      aa.input.agreementHash as string,
      aa.input.autoAcceptCommitmentHash as string,
    );
    expect(aa.want?.signedBytesHex).toBe(Buffer.from(aaBytes).toString("hex"));
    expect(aa.want?.recordHash).toBeUndefined();
    expect(aa.note).toContain("Two framed 64-hex values, never one hash");
    const aaSignerKey = (aa.want?.signer as string).slice("did:demos:agent:".length);
    expect(
      ed25519Verify(
        aaBytes,
        Buffer.from(aa.want?.signature as string, "base64url"),
        publicKeyFromRaw(Buffer.from(aaSignerKey, "hex")),
      ),
    ).toBe(true);
  });

  it("every signing example that is switched off stays accepted and says so in its note", () => {
    const off = examples().filter(
      (row) => row.rule.startsWith("sign.") && row.expected === "accepted" && (row.note ?? "").includes("switched off"),
    );
    expect(off.map((row) => row.id).sort()).toEqual([...OFF_IN_PHASE_1].sort());
  });

  it("signing pairs, hashes, wire envelopes, and recorded signatures recompute cleanly", () => {
    const actorByClaim = new Map<string, PublicTestActor>(
      Object.values(actors()).map((a) => [a.claim, a]),
    );
    const sellerKey = publicKeyFromRaw(Buffer.from(actors()["actor-seller"]!.publicKeyHex, "hex"));
    const separators = ARTIFACT_SEPARATORS as Readonly<Record<string, string>>;

    for (const row of examples("sign.pair")) {
      if (!row.input.record) continue;
      const rt = row.input.recordType as string;
      const dom = row.input.domain as string;
      if (Object.hasOwn(separators, rt)) {
        expect(dom, `${row.id} domain mismatch for ${rt}`).toBe(separators[rt]);
      }
      const record = row.input.record as Record<string, unknown>;
      const rHash = rt === "IdentityBundle"
        ? identityBundleHash(record as never)
        : contentHash(record);
      expect(row.want?.recordHash, row.id).toBe(rHash);
      const signedBuf = Buffer.from(dom + rHash, "utf8");
      expect(row.want?.signedBytesHex, row.id).toBe(signedBuf.toString("hex"));
      expect(
        ed25519Verify(signedBuf, Buffer.from(row.want?.signature as string, "base64url"), sellerKey),
        row.id,
      ).toBe(true);
    }

    const policyRow = example("contract.policy/one-valid-complete");
    const found = (policyRow.input.found as readonly Record<string, unknown>[])[0]!;
    expect(policyRow.want?.digest).toBe(sha256Hex(canonicalize(found)));

    const verifyEnvelope = (env: { payload: Record<string, unknown>; signature: string }, label: string) => {
      expect(Object.keys(env).sort(), label).toEqual(["payload", "signature"]);
      const buyer = actorByClaim.get(env.payload.buyer as string);
      expect(buyer, `${label} buyer actor`).toBeDefined();
      const signed = Buffer.from(DACS_SELLER_HTTP_DOMAINS.request + canonicalize(env.payload), "utf8");
      expect(
        ed25519Verify(
          signed,
          Buffer.from(env.signature, "base64url"),
          publicKeyFromRaw(Buffer.from(buyer!.publicKeyHex, "hex")),
        ),
        label,
      ).toBe(true);
    };

    for (const row of [...examples("profile.peer"), ...examples("profile.job"), example("admission.record/own-statement-only")]) {
      const peer = row.input.peer ?? row.input.peerRequest;
      if (peer !== undefined && peer !== null) {
        expect(typeof row.input.jobId === "string" || row.id.startsWith("admission.record/"), row.id).toBe(true);
        const env = typeof (peer as { rawUtf8Text?: unknown }).rawUtf8Text === "string"
          ? JSON.parse((peer as { rawUtf8Text: string }).rawUtf8Text)
          : peer;
        verifyEnvelope(env as { payload: Record<string, unknown>; signature: string }, row.id);
      }
      if (row.input.saved !== undefined && row.input.saved !== null) {
        const saved = row.input.saved as { bytes: { rawUtf8Text: string }; hash: string; policyDigest: string };
        if (row.id === "profile.job/unpaid-saved-hash-mismatch") {
          expect(sha256Hex(saved.bytes.rawUtf8Text), `${row.id} saved.hash`).not.toBe(saved.hash);
        } else {
          expect(sha256Hex(saved.bytes.rawUtf8Text), `${row.id} saved.hash`).toBe(saved.hash);
        }
        expect(typeof saved.policyDigest, `${row.id} saved.policyDigest`).toBe("string");
        verifyEnvelope(JSON.parse(saved.bytes.rawUtf8Text), `${row.id}:saved`);
      }
    }

    for (const id of [
      "vet.presentation/good",
      "vet.presentation/unknown-field-kept",
      "vet.presentation/unknown-claim-beside-seller",
      "vet.presentation/unknown-claim-beside-buyer",
    ]) {
      const row = example(id);
      expect(row.want?.bundleHash, id).toBe(identityBundleHash(row.input.bundle as never));
    }
  });

  it("vet.presentation rows match checkPresentation and expected consumer lists", () => {
    const expectedCheck: Readonly<Record<string, "ok" | string>> = {
      "vet.presentation/good": "ok",
      "vet.presentation/unknown-field-kept": "ok",
      "vet.presentation/wrong-separator": "signature-wrong",
      "vet.presentation/changed-after-signing": "signature-wrong",
      "vet.presentation/signed-by-another-key": "signature-wrong",
      "vet.presentation/missing-nonce": "other-nonce",
      "vet.presentation/wrong-nonce": "other-nonce",
      "vet.presentation/unsupported-kind": "unsupported-kind",
      "vet.presentation/wrong-presenter-party": "wrong-presenter",
      "vet.presentation/hex-signature-no-0x": "signature-malformed",
      "vet.presentation/hex-signature-with-0x": "signature-malformed",
      "vet.presentation/presenter-listed-twice-claims": "presenter-listed-twice",
      "vet.presentation/presenter-listed-twice-signatures": "signature-malformed",
      "vet.presentation/unreadable-claim": "malformed",
      "vet.presentation/claim-unreadable": "claim-unreadable",
      "vet.presentation/presenter-key-under-other-kind-key": "wrong-presenter",
      "vet.presentation/presenter-key-under-other-kind-demos": "wrong-presenter",
      "vet.presentation/off-curve-public-key": "signature-wrong",
      "vet.presentation/small-order-public-key": "signature-wrong",
      "vet.presentation/unknown-claim-beside-seller": "ok",
      "vet.presentation/unknown-claim-beside-buyer": "ok",
      "vet.presentation/unknown-claim-never-satisfies": "ok",
    };

    for (const row of examples("vet.presentation")) {
      if (!row.input.bundle || !row.input.expectedNonce) continue;
      const result = checkPresentation(row.input.bundle, {
        nonce: row.input.expectedNonce as string,
        for: { subject: row.input.expectedParty as string },
      });
      const actual = result.ok ? "ok" : result.refusal;
      expect(actual, row.id).toBe(expectedCheck[row.id]);
    }

    expect(isIdentityBundle(example("vet.presentation/unsupported-kind").input.bundle)).toBe(true);
    expect(isIdentityBundle(example("vet.presentation/unreadable-claim").input.bundle)).toBe(false);
    expect(isIdentityBundle(example("vet.presentation/claim-unreadable").input.bundle)).toBe(true);

    const expectedConsumers: Readonly<Record<string, readonly string[]>> = {
      "vet.presentation/presenter-listed-twice-claims": ["identity-presentation"],
      "vet.presentation/presenter-listed-twice-signatures": ["identity-presentation"],
      "vet.presentation/unreadable-claim": ["identity-presentation", "bytes"],
      "vet.presentation/presenter-key-under-other-kind-key": ["identity-presentation"],
      "vet.presentation/presenter-key-under-other-kind-demos": ["identity-presentation"],
      "vet.presentation/off-curve-public-key": ["identity-presentation"],
      "vet.presentation/small-order-public-key": ["identity-presentation"],
      "vet.presentation/member-without-canonical-form-magnitude": ["identity-presentation", "bytes"],
      "vet.presentation/member-without-canonical-form-surrogate": ["identity-presentation", "bytes"],
      "vet.presentation/unknown-claim-beside-seller": ["identity-presentation"],
      "vet.presentation/unknown-claim-beside-buyer": ["identity-presentation"],
      "vet.presentation/unknown-claim-never-satisfies": ["identity-presentation"],
    };
    for (const [id, consumers] of Object.entries(expectedConsumers)) {
      expect(example(id).consumers, id).toStrictEqual(consumers);
    }
  });

  it("domain credential metadata and age border rows match their timestamps", () => {
    for (const id of ["credential.result/domain-proven", "credential.result/domain-other-account"]) {
      const bundle = example(id).input.bundle as { claims: { ref: string; metadata?: { demosGcrDomain?: Record<string, unknown> } }[] };
      const meta = bundle.claims[1]?.metadata?.demosGcrDomain;
      expect(meta, id).toBeDefined();
      expect(meta?.context, id).toBe("web2.domain");
      expect(meta?.hostname, id).toBe("shop.example");
      expect(/^[0-9a-f]{64}$/.test(meta?.account as string), id).toBe(true);
      expect(meta?.proofUrl, id).toBe("https://shop.example/.well-known/demos-cci.txt");
      expect(typeof meta?.recordedAt, id).toBe("number");
    }

    const atLimit = example("credential.result/domain-at-age-limit");
    expect(atLimit.input.atMs).toBe((atLimit.input.verifiedAt as number) + (atLimit.input.recipeMaxAgeSec as number) * 1000);
    expect(atLimit.want?.decision).toBe("pass");

    const overLimit = example("credential.result/domain-over-age-limit");
    expect(overLimit.input.atMs).toBeGreaterThan((overLimit.input.verifiedAt as number) + (overLimit.input.recipeMaxAgeSec as number) * 1000);
    expect(overLimit.want?.decision).toBe("fail");
    expect(overLimit.want?.reason).toBe("proof-out-of-date");

    const lastSec = example("credential.result/domain-last-second-of-limit");
    expect(lastSec.input.atMs).toBe((lastSec.input.verifiedAt as number) + (lastSec.input.limitSec as number) * 1000);
    expect((lastSec.want?.counts as { decision?: string })?.decision).toBe("pass");

    const afterSec = example("credential.result/domain-first-second-after-limit");
    expect(afterSec.input.atMs).toBeGreaterThan((afterSec.input.verifiedAt as number) + (afterSec.input.limitSec as number) * 1000);
    expect((afterSec.want?.counts as { decision?: string; reason?: string })?.decision).toBe("fail");
    expect((afterSec.want?.counts as { decision?: string; reason?: string })?.reason).toBe("older-than-limit");

    const kept = example("credential.result/kept-pass-used");
    expect(kept.input.atMs).toBeLessThanOrEqual((kept.input.verifiedAt as number) + (kept.input.limitSec as number) * 1000);
    expect(kept.want?.decision).toBe("pass");
    expect(kept.want?.fetched).toBe(false);
  });

  it("stand-in refuses lone surrogates, getters, hidden members, extra array members, and deep inputs without throwing", () => {
    const unrecorded = {
      ok: false,
      error: { code: "STAND-IN-UNRECORDED-INPUT", cause: "unsupported", effect: "none", next: "stop" },
    };

    expect(answerFor("bytes.raw", { rawUtf8Text: "\uD800" })).toStrictEqual(unrecorded);
    expect(answerFor("bytes.raw", { rawUtf8Text: '{"s":"\uD800"}' })).toStrictEqual(unrecorded);
    expect(answerFor("job.id", { jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV\uD800" })).toStrictEqual(unrecorded);

    let getterRan = false;
    const withGetter = {};
    Object.defineProperty(withGetter, "jobId", {
      enumerable: true,
      get() {
        getterRan = true;
        return "01ARZ3NDEKTSV4RRFFQ69G5FAV";
      },
    });
    expect(answerFor("job.id", withGetter)).toStrictEqual(unrecorded);
    expect(getterRan).toBe(false);

    const throwingGetter = {};
    Object.defineProperty(throwingGetter, "jobId", {
      enumerable: true,
      get() {
        throw new Error("getter must not run");
      },
    });
    expect(answerFor("job.id", throwingGetter)).toStrictEqual(unrecorded);

    const withHidden = { jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" };
    Object.defineProperty(withHidden, "hidden", { value: 1, enumerable: false });
    expect(answerFor("job.id", withHidden)).toStrictEqual(unrecorded);

    const row = example("credential.result/fifth-domain");
    const domainsWithExtra = [...(row.input.domains as string[])];
    (domainsWithExtra as unknown as Record<string, unknown>).extra = 1;
    expect(answerFor(row.rule, { domains: domainsWithExtra })).toStrictEqual(unrecorded);

    let arrayGetterRan = false;
    const domainsWithGetter = [...(row.input.domains as string[])];
    Object.defineProperty(domainsWithGetter, 0, {
      enumerable: true,
      get() {
        arrayGetterRan = true;
        return "domain:one.example";
      },
    });
    expect(answerFor(row.rule, { domains: domainsWithGetter })).toStrictEqual(unrecorded);
    expect(arrayGetterRan).toBe(false);

    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 20_000; i += 1) deep = { n: deep };
    expect(answerFor("job.id", deep)).toStrictEqual(unrecorded);
  });
});
