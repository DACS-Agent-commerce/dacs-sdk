// Packs the checkout's five packages and installs them into two empty consumers from the registry, as the release checks do.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { admitRawJson, canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { cleanChildEnvironment } from "../../../scripts/qualification-mode-guard.mjs";
import { CONSUME_RECEIPT_LOCK_MAX_BYTES, dependencyGraphIdentity, readQualificationLock } from "../../../scripts/qualification-manifest.mjs";
import { NODE22_VERSION, runEmptyDirectoryImports } from "../../../scripts/qualification-node20-imports.mjs";
import { consume, prepare } from "../../../scripts/release-checks.mjs";
import { runReleaseCommand } from "../../../scripts/release-command.mjs";
import { caseSignal } from "./records.mjs";

export const PHASES = Object.freeze(["without-native", "with-native"]);
const root = resolve(import.meta.dirname, "../../.."), IMPORT_SECONDS = 60;
export const integrityOf = bytes => "sha512-" + createHash("sha512").update(bytes).digest("base64");

/** Returns the identity of each phase's lock under `receipts`, with `archives` read as the admitted ones. */
export async function graphsOf(receipts, archives) {
  const entries = [];
  for (const phase of PHASES) {
    const lock = admitRawJson(await readQualificationLock(join(receipts, phase, "package-lock.json")), { maxBytes: CONSUME_RECEIPT_LOCK_MAX_BYTES });
    entries.push(["consume:" + phase, dependencyGraphIdentity(lock, archives)]);
  }
  return Object.fromEntries(entries);
}

/** Installs into `directory` and returns `{archives, graphs, consumers, artifacts, policy}`. */
export async function installFreshPack(directory) {
  mkdirSync(directory, { mode: 0o700 });
  const scratch = realpathSync(directory), receipts = join(scratch, "receipts"), log = [];
  mkdirSync(receipts, { mode: 0o700 });
  const { artifacts, errors, policy } = await prepare(root, join(scratch, "pack"), line => log.push(line));
  assert.deepEqual(errors, [], log.slice(-20).join("\n"));
  caseSignal().throwIfAborted();
  await consume(artifacts, scratch, line => log.push(line), { policy, sourceRoot: root, outputDirectory: receipts });
  const archives = artifacts.map(({ manifest: { name, version }, tarball }) => ({ name, version, integrity: integrityOf(readFileSync(tarball)) }));
  return { archives, graphs: await graphsOf(receipts, archives), artifacts, policy, scratch,
    consumers: Object.fromEntries(PHASES.map(phase => [phase, join(scratch, "consumer-" + phase)])) };
}

/** Imports every public entry on both Node versions and returns the Node 20 rows. Only the release's own Node version may run this. */
export async function importOnBothVersions({ artifacts, policy, scratch, consumers }, node20Binary) {
  assert.equal(process.versions.node, NODE22_VERSION);
  const candidate = { artifacts, policy, policyDigest: sha256Hex(canonicalize(policy)) };
  const { node20 } = await runEmptyDirectoryImports({ candidate, installed: { consumers }, node20Binary, scratch, env: cleanChildEnvironment(process.env) });
  return node20.entries;
}

/** Imports the installed seller's root on Node 20 and returns that child's version. */
export async function importSellerOnNode20({ consumers }, node20Binary) {
  const cwd = consumers["with-native"], child = join(cwd, "seller-import-child.mjs");
  copyFileSync(new URL("seller-import-child.mjs", import.meta.url), child);
  const { exitCode, stdout, stderr } = await runReleaseCommand(node20Binary, [child], { cwd, env: cleanChildEnvironment(process.env), seconds: IMPORT_SECONDS });
  assert.equal(exitCode, 0, stderr);
  return stdout.trim();
}
