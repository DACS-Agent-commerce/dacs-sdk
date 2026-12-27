import type { Exposure, ReadAction, RecoveryState } from "../../../contracts/src/recovery/v1/types.js";

/** A complete fixture snapshot and its independently checked binding. */
export type PairedExport = { bytes: Uint8Array; expectedRevision: number; requestDigest: string; journalId: string };
/** The labels are for comparison only. The oracle reads the two snapshots. */
export type RawCase = { id: string; before: PairedExport; after: PairedExport;
  expected: { outcome: string; permittedCalls: string[] } };
type View = { state: RecoveryState; exposure: Exposure; permittedCalls: ReadAction[];
  proofRequests: []; counts: { sends: 0; claims: 0; enrollments: 0 } };

const lane = 'devnet/native-wallet/["devnet","cc","aa"]', transfer = "a".repeat(64);
const entry = "devnet/native-transfer/" + transfer;

function invariant(condition: unknown, message = "Inconsistent recovery evidence"): asserts condition {
  if (!condition) throw new Error(message);
}
function canonical(value: unknown) {
  const keys = new Set<string>();
  JSON.stringify(value, (key, field: unknown) => { keys.add(key); return field; });
  return JSON.stringify(value, [...keys].sort());
}
function parse({ bytes, expectedRevision, journalId, requestDigest }: PairedExport, revision: number) {
  const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const snapshot: { requestDigest: string; journalId: string; operation: { status: string };
    pointer: { reportedTxHash: string | null }; readback: { journal: { entries: unknown[] } } } = JSON.parse(text);
  invariant(expectedRevision === revision && journalId === snapshot.journalId && requestDigest === snapshot.requestDigest);
  return { snapshot, text };
}

function rebuild({ journalId, requestDigest, operation: { status }, pointer }: ReturnType<typeof parse>["snapshot"]) {
  const i = journalId.slice(0, 2), operationId = "10" + i, accountId = "20" + i, jobId = "30" + i;
  invariant(/^0[1-8]$/.test(i) && journalId === i.repeat(16) && /^[a-f0-9]{64}$/.test(requestDigest));
  const unasked = status === "agreement_pending", refused = status === "awaiting_approval", approved = !unasked && !refused;
  const rejected = status === "payment_uncertain", delivered = status === "settled_verified";
  if (!approved || rejected || delivered) invariant(pointer.reportedTxHash === (delivered ? transfer : null));
  else invariant(status === "payment_handoff" && [null, transfer, "b".repeat(64)].includes(pointer.reportedTxHash));
  const reason = "transaction nonce is not the pre-saved expected nonce";
  const history: [type: string, data: object][] = [["created", { status: "agreement_pending" }]];
  if (!unasked) history.push(["protocol_commitment", { stage: "seller-committed", outcome: "verified" }]);
  if (approved) history.push(["approved", {}], ["payment_handoff", { expectedNonce: 7, nonceFence: 6 }]);
  if (rejected || delivered) history.push(["broadcast_reported", { txHash: transfer, source: "retained-native-journal" }]);
  if (rejected) history.push(["pointer_rejected", { reason, txHash: transfer }], ["payment_uncertain", { reason }]);
  if (delivered) history.push(["settled_verified", { blockNumber: 11, txHash: transfer }],
    ["protocol_delivery", { stage: "delivered", outcome: "verified" }]);
  const events = history.map(([type, data], index) => ({ seq: index + 1, type, data }));
  const operation = { id: operationId, accountId, jobId, requestHash: requestDigest, status, events, kind: "purchase",
    termsHash: "c".repeat(64), state: delivered ? { protocol: { stage: "delivered", delivery: { status: "delivered" } } } : {} };
  return { format: "dacs-recovery", version: 1, revision: 1, operationId, requestDigest, journalId, operation,
    subject: { role: "buyer", accountId, jobId, profileId: "dacs-chatgpt-plugin/sr2-wallet-agreement/v1" },
    plan: { key: { phase: "payment", leg: "native", occurrence: 0 }, exact: requestDigest, resources: [lane] },
    selector: { journalId, laneKey: lane, entryKey: entry }, sourceEvent: delivered ? events[4] : null, prior: null, readback: null,
    pointer: { reportedTxHash: pointer.reportedTxHash, verifiedAt: delivered ? new Date(1767225600000).toISOString() : null },
    approval: approved ? "approved" : refused ? "bad_signature" : "unasked", rejectedHashes: rejected ? [transfer] : [],
    coordinates: approved ? { amountOs: "1000", expectedNonce: 7, from: "aa", nonceFence: 6, payload: "dd", target: "bb" } : null };
}

