// The checked-path gate of the TP-1 Node wording: a path may read checked only when every mapped declaration passes at the
// recorded source commit and each guard-revert probe makes its declaration fail at its own counter with a nonzero count.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** One guard revert: `before` is replaced by `after` once in `source`; the declaration must then fail at `assertion`. */
export interface Probe { key: string; file: string; title: string; source: string; before: string; after: string; assertion: string }
/** One recorded row of a path's evidence. */
export interface EvidenceRow { key: string; file: string; title: string }

const NATIVE = "packages/dacs-client/test/native-effect-paths.test.mjs";
const NATIVE_TITLE = "native payment, storage CREATE, confirmation, broadcast and recovery sign and transmit zero times for a mainnet-labelled, self-approved or refused record";
const REOPEN_TITLE = "the explicit withheld reopen refuses a changed live connection after restart with retained bytes and zero transmissions";
const CLIENT_BOUNDARY = "packages/dacs-client/src/wallet/effect-boundary.mjs";
const FINAL_SEND_CHECK = "        await checkStop(read);\n        gate(frame, checked);\n        check();";
const FINAL_SEND_CHECK_REVERTED = "        await checkStop(read);\n        check();";

/**
 * The guard-revert probes, by mapped declaration. A checked path needs a probe for every recorded row. Declarations with no
 * probe here cannot read checked: the seller's composed-host rows and the client signature-path declaration, whose refusals
 * happen at the awaited authority read rather than at the final synchronous check, have none yet.
 */
export const PROBES: readonly Probe[] = [
  { key: "client-node:signature-refusal", file: NATIVE, title: NATIVE_TITLE, source: CLIENT_BOUNDARY,
    before: "      await refresh(read, checked);\n      gate(frame, checked);\n      const bytes", after: "      await refresh(read, checked);\n      const bytes",
    assertion: "assert.equal(changed.counts.signatures, 0, 'inner signatures after the connection changed at the final check');" },
  { key: "client-node:broadcast-refusal", file: NATIVE, title: NATIVE_TITLE, source: CLIENT_BOUNDARY, before: FINAL_SEND_CHECK, after: FINAL_SEND_CHECK_REVERTED,
    assertion: "assert.equal(refused.sent, 0, `${name}: transmissions after the connection changed at the final check`);" },
  { key: "client-node:broadcast-refusal", file: NATIVE, title: REOPEN_TITLE, source: CLIENT_BOUNDARY, before: FINAL_SEND_CHECK, after: FINAL_SEND_CHECK_REVERTED,
    assertion: "assert.equal(w.next.node.calls.filter(row => row.body?.params?.[0]?.extra === 'broadcastTx').length, 0, 'transmissions after the live connection changed at the final check');" },
];

/** The source trees, map and probe table a recorded commit must still match for its evidence to stand. */
export const GATE_WATCHED = ["src/wire", "packages/dacs-seller/src", "packages/dacs-seller/test", "packages/dacs-client/src", "packages/dacs-client/test",
  "test/wire/tp1-path-checks.json", "test/wire/tp1-path-gate.ts"];
/** The wording-only file inside the watched trees. */
export const GATE_WORDING_ONLY = ["src/wire/profile.ts"];
/** Each mapped file run gets this long: the longest composed seller declaration allows 30 minutes. */
export const GATE_RUN_TIMEOUT_MS = 40 * 60_000;

