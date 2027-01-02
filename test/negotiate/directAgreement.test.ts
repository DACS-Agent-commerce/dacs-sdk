// Synthetic test vectors only; no real keys or secrets.
import { expect, test, vi } from "vitest";
import type { PayeeBoundAgreementDocument } from "../../src/artifacts/types.js";
import { canonicalize } from "../../src/canonical/index.js";
import { ed25519Verify, publicKeyFromRaw } from "../../src/crypto/ed25519Verify.js";
import { decodeDirectAgreement, encodeDirectAgreement, fitsDirectInner, planDirectAgreement } from "../../src/negotiate/directAgreement.js";
import { durableRfqLifecycleBindingHash, durableRfqLifecycleRecordViolation, rfqLifecyclePacketId } from "../../src/negotiate/durableRfqLifecycle.js";
import { createFixedPriceAgreementSigningPlan } from "../../src/negotiate/fixedPriceExchange.js";
import { deriveRfqAgreement } from "../../src/negotiate/rfqAgreement.js";
import { acceptedTalk, checks, digest, generatedAt } from "../support/directAgreement.js";
import { sixHours } from "../support/directAgreementExamples.js";
import { conversionChecks, evidenceOf, exchangeViews, stage } from "../support/directAgreementExchange.js";
import { packetOf } from "../support/negotiationConnection.js";
import { buyer, JOB_ID, party, seller } from "../support/negotiationTalk.js";

const request = { generatedAt };
const separator = "dacs-payee-bound-agreement:v1:";
const agreementHash = "9b7ad78d25d66de63d5995750ca8fb9a4748b552c3495a4bb4ec19c5b6d7232b";
const hashOfPlan = "cec4280f9ca155cbc6f505a6bba8fb0787525fef7b2221984daeeaab581678bf";

test("Exact bytes bind both roles to the signed six-hour Listing and accept", async () => {
  const input = await acceptedTalk();
  const before = structuredClone(input);
  const { session, authority } = input.record;
  expect(session).toMatchObject({
    turnCount: 2, lastSequence: 3, standingProposal: { sequence: 2, proposer: seller.claim },
    agreed: { sequence: 3, amount: "2.3", currency: "DEM" },
    lastMessageHash: "e5247e9d65848bb6d284ac2cd0f4de16b6ef35a690b300c92734844656fad2be",
  });
  const draft = deriveRfqAgreement({ ...authority, session, generatedAt });
  const plan = {
    planVersion: "1" as const, draft, agreementHash, separator, planHash: hashOfPlan,
    requiredSigners: [{ role: "buyer" as const, party: buyer.claim }, { role: "seller" as const, party: seller.claim }],
    signedBytes: [...Buffer.from(separator + agreementHash)],
  } as const;
  const result = planDirectAgreement(checks(), input, request);
  expect(result).toStrictEqual({ ok: true, value: plan });
  expect(digest(draft)).toBe(agreementHash);
  expect(draft).toMatchObject({
    jobId: JOB_ID, generatedAt: 1798243204000, derivedFromPattern: "rfq",
    terms: { deadline: 1798264804000, deliverable: { schemaUrl: "https://seller.example/schema" } },
  });
  const peer = await acceptedTalk({ role: "seller" });
  peer.candidate = plan;
  expect(planDirectAgreement(checks(), peer, request)).toStrictEqual(result);
  expect(input).toStrictEqual(before);
});

function recoveredTalk(failed: "accept" | "counter" | "mismatch") {
  return acceptedTalk({ turns: id => [
    packetOf(id, buyer, "offer", 1, { amount: "2.1" }),
    ...(failed !== "counter" ? [
      packetOf(id, seller, "accept", 2, failed === "mismatch" ? { acceptedSequence: 2, repliesTo: 1 } : { acceptedSequence: 1 }),
      packetOf(id, seller, "counter", 3, { amount: "2.3", repliesTo: 1 }),
      packetOf(id, buyer, "accept", 4, { acceptedSequence: 3, repliesTo: 3 }),
    ] : [
      packetOf(id, seller, "counter", 2, { amount: "2.5" }),
      packetOf(id, buyer, "counter", 3, { amount: "2.3", repliesTo: 2 }),
      packetOf(id, seller, "accept", 4, { acceptedSequence: 3, repliesTo: 3 }),
    ]),
  ] });
}

test("plans after the peer replied to the offer but accepted a different sequence", async () => {
  const input = await recoveredTalk("mismatch");
  expect(input.record.session.failedAccepts).toBe(1);
  expect(planDirectAgreement(checks(), input, request)).toMatchObject({ ok: true });
});