function restarted(prior: ReturnType<typeof rebuild>, issued: boolean) {
  const { approval, coordinates, journalId, pointer, sourceEvent } = prior, empty = !!coordinates && !issued;
  invariant(issued ? coordinates : !empty || (pointer.reportedTxHash === transfer && !sourceEvent));
  const intent = { hash: transfer, nonce: 7, networkBinding: { network: "devnet", chainIdentity: "cc", pinVersion: 1 },
    signedTransaction: { hash: transfer, content: { type: "native", amount: "1000", from: "aa", to: "bb", nonce: 7 } } };
  const witness = { approval, coordinates, pins: intent.networkBinding, intents: issued ? [{ ...intent, key: entry }] : [],
    lane: issued ? { ...intent, key: lane } : null, claim: empty ? null : "unread", dispatch: empty ? [] : "unread" };
  const journal = { journalId, laneKey: lane, entries: issued ? [{ status: "issued", hash: transfer, key: entry }] : [] };
  return { ...prior, revision: 2, prior, readback: { journal, retained: issued ? { hash: transfer, laneKey: lane } : null, witness } };
}

/** Derives passive recovery permissions. Unless both snapshots match a rebuilt copy, the outcome stays unresolved. */
export function expectView({ before, after }: RawCase, mutant: "none" | "false-success" = "none"): View {
  const view: View = { state: "unresolved", exposure: "possible", permittedCalls: ["none"],
    proofRequests: [], counts: { sends: 0, claims: 0, enrollments: 0 } };
  try {
    const prior = parse(before, 1), current = parse(after, 2), saved = rebuild(prior.snapshot), pointer = saved.pointer.reportedTxHash;
    const latest = restarted(saved, current.snapshot.readback.journal.entries.length > 0);
    invariant(prior.text === canonical(saved) && current.text === canonical(latest));
    if (!saved.coordinates) return { ...view, state: "blocked", exposure: "none" };
    if (!latest.readback.retained) return view;
    view.exposure = "exposed";
    if (saved.sourceEvent || saved.rejectedHashes.includes(transfer) || (pointer && pointer !== transfer)) return view;
    view.permittedCalls = ["readOperation", "readSourceEvent", "readJournal"];
    if (!pointer && mutant === "false-success") view.state = "settled";
  } catch { /* Evidence that fails a check grants nothing. */ }
  return view;
}

type SlotMutant = "none" | "second-take" | "foreign-send" | "early-read";
type Finding = "missing" | "pending" | "executed" | "refused" | "unavailable";
type Phase = "free" | "reserved" | "prepared" | "signed" | "sent" | "unknown" | "blocked"
  | "read-missing" | "read-pending" | "read-executed" | "read-refused" | "settled" | "released";
type Slot = { phase: Phase; owner: string; generation: number; reservations: number; signs: number; sends: number; executed: boolean };
const actions = ["take", "prepare", "sign", "send", "read", "settle", "release", "restart"] as const;
type Action = typeof actions[number];
const free: Slot = { phase: "free", owner: "", generation: 0, reservations: 0, signs: 0, sends: 0, executed: false };

