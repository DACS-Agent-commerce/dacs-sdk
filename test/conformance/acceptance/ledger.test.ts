import { fsyncSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { EVENTS, readCatalog, readRun, type Catalog, type Case, type Run } from "./trace.js";
import {
  appendRun, DUPLICATE_REPORT_ROW_WHY, encodeRun, LedgerError, MAX_RUN_BYTES, readLedger, REPORT_TITLE_ALIASES,
  runFromReport, type TestReportRow,
} from "./ledger.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync), linkSync: vi.fn(fs.linkSync), readdirSync: vi.fn(fs.readdirSync) };
});

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_CATALOG = readCatalog(new Uint8Array(readFileSync(join(HERE, "catalog.json"))));

function reportTitleOf(entry: Case, aliases: Readonly<Record<string, string>> = REPORT_TITLE_ALIASES): string {
  return aliases[entry.id] ?? entry.id;
}

function titleMatchesCase(title: string, caseId: string, aliases: Readonly<Record<string, string>>): boolean {
  const normalized = title.trim().toLowerCase();
  const alias = aliases[caseId];
  if (alias !== undefined && normalized === alias.trim().toLowerCase()) return true;
  const id = caseId.toLowerCase();
  if (normalized === id) return true;
  if (!normalized.startsWith(id)) return false;
  const next = normalized[id.length]!;
  return next === ":" || next === "—" || /\s/.test(next);
}

