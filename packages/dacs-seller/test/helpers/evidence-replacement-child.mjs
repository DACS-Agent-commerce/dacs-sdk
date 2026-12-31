// Child process of the test with two sellers at once: one seller process over the test's reservation and evidence journal files. The
// scripted chain and the operator's ledger live in the parent and are asked over IPC. Usage: fork(this, [DIRECTORY, READ_TIMEOUT_MS, CUT]);
// it reports `ready`, waits for `go`, asks its journal once for the order `a` and reports `done` with the answer and its signature count.
// READ_TIMEOUT_MS is the journal's time for one read (its usual one without it). With a CUT, another connection reads the evidence file
// while this process commits, as the other seller's lock attempt can: SQLite refuses that commit as busy. `answer` is the commit of the
// answer of its send, and the reader stays until this process gives the commit up. `answer-once` is the same commit and `row-once` the
// one that keeps a second signed row; there the reader is gone after one refusal.
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openEvidenceJournal } from './evidence-replacement-world.mjs';

const { evidenceAdapter, evidenceOf } = await import('../../../dacs-client/test/helpers/evidence-write-chain.mjs');
const { openDurableWalletJournal } = await import('../../../dacs-client/src/wallet/durable-journal.mjs');
const [directory, readTimeoutMs, cut] = process.argv.slice(2), waiting = new Map();
if (['answer', 'answer-once', 'row-once'].includes(cut)) {
  const file = join(directory, 'evidence.sqlite'), wait = "SELECT value FROM journal_meta WHERE key GLOB 'confirmation-wait:*'";
  const { exec } = Database.prototype;
  const meets = (db) => {
    if (cut === 'row-once') return db.prepare('SELECT COUNT(*) AS kept FROM evidence_creates').get().kept === 2;
    // Before the send the saved time still says `waiting`; only the answer of the send clears it.
    const saved = db.prepare(wait).get();
    return saved !== undefined && !JSON.parse(saved.value).waiting;
  };
  let reader = null, over = false;
  const leave = () => { reader.close(); over = true; };
  Database.prototype.exec = function execBesideReader(sql) {
    const run = () => Reflect.apply(exec, this, [sql]);
    if (over || this.name !== file) return run();
    if (reader === null && sql === 'COMMIT' && meets(this)) {
      reader = new Database(file);
      Reflect.apply(exec, reader, ['BEGIN']);
      reader.prepare(wait).get();
      if (cut !== 'answer') try { return run(); } finally { leave(); }
    }
    if (reader !== null && sql === 'ROLLBACK') leave();
    return run();
  };
}
let asked = 0, go;
const started = new Promise((resolve) => { go = resolve; });
process.on('message', ({ id, value, error }) => {
  if (id === 'go') { go(); return; }
  const { resolve, reject } = waiting.get(id);
  waiting.delete(id);
  if (error) reject(Object.assign(new Error(error.message), { code: error.code })); else resolve(value);
});
const askParent = (target, ...args) => new Promise((resolve, reject) => { asked += 1; waiting.set(asked, { resolve, reject }); process.send({ id: asked, target, args }); });

const approval = Object.fromEntries(['prepare', 'open', 'reopen', 'confirm', 'settle'].map((name) => [name, (...args) => askParent(name, ...args)]));
const handle = (body) => askParent('handle', body);
const fetchImpl = async (url, init = {}) => {
  if (init.method === 'POST') return Response.json(await handle(JSON.parse(init.body)));
  const { status, body } = await askParent('program', String(url));
  return Response.json(body, { status });
};
const journal = openDurableWalletJournal({ path: join(directory, 'reservations.sqlite'), mode: 'open', lockTimeoutMs: 20_000 });
const wallet = evidenceAdapter({ chain: { connection: 'TEST-connection' }, journal, approval: { ...approval, revocationGeneration: () => 0 }, handle, fetchImpl });
const evidence = openEvidenceJournal({ directory, wallet, readTimeoutMs: readTimeoutMs === undefined ? undefined : Number(readTimeoutMs) });
process.send({ target: 'ready' });
await started;
// The seller agent always gives a last payment check, and with it a busy file is answered at once before the send.
const recheck = cut === 'answer-once' ? async () => {} : undefined;
const outcome = await evidence.ensureEvidence({ ...evidenceOf('a'), expectedJournalId: evidence.journalId, authorize: () => true, recheck })
  .then(({ status, txHash }) => ({ status, txHash }), ({ code, message }) => ({ code, message }));
process.send({ target: 'done', args: [{ ...outcome, signatures: wallet.signatures }] }, () => { evidence.close(); journal.close(); process.disconnect(); });