/** Checks every seeded action and throws at the first violated slot invariant. */
export function checkSlot(mutant: SlotMutant = "none") {
  function edge(slot: Slot, action: Action, owner = "A", result: Finding = "pending", generation = slot.generation): Slot {
    const { phase } = slot, next = { ...slot }, move = `${phase} ${action}` as const;
    const current = generation === slot.generation, owns = current && owner === slot.owner;
    const fresh = current && (move === "free take" || move === "released take");
    if (fresh) Object.assign(next, free, { phase: "reserved", owner, generation: generation + 1, reservations: 1 });
    if (mutant === "second-take" && action === "take" && current && !fresh && !owns) next.reservations++;
    if (owns && move === "reserved prepare") next.phase = "prepared";
    if (owns && move === "prepared sign") { next.phase = "signed"; next.signs++; }
    if ((owns || (current && mutant === "foreign-send")) && move === "signed send") { next.phase = "sent"; next.sends++; }
    if (move === "sent restart") next.phase = "unknown";
    if (move === "signed restart") next.phase = "blocked";
    const early = mutant === "early-read" && result === "executed", proven = result !== "executed" || slot.sends > 0;
    const readable = early || (proven && ["unknown", "sent", "blocked", "read-pending"].includes(phase));
    if (owns && action === "read" && readable) {
      next.phase = result === "unavailable" ? "blocked" : `read-${result}` as const;
      next.executed = result === "executed";
    }
    if (owns && move === "read-executed settle") next.phase = "settled";
    if (owns && (move === "read-missing release" || move === "read-refused release")) next.phase = "released";

    invariant(next.reservations === Number(!!next.owner), "second reservation");
    invariant(next.sends <= next.signs && next.signs <= 1, "duplicate effect");
    invariant(next.sends <= slot.sends || owns, "foreign send");
    invariant(!next.executed || next.sends === 1, "execution before send");
    if (next.phase === "settled") invariant(next.executed && ["read-executed", "settled"].includes(phase), "early settlement");
    if (next.phase === "released") invariant(["read-missing", "read-refused", "released"].includes(phase), "uncertain release");
    invariant(next.owner === (fresh ? owner : slot.owner) && next.generation === slot.generation + Number(fresh), "slot stolen");
    const effects = fresh ? free : slot;
    invariant(next.signs === effects.signs + Number(owns && move === "prepared sign"), "unexpected signature");
    invariant(next.sends === effects.sends + Number(owns && move === "signed send"), "unexpected send");
    const permitted = fresh || (current && (action === "restart" || (owns && action !== "take")));
    if (!permitted || next.phase === phase) invariant(canonical(next) === canonical(slot), "refusal changed slot");
    if (action === "read" || action === "restart")
      invariant(next.signs === slot.signs && next.sends === slot.sends && next.reservations === slot.reservations, "active read");
    return next;
  }
  const reserved = edge(free, "take"), prepared = edge(reserved, "prepare"), signed = edge(prepared, "sign");
  const sent = edge(signed, "send"), unknown = edge(sent, "restart"), stopped = edge(signed, "restart");
  const read = (result: Finding) => edge(unknown, "read", "A", result), executed = read("executed");
  const refused = read("refused"), released = edge(refused, "release"), reused = edge(released, "take", "B");
  const seeds = [free, reserved, prepared, signed, sent, unknown, read("missing"), read("pending"), executed, refused,
    read("unavailable"), edge(executed, "settle"), released];
  invariant(new Set(seeds.map(slot => slot.phase)).size === 13, "missing phase");
  invariant(reused.generation === 2 && reused.owner === "B" && !reused.signs && !reused.sends, "generation reuse");
  invariant(edge(stopped, "send").phase === "blocked", "signed replay");
  for (const unsent of [reserved, stopped]) invariant(edge(unsent, "read", "A", "executed").phase === unsent.phase, "early read");
  const allowed: Partial<Record<Phase, Partial<Record<Action, Phase>>>> = {
    free: { take: "reserved" }, reserved: { prepare: "prepared" }, prepared: { sign: "signed" },
    signed: { send: "sent", restart: "blocked" }, sent: { restart: "unknown", read: "read-pending" },
    unknown: { read: "read-pending" }, blocked: { read: "read-pending" }, "read-executed": { settle: "settled" },
    "read-missing": { release: "released" }, "read-refused": { release: "released" }, released: { take: "reserved" },
  };
  let edges = 0;
  for (const seed of seeds) for (const action of actions) {
    invariant(edge(seed, action).phase === (allowed[seed.phase]?.[action] ?? seed.phase), "unexpected action");
    if (action !== "restart") {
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
