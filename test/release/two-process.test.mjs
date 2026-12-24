// The installed buyer driver buys from an installed seller in another process. Both talk to one offline fixture node.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkDriverOutput } from "../../scripts/qualification-two-process.mjs";
import { caseTest } from "./two-process/records.mjs";
import { withHarness } from "./two-process/child-launchers.mjs";
import { EFFECT_KEYS, assertEffectCounts, assertWriteFees, everyEffectOnce } from "./two-process/effect-history.mjs";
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
  await withHarness({}, assertListingRead);
  await withHarness({}, async h => {
    await h.node.setCreatingFields(true);
    await assert.rejects(assertListingRead(h), /the node sends other storage fields than the recorded node/);
    // The reader then takes the named transaction from the storage answer, whose executed form is not what was signed.
    const answer = await h.readListing(), { reads } = await h.node.state();
    assert.deepEqual([answer.code, answer.causes.at(-1), reads.getTransactionHistory],
      ["listing_read_unavailable", "transaction lacks the exact writer authorization", undefined], JSON.stringify(answer));
  });
});

// The enrollment reader and both wallet sessions observe the chain's first blocks before they act. Block zero is the node's error answer.
caseTest("completed-purchase", () => withHarness({}, async h => {
  await h.startKit();
  const result = await h.runClient(), history = await h.history(), { reads, shapes } = await h.node.state();
  assert.equal(result.exitCode, 0, h.describe(result));
  assert.ok(reads.getParticipantEnrollmentProof > 0, "no enrollment read");
  assert.deepEqual(Object.keys(assertEffectCounts(history, h.parties, everyEffectOnce)), EFFECT_KEYS);
  assert.deepEqual(shapes.storage, [recorded.storage]);
  assert.deepEqual(shapes.transaction, [recorded.create], "a payment is read in the same shape as a CREATE");
  assert.deepEqual(recorded.payment, recorded.create);
  const fees = assertWriteFees(history, h.parties), checked = checkDriverOutput(result.stdout, { ceilingOs: h.feeCeilingOs });
  assert.equal(checked.outcome, "passed");
  assert.deepEqual(checked.paidWrites.map(({ hash, feeTotalOs }) => ({ hash, totalOs: feeTotalOs })), fees.buyer);
  assert.deepEqual([...h.jobs], [checked.jobId]);
}));
