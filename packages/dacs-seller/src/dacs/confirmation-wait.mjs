// The journal keeps a schedule per signed payment record. A confirmation refusal starts it, and so does
// a first request whose outcome was never saved. A wait controls the next request for those bytes.
// Reads and proofs still run on every claim.
import { setTimeout as delay } from 'node:timers/promises';

const TURN_MS = 5, TURNS = 20;
const key =(hash) => `confirmation-wait:${hash}`;
const valid = (value) => Number.isSafeInteger(value) && value >= 0;
const conflict = () => Object.assign(new Error('the saved confirmation time cannot be read'), { code: 'wallet_journal_conflict' });
// The first gap is ten minutes. A clock correction starts one full gap at the saved count.
export function confirmationTiming(mark, at) {
  if (!valid(at) || !valid(mark?.count) || !valid(mark.lastAt)) return null;
  if (at < mark.lastAt) return 'reset';
  const gap = Math.min(600_000 * 2 ** mark.count, 86_400_000);
  return at - mark.lastAt >= gap ? 'due' : null;
}

function journalError(cause) {
  if (cause?.code !== 'SQLITE_BUSY' && !(cause?.code === 'ERR_SQLITE_ERROR' && cause.errcode === 5)) return cause;
  return Object.assign(new Error('the wallet journal is busy', { cause }), { code: 'wallet_journal_busy' });
}

class UnreadableWait extends Error {
  constructor(hash) {
    super(`the saved confirmation time cannot be read (${key(hash)})`);
    this.code = 'wallet_journal_conflict';
  }
}

class MalformedWait extends UnreadableWait {}

export function confirmationWait(db, hash) {
  let row;
  try { row = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(key(hash)); }
  catch (error) { throw journalError(error); }
  if (!row) return null;
  let mark;
  try { mark = JSON.parse(row.value); } catch { throw new MalformedWait(hash); }
  if (!valid(mark?.count) || !valid(mark.lastAt) || !['confirm_rejected', 'outcome_unknown', null].includes(mark.code)
      || (mark.waiting !== undefined && (mark.waiting !== true || mark.code !== null))
      || Object.keys(mark).some(name => !['count', 'lastAt', 'code', 'waiting'].includes(name))) throw new UnreadableWait(hash);
  return mark;
}

