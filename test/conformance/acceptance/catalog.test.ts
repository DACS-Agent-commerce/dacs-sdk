import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../../src/canonical/hash.js";
import { RawJsonAdmissionError } from "../../../src/canonical/rawJson.js";
import { SchemaError } from "../../../src/internal/schema.js";
import { TP1_APPROVED_CHAIN_IDENTITY } from "../../../src/wire/node-endpoint.js";
import {
  count, COUNTS, coverage, EVENTS, readCatalog, readRun, shows, type Catalog, type Counted, type Run,
} from "./trace.js";

// Pinned digest of the listed case identifiers and required runs.
const PINNED_CASES_SHA256 = "e95ad2af6e41e5b9df13250237045a57c039133737bbd5aff424228d05e71d7f";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");
const CATALOG_BYTES = new Uint8Array(readFileSync(join(HERE, "catalog.json")));
const REAL_CATALOG = readCatalog(CATALOG_BYTES);

const BUILD_A = "a".repeat(40);
const BUILD_B = "b".repeat(40);
const REF_1 = "1".repeat(64);
const REF_2 = "2".repeat(64);
const OTHER_CHAIN = "9".repeat(64);
const PKG = [{ name: "@example/sdk", sha256: "3".repeat(64) }];
const enc = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value), "utf8");

const KNOWN_DIFFERENCES: readonly (readonly [string, string, string, string, string])[] = [
  ["targeted-t01", "targeted-failures", "test/conformance/conformance.test.ts", "artifact-shape-attestationref (§7.5.2, golden)", "The newer draft has 26 reference shapes; this test expects 23."],
  ["targeted-t02", "targeted-failures", "test/conformance/conformance.test.ts", "sig-registry-closed (§B.7, golden)", "The newer draft has 46 names for signed data; the SDK has 30."],
  ["targeted-t03", "targeted-failures", "test/conformance/conformance.test.ts", "does not silently demote replayed cases back to todo", "The newer draft has 246 cases; this test expects 239."],
  ["targeted-t04", "targeted-failures", "test/artifacts/referenceShapes.test.ts", "replays every pinned Standard case", "The newer draft has 26 reference shapes; this test expects 23."],
  ["targeted-t05", "targeted-failures", "test/agent/presenceClaimRequirement.test.ts", "uses CORE §B.2 signature-omitted refs for every resolved result", "The newer draft has 16 resolved results; this test expects 15."],
  ["targeted-t06", "targeted-failures", "test/agent/presenceClaimRequirement.test.ts", "strictly replays all 47 authenticated semantic outcomes", "The newer draft has 60 cases; this test expects 47. With the counts raised, eight answers still differ."],
  ["targeted-t07", "targeted-failures", "test/agent/settlementVerifiedReputation.test.ts", "replays reputation-settlement-semantic-legacy-historical-pass-excluded", "The SDK counts one bundle; the newer draft expects none."],
  ["targeted-t08", "targeted-failures", "test/agent/settlementVerifiedReputation.test.ts", "replays reputation-settlement-semantic-legacy-laa-fail-rejected", "The SDK counts one bundle; the newer draft expects none."],
  ["targeted-t09", "targeted-failures", "test/agent/settlementVerifiedReputation.test.ts", "replays reputation-settlement-semantic-legacy-laa-error-rejected", "The SDK counts one bundle; the newer draft expects none."],
  ["targeted-t10", "targeted-failures", "test/agent/settlementVerifiedReputation.test.ts", "replays reputation-settlement-semantic-legacy-laa-indeterminate", "The SDK counts one bundle; the newer draft expects none."],
  ["targeted-t11", "targeted-failures", "test/agent/settlementVerifiedReputation.test.ts", "replays reputation-settlement-semantic-legacy-laa-missing", "The SDK counts one bundle; the newer draft expects none."],
  ["targeted-t12", "targeted-failures", "test/agent/settlementVerifiedReputation.test.ts", "replays reputation-settlement-semantic-legacy-laa-tampered", "The SDK counts one bundle; the newer draft expects none."],
  ["targeted-t13", "targeted-failures", "test/agent/settlementVerifiedReputation.test.ts", "replays reputation-settlement-semantic-legacy-laa-unavailable", "The SDK counts one bundle; the newer draft expects none."],
  ["targeted-t14", "targeted-failures", "test/wire/wire.test.ts", "are declared as a SIG-4 question for the Standard (G12), not as registered or dacs-x- domains", "The newer draft moved the sentence from line 598 to line 958; this test reads line 598."],
  ["drift-d01", "drift-failures", "test/identity/domainClaimVerification.test.ts", "pins the exact merged Standard #346 corpus", "The newer draft has 63 cases; this test expects 52."],
  ["drift-d02", "drift-failures", "test/identity/domainClaimVerification.test.ts", "replays legacy-mixed-case-ascii-read", "On the newer draft's data the SDK answers fail; this test expects pass."],
  ["drift-d03", "drift-failures", "test/identity/domainClaimVerification.test.ts", "replays legacy-alias-unknown-bundle-version-rejected", "On the newer draft's data the SDK answers fail; this test expects error."],
  ["drift-d04", "drift-failures", "test/identity/domainClaimVerification.test.ts", "replays legacy-alias-missing-bundle-version-rejected", "On the newer draft's data the SDK answers fail; this test expects error."],
  ["drift-d05", "drift-failures", "test/identity/domainClaimVerification.test.ts", "replays legacy-alias-original-byte-preservation", "On the newer draft's data the SDK answers fail; this test expects pass."],
  ["drift-d06", "drift-failures", "test/identity/domainClaimVerification.test.ts", "replays historical-alias-pair-deduplicates", "On the newer draft's data the SDK answers fail; this test expects pass."],
  ["drift-d07", "drift-failures", "test/identity/domainClaimVerification.test.ts", "mutation after capture cannot change authenticated semantic output", "On the newer draft's data the SDK answers fail; this test expects pass."],
  ["drift-d08", "drift-failures", "test/identity/domainClaimVerification.test.ts", "semantic alias deduplication cannot manufacture a second requirement", "On the newer draft's data the SDK answers fail; this test expects pass."],
  ["drift-d09", "drift-failures", "test/agent/evidenceBoundBundle.test.ts", "authenticates the Standard authority graphs and rejects every invalid graph", "On the newer draft's data the SDK rejects the record, because no single phase matches."],
  ["drift-d10", "drift-failures", "test/agent/evidenceBoundBundle.test.ts", "replays all 30 exact-set cases with normative reason precedence", "On the newer draft's data the SDK's own check gives no authority to act."],
  ["drift-d11", "drift-failures", "test/agent/evidenceBoundBundle.test.ts", "produces cross-domain-safe copies and ranks EBFAB only after SEB validation", "On the newer draft's data the answer is undefined; this test expects true."],
];

