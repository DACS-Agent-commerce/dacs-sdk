import type { Exposure, ReadAction, RecoveryState } from "../../../contracts/src/recovery/v1/types.js";

/** A complete fixture snapshot and its independently checked binding. */
export type PairedExport = { bytes: Uint8Array; expectedRevision: number; requestDigest: string; journalId: string };
/** The labels are for comparison only. The oracle reads the two snapshots. */
export type RawCase = { id: string; before: PairedExport; after: PairedExport;
  expected: { outcome: string; permittedCalls: string[] } };

const lane = 'devnet/native-wallet/["devnet","cc","aa"]', transfer = "a".repeat(64);
const entry = "devnet/native-transfer/" + transfer;
const pins = { network: "devnet", chainIdentity: "cc", pinVersion: 1 };

function requireFact(condition: unknown): asserts condition {
  if (!condition) throw new Error("Inconsistent recovery evidence");
}
function canonical(value: unknown) {
  const keys = new Set<string>();
  JSON.stringify(value, (key, field: unknown) => { keys.add(key); return field; });
  return JSON.stringify(value, [...keys].sort());
}
function parse(side: PairedExport, revision: number) {
  const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(side.bytes);
  const snapshot: { approval: string; operation: { status: string }; pointer: { reportedTxHash: string | null };
    readback: { journal: { entries: unknown[] } } } = JSON.parse(text);
  requireFact(side.expectedRevision === revision && canonical(snapshot) === text);
  return { snapshot, text };
}

function savedFacts(before: ReturnType<typeof parse>["snapshot"], { journalId, requestDigest }: PairedExport) {
  const i = journalId.slice(0, 2), operationId = "10" + i;
  requireFact(/^0[1-8]$/.test(i) && journalId === i.repeat(16) && /^[a-f0-9]{64}$/.test(requestDigest));
  const accountId = "20" + i, jobId = "30" + i;
  const subject = { role: "buyer", accountId, jobId, profileId: "dacs-chatgpt-plugin/sr2-wallet-agreement/v1" };
  const plan = { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: requestDigest, resources: [lane] };
  const { approval, operation: { status }, pointer: { reportedTxHash } } = before;
  const approved = approval === "approved", delivered = status === "settled_verified", rejected = status === "payment_uncertain";
  if (approved) {
    requireFact(delivered || rejected || status === "payment_handoff");
    requireFact(reportedTxHash === null || reportedTxHash === transfer || reportedTxHash === "b".repeat(64));
    if (rejected) requireFact(reportedTxHash === null);
    if (delivered) requireFact(reportedTxHash === transfer);
  } else {
    requireFact(reportedTxHash === null && ((approval === "unasked" && status === "agreement_pending") ||
      (approval === "bad_signature" && status === "awaiting_approval")));
  }
  const created = { seq: 1, type: "created", data: { status: "agreement_pending" } };
  const commitment = { seq: 2, type: "protocol_commitment", data: { stage: "seller-committed", outcome: "verified" } };
  const report = { seq: 5, type: "broadcast_reported", data: { txHash: transfer, source: "retained-native-journal" } };
  const reason = "transaction nonce is not the pre-saved expected nonce";
  const events = [created, ...approval === "unasked" ? [] : [commitment], ...approved ? [
    { seq: 3, type: "approved", data: {} }, { seq: 4, type: "payment_handoff", data: { expectedNonce: 7, nonceFence: 6 } }] : [],
    ...rejected ? [report, { seq: 6, type: "pointer_rejected", data: { reason, txHash: transfer } },
      { seq: 7, type: "payment_uncertain", data: { reason } }] : [],
    ...delivered ? [report, { seq: 6, type: "settled_verified", data: { blockNumber: 11, txHash: transfer } },
      { seq: 7, type: "protocol_delivery", data: { stage: "delivered", outcome: "verified" } }] : []];
  const state = delivered ? { protocol: { stage: "delivered", delivery: { status: "delivered" } } } : {};
  const operation = { id: operationId, accountId, jobId, requestHash: requestDigest, status, events, state,
    kind: "purchase", termsHash: "c".repeat(64) };
  const pointer = { reportedTxHash, verifiedAt: delivered ? new Date(1767225600000).toISOString() : null };
  const coordinates = approved ? { amountOs: "1000", expectedNonce: 7, from: "aa", nonceFence: 6, payload: "dd", target: "bb" } : null;
  const selector = { journalId, laneKey: lane, entryKey: entry };
  return { format: "dacs-recovery", version: 1, revision: 1, operationId, subject, requestDigest, journalId, plan,
    selector, operation, pointer, sourceEvent: delivered ? report : null, approval, coordinates,
    rejectedHashes: rejected ? [transfer] : [], prior: null, readback: null };
}

