import { sha256Hex } from "../../../src/canonical/hash.js";
import { admitRawJson } from "../../../src/canonical/rawJson.js";
import {
  array, hash, integer, literal, object, oneOf, optional, parse, SchemaError, string, type Infer,
} from "../../../src/internal/schema.js";
import { TP1_APPROVED_CHAIN_IDENTITY } from "../../../src/wire/node-endpoint.js";

/**
 * fixture: prepared inputs, also when the installed package runs inside one test process with stand-ins beneath it.
 * installed: the packed packages in their own processes. live: the public testnet.
 */
export const KINDS = ["fixture", "installed", "live"] as const;
export const PARTIES = ["buyer", "seller", "other"] as const;
/**
 * "ready" is the only state in which a case can pass. Every other state says why it cannot pass yet. A case that
 * "waits for the change of version" gives another result on a newer draft of the Standard only. It is not a fault.
 */
export const STATES = [
  "ready", "waits for words", "waits for a ruling", "waits for an answer", "waits for the change of version",
  "no runner", "expected to fail",
] as const;
/**
 * What a run can show. A credential call is one call to the reader of credentials; a credential question is one request
 * for a credential or its proof that left the process, below every retry and redirect. A vet record is by the side that ran the Vet.
 */
export const EVENTS = [
  "credential call", "credential question", "challenge", "prompt", "vet record", "other signature", "write", "payment",
  "delivery", "restart",
] as const;
/** What can be counted. A sent write or payment and a committed one are two different numbers. */
export const COUNTS = [
  "credential call", "credential question", "challenge", "prompt", "vet record", "other signature", "write", "payment",
  "delivery", "committed write", "committed payment",
] as const;
export type Counted = (typeof COUNTS)[number];

const text = string({ nonEmpty: true });
const id = string({ pattern: /^[a-z0-9]+(-[a-z0-9]+)*$/ });

const catalogSchema = object({
  format: literal("dacs-acceptance-cases/v1"),
  standardRevision: string({ pattern: /^[0-9a-f]{40}$/ }),
  owners: array(object({ id, about: text })),
  rules: array(object({
    id, text, setBy: oneOf(["project", "standard", "project, differs from the standard"]), section: optional(text),
  })),
  /** `counted`: the numbers that must be known before a case of this group can pass (skipped for fixture runs in `own-list` and `credentials`). */
  groups: array(object({ id, about: text, counted: array(object({ count: oneOf(COUNTS), by: oneOf(PARTIES) })) })),
  cases: array(object({
    id, group: id, rule: id, state: oneOf(STATES), waitsFor: optional(text), about: optional(text), file: optional(text),
    needs: array(object({ kind: oneOf(KINDS), by: id })),
    expect: optional(array(object({ count: oneOf(COUNTS), by: oneOf(PARTIES), exactly: integer({ min: 0 }) }))),
  })),
  notListed: array(object({
    id, about: text, owner: id, why: oneOf(["not received", "not in the checkout", "kept by its owner"]),
  })),
});
export type Catalog = Infer<typeof catalogSchema> & { readonly digest: string };
export type Case = Catalog["cases"][number];

