import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';

await import('../wire/privateProfile.mjs');
const { order, serviceFor } = await import('./testnet-buy-start-world.mjs');
const { party, world, JOB } = await import('../../packages/dacs-client/test/helpers/wire-client-fixture.mjs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const evidence = await import('@kynesyslabs/dacs/evidence');
const buyerUrl = new URL('../../scripts/testnet-buy/buyer.mjs', import.meta.url).href;
const sellerUrl = new URL('../../scripts/testnet-buy/seller-process.mjs', import.meta.url).href;
const realBuyer = await import(buyerUrl), realSeller = await import(sellerUrl);
const release = { genesisHash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, recipes: {}, signing: {}, approvedPolicyDigest: 'test',
  finalResultFrom: 'not-active', clockUncertaintyMs: 17, maxFutureSkewMs: 21, paymentInclusionMarginMs: 180000, maxEncodedWriteBytes: 65536 };
const blocks = [{ ...release, genesisHash: 'unrelated' }, release];
mock.module('@kynesyslabs/dacs/evidence', { namedExports: { ...evidence, RELEASE_BLOCKS: blocks } });
const wallet = party(1).address, seller = party(2).claim, publicOrigin = 'https://seller.example.test';
const accountId = 'local:' + wallet;
let compose;
mock.module(buyerUrl, { namedExports: { ...realBuyer, composeTestnetBuyer: options => compose(options),
  readSellerEnrollment: async () => ({ entriesFor: () => [{}] }),
  async openBuyerState({ stateDir }) {
    const { DatabaseSync } = await import('node:sqlite');
    const { createOperationStore } = await import('../../packages/dacs-client/test/helpers/purchase-integrity-operations.mjs');
    const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'));
    return { db, ops: createOperationStore({ db, handoffSecret: 'test'.repeat(10) }), close: () => db.close() };
  },
  createInRunPassiveReadback: () => ({ service: {} }) } });
mock.module(sellerUrl, { namedExports: { ...realSeller, startSellerProcess: async () => ({
  listening: 'http://127.0.0.1:1', publicOrigin, stop: async () => ({ exitCode: 0 }) }) } });
const { runTestnetBuy } = await import('../../scripts/testnet-buy.mjs');
test.after(() => mock.restoreAll());

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'public-order-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policy = join(dir, 'policy.json'), state = join(dir, 'state');
  writeFileSync(policy, JSON.stringify({ use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300000, handoffTtlMs: 900000 }), { mode: 0o600 });
  const argv = ['buy', ...Object.entries({ 'state-dir': state, 'seller-data-dir': dir, rpc: 'https://rpc.example.test/', 'transport-authority': 'TEST-authority',
    keystore: join(dir, 'unused'), 'buyer-address': wallet, 'directory-origin': 'https://directory.example.test',
    'listing-id': 'test-listing', 'listing-version': '1', 'seller-claim': seller, 'seller-enrollment-file': join(dir, 'enrollment'),
    'fee-ceiling-os': '18000000000', 'purchase-policy': policy, result: join(dir, 'result.json') }).flatMap(([name,value]) => ['--' + name, value])];
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = on => { if (on) queueMicrotask(() => stdin.write('test\n')); };
  const out = [], errors = [];
  const io = { stdin, stdout: { isTTY: true, write: chunk => out.push(chunk) }, stderr: { write: chunk => errors.push(chunk) }, now: () => 1793102400000 };
  return { argv, io, out, errors, state, policy, clock: { now: () => 1, setTimer: () => 1, clearTimer() {} } };
}
test('normal buy with no private options sends the installed check to the buyer and prints the retained kind', async t => {
  const cmd = setup(t);
  const { openDatabase } = await import('../../packages/dacs-client/test/helpers/purchase-integrity-database.mjs');
  const { twoSidedBuyer } = await import('../../packages/dacs-client/test/helpers/two-sided-buyer.mjs');
  const { fixtureListing } = await import('../../packages/dacs-client/test/fixtures/listings.mjs');
  const { createSqlitePurchaseStore } = await import('../../packages/dacs-client/src/seams/purchase-store-not-wired.mjs');
  const { createOwnListStore } = await import('../../packages/dacs-client/src/host/own-list-store.mjs');
  const w = await world(t), now = cmd.io.now, profile = w.binding.profile;
  const listing = fixtureListing(w.seller, { now: now() });
  t.mock.method(Date, 'now', now);
  let composed, listed, stored;
  compose = async options => {
    composed = options;
    if (!options.twoSided) throw Object.assign(new Error('missing check'), { code: 'missing_check' });
    const check = twoSidedBuyer({ accountId, seller, profile, now });
    const db = openDatabase(join(cmd.state, 'purchases.sqlite'), { twoSided: true }), store = createSqlitePurchaseStore();
    t.after(() => db.close());
    db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'test', accountId, new Date(now()).toISOString());
    const ops = check.orders({ db, store, handoffSecret: 'test'.repeat(10), handoffTtlMs: 900000 });
    const parts = { db, store, ops, journal: { entriesSync: () => [] }, chain: {}, claimsKey: () => 'test' };
    const { purchaseChecks } = check.join(parts);
    const verifier = { verify: async q => ({ ...q, transactable: true, price: { amountOs: '1000000000' }, listing,
      checks: [], evidence: {}, payee: w.seller.address, contentHash: 'a'.repeat(64), anchor: null }) };
    // Only the simulated release supplies the local policy and the buyer's check ports.
    const protocol = { available: true, supportsMode: () => true, usePaymentClock() {}, vetStep() {},
      async prepareTerms() {
        const build = await check.prepare(parts, listing), checked = build(JOB);
        return { terms: { ...checked.terms, wireProfile: profile }, state: { stage: 'identity', listing, paymentRequest: 'no payment request yet' },
          forJob: id => { assert.equal(id, JOB); return checked.state; } };
      },
      sessionBeginRequest() { throw Object.assign(new Error('stop before keys'), { code: 'test_end' }); }
    };
    const service = serviceFor(db, ops, protocol, now, profile.chainIdentity, { verifier, purchaseChecks, generateJobId: () => JOB,
      accounts: { listWallets: () => [{ address: wallet }] } });
    const state = { db, ops };
    stored = () => ops.get(accountId, realBuyer.soleRetainedPurchase(state).operationId);
    return { accountId, walletAddress: wallet, verifier, service,
      ownList: { add(claim, time) { listed = claim; createOwnListStore({ db, accountId }).add(claim, time); } },
      readTransactionFees: async () => 1000000000n, registerVerifiedSeller: () => {}, close() {},
      soleRetainedPurchase: () => realBuyer.soleRetainedPurchase(state), soleRetainedOperation: () => ({ operation: stored() }),
      wallet: { request: async () => assert.fail('no wallet call') } };
  };
  await runTestnetBuy(cmd);
  assert.ok(composed?.twoSided, cmd.errors.join(''));
  assert.equal(composed.paymentInclusionMarginMs, 180000);
  assert.equal(listed, seller);
  assert.ok(cmd.out.length, cmd.errors.join(''));
  assert.equal(stored().terms.protocol.partyCheck, 'two-sided');
  assert.equal(cmd.out[0], 'Order kind: two-sided\n');
});