test.each(["accept", "counter"] as const)("plans after a peer %s with no reply reference", async failed => {
  const input = await recoveredTalk(failed);
  expect(durableRfqLifecycleRecordViolation(input.record)).toBeNull();
  expect(input.record.session).toMatchObject({ status: "accepted", turnCount: 3 });
  expect(input.record.session.failedAccepts).toBe(failed === "accept" ? 1 : undefined);
  expect(planDirectAgreement(checks(), input, request)).toMatchObject({
    ok: true, value: { draft: { terms: { price: { amount: "2.3" } } } },
  });
});

test.each(["changed", "missing", "swapped", "foreign", "wrong price", "wrong session"])(
  "refuses %s evidence after a failed peer acceptance", async change => {
    const input = await recoveredTalk("accept");
    const { channelId, transcript, session } = input.record;
    switch (change) {
      case "changed": transcript[1]!.message = packetOf(channelId, seller, "accept", 2, { acceptedSequence: 2 }).message; break;
      case "missing": transcript.splice(1, 1); break;
      case "swapped": [transcript[1], transcript[2]] = [transcript[2]!, transcript[1]!]; break;
      case "foreign": transcript[1]!.message = packetOf(channelId, party(3), "accept", 2, { acceptedSequence: 1 }).message; break;
      case "wrong price": session.agreed!.amount = "2.4"; break;
      case "wrong session": session.failedAccepts = 2; break;
    }
    expect(planDirectAgreement(checks(), input, request)).toMatchObject({ ok: false });
  },
);

test("One-hour rule and purchase fixtures have distinct signing targets", async () => {
  for (const [rules, amount, hash, planHash] of [
    [true, "9", "11dfdd85e6aba86bb91c30ad5a5d473346e9d13d35beac6fa2fe6517a589db83",
      "26d6564c8666210c74019f4eae0444ed93c8466c5467b1aafe45455c5debba20"],
    [false, "2.3", "f2644476778bb87f984b3cab18dad259ff2594b6aed175cb2981a10cf7e43fcb",
      "611de66f79d5401f4a187e910e3ce61d7ed8263ee9f8f07760b5522889470b4e"],
  ] as const) {
    const input = await acceptedTalk({ rules, seconds: 3600 });
    expect(planDirectAgreement(checks(), input, request)).toMatchObject({
      ok: true, value: { agreementHash: hash, planHash, draft: {
        generatedAt: 1798243204000, terms: { deadline: 1798246804000, price: { amount, currency: "DEM" } },
      } },
    });
  }
});

test("Bound draft compares every proposed byte before releasing a signing target", async () => {
  const input = await acceptedTalk({ role: "seller" });
  const { session, authority } = input.record;
  const original = deriveRfqAgreement({ ...authority, session, generatedAt });
  if (!("payeeBoundAgreementVersion" in original)) throw new Error("Expected payee binding");
  type Draft = Omit<PayeeBoundAgreementDocument, "signatures">;
  const changes: Record<string, (draft: Draft) => void> = {
    pin: d => { d.listingRef.version++; },
    roles: d => { d.parties.reverse(); },
    vet: d => { d.parties[0]!.vetRecordRef.contentHash = "e".repeat(64); },
    channel: d => { d.derivedFromChannel!.subnet = "c".repeat(64); },
    amount: d => { d.terms.price.amount = "2.4"; },
    unit: d => { d.terms.price.unit = "piece"; },
    decimal: d => { d.terms.price.amount = "2.30"; },
    rail: d => { d.terms.rail!.railVersion = 2; },
    index: d => { d.terms.payoutBindings[0]!.phaseIndex = 1; },
    address: d => { d.terms.payoutBindings[0]!.payeeAddress = "0x" + buyer.claim.slice(-64); },
    schema: d => { delete d.terms.deliverable.schemaUrl; },
    deliverable: d => { d.terms.deliverable.hash = "b".repeat(64); },
    time: d => { d.generatedAt++; d.terms.deadline++; },
    deadline: d => { d.terms.deadline++; },
    replacement: d => { d.terms.priorPaymentDispositionRef = d.parties[0]!.vetRecordRef; },
    quantity: d => { d.terms.meteredQuantity = { quantity: "1", unit: "piece" }; },
    terms: d => { d.terms.additionalTerms = {}; },
  };
  const base = createFixedPriceAgreementSigningPlan(original);
  const keyAccess = vi.fn();
  for (const [label, change] of Object.entries(changes)) {
    const draft: Draft = structuredClone(original);
    change(draft);
    const hash = digest(draft);
    const bytes = Buffer.from(separator + hash);
    const signature = buyer.sign(bytes);
    expect(ed25519Verify(bytes, signature, publicKeyFromRaw(Buffer.from(buyer.claim.slice(-64), "hex")))).toBe(true);
    const { planHash: previous, ...material } = base;
    const changed = { ...material, draft, agreementHash: hash, signedBytes: [...bytes] };
    input.candidate = { ...changed, planHash: digest(changed) };
    expect(input.candidate.planHash).not.toBe(previous);
    const result = planDirectAgreement(checks(), input, request);
    if (result.ok) keyAccess();
    expect(result, label).toStrictEqual({ ok: false, code: "agreement" });
  }
  expect(keyAccess).not.toHaveBeenCalled();
});

