import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { canonicalize } from "../../src/canonical/index.js";
import { boundOpenings, directAgreement } from "../../src/negotiate/directAgreement.js";
import type { AgreementView, StagedAgreement } from "../../src/negotiate/directAgreementConversion.js";
import type { LocalTalk } from "../../src/negotiate/directAgreementResolution.js";
import {
  createDurableRfqLifecycleClient, createInMemoryDurableRfqLifecycleStore, type DurableRfqLifecycleRecord,
} from "../../src/negotiate/durableRfqLifecycle.js";
import { createFixedPriceAgreementSigningPlan } from "../../src/negotiate/fixedPriceExchange.js";
import { deriveRfqAgreement } from "../../src/negotiate/rfqAgreement.js";
import { purchaseDeal } from "../../src/wire/purchaseDeal.js";
import { classifyPurchase } from "../../src/wire/negotiatedListing.js";
import { parseRelay } from "../../src/wire/talkRelay.js";
import { acceptedTalk, digest, generatedAt } from "../support/directAgreement.js";
import { exchangeViews, stage as message } from "../support/directAgreementExchange.js";
import { sixHours } from "../support/directAgreementExamples.js";
import { buyer as testBuyer } from "../support/negotiationTalk.js";

const { agreementHash, draft: { jobId }, signatures } = sixHours;
const request = { agreementHash };
const examples = await exchangeViews();
type State = { talk: LocalTalk; record: DurableRfqLifecycleRecord; now: number };

function saved(input: Omit<AgreementView, "purchase">): State {
  const { record, ...data } = structuredClone(input);
  const buyer = record.role === "buyer";
  const talk: LocalTalk = {
    ...data, storeVersion: 1, operationId: buyer ? "order" : jobId,
    ...(buyer ? { limits: { topPrice: "2.5" } } : { settings: { lowestPrice: "2.1" } }),
  };
  const slot = talk.signatureSlots.agreement;
  if (slot) talk.signatureSlots.agreement = { ...slot, signature: signatures[buyer ? 0 : 1]! };
  return { talk, record, now: generatedAt };
}

function closed(role: "buyer" | "seller") {
  if (role === "seller") return saved(examples.closed);
  const state = saved(examples.returning);
  state.record.inboxPacketIds.push(examples.response.packetId);
  state.record.agreement = structuredClone(examples.closed.record.agreement!);
  state.talk.closedAt = generatedAt;
  return state;
}

function restart(state: State) {
  const role = state.record.role;
  const fallback = vi.fn(() => examples.closed.record.agreement!.finalized);
  return {
    role, nowMs: () => state.now, talkAllowed: vi.fn(() => true),
    verifyAgreementContribution: vi.fn(() => "valid" as const),
    lifecycle: { load: () => ({ status: "ok" as const, record: structuredClone(state.record) }) },
    talk: { parseRelay, classifyPurchase, load: () => ({ status: "ok" as const, record: structuredClone(state.talk) }) },
    readServer: fallback, readChain: fallback,
  };
}

async function lifecycle(state: State) {
  const store = createInMemoryDurableRfqLifecycleStore();
  expect((await store.create(state.record)).status).toBe("created");
  const { role, session } = state.record;
  const effect = vi.fn((): never => { throw new Error("unexpected effect"); });
  const client = createDurableRfqLifecycleClient({
    role, store, transport: { publish: effect, reconcile: effect }, signChannelMessage: effect,
    agreementSigner: { party: session[role].primaryClaim, algorithm: "ed25519", sign: effect },
    mayCosign: effect, verifyAgreementContribution: () => "valid", nowMs: () => state.now,
    numberFloor: () => session.lastSequence, mayConfirmReply: () => false,
    firstArrival: () => state.talk.staged?.observedAt ?? null, firstSubmitted: () => null,
  });
  return { client, effect, store };
}

const resolve = (state: State) => directAgreement(restart(state), jobId, "resolve", request);

