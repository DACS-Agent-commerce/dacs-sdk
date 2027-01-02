import { expect, test, vi } from "vitest";
import { canonicalize } from "../../src/canonical/index.js";
import { decodeDirectAgreement, encodeDirectAgreement, planDirectAgreement, type DirectAgreementInputs } from "../../src/negotiate/directAgreement.js";
import { rfqLifecyclePacketId } from "../../src/negotiate/durableRfqLifecycle.js";
import { createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan } from "../../src/negotiate/fixedPriceExchange.js";
import { readNegotiationMessage } from "../../src/negotiate/negotiationMessage.js";
import { deriveRfqAgreement } from "../../src/negotiate/rfqAgreement.js";
import { applyRfqTurn, closeIfOverdue, negotiationMembers } from "../../src/negotiate/rfqSession.js";
import { acceptedTalk, checks, generatedAt } from "../support/directAgreement.js";
import { sixHours } from "../support/directAgreementExamples.js";
import { conversionChecks, evidenceOf, exchangeViews, stage } from "../support/directAgreementExchange.js";
import { packetOf } from "../support/negotiationConnection.js";
import { agreementSigner, buyer, NOW, seller } from "../support/negotiationTalk.js";

const request = { generatedAt };
function agreed(input: DirectAgreementInputs) {
  const result = planDirectAgreement(checks(), input, request);
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

function cap(input: DirectAgreementInputs, B: number) {
  input.B = B;
  for (const name of Object.keys(input.ends) as (keyof typeof input.ends)[]) input.ends[name] = B + 1_800_000;
}

async function savedProposal(arrivedAt: number) {
  const input = await acceptedTalk({ role: "seller" });
  const { record } = input;
  const plan = agreed(await acceptedTalk());
  const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, "buyer", agreementSigner(buyer));
  const packet = {
    packetVersion: "1" as const, kind: "agreement-proposal" as const,
    jobId: record.jobId, channelId: record.channelId, sender: buyer.claim, recipient: seller.claim, plan, buyerContribution,
  };
  record.updatedAt = arrivedAt;
  record.agreementProposal = { packet: { ...packet, packetId: rfqLifecyclePacketId(packet) }, arrivedAt };
  delete input.firstArrival;
  return input;
}

test("Strict end waits at preparation and retains one target across restarts", async () => {
  const input = await acceptedTalk({ seconds: 3600, acceptedAt: NOW });
  const before = structuredClone(input);
  expect(planDirectAgreement(checks(NOW), input, { generatedAt: NOW })).toEqual({ ok: false, code: "waiting" });
  expect(input).toStrictEqual(before);
  const { authority, session } = input.record;
  const { agreementHash } = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, generatedAt: NOW }));
  const reviewTarget = { generatedAt: NOW, agreementHash };
  expect(planDirectAgreement(checks(NOW), { ...input, reviewTarget }, { generatedAt: NOW }))
    .toEqual({ ok: false, code: "agreement" });
  const time = { generatedAt: NOW + 1 };
  const result = planDirectAgreement(checks(NOW + 1), input, time);
  if (!result.ok) throw new Error(result.code);
  expect(result.value.draft.terms.deadline).toBe(input.ends.session + 1);
  const target = { ...time, agreementHash: result.value.agreementHash };
  const reviewed = { ...input, reviewTarget: target };
  const reserved = { ...reviewed, signatureSlots: { agreement: target }, agreementApproval: target };
  for (const saved of [reviewed, reserved]) {
    const restarted = structuredClone(saved);
    expect(planDirectAgreement(checks(NOW + 2), restarted, time)).toStrictEqual(result);
    expect(planDirectAgreement(checks(NOW + 2), restarted, { generatedAt: NOW + 2 })).toEqual({
      ok: false, code: "agreement",
    });
  }
  const incomplete: DirectAgreementInputs = structuredClone(reserved);
  incomplete.signatureSlots.agreement = { ...target, generatedAt: NOW };
  expect(planDirectAgreement(checks(NOW + 2), incomplete, time)).toEqual({ ok: false, code: "agreement" });
  delete incomplete.agreementApproval;
  expect(planDirectAgreement(checks(NOW + 2), incomplete, time)).toEqual({ ok: false, code: "missing" });
});

test("Each buyer end and each seller end must agree and precede delivery", async () => {
  const options = { seconds: 3600, acceptedAt: NOW };
  const time = { generatedAt: NOW + 1 };
  const result = planDirectAgreement(checks(time.generatedAt), await acceptedTalk(options), time);
  if (!result.ok) throw new Error(result.code);
  const candidate = result.value;
  const deadline = candidate.draft.terms.deadline;
  for (const role of ["buyer", "seller"] as const) {
    const input = await acceptedTalk({ role, ...options });
    if (role === "seller") {
      input.candidate = candidate;
      input.firstArrival = NOW;
      expect(input.ends).not.toHaveProperty("approval");
    }
    const times = Object.keys(input.ends) as (keyof typeof input.ends)[];
    for (const offset of [-1, 0, 1]) {
      const end = deadline - offset;
      input.B = end - 1_800_000;
      for (const name of times) input.ends[name] = end;
      const gate = checks(time.generatedAt);
      const compare = vi.spyOn(gate, "strictlyBefore");
      const result = planDirectAgreement(gate, structuredClone(input), time);
      expect(result.ok, role).toBe(offset === 1);
      if (!result.ok) expect(result.code).toBe("agreement");
      if (result.ok) {
        expect(compare).toHaveBeenCalledTimes(role === "buyer" ? 4 : 3);
        expect(result.value).toStrictEqual(candidate);
      }
    }
    for (const name of times) {
      for (const change of [-1, 1, 2]) {
        const copy = structuredClone(input);
        copy.ends[name] = deadline - 1 + change;
        expect(planDirectAgreement(checks(time.generatedAt), copy, time), name).toEqual({ ok: false, code: "agreement" });
      }
      const missing = structuredClone(input);
      delete missing.ends[name];
      const code = name === "approval" ? "missing" : "agreement";
      expect(planDirectAgreement(checks(time.generatedAt), missing, time), name).toEqual({ ok: false, code });
    }
  }
});