test("Replay binds the standing price, proposal number and all signed accept fields", async () => {
  for (const change of [{ sequence: 4 }, { extension: "blue" }]) {
    const input = await acceptedTalk({ role: "seller", ...change });
    const { authority, session } = input.record;
    input.candidate = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, generatedAt }));
    if (change.extension) {
      expect(session.lastMessageHash).toBe("322bd9beae0eb651748b577f8ecd8aedf25b5d3083ab3a42f78a6fecc1c9b8ae");
      expect(input.candidate.agreementHash).toBe("eea3f3fa5245b75e87c6cb66d749665b4f3f16af8494dd9851e1b4c02f04386f");
    }
    expect(input.record.session.agreed?.amount).toBe("2.3");
    input.agreementApproval = { ...request, agreementHash };
    expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "agreement" });
    delete input.agreementApproval;
    expect(planDirectAgreement(checks(), input, request)).toMatchObject({ ok: true });
  }
  const input = await acceptedTalk();
  input.record.session.standingProposal!.price.amount = "2.4";
  input.record.session.agreed!.amount = "2.4";
  expect(planDirectAgreement(checks(), input, request).ok).toBe(false);
});

test.each(["buyer", "seller"] as const)("Only a bare %s claim identifies the sender of an own turn", async role => {
  const input = await acceptedTalk({ role, parameterized: role });
  const { session, authority, outbox } = input.record;
  expect(outbox).toHaveLength(role === "buyer" ? 2 : 1);
  expect(durableRfqLifecycleRecordViolation(input.record)).toBeNull();
  input.candidate = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, generatedAt }));
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "agreement" });
  // An applied own turn needs its confirmed outbox entry.
  input.record.outbox = [];
  expect(durableRfqLifecycleRecordViolation(input.record)).toBe("RFQ history does not match the checkpoint");
  expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "changed" });
});

test("Signed entries bind a relay origin, subnet, public keys and safe expiry", async () => {
  for (const entryFields of [
    { origin: "http://relay.example/path" }, { origin: "wss://Relay.example" }, { origin: "wss://relay.example:443" },
    { l2psUid: "other" }, { nodeKey: "bad" }, { entryKey: "bad" }, { expiresAt: -1 },
  ]) {
    const input = await acceptedTalk({ entryFields });
    expect(planDirectAgreement(checks(), input, request), JSON.stringify(entryFields)).toEqual({ ok: false, code: "agreement" });
  }
});

test("A signed seller opening must match its role, context and buyer opening", async () => {
  for (const sellerOpening of [{ role: "buyer" as const }, { contextHash: "a".repeat(64) }, { prior: null }]) {
    const input = await acceptedTalk({ sellerOpening });
    expect(planDirectAgreement(checks(), input, request)).toEqual({ ok: false, code: "agreement" });
  }
});

test("Only a range Listing with the session turn and timeout limits supplies a draft", async () => {
  const input = await acceptedTalk();
  const selection = checks().classifyPurchase(input.record.authority.verifiedListing);
  if (!("kind" in selection) || selection.kind !== "rfq") throw new Error("Expected range");
  for (const classified of [
    { kind: "fixed" as const }, { ...selection, maxTurns: selection.maxTurns + 1 },
    { ...selection, timeoutSec: selection.timeoutSec + 1 },
  ]) {
    expect(planDirectAgreement({ ...checks(), classifyPurchase: () => classified }, input, request))
      .toEqual({ ok: false, code: "listing" });
  }
});

