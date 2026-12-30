import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { canonicalize } from "../../../../src/canonical/jcs.js";
import { ed25519Verify, publicKeyFromRaw } from "../../../../src/crypto/ed25519Verify.js";
import { DACS_SELLER_HTTP_DOMAINS } from "../../../../src/wire/routes.js";
// @ts-expect-error plain Node ESM test helper without a declaration file
import * as rawV1 from "../v1/stand-in.mjs";
// @ts-expect-error plain Node ESM test helper without a declaration file
import * as rawV2 from "./stand-in.mjs";

interface Example { readonly id: string; readonly rule: string; readonly input: Record<string, unknown> }
interface CaseSet {
  readonly CASE_SET_VERSION: string;
  manifest(): Record<string, unknown> & { contracts: Record<string, string>; rules: Record<string, unknown>; examplesSha256: string; count: number };
  actors(): Record<string, { claim: string; publicKeyHex: string }>;
  examples(rule?: string): readonly Example[];
  example(id: string): Example;
}
const v1 = rawV1 as CaseSet, v2 = rawV2 as CaseSet & { stableJson(value: unknown): string };
const DIR = fileURLToPath(new URL("./", import.meta.url)), ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const sha256Hex = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const replaced = v2.examples().filter((row) => row.rule.startsWith("profile."));
const policies = v2.examples("contract.policy");

it("version 2 supersedes version 1, which stays readable and unchanged", () => {
  expect([v1.manifest().version, v1.manifest().supersedes, v1.examples().length]).toEqual(["v1", null, 379]);
  expect(sha256Hex(readFileSync(join(DIR, "../v1/cases.json")))).toBe("5b4ec6b40389eb3ebfead1cfea2f7a18f6aaca1a78e19db07774d8981b0aad86");
  const m = v2.manifest();
  expect(m).toMatchObject({ version: "v2", supersedes: "v1", supersededExamplesSha256: v1.manifest().examplesSha256, count: 379, replaced: 55 });
  expect(m.examplesSha256).toBe(sha256Hex(v2.stableJson(v2.examples())));
  expect(m.examplesSha256).not.toBe(v1.manifest().examplesSha256);
  for (const [file, digest] of Object.entries(m.contracts)) expect(sha256Hex(readFileSync(join(ROOT, file))), file).toBe(digest);
  for (const rule of Object.keys(v1.manifest().rules)) {
    const rows = v2.examples(rule);
    expect(m.rules[rule], rule).toStrictEqual({ count: rows.length, sha256: sha256Hex(v2.stableJson(rows)) });
  }
});

interface PolicyInput { found: { versions: Record<string, unknown> }[]; approved: string[] }
const digestOf = (policy: unknown): string => sha256Hex(canonicalize(policy as never));
/** Version 1's digest of each example policy to version 2's digest of the same policy with the new key. */
const renewed = new Map(v1.examples("contract.policy").flatMap((row) => (row.input as unknown as PolicyInput).found.map((policy) =>
  [digestOf(policy), digestOf({ ...policy, versions: { ...policy.versions, recordWrites: "before-agreement/v1" } })] as const)));
const renew = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, x: unknown) => typeof x === "string" ? renewed.get(x) ?? x : x));

it("the 10 policy examples differ only by recordWrites and the digest that follows from it", () => {
  expect(policies.length).toBe(10);
  for (const row of policies) {
    const old = v1.example(row.id), input = row.input as unknown as PolicyInput;
    expect(input.found.every((policy) => policy.versions.recordWrites === "before-agreement/v1"), row.id).toBe(true);
    const back = { ...row, input: { ...input, found: input.found.map((policy) => ({ ...policy, versions: { ...policy.versions, recordWrites: undefined } })) } };
    expect(JSON.parse(JSON.stringify(back)), row.id).toStrictEqual(renew(old));
  }
});

it("the 45 profile examples differ only by recordWrites, that digest, the buyer who signs them and the hash of the saved bytes", () => {
  expect(replaced.length).toBe(45);
  for (const row of v1.examples()) if (!row.rule.startsWith("profile.") && row.rule !== "contract.policy") expect(v2.example(row.id), row.id).toBe(row);
  const oldBuyer = v1.actors()["actor-revised-buyer"]!.claim, newBuyer = v2.actors()["actor-records-buyer"]!.claim;
  const plain = (row: Example): unknown => JSON.parse(JSON.stringify(row, (key, value: unknown) => {
    if (key === "recordWrites" || key === "signature" || (key === "hash" && value !== "0".repeat(64))) return undefined;
    return key === "rawUtf8Text" ? JSON.parse(value as string) : value;
  }).replaceAll(newBuyer, oldBuyer).replaceAll(newBuyer.slice(-64), oldBuyer.slice(-64)));
  for (const row of replaced) {
    expect(plain(row), row.id).toStrictEqual(renew(plain(v1.example(row.id))));
    // JSON text inside the example is escaped, so read the keys without their quotes.
    const text = JSON.stringify(row.input), count = (key: string) => text.split(key).length - 1;
    const older = ["profile.local/older-tp1", "profile.peer/tp1-old-revision"].includes(row.id);
    expect(count("before-agreement/v1"), row.id).toBe(count("pinVersion") - (older ? 1 : 0));
  }
});

it("every envelope is signed by its buyer and every saved hash names its bytes", () => {
  const keys = new Map(Object.values(v2.actors()).map((actor) => [actor.claim, actor.publicKeyHex]));
  const verify = (env: { payload: Record<string, unknown>; signature: string }, label: string) => expect(ed25519Verify(
    Buffer.from(DACS_SELLER_HTTP_DOMAINS.request + canonicalize(env.payload), "utf8"), Buffer.from(env.signature, "base64url"),
    publicKeyFromRaw(Buffer.from(keys.get(env.payload.buyer as string)!, "hex"))), label).toBe(true);
  let envelopes = 0;
  for (const { id, input } of replaced) {
    const peer = input.peer as { rawUtf8Text?: string } | undefined, saved = input.saved as { bytes: { rawUtf8Text: string }; hash: string } | undefined;
    if (peer) { envelopes++; verify(peer.rawUtf8Text === undefined ? peer as never : JSON.parse(peer.rawUtf8Text), id); }
    if (saved) {
      envelopes++;
      verify(JSON.parse(saved.bytes.rawUtf8Text), `${id}:saved`);
      expect(sha256Hex(saved.bytes.rawUtf8Text) === saved.hash, id).toBe(id !== "profile.job/unpaid-saved-hash-mismatch");
    }
  }
  expect(envelopes).toBe(35);
});

it("a changed file is refused on load", async () => {
  for (const name of ["cases.json", "stand-in.mjs", "manifest.json"]) {
    const root = mkdtempSync(join(tmpdir(), "dacs-cases-v2-")), dir = join(root, "test/ingress/cases");
    try {
      for (const version of ["v1", "v2"]) {
        mkdirSync(join(dir, version), { recursive: true });
        for (const file of ["cases.json", "stand-in.mjs", "manifest.json"]) copyFileSync(join(DIR, "..", version, file), join(dir, version, file));
      }
      const load = (query: string) => import(/* @vite-ignore */ pathToFileURL(join(dir, "v2/stand-in.mjs")).href + query);
      expect(((await load("?whole")) as CaseSet).examples().length).toBe(379);
      const path = join(dir, "v2", name), text = readFileSync(path, "utf8");
      writeFileSync(path, name === "manifest.json" ? text.replace('"count": 379', '"count": 378') : text + " ");
      await expect(load("?changed"), name).rejects.toMatchObject({ code: "STAND-IN-INTEGRITY-FAILED" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 60_000);
