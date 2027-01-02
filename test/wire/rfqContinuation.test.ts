import { expect, test, vi } from "vitest";
import type { PayeeBoundAgreementDocument } from "../../src/artifacts/types.js";
import { contentHash, sha256Hex } from "../../src/canonical/hash.js";
import { canonicalize } from "../../src/canonical/jcs.js";
import { identityBundleHash } from "../../src/identity/bundle.js";
import type { RfqSessionState } from "../../src/negotiate/rfq.js";
import { deriveRfqAgreement } from "../../src/negotiate/rfqAgreement.js";
import * as wire from "../../src/wire/index.js";
import { commitmentReceiptTime, projectedCommitmentReceiptTime } from "../../src/wire/commitment.js";
import { stageAllocation } from "./agreementFixture.js";
import { checkAndReserve } from "./checkAndReserve.js";
import { journalFixture } from "./requestJournalFixture.js";
import { fixtureBinder } from "./authorityFixture.js";
import { received, tp1Listing, wireCommitment } from "./commitmentFixture.js";

// Fixture signatures bind the exact party and domain bytes.
function proof(claim: string, bytes: Uint8Array) {
  return Buffer.from(sha256Hex(claim + Buffer.from(bytes).toString()).repeat(2), "hex");
}
function verifyComponent({ signature, signedBytes }: {
  signature: { algorithm: string; signer: string; value: string }; signedBytes: Uint8Array;
}) {
  return signature.algorithm === "ed25519" && proof(signature.signer, signedBytes).toString("base64url") === signature.value;
}
vi.mock("../../src/wire/validate.js", async original => ({
  ...await original<object>(),
  verifyEd25519: (bytes: Uint8Array, value: Uint8Array, raw: string) => proof("did:demos:agent:" + raw, bytes).equals(value),
}));
vi.mock("@kynesyslabs/dacs", async original => ({
  ...await original<object>(), verifySettlementEvidence: async () => ({ decision: "pass" }),
}));
vi.mock("../../packages/dacs-client/src/seams/seller-integration-not-wired.mjs", async original => ({
  ...await original<object>(), verifyFixtureRecord: () => "valid",
}));
vi.mock("../../packages/dacs-seller/src/dacs/fixture-anchors.mjs", async original => ({
  ...await original<object>(), verifyFixtureRecord: () => "valid",
}));
vi.mock("@kynesyslabs/dacs/wire", async () => import("../../src/wire/index.js"));
vi.mock("../../packages/dacs-client/src/dacs/listing.mjs", async original => ({ ...await original<object>(), verifyComponent }));
vi.mock("../../packages/dacs-seller/src/dacs/listing.mjs", async original => ({ ...await original<object>(), verifyComponent }));

const jobId = "01" + "A".repeat(24);
const generatedAt = Date.UTC(2026, 1, 1);
const expires = generatedAt + 3_600_000;
const chainIdentity = wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const rail = { railId: "demos-native:DEM", railVersion: 1 };
const price = (amount: string) => ({ amount, currency: "DEM" });
const tx = "c".repeat(64);

function party(label: string) {
  const claim = "did:demos:agent:" + sha256Hex(label);
  const identityBundle = {
    bundleVersion: "1" as const, presentedBy: claim, presentedAt: generatedAt - 1000, claims: [{ ref: claim }],
    presentation: { kind: "per-claim" as const, signatures: [{ ref: claim, signature: "proof" }] },
  };
  const vetRecordRef = { anchor: { kind: "storage-program" as const, locator: label }, contentHash: sha256Hex(label) };
  return {
    claim, sign: (bytes: Uint8Array) => proof(claim, bytes), input: { identityBundle, vetRecordRef },
    binding: { primaryClaim: claim, vetRecordRef, bundleHash: identityBundleHash(identityBundle) },
  };
}

const seller = party("merchant");
const buyer = party("customer");
const payee = "0x" + seller.claim.slice(-64);
const pricing = { kind: "negotiable" as const, bandCenter: price("2.5"), minPct: 20, maxPct: 10 };
const duration = 21_600_000;
const offer = (patch: Record<string, unknown> = {}) => tp1Listing({
  seller, validity: { notBefore: generatedAt - 1000, notAfter: expires },
  patch: {
    pricing, terms: { deadlineSecAfterCommit: duration / 1000 },
    offering: { title: "Report", description: "Report", category: "data.test", tags: ["report"],
      deliverable: { kind: "storage-program", accessModel: "public" } },
    pipeline: [
      { kind: "negotiate-rfq", parameters: { maxTurns: 4, timeoutSec: 600, rfqInitiator: "buyer" } },
      { kind: "commit-payee-bound-agreement" }, { kind: "pay-dem", parameters: { rail: rail.railId } },
      { kind: "deliver-storage-program" },
    ],
    ...patch,
  },
});
const { listing, pin } = offer();
const authority = {
  verifiedListing: { disposition: "verified" as const, listing, pin }, selectedRail: rail,
  buyer: buyer.input, seller: seller.input, payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: payee }],
};
const lastMessageHash = sha256Hex("accept");
const session: RfqSessionState = {
  rfqSessionVersion: "1", status: "accepted", jobId, channelId: sha256Hex("channel"), listingPin: pin,
  buyer: buyer.binding, seller: seller.binding, pricing, initiator: "buyer", maxTurns: 4, timeoutMs: 600_000,
  startedAt: generatedAt - 1000, awaitingSince: generatedAt - 1, expectedSender: buyer.claim,
  turnCount: 2, lastSequence: 3, lastMessageHash,
  standingProposal: { rfqProposalVersion: "1", price: price("2.3"), proposer: seller.claim, sequence: 2 },
  agreed: { ...price("2.3"), sequence: 3, messageHash: lastMessageHash },
};