test("Authority requires a local role, signed entry, both openings and verified range terms", async () => {
  const input = await acceptedTalk({ schema: null });
  const ok = planDirectAgreement(checks(), input, request);
  if (!ok.ok) throw new Error(ok.code);
  expect(ok.value.draft.terms.deliverable).not.toHaveProperty("schemaUrl");
  for (const [code, mutate] of [
    ["changed", (copy: typeof input) => { copy.binding.role = "seller"; }],
    ["changed", (copy: typeof input) => { copy.binding.jobId += "a"; }],
    ["changed", (copy: typeof input) => { copy.binding.authority.buyer.vetRecordRef.contentHash = "b".repeat(64); }],
    ["changed", (copy: typeof input) => { Object.assign(copy.binding, { extra: true }); }],
    ["agreement", (copy: typeof input) => { Object.assign(copy.openings, { extra: true }); }],
    ["agreement", (copy: typeof input) => { copy.entry.origin += ".invalid"; }],
    ["agreement", (copy: typeof input) => { copy.openings.buyer.signature.value = copy.openings.seller.signature.value; }],
    ["agreement", (copy: typeof input) => { copy.openings.seller.prior = null; }],
    ["changed", (copy: typeof input) => { copy.record.bindingHash = "a".repeat(64); }],
    ["changed", (copy: typeof input) => { copy.record.outbox[0]!.state = "pending"; }],
    ["unconfirmed", (copy: typeof input) => {
      // The accept is signed and saved, and its delivery is still open.
      const { outbox, session, transcript } = copy.record;
      transcript.pop();
      outbox.at(-1)!.state = "pending";
      Object.assign(session, { status: "open", lastSequence: 2, lastMessageHash: transcript.at(-1)!.messageHash });
      delete session.agreed;
    }],
  ] as const) {
    const copy = structuredClone(input);
    mutate(copy);
    expect(planDirectAgreement(checks(), copy, request)).toEqual({ ok: false, code });
  }
  for (const change of ["buyer", "seller", "signature", "payout"] as const) {
    const copy = structuredClone(input);
    const { authority, session, role } = copy.record;
    if (change === "signature") authority.verifiedListing.listing.signature.value = copy.entry.signature.value;
    else if (change === "payout") authority.payoutBindings![0]!.payeeAddress = "0x" + buyer.claim.slice(-64);
    else authority[change].encryptionKey = "extra";
    copy.binding.authority = structuredClone(authority);
    copy.record.bindingHash = durableRfqLifecycleBindingHash(role, session, authority);
    const code = change === "signature" ? "listing" : "agreement";
    expect(planDirectAgreement(checks(), copy, request), change).toEqual({ ok: false, code });
  }
  for (const [options, code] of [[{ fallback: true }, "invalid"], [{ required: true }, "transcript"]] as const) {
    expect(planDirectAgreement(checks(), await acceptedTalk(options), request)).toEqual({ ok: false, code });
  }
});

test("Only RFQ decoding leaves an interrupted comparison undecided", async () => {
  const { waiting, returning, proposal } = await exchangeViews();
  const host = conversionChecks();
  Object.defineProperty(host, "strictlyBefore", { get() { throw new Error("comparison unavailable"); } });
  expect(await encodeDirectAgreement(host, returning, proposal)).toEqual({ ok: false, code: "agreement" });
  expect(await decodeDirectAgreement(host, waiting, stage("propose"))).toEqual({ ok: false, code: "unknown" });
});

test("An unreadable saved or incoming RFQ proposal remains undecided", async () => {
  const { waiting } = await exchangeViews();
  const bytes = new Uint8Array(1);
  structuredClone(bytes, { transfer: [bytes.buffer] });
  const input = stage("propose");
  const damaged = { ...input, bytes };
  for (const [saved, received] of [[damaged, input], [input, damaged]] as const) {
    expect(await decodeDirectAgreement(conversionChecks(), { ...waiting, staged: saved }, received))
      .toEqual({ ok: false, code: "unknown" });
  }
});

test("A read error during proposal conversion is not an Agreement verdict", async () => {
  const { waiting } = await exchangeViews();
  const input = stage("propose");
  Object.defineProperty(input, "bytes", { get() { throw new Error("read interrupted"); } });
  expect(await decodeDirectAgreement(conversionChecks(), waiting, input)).toEqual({ ok: false, code: "unknown" });
});

test("A reserved or unconfirmed own stop holds the decoding of a proposal", async () => {
  const { waiting } = await exchangeViews();
  expect(durableRfqLifecycleRecordViolation(waiting.record)).toBeNull();
  expect(await decodeDirectAgreement(conversionChecks(), waiting, stage("propose"))).toMatchObject({ ok: true });
  const { channelId } = waiting.record;
  const packet = packetOf(channelId, seller, "abort", 103, { reason: "withdrawn" });
  for (const state of ["draft", "pending", "indeterminate"] as const) {
    const view = structuredClone(waiting);
    const { record } = view;
    record.numberGiven = 103;
    record.updatedAt = view.lastClock = generatedAt;
    if (state === "draft") {
      record.draft = {
        canonicalChannelMessageVersion: "1", channelId, sequence: 103, sender: seller.claim, sentAt: generatedAt,
        type: "abort", body: { rfqBodyVersion: "1", reason: "withdrawn" },
      };
    } else record.outbox.push({ packet, state, attempts: 1, queuedAt: generatedAt, updatedAt: generatedAt });
    expect(durableRfqLifecycleRecordViolation(record), state).toBeNull();
    expect(await decodeDirectAgreement(conversionChecks(), view, stage("propose")), state).toEqual({ ok: false, code: "agreement" });
  }
});

test("Inner limits count UTF-8 bytes and all containers through depth sixteen", () => {
  const value = { text: "é".repeat(8184) + "a" };
  expect(Buffer.byteLength(canonicalize(value))).toBe(16380);
  expect(fitsDirectInner(value)).toBe(true);
  expect(fitsDirectInner({ text: value.text + "a" })).toBe(false);
  let nested: unknown = "[]";
  for (let i = 0; i < 16; i++) nested = i % 2 ? [nested] : { nested };
  expect(fitsDirectInner(nested)).toBe(true);
  expect(fitsDirectInner([nested])).toBe(false);
});

