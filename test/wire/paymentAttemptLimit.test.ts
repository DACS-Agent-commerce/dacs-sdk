import assert from "node:assert/strict";
import { it } from "vitest";
import { reserveEffectRequest } from "../../src/wire/envelope.js";
import { journalStore } from "../../src/wire/journal.js";
import * as wire from "../../src/wire/index.js";
import { journalDirectory } from "./requestJournalFixture.js";

const leaseMs = 1000;
const unresolved = { code: "seller_effect_unresolved", status: 500 };

function payment() {
  const directory = journalDirectory();
  let at = 1_780_000_000_000, nonce = 0;
  const reopen = () => wire.openWireRequestJournal(directory, { leaseMs, clock: () => at });
  let journal = reopen();
  const identity = wire.TP1_APPROVED_IDENTITY_RECORD;
  const request = (): wire.WireRequestPayload => ({
    version: "1", kind: "request", method: "POST", path: wire.DACS_SELLER_HTTP_PATHS.payments,
    jobId: "01K7FZ8Q9W3V5T2R1N0M8K6J4H", buyer: "did:demos:agent:" + "1".repeat(64), seller: "did:demos:agent:" + "2".repeat(64),
    listingPin: { listingId: "payment", version: 1, contentHash: "3".repeat(64) }, agreementHash: "4".repeat(64), bodyHash: "5".repeat(64),
    profile: { id: wire.TP1_PROFILE_ID, revision: wire.TP1_PROFILE_REVISION, base: wire.TP1_BASE_REVISION,
      chainIdentity: identity.chainIdentity, pinVersion: identity.pinVersion },
    nonce: Buffer.alloc(24, ++nonce).toString("base64url"), expiresAt: at + 1,
  });
  let accepted = request();
  const reserve = (payload: wire.WireRequestPayload) => reserveEffectRequest(payload, journalStore(journal));
  assert.equal(reserve(accepted).state, "new");
  return {
    advance: (ms = leaseMs) => { at += ms; },
    restart: () => { journal = reopen(); },
    resume: () => wire.resumeAcceptedRequest(journal, accepted, at),
    buyer: () => {
      const fresh = request(), effect = reserve(fresh);
      accepted = fresh;
      return effect;
    },
    end: (effect: wire.WireEffect, outcome: wire.WireEffectOutcome | null) => wire.completeWireEffect(journal, effect, outcome),
    view: () => wire.inspectWireOperation(journal, accepted),
  };
}

it("keeps the ordinary limit across a payment continuation and a restart", () => {
  const p = payment();
  for (let attempt = 1; attempt < wire.MAX_EFFECT_ATTEMPTS; attempt++) {
    p.advance();
    assert.equal(p.buyer().state, "recover");
  }
  p.advance();
  assert.throws(p.buyer, unresolved);
  p.advance(leaseMs - 1);
  p.restart();
  assert.equal(p.resume(), null);
  p.advance(1);
  const own = p.resume()!.reserve();
  assert.equal(own.state, "recover");
  p.restart();
  const pending = p.view();
  assert.throws(p.buyer, unresolved);
  assert.deepEqual(p.view(), pending);
  p.advance();
  const next = p.resume()!.reserve();
  assert.equal(next.state, "recover");
  p.end(next, null);
  p.restart();
  assert.throws(p.buyer, unresolved);
  const outcome = { status: 200, text: '{"paid":true}' };
  p.end(p.resume()!.reserve(), outcome);
  p.restart();
  const done = p.buyer();
  assert.equal(done.state, "completed");
  assert.deepEqual(done.outcome, outcome);
});

it("counts superseded attempts across successive seller pauses and excludes clean ends", () => {
  const p = payment();
  for (let attempt = 1; attempt < wire.MAX_EFFECT_ATTEMPTS; attempt++) {
    p.advance();
    if (p.resume() === null) p.advance();
    const own = p.resume()!.reserve();
    assert.equal(own.state, "recover");
    if (attempt === wire.MAX_EFFECT_ATTEMPTS - 1) p.end(own, null);
  }
  p.restart();
  assert.equal(p.buyer().state, "recover");
  p.advance();
  p.restart();
  assert.throws(p.buyer, unresolved);
});