test("Seller comparison preserves the buyer generation time across delayed confirmation", async () => {
  const candidate = agreed(await acceptedTalk());
  const later = generatedAt + 1;
  const input = await acceptedTalk({ role: "seller", acceptedAt: later });
  input.candidate = candidate;
  const gate = checks(later);
  expect(planDirectAgreement(gate, input, request)).toEqual({ ok: true, value: candidate });
  delete gate.deriveRfqAgreementForComparison;
  expect(planDirectAgreement(gate, input, request)).toEqual({ ok: false, code: "runtime" });
  const local = await acceptedTalk({ acceptedAt: later });
  expect(planDirectAgreement(checks(later), local, request)).toEqual({ ok: false, code: "agreement" });
  const early = await acceptedTalk({ role: "seller" });
  early.candidate = candidate;
  expect(planDirectAgreement(checks(generatedAt - 1), early, request)).toEqual({ ok: false, code: "waiting" });
});

test("Planning rechecks admission, local stops and clock bounds on the saved target", async () => {
  const input = await acceptedTalk();
  const plan = agreed(input);
  input.agreementApproval = { ...request, agreementHash: plan.agreementHash };
  const attempt = (patch: Partial<DirectAgreementInputs>, gate = checks()) =>
    planDirectAgreement(gate, structuredClone({ ...input, ...patch }), request);
  expect(attempt({}, { ...checks(), talkAllowed: () => false })).toEqual({ ok: false, code: "denied" });
  for (const name of ["strictlyBefore", "nowMs", "talkAllowed", "classifyPurchase", "parseRelay"] as const) {
    const gate = checks();
    Reflect.deleteProperty(gate, name);
    expect(attempt({}, gate)).toEqual({ ok: false, code: "runtime" });
  }
  for (const [patch, code] of [
    [{ paused: true }, "paused"], [{ stopped: true }, "stopped"], [{ closedAt: generatedAt }, "stopped"],
    [{ paused: true, stopped: true }, "stopped"], [{ paused: true, terminalCause: "late" }, "late"],
    [{ stopped: true, terminalCause: "agreement" }, "agreement"], [{ terminalCause: "timeout" }, "expired"],
    [{ terminalCause: "order_conflict" }, "order_conflict"], [{ terminalCause: "number_conflict" }, "number_conflict"],
    [{ lastClock: generatedAt + 1 }, "changed"], [{ B: Number.MAX_SAFE_INTEGER }, "changed"],
  ] as const) {
    expect(attempt(patch)).toEqual({ ok: false, code });
  }
  const unavailable = () => { throw new Error("Unavailable"); };
  expect(attempt({}, { ...checks(), nowMs: unavailable })).toEqual({ ok: false, code: "changed" });
  for (const name of ["talkAllowed", "classifyPurchase", "strictlyBefore"] as const) {
    expect(attempt({}, { ...checks(), [name]: unavailable })).toEqual({ ok: false, code: "proof" });
  }
  const last = input.record.session.awaitingSince + input.record.session.timeoutMs;
  expect(attempt({}, checks(last))).toEqual({ ok: true, value: plan });
  expect(attempt({}, checks(last + 1))).toEqual({ ok: false, code: "expired" });
  expect(attempt({}, checks(Number.MAX_SAFE_INTEGER))).toEqual({ ok: false, code: "changed" });
  const B = generatedAt + input.record.session.timeoutMs + 30_000;
  const end = B + 1_800_000;
  const cut = { B, ends: { session: end, delegation: end, command: end, approval: end } };
  expect(attempt(cut)).toEqual({ ok: true, value: plan });
  expect(attempt(cut, checks(generatedAt + 1))).toEqual({ ok: false, code: "late" });
});

test("A staged arrival starts review even when the accept is confirmed later", async () => {
  const input = await acceptedTalk({ role: "seller", acceptedAt: NOW + 290_000 });
  input.candidate = agreed(await acceptedTalk());
  const attempt = (firstArrival: number | null, now = NOW + 310_000) =>
    planDirectAgreement(checks(now), { ...input, firstArrival }, request);
  expect(attempt(NOW + 10_000)).toEqual({ ok: true, value: input.candidate });
  expect(attempt(NOW + 10_000, NOW + 310_001)).toEqual({ ok: false, code: "expired" });
  expect(attempt(NOW + 590_001, NOW + 590_001)).toEqual({ ok: false, code: "expired" });
  expect(attempt(null)).toEqual({ ok: false, code: "missing" });
  delete input.firstArrival;
  expect(planDirectAgreement(checks(NOW + 310_000), input, request)).toEqual({ ok: false, code: "missing" });
  for (const bad of [NOW - 1, NOW + 310_001, NOW + 0.5]) {
    expect(attempt(bad)).toEqual({ ok: false, code: "changed" });
  }
});