test("Size preflight includes the complete Agreement before either party signs", async () => {
  const schema = "https://seller.example/schema" + "é".repeat((16380 - 2194) / 2);
  const fitting = await acceptedTalk({ schema });
  expect(planDirectAgreement(checks(), fitting, request)).toMatchObject({ ok: true });
  const input = await acceptedTalk({ schema: schema + "a" });
  const { channelId, session, authority } = input.record;
  const draft = deriveRfqAgreement({ ...authority, session, generatedAt });
  const signatures = [buyer, seller].map(({ claim }) => ({ party: claim, algorithm: "ed25519", value: "A".repeat(86) }));
  const length = (kind: string, count: number) => Buffer.byteLength(canonicalize({
    directVersion: "1", channelId, kind, agreement: { ...draft, signatures: signatures.slice(0, count) },
  }));
  expect(length("propose", 1)).toBeLessThan(16380);
  expect(length("complete", 2)).toBe(16381);
  expect(planDirectAgreement(checks(), input, request)).toStrictEqual({ ok: false, code: "size" });
  expect(planDirectAgreement(checks(generatedAt + 300_000), input, request)).toEqual({ ok: false, code: "size" });
});

test("Exact bytes round trip both saved packets for the signed six-hour Listing", async () => {
  const { waiting, returning, closed, proposal, response } = await exchangeViews();
  const host = conversionChecks();
  const seen: string[] = [];
  host.verifyAgreementContribution = ({ role, party, algorithm, value, signedBytes }) => {
    const expected = sixHours.signatures[role === "buyer" ? 0 : 1];
    if (canonicalize({ party, algorithm, value }) !== canonicalize(expected) ||
        !Buffer.from(signedBytes).equals(Buffer.from(separator + agreementHash))) return "invalid";
    seen.push(role);
    signedBytes.fill(0);
    return "valid";
  };
  expect(planDirectAgreement(host, await acceptedTalk(), request)).toEqual({ ok: true, value: proposal.plan });
  expect(returning.record.session).toMatchObject({ turnCount: 2, lastSequence: 3 });
  for (const [from, to, packet, kind] of [
    [returning, waiting, proposal, "propose"], [closed, returning, response, "complete"],
  ] as const) {
    const input = stage(kind);
    expect(digest(JSON.parse(new TextDecoder().decode(input.bytes)))).toBe(sixHours[kind]);
    expect(await encodeDirectAgreement(host, from, packet)).toStrictEqual({ ok: true, value: input.bytes });
    expect(await decodeDirectAgreement(host, to, input)).toStrictEqual({ ok: true, value: packet });
    expect(to.closedAt).toBeUndefined();
  }
  expect(seen).toEqual(["buyer", "buyer", "buyer", "seller", "buyer", "seller"]);
});

test("Exact return matches the buyer draft and signature before verification and checks the seller", async () => {
  const { returning } = await exchangeViews();
  const verify = vi.fn(() => "valid" as const);
  const host = { ...conversionChecks(), verifyAgreementContribution: verify };
  const decode = async (edit: (agreement: PayeeBoundAgreementDocument) => void) => {
    const agreement = structuredClone({ ...sixHours.draft, signatures: sixHours.signatures });
    edit(agreement);
    const input = stage("complete", agreement);
    expect(await decodeDirectAgreement(host, { ...returning, staged: input }, input)).toMatchObject({
      ok: false,
      code: "agreement",
      evidence: {
        kind: "malformed-complete",
        bytes: input.bytes,
        label: input.label,
        observedAt: input.observedAt,
        terminalCause: "agreement",
        saveOnceBeforeEnding: true,
        alreadySaved: false,
        requireSellerSender: true,
        noDirectEffects: true,
      },
    });
  };
  await decode(a => { a.signatures[0]!.value = a.signatures[1]!.value; });
  await decode(a => { a.signatures.reverse(); });
  await decode(a => { a.terms.price.amount = "2.4"; });
  await decode(a => { Object.assign(a, { receipt: "extra" }); });
  await decode(a => { Object.assign(a.signatures[0]!, { extra: true }); });
  await decode(a => { a.signatures.push(a.signatures[1]!); });
  expect(verify).not.toHaveBeenCalled();
  await decode(a => { a.signatures[1]!.value = a.signatures[0]!.value; });
  expect(verify).toHaveBeenCalledTimes(1);
  await decode(a => { a.signatures[1]!.value += "="; });
  await decode(a => { a.signatures[1]!.value = "AA"; });
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ role: "buyer" }));
});

