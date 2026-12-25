// Kills the seller or the buyer at one point of a purchase and starts it again on its own files. Every check reads what the node executed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from "@kynesyslabs/dacs/wire";
import { checkDriverOutput } from "../../scripts/qualification-two-process.mjs";
import { withHarness } from "./two-process/child-launchers.mjs";
import { assertEffectCounts, assertRestartOpened, beforePayment, everyEffectOnce, hashesOf } from "./two-process/effect-history.mjs";
import { deliveryOf } from "./two-process/fixture-loader.mjs";
import { caseTest, retainEvidence } from "./two-process/records.mjs";

/** The buyer's operator is asked for four signatures, the Agreement's write, the approval and the payment. No restart repeats one. */
const REQUESTS = ["sign", "sign", "sign", "sign", "sendTransaction", "sign", "sendTransaction"], BEFORE_PAYMENT = 5;
const HOLDS = ["CompositeVerificationRecord", "CompositeVerificationRecord", "FinalityCommitmentRecord"];

/**
 * Compares the executed effects, the buyer's requests to its operator and the seller's three holds over every launch so far. The node
 * counts every send, also one it refuses for a used nonce, so each executed write was sent exactly once.
 */
async function assertPurchase(h, counts, requests = REQUESTS.length) {
  const history = await h.history(), { transmissions } = await h.node.state(), asked = h.asked(), holds = h.sellerAsked();
  assertEffectCounts(history, h.parties, counts);
  assert.equal(transmissions, history.length, "a write was sent more than once");
  assert.deepEqual(asked.map(({ method }) => method), REQUESTS.slice(0, requests));
  assert.equal(new Set(asked.map(({ message, content }) => JSON.stringify(message ?? content))).size, requests);
  assert.deepEqual(holds.map(({ artifactKind, decision }) => [artifactKind, decision]), HOLDS.map(kind => [kind, "approve"]));
  assert.equal(new Set(holds.map(({ attemptId }) => attemptId)).size, HOLDS.length);
  return history;
}

/**
 * Compares the transactions each launch signed itself, in the order of the launches. The seller signs three writes before the payment
 * and two after it, the buyer its Agreement and its payment. A process started again signs only what was not signed before it.
 */
const assertSigned = (h, ...expected) => assert.deepEqual(h.signed(), expected);

/** Waits until the node has executed the write of `key` and keeps its acknowledgement back. */
const executed = (h, key, child) => Promise.race([h.node.held(key), child.finished.then(result => { throw Error("child_ended_before:" + key + " " + h.describe(result)); })]);
/** Lets the write of `key` pass, so that the wait for the next stop point starts there. */
async function passed(h, key, child) {
  await executed(h, key, child);
  await h.node.release(key);
}
const operationOf = ({ stdout }) => JSON.parse(stdout.split("\n")[0]).operationId;

/** The results belong to launches of one purchase. The last one verified the delivery. */
function assertCompleted(h, results) {
  const last = results.at(-1);
  assert.equal(last.exitCode, 0, h.describe(last));
  assert.equal(checkDriverOutput(last.stdout, { ceilingOs: h.feeCeilingOs }).outcome, "passed");
  assertSamePurchase(results);
}
function assertSamePurchase(results) {
  assert.ok(operationOf(results[0]));
  assert.equal(new Set(results.map(operationOf)).size, 1, "a restart began another purchase");
  for (const result of results.slice(1)) assertRestartOpened(result);
}

function onJournal(h, readOnly, work) {
  const db = new DatabaseSync(join(h.buyerStore, "wallet.journal"), { readOnly });
  try { return work(db); } finally { db.close(); }
}
/** The buyer's own records of its payment, in the order they were written. */
const paymentRecords = h => onJournal(h, true, db => db.prepare("SELECT value FROM records ORDER BY seq").all().map(row => JSON.parse(row.value)).filter(value => value.kind === "native" && value.state));

/** A stopped buyer's locks name another boot, which leaves their holder unproven. The buyer then does no work and keeps the locks as they are. */
async function assertUnprovenHolderKept(h) {
  const read = () => onJournal(h, true, db => db.prepare("SELECT * FROM locks").all().map(row => ({ ...row })));
  const name = instance => onJournal(h, false, db => db.prepare("UPDATE locks SET instance = ?").run(instance));
  const locks = read(), own = locks[0]?.instance, other = own?.replace(/[0-9a-f-]{36}(?=\.\d+$)/, randomUUID()), named = instance => locks.map(row => ({ ...row, instance }));
  assert.ok(own && other !== own);
  assert.deepEqual(locks, named(own));
  name(other);
  const { exitCode } = await h.runClient();
  assert.deepEqual([exitCode, h.control.refusals, read()], [1, [{ by: "journal", causes: ["journal-busy"] }], named(other)]);
  name(own);
}