test("Saved arrival governs review through its last millisecond and wins a tie with the talk end", async () => {
  const input = await savedProposal(NOW + 280_000);
  const end = NOW + 580_000;
  const proposal = input.record.agreementProposal!;
  input.firstArrival = NOW + 290_000;
  for (const offset of [0, 1, -1]) {
    cap(input, end + offset);
    const last = Math.min(input.B, end);
    expect(planDirectAgreement(checks(last), input, request)).toEqual({ ok: true, value: proposal.packet.plan });
    const code = offset < 0 ? "late" : "expired";
    expect(planDirectAgreement(checks(Math.max(input.B, end) + 1), input, request)).toEqual({ ok: false, code });
  }
});

test("Replaying a proposal requires its exact saved plan and a reserved approval for a contribution", async () => {
  const input = await savedProposal(generatedAt);
  const { plan, buyerContribution } = input.record.agreementProposal!.packet;
  expect(planDirectAgreement(checks(generatedAt + 1), input, { generatedAt: generatedAt + 1 }))
    .toEqual({ ok: false, code: "agreement" });
  input.record.agreement = { plan, contributions: [buyerContribution] };
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "missing" });
  input.agreementApproval = { ...request, agreementHash: plan.agreementHash };
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: true, value: plan });
});

test("Seller skew is measured at arrival in both directions before waiting for a future draft", async () => {
  const input = await acceptedTalk({ role: "seller", timeoutSec: 900 });
  const { authority, session } = input.record;
  for (const skew of [600_001, 600_000, 599_999, -599_999, -600_000, -600_001]) {
    const time = { generatedAt: generatedAt + Math.max(skew, 0) };
    input.firstArrival = time.generatedAt - skew;
    input.candidate = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, ...time }));
    const result = planDirectAgreement(checks(input.firstArrival), input, time);
    if (Math.abs(skew) > 600_000) expect(result).toEqual({ ok: false, code: "expired" });
    else if (skew > 0) expect(result).toEqual({ ok: false, code: "waiting" });
    else {
      expect(result).toEqual({ ok: true, value: input.candidate });
      expect(planDirectAgreement(checks(input.firstArrival + 10_000), input, time)).toEqual(result);
    }
  }
  input.candidate = { ...input.candidate!, planHash: "a".repeat(64) };
  expect(planDirectAgreement(checks(input.firstArrival!), input, request)).toEqual({ ok: false, code: "agreement" });
});

test("Buyer approval uses the saved generation time and the first end reached", async () => {
  const input = await acceptedTalk({ timeoutSec: 900 });
  const plan = agreed(input);
  input.agreementApproval = { ...request, agreementHash: plan.agreementHash };
  const attempt = (now: number) => planDirectAgreement(checks(now), input, request);
  expect(attempt(generatedAt - 1)).toEqual({ ok: false, code: "agreement" });
  expect(attempt(generatedAt + 600_000)).toEqual({ ok: true, value: plan });
  expect(attempt(generatedAt + 600_001)).toEqual({ ok: false, code: "expired" });
  const { awaitingSince, timeoutMs } = input.record.session;
  const firstEnd = awaitingSince + timeoutMs;
  for (const offset of [1, 0, -1]) {
    cap(input, firstEnd + offset + timeoutMs + 30_000);
    expect(attempt(firstEnd + 2)).toEqual({ ok: false, code: offset > 0 ? "expired" : "late" });
  }
});

test("Listing validity includes generation and the instant of signing", async () => {
  const validity = { notBefore: NOW, notAfter: generatedAt };
  const peer = await acceptedTalk({ role: "seller", validity });
  const { authority, session } = peer.record;
  peer.candidate = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, generatedAt }));
  expect(planDirectAgreement(checks(), peer, request).ok).toBe(true);
  expect(planDirectAgreement(checks(generatedAt + 1), peer, request)).toEqual({ ok: false, code: "agreement" });
  const gate = checks();
  const derive = vi.spyOn(gate, "deriveRfqAgreementForComparison");
  for (const time of [NOW - 1, generatedAt + 1]) {
    expect(planDirectAgreement(gate, peer, { generatedAt: time })).toEqual({ ok: false, code: "agreement" });
  }
  expect(derive).not.toHaveBeenCalled();
});

test("Buyer preparation bounds the common end by the purchase, delivery and Listing limits", async () => {
  const input = await acceptedTalk();
  delete input.preparedAt;
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "missing" });
  input.preparedAt = NOW + 1;
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "changed" });
  for (const [options, duration] of [
    [{}, 7_200_000], [{ seconds: 3600 }, 3_600_000],
    [{ validity: { notBefore: NOW, notAfter: NOW + 5_000_000 } }, 5_000_000],
  ] as const) {
    const talk = await acceptedTalk(options);
    cap(talk, NOW + duration - 1_800_000);
    expect(planDirectAgreement(checks(), talk, request).ok).toBe(true);
    cap(talk, talk.B + 1);
    expect(planDirectAgreement(checks(), talk, request)).toEqual({ ok: false, code: "agreement" });
  }
});

