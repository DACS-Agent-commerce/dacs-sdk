// The seller holds the wallet lane and the commitment lock. Take a single writer
// snapshot of both v1 journals, writing only the transport file. The journal's
// own usage reader checks the totals and every row while both files are stable.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { pathToFileURL } from 'node:url';

const existing = path => pathToFileURL(path).href + '?mode=rw';
const format = 'dacs-durable-wallet-journal';
const requireMatch = ok => { if (!ok) throw new Error('the seller wallet history could not be matched'); };

function snapshot(db, schema, journal, heldKey) {
  const meta = Object.fromEntries(db.prepare(`SELECT key, value FROM ${schema}.meta`).all().map(row => [row.key, row.value]));
  requireMatch(meta.format === format && meta.version === '1' && meta.journal_id === journal.journalId);
  const lock = db.prepare(`SELECT instance, fence FROM ${schema}.locks WHERE key = ?`).get(heldKey);
  requireMatch(lock?.instance === journal.instance && journal.inspectLocks().some(entry =>
    entry.thisInstance && entry.key === heldKey && entry.fence === lock.fence));
  const { rows, maxValueBytes } = journal.usage((key, value) => value);
  return { entries: rows.map(({ key, facts }) => [key, facts]), maxValueBytes };
}

// Only complete confirmation and dispatch pairs for these exact bytes may be folded.
function observedPasses(entries, lane, { key, operationId = key, tx, blockNumber }) {
  const { hash, content: { nonce, reference_block: referenceBlock } } = tx;
  const bytes = Buffer.from(JSON.stringify(tx)), artifactHash = createHash('sha256').update(bytes).digest('hex');
  const rows = entries.filter(([name, value]) => name.startsWith('eb/') && (value.operationId === operationId || value.artifactHash === artifactHash));
  if (rows.length < 6 || rows.length % 6 !== 0) return null;
  const prefix = 'eb/' + encodeURIComponent(lane) + '/' + artifactHash + '/';
  const operation = { operationId, lane, kind: 'create', paidWrite: true, debitOs: '0', pinVersion: rows[0][1].pinVersion, artifactHash };
  if (typeof operation.pinVersion !== 'string' || !operation.pinVersion) return null;
  const encoded = bytes.toString('base64');
  for (const [i, [name, value]] of rows.entries()) {
    const passId = 'p' + (1 + Math.floor(i / 3));
    const stage = (i >= 6 ? 'recovery-' : '') + (i % 6 < 3 ? 'confirm' : 'dispatch');
    const state = ['signed', stage + '-started', stage + '-acknowledged'][i % 3];
    const expected = { ...operation, passId, state };
    if (state === 'signed') expected.bytes = encoded;
    if (state === 'confirm-acknowledged') {
      const { confirmation, gasOperation } = value, data = confirmation?.response?.data;
      if (confirmation?.result !== 200 || data?.valid !== true || !same(data.transaction, tx) || !same(data.gas_operation ?? null, gasOperation)) return null;
      Object.assign(expected, { confirmation, gasOperation });
    }
    if (name !== prefix + passId + '/' + state || !same(value, expected)) return null;
  }
  const audit = { hash, nonce, referenceBlock, blockNumber, outcome: 'included' };
  return { rows, key: prefix + 'p1/observed', value: { ...operation, passId: 'p1', state: 'observed', audit } };
}

function replacePasses(db, source, { rows, key, value }, limit) {
  const text = JSON.stringify(value), bytes = Buffer.byteLength(text);
  requireMatch(bytes <= limit);
  const digest = createHash('sha256').update([format, source.journalId, key, text].join('\n')).digest('hex');
  const busy = db.prepare('SELECT 1 FROM locks WHERE key = ?');
  requireMatch(!busy.get(key) && !rows.some(([name]) => busy.get(name)));
  const remove = db.prepare('DELETE FROM records WHERE key = ? AND value = ?');
  for (const [name, record] of rows.slice(1, -1)) requireMatch(remove.run(name, JSON.stringify(record)).changes === 1);
  // Keep the first signature and the position of the final answer. No sequence number is reused.
  const [last, answer] = rows.at(-1);
  requireMatch(db.prepare('UPDATE records SET key = ?, value = ?, bytes = ?, digest = ? WHERE key = ? AND value = ?')
    .run(key, text, bytes, digest, last, JSON.stringify(answer)).changes === 1);
}

// Whether a list of filed orders names this row's stored version. A list counts alone: its other half can be damaged.
export const isFiledRow = (db, schema, key) => db.prepare(`SELECT 1 FROM ${schema}.records r JOIN main.meta m
  ON m.key GLOB 'archive/*' AND instr(m.value, r.digest) > 0 WHERE r.key = ? LIMIT 1`).get(key) !== undefined;

export function saveObservedHistory({ source, lane, artifacts, key, current }, select) {
  const db = new DatabaseSync(existing(source.path));
  try {
    db.exec('PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL');
    db.prepare('ATTACH DATABASE ? AS artifacts').run(existing(artifacts.path));
    db.exec('BEGIN IMMEDIATE');
    const transport = snapshot(db, 'main', source, lane);
    const wallet = snapshot(db, 'artifacts', artifacts, key);
    const writes = select(transport.entries, wallet.entries);
    if (!writes.length) return false;
    const changes = writes.map(write => observedPasses(transport.entries, lane, write));
    if (changes.includes(null)) return false;
    // A filed order keeps every row. The lists are read in this same writer transaction.
    if (writes.some(({ key }) => isFiledRow(db, 'artifacts', key)) || changes.some(({ rows }) => rows.some(([name]) => isFiledRow(db, 'main', name)))) return false;
    for (const change of changes) replacePasses(db, source, change, transport.maxValueBytes);
    db.exec(`UPDATE meta SET value = CAST((SELECT count(*) FROM records) AS TEXT) WHERE key = 'records';
      UPDATE meta SET value = CAST((SELECT sum(bytes) FROM records) AS TEXT) WHERE key = 'total_bytes'`);
    if (!current()) return false;
    db.exec('COMMIT');
    return true;
  } finally {
    db.close(); // Closing an uncommitted transaction rolls it back.
  }
}
