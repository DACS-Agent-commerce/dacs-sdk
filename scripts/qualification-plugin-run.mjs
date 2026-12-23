import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { lstat, realpath, rm } from "node:fs/promises";
import { delimiter, dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { admitRawJson } from "@kynesyslabs/dacs/canonical";
import { PLUGIN_PACKAGE_MAX_BYTES } from "./produce-qualification-manifest.mjs";
import { lockEntryName } from "./qualification-manifest.mjs";
import { QualificationRunError } from "./qualification-mode-guard.mjs";
import { RELEASE_COMMAND_OUTPUT_MAX_BYTES, withoutCredentials } from "./release-command.mjs";
import { isRecord } from "./release-policy-rules.mjs";

const recorder = new URL("./qualification-resolution-recorder.mjs", import.meta.url);
const inside = (root, path) => path === root || path.startsWith(root + sep);
const refusal = (code, detail, cause) => new QualificationRunError(code, code + " (" + detail + ")", { detail, cause });
const invalid = reason => refusal("plugin_regression_resolution_log_invalid", reason);

/** Returns a child environment without the node connection inputs. */
export function pluginChildEnvironment(env) {
  const child = { ...env };
  delete child.DACS_RELEASE_NODE_RPC_URL;
  delete child.DACS_RELEASE_SELLER_CLAIM;
  return child;
}

/** Removes declared output directories. Throws a source mismatch for unsafe paths. */
export async function resetBuildOutput(tree, outputs) {
  const directories = [];
  for (const folder of outputs) {
    const path = join(tree, folder);
    try {
      if (!path.startsWith(tree + sep) || folder.split(sep).includes("node_modules")) throw new Error(folder);
      if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error(folder);
      directories.push(path);
    } catch (cause) {
      if (cause.code !== "ENOENT") throw new QualificationRunError("plugin_tree_source_mismatch", folder, {
        detail: { reason: "build-output-invalid" }, cause,
      });
    }
  }
  for (const path of directories) await rm(path, { recursive: true, force: true });
}

/** Returns the Node or locked tsx executable. Throws plugin_runner_unavailable if it cannot be verified. */
export function regressionRunner({ suite, tree, rootLock, execPath }) {
  const form = suite.runner;
  try {
    const pathDirectory = dirname(realpathSync(execPath));
    if (form === "node-test") return { form, executable: execPath, pathDirectory };
    const location = "node_modules/tsx", directory = join(tree, location), entry = rootLock.packages[location];
    if (form === "tsx-test" && entry && lockEntryName(location, entry) === "tsx" && realpathSync(directory) === directory) {
      const executable = realpathSync(join(tree, "node_modules/.bin/tsx"));
      if (executable.startsWith(directory + sep)) return { form, executable, pathDirectory };
    }
  } catch (cause) { throw refusal("plugin_runner_unavailable", form, cause); }
  throw refusal("plugin_runner_unavailable", form);
}

/** Returns the regression environment with only the resolution recorder preloaded. */
export function regressionEnvironment({ env, tree, logPath, failurePath, runner }) {
  const child = withoutCredentials(pluginChildEnvironment(env));
  delete child.NODE_TEST_CONTEXT;
  return { ...child, NODE_OPTIONS: "--import=" + recorder.href, DACS_QUALIFICATION_TREE: tree,
    DACS_QUALIFICATION_RESOLUTION_LOG: logPath, DACS_QUALIFICATION_RECORDER_FAILURE: failurePath,
    PATH: [runner.pathDirectory, child.PATH].filter(Boolean).join(delimiter) };
}

function* completeLines(bytes) {
  let start = 0;
  for (let end; (end = bytes.indexOf(10, start)) !== -1; start = end + 1) yield bytes.subarray(start, end);
}

/** Counts unique passed checks in complete lines of a failed report, ignoring unreadable lines. */
export function countPassedRequired(suite, reportBytes) {
  if (!Buffer.isBuffer(reportBytes) || reportBytes.length > RELEASE_COMMAND_OUTPUT_MAX_BYTES) return 0;
  const key = ({ file, test }) => JSON.stringify([file, test]);
  const outcomes = new Map(suite.required.map(check => [key(check), null]));
  for (const bytes of completeLines(reportBytes)) {
    let row;
    try { row = admitRawJson(bytes); } catch { continue; }
    if (!isRecord(row) || Object.keys(row).length !== 3 || !Object.hasOwn(row, "outcome")
      || typeof row.file !== "string" || typeof row.test !== "string") continue;
    const pair = key(row);
    if (outcomes.has(pair)) outcomes.set(pair, outcomes.get(pair) === null && row.outcome === "passed");
  }
  return [...outcomes.values()].filter(Boolean).length;
}

// An unlisted package can be ignored only when its own manifest identifies a different package.
function unlistedName(directory) {
  let fd;
  try {
    fd = openSync(join(directory, "package.json"), constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > PLUGIN_PACKAGE_MAX_BYTES) return;
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes) !== stat.size) return;
    return admitRawJson(bytes.subarray(0, stat.size), { maxBytes: PLUGIN_PACKAGE_MAX_BYTES }).name;
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function owningLocation(tree, path) {
  const parts = relative(tree, path).split(sep), index = parts.lastIndexOf("node_modules");
  if (index < 0) return;
  return parts.slice(0, index + (parts[index + 1]?.startsWith("@") ? 3 : 2)).join("/");
}

function judged(row, tree, suiteFiles) {
  if (row.parent !== null) return inside(tree, row.parent);
  let path = row.specifier;
  try { if (path.startsWith("file:")) path = fileURLToPath(path); }
  catch { throw invalid("malformed"); }
  return suiteFiles.some(file => join(tree, file) === path);
}

// Node 24's test runner hands NODE_OPTIONS to each test process a second time, as arguments. The recorder already runs
// then and logs its own second preload, with the run folder as the parent. An import made by a file names that file.
const isPreload = (row, tree, preload) =>
  row.parent === tree && row.specifier === preload && pathToFileURL(row.resolved).href === preload;

function* resolutions(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw invalid("empty");
  if (bytes.length > RELEASE_COMMAND_OUTPUT_MAX_BYTES) throw invalid("oversized");
  if (bytes.at(-1) !== 10) throw invalid("truncated");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const line of completeLines(bytes)) {
    let row;
    try { row = JSON.parse(decoder.decode(line)); }
    catch { throw invalid("not-json"); }
    if (!isRecord(row) || Object.keys(row).length !== 3 || typeof row.specifier !== "string"
      || !(row.parent === null || typeof row.parent === "string") || typeof row.resolved !== "string") throw invalid("malformed");
    yield row;
  }
}