const runSchema = object({
  format: literal("dacs-acceptance-run/v1"),
  catalog: hash(),
  case: id,
  kind: oneOf(KINDS),
  by: id,
  on: object({
    build: string({ pattern: /^[0-9a-f]{40}$/ }),
    host: text,
    packages: optional(array(object({ name: text, sha256: hash() }))),
    chain: optional(object({ identity: hash(), block: integer({ min: 0 }), blockHash: hash() })),
    standIns: array(text),
  }),
  /** "whole": every process of that party, from before the first step until after the last one. */
  watched: array(object({ event: oneOf(EVENTS), by: oneOf(PARTIES), how: oneOf(["whole", "in part"]) })),
  /**
   * In the order seen, repeats included. An event without a job could belong to any job. The `ref` of a Vet record is
   * its `contentHash`, which leaves the signature out, so it is known before the record is signed.
   */
  seen: array(object({
    event: oneOf(EVENTS), by: oneOf(PARTIES), job: optional(text), happened: oneOf(["yes", "unknown"]),
    ref: optional(hash()),
    committed: optional(oneOf(["yes", "no", "unknown"])), comparedWith: optional(hash()),
    fee: optional(string({ pattern: /^(0|[1-9][0-9]*)$/ })),
  })),
  /** What the SDK itself answered at the end of each job, in its own words. */
  answers: array(object({
    job: text, by: oneOf(PARTIES), status: text, kind: optional(text), cause: optional(text), nextStep: optional(text),
  })),
  judged: optional(object({ result: oneOf(["passed", "failed", "unknown"]), why: text })),
});
export type Run = Infer<typeof runSchema> & { readonly digest: string };

function uniqueIds(items: readonly { readonly id: string }[], field: string): Set<string> {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (seen.has(item.id)) throw new SchemaError(`$.${field}[${i}].id`, "an id used once");
    seen.add(item.id);
  }
  return seen;
}

export function readCatalog(bytes: Uint8Array): Catalog {
  const data = parse(catalogSchema, admitRawJson(bytes));
  const owners = uniqueIds(data.owners, "owners");
  const rules = uniqueIds(data.rules, "rules");
  const groups = uniqueIds(data.groups, "groups");
  uniqueIds(data.cases, "cases");
  uniqueIds(data.notListed, "notListed");

  for (let i = 0; i < data.cases.length; i += 1) {
    const entry = data.cases[i]!;
    if (!groups.has(entry.group)) throw new SchemaError(`$.cases[${i}].group`, "a listed group");
    if (!rules.has(entry.rule)) throw new SchemaError(`$.cases[${i}].rule`, "a listed rule");
    if (entry.needs.length === 0) throw new SchemaError(`$.cases[${i}].needs`, "at least one owner who runs the case");
    for (let n = 0; n < entry.needs.length; n += 1) {
      if (!owners.has(entry.needs[n]!.by)) throw new SchemaError(`$.cases[${i}].needs[${n}].by`, "a listed owner");
    }
    if ((entry.state === "ready") === (entry.waitsFor !== undefined)) {
      throw new SchemaError(`$.cases[${i}].waitsFor`, "a reason exactly when the case is not ready");
    }
  }
  for (let i = 0; i < data.notListed.length; i += 1) {
    if (!owners.has(data.notListed[i]!.owner)) throw new SchemaError(`$.notListed[${i}].owner`, "a listed owner");
  }
  return Object.freeze({ ...data, digest: sha256Hex(bytes) });
}

export function readRun(bytes: Uint8Array): Run {
  const data = parse(runSchema, admitRawJson(bytes));
  if (data.kind === "live" && data.on.chain?.identity !== TP1_APPROVED_CHAIN_IDENTITY) {
    throw new SchemaError("$.on.chain", "the approved chain for a live run");
  }
  if (data.kind === "live" && data.on.standIns.length > 0) {
    throw new SchemaError("$.on.standIns", "no stand-in in a live run");
  }
  if (data.kind !== "fixture" && (data.on.packages === undefined || data.on.packages.length === 0)) {
    throw new SchemaError("$.on.packages", "the packages that were installed");
  }
  for (let i = 0; i < data.seen.length; i += 1) {
    const item = data.seen[i]!;
    const isEffect = item.event === "write" || item.event === "payment";
    if (isEffect !== (item.committed !== undefined)) {
      throw new SchemaError(`$.seen[${i}].committed`, "an outcome for a write or a payment only");
    }
    if (item.committed === "yes" && item.happened !== "yes") {
      throw new SchemaError(`$.seen[${i}].happened`, "yes for what was committed");
    }
    if ((item.committed === "yes") !== (item.comparedWith !== undefined)) {
      throw new SchemaError(`$.seen[${i}].comparedWith`, "the record that a committed effect was compared with");
    }
    if (item.event === "vet record" && item.ref === undefined) {
      throw new SchemaError(`$.seen[${i}].ref`, "the digest of the Vet record");
    }
  }
  return Object.freeze({ ...data, digest: sha256Hex(bytes) });
}

