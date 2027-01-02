import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs, {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { checkBuyerFiles } from '../src/dacs/buyer-start.mjs';
import { assertBuyerStoreReady, openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { checkSellerStart } from '../../dacs-seller/src/dacs/seller-start.mjs';
import { createSellerDurableState } from '../../dacs-seller/src/dacs/seller-durable-state.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../dacs-seller/src/dacs/seller-transport-auth.mjs';
import { seller } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { saveBuyer } from './helpers/purchase-start-buyer.mjs';
import { digest, directory, edit, paths, refusal, state, transport } from './helpers/purchase-start-files.mjs';

const COPY_PREFIX = '.dacs-start-check-';
const JNL_MAGIC = Buffer.from('d9d505f920a163d7', 'hex');
const BUYER_START = pathToFileURL(new URL('../src/dacs/buyer-start.mjs', import.meta.url).pathname).href;
const SELLER_START = pathToFileURL(new URL('../../dacs-seller/src/dacs/seller-start.mjs', import.meta.url).pathname).href;

const buyerCheck = (dir, kept = []) => {
  const [file, wallet] = paths(dir);
  return checkBuyerFiles(file, wallet, DatabaseSync, db => {
    const id = db.prepare("SELECT value FROM meta WHERE key = 'journal_id'").get()?.value;
    if (!id) throw new Error('missing journal id');
    return db.prepare('SELECT key, value FROM records ORDER BY seq').all().map(r => [r.key, JSON.parse(r.value)]);
  }, kept, () => Date.now());
};

const openSellerState = dir => createSellerDurableState({
  dir: join(dir, 'seller'),
  integritySigner: { claim: seller.claim, sign: seller.signBytes },
  listingPin: { contentHash: contentHash({ test: 'listing' }) },
});

// A two-sided order that was closed unpaid and gave its place back. The seller's start checks only such orders.
async function saveSellerFinished(dir) {
  mkdirSync(join(dir, 'transport'), { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: transport(dir) });
  const durable = await openSellerState(dir);
  const jobId = generateCanonicalJobId();
  try {
    const { db, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    transaction(() => {
      keepPurchaseProfileWithin(jobId, FIXTURE_PROFILE);
      db.prepare('INSERT INTO kit_slot_retirements (job, job_retired, context_retired) VALUES (?, 1, 1)').run(jobId);
      db.prepare("INSERT INTO kit_terminal_closures VALUES (?, 'aborted-by-self', ?, 'cleanup')").run(jobId, Date.now());
    });
    await durable.withJob(jobId, () => {
      durable.saveSession({ jobId, stage: 'proposed', buyerBundle: { presentedBy: seller.claim } });
    });
  } finally {
    durable.close();
    store.close();
  }
  return jobId;
}

// The lock of an order that is not kept refuses the start by that order's name.
const lockedRefusal = job => ({ ...refusal, message: `${refusal.message} Purchase: ${job.slice(0, 10)}...` });

function makeMasterJournalTrailer(name) {
  const buf = Buffer.from(name, 'utf8');
  let sum = 0;
  for (const b of buf) sum = (sum + b) >>> 0;
  const trailer = Buffer.alloc(buf.length + 16);
  buf.copy(trailer, 0);
  trailer.writeUInt32BE(buf.length, buf.length);
  trailer.writeUInt32BE(sum, buf.length + 4);
  JNL_MAGIC.copy(trailer, buf.length + 8);
  return trailer;
}

function writeWalFrame(walPath, dbPath, change) {
  const tmp = mkdtempSync(join(tmpdir(), 'TEST-wal-'));
  try {
    const copy = join(tmp, 'db.sqlite');
    copyFileSync(dbPath, copy);
    const db = new DatabaseSync(copy);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    change(db);
    copyFileSync(copy + '-wal', walPath);
    db.close();
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function makeHotJournal(dbPath, change) {
  const tmp = mkdtempSync(join(tmpdir(), 'TEST-jnl-'));
  try {
    const copy = join(tmp, 'db.sqlite');
    copyFileSync(dbPath, copy);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(${JSON.stringify(copy)});
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA cache_size = 1;');
      db.function('stop_now', () => process.kill(process.pid, 'SIGKILL'));
      (${change})(db);
    `]);
    assert.equal(child.signal, 'SIGKILL', child.stderr?.toString());
    return { db: readFileSync(copy), journal: readFileSync(copy + '-journal') };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function runChild(code, extraEnv = {}) {
  return spawnSync(process.execPath, [...process.execArgv.filter(a => a !== '--test'), '--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

test('side files without their store are refused on both sides', async t => {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const bdir = directory(t);
    await saveBuyer(bdir, ['unpaid']);
    rmSync(paths(bdir)[0]);
    writeFileSync(paths(bdir)[0] + suffix, Buffer.alloc(16));
    assert.throws(() => buyerCheck(bdir), refusal, 'buyer purchase' + suffix);

    const bdir2 = directory(t);
    await saveBuyer(bdir2, ['unpaid']);
    rmSync(paths(bdir2)[1]);
    writeFileSync(paths(bdir2)[1] + suffix, Buffer.alloc(16));
    assert.throws(() => buyerCheck(bdir2), refusal, 'buyer wallet' + suffix);

    const sdir = directory(t);
    mkdirSync(join(sdir, 'transport'), { mode: 0o700 });
    writeFileSync(transport(sdir) + suffix, Buffer.alloc(16));
    assert.throws(() => checkSellerStart(sdir, []), refusal, 'seller transport' + suffix);

    const sdir2 = directory(t);
    await saveSellerFinished(sdir2);
    assert.doesNotThrow(() => checkSellerStart(sdir2, []));
    writeFileSync(join(sdir2, 'node2-transport.sqlite' + suffix), Buffer.alloc(16));
    assert.throws(() => checkSellerStart(sdir2, []), refusal, 'seller small' + suffix);
  }
});

test('garbage, wrong mode, wrong page size and master-journal side files are refused without altering originals', async t => {
  // Buyer WAL faults
  for (const fault of ['garbage', 'bad-checksum', 'wrong-page', 'wrong-mode-jnl', 'trunc']) {
    const dir = directory(t);
    await saveBuyer(dir, ['unpaid']);
    const [file, wallet] = paths(dir);
    if (fault === 'wrong-mode-jnl') writeFileSync(wallet + '-journal', Buffer.alloc(32));
    else if (fault === 'garbage') writeFileSync(file + '-wal', Buffer.from('not a wal file at all '.repeat(4)));
    else if (fault === 'trunc') writeFileSync(file + '-wal', Buffer.alloc(12, 1));
    else {
      writeWalFrame(file + '-wal', file, db => db.exec('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (\'x\', \'i\', \'s\', \'0\')'));
      const buf = readFileSync(file + '-wal');
      if (fault === 'bad-checksum') buf[28] ^= 0xff;
      if (fault === 'wrong-page') buf.writeUInt32BE(8192, 8);
      writeFileSync(file + '-wal', buf);
    }
    const before = digest(dir);
    assert.throws(() => buyerCheck(dir), refusal, fault);
    assert.deepEqual(digest(dir), before, fault + ' changed originals');
  }

  // Seller rollback journal faults
  for (const fault of ['garbage', 'wrong-page', 'wrong-sector', 'wrong-mode-wal', 'wrong-mode-shm', 'master-journal', 'trunc']) {
    const dir = directory(t);
    await saveSellerFinished(dir);
    const file = transport(dir);
    if (fault === 'wrong-mode-wal') writeFileSync(file + '-wal', Buffer.alloc(32));
    else if (fault === 'wrong-mode-shm') writeFileSync(file + '-shm', Buffer.alloc(32));
    else if (fault === 'garbage') writeFileSync(file + '-journal', Buffer.from('not a journal file '.repeat(4)));
    else if (fault === 'trunc') writeFileSync(file + '-journal', Buffer.alloc(12, 1));
    else {
      const j = Buffer.alloc(512);
      JNL_MAGIC.copy(j, 0);
      j.writeUInt32BE(0, 8);
      j.writeUInt32BE(1, 16);
      j.writeUInt32BE(fault === 'wrong-sector' ? 333 : 512, 20);
      j.writeUInt32BE(fault === 'wrong-page' ? 8192 : 4096, 24);
      writeFileSync(file + '-journal', fault === 'master-journal' ? Buffer.concat([j, makeMasterJournalTrailer(join(dir, 'other-mj12345678'))]) : j);
    }
    const before = digest(dir);
    assert.throws(() => checkSellerStart(dir, []), refusal, fault);
    assert.deepEqual(digest(dir), before, fault + ' changed originals');
  }
});

const procTagScript = `
  import { readFileSync, statSync } from 'node:fs';
  const s = readFileSync('/proc/self/stat', 'utf8');
  const start = s.slice(s.lastIndexOf(')') + 2).split(' ')[19];
  const ns = statSync('/proc/self/ns/pid', { bigint: true }).ino.toString();
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  console.log(process.pid + '-' + start + '-' + ns + '-' + boot);
`;
function exitedCopyTag() {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', procTagScript], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return `${out.stdout.trim()}-${randomBytes(8).toString('hex')}`;
}
async function liveCopyTag(t) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', procTagScript + 'setInterval(() => {}, 10000);'], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { child.stdout.destroy(); child.stderr.destroy(); child.kill('SIGKILL'); child.unref(); });
  const [chunk] = await once(child.stdout, 'data');
  return `${chunk.toString('utf8').trim()}-${randomBytes(8).toString('hex')}`;
}

test('leftover copy cleanup touches only owned exited-owner directories and ignores live, other-boot, symlinks, or undeletable entries', async t => {
  const bdir = directory(t);
  await saveBuyer(bdir, ['unpaid']);
  const owned = join(bdir, COPY_PREFIX + exitedCopyTag());
  const live = join(bdir, COPY_PREFIX + await liveCopyTag(t));
  const otherBoot = join(bdir, COPY_PREFIX + `1-1-1-bt999999-${randomBytes(8).toString('hex')}`);
  const oldFormat = join(bdir, COPY_PREFIX + randomBytes(12).toString('hex'));
  const locked = join(bdir, COPY_PREFIX + exitedCopyTag());
  const regular = join(bdir, COPY_PREFIX + 'keep-file');
  const other = join(bdir, '.dacs-start-other-keep');
  const targetDir = directory(t);
  const link = join(bdir, COPY_PREFIX + 'link');
  mkdirSync(owned, { mode: 0o700 });
  writeFileSync(join(owned, 'half'), 'partial');
  mkdirSync(live, { mode: 0o700 });
  mkdirSync(otherBoot, { mode: 0o700 });
  mkdirSync(oldFormat, { mode: 0o700 });
  mkdirSync(locked, { mode: 0o700 });
  writeFileSync(join(locked, 'stuck'), 'keep');
  chmodSync(locked, 0o500);
  writeFileSync(regular, 'keep');
  mkdirSync(other, { mode: 0o700 });
  symlinkSync(targetDir, link);

  try {
    buyerCheck(bdir);
    assert.equal(existsSync(owned), false);
    assert.equal(existsSync(live), true, 'live owner copy must not be removed');
    assert.equal(existsSync(otherBoot), true, 'other-boot copy must not be removed');
    assert.equal(existsSync(oldFormat), true, 'untagged copy must not be removed');
    assert.equal(existsSync(regular), true);
    assert.equal(existsSync(other), true);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(existsSync(targetDir), true);
  } finally { chmodSync(locked, 0o700); }

  const sdir = directory(t);
  await saveSellerFinished(sdir);
  const sOwned = join(sdir, 'transport', COPY_PREFIX + exitedCopyTag());
  const sLive = join(sdir, 'transport', COPY_PREFIX + await liveCopyTag(t));
  mkdirSync(sOwned, { mode: 0o700 });
  mkdirSync(sLive, { mode: 0o700 });
  checkSellerStart(sdir, [FIXTURE_PROFILE.revision]);
  assert.equal(existsSync(sOwned), false);
  assert.equal(existsSync(sLive), true, 'live seller owner copy must not be removed');
});

test('a clean zeroed PERSIST rollback journal is accepted on both buyer and seller start checks', async t => {
  const bdir = directory(t);
  await saveBuyer(bdir, ['unpaid']);
  const [file, wallet] = paths(bdir);
  const persistBuyer = new DatabaseSync(file);
  persistBuyer.exec("PRAGMA journal_mode = PERSIST; INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('p1', 'i', 's', '0');");
  const persistStat = statSync(file + '-journal');
  assert.ok(persistStat.size >= 28, 'PERSIST journal stays on disk');
  assert.ok(readFileSync(file + '-journal').subarray(0, 28).equals(Buffer.alloc(28)), 'PERSIST header is zeroed');
  persistBuyer.close();
  assert.doesNotThrow(() => buyerCheck(bdir, []));
  assert.ok(existsSync(wallet));

  const sdir = directory(t);
  await saveSellerFinished(sdir);
  const sdb = new DatabaseSync(transport(sdir));
  sdb.exec("PRAGMA journal_mode = PERSIST; INSERT INTO peer_meta (key, value) VALUES ('persist-k', 'v');");
  assert.ok(readFileSync(transport(sdir) + '-journal').subarray(0, 28).equals(Buffer.alloc(28)));
  sdb.close();
  assert.doesNotThrow(() => checkSellerStart(sdir, [FIXTURE_PROFILE.revision]));
});

test('copy directory is mode 0700, copied files are 0600, shm is never copied, and copy is removed on pass and throw', async t => {
  const bdir = directory(t);
  await saveBuyer(bdir, ['unpaid']);
  const [file, wallet] = paths(bdir);
  writeWalFrame(wallet + '-wal', wallet, db => db.exec("UPDATE meta SET value = '1' WHERE key = 'fence'"));
  writeFileSync(wallet + '-shm', Buffer.alloc(32, 9));
  chmodSync(wallet, 0o644);
  const child = runChild(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename, dirname } from 'node:path';
    import { DatabaseSync } from 'node:sqlite';
    const seen = { dirModes: [], files: [] };
    const realOpen = fs.openSync;
    fs.openSync = function(p, flags, mode) {
      if (String(p).includes(${JSON.stringify(COPY_PREFIX)}) && typeof flags === 'number' && (flags & fs.constants.O_CREAT)) {
        seen.dirModes.push(fs.lstatSync(dirname(String(p))).mode & 0o777);
        seen.files.push([basename(String(p)), mode & 0o777]);
      }
      return realOpen.call(this, p, flags, mode);
    };
    syncBuiltinESMExports();
    const { checkBuyerFiles } = await import(${JSON.stringify(BUYER_START)});
    checkBuyerFiles(${JSON.stringify(file)}, ${JSON.stringify(wallet)}, DatabaseSync, () => [], [], () => Date.now());
    console.log(JSON.stringify(seen));
  `);
  assert.equal(child.status, 0, child.stderr);
  const seen = JSON.parse(child.stdout.trim());
  assert.ok(seen.dirModes.length >= 2);
  assert.ok(seen.dirModes.every(m => m === 0o700));
  assert.ok(seen.files.some(([n, m]) => n === 'wallet-journal.sqlite' && m === 0o600));
  assert.ok(seen.files.some(([n, m]) => n === 'wallet-journal.sqlite-wal' && m === 0o600));
  assert.equal(seen.files.some(([n]) => n.endsWith('-shm')), false);
  assert.equal(readdirSync(bdir).some(n => n.startsWith(COPY_PREFIX)), false);
});

test('refuses with the same sentence when copy fails (no permission or no space) and leaves nothing half copied', async t => {
  const bdir = directory(t);
  await saveBuyer(bdir, ['unpaid']);
  const [file, wallet] = paths(bdir);
  writeWalFrame(wallet + '-wal', wallet, db => db.exec("UPDATE meta SET value = '1' WHERE key = 'fence'"));

  // Simulated ENOSPC during copy leaves no leftover copy directory.
  const enospc = runChild(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    const realWrite = fs.writeSync;
    let first = true;
    fs.writeSync = function(...args) {
      if (first) { first = false; throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); }
      return realWrite.apply(this, args);
    };
    syncBuiltinESMExports();
    const { checkBuyerFiles } = await import(${JSON.stringify(BUYER_START)});
    try { checkBuyerFiles(${JSON.stringify(file)}, ${JSON.stringify(wallet)}, DatabaseSync, () => [], [], () => Date.now()); process.exit(2); }
    catch (e) { console.log(JSON.stringify({ code: e.code, message: e.message })); }
  `);
  assert.equal(enospc.status, 0, enospc.stderr);
  assert.deepEqual(JSON.parse(enospc.stdout.trim()), refusal);
  assert.equal(readdirSync(bdir).some(n => n.startsWith(COPY_PREFIX)), false);

  // Read-only directory refuses with same sentence (skipped only if root).
  if (process.getuid?.() !== 0) {
    chmodSync(bdir, 0o500);
    try {
      assert.throws(() => buyerCheck(bdir), refusal);
      assert.equal(readdirSync(bdir).some(n => n.startsWith(COPY_PREFIX)), false);
    } finally { chmodSync(bdir, 0o700); }
  }
});

test('a copy that cannot be deleted at the end leaves the answer of either start check as it is', async t => {
  // A rollback journal that stays on disk has the check read a copy.
  const kept = (file, sql) => edit(file, db => db.exec(`PRAGMA journal_mode = PERSIST; ${sql}`));
  const account = "INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('p1', 'i', 's', '0');";
  const [buyerFree, buyerOpen, sellerFree, sellerOpen] = [directory(t), directory(t), directory(t), directory(t)];
  await saveBuyer(buyerFree, ['unpaid']);
  kept(paths(buyerFree)[0], account);
  await saveBuyer(buyerOpen, ['uncertain']);
  kept(paths(buyerOpen)[0], account);
  await saveSellerFinished(sellerFree);
  kept(transport(sellerFree), "INSERT INTO peer_meta (key, value) VALUES ('k', 'v');");
  const job = await saveSellerFinished(sellerOpen);
  kept(state(sellerOpen), `INSERT INTO seller_locks (job, owner, pid) VALUES ('${job}', 'o', 1);`);

  const buyerOpenRefusal = edit(paths(buyerOpen)[0], db => {
    const row = db.prepare("SELECT id, terms FROM operations WHERE kind = 'purchase'").get();
    return { code: 'previous_purchase_open', message: `Open purchase ${row.id} (${JSON.parse(row.terms).seller.claim}) must be finished or ended with the previous version first. Nothing was changed.` };
  });
  const { rmSync: remove } = fs, left = new Set();
  const locked = t.mock.method(fs, 'rmSync', (path, options) => {
    if (!basename(String(path)).startsWith(COPY_PREFIX)) return remove(path, options);
    left.add(dirname(path));
    throw Object.assign(new Error('TEST the copy is in use'), { code: 'EBUSY' });
  });
  syncBuiltinESMExports();
  try {
    assert.doesNotThrow(() => buyerCheck(buyerFree));
    assert.throws(() => buyerCheck(buyerOpen), buyerOpenRefusal);
    assert.doesNotThrow(() => checkSellerStart(sellerFree, []));
    assert.throws(() => checkSellerStart(sellerOpen, []), lockedRefusal(job));
  } finally {
    locked.mock.restore();
    syncBuiltinESMExports();
  }
  const copies = [buyerFree, buyerOpen, join(sellerFree, 'transport'), join(sellerOpen, 'seller')];
  assert.deepEqual([...left], copies);
  for (const dir of copies) assert.equal(readdirSync(dir).filter(name => name.startsWith(COPY_PREFIX)).length, 1, 'the copy is still there');
});

test('original file change during copy is refused', async t => {
  const bdir = directory(t);
  await saveBuyer(bdir, ['unpaid']);
  const [file, wallet] = paths(bdir);
  writeWalFrame(wallet + '-wal', wallet, db => db.exec("UPDATE meta SET value = '1' WHERE key = 'fence'"));
  const child = runChild(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    const realWrite = fs.writeSync;
    let changed = false;
    fs.writeSync = function(...args) {
      const n = realWrite.apply(this, args);
      if (!changed) { changed = true; fs.appendFileSync(${JSON.stringify(wallet + '-wal')}, Buffer.alloc(1)); }
      return n;
    };
    syncBuiltinESMExports();
    const { checkBuyerFiles } = await import(${JSON.stringify(BUYER_START)});
    try { checkBuyerFiles(${JSON.stringify(file)}, ${JSON.stringify(wallet)}, DatabaseSync, () => [], [], () => Date.now()); process.exit(2); }
    catch (e) { console.log(JSON.stringify({ code: e.code, message: e.message })); }
  `);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), refusal);
  assert.equal(readdirSync(bdir).some(n => n.startsWith(COPY_PREFIX)), false);
});

test('buyer judges restored WAL state: main finished with open WAL refuses; main open with finished WAL passes', async t => {
  const replaceFrom = (target, source) => {
    const tables = ['accounts', 'operations', 'write_coordinates', 'operation_events'];
    const dump = edit(source, db => Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM ${name}`).all()])));
    writeWalFrame(target + '-wal', target, db => {
      db.exec('PRAGMA foreign_keys = OFF');
      for (const name of [...tables].reverse()) db.exec(`DELETE FROM ${name}`);
      for (const name of tables) {
        for (const row of dump[name]) {
          const cols = Object.keys(row);
          db.prepare(`INSERT INTO ${name} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => row[c]));
        }
      }
      db.exec('PRAGMA foreign_keys = ON');
    });
  };
  const namedRefusal = dir => {
    const row = edit(paths(dir)[0], db => db.prepare("SELECT id, terms FROM operations WHERE kind = 'purchase'").get());
    return { code: 'previous_purchase_open', message: `Open purchase ${row.id} (${JSON.parse(row.terms).seller.claim}) must be finished or ended with the previous version first. Nothing was changed.` };
  };
  // Main looks finished, WAL holds open payment (uncertain row) -> refused.
  const d1 = directory(t);
  await saveBuyer(d1, ['finished']);
  edit(paths(d1)[0], db => db.exec('PRAGMA journal_mode = WAL'));
  assert.doesNotThrow(() => buyerCheck(d1, []));
  const openCopy = directory(t);
  await saveBuyer(openCopy, ['uncertain']);
  const openRefusal = namedRefusal(openCopy);
  replaceFrom(paths(d1)[0], paths(openCopy)[0]);
  const before1 = digest(d1);
  assert.throws(() => buyerCheck(d1, []), openRefusal);
  assert.deepEqual(digest(d1), before1);

  // Reverse: main looks open, WAL holds finished state -> goes on.
  const d2 = directory(t);
  await saveBuyer(d2, ['uncertain']);
  const d2Refusal = namedRefusal(d2);
  edit(paths(d2)[0], db => db.exec('PRAGMA journal_mode = WAL'));
  assert.throws(() => buyerCheck(d2, []), d2Refusal);
  const finCopy = directory(t);
  await saveBuyer(finCopy, ['finished']);
  replaceFrom(paths(d2)[0], paths(finCopy)[0]);
  const before2 = digest(d2);
  assert.doesNotThrow(() => buyerCheck(d2, []));
  assert.deepEqual(digest(d2), before2);

  // Wallet journal: main has no lock, WAL adds lock -> refused; reverse -> passes.
  const insertLock = "INSERT INTO locks (key, token, instance, pid, fence, acquired_at) VALUES ('k', 't', 'i', 1, 1, '0')";
  const w1 = directory(t);
  await saveBuyer(w1, ['unpaid']);
  const [, wj1] = paths(w1);
  writeWalFrame(wj1 + '-wal', wj1, db => db.exec(insertLock));
  assert.throws(() => buyerCheck(w1, []), refusal);

  const w2 = directory(t);
  await saveBuyer(w2, ['unpaid']);
  const [, wj2] = paths(w2);
  edit(wj2, db => db.exec(insertLock));
  assert.throws(() => buyerCheck(w2, []), refusal);
  writeWalFrame(wj2 + '-wal', wj2, db => db.exec("DELETE FROM locks WHERE key = 'k'"));
  assert.doesNotThrow(() => buyerCheck(w2, []));
});

