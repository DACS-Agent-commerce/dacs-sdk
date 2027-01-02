import { describe, expect, test, vi } from "vitest";

import {
  advanceRfqSession,
  canonicalize,
  contentHash,
  deriveRfqAgreement,
  openRfqSession,
  planRfqTranscriptDisclosure,
  sha256Hex,
  prepareRfqTranscript,
  signRfqAgreement,
  type AttestationRef,
  type PrepareRfqTranscriptInput,
  type IdentityBundle,
  type Listing,
  type RfqSessionState,
  type RfqTurnBody,
  type VerificationDecision,
} from "../../src/index.js";

import {
  readNegotiationEnvelope,
  type NegotiationEnvelopeReadResult,
  type NegotiationEnvelopeUnsigned,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
import * as talk from "../support/negotiationTalk.js";

type TestMessage<T = string> = PrepareRfqTranscriptInput<T>["messages"][number];

const NOW = 1_780_000_000_000;
const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
const BUYER = "did:demos:buyer-transcript";
const SELLER = "did:demos:seller-transcript";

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

function vetRef(locator: string): AttestationRef {
  return {
    anchor: { kind: "storage-program", locator },
    contentHash: "a".repeat(64),
  };
}

const buyer = {
  identityBundle: identity(BUYER),
  vetRecordRef: vetRef("stor:buyer-transcript-vet"),
};
const seller = {
  identityBundle: identity(SELLER),
  vetRecordRef: vetRef("stor:seller-transcript-vet"),
};

function listing(
  policy?: Listing["terms"]["transcriptDisclosurePolicy"],
): Listing {
  return {
    dacsVersion: "1",
    listingVersion: 3,
    listingId: "rfq-transcript-listing",
    requiredCapabilities: ["SR-2", "SR-4"],
    seller: {
      identity: identity(SELLER),
      displayName: "Transcript seller",
      publicEndpoint: "https://seller.example/dacs",
    },
    offering: {
      title: "Private RFQ",
      description: "Private negotiated delivery",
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
      {
        kind: "negotiate-rfq",
        parameters: { maxTurns: 4, timeoutSec: 900 },
      },
      { kind: "commit-agreement" },
      { kind: "deliver-attested-payload" },
    ],
    pricing: {
      kind: "negotiable",
      bandCenter: { amount: "10", currency: "USDC" },
      minPct: 20,
      maxPct: 20,
    },
    terms: {
      deadlineSecAfterCommit: 600,
      ...(policy === undefined ? {} : { transcriptDisclosurePolicy: policy }),
    },
    validity: { notBefore: NOW - 10_000, notAfter: NOW + 1_000_000 },
    signature: {
      algorithm: "ed25519",
      signer: SELLER,
      value: Buffer.alloc(64, 7).toString("base64url"),
    },
  };
}

function verified(value: Listing) {
  return {
    disposition: "verified" as const,
    listing: value,
    pin: {
      listingId: value.listingId,
      version: value.listingVersion,
      contentHash: contentHash(value as unknown as Record<string, unknown>),
    },
  };
}

async function fixture(policy?: Listing["terms"]["transcriptDisclosurePolicy"]) {
  const value = listing(policy);
  const opened = await openRfqSession(
    {
      jobId: JOB_ID,
      verifiedListing: verified(value),
      buyer,
      seller,
      buyerNonce: "1".repeat(64),
      sellerNonce: "2".repeat(64),
      startedAt: NOW,
    },
    () => "pass",
  );
  if (opened.decision !== "pass") throw new Error(opened.reason);
  const offer: TestMessage = {
    canonicalChannelMessageVersion: "1",
    channelId: opened.state.channelId,
    sequence: 1,
    sender: BUYER,
    sentAt: NOW + 1,
    type: "offer",
    body: {
      rfqBodyVersion: "1",
      price: { amount: "9.5", currency: "USDC" },
    },
    signature: "buyer-channel-signature",
  };
  const unsignedAccept = {
    canonicalChannelMessageVersion: "1",
    channelId: opened.state.channelId,
    sequence: 2,
    sender: SELLER,
    sentAt: NOW + 2,
    type: "accept",
    body: { rfqBodyVersion: "1", acceptedSequence: 1 },
    refs: { repliesTo: 1 },
  } as const;
  const accept = { ...unsignedAccept, signature: "seller-channel-signature" };
  const messageHash = sha256Hex(canonicalize(unsignedAccept));
  const price = { amount: "9.5", currency: "USDC" };
  const session: RfqSessionState = {
    ...(opened.state as RfqSessionState),
    status: "accepted",
    turnCount: 1,
    lastSequence: 2,
    lastMessageHash: messageHash,
    awaitingSince: NOW + 2,
    expectedSender: SELLER,
    standingProposal: { rfqProposalVersion: "1", price, sequence: 1, proposer: BUYER },
    agreed: { ...price, sequence: 2, messageHash },
  };
  const agreement = await signRfqAgreement(
    deriveRfqAgreement({
      session,
      verifiedListing: verified(value),
      buyer,
      seller,
      generatedAt: NOW + 3,
    }),
    { party: BUYER, algorithm: "ed25519", sign: () => new Uint8Array(64) },
    {
      party: SELLER,
      algorithm: "ed25519",
      sign: () => new Uint8Array(64),
    },
  );
  return { value, session, agreement, messages: [offer, accept] };
}

async function signedTalk(implicit = false) {
  const { buyer, seller, message, NOW } = talk;
  const input = talk.openInput();
  const opened = await openRfqSession({ ...input, startedAt: NOW }, () => "pass");
  if (opened.decision !== "pass") throw new Error(opened.reason);
  let session = opened.state;
  const { channelId } = session;
  const members = [buyer, seller].map(({ claim }) => ({
    claim, keyType: "ed25519" as const, publicKey: Buffer.from(claim.slice(-64), "hex"),
  }));
  const originals = [
    message(channelId, buyer, "offer", 1, { amount: "8", refs: {}, note: { tags: ["first"] } }),
    message(channelId, seller, "counter", 3, { amount: "9", repliesTo: 1, quote: true }),
    message(channelId, buyer, "counter", 7, { amount: "8", ...(!implicit && { repliesTo: 3 }), quote: false }),
    message(channelId, seller, "accept", 10, { acceptedSequence: 7, ...(implicit ? { refs: {} } : { repliesTo: 7 }), note: { tags: ["last"] } }),
  ];
  const messages: TestMessage<NegotiationSignature>[] = [];
  for (const bytes of originals) {
    const next = await advanceRfqSession(session, bytes, NOW);
    if (next.decision !== "pass") throw new Error(next.reason);
    session = next.state;
    messages.push(JSON.parse(Buffer.from(bytes).toString()) as TestMessage<NegotiationSignature>);
  }
  const { verifiedListing } = input;
  const agreement = await signRfqAgreement(
    deriveRfqAgreement({ session, verifiedListing, buyer: input.buyer, seller: input.seller, generatedAt: NOW }),
    talk.agreementSigner(buyer), talk.agreementSigner(seller),
  );
  return { input: { session, agreement, messages, generatedAt: NOW }, members, verifiedListing };
}

describe("signed RFQ transcript", () => {
  test.each([false, true])("checks every original field and hash at preparation and disclosure, implicit replies %s", async implicit => {
    const { members, verifiedListing, input } = await signedTalk(implicit);
    const expected = structuredClone(input.messages);
    const calls: unknown[] = [];
    const result = await prepareRfqTranscript(input, async (fields) => {
      calls.push(fields);
      if (calls.length === 1) input.messages.at(-1)!.note = "edited by caller";
      await Promise.resolve();
      const read: NegotiationEnvelopeReadResult = readNegotiationEnvelope(
        Buffer.from(JSON.stringify(fields.message)), input.session.channelId, members,
      );
      if (read.decision !== "pass") return read.decision;
      const unsigned: NegotiationEnvelopeUnsigned = read.unsigned;
      return read.messageHash === fields.envelopeHash && canonicalize(unsigned) === canonicalize(fields.unsignedEnvelope)
        ? "pass" : "fail";
    });
    expect(result.decision).toBe("pass");
    if (result.decision !== "pass") return;
    expect(result.transcript.messages).toStrictEqual(expected);
    const verified = expected.map((message) => {
      const unsignedEnvelope = Object.fromEntries(Object.entries(message).filter(([key]) => key !== "signature"));
      return { message, unsignedEnvelope, envelopeHash: sha256Hex(canonicalize(unsignedEnvelope)) };
    });
    expect(calls).toStrictEqual(verified);
    expect(verified.at(-1)!.envelopeHash).toBe(input.session.agreed!.messageHash);
    expect(Object.isFrozen(result.transcript.messages.at(-1)!.note)).toBe(true);
    const checked: unknown[] = [];
    const planned = await planRfqTranscriptDisclosure(
      { verifiedListing, session: input.session, agreement: input.agreement, transcript: result.transcript },
      { verifyMessageSignature(fields) { checked.push(fields); return "pass"; }, verifyConsent: () => "fail" },
    );
    expect(planned).toMatchObject({ decision: "pass", action: "retain-private" });
    expect(checked).toStrictEqual(verified);
  });

  test("authenticates extensions and binds the complete final acceptance", async () => {
    const { members, input } = await signedTalk(true);
    const original = input.messages[0]!;
    input.messages[0] = { ...original, note: { tags: ["other"] } };
    const changed = await prepareRfqTranscript(input, ({ message }) =>
      readNegotiationEnvelope(Buffer.from(JSON.stringify(message)), input.session.channelId, members).decision);
    expect(changed.decision).toBe("fail");
    input.messages[0] = original;
    const final = input.messages.at(-1)!;
    for (const change of [{ note: null }, { refs: { repliesTo: 7 } }, { sentAt: final.sentAt + 1 }]) {
      input.messages[3] = { ...final, ...change };
      expect(await prepareRfqTranscript(input, () => "pass")).toMatchObject({
        decision: "fail", reason: "RFQ transcript endpoint differs from the accepted checkpoint",
      });
    }
    input.messages[3] = { ...final, refs: { repliesTo: 3 } };
    expect(await prepareRfqTranscript(input, () => "pass")).toMatchObject({
      decision: "fail", code: "rfq.transcript_invalid", reason: "RFQ transcript acceptance is not exact",
    });
  });

  test("checks the latest proposal number even when the price repeats", async () => {
    const { input } = await signedTalk();
    const original = input.messages;
    for (const [index, change] of [
      [2, { refs: { repliesTo: 1 } }], [2, { refs: { extra: true } }],
      [3, { refs: { repliesTo: 1 } }], [3, { body: { rfqBodyVersion: "1", acceptedSequence: 1 } }],
    ] as const) {
      const messages = [...original];
      messages[index] = { ...original[index]!, ...change } as TestMessage<NegotiationSignature>;
      expect(await prepareRfqTranscript({ ...input, messages }, () => "pass")).toEqual({
        decision: "fail", code: "rfq.transcript_invalid",
        reason: index === 2 ? "RFQ transcript proposal body is malformed" : "RFQ transcript acceptance is not exact",
      });
    }
  });
});

describe("RFQ private transcript verification", () => {
  test("re-verifies the complete ordered transcript and exact agreement hook", async () => {
    const value = await fixture();
    const result = await prepareRfqTranscript(
      {
        session: value.session,
        agreement: value.agreement,
        messages: value.messages,
        generatedAt: NOW + 4,
      },
      () => "pass",
    );
    expect(result.decision).toBe("pass");
    if (result.decision !== "pass") return;
    expect(result.transcript).toMatchObject({
      transcriptVersion: "1",
      channelId: value.session.channelId,
      members: [BUYER, SELLER],
      messages: [{ sequence: 1 }, { sequence: 2 }],
    });
    expect(Object.isFrozen(result.transcript)).toBe(true);
    expect(Object.isFrozen(result.transcript.messages[0])).toBe(true);
  });

  test("fails closed on omitted, reordered, tampered, or uncertain messages", async () => {
    const value = await fixture();
    const candidates = [
      value.messages.slice(1),
      [...value.messages, value.messages[1]!],
      [...value.messages].reverse(),
      [
        {
          ...value.messages[0]!,
          body: {
            rfqBodyVersion: "1" as const,
            price: { amount: "50", currency: "USDC" },
          },
        },
        value.messages[1]!,
      ],
      [
        {
          ...value.messages[0]!,
          body: {
            rfqBodyVersion: "1" as const,
            price: { amount: "9.6", currency: "USDC" },
          },
        },
        value.messages[1]!,
      ],
    ];
    for (const messages of candidates) {
      await expect(
        prepareRfqTranscript(
          {
            session: value.session,
            agreement: value.agreement,
            messages,
            generatedAt: NOW + 4,
          },
          () => "pass",
        ),
      ).resolves.not.toMatchObject({ decision: "pass" });
    }
    await expect(
      prepareRfqTranscript(
        {
          session: value.session,
          agreement: value.agreement,
          messages: value.messages,
          generatedAt: NOW + 4,
        },
        () => "indeterminate",
      ),
    ).resolves.toMatchObject({ decision: "indeterminate" });
  });

  test("checks envelope structure, membership, ordering and verifier decisions", async () => {
    const { session, agreement, messages } = await fixture();
    const input = { session, agreement, messages, generatedAt: NOW + 4 };
    for (const change of [
      { canonicalChannelMessageVersion: "2" }, { channelId: "other" }, { sequence: 0 },
      { sequence: 2 }, { sequence: 1.5 }, { sender: " " }, { sender: SELLER }, { sentAt: -1 },
      { type: "receipt" }, { signature: null }, { body: null },
    ]) {
      const first = { ...messages[0]!, ...change } as TestMessage;
      const result = await prepareRfqTranscript({ ...input, messages: [first, messages[1]!] }, () => "pass");
      expect(result.decision).not.toBe("pass");
    }
    for (const key of ["canonicalChannelMessageVersion", "body", "signature"]) {
      const first: TestMessage = { ...messages[0]! };
      delete first[key];
      const result = await prepareRfqTranscript({ ...input, messages: [first, messages[1]!] }, () => "pass");
      expect(result.decision).toBe("error");
    }
    for (const decision of ["fail", "indeterminate", "error"] as const) {
      expect((await prepareRfqTranscript(input, () => decision)).decision).toBe(decision);
    }
    expect((await prepareRfqTranscript(input, () => { throw new Error("unavailable"); })).decision).toBe("error");
    expect((await prepareRfqTranscript(input, () => "invalid" as VerificationDecision)).decision).toBe("error");
  });

  test("reports why a transcript turn is not an exact proposal or acceptance", async () => {
    const value = await fixture();
    const [offer, accept] = value.messages as [TestMessage, TestMessage];
    const cases = [
      {
        messages: [{ ...offer, refs: { repliesTo: 1 } }, accept],
        reason: "RFQ transcript proposal body is malformed",
      },
      {
        messages: [offer, { ...accept, refs: { repliesTo: 2 } }],
        reason: "RFQ transcript acceptance is not exact",
      },
      {
        messages: [offer, { ...accept, body: { ...accept.body, extra: true } }],
        reason: "RFQ transcript acceptance is not exact",
      },
      {
        messages: [{ ...offer, type: "counter" as const }, accept],
        reason: "RFQ transcript proposal type is invalid",
      },
      {
        messages: [{ ...offer, body: {
          rfqBodyVersion: "1", proposal: { rfqProposalVersion: "1", price: { amount: "9.5", currency: "USDC" } },
        } as unknown as RfqTurnBody }, accept],
        reason: "RFQ transcript proposal body is malformed",
      },
      {
        messages: [
          { ...offer, body: { ...offer.body, extra: "1" } as unknown as RfqTurnBody },
          accept,
        ],
        reason: "RFQ transcript proposal body is malformed",
      },
      {
        messages: [
          offer,
          { ...accept, body: { rfqBodyVersion: "1", acceptedSequence: 2 } as RfqTurnBody },
        ],
        reason: "RFQ transcript acceptance is not exact",
      },
    ];
    for (const { messages, reason } of cases) {
      await expect(
        prepareRfqTranscript(
          {
            session: value.session,
            agreement: value.agreement,
            messages,
            generatedAt: NOW + 4,
          },
          () => "pass",
        ),
      ).resolves.toEqual({
        decision: "fail",
        reason,
        code: "rfq.transcript_invalid",
      });
    }
  });
});

describe("RFQ transcript disclosure policy", () => {
  async function disclosureFixture(
    policy?: Listing["terms"]["transcriptDisclosurePolicy"],
  ) {
    const value = await fixture(policy);
    const prepared = await prepareRfqTranscript(
      {
        session: value.session,
        agreement: value.agreement,
        messages: value.messages,
        generatedAt: NOW + 4,
      },
      () => "pass",
    );
    if (prepared.decision !== "pass") throw new Error(prepared.reason);
    return { ...value, transcript: prepared.transcript };
  }

  const consents = [
    { member: BUYER, evidence: { signature: "buyer-consent" } },
    { member: SELLER, evidence: { signature: "seller-consent" } },
  ];

  test("defaults to private and never consults a consent verifier", async () => {
    const value = await disclosureFixture();
    const verifyConsent = vi.fn(() => "pass" as const);
    await expect(
      planRfqTranscriptDisclosure(
        {
          verifiedListing: verified(value.value),
          session: value.session,
          agreement: value.agreement,
          transcript: value.transcript,
          consents,
        },
        {
          verifyMessageSignature: () => "pass",
          verifyConsent,
        },
      ),
    ).resolves.toMatchObject({
      decision: "pass",
      action: "retain-private",
      policy: "none",
    });
    expect(verifyConsent).not.toHaveBeenCalled();
  });

  test("publishes a recommended transcript only after unanimous authenticated consent", async () => {
    const value = await disclosureFixture("encrypted-anchored-recommended");
    await expect(
      planRfqTranscriptDisclosure(
        {
          verifiedListing: verified(value.value),
          session: value.session,
          agreement: value.agreement,
          transcript: value.transcript,
          consents,
        },
        {
          verifyMessageSignature: () => "pass",
          verifyConsent: () => "pass",
        },
      ),
    ).resolves.toMatchObject({
      decision: "pass",
      action: "publish-encrypted",
    });
    await expect(
      planRfqTranscriptDisclosure(
        {
          verifiedListing: verified(value.value),
          session: value.session,
          agreement: value.agreement,
          transcript: value.transcript,
          consents: consents.slice(0, 1),
        },
        {
          verifyMessageSignature: () => "pass",
          verifyConsent: () => "pass",
        },
      ),
    ).resolves.toMatchObject({
      decision: "pass",
      action: "retain-private",
    });
  });

  test.each([
    ["fail", "fail"],
    ["indeterminate", "indeterminate"],
    ["error", "error"],
  ] as const)(
    "preserves %s when required publication consent cannot pass",
    async (verification, expected) => {
      const value = await disclosureFixture("encrypted-anchored-required");
      const decision = vi
        .fn<() => VerificationDecision>()
        .mockReturnValueOnce("pass")
        .mockReturnValueOnce(verification);
      await expect(
        planRfqTranscriptDisclosure(
          {
            verifiedListing: verified(value.value),
            session: value.session,
            agreement: value.agreement,
            transcript: value.transcript,
            consents,
          },
          {
            verifyMessageSignature: () => "pass",
            verifyConsent: decision,
          },
        ),
      ).resolves.toMatchObject({ decision: expected });
    },
  );

  test("fails required publication before verification when consent is incomplete", async () => {
    const value = await disclosureFixture("encrypted-anchored-required");
    const verifier = vi.fn(() => "pass" as const);
    await expect(
      planRfqTranscriptDisclosure(
        {
          verifiedListing: verified(value.value),
          session: value.session,
          agreement: value.agreement,
          transcript: value.transcript,
          consents: [],
        },
        {
          verifyMessageSignature: () => "pass",
          verifyConsent: verifier,
        },
      ),
    ).resolves.toMatchObject({ decision: "fail" });
    expect(verifier).not.toHaveBeenCalled();
  });

  test("forwards the transcript error code from disclosure planning", async () => {
    const value = await disclosureFixture("encrypted-anchored-required");
    const [offer, accept] = value.transcript.messages;
    const verifyConsent = vi.fn(() => "pass" as const);
    await expect(
      planRfqTranscriptDisclosure(
        {
          verifiedListing: verified(value.value),
          session: value.session,
          agreement: value.agreement,
          transcript: {
            ...value.transcript,
            messages: [{ ...offer!, type: "counter" as const }, accept!],
          },
          consents,
        },
        {
          verifyMessageSignature: () => "pass",
          verifyConsent,
        },
      ),
    ).resolves.toEqual({
      decision: "fail",
      reason: "RFQ transcript proposal type is invalid",
      code: "rfq.transcript_invalid",
    });
    expect(verifyConsent).not.toHaveBeenCalled();
  });

  test("re-authenticates a supplied transcript before permitting disclosure", async () => {
    const value = await disclosureFixture("encrypted-anchored-required");
    const verifyConsent = vi.fn(() => "pass" as const);
    await expect(
      planRfqTranscriptDisclosure(
        {
          verifiedListing: verified(value.value),
          session: value.session,
          agreement: value.agreement,
          transcript: value.transcript,
          consents,
        },
        {
          verifyMessageSignature: ({ message }) =>
            message.signature === "buyer-channel-signature" ? "pass" : "fail",
          verifyConsent,
        },
      ),
    ).resolves.toMatchObject({ decision: "fail" });
    expect(verifyConsent).not.toHaveBeenCalled();
  });

  test.each(["undefined", "throwing"] as const)(
    "captures verifiers through the intrinsic bind with %s own bind properties",
    async (bindKind) => {
      const value = await disclosureFixture("encrypted-anchored-required");
      const ownBind =
        bindKind === "undefined"
          ? undefined
          : () => {
              throw new Error("hostile own bind");
            };
      const verifyMessageSignature = Object.assign(
        () => "pass" as const,
        { bind: ownBind },
      );
      const verifyConsent = Object.assign(
        () => "pass" as const,
        { bind: ownBind },
      );
      await expect(
        planRfqTranscriptDisclosure(
          {
            verifiedListing: verified(value.value),
            session: value.session,
            agreement: value.agreement,
            transcript: value.transcript,
            consents,
          },
          { verifyMessageSignature, verifyConsent },
        ),
      ).resolves.toMatchObject({
        decision: "pass",
        action: "publish-encrypted",
      });
    },
  );
});
