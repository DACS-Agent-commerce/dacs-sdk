import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBuyerFiles } from '../../src/dacs/buyer-start.mjs';
import { readDurableWalletJournalUsage } from '../../src/wallet/durable-journal.mjs';
import { checkSellerStart } from '../../../dacs-seller/src/dacs/seller-start.mjs';

const message = 'An open purchase has to be finished with the previous version first. Nothing was changed.';
const refusal = { code: 'previous_purchase_open', message };
const worker = fileURLToPath(new URL('./purchase-start-child.mjs', import.meta.url));
const paths = root => [join(root, 'purchases.sqlite'), join(root, 'wallet-journal.sqlite')];
const transport = root => join(root, 'transport/transport.sqlite');
const state = root => join(root, 'seller/seller-state.sqlite');
export function* storeEntries(root, name = '') {
  const path = join(root, name), stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const child of readdirSync(path)) yield* storeEntries(root, join(name, child));
  }
  if (name) yield name;
}

const digest = root => [...storeEntries(root)].sort().map(name => {
  const path = join(root, name);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return [name, 'link', readlinkSync(path)];
  return [name, stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'directory'];
});

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function edit(file, change) {
  const db = new DatabaseSync(file);
  try { return change(db); } finally { db.close(); }
}

function inspect(side, dir, now = Date.now, kept = [], readBuyer = checkBuyerFiles) {
  const before = digest(dir);
  try {
    if (side === 'seller') return checkSellerStart(dir, kept, { now });
    const [file, path] = paths(dir);
    return readBuyer(file, path, DatabaseSync, () => readDurableWalletJournalUsage({
      path, describe: (key, value) => [key, value],
    }).rows.map(row => row.facts), kept, now);
  } finally { assert.deepEqual(digest(dir), before); }
}

export function restart(side, dir, expected = message) {
  const before = digest(dir);
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--disable-warning=UNDICI-EHPA', worker, side, dir], { encoding: 'utf8' });
  assert.ok(child.status > 0);
  assert.equal(child.stderr, expected + '\n');
  assert.equal(child.stdout, '');
  assert.deepEqual(digest(dir), before);
}

async function concurrent(side, dir, expected = refusal, command = side) {
  const before = digest(dir);
  const args = ['--disable-warning=ExperimentalWarning', '--disable-warning=UNDICI-EHPA', worker, command, dir];
  const child = spawn(process.execPath, [...args, 'pause'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  try {
    const entered = await Promise.race([once(child.stdout, 'data').then(([bytes]) => String(bytes)), exit.then(() => 'exited')]);
    assert.equal(entered, 'reading');
    const rival = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.ok(rival.status > 0);
    assert.equal(rival.stderr, expected.message + '\n');
    assert.equal(rival.stdout, '');
  } finally { child.kill('SIGKILL'); await exit; }
  assert.deepEqual(digest(dir), before);
  assert.throws(() => inspect(side, dir), expected);
}

export { digest, paths, directory, edit, state, transport, inspect, concurrent, refusal };

export function openBuyerRefusal(id, reference) {
  const subject = reference ? ' (' + reference + ')' : '';
  return { code: 'previous_purchase_open',
    message: 'Open purchase ' + id + subject + ' must be finished or ended with the previous version first. Nothing was changed.' };
}
