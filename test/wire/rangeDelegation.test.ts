import { expect, test } from "vitest";
import { authorizeWireRequest } from "../../src/wire/index.js";
import { NOW, P, world } from "./reservationFixture.js";

test("A retained range Agreement must outlast the delegation on every request", async () => {
  const x = await world();
  const path = P.state;
  const opened = await x.delegated(x.request(path));
  const check = (derivedFromPattern: string, delta: number) => authorizeWireRequest(opened, {
    ...x.context, seller: x.seller.claim, listingPin: x.artifact.listingRef, method: "POST", path,
    now: NOW, rawBody: Buffer.from("{}"), retained: x.retainedFor(path), ready: true, requireDelegation: true,
    artifacts: [{ ...x.artifact, derivedFromPattern, terms: { deadline: NOW + 60_000 - delta } }],
  });
  await expect(check("fixed-price", 0)).resolves.toMatchObject({ readbackOnly: false });
  await expect(check("rfq", -1)).resolves.toMatchObject({ readbackOnly: false });
  for (const delta of [1, 0]) {
    await expect(check("rfq", delta)).rejects.toMatchObject({ code: "peer_delegation_deadline", status: 409 });
  }
});
