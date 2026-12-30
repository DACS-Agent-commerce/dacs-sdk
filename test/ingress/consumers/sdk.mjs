import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PACKAGE_BOUNDARIES } from "../cases/package-limits.mjs";
import { examples } from "../cases/v2/stand-in.mjs";
import { buildCoverageMap, exampleHash, packageCase, PHASE1_OFF_CASES, resultRun } from "../result-rows.mjs";
import { accepted, hash, refused, unsupported } from "./answers.mjs";
import { peerReader } from "./peers.mjs";
import { consumerFile } from "./results.mjs";
import { signingAnswer, wireReader } from "./wire.mjs";

function loader(root, run) {
  return path => {
    const url = new URL(path, root);
    if (run) assert.equal(realpathSync(url), fileURLToPath(url));
    return import(/* @vite-ignore */ url.href);
  };
}

async function reader(producer, run, source) {
  const core = run ? new URL("../dacs/dist/", run.packageRoot)
    : new URL(source && producer === "sdk-wire" ? "../../../src/" : "../../../dist/", import.meta.url);
  const load = loader(core, run);
  if (producer === "sdk-wire") return wireReader(load, source && !run ? ".ts" : ".js");
  const name = { "sdk-node": "dacs-node", "sdk-seller": "dacs-seller", "sdk-client": "dacs-client" }[producer];
  assert.ok(name, "unknown SDK consumer");
  const root = run?.packageRoot ?? new URL("../../../packages/" + name + "/", import.meta.url);
  const { canonicalize } = await load("canonical/jcs.js");
  const ingress = await load("ingress/v1/index.js");
  return peerReader(producer, loader(root, run), canonicalize, ex => signingAnswer(ingress, ex));
}

function packageInput(producer, ex) {
  const local = packageCase(producer, ex.id);
  if (local?.objectBody) {
    const text = ex.input.rawUtf8Text;
    assert.ok(text.startsWith("[") && text.endsWith("]"));
    return { ...ex, input: { rawUtf8Text: '{"a":' + text.slice(1, -1) + "}" } };
  }
  return ex;
}

async function checkLimits(producer, read) {
  assert.equal(PACKAGE_BOUNDARIES.length, 10);
  for (const row of PACKAGE_BOUNDARIES) {
    if (row.producer !== producer) continue;
    const { rule, side, id, value, expected, reason } = row;
    const input = side ? { rawUtf8Text: "{}".padEnd(value) } : { amount: value };
    const want = expected === "accepted" ? accepted(side ? hash("{}") : null) : refused("invalid");
    assert.deepEqual(await read({ rule, side, id, input }), want, id + " " + reason);
  }
}

export async function prepareSdk(producer, source = false) {
  const run = resultRun(producer);
  const read = await reader(producer, run, source);
  return async () => {
    const all = examples();
    const coverage = buildCoverageMap(all);
    const rows = [];
    for (const ex of all) {
      if (!coverage[ex.id]?.includes(producer)) continue;
      const result = PHASE1_OFF_CASES.includes(ex.id) ? unsupported() : await read(packageInput(producer, ex));
      rows.push({ consumer: producer, caseId: ex.id, exampleSha256: exampleHash(ex), ...result, calls: [] });
    }
    await checkLimits(producer, read);
    return consumerFile(producer, run, rows);
  };
}