test("Seller resolution requires a response queued at or after the target time", async () => {
  const state = closed("seller");
  state.record.agreementProposal!.arrivedAt = generatedAt - 1;
  expect((await resolve(state)).ok).toBe(true);
  state.record.outbox.at(-1)!.queuedAt = generatedAt - 1;
  expect(await resolve(state)).toEqual({ ok: false, code: "changed" });
});

test("Seller encoding requires the exact saved Agreement binding", async () => {
  const state = closed("seller");
  const binding = { generation: 2, agreementHash, jobId: "other" };
  state.talk.agreementBinding = binding;
  expect(await directAgreement(restart(state), jobId, "encode", examples.response))
    .toEqual({ ok: false, code: "changed" });
});

test.each([
  ["a null session", { session: null }],
  ["an extra session field", { session: { agreementHash, jobId: "other" } }],
  ["an Agreement without its session hash", { session: { agreement: examples.closed.record.agreement!.finalized } }],
  ["an extra commitment field", { commitment: { agreementHash, pattern: "rfq", jobId: "other" } }],
] as const)("Local resolution refuses %s", async (_, change) => {
  const state = closed("seller");
  state.talk.purchase = { jobId, operationId: jobId, agreementHash };
  state.talk.session = { agreementHash };
  expect((await resolve(state)).ok).toBe(true);
  Object.assign(state.talk, change);
  expect(await resolve(state)).toEqual({ ok: false, code: "agreement" });
});

test("A retained commitment requires a purchase pointer", async () => {
  const state = closed("buyer");
  state.talk.commitment = { agreementHash, pattern: "rfq" };
  expect(await resolve(state)).toEqual({ ok: false, code: "agreement" });
});

test("A failed clock read while loading a proposal leaves the verdict open", async () => {
  const host = restart(saved(examples.waiting));
  host.nowMs = () => { throw new Error("clock unavailable"); };
  expect(await directAgreement(host, jobId, "decode", message("propose"))).toEqual({ ok: false, code: "unknown" });
});

test("Plan and both packet directions use the locked records and the seller comparison clock", async () => {
  const buyer = saved(examples.returning);
  expect(await directAgreement(restart(buyer), jobId, "plan", { generatedAt }))
    .toEqual({ ok: true, value: examples.proposal.plan });
  expect(await directAgreement(restart(buyer), jobId, "encode", examples.proposal))
    .toEqual({ ok: true, value: message("propose").bytes });
  const seller = saved({ ...examples.waiting, ...await acceptedTalk({ role: "seller", acceptedAt: generatedAt + 1 }) });
  seller.now++;
  const read = await directAgreement(restart(seller), jobId, "decode", message("propose"));
  if (!read.ok || read.refusalOnly) throw new Error("expected an eligible proposal");
  expect(read.value).toEqual(examples.proposal);
  const final = closed("seller");
  expect((await directAgreement(restart(final), jobId, "encode", examples.response)).ok).toBe(false);
  final.talk.agreementBinding = { generation: 2, agreementHash };
  expect(await directAgreement(restart(final), jobId, "encode", examples.response))
    .toEqual({ ok: true, value: message("complete").bytes });
});

