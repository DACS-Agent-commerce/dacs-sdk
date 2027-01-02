import { expect } from "vitest";
import type { PayeeBoundAgreementDocument } from "../../src/artifacts/types.js";
import { contentHash, sha256Hex } from "../../src/canonical/hash.js";
import { identityBundleHash } from "../../src/identity/bundle.js";
import type { RfqSessionState } from "../../src/negotiate/rfq.js";
import { deriveProposedRfqAgreement, deriveRfqAgreement } from "../../src/negotiate/rfqAgreement.js";
import { purchaseDeal } from "../../src/wire/index.js";
import { tp1Listing } from "./commitmentFixture.js";

type Host = Parameters<typeof purchaseDeal>[0];
export type Job = Parameters<Host["swap"]>[0];
export type Purpose = Parameters<typeof purchaseDeal>[3];
export type Agreement = PayeeBoundAgreementDocument;
export const jobId = "01" + "A".repeat(24);
export const generatedAt = Date.UTC(2026, 1, 1);
export const timeout = 600_000;
export const end = generatedAt + timeout + 30_000;
export const sessionEnd = end + 1_800_000;
export const requestEnd = end + 1_260_000;
export const closed = generatedAt + 30_000;
const rail = { railId: "demos-native:DEM", railVersion: 1 };
const price = (amount: string) => ({ amount, currency: "DEM" });
export const band = (amount = "2.5", minPct = 20, maxPct = 10) =>
  ({ kind: "negotiable" as const, bandCenter: price(amount), minPct, maxPct });
const seller = {
  claim: "did:demos:agent:" + "ab".repeat(32),
  sign: (bytes: Uint8Array) => Buffer.from(sha256Hex(bytes).repeat(2), "hex"),
};

type ListingTimes = { deadlineSecAfterCommit?: number; notAfter?: number };

function listing(pricing = band(), times: ListingTimes = {}) {
  const { listing, pin } = tp1Listing({ seller, patch: {
    pricing, terms: { deadlineSecAfterCommit: times.deadlineSecAfterCommit ?? 21_600 },
    ...(times.notAfter === undefined ? {} : { validity: { notBefore: generatedAt - 1000, notAfter: times.notAfter } }),
    offering: {
      title: "Report", description: "Report", category: "data.test", tags: ["report"],
      deliverable: { kind: "storage-program", accessModel: "public" },
    },
    pipeline: [
      { kind: "negotiate-rfq", parameters: { maxTurns: 4, timeoutSec: timeout / 1000, rfqInitiator: "buyer" } },
      { kind: "commit-payee-bound-agreement" }, { kind: "pay-dem", parameters: { rail: rail.railId } },
      { kind: "deliver-storage-program" },
    ],
  } });
  return { disposition: "verified" as const, listing, pin };
}

function party(primaryClaim: string, locator: string) {
  const identityBundle = {
    bundleVersion: "1" as const, presentedBy: primaryClaim, presentedAt: generatedAt - 1000,
    claims: [{ ref: primaryClaim }],
    presentation: { kind: "per-claim" as const, signatures: [{ ref: primaryClaim, signature: "proof" }] },
  };
  const vetRecordRef = { anchor: { kind: "storage-program" as const, locator }, contentHash: sha256Hex(locator) };
  return {
    input: { identityBundle, vetRecordRef },
    binding: { primaryClaim, vetRecordRef, bundleHash: identityBundleHash(identityBundle) },
  };
}

class Clock {
  wall = closed;
  saved = closed;
  start = closed;
  elapsed = 0;
  behind = false;

  read() {
    this.saved = Math.max(this.saved, this.wall, this.start + this.elapsed);
    return this.saved;
  }

  restart() {
    this.behind = this.wall < this.saved;
    this.start = this.wall;
    this.elapsed = 0;
  }
}

