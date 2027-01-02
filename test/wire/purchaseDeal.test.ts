import { expect, test, vi } from "vitest";
import { sha256Hex } from "../../src/canonical/hash.js";
import * as rfq from "../../src/negotiate/rfqAgreement.js";
import { classifyPurchase, purchaseDeal } from "../../src/wire/index.js";
import {
  type Agreement, type Job, type Purpose, adopted, band, binding, closed, committed, contradictions,
  conversation, end, fixture, generatedAt, jobId, margins, outbox, paidWithoutCopy, preparedBuyer, requestEnd,
  roles, selectPair, sessionEnd, stopRace, timeout,
} from "./purchaseDealFixture.js";

test("Pairs select exactly the two matching pricing, phase, Agreement and commitment combinations", async () => {
  const kinds = ["rfq", "fixed-price"] as const;
  for (const pricing of kinds) for (const phase of kinds) for (const pattern of kinds) for (const tag of kinds) {
    const f = fixture();
    selectPair(f, pricing, phase, pattern);
    const { agreementHash } = f.value;
    f.job.commitment = { pattern: tag, agreementHash, chain: "local" };
    if (pricing === "rfq") {
      f.job.talk.purchase = f.pointer();
      f.job.adopted = { agreementHash, amountOs: "2300000000" };
    }
    if (pricing !== phase) await f.refused(pricing === "fixed-price" ? "listing" : "invalid", "pay");
    else if (pricing !== pattern) await f.refused("agreement", "pay");
    else if (pattern !== tag) await f.refused("commitment", "pay");
    else expect(await f.run("pay")).toStrictEqual({ ok: true, value: f.value });
  }
  const f = fixture();
  delete f.job.lifecycle.finalized;
  await f.refused("missing");
  f.seal();
  await f.refused("commitment", "pay");
  await f.refused("invalid", "other" as Purpose);
  await f.refused("invalid", { purpose: "adopt", price: "2.3" } as unknown as Purpose);
  Reflect.deleteProperty(f.host, "resolve");
  await f.refused("runtime");
});

test.each(roles)("A finalized %s talk needs its saved session", async role => {
  const f = fixture(role);
  const { session } = f.job.lifecycle;
  Reflect.deleteProperty(f.job.lifecycle, "session");
  await f.refused("missing");
  Reflect.set(f.job.lifecycle, "session", null);
  await f.refused("missing");
  f.job.lifecycle.session = session;
  await adopted(f);
});

test("Fixed prices keep the Listing refusal and require a result without an RFQ session", async () => {
  const crossed = fixture();
  selectPair(crossed, "fixed-price", "rfq", "fixed-price");
  crossed.job.authority.verifiedListing.pin.contentHash = sha256Hex("other");
  await crossed.refused("listing");
  const f = fixture("seller");
  const lifecycle = f.job.lifecycle;
  selectPair(f, "fixed-price", "fixed-price", "fixed-price");
  expect(await f.run("commit")).toStrictEqual({ ok: true, value: f.value });
  f.job.commitment = { pattern: "fixed-price", agreementHash: f.value.agreementHash, chain: "local" };
  expect(await f.run("deliver")).toStrictEqual({ ok: true, value: f.value });
  f.value.rfqSession = lifecycle.session;
  await f.refused("agreement", "deliver");
  f.value.rfqSession = null;
  f.job.lifecycle = lifecycle;
  expect(await f.run("deliver")).toStrictEqual({ ok: true, value: f.value });
});

for (const role of roles) {
  test.each(["amount", "currency"] as const)(`A fixed ${role} Agreement binds the Listing %s`, async field => {
    const f = fixture(role);
    selectPair(f, "fixed-price", "fixed-price", "fixed-price");
    f.agreement.terms.price[field] = field === "amount" ? "2.300000001" : "USD";
    f.seal();
    await f.refused("agreement", "commit");
    committed(f, "fixed-price");
    await f.refused("agreement", role === "buyer" ? "pay" : "deliver");
  });

  const purposes = ["adopt", "commit", "pay", "deliver"] as const;
  test.each(["saved", "unreadable"])(`Fixed ${role} purchases ignore %s session data`, async state => {
    for (const purpose of purposes) {
      const f = fixture(role);
      const { lifecycle } = f.job;
      selectPair(f, "fixed-price", "fixed-price", "fixed-price");
      Reflect.deleteProperty(f.job, "ends");
      if (purpose === "pay" || purpose === "deliver") committed(f, "fixed-price");
      const clean = await f.run(purpose);
      expect(clean).toStrictEqual(role === "seller" && purpose === "pay"
        ? { ok: false, code: "denied" } : { ok: true, value: f.value });

      f.job.lifecycle = lifecycle;
      f.job.ends = { session: 2, delegation: 2, command: 2 };
      f.job.talk = { revision: 1, closedAt: 1, endsAt: 2 };
      f.job.handedOffAt = 1;
      if (state === "unreadable") {
        f.host.read = () => {
          const job = structuredClone(f.job);
          Object.defineProperty(job.lifecycle, "session", { get() { throw new Error("Unreadable session"); } });
          return job;
        };
      }
      expect(await f.run(purpose)).toStrictEqual(clean);
      expect(f.counts.swaps).toBe(0);
    }
  });

  test.each(["missing", "unreadable"])(`Negotiated ${role} purchases refuse %s session data`, async state => {
    for (const purpose of purposes) {
      const f = fixture(role);
      if (purpose !== "adopt") committed(f);
      f.value.rfqSession = null;
      if (state === "missing") Reflect.deleteProperty(f.job.lifecycle, "session");
      else Reflect.set(f.job.lifecycle, "session", "unreadable");
      const reason = state === "missing" ? "missing" : "agreement";
      await f.refused(role === "seller" && purpose === "pay" ? "denied" : reason, purpose);
    }
  });
}

