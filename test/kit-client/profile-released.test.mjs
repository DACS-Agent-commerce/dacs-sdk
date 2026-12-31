import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import { directory, edit, paths, state, storeEntries } from '../../packages/dacs-client/test/helpers/purchase-start-files.mjs';
import { createSellerDurableState } from '../../packages/dacs-seller/src/dacs/seller-durable-state.mjs';
import { integrityRoleOf } from '../../packages/dacs-seller/test/helpers/agent-signing.mjs';
import { mnemonicSigner } from '../../packages/dacs-seller/test/helpers/seller-wallet-session-world.mjs';
import { FIXTURE, RELEASED_STATES, readFiles, readRows, writeFiles, writeRows } from './released-purchase.mjs';
import { copyStore, program, releasedPayment } from './profile-build.mjs';
import { checkStart } from './profile-start.mjs';

const { states, seller } = JSON.parse(brotliDecompressSync(readFileSync(FIXTURE)));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function ordered(store) {
  if (typeof store === 'string') return store;
  if (!store.schema) return Object.fromEntries(Object.entries(store).map(([name, value]) => [name, ordered(value)]));
  const schema = store.schema.map(sql => {
    const [, type, name] = /^CREATE (?:UNIQUE )?(TABLE|INDEX) ([^\s(]+)/i.exec(sql);
    return { type, name, sql };
  });
  schema.sort((a, b) => compare(a.type, b.type) || compare(a.name, b.name));
  return { ...store, schema };
}

test('schema names sort by code unit within each type', () => {
  const { schema } = ordered({ schema: ['CREATE TABLE apple (id)', 'CREATE TABLE Zoo (id)', 'CREATE INDEX ix ON apple (id)'] });
  assert.deepEqual(schema.map(row => row.name), ['ix', 'Zoo', 'apple']);
});

test('a store copy preserves relative links and read-only directories', t => {
  const root = directory(t), dir = join(root, 'closed');
  mkdirSync(dir);
  writeFileSync(join(dir, 'row'), 'saved', { mode: 0o600 });
  symlinkSync('../absent', join(dir, 'link'));
  symlinkSync('closed', join(root, 'alias'));
  chmodSync(dir, 0o500);
  let copy;
  try {
    copy = join(copyStore(t, root), 'closed');
    assert.deepEqual([...storeEntries(root)].sort(), ['alias', 'closed', 'closed/link', 'closed/row']);
    assert.equal(lstatSync(copy).mode & 0o777, 0o500);
    assert.equal(readlinkSync(join(copy, 'link')), '../absent');
    assert.equal(readFileSync(join(copy, 'row'), 'utf8'), 'saved');
  } finally {
    chmodSync(dir, 0o700);
    if (copy) chmodSync(copy, 0o700);
  }
});

for (const stage of RELEASED_STATES) test('buyer preserves released purchase at ' + stage, t => {
  const root = directory(t), [file, wallet] = paths(root);
  const { database, journal } = states[stage];
  writeRows(file, database);
  writeRows(wallet, journal);
  // The first snapshot has no handoff and is proven unpaid by releasedUnmarked; later ones stay held.
  checkStart('buyer', root, stage !== 'awaiting approval');
  assert.deepEqual(ordered(readRows(file)), ordered(database));
  assert.deepEqual(ordered(readRows(wallet)), ordered(journal));
});

test('seller accepts the retained delivery after answering the released payment report', t => {
  const root = join(directory(t), 'host');
  writeFiles(root, seller.files);
  checkStart('seller', root, false);
  assert.deepEqual(ordered(readFiles(root)), ordered(seller.files));
});

async function claimedDelivery(t, fulfilment) {
  const root = join(directory(t), 'host');
  writeFiles(root, seller.files);
  const context = edit(state(root), db => db.prepare("SELECT value FROM seller_meta WHERE key='context'").get());
  const { listingPin } = JSON.parse(context.value).payload;
  const store = await createSellerDurableState({ dir: join(root, 'seller'), listingPin, integritySigner: integrityRoleOf(await mnemonicSigner()) });
  try {
    const [session] = store.sessions();
    Object.assign(session.nativeEvidenceWork.intake, { fulfilment, reason: 'payment-already-claimed' });
    await store.withJob(session.jobId, () => store.saveSession(session));
  } finally { store.close(); }
  return root;
}

test('seller holds a new claim paired with an already-claimed reason', async t => {
  checkStart('seller', await claimedDelivery(t, 'claim'), true);
});

test('seller accepts an already-claimed delivery with a matching reason', async t => {
  checkStart('seller', await claimedDelivery(t, 'already-claimed'), false);
});

test('the installed program finishes the released payment after refusal', t => {
  const { root, buyer } = releasedPayment(t);
  checkStart('buyer', buyer, true);
  program(process.cwd(), copyStore(t, root), 'resume', 'paid');
});