export type Count =
  | { readonly known: true; readonly n: number }
  | { readonly known: false; readonly atLeast: number; readonly atMost?: number; readonly why: string };

/** How often `what` happened, for one job or for the whole run. Two copies of one signed Vet record count once. */
export function count(run: Run, what: Counted, by: Run["seen"][number]["by"], job?: string): Count {
  const isCommitted = what === "committed write" || what === "committed payment";
  const event = what === "committed write" ? "write" : what === "committed payment" ? "payment" : what;
  const watches = run.watched.filter((w) => w.event === event && w.by === by);
  const whole = watches.length > 0 && watches.every((w) => w.how === "whole");

  let sure = 0;
  let unsure = 0;
  if (event === "vet record") {
    const byRef = new Map<string, boolean>();
    for (const item of run.seen) {
      if (item.event !== event || item.by !== by) continue;
      if (job !== undefined && item.job !== undefined && item.job !== job) continue;
      const outcome = item.happened;
      const ref = item.ref!;
      const itemSure = outcome === "yes" && (job === undefined || item.job !== undefined);
      byRef.set(ref, (byRef.get(ref) ?? false) || itemSure);
    }
    for (const isSure of byRef.values()) {
      if (isSure) sure += 1;
      else unsure += 1;
    }
  } else {
    for (const item of run.seen) {
      if (item.event !== event || item.by !== by) continue;
      if (job !== undefined && item.job !== undefined && item.job !== job) continue;
      const outcome = isCommitted ? item.committed! : item.happened;
      if (outcome === "no") continue;
      if (outcome === "yes" && (job === undefined || item.job !== undefined)) sure += 1;
      else unsure += 1;
    }
  }

  if (watches.length === 0) return { known: false, atLeast: sure, why: "not watched" };
  if (!whole) return { known: false, atLeast: sure, why: "watched only in part" };
  if (unsure > 0) return { known: false, atLeast: sure, atMost: sure + unsure, why: "an outcome or a job is not known" };
  return { known: true, n: sure };
}

export type Result = "not run" | "passed" | "failed" | "unknown";
export type Shown = { readonly result: Exclude<Result, "not run">; readonly why: string };

/** What one run shows for its case. The written verdict can be lowered here, never raised. */
export function shows(catalog: Catalog, entry: Case, run: Run): Shown {
  const expected = entry.expect ?? [];
  for (const exp of expected) {
    const c = count(run, exp.count, exp.by);
    const mismatch = c.known
      ? c.n !== exp.exactly
      : c.atLeast > exp.exactly || (c.atMost !== undefined && c.atMost < exp.exactly);
    if (mismatch) {
      const seen = c.known ? String(c.n) : c.atMost === undefined ? `at least ${c.atLeast}` : `${c.atLeast} to ${c.atMost}`;
      return { result: "failed", why: `${exp.count} by ${exp.by}: expected ${exp.exactly}, saw ${seen}` };
    }
  }
  if (run.judged?.result === "failed" && entry.state !== "waits for the change of version") {
    return { result: "failed", why: run.judged.why };
  }
  if (entry.state !== "ready") {
    return { result: "unknown", why: `the case ${entry.state}` };
  }
  if (run.judged === undefined) {
    return { result: "unknown", why: "not judged" };
  }
  const group = catalog.groups.find((g) => g.id === entry.group);
  const skipGroupCounts =
    run.kind === "fixture" && (entry.group === "own-list" || entry.group === "credentials");
  const groupCounts = skipGroupCounts ? [] : (group?.counted ?? []);
  for (const req of [...expected, ...groupCounts]) {
    const c = count(run, req.count, req.by);
    if (!c.known) return { result: "unknown", why: `${req.count} by ${req.by}: ${c.why}` };
  }
  return { result: run.judged.result, why: run.judged.why };
}

