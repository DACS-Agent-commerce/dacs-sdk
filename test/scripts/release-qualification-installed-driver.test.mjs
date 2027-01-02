import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, chownSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, after } from "node:test";
import { pathToFileURL } from "node:url";
import { HIGHEST_FEE_DEM, assertCheckedPurchase, assertCompletedPurchase, assertEnrollmentIdentity, assertFeeCeiling, checked, event, launchDriver,
  refusal, restartDriver, runComposeBuyerCase } from "./fixtures/qualification-driver-launch.mjs";
import { packages } from "../../scripts/release-checks.mjs";
import { installCandidateConsumers } from "../../scripts/qualification-candidate.mjs";
import { dependencyGraphIdentity } from "../../scripts/qualification-manifest.mjs";

const root = resolve(import.meta.dirname, "../.."), file = "qualification-client-driver.mjs";
const script = join(root, "scripts", file), text = path => readFileSync(path, "utf8");
const supported = Number(process.versions.node.split(".")[0]) >= 22;
const sqlite = supported && await import("./fixtures/qualification-installed-sqlite.mjs");
const { startInstalledPurchaseWorld } = supported && await sqlite.loadPurchaseWorld();
const caseTest = (title, run) => test(title, { skip: !supported, timeout: 240_000 }, run);
const noWrites = { agreements: 0, payments: 0, appliedPayments: 0, artifacts: [] };
const paid = q => q.method === "sendTransaction";
const approved = () => true;
const results = new WeakMap();
let installation, disposeInstallation;
after(() => disposeInstallation?.());

// Stage current npm archives offline. The fixture supplies the dependency tree from the locked workspace.
async function install() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "buyer-pack-")));
  disposeInstallation = () => rmSync(parent, { recursive: true, force: true });
  const artifacts = [], archives = [], lock = { lockfileVersion: 3, packages: { "": { name: "consumer" } } };
  for (const { name, directory } of packages) {
    const [packed] = JSON.parse(execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", parent],
      { cwd: join(root, directory), maxBuffer: 8 << 20, stdio: ["ignore", "pipe", "pipe"] }));
    const { version, integrity } = packed, tarball = join(parent, packed.filename);
    const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
    archives.push({ name, version, integrity, sha256, sbomSha256: sha256 });
    artifacts.push({ manifest: { name }, tarball });
    lock.packages["node_modules/" + name] = { version, integrity, resolved: "file:" + packed.filename };
  }
  const graph = dependencyGraphIdentity(lock, archives);
  const frozenGraphs = { "consume:without-native": graph, "consume:with-native": graph };
  const installed = await installCandidateConsumers({ candidate: { artifacts, archives }, sourceRoot: root,
    scratchParent: parent, authority: "fixture", frozenGraphs }, {
    async consume(staged, scratch, log, { outputDirectory }) {
      for (const phase of ["without-native", "with-native"]) {
        const receipt = join(outputDirectory, phase);
        mkdirSync(receipt, { recursive: true });
        writeFileSync(join(receipt, "package-lock.json"), JSON.stringify(lock));
      }
      const modules = join(scratch, "consumer-without-native/node_modules");
      for (const { manifest, tarball } of staged) {
        const directory = join(modules, manifest.name);
        mkdirSync(directory, { recursive: true });
        execFileSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", directory]);
      }
      for (const prefix of ["", "@kynesyslabs"]) {
        const source = join(root, "node_modules", prefix);
        for (const name of readdirSync(source)) {
          const target = join(modules, prefix, name);
          if (!name.startsWith(".") && !existsSync(target)) symlinkSync(join(source, name), target);
        }
      }
    },
  });

  return installed.consumers["without-native"];
}

async function consumerCopy(t, edits = []) {
  const consumer = mkdtempSync(join(await (installation ??= install()), "case-"));
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  const path = join(consumer, file);
  copyFileSync(script, path);
  for (const [from, to] of edits) {
    const before = text(path), changed = before.replace(from, to);
    assert.notEqual(changed, before, String(from));
    writeFileSync(path, changed);
  }
  return consumer;
}

async function setup(t, options = {}) {
  const { openScriptedApprovalChannel } = await import("../../packages/dacs-client/test/helpers/scripted-approval-channel.mjs");
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "buyer-world-")));
  const world = await startInstalledPurchaseWorld({ directory, feeForm: options.feeForm });
  t.after(world.close);
  assert.deepEqual(world.checkpoint(), noWrites);
  const { configPath, passphraseFile, input, node } = world, config = JSON.parse(text(configPath));
  const store = config.durableStoreDir, secret = join(store, "handoff-secret");
  const consumer = await consumerCopy(t, options.edits);
  const { channel, asked } = await openScriptedApprovalChannel({ answer: options.answer ?? approved });
  t.after(() => channel.close());
  const traceFile = join(directory, "trace");
  writeFileSync(traceFile, "", { mode: 0o600 });
  const trace = () => text(traceFile).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  node.leavesTestnet = options.held === true;
  const loader = { ...world.loader, traceFile: options.trace ? traceFile : undefined,
    control: options.control };
  const passphraseFd = openSync(passphraseFile, "r");
  t.after(() => closeSync(passphraseFd));
  const args = { configPath, passphraseFile: passphraseFd, input, consumer, loader, approvalChannel: channel };
  const run = async (changes = {}, first) => {
    const launch = { ...args, ...changes };
    const result = await (first ? restartDriver(first, launch) : launchDriver(launch));
    results.set(result, world);
    return result;
  };
  const direct = (caseName, changes) => runComposeBuyerCase({ configPath, passphraseFile, input, consumer, caseName, ...changes });
  const configure = changes => writeFileSync(configPath, typeof changes === "string" ? changes : JSON.stringify({ ...config, ...changes }));
  const query = async sql => sqlite.readPurchases(store, sql);
  const operation = async () => {
    const rows = await query("SELECT * FROM operations");
    assert.equal(rows.length, 1);
    const [row] = rows;
    return { ...row, terms: JSON.parse(row.terms), state: JSON.parse(row.state) };
  };
  return { ...world, directory, consumer, config, configure, store, secret, channel, asked, trace, run, direct, query, operation, node };
}

const completed = (result, total, options) => assertCompletedPurchase(result, results.get(result), total, options);
/** Runs a buyer that must fail. A wrong exit code names the changed setting and how the child ended. */
const failedRun = async (w, setting) => {
  const answer = await w.run(), rows = w.trace();
  assert.equal(answer.exitCode, 1, JSON.stringify({ setting, exitCode: answer.exitCode, lines: answer.lines, stderr: answer.stderr.slice(-1500),
    checkpoint: w.checkpoint(), calls: rows.map(row => row.name), refused: rows.filter(row => row.name === "refused"),
    signals: rows.filter(row => row.name === "signal"), exit: rows.find(row => row.name === "exit") ?? null }));
  return answer;
};