test('a wallet lock refuses the start while its holder may run, and not after its process was killed', async t => {
  const dir = directory(t);
  await saveBuyer(dir, ['unpaid']);
  const [, wallet] = paths(dir);
  // A real process takes the lock and stays in its work until it is killed. It can release nothing.
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openDurableWalletJournal } from ${JSON.stringify(new URL('../src/wallet/durable-journal.mjs', import.meta.url).href)};
    const journal = openDurableWalletJournal({ path: ${JSON.stringify(wallet)}, mode: 'open' });
    setInterval(() => {}, 1000);
    await journal.withWalletLock('TEST-lane', () => { process.stdout.write('held'); return new Promise(() => {}); });
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { holder.kill('SIGKILL'); });
  const [text] = await once(holder.stdout, 'data');
  assert.equal(String(text), 'held');
  assert.throws(() => buyerCheck(dir, []), refusal, 'a running holder');
  const closed = once(holder, 'close');
  holder.kill('SIGKILL');
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  const before = digest(dir);
  assert.doesNotThrow(() => buyerCheck(dir, []));
  assert.deepEqual(digest(dir), before, 'the check itself removes no lock');
  // One lock that is not proven free is enough to refuse.
  edit(wallet, db => db.exec("INSERT INTO locks (key, token, instance, pid, fence, acquired_at) VALUES ('k', 't', 'i', 1, 99, '0')"));
  assert.throws(() => buyerCheck(dir, []), refusal, 'an unreadable holder beside the killed one');
});

