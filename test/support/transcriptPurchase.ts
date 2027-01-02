import { canonicalize } from "../../src/canonical/jcs.js";
import { ed25519Verify, publicKeyFromRaw } from "../../src/crypto/ed25519Verify.js";
import {
  durableRfqLifecycleBindingHash, rfqLifecyclePacketId,
  type DurableRfqLifecycleRecord, type DurableRfqLifecycleRole,
} from "../../src/negotiate/durableRfqLifecycle.js";
import {
  createFixedPriceAgreementSigningPlan, createFixedPriceAgreementSignatureContribution,
  finalizeFixedPriceAgreementContributions,
} from "../../src/negotiate/fixedPriceExchange.js";
import { negotiationChannelId } from "../../src/negotiate/negotiationId.js";
import { rfqAuthority, type RfqSessionState } from "../../src/negotiate/rfq.js";
import { deriveRfqAgreement } from "../../src/negotiate/rfqAgreement.js";
import { advanceRfqSession } from "../../src/negotiate/rfqSession.js";
import { tp1Listing } from "../wire/commitmentFixture.js";
import { NOW, agreementSigner, buyer, message, openInput, seller } from "./negotiationTalk.js";

type Options = {
  sellerFirst?: boolean;
  four?: boolean;
  /** The side whose last turn carries extra signed fields. */
  extension?: DurableRfqLifecycleRole;
  /** The side whose answers name no earlier turn. */
  noRefs?: DurableRfqLifecycleRole;
  gap?: boolean;
  strict?: boolean;
  proposalDelay?: number;
  policy?: "absent" | "none" | "encrypted-anchored-recommended" | "encrypted-anchored-required";
  channelSubnet?: string;
  notAfter?: number;
};

