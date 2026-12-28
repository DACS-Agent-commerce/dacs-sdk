import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { isUint8Array } from "node:util/types";
import { canonicalize } from "../../../../src/canonical/jcs.js";
import { isRecord } from "../../../../src/internal/isRecord.js";
import { array, hash, is, literal, object, oneOf, refine, string, type Infer, type Schema } from "../../../../src/internal/schema.js";
import { classify, type Expect, type Packet } from "../../../../test/transition/demos/packet.js";
import { readPurchaseExport } from "../../../adapters/legacy/client-purchase-v1/read.js";
import { readJournalExport } from "../../../adapters/legacy/client-wallet-v1/read.js";
import { isExpected, TRANSITIONS_DIGEST } from "../../../contracts/src/recovery/v1/encode.js";
import table from "../../../contracts/src/recovery/v1/transitions.json" with { type: "json" };
import type {
  Expected, Exposure, Observation, ReadAction, RecoveryState, RecoveryValue, SourceIdentity,
} from "../../../contracts/src/recovery/v1/types.js";

type Binding = Pick<Expected, "operationId" | "subject" | "revision" | "request"> & {
  source: SourceIdentity; network: string; payer: string; nonce: number; transitionDigest: string;
};
type HistoryEvent = { seq: number; type: string; data: Record<string, unknown> };
type Evidence = {
  operationExport: Uint8Array;
  journalExport: Uint8Array;
  packets: readonly Packet[];
  packetExpectations: readonly Omit<Expect, "verification">[];
  pointer: string | null;
  sourceEvent: HistoryEvent | null;
  retained: { laneKey: string; hash: string } | null;
  recoveryBytes: Uint8Array;
  binding: Binding;
  purchaseExpected: Expected;
};
type Views = { exposure: Exposure; payment: RecoveryState; delivery: RecoveryState; audit: RecoveryState };
type Line = { step: number; call: string; argsDigest: string; outcome: string };

const natural = refine((value): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0));
const identifier = string({ pattern: /^[A-Za-z0-9._:/-]+$/ });
const digest = hash();
const block = object({ height: natural, hash: digest });
const packetBinding = object({
  queryDigest: digest, tx: digest, event: identifier, outcome: oneOf(["final", "failed"]), contentDigest: digest,
  selector: identifier, orderedAt: natural, index: natural, committedAt: natural, blockM: block, blockMPlus1: block,
  policyId: identifier, fixtureOrigin: identifier,
});
const coordinates = {
  network: identifier, payer: identifier, nonce: natural, transitionDigest: literal(TRANSITIONS_DIGEST),
};
const independent = object({
  operationId: string(), accountId: string(), jobId: string(), journalId: string({ pattern: /^[a-f0-9]{32}$/ }),
  lane: string(), ...coordinates,
});
const source = object({ journalId: string(), laneKey: string(), entryKey: string() });
// Keep byte views intact and leave packet contents to the classifier.
function field(accept: (value: unknown) => boolean): Schema<unknown> {
  return { read: (value, path) => accept(value) ? { ok: true, value } : { ok: false, path, expected: "evidence field" } };
}

const historyEvent = object({ seq: natural, type: string(), data: field(isRecord) });
const retention = object({ laneKey: string(), hash: digest });
const evidence = object({
  operationExport: field(isUint8Array), journalExport: field(isUint8Array),
  packets: array(field(() => true)), packetExpectations: array(packetBinding),
  pointer: field(value => value === null || is(digest, value)),
  sourceEvent: field(value => value === null || is(historyEvent, value)),
  retained: field(value => value === null || is(retention, value)),
  recoveryBytes: field(isUint8Array), purchaseExpected: field(isRecord),
  binding: object({ operationId: string(), subject: field(isRecord), revision: natural, request: digest, source, ...coordinates }),
});

function agrees(input: Evidence, expected: Infer<typeof independent>) {
  if (!is(evidence, input) || !is(independent, expected) || input.packets.length !== input.packetExpectations.length) return false;
  const { operationId, subject, revision, request, journalId, laneKey, entryKey } = input.purchaseExpected;
  const { network, payer, nonce, transitionDigest } = expected;
  return subject.role === "buyer" && entryKey !== null && expected.operationId === operationId &&
    expected.accountId === subject.accountId && expected.jobId === subject.jobId &&
    expected.journalId === journalId && expected.lane === laneKey &&
    equal(input.binding, { operationId, subject, revision, request, source: { journalId, laneKey, entryKey },
      network, payer, nonce, transitionDigest });
}