export function fixture(role: Job["role"] = "buyer", amount = "2.3", pricing = band(), times?: ListingTimes) {
  const verifiedListing = listing(pricing, times);
  const buyer = party("did:demos:agent:" + "cd".repeat(32), "stor:buyer");
  const provider = party(seller.claim, "stor:seller");
  const authority = {
    verifiedListing, buyer: buyer.input, seller: provider.input, selectedRail: rail,
    payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: "destination" }],
  };
  const channelId = sha256Hex("channel");
  const lastMessageHash = sha256Hex(JSON.stringify([channelId, "2.1", amount, "accept", 2]));
  const session: RfqSessionState = {
    rfqSessionVersion: "1", status: "accepted", jobId, channelId, listingPin: verifiedListing.pin,
    buyer: buyer.binding, seller: provider.binding, pricing, initiator: "buyer", maxTurns: 4, timeoutMs: timeout,
    startedAt: generatedAt - 1000, awaitingSince: role === "seller" ? closed : generatedAt - 1, expectedSender: buyer.binding.primaryClaim,
    turnCount: 2, lastSequence: 3, lastMessageHash,
    standingProposal: { rfqProposalVersion: "1", price: price(amount), proposer: seller.claim, sequence: 2 },
    agreed: { ...price(amount), sequence: 3, messageHash: lastMessageHash },
  };
  const draft = (role === "seller" ? deriveProposedRfqAgreement : deriveRfqAgreement)({ ...authority, session, generatedAt });
  if (!("payeeBoundAgreementVersion" in draft)) throw new Error("Expected a payout");
  const agreement: Agreement = structuredClone({ ...draft, signatures: [] });
  const clock = new Clock();
  const job: Job = {
    role, jobId, operationId: role === "buyer" ? "order" : jobId, authority,
    lifecycle: { revision: 1, session }, talk: { revision: 1, endsAt: end, closedAt: closed },
    ends: { session: sessionEnd, delegation: sessionEnd, command: sessionEnd }, stopped: false,
    ...(role === "buyer" ? { topPrice: "2.4", preparedAt: generatedAt - 1000, queuedAt: generatedAt } : { arrivedAt: closed }),
  };
  if (role === "buyer") job.ends.approval = sessionEnd;
  const value = {
    agreement, agreementHash: "", rfqSession: structuredClone(session) as RfqSessionState | null, live: true,
    output: {}, contextDelta: {}, phaseSummary: {},
  };
  function seal() {
    value.agreementHash = contentHash({ ...agreement });
    agreement.signatures = agreement.parties.map(({ primaryClaim }) => ({
      party: primaryClaim, algorithm: "ed25519",
      value: Buffer.from(sha256Hex(primaryClaim + value.agreementHash).repeat(2), "hex").toString("base64url"),
    }));
    if (job.lifecycle) job.lifecycle.finalized = structuredClone(agreement);
  }
  seal();
  if (role === "seller") {
    job.boundHash = value.agreementHash;
    job.admission = { agreementHash: value.agreementHash, admittedAt: closed };
  }
  const counts = { swaps: 0, signatures: 0, sends: 0, claims: 0, deliveries: 0 };
  const host: Host = {
    withJob: async (id, run) => {
      expect(id).toBe(jobId);
      return run();
    },
    read: () => structuredClone(job),
    clock: () => clock.read(),
    authorized: () => true,
    talkAllowed: () => true,
    resolve: async (id, operation, hash) => {
      expect([id, operation, hash]).toEqual([jobId, "resolve", value.agreementHash]);
      return { ok: true, value: structuredClone(value) };
    },
    swap: (saved, purchase, through) => {
      if (job.stopped || job.talk.terminal || clock.read() > through) return false;
      if (saved.lifecycle.revision !== job.lifecycle.revision || saved.talk.revision !== job.talk.revision) return false;
      job.talk.purchase = purchase;
      job.talk.revision++;
      counts.swaps++;
      return true;
    },
  };
  const run = (purpose: Purpose = "adopt") => purchaseDeal(host, jobId, value.agreementHash, purpose);
  async function refused(code: string, purpose: Purpose = "adopt") {
    const before = structuredClone({ job, counts });
    expect(await run(purpose), purpose).toStrictEqual({ ok: false, code });
    expect({ job, counts }).toStrictEqual(before);
  }
  function pointer() {
    return { operationId: job.operationId, jobId, agreementHash: value.agreementHash };
  }
  function arrive(arrival: number) {
    job.arrivedAt = arrival;
    if (job.talk) job.talk.closedAt = arrival;
    if (job.lifecycle) {
      job.lifecycle.session.startedAt = Math.min(job.lifecycle.session.startedAt, arrival);
      job.lifecycle.session.awaitingSince = arrival;
    }
    if (value.rfqSession) {
      value.rfqSession.startedAt = Math.min(value.rfqSession.startedAt, arrival);
      value.rfqSession.awaitingSince = arrival;
    }
  }
  return { job, agreement, value, host, clock, counts, run, refused, seal, pointer, arrive };
}

export function preparedBuyer(start: number) {
  const f = fixture("buyer", "2.3", band(), { deadlineSecAfterCommit: 3600, notAfter: Number.MAX_SAFE_INTEGER });
  f.job.preparedAt = f.job.queuedAt = f.agreement.generatedAt = start;
  f.agreement.terms.deadline = start + 3_600_000;
  f.job.talk.closedAt = f.clock.wall = start + 30_000;
  f.job.talk.endsAt = start + 630_000;
  for (const field of ["session", "approval", "delegation", "command"] as const) f.job.ends[field] = start + 2_430_000;
  f.seal();
  return f;
}

type Pattern = "rfq" | "fixed-price";