function smallCatalogData(): Record<string, unknown> {
  return {
    format: "dacs-acceptance-cases/v1",
    standardRevision: "d".repeat(40),
    owners: [
      { id: "owner-a", about: "First owner." },
      { id: "owner-b", about: "Second owner." },
    ],
    rules: [{ id: "rule-a", text: "Rule A.", setBy: "project" }],
    groups: [
      { id: "buy", about: "Buy group.", counted: [{ count: "payment", by: "seller" }] },
      { id: "vet", about: "Vet group.", counted: [] },
    ],
    cases: [
      {
        id: "c-buy",
        group: "buy",
        rule: "rule-a",
        state: "ready",
        needs: [{ kind: "installed", by: "owner-a" }, { kind: "live", by: "owner-a" }],
      },
      {
        id: "c-vet",
        group: "vet",
        rule: "rule-a",
        state: "ready",
        needs: [{ kind: "fixture", by: "owner-a" }],
        expect: [{ count: "vet record", by: "seller", exactly: 1 }],
      },
      {
        id: "c-open",
        group: "vet",
        rule: "rule-a",
        state: "waits for an answer",
        waitsFor: "Waiting for a decision.",
        needs: [{ kind: "fixture", by: "owner-b" }],
      },
    ],
    notListed: [],
  };
}

function smallCatalog(): Catalog {
  return readCatalog(enc(smallCatalogData()));
}

function baseRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: "dacs-acceptance-run/v1",
    catalog: REAL_CATALOG.digest,
    case: "c-buy",
    kind: "installed",
    by: "owner-a",
    on: { build: BUILD_A, host: "node 22, linux", packages: PKG, standIns: ["chain"] },
    watched: [],
    seen: [],
    answers: [],
    judged: { result: "passed", why: "ok" },
    ...overrides,
  };
}

function watchAll(by: "buyer" | "seller"): { event: (typeof EVENTS)[number]; by: "buyer" | "seller"; how: "whole" }[] {
  return EVENTS.map((event) => ({ event, by, how: "whole" }));
}

function expectSchemaFailure(fn: () => unknown, path: string, expected: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(SchemaError);
  expect((caught as SchemaError).path).toBe(path);
  expect((caught as SchemaError).expected).toBe(expected);
}