test("Purchase Stop allows only delivery with a commitment and a verified payment claim", async () => {
  for (const role of roles) for (const kind of ["fixed-price", "rfq"] as const) {
    const f = fixture(role);
    if (kind === "fixed-price") selectPair(f, kind, kind, kind);
    f.job.stopped = true;
    for (const purpose of ["adopt", "commit", "pay", "deliver"] as const) await f.refused("stopped", purpose);
    committed(f, kind);
    await f.refused("stopped", "deliver");
    f.job.paid = true;
    f.counts.claims = 1;
    for (const purpose of ["adopt", "commit", "pay"] as const) await f.refused("stopped", purpose);
    for (const step of ["payment evidence", "delivery", "receipt"]) {
      expect(await f.run("deliver"), step).toStrictEqual({ ok: true, value: f.value });
    }
    expect(f.counts.claims).toBe(1);
    f.host.authorized = () => false;
    await f.refused("denied", "deliver");
    delete f.job.commitment;
    await f.refused("stopped", "deliver");
  }
});

test("Paid recovery matches the saved commitment before authorization and resolution", async () => {
  for (const role of roles) for (const kind of ["fixed-price", "rfq"] as const) {
    for (const field of ["agreementHash", "pattern"] as const) {
      const f = fixture(role);
      if (kind === "fixed-price") selectPair(f, kind, kind, kind);
      committed(f, kind);
      f.job.stopped = true;
      f.job.paid = true;
      f.job.commitment![field] = field === "agreementHash" ? sha256Hex("other") : kind === "rfq" ? "fixed-price" : "rfq";
      for (const hook of ["authorized", "resolve", "clock", "swap", "talkAllowed"] as const) {
        f.host[hook] = () => { throw new Error("Unexpected host call"); };
      }
      await f.refused("commitment", "deliver");
    }
  }
});

test.each(roles)("A %s talk reports only known terminal reasons", async role => {
  const f = fixture(role);
  for (const reason of ["other", "", null, false]) {
    Reflect.set(f.job.talk, "terminal", reason);
    await f.refused("changed");
  }
  delete f.job.talk.terminal;
  await adopted(f);
});

test.each(roles)("A %s talk that is no object is a changed record and reaches no hook", async role => {
  for (const purpose of ["adopt", "commit", "pay", "deliver"] as const) for (const talk of ["talk", 7, true, null, undefined]) {
    const f = fixture(role);
    Reflect.set(f.job, "talk", talk);
    for (const hook of ["authorized", "resolve", "clock", "swap", "talkAllowed"] as const) {
      f.host[hook] = () => { throw new Error("Unexpected host call"); };
    }
    await f.refused("changed", purpose);
  }
});

test("A talk ending leaves the verified commitment available for purchase work", async () => {
  for (const role of roles) for (const reason of ["late", "expired", "stopped"] as const) {
    const f = fixture(role);
    f.job.talk.terminal = reason;
    await f.refused(reason, "commit");
    committed(f);
    f.value.live = false;
    for (const purpose of ["adopt", "commit", "deliver"] as const) {
      expect(await f.run(purpose)).toStrictEqual({ ok: true, value: f.value });
    }
    if (role === "buyer") expect((await f.run("pay")).ok).toBe(true);
    else await f.refused("denied", "pay");
    expect(f.counts.swaps).toBe(0);
  }
});

test("The holder awaits each decision and the pointer write inside the job lock", async () => {
  const f = fixture();
  const swap = f.host.swap;
  f.host.read = async () => structuredClone(f.job);
  f.host.authorized = async () => true;
  f.host.talkAllowed = async () => true;
  f.host.clock = async () => f.clock.read();
  f.host.swap = async (...args) => {
    await Promise.resolve();
    return swap(...args);
  };
  await adopted(f);
  f.host.talkAllowed = async () => false;
  await f.refused("denied");
  f.host.talkAllowed = async () => true;
  f.host.authorized = async () => false;
  await f.refused("denied");
  f.host.authorized = async () => true;
  f.host.clock = async () => { throw new Error("clock"); };
  await f.refused("store");
});

test("Exact matches the entire accepted draft, contributions and local authority before adoption", async () => {
  for (const amount of ["2.5", "2.2", "2.299999999", "2.300000001", "2.30"]) {
    const f = fixture();
    f.agreement.terms.price.amount = amount;
    f.seal();
    await f.refused("agreement");
  }
  const changes: ((agreement: Agreement) => void)[] = [
    a => { a.terms.price.unit = "item"; },
    a => { a.terms.price.currency = "USD"; },
    a => { a.terms.payoutBindings.push({ railId: "other", phaseIndex: 3, payeeAddress: "second" }); },
    a => { a.terms.payoutBindings[0]!.payeeAddress = "elsewhere"; },
    a => { a.derivedFromChannel!.lastMessageHash = sha256Hex("another accept"); },
    a => { a.derivedFromChannel!.subnet = "another channel"; },
    a => { a.terms.deadline++; },
    a => { a.terms.deliverable.hash = sha256Hex("another item"); },
    a => { a.parties[0]!.vetRecordRef.contentHash = sha256Hex("another vet"); },
  ];
  for (const change of changes) {
    const f = fixture();
    change(f.agreement);
    f.seal();
    await f.refused("agreement");
  }
  const f = fixture();
  f.value.rfqSession!.agreed!.sequence++;
  await f.refused("agreement");
  f.value.rfqSession = structuredClone(f.job.lifecycle.session);
  f.agreement.signatures.reverse();
  f.job.lifecycle.finalized = structuredClone(f.agreement);
  await f.refused("agreement");
  f.seal();
  f.value.agreementHash = sha256Hex("other");
  await f.refused("agreement");
  const centre = fixture("buyer", "2.5");
  await centre.refused("limits");
  centre.job.topPrice = "2.5";
  expect(await centre.run()).toStrictEqual({ ok: true, value: centre.value });
  expect(centre.job.talk.purchase).toEqual(centre.pointer());
  expect(centre.counts).toEqual({ swaps: 1, signatures: 0, sends: 0, claims: 0, deliveries: 0 });
});

