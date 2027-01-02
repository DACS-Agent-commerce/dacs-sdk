import { expectMonotonicTimeout, WALL_JUMP_TEST_TIMEOUT_MS } from "../support/monotonicWait.js";
import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, test, vi } from "vitest";

import {
  canonicalize,
  contentHash,
  createDurableRfqLifecycleClient,
  createFsDurableRfqLifecycleStore,
  durableRfqLifecycleRecordViolation,
  durableRfqLifecycleTransitionViolation,
  type AttestationRef,
  type DurableRfqLifecycleRecord,
  type DurableRfqLifecycleTransport,
  type IdentityBundle,
  type Listing,
  type RfqLifecyclePacket,
} from "../../src/index.js";
import type { NegotiationSignature } from "../../src/negotiate/index.js";
import { channelSigner, party } from "../support/negotiationTalk.js";

// The build switch: off is an ordinary build, on is a two-sided one.
const build = vi.hoisted(() => ({ twoSided: false }));
vi.mock("../../src/wire/revision.js", () => ({ get phaseOneWire() { return build.twoSided; } }));

const NOW = 1_780_000_000_000;
const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
const buyerAgent = party(61);
const BUYER = buyerAgent.claim;
const SELLER = party(62).claim;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const boundaryTest = process.env.DACS_SLOW_BOUNDARY === "1" ? test : test.skip;
const temporaryRoots: string[] = [];

const lockHook = vi.hoisted((): {
  path: string;
  lockAttempts: number;
  afterStaleUnlink?: () => Promise<void>;
} => ({ path: "", lockAttempts: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      if (lockHook.path !== "" && String(args[1]) === lockHook.path) {
        lockHook.lockAttempts += 1;
      }
      return actual.link(...args);
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      const result = await actual.unlink(...args);
      if (
        lockHook.path !== "" &&
        String(args[0]).startsWith(`${lockHook.path}.`) &&
        String(args[0]).endsWith(".stale")
      ) {
        const callback = lockHook.afterStaleUnlink;
        lockHook.afterStaleUnlink = undefined;
        if (callback !== undefined) await callback();
      }
      return result;
    },
  };
});

