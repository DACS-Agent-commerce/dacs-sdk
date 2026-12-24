import { readdirSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { isRecord } from "../../../src/internal/isRecord.js";

/** File texts by repository path that take the place of the files on disk, so a test can try a change. */
type Changed = Record<string, string>;

export const trialFolders = ["contracts", "testkit", "transition", "adapters", "runtime"];
const root = fileURLToPath(new URL("../../../", import.meta.url));
const folders = ["", "packages/create-dacs-agent", "packages/dacs-client", "packages/dacs-node", "packages/dacs-seller",
  "packages/dev-workspace-links"];
const builds = ["", "packages/create-dacs-agent", "packages/dacs-node"];
// A path field may cover neither the whole repository nor test. A script or a dependency may name the repository, but not all
// of test. Any other field is only checked for a trial folder.
const pathFields = ["files", "main", "module", "browser", "types", "typings", "typesVersions", "bin", "man", "directories",
  "exports", "imports", "workspaces"];
const loadFields = ["scripts", "dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides"];
const pattern = /[*?[{(]/;
const named = new RegExp(`(?<![\\w-])test(?:[\\\\/]+(?:\\.[\\\\/]+)*|(?:[\\\\/]*["'\`]\\s*[,+]\\s*["'\`](?:\\.?[\\\\/]+)*)+)(?:${trialFolders.join("|")})(?![\\w.-])`, "i");

function load(path: string, changed: Changed): unknown {
  return JSON.parse(changed[path] ?? readFileSync(resolve(root, path), "utf8"));
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(strings) : [];
}

/** The first two folders of a path from the repository root, for an entry that npm reads from its package folder. */
function located(folder: string, entry: string) {
  const path = posix.join("/", folder, entry.replace(/^(file|link):/, "").replaceAll("\\", "/")).toLowerCase();
  const [, first = "", second = ""] = path.split("/");
  return { first, second };
}

/** How much of the trial an entry covers: 3 for a trial folder, 2 for all of test, 1 for the whole repository, 0 for none. */
function reach(folder: string, entry: string) {
  const { first, second } = located(folder, entry);
  if (!first || pattern.test(first)) return 1;
  if (first !== "test") return 0;
  if (!second || pattern.test(second)) return 2;
  return trialFolders.includes(second) ? 3 : 0;
}

/** The paths a manifest text can hold. An entry in files that starts with an odd number of "!" only removes. */
function tokens(field: string, text: string) {
  const parts = text.replace(/\bnpm (run )?test\b/g, "npm").trim().split(/[\s"'`=;&|<>]+/);
  return field === "files" ? parts.filter(part => !/^(!!)*!(?!!)/.test(part)) : parts;
}

/** The texts of a manifest field that may ship or load a file: neither npm's note of the test folder nor a script that only runs tests. */
function loading(field: string, value: unknown) {
  if (!isRecord(value)) return strings(value);
  const inert = (name: string, text: unknown) => field === "directories" ? name === "test" :
    field === "scripts" && /^vitest run [^;&|<>$`]*$/.test(String(text));
  return Object.entries(value).filter(([name, text]) => !inert(name, text)).flatMap(([, text]) => strings(text));
}

function manifestProblems(folder: string, changed: Changed) {
  const path = posix.join(folder, "package.json"), manifest = load(path, changed);
  if (!isRecord(manifest)) return [path + ": not an object"];
  const problems = Array.isArray(manifest.files) ? [] : [path + ": without a files list npm packs the whole folder"];
  for (const [field, value] of Object.entries(manifest)) {
    const limit = pathFields.includes(field) ? 1 : loadFields.includes(field) ? 2 : 3;
    const reaching = loading(field, value).flatMap(text => tokens(field, text)).filter(token => reach(folder, token.replace(/^(!!)+/, "")) >= limit);
    problems.push(...reaching.map(token => `${path}: ${field} names ${token}`));
  }
  return problems;
}

function lockProblems(changed: Changed) {
  const path = "package-lock.json", lock = load(path, changed);
  if (!isRecord(lock) || !isRecord(lock.packages)) return [path + ": no package list"];
  const problems: string[] = [], links: string[] = [], entries = Object.entries(lock.packages);
  for (const [key, entry] of entries) {
    if (!isRecord(entry)) return [path + ": invalid entry " + key];
    if (entry.link) links.push(String(entry.resolved));
    const folder = folders.includes(key) ? key : "";
    if (strings(entry).some(text => /^(file|link):/.test(text) && located(folder, text).first === "test")) {
      problems.push(`${path}: ${key} points into test`);
    }
  }
  const listed = entries.map(([key]) => key).filter(key => !/^(packages\/[^/]+\/)?node_modules\//.test(key));
  if (!equal(listed.sort(), folders)) problems.push(path + ": the listed folders are not the root and its five workspaces");
  if (!equal(links.sort(), folders)) problems.push(path + ": the links are not the root and its five workspaces");
  return problems;
}

// The compiled output ships, and a build without its own include takes the one that covers the tests.
function buildProblems(folder: string, changed: Changed) {
  const path = posix.join(folder, "tsconfig.build.json"), config = load(path, changed);
  const own = isRecord(config) && Array.isArray(config.include) &&
    strings([config.include, config.files]).every(entry => reach(folder, entry) === 0);
  return own ? [] : [path + ": compiles more than the package's own source"];
}

/** Every way the manifests, the lockfile or a published build would ship or load the trial. */
export function releaseProblems(changed: Changed = {}) {
  return [...folders.flatMap(folder => manifestProblems(folder, changed)), ...lockProblems(changed),
    ...builds.flatMap(folder => buildProblems(folder, changed))];
}

// What a copy call, a cp command or a spawned cp names. A folder held in a variable stands for the package's own folder.
function copied(text: string) {
  const words = (list: string) => [...list.matchAll(/["'`]([^"'`]*)["'`]/g)].map(([, word = ""]) => word.replace(/^\$\{[\w.]+\}/, "."));
  const calls = /\b(?:cp|cpSync|copyFile|copyFileSync)\(\s*(?:(?:join|resolve)\(\s*[\w.]+\s*((?:,\s*["'`][^"'`]*["'`]\s*)+)\)|(["'`][^"'`]*["'`]))/g;
  return [...[...text.matchAll(calls)].map(([, parts, whole = ""]) => words(parts ?? whole).join("/")),
    ...[...text.matchAll(/\bcp(?:\s+-\w+)*\s+([^\s"'`;&|]+)/g)].map(([, source = ""]) => source),
    ...[...text.matchAll(/["'`]cp["'`]\s*,\s*\[([^\]]*)\]/g)].flatMap(([, list = ""]) => words(list))];
}

// A build or release script can copy all of test. Its paths start from the package's folder or from its own,
// which lies deeper, so more steps up lead to the same place. JSON there is data, such as the release policy's list
// of paths that may not ship. No search of texts finds every way to copy; the check of the packed archive is the last word.
function namesAllOfTest(path: string, text: string) {
  const [owner = ""] = /^packages\/[^/]+\//.exec(path) ?? [];
  if (path.endsWith(".json")) return false;
  if (copied(text).some(entry => reach(owner, "./" + entry) === 2)) return true;
  if (!path.startsWith(owner + "scripts/")) return false;
  const quoted = [...text.matchAll(/(["'`])([.\w\\/*?{},-]+)\1/g)].map(([, , entry = ""]) => entry);
  return quoted.some(entry => /[\\/]/.test(entry) && reach(owner, entry) === 2);
}

/** Every file except Markdown under src, packages or scripts that names a path into the trial, and every link, which could lead there. */
export function sourceProblems(changed: Changed = {}, base = root) {
  const problems: string[] = [], pending = ["src", "packages", "scripts"];
  const check = (path: string, text: string) => {
    if (path.endsWith(".md")) return;
    if (named.test(text)) problems.push(path + ": names a path into the trial");
    else if (namesAllOfTest(path, text)) problems.push(path + ": names all of test");
  };
  for (const [path, text] of Object.entries(changed)) check(path, text);
  for (const folder of pending) for (const entry of readdirSync(resolve(base, folder), { withFileTypes: true })) {
    const path = folder + "/" + entry.name;
    if (entry.name === "node_modules") continue;
    if (entry.isSymbolicLink()) problems.push(path + ": is a link");
    else if (entry.isDirectory()) pending.push(path);
    else check(path, readFileSync(resolve(base, path), "utf8"));
  }
  return problems;
}