test("Bounds apply integer OS limits to the top price and the deal independently of the signed band", async () => {
  for (const amount of ["0", "2.3000000001"]) {
    const invalid = fixture();
    invalid.agreement.terms.price.amount = amount;
    invalid.seal();
    await invalid.refused("agreement");
  }
  const max = "9007199.254740991";
  const over = "9007199.254740992";
  for (const role of ["buyer", "seller"] as const) {
    for (const amount of ["0.000000001", max]) {
      const f = fixture(role, amount, band(amount, 0, 0));
      if (role === "buyer") f.job.topPrice = amount;
      expect(await f.run()).toStrictEqual({ ok: true, value: f.value });
      expect(f.job.talk.purchase).toEqual(f.pointer());
    }
    const wide = band(over, 10, 0);
    const f = fixture(role, max, wide);
    if (role === "buyer") f.job.topPrice = max;
    expect(classifyPurchase(f.job.authority.verifiedListing)).toMatchObject({ kind: "rfq", range: { upper: over } });
    expect((await f.run()).ok).toBe(true);
    const unsafe = fixture(role, over, wide);
    if (role === "buyer") unsafe.job.topPrice = max;
    await unsafe.refused("agreement");
  }
  const f = fixture("buyer", max, band(over, 10, 0));
  f.job.topPrice = over;
  await f.refused("limits");
});

test("Buyer preparation bounds the talk, all four ends and the Listing margin", async () => {
  for (const delta of margins) {
    const talk = fixture();
    talk.job.talk.endsAt = talk.job.preparedAt! + 5_400_000 + delta;
    if (delta <= 0) await adopted(talk);
    else await talk.refused("late");

    for (const field of ["session", "approval", "delegation", "command"] as const) {
      const f = fixture();
      f.job.talk.endsAt = f.job.preparedAt! + 5_400_000;
      f.job.ends[field] = f.job.preparedAt! + 7_200_000 + delta;
      if (delta <= 0) await adopted(f);
      else await f.refused("late");
    }
    const listed = fixture("buyer", "2.3", band(), { notAfter: sessionEnd + delta });
    if (delta < 0) await listed.refused("late");
    else await adopted(listed);
  }
  const missing = fixture();
  delete missing.job.ends.approval;
  await missing.refused("missing");
});

test("Each buyer end stays within the Listing and the saved talk window", async () => {
  for (const notAfter of [sessionEnd, sessionEnd + 60_000]) {
    for (const field of ["session", "approval", "delegation", "command"] as const) for (const delta of margins) {
      const f = fixture("buyer", "2.3", band(), { notAfter });
      f.job.ends[field] = sessionEnd + delta;
      if (delta <= 0) await adopted(f);
      else await f.refused("late");
    }
  }
});

test.each(["delegation", "command"] as const)("The seller's %s ends by the session end", async field => {
  for (const delta of margins) {
    const f = fixture("seller");
    f.job.ends[field] = sessionEnd + delta;
    if (delta <= 0) await adopted(f);
    else await f.refused("late");
  }
});

async function onlyCommittedDelivery(f: ReturnType<typeof fixture>, code: string) {
  const buyer = f.job.role === "buyer";
  await f.refused(code, "adopt");
  f.job.talk.purchase = f.pointer();
  if (buyer) f.job.adopted = { agreementHash: f.value.agreementHash, amountOs: "2300000000" };
  await f.refused(code, "commit");
  await f.refused(buyer ? "commitment" : "denied", "pay");
  await f.refused("commitment", "deliver");

  committed(f);
  await f.refused(code, "adopt");
  await f.refused(code, "commit");
  await f.refused(buyer ? code : "denied", "pay");
  const before = structuredClone({ job: f.job, counts: f.counts });
  expect(await f.run("deliver")).toStrictEqual({ ok: true, value: f.value });
  expect({ job: f.job, counts: f.counts }).toStrictEqual(before);
}

test.each(roles)("Committed %s delivery accepts a delegation ending after the session", async role => {
  const f = fixture(role);
  f.job.ends.delegation = sessionEnd + 1;
  await onlyCommittedDelivery(f, "late");
});

test("Committed buyer delivery accepts a missing approval end", async () => {
  const f = fixture();
  delete f.job.ends.approval;
  await onlyCommittedDelivery(f, "missing");
});

test.each(roles)("Committed %s delivery accepts a command ending after the Agreement deadline", async role => {
  const f = fixture(role);
  f.job.ends.command = f.agreement.terms.deadline + 1;
  await onlyCommittedDelivery(f, "agreement");
});

test.each(roles)("Committed %s delivery requires the resolved Agreement hash", async role => {
  const f = fixture(role);
  committed(f);
  f.host.resolve = () => ({ ok: true, value: { ...f.value, agreementHash: sha256Hex("other") } });
  await f.refused("agreement", "deliver");
});

test.each(roles)("Committed %s delivery requires the Agreement hash in the commitment", async role => {
  const f = fixture(role);
  committed(f);
  f.job.commitment!.agreementHash = sha256Hex("other");
  await f.refused("commitment", "deliver");
});

test.each(roles)("Committed %s delivery requires the saved purchase operation", async role => {
  const f = fixture(role);
  committed(f);
  f.job.talk.purchase!.operationId = "other";
  await f.refused("changed", "deliver");
});

test("Delivery time from preparation bounds the talk independently of Agreement generation", async () => {
  for (const delta of margins) {
    const f = fixture("buyer", "2.3", band(), { deadlineSecAfterCommit: 3600 });
    f.job.talk.endsAt = f.job.preparedAt! + 1_800_000 + delta;
    if (delta <= 0) await adopted(f);
    else await f.refused("late");
  }
});

