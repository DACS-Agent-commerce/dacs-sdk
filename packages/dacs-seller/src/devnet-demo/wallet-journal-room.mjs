// The room the seller keeps in its wallet journals for the orders it has accepted: a new order is accepted only when all the writes
// of every open order, and of the new one, still fit. The room is computed from the stored rows and the open orders each time it is
// asked, so it is the same after a restart and nothing about it is stored.
//
// An amount is six numbers: the rows and bytes of the dispatch history, of the native rows (both in the wallet's transport journal,
// each with its own limit) and of the artifact journal.
import { statfsSync } from 'node:fs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../operations.mjs';
import { recoveryKeyOf, replacementIdOf } from './retained-create-recovery.mjs';
import { fileDeliveredOrders } from './journal-filing.mjs';

const STORES = Object.freeze(['history', 'native', 'artifact']);
const HISTORY = 0, NATIVE = 1, ARTIFACT = 2;
const NONE = Object.freeze([0, 0, 0, 0, 0, 0]);
// What one pass adds to the history: a write that goes through, or one resend of it.
const ROWS_PER_PASS = 6;
// An order's write keeps room for the write and two more passes; a Listing for the write and one more. A resend beyond that takes free room.
const PASSES_PER_WRITE = 3, PASSES_PER_LISTING = 2;
// The artifact row of a write and its recovery row, and how many of its largest row a write keeps in the native and artifact rows.
const ARTIFACT_ROWS_PER_WRITE = 2, ROW_SIZES_PER_WRITE = 3;
// The most bytes one write of each kind leaves: its six history rows together, its native row and its artifact row. Each holds the
// largest record the seller accepts; wallet-journal-room.test.mjs measures them.
const WRITE_BYTES = Object.freeze({
  Listing: Object.freeze([160_000, 44_000, 125_000]),
  CompositeVerificationRecord: Object.freeze([38_000, 11_000, 26_000]),
  FinalityCommitmentRecord: Object.freeze([37_000, 10_700, 25_000]),
  Deliverable: Object.freeze([160_000, 45_000, 127_000]),
  SettlementEvidence: Object.freeze([36_000, 10_300, 24_000]),
});
// The writes an open order may still make while the slot of a route is open.
const WRITES_OF_ROUTE = Object.freeze({
  [PATHS.context]: Object.freeze(['CompositeVerificationRecord', 'CompositeVerificationRecord']),
  [PATHS.commitments]: Object.freeze(['FinalityCommitmentRecord']),
  [PATHS.payments]: Object.freeze(['Deliverable', 'SettlementEvidence']),
});
// Rows overwritten in place, one of each: the wallet lane, the signer reservation and the wallet's own row. Each keeps one row of the
// largest size a journal takes, also before it exists.
const ROWS_IN_PLACE = Object.freeze([[NATIVE, 'devnet/native-wallet/'], [NATIVE, 'devnet/signer-reservation/'], [ARTIFACT, 'demo/wallet/']]);
const ARTIFACT_KEY = 'demo/artifact/', NATIVE_TRANSFER_KEY = 'devnet/native-transfer/';
// Free disk space a new order needs beside every byte set aside, and a pass needs.
const DISK_FOR_ORDERS = 64 * 1024 * 1024, DISK_FOR_PASS = 8 * 1024 * 1024;

const zip = (a, b, combine) => a.map((value, at) => combine(value, b[at], at));
const plus = (a, b) => zip(a, b, (x, y) => x + y);
const minus = (a, b) => zip(a, b, (x, y) => x - y);
const most = (a, b) => zip(a, b, (x, y) => Math.max(x, y));
const left = (whole, used) => most(minus(whole, used), NONE);
const total = (amounts) => amounts.reduce(plus, NONE);
const bytesOf = (amount) => amount[1] + amount[3] + amount[5];
// `rows` and `bytes` of one store as an amount.
const inStore = (store, rows, bytes) => NONE.map((none, at) => (at === 2 * store ? rows : at === 2 * store + 1 ? bytes : none));