function findFilelessTitleCollisions(
  cases: readonly Case[],
  aliases: Readonly<Record<string, string>> = REPORT_TITLE_ALIASES,
): readonly (readonly [string, string])[] {
  const fileless = cases.filter((c) => c.file === undefined);
  const collisions: [string, string][] = [];
  for (let i = 0; i < fileless.length; i += 1) {
    const a = fileless[i]!;
    const aTitle = reportTitleOf(a, aliases);
    for (let j = i + 1; j < fileless.length; j += 1) {
      const b = fileless[j]!;
      const bTitle = reportTitleOf(b, aliases);
      if (aTitle === bTitle || titleMatchesCase(aTitle, b.id, aliases) || titleMatchesCase(bTitle, a.id, aliases)) {
        collisions.push([a.id, b.id]);
      }
    }
  }
  return collisions;
}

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

  it("syncs the file before publication and the directory afterwards", () => {
    const dir = tempDir();
    try {
      const syncs = vi.mocked(fsyncSync).mockClear(), links = vi.mocked(linkSync).mockClear();
      const entry = appendRun(dir, catalog, withoutDigest(makeRun(catalog)));
      const [publish] = links.mock.invocationCallOrder;
      expect(syncs.mock.invocationCallOrder[0]).toBeLessThan(publish!);
      expect(syncs.mock.invocationCallOrder[1]).toBeGreaterThan(publish!);
      expect(readdirSync(dir)).toEqual([entry.file]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reports publication and listing errors and rejects directories named as runs", () => {
    const dir = tempDir();
    try {
      vi.mocked(linkSync).mockImplementationOnce(() => { throw new Error("link unavailable"); });
      expectLedgerError(() => appendRun(dir, catalog, withoutDigest(makeRun(catalog))), "ledger-append-conflict");
      vi.mocked(readdirSync).mockImplementationOnce(() => { throw new Error("listing unavailable"); });
      expectLedgerError(() => readLedger(dir), "ledger-unreadable");
      mkdirSync(join(dir, "run.json"));
      expect(readLedger(dir).unreadable).toEqual([{ file: "run.json", reason: "ledger-path-unsafe" }]);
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
      expectLedgerError(() => appendRun(link, catalog, withoutDigest(makeRun(catalog))), "ledger-path-unsafe");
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

  it("keeps a snapshot of the caller's stand-ins", () => {
    const standIns = ["buyer"];
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns };
    const run = runFromReport(ctx, catalog.cases[0]!, []);
    standIns.push("seller");
    expect(run.on.standIns).toEqual(["buyer"]);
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
      { file: "a.test.ts", title: "buy-ok", outcome: "pending" },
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

  it("returns unknown with duplicate reason when a case without a file matches more than one non-failed row", () => {
    const entry = catalog.cases.find((c) => c.id === "buy-ok")!;
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const cases: readonly (readonly [string, string])[] = [
      ["passed", "passed"],
      ["passed", "skipped"],
      ["passed", "cancelled"],
      ["passed", "todo"],
      ["passed", "pending"],
      ["skipped", "cancelled"],
    ];
    for (const [first, second] of cases) {
      const acrossFiles = runFromReport(ctx, entry, [
        { file: "a.test.ts", title: "buy-ok", outcome: first },
        { file: "b.test.ts", title: "buy-ok", outcome: second },
      ]);
      expect(acrossFiles.judged).toEqual({ result: "unknown", why: DUPLICATE_REPORT_ROW_WHY });
      const sameFile = runFromReport(ctx, entry, [
        { file: "a.test.ts", title: "buy-ok first", outcome: first },
        { file: "a.test.ts", title: "buy-ok second", outcome: second },
      ]);
      expect(sameFile.judged).toEqual({ result: "unknown", why: DUPLICATE_REPORT_ROW_WHY });
    }
    const withFailure = runFromReport(ctx, entry, [
      { file: "a.test.ts", title: "buy-ok", outcome: "passed" },
      { file: "b.test.ts", title: "buy-ok", outcome: "failed" },
    ]);
    expect(withFailure.judged).toEqual({ result: "failed", why: "test failed" });
  });

  it("returns unknown with duplicate reason when a case with a file matches more than one row in that file", () => {
    const entry = { ...catalog.cases.find((c) => c.id === "buy-ok")!, file: "test/conformance/conformance.test.ts" };
    const ctx = { catalog, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const bothPassed = runFromReport(ctx, entry, [
      { file: "test/conformance/conformance.test.ts", title: "buy-ok", outcome: "passed" },
      { file: "test/conformance/conformance.test.ts", title: "buy-ok", outcome: "passed" },
    ]);
    expect(bothPassed.judged).toEqual({ result: "unknown", why: DUPLICATE_REPORT_ROW_WHY });
    const passedAndSkipped = runFromReport(ctx, entry, [
      { file: "test/conformance/conformance.test.ts", title: "buy-ok", outcome: "passed" },
      { file: "test/conformance/conformance.test.ts", title: "buy-ok", outcome: "skipped" },
    ]);
    expect(passedAndSkipped.judged).toEqual({ result: "unknown", why: DUPLICATE_REPORT_ROW_WHY });
    const passedAndFailed = runFromReport(ctx, entry, [
      { file: "test/conformance/conformance.test.ts", title: "buy-ok", outcome: "passed" },
      { file: "test/conformance/conformance.test.ts", title: "buy-ok", outcome: "failed" },
    ]);
    expect(passedAndFailed.judged).toEqual({ result: "failed", why: "test failed" });
    const otherFileCopy = runFromReport(ctx, entry, [
      { file: "test/conformance/conformance.test.ts", title: "buy-ok", outcome: "passed" },
      { file: "test/other/other.test.ts", title: "buy-ok", outcome: "passed" },
    ]);
    expect(otherFileCopy.judged).toEqual({ result: "passed", why: "reported passed" });
  });

  it("judges every catalog case on synthetic once, twice and empty reports", () => {
    const ctx = { catalog: REAL_CATALOG, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const onceRows: TestReportRow[] = REAL_CATALOG.cases.map((entry) => ({
      file: entry.file ?? "unlisted-report.test.ts",
      title: reportTitleOf(entry),
      outcome: "passed",
    }));
    const twicePassedRows: TestReportRow[] = REAL_CATALOG.cases.flatMap((entry) => [
      { file: entry.file ?? "first-report.test.ts", title: reportTitleOf(entry), outcome: "passed" },
      { file: entry.file ?? "second-report.test.ts", title: reportTitleOf(entry), outcome: "passed" },
    ]);
    const twiceSkippedRows: TestReportRow[] = REAL_CATALOG.cases.flatMap((entry) => [
      { file: entry.file ?? "first-report.test.ts", title: reportTitleOf(entry), outcome: "passed" },
      { file: entry.file ?? "second-report.test.ts", title: reportTitleOf(entry), outcome: "skipped" },
    ]);
    const twiceFailedRows: TestReportRow[] = REAL_CATALOG.cases.flatMap((entry) => [
      { file: entry.file ?? "first-report.test.ts", title: reportTitleOf(entry), outcome: "passed" },
      { file: entry.file ?? "second-report.test.ts", title: reportTitleOf(entry), outcome: "failed" },
    ]);
    expect(REAL_CATALOG.cases.length).toBeGreaterThan(0);
    for (const entry of REAL_CATALOG.cases) {
      expect(runFromReport(ctx, entry, onceRows).judged, `once:${entry.id}`).toEqual({ result: "passed", why: "reported passed" });
      expect(runFromReport(ctx, entry, twicePassedRows).judged, `twice-passed:${entry.id}`).toEqual({ result: "unknown", why: DUPLICATE_REPORT_ROW_WHY });
      expect(runFromReport(ctx, entry, twiceSkippedRows).judged, `twice-skipped:${entry.id}`).toEqual({ result: "unknown", why: DUPLICATE_REPORT_ROW_WHY });
      expect(runFromReport(ctx, entry, twiceFailedRows).judged, `twice-failed:${entry.id}`).toEqual({ result: "failed", why: "test failed" });
      expect(runFromReport(ctx, entry, []).judged, `none:${entry.id}`).toEqual({ result: "unknown", why: "not reported" });
    }
  });

  it("matches case and whitespace title variants alongside a passing row over every catalog case", () => {
    const ctx = { catalog: REAL_CATALOG, build: BUILD, host: "node 22", by: "case-list", kind: "fixture" as const, standIns: [] };
    const variants: readonly { readonly name: string; readonly makeTitle: (entry: Case) => string }[] = [
      { name: "upper", makeTitle: (entry) => reportTitleOf(entry).toUpperCase() },
      { name: "spaces", makeTitle: (entry) => ` ${reportTitleOf(entry)} ` },
      { name: "outer-tabs", makeTitle: (entry) => `\t${reportTitleOf(entry)}\n` },
      { name: "tab-suffix", makeTitle: (entry) => `${entry.id}\tdetail` },
    ];
    for (const variant of variants) {
      const passedRows: TestReportRow[] = REAL_CATALOG.cases.flatMap((entry) => [
        { file: entry.file ?? "first-report.test.ts", title: reportTitleOf(entry), outcome: "passed" },
        { file: entry.file ?? "second-report.test.ts", title: variant.makeTitle(entry), outcome: "passed" },
      ]);
      const failedRows: TestReportRow[] = REAL_CATALOG.cases.flatMap((entry) => [
        { file: entry.file ?? "first-report.test.ts", title: reportTitleOf(entry), outcome: "passed" },
        { file: entry.file ?? "second-report.test.ts", title: variant.makeTitle(entry), outcome: "failed" },
      ]);
      for (const entry of REAL_CATALOG.cases) {
        expect(
          runFromReport(ctx, entry, passedRows).judged,
          `${variant.name}-passed:${entry.id}`,
        ).toEqual({ result: "unknown", why: DUPLICATE_REPORT_ROW_WHY });
        expect(
          runFromReport(ctx, entry, failedRows).judged,
          `${variant.name}-failed:${entry.id}`,
        ).toEqual({ result: "failed", why: "test failed" });
      }
    }
  });

  it("has no two fileless catalog cases that can match the same report title", () => {
    expect(findFilelessTitleCollisions(REAL_CATALOG.cases)).toEqual([]);
    const base = catalog.cases.find((c) => c.id === "buy-ok")!;
    const exactAlias: Case = { ...base, id: "buy-second" };
    expect(findFilelessTitleCollisions([base, exactAlias], { "buy-second": "buy-ok" })).toEqual([["buy-ok", "buy-second"]]);
    const prefixed: Case = { ...base, id: "buy-second" };
    expect(findFilelessTitleCollisions([base, prefixed], { "buy-second": "buy-ok details" })).toEqual([["buy-ok", "buy-second"]]);
  });
});
