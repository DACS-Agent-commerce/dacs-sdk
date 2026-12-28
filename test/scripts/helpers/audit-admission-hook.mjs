// A module hook for the dependency audit tests. It changes two imports of `scripts/release-dependency-audit.mjs` and nothing
// else: `readAdmittedManifestFromEnvironment` and `admitConsumedGraphs` from the qualification module. A JSON plan file, named
// by DACS_AUDIT_HOOK_PLAN, picks each replacement:
//   manifest: "real", "unresolved" (a promise that never settles) or {"delay": <ms>} (the real reader, answering that much later);
//   graphs: "real", {"delay": <ms>}, "unresolved" (a promise that never settles), {"other": <graph>} (the real admission, but
//   answering another identity for that graph) or "manifest" (answers the manifest's own identity for both consume graphs,
//   without reading any lock).
// Each replaced call appends JSON lines to the plan's `log`: `{phase: "manifest"|"graphs", event: "start"|"resolved"}` with the
// number of lines in the plan's `npmLog` at that moment. `resolve` and `load` run in the hook thread; the replacements run in
// the command's thread, imported by the wrapper that `load` writes.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const COMMAND = "/scripts/release-dependency-audit.mjs";
const QUALIFICATION = "/scripts/qualification-manifest.mjs";
const MARKER = "audit-admission-hook";
const CONSUME_GRAPHS = ["consume:without-native", "consume:with-native"];

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (!context.parentURL?.endsWith(COMMAND) || !resolved.url.endsWith(QUALIFICATION)) return resolved;
  return { url: `${resolved.url}?${MARKER}=1`, format: "module", shortCircuit: true };
}

export async function load(url, context, nextLoad) {
  if (!url.startsWith("file:") || new URL(url).searchParams.get(MARKER) === null) return nextLoad(url, context);
  const real = JSON.stringify(url.slice(0, url.indexOf("?"))), hook = JSON.stringify(import.meta.url);
  const source = `import * as real from ${real};
    import { replacedGraphs, replacedManifest } from ${hook};
    export * from ${real};
    export const readAdmittedManifestFromEnvironment = (env) => replacedManifest(real, env);
    export const admitConsumedGraphs = (input) => replacedGraphs(real, input);`;
  return { format: "module", source, shortCircuit: true };
}

const plan = () => JSON.parse(readFileSync(process.env.DACS_AUDIT_HOOK_PLAN, "utf8"));
const wait = (milliseconds) => new Promise((done) => { setTimeout(done, milliseconds); });
function record(phase, event) {
  const { log, npmLog } = plan();
  const npmCalls = existsSync(npmLog) ? readFileSync(npmLog, "utf8").split("\n").filter(Boolean).length : 0;
  appendFileSync(log, `${JSON.stringify({ phase, event, npmCalls })}\n`);
}

/** The real admitted-manifest reader, after the plan's delay. */
export async function replacedManifest(real, env) {
  record("manifest", "start");
  const { manifest } = plan();
  if (manifest === "unresolved") return new Promise(() => {});
  if (manifest?.delay !== undefined) await wait(manifest.delay);
  const admitted = await real.readAdmittedManifestFromEnvironment(env);
  record("manifest", "resolved");
  return admitted;
}

/** Consumed-graph admission as the plan says. */
export async function replacedGraphs(real, { manifest, receiptsDirectory }) {
  record("graphs", "start");
  const { graphs } = plan();
  if (graphs === "unresolved") return new Promise(() => {});
  if (graphs === "manifest") return Object.fromEntries(CONSUME_GRAPHS.map((graph) => [graph, manifest.dependencyGraphs[graph]]));
  if (graphs?.delay !== undefined) await wait(graphs.delay);
  const admitted = await real.admitConsumedGraphs({ manifest, receiptsDirectory });
  record("graphs", "resolved");
  return graphs?.other === undefined ? admitted : { ...admitted, [graphs.other]: "f".repeat(64) };
}