export function selectPair(f: Fixture, pricing: Pattern, phase: Pattern, pattern: Pattern) {
  const { listing: original } = f.job.authority.verifiedListing;
  const pair = tp1Listing({ seller, patch: {
    offering: original.offering, terms: original.terms,
    pricing: pricing === "rfq" ? original.pricing : { kind: "fixed", price: price("2.3") },
    pipeline: [phase === "rfq" ? original.pipeline[0] : { kind: "negotiate-fixed-price" }, ...original.pipeline.slice(1)],
  } });
  f.job.authority.verifiedListing = { disposition: "verified", ...pair };
  f.agreement.listingRef = pair.pin;
  f.agreement.derivedFromPattern = pattern;
  if (pattern === "fixed-price") delete f.agreement.derivedFromChannel;
  f.seal();
  if (pricing === "fixed-price") {
    f.value.rfqSession = null;
    f.value.phaseSummary = {};
    Reflect.deleteProperty(f.job, "lifecycle");
    Reflect.deleteProperty(f.job, "talk");
    delete f.host.talkAllowed;
  }
}

type Fixture = ReturnType<typeof fixture>;
export const roles = ["buyer", "seller"] as const;
export const margins = [-1, 0, 1] as const;

export async function adopted(f: Fixture) {
  expect(await f.run()).toStrictEqual({ ok: true, value: f.value });
  expect(f.job.talk.purchase).toStrictEqual(f.pointer());
  expect(f.counts.swaps).toBe(1);
}

export function committed(f: Fixture, pattern: Pattern = "rfq") {
  const { agreementHash } = f.value;
  f.job.commitment = { agreementHash, pattern, chain: "local" };
  if (pattern === "fixed-price") return;
  f.job.talk.purchase = f.pointer();
  if (f.job.role === "buyer") f.job.adopted = { agreementHash, amountOs: "2300000000" };
  f.job.liveChain = "local";
  f.host.talkAllowed = () => { throw new Error("Committed purchase"); };
}

// The wire fixture persists the first attempt independently of the outbox and the proof.
export function outbox(kind: "offer" | "accept" | "stop", queuedAt: number, awaitingSince: number) {
  const f = fixture();
  delete f.job.talk.closedAt;
  const packet = { kind, queuedAt, awaitingSince, firstSubmitted: null as number | null };
  const submit = () => { packet.firstSubmitted ??= f.clock.read(); };
  const proof = { arrivedAt: 0, verifiedAt: null as number | null };
  function resume() {
    const start = packet.firstSubmitted ?? Math.max(packet.queuedAt, packet.awaitingSince);
    const deadline = Math.min(f.job.talk.endsAt, start + timeout);
    const confirmed = packet.firstSubmitted !== null && proof.verifiedAt !== null && proof.verifiedAt <= deadline;
    if (!confirmed && (f.clock.behind || f.clock.read() > deadline)) f.job.talk.terminal = "expired";
    if (confirmed && kind === "stop") f.job.talk.terminal = "stopped";
    return { confirmed, deadline };
  }
  return { ...f, packet, proof, submit, resume };
}

export const contradictions = ["order_conflict", "collision", "receipt"] as const;
type Signal = typeof contradictions[number] | "abort";

// The lifecycle fixture supplies authenticated messages and retains evidence in arrival order.
export function conversation(role: Job["role"]) {
  const f = fixture(role);
  delete f.job.talk.closedAt;
  const processed = new Map<number, string>();
  const pending = new Map<number, string>();
  const staged = new Map<number, string>();
  const evidence: string[] = [];
  const state = { reserved: false, stopPending: false, failed: false };
  function receive(sequence: number, hash: string, type: "turn" | "receipt" | "abort" = "turn") {
    const known = processed.get(sequence) ?? pending.get(sequence);
    if (known === hash) return "repeat";
    const highest = Math.max(0, ...processed.keys());
    const verdict = type === "abort" ? "abort" : known ? (type === "receipt" ? "receipt" : "collision") :
      sequence < highest ? "order_conflict" : "applied";
    if (verdict === "applied") {
      processed.set(sequence, hash);
      return verdict;
    }
    evidence.push(known ?? processed.get(highest)!, hash);
    if (f.job.talk.closedAt === undefined && !state.failed) {
      f.job.talk.terminal = "stopped";
      state.failed = true;
      if (verdict !== "abort" && !state.reserved && !state.stopPending && f.clock.read() <= end) f.counts.sends++;
    }
    return verdict;
  }
  function signal(kind: Signal) {
    receive(5, "high");
    if (kind === "order_conflict") return receive(4, "low");
    if (kind === "abort") return receive(6, "abort", "abort");
    return receive(5, "different", kind === "receipt" ? "receipt" : "turn");
  }
  function mark() {
    if (state.failed || !f.job.lifecycle.finalized) return;
    const start = role === "buyer" ? f.job.queuedAt! : f.job.arrivedAt!;
    const limit = Math.min(end, start + timeout + (role === "buyer" ? 30_000 : 0));
    const now = f.clock.read();
    if (now > limit) f.job.talk.terminal = "late";
    else f.job.talk.closedAt = now;
  }
  return { ...f, receive, signal, mark, state, evidence, staged, pending };
}