test("Delivery time from preparation requires a safe millisecond sum", async () => {
  const seconds = Math.floor((Number.MAX_SAFE_INTEGER - generatedAt) / 1000);
  for (const delta of margins) {
    const f = fixture("buyer", "2.3", band(), { deadlineSecAfterCommit: seconds });
    const start = Number.MAX_SAFE_INTEGER - seconds * 1000 + delta;
    f.job.preparedAt = f.job.queuedAt = f.agreement.generatedAt = start;
    f.job.talk.endsAt += start - generatedAt;
    f.agreement.terms.deadline = Math.min(start + seconds * 1000, Number.MAX_SAFE_INTEGER);
    f.seal();
    if (delta <= 0) await adopted(f);
    else {
      // Isolate the preparation check from the same overflow check during derivation.
      const draft = { ...f.agreement };
      Reflect.deleteProperty(draft, "signatures");
      const derive = vi.spyOn(rfq, "deriveRfqAgreement").mockReturnValueOnce(draft);
      try {
        await f.refused("runtime");
      } finally {
        derive.mockRestore();
      }
    }
  }
});

test("The two-hour preparation window requires a safe millisecond sum", async () => {
  for (const delta of margins) {
    const f = preparedBuyer(Number.MAX_SAFE_INTEGER - 7_200_000 + delta);
    if (delta <= 0) await adopted(f);
    else await f.refused("runtime");
  }
});

test("The Agreement time falls between preparation and the last proposal time", async () => {
  for (const delta of margins) {
    const f = fixture();
    f.job.preparedAt = generatedAt - delta;
    if (delta < 0) await f.refused("agreement");
    else await adopted(f);

    for (const role of roles) {
      const last = fixture(role);
      last.job.talk.endsAt -= delta;
      last.job.ends.session -= delta;
      if (delta <= 0) await adopted(last);
      else await last.refused("late");
    }
  }
});

test("Only the seller allows an Agreement generated shortly before it saved the accept", async () => {
  for (const delay of [5_000, rfq.GENERATED_AT_SKEW_MS, rfq.GENERATED_AT_SKEW_MS + 1]) {
    const f = fixture("seller");
    f.job.lifecycle.session.awaitingSince = generatedAt + delay;
    f.value.rfqSession = structuredClone(f.job.lifecycle.session);
    // Keep arrival within the window so only the saved accept can cause a refusal.
    f.job.arrivedAt = generatedAt + Math.min(delay, rfq.GENERATED_AT_SKEW_MS);
    f.job.talk.closedAt = generatedAt + delay;
    f.job.admission!.admittedAt = end;
    f.clock.wall = end;
    if (delay <= rfq.GENERATED_AT_SKEW_MS) await adopted(f);
    else await f.refused("agreement");
  }
  const buyer = fixture("buyer");
  buyer.job.lifecycle.session.awaitingSince = generatedAt + 1;
  buyer.value.rfqSession = structuredClone(buyer.job.lifecycle.session);
  await buyer.refused("agreement");
});

test("The skew window uses first seller arrival and allows later buyer adoption", async () => {
  for (const delta of margins) {
    const buyer = fixture();
    buyer.clock.wall = generatedAt + 600_000 + delta;
    buyer.clock.restart();
    await adopted(buyer);
    for (const direction of [-1, 1]) {
      const f = fixture("seller");
      const arrival = generatedAt + direction * (600_000 + delta);
      f.arrive(arrival);
      f.clock.wall = end;
      f.job.admission!.admittedAt = end;
      if (delta <= 0) await adopted(f);
      else await f.refused("agreement");
    }
  }
});

test("Seller allows session awaitingSince up to 600000 ms after generatedAt across adopt, commit and deliver; buyer refuses at 1 ms", async () => {
  for (const offset of [60_000, 600_000, 600_001]) {
    const f = fixture("seller");
    f.arrive(generatedAt + offset);
    f.clock.wall = end;
    f.job.admission!.admittedAt = end;
    if (offset <= 600_000) {
      await adopted(f);
      expect((await f.run("commit")).ok).toBe(true);
      committed(f);
      expect(await f.run("deliver")).toStrictEqual({ ok: true, value: f.value });
    } else {
      await f.refused("agreement", "adopt");
      f.job.talk.purchase = f.pointer();
      await f.refused("agreement", "commit");
      committed(f);
      await f.refused("agreement", "deliver");
    }
  }
  // Isolate matchesFinal from checkTime by keeping arrivedAt at the skew boundary.
  const isolated = fixture("seller");
  isolated.arrive(generatedAt + 600_000);
  isolated.job.lifecycle.session.awaitingSince = generatedAt + 600_001;
  isolated.value.rfqSession!.awaitingSince = generatedAt + 600_001;
  isolated.clock.wall = end;
  isolated.job.admission!.admittedAt = end;
  await isolated.refused("agreement", "adopt");
  isolated.job.talk.purchase = isolated.pointer();
  await isolated.refused("agreement", "commit");
  committed(isolated);
  await isolated.refused("agreement", "deliver");

  const buyerOk = fixture("buyer");
  buyerOk.job.lifecycle.session.awaitingSince = generatedAt;
  buyerOk.value.rfqSession!.awaitingSince = generatedAt;
  await adopted(buyerOk);

  const buyerRefused = fixture("buyer");
  buyerRefused.job.lifecycle.session.awaitingSince = generatedAt + 1;
  buyerRefused.value.rfqSession!.awaitingSince = generatedAt + 1;
  await buyerRefused.refused("agreement", "adopt");
});

test("Committed seller delivery accepts unchanged saved times", async () => {
  const unchanged = fixture("seller");
  committed(unchanged);
  expect(await unchanged.run("deliver")).toStrictEqual({ ok: true, value: unchanged.value });
});

