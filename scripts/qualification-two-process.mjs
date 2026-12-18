import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { createEvidencePublisher, publishRunRecord } from "./produce-qualification-manifest.mjs";
import { QualificationRunError } from "./qualification-mode-guard.mjs";

/** Overall time allowed for two-process qualification, in milliseconds. */
export const TWO_PROCESS_RUN_TIMEOUT_MS = 1_800_000;
/** Client configuration field naming the inherited passphrase descriptor. */
export const PASSPHRASE_FD_KEY = "buyerPassphraseFd";
/** Descriptor slot reserved for the passphrase in the client process. */
export const PASSPHRASE_CHILD_FD = 3;
const CONFIG_MAX_BYTES = 65_536;
const LISTING_ID_MAX_LENGTH = 256;
const PASSPHRASE_MAX_BYTES = 1024;
const MAX_DESCRIPTOR = 1023;
const PATHS = ["evidence", "provenance", "node-record", "release-set", "receipts", "node20", "scratch-parent", "client-config", "seller-data-dir"];
const lazy = (specifier, name) => (...args) => import(specifier).then(module => module[name](...args));
const refusal = (code, cause) => new QualificationRunError(code, code.replaceAll("_", " "), { cause });

function resolvePorts(ports) {
  return {
    sourceRoot: realpathSync(resolve(import.meta.dirname, "..")),
    randomHex: size => randomBytes(size).toString("hex"),
    fstat: fstatSync, close: closeSync,
    readFrozenIdentities: lazy("./qualification-producer.mjs", "readFrozenIdentities"),
    qualificationGraphIdentities: lazy("./qualification-producer.mjs", "qualificationGraphIdentities"),
    loadFrozenArtifacts: lazy("./qualification-candidate.mjs", "loadFrozenArtifacts"),
    installCandidateConsumers: lazy("./qualification-candidate.mjs", "installCandidateConsumers"),
    runEmptyDirectoryImports: lazy("./qualification-node20-imports.mjs", "runEmptyDirectoryImports"),
    assertQualifiedNode: lazy("./qualification-node-identity.mjs", "assertQualifiedNode"),
    openHostApprovalChannel: lazy("@kynesyslabs/dacs-client", "openHostApprovalChannel"),
    ...ports,
  };
}

function checkOptions(options) {
  const values = options["plugin-revision"];
  if (PATHS.some(key => !isAbsolute(options[key])) || values.length !== 2) throw refusal("two_process_option_invalid");
  const revisions = Object.create(null);
  for (const value of values) {
    const index = value.indexOf("="), name = value.slice(0, index);
    if (index < 1 || index === value.length - 1 || Object.hasOwn(revisions, name)) throw refusal("two_process_option_invalid");
    revisions[name] = value.slice(index + 1);
  }
  return { ...revisions };
}

function checkDescriptor(fd, fstat) {
  try {
    const stat = fstat(fd);
    if (stat.isFile() && stat.size >= 1 && stat.size <= PASSPHRASE_MAX_BYTES) return fd;
  } catch (cause) { throw refusal("passphrase_fd_invalid", cause); }
  throw refusal("passphrase_fd_invalid");
}

async function readClientConfig(path, fs, fstat) {
  const { admitRawJson } = await import("@kynesyslabs/dacs/canonical");
  let config, url;
  try {
    const bytes = await fs.readFile(path, CONFIG_MAX_BYTES + 1);
    config = admitRawJson(bytes, { maxBytes: CONFIG_MAX_BYTES });
    url = new URL(config.publicOrigin);
  } catch (cause) { throw refusal("client_config_invalid", cause); }
  const { listingId, publicOrigin } = config;
  if (typeof publicOrigin !== "string" || url.protocol !== "https:" || url.origin !== publicOrigin ||
      typeof listingId !== "string" || !listingId.length || listingId.length > LISTING_ID_MAX_LENGTH) {
    throw refusal("client_config_invalid");
  }
  const value = config[PASSPHRASE_FD_KEY];
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value) || Number(value) < 3 || Number(value) > MAX_DESCRIPTOR) {
    throw refusal("passphrase_fd_invalid");
  }
  return { passphraseFd: checkDescriptor(Number(value), fstat), listingId, buyerPublicOrigin: publicOrigin };
}

async function checkedBindings({ identities, graphs, installed, candidate, node }) {
  for (const name of ["consume:without-native", "consume:with-native"]) {
    if (installed.graphs[name] !== graphs[name]) throw refusal("two_process_binding_mismatch");
  }
  const { recordBindings } = await import("./qualification-producer.mjs");
  const { canonicalize } = await import("@kynesyslabs/dacs/canonical");
  const bindings = recordBindings(identities, graphs);
  if (canonicalize(bindings.graphs) !== canonicalize(graphs) || bindings.nodeRecordSha256 !== node.nodeRecordSha256 ||
      canonicalize(bindings.archives) !== canonicalize(candidate.archives)) throw refusal("two_process_binding_mismatch");
  return bindings;
}