test("Uncertain contribution checks hold the message with proof", async () => {
  const { waiting, returning } = await exchangeViews();
  for (const view of [waiting, returning]) {
    const input = view.staged!;
    for (const verdict of ["indeterminate", "error", "throw", "maybe", "invalid"] as const) {
      const host = conversionChecks();
      host.verifyAgreementContribution = async ({ role }) => {
        if (input.kind === "complete" && role === "buyer") return "valid";
        if (verdict === "throw") throw new Error("unavailable");
        return verdict as "valid";
      };
      const result = await decodeDirectAgreement(host, view, input);
      expect(result).toMatchObject({ ok: false, code: verdict === "invalid" ? "agreement" : "proof" });
      if (verdict !== "invalid") expect(evidenceOf(result)).toBeUndefined();
    }
    const buyerUncertain = conversionChecks();
    buyerUncertain.verifyAgreementContribution = () => "indeterminate";
    expect(await decodeDirectAgreement(buyerUncertain, view, input)).toEqual({ ok: false, code: "proof" });
  }
  const badAlgo = stage("complete", {
    ...sixHours.draft,
    signatures: [sixHours.signatures[0]!, { ...sixHours.signatures[1]!, algorithm: "rsa" as "ed25519" }],
  });
  expect(await decodeDirectAgreement(conversionChecks(), { ...returning, staged: badAlgo }, badAlgo)).toMatchObject({
    ok: false, code: "agreement", evidence: { kind: "malformed-complete" },
  });
  const badParty = stage("complete", {
    ...sixHours.draft,
    signatures: [sixHours.signatures[0]!, { ...sixHours.signatures[1]!, party: seller.claim.replace("did:", "DID:") }],
  });
  expect(await decodeDirectAgreement(conversionChecks(), { ...returning, staged: badParty }, badParty)).toMatchObject({
    ok: false, code: "agreement", evidence: { kind: "malformed-complete" },
  });
});

test("Packet direction, saved stage and outbox must match every field", async () => {
  const { waiting, returning, proposal, response } = await exchangeViews();
  const host = conversionChecks();
  const input = stage("propose");
  const mismatch = { ok: false, code: "agreement" };
  for (const change of [{ label: "b".repeat(64) }, { observedAt: generatedAt - 1 }, { kind: "complete" as const },
    { bytes: stage("complete").bytes }, { extra: true }]) {
    expect(await decodeDirectAgreement(host, waiting, { ...input, ...change })).toEqual(mismatch);
  }
  for (const change of [{ directVersion: "2" }, { channelId: "a".repeat(64) }, { kind: "complete" },
    { packetId: proposal.packetId }, { agreement: { ...sixHours.draft, jobId: "other", signatures: [sixHours.signatures[0]] } }]) {
    const inner = JSON.parse(new TextDecoder().decode(input.bytes));
    const staged = { ...input, bytes: Buffer.from(canonicalize({ ...inner, ...change })) };
    expect(await decodeDirectAgreement(host, { ...waiting, staged }, staged)).toEqual(mismatch);
  }
  const badTime = JSON.parse(new TextDecoder().decode(input.bytes));
  badTime.agreement.generatedAt = String(generatedAt);
  const badTimeStaged = { ...input, bytes: Buffer.from(canonicalize(badTime)) };
  expect(await decodeDirectAgreement(host, { ...waiting, staged: badTimeStaged }, badTimeStaged)).toEqual(mismatch);
  expect(await encodeDirectAgreement(host, returning, response)).toEqual(mismatch);
  expect(await encodeDirectAgreement(host, returning, { ...proposal, packetId: response.packetId })).toEqual(mismatch);
  const oversized = { ...input, bytes: new Uint8Array(16_381) };
  expect(await decodeDirectAgreement(host, { ...waiting, staged: oversized }, oversized)).toEqual({ ok: false, code: "size" });
  const acked = structuredClone(returning);
  acked.record.outbox[acked.record.outbox.length - 1]!.state = "acknowledged";
  expect(await encodeDirectAgreement(host, acked, proposal)).toEqual(mismatch);
  expect((await decodeDirectAgreement(host, acked, stage("complete"))).ok).toBe(true);
  const rejected = structuredClone(returning);
  const rejectedEntry = rejected.record.outbox[rejected.record.outbox.length - 1]!;
  rejectedEntry.state = "rejected";
  expect(await encodeDirectAgreement(host, rejected, proposal)).toEqual({ ok: false, code: "changed" });
  expect(await decodeDirectAgreement(host, rejected, stage("complete"))).toEqual({ ok: false, code: "changed" });
  rejectedEntry.reason = "transport-refused";
  rejected.record.failure = {
    failureVersion: "1", class: "transport", packetId: proposal.packetId,
    reason: "transport-refused", recordedAt: generatedAt,
  };
  expect(await encodeDirectAgreement(host, rejected, proposal)).toEqual({ ok: false, code: "stopped" });
  expect(await decodeDirectAgreement(host, rejected, stage("complete"))).toEqual({ ok: false, code: "stopped" });
  returning.record.outbox.pop();
  expect(await encodeDirectAgreement(host, returning, proposal)).toEqual(mismatch);
  expect(await decodeDirectAgreement(host, returning, stage("complete"))).toEqual({ ok: false, code: "changed" });
});