async function fixture(patch: Record<string, unknown> = {}, edit?: (a: PayeeBoundAgreementDocument) => void,
  { listing, pin }: ReturnType<typeof offer> = authority.verifiedListing, committedAt = expires) {
  const draft = deriveRfqAgreement({ ...authority, session, generatedAt });
  if (!("payeeBoundAgreementVersion" in draft)) throw new Error("Expected a payout");
  const agreement: PayeeBoundAgreementDocument = structuredClone({ ...draft, signatures: [] });
  agreement.listingRef = pin;
  edit?.(agreement);
  const agreementHash = contentHash({ ...agreement });
  agreement.signatures = [buyer, seller].map(({ claim, sign }) => ({
    party: claim, algorithm: "ed25519",
    value: sign(Buffer.from("dacs-payee-bound-agreement:v1:" + agreementHash)).toString("base64url"),
  }));
  const binding = await fixtureBinder(wire)({ record: wire.TP1_APPROVED_IDENTITY_RECORD,
    local: { endpoint: "https://rpc.identity.invalid/", transportAuthority: "test", connectionId: "1" } });
  const scope = { seller: seller.claim, listingPin: pin, binding, request: { jobId, agreementHash, buyer: buyer.claim } };
  const commitment = wireCommitment({
    seller, buyer: buyer.claim, jobId, agreementHash, listingPin: pin, committedAt, patch: { pattern: "rfq", ...patch },
    receipt: { writer: seller.claim, transactionRef: { kind: "demos-storage-program", value: tx } },
  });
  const projection = { jobId, agreementHash, price: agreement.terms.price, payee, deadline: agreement.terms.deadline };
  const reader = Object.assign(vi.fn(() => "valid"), { chainIdentity });
  const check = () => commitmentReceiptTime(received(commitment), received(agreement), received(listing), reader, scope);
  const projected = () => projectedCommitmentReceiptTime(received(commitment), projection, received(listing), reader, scope);
  return { check, projected, binding, reader, agreementHash, agreement, scope, commitment, projection };
}

const held = (result: Promise<number>) => expect(result).rejects.toMatchObject({ code: "continuation_commitment_invalid" });
const disagrees = (result: Promise<number>) => expect(result).rejects.toMatchObject({ code: "continuation_agreement_invalid" });

test("Finality distinguishes unsupported phases from invalid Listing terms", async () => {
  const [talk, commit, pay, delivery] = listing.pipeline;
  for (const pipeline of [
    [talk, { kind: "commit-agreement" }, pay, delivery],
    [talk, commit, { ...pay, kind: "pay-x402" }, delivery],
    [talk, commit, pay, { kind: "deliver-entitlement" }],
    [talk, commit, pay, delivery, { kind: "rate" }],
  ]) {
    const f = await fixture({}, undefined, offer({ pipeline }));
    for (const check of [f.check, f.projected]) {
      await expect(check()).rejects.toMatchObject({ code: "continuation_phase_unsupported" });
    }
    expect(f.reader).not.toHaveBeenCalled();
  }
  const bad = await fixture({}, undefined, offer({ terms: { deadlineSecAfterCommit: 0 } }));
  await expect(bad.check()).rejects.toMatchObject({ code: "continuation_listing_invalid" });
});

test("Finality authenticates inclusion again at the inclusive Listing end", async () => {
  const f = await fixture();
  expect(await f.check()).toBe(expires);
  f.reader.mockReturnValue("indeterminate");
  await expect(f.check()).rejects.toMatchObject({ code: "commitment_unverified" });
  f.reader.mockReturnValue("error");
  await expect(f.check()).rejects.toMatchObject({ code: "commitment_unverified" });
  f.reader.mockReturnValue("invalid");
  await held(f.check());
  expect(f.reader).toHaveBeenCalledTimes(4);
});

test("Finality checks the signed record against the retained scope", async () => {
  for (const patch of [
    { listingRef: { ...pin, version: 2 } }, { parties: [seller.claim, buyer.claim] },
    { jobId: "01" + "B".repeat(24) }, { pattern: "fixed-price" }, { agreementHash: sha256Hex("other") },
  ]) await held((await fixture(patch)).check());
});