function installRecord(runId, bindings, imports) {
  const kind = "empty-directory-install";
  return {
    id: kind + ":" + runId, kind, status: "passed", authority: "production", bindings, cause: null,
    evidence: [{ name: "node20-output", sha256: imports.node20.outputSha256 }],
    nodeVersions: ["v" + imports.node20.nodeVersion, "v" + imports.node22.nodeVersion].sort(),
  };
}

function failedRunRecord(runId, bindings, node, code) {
  const kind = "two-process-run";
  return {
    id: kind + ":" + runId, kind, status: "failed", authority: "production", bindings, cause: code,
    scope: "full", skipped: 0,
    evidence: [
      { name: "node-observed-evidence", sha256: node.observedEvidenceDigest },
      { name: "node-record-raw", sha256: node.rawRecordSha256 },
    ],
  };
}

async function run(options, context) {
  const { NODE22_VERSION } = await import("./qualification-node20-imports.mjs");
  const nodeVersion = context.ports?.nodeVersion ?? process.versions.node;
  if (nodeVersion !== NODE22_VERSION) throw refusal("two_process_node_unsupported");
  const pluginRevisions = checkOptions(options);
  const ports = resolvePorts(context.ports), { sourceRoot } = ports;
  const { fs, env } = context;
  const config = await readClientConfig(options["client-config"], fs, ports.fstat);
  let stopped = false, approvalChannel, installed, failure;
  async function teardown() {
    if (stopped) return;
    stopped = true;
    for (const release of [() => approvalChannel?.close(), () => ports.close(config.passphraseFd), () => installed?.dispose()]) {
      try { await release(); }
      catch (cause) { failure ??= refusal("two_process_cleanup_failed", cause); }
    }
  }

  try {
    const stamp = new Date(context.now()).toISOString().slice(0, 19).replaceAll(/[-:]/g, "");
    const runId = "run-" + stamp + "Z-" + ports.randomHex(4);
    const publisher = createEvidencePublisher(fs, runId);
    approvalChannel = await ports.openHostApprovalChannel({ stopped: () => stopped });
    const deadlineAt = context.now() + TWO_PROCESS_RUN_TIMEOUT_MS;
    function remainingSeconds() {
      const seconds = Math.floor((deadlineAt - context.now()) / 1000);
      if (seconds < 1) throw refusal("two_process_timeout");
      return seconds;
    }
    const identities = await ports.readFrozenIdentities({
      provenancePath: options.provenance, nodeRecordPath: options["node-record"], pluginRevisions,
    }, fs);
    const { provenance } = identities;
    const candidate = await ports.loadFrozenArtifacts({ releaseSetDirectory: options["release-set"], provenance, sourceRoot });
    const graphs = await ports.qualificationGraphIdentities({
      provenance, receiptsDirectory: options.receipts, evidenceDirectory: options.evidence,
    }, fs);
    const frozenGraphs = { "consume:without-native": graphs["consume:without-native"], "consume:with-native": graphs["consume:with-native"] };
    installed = await ports.installCandidateConsumers({
      candidate, frozenGraphs, sourceRoot, scratchParent: options["scratch-parent"], authority: "production",
    });
    remainingSeconds();
    const imports = await ports.runEmptyDirectoryImports({
      candidate, installed, node20Binary: options.node20, env, scratch: installed.scratch,
    }, { nodeVersion });
    remainingSeconds();
    const node = await ports.assertQualifiedNode({
      nodeRecord: identities.nodeRecord, node: identities.node, env, clock: { now: () => context.now() },
    });
    remainingSeconds();
    const bindings = await checkedBindings({ identities, graphs, installed, candidate, node });
    remainingSeconds();
    await publishRunRecord(publisher, options.evidence, runId, installRecord(runId, bindings, imports));
    const error = refusal("two_process_client_unavailable");
    await publishRunRecord(publisher, options.evidence, runId, failedRunRecord(runId, bindings, node, error.code));
    throw error;
  } catch (error) {
    failure = error instanceof QualificationRunError ? error : refusal(error.code ?? "qualification_failed", error);
  } finally { await teardown(); }
  if (failure) throw failure;
}

/** Checks the candidate installs and node, publishes run evidence and throws a coded refusal if the run cannot complete. */
export const twoProcessCommand = {
  usage: "two-process " + PATHS.map(key => "--" + key + " <path>").join(" ") +
    " --plugin-revision http-mcp=<40 hex> --plugin-revision stdio=<40 hex>",
  options: { required: [...PATHS, "plugin-revision"], optional: [], repeatable: ["plugin-revision"] },
  run,
};
