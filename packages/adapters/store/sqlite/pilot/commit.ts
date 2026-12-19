import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

// The workspace targets Node versions that predate the built-in SQLite types.
type Row = Record<string, unknown>;
type Value = string | number;
interface Database {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): {
    get(...values: Value[]): Row | undefined;
    all(...values: Value[]): Row[];
    run(...values: Value[]): { changes: number };
  };
}

type Slot = { rev: number; holder: string; generation: number };
type Claim = {
  requestKey: string; inputDigest: string; stream: string; expectedHeadRev: number | null;
  headTail: string; ticket: string; resource: string; expectedResource: Slot | null; newHolder: string;
};
type Observation = { right: unknown; resource: string; generation: number; id: string; body: string };
type Result =
  | { kind: "fresh"; rev: number; resourceRev: number; generation: number; right: Right }
  | { kind: "blocked"; reason: "ticket-unavailable" }
  | { kind: "duplicate" } | { kind: "conflict" } | { kind: "stale" } | { kind: "stale-fence" };

const counters = new WeakMap<Database, string>();
const busyTimeoutMs = 5000;
const unavailable = { kind: "blocked", reason: "ticket-unavailable" } as const;

function revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new TypeError("invalid revision");
  return value;
}

function checkStrings(...values: unknown[]) {
  for (const value of values) {
    if (typeof value !== "string" || !value) throw new TypeError("expected nonempty string");
  }
}

// SQLite binds text as UTF-8. Escape lone surrogates and the first code point
// after their range so distinct strings keep their order under binary collation.
function encode(value: string): string {
  return value.replace(/[\ud800-\ue000]/gu, unit => "\ue000" + unit.charCodeAt(0).toString(16));
}

