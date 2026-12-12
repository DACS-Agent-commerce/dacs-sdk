// The seller kit exports only its root, package.json and PROFILE.json. This scan keeps every script, workflow, source, test
// and document from naming any other package specifier of it, so a new deep import fails here instead of at install time.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const MAX_SCANNED_FILE_BYTES = 8 * 1024 * 1024;
// A seller specifier whose remainder is not package.json or PROFILE.json. A path inside node_modules (".../node_modules/@kynesyslabs/...")
// is a file on disk, not a specifier.
const DEEP_SELLER_SPECIFIER = /(?<!\/)@kynesyslabs\/dacs-seller\/(?!(?:package|PROFILE)\.json\b)/;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "vendor", "dist", ".git"]);
const SKIPPED_PATHS = new Set(["packages/dacs-client/records"]);
const SKIPPED_FILES = new Set(["package-lock.json"]);
// This file, and the installed-package test, which names refused specifiers on purpose.
const ALLOWED = new Set(["test/scripts/release-kit-boundary.test.mjs", "packages/dacs-seller/test/installed-package.test.mjs"]);

// Every regular file under `base`/`path` (a file or a directory), as a path relative to `base`; symlinks are not followed.
function regularFiles(base, path) {
  const absolute = join(base, path), stat = lstatSync(absolute, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink()) return [];
  if (stat.isFile()) return SKIPPED_FILES.has(path.split("/").at(-1)) ? [] : [path];
  if (!stat.isDirectory() || SKIPPED_PATHS.has(path)) return [];
  return readdirSync(absolute).filter(name => !SKIPPED_DIRECTORIES.has(name)).flatMap(name => regularFiles(base, path ? `${path}/${name}` : name));
}

// The scanned trees: scripts, workflows, tools, docs, tests, each package's src and test, and every Markdown file under packages/.
function scannedFiles(base) {
  const packages = readdirSync(join(base, "packages"));
  const markdown = regularFiles(base, "packages").filter(path => path.endsWith(".md"));
  const trees = ["scripts", ".github", "tools", "docs", "test", "README.md", ...packages.flatMap(name => [`packages/${name}/src`, `packages/${name}/test`])];
  return [...new Set([...trees.flatMap(path => regularFiles(base, path)), ...markdown])].sort();
}

// Each `file:line` under `base` that names a deep seller specifier, outside the allowed files.
function deepSellerSpecifiers(base) {
  return scannedFiles(base).filter(path => !ALLOWED.has(path)).flatMap(path => {
    const size = lstatSync(join(base, path)).size;
    assert.ok(size <= MAX_SCANNED_FILE_BYTES, `${path} is ${size} bytes, over the ${MAX_SCANNED_FILE_BYTES}-byte scan limit`);
    return readFileSync(join(base, path), "utf8").split("\n").flatMap((line, index) => DEEP_SELLER_SPECIFIER.test(line) ? [`${path}:${index + 1}`] : []);
  });
}

test("no script, workflow, source, test or document reaches the seller kit through a package specifier other than its root, package.json or PROFILE.json", () => {
  assert.ok(scannedFiles(root).includes("packages/dacs-seller/README.md"), "the scan reads the seller README");
  assert.deepEqual(deepSellerSpecifiers(root), []);
});

test("the kit-boundary scan finds a static, a computed and a documented deep seller specifier, and passes the public ones and installed file paths", () => {
  const base = mkdtempSync(join(tmpdir(), "dacs-kit-boundary-"));
  try {
    mkdirSync(join(base, "packages/dacs-seller/test"), { recursive: true });
    mkdirSync(join(base, "scripts"));
    writeFileSync(join(base, "scripts/deep.mjs"), "import { x } from '@kynesyslabs/dacs-seller/src/host.mjs';\nconst y = await import('@kynesyslabs/dacs-seller/' + file);\n");
    writeFileSync(join(base, "packages/dacs-seller/NOTES.md"), "The agent is at `@kynesyslabs/dacs-seller/src/dacs/seller-agent.mjs`.\n");
    writeFileSync(join(base, "packages/dacs-seller/test/public.test.mjs"), ["import '@kynesyslabs/dacs-seller';", "import p from '@kynesyslabs/dacs-seller/package.json' with { type: 'json' };",
      "import q from '@kynesyslabs/dacs-seller/PROFILE.json' with { type: 'json' };", "const t = 'node_modules/@kynesyslabs/dacs-seller/templates/Caddyfile';"].join("\n"));
    assert.deepEqual(deepSellerSpecifiers(base), ["packages/dacs-seller/NOTES.md:1", "scripts/deep.mjs:1", "scripts/deep.mjs:2"]);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
