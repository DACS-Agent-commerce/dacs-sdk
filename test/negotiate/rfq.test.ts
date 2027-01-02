import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";

import { inspectTurn, turnRefusal } from "../../src/negotiate/rfqSession.js";
import { message, party } from "../support/negotiationTalk.js";
import {
  advanceRfqSession,
  contentHash,
  deriveRfqPriceBand,
  openRfqSession,
  rfqSessionCheckpointHash,
  validateRfqProposal,
  type AttestationRef,
  type FixedPricePartyInput,
  type IdentityBundle,
  type Listing,
  type RfqChannelReservation,
  type RfqSessionState,
  type VerifiedListingInput,
} from "../../src/index.js";
import { negotiationChannelId } from "../../src/negotiate/index.js";

const NOW = 1_780_000_000_000;
const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
const agents = [party(41), party(42)] as const;
const [BUYER, SELLER] = agents.map(({ claim }) => claim) as [string, string];
const DEM_PRICING = {
  kind: "negotiable" as const,
  bandCenter: { amount: "10.05", currency: "DEM" },
  minPct: 10,
  maxPct: 10,
};

function identity(claim: string): IdentityBundle {
  return {
    bundleVersion: "1",
    presentedBy: claim,
    presentedAt: NOW - 1_000,
    claims: [{ ref: claim }],
    presentation: {
      kind: "per-claim",
      signatures: [{ ref: claim, signature: "identity-proof" }],
    },
  };
}

function vetRef(suffix: string): AttestationRef {
  return {
    anchor: { kind: "storage-program", locator: `stor://${suffix}` },
    contentHash: "a".repeat(64),
  };
}

const buyer: FixedPricePartyInput = {
  identityBundle: identity(BUYER),
  vetRecordRef: vetRef("buyer-vet"),
};
const seller: FixedPricePartyInput = {
  identityBundle: identity(SELLER),
  vetRecordRef: vetRef("seller-vet"),
};

function listing(
  options: {
    maxTurns?: number;
    timeoutSec?: number;
    initiator?: "buyer" | "seller";
    channelSubnet?: string;
    pricing?: Listing["pricing"];
  } = {},
): Listing {
  const parameters: Record<string, unknown> = {
    maxTurns: options.maxTurns ?? 4,
    timeoutSec: options.timeoutSec ?? 900,
    ...(options.initiator === undefined
      ? {}
      : { rfqInitiator: options.initiator }),
    ...(options.channelSubnet === undefined
      ? {}
      : { channelSubnet: options.channelSubnet }),
  };
  return {
    dacsVersion: "1",
    listingVersion: 3,
    listingId: "private-market-data-rfq",
    requiredCapabilities: ["SR-2", "SR-4"],
    seller: {
      identity: identity(SELLER),
      displayName: "RFQ seller",
      publicEndpoint: "https://seller.example/dacs",
    },
    offering: {
      title: "Private market data",
      description: "Negotiated data service",
      category: "data.finance",
      tags: ["rfq"],
      deliverable: {
        kind: "attested-payload",
        payloadFormat: "application/json",
        verificationMethod: { kind: "self-signed" },
      },
    },
    buyerRequirement: { requirementVersion: "1", required: [] },
    pipeline: [
      { kind: "negotiate-rfq", parameters },
      { kind: "commit-agreement" },
      { kind: "deliver-attested-payload" },
    ],
    pricing: options.pricing ?? {
      kind: "negotiable",
      bandCenter: { amount: "10.05", currency: "USDC" },
      minPct: 10,
      maxPct: 10,
    },
    terms: { deadlineSecAfterCommit: 600 },
    validity: { notBefore: NOW - 10_000, notAfter: NOW + 100_000 },
    signature: {
      algorithm: "ed25519",
      signer: SELLER,
      value: Buffer.alloc(64, 7).toString("base64url"),
    },
  };
}

function verified(value = listing()): VerifiedListingInput {
  return {
    disposition: "verified",
    listing: value,
    pin: {
      listingId: value.listingId,
      version: value.listingVersion,
      contentHash: contentHash(value as unknown as Record<string, unknown>),
    },
  };
}