caseTest("the public verifier holds the DEM rail off the approved testnet, before any operation or signature", async t => {
  const w = await setup(t, { held: true });
  const answer = await w.run();
  refusal(answer, "listing_not_transactable");
  assert.deepEqual(w.asked(), []);
  assert.equal(w.node.railHeld, true);
  assert.deepEqual(w.checkpoint(), noWrites);
  assert.deepEqual(await w.query("SELECT id FROM operations"), []);
  assert.ok(w.node.listingReads > 0, answer.stderr);
});

caseTest("an installed buyer verifies delivery against the signed seller and applied writes", async t => {
  const w = await setup(t);
  const answer = await w.run(), transcript = await completed(answer);
  assert.deepEqual(w.trace(), []);
  const { id, status, state, terms } = await w.operation();
  assert.equal(id, answer.lines[0].operationId);
  assert.equal(status, "settled_verified");
  assert.equal(terms.protocol.nativeDelivery, "dacs-chatgpt-plugin/native-dem-delivery/v1");
  assert.equal(state.protocol.stage, "delivered");
  assert.equal(state.protocol.delivery.payloadHash, transcript.deliverable.payloadHash);
  assert.equal(state.protocol.stage, transcript.deliverable.status);
  assert.equal(terms.protocol.sellerAgent, w.input.sellerOrigin);
  assert.equal(state.protocol.listing.seller.publicEndpoint, w.input.sellerOrigin);
  assert.equal(w.asked().filter(paid).length, 2);
  assert.equal(w.asked().filter(q => q.method === "sign").length, 5);
  assert.ok(w.node.listingReads > 1);
  for (const kind of ["Deliverable", "SettlementEvidence"]) assert.ok(w.node.buyerReads.has(kind));
  for (const record of [terms, state]) {
    assert.ok(JSON.stringify(record).includes(w.config.chainRpcOrigin));
    assert.ok(JSON.stringify(record).includes("public-chain-read"));
  }
  for (const missing of ["agreement", "payment"]) {
    const edits = missing === "agreement" ? [["paidView(session.walletFactory(options), false)", "session.walletFactory(options)"]]
      : [["paidView(session.wallet, true)", "session.wallet"]];
    const copy = await setup(t, { edits });
    assert.equal((await copy.run()).exitCode, 1);
    assert.equal(copy.checkpoint().payments, 0);
    assert.equal(copy.checkpoint().agreements, Number(missing === "payment"));
  }
});

caseTest("a completed purchase reopens the same job without a second payment", async t => {
  const w = await setup(t);
  const first = await w.run();
  await completed(first);
  const before = w.checkpoint(), questions = w.asked();
  const second = await w.run({}, first);
  await completed(second);
  assert.deepEqual(second.lines, first.lines);
  assert.deepEqual(w.checkpoint(), before);
  assert.deepEqual(w.asked(), questions);
});

caseTest("a lost payment answer leaves one pending payment across restart", async t => {
  const w = await setup(t);
  w.node.losePaymentAnswer = true;
  const first = await w.run();
  refusal(first, "payment_unresolved");
  const before = w.checkpoint();
  assert.equal(before.appliedPayments, 1);
  const again = await w.run({}, first);
  refusal(again, "payment_unresolved");
  assert.equal(again.lines[0].operationId, first.lines[0].operationId);
  assert.deepEqual(w.checkpoint(), before);
  assert.notEqual((await w.operation()).status, "settled_verified");
});

caseTest("the purchase runner requires the verified Listing and all nine arguments", async t => {
  for (const name of ["accountId", "handoffTokenFor", "authorizePaidSend", "listing"]) {
    const w = await setup(t, { edits: [["return { purchase, feeChain", "delete purchase." + name + "; return { purchase, feeChain"]] });
    refusal(await w.run(), "driver_input_missing");
    assert.equal(w.checkpoint().payments, 0);
  }
  for (const edit of [["chain, listing, accountId:", "chain, listing: listing.listingId, accountId:"],
    ["authorizePaidSend: adapters.authorizeForCall", "authorizePaidSend: createPaidSendAuthorizer({ approval, stopped })"]]) {
    const w = await setup(t, { edits: [edit] });
    assert.equal((await w.run()).exitCode, 1);
    assert.equal(w.checkpoint().payments, 0);
  }
});

for (const fee of [HIGHEST_FEE_DEM, HIGHEST_FEE_DEM + 1]) caseTest("the fee ceiling covers the whole purchase at a fee of " + fee + " DEM per write", async t => {
  const w = await setup(t, { trace: true });
  await assertFeeCeiling(w, fee);
  if (fee > HIGHEST_FEE_DEM) {
    assert.deepEqual(w.checkpoint(), noWrites);
    assert.equal(w.asked().filter(paid).length, 0);
  }
});

caseTest("both paid writes pass at the highest fee with numeric fee evidence", async t => {
  await assertFeeCeiling(await setup(t, { trace: true, feeForm: "numbers" }), HIGHEST_FEE_DEM);
});

caseTest("a purchase does not start while the node asks for an additional fee", async t => {
  const w = await setup(t);
  // Without the additional fee this quote is within the ceiling.
  w.node.fees = { networkFee: 1, rpcFee: 1, additionalFee: 1 };
  refusal(await w.run(), "additional_fee_unsupported");
  assert.deepEqual(w.node.feeQuotes.purchase, w.node.fees);
  assert.deepEqual(w.checkpoint(), noWrites);
  assert.equal(w.asked().filter(paid).length, 0);
});

caseTest("the Agreement CREATE is approved and sent with the limit the purchase gave it", async t => {
  const w = await setup(t);
  await w.run();
  const [create] = w.asked().filter(paid);
  // The 18 DEM ceiling less the storage reserve of 3 DEM and the payment's fee of 3 DEM.
  assert.equal(create?.content.feeCeilingOs, "12000000000");
  assert.equal(w.checkpoint().agreements, 1);
  assert.equal((await (await setup(t)).direct("agreement:approve")).code, "sent");
});

caseTest("the payment is approved and sent with the limit the purchase gave it", async t => {
  const w = await setup(t);
  await completed(await w.run());
  const [, payment] = w.asked().filter(paid);
  // The 18 DEM ceiling less the signed CREATE's cost: a fee of 3 DEM and 1 DEM of storage.
  assert.equal(payment.content.feeCeilingOs, "14000000000");
  assert.equal((await (await setup(t)).direct("payment:approve")).code, "sent");
});

caseTest("a permit is sent with its own limit while another permit has a different one", async t => {
  for (const site of ["payment", "agreement"]) {
    for (const mode of ["two-views", "two-writes"]) {
      const result = await (await setup(t)).direct(site + ":" + mode);
      assert.equal(result.code, "sent", site + ":" + mode);
      assert.equal(result.questions, 2);
      assert.equal(result.signatures, 1);
      assert.equal(result.broadcasts, 1);
    }
  }
});