// The room one write keeps, whatever it has used of it; `creates` is how many CREATEs it signs, two once it replaces a refused one.
function roomOfWrite({ kind, creates = 1 }) {
  const [history, native, artifact] = WRITE_BYTES[kind] ?? WRITE_BYTES.Deliverable;
  const passes = kind === 'Listing' ? PASSES_PER_LISTING : PASSES_PER_WRITE;
  return [passes * ROWS_PER_PASS, passes * history, creates, (ROW_SIZES_PER_WRITE + creates - 1) * native, ARTIFACT_ROWS_PER_WRITE, ROW_SIZES_PER_WRITE * artifact];
}
const historyOfPass = ({ kind }) => inStore(HISTORY, ROWS_PER_PASS, (WRITE_BYTES[kind] ?? WRITE_BYTES.Deliverable)[HISTORY]);
const roomLeft = (write) => left(roomOfWrite(write), write.used);

/** What the room needs of a journal row's value, for the client's `usage(describe)`: whose write a history row or an artifact row is. */
export function journalRowFacts(key, value) {
  if (!key.startsWith(ARTIFACT_KEY)) return value?.operationId;
  return Object.freeze({ kind: value?.input?.artifactKind, jobId: value?.input?.artifact?.jobId, verified: value?.stage === 'verified',
    creates: value?.supersedes === undefined ? 1 : 2, hashes: [value?.hash, value?.supersedes?.hash].filter((hash) => typeof hash === 'string') });
}

// The stored rows as amounts: the limits, everything used, what the rows overwritten in place still keep, and each publication's own use.
function storedAmounts({ transport, artifacts }) {
  const active = row => row.archived !== true;
  const rows = [...transport.rows.filter(active).map((row) => ({ ...row, store: row.history ? HISTORY : NATIVE })), ...artifacts.rows.filter(active).map((row) => ({ ...row, store: ARTIFACT }))]
    .map((row) => ({ ...row, amount: inStore(row.store, 1, row.bytes) }));
  const byName = new Map(), writes = [];
  for (const { key, facts } of artifacts.rows.filter((row) => active(row) && row.key.startsWith(ARTIFACT_KEY))) {
    const write = { key, ...facts, used: NONE };
    writes.push(write);
    for (const name of [key, ...facts.hashes.flatMap((hash) => [NATIVE_TRANSFER_KEY + hash, recoveryKeyOf(hash), replacementIdOf(hash)])]) byName.set(name, write);
  }
  for (const { key, history, facts, amount } of rows) {
    const write = byName.get(history ? facts : key);
    if (write) write.used = plus(write.used, amount);
  }
  const inPlace = total(ROWS_IN_PLACE.map(([store, prefix]) => left(inStore(store, 1, transport.maxValueBytes),
    total(rows.filter((row) => row.store === store && row.key.startsWith(prefix)).map(({ amount }) => amount)))));
  const limit = [transport, transport, artifacts].flatMap(({ maxRecords, maxTotalBytes }) => [maxRecords, maxTotalBytes]);
  return { limit, used: total(rows.map(({ amount }) => amount)), inPlace, writes };
}

// The writes that keep room: each one an open order may still make, stored or not yet, and every Listing that is not verified.
function keptWrites(writes, openOrders, artifactKinds) {
  const kept = writes.filter(({ kind, verified }) => kind === 'Listing' && !verified);
  for (const { jobId, openRoutes } of openOrders) {
    const stored = writes.filter((write) => write.jobId === jobId);
    for (const kind of openRoutes.flatMap((route) => WRITES_OF_ROUTE[route] ?? []).filter((name) => artifactKinds.includes(name))) {
      const at = stored.findIndex((write) => write.kind === kind);
      kept.push(at < 0 ? { key: null, jobId, kind, used: NONE } : stored.splice(at, 1)[0]);
    }
  }
  return kept;
}