/** Starts the seller, which must refuse without a signature or a write. */
async function refusedStart(h) {
  const before = (await h.node.state()).transmissions, child = await h.startKit({ listen: false });
  const result = await Promise.race([child.finished, child.listening.then(() => { throw Error("kit_started"); })]), line = /^kit-refused (.+)$/m.exec(result.stderr);
  assert.ok(result.exitCode === 1 && line, h.describe(result));
  assert.deepEqual([child.signer().signatures, (await h.node.state()).transmissions], [0, before]);
  return JSON.parse(line[1]);
}

caseTest("commitment-cut", () => withHarness({}, async h => {
  await h.node.hold("commitment");
  const first = await h.startKit(), client = h.startClient();
  await executed(h, "commitment", client);
  await first.kill();
  await h.node.release("commitment");
  assert.notEqual((await client.finished).exitCode, 0);
  const sent = hashesOf(await h.history(), h.parties, "commitment");
  // Another boot in the lock leaves the last holder unproven.
  const lock = join(h.dataDirectory, "seller-state.lock"), own = readFileSync(lock, "utf8"), other = own.replace(/"boot":"[^"]+"/, '"boot":"' + randomUUID() + '"');
  assert.notEqual(other, own);
  writeFileSync(lock, other);
  const { code, message } = await refusedStart(h);
  assert.deepEqual([code, /cannot be proven gone/.test(message), readFileSync(lock, "utf8")], ["seller_state_locked", true, other]);
  writeFileSync(lock, own);
  const second = await h.startKit(), request = client.lastRequest(), again = await h.deliverAgain(request), answer = Buffer.from(again.body).toString();
  retainEvidence("repeated-request.json", { status: again.status, answer });
  assert.deepEqual([request.path, JSON.parse(request.body).body.route], [DACS_SELLER_SESSION_PATHS.commands, DACS_SELLER_HTTP_PATHS.commitments]);
  // The seller took this request before it stopped. It leaves the outcome open and says so without a signature.
  assert.deepEqual([again.status, JSON.parse(answer).error, again.headers[DACS_SELLER_HTTP_HEADER]], [503, "operation_uncertain", undefined], answer);
  assert.deepEqual(hashesOf(await assertPurchase(h, beforePayment, BEFORE_PAYMENT), h.parties, "commitment"), sent);
  const stopped = await second.stop();
  assert.equal(stopped.exitCode, 0, h.describe(stopped));
  assertRestartOpened(stopped);
  const journal = readdirSync(h.dataDirectory).filter(name => name.startsWith("node2-transport.sqlite")), kept = join(h.directory, "kept");
  assert.ok(journal.length);
  mkdirSync(kept);
  for (const name of journal) renameSync(join(h.dataDirectory, name), join(kept, name));
  assert.equal((await refusedStart(h)).code, "seller_capability_unavailable");
  await assertPurchase(h, beforePayment, BEFORE_PAYMENT);
  assertSigned(h, ["kit", 3], ["client", 1], ["kit", 0], ["kit", 0], ["kit", 0]);
}));

caseTest("agreement-answer-cuts", () => withHarness({}, async h => {
  await h.node.hold("agreement");
  const kit = await h.startKit(), first = h.startClient();
  await executed(h, "agreement", first);
  const results = [await first.kill()];
  await h.node.release("agreement");
  await assertUnprovenHolderKept(h);
  assert.equal(h.asked().length, BEFORE_PAYMENT);
  await h.node.hold("payment");
  const second = h.startClient({ holdDelivery: true });
  await passed(h, "payment", second);
  const answer = await second.reach("seller-response"), history = await assertPurchase(h, everyEffectOnce);
  results.push(await second.kill(), await h.runClient());
  assertCompleted(h, results);
  assert.deepEqual(await assertPurchase(h, everyEffectOnce), history);
  assert.deepEqual(h.control.deliveries, [answer, answer]);
  assert.equal((await kit.stop()).exitCode, 0);
  assertSigned(h, ["kit", 5], ["client", 1], ["client", 0], ["client", 1], ["client", 0]);
}));

caseTest("payment-delivery-cuts", () => withHarness({}, async h => {
  await h.node.hold("payment");
  const firstKit = await h.startKit({ holdDelivery: true }), first = h.startClient();
  await executed(h, "payment", first);
  const results = [await first.kill()], paid = hashesOf(await h.history(), h.parties, "payment");
  await h.node.release("payment");
  const second = h.startClient(), answer = await firstKit.reach("seller-answer");
  await firstKit.kill();
  results.push(await second.finished);
  assert.notEqual(results[1].exitCode, 0);
  assert.deepEqual(h.control.deliveries, []);
  const secondKit = await h.startKit(), again = await h.deliverAgain(second.lastRequest());
  assert.deepEqual([again.status, deliveryOf(again.body)], [200, answer]);
  results.push(await h.runClient());
  assertCompleted(h, results);
  assert.deepEqual(hashesOf(await assertPurchase(h, everyEffectOnce), h.parties, "payment"), paid);
  assert.deepEqual(h.control.deliveries, [answer]);
  assertRestartOpened(await secondKit.stop());
  assertSigned(h, ["kit", 5], ["client", 2], ["client", 0], ["kit", 0], ["client", 0]);
}));

