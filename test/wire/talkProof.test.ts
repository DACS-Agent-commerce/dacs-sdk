import { expect, it, vi } from "vitest";

import { canonicalize } from "../../src/canonical/jcs.js";
import * as rawJson from "../../src/canonical/rawJson.js";
import {
  readNegotiationEnvelope, type NegotiationMember,
} from "../../src/negotiate/negotiationMessage.js";
import { readReceipt } from "../../src/wire/talkProof.js";
import { stepText } from "../fixtures/talkWire/steps.mjs";
import { relayExample } from "../support/talkOpening.js";
import { createRelayStandIn } from "../support/talkRelay.js";

type Receipt = NonNullable<ReturnType<typeof readReceipt>["receipt"]>;
type Authority = Parameters<typeof readReceipt>[2];
type Step = { label: string; inner: string; packet?: { jobId: string; packetId: string } };
const { rules } = JSON.parse(stepText) as {
  rules: { name: string; now: number; entry: string; steps: Step[] };
};
const step = (label: string) => rules.steps.find(item => item.label === label)!;
const raw = (label: string) => Buffer.from(step(label).inner, "base64url");
const encode = (value: unknown) => Buffer.from(canonicalize(value));
const read = (label: string): Receipt => JSON.parse(raw(label).toString());
const receipt = read("offer-receipt");
const { receiver: peer, channelId, signature } = receipt;
const self = read("counter-receipt").receiver;
const member = (claim: string): NegotiationMember => ({
  claim, keyType: "ed25519", publicKey: Buffer.from(claim.slice(-64), "hex"),
});
const opening = { ...member(peer), channelId };
const live = { ...member(peer), revoked: false };
const start = rules.now;
const end = start + 1_000;
const authority: Authority = { peer, opening, current: () => live, nowMs: () => end };
const target = { channelId, sequence: 1, messageHash: receipt.messageHash };
const { packetId, jobId } = step("offer").packet!;
const sent = { ...target, kind: "turn", packetId, peer } as const;

function envelope(label: string) {
  const result = readNegotiationEnvelope(raw(label), channelId, [member(self), member(peer)]);
  if (result.decision !== "pass") throw new Error(result.code);
  return result;
}
const counter = envelope("counter");
const proof = (time = end) => readReceipt(raw("offer-receipt"), target, { ...authority, nowMs: () => time });

it("verifies the signed bytes of each consumed turn for its receiver", () => {
  for (const label of ["offer", "counter", "accept", "reject", "withdraw", "bad", "invalid"]) {
    const expected = read(label + "-receipt");
    const { messageHash, unsigned: { sequence } } = envelope(label);
    const from = member(expected.receiver);
    const result = readReceipt(raw(label + "-receipt"), { channelId, sequence, messageHash }, {
      peer: from.claim, opening: { ...from, channelId }, current: () => ({ ...from, revoked: false }), nowMs: () => end,
    });
    expect(result).toEqual({ decision: "pass", receipt: expected, verifiedAt: end });
  }
});

it("checks canonical bytes, closed fields and encoding before authority", () => {
  const current = vi.fn(() => live);
  const text = raw("offer-receipt").toString();
  const invalid = [
    { extra: 1 }, { channelReceiptVersion: "2" }, { channelId: "x" }, { messageHash: "a" },
    { messageHash: receipt.messageHash.toUpperCase() }, { receiver: "other" },
    { sequence: 0 }, { sequence: -1 },
    ...[{ extra: 1 }, { signatureVersion: "2" }, { signer: "other" }, { value: signature.value + "=" },
      { value: signature.value.slice(0, -1) + "B" }, { value: "AQ" }].map(fields =>
      ({ signature: { ...signature, ...fields } })),
  ].map(fields => encode({ ...receipt, ...fields }));
  for (const bytes of [...invalid, Buffer.from(text + " "), Buffer.from(text + "{}"), Buffer.from([255]),
    Buffer.from(text.replace('"sequence":1', '"sequence":1.5')),
    Buffer.from('{"sequence":1,' + text.slice(1)), Buffer.from(text.replace('"sequence":1', '"sequence":9007199254740992')),
    Buffer.alloc(16_381), raw("propose"), raw("counter")]) {
    expect(readReceipt(bytes, null, { ...authority, current })).toEqual({ decision: "error", verifiedAt: end });
  }
  expect(current).not.toHaveBeenCalled();
});