test("A skewed proposal after the cutoff stays inert through lifecycle restart", async () => {
  const state = saved(examples.waiting);
  state.record.agreementSigning = "unattempted";
  const future = generatedAt + 600_001;
  const draft = deriveRfqAgreement({ ...state.record.authority, session: state.record.session, generatedAt: future });
  if (!("payeeBoundAgreementVersion" in draft)) throw new Error("expected payee binding");
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const value = Buffer.from(testBuyer.sign(Uint8Array.from(plan.signedBytes))).toString("base64url");
  state.talk.staged = message("propose", { ...draft, signatures: [{ ...signatures[0]!, value }] });
  state.talk.B = future + 330_000 - 1;
  const end = state.talk.B + 1_800_000;
  state.talk.ends = { session: end, delegation: end, command: end };
  const read = await directAgreement(restart(state), jobId, "decode", state.talk.staged!);
  if (!read.ok || !read.refusalOnly) throw new Error("expected refusal only");
  const { client, store, effect } = await lifecycle(state);
  // Clock skew stays inert: no abort draft or refusal is saved.
  const held = await client.receive(read.value);
  expect(held).not.toHaveProperty("code");
  expect(held).toMatchObject({
    status: "indeterminate",
    reason: "RFQ agreement generation time is too far from this side's clock",
  });
  const result = await store.load("seller", jobId);
  if (result.status !== "ok") throw new Error(result.status);
  expect(result.record).toEqual(state.record);
  expect(result.record.draft).toBeUndefined();
  expect(result.record.agreementProposal).toBeUndefined();
  const restored = await lifecycle({ ...state, record: result.record });
  expect(await restored.client.getStatus(jobId)).toStrictEqual({ status: "ok", record: state.record });
  expect(effect).not.toHaveBeenCalled();
});

test("Local only holds missing, corrupt, foreign and unsupported records without fallback", async () => {
  for (const role of ["buyer", "seller"] as const) {
    const state = closed(role);
    const host = restart(state);
    for (const status of ["missing", "corrupt", "unsupported", "unavailable"] as const) {
      const load = () => ({ status, reason: "held", version: 3 });
      for (const source of [{ lifecycle: { load } }, { talk: { ...host.talk, load } }]) {
        expect((await directAgreement({ ...host, ...source }, jobId, "resolve", request)).ok).toBe(false);
      }
    }
    for (const change of [
      (s: State) => { s.record.jobId = "other"; },
      (s: State) => { s.record.bindingHash = "a".repeat(64); },
      (s: State) => { s.talk.binding.jobId = "other"; },
      (s: State) => { s.talk.entry.buyer = "other"; },
      (s: State) => { s.talk.agreementApproval!.generatedAt++; },
      (s: State) => { s.talk.signatureSlots.agreement!.agreementHash = "other"; },
      (s: State) => { s.talk.openings.seller.signature.value = "other"; },
      (s: State) => { s.record.agreement!.finalized!.signatures.reverse(); },
      (s: State) => { Object.assign(s.talk, { storeVersion: 2 }); },
      (s: State) => { s.talk.ends.command++; },
      (s: State) => { delete s.record.agreement!.finalized; },
      (s: State) => { delete s.talk.closedAt; },
    ]) {
      const copy = structuredClone(state);
      change(copy);
      expect((await resolve(copy)).ok).toBe(false);
    }
    for (const input of [{ agreementHash: agreementHash.toUpperCase() }, { agreementHash: "sha256:" + agreementHash },
      { ...request, ref: "extra" }]) {
      expect(await directAgreement(host, jobId, "resolve", input)).toEqual({ ok: false, code: "invalid" });
    }
    expect(host.readChain).not.toHaveBeenCalled();
    expect(host.verifyAgreementContribution).not.toHaveBeenCalled();
  }
});

test("Local loads require lifecycle version two before reading a staged proposal", async () => {
  const state = saved(examples.waiting);
  Object.assign(state.record, { storeVersion: 1 });
  delete state.talk.staged;
  expect(await directAgreement(restart(state), jobId, "decode", message("propose")))
    .toEqual({ ok: false, code: "changed" });
});

test("The seller operation must name the job", async () => {
  const state = closed("seller");
  state.talk.operationId = "other";
  expect(await resolve(state)).toEqual({ ok: false, code: "changed" });
});

test.each(["encode", "decode"])("A purchase or commitment blocks %s before verification", async operation => {
  for (const binding of [
    { purchase: { operationId: "order", jobId, agreementHash } },
    { commitment: { agreementHash, pattern: "rfq" } },
  ]) {
    const state = saved(examples.returning);
    Object.assign(state.talk, binding);
    const host = restart(state);
    const result = operation === "encode" ? await directAgreement(host, jobId, "encode", examples.proposal)
      : await directAgreement(host, jobId, "decode", message("complete"));
    expect(result).toEqual({ ok: false, code: "changed" });
    expect(host.verifyAgreementContribution).not.toHaveBeenCalled();
  }
});

