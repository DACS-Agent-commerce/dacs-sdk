// What a restart of the testnet buy command prints for an order that cannot go on. The real command, guard and purchase driver run over
// a scripted client; its saved order is the one each test gives.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { canonicalize } from '@kynesyslabs/dacs-client';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { SELLER } from './fixtures.mjs';

const EPOCH = Date.UTC(2026, 10, 1, 12), ORDER = 'pur_0123456789ABCDEF', WALLET = '0x' + '12'.repeat(32), ACCOUNT = `local:${WALLET}`;
const PUBLIC_ORIGIN = 'https://seller.example.com', LISTING = { listingId: 'TEST-listing', version: 3, contentHash: 'c'.repeat(64) };
const PRICE = { amountOs: '16000000000' }, HELD_PLACE_MS = 300_000;
const POLICY = { use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 };
const ENROLLED = { claim: SELLER.claim, modules: { ...TESTNET_PROFILE_TP1.tuple }, evidence: 'TEST-owner-approved-record', revoked: false,
  profile: { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion } };
const TERMS = { listing: LISTING, seller: { claim: SELLER.claim, payee: 'TEST-payee' }, buyer: { accountId: ACCOUNT, wallet: WALLET }, price: PRICE, preparedAt: new Date(EPOCH - 60_000).toISOString() };

let buyer, saved;
const buyerUrl = new URL('../../scripts/testnet-buy/buyer.mjs', import.meta.url).href, sellerUrl = new URL('../../scripts/testnet-buy/seller-process.mjs', import.meta.url).href;
mock.module(buyerUrl, { namedExports: { ...await import(buyerUrl), composeTestnetBuyer: async () => buyer,
  openBuyerReadback: async () => ({ accountId: ACCOUNT, operationId: ORDER, token: 'TEST-token', tokenWindowEnd: 0, service: {}, close: async () => {} }),
  openBuyerState: async () => ({ ops: { get: () => saved }, close() {} }), soleRetainedPurchase: () => ({ accountId: ACCOUNT, operationId: ORDER, token: 'TEST-token' }),
  createInRunPassiveReadback: () => ({ service: { verifyDeal: async () => ({}), status: async () => ({}) } }) } });
mock.module(sellerUrl, { namedExports: { ...await import(sellerUrl), startSellerProcess: async () => ({ publicOrigin: PUBLIC_ORIGIN, stop: async () => ({ exitCode: 0 }) }) } });
const { runTestnetBuy } = await import('../../scripts/testnet-buy.mjs');
const { acquirePaymentGuard } = await import('../../scripts/testnet-buy/resume.mjs');
after(() => mock.restoreAll());

const order = (status, protocol) => ({ id: ORDER, accountId: ACCOUNT, status, terms: TERMS, state: { protocol } });

// A saved order in its state directory. `start` is one start of the command; five-second waits pass at once on the test's clock.
// `firstStart` is what the command does before it saves a folder's first order: it makes the note. `note: false` leaves that out.
function world(t, operation, recheck, { note = true } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'testnet-buy-text-'))), stateDir = join(dir, 'state'), calls = { recheck: 0, challenge: 0, wallet: 0, prepare: 0 };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of [...(operation ? [stateDir] : []), join(dir, 'seller')]) mkdirSync(path, { mode: 0o700 });
  const file = (path, value) => { writeFileSync(join(dir, path), value, { mode: 0o600 }); return join(dir, path); };
  if (operation) { file('state/purchases.sqlite', ''); file('state/purchase-policy.json', `${canonicalize(POLICY)}\n`); }
  file('seller/seller.json', JSON.stringify({ listener: { mode: 'proxy', host: '127.0.0.1' } }));
  const enrollment = file('enrollment.json', JSON.stringify({ entries: [ENROLLED] })), policy = file('policy.json', JSON.stringify(POLICY));
  let now = 5_000, starts = 0;
  const timers = new Set(), clock = { now: () => now, clearTimer: key => timers.delete(key), setTimer(fire, ms) {
    const key = {};
    timers.add(key);
    if (ms === 5_000) queueMicrotask(() => { now += ms; if (timers.delete(key)) fire(); });
    return key;
  } };
  saved = operation;
  const verified = { transactable: true, ...LISTING, seller: SELLER.claim, payee: 'TEST-payee', listing: { seller: { publicEndpoint: PUBLIC_ORIGIN } }, price: PRICE };
  buyer = { accountId: ACCOUNT, walletAddress: WALLET, verifier: { verify: async () => verified }, readTransactionFees: async () => 2_000_000_000n, registerVerifiedSeller() {}, close: async () => {},
    soleRetainedPurchase: () => ({ accountId: ACCOUNT, operationId: ORDER, token: 'TEST-token' }), soleRetainedOperation: () => ({ accountId: ACCOUNT, operationId: ORDER, token: 'TEST-token', operation: saved }),
    wallet: { request: async () => { calls.wallet += 1; return { success: false, error: { code: 'TEST-wallet' } }; } },
    service: { prepare: async () => { calls.prepare += 1; }, protocolRecheck: async () => { calls.recheck += 1; saved = recheck?.(now) ?? saved; return { operation: saved }; },
      issueApprovalChallenge: async () => { calls.challenge += 1; throw Object.assign(new Error('TEST end'), { code: 'test_end' }); } } };
  const keystore = join(dir, 'keystore.json'), firstStart = async (folder = stateDir, at = EPOCH - 900_000) => {
    const clockNow = t.mock.method(Date, 'now', () => at);
    try { (await acquirePaymentGuard({ stateDir: folder, keystore, intent: { accountId: ACCOUNT, terms: TERMS } })).release(); } finally { clockNow.mock.restore(); }
  };
  const start = async (command = 'buy') => {
    if (note && starts === 0) await firstStart();
    const result = join(dir, `result-${starts += 1}.json`), input = new PassThrough(), shown = [];
    input.isTTY = true;
    input.setRawMode = (on) => { if (on) queueMicrotask(() => input.write('TEST-passphrase\n')); };
    const values = { 'state-dir': stateDir, 'seller-data-dir': join(dir, 'seller'), rpc: 'https://rpc.example.com/', 'transport-authority': 'TEST-authority', keystore,
      'buyer-address': WALLET, 'directory-origin': 'https://directory.example.com', 'listing-id': LISTING.listingId, 'listing-version': '3', 'seller-claim': SELLER.claim,
      'seller-enrollment-file': enrollment, 'fee-ceiling-os': '18000000000', 'purchase-policy': policy, result };
    if (command === 'readback') for (const name of ['seller-data-dir', 'directory-origin', 'listing-id', 'listing-version', 'seller-claim', 'fee-ceiling-os']) delete values[name];
    await runTestnetBuy({ argv: [command, ...Object.entries(values).flatMap(([name, value]) => [`--${name}`, value])], clock,
      io: { stdin: input, stdout: { isTTY: true, write: text => shown.push(text) }, stderr: { write() {} }, now: () => EPOCH } });
    return { text: shown.join(''), stop: JSON.parse(readFileSync(result, 'utf8')).stop };
  };
  return { dir, stateDir, keystore, start, firstStart, notes: () => readdirSync(dir).filter(name => name.startsWith('.testnet-buy-')).map(name => join(dir, name)), calls, now: () => now, advance: (ms) => { now += ms; } };
}

