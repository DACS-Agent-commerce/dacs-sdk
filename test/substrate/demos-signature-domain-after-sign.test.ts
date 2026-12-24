/** Core checks the signed Ed25519 transaction signature against a second fresh getNetworkInfo reply before saving or sending. */
import { generateKeyPairSync, sign as ed25519NodeSign } from "node:crypto";
import { Demos } from "@kynesyslabs/demosdk/websdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { demosCurrentSignedMessage, demosSignedBy } from "../../src/crypto/demosTransactionSignature.js";
import { DacsError } from "../../src/errors.js";
import {
  createIdempotencyStore,
  createInMemorySettlementLog,
} from "../../src/rails/idempotency.js";
import { payDemSettle, type PayDemPreparedTransfer } from "../../src/rails/payDem.js";
import { AnchorWaitError } from "../../src/substrate/index.js";
import {
  activeNetworkInfo,
  createPaymentHarness,
  createStorageHarness,
  INACTIVE_NETWORK_INFO,
} from "../helpers/demos-signature-domain-double.js";

const AMOUNT_OS = "1000000000";
const WAIT = { timeoutMs: 1_500, pollMs: 5 };
const EXPECTED_CODE = "substrate.signature_domain_required";

type StorageKind = "anchorAndWait" | "anchorWriteOnce";