it("checks canonical form on the same bytes it parsed", () => {
  const { channelId: id, ...rest } = receipt;
  const input = Buffer.from(JSON.stringify({ ...rest, channelId: id }));
  const admit = rawJson.admitRawJson;
  const reader = vi.spyOn(rawJson, "admitRawJson").mockImplementationOnce((bytes, options) => {
    const value = admit(bytes, options);
    input.set(raw("offer-receipt"));
    return value;
  });
  try {
    expect(readReceipt(input, target, authority)).toEqual({ decision: "error", verifiedAt: end });
  } finally {
    reader.mockRestore();
  }
});

it("checks the sent number, channel, receiver, signer and algorithm before a missing key", () => {
  const missing = { ...authority, opening: null, current: () => null };
  for (const item of [null, { ...target, sequence: 2 }, { ...target, channelId: "b".repeat(64) }]) {
    expect(readReceipt(raw("offer-receipt"), item, missing).decision).toBe("fail");
  }
  for (const fields of [{ receiver: self }, { signature: { ...signature, signer: self } },
    { signature: { ...signature, algorithm: "ecdsa-secp256k1" } }]) {
    expect(readReceipt(encode({ ...receipt, ...fields }), target, missing).decision).toBe("fail");
  }
});

it("distinguishes malformed receipt signatures from an unsupported algorithm", () => {
  const check = (algorithm: string, value = signature.value) => readReceipt(
    encode({ ...receipt, signature: { ...signature, algorithm, value } }), target, { ...authority, opening: null },
  );
  expect(check("rsa")).toEqual({ decision: "fail", verifiedAt: end });
  expect(check("")).toEqual({ decision: "error", verifiedAt: end });
  expect(check("ecdsa-secp256k1", Buffer.alloc(65).toString("base64url"))).toEqual({ decision: "error", verifiedAt: end });
});

it("requires the opening algorithm and key and checks current revocation", () => {
  expect(proof().decision).toBe("pass");
  const other = member(self).publicKey;
  const cases: Partial<Authority>[] = [
    { opening: { ...opening, keyType: "ecdsa-secp256k1" } }, { opening: { ...opening, publicKey: other } },
    { opening: { ...opening, channelId: "c".repeat(64) } }, { current: () => ({ ...live, publicKey: other }) },
    { current: () => ({ ...live, keyType: "ecdsa-secp256k1" }) }, { current: () => ({ ...live, revoked: true }) },
  ];
  for (const changes of cases) {
    const result = readReceipt(raw("offer-receipt"), target, { ...authority, ...changes });
    expect(result).toEqual({ decision: "fail", verifiedAt: end });
  }
});

it("holds for unavailable authority, key material, revocation status or clock", () => {
  const cases: Partial<Authority>[] = [
    { opening: null }, { opening: { ...opening, keyType: null } }, { opening: { ...opening, publicKey: null } },
    { current: () => null }, { current: () => ({ ...live, revoked: null }) },
    { current: () => ({ ...live, publicKey: null }) }, { current: () => { throw new Error("offline"); } },
    { nowMs: () => NaN },
  ];
  for (const changes of cases) {
    const result = readReceipt(raw("offer-receipt"), target, { ...authority, ...changes });
    expect(result.decision).toBe("indeterminate");
  }
});