describe("acceptance catalog (real list)", () => {
  it("reads the list", () => {
    const parsed = readCatalog(CATALOG_BYTES);
    expect(parsed.cases.length).toBe(330);
    expect(parsed.digest).toBe(sha256Hex(CATALOG_BYTES));
  });

  it("names the version of the Standard that the SDK pins", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as {
      dacs: { standardRevision: string };
    };
    expect(REAL_CATALOG.standardRevision).toBe(pkg.dacs.standardRevision);
  });

  it("still holds every agreed case and every run it needs", () => {
    const lines = REAL_CATALOG.cases
      .map((entry) => `${entry.id} ${entry.needs.map((n) => `${n.kind}/${n.by}`).sort().join(" ")}`)
      .sort()
      .join("\n");
    expect(sha256Hex(lines)).toBe(PINNED_CASES_SHA256);
  });

  it("holds each known difference with its test and its reason", () => {
    const actual = REAL_CATALOG.cases
      .filter((entry) => entry.group === "targeted-failures" || entry.group === "drift-failures")
      .map((entry) => [entry.id, entry.group, entry.file, entry.about, entry.waitsFor, entry.state]);
    expect(actual).toEqual(
      KNOWN_DIFFERENCES.map(([id, group, file, about, waitsFor]) => [
        id, group, file, about, waitsFor, "waits for the change of version",
      ]),
    );
  });

  it("never counts a known difference as passed", () => {
    for (const [id] of KNOWN_DIFFERENCES) {
      const entry = REAL_CATALOG.cases.find((c) => c.id === id)!;
      const run = readRun(enc(baseRun({
        case: id,
        kind: "fixture",
        by: entry.needs[0]!.by,
        on: { build: BUILD_A, host: "node 22, linux", standIns: ["fixtures"] },
        judged: { result: "passed", why: "reported passed" },
      })));
      expect(shows(REAL_CATALOG, entry, run)).toEqual({
        result: "unknown",
        why: "the case waits for the change of version",
      });
    }
  });

  it("never counts a known difference as a fault", () => {
    for (const [id] of KNOWN_DIFFERENCES) {
      const entry = REAL_CATALOG.cases.find((c) => c.id === id)!;
      const run = readRun(enc(baseRun({
        case: id,
        kind: "fixture",
        by: entry.needs[0]!.by,
        on: { build: BUILD_A, host: "node 22, linux", standIns: ["fixtures"] },
        judged: { result: "failed", why: "reported failed" },
      })));
      expect(shows(REAL_CATALOG, entry, run)).toEqual({
        result: "unknown",
        why: "the case waits for the change of version",
      });
    }
  });

  it("shows on the line of a known difference what differs", () => {
    const cov = coverage(REAL_CATALOG, [], [BUILD_A]);
    for (const [id, , , , waitsFor] of KNOWN_DIFFERENCES) {
      const line = cov.lines.find((l) => l.case === id);
      expect(line).toMatchObject({
        case: id,
        kind: "fixture",
        result: "not run",
        why: `waits for the change of version: ${waitsFor}`,
      });
    }
  });

  it("lists each replayed case of the Standard, and no other as replayed", () => {
    const src = readFileSync(join(REPO, "test/conformance/conformance.test.ts"), "utf8");
    const cut = src.slice(0, src.indexOf("const TODO_AREA_REASON"));
    const runnerIds = [...cut.matchAll(/^ {4}"([a-z0-9-]+)": (?:async )?\(/gm)].map((m) => m[1]).sort();
    const listedIds = REAL_CATALOG.cases
      .filter((c) => c.file === "test/conformance/conformance.test.ts" && c.state === "ready")
      .map((c) => c.id)
      .sort();
    expect(listedIds).toEqual(runnerIds);
  });

  it("expects one signed record from the side whose Vet failed the other", () => {
    const sellerCase = REAL_CATALOG.cases.find((c) => c.id === "seller-rejects-buyer-in-vet")!;
    const buyerCase = REAL_CATALOG.cases.find((c) => c.id === "buyer-rejects-seller-in-vet")!;
    expect(sellerCase.expect).toEqual([{ count: "vet record", by: "seller", exactly: 1 }]);
    expect(buyerCase.expect).toEqual([{ count: "vet record", by: "buyer", exactly: 1 }]);
  });

  it("does not pass an installed run of a credential case without its numbers", () => {
    const installedEntry = REAL_CATALOG.cases.find((c) => c.id === "credential-not-given-blocks-nothing")!;
    const installedRun = readRun(enc(baseRun({
      case: installedEntry.id,
      kind: "installed",
      by: "sdk-observer",
      watched: [],
      judged: { result: "passed", why: "as expected" },
    })));
    expect(shows(REAL_CATALOG, installedEntry, installedRun)).toEqual({
      result: "unknown",
      why: "credential call by buyer: not watched",
    });

    const fixtureEntry = REAL_CATALOG.cases.find((c) => c.id === "lei-not-in-register-fails")!;
    const fixtureRun = readRun(enc(baseRun({
      case: fixtureEntry.id,
      kind: "fixture",
      by: "lei-check",
      on: { build: BUILD_A, host: "node 22, linux", standIns: ["registry"] },
      watched: [],
      judged: { result: "passed", why: "as expected" },
    })));
    expect(shows(REAL_CATALOG, fixtureEntry, fixtureRun)).toEqual({
      result: "passed",
      why: "as expected",
    });
  });

  it("keeps credential-proof as a project rule for the six proof cases", () => {
    const rule = REAL_CATALOG.rules.find((r) => r.id === "credential-proof");
    expect(rule).toEqual({
      id: "credential-proof",
      text: "The proof behind a credential must cover that credential, on this chain, at one recent state signed by the current validators, and the reader checks it itself. A missing proof, or only a node's signature, is never a pass.",
      setBy: "project",
    });
    for (const id of [
      "proof-without-approval-bytes",
      "node-signature-without-proof",
      "proof-older-than-allowed-age",
      "proof-from-another-chain",
      "proof-mixes-two-states",
      "proof-from-outdated-validator-set",
    ]) {
      expect(REAL_CATALOG.cases.find((c) => c.id === id)?.rule).toBe("credential-proof");
    }
  });

  it("requires counted group numbers for an approval-page fixture run", () => {
    const entry = REAL_CATALOG.cases.find((c) => c.id === "payment-transfer-checked-against-text")!;
    const run = readRun(enc(baseRun({
      case: entry.id,
      kind: "fixture",
      by: "browser-checks",
      on: { build: BUILD_A, host: "node 22, linux", standIns: ["fixtures"] },
      watched: [],
      judged: { result: "passed", why: "as expected" },
    })));
    expect(shows(REAL_CATALOG, entry, run)).toEqual({
      result: "unknown",
      why: "other signature by buyer: not watched",
    });
  });

  it("keeps the counted numbers of purchase, own-list and approval-page", () => {
    const allEleven = (["buyer", "seller"] as const).flatMap((by) =>
      COUNTS.map((item) => ({ count: item, by })),
    );
    expect(REAL_CATALOG.groups.find((g) => g.id === "purchase")?.counted).toEqual(allEleven);
    expect(REAL_CATALOG.groups.find((g) => g.id === "own-list")?.counted).toEqual(allEleven);
    expect(REAL_CATALOG.groups.find((g) => g.id === "approval-page")?.counted).toEqual([
      { count: "other signature", by: "buyer" },
      { count: "write", by: "buyer" },
      { count: "payment", by: "buyer" },
    ]);
  });

  it("counts its totals from the list", () => {
    const raw = JSON.parse(Buffer.from(CATALOG_BYTES).toString("utf8")) as {
      cases: { needs: { kind: "fixture" | "installed" | "live" }[] }[];
    };
    const expected = { fixture: 0, installed: 0, live: 0 };
    for (const c of raw.cases) {
      for (const n of c.needs) expected[n.kind] += 1;
    }
    const cov = coverage(REAL_CATALOG, [], [BUILD_A]);
    expect(cov.totals).toEqual({
      fixture: { "not run": expected.fixture, passed: 0, failed: 0, unknown: 0 },
      installed: { "not run": expected.installed, passed: 0, failed: 0, unknown: 0 },
      live: { "not run": expected.live, passed: 0, failed: 0, unknown: 0 },
    });
  });
});

