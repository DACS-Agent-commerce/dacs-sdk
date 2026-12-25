// The fixture run's case list, each case's own result file, and the two run records. Every record and every kept file says `fixture`, so
// no release check accepts one as qualification.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { NODE20_VERSION } from "../../../scripts/qualification-node20-imports.mjs";
import { packages, plannedVersion } from "../../../scripts/release-checks.mjs";

export const CASE_DEADLINE_MS = 120_000, NODE20 = "v" + NODE20_VERSION, FRESH_PACK = "fresh-pack.json";
const AUTHORITY = "fixture", FIXTURE_PLUGIN_REVISION = "0".repeat(40), NOT_PACKED = "sha512-" + "A".repeat(86) + "==", CAUSE_LIMIT = 512;
/** Extra time a case has to stop its processes after its deadline, before the test runner gives up on it. */
const CASE_STOP_MS = 30_000;

/** Each test file's cases and their titles. */
export const FULL_CASES = Object.freeze({ "two-process.test.mjs": Object.freeze({
  "fresh-install": "the five packages install from the registry in two empty consumers, every public entry imports on both Node versions except the client journal that the policy lists for Node 20, and the installed seller root imports on Node 20",
  "effect-history": "each effect is compared on its own, so a repeated or missing write of any kind fails the history check",
  "write-fees": "every recorded write has a readable total, and a seller total over its ceiling fails",
  "listing-read": "the release tools' Listing reader finds the creating transaction in the seller's history, a node that names it in the storage read is refused, and the installed driver refuses every changed origin before it opens its store",
  "completed-purchase": "a purchase between an installed seller process and the installed buyer driver reaches a verified delivery with every effect once, over the recorded node's first blocks and reply shapes; its fields match the in-process purchase, the seller signed both check records, and each hold was answered once",
  "start-refusals": "the seller refuses a switched-off guard, a missing or copied evidence seam, an untrusted node, another rail, price or origin and an unpublished Listing before it listens, and the operator answers only its own job's holds",
  "first-write-refusals": "a declined hold, and a signature domain that the node stops naming while the hold is approved, each stop the seller's first write before it is sent",
  "failed-launch": "a failed launch leaves no process, listener, descriptor, channel or directory behind",
  "harness-inputs": "an argument or environment value outside the closed list stops the run before anything starts",
  "run-records": "every record says fixture, only a run with every case is full, and a missing, skipped, failed or contradicting file, case, result or cleanup fails the run",
  "run-deadline": "the runner stops a stalled case at the whole-run deadline and not a millisecond earlier, publishes only failed records after its cleanup, and a runner without that stop is caught from outside",
  "frozen-graphs": "install graphs taken from a candidate's own receipts match, and one changed graph is refused before anything starts",
}), "two-process-cuts.test.mjs": Object.freeze({
  "commitment-cut": "a seller stopped after its commitment executed starts again on its own files and commits nothing twice when the same request arrives again; it refuses to start while its last holder may still run or without the journal of its writes",
  "agreement-answer-cuts": "a buyer stopped after its Agreement executed, and again with the seller's delivery answer in hand, completes the purchase with every effect once; it does no work while the last holder of its journal may still run",
  "payment-delivery-cuts": "a buyer stopped after its payment executed and a seller stopped with its delivery answer unsent complete the purchase with one payment, and the seller gives the stored answer again",
  "dispatch-cut": "a buyer stopped before its payment left only reads after each restart and pays nothing",
  "unknown-payment": "a payment whose outcome the node does not tell stays pending over two restarts, is never sent again, and nothing is delivered for it",
  "chain-flip": "each side refuses a node that answers another chain identity before it opens its wallet or signs, and the seller does so before it listens",
  "connection-change-held": "a payment whose connection changes right after its signature is held and never sent",
  "connection-change-fenced": "a change of the connection waits for the fence of a signed payment, which is sent once, and the restarted buyer completes the purchase",
}) });
/** The cases a Node version other than the release's own registers. */

export const refuse = (code, detail) => { throw Object.assign(new Error(code + (detail === undefined ? "" : ": " + detail)), { code, detail }); };
/** Whether the process `pid` still exists. */
export const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code !== "ESRCH") throw error; return false; } };
export const digestOf = bytes => createHash("sha256").update(bytes).digest("hex");

const MARK = JSON.stringify({ authority: AUTHORITY });
/** Returns the bytes of one kept file. The fixture mark comes first: as a member of an object, or as a line of its own before a text. */
export const marked = kept => Buffer.from(typeof kept === "string" ? MARK + "\n" + kept : JSON.stringify({ authority: AUTHORITY, ...kept }));
/** Whether the bytes of a kept file start with the fixture mark. */
export const isMarked = bytes => bytes.toString().startsWith(MARK.slice(0, -1));
export const casesOf = cases => Object.values(cases).flatMap(Object.keys);