function readback(saved: ReturnType<typeof savedFacts>, issued: boolean) {
  const { approval, coordinates, journalId } = saved;
  const empty = !!coordinates && !issued;
  if (empty) requireFact(saved.pointer.reportedTxHash === transfer && !saved.sourceEvent);
  if (issued) requireFact(coordinates);
  const signedTransaction = { hash: transfer, content: { type: "native", amount: "1000", from: "aa", to: "bb", nonce: 7 } };
  const intent = { hash: transfer, nonce: 7, networkBinding: pins, signedTransaction };
  const witness = { approval, coordinates, pins, claim: empty ? null : "unread", dispatch: empty ? [] : "unread",
    intents: issued ? [{ ...intent, key: entry }] : [], lane: issued ? { ...intent, key: lane } : null };
  const entries = issued ? [{ status: "issued", hash: transfer, key: entry }] : [];
  return { journal: { journalId, laneKey: lane, entries }, retained: issued ? { hash: transfer, laneKey: lane } : null, witness };
}

type View = { state: RecoveryState; exposure: Exposure; permittedCalls: ReadAction[];
  proofRequests: []; counts: { sends: 0; claims: 0; enrollments: 0 } };
function view(state: RecoveryState, exposure: Exposure, ...permittedCalls: ReadAction[]): View {
  return { state, exposure, permittedCalls, proofRequests: [], counts: { sends: 0, claims: 0, enrollments: 0 } };
}

/** Derives passive recovery permissions. Incomplete evidence leaves the outcome unresolved. */
export function expectView({ before, after }: RawCase, mutant: "none" | "false-success" = "none") {
  let exposure: Exposure = "possible";
  try {
    const prior = parse(before, 1), saved = savedFacts(prior.snapshot, before);
    requireFact(canonical(saved) === prior.text);
    requireFact(after.journalId === before.journalId && after.requestDigest === before.requestDigest);
    const current = parse(after, 2);
    const facts = readback(saved, current.snapshot.readback.journal.entries.length > 0);
    requireFact(current.text === canonical({ ...saved, revision: 2, prior: saved, readback: facts }));
    if (!saved.coordinates) return view("blocked", "none", "none");
    if (!facts.retained) return view("unresolved", exposure, "none");
    exposure = "exposed";
    const pointer = saved.pointer.reportedTxHash;
    if (saved.sourceEvent || saved.rejectedHashes.includes(facts.retained.hash) || (pointer && pointer !== facts.retained.hash))
      return view("unresolved", exposure, "none");
    return view(!pointer && mutant === "false-success" ? "settled" : "unresolved", exposure,
      "readOperation", "readSourceEvent", "readJournal");
  } catch {
    return view("unresolved", exposure, "none");
  }
}

type SlotMutant = "none" | "second-take" | "foreign-send" | "early-read";
type Finding = "missing" | "pending" | "executed" | "refused" | "unavailable";
type Phase = "free" | "reserved" | "prepared" | "signed" | "sent" | "unknown" | "blocked"
  | "read-missing" | "read-pending" | "read-executed" | "read-refused" | "settled" | "released";
type Slot = { phase: Phase; owner: string; generation: number; reservations: number; signs: number; sends: number; executed: boolean };
const actions = ["take", "prepare", "sign", "send", "read", "settle", "release", "restart"] as const;
type Action = typeof actions[number];
const free: Slot = { phase: "free", owner: "", generation: 0, reservations: 0, signs: 0, sends: 0, executed: false };