test("Unsafe delivery and signing clock arithmetic holds the job", async () => {
  const input = await acceptedTalk({ validity: { notBefore: NOW } });
  const last = Number.MAX_SAFE_INTEGER - 1;
  expect(planDirectAgreement(checks(), input, { generatedAt: last })).toEqual({ ok: false, code: "changed" });
  expect(planDirectAgreement(checks(last), input, request)).toEqual({ ok: false, code: "changed" });
});

test("A missing proposal waits through the earlier of the accept wait and the seller cutoff", async () => {
  const input = await acceptedTalk({ role: "seller" });
  delete input.firstArrival;
  const { awaitingSince, timeoutMs } = input.record.session;
  const end = awaitingSince + timeoutMs;
  for (const offset of [0, -1, 1]) {
    cap(input, end + offset);
    expect(planDirectAgreement(checks(Math.min(end, input.B)), input, request)).toEqual({ ok: false, code: "waiting" });
    expect(planDirectAgreement(checks(Math.max(end, input.B) + 1), input, request))
      .toEqual({ ok: false, code: offset < 0 ? "late" : "expired" });
  }
});

test("An open buyer waits for a peer or for confirmation of its own accept", async () => {
  const input = await acceptedTalk();
  const { record } = input;
  record.transcript.pop();
  record.session.status = "open";
  record.session.lastSequence = 2;
  record.session.lastMessageHash = record.transcript.at(-1)!.messageHash;
  delete record.session.agreed;
  for (const state of ["pending", "indeterminate"] as const) {
    record.outbox.at(-1)!.state = state;
    expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "unconfirmed" });
  }
  record.outbox.pop();
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "waiting" });
});

test("Elapsed waits and saved timeout failures precede a pause", async () => {
  const input = await acceptedTalk();
  input.paused = true;
  const { record } = input;
  const end = record.session.awaitingSince + record.session.timeoutMs + 1;
  record.updatedAt = end;
  record.failure = { failureVersion: "1", class: "timeout", recordedAt: end, reason: "timeout" };
  expect(planDirectAgreement(checks(end), input, request)).toEqual({ ok: false, code: "expired" });
  delete record.failure;
  record.session = closeIfOverdue(record.session, end);
  expect(planDirectAgreement(checks(end), input, request)).toEqual({ ok: false, code: "expired" });
});

test("A reserved stop, pending stop or authenticated abort ends planning", async () => {
  const input = await acceptedTalk();
  const { record } = input;
  record.numberGiven = 4;
  record.draft = {
    canonicalChannelMessageVersion: "1", channelId: record.channelId, sequence: 4, sender: buyer.claim,
    sentAt: NOW, type: "abort", body: { rfqBodyVersion: "1", reason: "withdrawn" },
  };
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "stopped" });
  delete record.draft;
  const packet = packetOf(record.channelId, buyer, "abort", 4, { reason: "withdrawn" });
  record.outbox.push({ packet, state: "pending", attempts: 1, queuedAt: generatedAt, updatedAt: generatedAt });
  record.updatedAt = generatedAt;
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "stopped" });
  const read = readNegotiationMessage(Buffer.from(packet.message, "base64url"), record.channelId, negotiationMembers(record.session));
  if (read.decision !== "pass") throw new Error("Expected an abort");
  record.outbox.at(-1)!.state = "acknowledged";
  record.transcript.push({ sequence: 4, message: packet.message, messageHash: read.messageHash });
  record.session = applyRfqTurn(record.session, read.message, read.messageHash, generatedAt);
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "stopped" });
});

test("Only a marked final with a matching live seller binding releases complete across restarts", async () => {
  const { waiting, closed, response } = await exchangeViews();
  const host = conversionChecks();
  const restart = (view: typeof closed, gate = host) => encodeDirectAgreement(gate, structuredClone(view), response);
  const binding = vi.fn(host.sellerBinding!);
  const unmarked = structuredClone(closed);
  delete unmarked.closedAt;
  for (const saved of [waiting, unmarked]) {
    expect(await restart(saved, { ...host, sellerBinding: binding })).toEqual({ ok: false, code: "missing" });
  }
  expect(binding).not.toHaveBeenCalled();
  expect(await restart(closed, { ...host, sellerBinding: undefined })).toEqual({ ok: false, code: "runtime" });
  for (const bound of [null, { generation: 1, agreementHash: response.packetId },
    { generation: 2, agreementHash: response.packetId }, { generation: 1, agreementHash: closed.agreementApproval!.agreementHash }]) {
    expect(await restart(closed, { ...host, sellerBinding: () => bound })).toEqual({ ok: false, code: "changed" });
  }
  const exact = { ok: true, value: stage("complete").bytes };
  expect(await restart(closed, { ...host, sellerBinding: binding })).toStrictEqual(exact);
  expect(binding).toHaveBeenCalledWith(closed.record.jobId);
  expect(await restart(closed, conversionChecks(closed.B))).toStrictEqual(exact);
  expect(await restart(closed, conversionChecks(closed.B + 1))).toEqual({ ok: false, code: "late" });
  const late = generatedAt + closed.record.session.timeoutMs + 1;
  expect(await restart({ ...closed, closedAt: late, lastClock: late }, conversionChecks(late)))
    .toEqual({ ok: false, code: "changed" });
  closed.record.inboxPacketIds.pop();
  binding.mockClear();
  const verify = vi.fn(host.verifyAgreementContribution);
  expect(await restart(closed, { ...host, sellerBinding: binding, verifyAgreementContribution: verify }))
    .toStrictEqual({ ok: false, code: "changed" });
  expect(binding).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
});