describe("refused lists", () => {
  it("refuses a list with a repeated member", () => {
    const text = JSON.stringify(smallCatalogData()).replace('"format":', '"cases":[],"cases":[], "format":');
    expect(() => readCatalog(Buffer.from(text, "utf8"))).toThrowError(RawJsonAdmissionError);
    try {
      readCatalog(Buffer.from(text, "utf8"));
    } catch (err) {
      expect((err as RawJsonAdmissionError).code).toBe("DUPLICATE-MEMBER");
    }
  });

  it("refuses a total written into the list", () => {
    const data = { ...smallCatalogData(), total: 3 };
    expectSchemaFailure(
      () => readCatalog(enc(data)),
      "$",
      "object with exactly the keys format, standardRevision, owners, rules, groups, cases, notListed",
    );
  });

  it("refuses an unknown state", () => {
    const data = smallCatalogData();
    (data.cases as Record<string, unknown>[])[0]!.state = "passed";
    expect(() => readCatalog(enc(data))).toThrowError(SchemaError);
    try {
      readCatalog(enc(data));
    } catch (err) {
      expect((err as SchemaError).path).toBe("$.cases[0].state");
    }
  });

  it("refuses a case listed twice", () => {
    const data = smallCatalogData();
    (data.cases as Record<string, unknown>[])[1]!.id = "c-buy";
    expectSchemaFailure(() => readCatalog(enc(data)), "$.cases[1].id", "an id used once");
  });

  it("refuses an owner listed twice", () => {
    const data = smallCatalogData();
    (data.owners as Record<string, unknown>[])[1]!.id = "owner-a";
    expectSchemaFailure(() => readCatalog(enc(data)), "$.owners[1].id", "an id used once");
  });

  it("refuses an unknown group", () => {
    const data = smallCatalogData();
    (data.cases as Record<string, unknown>[])[0]!.group = "zzz";
    expectSchemaFailure(() => readCatalog(enc(data)), "$.cases[0].group", "a listed group");
  });

  it("refuses an unknown rule", () => {
    const data = smallCatalogData();
    (data.cases as Record<string, unknown>[])[0]!.rule = "zzz";
    expectSchemaFailure(() => readCatalog(enc(data)), "$.cases[0].rule", "a listed rule");
  });

  it("refuses a case that nobody runs", () => {
    const data = smallCatalogData();
    (data.cases as Record<string, unknown>[])[0]!.needs = [];
    expectSchemaFailure(() => readCatalog(enc(data)), "$.cases[0].needs", "at least one owner who runs the case");
  });

  it("refuses a case with an unknown owner", () => {
    const data = smallCatalogData();
    (data.cases as Record<string, unknown>[])[0]!.needs = [{ kind: "installed", by: "zzz" }];
    expectSchemaFailure(() => readCatalog(enc(data)), "$.cases[0].needs[0].by", "a listed owner");
  });

  it("refuses an open case without a reason", () => {
    const data = smallCatalogData();
    delete (data.cases as Record<string, unknown>[])[2]!.waitsFor;
    expectSchemaFailure(() => readCatalog(enc(data)), "$.cases[2].waitsFor", "a reason exactly when the case is not ready");
  });

  it("refuses a ready case with an open reason", () => {
    const data = smallCatalogData();
    (data.cases as Record<string, unknown>[])[0]!.waitsFor = "not needed";
    expectSchemaFailure(() => readCatalog(enc(data)), "$.cases[0].waitsFor", "a reason exactly when the case is not ready");
  });

  it("refuses a missing list without an owner", () => {
    const data = smallCatalogData();
    data.notListed = [{ id: "gap-one", about: "Missing.", owner: "zzz", why: "not received" }];
    expectSchemaFailure(() => readCatalog(enc(data)), "$.notListed[0].owner", "a listed owner");
  });
});

