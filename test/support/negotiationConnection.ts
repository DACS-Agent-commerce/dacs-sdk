// An open talk on a connection whose answers the test decides, with one clock per side.
import {
  rfqLifecyclePacketId,
  type DurableRfqLifecycleTransport,
  type InMemoryRfqLifecycleNetwork,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { agreementPacketOf, approvalOf } from "./negotiationApproval.js";
import {
  JOB_ID, NOW,
  agreementSigner, buyer, message, openTalk, proposal, seller,
  type MessageFields, type Party,
} from "./negotiationTalk.js";

export type Fate = "arrives" | "answer lost" | "never arrives" | "refused";

/** `fates` says what becomes of the next packets of a side; a packet without one arrives and is confirmed. */
export async function talk(options: Parameters<typeof openTalk>[0] = {}) {
  const at = { buyer: NOW, seller: NOW };
  const fates: Record<"buyer" | "seller", Fate[]> = { buyer: [], seller: [] };
  const sent: Record<"buyer" | "seller", string[]> = { buyer: [], seller: [] };
  let network: InMemoryRfqLifecycleNetwork<NegotiationSignature>;
  const connection = (role: "buyer" | "seller"): DurableRfqLifecycleTransport<NegotiationSignature> => ({
    async publish(packet) {
      const fate = fates[role].shift() ?? "arrives";
      sent[role].push(packet.kind === "turn" ? packet.message : packet.kind);
      if (fate === "refused") return { disposition: "rejected", reason: "the other side refused it" };
      if (fate === "arrives") return network.transport.publish(packet);
      if (fate === "answer lost") await network.transport.publish(packet);
      return { disposition: "indeterminate", reason: "no answer" };
    },
    reconcile: (packet) => network.transport.reconcile(packet),
  });
  const opened = await openTalk({
    ...options,
    buyer: { transport: connection("buyer"), nowMs: () => at.buyer, ...options.buyer },
    seller: { transport: connection("seller"), nowMs: () => at.seller, ...options.seller },
  });
  network = opened.network;
  const side = {
    ...opened,
    at,
    fates,
    sent,
    /** Moves both clocks to `time`. */
    clock(time: number) { at.buyer = time; at.seller = time; },
    async offered(amount = "8") {
      await opened.buyer.client.sendOffer(JOB_ID, proposal(amount));
      await opened.seller.deliver();
    },
    async countered(amount = "9") {
      await opened.seller.client.sendCounter(JOB_ID, proposal(amount));
      await opened.buyer.deliver();
    },
    /** Offer 8, counter 9, accept 9, saved on both sides. */
    async agreed() {
      await side.offered();
      await side.countered();
      await opened.buyer.client.sendAccept(JOB_ID);
      await opened.seller.deliver();
    },
  };
  return side;
}

/** Each packet goes straight to the other side's client, and its real answer comes back. */
export async function directTalk(options: Parameters<typeof openTalk>[0] = {}) {
  const at = { buyer: NOW, seller: NOW };
  let opened: Awaited<ReturnType<typeof openTalk>>;
  const connection = (to: "buyer" | "seller"): DurableRfqLifecycleTransport<NegotiationSignature> => {
    const hand: DurableRfqLifecycleTransport<NegotiationSignature>["publish"] = async (packet) => {
      const result = await opened[to].client.receive(packet);
      if (!("reason" in result)) return packet.kind === "turn"
        ? { disposition: "acknowledged", verifiedAt: at[to === "seller" ? "buyer" : "seller"] }
        : { disposition: "acknowledged" };
      return { disposition: result.status === "rejected" ? "rejected" : "indeterminate", reason: result.reason };
    };
    return { publish: hand, reconcile: hand };
  };
  opened = await openTalk({
    ...options,
    buyer: { transport: connection("seller"), nowMs: () => at.buyer, ...options.buyer },
    seller: { transport: connection("buyer"), nowMs: () => at.seller, ...options.seller },
  });
  /** Offer 8, counter 9, accept 9, saved on both sides. */
  const agreed = async () => {
    await opened.buyer.client.sendOffer(JOB_ID, proposal("8"));
    await opened.seller.client.sendCounter(JOB_ID, proposal("9"));
    await opened.buyer.client.sendAccept(JOB_ID);
  };
  return { ...opened, at, agreed };
}

export type Side = Awaited<ReturnType<typeof talk>>["buyer"];

export const status = async ({ client }: Side) => {
  const read = await client.getStatus(JOB_ID);
  return read.status === "ok" ? read.record.session.status : read.status;
};

/** The code of a refusal without its common beginning, or the status with its reason. */
export const answer = async (result: Promise<{ status: string; code?: string; reason?: string }>) => {
  const { status: outcome, code, reason } = await result;
  return code?.replace("negotiation.", "") ?? (reason === undefined ? outcome : `${outcome}: ${reason}`);
};

/** Both sides have saved the agreed price of 9, and the seller signs the Agreement unless `options` says otherwise. */
export async function agreedTalk(options: Parameters<typeof talk>[0] = {}) {
  const opened = await talk({ ...options, seller: { mayCosign: () => true, ...options.seller } });
  await opened.agreed();
  return opened;
}

/** The buyer's proposal as its own client would send it. */
export const proposalOf = async (side: Side, generatedAt = NOW, amount?: string) =>
  agreementPacketOf(await side.record(), "buyer", agreementSigner(buyer), generatedAt, amount);

/** The buyer signs and sends its proposal. */
export const start = async (side: Side, generatedAt = NOW) =>
  answer(side.client.startAgreement(JOB_ID, approvalOf(await side.record(), generatedAt)));

/** The packet of a message that the client of the other side would not send. */
export function packetOf(channelId: string, author: Party, type: string, sequence: number, fields: MessageFields) {
  const packet = {
    packetVersion: "1" as const, kind: "turn" as const, jobId: JOB_ID, channelId,
    sender: author.claim, recipient: author === buyer ? seller.claim : buyer.claim,
    message: Buffer.from(message(channelId, author, type, sequence, fields)).toString("base64url"),
  };
  return { ...packet, packetId: rfqLifecyclePacketId(packet) };
}
