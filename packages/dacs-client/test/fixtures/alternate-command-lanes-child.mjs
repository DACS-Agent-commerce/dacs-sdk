// Opens a file-backed delegated purchase database in a separate process, verifies that the
// saved payment command lanes match the caller's expectations, and exits with SIGKILL.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const { dbPath, operationId, expectPrimary, expectAlternate } = JSON.parse(process.argv[2]);
const db = new DatabaseSync(dbPath);
const row = db.prepare('SELECT state FROM operations WHERE id = ?').get(operationId);
assert.ok(row, 'operation row must exist on disk');
const protocol = JSON.parse(row.state).protocol;
const decode = (entry) => JSON.parse(Buffer.from(entry.bodyB64, 'base64url').toString('utf8'));
const summarize = (map) => Object.values(map ?? {})
  .filter((entry) => entry.route === '/dacs/v1/payments')
  .map((entry) => ({ stage: entry.stage, txHash: decode(entry).body.payload.txHash }));

assert.deepEqual(summarize(protocol.delegatedCommandHandoffs), expectPrimary);
assert.deepEqual(summarize(protocol.alternateCommandHandoffs), expectAlternate);
db.close();
process.kill(process.pid, 'SIGKILL');