test("Decode checks lifecycle integrity before returning saved mismatch evidence", async () => {
  const state = saved(examples.returning);
  state.talk.evidence = { ...message("complete"), kind: "malformed-complete" };
  state.record.bindingHash = "a".repeat(64);
  expect(await directAgreement(restart(state), jobId, "decode", message("complete")))
    .toEqual({ ok: false, code: "changed" });
});

test("Missing read facilities and uncertain verification release no phase or live permission", async () => {
  const state = closed("buyer");
  const host = restart(state);
  for (const field of ["nowMs", "talkAllowed", "verifyAgreementContribution", "lifecycle", "talk"]) {
    const incomplete = { ...host, [field]: undefined };
    expect(await directAgreement(incomplete, jobId, "resolve", request)).toEqual({ ok: false, code: "runtime" });
  }
  for (const field of ["parseRelay", "classifyPurchase", "load"]) {
    const talk = { ...host.talk, [field]: undefined };
    expect(await directAgreement({ ...host, talk }, jobId, "resolve", request)).toEqual({ ok: false, code: "runtime" });
  }
  expect(host.verifyAgreementContribution).not.toHaveBeenCalled();
  const uncertain = { ...host, verifyAgreementContribution: () => "indeterminate" as const };
  expect(await directAgreement(uncertain, jobId, "resolve", request)).toEqual({ ok: false, code: "proof" });
  expect(host.talkAllowed).not.toHaveBeenCalled();
});

test.each(["buyer", "seller"] as const)("%s price bounds require positive canonical amounts", async role => {
  const state = closed(role);
  for (const price of ["0", "", "abc", 2, "2.30"]) {
    Object.assign(state.talk, role === "buyer" ? { limits: { topPrice: price } } : { settings: { lowestPrice: price } });
    expect(await resolve(state)).toEqual({ ok: false, code: "limits" });
  }
  delete state.talk.limits;
  delete state.talk.settings;
  expect(await resolve(state)).toEqual({ ok: false, code: "limits" });
});

test("Seller approval permits an optional floor and enforces a configured floor inclusively", async () => {
  const state = closed("seller");
  state.talk.settings = {};
  expect((await resolve(state)).ok).toBe(true);
  state.talk.settings.lowestPrice = "2.3";
  expect((await resolve(state)).ok).toBe(true);
  state.talk.settings.lowestPrice = "2.4";
  expect(await resolve(state)).toEqual({ ok: false, code: "limits" });
});

test("Decode requires a staged request with a byte array", async () => {
  const host = restart(saved(examples.returning));
  for (const input of [null, { ...message("complete"), bytes: [1] }]) {
    expect(await directAgreement(host, jobId, "decode", input as unknown as StagedAgreement))
      .toEqual({ ok: false, code: "invalid" });
  }
  expect(host.verifyAgreementContribution).not.toHaveBeenCalled();
});

test.each(["missing", "unavailable"] as const)("Verification preserves a %s record result on reload", async status => {
  const host = restart(closed("buyer"));
  const load = () => host.verifyAgreementContribution.mock.calls.length ? { status } : host.talk.load();
  const read = await directAgreement({ ...host, talk: { ...host.talk, load } }, jobId, "resolve", request);
  expect(read).toEqual({ ok: false, code: status === "missing" ? "missing" : "store" });
  expect(host.talkAllowed).not.toHaveBeenCalled();
});