afterEach(async () => {
  build.twoSided = false;
  lockHook.path = "";
  lockHook.lockAttempts = 0;
  lockHook.afterStaleUnlink = undefined;
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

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
  vetRecordRef: vetRef("stor:buyer-rfq-filesystem-vet"),
};
const seller = {
  identityBundle: identity(SELLER),
  vetRecordRef: vetRef("stor:seller-rfq-filesystem-vet"),
};

function listing(): Listing {
  return {
    dacsVersion: "1",
    listingVersion: 3,
    listingId: "rfq-filesystem-listing",
    requiredCapabilities: ["SR-2", "SR-4"],
    seller: {
      identity: identity(SELLER),
      displayName: "RFQ filesystem seller",
      publicEndpoint: "https://seller.example/dacs",
    },
    offering: {
      title: "Persistent private quote",
      description: "A process-restart RFQ fixture",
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

function openInput() {
  const value = listing();
  return {
    jobId: JOB_ID,
    verifiedListing: {
      disposition: "verified" as const,
      listing: value,
      pin: {
        listingId: value.listingId,
        version: value.listingVersion,
        contentHash: contentHash(value as unknown as Record<string, unknown>),
      },
    },
    buyer,
    seller,
    buyerNonce: "1".repeat(64),
    sellerNonce: "2".repeat(64),
  };
}

async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "dacs-rfq-fs-"));
  temporaryRoots.push(path);
  return path;
}

function clientOptions(
  store: Awaited<ReturnType<typeof createFsDurableRfqLifecycleStore<NegotiationSignature>>>,
  transport: DurableRfqLifecycleTransport<NegotiationSignature>,
  sign = vi.fn(channelSigner(buyerAgent)),
) {
  return {
    role: "buyer" as const,
    store,
    transport,
    signChannelMessage: sign,
    agreementSigner: {
      party: BUYER,
      algorithm: "ed25519" as const,
      sign: () => new Uint8Array(64),
    },
    verifyAgreementContribution: () => "valid" as const,
    nowMs: () => NOW,
  };
}

function lockPath(dir: string): string {
  const hash = createHash("sha256")
    .update(`buyer\u0000${JOB_ID}`)
    .digest("hex");
  return join(dir, "locks", `${hash}.lock`);
}

function envelopeBytes(record: Readonly<DurableRfqLifecycleRecord<NegotiationSignature>>): number {
  const jobKeyHash = createHash("sha256")
    .update(`buyer\u0000${JOB_ID}`)
    .digest("hex");
  return Buffer.byteLength(
    canonicalize({
      envelopeVersion: 1,
      role: "buyer",
      jobKeyHash,
      record,
      mac: "0".repeat(64),
    }),
    "utf8",
  );
}

function recordAtEnvelopeSize(
  source: Readonly<DurableRfqLifecycleRecord<NegotiationSignature>>,
  bytes: number,
  nextRevision: boolean,
): DurableRfqLifecycleRecord<NegotiationSignature> {
  const record = structuredClone(source) as DurableRfqLifecycleRecord<NegotiationSignature>;
  if (nextRevision) {
    record.revision += 1;
    record.updatedAt += 1;
  }
  record.failure = {
    failureVersion: "1",
    class: "timeout",
    reason: "é",
    recordedAt: record.updatedAt,
  };
  record.failure.reason += "x".repeat(bytes - envelopeBytes(record));
  return record;
}

describe("keyed durable RFQ filesystem store", () => {
  boundaryTest.each([-1, 0, 1])(
    "record size boundary: enforces create at MAX_RECORD_BYTES %d",
    async (delta) => {
      const parent = await root();
      const integrityKey = randomBytes(32);
      const source = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
        dir: join(parent, "source-rfq"),
        role: "buyer",
        integrityKey,
      });
      const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
        async publish() {
          return { disposition: "acknowledged", verifiedAt: NOW };
        },
        async reconcile() {
          return { disposition: "absent" };
        },
      };
      await createDurableRfqLifecycleClient(clientOptions(source, transport)).open(
        openInput(),
      );
      const loaded = await source.load("buyer", JOB_ID);
      if (loaded.status !== "ok") throw new Error("source record did not load");

      const dir = join(parent, `create-${delta + 1}`);
      const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
        dir,
        role: "buyer",
        integrityKey,
      });
      const candidate = recordAtEnvelopeSize(
        loaded.record,
        MAX_RECORD_BYTES + delta,
        false,
      );
      const result = await store.create(candidate);
      expect(durableRfqLifecycleRecordViolation(candidate)).toBeNull();

      if (delta <= 0) {
        expect(result).toMatchObject({ status: "created" });
        const [filename] = await readdir(join(dir, "records"));
        if (filename === undefined) throw new Error("record was not created");
        expect((await readFile(join(dir, "records", filename))).byteLength).toBe(
          MAX_RECORD_BYTES + delta,
        );
        await expect(
          (await createFsDurableRfqLifecycleStore<NegotiationSignature>({
            dir,
            role: "buyer",
            integrityKey,
          })).load("buyer", JOB_ID),
        ).resolves.toMatchObject({ status: "ok", record: candidate });
      } else {
        expect(result).toEqual({
          status: "unavailable",
          reason: "RFQ filesystem create failed",
        });
        await expect(store.load("buyer", JOB_ID)).resolves.toEqual({
          status: "missing",
        });
        await expect(readdir(join(dir, "records"))).resolves.toEqual([]);
      }
    },
    120_000,
  );

  boundaryTest.each([-1, 0, 1])(
    "record size boundary: preserves prior state after CAS at MAX_RECORD_BYTES %d",
    async (delta) => {
      const parent = await root();
      const dir = join(parent, `cas-${delta + 1}`);
      const integrityKey = randomBytes(32);
      const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
        dir,
        role: "buyer",
        integrityKey,
      });
      const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
        async publish() {
          return { disposition: "acknowledged", verifiedAt: NOW };
        },
        async reconcile() {
          return { disposition: "absent" };
        },
      };
      await createDurableRfqLifecycleClient(clientOptions(store, transport)).open(
        openInput(),
      );
      const loaded = await store.load("buyer", JOB_ID);
      if (loaded.status !== "ok") throw new Error("record did not load");
      const [filename] = await readdir(join(dir, "records"));
      if (filename === undefined) throw new Error("record was not created");
      const path = join(dir, "records", filename);
      const priorBytes = await readFile(path);
      const candidate = recordAtEnvelopeSize(
        loaded.record,
        MAX_RECORD_BYTES + delta,
        true,
      );
      const result = await store.compareAndSwap(
        "buyer",
        JOB_ID,
        loaded.record.revision,
        candidate,
      );
      expect(durableRfqLifecycleRecordViolation(candidate)).toBeNull();
      expect(
        durableRfqLifecycleTransitionViolation(loaded.record, candidate),
      ).toBeNull();

      if (delta <= 0) {
        expect(result).toMatchObject({ status: "written" });
        expect((await readFile(path)).byteLength).toBe(MAX_RECORD_BYTES + delta);
        await expect(
          (await createFsDurableRfqLifecycleStore<NegotiationSignature>({
            dir,
            role: "buyer",
            integrityKey,
          })).load("buyer", JOB_ID),
        ).resolves.toMatchObject({ status: "ok", record: candidate });
      } else {
        expect(result).toEqual({
          status: "unavailable",
          reason: "RFQ filesystem CAS failed",
        });
        expect(await readFile(path)).toEqual(priorBytes);
        await expect(store.load("buyer", JOB_ID)).resolves.toEqual(loaded);
      }
    },
    120_000,
  );

  boundaryTest.each([true, false])(
    "record size boundary: saves an oversized transport rejection with the fixed sentence only when two-sided: %s",
    async (twoSided) => {
      build.twoSided = twoSided;
      const parent = await root();
      const dir = join(parent, "oversized-transport-rejection");
      const integrityKey = randomBytes(32);
      const rejectionReason = "x".repeat(twoSided ? MAX_RECORD_BYTES : MAX_RECORD_BYTES / 2);
      const publish = vi.fn(async () => ({
        disposition: "rejected" as const,
        reason: rejectionReason,
      }));
      const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
        publish,
        async reconcile() {
          return { disposition: "absent" };
        },
      };
      const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
        dir,
        role: "buyer",
        integrityKey,
      });
      const client = createDurableRfqLifecycleClient(clientOptions(store, transport));
      await expect(client.open(openInput())).resolves.toMatchObject({ status: "ready" });

      const fixedReason = "The transport reported that delivery was refused. Nothing was bought or paid.";
      const answer = await client.sendOffer(JOB_ID, {
        rfqProposalVersion: "1",
        price: { amount: "9", currency: "DEM" },
      });
      if (twoSided) expect(answer).toMatchObject({ status: "rejected", reason: fixedReason });
      else expect(answer).toEqual({ status: "indeterminate", reason: "RFQ filesystem CAS failed" });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(answer)).not.toContain(rejectionReason);

      const loaded = await store.load("buyer", JOB_ID);
      expect(loaded.status).toBe("ok");
      if (loaded.status !== "ok") return;
      expect(loaded.record.failure).toBeUndefined();
      expect(loaded.record.outbox).toHaveLength(1);
      if (twoSided) {
        expect(loaded.record.outbox[0]).toMatchObject({
          state: "rejected",
          attempts: 1,
          reason: fixedReason,
        });
      } else {
        expect(loaded.record.outbox[0]).toMatchObject({ state: "pending", attempts: 0 });
      }
      expect(JSON.stringify(loaded.record)).not.toContain(rejectionReason);
    },
    60_000,
  );

  test.each(["rejected", "acknowledged"] as const)(
    "reports a %s transport answer as indeterminate when saving it fails and keeps the packet for restart",
    async (disposition) => {
      const parent = await root();
      const dir = join(parent, `cas-failure-after-${disposition}`);
      const recordsDir = join(dir, "records");
      const integrityKey = randomBytes(32);
      const sent: RfqLifecyclePacket<NegotiationSignature>[] = [];
      const publish = vi.fn(
        async (packet: Readonly<RfqLifecyclePacket<NegotiationSignature>>) => {
          sent.push(structuredClone(packet));
          await chmod(recordsDir, 0o500);
          return disposition === "rejected"
            ? { disposition: "rejected" as const, reason: "refused by transport" }
            : { disposition: "acknowledged" as const };
        },
      );
      const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
        publish,
        async reconcile() {
          return { disposition: "absent" };
        },
      };
      const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
        dir,
        role: "buyer",
        integrityKey,
      });
      const client = createDurableRfqLifecycleClient(clientOptions(store, transport));
      await expect(client.open(openInput())).resolves.toMatchObject({ status: "ready" });

      try {
        await expect(
          client.sendOffer(JOB_ID, {
            rfqProposalVersion: "1",
            price: { amount: "9", currency: "DEM" },
          }),
        ).resolves.toEqual({
          status: "indeterminate",
          reason: "RFQ filesystem CAS failed",
        });
        expect(publish).toHaveBeenCalledTimes(1);

        const loaded = await store.load("buyer", JOB_ID);
        expect(loaded.status).toBe("ok");
        if (loaded.status !== "ok") return;
        expect(loaded.record.failure).toBeUndefined();
        expect(loaded.record.outbox).toHaveLength(1);
        expect(loaded.record.outbox[0]).toMatchObject({ state: "pending", attempts: 0 });
        expect(loaded.record.outbox[0]!.packet).toEqual(sent[0]);
      } finally {
        await chmod(recordsDir, 0o700);
      }

      const restartedStore = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
        dir,
        role: "buyer",
        integrityKey,
      });
      const resent: RfqLifecyclePacket<NegotiationSignature>[] = [];
      const restartedClient = createDurableRfqLifecycleClient(
        clientOptions(restartedStore, {
          async publish(packet) {
            resent.push(structuredClone(packet));
            return { disposition: "acknowledged" };
          },
          async reconcile({ packetId }) {
            return disposition === "acknowledged" && sent[0]?.packetId === packetId
              ? { disposition: "acknowledged" }
              : { disposition: "absent" };
          },
        }),
      );
      await expect(restartedClient.resumeOutbox(JOB_ID)).resolves.toMatchObject({
        status: "ready",
      });
      const afterRestart = await restartedStore.load("buyer", JOB_ID);
      expect(afterRestart.status).toBe("ok");
      if (afterRestart.status !== "ok") return;
      expect(afterRestart.record.outbox).toHaveLength(1);
      expect(afterRestart.record.outbox[0]!.packet).toEqual(sent[0]);
      if (disposition === "acknowledged") {
        expect(resent).toHaveLength(0);
      } else {
        expect(resent).toEqual(sent);
      }
    },
    60_000,
  );

  // A refusal counts as rejected only when the transport itself answered; an error or a timeout stays indeterminate.
  test.each([
    ["error", () => { throw new Error("transport unavailable"); }],
    ["timeout", async () => { throw Object.assign(new Error("transport timed out"), { name: "TimeoutError" }); }],
  ] as const)(
    "keeps a transport %s indeterminate instead of rejected",
    async (_kind, failPublish) => {
      const parent = await root();
      const dir = join(parent, `transport-${_kind}-indeterminate`);
      const integrityKey = randomBytes(32);
      const publish = vi.fn(async () => failPublish());
      const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
        dir,
        role: "buyer",
        integrityKey,
      });
      const client = createDurableRfqLifecycleClient(
        clientOptions(store, {
          publish,
          async reconcile() {
            return { disposition: "absent" };
          },
        }),
      );
      await expect(client.open(openInput())).resolves.toMatchObject({ status: "ready" });

      const answer = await client.sendOffer(JOB_ID, {
        rfqProposalVersion: "1",
        price: { amount: "9", currency: "DEM" },
      });
      expect(answer).toMatchObject({ status: "indeterminate" });
      expect(publish).toHaveBeenCalledTimes(1);

      const loaded = await store.load("buyer", JOB_ID);
      expect(loaded.status).toBe("ok");
      if (loaded.status !== "ok") return;
      expect(loaded.record.failure).toBeUndefined();
      expect(loaded.record.outbox).toHaveLength(1);
      expect(loaded.record.outbox[0]).toMatchObject({ state: "indeterminate", attempts: 1 });
    },
    60_000,
  );

  test.each([false, true])("recovers the exact pending packet through a new store and client instance, two-sided %s", async twoSided => {
    build.twoSided = twoSided;
    const receipt = twoSided
      ? { disposition: "acknowledged" as const, verifiedAt: NOW }
      : { disposition: "acknowledged" as const };
    const parent = await root();
    const dir = join(parent, "buyer-rfq");
    const integrityKey = randomBytes(32);
    const accepted = new Map<string, RfqLifecyclePacket<NegotiationSignature>>();
    let loseFirstResponse = true;
    const publish = vi.fn(async (packet: Readonly<RfqLifecyclePacket<NegotiationSignature>>) => {
      if (loseFirstResponse) {
        loseFirstResponse = false;
        return { disposition: "indeterminate" as const, reason: "response lost" };
      }
      accepted.set(packet.packetId, structuredClone(packet));
      return receipt;
    });
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      publish,
      async reconcile(packet) {
        return accepted.has(packet.packetId)
          ? receipt
          : { disposition: "absent" as const };
      },
    };
    const sign = vi.fn(channelSigner(buyerAgent));
    const firstStore = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey,
    });
    const firstClient = createDurableRfqLifecycleClient(
      clientOptions(firstStore, transport, sign),
    );
    await expect(firstClient.open(openInput())).resolves.toMatchObject({ status: "ready" });
    await expect(
      firstClient.sendOffer(JOB_ID, {
        rfqProposalVersion: "1",
        price: { amount: "9", currency: "DEM" },
      }),
    ).resolves.toMatchObject({ status: "indeterminate" });

    const restartedStore = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey,
    });
    const restartedClient = createDurableRfqLifecycleClient(
      clientOptions(restartedStore, transport, sign),
    );
    await expect(restartedClient.resumeOutbox(JOB_ID)).resolves.toMatchObject({
      status: "ready",
    });
    expect(sign).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]![0]).toEqual(publish.mock.calls[0]![0]);
    const loaded = await restartedStore.load("buyer", JOB_ID);
    expect(loaded.status).toBe("ok");
    if (loaded.status !== "ok") return;
    expect(loaded.record.outbox[0]).toMatchObject({ state: "acknowledged" });
  });

  test("authenticates records and rejects wrong keys, tampering, and unsafe file modes", async () => {
    const parent = await root();
    const dir = join(parent, "buyer-rfq");
    const integrityKey = randomBytes(32);
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish() {
        return { disposition: "acknowledged", verifiedAt: NOW };
      },
      async reconcile() {
        return { disposition: "absent" };
      },
    };
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey,
    });
    await createDurableRfqLifecycleClient(clientOptions(store, transport)).open(
      openInput(),
    );
    const [filename] = await readdir(join(dir, "records"));
    if (filename === undefined) throw new Error("record was not created");
    const recordPath = join(dir, "records", filename);

    const wrongKeyStore = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey: randomBytes(32),
    });
    await expect(wrongKeyStore.load("buyer", JOB_ID)).resolves.toMatchObject({
      status: "corrupt",
      reason: "RFQ record authentication failed",
    });

    await chmod(recordPath, 0o644);
    await expect(store.load("buyer", JOB_ID)).resolves.toMatchObject({
      status: "corrupt",
      reason: "RFQ filesystem record has unsafe metadata",
    });
    await chmod(recordPath, 0o600);
    const parsed = JSON.parse(await readFile(recordPath, "utf8")) as {
      record: { updatedAt: number };
    };
    parsed.record.updatedAt += 1;
    await writeFile(recordPath, JSON.stringify(parsed), { mode: 0o600 });
    await expect(store.load("buyer", JOB_ID)).resolves.toMatchObject({
      status: "corrupt",
      reason: "RFQ record authentication failed",
    });
  });

  test("rejects unsafe existing directories rather than silently chmodding them", async () => {
    const parent = await root();
    const dir = join(parent, "unsafe-rfq");
    await mkdir(dir, { mode: 0o755 });
    await chmod(dir, 0o755);
    await expect(
      createFsDurableRfqLifecycleStore({
        dir,
        role: "buyer",
        integrityKey: randomBytes(32),
      }),
    ).rejects.toThrow("rejects unsafe existing directory permissions");
  });

  test("reclaims only a stale lock whose recorded process is dead", async () => {
    const parent = await root();
    const dir = join(parent, "buyer-rfq");
    const integrityKey = randomBytes(32);
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey,
      lockStaleMs: 5,
      lockTimeoutMs: 200,
      lockPollMs: 2,
    });
    const path = lockPath(dir);
    await writeFile(
      path,
      JSON.stringify({ pid: 2_147_483_647, token: "dead-lock-owner" }),
      { mode: 0o600, flag: "wx" },
    );
    const old = new Date(Date.now() - 1_000);
    await utimes(path, old, old);
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish() {
        return { disposition: "acknowledged", verifiedAt: NOW };
      },
      async reconcile() {
        return { disposition: "absent" };
      },
    };

    await expect(
      createDurableRfqLifecycleClient(clientOptions(store, transport)).open(
        openInput(),
      ),
    ).resolves.toMatchObject({ status: "ready" });
    await expect(store.load("buyer", JOB_ID)).resolves.toMatchObject({
      status: "ok",
    });
  });

  test("does not evict a stale-looking lock owned by a live process", async () => {
    const parent = await root();
    const dir = join(parent, "buyer-rfq");
    const integrityKey = randomBytes(32);
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey,
      lockStaleMs: 5,
      lockTimeoutMs: 25,
      lockPollMs: 2,
    });
    const path = lockPath(dir);
    const owner = { pid: process.pid, token: "live-lock-owner" };
    await writeFile(path, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
    const old = new Date(Date.now() - 1_000);
    await utimes(path, old, old);
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish() {
        return { disposition: "acknowledged", verifiedAt: NOW };
      },
      async reconcile() {
        return { disposition: "absent" };
      },
    };

    await expect(
      createDurableRfqLifecycleClient(clientOptions(store, transport)).open(
        openInput(),
      ),
    ).resolves.toEqual({
      status: "indeterminate",
      code: "negotiation.not_saved",
      sentence: "The negotiation couldn't be saved, so the message wasn't accepted.",
      reason: "RFQ filesystem create failed",
    });
    await expect(readFile(path, "utf8")).resolves.toBe(JSON.stringify(owner));
  });

  test("serializes cross-instance CAS and refuses symlink record substitution", async () => {
    const parent = await root();
    const dir = join(parent, "buyer-rfq");
    const integrityKey = randomBytes(32);
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish() {
        return { disposition: "acknowledged", verifiedAt: NOW };
      },
      async reconcile() {
        return { disposition: "absent" };
      },
    };
    const first = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey,
    });
    const client = createDurableRfqLifecycleClient(clientOptions(first, transport));
    await client.open(openInput());
    await client.sendOffer(JOB_ID, {
      rfqProposalVersion: "1",
      price: { amount: "9", currency: "DEM" },
    });
    const second = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey,
    });
    const loaded = await first.load("buyer", JOB_ID);
    if (loaded.status !== "ok") throw new Error("record did not load");
    const next: DurableRfqLifecycleRecord<NegotiationSignature> = {
      ...structuredClone(loaded.record),
      revision: loaded.record.revision + 1,
      updatedAt: loaded.record.updatedAt + 1,
    };
    await expect(
      first.compareAndSwap("buyer", JOB_ID, loaded.record.revision, next),
    ).resolves.toMatchObject({ status: "written" });
    await expect(
      second.compareAndSwap("buyer", JOB_ID, loaded.record.revision, next),
    ).resolves.toMatchObject({ status: "stale" });

    const latest = await first.load("buyer", JOB_ID);
    if (latest.status !== "ok") throw new Error("updated record did not load");
    const rollback: DurableRfqLifecycleRecord<NegotiationSignature> = {
      ...structuredClone(latest.record),
      revision: latest.record.revision + 1,
      updatedAt: latest.record.updatedAt + 1,
      outbox: latest.record.outbox.map((entry, index) =>
        index === 0
          ? { ...entry, state: "pending" as const, attempts: 0 }
          : entry,
      ),
    };
    await expect(
      first.compareAndSwap("buyer", JOB_ID, latest.record.revision, rollback),
    ).resolves.toMatchObject({
      status: "corrupt",
      reason: "an existing outbox entry was replaced or rolled back",
    });

    const [filename] = await readdir(join(dir, "records"));
    if (filename === undefined) throw new Error("record was not created");
    const path = join(dir, "records", filename);
    const target = join(parent, "attacker.json");
    await writeFile(target, "{}", { mode: 0o600 });
    await unlink(path);
    await symlink(target, path);
    await expect(first.load("buyer", JOB_ID)).resolves.toMatchObject({
      status: "corrupt",
      reason: expect.stringContaining("unsafe metadata"),
    });
  });

  test("snapshots CAS candidates before filesystem awaits", async () => {
    const parent = await root();
    const dir = join(parent, "buyer-rfq");
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey: randomBytes(32),
    });
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish() {
        return { disposition: "acknowledged", verifiedAt: NOW };
      },
      async reconcile() {
        return { disposition: "absent" };
      },
    };
    await createDurableRfqLifecycleClient(clientOptions(store, transport)).open(
      openInput(),
    );
    const loaded = await store.load("buyer", JOB_ID);
    if (loaded.status !== "ok") throw new Error("record did not load");
    const next: DurableRfqLifecycleRecord<NegotiationSignature> = {
      ...structuredClone(loaded.record),
      revision: loaded.record.revision + 1,
      updatedAt: loaded.record.updatedAt + 1,
    };
    const expected = structuredClone(next);

    const pending = store.compareAndSwap(
      "buyer",
      JOB_ID,
      loaded.record.revision,
      next,
    );
    next.updatedAt += 100;
    next.bindingHash = "f".repeat(64);

    await expect(pending).resolves.toEqual({ status: "written", record: expected });
    await expect(store.load("buyer", JOB_ID)).resolves.toEqual({
      status: "ok",
      record: expected,
    });
  });

  test("snapshots create candidates before lock and read awaits", async () => {
    const parent = await root();
    const sourceDir = join(parent, "source-rfq");
    const destinationDir = join(parent, "destination-rfq");
    const source = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir: sourceDir,
      role: "buyer",
      integrityKey: randomBytes(32),
    });
    const destination = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir: destinationDir,
      role: "buyer",
      integrityKey: randomBytes(32),
    });
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish() {
        return { disposition: "acknowledged", verifiedAt: NOW };
      },
      async reconcile() {
        return { disposition: "absent" };
      },
    };
    await createDurableRfqLifecycleClient(clientOptions(source, transport)).open(
      openInput(),
    );
    const loaded = await source.load("buyer", JOB_ID);
    if (loaded.status !== "ok") throw new Error("record did not load");
    const candidate = structuredClone(loaded.record) as
      DurableRfqLifecycleRecord<NegotiationSignature>;
    const expected = structuredClone(candidate);

    const pending = destination.create(candidate);
    candidate.jobId = "01J8ME0SXKQ4T9V2RC5HJ6WX7F";
    candidate.role = "seller";
    candidate.bindingHash = "f".repeat(64);

    await expect(pending).resolves.toEqual({ status: "created", record: expected });
    await expect(destination.load("buyer", JOB_ID)).resolves.toEqual({
      status: "ok",
      record: expected,
    });
  });

  test("rejects record files with an unexpected hard-link alias", async () => {
    const parent = await root();
    const dir = join(parent, "buyer-rfq");
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey: randomBytes(32),
    });
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish() {
        return { disposition: "acknowledged", verifiedAt: NOW };
      },
      async reconcile() {
        return { disposition: "absent" };
      },
    };
    await createDurableRfqLifecycleClient(clientOptions(store, transport)).open(
      openInput(),
    );
    const [filename] = await readdir(join(dir, "records"));
    if (filename === undefined) throw new Error("record was not created");
    const recordPath = join(dir, "records", filename);
    const aliasPath = join(parent, "record-alias.json");
    await link(recordPath, aliasPath);

    await expect(store.load("buyer", JOB_ID)).resolves.toMatchObject({
      status: "corrupt",
      reason: expect.stringContaining("hard links"),
    });
    await unlink(aliasPath);
  });
});