export async function binding() {
  const f = fixture("seller");
  const { agreementHash } = f.value;
  delete f.job.admission;
  delete f.job.boundHash;
  let retained: string | undefined;
  function complete() {
    if (f.job.talk.closedAt !== undefined && f.job.lifecycle.finalized && retained === agreementHash &&
        f.job.boundHash === agreementHash && f.clock.read() <= end) f.counts.sends++;
  }
  for (const step of ["saved", "retained", "bound", "repeat"]) {
    if (step === "retained") retained = agreementHash;
    if (step === "bound") f.job.boundHash = agreementHash;
    f.clock.restart();
    complete();
    await f.refused(f.job.boundHash ? "missing" : "commitment");
    expect(f.counts.sends).toBe(step === "repeat" ? 2 : step === "bound" ? 1 : 0);
    expect(f.job.talk.purchase).toBeUndefined();
  }
  const buyer = fixture();
  buyer.clock.wall = end - 10_000;
  await adopted(buyer);
  f.clock.wall = end + 60_000;
  f.value.live = false;
  f.job.admission = { agreementHash, admittedAt: f.clock.wall };
  f.clock.restart();
  await f.refused("missing", "commit");
  f.job.admission.agreementHash = sha256Hex("other");
  await f.refused("changed");
  f.job.admission.agreementHash = agreementHash;
  f.job.boundHash = sha256Hex("other");
  await f.refused("commitment");
  f.job.boundHash = agreementHash;
  f.host.authorized = () => false;
  await f.refused("denied");
  f.host.authorized = () => true;
  f.host.talkAllowed = () => false;
  await f.refused("denied");
  f.host.talkAllowed = () => true;
  const resolve = f.host.resolve;
  f.host.resolve = async () => ({ ok: false, code: "agreement" });
  await f.refused("agreement");
  f.host.resolve = resolve;
  await adopted(f);
  f.clock.restart();
  await adopted(f);
  expect((await f.run("commit")).ok).toBe(true);
  expect(f.counts.swaps).toBe(1);
}

export async function stopRace(role: Job["role"]) {
  for (const revision of ["lifecycle", "talk"] as const) {
    const f = fixture(role);
    const resolve = f.host.resolve;
    f.host.resolve = async (...args) => {
      const result = await resolve(...args);
      f.job[revision].revision++;
      f.job.stopped = true;
      return result;
    };
    expect(await f.run()).toEqual({ ok: false, code: "stopped" });
    expect(f.counts.swaps).toBe(0);
  }
  const f = fixture(role);
  const swap = f.host.swap;
  f.host.swap = (job, pointer, through) => {
    f.job.talk.revision++;
    f.job.stopped = true;
    return swap(job, pointer, through);
  };
  expect(await f.run()).toEqual({ ok: false, code: "stopped" });
  expect(f.job.talk.purchase).toBeUndefined();
  const won = fixture(role);
  await adopted(won);
  won.job.stopped = true;
  await won.refused("stopped");
  await won.refused("stopped", "commit");
  expect(won.job.talk.purchase).toEqual(won.pointer());
  expect(won.counts.swaps).toBe(1);
}

export async function paidWithoutCopy() {
  const f = fixture("seller");
  committed(f);
  f.value.live = false;
  f.clock.wall = sessionEnd + 1;
  f.clock.restart();
  f.counts.claims = 1;
  f.job.paid = true;
  const paid = { status: "paid", claim: f.value.agreementHash };
  delete f.job.lifecycle.finalized;
  await f.refused("missing", "deliver");
  f.job.lifecycle.finalized = structuredClone(f.agreement);
  f.job.lifecycle.finalized.terms.price = price("2.2");
  await f.refused("agreement", "deliver");
  f.job.lifecycle.finalized = structuredClone(f.agreement);
  delete f.job.liveChain;
  await f.refused("commitment", "deliver");
  f.job.liveChain = "other";
  await f.refused("commitment", "deliver");
  f.job.liveChain = "local";
  if ((await f.run("deliver")).ok) f.counts.deliveries++;
  expect(f.counts).toEqual({ swaps: 0, claims: 1, deliveries: 1, sends: 0, signatures: 0 });
  expect(paid).toEqual({ status: "paid", claim: f.value.agreementHash });
}