describe("refused runs", () => {
  it("refuses a run that states its own number", () => {
    const data = { ...baseRun(), payments: 0 };
    expectSchemaFailure(
      () => readRun(enc(data)),
      "$",
      "object with exactly the keys format, catalog, case, kind, by, on, watched, seen, answers, judged?",
    );
  });

  it("refuses a live run without a chain", () => {
    const data = baseRun({
      kind: "live",
      on: { build: BUILD_A, host: "node 22, linux", packages: PKG, standIns: [] },
    });
    expectSchemaFailure(() => readRun(enc(data)), "$.on.chain", "the approved chain for a live run");
  });

  it("refuses a live run on another chain", () => {
    const data = baseRun({
      kind: "live",
      on: {
        build: BUILD_A,
        host: "node 22, linux",
        packages: PKG,
        chain: { identity: OTHER_CHAIN, block: 1, blockHash: REF_1 },
        standIns: [],
      },
    });
    expectSchemaFailure(() => readRun(enc(data)), "$.on.chain", "the approved chain for a live run");
  });

  it("refuses a live run with a stand-in", () => {
    const data = baseRun({
      kind: "live",
      on: {
        build: BUILD_A,
        host: "node 22, linux",
        packages: PKG,
        chain: { identity: TP1_APPROVED_CHAIN_IDENTITY, block: 1, blockHash: REF_1 },
        standIns: ["chain"],
      },
    });
    expectSchemaFailure(() => readRun(enc(data)), "$.on.standIns", "no stand-in in a live run");
  });

  it("refuses an installed run without its packages", () => {
    const data = baseRun({ on: { build: BUILD_A, host: "node 22, linux", standIns: ["chain"] } });
    expectSchemaFailure(() => readRun(enc(data)), "$.on.packages", "the packages that were installed");
  });

  it("refuses an installed run with an empty package list", () => {
    const data = baseRun({ on: { build: BUILD_A, host: "node 22, linux", packages: [], standIns: ["chain"] } });
    expectSchemaFailure(() => readRun(enc(data)), "$.on.packages", "the packages that were installed");
  });

  it("refuses a payment without an outcome", () => {
    const data = baseRun({ seen: [{ event: "payment", by: "buyer", happened: "yes" }] });
    expectSchemaFailure(() => readRun(enc(data)), "$.seen[0].committed", "an outcome for a write or a payment only");
  });

  it("refuses an outcome on a prompt", () => {
    const data = baseRun({ seen: [{ event: "prompt", by: "buyer", happened: "yes", committed: "no" }] });
    expectSchemaFailure(() => readRun(enc(data)), "$.seen[0].committed", "an outcome for a write or a payment only");
  });

  it("refuses a committed write that may not have been sent", () => {
    const data = baseRun({
      seen: [{ event: "write", by: "buyer", happened: "unknown", committed: "yes", comparedWith: REF_1 }],
    });
    expectSchemaFailure(() => readRun(enc(data)), "$.seen[0].happened", "yes for what was committed");
  });

  it("refuses a committed write that was not compared", () => {
    const data = baseRun({ seen: [{ event: "write", by: "buyer", happened: "yes", committed: "yes" }] });
    expectSchemaFailure(
      () => readRun(enc(data)),
      "$.seen[0].comparedWith",
      "the record that a committed effect was compared with",
    );
  });

  it("refuses a Vet record without its digest", () => {
    const data = baseRun({ seen: [{ event: "vet record", by: "seller", happened: "yes" }] });
    expectSchemaFailure(() => readRun(enc(data)), "$.seen[0].ref", "the digest of the Vet record");
  });
});

