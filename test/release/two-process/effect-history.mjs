// Reads the fixture node's own write history. Every check compares each effect on its own; a total could hide a repeated write
// behind a missing one.
import assert from "node:assert/strict";
import { WRITE_FEE_CEILING_OS } from "../../../packages/dacs-seller/src/dacs/effect-boundary.mjs";

/** The effects of one purchase, in the order a completed purchase writes them. */
export const EFFECT_KEYS = Object.freeze(["sellerVet", "buyerVet", "agreement", "commitment", "payment", "settlementEvidence", "deliverable"]);
const counts = value => Object.fromEntries(EFFECT_KEYS.map(key => [key, value(key)]));
export const everyEffectOnce = Object.freeze(counts(() => 1));
export const noEffects = Object.freeze(counts(() => 0));
/** The counts before the buyer pays. */
export const beforePayment = Object.freeze({ ...everyEffectOnce, payment: 0, settlementEvidence: 0, deliverable: 0 });

const SDK_GAS_OS = 1_000_000_000n, STORAGE_FEE_OS = 1_000_000_000n, STORAGE_UNIT_BYTES = 10_240;
const RESTART_REFUSALS = ["seller_state_locked", "journal-busy", "journal-lease-unavailable", "journal-lock-live", "journal-fenced"];
const fail = (code, detail) => { throw Object.assign(new Error(code + ": " + JSON.stringify(detail)), { code, detail }); };
const claimOf = address => "did:demos:agent:" + address.slice(2);

/** Names the effect of one executed transaction. Throws for a write that no purchase makes. */
export function effectOf({ hash, content }, { buyer, seller }) {
  const { from, to, type } = content, operation = content.data?.[1], kind = operation?.metadata?.artifactKind;
  if (type === "native" && from === buyer && to === seller) return { key: "payment", jobId: null };
  const keys = { Agreement: "agreement", FinalityCommitmentRecord: "commitment", SettlementEvidence: "settlementEvidence", Deliverable: "deliverable" };
  let key = keys[kind];
  if (kind === "CompositeVerificationRecord") key = { [claimOf(seller)]: "sellerVet", [claimOf(buyer)]: "buyerVet" }[operation.data?.evaluatedParty];
  if (type !== "storageProgram" || !key || from !== (key === "agreement" ? buyer : seller)) fail("history_unclassified", { hash, type, kind });
  return { key, jobId: operation.data.jobId };
}

/** Counts each effect and compares the whole map, zeros included. All writes must belong to one job. */
export function assertEffectCounts(history, parties, expected) {
  const found = { ...noEffects }, jobs = new Set();
  for (const { transaction } of history) {
    const { key, jobId } = effectOf(transaction, parties);
    found[key]++;
    if (jobId !== null) jobs.add(jobId);
  }
  if (jobs.size > 1) fail("history_unclassified", { jobs: [...jobs] });
  if (!EFFECT_KEYS.every(key => found[key] === expected[key])) fail("effect_counts_differ", { found, expected });
  return found;
}

/** Returns the hashes that executed for one effect. A retry with other bytes would change them. */
export const hashesOf = (history, parties, key) => history.map(row => row.transaction).filter(tx => effectOf(tx, parties).key === key).map(tx => tx.hash);

function feeSum({ hash, content }) {
  let total = 0n;
  for (const name of ["network_fee", "rpc_fee", "additional_fee"]) {
    const value = content.transaction_fee?.[name];
    const readable = typeof value === "string" ? /^(0|[1-9]\d*)$/.test(value) : Number.isSafeInteger(value) && value >= 0;
    if (!readable) fail("write_fee_unclassified", { hash, name });
    total += BigInt(value);
  }
  return total;
}

/**
 * Returns the total of every recorded write by its writer. A buyer total is the gas charge and three fees. A seller total adds the
 * storage charge that packages/dacs-seller/src/dacs/payment-evidence-wallet-journal.mjs counts, and must be within its ceiling.
 */
export function assertWriteFees(history, { buyer, seller }) {
  const totals = { buyer: [], seller: [] };
  for (const { transaction } of history) {
    const { from, data } = transaction.content, side = buyer !== seller && { [buyer]: "buyer", [seller]: "seller" }[from];
    if (!side) fail("write_fee_unclassified", { hash: transaction.hash, from });
    let total = feeSum(transaction) + SDK_GAS_OS;
    if (side === "seller") total += STORAGE_FEE_OS * BigInt(Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(data[1].data)) / STORAGE_UNIT_BYTES)));
    if (side === "seller" && total > WRITE_FEE_CEILING_OS) fail("write_fee_over_ceiling", { hash: transaction.hash, side, total: String(total) });
    totals[side].push({ hash: transaction.hash, totalOs: String(total) });
  }
  return totals;
}

/** A restarted process must open its stores itself. None of these refusals may appear in its output. */
export function assertRestartOpened({ stdout, stderr }) {
  for (const code of RESTART_REFUSALS) assert.ok(!(stdout + stderr).includes(code), code);
}
