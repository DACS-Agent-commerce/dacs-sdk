import { phaseOneWire } from "../../src/wire/revision.js";
// Shared by the negotiation tests: two parties with fixed test keys, one Listing with the range 7 to 11, one opening.
import { vi } from "vitest";

import { sha256Hex } from "../../src/canonical/hash.js";
import { canonicalize } from "../../src/canonical/jcs.js";
import { ed25519Sign, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey } from "../../src/crypto/ed25519.js";
import { ed25519Verify, publicKeyFromRaw } from "../../src/crypto/ed25519Verify.js";
import { contentHash, type IdentityBundle, type Listing, type VerifiedListingInput } from "../../src/index.js";
import {
  createDurableRfqLifecycleClient,
  createInMemoryDurableRfqLifecycleStore,
  createInMemoryRfqLifecycleNetwork,
  type DurableRfqLifecycleClientOptions,
  type DurableRfqLifecycleRecord,
  type DurableRfqLifecycleRole,
  type NegotiationDraft,
  type NegotiationSignature,
  type OpenDurableRfqLifecycleInput,
} from "../../src/negotiate/index.js";

export const NOW = 1_798_243_200_000;
export const JOB_ID = "01KD9Q0V3M0000000000000001";
export const BUYER_NONCE = "1".repeat(64);
export const SELLER_NONCE = "2".repeat(64);
export const NOTHING_HAPPENED = "Nothing was bought or paid.";

// Test keys from fixed seeds. They sign nothing outside the tests.
export function party(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const claim = `did:demos:agent:${Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString("hex")}`;
  const privateKey = privateKeyFromSeed(seed);
  return { claim, sign: (bytes: Uint8Array) => Uint8Array.from(ed25519Sign(bytes, privateKey)) };
}

export type Party = ReturnType<typeof party>;
export const buyer = party(1);
export const seller = party(2);

export function identity(claim: string, presentedAt = NOW - 1_000): IdentityBundle {
  return {
    bundleVersion: "1",
    presentedBy: claim,
    presentedAt,
    claims: [{ ref: claim }],
    presentation: { kind: "per-claim", signatures: [{ ref: claim, signature: "identity-proof" }] },
  };
}

export const vetted = (claim: string, presentedAt?: number) => ({
  identityBundle: identity(claim, presentedAt),
  vetRecordRef: {
    anchor: { kind: "storage-program" as const, locator: `stor:vet-${claim.slice(-8)}` },
    contentHash: "a".repeat(64),
  },
});

export function listing(parameters: Record<string, unknown> = {}): Listing {
  return {
    dacsVersion: "1",
    listingVersion: 3,
    listingId: "example-item",
    requiredCapabilities: ["SR-2", "SR-4"],
    seller: { identity: identity(seller.claim), displayName: "Test seller", publicEndpoint: "https://seller.example/dacs" },
    offering: {
      title: "Example item",
      description: "One negotiated item",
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
      { kind: "negotiate-rfq", parameters: { maxTurns: 4, timeoutSec: 900, ...parameters } },
      { kind: "commit-agreement" },
      { kind: "deliver-attested-payload" },
    ],
    pricing: { kind: "negotiable", bandCenter: { amount: "9", currency: "DEM" }, minPct: 22, maxPct: 22 },
    terms: { deadlineSecAfterCommit: 600 },
    validity: { notBefore: NOW - 10_000, notAfter: NOW + 100_000_000 },
    signature: { algorithm: "ed25519", signer: seller.claim, value: Buffer.alloc(64, 7).toString("base64url") },
  };
}

