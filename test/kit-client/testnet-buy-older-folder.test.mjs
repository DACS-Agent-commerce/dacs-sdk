// A buyer puts back an older copy of the whole state directory, or of none of it, beside the note in the keystore directory. The first
// cases run the command's own guard and purchase driver over the real client and wallet; the node, the Listing and the seller's
// commitment are stand-ins. The later cases read only the guard and small purchase stores.
import { step, world } from '../../packages/dacs-client/test/helpers/older-files-world.mjs'; // first: it installs the purchase-admission hook
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createEphemeralWallet } from '../../packages/dacs-client/test/fixtures/wallet.mjs';

const { PURCHASE_STATE_SCHEMA, OFFLINE_AGREEMENT_MODE } = await import('@kynesyslabs/dacs-client');
const { createRunLatch } = await import('../../scripts/testnet-buy/limits.mjs');
const { acquirePaymentGuard } = await import('../../scripts/testnet-buy/resume.mjs');
const { createRunRecord, resumePurchase, TOKEN_WINDOW_MS } = await import('../../scripts/testnet-buy/steps.mjs');

const HELD = name => new RegExp(`^Do not pay again: the note beside the keystore says .*"${name}".*put its newest copy back.*ask for help`);
const MISSING = /^Do not pay again: the note beside the wallet file \(\.testnet-buy-[0-9a-f]{64}\.sqlite\) is missing .*"live", so it can't be seen whether this order was paid\. Nothing was sent now\. Put the note back .*ask for help\.$/;

const intentOf = (w, seller) => ({ accountId: w.open.accountId, terms: { buyer: { wallet: w.open.address }, seller: { claim: seller.claim }, listing: { listingId: 'TEST-listing' } } });
const keystoreIn = (w, folder) => { mkdirSync(join(w.root, folder), { recursive: true }); return join(w.root, folder, 'unused'); };
const notes = (w, folder = 'keys') => readdirSync(join(w.root, folder)).filter(name => name.startsWith('.testnet-buy-')).map(name => join(w.root, folder, name));

// What the command does before it saves the first order of a folder: it takes the guard, which makes the note. With `pays`, one whole purchase.
async function firstStart(w, seller, { stateDir = w.live, pays } = {}) {
  mkdirSync(dirname(stateDir), { recursive: true });
  const guard = await acquirePaymentGuard({ stateDir, keystore: keystoreIn(w, 'keys'), intent: intentOf(w, seller) });
  try { if (pays) { guard.reserve(pays); guard.handOut(pays); guard.delivered(pays); } } finally { guard.release(); }
}

// One start of the command on the order's own state directory, with every file closed and opened again first. Resolves the stop code and
// the lines on the screen. The run ends at its first read of the sent payment; the deliveries themselves are not part of this world.
async function startAgain(w, order, seller, { delivered = false, keys = 'keys', changeGuard = guard => guard } = {}) {
  await w.putBack(null);
  const { accountId, address, service, session } = w.open, shown = [];
  const guard = await step(() => acquirePaymentGuard({ stateDir: w.live, keystore: keystoreIn(w, keys), intent: intentOf(w, seller), unpaidId: order.operationId }));
  if (guard.code) return { stop: guard.code, shown: [guard.message] };
  let read = false;
  try {
    const latch = createRunLatch(), clock = { now: () => Date.now(), setTimer: setTimeout, clearTimer: clearTimeout };
    const retained = { accountId, ...order, operation: w.stored(order) };
    const active = { ...service, async verifyDeal() { read = true; latch.stop('TEST-end-of-payment'); return { operation: w.stored(order) }; } };
    const record = await resumePurchase({ buyer: { service: active, wallet: session.wallet, accountId, walletAddress: address, soleRetainedPurchase: () => retained },
      paymentGuard: changeGuard(guard.value), passiveReadback: { service: { verifyDeal: async () => ({}), status: async () => ({}) } }, latch,
      record: createRunRecord(new Date().toISOString()), clock, retained, tokenWindowEnd: clock.now() + TOKEN_WINDOW_MS, onHeld: line => shown.push(line),
      selection: { accountId, walletAddress: address, listingId: 'TEST-listing', version: 1, seller: seller.claim, publicEndpoint: 'https://seller.example', idempotencyKey: 'resume', protocol: OFFLINE_AGREEMENT_MODE } });
    if (delivered) guard.value.delivered(order.operationId); // what the command does after a verified delivery
    return { stop: read ? 'sent' : record.stop.code, reason: record.stop.reason, shown };
  } finally { guard.value.release(); }
}

// An order that the command saved and did not pay.
async function unpaid(t, status) {
  const w = await world(t), seller = createEphemeralWallet();
  await firstStart(w, seller);
  const order = await w.order({ seller });
  await w.putBack(null, { change: db => db.prepare("UPDATE operations SET terms = json_set(terms, '$.preparedAt', ?)").run(new Date(Date.now()).toISOString()) }); // on this world's clock
  if (status === 'approved') {
    w.nonceDown = true; // the approval is saved, its handoff is not
    assert.notEqual((await startAgain(w, order, seller)).stop, 'sent');
    w.nonceDown = false;
  }
  assert.equal(w.stored(order).status, status);
  return { w, seller, order };
}

