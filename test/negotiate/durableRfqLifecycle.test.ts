import "../wire/private/revision.js";
import {
  generateKeyPairSync,
  sign as ed25519Sign,
  verify as ed25519Verify,
  type KeyObject,
} from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import {
  contentHash,
  createDurableRfqLifecycleClient,
  createFixedPriceAgreementSignatureContribution,
  createFixedPriceAgreementSigningPlan,
  createInMemoryDurableRfqLifecycleStore,
  createInMemoryRfqLifecycleNetwork,
  rfqLifecyclePacketId,
  demosAgentClaimRef,
  rawPublicKey,
  type AttestationRef,
  type DurableRfqLifecycleClient,
  type DurableRfqLifecycleStore,
  type DurableRfqLifecycleTransport,
  type IdentityBundle,
  type Listing,
  type RfqLifecyclePacket,
  type VerifiedListingInput,
} from "../../src/index.js";
import type { NegotiationDraft, NegotiationSignature } from "../../src/negotiate/index.js";
import { networkAt } from "../support/negotiationTalk.js";
import { approvalOf } from "../support/negotiationApproval.js";

const NOW = 1_780_000_000_000;
const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";

const buyerKeys = generateKeyPairSync("ed25519");
const sellerKeys = generateKeyPairSync("ed25519");
const BUYER = demosAgentClaimRef(rawPublicKey(buyerKeys.publicKey));
const SELLER = demosAgentClaimRef(rawPublicKey(sellerKeys.publicKey));
const publicKeys = new Map<string, KeyObject>([
  [BUYER, buyerKeys.publicKey],
  [SELLER, sellerKeys.publicKey],
]);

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
  vetRecordRef: vetRef("stor:buyer-durable-rfq-vet"),
};
const seller = {
  identityBundle: identity(SELLER),
  vetRecordRef: vetRef("stor:seller-durable-rfq-vet"),
};