/** Returns the titles of the `test('…')` declarations in `source` written as plain string literals; template titles are skipped. */
export function declarationTitles(source: string): string[] {
  const titles: string[] = [];
  for (const match of source.matchAll(/\btest\(\s*(['"])/g)) {
    const quote = match[1]!;
    let at = match.index + match[0].length, title = "";
    for (; at < source.length && source[at] !== quote; at++) {
      if (source[at] === "\\") at++;
      if (source[at] === "\n" || at >= source.length) break;
      title += source[at];
    }
    if (source[at] === quote) titles.push(title);
  }
  return titles;
}

/** True when `file` under `root` declares a test with exactly `title`. */
export const declares = (root: string, file: string, title: string): boolean =>
  existsSync(join(root, file)) && declarationTitles(readFileSync(join(root, file), "utf8")).includes(title);

const git = (root: string, args: string[]): SpawnSyncReturns<string> => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
const fail = (message: string): never => { throw new Error(`checked-path gate: ${message}`); };

function checkSource(root: string, commit: string, watched: readonly string[], wordingOnly: readonly string[]): void {
  if (git(root, ["cat-file", "-e", `${commit}^{commit}`]).status !== 0) fail(`the recorded commit ${commit} does not exist`);
  if (git(root, ["merge-base", "--is-ancestor", commit, "HEAD"]).status !== 0) fail(`the recorded commit ${commit} is not an ancestor of HEAD`);
  const paths = ["--", ...watched, ...wordingOnly.map(path => `:(exclude)${path}`)];
  const diff = git(root, ["diff", "--name-only", commit, ...paths]);
  if (diff.status !== 0 || diff.stdout.trim() !== "") fail(`the source changed since ${commit}: ${diff.stdout.trim() || diff.stderr.trim()}`);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", ...paths]);
  if (untracked.status !== 0 || untracked.stdout.trim() !== "") fail(`untracked source files: ${untracked.stdout.trim() || untracked.stderr.trim()}`);
}

// Gives the checkout the main checkout's installed dependencies; a link into the repository itself (a workspace package) points into the checkout.
function linkDependencies(main: string, checkout: string, mainRoot: string, checkoutRoot: string): void {
  if (!existsSync(main)) return;
  mkdirSync(checkout, { recursive: true });
  for (const name of readdirSync(main)) {
    const from = join(main, name), to = join(checkout, name), stat = lstatSync(from);
    if (name.startsWith("@") && stat.isDirectory()) { linkDependencies(from, to, mainRoot, checkoutRoot); continue; }
    const target = stat.isSymbolicLink() ? resolve(dirname(from), readlinkSync(from)) : null;
    const inRepository = target !== null && !isAbsolute(relative(mainRoot, target)) && !relative(mainRoot, target).startsWith("..") && !relative(mainRoot, target).split("/").includes("node_modules");
    symlinkSync(inRepository ? join(checkoutRoot, relative(mainRoot, target)) : from, to);
  }
}

function prepareCheckout(root: string, commit: string, checkout: string): void {
  const added = git(root, ["worktree", "add", "--detach", checkout, commit]);
  if (added.status !== 0) fail(`no checkout of ${commit}: ${added.stderr.trim()}`);
  linkDependencies(join(root, "node_modules"), join(checkout, "node_modules"), root, checkout);
  const packages = existsSync(join(checkout, "packages")) ? readdirSync(join(checkout, "packages")) : [];
  const configs = ["tsconfig.build.json", ...packages.map(name => join("packages", name, "tsconfig.build.json"))];
  const compiler = join(root, "node_modules/typescript/bin/tsc");
  for (const config of configs.filter(path => existsSync(join(checkout, path)))) {
    const built = spawnSync(process.execPath, [compiler, "-p", config], { cwd: checkout, encoding: "utf8", timeout: GATE_RUN_TIMEOUT_MS, killSignal: "SIGKILL" });
    if (built.status !== 0) fail(`the checkout of ${commit} does not build ${config}: ${built.stdout}${built.stderr}`);
  }
}

// The nearest directory above `file` that holds a package.json: mapped files run from their own package.
function packageOf(checkout: string, file: string): string {
  for (let dir = dirname(join(checkout, file)); dir.startsWith(checkout); dir = dirname(dir)) if (existsSync(join(dir, "package.json"))) return dir;
  return fail(`no package holds ${file}`);
}

const tapTitle = (title: string): string => title.replace(/\\/g, "\\\\").replace(/#/g, "\\#");

function runFile(checkout: string, file: string, timeoutMs: number): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=tap", join(checkout, file)],
    { cwd: packageOf(checkout, file), encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024 });
}

function requirePass(run: SpawnSyncReturns<string>, file: string, title: string, when: string): void {
  const lines = run.stdout.split("\n");
  if (run.status !== 0) fail(`${file} does not pass ${when} (status ${String(run.status)}, signal ${String(run.signal)})`);
  if (!lines.some(line => /^\s*ok \d+ - (.*)$/.exec(line)?.[1] === tapTitle(title))) fail(`${file} ${when} has no passing "${title}"`);
  if (lines.some(line => /^\s*ok \d+ - .*# (?:SKIP|TODO)\b/i.test(line))) fail(`${file} ${when} skips a case`);
}

// The 1-based line of `assertion` in `file`, which must stand once, inside the body of the declaration `title`.
function assertionLine(source: string, title: string, assertion: string, file: string): number {
  const lines = source.split("\n");
  const at = lines.flatMap((line, index) => (line.includes(assertion) ? [index] : []));
  if (at.length !== 1) fail(`${file}: the probe assertion stands ${at.length} times; expected once`);
  const start = lines.findIndex(line => /^test\(/.test(line) && declarationTitles(line).includes(title));
  const end = lines.findIndex((line, index) => index > start && /^test\(/.test(line));
  if (start === -1 || at[0]! <= start || (end !== -1 && at[0]! >= end)) fail(`${file}: the probe assertion is not inside "${title}"`);
  return at[0]! + 1;
}

// True when a failure the TAP output reports stands at `file:line` with a nonzero number in its actual value.
function failsAtCounter(output: string, file: string, line: number): boolean {
  const blocks = output.split(/^\s*not ok \d+ - /m).slice(1).map(block => block.split(/^\s*\.\.\.\s*$/m)[0] ?? "");
  return blocks.some(block => {
    if (!block.includes(`${basename(file)}:${line}:`)) return false;
    const actual = /^(\s*)actual:(.*)$/m.exec(block);
    if (!actual) return false;
    const indent = actual[1]!.length, rest = block.slice(actual.index + actual[0].length).split("\n").slice(1);
    const nested = rest.slice(0, Math.max(0, rest.findIndex(text => text.trim() !== "" && text.search(/\S/) <= indent)));
    return [actual[2]!, ...nested].join("\n").match(/-?\d+/g)?.some(value => Number(value) !== 0) ?? false;
  });
}

/**
 * Runs the gate for one checked path: the recorded `commit` must be an ancestor of HEAD with no change since under `watched`
 * (except `wordingOnly`) and no untracked file there; then, in a disposable checkout of `commit`, every mapped file passes, and
 * each probe, applied alone, makes its declaration fail at its assertion with a nonzero count, and the restored file passes again.
 * Throws an Error naming the first failure. The checkout is removed on success and on failure.
 */
export function runCheckedPathGate({ root, commit, rows, probes, watched = GATE_WATCHED, wordingOnly = GATE_WORDING_ONLY, timeoutMs = GATE_RUN_TIMEOUT_MS }:
  { root: string; commit: string; rows: readonly EvidenceRow[]; probes: readonly Probe[]; watched?: readonly string[]; wordingOnly?: readonly string[]; timeoutMs?: number }): void {
  const rowKey = (row: EvidenceRow) => JSON.stringify([row.key, row.file, row.title]);
  const mine = probes.filter(probe => rows.some(row => rowKey(row) === rowKey(probe)));
  for (const row of rows) if (!mine.some(probe => rowKey(probe) === rowKey(row))) fail(`no probe for ${row.key} "${row.title}"`);
  checkSource(root, commit, watched, wordingOnly);
  const directory = mkdtempSync(join(tmpdir(), "tp1-path-gate-")), checkout = join(directory, "checkout");
  try {
    prepareCheckout(root, commit, checkout);
    for (const file of new Set(rows.map(row => row.file))) {
      const titles = [...new Set(rows.filter(row => row.file === file).map(row => row.title))];
      const baseline = runFile(checkout, file, timeoutMs);
      for (const title of titles) requirePass(baseline, file, title, "at the recorded commit");
      for (const probe of mine.filter(entry => entry.file === file)) {
        const sourcePath = join(checkout, probe.source), original = readFileSync(sourcePath, "utf8");
        if (original.split(probe.before).length !== 2) fail(`${probe.source}: the probe hunk for "${probe.title}" does not stand exactly once`);
        const line = assertionLine(readFileSync(join(checkout, file), "utf8"), probe.title, probe.assertion, file);
        writeFileSync(sourcePath, original.replace(probe.before, () => probe.after));
        let reverted: SpawnSyncReturns<string>;
        try { reverted = runFile(checkout, file, timeoutMs); } finally { writeFileSync(sourcePath, original); }
        if (reverted.status === 0 || !failsAtCounter(reverted.stdout, file, line)) fail(`reverting ${probe.source} does not fail "${probe.title}" at its counter (${file}:${line})`);
        for (const title of titles) requirePass(runFile(checkout, file, timeoutMs), file, title, "after the probe is restored");
      }
    }
  } finally {
    git(root, ["worktree", "remove", "--force", checkout]);
    rmSync(directory, { recursive: true, force: true });
    git(root, ["worktree", "prune"]);
  }
}
