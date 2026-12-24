/** Core signing requires a readable signature domain on the fresh getNetworkInfo reply. */
import { afterEach, describe, expect, it, vi } from "vitest";

import { DacsError } from "../../src/errors.js";
import { AnchorWaitError } from "../../src/substrate/index.js";
import {
  activeNetworkInfo,
  createPaymentHarness,
  createStorageHarness,
  INACTIVE_NETWORK_INFO,
} from "../helpers/demos-signature-domain-double.js";

const AMOUNT_OS = "1000000000";
const WAIT = { timeoutMs: 1_500, pollMs: 5 };
const EXPECTED_SIGNATURE_DOMAIN_CODE = "substrate.signature_domain_required";

const MALFORMED_SIGNATURE_DOMAIN_CASES = [
  {
    label: "signatureDomain member missing",
    reply: () => ({
      forks: { osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 } },
      chainId: 1,
    }),
  },
  {
    label: "activated not a boolean",
    reply: () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: "false", currentHeight: 198175 },
      },
      chainId: 1,
    }),
  },
  {
    label: "active without a chain id",
    reply: () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: 0, activated: true, currentHeight: 198175 },
      },
    }),
  },
  {
    label: "active with negative chain id",
    reply: () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: 0, activated: true, currentHeight: 198175 },
      },
      chainId: -1,
    }),
  },
  {
    label: "active with text chain id",
    reply: () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: 0, activated: true, currentHeight: 198175 },
      },
      chainId: "1",
    }),
  },
  {
    label: "active with activationHeight missing",
    reply: () => ({
      forks: {
        osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
        signatureDomain: { activationHeight: null, activated: true, currentHeight: 198175 },
      },
      chainId: 1,
    }),
  },
] as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("signature domain readability before signing", () => {
  it.each(MALFORMED_SIGNATURE_DOMAIN_CASES)(
    "payment refuses $label before signing with one getNetworkInfo request and leaves the wallet free",
    async ({ reply }) => {
      const h = await createPaymentHarness({ networkInfo: reply });
      try {
        const error = await h.rail
          .settle({ recipient: h.node.payee, amount: AMOUNT_OS })
          .then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(DacsError);
        expect((error as DacsError).code).toBe(EXPECTED_SIGNATURE_DOMAIN_CODE);
        expect((error as DacsError).message).toMatch(/nothing was signed/i);
        expect(h.signSpy).toHaveBeenCalledTimes(0);
        expect(h.saved).toHaveLength(0);
        expect(h.node.confirms).toHaveLength(0);
        expect(h.node.broadcasts).toHaveLength(0);
        expect(h.node.networkInfoRequests()).toBe(1);

        // Once the node reports a readable domain, the next payment proceeds cleanly.
        h.node.setNetworkInfo(() => INACTIVE_NETWORK_INFO);
        const settled = await h.rail.settle({ recipient: h.node.payee, amount: AMOUNT_OS });
        expect(settled.ok).toBe(true);
        expect(h.signSpy).toHaveBeenCalledTimes(1);
        expect(h.saved).toHaveLength(1);
      } finally {
        h.cleanup();
      }
    },
  );

  it.each([
    {
      label: "error answer",
      reply: () => ({ result: 500, response: { error: "INTERNAL_ERROR" } }),
    },
    {
      label: "timeout",
      reply: () => new Promise<never>(() => undefined),
    },
  ])(
    "payment refuses $label before signing with 0 signatures and leaves the wallet free",
    async ({ reply }) => {
      const h = await createPaymentHarness({ networkInfo: reply, statusRequestTimeoutMs: 30 });
      try {
        const error = await h.rail
          .settle({ recipient: h.node.payee, amount: AMOUNT_OS })
          .then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(DacsError);
        expect((error as DacsError).code).toBe("os_denomination_required");
        expect((error as DacsError).message).toMatch(/nothing was signed/i);
        expect(h.signSpy).toHaveBeenCalledTimes(0);
        expect(h.saved).toHaveLength(0);
        expect(h.node.confirms).toHaveLength(0);
        expect(h.node.broadcasts).toHaveLength(0);
        expect(h.node.networkInfoRequests()).toBe(1);

        h.node.setNetworkInfo(() => activeNetworkInfo(7));
        const settled = await h.rail.settle({ recipient: h.node.payee, amount: AMOUNT_OS });
        expect(settled.ok).toBe(true);
        expect(h.signSpy).toHaveBeenCalledTimes(1);
      } finally {
        h.cleanup();
      }
    },
  );

  for (const kind of ["anchorAndWait", "anchorWriteOnce"] as const) {
    const runWrite = (
      h: Awaited<ReturnType<typeof createStorageHarness>>,
      name: string,
      wait = WAIT,
    ) =>
      kind === "anchorAndWait"
        ? h.adapter.anchorAndWait(name, { value: 1 }, { completion: "included", ...wait })
        : h.adapter.anchorWriteOnce(name, { value: 1 }, wait);

    it.each(MALFORMED_SIGNATURE_DOMAIN_CASES)(
      `${kind} refuses $label before signing with one getNetworkInfo request and leaves the wallet free`,
      async ({ reply }) => {
        const h = await createStorageHarness({ networkInfo: reply });
        try {
          const error = await runWrite(h, `refused-${kind}`)
            .then(() => undefined, (caught: unknown) => caught);
          expect(error).toBeInstanceOf(AnchorWaitError);
          expect((error as AnchorWaitError).code).toBe(EXPECTED_SIGNATURE_DOMAIN_CODE);
          expect((error as AnchorWaitError).message).toMatch(/nothing was signed/i);
          expect(h.signSpy).toHaveBeenCalledTimes(0);
          expect(await h.rows()).toHaveLength(0);
          expect(h.node.confirms).toHaveLength(0);
          expect(h.node.broadcasts).toHaveLength(0);
          expect(h.node.networkInfoRequests()).toBe(1);

          h.node.setNetworkInfo(() => INACTIVE_NETWORK_INFO);
          const written = await runWrite(h, `ok-${kind}`);
          expect(written.txRef).toMatch(/^[0-9a-f]{64}$/);
          expect(h.signSpy).toHaveBeenCalledTimes(1);
        } finally {
          h.cleanup();
        }
      },
    );

    it.each([
      {
        label: "error answer",
        reply: () => ({ result: 500, response: { error: "INTERNAL_ERROR" } }),
        wait: WAIT,
      },
      {
        label: "timeout",
        reply: () => new Promise<never>(() => undefined),
        wait: { timeoutMs: 30, pollMs: 1 },
      },
    ])(
      `${kind} refuses $label before signing with 0 signatures and leaves the wallet free`,
      async ({ reply, wait }) => {
        const h = await createStorageHarness({ networkInfo: reply });
        try {
          const error = await runWrite(h, `err-${kind}`, wait)
            .then(() => undefined, (caught: unknown) => caught);
          expect(error).toBeInstanceOf(AnchorWaitError);
          expect((error as AnchorWaitError).code).toBe("os_denomination_required");
          expect((error as AnchorWaitError).message).toMatch(/nothing was signed/i);
          expect(h.signSpy).toHaveBeenCalledTimes(0);
          expect(await h.rows()).toHaveLength(0);
          expect(h.node.confirms).toHaveLength(0);
          expect(h.node.broadcasts).toHaveLength(0);
          expect(h.node.networkInfoRequests()).toBe(1);

          h.node.setNetworkInfo(() => activeNetworkInfo(7));
          const written = await runWrite(h, `ok-after-${kind}`);
          expect(written.txRef).toMatch(/^[0-9a-f]{64}$/);
          expect(h.signSpy).toHaveBeenCalledTimes(1);
        } finally {
          h.cleanup();
        }
      },
    );
  }
});