describe("counting", () => {
  const runWith = (
    watched: Record<string, unknown>[],
    seen: Record<string, unknown>[],
  ): Run => readRun(enc(baseRun({ watched, seen })));

  const qWatch = [{ event: "credential question", by: "buyer", how: "whole" }];
  const vWatch = [{ event: "vet record", by: "buyer", how: "whole" }];
  const pWatch = [{ event: "payment", by: "buyer", how: "whole" }];

  it("nothing seen in a whole watch is zero", () => {
    expect(count(runWith(qWatch, []), "credential question", "buyer")).toEqual({ known: true, n: 0 });
  });

  it("nothing seen without a watch is unknown", () => {
    const res = count(runWith([], []), "credential question", "buyer");
    expect(res).toEqual({ known: false, atLeast: 0, why: "not watched" });
    expect("atMost" in res).toBe(false);
  });

  it("nothing seen in a watch with a gap is unknown", () => {
    const res = count(runWith([{ event: "credential question", by: "buyer", how: "in part" }], []), "credential question", "buyer");
    expect(res).toEqual({ known: false, atLeast: 0, why: "watched only in part" });
  });

  it("one watch with a gap spoils a whole one", () => {
    const run = runWith(
      [
        { event: "credential question", by: "buyer", how: "whole" },
        { event: "credential question", by: "buyer", how: "in part" },
      ],
      [{ event: "credential question", by: "buyer", happened: "yes" }],
    );
    expect(count(run, "credential question", "buyer")).toEqual({
      known: false,
      atLeast: 1,
      why: "watched only in part",
    });
  });

  it("a question that may have been sent is none or one", () => {
    const run = runWith(qWatch, [{ event: "credential question", by: "buyer", happened: "unknown" }]);
    expect(count(run, "credential question", "buyer")).toEqual({
      known: false,
      atLeast: 0,
      atMost: 1,
      why: "an outcome or a job is not known",
    });
  });

  it("the same question twice is two", () => {
    const run = runWith(qWatch, [
      { event: "credential question", by: "buyer", happened: "yes" },
      { event: "credential question", by: "buyer", happened: "yes" },
    ]);
    expect(count(run, "credential question", "buyer")).toEqual({ known: true, n: 2 });
  });

  it("the same signed record twice is one", () => {
    const run = runWith(vWatch, [
      { event: "vet record", by: "buyer", happened: "yes", ref: REF_1 },
      { event: "vet record", by: "buyer", happened: "yes", ref: REF_1 },
    ]);
    expect(count(run, "vet record", "buyer")).toEqual({ known: true, n: 1 });
  });

  it("two different signed records are two", () => {
    const run = runWith(vWatch, [
      { event: "vet record", by: "buyer", happened: "yes", ref: REF_1 },
      { event: "vet record", by: "buyer", happened: "yes", ref: REF_2 },
    ]);
    expect(count(run, "vet record", "buyer")).toEqual({ known: true, n: 2 });
  });

  it("a record that was signed once or twice is one", () => {
    const run = runWith(vWatch, [
      { event: "vet record", by: "buyer", happened: "unknown", ref: REF_1 },
      { event: "vet record", by: "buyer", happened: "yes", ref: REF_1 },
    ]);
    expect(count(run, "vet record", "buyer")).toEqual({ known: true, n: 1 });
  });

  it("a record of the other side is not counted", () => {
    const run = runWith(vWatch, [{ event: "vet record", by: "seller", happened: "yes", ref: REF_1 }]);
    expect(count(run, "vet record", "buyer")).toEqual({ known: true, n: 0 });
  });

  it("a question of another job is not counted", () => {
    const run = runWith(qWatch, [
      { event: "credential question", by: "buyer", job: "j1", happened: "yes" },
      { event: "credential question", by: "buyer", job: "j2", happened: "yes" },
    ]);
    expect(count(run, "credential question", "buyer", "j1")).toEqual({ known: true, n: 1 });
  });

  it("a question without a job may belong to this one", () => {
    const run = runWith(qWatch, [
      { event: "credential question", by: "buyer", job: "j1", happened: "yes" },
      { event: "credential question", by: "buyer", happened: "yes" },
    ]);
    expect(count(run, "credential question", "buyer", "j1")).toEqual({
      known: false,
      atLeast: 1,
      atMost: 2,
      why: "an outcome or a job is not known",
    });
  });

  it("a payment that failed for good was sent", () => {
    const run = runWith(pWatch, [{ event: "payment", by: "buyer", happened: "yes", committed: "no" }]);
    expect(count(run, "payment", "buyer")).toEqual({ known: true, n: 1 });
  });

  it("a payment that failed for good is not committed", () => {
    const run = runWith(pWatch, [{ event: "payment", by: "buyer", happened: "yes", committed: "no" }]);
    expect(count(run, "committed payment", "buyer")).toEqual({ known: true, n: 0 });
  });

  it("a payment without a known end is unknown", () => {
    const run = runWith(pWatch, [{ event: "payment", by: "buyer", happened: "yes", committed: "unknown" }]);
    expect(count(run, "committed payment", "buyer")).toEqual({
      known: false,
      atLeast: 0,
      atMost: 1,
      why: "an outcome or a job is not known",
    });
  });

  it("a payment that may have been sent and never happened", () => {
    const run = runWith(pWatch, [{ event: "payment", by: "buyer", happened: "unknown", committed: "no" }]);
    expect(count(run, "payment", "buyer")).toEqual({
      known: false,
      atLeast: 0,
      atMost: 1,
      why: "an outcome or a job is not known",
    });
  });

  it("keeps the fee of a failed payment beside it", () => {
    const run = runWith(pWatch, [{ event: "payment", by: "buyer", happened: "yes", committed: "no", fee: "7" }]);
    expect(run.seen[0]?.fee).toBe("7");
  });
});