test.each([-1, 1])("Committed seller delivery enforces the arrival skew window (direction %i)", async direction => {
  for (const delta of [0, 1]) {
    const f = fixture("seller");
    const arrival = generatedAt + direction * (600_000 + delta);
    f.arrive(arrival);
    f.clock.wall = end;
    f.job.admission!.admittedAt = end;
    if (delta === 0) {
      await adopted(f);
      expect((await f.run("commit")).ok).toBe(true);
      committed(f);
      expect(await f.run("deliver")).toStrictEqual({ ok: true, value: f.value });
    } else {
      await f.refused("agreement", "adopt");
      f.job.talk.purchase = f.pointer();
      await f.refused("agreement", "commit");
      committed(f);
      await f.refused("agreement", "adopt");
      await f.refused("agreement", "commit");
      await f.refused("agreement", "deliver");
    }
  }
});

test("Buyer adoption and committed delivery accept queuedAt more than ten minutes from generatedAt", async () => {
  const f = fixture("buyer");
  const queued = generatedAt + 600_001;
  f.job.queuedAt = queued;
  f.job.talk.closedAt = queued;
  f.clock.wall = end;
  await adopted(f);
  f.job.adopted = { agreementHash: f.value.agreementHash, amountOs: "2300000000" };
  expect((await f.run("commit")).ok).toBe(true);
  committed(f);
  expect(await f.run("deliver")).toStrictEqual({ ok: true, value: f.value });
});

test("Late precedes agreement when seller arrival is past both the talk end and skew limit", async () => {
  const f = fixture("seller");
  const arrival = end + 1;
  f.job.arrivedAt = arrival;
  f.job.talk.closedAt = arrival;
  f.clock.wall = requestEnd;
  f.job.admission!.admittedAt = requestEnd;
  await f.refused("late", "adopt");
  f.job.talk.purchase = f.pointer();
  await f.refused("late", "commit");
  committed(f);
  await f.refused("late", "deliver");
});

test.each(roles)("Committed %s delivery refuses invalid saved talk times", async role => {
  const beforeStart = fixture(role);
  committed(beforeStart);
  if (role === "buyer") beforeStart.job.queuedAt = closed + 1;
  else beforeStart.job.arrivedAt = closed + 1;
  await beforeStart.refused("changed", "deliver");

  const futureClose = fixture(role);
  committed(futureClose);
  futureClose.job.talk.closedAt = closed + 1;
  await futureClose.refused("changed", "deliver");

  const pastEnd = fixture(role);
  committed(pastEnd);
  pastEnd.job.talk.closedAt = end + 1;
  pastEnd.clock.wall = role === "buyer" ? end + 1 : requestEnd;
  await pastEnd.refused("late", "deliver");
});

test("Commit respects the buyer send limit and lets a timely seller pointer finish", async () => {
  for (const delta of margins) {
    for (const role of roles) {
      const f = fixture(role);
      await adopted(f);
      if (role === "buyer") f.job.adopted = { agreementHash: f.value.agreementHash, amountOs: "2300000000" };
      f.clock.wall = requestEnd + delta;
      f.clock.restart();
      if (role === "buyer" && delta > 0) await f.refused("late", "commit");
      else expect((await f.run("commit")).ok).toBe(true);
      expect(f.counts.swaps).toBe(1);
    }
    const missing = fixture("seller");
    missing.clock.wall = requestEnd + delta;
    await missing.refused("missing", "commit");

    const sellerJob = fixture("seller");
    sellerJob.job.talk.purchase = sellerJob.pointer();
    sellerJob.job.admission!.admittedAt = requestEnd + delta;
    sellerJob.clock.wall = requestEnd + 10;
    if (delta <= 0) expect((await sellerJob.run("commit")).ok).toBe(true);
    else await sellerJob.refused("late", "commit");

    const resumed = fixture("seller");
    resumed.job.admission!.admittedAt = requestEnd;
    resumed.clock.wall = requestEnd;
    await adopted(resumed);
    resumed.clock.wall = sessionEnd + delta;
    if (delta < 0) expect((await resumed.run("commit")).ok).toBe(true);
    else await resumed.refused("expired", "commit");
    committed(resumed);
    resumed.job.stopped = true;
    resumed.job.paid = true;
    resumed.counts.claims = 1;
    expect((await resumed.run("deliver")).ok).toBe(true);
  }
  const f = fixture("seller");
  f.clock.wall = requestEnd + 1;
  f.job.talk.purchase = f.pointer();
  f.job.admission!.agreementHash = sha256Hex("other");
  await f.refused("changed", "commit");
  delete f.job.admission;
  await f.refused("missing", "commit");
});

test("A pointer write finishes strictly before the first local end", async () => {
  for (const role of roles) for (const delta of [-2, ...margins]) {
    const f = fixture(role);
    const first = end - 10;
    if (role === "buyer") f.job.ends.approval = first;
    else f.job.ends.delegation = first;
    const swap = f.host.swap;
    let cutoff: number | undefined;
    f.host.swap = async (job, pointer, through) => {
      cutoff = through;
      f.clock.wall = first + delta;
      return swap(job, pointer, through);
    };
    if (delta < 0) await adopted(f);
    else await f.refused("expired");
    expect(cutoff).toBe(first - 1);
  }
});

test("A Pay handoff starts at closure even when checked near session expiry", async () => {
  for (const delta of margins) {
    const f = fixture();
    committed(f);
    f.job.handedOffAt = closed + delta;
    f.clock.wall = sessionEnd - 1;
    if (delta < 0) await f.refused("changed", "pay");
    else expect((await f.run("pay")).ok).toBe(true);
  }
});

test("Pay checks the current time for a null handoff", async () => {
  for (const delta of margins) {
    const f = fixture();
    committed(f);
    Reflect.set(f.job, "handedOffAt", null);
    f.clock.wall = sessionEnd - 420_000 + delta;
    if (delta <= 0) expect(await f.run("pay")).toStrictEqual({ ok: true, value: f.value });
    else await f.refused("late", "pay");
  }
});