for (const jump of [-60_000, 60_000]) {
  test(`RFQ lock wait keeps its budget after a ${jump} ms wall jump`, async () => {
    const dir = join(await root(), "buyer-rfq");
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({ dir, role: "buyer", integrityKey: randomBytes(32), lockTimeoutMs: 10, lockPollMs: 2 });
    await writeFile(lockPath(dir), JSON.stringify({ pid: process.pid, token: "held" }), { mode: 0o600 });
    const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
      async publish() { return { disposition: "acknowledged", verifiedAt: NOW }; },
      async reconcile() { return { disposition: "absent" }; },
    };
    const client = createDurableRfqLifecycleClient(clientOptions(store, transport));
    await expectMonotonicTimeout(() => client.open(openInput()), 10, 2, jump, /RFQ filesystem create failed/);
  }, WALL_JUMP_TEST_TIMEOUT_MS);
}

const LOCK_TIMEOUT_RESULT = {
  status: "indeterminate",
  code: "negotiation.not_saved",
  sentence: "The negotiation couldn't be saved, so the message wasn't accepted.",
  reason: "RFQ filesystem create failed",
} as const;

const ackTransport: DurableRfqLifecycleTransport<NegotiationSignature> = {
  async publish() { return { disposition: "acknowledged" }; },
  async reconcile() { return { disposition: "absent" }; },
};

