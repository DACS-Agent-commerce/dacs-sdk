import { afterEach, expect, test, vi } from "vitest";
import { contentHash } from "../../src/canonical/hash.js";
import { planDirectAgreement } from "../../src/negotiate/directAgreement.js";
import { commitmentReceiptTime, projectedCommitmentReceiptTime } from "../../src/wire/commitment.js";
import * as wire from "../../src/wire/index.js";
import { purchaseDeal } from "../../src/wire/purchaseDeal.js";
import { rangeEnds } from "../../src/wire/rangeEnds.js";
import { acceptedTalk, checks, digest, generatedAt } from "../support/directAgreement.js";
import { buyer, JOB_ID, NOW, seller, type Party } from "../support/negotiationTalk.js";
import { fixtureBinder } from "../wire/authorityFixture.js";
import { received, validReceipt, wireCommitment } from "../wire/commitmentFixture.js";

const permission = vi.hoisted(() => ({ enabled: true }));
vi.mock("../../src/wire/rfqSelection.js", async original => ({
  ...await original<typeof import("../../src/wire/rfqSelection.js")>(),
  get LIST_PRICE_ENABLED() { return permission.enabled; },
}));
afterEach(() => { permission.enabled = true; });

// Choose the centre counter before the fixture signs and applies its three turns.
vi.mock("../support/negotiationConnection.js", async original => {
  const support = await original<typeof import("../support/negotiationConnection.js")>();
  return { ...support, packetOf: (...args: Parameters<typeof support.packetOf>) => {
    if (args[2] === "counter") args[4] = { ...args[4], amount: "10" };
    return support.packetOf(...args);
  } };
});

const price = { amount: "10", currency: "DEM" } as const;

test("Strict ends require four buyer and three seller bounds", () => {
  const deadline = 3_601_001;
  const common = { session: deadline - 1, delegation: deadline - 1, command: deadline - 1 };
  for (const role of ["buyer", "seller"] as const) {
    const ends = role === "buyer" ? { ...common, approval: deadline - 1 } : common;
    for (const field of Object.keys(ends)) {
      for (const offset of [-1, 0, 1]) {
        expect(rangeEnds(role, { ...ends, [field]: deadline + offset }, deadline).ok).toBe(offset === -1);
      }
    }
  }
  expect(rangeEnds("buyer", common, deadline).ok).toBe(false);
});

function signature(hash: string, author: Party) {
  const bytes = Buffer.from("dacs-payee-bound-agreement:v1:" + hash);
  return { party: author.claim, algorithm: "ed25519" as const, value: Buffer.from(author.sign(bytes)).toString("base64url") };
}
const signatures = (hash: string) => [signature(hash, buyer), signature(hash, seller)];

type Role = "buyer" | "seller";
type Gate = Parameters<typeof purchaseDeal>[0];
type Job = NonNullable<Awaited<ReturnType<Gate["read"]>>>;
type Resolved = Extract<Awaited<ReturnType<Gate["resolve"]>>, { ok: true }>["value"];
type Purpose = Parameters<typeof purchaseDeal>[3];
type Deal = Awaited<ReturnType<typeof closed>>;

/** One accepted talk at the centre price and its Agreement, signed by both. */
async function closed() {
  const talk = await acceptedTalk({ rules: true, fallback: true });
  const plan = planDirectAgreement(checks(generatedAt), talk, { generatedAt });
  if (!plan.ok) throw new Error(plan.code);
  const { draft, agreementHash } = plan.value;
  if (!("payeeBoundAgreementVersion" in draft)) throw new Error("Missing payout");
  const { session } = talk.record;
  const phase = { agreementHash, turnCount: session.turnCount };
  const value: Resolved = {
    agreement: { ...draft, signatures: signatures(agreementHash) }, agreementHash, rfqSession: session,
    output: phase, contextDelta: { "negotiate-rfq": phase },
    phaseSummary: [{ index: 0, kind: "negotiate-rfq", outcome: "ok" }], live: true,
  };
  return { talk, value };
}