function openInput(value = listing()) {
  return {
    jobId: JOB_ID,
    verifiedListing: verified(value),
    buyer,
    seller,
    buyerNonce: "1".repeat(64),
    sellerNonce: "2".repeat(64),
    startedAt: NOW,
  };
}

const reserve: RfqChannelReservation = () => "pass";

function turn(
  state: RfqSessionState,
  type: "offer" | "counter" | "accept" | "reject" | "abort",
  contents: { amount: string } | { acceptedSequence: number } | { reason: string },
  options: {
    sender?: string;
    sequence?: number;
    repliesTo?: number;
    sentAt?: number;
  } = {},
) {
  const { sender = state.expectedSender, sequence = state.lastSequence + 1, ...fields } = options;
  const author = agents.find(({ claim }) => claim === sender)!;
  return message(state.channelId, author, type, sequence, { ...contents, ...fields });
}

function localRefusal(state: RfqSessionState, bytes: Uint8Array) {
  const { read } = inspectTurn(state, bytes);
  if (read.decision !== "pass") throw new Error(read.code);
  return turnRefusal(state, read.message, false);
}

const proposal = (amount: string) => ({
  rfqProposalVersion: "1" as const,
  price: { amount, currency: "USDC" },
});

async function opened(value = listing({ pricing: DEM_PRICING })): Promise<RfqSessionState> {
  const result = await openRfqSession(openInput(value), reserve);
  if (result.decision !== "pass") throw new Error(result.reason);
  return result.state as RfqSessionState;
}

describe("RFQ pricing hard guards", () => {
  test("derives inclusive centre-precision bounds with half-up rounding", () => {
    expect(
      deriveRfqPriceBand({
        kind: "negotiable",
        bandCenter: { amount: "10.05", currency: "USDC" },
        minPct: 10,
        maxPct: 10,
      }),
    ).toEqual({
      minimum: { amount: "9.05", currency: "USDC" },
      maximum: { amount: "11.06", currency: "USDC" },
    });

    expect(
      deriveRfqPriceBand({
        kind: "negotiable",
        bandCenter: { amount: "100", currency: "DEM" },
        minPct: 0.1,
        maxPct: 0.1,
      }),
    ).toEqual({
      minimum: { amount: "100", currency: "DEM" },
      maximum: { amount: "100", currency: "DEM" },
    });
  });

  test("accepts both band boundaries and rejects price, currency, unit, and shape drift", () => {
    const pricing = listing().pricing as Extract<
      Listing["pricing"],
      { kind: "negotiable" }
    >;
    expect(
      validateRfqProposal(proposal("9.05"), pricing).price.amount,
    ).toBe("9.05");
    expect(
      validateRfqProposal(proposal("11.06"), pricing).price.amount,
    ).toBe("11.06");
    expect(() =>
      validateRfqProposal(proposal("9.049"), pricing),
    ).toThrow(/outside/);
    expect(() =>
      validateRfqProposal(proposal("11.061"), pricing),
    ).toThrow(/outside/);
    expect(() =>
      validateRfqProposal(
        {
          ...proposal("10"),
          price: { amount: "10", currency: "DEM" },
        },
        pricing,
      ),
    ).toThrow(/outside/);
    expect(() =>
      validateRfqProposal(
        {
          ...proposal("10"),
          extra: true,
        },
        pricing,
      ),
    ).toThrow(/malformed/);
  });

  test("derives metered total from exact quantity and rejects caller-selected totals", () => {
    const pricing = {
      kind: "metered" as const,
      unitPrice: { amount: "1.25", currency: "USDC" },
      unit: "record",
      minTotal: { amount: "5", currency: "USDC" },
    };
    const valid = {
      rfqProposalVersion: "1",
      price: { amount: "5", currency: "USDC" },
      meteredQuantity: { quantity: "3", unit: "record" },
    };
    expect(validateRfqProposal(valid, pricing)).toEqual(valid);
    expect(() =>
      validateRfqProposal(
        {
          ...valid,
          price: { amount: "4", currency: "USDC" },
        },
        pricing,
      ),
    ).toThrow(/does not match/);
    expect(() =>
      validateRfqProposal(
        {
          ...valid,
          meteredQuantity: { quantity: "03", unit: "record" },
        },
        pricing,
      ),
    ).toThrow(/canonical|quantity/);
  });
});

