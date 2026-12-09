// The checked-path gate of the TP-1 Node wording: a path may read checked only when every mapped declaration passes at the
// recorded source commit and each guard-revert probe makes its declaration fail at its own assertion, with the probe's own
// counter no longer zero. Only a probe that shows a route is reachable may fail at an assertion that names a result.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** One guard revert: `before` is replaced by `after`, once, in `source`. */
export interface Edit { source: string; before: string; after: string }
/**
 * One probe: every edit is applied together, and the declaration must then fail at `assertion`. A count probe needs the count
 * nonzero in the failure's actual value: at its `counter` (a key of an object, an index of a list), or the actual value itself
 * when `counter` is omitted. Only a probe that shows a route is reachable may be marked `outcome`: it names a result, so failing
 * there is enough. A signature or transmission probe is never an `outcome`.
 */
export interface Probe { key: string; file: string; title: string; edits: readonly Edit[]; assertion: string; counter?: string; outcome?: true }
/** One recorded row of a path's evidence. */
export interface EvidenceRow { key: string; file: string; title: string }

const NATIVE = "packages/dacs-client/test/native-effect-paths.test.mjs";
const CLIENT_BOUNDARY = "packages/dacs-client/src/wallet/effect-boundary.mjs";
const WALLET_SESSION = "packages/dacs-client/src/wallet/node-wallet-session.mjs";
const SELLER_BOUNDARY = "packages/dacs-seller/src/dacs/effect-boundary.mjs";
const SELLER_TESTS = "packages/dacs-seller/test/";
const SELLER_EFFECT_PATHS = `${SELLER_TESTS}seller-effect-paths.test.mjs`;
const SELLER_HOST = `${SELLER_TESTS}seller-payment-evidence-host.test.mjs`;
const SELLER_AUTHORITY = `${SELLER_TESTS}seller-payment-evidence-authority.test.mjs`;

/** The map's declarations, read beside this file. */
const MAP: Readonly<Record<string, ReadonlyArray<{ file: string; title: string }>>> =
  JSON.parse(readFileSync(new URL("./tp1-path-checks.json", import.meta.url), "utf8"));

// The mapped row of `key` in `file` whose title starts with `start`; it must be the only one.
function mapped(key: string, file: string, start: string): EvidenceRow {
  const found = (MAP[key] ?? []).filter(row => row.file === file && row.title.startsWith(start));
  if (found.length !== 1) throw new Error(`checked-path gate: ${found.length} mapped rows of ${key} in ${file} start "${start}"`);
  return { key, file, title: found[0]!.title };
}

const NATIVE_START = "native payment, storage CREATE, confirmation, broadcast and recovery";
const REOPEN_START = "the explicit withheld reopen refuses a changed live connection";
const connectionCheck = (before: string, after: string): Edit => ({ source: CLIENT_BOUNDARY, before, after });
// The gate's last synchronous run: the binding, the pass's synchronous checks, its authorization and the host's local admission.
const lastRun: Edit = { source: WALLET_SESSION, before: "      admitSynchronously(current, generation, request);\n", after: "" };

/**
 * The guard-revert probes, by mapped declaration. A checked path needs a probe for every recorded row and no probe for any
 * other row of its keys, so a declaration with no probe here keeps its path Blocked. None exists for the client signature-path
 * declaration: its refusals happen at the awaited authority read, which no single revert leaves unchecked.
 * The seller probes remove the gate's last synchronous run, which alone sees a change made while the final authority read is
 * held; the first seller probe removes the binding read, which refuses the unapproved records. Each probe fails at the counter
 * it names. The other seller broadcast declarations assert signature or confirmation counts, never a transmission count, so they
 * have no probe and the seller path stays Blocked until their tests count transmissions.
 */
