import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import { identityBundleHash } from "../../src/identity/bundle.js";
import { type DirectAgreementInputs, planDirectAgreement } from "../../src/negotiate/directAgreement.js";
import {
  durableRfqLifecycleBindingHash, rfqLifecyclePacketId, type DurableRfqLifecycleRole,
} from "../../src/negotiate/durableRfqLifecycle.js";
import { readMessage } from "../../src/negotiate/negotiationMessage.js";
import { deriveRfqAgreement } from "../../src/negotiate/rfqAgreement.js";
import { applyRfqTurn, negotiationMembers, openRfqSession } from "../../src/negotiate/rfqSession.js";
import { classifyPurchase } from "../../src/wire/negotiatedListing.js";
import { parseRelay } from "../../src/wire/talkRelay.js";
import { packetOf } from "./negotiationConnection.js";
import { buyer, JOB_ID, listing, NOW, openInput, seller, verified, vetted, type Party } from "./negotiationTalk.js";

export const generatedAt = NOW + 4_000;
export const digest = (value: unknown) => sha256Hex(canonicalize(value));

function signed<T extends object>(body: T, kind: string, author: Party) {
  const value = Buffer.from(author.sign(Buffer.from(`dacs-x-rfq-${kind}:v1:${digest(body)}`))).toString("base64url");
  return { ...body, signature: { signatureVersion: "1" as const, signer: author.claim, algorithm: "ed25519" as const, value } };
}

export function checks(now = generatedAt): Parameters<typeof planDirectAgreement>[0] {
  return {
    classifyPurchase, parseRelay, nowMs: () => now, talkAllowed: jobId => jobId === JOB_ID,
    strictlyBefore: (end, deadline) => end < deadline,
    deriveRfqAgreementForComparison: input => deriveRfqAgreement({
      ...input, session: { ...input.session, awaitingSince: Math.min(input.session.awaitingSince, input.generatedAt) },
    }),
  };
}

interface Options {
  turns?: (channelId: string) => ReturnType<typeof packetOf>[];
  role?: DurableRfqLifecycleRole;
  seconds?: number;
  schema?: string | null;
  sequence?: number;
  extension?: string;
  rules?: boolean;
  fallback?: boolean;
  required?: boolean;
  acceptedAt?: number;
  parameterized?: DurableRfqLifecycleRole;
  entryFields?: Partial<Omit<DirectAgreementInputs["entry"], "signature">>;
  sellerOpening?: Partial<Omit<DirectAgreementInputs["openings"]["seller"], "signature">>;
  timeoutSec?: number;
  validity?: { notBefore: number; notAfter?: number };
}