test("Verification rechecks both revisions, permission and the original buyer wait before release", async () => {
  const { returning } = await exchangeViews();
  const input = stage("complete");
  const end = generatedAt + returning.record.session.timeoutMs + 30_000;
  expect((await decodeDirectAgreement(conversionChecks(end), returning, input)).ok).toBe(true);
  for (const change of ["talk", "lifecycle", "permission", "clock"]) {
    const saved = structuredClone(returning);
    let allowed = true, now = end;
    const host = conversionChecks();
    host.nowMs = () => now;
    host.talkAllowed = () => allowed;
    host.verifyAgreementContribution = async ({ role }): Promise<"valid"> => {
      if (role === "seller") {
        if (change === "talk") saved.revision++;
        if (change === "lifecycle") saved.record.revision++;
        if (change === "permission") allowed = false;
        if (change === "clock") now++;
      }
      return "valid";
    };
    expect(await decodeDirectAgreement(host, saved, input), change).toEqual({ ok: false,
      code: change === "clock" ? "expired" : change === "permission" ? "denied" : "changed" });
  }
});

test("A saved ending or a missing buyer reservation holds conversion on restart", async () => {
  const { returning, proposal } = await exchangeViews();
  const host = conversionChecks();
  const input = stage("complete");
  const ended = { ...returning, terminalCause: "agreement" };
  expect(await decodeDirectAgreement(host, ended, input)).toEqual({ ok: false, code: "stopped" });
  expect(await encodeDirectAgreement(host, { ...returning, stopped: true }, proposal)).toEqual({ ok: false, code: "stopped" });
  const unsigned = { ...returning, signatureSlots: {} };
  expect(await encodeDirectAgreement(host, unsigned, proposal)).toEqual({ ok: false, code: "missing" });
  delete returning.agreementApproval;
  expect(await decodeDirectAgreement(host, returning, input)).toEqual({ ok: false, code: "missing" });
});

test("Local check errors during decode and encode do not report a peer mismatch", async () => {
  const { returning, closed, response } = await exchangeViews();
  const input = stage("complete");
  const throwingTalk = { ...conversionChecks(), talkAllowed: () => { throw new Error("offline"); } };
  const talkRes = await decodeDirectAgreement(throwingTalk, returning, input);
  expect(talkRes).toEqual({ ok: false, code: "unknown" });
  expect(evidenceOf(talkRes)).toBeUndefined();
  const throwingClock = { ...conversionChecks(), nowMs: () => { throw new Error("clock"); } };
  const clockRes = await decodeDirectAgreement(throwingClock, returning, input);
  expect(clockRes).toEqual({ ok: false, code: "changed" });
  expect(evidenceOf(clockRes)).toBeUndefined();
  const throwingBinding = { ...conversionChecks(), sellerBinding: () => { throw new Error("store"); } };
  expect(await encodeDirectAgreement(throwingBinding, closed, response)).toEqual({ ok: false, code: "store" });
  const verify = vi.fn(() => "valid" as const);
  const badBinding = { ...conversionChecks(), sellerBinding: () => null, verifyAgreementContribution: verify };
  expect(await encodeDirectAgreement(badBinding, closed, response)).toEqual({ ok: false, code: "changed" });
  expect(verify).not.toHaveBeenCalled();
  const changed = structuredClone(closed);
  let calls = 0;
  const midBinding = {
    ...conversionChecks(),
    sellerBinding: () => ++calls === 1
      ? { agreementHash: closed.agreementApproval!.agreementHash, generation: 2 }
      : { agreementHash: closed.agreementApproval!.agreementHash, generation: 3 },
  };
  expect(await encodeDirectAgreement(midBinding, changed, response)).toEqual({ ok: false, code: "changed" });
});

