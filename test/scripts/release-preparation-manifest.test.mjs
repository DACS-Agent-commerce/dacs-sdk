import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { loadPolicy, prepare } from "../../scripts/release-checks.mjs";
import { validatePolicy } from "../../scripts/release-policy-rules.mjs";
import { fixturePolicy, sourceTree, writePolicy } from "./fixtures/release-source-tree.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const policy = await loadPolicy(root);
const manifestDigest = bytes => sha256Hex(canonicalize(JSON.parse(bytes)));

test("preparation manifest pins accept only lowercase SHA-256 digests for every package", () => {
  for (const definition of policy.packages) {
    for (const value of [null, 1, {}, "", "a".repeat(63), "A".repeat(64), "g".repeat(64), "a".repeat(64) + "\n"]) {
      const damaged = structuredClone(policy);
      damaged.packages.find(entry => entry.name === definition.name).preparationManifestSha256 = value;
      assert.throws(() => validatePolicy(damaged), /preparationManifestSha256 must be a lowercase SHA-256 digest/, definition.name);
    }
    const valid = structuredClone(policy);
    valid.packages.find(entry => entry.name === definition.name).preparationManifestSha256 = "a".repeat(64);
    assert.doesNotThrow(() => validatePolicy(valid));
  }
});

test("preparation compares the sorted-key manifest of every package: reformatting passes, a changed value, private manifests included, is refused", { timeout: 120_000 }, async () => {
  const fixture = await mkdtemp(join(tmpdir(), "dacs-manifest-pins-"));
  try {
    const pinned = fixturePolicy();
    await sourceTree(fixture, undefined, false, pinned);
    for (const definition of pinned.packages) {
      definition.preparationManifestSha256 = manifestDigest(await readFile(join(fixture, definition.directory, "package.json"), "utf8"));
    }
    await writePolicy(fixture, pinned);
    const control = await prepare(fixture, join(fixture, "control"), () => {});
    assert.deepEqual(control.errors, []);
    assert.equal(control.artifacts.length, pinned.packages.length);
    for (const privateManifest of [false, true]) {
      for (const definition of pinned.packages) {
        const path = join(fixture, definition.directory, "package.json");
        const text = await readFile(path, "utf8");
        await writeFile(path, privateManifest ? JSON.stringify({ ...JSON.parse(text), private: true }) : JSON.stringify(JSON.parse(text), null, 4) + "\n");
      }
      const changed = await prepare(fixture, join(fixture, privateManifest ? "private" : "reformatted"), () => {});
      for (const definition of pinned.packages) {
        const refused = changed.errors.includes(`${definition.name}: preparation manifest hash differs from policy`);
        assert.equal(refused, privateManifest, definition.name);
        assert.equal(changed.artifacts.some(artifact => artifact.manifest.name === definition.name), !privateManifest, definition.name);
      }
    }
  } finally { await rm(fixture, { recursive: true, force: true }); }
});

test("the release policy pins only the client preparation manifest", () => {
  assert.deepEqual(policy.packages.filter(definition => definition.preparationManifestSha256 !== undefined).map(definition => definition.name), ["@kynesyslabs/dacs-client"]);
});