it("requires a verified signature for both credit and contradictory evidence", () => {
  for (const messageHash of [receipt.messageHash, "b".repeat(64)]) {
    const bytes = encode({ ...receipt, messageHash, signature: read("accept-receipt").signature });
    const invalid = readReceipt(bytes, target, authority);
    expect(invalid).toEqual({ decision: "fail", verifiedAt: end });
  }
});

it("checks a signature from the other member against the claimed peer", () => {
  const other = read("counter-receipt").signature;
  expect(other.signer).toBe(self);
  const bytes = encode({ ...receipt, signature: { ...signature, value: other.value } });
  const result = readReceipt(bytes, target, authority);
  expect(result).toEqual({ decision: "fail", verifiedAt: end });
});

it("keeps a late different hash as evidence without a rejection", () => {
  const different = { ...sent, messageHash: "c".repeat(64) };
  const result = readReceipt(raw("offer-receipt"), different, { ...authority, nowMs: () => end + 1 });
  expect(result).toEqual({ decision: "fail", receipt, verifiedAt: end + 1 });
});

it("keeps a verified contradiction when the clock is unavailable", () => {
  const different = { ...sent, messageHash: "c".repeat(64) };
  for (const nowMs of [() => NaN, () => { throw new Error("offline"); }]) {
    const clock = { ...authority, nowMs };
    const conflict = readReceipt(raw("offer-receipt"), different, clock);
    expect(conflict).toEqual({ decision: "fail", receipt, verifiedAt: null });
    expect(readReceipt(raw("offer-receipt"), target, clock)).toEqual({ decision: "indeterminate", verifiedAt: null });
  }
});

it("uses the finish time of verification through equality and gives simultaneous proofs one acknowledgement", () => {
  const relay = createRelayStandIn(relayExample);
  const host = relay.host("buyer");
  const finish = (ms: number) => readReceipt(raw("offer-receipt"), target, {
    ...authority, current: () => { relay.advance(ms); return live; }, nowMs: host.now,
  });
  const first = finish(1_000);
  const late = finish(1);
  expect([first.verifiedAt, late.verifiedAt]).toEqual([end, end + 1]);
});

it("retains a hashless first verdict across restart and releases the reread once on a separate timely receipt", () => {
  const relay = createRelayStandIn(relayExample);
  const host = relay.host("buyer");
  const original = step("counter").inner;
  const firstVerdict = readNegotiationEnvelope(raw("counter"), channelId, [member(self), { ...opening, publicKey: null }]);
  expect(firstVerdict.decision).toBe("indeterminate");
  expect(firstVerdict).not.toHaveProperty("messageHash");
  relay.advance(10);
  const row = { role: host.role, jobId, revision: 1, bytes: original, firstVerdict, verifiedAt: host.now() };
  expect(host.stores.talk.create(row).status).toBe("created");

  const next = relay.restart("buyer");
  const restored = next.stores.talk.load("buyer", jobId);
  if (restored.status !== "ok") throw new Error("missing read");
  const staged = restored.record as typeof row;
  relay.advance(20);
  const reread = readNegotiationEnvelope(Buffer.from(staged.bytes, "base64url"), channelId, [member(self), member(peer)]);
  const rereadAt = next.now();
  expect(reread).toEqual(counter);
  expect([staged.verifiedAt, rereadAt]).toEqual([start + 10, start + 30]);

  relay.advance(970);
  const verified = readReceipt(raw("offer-receipt"), target, { ...authority, nowMs: next.now });
  expect(verified.verifiedAt).toBe(end);
  const updated = { ...staged, revision: 2, receipts: [verified] };
  relay.script({ role: "buyer", type: "talk.compareAndSwap", effect: "crash-after" });
  expect(() => next.stores.talk.compareAndSwap("buyer", jobId, 1, updated)).toThrow("interrupted");
  relay.advance(1);
  const recovered = relay.restart("buyer").stores.talk.load("buyer", jobId);
  if (recovered.status !== "ok") throw new Error("missing receipt");
});