export async function transcriptPurchase(options: Options = {}) {
  const rail = { railId: "demos-native:DEM", railVersion: 1 };
  const timeoutSec = options.strict ? 60 : 300;
  const initiator = options.sellerFirst ? "seller" : "buyer";
  const { listing } = tp1Listing({ seller, patch: {
    ...(options.notAfter === undefined ? {} : { validity: { notBefore: NOW, notAfter: options.notAfter } }),
    offering: { title: "Report", description: "Report", category: "data.test", tags: ["report"],
      deliverable: { kind: "storage-program", accessModel: "public" } },
    pricing: { kind: "negotiable", bandCenter: { amount: "2.5", currency: "DEM" }, minPct: 20, maxPct: 10 },
    terms: {
      deadlineSecAfterCommit: options.strict ? 3600 : 21600,
      ...(options.policy === "absent" ? {} :
        { transcriptDisclosurePolicy: options.policy ?? "encrypted-anchored-recommended" }),
    },
    pipeline: [
      { kind: "negotiate-rfq", parameters: {
        maxTurns: 4, timeoutSec, rfqInitiator: initiator,
        ...(options.channelSubnet === undefined ? {} : { channelSubnet: options.channelSubnet }),
      } },
      { kind: "commit-payee-bound-agreement" }, { kind: "pay-dem", parameters: { rail: rail.railId } },
      { kind: "deliver-storage-program" },
    ],
  } });
  const input = openInput(listing);
  const { jobId, buyerNonce, sellerNonce } = input;
  const authority = {
    verifiedListing: input.verifiedListing, buyer: input.buyer, seller: input.seller, selectedRail: rail,
    payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: seller.claim.slice(-64) }],
  };
  const bindings = rfqAuthority({ ...input, startedAt: NOW });
  const channelId = negotiationChannelId({
    jobId, buyerNonce, sellerNonce, buyer: buyer.claim, seller: seller.claim, listingRef: bindings.listingPin,
  });
  const [first, second] = options.sellerFirst ? [seller, buyer] : [buyer, seller];
  let session: RfqSessionState = {
    buyer: bindings.buyer, seller: bindings.seller, pricing: bindings.pricing, listingPin: bindings.listingPin,
    initiator, maxTurns: bindings.maxTurns, timeoutMs: bindings.timeoutMs,
    rfqSessionVersion: "1", jobId, channelId, startedAt: NOW, awaitingSince: NOW,
    expectedSender: first.claim, lastSequence: 0, turnCount: 0, status: "open",
  };
  const prices = options.four ? ["2.1", "2.5", "2.2", "2.3"] : ["2.1", "2.3"];
  const transcript: DurableRfqLifecycleRecord["transcript"] = [];
  for (let i = 0; i <= prices.length; i++) {
    const accept = i === prices.length;
    const sequence = accept && options.gap ? 5 : i + 1;
    const sentAt = options.strict ? NOW : NOW + (i + 1) * 1000;
    const from = i % 2 ? second : first;
    const role = from === seller ? "seller" : "buyer";
    const raw = message(channelId, from, accept ? "accept" : i ? "counter" : "offer", sequence, {
      sentAt, ...(accept ? { acceptedSequence: i } : { amount: prices[i] }),
      ...(options.noRefs !== role && i ? { repliesTo: i } : {}),
      ...(options.extension === role && i >= prices.length - 1 ? { signatures: ["extra"] } : {}),
    });
    const bytes = Buffer.from(canonicalize(JSON.parse(Buffer.from(raw).toString())));
    const next = await advanceRfqSession(session, bytes, sentAt);
    if (next.decision !== "pass") throw new Error(next.reason);
    session = next.state;
    transcript.push({ sequence, messageHash: session.lastMessageHash!, message: bytes.toString("base64url") });
  }
  const generatedAt = session.awaitingSince + (options.strict ? 1 : 1000) + (options.proposalDelay ?? 0);
  const preparedAt = NOW;
  const end = preparedAt + (options.strict ? 3_600_000 : 7_200_000);
  const plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, generatedAt }));
  const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, "buyer", agreementSigner(buyer));
  const contributions = [buyerContribution,
    await createFixedPriceAgreementSignatureContribution(plan, "seller", agreementSigner(seller))];
  const result = await finalizeFixedPriceAgreementContributions(plan, contributions,
    ({ party, signedBytes, value }) =>
      ed25519Verify(signedBytes, Buffer.from(value, "base64url"), publicKeyFromRaw(Buffer.from(party.slice(-64), "hex")))
        ? "valid" : "invalid");
  if (!("payeeBoundAgreementVersion" in result)) throw new Error("Missing payout");
  const finalized = result;
  const proposal = {
    kind: "agreement-proposal" as const, packetVersion: "1" as const, jobId, channelId, sender: buyer.claim,
    recipient: seller.claim, plan, buyerContribution,
  };
  const packet = { ...proposal, packetId: rfqLifecyclePacketId(proposal) };
  const complete = {
    kind: "agreement-contribution" as const, packetVersion: "1" as const, jobId, channelId,
    sender: seller.claim, recipient: buyer.claim, sellerContribution: contributions[1]!,
  };
  const response = { ...complete, packetId: rfqLifecyclePacketId(complete) };
  const updatedAt = generatedAt + 1;
  const turns = transcript.map(({ message }, i) => {
    const [from, to] = i % 2 ? [second, first] : [first, second];
    const turn = {
      kind: "turn" as const, packetVersion: "1" as const, jobId, channelId, sender: from.claim, recipient: to.claim, message,
    };
    return { ...turn, packetId: rfqLifecyclePacketId(turn) };
  });
  function side(role: DurableRfqLifecycleRole) {
    const own = (role === "buyer" ? buyer : seller).claim;
    const received = turns.filter(turn => turn.recipient === own).map(turn => turn.packetId);
    const sent = turns.filter(turn => turn.sender === own).map(turn => ({
      packet: turn, state: "acknowledged" as const, queuedAt: NOW, attempts: 1, updatedAt: session.awaitingSince,
    }));
    const record: DurableRfqLifecycleRecord = {
      storeVersion: 2, revision: 8, role, jobId, channelId, buyerNonce, sellerNonce,
      bindingHash: durableRfqLifecycleBindingHash(role, session, authority), authority, session, transcript, processedMessages: [],
      numberGiven: session.lastSequence, createdAt: NOW, updatedAt,
      agreement: { plan, contributions, finalized },
      ...(role === "buyer" ? {
        inboxPacketIds: [...received, response.packetId],
        outbox: [...sent, { packet, state: "acknowledged", queuedAt: generatedAt, attempts: 1, updatedAt }],
      } : {
        inboxPacketIds: [...received, packet.packetId], agreementProposal: { packet, arrivedAt: generatedAt },
        outbox: [...sent, { packet: response, state: "pending", queuedAt: updatedAt, attempts: 0, updatedAt }],
      }),
    };
    const source = structuredClone({
      record, generatedAt, members: [buyer.claim, seller.claim], agreementHash: plan.agreementHash,
      talk: { revision: 9, endsAt: end - 1_800_000, closedAt: updatedAt + 1 },
      ends: { session: end, delegation: end, command: end, ...(role === "buyer" ? { approval: end } : {}) },
    });
    const value = structuredClone({
      agreement: finalized, agreementHash: plan.agreementHash, rfqSession: session, live: true,
      output: {}, contextDelta: {}, phaseSummary: {},
    });
    return { source, value };
  }
  return { side, session, preparedAt, generatedAt, jobId, transcript, response };
}
