// A real SQLite connection in its own process, released by an IPC message so tests can line two
// processes up at the same step. Arguments: <store path> <action> <JSON input>. Actions: `issue`,
// `attempt`, `issue-then-die` (SIGKILLs itself after the issuing transaction commits, before it answers),
// `attempt-then-die` (attempts, then accepts `record` or records the failure `code` when one is given, and SIGKILLs itself in its
// transaction number `cut.step`, `before` or `after` the commit) and `hold-store` (holds the write lock from the start until it is released).
import Database from 'better-sqlite3';
import { createSellerChallengeLedger } from '../../src/dacs/seller-challenge-ledger.mjs';

const [path, action, encoded] = process.argv.slice(2);
const { now, generation, request, scope, evaluationInputs, record, code, cut = { step: 1, point: 'after' } } = JSON.parse(encoded);
const db = new Database(path);
db.pragma('busy_timeout = 5000');
db.pragma('synchronous = FULL');

let step = 0;
const dieAt = (point) => { if (action.endsWith('-then-die') && step === cut.step && point === cut.point) process.kill(process.pid, 'SIGKILL'); };
const transaction = (run) => {
  db.exec('BEGIN IMMEDIATE');
  step++;
  try {
    const result = run();
    dieAt('before');
    db.exec('COMMIT');
    dieAt('after');
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
};
const ledger = createSellerChallengeLedger({
  db, transaction, generation, now: () => now, sessionState: () => null,
  admissionCounts: () => ({ contextRecords: 0, starts: 0, buyerStarts: () => 0 }), ready: () => true, stopped: () => false,
});
function attempt() {
  const answer = ledger.attempt(request);
  if (record !== undefined) ledger.accept(answer.owner, request.nonce, record);
  if (code !== undefined) ledger.recordFailed(answer.owner, request.nonce, code);
  return answer;
}

if (action === 'hold-store') db.exec('BEGIN IMMEDIATE');
process.send('ready');
process.once('message', () => {
  let answer;
  try {
    if (action === 'hold-store') db.exec('COMMIT');
    else answer = action.startsWith('attempt') ? attempt() : ledger.issue(request, scope, { evaluationInputs, assertStillLive() {} });
  } catch (error) {
    answer = { code: error.code, status: error.status };
  }
  process.send(answer ?? 'released', () => process.exit(0));
});