function listing(): Listing {
  return {
    dacsVersion: "1",
    listingVersion: 3,
    listingId: "durable-rfq-listing",
    requiredCapabilities: ["SR-2", "SR-4"],
    seller: {
      identity: identity(SELLER),
      displayName: "Durable RFQ seller",
      publicEndpoint: "https://seller.example/dacs",
    },
    offering: {
      title: "Durable private quote",
      description: "A restart-safe private RFQ",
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
      bandCenter: { amount: "10", currency: "DEM" },
      minPct: 20,
      maxPct: 20,
    },
    terms: { deadlineSecAfterCommit: 600 },
    validity: { notBefore: NOW - 10_000, notAfter: NOW + 1_000_000 },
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

function channelSigner(signer: string, privateKey: KeyObject) {
  return ({ signedBytes }: Readonly<NegotiationDraft>): NegotiationSignature => ({
    signatureVersion: "1",
    signer,
    algorithm: "ed25519",
    value: ed25519Sign(null, signedBytes, privateKey).toString("base64url"),
  });
}

function agreementSigner(party: string, privateKey: KeyObject) {
  return {
    party,
    algorithm: "ed25519" as const,
    sign: (bytes: Uint8Array) => ed25519Sign(null, bytes, privateKey),
  };
}

function verifyAgreement(input: {
  party: string;
  value: string;
  signedBytes: Uint8Array;
}) {
  const key = publicKeys.get(input.party);
  return key !== undefined &&
    ed25519Verify(
      null,
      input.signedBytes,
      key,
      Buffer.from(input.value, "base64url"),
    )
    ? ("valid" as const)
    : ("invalid" as const);
}

function openInput() {
  return {
    jobId: JOB_ID,
    verifiedListing: verified(),
    buyer,
    seller,
    buyerNonce: "1".repeat(64),
    sellerNonce: "2".repeat(64),
  };
}

function clients(
  transport: DurableRfqLifecycleTransport<NegotiationSignature>,
  nowMs = () => NOW,
) {
  const buyerClient = createDurableRfqLifecycleClient({
    role: "buyer",
    numberFloor: () => 0, firstSubmitted: nowMs, firstArrival: nowMs, mayConfirmReply: () => true,
    store: createInMemoryDurableRfqLifecycleStore<NegotiationSignature>(),
    transport,
    signChannelMessage: channelSigner(BUYER, buyerKeys.privateKey),
    agreementSigner: agreementSigner(BUYER, buyerKeys.privateKey),
    verifyAgreementContribution: verifyAgreement,
    nowMs,
  });
  const sellerClient = createDurableRfqLifecycleClient({
    role: "seller",
    numberFloor: () => 0, firstSubmitted: nowMs, firstArrival: nowMs, mayConfirmReply: () => true,
    store: createInMemoryDurableRfqLifecycleStore<NegotiationSignature>(),
    transport,
    signChannelMessage: channelSigner(SELLER, sellerKeys.privateKey),
    agreementSigner: agreementSigner(SELLER, sellerKeys.privateKey),
    verifyAgreementContribution: verifyAgreement,
    mayCosign: () => true,
    nowMs,
  });
  return { buyerClient, sellerClient };
}

async function deliver(
  network: ReturnType<typeof createInMemoryRfqLifecycleNetwork<NegotiationSignature>>,
  recipient: string,
  client: DurableRfqLifecycleClient<NegotiationSignature>,
) {
  const packet = network.take(recipient);
  if (packet === undefined) throw new Error(`no packet for ${recipient}`);
  const result = await client.receive(packet);
  expect(result.status).toBe("ready");
  return { packet, result };
}

async function approval(client: DurableRfqLifecycleClient<NegotiationSignature>) {
  const loaded = await client.getStatus(JOB_ID);
  if (loaded.status !== "ok") throw new Error(loaded.status);
  return approvalOf(loaded.record, NOW);
}

describe("durable two-agent RFQ lifecycle", () => {
  test("fails closed as indeterminate when its durable store is unavailable", async () => {
    const unavailableStore: DurableRfqLifecycleStore<NegotiationSignature> = {
      load() {
        throw new Error("database offline");
      },
      create() {
        throw new Error("database offline");
      },
      compareAndSwap() {
        throw new Error("database offline");
      },
    };
    const network = networkAt(() => NOW);
    const client = createDurableRfqLifecycleClient({
      role: "buyer",
      store: unavailableStore,
      transport: network.transport,
      signChannelMessage: channelSigner(BUYER, buyerKeys.privateKey),
      agreementSigner: agreementSigner(BUYER, buyerKeys.privateKey),
      verifyAgreementContribution: verifyAgreement,
      nowMs: () => NOW,
    });

    await expect(client.open(openInput())).resolves.toEqual({
      status: "indeterminate",
      code: "negotiation.not_saved",
      sentence: "The negotiation couldn't be saved, so the message wasn't accepted.",
      reason: "RFQ lifecycle store create failed",
    });
    await expect(
      client.sendOffer(JOB_ID, {
        rfqProposalVersion: "1",
        price: { amount: "9", currency: "DEM" },
      }),
    ).resolves.toEqual({
      status: "indeterminate",
      reason: "RFQ lifecycle store load failed",
    });
    await expect(client.getStatus(JOB_ID)).resolves.toEqual({
      status: "unavailable",
      reason: "RFQ lifecycle store load failed",
    });
    expect(network.pending(SELLER)).toBe(0);
  });

  test("negotiates, replays safely, and produces the same dual-signed agreement", async () => {
    const network = networkAt(() => NOW);
    const { buyerClient, sellerClient } = clients(network.transport);
    const buyerOpened = await buyerClient.open(openInput());
    const sellerOpened = await sellerClient.open(openInput());
    expect(buyerOpened, JSON.stringify(buyerOpened)).toMatchObject({ status: "ready" });
    expect(sellerOpened, JSON.stringify(sellerOpened)).toMatchObject({ status: "ready" });

    await expect(
      buyerClient.sendOffer(
        JOB_ID,
        {
          rfqProposalVersion: "1",
          price: { amount: "9", currency: "DEM" },
        },
      ),
    ).resolves.toMatchObject({ status: "ready" });
    const first = await deliver(network, SELLER, sellerClient);
    await expect(sellerClient.receive(first.packet)).resolves.toMatchObject({
      status: "duplicate",
    });

    const countered = await sellerClient.respond(JOB_ID, () => ({
        action: "counter",
        proposal: {
          rfqProposalVersion: "1",
          price: { amount: "9.5", currency: "DEM" },
        },
      }));
    expect(countered, JSON.stringify(countered)).toMatchObject({ status: "ready" });
    await deliver(network, BUYER, buyerClient);

    await expect(buyerClient.sendAccept(JOB_ID)).resolves.toMatchObject({
      status: "ready",
    });
    await deliver(network, SELLER, sellerClient);

    await expect(
      buyerClient.startAgreement(JOB_ID, await approval(buyerClient)),
    ).resolves.toMatchObject({ status: "ready" });
    await deliver(network, SELLER, sellerClient);
    expect(network.pending(BUYER)).toBe(0);
    const heldSeller = await sellerClient.getStatus(JOB_ID);
    expect(heldSeller.status).toBe("ok");
    if (heldSeller.status !== "ok") return;
    const response = heldSeller.record.outbox.find(
      ({ packet }) => packet.kind === "agreement-contribution",
    );
    expect(response).toMatchObject({ state: "pending", attempts: 0 });
    await expect(buyerClient.receive(response!.packet)).resolves.toMatchObject({
      status: "ready",
    });

    const buyerStatus = await buyerClient.getStatus(JOB_ID);
    const sellerStatus = await sellerClient.getStatus(JOB_ID);
    expect(buyerStatus.status).toBe("ok");
    expect(sellerStatus.status).toBe("ok");
    if (buyerStatus.status !== "ok" || sellerStatus.status !== "ok") return;
    expect(buyerStatus.record.session.status).toBe("accepted");
    expect(sellerStatus.record.session.status).toBe("accepted");
    expect(buyerStatus.record.transcript).toHaveLength(3);
    expect(sellerStatus.record.transcript).toEqual(buyerStatus.record.transcript);
    expect(buyerStatus.record.agreement?.finalized).toBeDefined();
    expect(sellerStatus.record.agreement?.finalized).toEqual(
      buyerStatus.record.agreement?.finalized,
    );
    expect(buyerStatus.record.agreement?.finalized?.signatures).toHaveLength(2);
    expect(network.pending(BUYER)).toBe(0);
    expect(network.pending(SELLER)).toBe(0);
  });

  test("policy hooks cannot bypass the Listing price band", async () => {
    const network = networkAt(() => NOW);
    const { buyerClient, sellerClient } = clients(network.transport);
    await buyerClient.open(openInput());
    await sellerClient.open(openInput());
    await buyerClient.sendOffer(
      JOB_ID,
      {
        rfqProposalVersion: "1",
        price: { amount: "9", currency: "DEM" },
      },
    );
    await deliver(network, SELLER, sellerClient);
    await expect(
      sellerClient.respond(JOB_ID, () => ({
        action: "counter",
        proposal: {
          rfqProposalVersion: "1",
          price: { amount: "100", currency: "DEM" },
        },
      })),
    ).resolves.toMatchObject({ status: "rejected" });
    expect(network.pending(BUYER)).toBe(0);
    const status = await sellerClient.getStatus(JOB_ID);
    expect(status.status === "ok" && status.record.session.turnCount).toBe(1);
  });

  test("reconciles an ambiguous publish before redriving the exact packet", async () => {
    const accepted = new Map<string, RfqLifecyclePacket<NegotiationSignature>>();
    let first = true;
    const publish = vi.fn(async (packet: Readonly<RfqLifecyclePacket<NegotiationSignature>>) => {
      if (first) {
        first = false;
        return { disposition: "indeterminate" as const, reason: "lost response" };
      }
      accepted.set(packet.packetId, structuredClone(packet));
      return { disposition: "acknowledged" as const, verifiedAt: NOW };
    });
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      publish,
      async reconcile(packet) {
        return accepted.has(packet.packetId)
          ? { disposition: "acknowledged" as const, verifiedAt: NOW }
          : { disposition: "absent" as const };
      },
    };
    const sign = vi.fn(channelSigner(BUYER, buyerKeys.privateKey));
    const store = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const clientOptions = {
      role: "buyer",
      store,
      transport,
      signChannelMessage: sign,
      agreementSigner: agreementSigner(BUYER, buyerKeys.privateKey),
      verifyAgreementContribution: verifyAgreement,
      nowMs: () => NOW,
    } as const;
    const client = createDurableRfqLifecycleClient(clientOptions);
    await client.open(openInput());
    await expect(
      client.sendOffer(
        JOB_ID,
        {
          rfqProposalVersion: "1",
          price: { amount: "9", currency: "DEM" },
        },
      ),
    ).resolves.toMatchObject({ status: "indeterminate" });
    const restarted = createDurableRfqLifecycleClient(clientOptions);
    await expect(restarted.resumeOutbox(JOB_ID)).resolves.toMatchObject({ status: "ready" });
    expect(sign).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]![0]).toEqual(publish.mock.calls[0]![0]);
    expect(accepted.size).toBe(1);
  });

  test.each([
    ["acknowledged", undefined, "ready"],
    ["rejected", "member transport refused packet", "rejected"],
  ] as const)(
    "preserves a concurrently terminal %s outbox entry over a late publish response",
    async (reconciledDisposition, reconciledReason, expectedStatus) => {
      let releasePublish!: () => void;
      const publishGate = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });
      let publishStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        publishStarted = resolve;
      });
      const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
        async publish() {
          publishStarted();
          await publishGate;
          return { disposition: "indeterminate", reason: "late lost response" };
        },
        async reconcile() {
          return reconciledDisposition === "acknowledged"
            ? { disposition: "acknowledged", verifiedAt: NOW }
            : { disposition: "rejected", reason: reconciledReason! };
        },
      };
      const store = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
      const client = createDurableRfqLifecycleClient({
        role: "buyer",
        store,
        transport,
        signChannelMessage: channelSigner(BUYER, buyerKeys.privateKey),
        agreementSigner: agreementSigner(BUYER, buyerKeys.privateKey),
        verifyAgreementContribution: verifyAgreement,
        nowMs: () => NOW,
      });

      const sending = client.open(openInput()).then(() => client.sendOffer(
        JOB_ID,
        {
          rfqProposalVersion: "1",
          price: { amount: "9", currency: "DEM" },
        },
      ));
      await started;
      await expect(client.resumeOutbox(JOB_ID)).resolves.toMatchObject({
        status: expectedStatus,
      });
      releasePublish();
      await expect(sending).resolves.toMatchObject({ status: expectedStatus });
      const loaded = await store.load("buyer", JOB_ID);
      if (loaded.status !== "ok") throw new Error("record did not load");
      expect(loaded.record.outbox[0]).toMatchObject({
        state: reconciledDisposition,
        ...(reconciledReason === undefined ? {} : { reason: "The transport reported that delivery was refused. Nothing was bought or paid." }),
      });
      expect(loaded.record.failure).toBeUndefined();
      expect(loaded.record.session.turnCount).toBe(reconciledDisposition === "rejected" ? 0 : 1);
    },
  );

  test.each(["jobId", "channelId"] as const)(
    "rejects an outbox packet with a foreign %s before reconciliation",
    async (field) => {
      const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
      let tamper = false;
      const store = {
        async load(role: "buyer" | "seller", jobId: string) {
          const loaded = await base.load(role, jobId);
          if (!tamper || loaded.status !== "ok") return loaded;
          const record = structuredClone(loaded.record);
          const packet = record.outbox[0]?.packet;
          if (!packet) throw new Error("outbox packet missing");
          if (field === "jobId") {
            packet.jobId = "01J8ME0SXKQ4T9V2RC5HJ6WX7F";
          } else {
            packet.channelId = "foreign-private-channel";
          }
          const { packetId: _packetId, ...unsigned } = packet;
          packet.packetId = rfqLifecyclePacketId(unsigned);
          return { status: "ok" as const, record };
        },
        create: base.create.bind(base),
        compareAndSwap: base.compareAndSwap.bind(base),
      };
      const reconcile = vi.fn(async () => ({ disposition: "absent" as const }));
      const client = createDurableRfqLifecycleClient({
        role: "buyer",
        store,
        transport: {
          async publish() {
            return { disposition: "indeterminate", reason: "lost response" };
          },
          reconcile,
        },
        signChannelMessage: channelSigner(BUYER, buyerKeys.privateKey),
        agreementSigner: agreementSigner(BUYER, buyerKeys.privateKey),
        verifyAgreementContribution: verifyAgreement,
        nowMs: () => NOW,
      });
      await client.open(openInput());
      await client.sendOffer(JOB_ID, {
        rfqProposalVersion: "1",
        price: { amount: "9", currency: "DEM" },
      });
      tamper = true;

      await expect(client.resumeOutbox(JOB_ID)).resolves.toMatchObject({
        status: "rejected",
        reason: expect.stringContaining("outbox routing"),
      });
      expect(reconcile).not.toHaveBeenCalled();
    },
  );

  test("uses its trusted clock to persist timeout without signing or publishing a late turn", async () => {
    let now = NOW;
    const network = networkAt(() => NOW);
    const { buyerClient, sellerClient } = clients(
      network.transport,
      () => now,
    );
    await buyerClient.open(openInput());
    await sellerClient.open(openInput());
    await buyerClient.sendOffer(JOB_ID, {
      rfqProposalVersion: "1",
      price: { amount: "9", currency: "DEM" },
    });
    await deliver(network, SELLER, sellerClient);
    now = NOW + 900_001;
    await expect(
      sellerClient.respond(JOB_ID, () => ({
        action: "counter",
        proposal: {
          rfqProposalVersion: "1",
          price: { amount: "9.5", currency: "DEM" },
        },
      })),
    ).resolves.toMatchObject({ status: "rejected" });
    expect(network.pending(BUYER)).toBe(0);
    const status = await sellerClient.getStatus(JOB_ID);
    expect(status.status).toBe("ok");
    if (status.status !== "ok") return;
    expect(status.record.session.status).toBe("timed-out");
    expect(status.record.session.turnCount).toBe(1);
    expect(status.record.transcript).toHaveLength(1);
    expect(status.record.failure).toMatchObject({ class: "timeout" });
  });

  test("clears a message that the transport refuses and lets the talk go on", async () => {
    const sign = vi.fn(channelSigner(BUYER, buyerKeys.privateKey));
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish() {
        return { disposition: "rejected", reason: "member transport refused packet" };
      },
      async reconcile() {
        return { disposition: "rejected", reason: "member transport refused packet" };
      },
    };
    const client = createDurableRfqLifecycleClient({
      role: "buyer",
      store: createInMemoryDurableRfqLifecycleStore<NegotiationSignature>(),
      transport,
      signChannelMessage: sign,
      agreementSigner: agreementSigner(BUYER, buyerKeys.privateKey),
      verifyAgreementContribution: verifyAgreement,
      nowMs: () => NOW,
    });
    await client.open(openInput());
    await expect(
      client.sendOffer(JOB_ID, {
        rfqProposalVersion: "1",
        price: { amount: "9", currency: "DEM" },
      }),
    ).resolves.toMatchObject({ status: "rejected" });
    await expect(client.resumeOutbox(JOB_ID)).resolves.toMatchObject({
      status: "ready",
    });
    await expect(client.sendAbort(JOB_ID, "unspecified")).resolves.toMatchObject({
      status: "rejected",
    });
    expect(sign).toHaveBeenCalledTimes(2);
    const status = await client.getStatus(JOB_ID);
    expect(status.status).toBe("ok");
    if (status.status !== "ok") return;
    expect(status.record.failure).toBeUndefined();
    expect(status.record.session).toMatchObject({ status: "open", turnCount: 0 });
    expect(status.record.outbox).toMatchObject([{ state: "rejected" }, { state: "rejected" }]);
  });

  test("rejects a cryptographically valid agreement plan that changes accepted terms", async () => {
    const network = networkAt(() => NOW);
    const { buyerClient, sellerClient } = clients(network.transport);
    await buyerClient.open(openInput());
    await sellerClient.open(openInput());
    await buyerClient.sendOffer(JOB_ID, {
      rfqProposalVersion: "1",
      price: { amount: "9", currency: "DEM" },
    });
    await deliver(network, SELLER, sellerClient);
    await sellerClient.sendAccept(JOB_ID);
    await deliver(network, BUYER, buyerClient);
    await buyerClient.startAgreement(JOB_ID, await approval(buyerClient));
    const original = network.take(SELLER);
    if (original?.kind !== "agreement-proposal") {
      throw new Error("expected agreement proposal");
    }
    const substitutedDraft = structuredClone(original.plan.draft);
    substitutedDraft.terms.price.amount = "9.5";
    const plan = createFixedPriceAgreementSigningPlan(substitutedDraft);
    const buyerContribution = await createFixedPriceAgreementSignatureContribution(
      plan,
      "buyer",
      agreementSigner(BUYER, buyerKeys.privateKey),
    );
    const withoutId = {
      packetVersion: "1" as const,
      jobId: original.jobId,
      channelId: original.channelId,
      sender: original.sender,
      recipient: original.recipient,
      kind: "agreement-proposal" as const,
      plan,
      buyerContribution,
    };
    const substituted = {
      ...withoutId,
      packetId: rfqLifecyclePacketId(withoutId),
    };
    await expect(sellerClient.receive(substituted)).resolves.toMatchObject({
      status: "rejected",
    });
    const status = await sellerClient.getStatus(JOB_ID);
    expect(status.status === "ok" && status.record.agreement).toBeUndefined();
  });

  test("owns a proposal before the first asynchronous store read", async () => {
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    let pauseLoads = false;
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const store = {
      async load(role: "buyer" | "seller", jobId: string) {
        if (pauseLoads) await loadGate;
        return base.load(role, jobId);
      },
      create: base.create.bind(base),
      compareAndSwap: base.compareAndSwap.bind(base),
    };
    const network = networkAt(() => NOW);
    const client = createDurableRfqLifecycleClient({
      role: "buyer",
      store,
      transport: network.transport,
      signChannelMessage: channelSigner(BUYER, buyerKeys.privateKey),
      agreementSigner: agreementSigner(BUYER, buyerKeys.privateKey),
      verifyAgreementContribution: verifyAgreement,
      nowMs: () => NOW,
    });
    await client.open(openInput());
    pauseLoads = true;
    const proposal = {
      rfqProposalVersion: "1" as const,
      price: { amount: "9", currency: "DEM" },
    };
    const pending = client.sendOffer(JOB_ID, proposal);
    proposal.price.amount = "50";
    releaseLoad();
    await expect(pending).resolves.toMatchObject({ status: "ready" });
    const status = await client.getStatus(JOB_ID);
    expect(
      status.status === "ok" &&
        status.record.session.standingProposal?.price.amount,
    ).toBe("9");
  });

  test("captures receiver-bound dependencies once at client construction", async () => {
    const baseStore = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const store = {
      backing: baseStore,
      load(role: "buyer" | "seller", jobId: string) {
        return this.backing.load(role, jobId);
      },
      create(record: Parameters<typeof baseStore.create>[0]) {
        return this.backing.create(record);
      },
      compareAndSwap(
        role: "buyer" | "seller",
        jobId: string,
        revision: number,
        record: Parameters<typeof baseStore.compareAndSwap>[3],
      ) {
        return this.backing.compareAndSwap(role, jobId, revision, record);
      },
    };
    const network = networkAt(() => NOW);
    const options = {
      role: "buyer" as const,
      store,
      transport: network.transport,
      signChannelMessage: channelSigner(BUYER, buyerKeys.privateKey),
      agreementSigner: agreementSigner(BUYER, buyerKeys.privateKey),
      verifyAgreementContribution: verifyAgreement,
      nowMs: () => NOW,
    };
    const client = createDurableRfqLifecycleClient(options);
    store.load = () => {
      throw new Error("swapped load");
    };
    options.signChannelMessage = () => {
      throw new Error("swapped signer");
    };
    options.nowMs = () => Number.NaN;
    network.transport.publish = async () => ({
      disposition: "rejected",
      reason: "swapped transport",
    });
    await expect(client.open(openInput())).resolves.toMatchObject({
      status: "ready",
    });
    await expect(
      client.sendOffer(JOB_ID, {
        rfqProposalVersion: "1",
        price: { amount: "9", currency: "DEM" },
      }),
    ).resolves.toMatchObject({ status: "ready" });
    expect(network.pending(SELLER)).toBe(1);
  });

  test("rejects malformed store success and distinct reopen authority", async () => {
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    let malformedLoad = false;
    const store = {
      load(role: "buyer" | "seller", jobId: string) {
        return malformedLoad
          ? ({ status: "ok", record: {} } as never)
          : base.load(role, jobId);
      },
      create: base.create.bind(base),
      compareAndSwap: base.compareAndSwap.bind(base),
    };
    const network = networkAt(() => NOW);
    const client = createDurableRfqLifecycleClient({
      role: "buyer",
      store,
      transport: network.transport,
      signChannelMessage: channelSigner(BUYER, buyerKeys.privateKey),
      agreementSigner: agreementSigner(BUYER, buyerKeys.privateKey),
      verifyAgreementContribution: verifyAgreement,
      nowMs: () => NOW,
    });
    await expect(client.open(openInput())).resolves.toMatchObject({
      status: "ready",
    });
    await expect(
      client.open({
        ...openInput(),
        selectedRail: {
          railId: "future-authority",
          railVersion: 1,
        },
      }),
    ).resolves.toMatchObject({ status: "conflict" });
    malformedLoad = true;
    await expect(client.getStatus(JOB_ID)).resolves.toMatchObject({
      status: "corrupt",
    });
  });
});