const OPEN_RECORD = { stage: 'agreement-signing', signatures: { agreement: 'TEST-signature' }, walletAnchorClaimed: true,
  attempts: [{ step: 'agreement', outcome: 'indeterminate', reason: 'agreement-anchor: confirm_rejected' }] };
const WHAT_HAPPENED = /one confirmation request failed or got no answer yet, and it is never made again/, WAY_OUT = /new --state-dir/;

for (const [name, attempts] of [['refused confirmation', OPEN_RECORD.attempts], ['confirmation that only a restart reads back', []]]) {
  test(`an open order record after a ${name}: the screen says what happened, that nothing was paid and the way out`, async (t) => {
    const w = world(t, order('agreement_pending', { ...OPEN_RECORD, attempts })), { text, stop } = await w.start();
    assert.equal(stop.code, 'agreement_commit_pending');
    for (const part of [WHAT_HAPPENED, /Nothing was paid/, WAY_OUT]) assert.match(text, part);
    assert.doesNotMatch(text, /the same command continues/);
    assert.deepEqual([w.calls.prepare, w.calls.wallet, w.calls.challenge], [0, 0, 0]);
  });
}

for (const mark of [{ nativePaymentLaneIssued: true }, { nativePaymentRequestHash: 'b'.repeat(64) }]) {
  test(`an open order record whose saved order carries ${Object.keys(mark)[0]}: the screen says that it is not known whether anything was paid`, async (t) => {
    const { text, stop } = await world(t, order('agreement_pending', { ...OPEN_RECORD, ...mark })).start();
    assert.equal(stop.code, 'agreement_commit_pending');
    for (const part of [WHAT_HAPPENED, /not known whether anything was paid/, WAY_OUT]) assert.match(text, part);
    assert.doesNotMatch(text, /nothing was paid/i);
  });
}

test('a start that waits beside an earlier request ends before that request gives up its place and says when to run the command again', async (t) => {
  const anchored = { stage: 'agreement-anchored', signatures: { agreement: 'TEST-signature' } }, begun = 5_000;
  const w = world(t, order('agreement_pending', anchored), now => (now - begun < HELD_PLACE_MS ? null : order('awaiting_approval', { ...anchored, stage: 'seller-committed' })));
  const first = await w.start();
  assert.equal(first.stop.code, 'agreement_commit_pending');
  assert.ok(w.now() - begun < HELD_PLACE_MS);
  assert.match(first.text, /run the same command again in 5 minutes/i);
  w.advance(HELD_PLACE_MS);
  await w.start();
  assert.equal(w.calls.challenge, 1, 'five minutes later the same command goes on to the approval');
});