test("Buyer and seller waits distinguish queue base, tie with B, and closedAt bounds", async () => {
  const { waiting, returning, closed, proposal, response } = await exchangeViews();
  const queued = generatedAt + 20_000;
  const queuedView = structuredClone(returning);
  const queuedEntry = queuedView.record.outbox[queuedView.record.outbox.length - 1]!;
  queuedEntry.queuedAt = queued;
  queuedEntry.updatedAt = queued;
  queuedView.record.updatedAt = queued;
  queuedView.lastClock = queued;
  const buyerEnd = queued + queuedView.record.session.timeoutMs + 30_000;
  const staged = { ...stage("complete"), observedAt: buyerEnd };
  queuedView.staged = staged;
  expect((await decodeDirectAgreement(conversionChecks(buyerEnd), queuedView, staged)).ok).toBe(true);
  expect(await decodeDirectAgreement(conversionChecks(buyerEnd + 1), queuedView, staged))
    .toEqual({ ok: false, code: "expired" });
  const buyerTie = structuredClone(queuedView);
  buyerTie.B = buyerEnd;
  buyerTie.ends = { session: buyerEnd + 1_800_000, delegation: buyerEnd + 1_800_000, command: buyerEnd + 1_800_000, approval: buyerEnd + 1_800_000 };
  expect(await decodeDirectAgreement(conversionChecks(buyerEnd + 1), buyerTie, staged))
    .toEqual({ ok: false, code: "expired" });
  const pastF = structuredClone(returning);
  pastF.B = generatedAt + pastF.record.session.timeoutMs + 30_000;
  const pastFEnd = pastF.B + 1_800_000;
  pastF.ends = { session: pastFEnd, delegation: pastFEnd, command: pastFEnd, approval: pastFEnd };
  expect((await encodeDirectAgreement(conversionChecks(pastF.B), pastF, proposal)).ok).toBe(true);
  const queuedAfterF = structuredClone(pastF);
  const lateQueueEntry = queuedAfterF.record.outbox[queuedAfterF.record.outbox.length - 1]!;
  lateQueueEntry.queuedAt = generatedAt + 1;
  lateQueueEntry.updatedAt = generatedAt + 1;
  queuedAfterF.record.updatedAt = generatedAt + 1;
  queuedAfterF.lastClock = generatedAt + 1;
  expect(await encodeDirectAgreement(conversionChecks(generatedAt + 1), queuedAfterF, proposal))
    .toEqual({ ok: false, code: "late" });
  const badClosed = structuredClone(closed);
  const badClosedEntry = badClosed.record.outbox[badClosed.record.outbox.length - 1]!;
  badClosedEntry.queuedAt = generatedAt + 5;
  badClosedEntry.updatedAt = generatedAt + 5;
  badClosed.record.updatedAt = generatedAt + 5;
  badClosed.lastClock = generatedAt + 5;
  expect(await encodeDirectAgreement(conversionChecks(generatedAt + 5), badClosed, response))
    .toEqual({ ok: false, code: "changed" });
  const futureClosed = structuredClone(closed);
  futureClosed.closedAt = generatedAt + 10;
  expect(await encodeDirectAgreement(conversionChecks(generatedAt + 10), futureClosed, response))
    .toEqual({ ok: false, code: "changed" });
  const maxClosed = structuredClone(closed);
  const closedLimit = generatedAt + closed.record.session.timeoutMs;
  maxClosed.closedAt = closedLimit;
  maxClosed.lastClock = closedLimit;
  expect((await encodeDirectAgreement(conversionChecks(closedLimit), maxClosed, response)).ok).toBe(true);
  const sellerWait = structuredClone(waiting);
  const acceptEnd = sellerWait.record.session.awaitingSince + sellerWait.record.session.timeoutMs;
  const acceptStaged = { ...stage("propose"), observedAt: acceptEnd };
  sellerWait.staged = acceptStaged;
  expect((await decodeDirectAgreement(conversionChecks(acceptEnd), sellerWait, acceptStaged)).ok).toBe(true);
  expect(await decodeDirectAgreement(conversionChecks(acceptEnd + 1), sellerWait, acceptStaged))
    .toEqual({ ok: false, code: "expired" });
  const sellerTie = structuredClone(waiting);
  const tieArrived = generatedAt + 30_000;
  const sellerEnd = tieArrived + sellerTie.record.session.timeoutMs;
  sellerTie.record.agreementProposal = { packet: proposal, arrivedAt: tieArrived };
  sellerTie.record.updatedAt = tieArrived;
  sellerTie.lastClock = tieArrived;
  sellerTie.B = sellerEnd;
  sellerTie.ends = { session: sellerEnd + 1_800_000, delegation: sellerEnd + 1_800_000, command: sellerEnd + 1_800_000 };
  const sellerStaged = { ...stage("propose"), observedAt: sellerEnd };
  sellerTie.staged = sellerStaged;
  expect((await decodeDirectAgreement(conversionChecks(sellerEnd), sellerTie, sellerStaged)).ok).toBe(true);
  expect(await decodeDirectAgreement(conversionChecks(sellerEnd + 1), sellerTie, sellerStaged))
    .toEqual({ ok: false, code: "expired" });
  const sellerBFirst = structuredClone(sellerTie);
  sellerBFirst.record.agreementProposal!.arrivedAt = tieArrived + 1;
  sellerBFirst.record.updatedAt = tieArrived + 1;
  sellerBFirst.lastClock = tieArrived + 1;
  expect(await decodeDirectAgreement(conversionChecks(sellerEnd + 1), sellerBFirst, sellerStaged))
    .toEqual({ ok: false, code: "late" });
  expect(await decodeDirectAgreement(conversionChecks(), { ...returning, paused: true }, stage("complete")))
    .toEqual({ ok: false, code: "paused" });
  expect(await decodeDirectAgreement(conversionChecks(), { ...returning, purchase: { jobId: "j" } }, stage("complete")))
    .toEqual({ ok: false, code: "changed" });
  const missingGen = structuredClone(closed);
  delete missingGen.generation;
  expect(await encodeDirectAgreement(conversionChecks(), missingGen, response)).toEqual({ ok: false, code: "changed" });
  const finalized = structuredClone(returning);
  finalized.record.agreement!.finalized = { ...sixHours.draft, signatures: sixHours.signatures };
  expect(await decodeDirectAgreement(conversionChecks(), finalized, stage("complete")))
    .toEqual({ ok: false, code: "stopped" });
  const badArrival = { ...stage("propose"), observedAt: waiting.record.createdAt - 1 };
  expect(await decodeDirectAgreement(conversionChecks(), { ...waiting, staged: badArrival }, badArrival))
    .toEqual({ ok: false, code: "changed" });
});