function deliveryEvidence({ stage, delivery }: Record<string, unknown>, events: HistoryEvent[]) {
  const reports = events.filter(event => event.type === "protocol_delivery");
  if (!reports.length && delivery == null && stage !== "delivered") return "absent";
  const delivered = stage === "delivered" && isRecord(delivery) && delivery.status === "delivered";
  const verified = reports.some(({ data }) => data.stage === "delivered" && data.outcome === "verified");
  return delivered && verified ? "matching" : "incomplete";
}

const paymentSources = new Set(["portal", "portal-wallet-error", "verify_deal", "source-readback", "retained-native-journal"]);
// Each of these shows that a transfer was handed to a wallet, even if the handoff event is missing: events
// and statuses, then the saved stages, the two commitment checks and the seller route used only after it.
const handoffEvidence = new Set<unknown>(["payment_handoff", "broadcast_reported", "reported_hash_replaced", "payment_uncertain",
  "payment_failed", "payment_mismatch", "settled_verified", "superseded", "handoff_readback_only", "handoff_reissued",
  "handoff_nonce_consumed", "readback_refused", "cancel_deferred", "cancel_refused", "native_supersession_resolved",
  "native_supersession_pending", "native_nonce_resolved", "native_nonce_pending", "protocol_native_transfer_observed",
  "protocol_native_wallet_guard_issued", "protocol_native-evidence", "protocol_delivery", "protocol_chain-readback",
  "protocol_chain_readback_held", "protocol_delivery_deadline_overdue", "protocol_seller_resume_unresolved",
  "protocol_seller_resume_restored", "protocol_seller_resume_included", "pointer_rejected", "payment-observed",
  "payment-evidenced", "native-payment-evidence-held", "delivery-ready", "delivery-rejected", "delivered",
  "handoff-reissue", "wallet-native-lane-read", "/dacs/v1/payments"]);
const paymentFields = ["transfer", "paymentEvidence", "nativeEvidence", "nativePaymentLaneIssued", "delivery", "deliveryDeadline",
  "sellerAnswer", "chainReadbackHeld", "chainPointerAsks"];

// The words that the saved protocol state keeps in its records: seller routes, the stage a record was first saved at,
// and steps named like their events.
function savedWords({ attempts, sellerSuspension, sellerRequests, delegatedCommandHandoffs }: Record<string, unknown>) {
  const members = (value: unknown) => typeof value === "object" && value !== null ? Object.entries(value) : [];
  const own = (value: unknown) => isRecord(value) ? [value.path, value.route, value.stage, "protocol_" + String(value.step)] : [];
  return [...own(sellerSuspension), ...[attempts, sellerRequests, delegatedCommandHandoffs].flatMap(members)
    .flatMap(([key, value]) => [key, ...own(value)])];
}

// A refusal by the wallet's source names its gate, and only the resume of a withheld payment names its request.
// A cancellation saves an empty fence only if nothing was handed over.
function eventShowsHandoff({ type, data }: HistoryEvent) {
  return [type, data.event, data.stage, data.savedStage, data.path, data.route].some(word => handoffEvidence.has(word)) ||
    (type === "handoff_refused" && data.gate !== undefined) || (type === "seller_resumed" && data.requestId !== undefined) ||
    (type === "cancelled" && data.nonceFence !== null);
}

// A cancelled purchase can have been handed over, so without its cancellation event the answer is yes. A wallet
// error proves neither side: it can be saved at any status, so after one nothing is called unexposed.
function mayBeHandedOver(status: unknown, protocol: Record<string, unknown>, events: HistoryEvent[]) {
  return handoffEvidence.has(status) || handoffEvidence.has(protocol.stage) ||
    paymentFields.some(name => protocol[name] != null) || events.some(eventShowsHandoff) ||
    savedWords(protocol).some(word => handoffEvidence.has(word)) || events.some(({ type }) => type === "wallet_error") ||
    (status === "cancelled" && !events.some(({ type }) => type === "cancelled"));
}