test('seller judges restored side files: main clean with open journal or WAL refuses; reverse passes', async t => {
  // Seller WAL small file (node2-transport.sqlite): main clean, WAL adds lock -> refused; reverse -> passes.
  const insertLock = "INSERT INTO locks (key, token, instance, pid, fence, acquired_at) VALUES ('k', 't', 'i', 1, 1, '0')";
  const s1 = directory(t);
  await saveSellerFinished(s1);
  const nj1 = join(s1, 'node2-transport.sqlite');
  openDurableWalletJournal({ path: nj1, mode: 'create' }).close();
  writeWalFrame(nj1 + '-wal', nj1, db => db.exec(insertLock));
  const b1 = digest(s1);
  assert.throws(() => checkSellerStart(s1, []), refusal);
  assert.deepEqual(digest(s1), b1);

  const s2 = directory(t);
  await saveSellerFinished(s2);
  const nj2 = join(s2, 'node2-transport.sqlite');
  openDurableWalletJournal({ path: nj2, mode: 'create' }).close();
  edit(nj2, db => db.exec(insertLock));
  assert.throws(() => checkSellerStart(s2, []), refusal);
  writeWalFrame(nj2 + '-wal', nj2, db => db.exec("DELETE FROM locks WHERE key = 'k'"));
  assert.doesNotThrow(() => checkSellerStart(s2, []));

  // Seller rollback DB (seller-state.sqlite): main unlocked (clean), hot journal rolls back to locked -> refused.
  const s3 = directory(t);
  const job3 = await saveSellerFinished(s3);
  edit(state(s3), db => db.prepare('INSERT INTO seller_locks (job, owner, pid) VALUES (?, ?, ?)').run(job3, 'o', 1));
  const snap3 = makeHotJournal(state(s3), `db => {
    db.exec("CREATE TEMP TRIGGER s AFTER DELETE ON seller_locks BEGIN SELECT stop_now(); END");
    db.exec("BEGIN IMMEDIATE; DELETE FROM seller_locks; COMMIT;");
  }`);
  writeFileSync(state(s3), snap3.db);
  writeFileSync(state(s3) + '-journal', snap3.journal);
  const b3 = digest(s3);
  assert.throws(() => checkSellerStart(s3, []), lockedRefusal(job3));
  assert.deepEqual(digest(s3), b3);

  // Reverse: main locked, hot journal rolls back to unlocked (clean) -> passes.
  const s4 = directory(t);
  const job4 = await saveSellerFinished(s4);
  const snap4 = makeHotJournal(state(s4), `db => {
    db.exec("CREATE TEMP TRIGGER s AFTER INSERT ON seller_locks BEGIN SELECT stop_now(); END");
    db.exec("BEGIN IMMEDIATE; INSERT INTO seller_locks (job, owner, pid) VALUES ('${job4}', 'o', 1); COMMIT;");
  }`);
  // Inject a committed lock into main file while keeping the hot journal that reverts to unlocked.
  edit(state(s4), db => db.prepare('INSERT INTO seller_locks (job, owner, pid) VALUES (?, ?, ?)').run(job4, 'o', 1));
  writeFileSync(state(s4) + '-journal', snap4.journal);
  // Make sure magic is hot so SQLite rolls back to the clean original page.
  if (!readFileSync(state(s4) + '-journal').subarray(0, 8).equals(JNL_MAGIC)) {
    // Use cache_size=1 multi-row transaction so SQLite flushes and syncs the journal header with JNL_MAGIC.
    const s4b = directory(t);
    const job4b = await saveSellerFinished(s4b);
    const pad = 'p'.repeat(500);
    const hot = makeHotJournal(state(s4b), `db => {
      db.exec("CREATE TEMP TRIGGER s AFTER INSERT ON seller_locks WHEN NEW.job = 'pad50' BEGIN SELECT stop_now(); END");
      db.exec("BEGIN IMMEDIATE");
      const ins = db.prepare("INSERT INTO seller_locks (job, owner, pid) VALUES (?, ?, 1)");
      for (let i = 0; i <= 50; i++) ins.run(i === 50 ? 'pad50' : 'pad' + i, ${JSON.stringify(pad)});
      db.exec("COMMIT");
    }`);
    assert.ok(hot.journal.subarray(0, 8).equals(JNL_MAGIC));
    // First confirm main alone (with committed lock) refuses, then add the hot journal reverting to unlocked.
    edit(state(s4b), db => db.prepare('INSERT INTO seller_locks (job, owner, pid) VALUES (?, ?, ?)').run(job4b, 'o', 1));
    assert.throws(() => checkSellerStart(s4b, []), lockedRefusal(job4b));
    writeFileSync(state(s4b), hot.db);
    writeFileSync(state(s4b) + '-journal', hot.journal);
    assert.doesNotThrow(() => checkSellerStart(s4b, []));
  } else {
    assert.doesNotThrow(() => checkSellerStart(s4, []));
  }
});