test('an older copy of a delivered order: the command refuses before the passphrase and says why', async (t) => {
  const w = world(t, order('awaiting_approval', { stage: 'seller-committed' }));
  const guard = await acquirePaymentGuard({ stateDir: w.stateDir, keystore: join(w.dir, 'keystore.json'), intent: { accountId: ACCOUNT, terms: TERMS } });
  guard.reserve(ORDER);
  guard.handOut?.(ORDER);
  guard.delivered(ORDER);
  guard.release();
  const { text, stop } = await w.start();
  assert.equal(stop.code, 'unresolved_payment');
  assert.match(text, /^Do not pay again: the note beside the keystore says .*"state".*put its newest copy back.*\n$/);
  assert.equal(w.calls.challenge, 0);
});

const NOTE_MISSING = /^Do not pay again: the note beside the wallet file \(\.testnet-buy-[0-9a-f]{64}\.sqlite\) is missing .*"state", so it can't be seen whether this order was paid\. Nothing was sent now\. Put the note back .*ask for help\.\n$/;
const UNPAID = [['agreement_pending', { stage: 'identity' }], ['awaiting_approval', { stage: 'seller-committed' }], ['approved', { stage: 'seller-committed' }]];

for (const [status, protocol] of UNPAID) {
  for (const [name, made, lose] of [['no note', 0, () => {}], ['a note made later for another folder', 1, w => w.firstStart(join(w.dir, 'other'))]]) {
    test(`a saved order in ${status} and ${name} beside the wallet file: two starts in a row are held before the passphrase and leave no new note`, async (t) => {
      const w = world(t, order(status, protocol), undefined, { note: false });
      await lose(w);
      for (const round of ['first', 'second']) {
        const { text, stop } = await w.start();
        assert.deepEqual({ round, code: stop.code, notes: w.notes().length, calls: w.calls }, { round, code: 'unresolved_payment', notes: made, calls: { recheck: 0, challenge: 0, wallet: 0, prepare: 0 } });
        assert.match(text, NOTE_MISSING);
      }
    });
  }
}

for (const [name, note] of [['in an empty folder', false], ['after a stop between making the note and saving the order', true]]) {
  test(`a first purchase ${name} goes on to its order`, async (t) => {
    const w = world(t, null, undefined, { note }), { stop } = await w.start();
    assert.notEqual(stop.code, 'unresolved_payment');
    assert.deepEqual([w.calls.prepare, w.notes().length], [1, 1]);
  });
}

test('a stop after the order is saved and before its reservation: an ordinary restart goes on', async (t) => {
  const w = world(t, order('awaiting_approval', { stage: 'seller-committed' })), { stop } = await w.start();
  assert.deepEqual([stop.code, w.calls.challenge], ['test_end', 1]);
});

// The 14 minutes are over. The sentence about the payment needs the note, and this path neither asks the wallet nor makes a note.
const late = (status) => ({ ...order(status, { stage: 'seller-committed' }), terms: { ...TERMS, preparedAt: new Date(EPOCH - 840_000).toISOString() } });
const reserved = async (w, paid) => {
  const guard = await acquirePaymentGuard({ stateDir: w.stateDir, keystore: w.keystore, intent: { accountId: ACCOUNT, terms: TERMS } });
  guard.reserve(ORDER);
  if (paid) guard.handOut(ORDER);
  guard.release();
};
for (const command of ['buy', 'readback']) {
  for (const [name, status, proven, prepare] of [
    ['a note from before the order', 'agreement_pending', true, w => w.firstStart()],
    ['a note from before the order', 'awaiting_approval', true, w => w.firstStart()],
    ['a note that knows the approved order as not handed out', 'approved', true, reserved],
    ['a note that does not know the approved order', 'approved', false, w => w.firstStart()],
    ['a note that says the payment was started', 'awaiting_approval', false, w => reserved(w, true)],
    ['a note made later for another folder', 'awaiting_approval', false, w => w.firstStart(join(w.dir, 'other'))],
    ['a note made later by a new start in the same folder', 'awaiting_approval', false, w => w.firstStart(w.stateDir, EPOCH - 60_000)],
    ['no note', 'awaiting_approval', false, () => {}],
    ['no note', 'approved', false, () => {}],
  ]) {
    test(`${command} after the 14 minutes, ${status} with ${name}: the screen ${proven ? 'says that nothing was handed out' : 'says that it is not known'}`, async (t) => {
      const w = world(t, late(status), undefined, { note: false });
      await prepare(w);
      const db = new DatabaseSync(join(w.stateDir, 'purchases.sqlite'));
      db.exec('CREATE TABLE operations (id TEXT PRIMARY KEY, kind TEXT, status TEXT, terms TEXT)');
      db.prepare("INSERT INTO operations VALUES (?, 'purchase', ?, ?)").run(ORDER, status, JSON.stringify(late(status).terms));
      db.close();
      const before = w.notes().length, { text, stop } = await w.start(command);
      assert.equal(stop.reason, 'unknown-outcome');
      assert.match(text, /The 14-minute token window has ended/);
      assert.equal(text.includes('No payment was handed out for the saved purchase.'), proven);
      assert.equal(text.includes('It is not known whether anything was paid.'), !proven);
      assert.deepEqual([w.calls, w.notes().length], [{ recheck: 0, challenge: 0, wallet: 0, prepare: 0 }, before]);
    });
  }
}