describe("one run", () => {
  const cat = smallCatalog();
  const cBuy = cat.cases.find((c) => c.id === "c-buy")!;
  const cVet = cat.cases.find((c) => c.id === "c-vet")!;
  const cOpen = cat.cases.find((c) => c.id === "c-open")!;

  const buyRun = (overrides: Record<string, unknown> = {}): Run => readRun(enc(baseRun({
    catalog: cat.digest,
    case: "c-buy",
    kind: "installed",
    by: "owner-a",
    watched: [...watchAll("buyer"), ...watchAll("seller")],
    ...overrides,
  })));

  const vetRun = (overrides: Record<string, unknown> = {}): Run => readRun(enc(baseRun({
    catalog: cat.digest,
    case: "c-vet",
    kind: "fixture",
    by: "owner-a",
    on: { build: BUILD_A, host: "node 22, linux", standIns: ["fixtures"] },
    watched: [{ event: "vet record", by: "seller", how: "whole" }],
    ...overrides,
  })));

  it("passes a judged run with every number known", () => {
    expect(shows(cat, cBuy, buyRun())).toEqual({ result: "passed", why: "ok" });
  });

  it("does not pass when one number is unknown", () => {
    expect(shows(cat, cBuy, buyRun({ watched: watchAll("buyer") }))).toEqual({
      result: "unknown",
      why: "payment by seller: not watched",
    });
  });

  it("does not pass without a judgement", () => {
    const data = baseRun({
      catalog: cat.digest,
      case: "c-buy",
      watched: [...watchAll("buyer"), ...watchAll("seller")],
    });
    delete data.judged;
    expect(shows(cat, cBuy, readRun(enc(data)))).toEqual({ result: "unknown", why: "not judged" });
  });

  it("does not pass a case that is still open", () => {
    const run = readRun(enc(baseRun({
      catalog: cat.digest,
      case: "c-open",
      kind: "fixture",
      by: "owner-b",
      on: { build: BUILD_A, host: "node 22, linux", standIns: ["fixtures"] },
    })));
    expect(shows(cat, cOpen, run)).toEqual({ result: "unknown", why: "the case waits for an answer" });
  });

  it("keeps a failure when a number is unknown", () => {
    expect(shows(cat, cBuy, buyRun({ watched: [], judged: { result: "failed", why: "bad" } }))).toEqual({
      result: "failed",
      why: "bad",
    });
  });

  it("shows one signed record after a failed Vet as passed", () => {
    const run = vetRun({ seen: [{ event: "vet record", by: "seller", happened: "yes", ref: REF_1 }] });
    expect(shows(cat, cVet, run)).toEqual({ result: "passed", why: "ok" });
  });

  it("shows no signed record after a failed Vet as failed", () => {
    expect(shows(cat, cVet, vetRun({ seen: [] })).result).toBe("failed");
  });

  it("shows two signed records after a failed Vet as failed", () => {
    const run = vetRun({
      seen: [
        { event: "vet record", by: "seller", happened: "yes", ref: REF_1 },
        { event: "vet record", by: "seller", happened: "yes", ref: REF_2 },
      ],
    });
    expect(shows(cat, cVet, run).result).toBe("failed");
  });

  it("does not take the record of the other side for it", () => {
    const run = vetRun({ seen: [{ event: "vet record", by: "buyer", happened: "yes", ref: REF_1 }] });
    expect(shows(cat, cVet, run).result).toBe("failed");
  });

  it("does not take an unwatched signature for it", () => {
    const run = vetRun({ watched: [], seen: [{ event: "vet record", by: "seller", happened: "yes", ref: REF_1 }] });
    expect(shows(cat, cVet, run).result).toBe("unknown");
  });

  it("fails on two signed records even in a watch with a gap", () => {
    const run = vetRun({
      watched: [{ event: "vet record", by: "seller", how: "in part" }],
      seen: [
        { event: "vet record", by: "seller", happened: "yes", ref: REF_1 },
        { event: "vet record", by: "seller", happened: "yes", ref: REF_2 },
      ],
    });
    expect(shows(cat, cVet, run).result).toBe("failed");
  });

  it("fails when fewer records are possible than expected", () => {
    const data = smallCatalogData();
    const cases = data.cases as { id: string; expect?: { count: Counted; by: "seller"; exactly: number }[] }[];
    cases[1]!.expect = [{ count: "vet record", by: "seller", exactly: 2 }];
    const twoExpected = readCatalog(enc(data));
    const entry = twoExpected.cases.find((c) => c.id === "c-vet")!;
    const run = vetRun({
      catalog: twoExpected.digest,
      seen: [{ event: "vet record", by: "seller", happened: "unknown", ref: REF_1 }],
    });
    expect(shows(twoExpected, entry, run).result).toBe("failed");
  });

  it("requires counted group numbers for installed runs but not fixture runs of the same credentials case", () => {
    const data = smallCatalogData();
    const groups = data.groups as { id: string; about: string; counted: { count: Counted; by: "buyer" | "seller" }[] }[];
    groups.push({ id: "credentials", about: "Credentials group.", counted: [{ count: "payment", by: "seller" }] });
    const cases = data.cases as { id: string; group: string; needs: { kind: string; by: string }[] }[];
    cases[0]!.group = "credentials";
    cases[0]!.needs = [{ kind: "fixture", by: "owner-a" }, { kind: "installed", by: "owner-a" }];
    const mixed = readCatalog(enc(data));
    const entry = mixed.cases.find((c) => c.id === "c-buy")!;

    const fixtureRun = readRun(enc(baseRun({
      catalog: mixed.digest,
      case: "c-buy",
      kind: "fixture",
      by: "owner-a",
      on: { build: BUILD_A, host: "node 22, linux", standIns: ["fixtures"] },
      watched: [],
    })));
    expect(shows(mixed, entry, fixtureRun)).toEqual({ result: "passed", why: "ok" });

    const installedRun = readRun(enc(baseRun({
      catalog: mixed.digest,
      case: "c-buy",
      kind: "installed",
      by: "owner-a",
      watched: [],
    })));
    expect(shows(mixed, entry, installedRun)).toEqual({
      result: "unknown",
      why: "payment by seller: not watched",
    });
  });
});

