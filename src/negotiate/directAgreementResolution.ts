import type { AgreementSignature, PayeeBoundAgreementDocument } from "../artifacts/types.js";
import { isPayeeBoundAgreementDocument } from "../artifacts/validators.js";
import { canonicalize } from "../canonical/index.js";
import type { AgreementView, ConversionChecks } from "./directAgreementConversion.js";
import { agreementPackets, refuse, verifyDirectExchange } from "./directAgreementPackets.js";
import { isSafeTime } from "./rfq.js";
import { GENERATED_AT_SKEW_MS } from "./rfqAgreement.js";

type Pointer = { operationId: string; jobId: string; agreementHash: string };
export type LocalTalk = Omit<AgreementView, "record" | "purchase" | "signatureSlots"> & {
  storeVersion: 1;
  operationId: string;
  signatureSlots: { agreement?: NonNullable<AgreementView["agreementApproval"]> & { signature?: AgreementSignature } };
  limits?: { topPrice: string };
  settings?: { lowestPrice?: string };
  purchase?: Pointer;
  agreementBinding?: { agreementHash: string; generation: number };
  session?: { agreementHash?: string; agreement?: PayeeBoundAgreementDocument };
  commitment?: { agreementHash: string; pattern: string };
};
export type LocalView = LocalTalk & Pick<AgreementView, "record">;

const same = (left: unknown, right: unknown) => canonicalize(left) === canonicalize(right);

function matchesPurchase(view: LocalView, agreement: PayeeBoundAgreementDocument, agreementHash: string) {
  const { operationId, record: { jobId }, purchase, agreementBinding, generation, session, commitment } = view;
  return (purchase === undefined || same(purchase, { operationId, jobId, agreementHash })) &&
    (agreementBinding === undefined || (isSafeTime(generation) && same(agreementBinding, { agreementHash, generation }))) &&
    (session === undefined || same(session, {}) || same(session, { agreementHash }) ||
      same(session, { agreementHash, agreement })) &&
    (commitment === undefined || (purchase !== undefined && same(commitment, { agreementHash, pattern: "rfq" })));
}

function timely(view: LocalView, queuedAt: number, generatedAt: number) {
  const { B, closedAt, lastClock, record: { role, session, agreementProposal } } = view;
  const { timeoutMs, awaitingSince } = session;
  const buyer = role === "buyer";
  const first = buyer ? queuedAt : agreementProposal?.arrivedAt;
  if (!isSafeTime(first) || !isSafeTime(closedAt)) return false;
  const end = first + timeoutMs + (buyer ? 30_000 : 0);
  const cutoff = B - timeoutMs - 30_000;
  return [B, lastClock, queuedAt, end, awaitingSince + timeoutMs].every(isSafeTime) &&
    first <= awaitingSince + timeoutMs && generatedAt <= cutoff &&
    Math.abs(first - generatedAt) <= GENERATED_AT_SKEW_MS &&
    queuedAt >= generatedAt && (buyer ? queuedAt <= cutoff : queuedAt >= first) &&
    (!buyer || closedAt >= view.record.updatedAt) &&
    closedAt >= Math.max(queuedAt, awaitingSince) && closedAt <= Math.min(end, B, lastClock);
}

/** Check the local exchange after authenticated replay and rederivation of its plan. */
export async function resolveExchange(view: LocalView, agreementHash: string,
  verify: ConversionChecks["verifyAgreementContribution"]) {
  const { record, agreementApproval, signatureSlots } = view;
  const { agreement, role, agreementProposal, inboxPacketIds, outbox, session } = record;
  const final = agreement?.finalized;
  if (!agreement || !final || !agreementApproval || !signatureSlots.agreement?.signature ||
      view.closedAt === undefined) return refuse("missing");
  const { plan, contributions } = agreement;
  const buyer = role === "buyer";
  if (record.failure || session.status !== "accepted" || !isPayeeBoundAgreementDocument(final) ||
      plan.agreementHash !== agreementHash || !matchesPurchase(view, final, agreementHash)) return refuse("agreement");

  const exchange = agreementPackets(plan, final.signatures);
  const { proposal, response, inner } = exchange;
  if (!response || !same(final, inner.agreement) ||
      !same(contributions, [proposal.buyerContribution, response.sellerContribution]) ||
      !same(signatureSlots.agreement.signature, final.signatures[buyer ? 0 : 1]) ||
      !inboxPacketIds.includes(buyer ? response.packetId : proposal.packetId) ||
      (!buyer && (!agreementProposal || !same(agreementProposal.packet, proposal)))) return refuse("agreement");
  const ours = buyer ? proposal : response;
  const entry = outbox.find(item => item.packet.packetId === ours.packetId);
  if (!entry || !same(entry.packet, ours) || !timely(view, entry.queuedAt, final.generatedAt)) return refuse("changed");
  const verified = await verifyDirectExchange(exchange, verify);
  if (!verified.ok) return verified;

  const output = { agreementHash, turnCount: session.turnCount };
  return { ok: true as const, value: {
    agreement: final, agreementHash, rfqSession: session, output,
    contextDelta: { "negotiate-rfq": output },
    phaseSummary: [{ index: 0, kind: "negotiate-rfq", outcome: "ok" }] as const,
  } };
}