function history(input: Evidence, value: RecoveryValue) {
  const { binding, pointer, retained, sourceEvent, purchaseExpected } = input;
  const { operationId, subject, revision, request, source, nonce, network } = binding;
  const { journalId, laneKey, entryKey } = source;
  const { observation } = value.event;
  const plan = { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: request, resources: [laneKey] };
  if (value.operationId !== operationId || !equal(value.subject, subject) || value.revision !== revision ||
      value.requestDigest !== request || value.journalId !== journalId || !equal(value.plan, plan) ||
      !equal(value.prior, purchaseExpected.prior) || ("source" in observation && !equal(observation.source, source))) return;
  if (retained && retained.laneKey !== laneKey) return "retained_lane_mismatch";
  if (retained && entryKey !== network + "/native-transfer/" + retained.hash) return "retained_hash_mismatch";

  // The reader has checked the SQL columns and duplicate keys in these same bytes.
  const copy: unknown = JSON.parse(new TextDecoder().decode(input.operationExport));
  if (!isRecord(copy) || !isRecord(copy.operation) || !Array.isArray(copy.events)) return;
  const row = copy.operation;
  if (row.id !== operationId || row.account_id !== subject.accountId || row.job_id !== subject.jobId ||
      row.request_hash !== request || typeof row.state !== "string") return;
  const state: unknown = JSON.parse(row.state);
  const protocol: Record<string, unknown> = isRecord(state) && isRecord(state.protocol) ? state.protocol : {};
  const events: HistoryEvent[] = [];
  let audit = false, recorded = false;
  let first: HistoryEvent | null = null, previous = 0;
  const rejectedHashes: string[] = [];
  for (const event of copy.events) {
    if (!isRecord(event) || event.operation_id !== operationId || typeof event.seq !== "number" ||
        event.seq <= previous || typeof event.data !== "string" || typeof event.type !== "string") return;
    const { seq, type } = event;
    previous = seq;
    const data: unknown = JSON.parse(event.data);
    if (!isRecord(data)) return;
    events.push({ seq, type, data });
    if (type === "payment_handoff" && data.expectedNonce !== nonce) return;
    if (type === "pointer_rejected") {
      if (!is(digest, data.txHash)) return;
      rejectedHashes.push(data.txHash);
    }
    if (!first && pointer && (type === "broadcast_reported" || type === "reported_hash_replaced") &&
        data.txHash === pointer && typeof data.source === "string" && paymentSources.has(data.source)) {
      first = { seq, type, data };
    }
    if (type === "settled_verified") {
      audit = true;
      if (first && data.txHash === pointer) recorded = true;
    }
  }
  if (!equal(first, sourceEvent)) {
    if (!first) return "no_matching_source_event";
    if (!sourceEvent) return "missing_source_copy";
    return "source_copy_mismatch";
  }
  return { rejectedHashes, handoff: pointer !== null || mayBeHandedOver(row.status, protocol, events), recorded,
    delivery: deliveryEvidence(protocol, events), audit: audit ? "unresolved" : "blocked" } as const;
}

type History = Exclude<ReturnType<typeof history>, string | undefined>;

function corroborates(input: Evidence, facts: History, selected: Observation, current: Observation) {
  const { pointer, retained, sourceEvent, binding } = input;
  if (selected.kind === "unknown") {
    if (retained || sourceEvent || current.kind !== "unknown") return false;
    if (pointer) return selected.why === "missing-source" && current.why === "missing-source";
    if (selected.why !== "missing-entry") return false;
    return current.why === "missing-entry" || (!facts.handoff && (current.why === "no-handoff" || current.why === "refused"));
  }
  if (!equal(selected.source, binding.source)) return false;
  if (selected.kind === "conflict" || selected.kind === "withheld") return equal(selected, current);
  if (selected.kind !== "issued" || !retained || (current.kind !== "issued" && current.kind !== "recorded")) return false;
  if ((current.kind === "recorded") !== facts.recorded) return false;
  const transfer = { kind: "transfer", hash: retained.hash };
  return (!pointer || pointer === retained.hash) && !facts.rejectedHashes.includes(retained.hash) &&
    equal(selected.artifacts, [transfer]) && equal(current.artifacts[0], transfer);
}

function matchesRow({ prior, event, exposure, state, permittedCalls }: RecoveryValue) {
  const { observation, nextExposure } = event;
  const why = "why" in observation ? observation.why : null;
  const proof = "artifacts" in observation && observation.artifacts.length === 2;
  const rows = table.rows.filter(row => row.from === prior.state && row.observation === observation.kind &&
    row.why === why && row.proof === proof);
  const [row] = rows;
  const levels = ["none", "possible", "exposed"];
  return table.format === "dacs-recovery-transitions" && table.version === 1 && rows.length === 1 && row &&
    (prior.state !== "blocked" || prior.exposure === "none") && levels.indexOf(exposure) >= levels.indexOf(prior.exposure) &&
    nextExposure === row.exposure[prior.exposure] && exposure === nextExposure && state === row.to &&
    equal(permittedCalls, row.allowed);
}