export function verified(value: Listing = listing()): VerifiedListingInput {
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

export const openInput = (value: Listing = listing()) => ({
  jobId: JOB_ID,
  verifiedListing: verified(value),
  buyer: vetted(buyer.claim),
  seller: vetted(seller.claim),
  buyerNonce: BUYER_NONCE,
  sellerNonce: SELLER_NONCE,
});

/** Signs exactly `fields`. The signed bytes are written out here, not taken from the code under test. */
function signature(author: Party, messageHash: string): NegotiationSignature {
  const bytes = Buffer.from(`dacs-canonical-channel-message:v1:${messageHash}`);
  const value = Buffer.from(author.sign(bytes)).toString("base64url");
  return { signatureVersion: "1", signer: author.claim, algorithm: "ed25519", value };
}

export const channelSigner = (author: Party) =>
  ({ messageHash }: Readonly<NegotiationDraft>): NegotiationSignature => signature(author, messageHash);

export interface MessageFields {
  amount?: string;
  acceptedSequence?: number;
  repliesTo?: number;
  reason?: string;
  /** Any outer field, also one this version doesn't know. */
  [name: string]: unknown;
}

/** The bytes of one signed message. */
export function message(
  channelId: string,
  author: Party,
  type: string,
  sequence: number,
  { amount, acceptedSequence, repliesTo, reason = "unspecified", ...others }: MessageFields = {},
): Uint8Array {
  const fields = {
    canonicalChannelMessageVersion: "1",
    channelId,
    sequence,
    sender: author.claim,
    sentAt: NOW,
    type,
    body: {
      rfqBodyVersion: "1",
      ...(type === "accept" ? { acceptedSequence } : type === "reject" || type === "abort" ? { reason }
        : { price: { amount, currency: "DEM" } }),
    },
    ...(repliesTo === undefined ? {} : { refs: { repliesTo } }),
    ...others,
  };
  return Buffer.from(JSON.stringify({ ...fields, signature: signature(author, sha256Hex(canonicalize(fields))) }));
}

type ClientOptions = DurableRfqLifecycleClientOptions<NegotiationSignature>;

/** Timestamp simulated delivery on the same clock as the clients. */
export function networkAt(nowMs: (sender: string) => number) {
  const network = createInMemoryRfqLifecycleNetwork<NegotiationSignature>();
  const { publish, reconcile } = network.transport;
  const times = new Map<string, number>();
  network.transport.publish = async (packet) => {
    const result = await publish(packet);
    if (packet.kind !== "turn" || !("verifiedAt" in result)) return result;
    if (!times.has(packet.packetId)) {
      // The simulated sender's clock includes its saved draft time after a wall clock change.
      const draft = JSON.parse(Buffer.from(packet.message, "base64url").toString("utf8")) as { sentAt: number };
      times.set(packet.packetId, Math.max(draft.sentAt, nowMs(packet.sender)));
    }
    return { ...result, verifiedAt: times.get(packet.packetId)! };
  };
  network.transport.reconcile = async (packet) => {
    const result = await reconcile(packet);
    return "verifiedAt" in result ? { ...result, verifiedAt: times.get(packet.packetId)! } : result;
  };
  return network;
}


/** A buyer and a seller, each with its own store, on one in-memory network, with the same talk open on both sides. */
export async function openTalk({ hosted = phaseOneWire, parameters = {}, offered = listing(parameters), input = openInput(offered), nowMs = () => NOW, ...changes }: {
  hosted?: boolean;
  parameters?: Record<string, unknown>;
  offered?: Listing;
  input?: OpenDurableRfqLifecycleInput;
  nowMs?: () => number;
  buyer?: Partial<ClientOptions>;
  seller?: Partial<ClientOptions>;
} = {}) {
  const network = networkAt((sender) => (changes[sender === buyer.claim ? "buyer" : "seller"]?.nowMs ?? nowMs)());
  async function side(role: DurableRfqLifecycleRole, self: Party) {
    const signMessage = vi.fn<ClientOptions["signChannelMessage"]>(channelSigner(self));
    const signAgreement = vi.fn(self.sign);
    const options: ClientOptions = {
      role,
      store: createInMemoryDurableRfqLifecycleStore<NegotiationSignature>(),
      transport: network.transport,
      signChannelMessage: signMessage,
      agreementSigner: { ...agreementSigner(self), sign: signAgreement },
      verifyAgreementContribution: ({ party: claim, value, signedBytes }) =>
        ed25519Verify(signedBytes, Buffer.from(value, "base64url"), publicKeyFromRaw(Buffer.from(claim.slice(-64), "hex")))
          ? "valid"
          : "invalid",
      nowMs,
      ...changes[role],
    };
    if (hosted && !("numberFloor" in options)) {
      const first = new Map<string, number>();
      const transport = options.transport;
      options.transport = {
        publish(packet) {
          if (packet.kind === "turn" && !first.has(packet.packetId)) {
            const { sentAt } = JSON.parse(Buffer.from(packet.message, "base64url").toString());
            first.set(packet.packetId, Math.max(sentAt, options.nowMs()));
          }
          return transport.publish(packet);
        },
        reconcile: packet => transport.reconcile(packet),
      };
      options.numberFloor = () => 0;
      options.firstSubmitted = id => first.get(id) ?? null;
      options.firstArrival = () => options.nowMs();
      options.mayConfirmReply = () => options.nowMs() <= Math.max(...first.values()) +
        ((parameters.timeoutSec as number | undefined) ?? 900) * 1000;
    }
    const client = createDurableRfqLifecycleClient(options);
    const opened = await client.open(input);
    if (opened.status !== "ready") throw new Error(opened.status);
    return {
      client,
      options,
      signMessage,
      signAgreement,
      /** Hands over the next packet that waits for this side. */
      async deliver() {
        const packet = network.take(self.claim);
        if (packet === undefined) throw new Error(`nothing waits for the ${role}`);
        return client.receive(packet);
      },
      async record(): Promise<Readonly<DurableRfqLifecycleRecord<NegotiationSignature>>> {
        const loaded = await options.store.load(role, JOB_ID);
        if (loaded.status !== "ok") throw new Error(loaded.status);
        return loaded.record;
      },
    };
  }
  return { network, buyer: await side("buyer", buyer), seller: await side("seller", seller) };
}

export const proposal = (amount: string) => ({
  rfqProposalVersion: "1" as const,
  price: { amount, currency: "DEM" },
});

export const agreementSigner = ({ claim, sign }: Party) => ({ party: claim, algorithm: "ed25519" as const, sign });