/** The names the runner sets for a test file. A direct run has none of them and leaves no result file. */
export const RUN_VARIABLES = Object.freeze({ runId: "RELEASE_FIXTURE_RUN_ID", evidence: "RELEASE_FIXTURE_EVIDENCE_DIRECTORY", control: "RELEASE_FIXTURE_CONTROL_DIRECTORY" });
export function readRunBinding(env) {
  const { runId, evidence, control } = Object.fromEntries(Object.entries(RUN_VARIABLES).map(([key, name]) => [key, env[name]]));
  if ([runId, evidence, control].every(value => value === undefined)) return null;
  if (!/^fixture-[0-9a-f-]{36}$/.test(runId ?? "")) refuse("harness_input_refused", RUN_VARIABLES.runId);
  for (const [key, path] of Object.entries({ evidence, control })) {
    if (!isAbsolute(path ?? "") || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) refuse("harness_input_refused", RUN_VARIABLES[key]);
  }
  return { runId, evidence, control };
}
const binding = readRunBinding(process.env);
/** Where the run's fresh install lives. Null when a test file runs on its own. */
export const installedDirectory = binding && join(dirname(binding.control), "installed"), controlDirectory = binding?.control ?? null;

/** Tells the runner about a live process, so that it can end one its test file left behind. A child of the launcher registers its own group. */
export function registerProcess(pid) {
  if (!controlDirectory) return () => {};
  const path = join(controlDirectory, String(pid));
  writeFileSync(path, "process", { flag: "wx", mode: 0o600 });
  return () => rmSync(path, { force: true });
}

const stopping = new AbortController();
if (binding) {
  process.once("exit", registerProcess(process.pid));
  process.on("SIGTERM", () => stopping.abort(Error("harness_stopped")));
}
let current;
/** Aborts when the running case is over its deadline or the runner stops this file. */
export const caseSignal = () => current?.signal ?? stopping.signal;
/** Keeps an object or a text as evidence of the running case, with the fixture mark. It is written after the case has cleaned up. */
export function retainEvidence(name, kept) { current?.evidence.push({ name, bytes: marked(kept) }); }

function writeResult({ name, file, evidence, outcome, teardown }) {
  const directory = join(binding.evidence, "cases", name);
  mkdirSync(directory, { mode: 0o700 });
  for (const item of evidence) writeFileSync(join(directory, item.name), item.bytes, { flag: "wx", mode: 0o600 });
  const kept = evidence.map(item => ({ name: item.name, sha256: digestOf(item.bytes) }));
  writeFileSync(directory + ".json", marked({ runId: binding.runId, name, file, outcome, teardown, evidence: kept }), { flag: "wx", mode: 0o600 });
}

/** Returns the function that registers a case of `cases` for the running test file. It refuses an unknown or repeated name. */
export function createCaseRegistry(cases) {
  const file = basename(process.argv[1] ?? ""), registered = new Set();
  return function caseTest(name, work, { timeout = CASE_DEADLINE_MS } = {}) {
    const title = Object.hasOwn(cases[file] ?? {}, name) ? cases[file][name] : refuse("case_unknown", name);
    if (registered.has(name)) refuse("case_repeated", name);
    registered.add(name);
    return test(title, { timeout: timeout + CASE_STOP_MS }, async () => {
      const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(Error("case_deadline:" + name)), timeout);
      const state = current = { name, file, evidence: [], signal: AbortSignal.any([stopping.signal, deadline.signal]), outcome: "failed", teardown: "completed" };
      try {
        state.signal.throwIfAborted();
        await work();
        state.outcome = "passed";
      } catch (error) {
        if (error.code === "teardown_failed") state.teardown = "failed";
        throw error;
      } finally {
        clearTimeout(timer);
        if (binding) writeResult(state);
      }
    });
  };
}
export const caseTest = createCaseRegistry(FULL_CASES);

/** `full` needs every case of the list. */
export const scopeOf = (registered, cases = FULL_CASES) => casesOf(cases).every(name => registered.includes(name)) ? "full" : "imports-only";

/** Bindings for a failed run that ended before it packed: the planned versions, and a digest that no archive has. */
export const unpackedBindings = () => ({ archives: packages.map(({ name }) => ({ name, version: plannedVersion, integrity: NOT_PACKED })), graphs: {} });

/** Builds the run's two records. A `cause` makes both of them failed. */
export function fixtureRecords({ runId, sourceCommit, fresh, chainIdentity, registered, evidence, cause = null, nodeVersion = process.versions.node }) {
  const bindings = { sourceCommit, archives: fresh.archives, graphs: fresh.graphs, pluginRevisions: { "http-mcp": FIXTURE_PLUGIN_REVISION, stdio: FIXTURE_PLUGIN_REVISION },
    nodeRecordSha256: digestOf(JSON.stringify({ chainIdentity, fixtureNode: true })) };
  const record = (kind, members) => ({ id: kind + ":" + runId, kind, status: cause === null ? "passed" : "failed", authority: AUTHORITY, bindings,
    evidence: evidence.toSorted((a, b) => a.name < b.name ? -1 : 1), cause: cause?.slice(0, CAUSE_LIMIT) ?? null, ...members });
  return [record("two-process-run", { scope: scopeOf(registered), skipped: 0, seller: "fixture-seller", sellerOrigin: "https://seller.invalid", jobId: "fixture-job", driverSha256: digestOf("fixture-driver") }), record("empty-directory-install", { nodeVersions: [NODE20, "v" + nodeVersion].sort() })];
}