/** Returns the admitted SDK line count or throws a coded log, location, copy or dependency refusal.
 * preload is the URL of the recorder that the observer started. */
export function assertResolutionsAdmitted({ logBytes, tree, rootManifest, rootLock, admittedArchives, suiteFiles, preload }) {
  const archives = new Map(admittedArchives.map(archive => [archive.name, archive]));
  const missing = new Set();
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"])
    for (const name of Object.keys(rootManifest[section] ?? {})) if (archives.has(name)) missing.add(name);
  let sdkResolutions = 0;
  for (const row of resolutions(logBytes)) {
    if (!judged(row, tree, suiteFiles) || isPreload(row, tree, preload)) continue;
    const path = row.resolved;
    if (!inside(tree, path)) throw refusal("plugin_regression_outside_tree", path);
    const location = owningLocation(tree, path);
    const entry = location && rootLock.packages[location];
    if (!entry) {
      const name = location ? unlistedName(join(tree, location)) : rootManifest.name;
      if (archives.has(name) || (location && !(typeof name === "string" && name)))
        throw refusal("plugin_regression_sdk_mismatch", path);
      continue;
    }
    const archive = archives.get(lockEntryName(location, entry));
    if (!archive) continue;
    if (entry.version !== archive.version || entry.integrity !== archive.integrity)
      throw refusal("plugin_regression_sdk_mismatch", path);
    sdkResolutions++;
    missing.delete(archive.name);
  }
  if (missing.size || !sdkResolutions) throw refusal("plugin_regression_no_sdk_resolution", [...missing][0] ?? "none");
  return { sdkResolutions };
}