test("Pay uses the earliest payment end and the saved handoff time", async () => {
  for (const field of ["session", "approval", "delegation"] as const) for (const delta of margins) {
    const f = fixture();
    committed(f);
    const first = sessionEnd - 1000;
    f.job.ends[field] = first;
    const cutoff = first - 420_000;
    f.clock.wall = cutoff + delta;
    if (delta <= 0) expect((await f.run("pay")).ok).toBe(true);
    else await f.refused("late", "pay");
    f.job.handedOffAt = f.clock.wall;
    f.clock.wall = cutoff + 10;
    if (delta <= 0) expect((await f.run("pay")).ok).toBe(true);
    else await f.refused("late", "pay");
  }
  for (const delta of margins) {
    const saved = fixture();
    committed(saved);
    saved.job.handedOffAt = sessionEnd - 420_000;
    saved.clock.wall = sessionEnd + delta;
    if (delta < 0) expect((await saved.run("pay")).ok).toBe(true);
    else await saved.refused("expired", "pay");

    const command = fixture();
    committed(command);
    command.job.ends.command = sessionEnd - 600_000;
    command.clock.wall = sessionEnd - 420_000 + delta;
    if (delta <= 0) expect((await command.run("pay")).ok).toBe(true);
    else await command.refused("late", "pay");
  }
  const future = fixture();
  committed(future);
  future.job.handedOffAt = closed + 1;
  await future.refused("changed", "pay");
});

test("Closure follows the local wait start and precedes or equals the current clock", async () => {
  for (const role of roles) for (const delta of margins) {
    const start = fixture(role);
    if (role === "buyer") start.job.queuedAt = closed + delta;
    else start.job.arrivedAt = closed + delta;
    if (delta <= 0) await adopted(start);
    else await start.refused("changed");

    const finish = fixture(role);
    if (role === "seller") finish.job.arrivedAt = closed - 10;
    finish.job.talk.closedAt = closed + delta;
    if (delta <= 0) await adopted(finish);
    else await finish.refused("changed");
  }
});

test("Only a buyer can request Pay", async () => {
  const f = fixture("seller");
  committed(f);
  await f.refused("denied", "pay");
  selectPair(f, "fixed-price", "fixed-price", "fixed-price");
  committed(f, "fixed-price");
  await f.refused("denied", "pay");
});

test("Seller adoption rechecks saved admission without rewriting the pointer", async () => {
  const f = fixture("seller");
  await adopted(f);
  f.clock.wall = requestEnd + 1;
  for (const delta of margins) {
    f.job.admission!.admittedAt = requestEnd + delta;
    if (delta <= 0) await adopted(f);
    else await f.refused("late");
  }
  f.job.admission!.admittedAt = closed;
  f.job.admission!.agreementHash = sha256Hex("other");
  await f.refused("changed");
  delete f.job.admission;
  await f.refused("missing");
});

test("The seller admits its own operation between closure and the current clock", async () => {
  for (const delta of margins) {
    const first = fixture("seller");
    first.clock.wall = closed + 10;
    first.job.admission!.admittedAt = closed + delta;
    if (delta < 0) await first.refused("changed");
    else await adopted(first);

    const last = fixture("seller");
    last.clock.wall = closed + 10;
    last.job.admission!.admittedAt = last.clock.wall + delta;
    if (delta > 0) await last.refused("changed");
    else await adopted(last);
  }
  const f = fixture("seller");
  f.job.operationId = "other";
  await f.refused("changed");
});

test("The accepted session matches the Listing timeout, turn limit and initiator", async () => {
  for (const field of ["timeoutMs", "maxTurns", "initiator"] as const) {
    const f = fixture();
    const session = f.job.lifecycle.session;
    if (field === "timeoutMs") session.timeoutMs -= 1000;
    if (field === "maxTurns") session.maxTurns--;
    if (field === "initiator") {
      session.initiator = "seller";
      session.expectedSender = session.seller.primaryClaim;
      session.standingProposal!.proposer = session.buyer.primaryClaim;
    }
    f.value.rfqSession = structuredClone(session);
    f.seal();
    await f.refused("agreement");
  }
});

test("Each resolved Agreement identifies the requested job and exact Listing pin", async () => {
  for (const kind of ["rfq", "fixed-price"] as const) for (const field of ["jobId", "listingRef"]) {
    const f = fixture();
    if (kind === "fixed-price") selectPair(f, kind, kind, kind);
    if (field === "jobId") f.agreement.jobId = "01" + "B".repeat(24);
    else f.agreement.listingRef = { ...f.agreement.listingRef, contentHash: sha256Hex("other") };
    f.seal();
    await f.refused("agreement");
  }
});

test("An ordinary RFQ resolves by hash with a phase record", async () => {
  const f = fixture();
  expect(await f.run()).toStrictEqual({ ok: true, value: f.value });
});

test("An explicit price talk resolves by object and requires its exact phase summary", async () => {
  const f = fixture();
  f.job.priceTalk = true;
  f.host.resolve = (id, operation, input) => {
    expect([id, operation, input]).toEqual([jobId, "resolve", { agreementHash: f.value.agreementHash }]);
    return { ok: true, value: structuredClone(f.value) };
  };
  await f.refused("agreement");
  f.value.phaseSummary = [{}];
  await f.refused("agreement");
  f.value.phaseSummary = [{ index: 0, kind: "negotiate-rfq", outcome: "ok" }];
  expect(await f.run()).toStrictEqual({ ok: true, value: f.value });
});