test('a resumed ordinary purchase still selects the ordinary buyer in the switched build', async t => {
  const cmd = setup(t);
  const { p } = await order(t);
  const saved = p.get();
  const profile = saved.terms.protocol.wireProfile;
  profile.revision = 'TP-1';
  delete profile.modules;
  delete profile.recordWrites;
  saved.terms.preparedAt = new Date(cmd.io.now()).toISOString();
  saved.terms.listing = { ...saved.terms.listing, listingId: 'test-listing', version: 1 };
  mkdirSync(cmd.state, { mode: 0o700 });
  const { openPurchasePolicy, validatePurchasePolicy } = await import('../../scripts/testnet-buy/limits.mjs');
  await openPurchasePolicy({ stateDir: cmd.state, mode: 'buy', policy: validatePurchasePolicy(JSON.parse(readFileSync(cmd.policy))) });
  const { contentHash } = await import('@kynesyslabs/dacs');
  p.db.prepare('UPDATE operations SET terms=?,terms_hash=? WHERE id=?').run(JSON.stringify(saved.terms), contentHash(saved.terms), saved.id);
  p.db.prepare('VACUUM INTO ?').run(join(cmd.state, 'purchases.sqlite'));
  let resumed;
  compose = async options => { resumed = options; throw Object.assign(new Error('stop before keys'), { code: 'test_end' }); };
  await runTestnetBuy(cmd);
  assert.equal(resumed?.mode, 'resume', cmd.errors.join(''));
  assert.ok(!resumed.twoSided);
  assert.equal(cmd.out[0], 'Order kind: ordinary\n');
});

