// The installed buyer driver buys from an installed seller in another process. Both talk to one offline fixture node.
import assert from "node:assert/strict";
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sha256Hex } from "@kynesyslabs/dacs/canonical";
import { writeFrozenReleaseSet } from "../scripts/fixtures/qualification-run-doubles.mjs";
import { assertCandidateGraphs, installCandidateConsumers, loadFrozenArtifacts } from "../../scripts/qualification-candidate.mjs";
import { createEvidencePublisher, nodeEvidenceFs, publishRunRecord } from "../../scripts/produce-qualification-manifest.mjs";
import { NODE22_VERSION } from "../../scripts/qualification-node20-imports.mjs";
import { checkDriverOutput } from "../../scripts/qualification-two-process.mjs";
import { runReleaseCommand } from "../../scripts/release-command.mjs";
import { createCandidateLockConsume } from "./two-process/candidate-locks.mjs";
import { ownPreloads, withHarness } from "./two-process/child-launchers.mjs";
import { assertWholeRunDeadline } from "./two-process/deadline-probe.mjs";
import { graphsOf, importOnBothVersions, importSellerOnNode20, installFreshPack } from "./two-process/fresh-install.mjs";
import { readHarnessInputs } from "./two-process/harness-inputs.mjs";
import { assertOriginHandoff } from "./two-process/origin-handoff.mjs";
import { readPublished, validateRecord } from "./two-process/published-records.mjs";
import { assertVetReferences, transcriptForm, transcriptOf } from "./two-process/purchase-transcript.mjs";
import { alive, caseTest, casesOf, digestOf, fixtureRecords, FRESH_PACK, FULL_CASES, installedDirectory, marked, NODE20, retainEvidence, unpackedBindings } from "./two-process/records.mjs";
import { readResults, settleRun } from "./two-process/run.mjs";
import { assertConnectorReports, assertHoldDecisions, assertStartRefusals, firstWriteRefused } from "./two-process/startup-checks.mjs";
import { EFFECT_KEYS, assertEffectCounts, assertWriteFees, everyEffectOnce, hashesOf } from "./two-process/effect-history.mjs";
import { storageShape, transactionShape } from "./two-process/reply-shape.mjs";

const root = resolve(import.meta.dirname, "../.."), json = path => JSON.parse(readFileSync(join(root, path), "utf8"));
const buyer = "0x" + "b".repeat(64), seller = "0x" + "5".repeat(64), jobId = "0".repeat(26), parties = { buyer, seller };
const DEM = 1_000_000_000;

/** One recorded write per effect of a completed purchase, with one DEM of network fee each. */
function completedHistory() {
  const fees = { network_fee: String(DEM), rpc_fee: "0", additional_fee: "0", rpc_address: null };
  const create = (from, artifactKind, fields = {}) => {
    const logicalAddress = ["dacs3", artifactKind, jobId, fields.evaluatedParty ?? ""].join(":");
    return { type: "storageProgram", from, to: "stor-" + logicalAddress, amount: 0, transaction_fee: fees, data: ["storageProgram", {
      operation: "CREATE_STORAGE_PROGRAM", data: { jobId, ...fields }, metadata: { artifactKind, logicalAddress } }] };
  };
  const party = address => ({ evaluatedParty: "did:demos:agent:" + address.slice(2) });
  const contents = [create(seller, "CompositeVerificationRecord", party(seller)), create(seller, "CompositeVerificationRecord", party(buyer)),
    create(buyer, "Agreement"), create(seller, "FinalityCommitmentRecord"),
    { type: "native", from: buyer, to: seller, amount: String(DEM), transaction_fee: fees, data: ["native", { nativeOperation: "send", args: [seller, String(DEM)] }] },
    create(seller, "SettlementEvidence"), create(seller, "Deliverable")];
  return contents.map((content, index) => ({ height: index + 4, transaction: { hash: String(index).repeat(64), content } }));
}