test("Recheck both revisions and the clock after verification and hold repeated movement", async () => {
  for (const side of ["talk", "record"] as const) {
    const state = closed("buyer");
    const host = restart(state);
    host.verifyAgreementContribution.mockImplementationOnce(() => {
      state[side].revision++;
      state.talk.paused = true;
      return "valid";
    });
    expect(await directAgreement(host, jobId, "resolve", request)).toMatchObject({ ok: true, value: { live: false } });
    expect(host.verifyAgreementContribution.mock.calls.length).toBeGreaterThan(2);
    host.verifyAgreementContribution.mockImplementation(() => { state[side].revision++; return "valid"; });
    expect(await directAgreement(host, jobId, "resolve", request)).toEqual({ ok: false, code: "changed" });
  }
  const state = closed("buyer");
  const host = restart(state);
  host.verifyAgreementContribution.mockImplementationOnce(() => { state.now = state.talk.B + 1; return "valid"; });
  expect(await directAgreement(host, jobId, "resolve", request)).toMatchObject({ ok: true, value: { live: false } });
  expect(host.talkAllowed).not.toHaveBeenCalled();
});

test("The frozen rules context binds both openings and refuses alternate bundle hash spellings unchanged", async () => {
  const { rules } = JSON.parse(readFileSync(new URL("../fixtures/talkWire/examples.json", import.meta.url), "utf8"));
  const shared = digest(rules.context);
  expect([rules.contextHash, rules.buyerOpen.contextHash, rules.sellerOpen.contextHash]).toEqual([shared, shared, shared]);
  const [buyer, seller] = structuredClone(rules.context.parties);
  delete buyer.role;
  delete seller.role;
  const record = { jobId: rules.entry.jobId, buyerNonce: digest(rules.buyerOpen), sellerNonce: digest(rules.sellerOpen),
    session: { buyer, seller, listingPin: rules.entry.listingRef } };
  const input = { entry: rules.entry, openings: { buyer: rules.buyerOpen, seller: rules.sellerOpen } };
  expect(boundOpenings(input, record, undefined, parseRelay)).toBe(true);
  for (const role of ["buyer", "seller"] as const) {
    for (const spell of [(s: string) => "sha256:" + s, (s: string) => s.toUpperCase()]) {
      const state = closed(role);
      const party = state.record.session[role];
      const wrong = spell(party.bundleHash);
      party.bundleHash = wrong;
      expect((await resolve(state)).ok).toBe(false);
      expect(party.bundleHash).toBe(wrong);
    }
  }
});

test.each(["load", "verification", "permission"])("Resolution holds a clock rollback at %s", async step => {
  const state = closed("buyer");
  const host = restart(state);
  state.now++;
  if (step === "load") state.talk.lastClock = state.now + 1;
  if (step === "verification") host.verifyAgreementContribution.mockImplementationOnce(() => {
    state.now--;
    return "valid";
  });
  if (step === "permission") host.talkAllowed.mockImplementationOnce(() => {
    state.now--;
    return true;
  });
  expect(await directAgreement(host, jobId, "resolve", request)).toEqual({ ok: false, code: "changed" });
});

test("Buyer permission finishing after the last talk time leaves only a local read", async () => {
  const state = closed("buyer");
  const host = restart(state);
  state.now = state.talk.B;
  host.talkAllowed.mockImplementationOnce(() => { state.now++; return true; });
  expect(await directAgreement(host, jobId, "resolve", request)).toMatchObject({ ok: true, value: { live: false } });
  expect(host.talkAllowed).toHaveBeenCalledOnce();
});

test("Only a current buyer before commitment has live adoption permission", async () => {
  const state = closed("buyer");
  const host = restart(state);
  for (const change of [{ paused: true }, { stopped: true }, { terminalCause: "agreement" }]) {
    expect(await resolve({ ...state, talk: { ...state.talk, ...change } })).toMatchObject({ ok: true, value: { live: false } });
  }
  host.talkAllowed.mockReturnValueOnce(false).mockImplementationOnce(() => { throw new Error(); });
  for (let i = 0; i < 2; i++) {
    expect(await directAgreement(host, jobId, "resolve", request)).toMatchObject({ ok: true, value: { live: false } });
  }
  state.talk.limits!.topPrice = "2.1";
  expect(await resolve(state)).toEqual({ ok: false, code: "limits" });
  state.talk.limits!.topPrice = "2.5";
  expect(await resolve(state)).toMatchObject({ ok: true, value: { live: true } });
  state.talk.purchase = { jobId, operationId: state.talk.operationId, agreementHash };
  const restored = structuredClone(state);
  expect(await resolve(restored)).toMatchObject({ ok: true, value: { live: true } });
  restored.talk.commitment = { agreementHash, pattern: "rfq" };
  expect(await resolve(restored)).toMatchObject({ ok: true, value: { live: false } });
});