const NO_RELEASE = 'this build holds no complete two-sided release for the selected network. This start requested and paid nothing.';

// Runs the command while this build's entry for the selected network is `entry`, or is missing, and counts the passphrase prompts.
async function runWith(t, cmd, entry) {
  blocks.splice(1, 1, ...(entry ? [entry] : []));
  t.after(() => blocks.splice(1, blocks.length, release));
  const { setRawMode } = cmd.io.stdin;
  let asked = 0;
  cmd.io.stdin.setRawMode = on => { if (on) asked++; setRawMode(on); };
  const exit = await runTestnetBuy(cmd);
  return { exit, asked, files: readdirSync(join(cmd.state, '..')).sort() };
}

// A saved open order of this command in its state directory, of the given kind and status.
async function savedOrder(t, cmd, { partyCheck, status }) {
  const { p } = await order(t), { terms, id } = p.get();
  terms.preparedAt = new Date(cmd.io.now()).toISOString();
  if (partyCheck) terms.protocol.partyCheck = partyCheck;
  mkdirSync(cmd.state, { mode: 0o700 });
  const { openPurchasePolicy, validatePurchasePolicy } = await import('../../scripts/testnet-buy/limits.mjs');
  await openPurchasePolicy({ stateDir: cmd.state, mode: 'buy', policy: validatePurchasePolicy(JSON.parse(readFileSync(cmd.policy))) });
  const { contentHash } = await import('@kynesyslabs/dacs');
  p.db.prepare('UPDATE operations SET terms=?,terms_hash=?,status=? WHERE id=?').run(JSON.stringify(terms), contentHash(terms), status, id);
  p.db.prepare('VACUUM INTO ?').run(join(cmd.state, 'purchases.sqlite'));
}

test('without a release for its network a new buy says so before it asks anything or creates a file', async t => {
  const cmd = setup(t);
  compose = async () => assert.fail('no buyer without a check');
  const { exit, asked, files } = await runWith(t, cmd, null);
  assert.deepEqual([exit, asked, cmd.out, files], [2, 0, [], ['policy.json']]);
  assert.deepEqual(cmd.errors, [`two_sided_release_missing: ${NO_RELEASE}\n`]);
});

test('talk gets the same two-sided settings as buy, and the same refusal without a release', async t => {
  const cmd = setup(t);
  let bought, settings;
  compose = async options => { bought = options; throw Object.assign(new Error('stop before keys'), { code: 'test_end' }); };
  const talk = mock.module(new URL('../../scripts/testnet-buy/talk.mjs', import.meta.url).href, { namedExports: { runTalk: async ({ release: given }) => { settings = await given?.(); return 0; } } });
  t.after(() => talk.restore());
  await runWith(t, cmd, release);
  assert.ok(bought?.twoSided, cmd.errors.join(''));
  await runWith(t, { ...setup(t), argv: ['talk'] }, release);
  assert.deepEqual(settings, bought.twoSided);
  await assert.rejects(runWith(t, { ...setup(t), argv: ['talk'] }, null), { code: 'two_sided_release_missing', message: NO_RELEASE });
});

test('a release without a measured time limit is refused before the passphrase too, because no option of this command can supply it', async t => {
  compose = async () => assert.fail('no buyer without its time limits');
  for (const change of [{ paymentInclusionMarginMs: undefined }, { paymentInclusionMarginMs: 0 }, { paymentInclusionMarginMs: 420_000 },
    { clockUncertaintyMs: undefined }, { maxFutureSkewMs: -1 }]) {
    const cmd = setup(t), { exit, asked, files } = await runWith(t, cmd, { ...release, ...change });
    assert.deepEqual([exit, asked, cmd.out, files], [2, 0, [], ['policy.json']], JSON.stringify(change));
    assert.match(cmd.errors.join(''), /^two_sided_release_missing: this build holds no measured time limits .*paid nothing\.\n$/);
  }
});