function purchase(deal: Deal, role: Role, purpose: Purpose = "adopt") {
  const { binding: { authority }, B, ends: { approval, ...ends }, record: { session } } = deal.talk;
  const value = structuredClone(deal.value);
  const { agreementHash } = value;
  const operationId = role === "buyer" ? "operation" : JOB_ID;
  const talk: NonNullable<Job["talk"]> = { revision: 1, endsAt: B, closedAt: generatedAt };
  const job: Job = {
    role, jobId: JOB_ID, operationId, authority: structuredClone(authority), stopped: false, priceTalk: true, talk,
    lifecycle: { revision: 1, session, finalized: structuredClone(value.agreement) },
    ...(role === "buyer" ? { ends: { ...ends, approval }, preparedAt: NOW, queuedAt: generatedAt, topPrice: "10" } :
      { ends, boundHash: agreementHash, arrivedAt: generatedAt, admission: { agreementHash, admittedAt: generatedAt } }),
  };
  if (purpose !== "adopt") {
    talk.purchase = { jobId: JOB_ID, operationId, agreementHash };
    if (role === "buyer") job.adopted = { agreementHash, amountOs: "10000000000" };
  }
  if (purpose === "deliver" || purpose === "pay") {
    job.commitment = { agreementHash, pattern: value.agreement.derivedFromPattern, chain: "local" };
    job.liveChain = "local";
  }
  let now = generatedAt;
  const writes: string[] = [];
  const host: Gate = {
    withJob: (_id, run) => run(), clock: () => now, read: () => structuredClone(job),
    talkAllowed: () => {
      if (job.commitment) throw new Error("Committed");
      return true;
    },
    authorized: () => true,
    resolve: () => ({ ok: true, value: structuredClone(value) }),
    swap: (saved, pointer, through) => {
      if (saved.talk.revision !== job.talk!.revision || job.stopped || now > through) return false;
      job.talk!.purchase = pointer;
      job.talk!.revision++;
      writes.push("pointer");
      return true;
    },
  };
  return { job, value, host, writes, clock(t: number) { now = t; },
    run: () => purchaseDeal(host, JOB_ID, agreementHash, purpose) };
}

const changes: ((value: Resolved) => void)[] = [
  v => { v.agreement.derivedFromPattern = "fixed-price"; },
  v => { v.agreement.listingRef.version++; },
  v => { v.agreement.terms.payoutBindings[0]!.payeeAddress = "other"; },
  v => { v.agreement.signatures[1]!.value = "other"; },
  v => { v.agreementHash = digest("other"); },
];

test("A talk that ends at the centre price needs its own evidence through adoption and later checks", async () => {
  const deal = await closed();
  const adopted = purchase(deal, "buyer");
  expect(adopted.value.agreement.terms.price).toEqual(price);
  expect(adopted.value.agreement.derivedFromChannel?.subnet).toBe(deal.talk.record.channelId);
  expect((await adopted.run()).ok).toBe(true);
  expect(adopted.writes).toEqual(["pointer"]);
  const body = { jobId: JOB_ID, listingRef: deal.talk.binding.authority.verifiedListing.pin, pattern: "fixed-price", price };
  for (const purpose of ["adopt", "commit", "pay", "deliver"] as const) {
    const f = purchase(deal, purpose === "commit" || purpose === "deliver" ? "seller" : "buyer", purpose);
    const original = structuredClone(f.value);
    for (const evidence of [null, { ...body, choiceId: contentHash(body) }]) {
      Reflect.set(f.value, "rfqSession", evidence);
      expect((await f.run()).ok).toBe(false);
    }
    for (const change of changes) {
      const copy = structuredClone(original);
      change(copy);
      Object.assign(f.value, copy);
      expect((await f.run()).ok).toBe(false);
    }
    expect(f.writes).toEqual([]);
  }
  const held = purchase(deal, "buyer");
  held.value.live = false;
  expect((await held.run()).ok).toBe(false);
  expect(held.writes).toEqual([]);
});

/** The same terms as an Agreement without a talk. */
function withoutTalk({ value }: Deal) {
  const rest = Object.fromEntries(Object.entries(value.agreement).filter(([name]) => name !== "signatures" && name !== "derivedFromChannel")) as
    Omit<typeof value.agreement, "signatures" | "derivedFromChannel">;
  const draft = { ...rest, derivedFromPattern: "fixed-price" as const };
  const agreementHash = contentHash(draft);
  return { agreement: { ...draft, signatures: signatures(agreementHash) }, agreementHash };
}

async function evidence(deal: Deal, pattern = "fixed-price") {
  const { listing, pin } = deal.talk.binding.authority.verifiedListing;
  const { agreementHash, agreement } = pattern === "rfq" ? deal.value : withoutTalk(deal);
  const binding = await fixtureBinder(wire)({ record: wire.TP1_APPROVED_IDENTITY_RECORD,
    local: { endpoint: "https://rpc.identity.invalid/", transportAuthority: "test", connectionId: "1" } });
  const scope = { seller: seller.claim, binding, listingPin: pin,
    request: { jobId: JOB_ID, agreementHash, buyer: buyer.claim },
    sellerReceipt: { agreementHash, reservedMaximumOs: "10000000000" } };
  const committedAt = generatedAt + 1000;
  const record = wireCommitment({ buyer: buyer.claim, seller, listingPin: pin, jobId: JOB_ID,
    agreementHash, committedAt, patch: { pattern },
    receipt: { writer: seller.claim, transactionRef: { kind: "demos-storage-program", value: "c".repeat(64) } } });
  const projection = { jobId: JOB_ID, agreementHash, price: { ...price } as { amount: string; currency: string },
    payee: agreement.terms.payoutBindings[0]!.payeeAddress, deadline: agreement.terms.deadline };
  return { scope, projection, record, listing, committedAt, agreement };
}