test("The deal reader can finish a pointed buyer adoption on restart without another swap", async () => {
  const state = closed("buyer");
  state.talk.purchase = { jobId, operationId: state.talk.operationId, agreementHash };
  const restored = structuredClone(state);
  const local = restart(restored);
  const { record, talk } = restored;
  const swap = vi.fn(() => false);
  const finalized = record.agreement?.finalized;
  if (!finalized || !("payeeBoundAgreementVersion" in finalized)) throw new Error("expected a payee-bound final");
  const result = await purchaseDeal({
    withJob: (_, run) => run(), clock: () => restored.now, authorized: () => true, talkAllowed: local.talkAllowed,
    read: () => ({
      priceTalk: true, role: "buyer", jobId, operationId: talk.operationId, authority: record.authority,
      ends: talk.ends, topPrice: talk.limits!.topPrice, preparedAt: talk.preparedAt, queuedAt: generatedAt, stopped: false,
      lifecycle: { revision: record.revision, session: record.session, finalized },
      talk: { revision: talk.revision, endsAt: talk.B, closedAt: talk.closedAt, purchase: talk.purchase },
    }),
    resolve: (id, operation, input) => directAgreement(local, id, operation, typeof input === "string" ? { agreementHash: input } : input),
    swap,
  }, jobId, agreementHash, "adopt");
  expect(result).toMatchObject({ ok: true, value: { agreementHash, live: true, agreement: record.agreement!.finalized } });
  expect(swap).not.toHaveBeenCalled();
  expect(local.readChain).not.toHaveBeenCalled();
  expect(restored).toEqual(state);
});

async function adopt(state: State, authenticatedAt?: number, stopAtSwap = false) {
  const { talk, record: { role }, now } = state;
  const result = await resolve(state);
  if (!result.ok || stopAtSwap || talk.stopped || talk.terminalCause || talk.purchase) return;
  if (role === "buyer" ? !result.value.live : authenticatedAt === undefined ||
      authenticatedAt > now || now > talk.B + 1_260_000 || talk.agreementBinding?.agreementHash !== agreementHash) return;
  talk.purchase = { jobId, operationId: talk.operationId, agreementHash: result.value.agreementHash };
  talk.revision++;
}

test.each(["buyer", "seller"] as const)("%s purchase cutoff applies at the save and leaves later reads local", async role => {
  for (const offset of [-1, 0, 1]) {
    const state = closed(role);
    const { talk } = state;
    const buyer = role === "buyer";
    state.now = talk.B + (buyer ? 0 : 1_260_000) + offset;
    if (!buyer) {
      expect(await resolve(state)).toMatchObject({ ok: true, value: { live: false } });
      await adopt(state, state.now);
      expect(talk.purchase).toBeUndefined();
      talk.agreementBinding = { agreementHash, generation: 2 };
      await adopt(state);
      expect(talk.purchase).toBeUndefined();
    }
    await adopt(state, state.now - 1, true);
    expect(talk.purchase).toBeUndefined();
    await adopt(state, state.now - 1);
    expect(Boolean(talk.purchase)).toBe(offset <= 0);
    if (!talk.purchase) continue;
    talk.commitment = { agreementHash, pattern: "rfq" };
    state.now = sixHours.draft.terms.deadline + 1;
    const host = restart(structuredClone(state));
    host.talkAllowed.mockImplementation(() => { throw new Error(); });
    expect(await directAgreement(host, jobId, "resolve", request)).toMatchObject({ ok: true, value: { live: false } });
    expect(host.talkAllowed).not.toHaveBeenCalled();
    delete state.record.agreement!.finalized;
    expect((await resolve(state)).ok).toBe(false);
    expect(talk.commitment.agreementHash).toBe(agreementHash);
  }
});