export type Line = {
  readonly case: string;
  readonly kind: (typeof KINDS)[number];
  readonly by: string;
  readonly result: Result;
  readonly why: string;
  readonly runs: readonly { readonly digest: string; readonly on: Run["on"] }[];
};
export type Coverage = {
  readonly lines: readonly Line[];
  /** For each kind on its own. There is no sum over kinds. */
  readonly totals: Readonly<Record<(typeof KINDS)[number], Readonly<Record<Result, number>>>>;
  readonly leftOut: readonly { readonly run: string; readonly why: string }[];
  readonly missing: readonly string[];
  readonly complete: boolean;
};

const WORST_RANK: Record<Exclude<Result, "not run">, number> = { passed: 0, unknown: 1, failed: 2 };

/** One line for each case and each run it needs. `builds` are the exact commits under judgement. */
export function coverage(catalog: Catalog, runs: readonly Run[], builds: readonly string[]): Coverage {
  const buildSet = new Set(builds);
  const casesById = new Map(catalog.cases.map((c) => [c.id, c]));
  const leftOut: { run: string; why: string }[] = [];
  const grouped = new Map<string, Run[]>();

  for (const run of runs) {
    if (run.catalog !== catalog.digest) {
      leftOut.push({ run: run.digest, why: "made for another list" });
      continue;
    }
    if (!buildSet.has(run.on.build)) {
      leftOut.push({ run: run.digest, why: "made on another build" });
      continue;
    }
    const entry = casesById.get(run.case);
    if (!entry || !entry.needs.some((n) => n.kind === run.kind && n.by === run.by)) {
      leftOut.push({ run: run.digest, why: "no case asks for this run" });
      continue;
    }
    const key = `${run.case}\0${run.kind}\0${run.by}`;
    const list = grouped.get(key);
    if (list) list.push(run);
    else grouped.set(key, [run]);
  }

  const lines: Line[] = [];
  const totals: Record<(typeof KINDS)[number], Record<Result, number>> = {
    fixture: { "not run": 0, passed: 0, failed: 0, unknown: 0 },
    installed: { "not run": 0, passed: 0, failed: 0, unknown: 0 },
    live: { "not run": 0, passed: 0, failed: 0, unknown: 0 },
  };

  for (const entry of catalog.cases) {
    for (const need of entry.needs) {
      const matched = grouped.get(`${entry.id}\0${need.kind}\0${need.by}`) ?? [];
      if (matched.length === 0) {
        const why = entry.state === "ready" ? "not run" : `${entry.state}: ${entry.waitsFor ?? ""}`;
        lines.push({ case: entry.id, kind: need.kind, by: need.by, result: "not run", why, runs: [] });
        totals[need.kind]["not run"] += 1;
        continue;
      }
      let worst = shows(catalog, entry, matched[0]!);
      for (let i = 1; i < matched.length; i += 1) {
        const next = shows(catalog, entry, matched[i]!);
        if (WORST_RANK[next.result] > WORST_RANK[worst.result]) worst = next;
      }
      lines.push({
        case: entry.id,
        kind: need.kind,
        by: need.by,
        result: worst.result,
        why: worst.why,
        runs: matched.map((r) => ({ digest: r.digest, on: r.on })),
      });
      totals[need.kind][worst.result] += 1;
    }
  }

  const missing = catalog.notListed
    .filter((item) => item.why === "not received" || item.why === "not in the checkout")
    .map((item) => item.id);
  const complete = missing.length === 0 && lines.every(
    (line) => line.result === "passed" || casesById.get(line.case)?.state === "waits for the change of version",
  );

  return { lines, totals, leftOut, missing, complete };
}