function runStorageWrite(
  h: Awaited<ReturnType<typeof createStorageHarness>>,
  kind: StorageKind,
  name: string,
) {
  return kind === "anchorAndWait"
    ? h.adapter.anchorAndWait(name, { value: 1 }, { completion: "included", ...WAIT })
    : h.adapter.anchorWriteOnce(name, { value: 1 }, WAIT);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("post-sign Ed25519 signature form verification before saving or sending", () => {
  it("case 1 (payment): refuses stale inactive cache when node is active, 0 saves/confirms/sends, then next payment with fresh answer succeeds", async () => {
    const h = await createPaymentHarness({ networkInfo: () => INACTIVE_NETWORK_INFO });
    try {
      // First payment warms demosdk's 30s getNetworkInfo cache with inactive signatureDomain.
      const first = await h.rail.settle({ recipient: h.node.payee, amount: AMOUNT_OS });
      expect(first.ok).toBe(true);
      expect(h.signSpy).toHaveBeenCalledTimes(1);
      expect(h.saved).toHaveLength(1);
      expect(h.node.confirms).toHaveLength(1);
      expect(h.node.broadcasts).toHaveLength(1);

      // Node activates signatureDomain while demosdk still holds the cached inactive reply.
      h.node.setNetworkInfo(() => activeNetworkInfo(7));
      const error = await h.rail
        .settle({ recipient: h.node.payee, amount: AMOUNT_OS })
        .then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(DacsError);
      expect((error as DacsError).code).toBe(EXPECTED_CODE);
      expect((error as DacsError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
      expect((error as DacsError).message).not.toMatch(/nothing was signed/i);
      expect(h.signSpy).toHaveBeenCalledTimes(2);
      expect(h.saved).toHaveLength(1);
      expect(h.node.confirms).toHaveLength(1);
      expect(h.node.broadcasts).toHaveLength(1);

      // Once demosdk's cache expires, the same wallet signs cleanly with the active domain and settles.
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
      const next = await h.rail.settle({ recipient: h.node.payee, amount: AMOUNT_OS });
      expect(next.ok).toBe(true);
      expect(h.signSpy).toHaveBeenCalledTimes(3);
      expect(h.saved).toHaveLength(2);
      expect(h.node.confirms).toHaveLength(2);
      expect(h.node.broadcasts).toHaveLength(2);
      const stored = h.node.chain.get(next.txHash!)!;
      expect(demosSignedBy(h.rail.address, `demos-tx:v1:7:${stored.hash}`, stored.signature)).toBe(true);
      expect(demosSignedBy(h.rail.address, stored.hash, stored.signature)).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it.each<StorageKind>(["anchorAndWait", "anchorWriteOnce"])(
    "case 1 (%s): refuses stale inactive cache when node is active, 0 saves/confirms/sends, then next write with fresh answer succeeds",
    async (kind) => {
      const h = await createStorageHarness({ networkInfo: () => INACTIVE_NETWORK_INFO });
      try {
        const first = await runStorageWrite(h, kind, `warm-${kind}`);
        expect(first.txRef).toMatch(/^[0-9a-f]{64}$/);
        expect(h.signSpy).toHaveBeenCalledTimes(1);
        const rowsAfterFirst = (await h.rows()).length;
        expect(h.node.confirms).toHaveLength(1);
        expect(h.node.broadcasts).toHaveLength(1);

        h.node.setNetworkInfo(() => activeNetworkInfo(7));
        const error = await runStorageWrite(h, kind, `stale-${kind}`)
          .then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(AnchorWaitError);
        expect((error as AnchorWaitError).code).toBe(EXPECTED_CODE);
        expect((error as AnchorWaitError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
        expect((error as AnchorWaitError).message).not.toMatch(/nothing was signed/i);
        expect(h.signSpy).toHaveBeenCalledTimes(2);
        expect((await h.rows()).length).toBe(rowsAfterFirst);
        expect(h.node.confirms).toHaveLength(1);
        expect(h.node.broadcasts).toHaveLength(1);

        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
        const next = await runStorageWrite(h, kind, `fresh-${kind}`);
        expect(next.txRef).toMatch(/^[0-9a-f]{64}$/);
        expect(h.signSpy).toHaveBeenCalledTimes(3);
        expect(h.node.confirms).toHaveLength(2);
        expect(h.node.broadcasts).toHaveLength(2);
        const stored = h.node.chain.get(next.txRef!)!;
        expect(demosSignedBy(h.adapter.getAddress(), `demos-tx:v1:7:${stored.hash}`, stored.signature)).toBe(true);
        expect(demosSignedBy(h.adapter.getAddress(), stored.hash, stored.signature)).toBe(false);
      } finally {
        h.cleanup();
      }
    },
  );

  it("case 2 (payment): refuses stale active cache when node now reports inactive, then next payment with fresh answer succeeds", async () => {
    const h = await createPaymentHarness({ networkInfo: () => activeNetworkInfo(7) });
    try {
      const first = await h.rail.settle({ recipient: h.node.payee, amount: AMOUNT_OS });
      expect(first.ok).toBe(true);
      expect(h.signSpy).toHaveBeenCalledTimes(1);

      // Node behind the same address now reports signatureDomain inactive.
      h.node.setNetworkInfo(() => INACTIVE_NETWORK_INFO);
      const error = await h.rail
        .settle({ recipient: h.node.payee, amount: AMOUNT_OS })
        .then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(DacsError);
      expect((error as DacsError).code).toBe(EXPECTED_CODE);
      expect((error as DacsError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
      expect(h.signSpy).toHaveBeenCalledTimes(2);
      expect(h.saved).toHaveLength(1);
      expect(h.node.confirms).toHaveLength(1);
      expect(h.node.broadcasts).toHaveLength(1);

      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
      const next = await h.rail.settle({ recipient: h.node.payee, amount: AMOUNT_OS });
      expect(next.ok).toBe(true);
      expect(h.signSpy).toHaveBeenCalledTimes(3);
      expect(h.saved).toHaveLength(2);
      const stored = h.node.chain.get(next.txHash!)!;
      expect(demosSignedBy(h.rail.address, stored.hash, stored.signature)).toBe(true);
      expect(demosSignedBy(h.rail.address, `demos-tx:v1:7:${stored.hash}`, stored.signature)).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it.each<StorageKind>(["anchorAndWait", "anchorWriteOnce"])(
    "case 2 (%s): refuses stale active cache when node now reports inactive, then next write with fresh answer succeeds",
    async (kind) => {
      const h = await createStorageHarness({ networkInfo: () => activeNetworkInfo(7) });
      try {
        const first = await runStorageWrite(h, kind, `warm-active-${kind}`);
        expect(first.txRef).toMatch(/^[0-9a-f]{64}$/);
        const rowsAfterFirst = (await h.rows()).length;

        h.node.setNetworkInfo(() => INACTIVE_NETWORK_INFO);
        const error = await runStorageWrite(h, kind, `stale-active-${kind}`)
          .then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(AnchorWaitError);
        expect((error as AnchorWaitError).code).toBe(EXPECTED_CODE);
        expect((error as AnchorWaitError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
        expect(h.signSpy).toHaveBeenCalledTimes(2);
        expect((await h.rows()).length).toBe(rowsAfterFirst);
        expect(h.node.confirms).toHaveLength(1);
        expect(h.node.broadcasts).toHaveLength(1);

        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
        const next = await runStorageWrite(h, kind, `fresh-inactive-${kind}`);
        expect(next.txRef).toMatch(/^[0-9a-f]{64}$/);
        expect(h.signSpy).toHaveBeenCalledTimes(3);
        const stored = h.node.chain.get(next.txRef!)!;
        expect(demosSignedBy(h.adapter.getAddress(), stored.hash, stored.signature)).toBe(true);
        expect(demosSignedBy(h.adapter.getAddress(), `demos-tx:v1:7:${stored.hash}`, stored.signature)).toBe(false);
      } finally {
        h.cleanup();
      }
    },
  );

  it("case 4 (payment): refuses when signatureDomain activates between the two reads, nothing saved or sent", async () => {
    let infoReads = 0;
    // Read 1 (before-sign) and read 2 (demosdk inside sign) see inactive; read 3 (signed-unsaved) sees active.
    const h = await createPaymentHarness({
      networkInfo: () => {
        infoReads += 1;
        return infoReads <= 2 ? INACTIVE_NETWORK_INFO : activeNetworkInfo(7);
      },
    });
    try {
      const error = await h.rail
        .settle({ recipient: h.node.payee, amount: AMOUNT_OS })
        .then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(DacsError);
      expect((error as DacsError).code).toBe(EXPECTED_CODE);
      expect((error as DacsError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
      expect(h.signSpy).toHaveBeenCalledTimes(1);
      expect(h.saved).toHaveLength(0);
      expect(h.node.confirms).toHaveLength(0);
      expect(h.node.broadcasts).toHaveLength(0);
      expect(infoReads).toBe(3);
    } finally {
      h.cleanup();
    }
  });

  it.each<StorageKind>(["anchorAndWait", "anchorWriteOnce"])(
    "case 4 (%s): refuses when signatureDomain activates between the two reads, nothing saved or sent",
    async (kind) => {
      let infoReads = 0;
      const h = await createStorageHarness({
        networkInfo: () => {
          infoReads += 1;
          return infoReads <= 2 ? INACTIVE_NETWORK_INFO : activeNetworkInfo(7);
        },
      });
      try {
        const error = await runStorageWrite(h, kind, `flip-${kind}`)
          .then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(AnchorWaitError);
        expect((error as AnchorWaitError).code).toBe(EXPECTED_CODE);
        expect((error as AnchorWaitError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
        expect(h.signSpy).toHaveBeenCalledTimes(1);
        expect(await h.rows()).toHaveLength(0);
        expect(h.node.confirms).toHaveLength(0);
        expect(h.node.broadcasts).toHaveLength(0);
        expect(infoReads).toBe(3);
      } finally {
        h.cleanup();
      }
    },
  );

  it.each([
    { label: "inactive", info: INACTIVE_NETWORK_INFO },
    { label: "active", info: activeNetworkInfo(7) },
  ])("case 5 ($label): payment and storage writes succeed normally with one signature, save, confirm and send", async ({ info }) => {
    const payment = await createPaymentHarness({ networkInfo: () => info });
    try {
      const settled = await payment.rail.settle({ recipient: payment.node.payee, amount: AMOUNT_OS });
      expect(settled.ok).toBe(true);
      expect(payment.signSpy).toHaveBeenCalledTimes(1);
      expect(payment.saved).toHaveLength(1);
      expect(payment.node.confirms).toHaveLength(1);
      expect(payment.node.broadcasts).toHaveLength(1);
      const stored = payment.node.chain.get(settled.txHash!)!;
      const expectedMessage = demosCurrentSignedMessage(info, stored.hash)!;
      expect(demosSignedBy(payment.rail.address, expectedMessage, stored.signature)).toBe(true);
    } finally {
      payment.cleanup();
    }

    for (const kind of ["anchorAndWait", "anchorWriteOnce"] as const) {
      const storage = await createStorageHarness({ networkInfo: () => info });
      try {
        const written = await runStorageWrite(storage, kind, `normal-${kind}`);
        expect(written.txRef).toMatch(/^[0-9a-f]{64}$/);
        expect(storage.signSpy).toHaveBeenCalledTimes(1);
        expect(await storage.rows()).toHaveLength(1);
        expect(storage.node.confirms).toHaveLength(1);
        expect(storage.node.broadcasts).toHaveLength(1);
        const stored = storage.node.chain.get(written.txRef!)!;
        const expectedMessage = demosCurrentSignedMessage(info, stored.hash)!;
        expect(demosSignedBy(storage.adapter.getAddress(), expectedMessage, stored.signature)).toBe(true);
      } finally {
        storage.cleanup();
      }
    }
  });

  it("case 6 (payment & storage): refuses a signature by another Ed25519 key over the right message before save or send", async () => {
    const otherKey = generateKeyPairSync("ed25519");
    const info = activeNetworkInfo(7);
    const origSign = Demos.prototype.sign;

    // Payment
    {
      const h = await createPaymentHarness({ networkInfo: () => info });
      try {
        h.signSpy.mockImplementationOnce(async function (this: Demos, ...args: Parameters<Demos["sign"]>) {
          const signed = await origSign.apply(this, args);
          const message = demosCurrentSignedMessage(info, signed.hash)!;
          const otherSig = ed25519NodeSign(null, Buffer.from(message, "utf8"), otherKey.privateKey).toString("hex");
          return { ...signed, signature: { type: "ed25519", data: `0x${otherSig}` } };
        });
        const error = await h.rail
          .settle({ recipient: h.node.payee, amount: AMOUNT_OS })
          .then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(DacsError);
        expect((error as DacsError).code).toBe(EXPECTED_CODE);
        expect((error as DacsError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
        expect(h.signSpy).toHaveBeenCalledTimes(1);
        expect(h.saved).toHaveLength(0);
        expect(h.node.confirms).toHaveLength(0);
        expect(h.node.broadcasts).toHaveLength(0);
      } finally {
        h.cleanup();
      }
    }

    // Storage writes
    for (const kind of ["anchorAndWait", "anchorWriteOnce"] as const) {
      const h = await createStorageHarness({ networkInfo: () => info });
      try {
        h.signSpy.mockImplementationOnce(async function (this: Demos, ...args: Parameters<Demos["sign"]>) {
          const signed = await origSign.apply(this, args);
          const message = demosCurrentSignedMessage(info, signed.hash)!;
          const otherSig = ed25519NodeSign(null, Buffer.from(message, "utf8"), otherKey.privateKey).toString("hex");
          return { ...signed, signature: { type: "ed25519", data: `0x${otherSig}` } };
        });
        const error = await runStorageWrite(h, kind, `other-key-${kind}`)
          .then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(AnchorWaitError);
        expect((error as AnchorWaitError).code).toBe(EXPECTED_CODE);
        expect((error as AnchorWaitError).message).toMatch(/a transaction was signed and nothing was saved or sent/i);
        expect(h.signSpy).toHaveBeenCalledTimes(1);
        expect(await h.rows()).toHaveLength(0);
        expect(h.node.confirms).toHaveLength(0);
        expect(h.node.broadcasts).toHaveLength(0);
      } finally {
        h.cleanup();
      }
    }
  });

  it("case 7: already saved or sent payment is read back with 0 new signatures whatever the signature domain is now", async () => {
    const h = await createPaymentHarness({ networkInfo: () => INACTIVE_NETWORK_INFO });
    try {
      const payerHex = h.rail.address.slice(2).toLowerCase();
      const payeeHex = h.node.payee.slice(2).toLowerCase();
      const payeeClaim = `did:demos:agent:${payeeHex}`;
      const store = createIdempotencyStore(createInMemorySettlementLog());
      const request = {
        phase: "pay-dem" as const,
        rail: "demos-native:DEM",
        phaseIndex: 0,
        jobId: "job-saved-readback",
        asset: "DEM",
        amount: "1",
        payee: payeeClaim,
        expectedPayee: payeeClaim,
      };
      const firstBridge = payDemSettle(h.rail, {}, {
        store,
        readPreparedTransfers: async () => h.saved,
        reconcile: async () => null,
      });
      const paid = await firstBridge(request);
      expect(paid.ok).toBe(true);
      expect(h.signSpy).toHaveBeenCalledTimes(1);
      expect(h.saved).toHaveLength(1);

      const savedEntry: PayDemPreparedTransfer = h.saved[0]!;
      for (const nextInfo of [
        activeNetworkInfo(7),
        { forks: { osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 } }, chainId: 1 },
      ]) {
        h.node.setNetworkInfo(() => nextInfo);
        const recoveryBridge = payDemSettle(h.rail, {}, {
          store: createIdempotencyStore(createInMemorySettlementLog()),
          readPreparedTransfers: async () => [savedEntry],
          reconcile: async () => ({
            ok: true,
            txHash: savedEntry.txHash,
            chainId: "demos",
            payer: payerHex,
            payee: payeeHex,
            amountOs: AMOUNT_OS,
            blockNumber: 43,
            txRefKind: "demos" as const,
            execution: "executed" as const,
            finality: { model: "bft-final" as const },
          }),
        });
        const recovered = await recoveryBridge({
          ...request,
          priorAttempts: [{ txHash: savedEntry.txHash, chainId: "demos", ok: false }],
        });
        expect(recovered.ok).toBe(true);
        expect(recovered.txHash).toBe(savedEntry.txHash);
        expect(h.signSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      h.cleanup();
    }
  });
});