test("Buyer closure follows the final lifecycle write", async () => {
  const state = closed("buyer");
  state.now = state.talk.lastClock = state.record.updatedAt = generatedAt + 1;
  expect(await resolve(state)).toEqual({ ok: false, code: "changed" });
  state.talk.closedAt = state.now;
  expect((await resolve(state)).ok).toBe(true);
});

test.each(["buyer", "seller"] as const)("%s closure must finish within the wait even with an earlier write", async role => {
  const state = closed(role);
  const end = generatedAt + state.record.session.timeoutMs + (role === "buyer" ? 30_000 : 0);
  state.record.updatedAt = end - 1;
  state.now = state.talk.lastClock = end + 1;
  state.talk.closedAt = end;
  expect((await resolve(state)).ok).toBe(true);
  state.talk.closedAt = end + 1;
  expect(await resolve(state)).toEqual({ ok: false, code: "changed" });
});

test("An unmarked final survives restart as evidence until a timely post-write mark on either side", async () => {
  for (const role of ["buyer", "seller"] as const) {
    const state = closed(role);
    delete state.talk.closedAt;
    const end = generatedAt + (role === "buyer" ? 330_000 : 300_000);
    state.record.updatedAt = end - 1;
    state.now = end;
    const { client, effect } = await lifecycle(state);
    expect(await client.getStatus(jobId)).toMatchObject({ status: "ok", record: { agreement: { finalized: { signatures } } } });
    expect((await resolve(state)).ok).toBe(false);
    for (const reason of ["abort", "channel-failure", "stopped", "timeout", "timely"]) {
      const copy = structuredClone(state);
      copy.now = reason === "timeout" ? end + 1 : end;
      copy.talk.lastClock = copy.now;
      if (reason === "timely") copy.talk.closedAt = copy.now;
      else copy.talk.terminalCause = reason;
      copy.talk.revision++;
      const restored = structuredClone(copy);
      expect((await resolve(restored)).ok).toBe(reason === "timely");
      if (reason !== "timely") {
        await adopt(restored, end);
        expect(restored.talk.purchase).toBeUndefined();
        if (role === "seller") {
          expect((await directAgreement(restart(restored), jobId, "encode", examples.response)).ok).toBe(false);
        }
      }
      expect(restored.record.failure).toBeUndefined();
    }
    expect(effect).not.toHaveBeenCalled();
  }
});

function malformed(changes: object): StagedAgreement {
  const stage = message("complete");
  const original = JSON.parse(new TextDecoder().decode(stage.bytes));
  return { ...stage, bytes: new TextEncoder().encode(canonicalize({ ...original, ...changes })) };
}

async function decodeComplete(input: StagedAgreement, state = saved(examples.returning)) {
  state.talk.staged = input;
  return directAgreement(restart(state), jobId, "decode", input);
}

test("Only a proven seller complete may supply evidence for the unpaid ending", async () => {
  for (const change of [{ channelId: "other" }, { extra: true }, { agreement: { ...sixHours.draft, signatures: [] } }]) {
    const input = malformed(change);
    const read = await decodeComplete(input);
    if (read.ok || !read.evidence) throw new Error("expected evidence");
    const evidence = read.evidence;
    expect(evidence).toMatchObject({ kind: "malformed-complete", requireSellerSender: true, bytes: input.bytes });
    for (const sender of ["buyer", "unknown", "seller"]) {
      const keep = !evidence.requireSellerSender || sender === "seller";
      expect(keep).toBe(sender === "seller");
    }
  }
});

