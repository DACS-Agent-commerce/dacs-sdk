import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalize } from "@kynesyslabs/dacs/canonical";

const sdk = resolve(import.meta.dirname, "../../..");
const trust = join("scripts", "qualification-trust.json");

/** Copies entries and the local files they name. Returns {root, importModule, remove}.
 * Only trustKeys can supply trust. Cleans up and rethrows on setup failure. */
export function createScratchSdkRoot({ entries, trustKeys }) {
  const root = mkdtempSync(join(tmpdir(), "scratch-sdk-"));
  const remove = () => rmSync(root, { recursive: true, force: true });
  const copied = new Set();
  const siblings = new Map();
  function copy(source) {
    const path = relative(sdk, source);
    if (path === trust || path.startsWith(".." + sep) || path.split(sep).includes("node_modules") || copied.has(path)) return;
    if (!existsSync(source) || !lstatSync(source).isFile()) return;
    copied.add(path);
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    if (!/\.[cm]?js$/.test(path)) return;
    // Include dynamic imports and sibling files read by name, even without a leading dot.
    const folder = dirname(source);
    if (!siblings.has(folder)) siblings.set(folder, new Set(readdirSync(folder)));
    for (const [, , name] of readFileSync(source, "utf8").matchAll(/(["'`])([^"'`\r\n]+)\1/g)) {
      if (name.includes("/") || siblings.get(folder).has(name)) copy(resolve(folder, name));
    }
  }
  try {
    for (const entry of entries) copy(resolve(sdk, entry));
    symlinkSync(join(sdk, "node_modules"), join(root, "node_modules"), "dir");
    if (trustKeys !== undefined) {
      mkdirSync(join(root, "scripts"), { recursive: true });
      writeFileSync(join(root, trust), canonicalize({ schema: "dacs-qualification-trust/v1", keys: trustKeys }));
    }
    return { root, importModule: path => import(pathToFileURL(join(root, path)).href), remove };
  } catch (error) {
    remove();
    throw error;
  }
}
