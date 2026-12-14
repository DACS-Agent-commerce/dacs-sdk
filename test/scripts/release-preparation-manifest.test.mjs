import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadPolicy, prepare } from "../../scripts/release-checks.mjs";
import { validatePolicy } from "../../scripts/release-policy-rules.mjs";
import { fixturePolicy, sourceTree, writePolicy } from "./fixtures/release-source-tree.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const policy = await loadPolicy(root);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

test("each pinned preparation manifest hash matches its package's current manifest", async () => {
  for (const definition of policy.packages) {
    const bytes = await readFile(join(root, definition.directory, "package.json"));
    assert.equal(definition.preparationManifestSha256, sha256(bytes), definition.name);
  }
});

test("each private package's recorded preparation manifest hash is the hash of its checked-in manifest", async () => {
  for (const definition of policy.packages) {
    const bytes = await readFile(join(root, definition.directory, "package.json"));
    if (JSON.parse(bytes).private === true) assert.equal(definition.preparationManifestSha256, sha256(bytes), definition.name);
  }
});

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

test("preparation checks exact source manifest bytes for every package, including private manifests", { timeout: 120_000 }, async () => {
  const fixture = await mkdtemp(join(tmpdir(), "dacs-manifest-pins-"));
  try {
    const pinned = fixturePolicy();
    await sourceTree(fixture, undefined, false, pinned);
    for (const definition of pinned.packages) {
      definition.preparationManifestSha256 = sha256(await readFile(join(fixture, definition.directory, "package.json")));
    }
    await writePolicy(fixture, pinned);
    const control = await prepare(fixture, join(fixture, "control"), () => {});
    assert.deepEqual(control.errors, []);
    assert.equal(control.artifacts.length, pinned.packages.length);
    for (const privateManifest of [false, true]) {
      for (const definition of pinned.packages) {
        const path = join(fixture, definition.directory, "package.json");
        const bytes = await readFile(path, "utf8");
        await writeFile(path, privateManifest ? JSON.stringify({ ...JSON.parse(bytes), private: true }) : bytes + "\n");
      }
      const changed = await prepare(fixture, join(fixture, privateManifest ? "private" : "whitespace"), () => {});
      for (const definition of pinned.packages) {
        assert.ok(changed.errors.includes(`${definition.name}: preparation manifest hash differs from policy`), definition.name);
        assert.ok(!changed.artifacts.some(artifact => artifact.manifest.name === definition.name), definition.name);
      }
    }
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
