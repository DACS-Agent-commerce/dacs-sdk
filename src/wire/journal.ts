// The seller's request journal: the only store seller admission reserves effects in.
//
// A journal a host supplies cannot be shown to survive a restart from inside one process, so the wire takes none. It ships this one: a local directory, shared by
// every worker on the host, in which each file is written under a temporary name, synced, and published with link() (atomic, and exclusive: of workers racing on
// one name exactly one publishes it), and the directory synced before the call returns. No other user can rename or replace the directory or any directory above
// it, so the path cannot be swapped under a publish. Each effect is a durable state machine keyed by its operation (one per seller, job and route, derived here
// from those three, never from a request body). The first attempt records the operation's binding (profile, buyer and Agreement hash); every later request must
// carry the same one. A verified mismatch gives peer_operation_mismatch (409).
//   no attempt         -> attempt 0 is published: "new" (run the effect)
//   attempt n live     -> "pending" (seller_effect_pending, 503: the same signed request is now refused as peer_request_replayed; sign a new one with a new nonce)
//   attempt n ended    -> attempt n+1 is published: "recover" (an earlier attempt may have acted: reconcile first)
//   outcome published  -> "completed" (re-sign the stored outcome; no effect)
// Attempt n ends once. completeWireEffect publishes the outcome or null. A retry can publish a superseded end after lease expiry, and the seller
// can do so for a retained payment on proof of holder exit. The first end stands. Attempt n+1 follows only an end with no outcome, and the outcome
// only after the attempt's own end, so a superseded attempt never records one and no attempt starts after it. An attempt is issued only if its lease still runs
// when its publication is done. A mismatch verified during the initial read precedes nonce publication. Other read errors are
// reported after publication. A worker that loses the first publication race also publishes its key. Key reuse at publication
// gives peer_request_replayed (409).
// Nothing here is ever pruned. Keep every k- and o- file. Only tmp- and probe- files a crash left may be deleted, with every worker
// stopped (docs/dacs-seller-http-v1.md, step 3).
import { randomBytes } from "node:crypto";
import { selectedRig } from "../internal/rig-context.js";
import { readEvidence, stampEvidence } from "../internal/rig-evidence.js";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync, readSync, realpathSync, statfsSync, unlinkSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { qualifyJournalRestart } from "./journalRestart.js";

import { sha256Hex } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import { isCanonicalJobId } from "../negotiate/jobId.js";
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_HTTP_ROUTES } from "./routes.js";
import { readOrderJson, fail, hasKeys, isClaim, isHash, isRecord, isUint, ownedFields, uncurry, type JsonRecord } from "./validate.js";
import { deepFreeze } from "../internal/deepFreeze.js";

/** The outcome an effect handler answered with: what a repeat of its operation is answered with again. */
export interface WireEffectOutcome {
  /** The HTTP status signWireResponse signed, 200-599. */
  readonly status: number;
  /** The exact response body text it signed. */
  readonly text: string;
}

/**
 * What seller admission returns for an effect route. `new`: no attempt of this operation has run; run the effect, then completeWireEffect. `recover`: an
 * earlier attempt's lease ended with no outcome, or the exclusive seller restored its own pending context after restart.
 * The holder has the operation until `leaseUntil`; the attempt may have acted, so check the
 * effect's own source of truth (the chain, the delivery store) before acting, then completeWireEffect. `completed`: the operation already has its outcome;
 * answer with it (signed again for this request) and run nothing. The outcome is the answer this seller gave, not a new reading: where it states chain or
 * delivery state, check that again at its source first.
 */
export type WireEffect =
  | { readonly state: "new" | "recover"; readonly operationId: string; readonly attempt: number; readonly leaseUntil: number }
  | { readonly state: "completed"; readonly operationId: string; readonly outcome: WireEffectOutcome };

/** A journal openWireRequestJournal returned; only that function makes one. */
export interface WireRequestJournal {
  readonly directory: string;
}

export interface WireRequestJournalOptions {
  /** How long an attempt holds its operation, in ms (1 s to 10 min; default 60 s). The handler completes within it. */
  leaseMs?: number;
  /** The journal's clock in ms; default Date.now. Every worker on one journal must use the same clock. */
  clock?: () => number;
}

