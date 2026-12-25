import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EVENTS, readCatalog, readRun, type Catalog, type Run } from "./trace.js";
import { appendRun, encodeRun, LedgerError, MAX_RUN_BYTES, readLedger, REPORT_TITLE_ALIASES, runFromReport } from "./ledger.js";

const BUILD = "a".repeat(40);
const OTHER_HASH = "b".repeat(64);
const VET_REF_BUYER = "1".repeat(64);
const VET_REF_SELLER = "2".repeat(64);
const CMP_HASH = "4".repeat(64);
const PKG = [{ name: "@kynesyslabs/dacs", sha256: "5".repeat(64) }];

function makeCatalog(): Catalog {
  const raw = {
    format: "dacs-acceptance-cases/v1",
    standardRevision: "d".repeat(40),
    owners: [{ id: "sdk-observer", about: "observer" }, { id: "case-list", about: "list" }],
    rules: [{ id: "buy-rule", text: "buy rule", setBy: "project" }],
    groups: [
      {
        id: "purchase",
        about: "purchase cases",
        counted: [
          "credential call", "credential question", "challenge", "prompt", "vet record",
          "other signature", "write", "payment", "delivery", "committed write", "committed payment",
        ].flatMap((c) => [{ count: c, by: "buyer" }, { count: c, by: "seller" }]),
      },
      { id: "standard", about: "standard cases", counted: [] },
    ],
    cases: [
      { id: "buy-ok", group: "purchase", rule: "buy-rule", state: "ready", needs: [{ kind: "installed", by: "sdk-observer" }] },
      { id: "happy-path-agreement-accepted", group: "standard", rule: "buy-rule", state: "expected to fail", waitsFor: "older job id", needs: [{ kind: "fixture", by: "case-list" }] },
    ],
    notListed: [],
  };
  return readCatalog(Buffer.from(JSON.stringify(raw), "utf8"));
}

const fullWatch = () =>
  EVENTS.filter((e) => e !== "restart").flatMap((event) => [
    { event, by: "buyer" as const, how: "whole" as const },
    { event, by: "seller" as const, how: "whole" as const },
  ]);

function goodSeen(job = "j1"): Run["seen"][number][] {
  return [
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "challenge", by: "seller", job, happened: "yes" },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "other signature", by: "buyer", job, happened: "yes" },
    { event: "credential call", by: "seller", job, happened: "yes" },
    { event: "credential question", by: "seller", job, happened: "yes" },
    { event: "vet record", by: "seller", job, happened: "yes", ref: VET_REF_SELLER },
    { event: "write", by: "seller", job, happened: "yes", committed: "yes", comparedWith: CMP_HASH },
    { event: "challenge", by: "buyer", job, happened: "yes" },
    { event: "other signature", by: "seller", job, happened: "yes" },
    { event: "credential call", by: "buyer", job, happened: "yes" },
    { event: "credential question", by: "buyer", job, happened: "yes" },
    { event: "credential question", by: "buyer", job, happened: "yes" },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "vet record", by: "buyer", job, happened: "yes", ref: VET_REF_BUYER },
    { event: "write", by: "buyer", job, happened: "yes", committed: "yes", comparedWith: CMP_HASH },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "other signature", by: "buyer", job, happened: "yes" },
    { event: "write", by: "buyer", job, happened: "yes", committed: "yes", comparedWith: CMP_HASH },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "prompt", by: "buyer", job, happened: "yes" },
    { event: "other signature", by: "buyer", job, happened: "yes" },
    { event: "payment", by: "buyer", job, happened: "yes", committed: "yes", comparedWith: CMP_HASH },
    { event: "delivery", by: "seller", job, happened: "yes" },
  ];
}

function makeRawRun(catalog: Catalog, overrides: Partial<Omit<Run, "digest">> = {}): Omit<Run, "digest"> {
  return {
    format: "dacs-acceptance-run/v1",
    catalog: catalog.digest,
    case: "buy-ok",
    kind: "installed",
    by: "sdk-observer",
    on: { build: BUILD, host: "node 22, linux", packages: PKG, standIns: ["node"] },
    watched: fullWatch(),
    seen: goodSeen(),
    answers: [{ job: "j1", by: "buyer", status: "bought" }],
    ...overrides,
  };
}

function makeRun(catalog: Catalog, overrides: Partial<Omit<Run, "digest">> = {}): Run {
  return readRun(Buffer.from(JSON.stringify(makeRawRun(catalog, overrides)), "utf8"));
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "dacs-ledger-test-"));
}