describe("RFQ session opening", () => {
  test("derives session authority from the exact Listing and durably reserves CH-6", async () => {
    const reservation = vi.fn<RfqChannelReservation>((input) => {
      expect(Object.isFrozen(input)).toBe(true);
      expect(Object.isFrozen(input.listingPin)).toBe(true);
      expect(input).toMatchObject({
        reservationVersion: "1",
        jobId: JOB_ID,
        channelId: negotiationChannelId({
          jobId: JOB_ID,
          listingRef: openInput().verifiedListing.pin,
          buyer: BUYER,
          seller: SELLER,
          buyerNonce: "1".repeat(64),
          sellerNonce: "2".repeat(64),
        }),
        members: [BUYER, SELLER],
      });
      return "pass";
    });
    const result = await openRfqSession(openInput(), reservation);
    expect(result.decision).toBe("pass");
    if (result.decision === "pass") {
      expect(result.state).toMatchObject({
        status: "open",
        initiator: "buyer",
        expectedSender: BUYER,
        maxTurns: 4,
        timeoutMs: 900_000,
        lastSequence: 0,
        turnCount: 0,
      });
      expect(Object.isFrozen(result.state)).toBe(true);
      expect(Object.isFrozen(result.state.pricing)).toBe(true);
    }
    expect(reservation).toHaveBeenCalledOnce();
  });

  test.each(["fail", "indeterminate", "error"] as const)(
    "preserves a %s durable reservation result",
    async (decision) => {
      const result = await openRfqSession(openInput(), () => decision);
      expect(result.decision).toBe(decision);
    },
  );

  test.each([
    { initiator: "seller" as const },
    { channelSubnet: "private-channel-01" },
  ])("refuses seller initiation and a Listing-pinned channel: %j", async (options) => {
    await expect(
      openRfqSession(openInput(listing(options)), reserve),
    ).resolves.toMatchObject({
      decision: "fail",
      code: "negotiation.talk_limits",
    });
  });

  test("fails before reservation for a forged pin, invalid pattern, or party mismatch", async () => {
    const reservation = vi.fn<RfqChannelReservation>(() => "pass");
    const forged = openInput();
    forged.verifiedListing.pin.contentHash = "b".repeat(64);
    await expect(openRfqSession(forged, reservation)).resolves.toMatchObject({
      decision: "error",
    });

    const wrongPattern = listing();
    wrongPattern.pipeline[0] = { kind: "negotiate-fixed-price" };
    await expect(
      openRfqSession(openInput(wrongPattern), reservation),
    ).resolves.toMatchObject({ decision: "error" });

    await expect(
      openRfqSession(
        {
          ...openInput(),
          seller: { ...seller, identityBundle: identity("did:demos:impostor") },
        },
        reservation,
      ),
    ).resolves.toMatchObject({ decision: "error" });

    await expect(
      openRfqSession(
        {
          ...openInput(),
          buyer: {
            ...buyer,
            identityBundle: identity(`${SELLER}?scope=buyer`),
          },
        },
        reservation,
      ),
    ).resolves.toMatchObject({ decision: "error" });
    expect(reservation).not.toHaveBeenCalled();
  });
});