test("Badly formed complete returns mismatch evidence once and preserves state across restarts", async () => {
  const { returning } = await exchangeViews();
  const host = conversionChecks();
  const base = {
    directVersion: "1",
    channelId: sixHours.draft.derivedFromChannel!.subnet,
    kind: "complete" as const,
    agreement: { ...sixHours.draft, signatures: sixHours.signatures },
  };
  const makeStaged = (value: unknown) => ({
    kind: "complete" as const,
    bytes: new TextEncoder().encode(canonicalize(value)),
    label: "e".repeat(64),
    observedAt: generatedAt,
  });
  const malformedCases = [
    ["channelId", { ...base, channelId: "a".repeat(64) }],
    ["zero-sigs", { ...base, agreement: { ...base.agreement, signatures: [] } }],
    ["one-sig", { ...base, agreement: { ...base.agreement, signatures: base.agreement.signatures.slice(0, 1) } }],
    ["three-sigs", { ...base, agreement: { ...base.agreement, signatures: [...base.agreement.signatures, base.agreement.signatures[1]] } }],
    ["extra-field", { ...base, extra: true }],
    ["missing-agreement", { directVersion: "1", channelId: base.channelId, kind: "complete" }],
  ] as const;

  for (const [name, payload] of malformedCases) {
    const staged = makeStaged(payload);
    const result = await decodeDirectAgreement(host, { ...returning, staged }, staged);
    expect(result, name).toMatchObject({
      ok: false,
      code: "agreement",
      evidence: {
        kind: "malformed-complete",
        bytes: staged.bytes,
        label: staged.label,
        observedAt: staged.observedAt,
        terminalCause: "agreement",
        saveOnceBeforeEnding: true,
        alreadySaved: false,
        requireSellerSender: true,
        noDirectEffects: true,
      },
    });
  }

  for (const [name, payload] of [
    ["own-propose", { ...base, kind: "propose", agreement: { ...base.agreement, signatures: base.agreement.signatures.slice(0, 1) } }],
    ["wrong-version", { ...base, directVersion: "2" }],
    ["missing-kind", { directVersion: "1", channelId: base.channelId, agreement: base.agreement }],
    ["turn-version", { ...base, canonicalChannelMessageVersion: "1" }],
    ["open-version", { ...base, openVersion: "1" }],
    ["receipt-version", { ...base, channelReceiptVersion: "1" }],
  ] as const) {
    const staged = makeStaged(payload);
    const result = await decodeDirectAgreement(host, { ...returning, staged }, staged);
    expect(result, name).toEqual({ ok: false, code: "agreement" });
    expect(evidenceOf(result), name).toBeUndefined();
  }

  const bad = makeStaged({ ...base, extra: true });
  const oversize = { ...bad, bytes: new Uint8Array(16_381) };
  expect(await decodeDirectAgreement(host, { ...returning, staged: oversize }, oversize))
    .toEqual({ ok: false, code: "size" });

  // Stand-in for the relay opening step and buyer talk duties for a badly formed complete.
  const apply = async (view: typeof returning, sender: "seller" | "self" | "unknown", staged: ReturnType<typeof makeStaged>) => {
    const effects = { signed: 0, sent: 0, freed: 0 };
    if (sender !== "seller") return { status: "ignored" as const, view, effects };
    const res = await decodeDirectAgreement(host, { ...view, staged }, staged);
    if (!res.ok && res.code === "agreement" && res.evidence) {
      const next = structuredClone(view);
      if (!next.evidence && !res.evidence.alreadySaved) {
        next.evidence = { kind: res.evidence.kind, bytes: res.evidence.bytes, label: res.evidence.label, observedAt: res.evidence.observedAt };
      }
      next.terminalCause = res.evidence.terminalCause;
      return { status: "ended" as const, view: next, effects, evidence: res.evidence };
    }
    return { status: "unchanged" as const, view, effects, result: res };
  };

  for (const sender of ["self", "unknown"] as const) {
    const out = await apply(returning, sender, bad);
    expect(out.status, sender).toBe("ignored");
    expect(out.view.evidence, sender).toBeUndefined();
    expect(out.view.terminalCause, sender).toBeUndefined();
    expect(out.effects).toEqual({ signed: 0, sent: 0, freed: 0 });
  }

  const afterValid = structuredClone(returning);
  afterValid.record.agreement!.finalized = { ...sixHours.draft, signatures: sixHours.signatures };
  afterValid.closedAt = generatedAt;
  const validRes = await apply(afterValid, "seller", bad);
  expect(validRes.status).toBe("unchanged");
  expect(validRes.result).toEqual({ ok: false, code: "stopped" });
  expect(validRes.view.evidence).toBeUndefined();
  expect(validRes.view.terminalCause).toBeUndefined();

  const first = await apply(returning, "seller", bad);
  expect(first.status).toBe("ended");
  expect(first.view.evidence).toBeDefined();
  expect(first.view.terminalCause).toBe("agreement");
  expect(first.effects).toEqual({ signed: 0, sent: 0, freed: 0 });

  const repeat = await apply(first.view, "seller", makeStaged({ ...base, channelId: "b".repeat(64) }));
  expect(repeat.status).toBe("unchanged");
  expect(repeat.result).toEqual({ ok: false, code: "stopped" });
  expect(repeat.view.evidence).toStrictEqual(first.view.evidence);

  // Restart after saving evidence but before saving terminalCause.
  const crashed = structuredClone(returning);
  crashed.evidence = { kind: "malformed-complete", bytes: bad.bytes, label: bad.label, observedAt: bad.observedAt };
  const other = makeStaged({ ...base, channelId: "c".repeat(64) });
  const restarted = await decodeDirectAgreement(host, { ...crashed, staged: other }, other);
  expect(restarted).toMatchObject({
    ok: false,
    code: "agreement",
    evidence: {
      kind: "malformed-complete",
      bytes: bad.bytes,
      label: bad.label,
      observedAt: bad.observedAt,
      alreadySaved: true,
      terminalCause: "agreement",
      requireSellerSender: true,
      noDirectEffects: true,
    },
  });

  // Saved evidence is still returned when paused before terminalCause is written.
  const pausedCrashed = { ...crashed, paused: true, staged: other };
  const restartedPaused = await decodeDirectAgreement(host, pausedCrashed, other);
  expect(restartedPaused).toMatchObject({
    ok: false,
    code: "agreement",
    evidence: {
      kind: "malformed-complete",
      bytes: bad.bytes,
      label: bad.label,
      observedAt: bad.observedAt,
      alreadySaved: true,
    },
  });
});