test("Projected commitment checks the signed permission, centre, receipt hash and finality", async () => {
  const deal = await closed();
  for (const pattern of ["fixed-price", "rfq"]) {
    const { scope, projection, record, listing, committedAt } = await evidence(deal, pattern);
    const check = () => projectedCommitmentReceiptTime(received(record), projection, received(listing), validReceipt, scope);
    expect(await check()).toBe(committedAt);
    projection.price.amount = "9";
    if (pattern === "rfq") expect(await check()).toBe(committedAt);
    else await expect(check()).rejects.toThrow();
    projection.price.amount = "10";
    projection.payee = "other";
    await expect(check()).rejects.toThrow();
    projection.payee = "0x" + seller.claim.slice(-64);
    const { sellerReceipt } = scope;
    sellerReceipt.agreementHash = digest("other");
    await expect(check()).rejects.toThrow();
    sellerReceipt.agreementHash = projection.agreementHash;
    Reflect.deleteProperty(scope, "sellerReceipt");
    await expect(check()).rejects.toThrow();
    scope.sellerReceipt = sellerReceipt;
    record.anchorReceipt.state = "pending";
    await expect(check()).rejects.toThrow();
    record.anchorReceipt.state = "finalized";
    permission.enabled = false;
    await expect(check()).rejects.toThrow();
    permission.enabled = true;
    expect(await check()).toBe(committedAt);
    record.record.signature.value = "other";
    await expect(check()).rejects.toThrow();
  }
  for (const flag of [false, undefined]) {
    const { listing, pin } = deal.talk.binding.authority.verifiedListing;
    const params = listing.pipeline[0]!.parameters!;
    if (flag === undefined) delete params.fixedPriceFallback;
    else params.fixedPriceFallback = flag;
    pin.contentHash = contentHash({ ...listing });
    listing.signature.value = Buffer.from(seller.sign(Buffer.from("dacs-listing:v1:" + pin.contentHash))).toString("base64url");
    const { scope, record, projection } = await evidence(deal);
    await expect(projectedCommitmentReceiptTime(received(record), projection, received(listing), validReceipt, scope)).rejects.toThrow();
  }
});

test("The commitment reader refuses an Agreement without a talk on a price range", async () => {
  const { scope, listing, record, agreement } = await evidence(await closed());
  await expect(commitmentReceiptTime(received(record), received(agreement), received(listing), validReceipt, scope)).rejects.toThrow();
});

test("Seller writes require the saved verified commitment on the live chain, including retries", async () => {
  const deal = await closed();
  const f = purchase(deal, "seller", "deliver");
  f.clock(deal.talk.B + 3_600_000);
  f.job.paid = true;
  f.job.stopped = true;
  const saved = f.job.commitment!;
  for (const retry of [false, true]) {
    expect((await f.run()).ok).toBe(true);
    f.job.liveChain = "other";
    expect((await f.run()).ok).toBe(false);
    f.job.liveChain = saved.chain;
    delete f.job.commitment;
    expect((await f.run()).ok).toBe(false);
    f.job.commitment = { ...saved, pattern: "fixed-price" };
    expect((await f.run()).ok).toBe(false);
    f.job.commitment = retry ? structuredClone(saved) : saved;
  }
  expect(f.writes).toEqual([]);
});

test("Delivery eligibility requires separate payment proof for release", async () => {
  const f = purchase(await closed(), "seller", "deliver");
  const result = await f.run();
  expect(result.ok && !Object.hasOwn(result.value, "paid")).toBe(true);
  f.job.stopped = true;
  expect((await f.run()).ok).toBe(false);
});

test("Payment eligibility preserves an earlier handoff for reconciliation", async () => {
  const f = purchase(await closed(), "buyer", "pay");
  f.job.handedOffAt = generatedAt;
  for (const now of [generatedAt, f.job.ends.session - 1]) {
    f.clock(now);
    expect((await f.run()).ok).toBe(true);
    expect(f.job.handedOffAt).toBe(generatedAt);
  }
});

test("A restart on either side of the pointer swap retains one adoption", async () => {
  const deal = await closed();
  for (const role of ["buyer", "seller"] as const) {
    for (const cut of ["before", "after"]) {
      const f = purchase(deal, role);
      const swap = f.host.swap;
      f.host.swap = async (...args) => {
        if (cut === "after") await swap(...args);
        throw new Error("Interrupted");
      };
      expect((await f.run()).ok).toBe(false);
      expect(f.writes.length).toBe(cut === "after" ? 1 : 0);
      const restart = purchase(deal, role);
      restart.job.talk = structuredClone(f.job.talk);
      expect((await restart.run()).ok).toBe(true);
      expect([...f.writes, ...restart.writes]).toEqual(["pointer"]);
    }
  }
});