// What `writes` keep by `share`, and at least what a running pass (`running`, operation id to the use it may reach) may still add.
function heldBy({ writes, kept }, running, share, except) {
  const usedBy = (key) => writes.find((write) => write.key === key)?.used ?? NONE;
  const adding = new Map([...running].map(([key, reach]) => [key, left(reach, usedBy(key))]));
  const others = kept.filter((write) => write !== except);
  return total([...others.map((write) => most(share(write), adding.get(write.key) ?? NONE)),
    ...[...adding].filter(([key]) => key !== except?.key && !others.some((write) => write.key === key)).map(([, amount]) => amount)]);
}
// For a new order an open order's write counts with its rows so far and one more pass, also past the room it keeps.
const shareForOrder = (write) => (write.kind === 'Listing' ? roomLeft(write) : most(roomLeft(write), historyOfPass(write)));

/**
 * What the wallet journals hold and keep, for a seller that publishes `artifactKinds`: `transport` and `artifacts` are the two
 * journals' usage with `journalRowFacts`, `openOrders` each open order's `{ jobId, openRoutes }` and `freeDisk` the free bytes on
 * their disk. `running` maps the operation id of a pass to the use it may reach. Returns `{ ordersFit, short, freeDisk, stores }`:
 * how many more whole orders fit, what limits that number ('history', 'native', 'artifact' or 'disk'), and for each store
 * `{ store, rowsUsed, rowsSetAside, rowsFree, rowsLimit, bytesUsed, bytesSetAside, bytesFree, bytesLimit }`. It reads nothing.
 */
export function walletJournalReport({ transport, artifacts, openOrders, artifactKinds, freeDisk, running = new Map() }) {
  const stored = storedAmounts({ transport, artifacts }), kept = keptWrites(stored.writes, openOrders, artifactKinds);
  const setAside = plus(stored.inPlace, heldBy({ ...stored, kept }, running, shareForOrder));
  const free = minus(stored.limit, plus(stored.used, setAside));
  const order = total(keptWrites([], [{ jobId: null, openRoutes: Object.keys(WRITES_OF_ROUTE) }], artifactKinds).map(roomOfWrite));
  const fit = zip(free, order, (room, need) => Math.floor(room / need));
  const counts = [...STORES.map((store, at) => [store, Math.min(fit[2 * at], fit[2 * at + 1])]),
    ['disk', Math.floor((freeDisk - DISK_FOR_ORDERS - bytesOf(setAside)) / bytesOf(order))]];
  const [short, count] = counts.reduce((least, entry) => (entry[1] < least[1] ? entry : least));
  return Object.freeze({ ordersFit: Math.max(0, count), short, freeDisk, stores: Object.freeze(STORES.map((store, at) => {
    const [rows, bytes] = [2 * at, 2 * at + 1];
    return Object.freeze({ store, rowsUsed: stored.used[rows], rowsSetAside: setAside[rows], rowsFree: free[rows], rowsLimit: stored.limit[rows],
      bytesUsed: stored.used[bytes], bytesSetAside: setAside[bytes], bytesFree: free[bytes], bytesLimit: stored.limit[bytes] });
  })) });
}

/** The free bytes a process of this user has on the disk of `directory`. Throws the filesystem's own error. */
export function freeDiskBytes(directory) {
  const { bavail, bsize } = statfsSync(directory);
  return bavail * bsize;
}

const noRoom = (why) => new OperationError('seller_wallet_journal_full', `the wallet journals have no room for this write (${why}); nothing was signed, and it can be asked for again`);

/**
 * The room of one open wallet: `transportJournal` and `artifactJournal` are its open client journals, `dataDirectory` their directory
 * and `artifactKinds` what its anchor publishes. Everything is synchronous. Returns:
 * - `bindOpenOrders(read)`: `read()` answers the open orders from now on; until then there are none;
 * - `report()`: walletJournalReport's answer now;
 * - `fitsNewOrder()`: whether one more whole order fits. False when a journal cannot be read. When the answer turns to false it says
 *   so once on stderr;
 * - `checkPublication({ operationId, artifactKind, jobId })`: throws `seller_wallet_journal_full` when the first pass of this
 *   publication would not fit;
 * - `takePass({ operationId, suspensionOf })`: the same question for a pass that is about to open (a resend belongs to the
 *   publication `suspensionOf` names). The room it may fill counts as taken until the returned function is called.
 * A write of an open order needs only free rows for itself, because its room is kept, until a pass could take it past that room; from
 * then on, and for any other write, everything the others keep stays theirs.
 */