test("Seller comparison enforces the proposal cutoff, ends and original arrival", async () => {
  const { waiting, proposal } = await exchangeViews();
  const host = conversionChecks();
  const input = stage("propose");
  const accepted = { ok: true, value: proposal };
  expect(await decodeDirectAgreement({ ...host, deriveRfqAgreementForComparison: undefined }, waiting, input))
    .toEqual({ ok: false, code: "runtime" });
  const held = { ...waiting, ...await acceptedTalk({ role: "seller", acceptedAt: generatedAt + 1 }) };
  expect(await decodeDirectAgreement(conversionChecks(generatedAt + 1), held, input)).toEqual(accepted);
  const later = generatedAt + 600_001;
  const stale = { ...input, observedAt: later };
  const delayed = { ...waiting, ...await acceptedTalk({ role: "seller", acceptedAt: later }), staged: stale };
  expect(await decodeDirectAgreement(conversionChecks(later), delayed, stale)).toEqual({ ok: true, value: proposal, refusalOnly: true });
  const expiredStale = { ...waiting, staged: { ...input, observedAt: waiting.record.session.awaitingSince + 300_001 } };
  expect(await decodeDirectAgreement(conversionChecks(expiredStale.staged.observedAt), expiredStale, expiredStale.staged))
    .toEqual({ ok: false, code: "expired" });
  const future = { ...input, observedAt: generatedAt - 1 };
  expect(await decodeDirectAgreement(conversionChecks(generatedAt - 1), { ...waiting, staged: future }, future)).toEqual(accepted);
  const atF = structuredClone(waiting);
  atF.B = generatedAt + atF.record.session.timeoutMs + 30_000;
  const atFEnd = atF.B + 1_800_000;
  atF.ends = { session: atFEnd, delegation: atFEnd, command: atFEnd };
  expect(await decodeDirectAgreement(conversionChecks(generatedAt), atF, input)).toEqual(accepted);
  const pastF = structuredClone(atF);
  pastF.B -= 1;
  pastF.ends = { session: atFEnd - 1, delegation: atFEnd - 1, command: atFEnd - 1 };
  expect(await decodeDirectAgreement(conversionChecks(generatedAt), pastF, input)).toEqual({ ok: false, code: "late" });
  const badEnd = structuredClone(waiting);
  badEnd.ends.delegation += 1;
  expect(await decodeDirectAgreement(host, badEnd, input)).toEqual({ ok: false, code: "agreement" });
  const nonStrict = structuredClone(waiting);
  const eqEnd = generatedAt + 21_600_000;
  nonStrict.B = eqEnd - 1_800_000;
  nonStrict.ends = { session: eqEnd, delegation: eqEnd, command: eqEnd };
  expect(await decodeDirectAgreement(host, nonStrict, input)).toEqual({ ok: false, code: "agreement" });
  const repeat = structuredClone(waiting);
  repeat.record.updatedAt = generatedAt;
  repeat.lastClock = generatedAt;
  repeat.record.agreementProposal = { packet: proposal, arrivedAt: generatedAt };
  repeat.staged = { ...input, observedAt: generatedAt + 1 };
  expect(await decodeDirectAgreement(conversionChecks(generatedAt + 1), repeat, repeat.staged)).toEqual(accepted);
  const bad = stage("propose", { ...sixHours.draft, signatures: [sixHours.signatures[1]!] });
  expect(await decodeDirectAgreement(host, { ...waiting, staged: bad }, bad)).toEqual({ ok: false, code: "agreement" });
});