test("An unclear kind or mixed version leaves the completion wait open", async () => {
  for (const change of [{ kind: "other" }, { directVersion: "2" }, { canonicalChannelMessageVersion: "1" },
    { openVersion: "1" }, { channelReceiptVersion: "1" }]) {
    expect(await decodeComplete(malformed(change))).toEqual({ ok: false, code: "agreement" });
  }
  const large = { ...message("complete"), bytes: new Uint8Array(16_381) };
  expect(await decodeComplete(large)).toEqual({ ok: false, code: "size" });
});

test("A valid complete accepted first keeps the final through later bad frames and repeats", async () => {
  const state = saved(examples.returning);
  const read = await decodeComplete(message("complete"), state);
  if (!read.ok || read.refusalOnly) throw new Error("expected eligible completion");
  const { client, store, effect } = await lifecycle(state);
  expect(await client.receive(read.value)).toMatchObject({ status: "ready" });
  const result = await store.load("buyer", jobId);
  if (result.status !== "ok") throw new Error(result.status);
  state.record = result.record;
  for (const input of [malformed({ extra: true }), message("complete")]) {
    expect(await decodeComplete(input, state)).toEqual({ ok: false, code: "stopped" });
    state.talk.closedAt = state.now;
    expect(await resolve(state)).toMatchObject({ ok: true, value: { agreementHash, live: true } });
  }
  expect(effect).not.toHaveBeenCalled();
});

/** Saves what the decoder asks for, one write after the other: the evidence once, then the unpaid end. Stops after `writes` of them. */
async function endUnpaid(state: State, input: StagedAgreement, writes = Infinity) {
  const read = await decodeComplete(input, state);
  if (read.ok || !read.evidence?.saveOnceBeforeEnding) throw new Error("expected evidence");
  const { kind, bytes, label, observedAt, alreadySaved, terminalCause } = read.evidence;
  for (const change of [...(alreadySaved ? [] : [{ evidence: { kind, bytes, label, observedAt } }]), { terminalCause }]) {
    if (writes-- === 0) return read;
    Object.assign(state.talk, change);
    state.talk.revision++;
  }
  return read;
}

test("A mismatch saves bounded evidence once before ending, across interruption at either save", async () => {
  for (const crash of [0, 1, 2]) {
    const state = saved(examples.returning);
    const { revision } = state.talk;
    const input = malformed({ channelId: "other" });
    expect(await endUnpaid(state, input, crash)).toMatchObject({ evidence: { alreadySaved: false, bytes: input.bytes } });
    expect([Boolean(state.talk.evidence), Boolean(state.talk.terminalCause)]).toEqual([crash > 0, crash > 1]);
    const restarted = structuredClone(state);
    if (crash === 1) {
      expect(await decodeComplete(message("complete"), restarted)).toMatchObject({
        ok: false, code: "agreement", evidence: { alreadySaved: true, bytes: input.bytes },
      });
    }
    if (crash < 2) expect(await endUnpaid(restarted, input)).toMatchObject({ evidence: { alreadySaved: crash === 1, bytes: input.bytes } });
    expect(restarted.talk).toMatchObject({ terminalCause: "agreement", evidence: { bytes: input.bytes }, revision: revision + 2 });
    expect(restarted.record).toEqual(saved(examples.returning).record);
  }
});

test("The unpaid end signs, sends and frees nothing and cannot adopt a later valid complete", async () => {
  const state = saved(examples.returning);
  const { record, talk: { signatureSlots } } = structuredClone(state);
  expect(await endUnpaid(state, malformed({ extra: true }))).toMatchObject({ evidence: { noDirectEffects: true } });
  const restarted = structuredClone(state);
  expect(await decodeComplete(message("complete"), restarted)).toEqual({ ok: false, code: "agreement" });
  await adopt(restarted);
  expect(restarted.talk.purchase).toBeUndefined();
  expect(restarted.talk.signatureSlots).toEqual(signatureSlots);
  expect(restarted.record).toEqual(record);
  expect(restarted.record.failure).toBeUndefined();
  expect(restarted.record.agreement?.finalized).toBeUndefined();
  expect(restarted.record.agreement?.contributions).toHaveLength(1);
});