for (const [taken, status] of [['before the approval', 'awaiting_approval'], ['after the approval and before the payment', 'approved']]) {
  for (const delivered of [false, true]) {
    test(`a state directory copied ${taken} is put back after the ${delivered ? 'delivery' : 'payment'}: the order is held, also after another restart, and the network saw one payment`, async (t) => {
      const { w, seller, order } = await unpaid(t, status);
      const copy = await w.copy(true);
      // An ordinary restart without any older copy goes on and pays once.
      assert.equal((await startAgain(w, order, seller, { delivered })).stop, 'sent');
      assert.deepEqual([w.signatures.length, w.sends().length], [1, 1]);
      await w.putBack(copy, { all: true });
      assert.equal(w.stored(order).status, status);
      for (const round of ['first', 'after a restart']) {
        const { stop, shown } = await startAgain(w, order, seller);
        assert.deepEqual({ round, stop, payments: [w.signatures.length, w.sends().length] }, { round, stop: 'unresolved_payment', payments: [1, 1] });
        assert.match(shown[0], HELD('live'));
        assert.equal(w.stored(order).status, status);
      }
    });
  }
}

// The older copy is put back and the note that knew the payment is not there. Each way out of the note is tried twice in a row.
const gone = w => { for (const note of notes(w)) rmSync(note); };
for (const status of ['awaiting_approval', 'approved']) {
  for (const [name, { lose, anew, keys = 'keys', made }] of Object.entries({
    'the note was deleted': { lose: gone, made: 0 },
    'the note was deleted and a purchase in another folder made a new one': { lose: async (w, seller) => { gone(w); await firstStart(w, seller, { stateDir: join(w.root, 'elsewhere', 'other'), pays: 'TEST-other' }); }, made: 1 },
    'the note was deleted and the same folder was started anew before': { lose: gone, anew: true, made: 1 },
    'the keystore is used from a folder without a note': { lose() {}, keys: 'other-keys', made: 0 },
    'the keystore is used from the folder that holds the order folders': { lose() {}, keys: '.', made: 1 },
  })) {
    test(`an older copy of a paid order, saved as ${status}, is put back and ${name}: held twice in a row, and the network saw one payment`, async (t) => {
      const { w, seller, order } = await unpaid(t, status), copy = await w.copy(true);
      assert.equal((await startAgain(w, order, seller, { delivered: true })).stop, 'sent');
      assert.deepEqual([w.signatures.length, w.sends().length], [1, 1]);
      await lose(w, seller);
      await w.putBack(copy, { all: true });
      if (anew) await firstStart(w, seller);
      for (const round of ['first', 'second']) {
        const { stop, shown } = await startAgain(w, order, seller, { keys });
        assert.deepEqual({ round, stop, payments: [w.signatures.length, w.sends().length] }, { round, stop: 'unresolved_payment', payments: [1, 1] });
        assert.match(shown[0], MISSING);
        assert.equal(notes(w, keys).length, made, 'a held run leaves no new note');
        assert.equal(w.stored(order).status, status);
      }
    });
  }
}

test('a stop after the order is saved and before its reservation: an ordinary restart goes on and pays once', async (t) => {
  const { w, seller, order } = await unpaid(t, 'awaiting_approval');
  const stopped = await startAgain(w, order, seller, { changeGuard: guard => ({ ...guard, reserve() { throw Object.assign(new Error('TEST stop'), { code: 'test_stop' }); } }) });
  assert.deepEqual([stopped.stop, w.sends().length], ['test_stop', 0]);
  assert.equal((await startAgain(w, order, seller)).stop, 'sent');
  assert.deepEqual([w.signatures.length, w.sends().length], [1, 1]);
});

test('the note cannot be written when the payment is handed out: the run ends as held and the wallet is not asked', async (t) => {
  const { w, seller, order } = await unpaid(t, 'awaiting_approval');
  const lost = guard => ({ ...guard, handOut(id) { guard.release(); guard.handOut(id); } }); // the lock on the note is lost
  const { reason, shown } = await startAgain(w, order, seller, { changeGuard: lost });
  assert.deepEqual([w.signatures.length, w.sends().length], [0, 0]);
  assert.equal(w.stored(order).status, 'payment_handoff');
  assert.deepEqual({ reason, shown }, { reason: 'unknown-outcome', shown: ['The payment is still unresolved. The wallet remains held. Do not pay again.'] });
});

const WALLET = '0x' + 'a'.repeat(64);
const intent = { accountId: `local:${WALLET}`, terms: { buyer: { wallet: WALLET }, seller: { claim: 'seller' }, listing: { listingId: 'item' } } };