/** What envelope.ts reserves for one effect request. */
export interface EffectReservation {
  /** SHA-256 of {buyer, seller, profile, nonce}. */
  key: string;
  /** The seller's claim, the Agreement's job and the effect route: the operation is derived from these, never from the request body. */
  seller: string;
  jobId: string;
  path: string;
  /** SHA-256 of {profile, buyer, agreementHash}: recorded with attempt 0 and compared on every later request. */
  binding: string;
  requestHash: string;
}

/** Ordinary requests stop after this many superseded attempts. Clean null ends do not count. */
export const MAX_EFFECT_ATTEMPTS = 16;
const SMALL_FILE_BYTES = 4096;
const VOLATILE_FILESYSTEM_TYPES = new Set([0x01021994n, 0x858458f6n]); // tmpfs, ramfs: empty after a reboot, whatever is synced
const OUTCOME_FILE_BYTES = DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes * 2 + SMALL_FILE_BYTES;

type Store = {
  directory: string; identity: { dev: bigint; ino: bigint }; leaseMs: number; clock: () => number;
  paymentCounts: Record<string, { next: number; spent: number }>;
};
type IssuedEffect = { store: Store; operationId: string; attempt: number };
// Methods taken at module load (see profile.ts).
const stores = new WeakMap<object, Store>();
const storeGet = uncurry(WeakMap.prototype.get) as (map: typeof stores, key: object) => Store | undefined;
const storeSet = uncurry(WeakMap.prototype.set) as (map: typeof stores, key: object, value: Store) => unknown;
const issued = new WeakMap<object, IssuedEffect>();
const issuedGet = uncurry(WeakMap.prototype.get) as (map: typeof issued, key: object) => IssuedEffect | undefined;
const issuedSet = uncurry(WeakMap.prototype.set) as (map: typeof issued, key: object, value: IssuedEffect) => unknown;

const corrupt = (detail: string): never => fail("seller_replay_guard_invalid", 500, detail);