function withoutDigest(run: Run): Omit<Run, "digest"> {
  const { digest, ...rest } = run;
  void digest;
  return rest;
}

function expectLedgerError(fn: () => unknown, reason: LedgerError["reason"], forbidText?: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LedgerError);
  expect((caught as LedgerError).reason).toBe(reason);
  if (forbidText !== undefined) expect((caught as LedgerError).message).not.toContain(forbidText);
}

describe("acceptance ledger", () => {
  const catalog = makeCatalog();

  it("encodes and appends a valid run, then reads it back with the same digest", () => {
    const dir = tempDir();
    try {
      const rawRun = withoutDigest(makeRun(catalog));
      const entry = appendRun(dir, catalog, rawRun);
      const read = readLedger(dir);
      expect(read.unreadable).toHaveLength(0);
      expect(read.entries).toHaveLength(1);
      expect(read.entries[0]!.digest).toBe(entry.digest);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("refuses to encode a run larger than one mebibyte", () => {
    const rawRun = makeRawRun(catalog, {
      answers: [{ job: "j1", by: "buyer", status: "x".repeat(MAX_RUN_BYTES) }],
    });
    expectLedgerError(() => encodeRun(rawRun), "ledger-oversized");
  });

  it("refuses a run that fails strict schema validation without echoing input", () => {
    const secret = "UNIQUE-BAD-HOST-TOKEN-999";
    const rawRun = makeRawRun(catalog, {
      on: { build: "not-hex", host: secret, packages: PKG, standIns: [] },
    });
    expectLedgerError(() => encodeRun(rawRun), "ledger-invalid-run", secret);
  });

  it("refuses to append a run built for another catalog digest", () => {
    const dir = tempDir();
    try {
      const rawRun = withoutDigest(makeRun(catalog, { catalog: OTHER_HASH }));
      expectLedgerError(() => appendRun(dir, catalog, rawRun), "ledger-catalog-mismatch");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("refuses to append a run naming an unlisted case", () => {
    const dir = tempDir();
    try {
      const rawRun = withoutDigest(makeRun(catalog, { case: "not-in-list" }));
      expectLedgerError(() => appendRun(dir, catalog, rawRun), "ledger-case-unknown");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("refuses a ledger directory that is a symlink", () => {
    const dir = tempDir();
    const link = `${dir}-link`;
    try {
      symlinkSync(dir, link);
      expectLedgerError(() => readLedger(link), "ledger-path-unsafe");
    } finally { rmSync(link, { force: true }); rmSync(dir, { recursive: true, force: true }); }
  });

  it("coalesces an identical run appended twice and refuses conflicting bytes at the same path", () => {
    const dir = tempDir();
    try {
      const rawRun = withoutDigest(makeRun(catalog));
      const first = appendRun(dir, catalog, rawRun);
      const second = appendRun(dir, catalog, rawRun);
      expect(second.digest).toBe(first.digest);
      writeFileSync(join(dir, first.file), "{\"corrupted\":true}");
      expectLedgerError(() => appendRun(dir, catalog, rawRun), "ledger-append-conflict");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reports an unreadable ledger file instead of counting zero", () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "broken.json"), "{not-valid-json");
      const read = readLedger(dir);
      expect(read.entries).toHaveLength(0);
      expect(read.unreadable).toEqual([{ file: "broken.json", reason: "ledger-unreadable" }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reports an oversized ledger file instead of reading it", () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "huge.json"), "x".repeat(MAX_RUN_BYTES + 1));
      const read = readLedger(dir);
      expect(read.entries).toHaveLength(0);
      expect(read.unreadable).toEqual([{ file: "huge.json", reason: "ledger-oversized" }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reports a ledger file whose content was changed after it was saved", () => {
    const dir = tempDir();
    try {
      const rawRun = withoutDigest(makeRun(catalog, { judged: { result: "failed", why: "two payments" } }));
      const { file } = appendRun(dir, catalog, rawRun);
      writeFileSync(join(dir, file), readFileSync(join(dir, file), "utf8").replace('"result":"failed"', '"result":"passed"'));
      const read = readLedger(dir);
      expect(read.unreadable).toEqual([{ file, reason: "ledger-append-conflict" }]);
      expect(read.entries).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reports a symlinked entry inside the ledger directory as unsafe", () => {
    const dir = tempDir();
    const outside = join(tmpdir(), `outside-${process.pid}-${Date.now()}.json`);
    try {
      writeFileSync(outside, "{}");
      symlinkSync(outside, join(dir, "escape.json"));
      const read = readLedger(dir);
      expect(read.unreadable).toEqual([{ file: "escape.json", reason: "ledger-path-unsafe" }]);
    } finally { rmSync(outside, { force: true }); rmSync(dir, { recursive: true, force: true }); }
  });

  it("never passes a skipped, todo, cancelled or unreported test in runFromReport", () => {
    const entry = catalog.cases.find((c) => c.id === "buy-ok")!;
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    expect(runFromReport(ctx, entry, []).judged).toEqual({ result: "unknown", why: "not reported" });
    expect(runFromReport(ctx, entry, [{ file: "a.test.ts", title: "buy-ok runs", outcome: "cancelled" }]).judged).toEqual({ result: "unknown", why: "cancelled" });
    expect(runFromReport(ctx, entry, [{ file: "a.test.ts", title: "buy-ok runs", outcome: "skipped" }]).judged).toEqual({ result: "unknown", why: "skipped" });
    expect(runFromReport(ctx, entry, [{ file: "a.test.ts", title: "buy-ok runs", outcome: "todo" }]).judged).toEqual({ result: "unknown", why: "todo" });
  });

  it("never passes an outcome word that is not known", () => {
    const entry = catalog.cases.find((c) => c.id === "buy-ok")!;
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const run = runFromReport(ctx, entry, [
      { file: "a.test.ts", title: "buy-ok first", outcome: "passed" },
      { file: "a.test.ts", title: "buy-ok second", outcome: "pending" },
    ]);
    expect(run.judged).toEqual({ result: "unknown", why: "outcome not known" });
  });

  it("marks a failed test report row as failed even alongside a passing row", () => {
    const entry = catalog.cases.find((c) => c.id === "buy-ok")!;
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const run = runFromReport(ctx, entry, [
      { file: "a.test.ts", title: "buy-ok first", outcome: "passed" },
      { file: "a.test.ts", title: "buy-ok second", outcome: "failed" },
    ]);
    expect(run.judged).toEqual({ result: "failed", why: "test failed" });
  });

  it("matches the aliased title for happy-path-agreement-accepted", () => {
    const entry = catalog.cases.find((c) => c.id === "happy-path-agreement-accepted")!;
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const run = runFromReport(ctx, entry, [
      { file: "test/artifacts/artifacts.test.ts", title: REPORT_TITLE_ALIASES["happy-path-agreement-accepted"]!, outcome: "passed" },
    ]);
    expect(run.judged).toEqual({ result: "passed", why: "reported passed" });
  });

  it("counts a report row only from the listed file path", () => {
    const entry = { ...catalog.cases.find((c) => c.id === "buy-ok")!, file: "test/conformance/conformance.test.ts" };
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const otherFile = runFromReport(ctx, entry, [
      { file: "test/canonical/decimal.test.ts", title: "buy-ok runs", outcome: "passed" },
    ]);
    expect(otherFile.judged).toEqual({ result: "unknown", why: "not reported" });
    const absPath = runFromReport(ctx, entry, [
      { file: "/repo/test/conformance/conformance.test.ts", title: "buy-ok runs", outcome: "passed" },
    ]);
    expect(absPath.judged).toEqual({ result: "unknown", why: "not reported" });
    const sameFile = runFromReport(ctx, entry, [
      { file: "test/conformance/conformance.test.ts", title: "buy-ok runs", outcome: "passed" },
    ]);
    expect(sameFile.judged).toEqual({ result: "passed", why: "reported passed" });
  });

  it("does not match a title that begins with the case id without a separator", () => {
    const entry = { ...catalog.cases.find((c) => c.id === "buy-ok")!, id: "seller-off-list-after-payment" };
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const run = runFromReport(ctx, entry, [
      { file: "a.test.ts", title: "seller-off-list-after-payment-served", outcome: "passed" },
    ]);
    expect(run.judged).toEqual({ result: "unknown", why: "not reported" });
  });

  it("marks a case failed when both skipped and failed rows are present", () => {
    const entry = catalog.cases.find((c) => c.id === "buy-ok")!;
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const run = runFromReport(ctx, entry, [
      { file: "a.test.ts", title: "buy-ok first", outcome: "skipped" },
      { file: "a.test.ts", title: "buy-ok second", outcome: "failed" },
    ]);
    expect(run.judged).toEqual({ result: "failed", why: "test failed" });
  });
});