test("Finality requires the seller signature and the approved reader chain", async () => {
  const f = await fixture();
  f.commitment.record.signature.signer = buyer.claim;
  await held(f.check());
  f.commitment.record.signature.signer = seller.claim;
  f.reader.chainIdentity = "other";
  await expect(f.check()).rejects.toMatchObject({ code: "commitment_reader_chain_mismatch" });
});

test("Finality rechecks both contributions in order and requires the private copy", async () => {
  const f = await fixture();
  for (const signature of f.agreement.signatures) {
    const saved = signature.value;
    signature.value = proof("other", Buffer.from("draft")).toString("base64url");
    await disagrees(f.check());
    signature.value = saved;
  }
  f.agreement.signatures.reverse();
  await disagrees(f.check());
  await disagrees(commitmentReceiptTime(received(f.commitment), undefined, received(listing), f.reader, f.scope));
});

test("Finality binds the agreed pattern, price band, single payout and exact duration", async () => {
  const upper = await fixture({}, a => { a.terms.price = price("2.8"); });
  expect(await upper.check()).toBe(expires);
  const edits: ((a: PayeeBoundAgreementDocument) => void)[] = [
    a => { Object.assign(a, { identityBoundAgreementVersion: "1" }); },
    a => { Object.assign(a.terms, { priorPaymentDispositionRef: buyer.binding.vetRecordRef }); },
    a => { a.derivedFromChannel = { subnet: sha256Hex("channel"), lastMessageHash: "other" }; },
    a => { a.derivedFromPattern = "fixed-price"; }, a => { a.terms.price = price("2.9"); },
    a => { a.terms.payoutBindings[0]!.payeeAddress = "elsewhere"; },
    a => { a.terms.payoutBindings.push(a.terms.payoutBindings[0]!); },
  ];
  for (const edit of edits) await disagrees((await fixture({}, edit)).check());
  await held((await fixture({}, a => { a.terms.deadline--; })).check());
});

test("Finality matches the native address, writer, transaction and established receipt", async () => {
  for (const change of [
    { nativeAddress: "other" }, { writer: buyer.claim }, { contentHash: sha256Hex("other") },
    { logicalAddress: "other" }, { state: "included" }, { observationDisposition: "indeterminate" },
    { substrate: "other" }, { transactionRef: { kind: "demos", value: tx } },
    { transactionRef: { kind: "demos-storage-program", value: sha256Hex("other") } },
  ]) {
    const f = await fixture();
    Object.assign(f.commitment.anchorReceipt, change);
    await held(f.check());
  }
  for (const change of [{ address: "other" }, { kind: "demos" }, { writeTxHash: sha256Hex("other") }]) {
    const changed = await fixture();
    Object.assign(changed.commitment.anchorTxRef, change);
    await held(changed.check());
  }
});

test("Finality uses the block time even with a timely creation and a consistent summary", async () => {
  const f = await fixture();
  f.commitment.committedAt++;
  await held(f.check());
  f.commitment.anchorReceipt.blockRef.timestamp++;
  await held(f.check());
  await held(f.projected());
});

test("The creation time covers the Agreement on both verification paths", async () => {
  const early = await fixture({ createdAt: generatedAt - 1 });
  const exact = await fixture({ createdAt: generatedAt });
  await held(early.check());
  await held(early.projected());
  expect(early.reader).not.toHaveBeenCalled();
  expect(await exact.check()).toBe(expires);
  expect(await exact.projected()).toBe(expires);
});

test("The receipt block falls within the Listing and the Agreement deadline", async () => {
  const deadline = generatedAt + duration;
  const wide = offer({ validity: { notBefore: listing.validity.notBefore, notAfter: deadline + 1 } });
  for (const at of [listing.validity.notBefore - 1, generatedAt - 1, generatedAt, deadline, deadline + 1]) {
    const f = await fixture({ createdAt: generatedAt }, undefined, wide);
    f.commitment.committedAt = f.commitment.anchorReceipt.blockRef.timestamp = at;
    for (const check of [f.check, f.projected]) {
      if (at === generatedAt || at === deadline) expect(await check()).toBe(at);
      else await held(check());
    }
  }
});

test("The projection implies a time within the signed Listing", async () => {
  const f = await fixture();
  for (const deadline of [duration - 1, listing.validity.notBefore + duration - 1]) {
    f.projection.deadline = deadline;
    await disagrees(f.projected());
  }
  expect(f.reader).not.toHaveBeenCalled();
  f.projection.deadline = listing.validity.notBefore + duration;
  expect(await f.projected()).toBe(expires);
});