caseTest("a paid write without a usable limit is refused before the wallet is asked", async t => {
  for (const site of ["payment", "agreement"]) {
    const result = await (await setup(t)).direct(site + ":no-limit");
    assert.equal(result.code, "refused");
    for (const name of ["questions", "signatures", "confirms", "broadcasts"]) assert.equal(result[name], 0, name);
  }
});

caseTest("declining the paid write leaves both readers and the wallet unable to send", async t => {
  const w = await setup(t, { trace: true, answer: q => !paid(q) });
  assert.equal((await w.run()).exitCode, 1);
  assert.equal(w.asked().filter(paid).length, 1);
  assert.equal(w.checkpoint().agreements, 0);
  assert.equal(w.checkpoint().payments, 0);
  assert.equal(w.trace().filter(row => row.readOnly).length, 2);
});

caseTest("the child requires one bounded passphrase file and never prints its contents", async t => {
  const w = await setup(t);
  const bytes = readFileSync(w.passphraseFile);
  assert.equal(bytes.length, 1024);
  const missing = await w.direct("open", { passphraseFile: undefined });
  assert.equal(missing.code, "passphrase_fd_missing");
  assert.equal(missing.calls, 0);
  for (const invalid of [Buffer.concat([bytes, Buffer.of(65)]), Buffer.alloc(0), Buffer.of(255)]) {
    writeFileSync(w.passphraseFile, invalid);
    const answer = await w.direct("open");
    assert.equal(answer.code, "passphrase_invalid");
    assert.equal(answer.calls, 0);
    assert.deepEqual(readdirSync(w.store), []);
  }
  writeFileSync(w.passphraseFile, bytes);
  const result = await w.direct("open");
  assert.ok(result.opened);
  assert.ok(!JSON.stringify(result).includes(bytes.toString()));
  for (const name of readdirSync(w.store)) {
    const path = join(w.store, name);
    if (statSync(path).isFile()) assert.equal(readFileSync(path).includes(bytes), false);
  }
});

caseTest("a failed wallet open releases the database and journal for another launch", async t => {
  const w = await setup(t, { held: true });
  const original = readFileSync(w.passphraseFile);
  writeFileSync(w.passphraseFile, "incorrect");
  refusal(await w.run(), "keystore_unlock_failed");
  assert.ok(existsSync(w.secret));
  writeFileSync(w.passphraseFile, original);
  refusal(await w.run(), "listing_not_transactable");
});

const protocolOptions = ["hostInputs", "session", "owner", "journal", "directoryOrigin", "buyerMandateCapOs"];
const protocolKeys = ["authority", "sourceCapability", "nativePaymentEvidence", "demDeliveryContext", "directory",
  "receiptFeeCeilings", "buyerMandateCapOs", "close", "nativeSellerCommitment", "buyerAccess"];
const nested = ["walletAgreement", "nativeSellerCommitment", "nativeAgreementPayment", "nativePaymentEvidence",
  "sellerTransport", "demDeliveryContext", "nativeDemDelivery"];
caseTest("the factories share one verifier and use separate public and settlement readers", async t => {
  const w = await setup(t, { trace: true, control: "callbacks" });
  await completed(await w.run());
  const rows = w.trace();
  assert.deepEqual(event(w, "createBuyerProtocolInputs").keys, protocolOptions);
  assert.deepEqual(event(w, "protocolInputs").keys, protocolKeys);
  assert.deepEqual(rows.filter(row => row.readOnly).map(row => row.network), ["testnet", w.node.expected.network]);
  assert.ok(rows.every(row => row.same !== false), JSON.stringify(rows.filter(row => row.same === false)));
  const protocol = event(w, "createProtocolPurchases");
  assert.deepEqual(protocol.nested, nested);
  assert.deepEqual(protocol.service, { kind: "fixed-text" });
  assert.ok(protocol.keys.includes("listingVerifier"));
  assert.ok(protocol.keys.includes("buyerAccess"));
  assert.equal(event(w, "protocolReady").available, true);
  const { valid, publicReads, settlementReads } = event(w, "callbacks");
  assert.equal(valid, true);
  for (const method of ["getTransactionFees", "getAddressBalance", "getAddressNonce"]) {
    await t.test(method + " uses only the public reader", () => {
      assert.ok(publicReads.includes(method) && !settlementReads.includes(method));
    });
  }
  assert.ok(settlementReads.includes("networkIdentity"));
  assert.ok(!publicReads.includes("getTransaction"));
  const order = ["createListingVerifier", "createAuthenticatedReceiptReader", "createNativeDemDeliveryCapability",
    "createProtocolPurchases", "createPurchaseService", "driveCompletedPublicPurchase"];
  assert.deepEqual(rows.map(row => row.name).filter(name => order.includes(name)), order);
  const answers = rows.filter(row => row.name === "verify");
  assert.ok(answers.length > 1 && answers.every(row => row.transactable && row.refused.length === 0), JSON.stringify(answers));
  for (const key of protocolKeys) {
    const copy = await setup(t, { trace: true, control: "omit-" + key });
    refusal(await copy.run(), "driver_input_missing");
    assert.ok(!copy.trace().some(row => row.name === "createListingVerifier"));
  }
  for (const control of ["extra", "reordered", "wrongAuthority"]) {
    const copy = await setup(t, { trace: true, control });
    refusal(await copy.run(), "driver_input_missing");
    assert.equal(copy.checkpoint().agreements, 0);
  }
  for (const key of [...protocolOptions, "buyerAddress"]) {
    const original = protocolOptions.join(", ");
    const keys = key === "buyerAddress" ? [...protocolOptions, key] : protocolOptions.filter(name => name !== key);
    const copy = await setup(t, { trace: true, edits: [["createBuyerProtocolInputs({ " + original, "createBuyerProtocolInputs({ " + keys.join(", ")]] });
    await failedRun(copy, key);
    assert.deepEqual(event(copy, "createBuyerProtocolInputs").keys, keys);
  }
  for (const [from, to] of [
    ['value === "fixed-text"', 'value === "unsupported"'], ["listingVerifier: verifier,", ""],
    ["service, dacsProtocol", "dacsProtocol"], ["service, dacsProtocol", "service: {}, dacsProtocol"],
    ["listingVerifier: verifier", "listingVerifier: {}"], ["walletAgreement, nativeSellerCommitment:", "sellerEndpoint() {}, walletAgreement, nativeSellerCommitment:"],
    ["rpcUrl: walletAgreement.rpcUrl", 'rpcUrl: "https://other.invalid/"'], ["binding: session.binding, submit:", "binding: { ...session.binding }, submit:"],
    ["verifyReceipt: receipts.verifyReceipt", "verifyReceipt: undefined"],
    ["nativeDemDelivery }", "nativeDemDelivery: { ...nativeDemDelivery } }"],
  ]) {
    const copy = await setup(t, { trace: true, edits: [[from, to]] });
    await failedRun(copy, from);
    assert.equal(copy.checkpoint().agreements, 0);
  }
  for (const replacement of [" }", ", nativeDemDelivery: null }"]) {
    const copy = await setup(t, { trace: true, edits: [[", nativeDemDelivery }", replacement]] });
    const answer = await failedRun(copy, replacement);
    assert.equal(copy.checkpoint().payments, 1);
    assert.ok(!answer.lines.some(line => line.outcome));
  }
});