test("Resolution requires a closed result and JSON objects for each phase record", async () => {
  for (const field of ["output", "contextDelta", "phaseSummary"] as const) {
    for (const value of [null, 1, [], new Date(0)]) {
      const f = fixture();
      Reflect.set(f.value, field, value);
      await f.refused("agreement");
    }
  }
  const f = fixture();
  f.host.resolve = () => ({ ok: true, value: f.value, extra: 1 });
  await f.refused("invalid");
  f.host.resolve = () => ({ ok: false, code: "agreement", extra: 1 });
  await f.refused("invalid");
  for (const code of ["", 1, null]) {
    f.host.resolve = () => ({ ok: false, code: code as string });
    await f.refused("invalid");
  }
  f.host.resolve = () => ({ ok: false, code: "offline" });
  await f.refused("offline");
});

test("A retained job needs an operation string and authority on both reads", async () => {
  const invalid = fixture();
  Reflect.set(invalid.job, "operationId", 1);
  await invalid.refused("changed");
  for (const missing of [1, 2]) {
    const f = fixture();
    let reads = 0;
    f.host.read = () => {
      const job = structuredClone(f.job);
      if (++reads === missing) Reflect.deleteProperty(job, "authority");
      return job;
    };
    await f.refused("missing");
    expect(reads).toBe(missing);
  }
});

test("A second revision conflict holds the purchase without a pointer", async () => {
  for (const field of ["lifecycle", "talk"] as const) {
    const f = fixture();
    let reads = 0;
    f.host.read = () => {
      const job = structuredClone(f.job);
      job[field].revision = ++reads;
      return job;
    };
    await f.refused("changed");
    expect(reads).toBe(4);
  }
});

test("Resolution rechecks role, operation, authority and Stop even with matching revisions", async () => {
  for (const field of ["role", "operationId", "authority", "stopped"]) {
    const f = fixture(field === "role" ? "seller" : "buyer");
    const resolve = f.host.resolve;
    f.host.resolve = async (...args) => {
      const result = await resolve(...args);
      const current = structuredClone(f.job);
      if (field === "role") current.role = "buyer";
      if (field === "operationId") current.operationId = "other";
      if (field === "authority") current.authority.verifiedListing.listing.offering.title = "Other";
      if (field === "stopped") current.stopped = true;
      f.host.read = async () => current;
      return result;
    };
    await f.refused(field === "stopped" ? "stopped" : "changed");
  }
});

test("The retained purchase needs a valid locator, price limit and exact pointer", async () => {
  const f = fixture();
  const hash = f.value.agreementHash;
  const invalid = { ok: false, code: "invalid" };
  expect(await purchaseDeal(f.host, "other", hash, "adopt")).toEqual(invalid);
  expect(await purchaseDeal(f.host, jobId, "short", "adopt")).toEqual(invalid);
  expect(await Reflect.apply(purchaseDeal, undefined, [f.host, jobId, hash, "adopt", 1])).toEqual(invalid);
  delete f.job.topPrice;
  await f.refused("limits");
  f.job.topPrice = "2.40";
  await f.refused("limits");
  for (const role of roles) for (const purpose of [role === "buyer" ? "pay" : "commit", "deliver"] as const) {
    const retained = fixture(role);
    committed(retained);
    retained.job.talk.purchase!.agreementHash = sha256Hex("other");
    await retained.refused("changed", purpose);
    delete retained.job.adopted;
    delete retained.job.talk.purchase;
    await retained.refused("missing", purpose);
  }
});