test("Both paths apply the OS ceiling to a price within the band", async () => {
  const high = offer({ pricing: { ...pricing, bandCenter: price("9007199.254740992"), maxPct: 0 } });
  const top = await fixture({}, a => { a.terms.price = price("9007199.254740991"); }, high);
  expect(await top.check()).toBe(expires);
  expect(await top.projected()).toBe(expires);
  const over = await fixture({}, a => { a.terms.price = price("9007199.254740992"); }, high);
  await disagrees(over.check());
  await disagrees(over.projected());
});

test("The public check binds the closed adopted projection to the receipt", async () => {
  const f = await fixture();
  expect(await f.projected()).toBe(expires);
  for (const change of [{ agreementHash: sha256Hex("other") }, { price: price("3") }, { payee: "other" },
    { deadline: expires - 1 }, { amountOs: "2300000000" }]) {
    const next = await fixture();
    Object.assign(next.projection, change);
    await disagrees(next.projected());
  }
});

type Adapter = {
  readRfqCommitment(host: object, id: string, hash: string, purpose: string): Promise<unknown>;
  boundTermsMismatch(operation: object, agreement: object): string | null;
  protocolSupport(listing: object, mode: string): { supported: boolean };
  deliverableAddress(id: string): string;
  verifyDelivery(input: object): Promise<{ status: string; reasons?: string[] }>;
  bundleSession(input: object): object;
  agreementTerms(input: object): object;
};
const buyerModule = "../../packages/dacs-client/src/dacs/purchase-protocol.mjs";
const sellerModule = "../../packages/dacs-seller/src/dacs/purchase-protocol.mjs";
const protocols = { buyer: await import(buyerModule) as Adapter, seller: await import(sellerModule) as Adapter };

// Only the buyer reads a commitment back through its adapter.
const roles = ["buyer"] as const;
const endsAt = generatedAt + 630_000;
const requestEnd = endsAt + 1_260_000;
const end = endsAt + 1_800_000;
const payCutoff = end - 420_000;

async function adapter(role: "buyer" | "seller", at = expires, createdAt = at - 1000) {
  const protocol = protocols[role];
  const f = await fixture({ createdAt }, undefined, authority.verifiedListing, at);
  const { agreement, agreementHash, binding } = f;
  const operationId = role === "seller" ? jobId : "order";
  const terms = {
    jobId, listing: pin, buyer: buyer.claim, seller: seller.claim, payee, paymentPhaseIndex: 2, rail: rail.railId,
    price: { ...price("2.3"), amountOs: "2300000000" }, deadline: agreement.terms.deadline,
  };
  const output = { agreementHash, turnCount: 2 };
  const phaseSummary = { index: 0, kind: "negotiate-rfq", outcome: "ok" };
  const value = { agreement, agreementHash, rfqSession: session, output, contextDelta: { "negotiate-rfq": output }, phaseSummary: [phaseSummary], live: false };
  // Both hosts of the product mark the job of a price talk this way.
  const job = {
    priceTalk: true as const, role, jobId, operationId, authority: structuredClone(authority), stopped: false, preparedAt: generatedAt - 1000, queuedAt: generatedAt,
    arrivedAt: generatedAt + 1000, topPrice: "2.4", ends: { approval: end, session: end, delegation: end, command: end },
    lifecycle: { revision: 1, session, finalized: structuredClone(agreement) },
    talk: { revision: 2, endsAt, closedAt: generatedAt + 2000, purchase: { operationId, jobId, agreementHash } },
    adopted: { agreementHash, amountOs: terms.price.amountOs }, liveChain: chainIdentity,
    commitment: { agreementHash, pattern: "rfq", chain: chainIdentity, anchorReceipt: structuredClone(f.commitment.anchorReceipt) },
  };
  const swap = vi.fn(() => false);
  const host = {
    withJob: (_id: string, run: () => Promise<unknown>) => run(), read: () => structuredClone(job),
    authorized: vi.fn(() => true), clock: () => at + 1000, swap, binding,
    talkAllowed: vi.fn(() => true),
    resolve: () => ({ ok: true as const, value: structuredClone(value) }),
    readCommitment: vi.fn((address: string) => address === f.commitment.logicalAddress ? received(f.commitment) : undefined),
    readCommitmentReceipt: f.reader,
  };
  const read = (purpose = "deliver") => protocol.readRfqCommitment(host, jobId, agreementHash, purpose);
  return { ...f, protocol, job, value, host, swap, read, terms };
}

async function firstRead(role: "buyer", sentAt = requestEnd) {
  const f = await adapter(role, requestEnd + 30_000);
  Reflect.deleteProperty(f.job, "commitment");
  Object.assign(f.job, { commitmentRequestedAt: sentAt });
  return f;
}

test("A timely first request permits readback within the session", async () => {
  for (const role of roles) {
    const f = await firstRead(role);
    expect(await f.read("commit")).toMatchObject({ ok: true, value: { commitment: { committedAt: requestEnd + 30_000 } } });
    expect(f.host.talkAllowed).toHaveBeenCalled();
    expect(f.reader).toHaveBeenCalledOnce();
    expect(f.swap).not.toHaveBeenCalled();
    const late = await firstRead(role, requestEnd + 1);
    expect(await late.read("commit")).toEqual({ ok: false, code: "late" });
    expect(late.host.readCommitment).not.toHaveBeenCalled();
  }
});