test("Seller proposal decode marks skewed proposals for refusal only, including after cutoff", async () => {
  const { waiting } = await exchangeViews();
  const base = waiting.record.session.awaitingSince;
  const timeoutMs = waiting.record.session.timeoutMs;
  const arrived = base + 1_000;
  const futureGeneratedAt = arrived + 600_001;
  const futureDraft = deriveRfqAgreement({
    ...waiting.record.authority, session: waiting.record.session, generatedAt: futureGeneratedAt,
  });
  const futurePlan = createFixedPriceAgreementSigningPlan(futureDraft);
  const futureSig = {
    party: buyer.claim, algorithm: "ed25519" as const,
    value: Buffer.from(buyer.sign(Uint8Array.from(futurePlan.signedBytes))).toString("base64url"),
  };
  const body = {
    contributionVersion: "1" as const, planHash: futurePlan.planHash, role: "buyer" as const,
    party: buyer.claim, signature: futureSig,
  };
  const proposalBase = {
    packetVersion: "1" as const, jobId: futureDraft.jobId, channelId: futureDraft.derivedFromChannel!.subnet,
    sender: buyer.claim, recipient: seller.claim, kind: "agreement-proposal" as const,
    plan: futurePlan, buyerContribution: { ...body, contributionHash: digest(body) },
  };
  const futureProposal = { ...proposalBase, packetId: rfqLifecyclePacketId(proposalBase) };
  if (!("payeeBoundAgreementVersion" in futureDraft)) throw new Error("Expected payee binding");
  const stagedAt = (observedAt: number, sig = futureSig) => ({
    ...stage("propose", { ...futureDraft, signatures: [sig] }), observedAt,
  });
  const withCutoff = (B: number, staged: ReturnType<typeof stagedAt>) => {
    const view = structuredClone(waiting);
    view.B = B;
    const end = B + 1_800_000;
    view.ends = { session: end, delegation: end, command: end };
    view.staged = staged;
    return view;
  };
  const afterCutoffB = futureGeneratedAt + timeoutMs + 30_000 - 1;
  const atCutoffB = afterCutoffB + 1;

  // Wait open, generatedAt > F, skew = 600_001 ms > 600_000 ms -> packet marked refusalOnly.
  const openStaged = stagedAt(arrived);
  const skewedAfterF = await decodeDirectAgreement(
    conversionChecks(arrived), withCutoff(afterCutoffB, openStaged), openStaged,
  );
  expect(skewedAfterF).toEqual({ ok: true, value: futureProposal, refusalOnly: true });

  // Wait open, generatedAt === F, skew = 600_001 ms -> packet marked refusalOnly.
  const skewedAtF = await decodeDirectAgreement(
    conversionChecks(arrived), withCutoff(atCutoffB, openStaged), openStaged,
  );
  expect(skewedAtF).toEqual({ ok: true, value: futureProposal, refusalOnly: true });

  // Wait open, generatedAt > F, skew = 600_000 ms -> late.
  const boundaryStaged = stagedAt(arrived + 1);
  expect(await decodeDirectAgreement(
    conversionChecks(arrived + 1), withCutoff(afterCutoffB, boundaryStaged), boundaryStaged,
  )).toEqual({ ok: false, code: "late" });

  // Wait open, generatedAt === F, skew = 600_000 ms -> accepted without refusalOnly.
  const atBoundary = await decodeDirectAgreement(
    conversionChecks(arrived + 1), withCutoff(atCutoffB, boundaryStaged), boundaryStaged,
  );
  expect(atBoundary).toEqual({ ok: true, value: futureProposal });
  expect("refusalOnly" in atBoundary).toBe(false);

  // Invalid signature with generatedAt > F (skewed or not) -> agreement, no packet.
  const badSig = { ...futureSig, value: Buffer.alloc(64, 1).toString("base64url") };
  for (const obs of [arrived, arrived + 1]) {
    const badStaged = stagedAt(obs, badSig);
    expect(await decodeDirectAgreement(
      conversionChecks(obs), withCutoff(afterCutoffB, badStaged), badStaged,
    )).toEqual({ ok: false, code: "agreement" });
  }

  // Wait expired (now > awaitingSince + timeoutMs, now <= B) -> expired.
  const waitEnd = base + timeoutMs;
  expect(await decodeDirectAgreement(
    conversionChecks(waitEnd + 1), withCutoff(afterCutoffB, openStaged), openStaged,
  )).toEqual({ ok: false, code: "expired" });

  // Wait ended by B before ordinary end (now > B, B < waitEnd) -> late.
  const earlyB = base + timeoutMs - 10_000;
  expect(await decodeDirectAgreement(
    conversionChecks(earlyB + 1), withCutoff(earlyB, openStaged), openStaged,
  )).toEqual({ ok: false, code: "late" });

  // Wait expires during async verification on skewed proposal after F -> expired, no packet.
  let clock = arrived;
  const expiringHost = conversionChecks();
  expiringHost.nowMs = () => clock;
  expiringHost.verifyAgreementContribution = async () => {
    clock = waitEnd + 1;
    return "valid" as const;
  };
  expect(await decodeDirectAgreement(expiringHost, withCutoff(afterCutoffB, openStaged), openStaged))
    .toEqual({ ok: false, code: "expired" });

  // Revision moves during async verification on non-skewed proposal after F -> changed, not late.
  const movingView = withCutoff(afterCutoffB, boundaryStaged);
  const movingHost = conversionChecks(arrived + 1);
  movingHost.verifyAgreementContribution = async () => {
    movingView.revision += 1;
    return "valid" as const;
  };
  expect(await decodeDirectAgreement(movingHost, movingView, boundaryStaged))
    .toEqual({ ok: false, code: "changed" });
});
