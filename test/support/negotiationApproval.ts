import { contentHash } from "../../src/canonical/hash.js";
import {
  createFixedPriceAgreementSignatureContribution,
  createFixedPriceAgreementSigningPlan,
  deriveRfqAgreement,
  rfqLifecyclePacketId,
  type AgreementSigner,
  type DurableRfqLifecycleRecord,
} from "../../src/negotiate/index.js";

type SavedTalk = Readonly<DurableRfqLifecycleRecord<unknown>>;

/** The Agreement that the saved talk gives, or the same one at another price. */
export function agreementOf(record: SavedTalk, generatedAt: number, amount?: string) {
  const agreement = deriveRfqAgreement({ ...record.authority, session: record.session, generatedAt });
  if (amount !== undefined) agreement.terms.price.amount = amount;
  return agreement;
}

/** What a buyer's program hands over once a person has approved this Agreement. */
export const approvalOf = (record: SavedTalk, generatedAt: number, amount?: string) => ({
  generatedAt,
  approvedAgreementHash: contentHash(
    agreementOf(record, generatedAt, amount) as unknown as Record<string, unknown>,
  ),
});

/** The packet with which one side sends its signature on the Agreement. */
export async function agreementPacketOf(
  record: SavedTalk,
  role: "buyer" | "seller",
  signer: AgreementSigner,
  generatedAt: number,
  amount?: string,
) {
  // The other side saved the accept by its own clock, no later than the time it writes.
  const saved = Math.min(record.session.awaitingSince, generatedAt);
  const from = role === record.role
    ? record
    : { ...record, session: { ...record.session, startedAt: Math.min(record.session.startedAt, saved), awaitingSince: saved } };
  const plan = createFixedPriceAgreementSigningPlan(agreementOf(from, generatedAt, amount));
  const contribution = await createFixedPriceAgreementSignatureContribution(plan, role, signer);
  const { buyer, seller } = record.session;
  const [sender, recipient] = role === "buyer" ? [buyer, seller] : [seller, buyer];
  const packet = {
    packetVersion: "1" as const,
    jobId: record.jobId,
    channelId: record.channelId,
    sender: sender.primaryClaim,
    recipient: recipient.primaryClaim,
    ...(role === "buyer"
      ? { kind: "agreement-proposal" as const, plan, buyerContribution: contribution }
      : { kind: "agreement-contribution" as const, sellerContribution: contribution }),
  };
  return { ...packet, packetId: rfqLifecyclePacketId(packet) };
}