test('a saved two-sided order takes the check of the release again, and without one stops before the passphrase and the payment lock', async t => {
  for (const status of ['agreement_pending', 'payment_handoff']) {
    const withRelease = setup(t);
    await savedOrder(t, withRelease, { partyCheck: 'two-sided', status });
    let resumed;
    compose = async options => { resumed = options; throw Object.assign(new Error('stop before keys'), { code: 'test_end' }); };
    await runWith(t, withRelease, release);
    assert.equal(resumed?.mode, 'resume', withRelease.errors.join(''));
    assert.deepEqual([resumed.twoSided?.recipes, resumed.paymentInclusionMarginMs], [release.recipes, 180000]);

    const without = setup(t);
    await savedOrder(t, without, { partyCheck: 'two-sided', status });
    compose = async () => assert.fail('no buyer without a check');
    const { exit, asked, files } = await runWith(t, without, null);
    assert.deepEqual([exit, asked, files], [1, 0, ['policy.json', 'result.json', 'state']]);
    assert.deepEqual(without.out, ['Order kind: two-sided\n', `${NO_RELEASE} A payment may already have been sent for the saved purchase. Do not pay again.\n`]);
    assert.deepEqual(without.errors, ['two_sided_release_missing\n']);
  }
});

test('without a release a saved two-sided order with an unclear payment says not to pay again, sends and signs nothing and keeps its saved rows', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const savedRows = cmd => {
    const db = new DatabaseSync(join(cmd.state, 'purchases.sqlite'), { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
      return tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
    } finally { db.close(); }
  };
  const shown = {}, expected = {};
  for (const status of ['approved', 'payment_handoff', 'payment_uncertain', 'broadcast_reported']) {
    const cmd = setup(t), effects = [];
    await savedOrder(t, cmd, { partyCheck: 'two-sided', status });
    compose = async () => { effects.push('buyer'); throw new Error('no buyer without a check'); };
    cmd.fetchImpl = async () => { effects.push('request'); throw new Error('no request'); };
    cmd.spawnImpl = () => { effects.push('process'); throw new Error('no process'); };
    const before = savedRows(cmd);
    assert.equal(before.find(([name]) => name === 'operations')[1][0].status, status);
    const { exit, asked } = await runWith(t, cmd, null);
    assert.deepEqual([exit, asked, effects, cmd.errors], [1, 0, [], ['two_sided_release_missing\n']], status);
    assert.deepEqual(savedRows(cmd), before, status);
    shown[status] = cmd.out;
    expected[status] = ['Order kind: two-sided\n', `${NO_RELEASE} A payment may already have been sent for the saved purchase. Do not pay again.\n`];
  }
  assert.deepEqual(shown, expected);
});

test('a saved ordinary order needs no release and stays ordinary', async t => {
  const cmd = setup(t);
  await savedOrder(t, cmd, { status: 'agreement_pending' });
  let resumed;
  compose = async options => { resumed = options; throw Object.assign(new Error('stop before keys'), { code: 'test_end' }); };
  assert.equal((await runWith(t, cmd, null)).asked, 1);
  assert.equal(resumed?.mode, 'resume', cmd.errors.join(''));
  assert.deepEqual([Object.hasOwn(resumed, 'twoSided'), resumed.paymentInclusionMarginMs], [false, undefined]);
});

test('only a two-sided order shows the text of a refused profile revision; an ordinary one keeps the words of its seller off the screen', async () => {
  const { revisionRefusalShown } = await import('./testnet-buy-start-world.mjs');
  assert.deepEqual((await revisionRefusalShown('two-sided')).shown, ['TEST-refusal-text']);
  assert.deepEqual((await revisionRefusalShown()).shown, []);
});

test('a different network cannot supply the public check', async () => {
  const { buyerRelease } = await import('../../scripts/testnet-buy/two-sided.mjs');
  assert.throws(() => buyerRelease({ releases: [{ ...release, genesisHash: 'unrelated' }] }), { code: 'two_sided_release_missing' });
});