describe("bounded RFQ turn reducer", () => {
  test("runs offer → counter → exact acceptance and produces immutable recovery state", async () => {
    const state0 = await opened();
    const first = await advanceRfqSession(
      state0,
      turn(state0, "offer", { amount: "10" }, { sentAt: NOW + 999_999 }),
      NOW + 1_000,
    );
    expect(first.decision).toBe("pass");
    if (first.decision !== "pass") return;
    expect(first.state).toMatchObject({
      status: "open",
      turnCount: 1,
      lastSequence: 1,
      lastMessageHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      expectedSender: SELLER,
      awaitingSince: NOW + 1_000,
      standingProposal: { price: { amount: "10", currency: "DEM" } },
    });

    const second = await advanceRfqSession(
      first.state as RfqSessionState,
      turn(first.state as RfqSessionState, "counter", { amount: "9.5" }, {
        repliesTo: 1,
      }),
      NOW + 2_000,
    );
    expect(second.decision).toBe("pass");
    if (second.decision !== "pass") return;

    const accepted = await advanceRfqSession(
      second.state as RfqSessionState,
      turn(
        second.state as RfqSessionState,
        "accept",
        { acceptedSequence: 2 },
        { repliesTo: 2 },
      ),
      NOW + 3_000,
    );
    expect(accepted.decision).toBe("pass");
    if (accepted.decision === "pass") {
      expect(accepted.state).toMatchObject({
        status: "accepted",
        turnCount: 2,
        lastSequence: 3,
        lastMessageHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        standingProposal: {
          sequence: 2,
          proposer: SELLER,
          price: { amount: "9.5", currency: "DEM" },
        },
      });
      expect(Object.isFrozen(accepted.state.standingProposal?.price)).toBe(
        true,
      );
      expect(accepted.state.lastMessageHash).not.toBe(
        first.state.lastMessageHash,
      );
      expect(
        rfqSessionCheckpointHash(accepted.state as RfqSessionState),
      ).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("rejects signed out-of-band counters before changing accepted state", async () => {
    const start = await opened();
    const first = await advanceRfqSession(start, turn(start, "offer", { amount: "10" }), NOW + 1);
    if (first.decision !== "pass") throw new Error(first.reason);
    const counter = turn(first.state, "counter", { amount: "50" }, { repliesTo: 1 });
    expect(localRefusal(first.state, counter)).toBe("negotiation.price_range");
    expect(first.state).toMatchObject({ lastSequence: 1, turnCount: 1, status: "open" });
  });

  test("counts a signed out-of-band counter and keeps the original checkpoint", async () => {
    const state0 = await opened();
    const first = await advanceRfqSession(
      state0,
      turn(state0, "offer", { amount: "10" }),
      NOW + 1,
    );
    if (first.decision !== "pass") throw new Error(first.reason);
    const result = await advanceRfqSession(
      first.state as RfqSessionState,
      turn(first.state as RfqSessionState, "counter", { amount: "50" }, { repliesTo: 1 }),
      NOW + 2,
    );
    expect(result).toMatchObject({ decision: "pass", outcome: "wrong", state: { turnCount: 2, status: "aborted" } });
    expect(first.state).toMatchObject({
      lastSequence: 1,
      turnCount: 1,
      status: "open",
    });
  });

  test("enforces Listing maxTurns and makes the terminal state replay-safe", async () => {
    const state0 = await opened(listing({ maxTurns: 2, pricing: DEM_PRICING }));
    const first = await advanceRfqSession(
      state0,
      turn(state0, "offer", { amount: "10" }),
      NOW + 1,
    );
    if (first.decision !== "pass") throw new Error(first.reason);
    const second = await advanceRfqSession(
      first.state as RfqSessionState,
      turn(first.state as RfqSessionState, "counter", { amount: "9.5" }, { repliesTo: 1 }),
      NOW + 2,
    );
    expect(second.decision).toBe("pass");
    if (second.decision !== "pass") return;
    expect(second.state).toMatchObject({ status: "open", turnCount: 2 });
    const extra = turn(second.state, "counter", { amount: "10" }, { repliesTo: 2 });
    const third = await advanceRfqSession(second.state, extra, NOW + 3);
    if (third.decision !== "pass") throw new Error(third.reason);
    expect(third.state).toMatchObject({ status: "max-turns", turnCount: 3 });
    expect(third.state.standingProposal).toBeUndefined();
    expect(third.state.agreed).toBeUndefined();
    expect(await advanceRfqSession(third.state, extra, NOW + 4, [
      { sequence: 3, messageHash: third.state.lastMessageHash! },
    ])).toMatchObject({ decision: "pass", repeated: true, state: third.state });
    expect(localRefusal(third.state, turn(third.state, "accept", { acceptedSequence: 2 }, { repliesTo: 2 })))
      .toBe("negotiation.talk_ended");
    expect(() => rfqSessionCheckpointHash({ ...third.state, expectedSender: SELLER })).toThrow();
    const replay = await advanceRfqSession(
      third.state,
      turn(third.state, "accept", { acceptedSequence: 2 }, { repliesTo: 2 }),
      NOW + 4,
    );
    expect(replay).toMatchObject({ decision: "pass", outcome: "ignored", repeated: false, state: third.state });
  });

  test("uses trusted receipt time, not sender sentAt, and brings the timed-out state of a late message", async () => {
    const state = await opened(listing({ timeoutSec: 60, pricing: DEM_PRICING }));
    const result = await advanceRfqSession(
      state,
      turn(state, "offer", { amount: "10" }, { sentAt: NOW + 1_000_000 }),
      NOW + 60_001,
    );
    expect(result).toMatchObject({
      decision: "fail",
      code: "negotiation.turn_late",
      state: { status: "timed-out", lastSequence: 0, turnCount: 0 },
    });
    if ("state" in result) {
      expect(rfqSessionCheckpointHash(result.state as RfqSessionState)).toMatch(
        /^[0-9a-f]{64}$/,
      );
    }
  });

  test("checks the proposer, endpoint, count and price on recovery", async () => {
    const start = await opened();
    const first = await advanceRfqSession(start, turn(start, "offer", { amount: "10" }, { sequence: 7 }), NOW);
    if (first.decision !== "pass") throw new Error(first.reason);
    const next = first.state;
    const accept = turn(next, "accept", { acceptedSequence: 7 }, { sequence: 10, repliesTo: 7 });
    const result = await advanceRfqSession(next, accept, NOW);
    if (result.decision !== "pass") throw new Error(result.reason);
    const end = result.state;
    expect(end.turnCount).toBe(1);
    expect(rfqSessionCheckpointHash(end)).toMatch(/^[a-f0-9]{64}$/);
    for (const state of [
      { ...next, lastSequence: 8 },
      { ...next, lastMessageHash: "A".repeat(64) },
      { ...next, terminalReason: "No more turns." },
      { ...end, turnCount: 0 },
      { ...end, turnCount: 2 },
      { ...end, expectedSender: BUYER },
      { ...end, standingProposal: { ...end.standingProposal!, proposer: SELLER } },
      { ...end, standingProposal: { ...end.standingProposal!, sequence: 10 } },
      { ...end, agreed: { ...end.agreed!, sequence: 7 } },
      { ...end, agreed: { ...end.agreed!, messageHash: "b".repeat(64) } },
      { ...end, agreed: { ...end.agreed!, amount: "10.1" } },
      { ...end, status: "timed-out" as const, terminalReason: "No answer in time." },
    ]) expect(() => rfqSessionCheckpointHash(state)).toThrow();
    for (const status of ["rejected", "aborted"] as const) {
      const terminalReason = status === "rejected" ? "Buyer declined." : "Buyer ended the negotiation.";
      const closed = { ...start, status, terminalReason, lastSequence: 7, lastMessageHash: "a".repeat(64) };
      expect(rfqSessionCheckpointHash(closed)).toMatch(/^[a-f0-9]{64}$/);
      expect(() => rfqSessionCheckpointHash({ ...start, status, terminalReason })).toThrow();
      expect(() => rfqSessionCheckpointHash({ ...closed, terminalReason: "No more turns." })).toThrow();
    }
  });

  test("rejects corrupted rehydrated checkpoints", async () => {
    const original = await opened();
    const cases: RfqSessionState[] = [];

    const wrongBundle = structuredClone(original);
    wrongBundle.buyer.bundleHash = "not-a-hash";
    cases.push(wrongBundle);

    const impossibleTurn = structuredClone(original);
    impossibleTurn.turnCount = 1;
    cases.push(impossibleTurn);

    const duplicateQualifiedParty = structuredClone(original);
    duplicateQualifiedParty.buyer.primaryClaim = `${SELLER}?scope=buyer`;
    cases.push(duplicateQualifiedParty);

    const extraField = structuredClone(original) as RfqSessionState & {
      callerAuthority?: boolean;
    };
    extraField.callerAuthority = true;
    cases.push(extraField);

    const admitted = await advanceRfqSession(
      original,
      turn(original, "offer", { amount: "10" }),
      NOW + 1,
    );
    if (admitted.decision !== "pass") throw new Error(admitted.reason);
    const missingAdmittedHash = structuredClone(
      admitted.state,
    ) as RfqSessionState;
    delete missingAdmittedHash.lastMessageHash;
    cases.push(missingAdmittedHash);

    for (const corrupted of cases) {
      await expect(
        advanceRfqSession(
          corrupted,
          turn(original, "offer", { amount: "10" }),
          NOW + 1,
        ),
      ).resolves.toMatchObject({ decision: "error" });
      expect(() => rfqSessionCheckpointHash(corrupted)).toThrow(/malformed/);
    }
  });

  test("rejects wrong member, wrong first type, stale reply, and ambiguous acceptance", async () => {
    const start = await opened();
    expect(localRefusal(start, turn(start, "offer", { amount: "10" }, { sender: SELLER })))
      .toBe("negotiation.turn_not_yours");
    expect(localRefusal(start, turn(start, "accept", { acceptedSequence: 1 }, { sequence: 2, repliesTo: 1 })))
      .toBe("negotiation.turn_type");
    const first = await advanceRfqSession(start, turn(start, "offer", { amount: "10" }), NOW + 1);
    if (first.decision !== "pass") throw new Error(first.reason);
    expect(localRefusal(first.state, turn(first.state, "counter", { amount: "9.5" }, { sequence: 3, repliesTo: 2 })))
      .toBe("negotiation.turn_reply");
    expect(localRefusal(first.state, turn(first.state, "accept", { acceptedSequence: 999 }, { sequence: 1_000, repliesTo: 999 })))
      .toBe("negotiation.turn_reply");
  });

  test("counts wrong sender, wrong first type, stale reply, and ambiguous acceptance", async () => {
    const state0 = await opened();
    await expect(
      advanceRfqSession(
        state0,
        turn(state0, "offer", { amount: "10" }, { sender: SELLER }),
        NOW + 1,
      ),
    ).resolves.toMatchObject({ decision: "pass", outcome: "wrong", state: { status: "aborted" } });
    await expect(
      advanceRfqSession(
        state0,
        turn(state0, "accept", { acceptedSequence: 1 }, { sequence: 2, repliesTo: 1 }),
        NOW + 1,
      ),
    ).resolves.toMatchObject({ decision: "pass", outcome: "wrong", state: { status: "aborted" } });

    const first = await advanceRfqSession(
      state0,
      turn(state0, "offer", { amount: "10" }),
      NOW + 1,
    );
    if (first.decision !== "pass") throw new Error(first.reason);
    const wrongReply = await advanceRfqSession(
      first.state as RfqSessionState,
      turn(first.state as RfqSessionState, "counter", { amount: "9.5" }, {
        sequence: 3,
        repliesTo: 2,
      }),
      NOW + 2,
    );
    expect(wrongReply).toMatchObject({
      decision: "pass",
      state: { status: "open", turnCount: 2, lastSequence: 3 },
    });
    if (wrongReply.decision === "pass") {
      expect(wrongReply.state.standingProposal).toBeUndefined();
    }
    const wrongAccept = await advanceRfqSession(
      first.state as RfqSessionState,
      turn(first.state as RfqSessionState, "accept", { acceptedSequence: 999 }, {
        sequence: 1_000,
        repliesTo: 999,
      }),
      NOW + 2,
    );
    expect(wrongAccept).toMatchObject({
      decision: "pass",
      state: { status: "open", turnCount: 2, failedAccepts: 1, lastSequence: 1_000 },
    });
    if (wrongAccept.decision === "pass") {
      expect(wrongAccept.state.agreed).toBeUndefined();
    }
  });

  test.each(["reject", "abort"] as const)(
    "records signed %s as terminal",
    async (kind) => {
      const state0 = await opened();
      const first = await advanceRfqSession(
        state0,
        turn(state0, "offer", { amount: "10" }),
        NOW + 1,
      );
      if (first.decision !== "pass") throw new Error(first.reason);
      const result = await advanceRfqSession(
        first.state as RfqSessionState,
        turn(first.state as RfqSessionState, kind, { reason: "unspecified" }, kind === "reject" ? { repliesTo: 1 } : {}),
        NOW + 2,
      );
      expect(result).toMatchObject({
        decision: "pass",
        state: {
          status: kind === "reject" ? "rejected" : "aborted",
          turnCount: 1,
          terminalReason: kind === "reject"
            ? "Seller declined. Nothing was bought or paid."
            : "Seller ended the negotiation. Nothing was bought or paid.",
        },
      });
    },
  );
});