test("The buyer distinguishes first-send permission from proof of a timely request", async () => {
  const f = await firstRead("buyer");
  const gate: Parameters<typeof wire.purchaseDeal>[0] = { ...f.host, withJob: (_id, run) => run() };
  expect(await wire.purchaseDeal(gate, jobId, f.agreementHash, "commit")).toEqual({ ok: false, code: "late" });
  Reflect.deleteProperty(f.job, "commitmentRequestedAt");
  expect(await f.read("commit")).toEqual({ ok: false, code: "late" });
  for (const time of [generatedAt, f.host.clock() + 1, 0.5]) {
    Object.assign(f.job, { commitmentRequestedAt: time });
    expect(await f.read("commit")).toEqual({ ok: false, code: "changed" });
  }
  expect(f.host.readCommitment).not.toHaveBeenCalled();
});

test("Only a first commitment read requires current talk permission", async () => {
  for (const role of roles) {
    const f = await firstRead(role);
    f.host.talkAllowed.mockReturnValue(false);
    expect(await f.read("commit")).toEqual({ ok: false, code: "denied" });
    f.host.talkAllowed.mockImplementation(() => { throw new Error("unavailable"); });
    expect(await f.read("commit")).toEqual({ ok: false, code: "store" });
    expect(f.host.readCommitment).not.toHaveBeenCalled();
    const delivery = await adapter(role);
    delivery.host.talkAllowed.mockImplementation(() => { throw new Error("unused"); });
    expect(await delivery.read()).toMatchObject({ ok: true });
    expect(delivery.host.talkAllowed).not.toHaveBeenCalled();
  }
});

test("The seller cannot ask for Pay and its saved job stays unchanged", async () => {
  const f = await adapter("seller", generatedAt + 5000);
  f.host.read = () => f.job;
  const before = structuredClone(f.job);
  const gate: Parameters<typeof wire.purchaseDeal>[0] = { ...f.host, withJob: (_id, run) => run() };
  expect(await wire.purchaseDeal(gate, jobId, f.agreementHash, "deliver")).toMatchObject({ ok: true });
  expect(await wire.purchaseDeal(gate, jobId, f.agreementHash, "pay")).toEqual({ ok: false, code: "denied" });
  expect(f.job).toStrictEqual(before);
  expect(f.swap).not.toHaveBeenCalled();
});

test("The payment route admits the agreed range amount and binds both parties to its exact OS value", async () => {
  const now = generatedAt + 5000;
  const f = await adapter("buyer", now);
  const { agreement, agreementHash, binding } = f;
  const price = { amount: "2.3", currency: "DEM", amountOs: "2300000000" };
  expect(await f.read("pay")).toMatchObject({ ok: true, value: { terms: { price, payee } } });
  const path = wire.DACS_SELLER_HTTP_PATHS.payments;
  const body = { jobId, txHash: sha256Hex("transfer"), payerPayingKey: buyer.claim.slice(-64) };
  const rawBody = Buffer.from(canonicalize(body));
  const retained = { jobId, agreementHash, seller: seller.claim, buyer: buyer.claim, ...stageAllocation(path) };
  const payload: wire.WireRequestPayload = {
    version: "1", kind: "request", method: "POST", path, jobId, buyer: buyer.claim, seller: seller.claim,
    listingPin: pin, agreementHash, bodyHash: sha256Hex(rawBody), nonce: Buffer.alloc(24, 1).toString("base64url"),
    expiresAt: now + 30_000, profile: binding.profile,
  };
  const signature = buyer.sign(wire.wireEnvelopeSigningBytes(payload)).toString("base64url");
  const header = Buffer.from(canonicalize({ payload, signature })).toString("base64url");
  const context = { binding, local: binding.local, purchaseProfile: binding.profile };
  const opened = await wire.openWireEnvelope(header, "request", context);
  const check = {
    ...context, path, rawBody, method: "POST", now, ready: true, retained, seller: seller.claim, listingPin: pin,
    signedListing: received(listing), commitment: received(f.commitment), readCommitmentReceipt: f.reader,
    requestJournal: journalFixture(wire).testJournal(),
  };
  const replaced = structuredClone(agreement);
  replaced.terms.price = pricing.bandCenter;
  await expect(wire.checkWireRequest(opened, { ...check, agreement: received(replaced) }))
    .rejects.toMatchObject({ code: "continuation_agreement_invalid" });
  const result = await checkAndReserve(opened, { ...check, agreement: received(agreement) });
  expect(result).toMatchObject({ body, readbackOnly: false, effect: { state: "new" } });
  expect(protocols.seller.agreementTerms(agreement)).toMatchObject({ price, payee });
});