function publish(counter: string, seq: number) {
  const pending = counter + ".tmp";
  const file = openSync(pending, "wx");
  try {
    writeFileSync(file, String(seq));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(pending, counter);
  const directory = openSync(dirname(counter), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function requireWrite(result: { changes: number }) {
  if (result.changes !== 1) throw new Error("expected one pilot row to change");
}

function highWater(db: Database, counter: string, initialize: boolean) {
  if (existsSync(counter + ".tmp")) throw new Error("restored-file");
  if (initialize && !existsSync(counter) && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
    db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
    publish(counter, 0);
    return 0;
  }
  try {
    const rows = db.prepare("SELECT seq FROM pilot_meta").all();
    const seq = revision(rows[0]?.seq);
    if (rows.length === 1 && readFileSync(counter, "utf8") === String(seq)) return seq;
  } catch (cause) {
    throw new Error("restored-file", { cause });
  }
  throw new Error("restored-file");
}

type Outcome = Result | { kind: "ok" | "seeded" | "observed" };

// Keep the lock through publication and COMMIT. A failed COMMIT never rewinds the sidecar.
function locked<const T extends Outcome>(db: Database, action: (seq: number) => T, initialize = false): T {
  const counter = counters.get(db);
  if (!counter) throw new Error("closed pilot");
  db.exec("BEGIN IMMEDIATE");
  try {
    const seq = highWater(db, counter, initialize);
    const result = action(seq);
    if (result.kind === "fresh" || result.kind === "seeded" || result.kind === "observed") {
      const next = revision(seq + 1);
      requireWrite(db.prepare("UPDATE pilot_meta SET seq=?").run(next));
      publish(counter, next);
    } else if (result.kind !== "ok") {
      db.exec("ROLLBACK");
      return result;
    }
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* SQLite can roll back automatically. */ }
    throw error;
  }
}

/** Opens a temporary pilot or throws if SQLite or its counter cannot be verified. */
export function openPilot(path: string): Database {
  const { DatabaseSync }: { DatabaseSync: new (path: string) => Database } = createRequire(import.meta.url)("node:sqlite");
  const file = resolve(path);
  const initialize = !existsSync(file);
  const db = new DatabaseSync(file);
  counters.set(db, file + ".highwater");
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL`);
    locked(db, () => ({ kind: "ok" }), initialize);
    return db;
  } catch (error) {
    closePilot(db);
    throw error;
  }
}

/** Ends a session and invalidates its rights. Propagates SQLite close errors. */
export function closePilot(db: Database): void {
  counters.delete(db);
  db.close();
}

/** Seeds one synthetic ticket. Invalid IDs, duplicates and storage failures throw. */
export function seedTicket(db: Database, ticket: string): void {
  checkStrings(ticket);
  locked(db, () => {
    requireWrite(db.prepare("INSERT INTO tickets(ticket, consumed_at) VALUES (?, NULL)").run(encode(ticket)));
    return { kind: "seeded" };
  });
}

// Read text as bytes because SQLite's Node text conversion can stop at an embedded NUL.
function decode(value: unknown): string {
  if (!(value instanceof Uint8Array)) throw new TypeError("invalid stored text");
  return Buffer.from(value).toString().replace(/\ue000([a-f0-9]{4})/gu,
    (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function slot(db: Database, resource: string): Slot | null {
  const row = db.prepare("SELECT rev, CAST(holder AS BLOB) AS holder, generation FROM resources WHERE resource=?").get(encode(resource));
  return row ? { rev: revision(row.rev), holder: decode(row.holder), generation: revision(row.generation) } : null;
}

class Right {
  #grant: { db: Database; resource: string; slot: Slot };

  constructor(db: Database, resource: string, current: Slot) {
    this.#grant = { db, resource, slot: current };
  }

  static permits(db: Database, { right, resource, generation }: Observation) {
    if (typeof right !== "object" || !right || !(#grant in right)) return false;
    const grant = right.#grant;
    if (db !== grant.db || resource !== grant.resource || generation !== grant.slot.generation) return false;
    const current = slot(db, resource);
    return current?.rev === grant.slot.rev && current.holder === grant.slot.holder && current.generation === generation;
  }
}

function claimSlot(db: Database, { resource, expectedResource: prior, newHolder }: Claim) {
  if (prior === null) {
    return db.prepare(`INSERT INTO resources(resource, rev, holder, generation)
      VALUES (?, 1, ?, 1) ON CONFLICT(resource) DO NOTHING`).run(encode(resource), encode(newHolder)).changes;
  }
  return db.prepare(`UPDATE resources SET rev=rev+1, holder=?, generation=generation+1
    WHERE resource=? AND rev=? AND holder=? AND generation=?`)
    .run(encode(newHolder), encode(resource), prior.rev, encode(prior.holder), prior.generation).changes;
}

function advanceHead(db: Database, { stream, expectedHeadRev, headTail }: Claim) {
  if (expectedHeadRev === null) {
    return db.prepare(`INSERT INTO heads(stream, rev, tail) VALUES (?, 1, ?)
      ON CONFLICT(stream) DO NOTHING`).run(encode(stream), encode(headTail)).changes;
  }
  return db.prepare("UPDATE heads SET rev=rev+1, tail=? WHERE stream=? AND rev=?")
    .run(encode(headTail), encode(stream), expectedHeadRev).changes;
}

function validate(tx: Claim) {
  if (Object.keys(tx).length !== 9) throw new TypeError("invalid claim");
  checkStrings(tx.requestKey, tx.inputDigest, tx.stream, tx.headTail, tx.ticket, tx.resource, tx.newHolder);
  if (tx.expectedHeadRev !== null) revision(tx.expectedHeadRev);
  const prior = tx.expectedResource;
  if (prior !== null) {
    if (Object.keys(prior).length !== 3 || prior.holder === tx.newHolder) throw new TypeError("invalid transfer");
    checkStrings(prior.holder);
    revision(prior.rev);
    revision(prior.generation);
  }
}

/** Claims or transfers a slot. Only a fresh result grants a right. Invalid claims and storage failures throw. */
export function commit(db: Database, tx: Claim): Result {
  validate(tx);
  const { stream, expectedHeadRev, resource } = tx;
  const requestKey = encode(tx.requestKey);
  const inputDigest = encode(tx.inputDigest);
  const ticket = encode(tx.ticket);
  return locked(db, (seq): Result => {
    const request = db.prepare("SELECT input_digest=? AS matches FROM requests WHERE key=?").get(inputDigest, requestKey);
    if (request) return request.matches === 1 ? { kind: "duplicate" } : { kind: "conflict" };
    const head = db.prepare("SELECT rev FROM heads WHERE stream=?").get(encode(stream));
    if ((head ? head.rev : null) !== expectedHeadRev) return { kind: "stale" };
    if (!db.prepare("SELECT 1 FROM tickets WHERE ticket=? AND consumed_at IS NULL").get(ticket)) return unavailable;
    if (claimSlot(db, tx) !== 1) return { kind: "stale-fence" };
    const spent = db.prepare("UPDATE tickets SET consumed_at=? WHERE ticket=? AND consumed_at IS NULL").run(seq + 1, ticket);
    if (spent.changes !== 1) return unavailable;
    requireWrite(db.prepare("INSERT INTO requests(key, input_digest) VALUES (?, ?)").run(requestKey, inputDigest));
    if (advanceHead(db, tx) !== 1) return { kind: "stale" };
    const current = slot(db, resource);
    if (!current) throw new Error("missing claimed slot");
    return { kind: "fresh", rev: revision((expectedHeadRev ?? 0) + 1), resourceRev: current.rev,
      generation: current.generation, right: new Right(db, resource, current) };
  });
}

/** Transfers a held slot with the same results as commit. A missing predecessor also throws. */
export function take(db: Database, tx: Claim): Result {
  if (tx.expectedResource === null) throw new TypeError("missing predecessor");
  return commit(db, tx);
}

/** Reads the verified snapshot without granting authority. Invalid IDs and storage failures throw. */
export function readRecovery(db: Database, resource: string) {
  checkStrings(resource);
  return locked(db, highWater => {
    const head = db.prepare(`SELECT CAST(stream AS BLOB) AS name, rev, CAST(tail AS BLOB) AS tail
      FROM heads ORDER BY stream`)
      .all().map(row => ({ stream: decode(row.name), rev: revision(row.rev), tail: decode(row.tail) }));
    const observations = db.prepare(`SELECT generation, CAST(id AS BLOB) AS entry, CAST(body AS BLOB) AS body
      FROM observations WHERE resource=? ORDER BY generation, id`).all(encode(resource))
      .map(row => ({ generation: revision(row.generation), id: decode(row.entry), body: decode(row.body) }));
    return { kind: "ok", resource: slot(db, resource), head, observations, highWater };
  });
}

/** Records evidence with a current right or returns stale-fence. Invalid fields and storage failures throw. */
export function appendObservation(db: Database, entry: Observation) {
  const { resource, generation, id, body } = entry;
  checkStrings(resource, id, body);
  revision(generation);
  return locked(db, () => {
    if (!Right.permits(db, entry)) return { kind: "stale-fence" };
    requireWrite(db.prepare("INSERT INTO observations(resource, generation, id, body) VALUES (?, ?, ?, ?)")
      .run(encode(resource), generation, encode(id), encode(body)));
    return { kind: "observed" };
  });
}
