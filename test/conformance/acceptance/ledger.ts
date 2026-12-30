import {
  closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { resolve, sep } from "node:path";
import { sha256Hex } from "../../../src/canonical/hash.js";
import { deepFreeze } from "../../../src/internal/deepFreeze.js";
import { readRun, type Catalog, type Case, type Run } from "./trace.js";

/** Maximum byte size of one serialized acceptance run record. */
export const MAX_RUN_BYTES = 1_048_576;

/** Exact refusal words for append-only run ledger operations. */
export const LEDGER_REFUSALS = [
  "ledger-path-unsafe",
  "ledger-oversized",
  "ledger-invalid-run",
  "ledger-catalog-mismatch",
  "ledger-case-unknown",
  "ledger-append-conflict",
  "ledger-unreadable",
] as const;
export type LedgerRefusal = (typeof LEDGER_REFUSALS)[number];

/** Raised when a run cannot be encoded or appended; never echoes rejected input bytes. */
export class LedgerError extends Error {
  constructor(readonly reason: LedgerRefusal, message: string) {
    super(message);
    this.name = "LedgerError";
  }
}

export interface LedgerEntry { readonly file: string; readonly digest: string; readonly run: Run }
export interface LedgerUnreadable { readonly file: string; readonly reason: LedgerRefusal }
export interface LedgerRead { readonly entries: readonly LedgerEntry[]; readonly unreadable: readonly LedgerUnreadable[] }
export type ReportOutcome = "passed" | "failed" | "skipped" | "todo" | "cancelled";
/** `title` is the test's own name, without the names of its suites. A runner may know more outcomes than the five. */
export interface TestReportRow { readonly file: string; readonly title: string; readonly outcome: ReportOutcome | (string & {}) }
export interface ReportContext {
  readonly catalog: Catalog; readonly build: string; readonly host: string; readonly by: string;
  readonly kind: Run["kind"]; readonly standIns: readonly string[]; readonly packages?: Run["on"]["packages"];
}

/** Explicit title map for repository tests whose title does not start with the case id. */
export const REPORT_TITLE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "happy-path-agreement-accepted": "AgreementDocument: validator accepts the fixture — PINNED VECTOR DEBT: pre-B.1 non-ULID jobId",
});