describe("all runs", () => {
  const cat = smallCatalog();
  const liveOn = {
    build: BUILD_A,
    host: "node 22, linux",
    packages: PKG,
    chain: { identity: TP1_APPROVED_CHAIN_IDENTITY, block: 12, blockHash: REF_1 },
    standIns: [],
  };

  const makeBuy = (kind: "fixture" | "installed" | "live", overrides: Record<string, unknown> = {}): Run =>
    readRun(enc(baseRun({
      catalog: cat.digest,
      case: "c-buy",
      kind,
      by: "owner-a",
      on: kind === "live" ? liveOn : kind === "fixture" ? { build: BUILD_A, host: "node 22, linux", standIns: ["fixtures"] } : { build: BUILD_A, host: "node 22, linux", packages: PKG, standIns: ["chain"] },
      watched: [...watchAll("buyer"), ...watchAll("seller")],
      ...overrides,
    })));

  it("requires counted group numbers for live runs", () => {
    const entry = cat.cases.find((c) => c.id === "c-buy")!;
    expect(shows(cat, entry, makeBuy("live", { watched: [] }))).toEqual({
      result: "unknown",
      why: "payment by seller: not watched",
    });
  });

  it("never shows a fixture run as a live or installed one", () => {
    const cov = coverage(cat, [makeBuy("fixture")], [BUILD_A]);
    expect(cov.lines.filter((l) => l.case === "c-buy").map((l) => l.result)).toEqual(["not run", "not run"]);
    expect(cov.leftOut).toHaveLength(1);
  });

  it("never shows an installed run as a live one", () => {
    const cov = coverage(cat, [makeBuy("installed")], [BUILD_A]);
    expect(cov.lines.find((l) => l.case === "c-buy" && l.kind === "installed")?.result).toBe("passed");
    expect(cov.lines.find((l) => l.case === "c-buy" && l.kind === "live")?.result).toBe("not run");
  });

  it("never shows a run by one owner as a run by another", () => {
    const data = smallCatalogData();
    (data.cases as { needs: { kind: string; by: string }[] }[])[0]!.needs = [
      { kind: "installed", by: "owner-a" },
      { kind: "installed", by: "owner-b" },
    ];
    const twoOwners = readCatalog(enc(data));
    const run = makeBuy("installed", { catalog: twoOwners.digest, by: "owner-a" });
    const cov = coverage(twoOwners, [run], [BUILD_A]);
    expect(cov.lines.find((l) => l.by === "owner-a")?.result).toBe("passed");
    expect(cov.lines.find((l) => l.by === "owner-b")?.result).toBe("not run");
  });

  it("shows on what a case was run", () => {
    const cov = coverage(cat, [makeBuy("live")], [BUILD_A]);
    expect(cov.lines.find((l) => l.case === "c-buy" && l.kind === "live")?.runs[0]?.on).toEqual(liveOn);
  });

  it("leaves out a run by someone else", () => {
    const cov = coverage(cat, [makeBuy("installed", { by: "owner-b" })], [BUILD_A]);
    expect(cov.leftOut[0]?.why).toBe("no case asks for this run");
  });

  it("leaves out a run on another build", () => {
    const run = makeBuy("installed", { on: { build: BUILD_B, host: "node 22, linux", packages: PKG, standIns: ["chain"] } });
    const cov = coverage(cat, [run], [BUILD_A]);
    expect(cov.leftOut[0]?.why).toBe("made on another build");
  });

  it("leaves out a run made for another list", () => {
    const cov = coverage(cat, [makeBuy("installed", { catalog: REF_2 })], [BUILD_A]);
    expect(cov.leftOut[0]?.why).toBe("made for another list");
  });

  it("lets the worst of several runs count", () => {
    const pass = makeBuy("installed");
    const fail = makeBuy("installed", { judged: { result: "failed", why: "f" } });
    const unk = makeBuy("installed", { judged: { result: "unknown", why: "u" } });
    expect(coverage(cat, [pass, fail, unk], [BUILD_A]).lines.find((l) => l.kind === "installed")?.result).toBe("failed");
    expect(coverage(cat, [pass, unk, pass], [BUILD_A]).lines.find((l) => l.kind === "installed")?.result).toBe("unknown");
  });

  it("keeps the totals of each kind apart", () => {
    const cov = coverage(cat, [makeBuy("installed"), makeBuy("live")], [BUILD_A]);
    expect(cov.totals).toEqual({
      fixture: { "not run": 2, passed: 0, failed: 0, unknown: 0 },
      installed: { "not run": 0, passed: 1, failed: 0, unknown: 0 },
      live: { "not run": 0, passed: 1, failed: 0, unknown: 0 },
    });
  });

  it("is complete only when every line passed and nothing is missing", () => {
    const onlyVet = (notListed: unknown[]) => {
      const data = smallCatalogData();
      data.cases = [(data.cases as unknown[])[1]!];
      data.notListed = notListed;
      return readCatalog(enc(data));
    };
    const vetPass = (c: Catalog) => readRun(enc(baseRun({
      catalog: c.digest,
      case: "c-vet",
      kind: "fixture",
      by: "owner-a",
      on: { build: BUILD_A, host: "node 22, linux", standIns: ["fixtures"] },
      watched: [{ event: "vet record", by: "seller", how: "whole" }],
      seen: [{ event: "vet record", by: "seller", happened: "yes", ref: REF_1 }],
    })));

    const c1 = onlyVet([]);
    expect(coverage(c1, [vetPass(c1)], [BUILD_A]).complete).toBe(true);

    const c2 = onlyVet([]);
    expect(coverage(c2, [], [BUILD_A]).complete).toBe(false);

    const c3 = onlyVet([{ id: "owned", about: "Owned.", owner: "owner-a", why: "kept by its owner" }]);
    expect(coverage(c3, [vetPass(c3)], [BUILD_A]).complete).toBe(true);

    const c4 = onlyVet([{ id: "missing", about: "Missing.", owner: "owner-a", why: "not received" }]);
    expect(coverage(c4, [vetPass(c4)], [BUILD_A]).complete).toBe(false);
  });

  it("is complete although a known difference still waits", () => {
    const data = smallCatalogData();
    data.cases = [
      (data.cases as unknown[])[1]!,
      {
        id: "c-drift",
        group: "vet",
        rule: "rule-a",
        state: "waits for the change of version",
        waitsFor: "Newer draft differs.",
        needs: [{ kind: "fixture", by: "owner-a" }],
      },
    ];
    const c = readCatalog(enc(data));
    const run = readRun(enc(baseRun({
      catalog: c.digest,
      case: "c-vet",
      kind: "fixture",
      by: "owner-a",
      on: { build: BUILD_A, host: "node 22, linux", standIns: ["fixtures"] },
      watched: [{ event: "vet record", by: "seller", how: "whole" }],
      seen: [{ event: "vet record", by: "seller", happened: "yes", ref: REF_1 }],
    })));
    expect(coverage(c, [run], [BUILD_A]).complete).toBe(true);
  });
});
