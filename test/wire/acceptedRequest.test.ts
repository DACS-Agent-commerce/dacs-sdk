// The seller's own continuation of a request it accepted before (resumeAcceptedRequest): the journal alone shows that it was accepted, reading
// it reserves nothing, two continuations take one attempt, and after a full lease without an open attempt the seller
// can continue an accepted payment through all the attempts.
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/canonical/hash.js";
import { reserveEffectRequest } from "../../src/wire/envelope.js";
import * as wireJournal from "../../src/wire/journal.js";
import * as wire from "../../src/wire/index.js";
import { journalDirectory, reservationsIn } from "./requestJournalFixture.js";
import { world } from "./reservationFixture.js";

const LEASE_MS = 1000;
const START = 1_780_000_000_000;
const { request } = await world();
const accepted: wire.WireRequestPayload = { ...request(wire.DACS_SELLER_HTTP_PATHS.payments), expiresAt: START + 1 };
const other = (overrides: Partial<wire.WireRequestPayload>) => ({ ...accepted, nonce: Buffer.alloc(32, 9).toString("base64url"), ...overrides });

function openJournal() {
  const state = { now: START }, directory = journalDirectory();
  const journal = wire.openWireRequestJournal(directory, { leaseMs: LEASE_MS, clock: () => state.now });
  return { state, journal, directory, reserve: (request = accepted) => reserveEffectRequest(request, wireJournal.journalStore(journal)), lapse: () => { state.now += LEASE_MS; },
    resume: (request = accepted) => wire.resumeAcceptedRequest(journal, request, state.now) };
}

describe("resumeAcceptedRequest", () => {
  it("continues an accepted request once its lease has run out, long after the request expired, and reads without reserving", () => {
    const j = openJournal();
    expect(j.resume()).toBeNull(); // Never accepted.
    expect(j.reserve()).toMatchObject({ state: "new", attempt: 0 });
    expect(j.resume()).toBeNull(); // Its attempt still runs.
    j.lapse();
    const resumed = j.resume()!;
    expect(reservationsIn(j.directory)).toHaveLength(1);
    expect(resumed.request).toEqual({ ...accepted, nonce: resumed.request.nonce });
    expect(resumed.request.nonce).not.toBe(accepted.nonce);
    expect(resumed.reserve()).toMatchObject({ state: "recover", attempt: 1 });
    expect(j.resume()).toBeNull();
    j.lapse();
    expect(j.resume()!.reserve()).toMatchObject({ state: "recover", attempt: 2 }); // Its own attempt proves the acceptance too.
  });

  it("continues an attempt that ended with no outcome at once, and a completed operation never", () => {
    const j = openJournal();
    wire.completeWireEffect(j.journal, j.reserve(), null);
    const effect = j.resume()!.reserve();
    expect(effect).toMatchObject({ state: "recover", attempt: 1 });
    wire.completeWireEffect(j.journal, effect as never, { status: 200, text: '{"paid":true}' });
    expect(j.resume()).toBeNull();
  });

  it("lets one of two continuations take the attempt, and none after a buyer's request came first", () => {
    const j = openJournal();
    j.reserve();
    j.lapse();
    const [one, two] = [j.resume()!, j.resume()!];
    expect(one.reserve()).toMatchObject({ attempt: 1 });
    const pending = expect.objectContaining({ code: "seller_effect_pending", status: 503 });
    expect(() => two.reserve()).toThrowError(pending);
    expect(() => one.reserve()).toThrowError(pending);
    j.lapse();
    const late = j.resume()!;
    j.reserve(other({}));
    expect(() => late.reserve()).toThrowError(pending);
  });

  it("answers null for a request that the latest attempt does not carry, and before its lease has run out on a clock set back", () => {
    const j = openJournal();
    j.reserve();
    j.lapse();
    for (const request of [other({}), { ...accepted, bodyHash: sha256Hex("another body") }, { ...accepted, agreementHash: sha256Hex("another agreement") }]) expect(j.resume(request)).toBeNull();
    j.state.now -= LEASE_MS;
    expect(j.resume()).toBeNull();
    expect(wire.resumeAcceptedRequest(j.journal, accepted, Number.NaN)).toBeNull();
  });

  it("records nothing when the journal's clock fell back before the lease's end, and takes the attempt later", () => {
    const j = openJournal();
    j.reserve();
    j.lapse();
    const resumed = j.resume()!;
    j.state.now -= 1;
    expect(() => resumed.reserve()).toThrowError(expect.objectContaining({ code: "seller_effect_pending", status: 503 }));
    expect(reservationsIn(j.directory)).toHaveLength(1);
    j.state.now += 1;
    expect(j.resume()!.reserve()).toMatchObject({ state: "recover", attempt: 1 });
  });

  it("stops once half of the operation's attempts ran out their lease, so a buyer's request still recovers it", () => {
    const j = openJournal();
    j.reserve();
    let own = 0;
    for (; ; own++) {
      j.lapse();
      const resumed = j.resume();
      if (resumed === null) break;
      resumed.reserve();
    }
    expect(own).toBe(wire.MAX_EFFECT_ATTEMPTS / 2 - 1);
    expect(j.reserve(other({}))).toMatchObject({ state: "recover" });
  });
});