export const PROBES: readonly Probe[] = [
  { ...mapped("client-node:signature-refusal", NATIVE, NATIVE_START),
    edits: [connectionCheck("      await refresh(read, checked);\n      gate(frame, checked);\n      const bytes", "      await refresh(read, checked);\n      const bytes")],
    assertion: "assert.equal(changed.counts.signatures, 0, 'inner signatures after the connection changed at the final check');" },
  { ...mapped("client-node:broadcast-refusal", NATIVE, NATIVE_START),
    edits: [connectionCheck("        await checkStop(read);\n        gate(frame, checked);\n        check();", "        await checkStop(read);\n        check();")],
    assertion: "assert.equal(refused.sent, 0, `${name}: transmissions after the connection changed at the final check`);" },
  // The last send check alone leaves the fetch gate's run, which withholds the broadcast too, so both go.
  { ...mapped("client-node:broadcast-refusal", NATIVE, REOPEN_START),
    edits: [connectionCheck("        await checkStop(read);\n        gate(frame, checked);\n        check();", "        await checkStop(read);\n        check();"), lastRun],
    assertion: "assert.equal(w.next.node.calls.filter(row => row.body?.params?.[0]?.extra === 'broadcastTx').length, 0, 'transmissions after the live connection changed at the final check');" },
  // The control sends through the reopen route, so a route that refuses at once fails it.
  { ...mapped("client-node:broadcast-refusal", NATIVE, REOPEN_START), outcome: true,
    edits: [{ source: "packages/dacs-client/src/wallet/devnet-native-transport.mjs",
      before: "    const tx=await requireNeverTransmitted(scope,'the retained native broadcast cannot be reopened'), address=tx.content.from;",
      after: "    throw new Error('the reopen route is closed');\n    const tx=await requireNeverTransmitted(scope,'the retained native broadcast cannot be reopened'), address=tx.content.from;" }],
    assertion: "assert.equal(sent.error, undefined, 'the unchanged control is sent');" },
  { ...mapped("seller-node:signature-refusal", SELLER_EFFECT_PATHS, "zero signatures and transmissions on every seller inventory path"), counter: "0",
    edits: [{ source: SELLER_BOUNDARY, before: "() => assertTp1Binding(binding, readLocal())", after: "() => undefined" }],
    assertion: "assert.deepEqual([row.signatures(), row.transmissions()], [0, 0], `${condition}, ${row.label}: zero signatures and transmissions`);" },
  { ...mapped("seller-node:signature-refusal", SELLER_HOST, "a payment-evidence approval withdrawn at the ledger"), edits: [lastRun],
    assertion: "assert.equal(innerSignatures, signedBefore, 'no inner signature');" },
  { ...mapped("seller-node:broadcast-refusal", SELLER_AUTHORITY, "withdrawn authority prevents the next wallet signature or broadcast"), edits: [lastRun], counter: "broadcasts",
    assertion: "assert.deepEqual(world.counts(job.jobId), { ...atHold, confirms: 1, broadcasts: 0, resends: 0 }, 'no signature of either kind after the hold, and nothing sent');" },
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
  // A package may hold installed packages of its own beside the root's, such as its own copy of the wallet SDK.
  for (const name of packages) linkDependencies(join(root, "packages", name, "node_modules"), join(checkout, "packages", name, "node_modules"), root, checkout);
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

// A seller test file runs as the seller's own runner runs it: from the repository root, with the kit guard fixture preloaded.
function runFile(checkout: string, file: string, timeoutMs: number): SpawnSyncReturns<string> {
  const seller = file.startsWith(SELLER_TESTS);
  const fixture = pathToFileURL(join(checkout, SELLER_TESTS, "helpers/kit-guard-fixture.mjs")).href;
  const nodeOptions = [process.env.NODE_OPTIONS, seller ? `--import=${fixture}` : undefined].filter(Boolean).join(" ");
  return spawnSync(process.execPath, [...(seller ? ["--experimental-vm-modules"] : []), "--test", "--test-concurrency=1", "--test-reporter=tap", join(checkout, file)],
    { cwd: seller ? checkout : packageOf(checkout, file), env: { ...process.env, NODE_OPTIONS: nodeOptions }, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024 });
}

function requirePass(run: SpawnSyncReturns<string>, file: string, title: string, when: string): void {
  const lines = run.stdout.split("\n");
  if (run.status !== 0) fail(`${file} does not pass ${when} (status ${String(run.status)}, signal ${String(run.signal)})`);
  if (!lines.some(line => /^\s*ok \d+ - (.*)$/.exec(line)?.[1] === tapTitle(title))) fail(`${file} ${when} has no passing "${title}"`);
  if (lines.some(line => /^\s*ok \d+ - .*# (?:SKIP|TODO)\b/i.test(line))) fail(`${file} ${when} skips a case`);
}

// The 1-based lines of `source` that hold `assertion`.
const assertionLines = (source: string, assertion: string): number[] => source.split("\n").flatMap((line, index) => (line.includes(assertion) ? [index + 1] : []));

// The texts of `texts` with every edit applied in order, or the first edit whose `before` does not stand exactly once.
function applyEdits(texts: ReadonlyMap<string, string>, edits: readonly Edit[]): { texts: Map<string, string> } | { missing: Edit } {
  const next = new Map(texts);
  for (const edit of edits) {
    const text = next.get(edit.source);
    if (text === undefined || text.split(edit.before).length !== 2) return { missing: edit };
    next.set(edit.source, text.replace(edit.before, () => edit.after));
  }
  return { texts: next };
}

/**
 * The first reason `probe` does not stand in the tree at `root`: it edits nothing, its test file does not declare its title or
 * hold its assertion, or one of its edits does not stand exactly once. Null when it stands.
 */
export function probeProblem(root: string, probe: Probe): string | null {
  if (probe.edits.length === 0) return `the probe for "${probe.title}" edits nothing`;
  if (!declares(root, probe.file, probe.title)) return `${probe.file} does not declare "${probe.title}"`;
  if (assertionLines(readFileSync(join(root, probe.file), "utf8"), probe.assertion).length === 0) return `${probe.file} does not hold the probe assertion for "${probe.title}"`;
  const present = probe.edits.filter(edit => existsSync(join(root, edit.source)));
  const applied = applyEdits(new Map(present.map(edit => [edit.source, readFileSync(join(root, edit.source), "utf8")] as const)), probe.edits);
  return "missing" in applied ? `${applied.missing.source}: the probe hunk for "${probe.title}" does not stand exactly once` : null;
}

// The TAP lines a top-level declaration reports: its subtests' results, which come before its own result line, and its own
// diagnostic, which ends at a line of two spaces and three dots. Null unless it failed.
function declarationReport(output: string, title: string): string | null {
  const lines = output.split("\n"), result = /^(?:not )?ok \d+ - /, diagnosticEnd = "  ...";
  const own = lines.findIndex(line => result.test(line) && line.replace(result, "") === tapTitle(title));
  if (own === -1 || !lines[own]!.startsWith("not ok")) return null;
  let start = own, end = own;
  while (start > 0 && lines[start - 1] !== diagnosticEnd && !result.test(lines[start - 1]!)) start--;
  while (end < lines.length - 1 && lines[end] !== diagnosticEnd) end++;
  return lines.slice(start, end + 1).join("\n");
}

// The number a failure's actual value holds at `counter` (a key of an object, an index of a list), or the actual value itself when
// `counter` is undefined; null when it holds no whole number there.
function actualCount(block: string, counter: string | undefined): number | null {
  const actual = /^(\s*)actual:(.*)$/m.exec(block);
  if (!actual) return null;
  const indent = actual[1]!.length, rest = block.slice(actual.index + actual[0].length).split("\n").slice(1);
  const end = rest.findIndex(text => text.trim() !== "" && text.search(/\S/) <= indent);
  const value = counter === undefined ? actual[2]!.trim()
    : rest.slice(0, end === -1 ? rest.length : end).map(text => text.trim().split(/:\s+/)).find(([key]) => key === counter)?.[1]?.trim();
  return value !== undefined && /^-?\d+$/.test(value) ? Number(value) : null;
}

// True when a failure in `report` has its first stack frame in `file` at one of `lines` and, for a count, a nonzero number at the
// probe's own counter in its actual value (never another number that happens to sit beside it).
function failsAt(report: string, file: string, lines: readonly number[], count: { counter?: string } | null): boolean {
  const frame = new RegExp(`${basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+):\\d+`);
  const blocks = report.split(/^\s*not ok \d+ - /m).slice(1).map(block => block.split(/^\s*\.\.\.\s*$/m)[0] ?? "");
  return blocks.some(block => {
    const stack = block.indexOf("stack:");
    if (stack === -1 || !lines.includes(Number(frame.exec(block.slice(stack))?.[1]))) return false;
    if (count === null) return true;
    const value = actualCount(block, count.counter);
    return value !== null && value !== 0;
  });
}

/**
 * Runs the gate for one checked path: the recorded `commit` must be an ancestor of HEAD with no change since under `watched`
 * (except `wordingOnly`) and no untracked file there. The probes of the rows' keys must name exactly the recorded rows. Then, in
 * a disposable checkout of `commit`, every mapped file passes, and each probe, applied alone with all its edits together, makes
 * its declaration fail at its assertion, and the restored files pass again.
 * Throws an Error naming the first failure. The checkout is removed on success and on failure.
 */
export function runCheckedPathGate({ root, commit, rows, probes, watched = GATE_WATCHED, wordingOnly = GATE_WORDING_ONLY, timeoutMs = GATE_RUN_TIMEOUT_MS }:
  { root: string; commit: string; rows: readonly EvidenceRow[]; probes: readonly Probe[]; watched?: readonly string[]; wordingOnly?: readonly string[]; timeoutMs?: number }): void {
  const rowKey = (row: EvidenceRow) => JSON.stringify([row.key, row.file, row.title]);
  const keys = new Set(rows.map(row => row.key)), mine = probes.filter(probe => keys.has(probe.key));
  for (const row of rows) if (!mine.some(probe => rowKey(probe) === rowKey(row))) fail(`no probe for ${row.key} "${row.title}"`);
  for (const probe of mine) if (!rows.some(row => rowKey(row) === rowKey(probe))) fail(`a probe for ${probe.key} "${probe.title}" has no recorded row`);
  checkSource(root, commit, watched, wordingOnly);
  const directory = mkdtempSync(join(tmpdir(), "tp1-path-gate-")), checkout = join(directory, "checkout");
  try {
    prepareCheckout(root, commit, checkout);
    for (const file of new Set(rows.map(row => row.file))) {
      const titles = [...new Set(rows.filter(row => row.file === file).map(row => row.title))];
      const baseline = runFile(checkout, file, timeoutMs);
      for (const title of titles) requirePass(baseline, file, title, "at the recorded commit");
      for (const probe of mine.filter(entry => entry.file === file)) {
        const problem = probeProblem(checkout, probe);
        if (problem !== null) fail(problem);
        const originals = new Map(probe.edits.map(edit => [edit.source, readFileSync(join(checkout, edit.source), "utf8")] as const));
        const applied = applyEdits(originals, probe.edits);
        if (!("texts" in applied)) return fail(`${probe.title}: the probe hunks do not apply`);
        const lines = assertionLines(readFileSync(join(checkout, file), "utf8"), probe.assertion);
        let reverted: SpawnSyncReturns<string>;
        try {
          for (const [source, text] of applied.texts) writeFileSync(join(checkout, source), text);
          reverted = runFile(checkout, file, timeoutMs);
        } finally {
          for (const [source, text] of originals) writeFileSync(join(checkout, source), text);
        }
        const report = reverted.status === 0 ? null : declarationReport(reverted.stdout, probe.title);
        if (report === null || !failsAt(report, file, lines, probe.outcome === true ? null : { counter: probe.counter })) {
          fail(`reverting ${probe.edits.map(edit => edit.source).join(" and ")} does not fail "${probe.title}" at its ${probe.outcome ? "assertion" : "counter"} (${file}:${lines.join(",")})`);
        }
        for (const title of titles) requirePass(runFile(checkout, file, timeoutMs), file, title, "after the probe is restored");
      }
    }
  } finally {
    git(root, ["worktree", "remove", "--force", checkout]);
    rmSync(directory, { recursive: true, force: true });
    git(root, ["worktree", "prune"]);
  }
}