caseTest("dispatch-cut", () => withHarness({}, async h => {
  await h.node.hold("commitment");
  await h.startKit();
  const first = h.startClient({ pauseAt: "dispatch-started" });
  await passed(h, "commitment", first);
  await first.reach("dispatch-started");
  const results = [await first.kill()];
  for (let restart = 0; restart < 2; restart++) {
    const result = await h.runClient();
    assert.deepEqual([result.exitCode, result.stderr.trim()], [1, "payment_recovery_uncertain"]);
    results.push(result);
    await assertPurchase(h, beforePayment);
  }
  assertSamePurchase(results);
  assertSigned(h, ["kit", 3], ["client", 2], ["client", 0], ["client", 0]);
}));

caseTest("unknown-payment", () => withHarness({}, async h => {
  await h.node.hold("payment");
  await h.startKit();
  const first = h.startClient();
  await executed(h, "payment", first);
  const results = [await first.kill()], paid = hashesOf(await h.history(), h.parties, "payment");
  await h.node.setReadback("payment", "inconclusive");
  await h.node.release("payment");
  for (let restart = 0; restart < 2; restart++) {
    const result = await h.runClient();
    assert.deepEqual([result.exitCode, result.stderr.trim()], [1, "payment_unresolved"]);
    results.push(result);
    assert.deepEqual(hashesOf(await assertPurchase(h, { ...beforePayment, payment: 1 }), h.parties, "payment"), paid);
  }
  assertSamePurchase(results);
  assertSigned(h, ["kit", 3], ["client", 2], ["client", 0], ["client", 0]);
}));

caseTest("chain-flip", async () => {
  await withHarness({}, async h => {
    const kit = await h.startKit();
    await h.node.setFlipped(true);
    const client = h.startClient(), result = await client.finished, { by, causes = [] } = h.control.refusals[0] ?? {};
    assert.deepEqual([result.exitCode, result.stderr.trim(), by, causes[0], causes.includes("identity_mismatch")], [1, "unavailable", "binding", "unavailable", true]);
    assert.deepEqual([client.signer().loads, client.signer().signatures, kit.signer().signatures], [0, 0, 0]);
    assert.deepEqual([(await h.node.state()).transmissions, h.asked()], [0, []]);
  });
  // The seller has confirmed its Listing when the answer changes, so its own binding is what refuses. No buyer is started.
  await withHarness({}, async h => {
    const kit = await h.startKit({ listen: false, pauseAt: "composed" });
    await kit.reach("composed");
    const before = kit.signer();
    assert.equal(before.signatures, 0);
    await h.node.setFlipped(true);
    h.control.release("composed");
    const result = await kit.finished, { code, causes } = JSON.parse(/^kit-refused (.+)$/m.exec(result.stderr)?.[1] ?? "{}");
    assert.deepEqual([result.exitCode, code, causes?.includes("identity_mismatch")], [1, "unavailable", true], h.describe(result));
    assert.deepEqual([kit.signer(), (await h.node.state()).transmissions], [before, 0], "the seller opened its wallet or wrote");
  });
});

/** Runs a buyer up to its signed payment. Its connection changes there, in the given way. */
async function changedAtSignature(h, connectionChange) {
  await h.node.hold("commitment");
  await h.startKit();
  const client = h.startClient({ pauseAt: "signed", connectionChange });
  await passed(h, "commitment", client);
  const inUse = await client.reach("signed"), { transactions } = client.signer();
  assert.equal(transactions, 2, "the Agreement and the payment");
  assert.deepEqual(paymentRecords(h).map(record => record.state), ["signed"]);
  await assertPurchase(h, beforePayment);
  h.control.release("signed");
  return { client, inUse, transactions };
}

caseTest("connection-change-held", () => withHarness({}, async h => {
  const { client, inUse, transactions } = await changedAtSignature(h, "bypass"), result = await client.finished;
  assert.equal(inUse, "changed");
  assert.notEqual(result.exitCode, 0);
  assert.deepEqual(paymentRecords(h).map(({ state, cause }) => [state, cause?.code]), [["signed", undefined], ["signed-held", "tp1_local_binding_changed"]]);
  assert.equal(client.signer().transactions, transactions);
  await assertPurchase(h, beforePayment);
  assertSigned(h, ["kit", 3], ["client", 2]);
}));

caseTest("connection-change-fenced", () => withHarness({}, async h => {
  const { client, inUse, transactions } = await changedAtSignature(h, "fenced");
  assert.equal(inUse, "bound");
  await client.reach("connection-changed");
  const paid = hashesOf(await h.history(), h.parties, "payment");
  assert.equal(paid.length, 1);
  h.control.release("connection-changed");
  const results = [await client.finished];
  assert.equal(client.signer().transactions, transactions);
  results.push(await h.runClient());
  assertCompleted(h, results);
  assert.deepEqual(hashesOf(await assertPurchase(h, everyEffectOnce), h.parties, "payment"), paid);
  assertSigned(h, ["kit", 5], ["client", 2], ["client", 0]);
}));