test("The buyer checks Pay time again after reading the record", async () => {
  const f = await adapter("buyer", generatedAt + 5000);
  let now = payCutoff;
  f.host.clock = () => now;
  expect(await f.read("pay")).toMatchObject({ ok: true });
  f.host.readCommitment.mockImplementationOnce(() => {
    now++;
    return received(f.commitment);
  });
  expect(await f.read("pay")).toEqual({ ok: false, code: "late" });
  expect(f.swap).not.toHaveBeenCalled();
});

test.each(roles)("The %s checks session expiry after receipt verification", async role => {
  const f = await firstRead(role);
  let now = end - 1;
  f.host.clock = () => now;
  f.reader.mockImplementationOnce(() => {
    now++;
    return "valid";
  });
  expect(await f.read("commit")).toEqual({ ok: false, code: "expired" });
  expect(f.reader).toHaveBeenCalledOnce();
  expect(f.swap).not.toHaveBeenCalled();
});

test("A purchase stop or changed revision during inclusion holds the read", async () => {
  for (const code of ["stopped", "changed"]) {
    const f = await adapter("buyer", generatedAt + 5000);
    f.reader.mockImplementationOnce(() => {
      if (code === "stopped") f.job.stopped = true;
      else f.job.talk.revision++;
      return "valid";
    });
    expect(await f.read("pay")).toEqual({ ok: false, code });
    expect(f.swap).not.toHaveBeenCalled();
  }
});

test("The buyer resumes after expiry with the saved phase and no writes", async () => {
  const f = await adapter("buyer");
  const { terms, agreementHash } = f;
  const phase = { agreementHash, turnCount: 2 };
  expect(await f.read()).toEqual({ ok: true, value: {
    terms, output: phase, contextDelta: phase, phaseSummary: { index: 0, kind: "negotiate-rfq", outcome: "ok" },
    session: { jobId, listingRef: pin, phaseKind: "commit-payee-bound-agreement", orchestrator: seller.claim,
      buyer: buyer.binding, seller: seller.binding },
    commitment: { ...f.commitment, resumed: true },
  } });
  expect(f.reader).toHaveBeenCalledOnce();
  expect(f.swap).not.toHaveBeenCalled();
});

test("Both adapters support a price range, limit its amount and refuse a portable Agreement reference", async () => {
  for (const role of ["buyer", "seller"] as const) {
    const f = await adapter(role);
    const { protocol } = f;
    expect(protocol.protocolSupport(listing, "rfq").supported).toBe(true);
    const upper = { ...pricing, bandCenter: price("9007199.254740992"), maxPct: 0 };
    expect(protocol.protocolSupport({ ...listing, pricing: upper }, "rfq").supported).toBe(true);
    const copy = structuredClone(f.agreement);
    copy.terms.price = price("9007199.254740992");
    expect(() => protocol.agreementTerms(copy)).toThrow();
    copy.terms.price = price("9007199.254740991");
    expect(protocol.agreementTerms(copy)).toMatchObject({ price: { amountOs: "9007199254740991" } });
    expect(() => protocol.bundleSession({ agreement: f.agreement })).toThrow(/RFQ/);
  }
});

test("The buyer requires the purchase pointer, saved phase and receipt reader", async () => {
  for (const role of roles) {
    const f = await adapter(role);
    f.job.talk.purchase.agreementHash = sha256Hex("other");
    expect(await f.read()).toEqual({ ok: false, code: "changed" });
    f.job.talk.purchase.agreementHash = f.agreementHash;
    f.value.output.turnCount++;
    expect(await f.read()).toEqual({ ok: false, code: "agreement" });
    f.value.output.turnCount--;
    f.value.phaseSummary[0]!.kind = "negotiate-fixed-price";
    expect(await f.read()).toEqual({ ok: false, code: "agreement" });
    f.value.phaseSummary[0]!.kind = "negotiate-rfq";
    Reflect.deleteProperty(f.host, "readCommitmentReceipt");
    expect(await f.read()).toEqual({ ok: false, code: "runtime" });
    expect(f.host.readCommitment).not.toHaveBeenCalled();
  }
});

test("The buyer selects its own role and a range before calling purchase hooks", async () => {
  for (const role of roles) {
    const f = await adapter(role);
    f.job.role = "seller";
    expect(await f.read()).toEqual({ ok: false, code: "invalid" });
    f.job.role = role;
    Object.assign(f.job.authority.verifiedListing, tp1Listing({ seller }));
    expect(await f.read()).toEqual({ ok: false, code: "invalid" });
    expect(f.host.authorized).not.toHaveBeenCalled();
    expect(f.host.readCommitment).not.toHaveBeenCalled();
  }
});