const portOpen = port => new Promise(done => connect(port, "127.0.0.1").once("error", () => done(false)).once("connect", function () { this.destroy(); done(true); }));
/** Runs `work` in a directory of its own and removes that directory on every outcome. */
async function inDirectory(work) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "two-process-case-")));
  try { return await work(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

// The runner's later cases take both consumers from this install. Run on its own, this file packs one consumer from the checkout instead.
caseTest("fresh-install", () => inDirectory(async directory => {
  const node20 = process.env.RELEASE_NODE20_BINARY;
  assert.ok(node20, "RELEASE_NODE20_BINARY names the Node 20 binary");
  const installed = await installFreshPack(installedDirectory ?? join(directory, "installed")), { archives, graphs } = installed;
  assert.equal(new Set(Object.values(graphs)).size, 2);
  if (process.versions.node === NODE22_VERSION) {
    const rows = await importOnBothVersions(installed, node20);
    assert.equal(rows.find(row => row.package === "@kynesyslabs/dacs-client" && row.subpath === ".").outcome, "imported");
    assert.deepEqual(rows.filter(row => row.outcome !== "imported"),
      [{ package: "@kynesyslabs/dacs-client", subpath: "./wallet/durable-journal", outcome: "rejected", code: "ERR_UNKNOWN_BUILTIN_MODULE" }]);
  }
  assert.equal(await importSellerOnNode20(installed, node20), NODE20);
  retainEvidence(FRESH_PACK, { archives, graphs });
}), { timeout: 360_000 });

caseTest("effect-history", async () => {
  const history = completedHistory();
  assert.deepEqual(assertEffectCounts(history, parties, everyEffectOnce), everyEffectOnce);
  // The Agreement count stays one in each of these.
  for (const key of EFFECT_KEYS.filter(name => name !== "agreement")) {
    const again = history[EFFECT_KEYS.indexOf(key)];
    assert.throws(() => assertEffectCounts([...history, again], parties, everyEffectOnce), { code: "effect_counts_differ" }, key);
  }
  for (const [index, key] of EFFECT_KEYS.entries()) {
    const missing = history.filter((_, at) => at !== index);
    assert.throws(() => assertEffectCounts(missing, parties, everyEffectOnce), { code: "effect_counts_differ" }, key);
    assert.equal(assertEffectCounts(missing, parties, { ...everyEffectOnce, [key]: 0 })[key], 0);
  }
  const unknown = structuredClone(history);
  unknown[0].transaction.content.data[1].metadata.artifactKind = "Other";
  assert.throws(() => assertEffectCounts(unknown, parties, everyEffectOnce), { code: "history_unclassified" });
});

caseTest("write-fees", async () => {
  const history = completedHistory(), sellerCeiling = 50n * BigInt(DEM), gas = BigInt(DEM), storage = BigInt(DEM);
  const withFee = (index, fees) => history.map((row, at) => at !== index ? row
    : { ...row, transaction: { ...row.transaction, content: { ...row.transaction.content, transaction_fee: { ...row.transaction.content.transaction_fee, ...fees } } } });
  const agreement = EFFECT_KEYS.indexOf("agreement"), commitment = EFFECT_KEYS.indexOf("commitment");
  // A total is one DEM of gas and the three fees.
  assert.deepEqual(assertWriteFees(history, parties).buyer.map(write => write.totalOs), ["2000000000", "2000000000"]);
  assert.equal(assertWriteFees(withFee(agreement, { rpc_fee: "3", additional_fee: "4" }), parties).buyer[0].totalOs, "2000000007");
  // A seller write also pays one DEM for up to ten KiB of storage.
  assertWriteFees(withFee(commitment, { network_fee: String(sellerCeiling - gas - storage) }), parties);
  assert.throws(() => assertWriteFees(withFee(commitment, { network_fee: String(sellerCeiling - gas - storage + 1n) }), parties), { code: "write_fee_over_ceiling" });
  assert.throws(() => assertWriteFees(withFee(commitment, { network_fee: String(sellerCeiling - gas - storage), additional_fee: "1" }), parties), { code: "write_fee_over_ceiling" });
  for (const name of ["network_fee", "rpc_fee", "additional_fee"]) for (const value of [undefined, null, "-1", "01", 1.5]) {
    assert.throws(() => assertWriteFees(withFee(agreement, { [name]: value }), parties), { code: "write_fee_unclassified" });
  }
  assert.throws(() => assertWriteFees(history, { buyer, seller: buyer }), { code: "write_fee_unclassified" });
});

const recorded = { storage: storageShape(json("test/substrate/fixtures/demos-node-replies/storage-program-read-found.json").body),
  create: transactionShape(json("test/substrate/fixtures/demos-node-replies/transactions/kit-listing.json").reads.getTxByHash),
  payment: transactionShape(Object.values(json("test/fixtures/demos-node2-records.json").getTxByHash)[0].response) };

/** One read of the published Listing over a node that sends exactly the recorded fields. */
async function assertListingRead(h) {
  const answer = await h.readListing(), { shapes, reads } = await h.node.state(), said = JSON.stringify(answer);
  assert.deepEqual(shapes.storage, [recorded.storage], "the node sends other storage fields than the recorded node: " + said);
  assert.ok(reads.getTransactionHistory > 0, "the reader did not look for the creating transaction in the history: " + said);
  assert.deepEqual(shapes.transaction, [recorded.create], said);
  assert.deepEqual({ ...answer.record, provenance: null }, { ...h.input.listing, provenance: null }, said);
  assert.equal(answer.record.provenance.source, "passive-listing-reader");
}

caseTest("listing-read", async () => {
  await withHarness({}, async h => {
    await assertListingRead(h);
    await assertOriginHandoff(h);
  });
  await withHarness({}, async h => {
    await h.node.setCreatingFields(true);
    await assert.rejects(assertListingRead(h), /the node sends other storage fields than the recorded node/);
    // The reader then takes the named transaction from the storage answer, whose executed form is not what was signed.
    const answer = await h.readListing(), { reads } = await h.node.state();
    assert.deepEqual([answer.code, answer.causes.at(-1), reads.getTransactionHistory],
      ["listing_read_unavailable", "transaction lacks the exact writer authorization", undefined], JSON.stringify(answer));
  });
});

/** The buyer's seven requests to its operator, in order. Both paid ones show the write that then executed, without its block height, which is chosen at the signature. */
function assertAsked(h, history, jobId) {
  const asked = h.asked(), contentOf = key => history.find(row => row.transaction.hash === hashesOf(history, h.parties, key)[0]).transaction.content;
  const messages = ["dacs-session-begin:v1:", "dacs-seller-http:v1:delegation:", "dacs-bundle-presentation:v1:", "dacs-payee-bound-agreement:v1:", null, "buyer.example.invalid requests a DACS wallet signature\n", null];
  assert.deepEqual(asked.map(({ method, address }) => [method, address]), messages.map(start => [start ? "sign" : "sendTransaction", h.parties.buyer]));
  for (const [index, start] of messages.entries()) if (start) assert.ok(asked[index].message.startsWith(start), start);
  for (const line of ["amount: 25 DEM", "dacs-job: " + jobId, "payee: " + h.parties.seller]) assert.ok(asked[5].message.split("\n").includes(line), line);
  const [create, payment] = [asked[4].content, asked[6].content], [createContent, paymentContent] = [contentOf("agreement"), contentOf("payment")];
  assert.deepEqual([JSON.parse(create.exactCreate), create.nonce, create.jobId], [createContent.data[1], createContent.nonce, jobId]);
  assert.deepEqual([payment.to, payment.amountOs, payment.nonce], [paymentContent.to, paymentContent.amount, paymentContent.nonce]);
  for (const content of [create, payment]) assert.ok(!Object.hasOwn(content, "referenceBlock"), "an approval names a block height");
}

// The enrollment reader and both wallet sessions observe the chain's first blocks before they act. Block zero is the node's error answer.
caseTest("completed-purchase", () => withHarness({}, async h => {
  const kit = await h.startKit(), client = h.startClient({ input: { ...h.input, listing: (await h.readListing()).record } });
  const result = await client.finished, history = await h.history(), { reads, shapes, transmissions } = await h.node.state();
  assert.equal(result.exitCode, 0, h.describe(result));
  assert.equal(transmissions, history.length, "a write was sent more than once");
  assert.ok(reads.getParticipantEnrollmentProof > 0, "no enrollment read");
  assert.deepEqual(Object.keys(assertEffectCounts(history, h.parties, everyEffectOnce)), EFFECT_KEYS);
  assert.deepEqual(shapes.storage, [recorded.storage]);
  assert.deepEqual(shapes.transaction, [recorded.create], "a payment is read in the same shape as a CREATE");
  assert.deepEqual(recorded.payment, recorded.create);
  const fees = assertWriteFees(history, h.parties), checked = checkDriverOutput(result.stdout, { ceilingOs: h.feeCeilingOs });
  assert.equal(checked.outcome, "passed");
  assert.deepEqual(checked.paidWrites.map(({ hash, feeTotalOs }) => ({ hash, totalOs: feeTotalOs })), fees.buyer);
  assert.deepEqual([...h.jobs], [checked.jobId]);
  assertAsked(h, history, checked.jobId);
  assert.deepEqual(h.sellerAsked().map(({ jobId: job, artifactKind, reason, decision }) => [job === checked.jobId, artifactKind, reason, decision]), [
    [true, "CompositeVerificationRecord", "seller-record-missing", "approve"], [true, "CompositeVerificationRecord", "seller-record-missing", "approve"],
    [true, "FinalityCommitmentRecord", "cancellation-unknown", "approve"]]);
  assert.ok(kit.signer().signatures > 0 && client.signer().signatures >= h.asked().length, "a signer was not used");
  // The seller's two check records, its commitment and its two delivery writes; the buyer's Agreement and payment.
  assert.deepEqual(h.signed(), [["kit", 5], ["client", 2]]);
  // The seller answers only for its public host.
  const other = await fetch(kit.report.url + "/ready", { redirect: "error" });
  assert.equal(other.status, 421);
  assertVetReferences(history, h.parties);
  const otherSigner = structuredClone(history);
  otherSigner[0].transaction.content.data[1].data.signature.signer = "did:demos:agent:" + h.parties.buyer.slice(2);
  assert.throws(() => assertVetReferences(otherSigner, h.parties));
  const reference = await runReleaseCommand(process.execPath, [...ownPreloads(), join(import.meta.dirname, "two-process/reference-child.mjs")], { cwd: root, env: h.env, seconds: 60 });
  assert.equal(reference.exitCode, 0, reference.stderr);
  const expected = JSON.parse(reference.stdout), form = transcriptForm(expected.transcript, expected.parties);
  const own = transcriptOf({ history, parties: h.parties, challenges: h.control.challenges, deliveries: h.control.deliveries });
  assert.equal(transcriptForm(own, h.parties), form);
  const { paymentTxHash, ...missing } = own;
  for (const changed of [{ ...own, buyerVetRef: own.sellerVetRef }, { ...own, paymentTxHash: paymentTxHash.slice(1) }, { ...own, challenge: own.challenge.toUpperCase() }, missing,
    { ...own, deliverable: { ...own.deliverable, status: "paid" } }]) assert.notEqual(transcriptForm(changed, h.parties), form);
}));

caseTest("start-refusals", async () => {
  assertHoldDecisions();
  await assertConnectorReports();
  await withHarness({}, assertStartRefusals);
});

caseTest("first-write-refusals", async () => {
  await withHarness({ decideHold: () => "decline" }, async h => {
    assert.deepEqual(await firstWriteRefused(h), { signatures: 1, answers: ["decline"], outcome: "manual-declined", writerCause: "denied" });
  });
  // The seller reads the domain that a signature belongs to once more after its operator's yes. The node stops naming it before that yes.
  let node;
  const decideHold = async () => {
    await node.setSignatureDomain(false);
    return "approve";
  };
  await withHarness({ decideHold }, async h => {
    node = h.node;
    const { answers, outcome, writerCause } = await firstWriteRefused(h);
    assert.deepEqual({ answers, outcome, writerCause }, { answers: ["approve"], outcome: "wallet-released", writerCause: "indeterminate" });
  });
});

caseTest("failed-launch", async () => {
  async function assertNothingLeft(start, expected) {
    let kept;
    await assert.rejects(withHarness({}, async h => {
      kept = { h, children: [] };
      await start(h, kept.children);
    }), expected);
    const { h, children } = kept;
    assert.ok(![h.node.pid, ...children.map(child => child.pid)].some(alive), "a process is left");
    assert.equal(await portOpen(h.control.port), false);
    assert.throws(() => fstatSync(h.passphraseFd), { code: "EBADF" });
    assert.throws(() => h.channel.attach(() => {}));
    assert.ok(!existsSync(h.directory));
  }
  await assertNothingLeft(async (h, children) => {
    const child = await h.startKit({ listen: false, trust: false });
    children.push(child);
    throw Error("not started: " + (await child.finished).exitCode);
  }, /^Error: not started: 1$/);
  await assertNothingLeft(async (h, children) => {
    children.push(await h.startKit());
    const closed = openSync(h.buyerConfig, "r");
    closeSync(closed);
    await h.startClient({ passphrase: closed }).finished;
  }, { code: "passphrase_fd_invalid" });
});

caseTest("harness-inputs", () => inDirectory(async directory => {
  const env = { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, RELEASE_NODE20_BINARY: process.execPath }, runner = join(import.meta.dirname, "two-process/run.mjs");
  const refused = "harness_input_refused";
  for (const [argv, changes, code, nodeVersion = NODE22_VERSION] of [[["--authority", "production"], {}, refused], [["--release-set", "x"], {}, refused], [[], { AUTHORITY: "production" }, refused],
    [[], { DACS_AUTHORITY: "x" }, refused], [[], { authority_file: "x" }, refused], [[], { XAUTHORITY: "x" }, "node20_version_mismatch"], [[], {}, "node22_version_mismatch", "22.23.3"], [[], {}, "node22_version_mismatch", "24.15.0"],
    [[], { RELEASE_FIXTURE_RUN_ID: "x" }, refused], [[], { RELEASE_FIXTURE_CLOCK: "0" }, refused], [[], { DACS_RELEASE_NODE_RPC_URL: "https://x" }, refused], [[], { TWO_PROCESS_TIMEOUT: "1" }, refused],
    [[], { RELEASE_NODE20_BINARY: undefined }, "node20_binary_missing"], [[], { RELEASE_NODE20_BINARY: directory }, "node20_binary_missing"], [[], {}, "node20_version_mismatch"]]) {
    await assert.rejects(readHarnessInputs({ argv, env: JSON.parse(JSON.stringify({ ...env, ...changes })), nodeVersion }), { code }, JSON.stringify([argv, changes, nodeVersion]));
  }
  // The command itself refuses before it writes or starts anything.
  const { exitCode, stdout, stderr } = await runReleaseCommand(process.execPath, [runner, "--authority", "production"], { cwd: root, env, seconds: 30 });
  assert.deepEqual([exitCode, stdout, JSON.parse(stderr).code, readdirSync(directory)], [2, "", refused, []]);
  // A test file started with only a part of the runner's names registers no case.
  const file = await runReleaseCommand(process.execPath, [join(import.meta.dirname, "two-process/deadline-probe-tail.mjs")], { cwd: root, env: { ...env, RELEASE_FIXTURE_RUN_ID: "x" }, seconds: 30 });
  assert.ok(file.exitCode !== 0 && file.stderr.includes(refused) && !file.stdout.includes("this file does not start"), file.stderr);
}));

caseTest("run-records", () => inDirectory(async directory => {
  const names = casesOf(FULL_CASES), runId = "fixture-" + "0".repeat(36), at = { runId, sourceCommit: "a".repeat(40), chainIdentity: "b".repeat(64), fresh: unpackedBindings(), nodeVersion: NODE22_VERSION };
  const evidence = [{ name: "b", sha256: digestOf("b") }, { name: "a", sha256: digestOf("a") }];
  // No input selects another authority, and only the whole list is a full run.
  const [full, install] = fixtureRecords({ ...at, registered: names, evidence, authority: "production" }).map(validateRecord);
  assert.deepEqual([full.authority, full.status, full.scope, full.skipped, install.authority, install.nodeVersions], ["fixture", "passed", "full", 0, "fixture", [NODE20, "v" + NODE22_VERSION]]);
  assert.deepEqual(names.map(name => fixtureRecords({ ...at, registered: names.filter(other => other !== name), evidence })[0].scope), names.map(() => "imports-only"));
  const failed = fixtureRecords({ ...at, registered: names, evidence, cause: "x".repeat(600) }).map(validateRecord);
  assert.deepEqual(failed.map(record => [record.status, record.cause.length]), [["failed", 512], ["failed", 512]]);
  for (const nodeVersions of [[NODE20], ["v" + NODE22_VERSION, NODE20], [NODE20.slice(1), "v" + NODE22_VERSION]]) assert.throws(() => validateRecord({ ...install, nodeVersions }), { code: "manifest_malformed" });

  const published = fixtureRecords({ ...at, registered: names, evidence });
  for (const record of published) await publishRunRecord(createEvidencePublisher(nodeEvidenceFs), directory, runId, record);
  assert.deepEqual(await readPublished(directory, runId), published);

  // A result file counts only with the evidence it names.
  mkdirSync(join(directory, "cases/one"), { recursive: true });
  writeFileSync(join(directory, "cases/one/log"), marked("kept"));
  writeFileSync(join(directory, "cases/one.json"), marked({ name: "one", evidence: [{ name: "log", sha256: digestOf(marked("kept")) }, { name: "gone", sha256: digestOf("") }] }));
  writeFileSync(join(directory, "cases/two.json"), "{");
  assert.deepEqual(readResults(directory).map(({ unread, unreadable }) => unread ?? unreadable), [["gone"], "two.json"]);
  writeFileSync(join(directory, "cases/one/log"), "changed");
  assert.deepEqual(readResults(directory)[0].unread, ["log", "gone"]);
  // Every kept file says fixture first. One that does not say so does not count, even with the digest its case names.
  assert.deepEqual([marked("a\nb"), marked({ b: 1 })].map(String), ['{"authority":"fixture"}\na\nb', '{"authority":"fixture","b":1}']);
  writeFileSync(join(directory, "cases/one/log"), "kept");
  writeFileSync(join(directory, "cases/one.json"), marked({ name: "one", evidence: [{ name: "log", sha256: digestOf("kept") }] }));
  assert.deepEqual(readResults(directory)[0].unread, ["log"]);
  writeFileSync(join(directory, "cases/one.json"), JSON.stringify({ name: "one", evidence: [] }));
  assert.deepEqual(readResults(directory)[0], { unreadable: "one.json" });

  const clean = count => ({ success: true, counts: { tests: count, failed: 0, passed: count, cancelled: 0, skipped: 0, todo: 0 } });
  const good = () => ({ cases: FULL_CASES, runId,
    files: Object.entries(FULL_CASES).map(([file, cases]) => ({ file, cases: Object.values(cases).map(title => ({ title, passed: true, skipped: false })), summary: clean(Object.keys(cases).length), final: clean(Object.keys(cases).length) })),
    results: Object.entries(FULL_CASES).flatMap(([file, cases]) => Object.keys(cases).map(name => ({ runId, name, file, outcome: "passed", teardown: "completed", evidence: [], unread: [] }))) });
  assert.deepEqual(settleRun(good()), { cause: null, registered: names });
  const [name] = names, file = Object.keys(FULL_CASES)[0], causeOf = change => { const run = good(); change(run, run.files[0], run.results[0]); return settleRun(run).cause; };
  for (const [change, cause] of [[run => run.files.shift(), "file_incomplete:" + file], [(_, ran) => { ran.final = null; }, "file_incomplete:" + file], [(_, ran) => { ran.summary = null; }, "file_incomplete:" + file],
    [(_, ran) => { ran.summary.counts.skipped = 1; }, "file_failed:" + file], [(_, ran) => { ran.final.counts.cancelled = 1; }, "file_failed:" + file], [(_, ran) => { ran.final.success = false; }, "file_failed:" + file],
    [(_, ran) => { ran.cases[0].passed = false; }, "case_failed:" + name], [(_, ran) => { ran.cases[0].skipped = true; }, "case_skipped:" + name],
    [(_, ran) => { ran.cases[0].title = "other"; }, "case_unknown:other"], [(_, ran) => { ran.cases[1] = ran.cases[0]; }, "case_unknown:" + FULL_CASES[file][name]],
    [run => { run.results.shift(); }, "case_result_invalid:" + name], [run => { run.results.push(run.results[0]); }, "case_result_invalid:" + name], [run => { run.results.push({ unreadable: "x" }); }, "case_result_unknown"],
    [(_, __, result) => { result.outcome = "failed"; }, "case_result_invalid:" + name], [(_, __, result) => { result.runId = "x"; }, "case_result_invalid:" + name],
    [(_, __, result) => { result.unread = ["1-history.jsonl"]; }, "case_result_invalid:" + name], [(_, __, result) => { result.teardown = "failed"; }, "teardown_failed"]]) assert.equal(causeOf(change), cause);
}));

caseTest("run-deadline", assertWholeRunDeadline, { timeout: 180_000 });

caseTest("frozen-graphs", () => inDirectory(async directory => {
  const git = async (...args) => (await runReleaseCommand("git", args, { cwd: root, env: { PATH: process.env.PATH, HOME: directory }, seconds: 30 })).stdout.trim();
  const { releaseSetDirectory, provenance } = await writeFrozenReleaseSet(directory);
  Object.assign(provenance.source, { commit: await git("rev-parse", "HEAD"), tree: await git("rev-parse", "HEAD^{tree}"), lockfileSha256: sha256Hex(readFileSync(join(root, "package-lock.json"))) });
  const candidate = await loadFrozenArtifacts({ releaseSetDirectory, provenance, sourceRoot: root }), receipts = join(directory, "receipts"), scratchParent = join(directory, "scratch");
  mkdirSync(scratchParent);
  await createCandidateLockConsume(candidate)(candidate.artifacts, directory, () => {}, { policy: candidate.policy, sourceRoot: root, outputDirectory: receipts });
  const frozenGraphs = await graphsOf(receipts, candidate.archives), consume = createCandidateLockConsume(candidate), options = { candidate, frozenGraphs, sourceRoot: root, scratchParent, authority: "fixture" };
  assert.equal(new Set(Object.values(frozenGraphs)).size, 2);
  const installed = await installCandidateConsumers(options, { consume }), graph = "consume:with-native", expected = (frozenGraphs[graph][0] === "0" ? "1" : "0") + frozenGraphs[graph].slice(1);
  try {
    assert.deepEqual(consume.calls, [{ outputDirectory: installed.receiptsDirectory, options: ["outputDirectory", "policy", "sourceRoot"] }]);
    assert.deepEqual(installed.graphs, frozenGraphs);
    const altered = { ...frozenGraphs, [graph]: expected }, mismatch = { code: "candidate_graph_mismatch", detail: { graph, expected, observed: frozenGraphs[graph] } };
    await assert.rejects(assertCandidateGraphs({ candidate, receiptsDirectory: installed.receiptsDirectory, frozenGraphs: altered }), mismatch);
    await assert.rejects(installCandidateConsumers({ ...options, frozenGraphs: altered }, { consume }), mismatch);
  } finally { await installed.dispose(); }
  assert.deepEqual(readdirSync(scratchParent), []);
}));