test("Post-await checks precede invalid verification results and omit evidence from a changed view", async () => {
  const { returning, closed, response } = await exchangeViews();
  const input = stage("complete");
  const end = generatedAt + returning.record.session.timeoutMs + 30_000;

  const controlHost = conversionChecks(end);
  controlHost.verifyAgreementContribution = async ({ role }) => role === "buyer" ? "valid" : "invalid";
  const control = await decodeDirectAgreement(controlHost, structuredClone(returning), input);
  expect(control).toMatchObject({ ok: false, code: "agreement", evidence: { kind: "malformed-complete", alreadySaved: false } });

  const cases = [
    ["talk-revision", "changed", (v: typeof returning) => { v.revision += 1; }],
    ["record-revision", "changed", (v: typeof returning) => { v.record.revision += 1; }],
    ["paused", "paused", (v: typeof returning) => { v.paused = true; }],
    ["stopped", "stopped", (v: typeof returning) => { v.stopped = true; }],
    ["terminal-cause", "stopped", (v: typeof returning) => { v.terminalCause = "late"; }],
    ["closed-at", "stopped", (v: typeof returning) => { v.closedAt = end; }],
    ["finalized", "stopped", (v: typeof returning) => {
      v.record.agreement!.finalized = { ...sixHours.draft, signatures: sixHours.signatures };
    }],
    ["denied", "denied", null],
    ["talk-throws", "unknown", null],
    ["clock-throws", "changed", null],
    ["clock-regresses", "changed", null],
    ["clock-expires", "expired", null],
  ] as const;

  for (const [name, expectedCode, mutate] of cases) {
    const saved = structuredClone(returning);
    let now = end;
    let allowed: boolean | "throw" = true;
    const host = conversionChecks();
    host.nowMs = () => {
      if (now === -1) throw new Error("clock");
      return now;
    };
    host.talkAllowed = () => {
      if (allowed === "throw") throw new Error("offline");
      return allowed;
    };
    host.verifyAgreementContribution = async ({ role }) => {
      if (role === "seller") {
        if (mutate) mutate(saved);
        if (name === "denied") allowed = false;
        if (name === "talk-throws") allowed = "throw";
        if (name === "clock-throws") now = -1;
        if (name === "clock-regresses") now = end - 1;
        if (name === "clock-expires") now = end + 1;
      }
      return role === "buyer" ? "valid" : "invalid";
    };
    const result = await decodeDirectAgreement(host, saved, input);
    expect(result, name).toEqual({ ok: false, code: expectedCode });
    expect(evidenceOf(result), name).toBeUndefined();
  }

  for (const [name, mode, expectedCode] of [
    ["binding-changed", "change", "changed"],
    ["binding-throws", "throw", "store"],
  ] as const) {
    const saved = structuredClone(closed);
    let step = 0;
    const host = conversionChecks();
    host.sellerBinding = () => {
      step += 1;
      if (step === 1) return { agreementHash: closed.agreementApproval!.agreementHash, generation: 2 };
      if (mode === "throw") throw new Error("store");
      return { agreementHash: closed.agreementApproval!.agreementHash, generation: 3 };
    };
    host.verifyAgreementContribution = async ({ role }) => role === "buyer" ? "valid" : "invalid";
    expect(await encodeDirectAgreement(host, saved, response), name).toEqual({ ok: false, code: expectedCode });
  }

  const closedMoved = structuredClone(closed);
  const movedHost = conversionChecks();
  movedHost.verifyAgreementContribution = async ({ role }) => {
    if (role === "seller") closedMoved.closedAt = generatedAt + 1;
    return "valid" as const;
  };
  expect(await encodeDirectAgreement(movedHost, closedMoved, response)).toEqual({ ok: false, code: "changed" });
});
