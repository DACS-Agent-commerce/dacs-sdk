import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runReleaseCommand } from "./release-command.mjs";
import { readFileSync, writeFileSync, lstatSync, closeSync, fstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { createEvidencePublisher, publishRunRecord } from "./produce-qualification-manifest.mjs";
import { cleanChildEnvironment, QualificationRunError } from "./qualification-mode-guard.mjs";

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
const refusal = (code, cause, detail) => new QualificationRunError(code, code.replaceAll("_", " "), { cause, detail });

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
    startSeller, readBoundSellerConfig, fetchReady, fetchImpl: globalThis.fetch, sleep: ms => new Promise(done => setTimeout(done, ms).unref()),
    readVerifiedListing: lazy("./qualification-listing.mjs", "readVerifiedListing"),
    readOperatorLine: lazy("./qualification-approval-source.mjs", "readOperatorLine"),
    driverSource: resolve(import.meta.dirname, "qualification-client-driver.mjs"),
    ...ports,
  };
}

function checkOptions(options) {
  if (!["policy", "manual"].includes(options["approval-source"] ?? "policy")) throw refusal("two_process_option_invalid");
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

function runRecord(runId, bindings, node, result, sha256Hex, runInfo = {}) {
  const { paidCause, code, detail, paidWrites = [] } = result, kind = paidCause ? "two-process-paid-fee-unreadable" : "two-process-run";
  const cause = code ? (code + (typeof detail === "number" || text(detail) ? ": " + detail : "")).slice(0, 512) : null;
  return {
    id: kind + ":" + runId, kind, authority: "production", bindings, cause: paidCause ?? cause,
    ...paidCause ? { status: "paid-fee-unreadable", readbackRunStep: READBACK_RUN_STEP } : {
      status: code ? "failed" : "passed", scope: "full", skipped: 0,
      seller: text(runInfo.seller) ? runInfo.seller : null,
      sellerOrigin: text(runInfo.sellerOrigin) ? runInfo.sellerOrigin : null,
      jobId: text(result.jobId) ? result.jobId : text(runInfo.jobId) ? runInfo.jobId : null,
      driverSha256: text(runInfo.driverSha256) ? runInfo.driverSha256 : null,
    },
    evidence: [
      { name: "node-observed-evidence", sha256: node.observedEvidenceDigest },
      { name: "node-record-raw", sha256: node.rawRecordSha256 },
      ...paidKinds.map(kind => paidWrites.find(line => line.kind === kind && text(line.hash))).filter(Boolean)
        .map(({ kind, hash }) => ({ name: "paid-write-" + kind, sha256: sha256Hex(hash) })),
    ],
  };
}

const INPUT_LIMIT = 16384, LINE_LIMIT = 4096, READY_LIMIT = 65536, PROBE_MS = 5000, POLL_MS = 1000, STOP_MS = 10000;
const paidKinds = ["agreement-create", "payment"], text = value => typeof value === "string" && value.length > 0;
const READBACK_RUN_STEP = "run two-process again with the same client config, purchase store, passphrase file and seller data directory; the driver reads the completed purchase back and sends nothing; the run passes only when both read totals are at or under the ceiling";
async function readBoundSellerConfig(directory) {
  const reader = await import(pathToFileURL(resolve(this.sourceRoot, "packages/dacs-seller/src/cli/config.mjs"))).catch(() => null);
  if (typeof reader?.readBoundSellerConfig !== "function") throw refusal("two_process_seller_unavailable");
  return reader.readBoundSellerConfig(directory);
}
function startSeller({ consumer, dataDirectory, env, seconds }) {
  const bin = resolve(consumer, "node_modules/@kynesyslabs/dacs-seller/bin/dacs-seller.mjs");
  if (!lstatSync(bin, { throwIfNoEntry: false })?.isFile()) throw refusal("two_process_seller_unavailable");
  let child;
  const start = (...args) => (child = spawn(...args));
  const exited = runReleaseCommand(process.execPath, [bin, "start", "--data-dir", dataDirectory], { cwd: consumer, seconds, env: cleanChildEnvironment(env), start });
  const signal = name => { try { if (child?.pid) process.kill(-child.pid, name); } catch (error) { if (error.code !== "ESRCH") throw error; } };
  return { pid: child?.pid, exited, stop: async () => {
    signal("SIGTERM");
    if (!await Promise.race([exited, this.sleep(STOP_MS).then(() => null)])) { signal("SIGKILL"); await exited; }
  } };
}
async function fetchReady(origin, { signal }) {
  if (!URL.canParse(origin) || new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin) throw refusal("two_process_seller_origin_invalid");
  const { readBoundedBody } = await import("./check-npm-advisories.mjs"), { admitRawJson } = await import("@kynesyslabs/dacs/canonical");
  try {
    const response = await this.fetchImpl(origin + "/ready", { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)]) });
    const answer = admitRawJson(await readBoundedBody(response, READY_LIMIT), { maxBytes: READY_LIMIT });
    if (response.status === 200 && Object.keys(answer).length === 2 && Array.isArray(answer.causes)) return answer;
  } catch { /* Retry within the run deadline. */ }
  return { ready: false, causes: [] };
}
async function waitReady(ports, origin, seller, remainingSeconds) {
  const controller = new AbortController();
  const exit = seller.exited.then(result => { throw refusal(result.timedOut ? "two_process_timeout" : "two_process_seller_exited", undefined, result.exitCode); });
  try {
    for (;;) {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(remainingSeconds() * 1000)]);
      const answer = await Promise.race([exit, ports.fetchReady(origin, { signal })]);
      if (answer.ready === true && Array.isArray(answer.causes) && !answer.causes.length) return;
      await Promise.race([exit, ports.sleep(POLL_MS)]);
    }
  } finally { controller.abort(); }
}
/** Launches one bounded client, retaining the caller's descriptor and channel. Rejects invalid descriptors. */
export async function runDriverChild({ nodeBinary, driverPath, configPath, input, passphraseFd, approvalChannel, cwd, env, seconds, start = spawn }) {
  checkDescriptor(passphraseFd, fstatSync);
  const launch = approvalChannel ? approvalChannel.attach(start) : start;
  return runReleaseCommand(nodeBinary, [driverPath, configPath, JSON.stringify(input)], { cwd, env: cleanChildEnvironment(env), seconds,
    start: (file, args, settings) => launch(file, args, { ...settings, execArgv: [], stdio: ["ignore", "pipe", "pipe", passphraseFd] }) });
}
/** Validates the terminal transcript and returns its two paid writes or throws a coded error carrying parsed writes. */
export function checkDriverOutput(stdout, { ceilingOs }) {
  const { admitRawJson } = process.getBuiltinModule("module").createRequire(import.meta.url)(fileURLToPath(import.meta.resolve("@kynesyslabs/dacs/canonical")));
  const paidWrites = [], incomplete = "fee_evidence_incomplete";
  const fail = (code = "driver_output_invalid", detail) => { throw Object.assign(refusal(code, undefined, detail), { paidWrites }); };
  let terminal;
  for (const line of stdout.replace(/\n$/, "").split("\n")) {
    let entry;
    try { entry = admitRawJson(Buffer.from(line), { maxBytes: LINE_LIMIT }); } catch { fail(); }
    if (terminal || !entry || Array.isArray(entry) || typeof entry !== "object") fail();
    if (entry.outcome === "deliverable-verified") terminal = entry;
    else if (entry.event === "paid-write") paidWrites.push({ kind: entry.kind, hash: entry.hash, feeTotalOs: entry.feeTotalOs });
    else if (!["operation", "stopped"].includes(entry.event)) fail();
  }
  if (![terminal?.jobId, terminal?.agreementCreateTxHash, terminal?.paymentTxHash].every(text)) fail();
  for (const { kind } of paidWrites) if (!paidKinds.includes(kind)) fail(incomplete, "unknown-kind");
  for (const kind of paidKinds) if (paidWrites.filter(write => write.kind === kind).length > 1) fail(incomplete, kind + " duplicate");
  for (const kind of paidKinds) if (!paidWrites.some(write => write.kind === kind)) fail(incomplete, kind + " missing");
  for (const { kind, hash } of paidWrites) if (hash !== (kind === "payment" ? terminal.paymentTxHash : terminal.agreementCreateTxHash)) fail(incomplete, kind + " hash differs");
  let outcome = "passed";
  for (const { kind, feeTotalOs } of paidWrites) {
    if (feeTotalOs === null) outcome = "paid-fee-unreadable";
    else if (!text(feeTotalOs) || !/^(0|[1-9][0-9]*)$/.test(feeTotalOs)) fail("fee_total_unreadable");
    else if (BigInt(feeTotalOs) > BigInt(ceilingOs)) fail("fee_total_over_ceiling", kind + " " + feeTotalOs);
  }
  return { outcome, jobId: terminal.jobId, paidWrites };
}
async function checkedLaunch(args, seconds, ceilingOs) {
  const { stdout, timedOut, cause, exitCode, signal } = await runDriverChild({ ...args, seconds });
  const code = timedOut ? "two_process_timeout" : cause ? "two_process_client_launch_failed" : exitCode !== 0 || signal ? "two_process_client_failed" : null;
  if (!code) return checkDriverOutput(stdout, { ceilingOs });
  let parsed;
  try { parsed = checkDriverOutput(stdout, { ceilingOs }); } catch (error) { parsed = error; }
  throw Object.assign(refusal(code, cause, exitCode), { paidWrites: parsed.paidWrites });
}
async function qualify(args, remainingSeconds, ceilingOs) {
  const first = await checkedLaunch(args, remainingSeconds(), ceilingOs);
  if (first.outcome === "passed") return first;
  let readback = "unreadable";
  try {
    const next = await checkedLaunch(args, remainingSeconds(), ceilingOs);
    if (next.jobId !== first.jobId || first.paidWrites.some(a => !next.paidWrites.some(b => a.kind === b.kind && a.hash === b.hash))) readback = "two_process_readback_differs";
    else if (next.outcome === "passed") return next;
  } catch (error) {
    if (error.code === "fee_total_over_ceiling") throw error;
    readback = error.code === "two_process_timeout" && !error.paidWrites ? "not-run" : error.code;
  }
  const missing = first.paidWrites.filter(write => write.feeTotalOs === null).map(write => write.kind).sort();
  throw Object.assign(refusal("two_process_paid_fee_unreadable"), { paidWrites: first.paidWrites, paidCause: "fee_unreadable: " + missing + "; readback: " + readback });
}
async function driverInput(ports, { listingId, buyerPublicOrigin }, sellerOrigin, pinnedIdentity) {
  const listing = await ports.readVerifiedListing({ listingId, publicOrigin: sellerOrigin, pinnedIdentity });
  const { version, seller, contentHash, endpoint, provenance } = listing ?? {};
  const { exactKeys } = await import("../packages/dacs-client/src/dacs/agreement-context-consumer.mjs");
  const input = { sellerOrigin, buyerPublicOrigin, pinnedIdentity, listing };
  if (!exactKeys(listing, ["listingId", "version", "seller", "contentHash", "endpoint", "provenance"]) || listing.listingId !== listingId ||
      !Number.isSafeInteger(version) || version < 1 || !text(seller) || !text(contentHash) || !/^[0-9a-f]{64}$/.test(contentHash) ||
      endpoint !== sellerOrigin || !provenance || typeof provenance !== "object" || Array.isArray(provenance) || !Object.keys(provenance).length ||
      Buffer.byteLength(JSON.stringify(input)) > INPUT_LIMIT) throw refusal("two_process_listing_invalid");
  return input;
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
  let source, seller;
  async function teardown() {
    if (stopped) return;
    stopped = true;
    for (const release of [() => seller?.stop(), () => approvalChannel?.close(), () => source?.dispose(), () => ports.close(config.passphraseFd), () => installed?.dispose()]) {
      try { await release(); }
      catch (cause) { failure ??= refusal("two_process_cleanup_failed", cause); }
    }
  }

  try {
    const stamp = new Date(context.now()).toISOString().slice(0, 19).replaceAll(/[-:]/g, "");
    const runId = "run-" + stamp + "Z-" + ports.randomHex(4);
    const publisher = createEvidencePublisher(fs, runId);
    const { canonicalize, sha256Hex } = await import("@kynesyslabs/dacs/canonical"), { PAID_WRITE_FEE_CEILING_OS: ceilingOs } = await import("@kynesyslabs/dacs-client");
    const { createRunApprovalSource } = await import("./qualification-approval-source.mjs");
    source = createRunApprovalSource({ mode: options["approval-source"] ?? "policy", ceilingOs, publisher, evidenceDirectory: options.evidence,
      runId, canonicalize, sha256Hex, now: context.now, readOperatorLine: ports.readOperatorLine, prompt: line => context.stderr.write(line + "\n") });
    approvalChannel = await ports.openHostApprovalChannel({ stopped: () => stopped, answer: source.answer });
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
    if (!Object.hasOwn(candidate.policy, "seller") || !Object.hasOwn(candidate.policy, "sellerOrigin")) {
      throw new QualificationRunError("policy_invalid", "Set seller and sellerOrigin in scripts/release-policy.json before freezing the checkout.");
    }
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
    let result;
    const runInfo = {};
    try {
      remainingSeconds();
      const dataDirectory = options["seller-data-dir"], { publicOrigin } = await ports.readBoundSellerConfig(dataDirectory);
      runInfo.sellerOrigin = publicOrigin;
      seller = await ports.startSeller({ consumer: installed.consumers["with-native"], dataDirectory, env, seconds: remainingSeconds() });
      await waitReady(ports, publicOrigin, seller, remainingSeconds);
      remainingSeconds();
      const input = await driverInput(ports, config, publicOrigin, node.reviewedEntry.chainIdentity);
      runInfo.seller = input.listing.seller;
      const cwd = installed.consumers["without-native"], driverPath = resolve(cwd, "qualification-client-driver.mjs");
      const driverBytes = readFileSync(ports.driverSource);
      runInfo.driverSha256 = sha256Hex(driverBytes);
      writeFileSync(driverPath, driverBytes);
      result = await qualify({ nodeBinary: process.execPath, driverPath, configPath: options["client-config"], input,
        passphraseFd: config.passphraseFd, approvalChannel, cwd, env, start: ports.driverStart }, remainingSeconds, ceilingOs);
      runInfo.jobId = result.jobId;
    } catch (error) { result = failure = error instanceof QualificationRunError ? error : refusal(error.code ?? "qualification_failed", error); }
    await teardown();
    await publishRunRecord(publisher, options.evidence, runId, runRecord(runId, bindings, node, result, sha256Hex, runInfo));
  } catch (error) {
    failure = error instanceof QualificationRunError ? error : refusal(error.code ?? "qualification_failed", error);
  } finally { await teardown(); }
  if (failure) throw failure;
  return 0;
}

/** Checks the candidate installs and node, publishes run evidence and throws a coded refusal if the run cannot complete. */
export const twoProcessCommand = {
  usage: "two-process " + PATHS.map(key => "--" + key + " <path>").join(" ") +
    " --plugin-revision http-mcp=<40 hex> --plugin-revision stdio=<40 hex>",
  options: { required: [...PATHS, "plugin-revision"], optional: ["approval-source"], repeatable: ["plugin-revision"] },
  run,
};
