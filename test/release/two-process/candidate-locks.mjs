// A stand-in for the registry install of a frozen candidate whose archives hold only a manifest. It writes the two lock receipts such an
// install leaves, runs no command, and accepts only the candidate it was made for.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PHASES } from "./fresh-install.mjs";

const NATIVE_ADDON = Object.freeze({ version: "1.0.0", integrity: "sha512-" + "B".repeat(86) + "==" });

export function createCandidateLockConsume({ artifacts: expected, archives }) {
  const calls = [];
  async function consume(artifacts, scratch, log, options) {
    assert.ok(options.execute === undefined && options.outputDirectory, "options");
    const plain = artifact => Object.fromEntries(Object.entries(artifact).filter(([name]) => name !== "tarball"));
    assert.deepEqual(artifacts.map(plain), expected.map(plain));
    for (const [index, { tarball }] of artifacts.entries()) {
      const own = expected[index].tarball;
      assert.ok([own, join(scratch, "archives", basename(own))].includes(tarball), tarball);
    }
    calls.push({ outputDirectory: options.outputDirectory, options: Object.keys(options).filter(name => options[name] !== undefined).sort() });
    for (const phase of PHASES) {
      const rows = archives.map(({ name, version, integrity }) => ["node_modules/" + name, { version, integrity }]);
      if (phase === "with-native") rows.push(["node_modules/fixture-native-addon", NATIVE_ADDON]);
      mkdirSync(join(options.outputDirectory, phase), { recursive: true });
      writeFileSync(join(options.outputDirectory, phase, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...Object.fromEntries(rows) } }));
    }
  }
  return Object.assign(consume, { calls });
}