/** The journal path still names the directory that passed the open checks; a renamed or replaced one is refused. */
function assertSameDirectory({ directory, identity }: Store): void {
  const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino) corrupt("DIRECTORY-REPLACED");
}
function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Publish `name` with exactly `contents`, durably; false if it already exists. */
function publish(store: Store, name: string, contents: string): boolean {
  const rig = selectedRig();
  rig?.assertWrite();
  assertSameDirectory(store);
  const temporary = join(store.directory, `tmp-${randomBytes(16).toString("hex")}`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let published = true, primary: unknown;
  try {
    try {
      const bytes = Buffer.from(rig ? canonicalize(stampEvidence(JSON.parse(contents) as JsonRecord)) : contents, "utf8");
      for (let offset = 0; offset < bytes.length;) {
        const count = writeSync(fd, bytes, offset, bytes.length - offset);
        if (count === 0) corrupt("STORE-WRITE-NO-PROGRESS");
        offset += count;
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(temporary, join(store.directory, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; published = false; }
  } catch (error) { primary = error; throw error; } finally {
    try { unlinkSync(temporary); }
    catch (cleanup) {
      if (primary instanceof Error) Object.defineProperty(primary, "cleanupError", { value: cleanup });
      else throw cleanup;
    }
  }
  syncDirectory(store.directory);
  assertSameDirectory(store); // the path was not swapped while this was written: a record in a replacement directory is no record
  return published;
}

/** Whether `name` exists; anything but a regular file there is a corrupt store. */
function exists(store: Store, name: string): boolean {
  assertSameDirectory(store);
  const stat = lstatSync(join(store.directory, name), { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isFile()) corrupt("STORE-ENTRY-NOT-FILE");
  return stat !== undefined;
}

/** Read a published file, bounded before anything is read; undefined when it does not parse as one JSON object. */
function readRecord(store: Store, name: string, maxBytes: number): JsonRecord | undefined {
  assertSameDirectory(store);
  const fd = openSync(join(store.directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) corrupt("STORE-ENTRY-TOO-LARGE");
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, read);
      if (n === 0) break;
      read += n;
    }
    let value: unknown;
    try {
      value = JSON.parse(bytes.subarray(0, read).toString("utf8"));
    } catch { return undefined; }
    if (!isRecord(value)) return undefined;
    try { return readEvidence(value); }
    catch (error) { return fail("seller_replay_guard_invalid", 500, "NETWORK-PROFILE-MISMATCH", error); }
  } finally { closeSync(fd); }
}

const attemptName = (operationId: string, attempt: number) => `o-${operationId}-${attempt}`;
const endedName = (operationId: string, attempt: number) => `o-${operationId}-${attempt}.end`;
const ATTEMPT = ["operationId", "attempt", "requestHash", "leaseUntil", "binding", "superseded"];

/** An attempt record this journal published; anything else there is a corrupt store, never a lapsed lease. */
function readAttempt(store: Store, operationId: string, attempt: number): JsonRecord {
  const record = readRecord(store, attemptName(operationId, attempt), SMALL_FILE_BYTES);
  if (!hasKeys(record, ATTEMPT) || record.operationId !== operationId || record.attempt !== attempt || !isHash(record.requestHash) ||
      !isUint(record.leaseUntil) || !isHash(record.binding) || !isUint(record.superseded) || record.superseded > attempt || record.superseded >= MAX_EFFECT_ATTEMPTS) corrupt("STORE-ATTEMPT-INVALID");
  return record!;
}

/** The operation was first reserved under `binding`; a request under another one runs nothing. */
function assertBinding(store: Store, operationId: string, binding: string): void {
  if (!exists(store, attemptName(operationId, 0))) corrupt("STORE-ATTEMPT-MISSING");
  if (readAttempt(store, operationId, 0).binding !== binding) fail("peer_operation_mismatch", 409);
}
const outcomeName = (operationId: string) => `o-${operationId}.done`;

/**
 * Text the wire can sign as a response body: well-formed UTF-8 (one that survives its own encoding, so the bytes
 * stored are the text given) that CF-5 admission, the profile `signWireResponse` applies to every body it signs
 * (admitOutgoingBody), admits as a JSON object. A text it would refuse could be stored but never answered.
 */
function isSignableText(text: string): boolean {
  if (Buffer.from(text, "utf8").toString("utf8") !== text) return false;
  try {
    const body = readOrderJson(Buffer.from(text, "utf8"), DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes, "outcome_text_rejected", 500, "reply");
    return body !== null && typeof body === "object" && !Array.isArray(body);
  } catch { return false; }
}

function isOutcome(value: unknown): value is WireEffectOutcome {
  return hasKeys(value, ["status", "text"]) && isUint(value.status) && value.status >= 200 && value.status <= 599 &&
    typeof value.text === "string" && Buffer.byteLength(value.text) <= DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes && isSignableText(value.text);
}

/**
 * An outcome as stored. The records are canonical JSON, which normalizes the
 * Unicode of every string, so the answer's text is stored as the base64url of
 * its UTF-8 bytes: what a repeat returns is exactly what the handler signed.
 * A reader accepts only bytes that are well-formed UTF-8 (decoding and encoding
 * them again gives the same bytes), never a lossy decoding of damaged ones.
 */
type StoredOutcome = { status: number; textBytes: string };
const toStored = (outcome: WireEffectOutcome): StoredOutcome => ({ status: outcome.status, textBytes: Buffer.from(outcome.text, "utf8").toString("base64url") });

/** The outcome a stored one holds, or null when it is not one this journal wrote. */
function fromStored(value: unknown): WireEffectOutcome | null {
  if (!hasKeys(value, ["status", "textBytes"]) || typeof value.textBytes !== "string" || !/^[A-Za-z0-9_-]*$/.test(value.textBytes)) return null;
  const bytes = Buffer.from(value.textBytes, "base64url");
  if (bytes.toString("base64url") !== value.textBytes) return null;
  const outcome = { status: value.status, text: bytes.toString("utf8") };
  return Buffer.from(outcome.text, "utf8").equals(bytes) && isOutcome(outcome) ? outcome : null;
}

function readOutcome(store: Store, operationId: string): WireEffectOutcome {
  const record = readRecord(store, outcomeName(operationId), OUTCOME_FILE_BYTES);
  const outcome = hasKeys(record, ["operationId", "attempt", "outcome"]) && record.operationId === operationId ? fromStored(record.outcome) : null;
  return outcome ?? corrupt("STORE-OUTCOME-INVALID");
}

const sameOutcome = (a: WireEffectOutcome | null, b: WireEffectOutcome | null) => a === null || b === null ? a === b : a.status === b.status && a.text === b.text;

/** Publish the operation's outcome from its attempt's end; one already there must be the same. */
function publishOutcome(store: Store, operationId: string, attempt: number, outcome: WireEffectOutcome): void {
  if (publish(store, outcomeName(operationId), canonicalize({ operationId, attempt, outcome: toStored(outcome) }))) return;
  if (!sameOutcome(readOutcome(store, operationId), outcome)) fail("seller_effect_conflict", 500);
}

type AttemptEnd = { superseded: boolean; outcome: WireEffectOutcome | null };
const END = ["operationId", "attempt", "superseded", "outcome"];
const endRecord = (operationId: string, attempt: number, end: AttemptEnd) =>
  canonicalize({ operationId, attempt, superseded: end.superseded, outcome: end.outcome === null ? null : toStored(end.outcome) });

/** The end entry this journal published for an attempt; anything else there is a corrupt store. */
function readEnd(store: Store, operationId: string, attempt: number): AttemptEnd {
  const record = readRecord(store, endedName(operationId, attempt), OUTCOME_FILE_BYTES);
  if (!hasKeys(record, END) || record.operationId !== operationId || record.attempt !== attempt || typeof record.superseded !== "boolean" ||
      (record.superseded && record.outcome !== null)) corrupt("STORE-END-INVALID");
  const outcome = record!.outcome === null ? null : fromStored(record!.outcome);
  if (record!.outcome !== null && outcome === null) corrupt("STORE-END-INVALID");
  return { superseded: record!.superseded as boolean, outcome };
}

/** No other user can rename or replace a directory on the path: each is owned by this user (root above the journal) and not group/other-writable, bar a root-owned sticky one such as /tmp. */
function assertPathNotReplaceable(directory: string): void {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (let path = directory; ; path = dirname(path)) {
    const stat = lstatSync(path), root = path !== directory && stat.uid === 0;
    const sticky = root && (stat.mode & 0o1000) !== 0;
    if ((uid !== undefined && stat.uid !== uid && !root) || ((stat.mode & 0o022) !== 0 && !sticky)) fail("seller_replay_guard_invalid", 500, "DIRECTORY-UNSAFE");
    if (dirname(path) === path) return;
  }
}

/** Make durable the entry of the journal directory and of every ancestor this user created: each directory it owns is named in its parent, whoever owns that. */
function syncPathEntries(directory: string): void {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (let path = directory; dirname(path) !== path; path = dirname(path)) {
    if (uid === undefined || lstatSync(path).uid === uid) syncDirectory(dirname(path));
  }
}

function now(store: Store): number {
  const at = store.clock();
  if (!isUint(at)) fail("seller_configuration_invalid", 500, "JOURNAL-CLOCK");
  return at;
}

/**
 * Open the journal in `directory`: an existing absolute directory, not a symbolic link and reached through none (the path is its own real path), owned by this
 * process's user and writable by no one else, on storage that keeps data across a reboot (not tmpfs or ramfs), under ancestors no other user can change
 * (root-owned, or a root-owned sticky one), whose own entries are then synced; a call after the path names another directory fails. Before it is returned, an
 * exclusive publish is tried twice on it: the second must be refused. A publisher then exits before a fresh process checks retained bytes and exclusive retry.
 * Failure, or Windows (no directory sync), is `seller_replay_guard_invalid` (500). Every worker on the host opens the same directory.
 */
export function openWireRequestJournal(directory: string, options: WireRequestJournalOptions = {}): WireRequestJournal {
  if (process.platform === "win32") fail("seller_replay_guard_invalid", 500, "PLATFORM-UNSUPPORTED");
  if (typeof directory !== "string" || !isAbsolute(directory) || directory.includes("\0")) fail("seller_replay_guard_invalid", 500, "DIRECTORY-NOT-ABSOLUTE");
  const fields = ownedFields(options, ["leaseMs", "clock"]);
  const leaseMs = fields.leaseMs ?? 60_000, clock = fields.clock ?? Date.now;
  if (!isUint(leaseMs) || leaseMs < 1000 || leaseMs > 600_000 || typeof clock !== "function") fail("seller_configuration_invalid", 500, "JOURNAL-OPTIONS");
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory()) fail("seller_replay_guard_invalid", 500, "DIRECTORY-MISSING");
  // Every later call resolves the path again, so a link anywhere in it (or a trailing slash, `..`) could be retargeted to an empty directory.
  if (realpathSync(directory) !== directory) fail("seller_replay_guard_invalid", 500, "DIRECTORY-ALIAS");
  assertPathNotReplaceable(directory);
  if (VOLATILE_FILESYSTEM_TYPES.has(BigInt.asUintN(32, statfsSync(directory, { bigint: true }).type))) fail("seller_replay_guard_invalid", 500, "DIRECTORY-VOLATILE");
  syncPathEntries(directory);
  const store: Store = { directory, identity: lstatSync(directory, { bigint: true }), leaseMs: leaseMs as number, clock: clock as () => number, paymentCounts: Object.create(null) };
  const probe = `probe-${randomBytes(16).toString("hex")}`;
  const first = publish(store, probe, "{}"), second = publish(store, probe, "{}");
  unlinkSync(join(directory, probe));
  syncDirectory(directory);
  if (!first || second) fail("seller_replay_guard_invalid", 500, "PUBLISH-NOT-EXCLUSIVE");
  qualifyJournalRestart(directory);
  // The host checks a payment handover against the same validated clock as reserveEffect.
  // Keep the handle's data limited to the directory.
  const handle = Object.freeze(Object.defineProperty({ directory }, "now", { value: () => now(store) }));
  storeSet(stores, handle, store);
  return handle;
}

/** The store behind a handle openWireRequestJournal returned; anything else is refused before it is used. */
export function journalStore(journal: unknown): object { // WeakMap.get answers undefined for anything that is not an object.
  const store = storeGet(stores, journal as object);
  if (!store) fail("seller_replay_guard_required", 500);
  return store as object;
}

/** Issue an attempt only while its lease still runs: publishing takes syncs, and a lapsed attempt may already be superseded. */
function issue(store: Store, effect: Exclude<WireEffect, { state: "completed" }>): WireEffect {
  if (now(store) >= effect.leaseUntil) fail("seller_effect_pending", 503);
  const frozen = deepFreeze(effect);
  issuedSet(issued, frozen, { store, operationId: effect.operationId, attempt: effect.attempt });
  return frozen;
}

/** The operation of an effect: one per seller, job and route, so no request body names another. */
function operationOf({ seller, jobId, path }: Pick<EffectReservation, "seller" | "jobId" | "path">): string {
  if (!isClaim(seller) || !isCanonicalJobId(jobId) || !DACS_SELLER_HTTP_ROUTES.some((r) => r.path === path && r.auth === "signed" && r.effect === "effect")) fail("wire_input_invalid", 500);
  return sha256Hex(canonicalize({ seller, jobId, path }));
}

/** How many attempts an operation has: they form a contiguous index, found in at most 106 safe-integer probes. */
function attemptCount(store: Store, operationId: string): number {
  if (!exists(store, attemptName(operationId, 0))) return 0;
  let next = 0, upper = 1;
  while (exists(store, attemptName(operationId, upper))) {
    if (upper === Number.MAX_SAFE_INTEGER) corrupt("STORE-ATTEMPT-LIMIT");
    next = upper; upper = Math.min(Number.MAX_SAFE_INTEGER, upper * 2);
  }
  while (next + 1 < upper) {
    const middle = next + Math.floor((upper - next) / 2);
    if (exists(store, attemptName(operationId, middle))) next = middle;
    else upper = middle;
  }
  return upper;
}

// The attempt record's superseded count paces seller continuations. After eight supersessions
// only the seller's accepted payment can start a fresh window, one full lease after expiry.
// Carry one forward because the earlier work still needs reconciliation.
function recoveryCount(store: Store, path: string, spent: number, leaseUntil: number, at: number): number {
  return path === DACS_SELLER_HTTP_PATHS.payments && spent >= MAX_EFFECT_ATTEMPTS / 2 && at - leaseUntil >= store.leaseMs ? 1 : spent;
}

// Ordinary payments count immutable superseded ends across every window, including on restart.
// Only a payment with at least 16 attempts can need this count. Cache the counted prefix so
// clean ends cost one additional read each. Publishing a nonce checks the directory.
// A completed reply checks the binding on attempt zero. Before calling priorPaymentCount,
// reserveEffect reads the latest attempt separately.
function priorPaymentCount(store: Store, operationId: string, latest: number): number {
  let { next, spent } = store.paymentCounts[operationId] ?? { next: 0, spent: 0 };
  if (next > latest) corrupt("STORE-ATTEMPT-MISSING");
  while (next < latest && spent < MAX_EFFECT_ATTEMPTS) {
    if (readEnd(store, operationId, next).superseded) spent++;
    next++;
  }
  store.paymentCounts[operationId] = { next, spent };
  return spent;
}

/** Check the existing binding, then reserve the nonce key and the operation's next state. */
export function reserveEffect(storeHandle: object, reservation: EffectReservation, previousAttempt?: number): WireEffect {
  const store = storeHandle as Store;
  const { key, binding, requestHash } = reservation;
  if (!isHash(key) || !isHash(binding) || !isHash(requestHash)) fail("wire_input_invalid", 500);
  const operationId = operationOf(reservation);
  if (previousAttempt !== undefined && attemptCount(store, operationId) !== previousAttempt + 1) fail("seller_effect_pending", 503);
  // Validate a completed outcome first. Only a binding mismatch refuses before publishing the nonce key;
  // any other read error is thrown after publication so damaged entries still consume the request's key.
  // The binding is checked again after publication in case another worker won attempt 0.
  let recorded: WireEffectOutcome | undefined;
  let readFailure: unknown;
  try {
    recorded = exists(store, outcomeName(operationId)) ? readOutcome(store, operationId) : undefined;
    if (recorded !== undefined || exists(store, attemptName(operationId, 0))) assertBinding(store, operationId, binding);
  } catch (error) {
    if ((error as { code?: unknown })?.code === "peer_operation_mismatch") throw error;
    readFailure = error;
  }
  if (!publish(store, `k-${key}`, canonicalize({ key, operationId, binding, requestHash }))) fail("peer_request_replayed", 409);
  if (readFailure !== undefined) throw readFailure;
  const at = now(store);
  const lease = (attempt: number, superseded = 0) => canonicalize({ operationId, attempt, requestHash, leaseUntil: at + store.leaseMs, binding, superseded });
  const completed = (): WireEffect => {
    const outcome = recorded ?? readOutcome(store, operationId);
    assertBinding(store, operationId, binding);
    return deepFreeze({ state: "completed" as const, operationId, outcome });
  };
  if (exists(store, outcomeName(operationId))) return completed();
  const next = attemptCount(store, operationId);
  if (previousAttempt !== undefined && next !== previousAttempt + 1) fail("seller_effect_pending", 503);
  if (next === 0) {
    if (publish(store, attemptName(operationId, 0), lease(0))) return issue(store, { state: "new", operationId, attempt: 0, leaseUntil: at + store.leaseMs });
    // Another worker published attempt 0 first: its binding decides.
    assertBinding(store, operationId, binding);
    return fail("seller_effect_pending", 503);
  }
  assertBinding(store, operationId, binding);
  // The outcome may have been published while the attempts were counted.
  if (exists(store, outcomeName(operationId))) return completed();
  const latest = next - 1;
  const { leaseUntil, superseded } = readAttempt(store, operationId, latest);
  const ordinary = previousAttempt === undefined;
  const prior = ordinary && reservation.path === DACS_SELLER_HTTP_PATHS.payments && next >= MAX_EFFECT_ATTEMPTS
    ? priorPaymentCount(store, operationId, latest) : Number(superseded);
  if (prior < Number(superseded)) corrupt("STORE-ATTEMPT-INVALID");
  if (!exists(store, endedName(operationId, latest))) {
    if (prior >= MAX_EFFECT_ATTEMPTS) fail("seller_effect_unresolved", 500);
    if (at < (leaseUntil as number)) fail("seller_effect_pending", 503);
    // Its lease ran out: end it as superseded, unless it ended itself first (the end read next decides).
    publish(store, endedName(operationId, latest), endRecord(operationId, latest, { superseded: true, outcome: null }));
  }
  const { outcome, superseded: latestSuperseded } = readEnd(store, operationId, latest);
  if (outcome !== null) { publishOutcome(store, operationId, latest, outcome); return completed(); }
  const spent = Number(superseded) + Number(latestSuperseded);
  if (ordinary && prior + Number(latestSuperseded) >= MAX_EFFECT_ATTEMPTS) fail("seller_effect_unresolved", 500);
  const carried = ordinary ? spent : recoveryCount(store, reservation.path, spent, Number(leaseUntil), at);
  if (!ordinary && carried >= MAX_EFFECT_ATTEMPTS / 2) fail("seller_effect_pending", 503);
  if (!publish(store, attemptName(operationId, next), lease(next, carried))) fail("seller_effect_pending", 503);
  return issue(store, { state: "recover", operationId, attempt: next, leaseUntil: at + store.leaseMs });
}

/**
 * Record the end of an effect attempt that reserveEffect issued (`new` or `recover`), on the journal it was issued from. `outcome` is the answer the handler
 * signed: a later request for the same operation is answered with it and runs no effect, so its text must be a body the wire can sign: a JSON object CF-5
 * admission admits, in well-formed UTF-8 (`wire_input_invalid`, detail `OUTCOME-INVALID`, before anything is published). It is published once: the same outcome
 * again is accepted, another is `seller_effect_conflict` (500). `null` ends an attempt with no outcome (one that caused no effect, or progress that may still
 * finish later, such as a payment not yet visible), so the next request recovers at once instead of after the lease; it is never proof of no effect. Clean null ends do not spend MAX_EFFECT_ATTEMPTS; only superseded attempts do. An
 * attempt whose lease ran out and that a later request ended first is `seller_effect_superseded` (500), and records nothing: its successor reconciles. Call it
 * only after the effect's own write is durable.
 */
export function completeWireEffect(journal: WireRequestJournal, effect: WireEffect, outcome: WireEffectOutcome | null): void {
  const store = journalStore(journal) as Store;
  const kept = issuedGet(issued, effect as object);
  if (!kept || kept.store !== store) fail("wire_input_invalid", 500, "EFFECT-NOT-ISSUED");
  const { operationId, attempt } = kept!;
  // Read once through own data properties; the text is kept byte for byte (stored as its UTF-8 bytes, so canonical JSON does not normalize it).
  const owned = outcome === null ? null : ownedFields(outcome, ["status", "text"]) as unknown as WireEffectOutcome;
  if (owned !== null && !isOutcome(owned)) fail("wire_input_invalid", 500, "OUTCOME-INVALID");
  // One exclusive step: this attempt's end, or the one a recovering request published first.
  if (!publish(store, endedName(operationId, attempt), endRecord(operationId, attempt, { superseded: false, outcome: owned }))) {
    const end = readEnd(store, operationId, attempt);
    if (end.superseded) fail("seller_effect_superseded", 500);
    if (!sameOutcome(end.outcome, owned)) fail("seller_effect_conflict", 500);
  }
  if (owned !== null) publishOutcome(store, operationId, attempt, owned);
}

/**
 * What inspectWireOperation reports. `binding` is the one attempt 0 recorded. `pending`: the latest attempt has no end record, whatever its lease (compare
 * `leaseUntil` with the journal's clock). `ended`: it ended with no outcome, `superseded` spent in this retry window. `completed`: the outcome file exists
 * or the latest end record carries the outcome.
 */
export type WireOperationView =
  | { readonly state: "none" }
  | { readonly state: "pending"; readonly binding: string; readonly attempt: number; readonly requestHash: string; readonly leaseUntil: number }
  | { readonly state: "ended"; readonly binding: string; readonly attempt: number; readonly requestHash: string; readonly superseded: number }
  | { readonly state: "completed"; readonly binding: string; readonly outcome: WireEffectOutcome };

/**
 * Read an effect operation's state without changing it: no publish, no clock, no ending of a lapsed attempt. The view confers no effect authority; the host
 * serializes it with `reserve()` and revalidates a `completed` outcome at its source. A record the journal did not write is `seller_replay_guard_invalid`
 * (500), a non-effect path or malformed seller or job `wire_input_invalid` (500), a foreign journal `seller_replay_guard_required` (500).
 */
export function inspectWireOperation(journal: WireRequestJournal, target: Pick<EffectReservation, "seller" | "jobId" | "path">): WireOperationView {
  const store = journalStore(journal) as Store;
  const operationId = operationOf(target);
  const firstBinding = (): string => {
    if (!exists(store, attemptName(operationId, 0))) corrupt("STORE-ATTEMPT-MISSING");
    return readAttempt(store, operationId, 0).binding as string;
  };
  const completed = (outcome: WireEffectOutcome): WireOperationView => deepFreeze({ state: "completed" as const, binding: firstBinding(), outcome });
  if (exists(store, outcomeName(operationId))) return completed(readOutcome(store, operationId));
  const count = attemptCount(store, operationId);
  if (count === 0) return deepFreeze({ state: "none" as const });
  const attempt = count - 1;
  const { requestHash, leaseUntil, superseded } = readAttempt(store, operationId, attempt) as { requestHash: string; leaseUntil: number; superseded: number };
  const binding = firstBinding();
  if (!exists(store, endedName(operationId, attempt))) return deepFreeze({ state: "pending" as const, binding, attempt, requestHash, leaseUntil });
  const end = readEnd(store, operationId, attempt);
  if (end.outcome !== null) return completed(end.outcome);
  return deepFreeze({ state: "ended" as const, binding, attempt, requestHash, superseded: superseded + Number(end.superseded) });
}

/** The time by the journal's own clock, which decides whether a lease has run out. */
export const journalTime = (journal: WireRequestJournal): number => now(journalStore(journal) as Store);

/** Superseded attempts including an open latest attempt. For a seller continuation, count the retry window at its read time. */
export function lapsedAttempts(journal: WireRequestJournal, target: Pick<EffectReservation, "seller" | "jobId" | "path">, resumeAt?: number): number {
  const store = journalStore(journal) as Store, operationId = operationOf(target), count = attemptCount(store, operationId);
  if (count === 0) return 0;
  const { superseded, leaseUntil } = readAttempt(store, operationId, count - 1) as { superseded: number; leaseUntil: number };
  const spent = superseded + Number(!exists(store, endedName(operationId, count - 1)) || readEnd(store, operationId, count - 1).superseded);
  return resumeAt === undefined ? spent : recoveryCount(store, target.path, spent, leaseUntil, resumeAt);
}

// Called only for a reauthenticated, accepted context. The restarting seller owns the
// job exclusively and supplies its saved attempt. Neither the nonce nor the lease changes.
export function restoreContextEffect(journal: WireRequestJournal, reservation: EffectReservation, attempt: number): WireEffect {
  const store = journalStore(journal) as Store;
  const { key, binding, requestHash, path } = reservation;
  const operationId = operationOf(reservation);
  if (path !== DACS_SELLER_HTTP_PATHS.context || !isHash(key) || !isUint(attempt)) fail("wire_input_invalid", 500);
  const nonce = readNonceRecord(store, `k-${key}`, key);
  const view = inspectWireOperation(journal, reservation);
  if (nonce.operationId !== operationId || nonce.binding !== binding || nonce.requestHash !== requestHash ||
      view.state !== "pending" || view.attempt !== attempt || view.binding !== binding || view.requestHash !== requestHash ||
      readAttempt(store, operationId, attempt).binding !== binding) return fail("peer_request_replayed", 409);
  return issue(store, { state: "recover", operationId, attempt, leaseUntil: view.leaseUntil });
}

/** A request's nonce key as the journal recorded it with its reservation. */
export type WireNonceRecord = Readonly<Pick<EffectReservation, "key" | "binding" | "requestHash"> & { operationId: string }>;

/** The most nonce keys listWireNonceKeys lists by default before it refuses the journal as too large to list. */
const MAX_LISTED_NONCE_KEYS = 100_000;
const NONCE_NAME = /^k-([0-9a-f]{64})$/;
const NONCE_RECORD = ["key", "operationId", "binding", "requestHash"];

/** The nonce key file `name`, read bounded; anything this journal did not write there is a corrupt store. */
function readNonceRecord(store: Store, name: string, key: string): WireNonceRecord {
  if (!exists(store, name)) corrupt("STORE-NONCE-INVALID");
  const record = readRecord(store, name, SMALL_FILE_BYTES);
  if (!hasKeys(record, NONCE_RECORD) || record.key !== key || !isHash(record.operationId) || !isHash(record.binding) || !isHash(record.requestHash)) corrupt("STORE-NONCE-INVALID");
  return { key, operationId: record!.operationId as string, binding: record!.binding as string, requestHash: record!.requestHash as string };
}

/**
 * Every nonce key the journal holds, in key order, those no attempt follows included. Read-only: no clock, no write. It refuses rather than truncate: more
 * than `maxKeys` keys (detail STORE-ENUMERATION-INCOMPLETE) or a key entry that is not a regular file of the right name and shape is `seller_replay_guard_invalid`.
 */
export function listWireNonceKeys(journal: WireRequestJournal, maxKeys: number = MAX_LISTED_NONCE_KEYS): readonly WireNonceRecord[] {
  const store = journalStore(journal) as Store;
  if (!isUint(maxKeys)) fail("wire_input_invalid", 500);
  assertSameDirectory(store);
  const records: WireNonceRecord[] = [];
  const directory = opendirSync(store.directory);
  try {
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      if (!entry.name.startsWith("k-")) continue;
      const key = NONCE_NAME.exec(entry.name)?.[1];
      if (key === undefined) corrupt("STORE-NONCE-INVALID");
      if (records.length >= maxKeys) corrupt("STORE-ENUMERATION-INCOMPLETE");
      records.push(readNonceRecord(store, entry.name, key as string));
    }
  } finally { directory.closeSync(); }
  assertSameDirectory(store);
  return deepFreeze(records.sort((a, b) => a.key < b.key ? -1 : 1));
}