caseTest("a fresh purchase world records the first writes and disposes resources once", async t => {
  const w = await setup(t);
  assert.deepEqual(Object.keys(w).slice(0, 9), ["seller", "node", "input", "configPath", "passphraseFile", "loader", "checkpoint", "observe", "close"]);
  assert.deepEqual(readdirSync(w.store), []);
  for (const options of [{ directory: w.directory }, { directory: "." }, { directory: w.directory, feeForm: "other" },
    { directory: w.directory, extra: true }]) await assert.rejects(startInstalledPurchaseWorld(options), /fixture_setup_invalid/);
  assert.ok(!("jobId" in w));
  await assert.rejects(async () => w.observe());
  const first = await w.run();
  const { paymentTxHash } = await completed(first);
  const payment = w.node.applied.get(paymentTxHash);
  const dirty = await setup(t);
  dirty.node.applied.set(paymentTxHash, payment);
  await assert.rejects(dirty.run(), /fixture_not_fresh/);
  assert.deepEqual(dirty.node.routes, []);
  w.node.applied.set("second", payment);
  await assert.rejects(completed(first));
  w.node.applied.delete("second");
  w.node.applied.delete(paymentTxHash);
  await assert.rejects(completed(first));
  assert.ok(w.node.exchanges.length > 0 && w.node.exchanges.every(size => size <= 2 << 20));
  const closing = w.close();
  assert.equal(w.close(), closing);
  await closing;
  assert.ok(!existsSync(w.directory));

  const partial = realpathSync(mkdtempSync(join(tmpdir(), "buyer-partial-")));
  const createDirectory = mkdirSync;
  const create = t.mock.method(fs, "mkdirSync", (path, options) => {
    if (path === join(partial, "seller")) throw Error("seller_directory_failed");
    return createDirectory(path, options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(startInstalledPurchaseWorld({ directory: partial }), /seller_directory_failed/);
    assert.ok(!existsSync(partial));
  } finally {
    create.mock.restore();
    syncBuiltinESMExports();
  }

  const failed = realpathSync(mkdtempSync(join(tmpdir(), "buyer-listen-")));
  const start = Server.prototype.listen;
  const listen = t.mock.method(Server.prototype, "listen", function (...args) {
    if (args[0] === 0) throw Error("listen_failed");
    return start.apply(this, args);
  });
  const close = t.mock.method(Server.prototype, "closeAllConnections", () => { throw Error("close_failed"); });
  try {
    await assert.rejects(startInstalledPurchaseWorld({ directory: failed }), /close_failed/);
    assert.equal(listen.mock.callCount(), 2);
    assert.ok(listen.mock.calls.every(call => !call.this.listening));
    assert.equal(close.mock.callCount(), 1);
    assert.ok(!existsSync(failed));
  } finally {
    close.mock.restore();
    listen.mock.restore();
  }
});

caseTest("only the canonical RPC root reaches enrollment and the wallet owner", async t => {
  for (const held of [true, false]) {
    const w = await setup(t, { trace: true, held });
    const result = await w.run();
    if (held) refusal(result, "listing_not_transactable");
    else await completed(result);
    for (const name of ["openBuyerEnrollment", "createNodeTransportOwner"]) assert.equal(event(w, name).endpoint, w.config.chainRpcOrigin + "/");
    event(w, "wallet-opened");
  }
});

for (const factory of ["openBuyerEnrollment", "createNodeTransportOwner"]) caseTest(factory + " refuses a slashless RPC origin", async t => {
  const owner = factory === "createNodeTransportOwner";
  const edits = [[factory + "({ endpoint,", factory + "({ endpoint: chainRpcOrigin,"]];
  const bad = await setup(t, { trace: true, edits });
  refusal(await bad.run(), "transport_mismatch");
  assert.equal(event(bad, "openBuyerEnrollment").endpoint, bad.config.chainRpcOrigin + (owner ? "/" : ""));
  if (owner) assert.equal(event(bad, factory).endpoint, bad.config.chainRpcOrigin);
  else assert.ok(!bad.trace().some(row => row.name === "createNodeTransportOwner"));
  assert.equal(bad.trace().filter(row => row.name === "enrollment-closed").length, owner ? 1 : 0);
  assert.equal(bad.asked().filter(paid).length, 0);
  assert.ok(!bad.trace().some(row => row.name === "wallet-opened"));
  assert.deepEqual(bad.checkpoint(), noWrites);
});

async function stoppedAfterPayment(w) {
  const first = await w.run({ signalAfter: "delivery" });
  assert.equal(first.exitCode, 0, first.stderr);
  const operationId = (await w.operation()).id;
  assert.deepEqual(first.lines, [{ event: "operation", operationId }, { event: "stopped", operationId }]);
  assert.equal(w.checkpoint().appliedPayments, 1);
  return first;
}

caseTest("a paid buyer resumes the same seller session after a clean stop before delivery", async t => {
  const w = await setup(t, { trace: true });
  const first = await stoppedAfterPayment(w), questions = w.asked();
  const { job_id: jobId } = await w.operation();
  const session = w.seller.host.sessions.state(jobId);
  assert.ok(session);
  w.node.beforeResume = () => assert.deepEqual(w.seller.host.sessions.state(jobId), session);
  w.node.buyerClockAheadMs = 5_000;
  const second = await w.run({}, first);
  const transcript = await completed(second);
  assert.equal(transcript.jobId, jobId);
  assert.equal(first.lines[0].operationId, second.lines[0].operationId);
  assert.deepEqual(w.asked(), questions);
  assert.equal(w.node.beforeResume, undefined);
});

caseTest("a refused continuation cannot begin a new session or payment", async t => {
  const w = await setup(t);
  const first = await stoppedAfterPayment(w), questions = w.asked();
  w.node.refuseContinuation = true;
  const second = await w.run({}, first);
  assert.equal(second.exitCode, 1, second.stderr);
  assert.equal(second.lines.at(-1).code, "deliverable_unverified");
  assert.ok(w.node.refusedStatus >= 400, "the seller refused the authenticated continuation");
  assert.equal(first.lines[0].operationId, second.lines[0].operationId);
  assert.deepEqual(w.asked(), questions);
  assert.equal(w.checkpoint().payments, 1);
});

caseTest("fee totals include gas and three exact components with a guard for numeric units", async t => {
  const { transactionFeeTotalOs: total } = await import(pathToFileURL(join(await consumerCopy(t), file)));
  const hash = "a".repeat(64), parts = { network_fee: "1000000000", rpc_fee: "1000000000", additional_fee: "7" };
  const expectedTotalOs = 3000000007n;
  const answer = transaction_fee => ({ hash: hash.toUpperCase(), content: { transaction_fee } });
  assert.equal(total(answer(parts), hash), expectedTotalOs.toString());
  for (const name of Object.keys(parts)) {
    const numeric = answer({ ...parts, [name]: Number(parts[name]) });
    assert.equal(total(numeric, hash), null);
    assert.equal(total(numeric, hash, { expectedTotalOs }), expectedTotalOs.toString());
    assert.equal(total(numeric, hash, { expectedTotalOs: 3n }), null);
    for (const bad of [undefined, null, -0, -1, 0.1, NaN, Infinity, 2 ** 53, "01", "-1", "1.1", "1e2", true, {}])
      assert.equal(total(answer({ ...parts, [name]: bad }), hash, { expectedTotalOs }), null);
  }
  for (const bad of [null, {}, { hash }, answer({}), { ...answer(parts), hash: "b".repeat(64) }]) assert.equal(total(bad, hash), null);
});

caseTest("the driver reads closed inputs once and imports only installed public entries", async t => {
  const source = text(join(await consumerCopy(t), file));
  const paths = [...source.matchAll(/from "([^"]+)"/g)].map(match => match[1]).filter(name => !name.startsWith("node:"));
  assert.deepEqual(paths.sort(), ["@kynesyslabs/dacs", "@kynesyslabs/dacs/rig", "@kynesyslabs/dacs/wire", ...["", "/host/verified-enrollment-reader",
    "/node-wallet", "/wallet/devnet-delivery-transport", "/wallet/durable-journal", "/substrate/demos", "/dacs/sr2-receipts", "/host/buyer-protocol-inputs"]
    .map(path => "@kynesyslabs/dacs-client" + path)].sort());
  assert.doesNotMatch(source, /approvalPolicy|createPublicSellerClient|approval\(|sessionSignerFor|agreementContext|process\.env/);
  for (const [, name] of source.matchAll(/\binputs\.(\w+)/g)) assert.ok(protocolKeys.includes(name));
  for (const name of ["readPassphrase", "readClientConfig"]) {
    assert.equal(source.split(name + "(").length, 3);
    assert.ok(source.lastIndexOf(name + "(") > source.indexOf("function composeBuyer("));
    assert.ok(source.lastIndexOf(name + "(") < source.indexOf("function main("));
  }
  const keys = source.match(/CLIENT_CONFIG_KEYS = \[([^\]]+)\]/)[1];
  for (const key of ["buyerPassphraseFd", "listingId", "publicOrigin", "trustedNode"]) assert.ok(keys.includes(key));
});

caseTest("the restarted wallet reaches its purchase only with the original handoff secret", async t => {
  const w = await setup(t, { trace: true });
  const first = await w.run();
  await completed(first);
  const bytes = text(w.secret);
  await completed(await w.run({}, first));
  assert.equal(text(w.secret), bytes);
  assert.equal(w.trace().filter(row => row.name === "wallet-opened").length, 2);
  writeFileSync(w.secret, randomBytes(32).toString("hex"));
  refusal(await w.run({}, first), "handoff_secret_mismatch");
  assert.equal(w.trace().filter(row => row.name === "wallet-opened").length, 2);
  assert.equal(w.checkpoint().payments, 1);
});

caseTest("the store creates one private secret and refuses missing or damaged retained secrets", async t => {
  for (const retained of [false, true]) {
    const w = await setup(t, { held: !retained });
    if (retained) await completed(await w.run());
    else refusal(await w.run(), "listing_not_transactable");
    assert.equal(statSync(w.secret).mode & 0o777, 0o600);
    const secret = text(w.secret), before = w.node.calls.length;
    assert.match(secret, /^[a-f0-9]{64}$/);
    for (const value of [secret.slice(1), secret + "0", "z".repeat(64)]) {
      writeFileSync(w.secret, value);
      refusal(await w.run(), "handoff_secret_invalid");
    }
    writeFileSync(w.secret, secret);
    chmodSync(w.secret, 0o644);
    refusal(await w.run(), "handoff_secret_invalid");
    chmodSync(w.secret, 0o600);
    if (process.getuid() === 0) {
      chownSync(w.secret, 1, 1);
      refusal(await w.run(), "handoff_secret_invalid");
    }
    unlinkSync(w.secret);
    symlinkSync(w.configPath, w.secret);
    refusal(await w.run(), "handoff_secret_invalid");
    unlinkSync(w.secret);
    if (retained) {
      refusal(await w.run(), "handoff_secret_missing");
      assert.ok(!existsSync(w.secret));
    }
    assert.equal(w.node.calls.length, before);
    chmodSync(w.store, 0o777);
    refusal(await w.run(), "durable_store_invalid");
  }
});

caseTest("an interrupted secret write leaves a temporary file that restart ignores", async t => {
  const w = await setup(t);
  const partial = w.secret + ".unlinked.tmp";
  writeFileSync(partial, "unfinished", { mode: 0o600 });
  const launches = await Promise.all([w.direct("open"), w.direct("open")]);
  assert.ok(launches.some(row => row.opened));
  assert.match(text(w.secret), /^[a-f0-9]{64}$/);
  assert.equal(text(partial), "unfinished");
  assert.deepEqual(readdirSync(w.store).filter(name => name.endsWith(".tmp")), ["handoff-secret.unlinked.tmp"]);
});

caseTest("both wallet views require host approval before a single paid effect pass", async t => {
  for (const site of ["payment", "agreement"]) {
    for (const mode of ["approve", "decline", "no-pass", "wrong-order"]) {
      const w = await setup(t);
      const result = await w.direct(site + ":" + mode);
      const sends = Number(mode === "approve");
      assert.ok(result.opened, JSON.stringify(result));
      assert.equal(result.questions, Number(mode !== "wrong-order"));
      assert.equal(result.signatures, sends);
      assert.equal(result.confirms, sends);
      assert.equal(result.broadcasts, sends);
      assert.equal(result.code, { approve: "sent", decline: "paid_send_declined", "no-pass": "effect_pass_required",
        "wrong-order": "nonce_lane_order" }[mode]);
    }
  }
});

caseTest("a paid permit works once for the original request on its own wallet view", async t => {
  for (const mode of ["reuse", "changed", "cross", "reverse"]) {
    const w = await setup(t);
    const result = await w.direct("payment:" + mode);
    assert.equal(result.code, mode === "reuse" ? "paid_approval_used" : "paid_approval_mismatch");
    assert.equal(result.broadcasts, Number(mode === "reuse"));
    assert.equal(result.signatures, result.broadcasts);
  }
});

caseTest("the entry accepts both fee formats and rejects incomplete or inconsistent evidence", async t => {
  for (const feeForm of ["strings", "numbers"]) {
    const w = await setup(t, { feeForm });
    const answer = await w.run();
    await completed(answer);
    await assertCheckedPurchase(answer.lines);
  }
});

caseTest("the checker refuses the numeric fees reported above the ceiling after both writes", async t => {
  const w = await setup(t, { feeForm: "numbers" });
  w.node.readbackFees = { networkFee: 17, rpcFee: 1, additionalFee: 0 };
  const result = await w.run();
  assert.deepEqual(w.node.feeQuotes.readback, w.node.readbackFees);
  await completed(result, "19000000000");
  await assert.rejects(checked(result.lines), { code: "fee_total_over_ceiling" });
});

caseTest("the child accepts approval only from the host channel", async t => {
  const w = await setup(t, { trace: true });
  await completed(await w.run());
  assert.equal(w.asked().filter(paid).length, 2);
  assert.equal(w.node.routes.filter(row => row.origin === w.input.buyerPublicOrigin).length, 0);
  const missing = await setup(t);
  refusal(await missing.run({ approvalChannel: undefined }), "approval_step_invalid");
  assert.deepEqual(readdirSync(missing.store), []);
  const policy = await setup(t);
  policy.configure({ approvalPolicy: true });
  refusal(await policy.run(), "client_config_invalid");
  assert.deepEqual(policy.asked(), []);
});

caseTest("the completed purchase receives the signed seller origin as a string", async t => {
  const w = await setup(t, { trace: true });
  await completed(await w.run());
  const call = event(w, "driveCompletedPublicPurchase");
  assert.equal(call.same, true);
  assert.deepEqual(call.keys, ["sellerOrigin", "purchaseService", "protocolPurchases", "wallet", "chain", "listing", "accountId",
    "handoffTokenFor", "authorizePaidSend"]);
  for (const [replacement, code] of [["input.buyerPublicOrigin", "listing_unverified"], ["undefined", "driver_input_missing"]]) {
    const bad = await setup(t, { edits: [["sellerOrigin: input.sellerOrigin", "sellerOrigin: " + replacement]] });
    refusal(await bad.run(), code);
    assert.equal(bad.checkpoint().payments, 0);
  }
});

caseTest("the delegated seller route never calls the refusing endpoint resolver", async t => {
  const w = await setup(t, { trace: true });
  await completed(await w.run());
  assert.equal(event(w, "createSourceDemoSellerTransport").same, true);
  assert.ok(!w.trace().some(row => row.name === "resolver"));
  const endpoints = w.trace().filter(row => row.name === "delegated");
  assert.ok(endpoints.length > 1 && endpoints.every(row => row.same));
  const bad = await setup(t, { trace: true, edits: [["endpointProofFor: hostInputs.endpointProofFor,", ""]] });
  assert.equal((await bad.run()).exitCode, 1);
  assert.deepEqual(bad.checkpoint(), noWrites);
});

caseTest("a failed buyer keeps its exit code when a library sets it to 0 afterwards", async t => {
  const line = "const GAS_FEE_OS = 1_000_000_000n;";
  const late = line + '\nprocess.once("beforeExit", () => { process.exitCode = 0; });';
  const copy = await setup(t, { trace: true, control: "omit-authority", edits: [[line, late]] });
  refusal(await copy.run(), "driver_input_missing");
});

caseTest("one stop flag preserves the first operation id and stops cleanly before preparation", async t => {
  const w = await setup(t, { trace: true });
  await stoppedAfterPayment(w);
  const stops = w.trace().filter(row => row.stop);
  assert.equal(stops.length, 6);
  assert.ok(stops.every(row => row.stop === stops[0].stop && row.stopped === false));
  assert.equal(stops[0].name, "openChildApprovalStep");
  assert.equal(event(w, "signal").stopped, true);
  const early = await setup(t, { trace: true });
  const result = await early.run({ signalAfter: "prepare" });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(result.lines, [{ event: "stopped", operationId: null }]);
  assert.equal(event(early, "signal").stopped, true);
  for (const change of [false, true]) {
    const duplicate = await setup(t, { trace: true, control: change ? "different" : "repeat" });
    const answer = await duplicate.run();
    assert.equal(answer.lines.filter(line => line.event === "operation").length, 1);
    if (change) {
      refusal(answer, "operation_id_changed");
      assert.equal(duplicate.checkpoint().agreements, 0);
    } else await completed(answer);
  }
});

caseTest("an error before a stop keeps its failure code when the stop arrives during cleanup", async t => {
  const omitted = ["createBuyerProtocolInputs({ hostInputs, ", "createBuyerProtocolInputs({ "];
  // A signal listener does not keep the process alive, so a timer holds it until the signal arrives.
  const stop = 'await new Promise(done => { const held = setInterval(() => {}, 1000); ' +
    'process.once("SIGTERM", () => setImmediate(() => { clearInterval(held); done(); })); process.kill(process.pid, "SIGTERM"); }); ';
  const cleanup = "await close().catch(() => {});", inputs = "const inputs = await createBuyerProtocolInputs(";
  const failed = await setup(t, { edits: [omitted, [cleanup, stop + cleanup]] });
  refusal(await failed.run(), "host_inputs_invalid");
  assert.deepEqual(failed.checkpoint(), noWrites);
  const stopped = await setup(t, { edits: [omitted, [inputs, stop + inputs]] });
  const answer = await stopped.run();
  assert.equal(answer.exitCode, 0, answer.stderr);
  assert.deepEqual(answer.lines, [{ event: "stopped", operationId: null }]);
  assert.deepEqual(stopped.checkpoint(), noWrites);
});

caseTest("the seller session refuses a purchase whose approval is missing or belongs to another purchase", async t => {
  const reader = "return Object.freeze({ endpoint, approval:";
  for (const [edit, code] of [
    [["purchaseId: operation.id", 'purchaseId: "pur_anotherpurchase_"'], "approval_missing"],
    [["accountId: accounts.accountId,\n        purchaseId", 'accountId: "another",\n        purchaseId'], "approval_missing"],
    [[reader, "return Object.freeze({ endpoint, withoutApproval:"], "seller_agent_unavailable"],
  ]) {
    const w = await setup(t, { trace: true, edits: [edit] });
    refusal(await w.run(), code);
    assert.ok(w.trace().some(row => row.name === "delegated"), code);
    assert.deepEqual(w.checkpoint(), noWrites);
    assert.equal(w.asked().filter(paid).length, 0);
    assert.ok(!w.node.routes.some(route => route.origin === w.input.sellerOrigin && route.path === "/dacs/v1/sessions/commands"));
  }
});

caseTest("the protocol takes the delivery context unchanged and refuses a separate resolver", async t => {
  const w = await setup(t, { trace: true });
  await completed(await w.run());
  assert.equal(event(w, "createProtocolPurchases").context, true);
  const bad = await setup(t, { edits: [["demDeliveryContext: inputs.demDeliveryContext", "agreementContext: {}, demDeliveryContext: inputs.demDeliveryContext"]] });
  assert.equal((await bad.run()).exitCode, 1);
  assert.deepEqual(bad.checkpoint(), noWrites);
});

caseTest("invalid child input or config fails before opening the store", async t => {
  const w = await setup(t, { trace: true }), { input, config } = w;
  const { listing, sellerOrigin, buyerPublicOrigin } = input;
  for (const invalid of [[], { ...input, publicOrigin: sellerOrigin }, { ...input, listing: undefined }, { ...input, other: 1 },
    { ...input, pinnedIdentity: "A".repeat(64) }, { ...input, pinnedIdentity: "0".repeat(63) },
    ...[...["http://example.test", sellerOrigin + "/", sellerOrigin + "/path"].flatMap(origin =>
      [{ ...input, sellerOrigin: origin }, { ...input, buyerPublicOrigin: origin }])],
    ...[{ endpoint: buyerPublicOrigin }, { version: "1" }, { version: 0 }, { other: 1 }, { seller: undefined },
      { provenance: "x".repeat(16384) }].map(change => ({ ...input, listing: { ...listing, ...change } }))]) {
    refusal(await w.run({ input: invalid }), "driver_input_invalid", 2);
  }
  refusal(await w.run({ rawInput: "{" }), "driver_input_invalid", 2);
  for (const change of ["{", JSON.stringify(config).replace("{", '{"listingId":"other",'), " ".repeat(65537),
    { extra: 1 }, { buyerKeystorePath: "file" }, { durableStoreDir: "." }, { chainRpcOrigin: "http://rpc.invalid" },
    { directoryOrigin: "http://directory.invalid" }, { chainRpcOrigin: config.chainRpcOrigin + "/" }, { listingId: "another" },
    { buyerPassphraseFd: 3 }, { buyerPassphraseFd: "2" }, ...[undefined, "http://buyer.test", buyerPublicOrigin + "/"].map(publicOrigin => ({ publicOrigin })),
    ...[undefined, "", "0", "-1", "01", "1.1", "a", 1].map(buyerMandateCapOs => ({ buyerMandateCapOs }))]) {
    w.configure(change);
    refusal(await w.run(), "client_config_invalid");
  }
  // An ordinary purchase rejects paymentInclusionMarginMs as an unknown member, as in Phase 0.
  for (const paymentInclusionMarginMs of [180_000, 0, -1, 420_000, 180_000.5, "180000"]) {
    w.configure({ paymentInclusionMarginMs });
    refusal(await w.run(), "client_config_invalid");
  }
  assert.deepEqual(readdirSync(w.store), []);
  assert.ok(!w.trace().some(row => row.name === "openBuyerEnrollment"));
});

caseTest("the challenge uses the reviewed buyer origin and commands use the signed seller origin", async t => {
  const w = await setup(t, { trace: true });
  await completed(await w.run());
  const { sellerOrigin, buyerPublicOrigin } = w.input;
  assert.notEqual(sellerOrigin, buyerPublicOrigin);
  assert.equal(event(w, "createPurchaseChallenges").origin, buyerPublicOrigin);
  assert.equal(event(w, "prepared").origin, buyerPublicOrigin);
  const [{ message }] = await w.query("SELECT message FROM challenges");
  assert.ok(message.includes(buyerPublicOrigin) && !message.includes(sellerOrigin));
  assert.ok(w.node.routes.some(row => row.origin === sellerOrigin && row.method === "GET"));
  assert.ok(!w.node.routes.some(row => row.origin === buyerPublicOrigin));
  const bad = await setup(t, { trace: true });
  bad.configure({ publicOrigin: sellerOrigin });
  refusal(await bad.run(), "client_config_invalid");
  assert.deepEqual(readdirSync(bad.store), []);
  assert.ok(!bad.trace().some(row => row.name === "createBuyerHostInputs"));
});

caseTest("a changed fee stays unreadable until readback with no new sends", async t => {
  const w = await setup(t, { feeForm: "numbers" });
  w.node.changeFee = true;
  const first = await w.run();
  await completed(first, null);
  assert.equal((await checked(first.lines)).outcome, "paid-fee-unreadable");
  w.node.changeFee = false;
  const second = await w.run({}, first);
  await completed(second);
  assert.equal((await checked(second.lines)).outcome, "passed");
  w.node.changeFee = true;
  const third = await w.run({}, second);
  await completed(third, null);
  assert.deepEqual(first.lines, third.lines);
  assert.equal(w.asked().filter(paid).length, 2);
});

caseTest("a missing or invalid trusted node pin fails before storage or enrollment", async t => {
  const w = await setup(t);
  const pin = w.config.trustedNode, initialCalls = w.node.calls.length;
  for (const trustedNode of [undefined, "", [], { ...pin, key: true }, { ...pin, chainIdentity: "f".repeat(64) },
    ...["b".repeat(42), "B".repeat(43), "A".repeat(43)].map(publicKey => ({ ...pin, publicKey }))]) {
    w.configure({ trustedNode });
    refusal(await w.run(), "client_config_invalid");
    assert.deepEqual(readdirSync(w.store), []);
    assert.equal(w.node.calls.length, initialCalls);
    assert.deepEqual(w.node.routes, []);
  }
});

caseTest("the loader returns the original frozen enrollment", assertEnrollmentIdentity);

caseTest("enrollment precedes host inputs and the wallet uses the same authority", async t => {
  const w = await setup(t, { trace: true });
  await completed(await w.run());
  const names = ["openBuyerEnrollment", "createBuyerHostInputs", "createNodeTransportOwner", "openKeystoreWalletSession",
    "wallet-opened", "createBuyerProtocolInputs", "enrollment-closed"];
  assert.deepEqual(w.trace().map(row => row.name).filter(name => names.includes(name)), names);
  assert.equal(event(w, "createBuyerHostInputs").same, true);
  const bad = await setup(t, { trace: true, control: "wrongAuthority" });
  refusal(await bad.run(), "driver_input_missing");
  assert.ok(!bad.trace().some(row => row.name === "openKeystoreWalletSession"));
});

caseTest("a second passphrase read fails before the wallet opens", async t => {
  const w = await setup(t, { edits: [["buyer = await composeBuyer({", "readPassphrase(); buyer = await composeBuyer({"]] });
  refusal(await w.run(), "passphrase_fd_missing");
  assert.deepEqual(readdirSync(w.store), []);
  const direct = await setup(t);
  assert.ok((await direct.direct("open")).opened);
});

caseTest("a stop after the Agreement write cannot publish another Agreement on restart", async t => {
  const w = await setup(t, { trace: true });
  const first = await w.run({ signalAfter: "agreement" });
  assert.equal(first.lines.at(-1)?.event, "stopped");
  assert.equal(w.checkpoint().agreements, 1);
  assert.equal(w.checkpoint().payments, 0);
  const agreements = transactions => transactions.filter(tx => tx.content.data?.[1]?.metadata?.artifactKind === "Agreement").map(tx => tx.hash);
  const [agreementHash] = agreements([...w.node.applied.values()]), sent = w.node.broadcasts.length, asked = w.asked().length;
  assert.deepEqual(agreements(w.node.broadcasts), [agreementHash]);
  const { state } = await w.operation();
  // The restart reads the Agreement back and goes on with the same purchase. It asks only for the approval and the payment.
  const next = await w.run({}, first);
  const { agreementCreateTxHash } = await completed(next);
  assert.equal(next.lines[0].operationId, first.lines[0].operationId);
  assert.equal(agreementCreateTxHash, agreementHash);
  assert.deepEqual((await w.operation()).state.protocol.agreement.artifact, state.protocol.agreement.artifact);
  assert.deepEqual(agreements(w.node.broadcasts), [agreementHash], "no Agreement is sent again");
  assert.ok(w.node.broadcasts.length > sent);
  assert.deepEqual(w.asked().slice(asked).map(q => q.method === "sign" ? /purpose: ([a-z-]+)/.exec(q.message)?.[1] : q.content?.action),
    ["approve-purchase", "native DEM transfer"], "no Agreement is signed again");
});

caseTest("a closed approval channel before payment never permits a transfer", async t => {
  let count = 0;
  const w = await setup(t, { answer: request => {
    if (paid(request) && ++count === 2) { void w.channel.close(); return false; }
    return true;
  } });
  assert.equal((await w.run()).exitCode, 1);
  assert.equal(w.checkpoint().agreements, 1);
  assert.equal(w.checkpoint().payments, 0);
});

caseTest("a host stop during the payment report preserves the suspension and never pays again", async t => {
  const w = await setup(t, { trace: true });
  const first = await w.run({ signalAfter: "report" });
  assert.equal(first.lines.at(-1).event, "stopped");
  const { state, id } = await w.operation();
  assert.equal(state.protocol.sellerSuspension.cause, "writes_stopped");
  const next = await w.run({}, first);
  refusal(next, "deliverable_unverified");
  assert.equal(next.lines[0].operationId, id);
  assert.deepEqual((await w.operation()).state.protocol.sellerSuspension, state.protocol.sellerSuspension);
  assert.equal(w.checkpoint().payments, 1);
});

caseTest("after a restart before payment, a payment check refuses changed terms and expired or malformed saved times before signing and signs when in time", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  // The last read before the wallet is called refuses changed terms and every end of the approval, those of the approval's snapshot included:
  // the changed or ended approval when it checks the commitment again, the ends in the snapshot after its reads, just before the wallet.
  // The end of the seller session's own key holds no payment back: that payment is reported late.
  for (const [label, mode, expectedCode, atRecheck] of [
    ["in-time control after restart", "control", null],
    ["saved payment time changed in the approved terms after restart", "terms-changed", "approval_scope_changed", true],
    ["approval over on the buyer's clock after restart", "clock", "session_key_expired", true],
    ["saved seller session ended after restart", "session-ended", "session_key_expired", true],
    ["malformed saved time after restart", "malformed", "session_key_expired", true],
    ["approved payment time elapsed after restart", "snapshot-expired", "payment_window_elapsed"],
    ["approved session elapsed after restart", "snapshot-session-ended", "payment_window_elapsed"],
    ["saved session key ended after restart", "key-ended", null],
    ["malformed approved time after restart", "snapshot-malformed", "approval_unreadable"],
  ]) {
    await t.test(label, async t => {
      let phase = "first";
      let w;
      w = await setup(t, { answer: request => {
        if (phase === "first" && request.method === "sign" && String(request.message ?? "").includes("purpose: approve-purchase")) {
          return false;
        }
        if (phase === "second" && paid(request) && request.content?.action === "native DEM transfer" && mode !== "control") {
          const db = new DatabaseSync(join(w.store, "purchases.sqlite"));
          try {
            const row = db.prepare("SELECT id, terms, state, expires_at FROM operations WHERE kind = 'purchase'").get();
            const terms = JSON.parse(row.terms), state = JSON.parse(row.state);
            let expiresAt = row.expires_at;
            if (mode === "clock") {
              // Nothing saved changes. The payment is approved in time, and the buyer's own clock passes the end that its approved terms
              // name while the last read before the wallet is under way.
              assert.equal(terms.approvalExpiresAt, expiresAt);
              w.node.buyerClockPassesMs = Date.parse(expiresAt) + 1000;
              return true;
            }
            if (mode === "terms-changed") {
              expiresAt = new Date(Date.now() - 1000).toISOString();
              terms.approvalExpiresAt = expiresAt;
            } else if (mode === "session-ended") {
              state.protocol.sessionBegin.scope.expiresAt = Date.now() - 1000;
            } else if (mode === "key-ended") {
              state.protocol.sessionCommandCapability.expiresAt = Date.now() - 1000;
            } else if (mode.startsWith("snapshot-")) {
              const [name, value] = { "snapshot-expired": ["currentDeadline", Date.now() - 1000], "snapshot-session-ended": ["expiresAt", Date.now() - 1000],
                "snapshot-malformed": ["currentDeadline", "not-a-date"] }[mode];
              state.protocol.sessionBegin.approvalSnapshot[name] = value;
            } else if (mode === "malformed") {
              expiresAt = "not-a-date";
            }
            db.prepare("UPDATE operations SET terms = ?, state = ?, expires_at = ? WHERE id = ?")
              .run(JSON.stringify(terms), JSON.stringify(state), expiresAt, row.id);
          } finally { db.close(); }
        }
        return true;
      } });
      const first = await w.run();
      assert.equal(first.exitCode, 1);
      assert.equal(w.checkpoint().agreements, 1);
      assert.equal(w.checkpoint().payments, 0);
      assert.equal((await w.operation()).status, "awaiting_approval");
      const approvals = w.seller.events.calls.filter(name => ["issueApprovalChallenge", "approve"].includes(name));
      assert.deepEqual(approvals, ["issueApprovalChallenge"], "the first run's challenge was declined");
      phase = "second";
      const second = await w.run({}, first);
      if (expectedCode === null) {
        await completed(second, undefined, { declinedApprovals: 1 });
        assert.equal(w.checkpoint().payments, 1);
      } else {
        refusal(second, expectedCode);
        assert.equal(w.checkpoint().payments, 0);
        assert.equal(w.checkpoint().appliedPayments, 0);
        const op = await w.operation();
        assert.equal(op.status, "payment_handoff");
        const events = await w.query("SELECT type, data FROM operation_events WHERE operation_id = '" + op.id + "' ORDER BY seq");
        const refused = events.filter(row => row.type === "commitment_recheck_refused").map(row => JSON.parse(row.data));
        assert.deepEqual(refused, atRecheck ? [{ stage: "wallet-native-lane-read", reason: expectedCode }] : []);
        assert.ok(!events.some(row => ["protocol_native_wallet_guard_issued", "wallet_error"].includes(row.type)), JSON.stringify(events));
      }
    });
  }
});