function save(db, hash, mark) {
  db.prepare('INSERT INTO journal_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key(hash), JSON.stringify(mark));
}

// A refusal without a returned transaction remains an unknown outcome. It can only delay another ask.
const refused = (error) => error?.code === 'confirm_rejected'
  || (error?.code === 'outcome_unknown' && (error.cause?.confirmationRefused === true
    || (error.cause?.code === 'outcome_unknown' && error.cause.cause?.confirmationRefused === true)));

export function evidenceConfirmation({ db, locked, now }, { txHash: hash, waitReason }) {
  const read = () => confirmationWait(db, hash);
  const transaction = async (...args) => {
    try { return await locked(...args); } catch (error) { throw journalError(error); }
  };
  // A successful broadcast also paces the next attempt for these same bytes.
  // Its clear code leaves a proven replacement independent of this interval.
  const paused = mark => mark?.lastAt !== undefined;
  // `opened` is set while this call's first request has its own saved time; `before` is what stood there.
  // `fresh` is the refusal of a request whose time was saved a moment ago.
  let reserved, opened, fresh;
  const waiting = (mark) => {
    if (mark.code) return Object.assign(new Error(waitReason ?? 'the signed payment record is waiting for its next confirmation after the node refused it'), { code: mark.code });
    const error = Object.assign(new Error(waitReason ?? 'the signed payment record is waiting for its next confirmation'), { code: 'outcome_unknown' });
    if (now() - mark.lastAt < 1_000) fresh = error;
    return error;
  };
  // Another process may stand between its saved time and its request. Look again for up to TURNS turns.
  async function afterTurn(change, immediate) {
    for (let turn = 1; ; turn++) {
      try { return await transaction(change, immediate); }
      catch (error) { if (immediate || error !== fresh || turn === TURNS) throw error; }
      await delay(TURN_MS);
    }
  }

  // Replacement checks share the repair rules, but never reserve another
  // request for bytes that have already been proven unable to run.
  function schedule(replacement) {
    const at = now();
    let mark;
    try { mark = read(); } catch (error) {
      if (!(error instanceof UnreadableWait) || !valid(at)) throw error;
      save(db, hash, { count: 0, lastAt: at, code: null, waiting: true });
      return { repaired: error };
    }
    if (replacement && !(mark?.code || mark?.waiting)) return true;
    if (!paused(mark)) return null;
    if (!valid(at)) throw conflict();
    const timing = confirmationTiming(mark, at);
    if (replacement && timing !== 'reset') return timing === 'due';
    if (!timing) throw waiting(mark);
    const next = { ...mark, lastAt: at };
    save(db, hash, next);
    return timing === 'reset' ? next : { due: next };
  }

  function replacementStatus() {
    const result = schedule(true);
    // Repair the clock, but still report a row that was not JSON as a journal conflict.
    return { due: result === true, conflict: result?.repaired instanceof MalformedWait ? result.repaired : undefined };
  }

  // Commit a due retry under the journal writer lock before asking for approval. A stop costs one gap.
  async function reserve() {
    const result = await afterTurn(() => schedule(false));
    if (result?.repaired) throw result.repaired;
    if (paused(result)) throw waiting(result);
    reserved = result?.due;
  }

  // A refusal recorded during the approval wait applies to this request too.
  function check() {
    const mark = read();
    if (reserved && !paused(mark)) throw conflict();
    if (paused(mark) && (mark.lastAt !== reserved?.lastAt || mark.count !== reserved.count || mark.code !== reserved.code || mark.waiting !== reserved.waiting)) throw waiting(mark);
  }

  // Commit the time of a first request before it goes out. A stop after this commit costs one gap.
  // An error before dispatch can restore the previous time.
  async function open(immediate) {
    if (reserved) return;
    const mark = { count: 0, lastAt: now(), code: null, waiting: true };
    if (!valid(mark.lastAt)) throw conflict();
    const before = await afterTurn(() => {
      check();
      const kept = read();
      save(db, hash, mark);
      return kept;
    }, immediate);
    opened = { before };
    reserved = mark;
  }
  function putBack() {
    if (opened.before) save(db, hash, opened.before);
    else db.prepare('DELETE FROM journal_meta WHERE key = ?').run(key(hash));
  }

  function record(error) {
    if (!refused(error)) {
      if (opened) putBack();
      // The due reservation already saved the new time with the prior refusal.
      else if (reserved && !(error && reserved.code)) {
        const { count, lastAt } = reserved;
        save(db, hash, { count, lastAt, code: null, ...(error ? { waiting: true } : {}) });
      }
      return false;
    }
    const mark = read();
    const lastAt = now();
    if (!valid(lastAt)) throw conflict();
    const count = mark?.code ? Math.min(Number.MAX_SAFE_INTEGER, mark.count + 1) : 0;
    save(db, hash, { count, lastAt, code: error.code });
    return !mark?.code;
  }

  function notice(first) {
    if (first) process.stderr.write(`Seller wallet held. The node refused confirmation of payment record ${hash}. Check the wallet balance and fees. The order will retry the same bytes.\n`);
  }

  async function finish(error) {
    notice(await transaction(() => record(error)));
  }

  // Approval runs outside the transaction. Serialize the final check, bounded request and
  // result together, including the first confirmation. Commit the answer before returning it.
  async function run(request, immediate, invoked = () => true) {
    await open(immediate);
    let result;
    try {
      result = await transaction(async () => {
        check();
        let answer;
        try { answer = await request(); }
        catch (error) {
          if (invoked()) return { error, first: record(error) };
          if (opened) putBack();
          return { error };
        }
        const lastAt = now();
        if (!valid(lastAt)) throw conflict();
        save(db, hash, { count: 0, lastAt, code: null });
        return { answer, first: false };
      }, immediate, undefined, invoked);
    } catch (error) {
      // Nothing was asked, so the first time is not needed. When this fails too it costs one gap.
      if (opened && !invoked()) await transaction(() => { check(); putBack(); }).catch(() => {});
      throw error;
    }
    notice(result.first);
    if ('error' in result) throw result.error;
    return result.answer;
  }

  return { reserve, check, finish, run, replacementStatus };
}