function invariant(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

/** Checks every seeded action and throws at the first violated slot invariant. */
export function checkSlot(mutant: SlotMutant = "none") {
  function edge(slot: Slot, action: Action, owner = "A", result: Finding = "pending", generation = slot.generation): Slot {
    const { phase } = slot, next = { ...slot };
    const current = generation === slot.generation, owns = current && owner === slot.owner;
    if (action === "take" && current) {
      if (phase === "free" || phase === "released")
        Object.assign(next, free, { phase: "reserved", owner, generation: generation + 1, reservations: 1 });
      else if (mutant === "second-take" && owner !== slot.owner) next.reservations++;
    }
    if (action === "prepare" && owns && phase === "reserved") next.phase = "prepared";
    if (action === "sign" && owns && phase === "prepared") { next.phase = "signed"; next.signs++; }
    if (action === "send" && current && (owns || mutant === "foreign-send") && phase === "signed") {
      next.phase = "sent";
      next.sends++;
    }
    if (action === "restart" && phase === "sent") next.phase = "unknown";
    if (action === "restart" && phase === "signed") next.phase = "blocked";
    if (action === "read" && owns && (["unknown", "sent", "blocked", "read-pending"].includes(phase) ||
      (mutant === "early-read" && result === "executed"))) {
      if (result === "unavailable") next.phase = "blocked";
      else if (result !== "executed" || slot.sends || mutant === "early-read") {
        next.phase = `read-${result}`;
        next.executed = result === "executed";
      }
    }
    if (action === "settle" && owns && phase === "read-executed") next.phase = "settled";
    if (action === "release" && owns && (phase === "read-missing" || phase === "read-refused")) next.phase = "released";

    invariant(next.reservations === Number(!!next.owner), "second reservation");
    invariant(next.sends <= next.signs && next.signs <= 1, "duplicate effect");
    invariant(next.sends <= slot.sends || owns, "foreign send");
    invariant(!next.executed || next.sends === 1, "execution before send");
    if (next.phase === phase) invariant(canonical(next) === canonical(slot), "refusal changed slot");
    if (next.phase === "settled") invariant(next.executed && ["read-executed", "settled"].includes(phase), "early settlement");
    if (next.phase === "released") invariant(["read-missing", "read-refused", "released"].includes(phase), "uncertain release");
    const fresh = action === "take" && current && (phase === "free" || phase === "released");
    invariant(next.owner === (fresh ? owner : slot.owner) && next.generation === slot.generation + Number(fresh), "slot stolen");
    if (!fresh) {
      invariant(next.signs === slot.signs + Number(action === "sign" && owns && phase === "prepared"), "unexpected signature");
      invariant(next.sends === slot.sends + Number(action === "send" && owns && phase === "signed"), "unexpected send");
    }
    if (!current || (action !== "restart" && !owns && !fresh) || (action === "take" && !fresh))
      invariant(canonical(next) === canonical(slot), "refusal changed reservation");
    if (action === "read" || action === "restart")
      invariant(next.signs === slot.signs && next.sends === slot.sends && next.reservations === slot.reservations, "active read");
    return next;
  }
  const reserved = edge(free, "take");
  edge(reserved, "take", "B");
  edge(reserved, "read", "A", "executed");
  const prepared = edge(reserved, "prepare"), signed = edge(prepared, "sign");
  edge(signed, "send", "B");
  const sent = edge(signed, "send"), unknown = edge(sent, "restart");
  const read = (result: Finding) => edge(unknown, "read", "A", result);
  const missing = read("missing"), pending = read("pending"), executed = read("executed"), refused = read("refused");
  const blocked = read("unavailable"), released = edge(refused, "release");
  const seeds = [free, reserved, prepared, signed, sent, unknown, missing, pending, executed, refused, blocked,
    edge(executed, "settle"), released];
  invariant(new Set(seeds.map(slot => slot.phase)).size === 13, "missing phase");
  const stopped = edge(signed, "restart");
  invariant(stopped.phase === "blocked" && edge(stopped, "send").phase === "blocked" &&
    edge(stopped, "read", "A", "executed").phase === "blocked", "signed replay");
  for (const held of [unknown, pending, blocked]) invariant(edge(held, "restart").phase === held.phase, "lost hold");
  const fresh = edge(released, "take", "B");
  invariant(fresh.generation === 2 && fresh.owner === "B" && !fresh.signs && !fresh.sends, "generation reuse");
  invariant(edge(missing, "release").phase === "released", "conclusive absence");
  const allowed: Partial<Record<Phase, Partial<Record<Action, Phase>>>> = {
    free: { take: "reserved" }, reserved: { prepare: "prepared" }, prepared: { sign: "signed" },
    signed: { send: "sent", restart: "blocked" }, sent: { restart: "unknown", read: "read-pending" },
    unknown: { read: "read-pending" }, blocked: { read: "read-pending" }, "read-executed": { settle: "settled" },
    "read-missing": { release: "released" }, "read-refused": { release: "released" }, released: { take: "reserved" },
  };
  let edges = 0;
  for (const seed of seeds) for (const action of actions) {
    const next = edge(seed, action);
    invariant(next.phase === (allowed[seed.phase]?.[action] ?? seed.phase), "unexpected action");
    if (["prepare", "sign", "send"].includes(action)) {
      edge(seed, action, "B");
      edge(seed, action, "A", "pending", seed.generation - 1);
    }
    edges++;
  }
  return { states: seeds.length, edges };
}

type Scenario = { kind: "fence"; savedGeneration: number; currentGeneration: number; writeOwner: string }
  | { kind: "enrollment"; ticketId: string; uses: number };

/** Counts simulated writes and enrollments without modifying the supplied scenario. */
export function runGuardScenario(input: Scenario, mutant: "none" | "stale-fence" | "repeat-enrollment" = "none") {
  const write = input.kind === "fence" && input.writeOwner.length > 0 &&
    (input.savedGeneration === input.currentGeneration || mutant === "stale-fence");
  const enroll = input.kind === "enrollment" && (input.uses === 0 || mutant === "repeat-enrollment");
  const outcome: "accepted" | "refused" = write || enroll ? "accepted" : "refused";
  return { outcome, writes: Number(write), enrollments: Number(enroll) };
}