function assertSafeDir(dir: string): string {
  const resolved = resolve(dir);
  let stat;
  try { stat = lstatSync(resolved); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return resolved;
    throw new LedgerError("ledger-path-unsafe", "cannot inspect ledger directory");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new LedgerError("ledger-path-unsafe", "ledger path must be a real directory");
  return resolved;
}

/** The one file name of a run; it changes with every byte of the content. */
function fileNameOf(run: Run): string {
  return `${run.case}--${run.kind}--${run.by}--${run.digest.slice(0, 16)}.json`;
}

/** Serializes and validates a run record, refusing oversized or invalid records before any write. */
export function encodeRun(run: Omit<Run, "digest">): { readonly bytes: Uint8Array; readonly parsed: Run } {
  const bytes = Buffer.from(JSON.stringify(run), "utf8");
  if (bytes.byteLength > MAX_RUN_BYTES) throw new LedgerError("ledger-oversized", "run exceeds byte limit");
  let parsed: Run | null = null;
  try { parsed = readRun(bytes); } catch { /* validated below */ }
  if (parsed === null) throw new LedgerError("ledger-invalid-run", "run failed schema validation");
  return { bytes, parsed };
}

/** Atomically appends one validated run record to the content-addressed ledger directory. */
export function appendRun(dir: string, catalog: Catalog, run: Omit<Run, "digest">): LedgerEntry {
  const root = assertSafeDir(dir);
  const { bytes, parsed } = encodeRun(run);
  if (parsed.catalog !== catalog.digest) throw new LedgerError("ledger-catalog-mismatch", "run targets another catalog");
  if (!catalog.cases.some((c) => c.id === parsed.case)) throw new LedgerError("ledger-case-unknown", "run names an unlisted case");
  mkdirSync(root, { recursive: true });
  const file = fileNameOf(parsed);
  const target = resolve(root, file);
  if (!target.startsWith(`${root}${sep}`)) throw new LedgerError("ledger-path-unsafe", "resolved file escapes ledger directory");
  const tmp = resolve(root, `.${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`);
  let fd = -1;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    try {
      linkSync(tmp, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new LedgerError("ledger-append-conflict", "failed to commit ledger file");
      const existing = readFileSync(target);
      if (sha256Hex(existing) !== parsed.digest) throw new LedgerError("ledger-append-conflict", "existing ledger entry has different bytes");
    }
  } finally {
    if (fd !== -1) closeSync(fd);
    try { unlinkSync(tmp); } catch { /* temporary file already cleaned up */ }
  }
  let directory: number;
  try { directory = openSync(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY); } catch {
    throw new LedgerError("ledger-append-conflict", "failed to sync ledger directory");
  }
  try { fsyncSync(directory); } catch {
    throw new LedgerError("ledger-append-conflict", "failed to sync ledger directory");
  } finally { closeSync(directory); }
  return deepFreeze({ file, digest: parsed.digest, run: parsed });
}

/** Reads every entry in a ledger directory; unreadable, changed, symlinked or invalid files are reported, never dropped. */
export function readLedger(dir: string): LedgerRead {
  const root = assertSafeDir(dir);
  let names: string[];
  try { names = readdirSync(root).filter((n) => n.endsWith(".json")).sort((a, b) => a.localeCompare(b)); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return deepFreeze({ entries: [], unreadable: [] });
    throw new LedgerError("ledger-unreadable", "cannot list ledger directory");
  }
  const entries: LedgerEntry[] = [];
  const unreadable: LedgerUnreadable[] = [];
  for (const file of names) {
    const full = resolve(root, file);
    let stat;
    try { stat = lstatSync(full); } catch { unreadable.push({ file, reason: "ledger-unreadable" }); continue; }
    if (stat.isSymbolicLink() || !stat.isFile()) { unreadable.push({ file, reason: "ledger-path-unsafe" }); continue; }
    if (stat.size > MAX_RUN_BYTES) { unreadable.push({ file, reason: "ledger-oversized" }); continue; }
    try {
      const parsed = readRun(readFileSync(full));
      if (file !== fileNameOf(parsed)) { unreadable.push({ file, reason: "ledger-append-conflict" }); continue; }
      entries.push({ file, digest: parsed.digest, run: parsed });
    } catch {
      unreadable.push({ file, reason: "ledger-unreadable" });
    }
  }
  return deepFreeze({ entries, unreadable });
}

function matchesCaseTitle(title: string, caseId: string): boolean {
  const normalized = title.trim().toLowerCase();
  const alias = REPORT_TITLE_ALIASES[caseId];
  if (alias !== undefined && normalized === alias.trim().toLowerCase()) return true;
  const id = caseId.toLowerCase();
  if (normalized === id) return true;
  if (!normalized.startsWith(id)) return false;
  const next = normalized[id.length]!;
  return next === ":" || next === "—" || /\s/.test(next);
}

/** Reason recorded when more than one report row matches a case without any failing row. */
export const DUPLICATE_REPORT_ROW_WHY = "more than one matching report row";

/** Builds a run record from test-runner outcome rows. Only a single "passed" row passes; skipped, todo, cancelled, unreported, duplicate and unknown outcomes never do. */
export function runFromReport(context: ReportContext, entry: Case, rows: readonly TestReportRow[]): Omit<Run, "digest"> {
  const matched = rows.filter((row) => (entry.file === undefined || row.file === entry.file) && matchesCaseTitle(row.title, entry.id));
  const build = (result: "passed" | "failed" | "unknown", why: string): Omit<Run, "digest"> => deepFreeze({
    format: "dacs-acceptance-run/v1",
    catalog: context.catalog.digest,
    case: entry.id,
    kind: context.kind,
    by: context.by,
    on: {
      build: context.build,
      host: context.host,
      ...(context.packages ? { packages: context.packages } : {}),
      standIns: [...context.standIns],
    },
    watched: [],
    seen: [],
    answers: [],
    judged: { result, why },
  });
  if (matched.length === 0) return build("unknown", "not reported");
  if (matched.some((r) => r.outcome === "failed")) return build("failed", "test failed");
  if (matched.length > 1) return build("unknown", DUPLICATE_REPORT_ROW_WHY);
  if (matched.some((r) => r.outcome === "cancelled")) return build("unknown", "cancelled");
  if (matched.some((r) => r.outcome === "skipped")) return build("unknown", "skipped");
  if (matched.some((r) => r.outcome === "todo")) return build("unknown", "todo");
  if (matched.some((r) => r.outcome !== "passed")) return build("unknown", "outcome not known");
  return build("passed", "reported passed");
}