test("The buyer requires the Listing signature, reader identity and saved chain", async () => {
  for (const role of roles) {
    const signed = await adapter(role);
    signed.job.authority.verifiedListing.listing.signature.value = proof("other", Buffer.from("offer")).toString("base64url");
    const wrong = await adapter(role);
    wrong.reader.chainIdentity = "other";
    const proxy = await adapter(role);
    proxy.host.readCommitmentReceipt = new Proxy(proxy.reader, {});
    const chain = await adapter(role);
    chain.job.commitment.chain = "other";
    for (const f of [signed, wrong, proxy, chain]) {
      expect(await f.read()).toEqual({ ok: false, code: "commitment" });
      expect(f.host.readCommitment).not.toHaveBeenCalled();
    }
  }
});

test("Only admitted commitment bytes with a consistent summary resume", async () => {
  for (const role of roles) {
    const f = await adapter(role);
    expect(f.commitment.resumed).toBe(false);
    expect(await f.read()).toMatchObject({ ok: true, value: { commitment: { resumed: true } } });
    f.host.readCommitment.mockReturnValueOnce(f.commitment);
    expect(await f.read()).toEqual({ ok: false, code: "commitment" });
    f.host.readCommitment.mockReturnValueOnce(received({ ...f.commitment, extra: true }));
    expect(await f.read()).toEqual({ ok: false, code: "commitment" });
    const early = await adapter(role, expires, generatedAt - 1);
    expect(await early.read()).toEqual({ ok: false, code: "commitment" });
    expect(early.reader).not.toHaveBeenCalled();
    const exact = await adapter(role, expires, generatedAt);
    expect(await exact.read()).toMatchObject({ ok: true });
  }
});

test("The buyer retains read errors only on the local refusal", async () => {
  for (const role of roles) {
    const f = await adapter(role);
    const cause = new Error("unavailable");
    f.host.readCommitment.mockImplementationOnce(() => { throw cause; });
    const result = await f.read();
    expect(result).toHaveProperty("cause", cause);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ ok: false, code: "commitment" });
    expect(f.reader).not.toHaveBeenCalled();
  }
});

test("Further reads require the retained finalized receipt for this commitment", async () => {
  for (const role of roles) {
    for (const field of ["contentHash", "nativeAddress", "transactionRef", "blockRef", "absent"]) {
      const f = await adapter(role, generatedAt + 5000);
      const saved = f.job.commitment.anchorReceipt;
      if (field === "contentHash") saved.contentHash = sha256Hex("other record");
      if (field === "nativeAddress") saved.nativeAddress = "other";
      if (field === "transactionRef") saved.transactionRef.value = sha256Hex("other tx");
      if (field === "blockRef") saved.blockRef.timestamp++;
      if (field === "absent") Reflect.deleteProperty(f.job.commitment, "anchorReceipt");
      for (const purpose of ["pay", "deliver"]) {
        expect(await f.read(purpose)).toEqual({ ok: false, code: "commitment" });
      }
      expect(f.reader).not.toHaveBeenCalled();
    }
  }
});

test("A different accepted channel holds the private read", async () => {
  const f = await adapter("buyer");
  f.value.rfqSession = { ...session, channelId: sha256Hex("other channel") };
  expect(await f.read()).toEqual({ ok: false, code: "agreement" });
  expect(f.host.readCommitment).not.toHaveBeenCalled();
});

test("Pay and delivery reads authenticate the exact record and inclusion on each use", async () => {
  for (const purpose of ["pay", "deliver"]) {
    const f = await adapter("buyer", generatedAt + 5000);
    f.host.clock = () => generatedAt + 10_000;
    expect(await f.read(purpose)).toMatchObject({ ok: true });
    const contribution = f.agreement.signatures[1]!;
    const original = contribution.value;
    contribution.value = proof("other", Buffer.from("sale")).toString("base64url");
    f.job.lifecycle.finalized = structuredClone(f.agreement);
    expect(await f.read(purpose)).toEqual({ ok: false, code: "commitment" });
    contribution.value = original;
    f.job.lifecycle.finalized = structuredClone(f.agreement);
    f.reader.mockReturnValue("invalid");
    expect(await f.read(purpose)).toEqual({ ok: false, code: "commitment" });
    f.reader.mockReturnValue("valid");
    f.commitment.committedAt++;
    expect(await f.read(purpose)).toEqual({ ok: false, code: "commitment" });
    f.commitment.committedAt--;
    f.commitment.anchorTxRef.writeTxHash = sha256Hex("other");
    expect(await f.read(purpose)).toEqual({ ok: false, code: "commitment" });
    f.commitment.anchorTxRef.writeTxHash = tx;
    f.commitment.record.signature.value = proof("other", Buffer.from("record")).toString("base64url");
    expect(await f.read(purpose)).toEqual({ ok: false, code: "commitment" });
  }
});