async function writeStaleLockFile(
  path: string,
  owner: { pid: number; token: string },
): Promise<void> {
  await writeFile(path, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
  const old = new Date(Date.now() - 1_000);
  await utimes(path, old, old);
}

describe("stale lock reclaim at the lock deadline", () => {
  test.each([false, true])("retries once after reclaiming a stale lock past the deadline only when two-sided: %s", async (twoSided) => {
    build.twoSided = twoSided;
    const dir = join(await root(), "buyer-rfq");
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey: randomBytes(32),
      lockStaleMs: 5,
      lockTimeoutMs: 100,
      lockPollMs: 50,
    });
    const path = lockPath(dir);
    await writeStaleLockFile(path, { pid: 2_147_483_647, token: "dead-stale" });
    let now = performance.now();
    const monotonic = vi.spyOn(performance, "now").mockImplementation(() => now);
    const sleepSpy = vi.spyOn(globalThis, "setTimeout");
    lockHook.path = path;
    lockHook.lockAttempts = 0;
    lockHook.afterStaleUnlink = async () => { now += 200; };
    try {
      const opened = await createDurableRfqLifecycleClient(clientOptions(store, ackTransport)).open(openInput());
      if (twoSided) expect(opened).toMatchObject({ status: "ready" });
      else expect(opened).toEqual(LOCK_TIMEOUT_RESULT);
      await expect(store.load("buyer", JOB_ID)).resolves.toMatchObject({ status: twoSided ? "ok" : "missing" });
      expect(lockHook.lockAttempts).toBe(twoSided ? 2 : 1);
      expect(sleepSpy.mock.calls.filter(([, delay]) => delay === 50)).toHaveLength(0);
    } finally {
      sleepSpy.mockRestore();
      monotonic.mockRestore();
    }
  });

  test("times out without a second reclaim or wait when a live owner takes the lock after reclaim past the deadline", async () => {
    build.twoSided = true;
    const dir = join(await root(), "buyer-rfq");
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey: randomBytes(32),
      lockStaleMs: 5,
      lockTimeoutMs: 100,
      lockPollMs: 50,
    });
    const path = lockPath(dir);
    await writeStaleLockFile(path, { pid: 2_147_483_647, token: "dead-stale" });
    const liveOwner = { pid: process.pid, token: "live-after" };
    let now = performance.now();
    const monotonic = vi.spyOn(performance, "now").mockImplementation(() => now);
    const sleepSpy = vi.spyOn(globalThis, "setTimeout");
    const killSpy = vi.spyOn(process, "kill");
    lockHook.path = path;
    lockHook.lockAttempts = 0;
    lockHook.afterStaleUnlink = async () => {
      now += 200;
      await writeStaleLockFile(path, liveOwner);
    };
    try {
      await expect(
        createDurableRfqLifecycleClient(clientOptions(store, ackTransport)).open(openInput()),
      ).resolves.toEqual(LOCK_TIMEOUT_RESULT);
      await expect(readFile(path, "utf8")).resolves.toBe(JSON.stringify(liveOwner));
      expect(lockHook.lockAttempts).toBe(2);
      expect(killSpy.mock.calls.filter(([pid]) => pid === process.pid)).toHaveLength(0);
      expect(sleepSpy.mock.calls.filter(([, delay]) => delay === 50)).toHaveLength(0);
    } finally {
      killSpy.mockRestore();
      sleepSpy.mockRestore();
      monotonic.mockRestore();
    }
  });

  test("times out after one try when a live owner prevents reclaim past the deadline", async () => {
    build.twoSided = true;
    const dir = join(await root(), "buyer-rfq");
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir,
      role: "buyer",
      integrityKey: randomBytes(32),
      lockStaleMs: 5,
      lockTimeoutMs: 100,
      lockPollMs: 50,
    });
    const path = lockPath(dir);
    const liveOwner = { pid: process.pid, token: "live-owner" };
    await writeStaleLockFile(path, liveOwner);
    let now = performance.now();
    const monotonic = vi.spyOn(performance, "now").mockImplementation(() => now);
    const sleepSpy = vi.spyOn(globalThis, "setTimeout");
    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === process.pid && signal === 0) now += 200;
      return realKill(pid, signal);
    });
    lockHook.path = path;
    lockHook.lockAttempts = 0;
    try {
      await expect(
        createDurableRfqLifecycleClient(clientOptions(store, ackTransport)).open(openInput()),
      ).resolves.toEqual(LOCK_TIMEOUT_RESULT);
      await expect(readFile(path, "utf8")).resolves.toBe(JSON.stringify(liveOwner));
      expect(lockHook.lockAttempts).toBe(1);
      expect(sleepSpy.mock.calls.filter(([, delay]) => delay === 50)).toHaveLength(0);
    } finally {
      killSpy.mockRestore();
      sleepSpy.mockRestore();
      monotonic.mockRestore();
    }
  });
});
