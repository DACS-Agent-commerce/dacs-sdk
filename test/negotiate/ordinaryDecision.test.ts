import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";
import type { DurableRfqLifecycleClientOptions, NegotiationSignature } from "../../src/negotiate/index.js";
import { agreedTalk, answer, start, status } from "../support/negotiationConnection.js";
import { NOW, agreementSigner, listing, seller } from "../support/negotiationTalk.js";

type ClientOptions = DurableRfqLifecycleClientOptions<NegotiationSignature>;

const MINUTE = 60_000;
const WAITS = "seller_deciding";

describe("a seller who decides late", () => {
  /** A Listing with four hours for each turn, valid and with time for the delivery as given. */
  const offered = ({ timeoutSec = 14_400, deliverySec = 7_200, notAfter = NOW + 100_000_000 } = {}) => ({
    ...listing({ timeoutSec }),
    terms: { deadlineSecAfterCommit: deliverySec },
    validity: { notBefore: NOW - 10_000, notAfter },
  });

  /** The buyer has signed at NOW, and its proposal waits for the seller's decision. */
  async function waiting(terms: Parameters<typeof offered>[0] = {}, sellerOptions: Partial<ClientOptions> = {}) {
    const decision = { yes: false };
    const mayCosign = vi.fn(() => decision.yes);
    const opened = await agreedTalk({ hosted: false, offered: offered(terms), seller: { mayCosign, ...sellerOptions } });
    expect(await start(opened.buyer)).toBe("ready");
    return { ...opened, decision, mayCosign };
  }

  const HALF_HOUR = NOW + 30 * MINUTE;
  describe.each<[string, Parameters<typeof offered>[0], string, string]>([
    ["the Listing", { notAfter: HALF_HOUR }, "the Listing has run out", "accepted"],
    ["the time for the delivery", { deliverySec: 1_800 }, "the time for the delivery in the Agreement is over", "accepted"],
    ["the accepted offer", { timeoutSec: 1_800 }, "negotiation refused: negotiation.turn_late", "timed-out"],
  ])("says yes while %s still runs", (_what, terms, reason, endStatus) => {
    test("and no longer", { timeout: 30_000 }, async () => {
      const onTime = await waiting(terms);
      const late = await waiting(terms);
      for (const { seller: theirs, decision } of [onTime, late]) {
        expect(await answer(theirs.deliver())).toBe(WAITS);
        decision.yes = true;
      }
      const again = async ({ seller: theirs }: typeof late) =>
        theirs.client.receive((await theirs.record()).agreementProposal!.packet);
      onTime.clock(HALF_HOUR);
      expect((await again(onTime)).status).toBe("ready");

      late.clock(HALF_HOUR + 1);
      const refusal = { status: "rejected", code: "negotiation.turn_late", reason };
      expect(await again(late)).toMatchObject(refusal);
      expect(await again(late)).toMatchObject(refusal);
      expect(await status(late.seller)).toBe(endStatus);
      expect(late.mayCosign).toHaveBeenCalledTimes(1);
      expect(late.seller.signAgreement).toHaveBeenCalledTimes(0);
      expect(late.sent.seller).not.toContain("agreement-contribution");
    });

    test.each([["decides", 0], ["signs", 1]])("also when it ends while the seller %s", async (doing, signatures) => {
      let meanwhile = () => {};
      const sign = vi.fn((bytes: Uint8Array) => { if (doing === "signs") meanwhile(); return seller.sign(bytes); });
      const opened = await waiting(terms, {
        mayCosign: () => { if (doing === "decides") meanwhile(); return true; },
        agreementSigner: { ...agreementSigner(seller), sign },
      });
      meanwhile = () => opened.clock(HALF_HOUR + 1);
      expect(await opened.seller.deliver()).toMatchObject({ status: "rejected", code: "negotiation.turn_late", reason });
      expect(sign).toHaveBeenCalledTimes(signatures);
      expect((await opened.seller.record()).agreement).toBeUndefined();
      expect(opened.sent.seller).not.toContain("agreement-contribution");
    });
  });
});