// A state parent with a keystore directory and small purchase stores.
const savedTerms = { ...intent.terms, network: 'testnet', protocol: {}, listing: { listingId: 'item', version: 1 } };
function folders(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'older-folder-'))), home = join(root, 'home');
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(home);
  const note = join(home, `.testnet-buy-${createHash('sha256').update('a'.repeat(64)).digest('hex')}.sqlite`);
  const save = (name, { id = 'order', status, stage, events = [], closed = false } = {}) => {
    const dir = join(root, name);
    rmSync(dir, { force: true, recursive: true });
    mkdirSync(dir);
    const db = new DatabaseSync(join(dir, 'purchases.sqlite'));
    try {
      db.exec(PURCHASE_STATE_SCHEMA);
      db.exec('PRAGMA foreign_keys = OFF');
      if (!status) return;
      db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, handoff_token_hash, expires_at, created_at, updated_at)
        VALUES (?, ?, 'purchase', ?, 'hash', ?, ?, 'hash', 'hash', '2027', '2027', '2027')`).run(id, intent.accountId, id, status, JSON.stringify(savedTerms));
      for (const [index, [type, data]] of events.entries()) {
        db.prepare("INSERT INTO operation_events (operation_id, seq, type, data, at) VALUES (?, ?, ?, ?, '2027')").run(id, index + 1, type, JSON.stringify(data));
      }
      if (stage) db.prepare('UPDATE operations SET state = ?').run(JSON.stringify({ protocol: { stage } }));
      if (closed) db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, payload, payload_hash, saved_at)
        VALUES (?, 'dem-transfer', 'testnet', ?, 4, 5, 'target', '{}', 'hash', '2027')`).run(id, WALLET);
    } finally { db.close(); }
  };
  const start = (name, id) => step(async () => {
    const guard = await acquirePaymentGuard({ stateDir: join(root, name), keystore: join(home, 'unused'), intent });
    try {
      if (id) { guard.reserve(id); guard.handOut?.(id); }
      return 'goes on';
    } finally { guard.release(); }
  });
  return { root, note, save, start };
}

test('the noted state directory does not know the order: every start is held with what is known and what to do', async (t) => {
  const { save, start } = folders(t);
  save('first', { status: 'approved' });
  assert.equal((await start('first', 'order')).value, 'goes on');
  save('first');
  for (const name of ['first', 'second']) {
    const held = await start(name);
    assert.equal(held.code, 'unresolved_payment');
    assert.match(held.message, HELD('first'));
  }
});

test('an older copy of the noted state directory holds a new state directory too', async (t) => {
  const { save, start } = folders(t);
  save('first', { status: 'approved' });
  await start('first', 'order');
  const held = await start('second');
  assert.equal(held.code, 'unresolved_payment');
  assert.match(held.message, HELD('first'));
});

test('an unreadable note is held', async (t) => {
  const { note, save, start } = folders(t);
  save('first', { status: 'approved' });
  writeFileSync(note, 'TEST not a database');
  assert.equal((await start('first')).code, 'state_dir_invalid');
});

test('a note from before the payment was handed out goes on, and a note that does not say it is held', async (t) => {
  const { note, root, save, start } = folders(t);
  save('first', { status: 'approved' });
  const guard = await acquirePaymentGuard({ stateDir: join(root, 'first'), keystore: note, intent });
  guard.reserve('order');
  guard.release(); // the computer stopped between the note and the handout
  assert.equal((await start('first')).value, 'goes on');
  // An earlier version of the command wrote only the directory and the order.
  const db = new DatabaseSync(note);
  db.exec("DROP TABLE IF EXISTS handouts; INSERT OR REPLACE INTO purchases VALUES ('" + join(root, 'first') + "', 'order')");
  db.close();
  assert.match((await start('first')).message, HELD('first'));
});

const handoff = ['payment_handoff', { nonceFence: 4, expectedNonce: 5, payloadHash: 'hash' }], created = ['created', { status: 'approved' }];
for (const [name, handedOut, saved] of [
  ['delivered', true, { status: 'settled_verified', stage: 'delivered', events: [created, handoff, ['settled_verified', {}]] }],
  ['delivered, while the note is still there', true, { status: 'settled_verified', stage: 'delivered', events: [created, handoff, ['settled_verified', {}]], keep: true }],
  ['cancelled before its payment was handed out', false, { status: 'cancelled', events: [created, ['cancelled', {}]] }],
  ['cancelled after its handed-out payment was closed', true, { status: 'cancelled', closed: true, events: [created, handoff,
    ['payment_close_checked', { nonceFence: 4, payloadHash: 'hash' }], ['cancelled', { nonceFence: 4 }]] }],
]) {
  test(`an order that is proven ${name} lets the next purchase through`, async (t) => {
    const { root, save, start } = folders(t);
    save('first', { status: 'approved' });
    const guard = await acquirePaymentGuard({ stateDir: join(root, 'first'), keystore: join(root, 'home', 'unused'), intent });
    guard.reserve('order');
    if (handedOut) guard.handOut?.('order');
    if (saved.stage && !saved.keep) guard.delivered('order');
    guard.release();
    save('first', saved);
    assert.deepEqual(await start('second'), { value: 'goes on' });
  });
}