function sha(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Corroborates a single recovery step from two offline copies. Returns four
 * independent views and a read-only trace, including refusals. Both byte
 * copies are required to compute the digests and missing copies throw.
 */
export function reconcile(input: Evidence, expected: Infer<typeof independent>) {
  const rawDigests = { operation: sha(input.operationExport), journal: sha(input.journalExport) };
  const pairDigest = sha(canonicalize(rawDigests));
  const trace: Line[] = [];
  const views: Views = { exposure: "possible", payment: "unresolved", delivery: "blocked", audit: "blocked" };
  function record(call: string, argsDigest: string, outcome: string) {
    trace.push({ step: trace.length + 1, call, argsDigest, outcome });
  }
  function finish(permittedCalls: ReadAction[] = ["none"]) {
    record("reconcile", pairDigest, canonicalize({ ...views, proofRequests: [], permittedCalls }));
    return { ...views, rawDigests, trace };
  }
  function refuse(call: string, argsDigest: string, reason: string) {
    record(call, argsDigest, reason);
    return finish();
  }

  if (!isExpected(input.purchaseExpected)) return refuse("binding", pairDigest, "invalid_expected");
  if (input.purchaseExpected.prior.exposure === "exposed") views.exposure = "exposed";
  if (!agrees(input, expected)) return refuse("binding", pairDigest, "invalid_binding");
  const { operationExport, journalExport, purchaseExpected, recoveryBytes, binding, pointer, packets, packetExpectations } = input;
  const purchase = readPurchaseExport(operationExport, purchaseExpected, recoveryBytes);
  if (!purchase.ok) return refuse("readPurchaseExport", rawDigests.operation, purchase.quarantine.reason);
  if (purchase.rawDigest !== rawDigests.operation) return refuse("readPurchaseExport", rawDigests.operation, "wrong_digest");
  const { value } = purchase;
  record("readPurchaseExport", rawDigests.operation, canonicalize(value.event));
  if (value.exposure === "exposed") views.exposure = "exposed";
  const facts = history(input, value);
  if (typeof facts === "string") return refuse("history", rawDigests.operation, "inconsistent_history:" + facts);
  if (!facts) return refuse("history", rawDigests.operation, "inconsistent_history");
  // Neither matching nor incomplete records authenticate delivery.
  views.delivery = facts.delivery === "absent" ? "blocked" : "unresolved";
  views.audit = facts.audit;

  const journal = readJournalExport(journalExport, { ...binding.source, requestDigest: binding.request,
    revision: binding.revision, pointer, rejectedHashes: facts.rejectedHashes });
  if (!journal.ok) return refuse("readJournalExport", rawDigests.journal, journal.quarantine.reason);
  if (journal.rawDigest !== rawDigests.journal) return refuse("readJournalExport", rawDigests.journal, "wrong_digest");
  const [selected] = journal.observations;
  if (!selected || journal.observations.length !== 1) return refuse("readJournalExport", rawDigests.journal, "ambiguous_entry");
  record("readJournalExport", rawDigests.journal, canonicalize(selected));
  const stepDigest = sha(recoveryBytes);
  // A withheld entry agrees with the wallet alone, so the purchase's own records are asked here as well.
  if (!corroborates(input, facts, selected, value.event.observation) || (facts.handoff && value.exposure === "none")) {
    return refuse("transitions.json", stepDigest, "inconsistent_observation");
  }
  if (!matchesRow(value)) return refuse("transitions.json", stepDigest, "invalid_transition");
  record("transitions.json", stepDigest, value.state);

  if (packets.length && (selected.kind !== "issued" ||
      packetExpectations.some(answer => answer.tx !== selected.artifacts[0].hash))) {
    return refuse("packetExpectations", pairDigest, "unbound_transaction");
  }
  for (const [index, answer] of packetExpectations.entries()) {
    const packet = packets[index];
    if (!packet) return refuse("packetExpectations", pairDigest, "missing_packet");
    const result = classify(packet, answer);
    record("classify", sha(canonicalize(answer)), result);
    if (result !== "unproved") return finish();
  }
  views.exposure = value.exposure;
  views.payment = value.state;
  return finish(value.permittedCalls);
}