test("Buyer terms require the adopted hash, exact decimal, OS and deadline", async () => {
  const { protocol, agreement, agreementHash, terms } = await adapter("buyer");
  const saved = { buyer: { wallet: "0x" + buyer.claim.slice(-64) }, seller: { payee, claim: seller.claim },
    protocol: { jobId }, listing: pin, rail: rail.railId, agreementHash, price: terms.price, deadline: terms.deadline };
  const check = (patch: object) => protocol.boundTermsMismatch({ terms: { ...saved, ...patch } }, agreement);
  expect(check({})).toBeNull();
  expect(check({ agreementHash: sha256Hex("other") })).toBe("agreement");
  expect(check({ deadline: terms.deadline - 1 })).toBe("deadline");
  expect(check({ price: { ...terms.price, amount: "2.5" } })).toBe("price");
  expect(check({ price: { ...terms.price, amountOs: "2300000001" } })).toBe("price");
});

test("Buyer terms keep fixed, unpriced and adopted purchases separate", async () => {
  const { protocol, agreement, agreementHash, terms } = await adapter("buyer");
  const base = { buyer: { wallet: "0x" + buyer.claim.slice(-64) }, seller: { payee, claim: seller.claim },
    protocol: { jobId }, listing: pin, rail: rail.railId };
  const fixed = { ...agreement, derivedFromPattern: "fixed-price" };
  const priced = { ...base, price: terms.price };
  const adopted = { ...priced, deadline: terms.deadline, agreementHash };
  expect(protocol.boundTermsMismatch({ terms: base }, fixed)).toBe("price");
  expect(protocol.boundTermsMismatch({ terms: priced }, fixed)).toBeNull();
  expect(protocol.boundTermsMismatch({ terms: priced }, agreement)).toBe("agreement");
  expect(protocol.boundTermsMismatch({ terms: adopted }, fixed)).toBe("agreement");
  expect(protocol.boundTermsMismatch({ terms: { ...adopted, seller: { ...base.seller, claim: buyer.claim } } }, agreement)).toBe("parties");
  const decimal = structuredClone(agreement);
  decimal.terms.price.amount = "2.30";
  expect(protocol.boundTermsMismatch({ terms: adopted }, decimal)).toBe("agreement");
});

test.each(roles)("The %s matches delivery to the checked payment and pinned Listing", async role => {
  const { protocol, agreement, agreementHash } = await adapter(role);
  const observed = { txHash: tx, blockNumber: 12 };
  const shared = { evidenceVersion: "1", jobId, observedAt: expires, outcome: "success",
    signature: { algorithm: "ed25519", signer: seller.claim, value: proof("fixture", Buffer.from("data")).toString("base64url") } };
  const paid = { ...shared, phase: "pay-dem", paymentTxRefs: [{ kind: "demos", ...observed }], paymentAmount: price("2.3"),
    settlementFinality: { model: "bft-final", finalityObservedAt: expires } };
  const payment = { observed, record: { status: "present", artifact: paid } };
  const check = (patch: object, evidence: unknown) => {
    const report = { jobId, agreementHash, listing: pin, settlementId: "demos:" + tx, ...patch };
    const delivery = { ...shared, phase: "deliver-storage-program", deliverableContentHash: sha256Hex(canonicalize(report)),
      deliverableAnchor: { kind: "storage-program", locator: protocol.deliverableAddress(jobId) } };
    return protocol.verifyDelivery({ agreement, payment: evidence, deliverable: { status: "present", artifact: report },
      evidenceRecord: { status: "present", artifact: delivery } });
  };
  expect(await check({}, payment)).toMatchObject({ status: "verified" });
  for (const result of [
    await check({ settlementId: "demos:" + sha256Hex("other") }, payment),
    await check({ listing: { ...pin, version: 2 } }, payment),
    await check({}, undefined),
    await check({}, { ...payment, observed: { ...observed, blockNumber: 13 } }),
    await check({}, { ...payment, record: { status: "present", artifact: { ...paid, paymentAmount: price("2.5") } } }),
  ]) {
    expect(result).toMatchObject({ status: "rejected", reasons: ["delivery report does not match the verified payment and Listing"] });
  }
});

test("an omitted list price choice and explicit undefined select the same fixed purchase", () => {
  const fixed = { disposition: "verified" as const, ...tp1Listing({ seller }) };
  expect(wire.classifyPurchase(fixed)).toMatchObject({ kind: "fixed" });
  expect(wire.classifyPurchase(fixed, undefined)).toEqual(wire.classifyPurchase(fixed));
});

test("ordinary signed routes exclude the negotiation entry effect", () => {
  const path = "/dacs/v1/negotiations/entry";
  expect(wire.findDacsSellerHttpRoute("POST", path)).toBeNull();
  expect(wire.isPreAgreementRoute(path)).toBe(false);
  expect(wire.DACS_SELLER_HTTP_ROUTES.filter(r => r.auth === "signed" && r.effect === "effect")
    .map(r => r.path)).toEqual(["agreements/proposals", "commitments", "payments", "bundles/request",
      "bundles/countersignature", "commitments/signature", "agreements/context"].map(p => "/dacs/v1/" + p));
});
