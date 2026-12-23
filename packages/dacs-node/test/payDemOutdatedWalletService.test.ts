/**
 * A DEM buyer and the age of its remote wallet service. The buyer takes a hold only from a service that can
 * record how far the signing of a transfer got; without that record nothing could end the hold again.
 */
import { afterEach, describe, expect, it } from "vitest";

import { removeBuyerWallets, v1Wallet, v2Wallet, type WalletService } from "./helpers/buyerWallets.js";
import { closePayDemBuyers, payDemBuyer } from "./helpers/payDemBuyer.js";
import { CONFIRMED_HASH } from "./helpers/walletSpendDemosNode.js";

const UPDATE_REQUIRED = { state: "operator-action", reasonCode: "wallet-spend-authority-update-required" };
const UNAVAILABLE = { state: "pending-retry", reasonCode: "wallet-spend-authority-unavailable" };
const NOTHING = { signed: [], sent: [] };
const SENT_ONCE = { signed: [CONFIRMED_HASH], sent: [CONFIRMED_HASH] };
const VERSIONS = [{ version: "V1", open: v1Wallet }, { version: "V2", open: v2Wallet }];

afterEach(async () => {
  await closePayDemBuyers();
  await removeBuyerWallets();
});

/** The name of the operation a client asks for; empty when it only reads an earlier answer. */
const operationOf = async (request: Request): Promise<string> =>
  request.method === "POST" ? (await request.clone().json() as { operation: string }).operation : "";

/** Notes what the service is asked to do, in order. */
const recording = (asked: string[], service: WalletService): WalletService => async (request) => {
  const operation = await operationOf(request);
  if (operation !== "") asked.push(operation);
  return service(request);
};

/** A service that has no DEM preparation step: it refuses the step's name, as every name it does not know. */
const withoutPreparation = (service: WalletService): WalletService => async (request) =>
  (await operationOf(request)).startsWith("dem-")
    ? Response.json({ reasonCode: "wallet-spend-authority-request-invalid" }, { status: 400 })
    : service(request);

describe.each(VERSIONS)("a DEM purchase over a $version wallet service", ({ open }) => {
  it("is refused before any hold when the service has no preparation step", async () => {
    const asked: string[] = [];
    const wallet = await open((service) => recording(asked, withoutPreparation(service)));
    const subject = await payDemBuyer({ hostAuthority: wallet });
    await subject.start();
    expect(await subject.paymentTrack()).toMatchObject(UPDATE_REQUIRED);
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UPDATE_REQUIRED);
    expect(asked).toEqual(["dem-signing"]);
    expect(subject.record).toEqual(NOTHING);
    expect(subject.storedPayment()).toBeUndefined();
    expect(await wallet.inspect()).toMatchObject({ revision: 0, retainedReservations: 0 });
  });

  it.each<{ when: string; answer: () => Response }>([
    { when: "does not answer", answer: () => { throw new Error("connection refused"); } },
    { when: "answers with an error page", answer: () => new Response("<html>", { status: 502 }) },
    { when: "does not accept the buyer", answer: () => Response.json(
      { reasonCode: "wallet-spend-authority-authentication-invalid" }, { status: 403 }) },
  ])("waits while the service $when, and then pays once", async ({ answer }) => {
    let reachable = false;
    const wallet = await open((service) => async (request) => reachable ? service(request) : answer());
    const subject = await payDemBuyer({ hostAuthority: wallet });
    await subject.start();
    await subject.pass();
    expect(await subject.paymentTrack()).toMatchObject(UNAVAILABLE);
    expect(subject.record).toEqual(NOTHING);
    expect(subject.storedPayment()).toBeUndefined();

    reachable = true;
    await subject.pass();
    expect(subject.record).toEqual(SENT_ONCE);
  });

  it("asks a service that has the step before it takes the hold, which stores nothing", async () => {
    const asked: string[] = [];
    const wallet = await open((service) => recording(asked, service));
    await wallet.requireDemPreparation?.();
    expect(await wallet.inspect()).toMatchObject({ revision: 0, retainedReservations: 0 });

    const subject = await payDemBuyer({ hostAuthority: wallet });
    await subject.start();
    expect(subject.record).toEqual(SENT_ONCE);
    expect(asked.slice(0, 5)).toEqual(["dem-signing", "inspect", "dem-signing", "reserve", "current"]);
  });

  it("goes on over a service without the step when a host's own rail signs", async () => {
    const asked: string[] = [];
    const wallet = await open((service) => recording(asked, withoutPreparation(service)));
    const subject = await payDemBuyer({ hostAuthority: wallet, preparedRail: false });
    await subject.start();
    expect(subject.record).toEqual(SENT_ONCE);
    expect(asked).not.toContain("dem-signing");
  });
});
