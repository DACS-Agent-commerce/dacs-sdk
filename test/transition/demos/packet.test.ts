import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { test } from "vitest";
import { classify, type Expect, type Packet } from "./packet.js";

type Binding = Omit<Expect, "verification">;
type VerifierResult = NonNullable<Expect["verification"]>;
type Fixture = { packet: Packet; expect: Binding };
type Status = "valid-final" | "valid-failed";

const bytes = readFileSync(new URL("./expectations.json", import.meta.url));
// Two controls deliberately omit a required member at the untyped input boundary.
const fixtures: Record<string, Fixture> = JSON.parse(bytes.toString("utf8"));

function sha(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function fixture(name: string) {
  const row = fixtures[name];
  assert.ok(row, name);
  return row;
}

const finalized = fixture("synthetic finalized transaction");
const { packet, expect } = finalized;

// The fixture encoder keeps the declared order even for the two omission controls.
function evidenceBytes(input: Packet) {
  return JSON.stringify(input, [
    "query", "payload", "data", "selector", "observed", "tx", "event", "outcome",
    "orderedAt", "index", "committedAt", "content", "proof", "policy",
    "proofs", "height", "hash", "origin",
  ]);
}

function variant(change: (input: Packet) => void): Fixture {
  const input = structuredClone(packet);
  change(input);
  return { packet: input, expect };
}

function changedProofs(change: (proofs: Packet["proofs"]) => void) {
  return variant(input => {
    change(input.proofs);
    input.payload.observed.proof = sha(JSON.stringify(input.proofs));
  });
}

function changedBlock(index: 0 | 1) {
  return changedProofs(proofs => { proofs[index].hash = "d".repeat(64); });
}

const wrongContent = variant(input => { input.payload.observed.content = "AQ"; });
const wrongQuery = variant(input => { input.query = "transaction:other"; });
const wrongSelector = variant(input => { input.payload.selector = "other"; });
const wrongFirstBlock = changedBlock(0);
const wrongSecondBlock = changedBlock(1);
const wrongTransaction = variant(input => { input.payload.observed.tx = "e".repeat(64); });
const wrongEvent = variant(input => { input.payload.observed.event = "other"; });
const wrongOutcome = variant(input => { input.payload.observed.outcome = "failed"; });
const wrongTime = variant(input => { input.payload.observed.orderedAt++; });
const wrongOrigin = variant(input => { input.origin = "synthetic:other"; });

const allowed = [
  finalized, fixture("final-failed"), fixture("missing content"), fixture("wrong slot"),
  fixture("stale state"), fixture("absent data"), fixture("wrong policy"), fixture("m+1 before m"),
  wrongContent, wrongQuery, wrongSelector, wrongFirstBlock, wrongSecondBlock,
  wrongTransaction, wrongEvent, wrongOutcome, wrongTime, wrongOrigin,
].map(row => ({
  bytes: evidenceBytes(row.packet),
  binding: structuredClone(row.expect),
  status: row === fixture("final-failed") ? "valid-failed" : "valid-final",
} as const));

function verifyFixture(input: Packet, binding: Binding): VerifierResult {
  const evidence = { ...input };
  Reflect.deleteProperty(evidence, "verification");
  Reflect.deleteProperty(evidence, "verified");
  const encoded = evidenceBytes(evidence);
  const match = allowed.find(row => row.bytes === encoded &&
    isDeepStrictEqual(JSON.parse(row.bytes), evidence) && isDeepStrictEqual(row.binding, binding));
  return { ...binding, packetDigest: sha(encoded), status: match?.status ?? "unverified" };
}

function bound(row: Fixture, status: Status = "valid-final"): VerifierResult {
  const result = verifyFixture(row.packet, row.expect);
  assert.deepEqual(result, { ...row.expect, status, packetDigest: sha(JSON.stringify(row.packet)) });
  return result;
}

// Repeats the packet's own values in the expectation and result, so no mismatch hides the check under test.
// One case has no second block; its expectation keeps the fixture's block.
function agreeing(input: Packet): Expect {
  const { tx, event, outcome, orderedAt, index, committedAt, content, policy } = input.payload.observed;
  const [blockM, blockMPlus1 = expect.blockMPlus1] = input.proofs;
  const binding: Binding = {
    queryDigest: sha(input.query), tx, event, outcome, contentDigest: sha(Buffer.from(content, "base64url")),
    selector: input.payload.selector, orderedAt, index, committedAt, blockM, blockMPlus1,
    policyId: policy, fixtureOrigin: input.origin,
  };
  return { ...binding, verification: { ...binding, status: "valid-final", packetDigest: sha(evidenceBytes(input)) } };
}

test("the synthetic fixture file matches its pinned byte digest", () => {
  assert.equal(sha(bytes), "d72410ea179c1a2ffc30b2a3889d07d7b9f116db44a34124851817c911879361");
});

test("a bound final result proves the finalized transaction", () => {
  const verification = bound(finalized);
  assert.equal(classify(packet, { ...expect, verification }), "proved-final");
});

test("every fixture stays unproved without an independent result", () => {
  for (const row of Object.values(fixtures)) {
    assert.equal(Object.hasOwn(row.expect, "verification"), false);
    assert.equal(classify(row.packet, row.expect), "unproved");
  }
});

test("an unverified answer cannot prove a finalized transaction", () => {
  const extra = { ...packet, unexpected: true };
  const verification = verifyFixture(extra, expect);
  assert.deepEqual(verification, { ...bound(finalized), status: "unverified" });
  assert.equal(classify(packet, { ...expect, verification }), "unproved");
});

test("the fixture verifier refuses unlisted bytes and bindings", () => {
  assert.equal(verifyFixture({ ...packet, query: "new" }, expect).status, "unverified");
  assert.equal(verifyFixture(packet, { ...expect, event: "unknown" }).status, "unverified");
});

test("a bound failure proves only a failed transaction", () => {
  const row = fixture("final-failed");
  const verification = bound(row, "valid-failed");
  assert.equal(classify(row.packet, { ...row.expect, verification }), "proved-failed");
});

test("missing observed content leaves the transaction unproved", () => {
  const row = fixture("missing content");
  assert.equal(classify(row.packet, { ...row.expect, verification: bound(row) }), "unproved");
});

test("different content bytes fail the trusted digest check", () => {
  assert.equal(classify(wrongContent.packet, { ...expect, verification: bound(wrongContent) }), "unproved");
});

test("a different transaction slot stays unproved", () => {
  const row = fixture("wrong slot");
  assert.equal(classify(row.packet, { ...row.expect, verification: bound(row) }), "unproved");
});

test("a stale commit time stays unproved", () => {
  const row = fixture("stale state");
  assert.equal(classify(row.packet, { ...row.expect, verification: bound(row) }), "unproved");
});

test("missing payload data leaves the transaction unproved", () => {
  const row = fixture("absent data");
  assert.equal(classify(row.packet, { ...row.expect, verification: bound(row) }), "unproved");
});

test("a different observation policy stays unproved", () => {
  const row = fixture("wrong policy");
  assert.equal(classify(row.packet, { ...row.expect, verification: bound(row) }), "unproved");
});

test("the second block must follow the first even when all bindings agree", () => {
  const row = fixture("m+1 before m");
  assert.equal(classify(row.packet, { ...row.expect, verification: bound(row) }), "unproved");
});

test("a different first block hash fails the independent binding", () => {
  assert.equal(classify(wrongFirstBlock.packet, { ...expect, verification: bound(wrongFirstBlock) }), "unproved");
});

test("a different second block hash fails the independent binding", () => {
  assert.equal(classify(wrongSecondBlock.packet, { ...expect, verification: bound(wrongSecondBlock) }), "unproved");
});

test("a different query fails the trusted digest check", () => {
  assert.equal(classify(wrongQuery.packet, { ...expect, verification: bound(wrongQuery) }), "unproved");
});

test("a different payload selector stays unproved", () => {
  assert.equal(classify(wrongSelector.packet, { ...expect, verification: bound(wrongSelector) }), "unproved");
});

test("a different transaction hash stays unproved", () => {
  assert.equal(classify(wrongTransaction.packet, { ...expect, verification: bound(wrongTransaction) }), "unproved");
});

test("a different observed event stays unproved", () => {
  assert.equal(classify(wrongEvent.packet, { ...expect, verification: bound(wrongEvent) }), "unproved");
});

test("a failed observation cannot match a final expectation", () => {
  assert.equal(classify(wrongOutcome.packet, { ...expect, verification: bound(wrongOutcome) }), "unproved");
});

test("a different ordering time stays unproved", () => {
  assert.equal(classify(wrongTime.packet, { ...expect, verification: bound(wrongTime) }), "unproved");
});

test("a different fixture origin stays unproved", () => {
  assert.equal(classify(wrongOrigin.packet, { ...expect, verification: bound(wrongOrigin) }), "unproved");
});

test("a changed result digest breaks the packet binding", () => {
  const verification = { ...bound(finalized), packetDigest: "f".repeat(64) };
  assert.equal(classify(packet, { ...expect, verification }), "unproved");
});

test("an unsupported result status stays unproved", () => {
  const verification = { ...bound(finalized), status: "valid-pending" } as unknown as VerifierResult;
  assert.equal(classify(packet, { ...expect, verification }), "unproved");
});

test("a failure status contradicts a final outcome", () => {
  const verification: VerifierResult = { ...bound(finalized), status: "valid-failed" };
  assert.equal(classify(packet, { ...expect, verification }), "unproved");
});

test("packet claims cannot supply independent verification", () => {
  const forged = { ...packet, verification: bound(finalized), verified: true };
  assert.equal(classify(forged, expect), "unproved");
});

test("key order and packet claims do not change the evidence digest", () => {
  const { origin, proofs, payload, query } = packet;
  const { policy, ...otherFields } = payload.observed;
  const reordered = {
    origin, proofs: structuredClone(proofs), query, verified: false, verification: null,
    payload: { observed: { policy, ...otherFields },
      selector: payload.selector, data: payload.data },
  };
  reordered.proofs[0] = { hash: proofs[0].hash, height: proofs[0].height };
  const verification = bound(finalized);
  assert.deepEqual(verifyFixture(reordered, expect), verification);
  assert.equal(classify(reordered, { ...expect, verification }), "proved-final");
});

test("missing, mistyped and extra members are refused at every level", () => {
  const verification = bound(finalized);
  const original = { input: packet, trusted: { ...expect, verification } };
  function records({ input, trusted }: typeof original) {
    return [input, input.payload, input.payload.observed, input.proofs, ...input.proofs,
      trusted, trusted.blockM, trusted.blockMPlus1, trusted.verification,
      trusted.verification.blockM, trusted.verification.blockMPlus1];
  }
  for (const [index, record] of records(original).entries()) {
    for (const key of [...Object.keys(record), "extra"]) {
      for (const change of ["omit", "mistype"]) {
        if (key === "extra" && change === "omit") continue;
        const copy = structuredClone(original);
        const target = records(copy)[index];
        assert.ok(target);
        if (change === "omit") Reflect.deleteProperty(target, key);
        else Reflect.set(target, key, null);
        assert.equal(classify(copy.input, copy.trusted), "unproved", [index, key, change].join(" "));
      }
    }
  }
});

test("noncanonical evidence and invalid proof pairs stay unproved", () => {
  const verification = bound(finalized);
  const malformed = [
    variant(input => { input.query = ""; }),
    variant(input => { input.origin = "non ascii"; }),
    variant(input => { input.payload.selector = "é"; }),
    variant(input => { input.payload.observed.event = "line\n"; }),
    variant(input => { input.payload.observed.policy = ""; }),
    variant(input => { input.payload.observed.tx = "A".repeat(64); }),
    variant(input => { input.payload.observed.tx = "a".repeat(63); }),
    variant(input => { input.payload.observed.proof = "0".repeat(63); }),
    changedProofs(proofs => { proofs[1].hash = "g".repeat(64); }),
    changedProofs(proofs => { proofs.pop(); }),
    changedProofs(proofs => { proofs.push(proofs[0]); }),
    changedProofs(proofs => { proofs[0].height = -1; }),
    changedProofs(proofs => { proofs[1].height = -1; }),
    variant(input => { input.payload.observed.orderedAt = Number.MAX_SAFE_INTEGER + 1; }),
    variant(input => { input.payload.observed.committedAt = 0.5; }),
    variant(input => { input.payload.observed.index = -0; }),
    ...["", "AA==", "+w", "AB", "A"].flatMap(value => [
      variant(input => { input.payload.data = value; }),
      variant(input => { input.payload.observed.content = value; }),
    ]),
  ];
  for (const [index, row] of malformed.entries()) {
    assert.equal(classify(row.packet, { ...expect, verification }), "unproved");
    assert.equal(classify(row.packet, agreeing(row.packet)), "unproved", `malformed case ${index}`);
  }
});

test("another well-formed packet is proved by its own agreeing result", () => {
  assert.deepEqual(agreeing(packet), { ...expect, verification: bound(finalized) });
  const proofs: Packet["proofs"] = [{ height: 1, hash: "1".repeat(64) }, { height: 3, hash: "2".repeat(64) }];
  const other: Packet = {
    query: "other-query",
    payload: {
      data: "AQ", selector: "other-selector",
      observed: {
        tx: "3".repeat(64), event: "other-event", outcome: "final", orderedAt: 4, index: 5, committedAt: 6,
        content: "Ag", proof: sha(JSON.stringify(proofs)), policy: "other-policy",
      },
    },
    proofs, origin: "other-origin",
  };
  assert.equal(classify(other, agreeing(other)), "proved-final");
});

test("an observed proof digest for other blocks stays unproved", () => {
  const row = variant(input => { input.payload.observed.proof = sha("other"); });
  assert.equal(classify(row.packet, agreeing(row.packet)), "unproved");
});

test("two blocks at the same height stay unproved", () => {
  const row = changedProofs(proofs => { proofs[1].height = proofs[0].height; });
  assert.equal(classify(row.packet, agreeing(row.packet)), "unproved");
});

test("a final status cannot prove a failed outcome", () => {
  const row = fixture("final-failed");
  const verification: VerifierResult = { ...bound(row, "valid-failed"), status: "valid-final" };
  assert.equal(classify(row.packet, { ...row.expect, verification }), "unproved");
});

test("a packet that is not an object stays unproved without throwing", () => {
  const trusted = { ...expect, verification: bound(finalized) };
  for (const text of ["null", "true", "7", '"packet"', "[]"]) {
    assert.equal(classify(JSON.parse(text), trusted), "unproved", text);
  }
});

test("the result must match every independent expectation", () => {
  const verification = bound(finalized);
  const changes: Partial<Binding>[] = [
    { queryDigest: sha("other") }, { contentDigest: sha("other") },
    { tx: "e".repeat(64) }, { event: "other" }, { outcome: "failed" },
    { selector: "other" }, { orderedAt: 0 }, { committedAt: 0 }, { index: 0 },
    { blockM: expect.blockMPlus1 }, { blockMPlus1: expect.blockM },
    { policyId: "other" }, { fixtureOrigin: "other" },
  ];
  for (const change of changes) {
    assert.equal(classify(packet, { ...expect, verification: { ...verification, ...change } }), "unproved");
  }
});