export async function acceptedTalk({
  turns,
  role = "buyer", seconds = 21_600, schema = "https://seller.example/schema", sequence = 2,
  extension, rules = false, fallback = false, required = false, acceptedAt = NOW + 3_000,
  parameterized, entryFields, sellerOpening, timeoutSec = 300, validity,
}: Options = {}): Promise<DirectAgreementInputs> {
  const buyerParty = parameterized === "buyer" ? { ...buyer, claim: buyer.claim + "?a=1" } : buyer;
  const sellerParty = parameterized === "seller" ? { ...seller, claim: seller.claim + "?a=1" } : seller;
  const item = listing({ timeoutSec, rfqInitiator: "buyer", fixedPriceFallback: fallback });
  if (validity) item.validity = validity;
  item.seller.identity = vetted(sellerParty.claim).identityBundle;
  item.signature.signer = sellerParty.claim;
  item.seller.publicEndpoint = "https://seller.example";
  item.offering.deliverable = {
    kind: "storage-program", accessModel: "public", ...(schema === null ? {} : { schemaUrl: schema }),
  };
  item.terms = {
    deadlineSecAfterCommit: seconds,
    transcriptDisclosurePolicy: required ? "encrypted-anchored-required" : "none",
  };
  const rail = { railId: "demos-native:DEM", railVersion: 1 };
  item.acceptedRails = [rail];
  item.pipeline.splice(1, 2, { kind: "commit-payee-bound-agreement" },
    { kind: "pay-dem", parameters: { rail: rail.railId } }, { kind: "deliver-storage-program" });
  item.pricing = {
    kind: "negotiable", bandCenter: { currency: "DEM", amount: rules ? "10" : "2.5" },
    minPct: rules ? 30 : 20, maxPct: 10,
  };
  const pin = verified(item).pin;
  item.signature.value = Buffer.from(seller.sign(Buffer.from("dacs-listing:v1:" + pin.contentHash))).toString("base64url");
  const input = { ...openInput(item), buyer: vetted(buyerParty.claim), seller: vetted(sellerParty.claim) };
  const authority = {
    verifiedListing: input.verifiedListing, buyer: input.buyer, seller: input.seller, selectedRail: rail,
    payoutBindings: [{ phaseIndex: 2, railId: rail.railId, payeeAddress: "0x" + sellerParty.claim.slice(-64) }],
  };
  const entry = signed({
    entryVersion: "1" as const, jobId: JOB_ID, listingRef: pin, buyer: buyerParty.claim, seller: sellerParty.claim,
    origin: "wss://relay.example", nodeKey: "a".repeat(64), l2psUid: "dacs-p2-testnet",
    entryKey: "b".repeat(64), expiresAt: NOW + 300_000, ...entryFields,
  }, "entry", sellerParty);
  const parties = (["buyer", "seller"] as const).map(name => ({
    role: name, primaryClaim: input[name].identityBundle.presentedBy,
    bundleHash: identityBundleHash(input[name].identityBundle), vetRecordRef: input[name].vetRecordRef,
  }));
  const contextHash = digest({ contextVersion: "1", entryHash: digest(entry), parties });
  const open = { openVersion: "1" as const, contextHash };
  const first = signed({ ...open, role: "buyer" as const, fresh: "1".repeat(64), lockKey: "2".repeat(64), prior: null }, "open", buyerParty);
  const buyerNonce = digest(first);
  const last = signed({
    ...open, role: "seller" as const, fresh: "3".repeat(64), lockKey: "4".repeat(64), prior: buyerNonce, ...sellerOpening,
  }, "open", sellerParty);
  const sellerNonce = digest(last);
  const started = await openRfqSession({ ...input, buyerNonce, sellerNonce, startedAt: NOW }, () => "pass");
  if (started.decision !== "pass") throw new Error("Opening refused");
  let session = started.state;
  const { channelId } = session;
  const packets = (turns?.(channelId) ?? [
    packetOf(channelId, buyer, "offer", 1, { amount: rules ? "8" : "2.1" }),
    packetOf(channelId, seller, "counter", sequence, { amount: rules ? "9" : "2.3", repliesTo: 1 }),
    packetOf(channelId, buyer, "accept", sequence + 1, { acceptedSequence: sequence, repliesTo: sequence, extension }),
  ]).map(packet => {
    // The record routes each packet by its own saved claims.
    const claimOf = (claim: string) => claim === buyer.claim ? buyerParty.claim : sellerParty.claim;
    const { packetVersion, kind, jobId, message } = packet;
    const routed = { packetVersion, kind, jobId, channelId, message, sender: claimOf(packet.sender), recipient: claimOf(packet.recipient) };
    return { ...routed, packetId: rfqLifecyclePacketId(routed) };
  });
  const transcript = packets.map(({ message }) => {
    const read = readMessage(Buffer.from(message, "base64url"), channelId, negotiationMembers(session), false);
    if (read.decision !== "pass") throw new Error("Turn refused");
    session = applyRfqTurn(session, read.message, read.messageHash, acceptedAt, false);
    return { message, messageHash: read.messageHash, sequence: read.message.sequence };
  });
  const ours = session[role].primaryClaim;
  const end = NOW + Math.min(seconds * 1000, 7_200_000);
  return structuredClone({
    record: {
      storeVersion: 2, rules: "hosted", revision: 6, role, jobId: JOB_ID, channelId, buyerNonce, sellerNonce,
      authority, session, transcript, processedMessages: [], bindingHash: durableRfqLifecycleBindingHash(role, session, authority),
      numberGiven: transcript.filter((_, i) => packets[i]!.sender === ours).at(-1)!.sequence,
      inboxPacketIds: packets.filter(packet => packet.recipient === ours).map(packet => packet.packetId),
      outbox: packets.filter(packet => packet.sender === ours).map(packet => ({
        packet, state: "acknowledged", attempts: 1, queuedAt: NOW, updatedAt: acceptedAt,
      })),
      createdAt: NOW, updatedAt: acceptedAt,
    },
    entry, openings: { buyer: first, seller: last }, binding: { role, jobId: JOB_ID, authority: structuredClone(authority) },
    paused: false, stopped: false, B: end - 1_800_000, lastClock: acceptedAt,
    ...(role === "seller" ? { firstArrival: generatedAt - 1 } : { preparedAt: NOW }),
    ends: { session: end, delegation: end, command: end, ...(role === "buyer" ? { approval: end } : {}) },
    signatureSlots: {},
  } satisfies DirectAgreementInputs);
}