test("Time checks each local end and the saved clock at the last handoff", async () => {
  for (const role of roles) {
    const ends: (keyof Job["ends"])[] = ["session", "delegation", "command"];
    if (role === "buyer") ends.push("approval");
    for (const field of ends) for (const delta of margins) {
      const f = fixture(role, "2.3", band(), { deadlineSecAfterCommit: 3600 });
      if (role === "buyer") {
        f.job.preparedAt = generatedAt;
        f.job.talk.endsAt = generatedAt + 1_800_000;
      } else f.job.ends.session = f.agreement.terms.deadline - 1;
      f.job.ends[field] = f.agreement.terms.deadline + delta;
      if (delta < 0) await adopted(f);
      else await f.refused("agreement");
    }
    const cutoff = role === "buyer" ? end : requestEnd;
    for (const delta of margins) {
      const f = fixture(role);
      f.clock.wall = cutoff + delta;
      if (role === "seller") {
        f.value.live = false;
        f.job.admission!.admittedAt = f.clock.wall;
      }
      if (delta <= 0) await adopted(f);
      else await f.refused("late");
    }
    const slow = fixture(role);
    const resolve = slow.host.resolve;
    slow.clock.wall = cutoff;
    slow.host.resolve = async (...args) => {
      const result = await resolve(...args);
      slow.clock.wall++;
      return result;
    };
    await slow.refused("late");
    const delayed = fixture(role);
    delayed.clock.wall = cutoff;
    const write = delayed.host.swap;
    delayed.host.swap = (...args) => {
      delayed.clock.wall++;
      return write(...args);
    };
    await delayed.refused("late");
    const noClock = fixture(role);
    Reflect.deleteProperty(noClock.host, "clock");
    await noClock.refused("runtime");
  }
  const historical = fixture();
  historical.value.live = false;
  await historical.refused("denied");
  for (const delta of margins) {
    const f = fixture();
    committed(f);
    f.clock.wall = sessionEnd - 420_000 + delta;
    if (delta <= 0) expect((await f.run("pay")).ok).toBe(true);
    else await f.refused("late", "pay");
  }
  for (const source of ["wall", "elapsed", "saved"] as const) {
    const f = fixture();
    f.clock[source] = end + 1 - (source === "elapsed" ? closed : 0);
    if (source !== "wall") f.clock.wall--;
    await f.refused("late");
  }
  const overflow = fixture();
  overflow.clock.elapsed = Number.MAX_SAFE_INTEGER;
  await overflow.refused("runtime");

  for (const [queued, waiting] of [[closed - 10, closed - 1], [closed - 1, closed - 10]] as const) {
    const f = outbox("offer", queued, waiting);
    expect(f.resume().deadline).toBe(end - 1);
    f.clock.wall = end;
    f.resume();
    await f.refused("expired");
  }
  for (const kind of ["offer", "accept", "stop"] as const) for (const delta of margins) {
    const f = outbox(kind, generatedAt, generatedAt);
    f.job.talk.endsAt += 60_000;
    f.submit();
    f.clock.wall = end - 1;
    f.clock.restart();
    f.submit();
    expect(f.packet.firstSubmitted).toBe(closed);
    f.proof.arrivedAt = end - 1;
    f.proof.verifiedAt = end + delta;
    f.clock.wall = end + 1;
    f.clock.restart();
    expect(f.resume()).toStrictEqual({ confirmed: delta <= 0, deadline: end });
    if (delta > 0) await f.refused("expired");
    else await f.refused(kind === "stop" ? "stopped" : "missing");
  }
  const early = outbox("accept", closed, closed);
  early.submit();
  early.clock.wall--;
  early.clock.restart();
  early.resume();
  await early.refused("expired");
  const asleep = outbox("offer", closed, closed);
  asleep.submit();
  asleep.clock.wall++;
  asleep.clock.restart();
  asleep.resume();
  await asleep.refused("missing");
  const silence = outbox("offer", closed, closed);
  silence.submit();
  silence.clock.elapsed = timeout + 1;
  silence.clock.wall--;
  silence.resume();
  await silence.refused("expired");

  for (const role of roles) for (const delta of margins) {
    const f = fixture(role);
    delete f.job.talk.closedAt;
    const ordinary = generatedAt + timeout;
    const readEnd = Math.min(end, ordinary + (role === "buyer" ? 30_000 : 0));
    f.clock.wall = readEnd + delta;
    if (f.clock.read() > readEnd) f.job.talk.terminal = "expired";
    await f.refused(delta > 0 ? "expired" : "missing");
  }

  for (const role of roles) for (const delta of margins) {
    const f = fixture(role);
    const start = role === "buyer" ? generatedAt : closed;
    const limit = start + timeout + (role === "buyer" ? 30_000 : 0);
    f.job.talk.endsAt += 10;
    f.job.ends.session += 10;
    f.clock.wall = end + 1;
    f.job.talk.closedAt = limit + delta;
    if (role === "seller") f.job.admission!.admittedAt = f.clock.wall;
    if (delta <= 0) await adopted(f);
    else await f.refused("late");
  }
});

test("Order retains both proofs and stops work on contradictions before closure", async () => {
  for (const kind of contradictions) for (const block of ["none", "reserved", "stopPending"] as const) {
    const f = conversation("buyer");
    expect(f.receive(2, "second")).toBe("applied");
    expect(f.receive(2, "second")).toBe("repeat");
    f.pending.set(8, "pending");
    f.staged.set(9, "staged");
    expect(f.receive(3, "third")).toBe("applied");
    expect(f.evidence).toEqual([]);
    if (block !== "none") f.state[block] = true;
    expect(f.signal(kind)).toBe(kind);
    expect(f.evidence).toEqual(["high", kind === "order_conflict" ? "low" : "different"]);
    await f.refused("stopped");
    f.clock.restart();
    f.mark();
    f.signal(kind);
    await f.refused("stopped");
    expect(f.job.talk.purchase).toBeUndefined();
    expect(f.counts.sends).toBe(block === "none" ? 1 : 0);
  }
});

test("Closure requires a durable local mark and keeps purchase Stop independent of later talk", async () => {
  for (const role of roles) {
    for (const signal of [...contradictions, "abort"] as const) {
      const before = conversation(role);
      before.state.reserved = true;
      before.signal(signal);
      before.clock.restart();
      before.mark();
      await before.refused("stopped");
      expect(before.job.talk.closedAt).toBeUndefined();
      expect(before.counts.sends).toBe(0);
      const after = conversation(role);
      after.mark();
      const saved = structuredClone(after.job.lifecycle.finalized);
      after.signal(signal);
      expect(after.evidence).toHaveLength(2);
      expect(after.job.lifecycle.finalized).toEqual(saved);
      await adopted(after);
    }
    for (const delta of margins) {
      const f = conversation(role);
      await f.refused("missing");
      f.clock.wall = end + delta;
      f.clock.restart();
      f.mark();
      if (role === "seller") f.job.admission!.admittedAt = f.clock.wall;
      if (delta <= 0) await adopted(f);
      else await f.refused("late");
    }
    await stopRace(role);
  }
  const sellerSide = conversation("seller");
  sellerSide.mark();
  const buyerSide = conversation("buyer");
  delete buyerSide.job.lifecycle.finalized;
  buyerSide.mark();
  await buyerSide.refused("missing");
  expect(sellerSide.job.talk.closedAt).toBe(closed);
  expect(buyerSide.job.talk.closedAt).toBeUndefined();
  for (const role of roles) for (const purpose of ["adopt", "commit", "pay", "deliver"] as const) {
    const unmarked = fixture(role);
    committed(unmarked);
    delete unmarked.job.talk.closedAt;
    await unmarked.refused(role === "seller" && purpose === "pay" ? "denied" : "missing", purpose);
  }
  const f = fixture();
  await adopted(f);
  await f.refused("missing", "commit");
  f.job.adopted = { agreementHash: f.value.agreementHash, amountOs: "2300000000" };
  f.value.live = false;
  await adopted(f);
  f.job.adopted.amountOs = "2300000001";
  await f.refused("changed");
  f.job.adopted.amountOs = "2300000000";
  f.job.talk.purchase!.operationId = "other";
  await f.refused("changed");
  delete f.job.talk.purchase;
  await f.refused("changed");
  await binding();
  await paidWithoutCopy();
});
