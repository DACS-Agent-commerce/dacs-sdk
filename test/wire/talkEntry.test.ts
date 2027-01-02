// Synthetic test vectors only; no real keys or secrets.
import { expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/canonical/hash.js";
import { canonicalize } from "../../src/canonical/jcs.js";
import { deadline, digest, readEntry, scope } from "../../src/wire/talkEntry.js";
import type { Relay } from "../../src/wire/talkRelay.js";
import { stepText } from "../fixtures/talkWire/steps.mjs";
import { binding, entry, purchase, raw, rules } from "../support/talkOpening.js";

const installedRelays = vi.hoisted(() => [] as { relay: Relay }[]);
vi.mock("../../src/wire/talkRelay.js", async (load) => ({
  ...await load<typeof import("../../src/wire/talkRelay.js")>(), installedRelays,
}));
installedRelays.push({ relay: binding.relay });
const read = (input: unknown) => readEntry(binding, input, rules.now);

it("builds the ordered step data with the same bytes each time", () => {
  expect(sha256Hex(stepText)).toBe("5665214ddeaec35daac5045cb228ec21232d268c7006312c6024268d8dcb6fc7");
});

it("verifies the exact seller signature over the entry and hashes the signed bytes", () => {
  expect(read(raw(rules.entry))).toEqual(entry);
  expect(digest(read(entry))).toBe(rules.context.entryHash);
  for (const change of [{ value: "A".repeat(86) }, { value: entry.signature.value + "=" },
    { signer: entry.buyer }, { algorithm: "other" }, { signatureVersion: "2" }, { extra: false }]) {
    expect(read({ ...entry, signature: { ...entry.signature, ...change } })).toBeNull();
  }
  expect(read({ ...entry, entryKey: entry.entryKey.toUpperCase() })).toBeNull();
  expect(read({ ...entry, expiresAt: entry.expiresAt - 1 })).toBeNull();
});

it("requires a closed entry and a bounded unambiguous UTF-8 object", () => {
  const bytes = raw(rules.entry);
  const duplicate = Buffer.from('{"entryVersion":"1",' + bytes.toString().slice(1));
  for (const input of [duplicate, Buffer.concat([bytes, Buffer.of(255)]), Buffer.concat([bytes, bytes]),
    Buffer.concat([bytes, Buffer.alloc(16381 - bytes.length, 32)]), { ...entry, extra: 1 }]) expect(read(input)).toBeNull();
});

it("binds the installed relay, job, listing, ordered parties and authenticated keys", () => {
  expect(read(raw(purchase.entry))).toBeNull();
  const job = structuredClone(binding);
  job.listingRef.version++;
  expect(readEntry(job, entry, rules.now)).toBeNull();
  job.keys.buyer.publicKey = job.keys.seller.publicKey;
  expect(scope(job)).toBeNull();
  for (const change of [{ origin: "wss://elsewhere.invalid" }, { nodeKey: "b".repeat(64) },
    { origin: binding.relay.origin + "/" }, { origin: binding.relay.origin + ":443" }]) {
    expect(scope({ ...binding, relay: { ...binding.relay, ...change } })).toBeNull();
  }
  installedRelays.pop();
  try { expect(read(entry)).toBeNull(); } finally { installedRelays.push({ relay: binding.relay }); }
});

it("includes both time limits and refuses unsafe arithmetic or excess remaining time", () => {
  expect(deadline(binding, rules.now)).toBe(entry.expiresAt);
  expect(deadline(binding, Number.MAX_SAFE_INTEGER)).toBe(-1);
  expect(readEntry(binding, entry, entry.expiresAt)).toEqual(entry);
  expect(readEntry(binding, entry, entry.expiresAt + 1)).toBeNull();
  expect(readEntry(binding, entry, rules.now - 1)).toBeNull();
  const short = { ...binding, lastTalkTime: entry.expiresAt - 1 };
  expect(deadline(short, rules.now)).toBe(short.lastTalkTime);
  expect(readEntry(short, entry, rules.now)).toBeNull();
});

it("uses the single shared contextHash for the frozen rules example", () => {
  const shared = "67ea36478d0f0d8a97fe83116d2484ce76b1d4ef360740395e0398dd48ffa179";
  const [init, reply] = rules.steps.map(step => step.inner).slice(0, 2).map(inner => JSON.parse(raw(inner).toString()));
  expect(sha256Hex(canonicalize(rules.context))).toBe(shared);
  expect(init.contextHash).toBe(shared);
  expect(reply.contextHash).toBe(shared);
});

it.each([["a sha256 prefix", (hash: string) => "sha256:" + hash], ["uppercase hex letters", (hash: string) => hash.toUpperCase()]])(
  "refuses a bundleHash with %s without rewriting it", (_, change) => {
    const bad = structuredClone(binding);
    const original = change(bad.parties[0].bundleHash);
    bad.parties[0].bundleHash = original;
    expect(scope(bad)).toBeNull();
    expect(bad.parties[0].bundleHash).toBe(original);
  });