test('real SIGKILL restarts across wallet journal, purchases, transport and state stores, twice in a row, during copy and before first write', async t => {
  // Buyer: SIGKILL on wallet journal and purchases twice in a row, then kill after check before first write.
  const bdir = directory(t);
  await saveBuyer(bdir, ['unpaid']);
  const [purchases, wallet] = paths(bdir);
  for (let round = 1; round <= 2; round++) {
    const kWallet = runChild(`
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(${JSON.stringify(wallet)});
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      db.function('die', () => process.kill(process.pid, 'SIGKILL'));
      db.exec('CREATE TEMP TRIGGER s AFTER UPDATE ON meta BEGIN SELECT die(); END');
      db.exec("BEGIN IMMEDIATE; UPDATE meta SET value = '${round}' WHERE key = 'fence'; COMMIT;");
    `);
    assert.equal(kWallet.signal, 'SIGKILL', kWallet.stderr);
    const kPurch = runChild(`
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(${JSON.stringify(purchases)});
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      db.function('die', () => process.kill(process.pid, 'SIGKILL'));
      db.exec('CREATE TEMP TRIGGER s AFTER INSERT ON accounts BEGIN SELECT die(); END');
      db.exec("BEGIN IMMEDIATE; INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('r${round}', 'i', 's', '0'); COMMIT;");
    `);
    assert.equal(kPurch.signal, 'SIGKILL', kPurch.stderr);
    const recheck = await assertBuyerStoreReady(purchases, wallet);
    const begin = recheck?.();
    const db = new DatabaseSync(pathToFileURL(purchases).href + '?mode=rw');
    try { begin?.(db); db.exec('COMMIT'); } finally { db.close(); }
    openDurableWalletJournal({ path: wallet, mode: 'open' }).close();
  }
  assert.equal(edit(purchases, db => db.prepare("SELECT count(*) AS n FROM operations WHERE kind = 'purchase'").get().n), 1);

  // Kill during copy -> leftover copy removed at next start -> check passes.
  writeWalFrame(wallet + '-wal', wallet, db => db.exec("UPDATE meta SET value = '2' WHERE key = 'fence'"));
  const kCopy = runChild(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    const realWrite = fs.writeSync;
    fs.writeSync = function(...args) { realWrite.apply(this, args); process.kill(process.pid, 'SIGKILL'); };
    syncBuiltinESMExports();
    const { checkBuyerFiles } = await import(${JSON.stringify(BUYER_START)});
    checkBuyerFiles(${JSON.stringify(purchases)}, ${JSON.stringify(wallet)}, DatabaseSync, () => [], [], () => Date.now());
  `);
  assert.equal(kCopy.signal, 'SIGKILL', kCopy.stderr);
  assert.equal(readdirSync(bdir).some(n => n.startsWith(COPY_PREFIX)), true);
  assert.doesNotThrow(() => buyerCheck(bdir, []));
  assert.equal(readdirSync(bdir).some(n => n.startsWith(COPY_PREFIX)), false);

  // Kill directly after check and before first write -> next start works cleanly.
  const kAfter = runChild(`
    import { DatabaseSync } from 'node:sqlite';
    const { checkBuyerFiles } = await import(${JSON.stringify(BUYER_START)});
    checkBuyerFiles(${JSON.stringify(purchases)}, ${JSON.stringify(wallet)}, DatabaseSync, () => [], [], () => Date.now());
    process.kill(process.pid, 'SIGKILL');
  `);
  assert.equal(kAfter.signal, 'SIGKILL', kAfter.stderr);
  assert.doesNotThrow(() => buyerCheck(bdir, []));

  // Seller: SIGKILL on transport and state twice in a row, then kill after check before first write.
  const sdir = directory(t);
  await saveSellerFinished(sdir);
  for (let round = 1; round <= 2; round++) {
    const kTrans = runChild(`
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(${JSON.stringify(transport(sdir))});
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
      db.function('die', () => process.kill(process.pid, 'SIGKILL'));
      db.exec('CREATE TEMP TRIGGER s AFTER INSERT ON peer_meta BEGIN SELECT die(); END');
      db.exec("BEGIN IMMEDIATE; INSERT INTO peer_meta (key, value) VALUES ('k${round}', 'v'); COMMIT;");
    `);
    assert.equal(kTrans.signal, 'SIGKILL', kTrans.stderr);
    const kState = runChild(`
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(${JSON.stringify(state(sdir))});
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
      db.function('die', () => process.kill(process.pid, 'SIGKILL'));
      db.exec('CREATE TEMP TRIGGER s AFTER INSERT ON seller_locks BEGIN SELECT die(); END');
      db.exec("BEGIN IMMEDIATE; INSERT INTO seller_locks (job, owner, pid) VALUES ('j${round}', 'o', 1); COMMIT;");
    `);
    assert.equal(kState.signal, 'SIGKILL', kState.stderr);
    const st = createSellerTransportStore({ path: transport(sdir) });
    st.close();
    const durable = await openSellerState(sdir);
    durable.close();
  }
  const kSellerAfter = runChild(`
    const { checkSellerStart } = await import(${JSON.stringify(SELLER_START)});
    checkSellerStart(${JSON.stringify(sdir)}, [${JSON.stringify(FIXTURE_PROFILE.revision)}]);
    process.kill(process.pid, 'SIGKILL');
  `);
  assert.equal(kSellerAfter.signal, 'SIGKILL', kSellerAfter.stderr);
  assert.doesNotThrow(() => checkSellerStart(sdir, [FIXTURE_PROFILE.revision]));
  assert.equal(edit(transport(sdir), db => db.prepare('SELECT count(*) AS n FROM kit_purchase_profiles').get().n), 1);
  assert.equal(edit(state(sdir), db => db.prepare('SELECT count(*) AS n FROM seller_locks').get().n), 0);
});

const HOST_ARGS = process.execArgv.filter(arg => !arg.startsWith('--test'));
async function hostRun(args) {
  const child = spawn(process.execPath, [...HOST_ARGS, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code, signal] = await once(child, 'close');
  return { code, signal, stdout, stderr };
}

// The child starts its seller with onWindowDeployment; this preload serves that start the practice deployment.
const ORDER_DEPLOYMENT = new URL('../../dacs-seller/test/helpers/order-deployment-register.mjs', import.meta.url).href;
const SELLER_HOST_CHILD = fileURLToPath(new URL('../../dacs-seller/test/helpers/first-purchase-host-child.mjs', import.meta.url));
test('real seller host purchase survives SIGKILL after payment reported and finishes delivered once', { timeout: 180_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-crash-host-seller-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directories = { data: join(root, 'data'), wallet: join(root, 'wallet') };
  for (const dir of Object.values(directories)) mkdirSync(dir, { mode: 0o700 });
  const tape = join(root, 'events.jsonl');
  const runHostChild = (spec, seq) => {
    const specFile = join(root, `spec-${seq}.json`);
    writeFileSync(specFile, JSON.stringify(spec));
    return hostRun(['--import', ORDER_DEPLOYMENT, SELLER_HOST_CHILD, specFile]);
  };
  const first = await runHostChild({ directories, tape, killAt: 'after-payment-reported', retained: null, job: null }, 1);
  assert.equal(first.signal, 'SIGKILL', `expected SIGKILL, got code=${first.code} signal=${first.signal}: ${first.stderr}`);
  const events = readFileSync(tape, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const killed = events.find(e => e.name === 'killed');
  const retained = events.findLast(e => e.name === 'retained')?.dump ?? null;
  const job = events.find(e => e.name === 'job');
  assert.equal(killed?.at, 'after-payment-reported');
  assert.ok(retained && job);
  const second = await runHostChild({ directories, tape, killAt: null, retained, job: { phase: 'payment', jobId: job.jobId, txHash: job.txHash } }, 2);
  assert.equal(second.code, 0, second.stderr);
  const out = JSON.parse(second.stdout.trim().split('\n').at(-1));
  const before = killed.beforeCounts ?? { evidenceSignatures: 0, walletSignatures: 0, walletBroadcasts: 0 };
  assert.equal(out.delivered, 'delivered', JSON.stringify(out.answer));
  assert.deepEqual({
    ...out.counts,
    evidenceSignatures: before.evidenceSignatures + out.counts.evidenceSignatures,
    walletSignatures: before.walletSignatures + out.counts.walletSignatures,
    walletBroadcasts: before.walletBroadcasts + out.counts.walletBroadcasts,
  }, { admissions: 1, challenges: 1, allocations: 1, transfers: 1, deliverable: 1, evidence: 1, deliveryEvidence: 1, evidenceSignatures: 2, walletSignatures: 1, walletBroadcasts: 1 });
});

const BUYER_HOST_CHILD = fileURLToPath(new URL('./helpers/buyer-host-course-child.mjs', import.meta.url));
test('real buyer host purchase survives SIGKILL at its Agreement, its payment and its settlement and finishes delivered once', { timeout: 180_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-crash-host-buyer-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'buyer'), result = join(root, 'result.json'), specFile = join(root, 'spec.json');
  mkdirSync(directory, { mode: 0o700 });
  // The chain and the seller live on in their own process while the buyer's is killed and started again.
  const other = spawn(process.execPath, [...HOST_ARGS, BUYER_HOST_CHILD, 'seller'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => other.kill('SIGKILL'));
  const [remote] = await once(other, 'message');
  const signed = {};
  let last;
  for (const killAt of ['agreement-sent', 'payment-sent', 'payment-settled', null]) {
    writeFileSync(specFile, JSON.stringify({ remote, directory, result, killAt, first: last === undefined }));
    const run = await hostRun([BUYER_HOST_CHILD, 'buyer', specFile]);
    assert.deepEqual([run.code, run.signal], killAt === null ? [0, null] : [null, 'SIGKILL'], `${killAt}: ${run.stderr}`);
    last = JSON.parse(readFileSync(result, 'utf8'));
    assert.equal(last.at, killAt);
    for (const [name, count] of Object.entries(last.signatures)) signed[name] = (signed[name] ?? 0) + count;
  }
  assert.deepEqual([last.status, last.stage], ['settled_verified', 'delivered']);
  assert.deepEqual(signed, { begin: 1, delegation: 1, presentation: 1, agreement: 1, approval: 1, agreementCreate: 1, transfer: 1 });
  const ended = once(other, 'exit'), counted = once(other, 'message');
  other.send('count');
  assert.deepEqual((await counted)[0], { agreements: 1, commitments: 1, transfers: 1, deliverables: 1, evidence: 2, evidenceSignatures: 2 });
  assert.deepEqual(await ended, [0, null]);
});