export function createWalletJournalRoom({ transportJournal, artifactJournal, dataDirectory, artifactKinds, filingApprovals }) {
  const running = new Map();
  let openOrders = () => [], fitted = true;
  const usage = () => ({ transport: transportJournal.usage(journalRowFacts), artifacts: artifactJournal.usage(journalRowFacts) });
  let filing;
  const report = () => {
    if (filing && filingApprovals && !running.size && !filing.db.inTransaction) {
      const unfiled = new Set(artifactJournal.usage(journalRowFacts).rows.filter((row) => !row.archived && row.key.startsWith(ARTIFACT_KEY)).map((row) => row.facts.jobId));
      fileDeliveredOrders({ ...filing, unfiled, filingApprovals, transportJournal, artifactJournal, artifactKinds });
    }
    return walletJournalReport({ ...usage(), openOrders: openOrders(), artifactKinds, freeDisk: freeDiskBytes(dataDirectory), running });
  };

  // The use the write `key` may reach in one pass; throws when that does not fit.
  function reachOf(key, publication) {
    const stored = storedAmounts(usage()), kept = keptWrites(stored.writes, openOrders(), artifactKinds);
    const own = kept.find((write) => write.key === key)
      ?? kept.find((write) => write.key === null && write.jobId === publication?.jobId && write.kind === publication?.artifactKind);
    const write = own ?? stored.writes.find((found) => found.key === key) ?? { key, kind: publication?.artifactKind, used: NONE };
    const listing = write.kind === 'Listing', room = roomLeft(write), pass = historyOfPass(write);
    // A pass writes its history rows and what is left of the write's native and artifact rows; a Listing also keeps its resend's.
    const need = listing ? most(room, pass) : zip(room, pass, (amount, history, at) => (at < NATIVE * 2 ? history : amount));
    const inOwnRoom = own !== undefined && !listing && write.used[0] + ROWS_PER_PASS <= roomOfWrite(write)[0];
    const held = heldBy({ ...stored, kept }, running, inOwnRoom ? () => NONE : roomLeft, own ?? write);
    const free = minus(stored.limit, plus(plus(stored.used, stored.inPlace), held));
    const short = zip(free, need, (amount, needed) => amount < needed).indexOf(true);
    if (short >= 0) throw noRoom(`${STORES[Math.floor(short / 2)]} ${short % 2 === 0 ? 'rows' : 'bytes'}`);
    if (freeDiskBytes(dataDirectory) < DISK_FOR_PASS) throw noRoom('free disk space');
    return plus(write.used, need);
  }

  function fitsNewOrder() {
    let fits = false, why;
    try {
      const { ordersFit, short } = report();
      fits = ordersFit > 0;
      why = `no room for a whole order (${short})`;
    } catch (error) {
      if (error?.code === 'journal-closed') return false;
      why = `the wallet journals cannot be read (${error?.code ?? 'unknown'})`;
    }
    if (fitted && !fits) process.stderr.write(`seller-state: not accepting new orders: ${why}; open orders go on; see doctor\n`);
    fitted = fits;
    return fits;
  }

  return Object.freeze({
    bindOpenOrders(read) { openOrders = read; },
    bindFiling(source) { filing = source; },
    report,
    fitsNewOrder,
    checkPublication({ operationId, artifactKind, jobId }) { reachOf(operationId, { artifactKind, jobId }); },
    takePass({ operationId, suspensionOf }) {
      const key = suspensionOf?.[0] ?? operationId;
      running.set(key, reachOf(key));
      return () => { running.delete(key); };
    },
  });
}
