import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assertCombiningMarkLimit } from "../../src/canonical/combining.js";

it("admits the fixture, vector, example and conformance texts", () => {
  const roots = [
    "conformance", "vectors", "examples", "vendor/DACS-Standard/conformance",
    "test/fixtures", "test/discovery/fixtures", "test/scripts/fixtures",
    "test/substrate/fixtures", "test/wire/fixtures", "packages/dacs-client/test/fixtures",
    "packages/dacs-node/vectors", "packages/dacs-node/test/fixtures",
    "packages/dacs-node/test-postgres/fixtures", "packages/dacs-seller/test/fixtures",
    "packages/dacs-seller/test/vectors", "packages/dacs-seller/vectors",
  ];
  let count = 0;
  for (const root of roots) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const text = readFileSync(path, "utf8").replace(/\\u([0-9a-f]{4})/gi,
        (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      expect(() => assertCombiningMarkLimit(text), path).not.toThrow();
      count++;
    }
  }
  expect(count).toBeGreaterThanOrEqual(285);
});
