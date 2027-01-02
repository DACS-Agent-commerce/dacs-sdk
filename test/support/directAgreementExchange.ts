import { canonicalize } from "../../src/canonical/index.js";
import type { AgreementView, ConversionChecks, StagedAgreement } from "../../src/negotiate/directAgreementConversion.js";
import type {
  RfqLifecycleAgreementContributionPacket, RfqLifecycleAgreementProposalPacket,
} from "../../src/negotiate/durableRfqLifecycle.js";
import type { Conversion } from "../../src/negotiate/directAgreementPackets.js";
import { createFixedPriceAgreementSigningPlan } from "../../src/negotiate/fixedPriceExchange.js";
import { acceptedTalk, checks, generatedAt } from "./directAgreement.js";
import { sixHours } from "./directAgreementExamples.js";

const { draft, signatures, agreementHash, planHash, buyerHash, sellerHash, proposalId, responseId } = sixHours;
const plan = createFixedPriceAgreementSigningPlan(draft);
const channelId = draft.derivedFromChannel!.subnet;
const [first, last] = signatures;
const buyer = first!.party, seller = last!.party;
const base = { packetVersion: "1" as const, jobId: draft.jobId, channelId };
const proposal: RfqLifecycleAgreementProposalPacket = {
  ...base, sender: buyer, recipient: seller, kind: "agreement-proposal", packetId: proposalId, plan,
  buyerContribution: {
    contributionVersion: "1", planHash, role: "buyer", party: buyer, signature: first!, contributionHash: buyerHash,
  },
};
const response: RfqLifecycleAgreementContributionPacket = {
  ...base, sender: seller, recipient: buyer, kind: "agreement-contribution", packetId: responseId,
  sellerContribution: {
    contributionVersion: "1", planHash, role: "seller", party: seller, signature: last!, contributionHash: sellerHash,
  },
};

export function stage(kind: StagedAgreement["kind"], agreement = { ...draft, signatures: signatures.slice(0,
  kind === "propose" ? 1 : 2) }): StagedAgreement {
  const bytes = new TextEncoder().encode(canonicalize({ directVersion: "1", channelId, kind, agreement }));
  return { kind, bytes, label: "d".repeat(64), observedAt: generatedAt };
}

export function conversionChecks(now = generatedAt): ReturnType<typeof checks> & ConversionChecks {
  return {
    ...checks(now),
    sellerBinding: jobId => jobId === draft.jobId ? { agreementHash, generation: 2 } : null,
    verifyAgreementContribution: () => "valid",
  };
}

export const evidenceOf = (result: Conversion<unknown>) => "evidence" in result ? result.evidence : undefined;

export async function exchangeViews() {
  const waiting: AgreementView = { ...await acceptedTalk({ role: "seller" }), revision: 1, staged: stage("propose") };
  const returning: AgreementView = { ...await acceptedTalk(), revision: 2, staged: stage("complete") };
  const closed: AgreementView = { ...waiting, record: structuredClone(waiting.record), revision: 3,
    generation: 2, closedAt: generatedAt };
  closed.record.agreementProposal = { packet: proposal, arrivedAt: generatedAt };
  closed.record.inboxPacketIds.push(proposalId);
  for (const [view, packet] of [[returning, proposal], [closed, response]] as const) {
    const target = { generatedAt, agreementHash };
    view.lastClock = generatedAt;
    view.agreementApproval = target;
    view.signatureSlots = { agreement: target };
    view.record.updatedAt = generatedAt;
    view.record.agreement = { plan, contributions: [proposal.buyerContribution] };
    view.record.outbox.push({ packet, state: "pending", attempts: 0, queuedAt: generatedAt, updatedAt: generatedAt });
  }
  closed.record.agreement!.contributions.push(response.sellerContribution);
  closed.record.agreement!.finalized = { ...draft, signatures };
  return structuredClone({ waiting, returning, closed, proposal, response });
}
