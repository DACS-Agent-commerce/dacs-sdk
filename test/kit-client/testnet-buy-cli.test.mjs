// The testnet buy command: argument order, the startup refusals, the policy and enrollment files, the seller controller's
// refusals, the fee read and full-debit guard, the one policy open, the result record, the timer disarm and the readback
// command. The buyer composition, the seller controller and the runner are delegates the test sets, so each command path is
// exercised with narrow doubles; the packaged command tests separately cover the seller process and real buyer composition.
import test, { after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, readdir, chmod, symlink, writeFile, readFile, stat, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { contentHash } from '@kynesyslabs/dacs';
import { canonicalize, PURCHASE_STATE_SCHEMA } from '@kynesyslabs/dacs-client';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { SELLER } from './fixtures.mjs';

const EPOCH = Date.UTC(2026, 10, 1, 12);
const PUBLIC_ORIGIN = 'https://seller.example.com';
const LISTING_ID = 'TEST-listing';
const LISTING_VERSION = 3;
const RETAINED_ID = 'pur_0123456789ABCDEF';
const LISTING_HASH = 'c'.repeat(64);
const PRICE_OS = '16000000000';
const GAS_OS = 1_000_000_000n;
const POLICY = Object.freeze({ use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 });
const PROFILE = Object.freeze({ id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
  chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion });
const ENTRY = Object.freeze({ claim: SELLER.claim, profile: { ...PROFILE }, modules: { ...TESTNET_PROFILE_TP1.tuple }, evidence: 'TEST-owner-approved-record', revoked: false });

const buyerUrl = new URL('../../scripts/testnet-buy/buyer.mjs', import.meta.url).href;
const sellerUrl = new URL('../../scripts/testnet-buy/seller-process.mjs', import.meta.url).href;
const stepsUrl = new URL('../../scripts/testnet-buy/steps.mjs', import.meta.url).href;
const limitsUrl = new URL('../../scripts/testnet-buy/limits.mjs', import.meta.url).href;
const resultUrl = new URL('../../scripts/testnet-buy/result-record.mjs', import.meta.url).href;
const realBuyer = await import(buyerUrl);
const realSeller = await import(sellerUrl);
const realSteps = await import(stepsUrl);
const realLimits = await import(limitsUrl);
const realResult = await import(resultUrl);

// The delegates each test sets. The CLI imports these modules after the mocks are installed.
const cells = { buyer: null, buyerError: null, seller: null, runPurchase: null, resumePurchase: null, buyerState: null, readback: null, readbackOptions: null, writer: realResult.writeResultRecord };
const policyOpens = { count: 0 };

const refusal = (code, message = code) => Object.assign(new Error(message), { code });

mock.module(buyerUrl, { namedExports: { ...realBuyer,
  async composeTestnetBuyer(options) { if (cells.buyerError) throw cells.buyerError; return cells.buyer(options); },
  async openBuyerState(options) { if (cells.buyerState) return cells.buyerState(options); return realBuyer.openBuyerState(options); },
  soleRetainedPurchase: (state) => state?.retained ?? realBuyer.soleRetainedPurchase(state),
  createInRunPassiveReadback: (buyer) => ({ service: buyer.openPassiveService() }),
  async openBuyerReadback(options) { cells.readbackOptions = options; return cells.readback(options); } } });
mock.module(sellerUrl, { namedExports: { ...realSeller, startSellerProcess: (...args) => cells.seller(...args) } });
mock.module(stepsUrl, { namedExports: { ...realSteps, runPurchase: (...args) => cells.runPurchase(...args), resumePurchase: (...args) => cells.resumePurchase(...args) } });
mock.module(limitsUrl, { namedExports: { ...realLimits,
  async openPurchasePolicy(options) { policyOpens.count += 1; return realLimits.openPurchasePolicy(options); } } });
mock.module(resultUrl, { namedExports: { ...realResult, writeResultRecord: (...args) => cells.writer(...args) } });

const { runTestnetBuy, main } = await import('../../scripts/testnet-buy.mjs');

after(() => mock.restoreAll());

// A monotonic clock the test moves by hand; timers whose delay is listed fire at once, the rest wait for `advance`.
function cliClock({ start = 5_000, auto = [] } = {}) {
  let now = start, nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setNow(value) { now = value; },
    setTimer(fire, ms) {
      const key = nextId++;
      if (auto.includes(ms)) { queueMicrotask(() => { now += ms; fire(); }); return key; }
      timers.set(key, { at: now + ms, fire });
      return key;
    },
    clearTimer(key) { timers.delete(key); },
    advance(ms) { now += ms; for (const [key, timer] of [...timers]) if (timer.at <= now) { timers.delete(key); timer.fire(); } },
    pending: () => timers.size,
  };
}

function terminal({ tty = true, passphrase = 'TEST-passphrase' } = {}) {
  const written = [], errors = [], rawModes = [];
  const input = new PassThrough();
  input.isTTY = tty;
  input.setRawMode = (value) => { rawModes.push(value); if (value) queueMicrotask(() => input.write(`${passphrase}\n`)); };
  const stdout = { isTTY: tty, write(chunk) { written.push(String(chunk)); return true; } };
  const stderr = { isTTY: tty, write(chunk) { errors.push(String(chunk)); return true; } };
  return { io: { stdin: input, stdout, stderr, now: () => EPOCH }, rawModes, written: () => written.join(''), errors: () => errors.join('') };
}

const verifiedListing = (overrides = {}) => ({ transactable: true, listingId: LISTING_ID, version: LISTING_VERSION, seller: SELLER.claim,
  payee: 'TEST-payee', contentHash: LISTING_HASH, listing: { seller: { publicEndpoint: PUBLIC_ORIGIN } }, price: { amountOs: PRICE_OS }, ...overrides });

function passiveService() {
  return {
    calls: [],
    async verifyDeal(request) { this.calls.push(request); return { verification: { outcome: 'readback_only', authority: 'unqualified_host', observation: { status: 'included' }, termsMatch: true } }; },
    status(accountId, operationId, token) { this.calls.push({ accountId, operationId, token }); return { operation: { status: 'settled_verified', terms: { seller: { claim: SELLER.claim } } } }; },
  };
}

const BUYER_WALLET = '0x' + '12'.repeat(32);
const BUYER_ACCOUNT = 'local:' + BUYER_WALLET;

function fakeBuyer({ verified = verifiedListing(), fee = 2_000_000_000n, verifyError, registerError } = {}) {
  const calls = { verify: [], register: [], fees: 0, close: 0 };
  const passive = passiveService();
  return {
    accountId: BUYER_ACCOUNT, walletAddress: BUYER_WALLET, calls, passive,
    verifier: { async verify(request) { calls.verify.push(request); if (verifyError) throw verifyError; return verified; } },
    async readTransactionFees() { calls.fees += 1; return fee; },
    registerVerifiedSeller(listing, options) { calls.register.push({ listing, options }); if (registerError) throw registerError; },
    soleRetainedPurchase: () => ({ accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-retained' }),
    service: {}, wallet: { request: async () => ({ success: true, data: {} }) },
    openPassiveService: () => passive,
    async close() { calls.close += 1; },
  };
}

async function passingRunPurchase({ record }) {
  record.purchaseId = RETAINED_ID;
  record.step('prepare', 'ok');
  record.stop = { reason: 'none' };
  record.success = true;
  return record;
}

async function sellerStub() {
  return { listening: 'http://127.0.0.1:1', publicOrigin: PUBLIC_ORIGIN, stop: async () => ({ exitCode: 0, signal: null }) };
}

// A real loopback `/ready` server: 200 only for the public origin's Host, as the packaged seller enforces.
async function readyServer(t, { status = 200 } = {}) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.host);
    if (status === 200 && request.headers.host === new URL(PUBLIC_ORIGIN).host) { response.writeHead(200); response.end('ready'); }
    else { response.writeHead(status === 200 ? 421 : status); response.end('no'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

// A scripted seller child: the given startup lines, then a stream that stays open until it is killed unless `keepOpen` is false.
function scriptedChild(lines, { keepOpen = true } = {}) {
  const child = { pid: 42_424, signals: [], onExit: null };
  child.stdout = (async function* emit() {
    for (const line of lines) yield Buffer.from(`${line}\n`);
    if (keepOpen) await new Promise(() => {});
  })();
  child.kill = (signal) => { child.signals.push(signal); if (child.onExit) child.onExit(null, signal); };
  child.once = (event, listener) => { if (event === 'exit') child.onExit = listener; };
  return child;
}

async function setup(t, { policy = POLICY, entries = [ENTRY], approval } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'testnet-buy-cli-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const policyPath = join(dir, 'policy.json');
  await writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 });
  const enrollmentPath = join(dir, 'enrollment.json');
  await writeFile(enrollmentPath, JSON.stringify({ entries }), { mode: 0o600 });
  const sellerDataDir = join(dir, 'seller-data');
  await mkdir(sellerDataDir, { mode: 0o700 });
  await writeFile(join(sellerDataDir, 'seller.json'), JSON.stringify({ listener: { mode: 'proxy', host: '127.0.0.1' }, ...(approval ? { sellerApproval: approval } : {}) }), { mode: 0o600 });
  return { dir, policyPath, enrollmentPath, sellerDataDir, stateDir: join(dir, 'state'), resultPath: join(dir, 'result.json'), keystore: join(dir, 'keystore.json') };
}

function options(overrides = {}, omit = []) {
  const all = { 'state-dir': undefined, 'seller-data-dir': undefined, rpc: 'https://rpc.example.com/', 'transport-authority': 'TEST-authority',
    keystore: undefined, 'buyer-address': BUYER_WALLET, 'directory-origin': 'https://directory.example.com', 'listing-id': LISTING_ID,
    'listing-version': String(LISTING_VERSION), 'seller-claim': SELLER.claim, 'seller-enrollment-file': undefined, 'fee-ceiling-os': '18000000000',
    'purchase-policy': undefined, result: undefined, ...overrides };
  return Object.entries(all).filter(([name, value]) => value !== undefined && !omit.includes(name));
}

function buyArgv(world, overrides = {}, omit = []) {
  const values = options({ 'state-dir': world.stateDir, 'seller-data-dir': world.sellerDataDir, keystore: world.keystore,
    'seller-enrollment-file': world.enrollmentPath, 'purchase-policy': world.policyPath, result: world.resultPath, ...overrides }, omit);
  return ['buy', ...values.flatMap(([name, value]) => [`--${name}`, value])];
}

function readbackArgv(world, overrides = {}, omit = []) {
  const values = options({ 'state-dir': world.stateDir, keystore: world.keystore, 'seller-enrollment-file': world.enrollmentPath,
    'purchase-policy': world.policyPath, result: world.resultPath, ...overrides },
  ['seller-data-dir', 'directory-origin', 'listing-id', 'listing-version', 'seller-claim', 'fee-ceiling-os', ...omit]);
  return ['readback', ...values.flatMap(([name, value]) => [`--${name}`, value])];
}

async function readRecord(path) { return JSON.parse(await readFile(path, 'utf8')); }

beforeEach(() => {
  cells.buyer = () => fakeBuyer();
  cells.buyerError = null;
  cells.seller = async () => { throw refusal('seller_start_failed'); };
  cells.runPurchase = passingRunPurchase;
  cells.readback = async () => ({ service: passiveService(), accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-retained', tokenWindowEnd: 800_000, close: async () => {} });
  cells.readbackOptions = null;
  cells.writer = realResult.writeResultRecord;
  policyOpens.count = 0;
});

test('the command records listing verification and selector refusals before prepare', async (t) => {
  const world = await setup(t);
  const ready = await readyServer(t);
  const child = scriptedChild([`listening: ${ready.url}`, `public origin: ${PUBLIC_ORIGIN}`]);
  cells.seller = (args) => realSeller.startSellerProcess({ ...args, spawnImpl: () => child });
  cells.buyer = () => fakeBuyer({ verifyError: refusal('listing_verification_failed', 'the fixture chains do not share state') });
  const terminalState = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminalState.io, clock: cliClock() }), 1);
  assert.deepEqual(ready.seen, [new URL(PUBLIC_ORIGIN).host], 'readiness used the public origin Host');
  const record = await readRecord(world.resultPath);
  assert.equal(record.steps.find((row) => row.step === 'listing-verify').code, 'listing_verification_failed');
  assert.equal(record.steps.some((row) => row.step === 'prepare'), false);

  // A transactable Listing that names another seller is refused at listing-verify, before discovery or prepare.
  const changed = await setup(t);
  cells.seller = sellerStub;
  cells.buyer = () => fakeBuyer({ verified: verifiedListing({ seller: 'did:demos:agent:TEST-other-seller' }) });
  assert.equal(await runTestnetBuy({ argv: buyArgv(changed), io: terminal().io, clock: cliClock() }), 1);
  const changedRecord = await readRecord(changed.resultPath);
  assert.equal(changedRecord.steps.find((row) => row.step === 'listing-verify').code, 'listing_selector_mismatch');
  assert.equal(changedRecord.steps.some((row) => row.step === 'prepare'), false);
});

test('a Listing that does not verify shows what to do before its code, and no other refusal does', async (t) => {
  const sentence = 'The Listing could not be verified. If it was published in the last few minutes, wait five minutes and run the same command again.\n';
  cells.seller = sellerStub;
  for (const [buyer, code] of [
    [{ verified: verifiedListing({ transactable: false }) }, 'listing_verification_failed'],
    [{ verified: null }, 'listing_verification_failed'],
    [{ verified: verifiedListing({ seller: 'did:demos:agent:TEST-other-seller' }) }, 'listing_selector_mismatch'],
  ]) {
    const world = await setup(t), shown = [], { io } = terminal();
    for (const name of ['stdout', 'stderr']) io[name] = { ...io[name], write(chunk) { shown.push(String(chunk)); return true; } };
    cells.buyer = () => fakeBuyer(buyer);
    assert.equal(await runTestnetBuy({ argv: buyArgv(world), io, clock: cliClock() }), 1);
    const failed = code === 'listing_verification_failed';
    assert.equal(shown.at(-1), `${code}\n`);
    assert.equal(shown.at(-2) === sentence, failed);
    assert.equal(shown.filter((chunk) => chunk === sentence).length, failed ? 1 : 0);
    assert.equal((await readRecord(world.resultPath)).stop.code, code);
  }
});

test('bad buyer and missing state parent both fail before the payment guard creates files', async t => {
  for (const [invalid, code] of [[true, 'wallet_address_invalid'], [false, 'state_dir_invalid']]) {
    const world = await setup(t);
    const overrides = invalid ? { 'buyer-address': 'invalid' } : { 'state-dir': join(world.dir, 'missing', 'state') };
    const argv = buyArgv(world, overrides);
    assert.equal(await runTestnetBuy({ argv, io: terminal().io, clock: cliClock() }), 1);
    assert.equal((await readRecord(world.resultPath)).stop.code, code);
    assert.deepEqual((await readdir(world.dir)).filter(name => name.startsWith('.testnet-buy-')), []);
    await assert.rejects(stat(world.stateDir), { code: 'ENOENT' });
  }
});

test('with no keystore the script prints no wallet configured, exits 2 and opens no file, process or socket', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'testnet-buy-cli-'));
  const state = join(directory, 'state'), result = join(directory, 'result.json');
  const terminalState = terminal();
  const argv = ['buy', '--state-dir', state, '--result', result, '--buyer-address', BUYER_WALLET];
  assert.equal(await runTestnetBuy({ argv, io: terminalState.io, clock: cliClock() }), 2);
  assert.match(terminalState.errors(), /no wallet configured/);
  await assert.rejects(stat(state), /ENOENT/);
  await assert.rejects(stat(result), /ENOENT/);
  await rm(directory, { recursive: true, force: true });
});

test('without `--buyer-address` the no-wallet message exits 2 before a file, process or socket is opened', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'testnet-buy-cli-'));
  const terminalState = terminal();
  const argv = ['buy', '--keystore', join(directory, 'keystore.json'), '--result', join(directory, 'result.json')];
  assert.equal(await runTestnetBuy({ argv, io: terminalState.io, clock: cliClock() }), 2);
  assert.match(terminalState.errors(), /no wallet configured/);
  await assert.rejects(stat(join(directory, 'result.json')), /ENOENT/);
  await rm(directory, { recursive: true, force: true });
});

test('the command line refuses relative paths, unknown options and a non-TTY terminal before any effect', async (t) => {
  const world = await setup(t);
  assert.equal(await runTestnetBuy({ argv: buyArgv(world, { keystore: 'relative/keystore.json' }), io: terminal().io, clock: cliClock() }), 2);
  assert.equal(await runTestnetBuy({ argv: [...buyArgv(world), '--bogus', 'value'], io: terminal().io, clock: cliClock() }), 2);
  const nonTty = terminal({ tty: false });
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: nonTty.io, clock: cliClock() }), 2);
  assert.match(nonTty.errors(), /approval_terminal_required/);
  await assert.rejects(stat(world.stateDir), /ENOENT/);
});

test('a repeated option, a fee ceiling above `PAID_WRITE_FEE_CEILING_OS = 18000000000`, `fee_ceiling_invalid`, or an existing result file refuses before `prepare`, process start or a new effect; removing each guard makes its own case fail', async (t) => {
  const world = await setup(t);
  assert.equal(await runTestnetBuy({ argv: [...buyArgv(world), '--rpc', 'https://second.example.com/'], io: terminal().io, clock: cliClock() }), 2);
  assert.equal(await runTestnetBuy({ argv: buyArgv(world, { 'fee-ceiling-os': '18000000001' }), io: terminal().io, clock: cliClock() }), 2);
  assert.equal(await runTestnetBuy({ argv: buyArgv(world, { 'fee-ceiling-os': 'not-a-number' }), io: terminal().io, clock: cliClock() }), 2);
  // The margin belongs to a two-sided purchase. An ordinary one refuses it as any unknown option.
  const margin = (value) => buyArgv(world, { 'payment-inclusion-margin-ms': value });
  const ordinary = terminal();
  assert.equal(await runTestnetBuy({ argv: margin('180000'), io: ordinary.io, clock: cliClock() }), 2);
  assert.equal(ordinary.errors(), 'cli_usage\n');
  for (const value of ['0', '420000', '180000.5', 'not-a-number']) {
    const err = terminal();
    assert.equal(await runTestnetBuy({ argv: margin(value), io: err.io, clock: cliClock(), privateRun: {} }), 2, value);
    assert.match(err.errors(), /measured.*--payment-inclusion-margin-ms/i, value);
  }
  await writeFile(world.resultPath, 'existing', { mode: 0o600 });
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 2);
  assert.equal(policyOpens.count, 0);
});

test('without `--purchase-policy`, or with a fixture-marked policy or the base .invalid fixture origin, live `buy` refuses before opening purchase state or a socket', async (t) => {
  const world = await setup(t);
  assert.equal(await runTestnetBuy({ argv: buyArgv(world, {}, ['purchase-policy']), io: terminal().io, clock: cliClock() }), 2);
  const marked = await setup(t, { policy: { ...POLICY, fixture: true } });
  assert.equal(await runTestnetBuy({ argv: buyArgv(marked), io: terminal().io, clock: cliClock() }), 2);
  const invalidOrigin = await setup(t, { policy: { ...POLICY, origin: 'https://shop.example.invalid' } });
  assert.equal(await runTestnetBuy({ argv: buyArgv(invalidOrigin), io: terminal().io, clock: cliClock() }), 2);
  await assert.rejects(stat(world.stateDir), /ENOENT/);
  await assert.rejects(stat(marked.stateDir), /ENOENT/);
  await assert.rejects(stat(invalidOrigin.stateDir), /ENOENT/);
});

test('a supplied live purchase policy missing any of origin, purpose, challenge TTL or handoff TTL refuses at startup before state or socket opening, while the four owner-approved testnet values are accepted only from explicit config', async (t) => {
  for (const field of ['origin', 'purpose', 'challengeTtlMs', 'handoffTtlMs']) {
    const policy = { ...POLICY };
    delete policy[field];
    const world = await setup(t, { policy });
    assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 2, field);
    await assert.rejects(stat(world.stateDir), /ENOENT/, field);
  }
  const accepted = await setup(t);
  cells.seller = sellerStub;
  assert.equal(await runTestnetBuy({ argv: buyArgv(accepted), io: terminal().io, clock: cliClock() }), 0);
});

test('buy requires a valid seller enrollment file and refuses an unenrolled or revoked seller before prepare', async (t) => {
  const missing = await setup(t);
  assert.equal(await runTestnetBuy({ argv: buyArgv(missing, {}, ['seller-enrollment-file']), io: terminal().io, clock: cliClock() }), 2);
  const relative = await setup(t);
  assert.equal(await runTestnetBuy({ argv: buyArgv(relative, { 'seller-enrollment-file': 'enrollment.json' }), io: terminal().io, clock: cliClock() }), 2);
  const linked = await setup(t);
  const linkPath = join(linked.dir, 'linked-enrollment.json');
  await symlink(linked.enrollmentPath, linkPath);
  assert.equal(await runTestnetBuy({ argv: buyArgv(linked, { 'seller-enrollment-file': linkPath }), io: terminal().io, clock: cliClock() }), 2);
  const permissive = await setup(t);
  await chmod(permissive.enrollmentPath, 0o644);
  assert.equal(await runTestnetBuy({ argv: buyArgv(permissive), io: terminal().io, clock: cliClock() }), 2);
  const oversized = await setup(t);
  await writeFile(oversized.enrollmentPath, JSON.stringify({ entries: [], padding: 'x'.repeat(70_000) }), { mode: 0o600 });
  assert.equal(await runTestnetBuy({ argv: buyArgv(oversized), io: terminal().io, clock: cliClock() }), 2);
  const malformed = await setup(t);
  await writeFile(malformed.enrollmentPath, 'not json', { mode: 0o600 });
  assert.equal(await runTestnetBuy({ argv: buyArgv(malformed), io: terminal().io, clock: cliClock() }), 2);
  for (const world of [missing, relative, linked, permissive, oversized, malformed]) await assert.rejects(stat(world.stateDir), /ENOENT/);

  const unenrolled = await setup(t, { entries: [{ ...ENTRY, claim: 'did:demos:agent:TEST-other' }] });
  assert.equal(await runTestnetBuy({ argv: buyArgv(unenrolled), io: terminal().io, clock: cliClock() }), 2);
  const revoked = await setup(t, { entries: [{ ...ENTRY, revoked: true }] });
  assert.equal(await runTestnetBuy({ argv: buyArgv(revoked), io: terminal().io, clock: cliClock() }), 2);
});

test('readback passes the enrollment file to the passive reader', async (t) => {
  const readback = await setup(t, { entries: [] });
  await mkdir(readback.stateDir, { mode: 0o700 });
  await writeFile(join(readback.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  assert.equal(await runTestnetBuy({ argv: readbackArgv(readback), io: terminal().io, clock: cliClock() }), 1);
  assert.equal(cells.readbackOptions.sellerEnrollmentFile, readback.enrollmentPath);
});

test('readback needs the enrollment file and opens a paid purchase without a current approval', async (t) => {
  const readback = await setup(t, { entries: [] });
  await rm(readback.enrollmentPath);
  await mkdir(readback.stateDir, { mode: 0o700 });
  await writeFile(join(readback.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  assert.equal(await runTestnetBuy({ argv: readbackArgv(readback, { 'seller-enrollment-file': readback.enrollmentPath }), io: terminal().io, clock: cliClock() }), 2);
  assert.equal(cells.readbackOptions, null);
  assert.equal(await runTestnetBuy({ argv: readbackArgv(readback, {}, ['seller-enrollment-file']), io: terminal().io, clock: cliClock() }), 2);
  assert.equal(cells.readbackOptions, null);
  await assert.rejects(stat(readback.resultPath), /ENOENT/);
  await writeFile(readback.enrollmentPath, JSON.stringify({ entries: [] }), { mode: 0o600 });
  assert.equal(await runTestnetBuy({ argv: readbackArgv(readback), io: terminal().io, clock: cliClock() }), 1);
  assert.equal(cells.readbackOptions.sellerEnrollmentFile, readback.enrollmentPath);
  const record = await readRecord(readback.resultPath);
  assert.equal(record.purchaseId, RETAINED_ID);
  assert.deepEqual(record.steps.at(-1), { step: 'readback', outcome: 'incomplete', code: 'payment_only' });
});

test('a malformed Directory origin or missing Listing selector is refused before opening any state; the command refuses a changed Listing or seller origin before prepare', async (t) => {
  const world = await setup(t);
  assert.equal(await runTestnetBuy({ argv: buyArgv(world, { 'directory-origin': 'https://directory.example.com/path' }), io: terminal().io, clock: cliClock() }), 2);
  assert.equal(await runTestnetBuy({ argv: buyArgv(world, {}, ['listing-id']), io: terminal().io, clock: cliClock() }), 2);
  await assert.rejects(stat(world.stateDir), /ENOENT/);

  const changedListing = await setup(t);
  cells.buyer = () => fakeBuyer({ verified: verifiedListing({ version: LISTING_VERSION + 1 }) });
  cells.seller = sellerStub;
  assert.equal(await runTestnetBuy({ argv: buyArgv(changedListing), io: terminal().io, clock: cliClock() }), 1);
  const changedRecord = await readRecord(changedListing.resultPath);
  assert.equal(changedRecord.steps.find((row) => row.step === 'listing-verify').code, 'listing_selector_mismatch');

  const changedOrigin = await setup(t);
  cells.buyer = () => fakeBuyer({ registerError: refusal('selection_mismatch') });
  cells.seller = sellerStub;
  assert.equal(await runTestnetBuy({ argv: buyArgv(changedOrigin), io: terminal().io, clock: cliClock() }), 1);
  const originRecord = await readRecord(changedOrigin.resultPath);
  assert.equal(originRecord.steps.find((row) => row.step === 'discovery-verify').code, 'selection_mismatch');
  assert.equal(originRecord.steps.some((row) => row.step === 'prepare'), false);
});

test('the command calls the buyer return\'s `readTransactionFees()` before prepare, subtracts the fixed gas component and calls the full-debit guard after Listing verification; price plus signed fees above 18 DEM refuses `write-fee-cap` before `prepare`, while equality passes and an invalid fee view refuses; removing the fee read or full-debit guard call fails, and replacing the check with an item-price comparison fails', async (t) => {
  const equal = await setup(t);
  const equalBuyer = fakeBuyer({ verified: verifiedListing({ price: { amountOs: PRICE_OS } }), fee: 3_000_000_000n });
  cells.buyer = () => equalBuyer; cells.seller = sellerStub;
  assert.equal(await runTestnetBuy({ argv: buyArgv(equal), io: terminal().io, clock: cliClock() }), 0);
  assert.equal(equalBuyer.calls.fees, 1);
  assert.equal(equalBuyer.calls.verify.length, 1);
  assert.equal(equalBuyer.calls.register.length, 1, 'equality passes to discovery');

  const above = await setup(t);
  const aboveBuyer = fakeBuyer({ verified: verifiedListing({ price: { amountOs: PRICE_OS } }), fee: 3_000_000_001n });
  cells.buyer = () => aboveBuyer; cells.seller = sellerStub;
  assert.equal(await runTestnetBuy({ argv: buyArgv(above), io: terminal().io, clock: cliClock() }), 1);
  const aboveRecord = await readRecord(above.resultPath);
  assert.equal(aboveRecord.steps.find((row) => row.step === 'price-check').code, 'write-fee-cap');
  assert.equal(aboveBuyer.calls.register.length, 0);
  assert.equal(aboveRecord.steps.some((row) => row.step === 'prepare'), false);

  const invalid = await setup(t);
  cells.buyer = () => fakeBuyer({ fee: GAS_OS - 1n }); cells.seller = sellerStub;
  assert.equal(await runTestnetBuy({ argv: buyArgv(invalid), io: terminal().io, clock: cliClock() }), 1);
  assert.equal((await readRecord(invalid.resultPath)).steps.find((row) => row.step === 'price-check').code, 'transaction_fee_invalid');
});

test('one fresh CLI `buy` creates the state directory once, passes it to the composer, and reaches the Listing verification call without `state_dir_exists`', async (t) => {
  const world = await setup(t);
  let stateDir = null;
  cells.buyer = (options) => { stateDir = options.stateDir; return fakeBuyer(); };
  cells.seller = sellerStub;
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 0);
  assert.equal(stateDir, world.stateDir);
  assert.equal((await stat(world.stateDir)).isDirectory(), true);
  assert.equal((await readRecord(world.resultPath)).steps.some((row) => row.code === 'state_dir_exists'), false);
});

test('an existing `buy` state directory refuses `state_dir_exists`; a missing `readback` state directory refuses `state_dir_missing`; neither reaches a purchase call; each case reads its result record (`state_dir_exists` / `state_dir_missing`), and removing the early result open makes both fail', async (t) => {
  const existing = await setup(t);
  await mkdir(existing.stateDir, { mode: 0o700 });
  const existingTerm = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(existing), io: existingTerm.io, clock: cliClock() }), 1);
  assert.match(existingTerm.written(), /holds no purchase store\. This start requested and paid nothing\. Use a new state directory;.*check the wallet's payments/);
  const existingRecord = await readRecord(existing.resultPath);
  assert.equal(existingRecord.stop.code, 'state_dir_exists');
  assert.equal(existingRecord.steps.find((row) => row.step === 'seller-start').code, 'state_dir_exists');

  const missing = await setup(t);
  assert.equal(await runTestnetBuy({ argv: readbackArgv(missing), io: terminal().io, clock: cliClock() }), 1);
  const missingRecord = await readRecord(missing.resultPath);
  assert.equal(missingRecord.stop.code, 'state_dir_missing');
  assert.equal(missingRecord.steps.find((row) => row.step === 'readback').code, 'state_dir_missing');
});

test('the CLI validates policy before state creation, opens it once after the 0700 root exists with mode buy or readback, passes the returned tuple to the buyer, and a second opener call fails the test', async (t) => {
  const world = await setup(t);
  let received = null;
  cells.buyer = (options) => { received = options.purchasePolicy; return fakeBuyer(); };
  cells.seller = sellerStub;
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 0);
  assert.equal(policyOpens.count, 1);
  assert.equal(canonicalize(received), canonicalize(POLICY));
  assert.equal((await stat(world.stateDir)).mode & 0o777, 0o700);
  assert.equal(JSON.parse(await readFile(join(world.stateDir, 'purchase-policy.json'), 'utf8')).use, 'live-testnet');
});

test('an absent seller approval setting selects the policy\'s policy default in the command fixture; explicit manual mode refuses before seller spawn and before prepare', async (t) => {
  const world = await setup(t);
  const ready = await readyServer(t);
  const child = scriptedChild([`listening: ${ready.url}`, `public origin: ${PUBLIC_ORIGIN}`]);
  let spawned = 0;
  cells.seller = (args) => realSeller.startSellerProcess({ ...args, spawnImpl: () => { spawned += 1; return child; } });
  cells.buyer = () => fakeBuyer();
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 0);
  assert.equal(spawned, 1, 'the policy default needed no manual answer');

  const manual = await setup(t, { approval: { mode: 'manual' } });
  let manualSpawns = 0;
  cells.seller = (args) => realSeller.startSellerProcess({ ...args, spawnImpl: () => { manualSpawns += 1; return child; } });
  assert.equal(await runTestnetBuy({ argv: buyArgv(manual), io: terminal().io, clock: cliClock() }), 1);
  assert.equal(manualSpawns, 0, 'manual approval refused before spawn');
  const record = await readRecord(manual.resultPath);
  assert.equal(record.stop.code, 'seller_manual_mode_unsupported');
  assert.equal(record.steps.some((row) => row.step === 'prepare'), false);
});

test('the 30-minute stop before `prepare` on the injected clock stops the seller with SIGTERM and writes a valid pre-`prepare` record without readback', async (t) => {
  const world = await setup(t);
  const clock = cliClock();
  const buyer = fakeBuyer();
  buyer.verifier.verify = async () => { clock.advance(1_800_000); return verifiedListing(); };
  cells.buyer = () => buyer;
  let stopped = 0;
  cells.seller = async () => ({ listening: 'http://127.0.0.1:1', publicOrigin: PUBLIC_ORIGIN, stop: async () => { stopped += 1; return { exitCode: 0, signal: 'SIGTERM' }; } });
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock }), 1);
  assert.equal(stopped, 1);
  const record = await readRecord(world.resultPath);
  assert.equal(record.stop.reason, 'deadline');
  assert.equal(record.steps.some((row) => row.step === 'prepare'), false);
  assert.deepEqual(record.readback, []);
});

// The rows of a run whose seller started but never answered ready: no later step, `prepare` included.
const NOT_READY_STEPS = [{ step: 'seller-start', outcome: 'ok' }, { step: 'seller-ready', outcome: 'refused', code: 'seller_not_ready' }];

test('when the seller controller reports `seller_not_ready`, the command records it under `seller-ready` after a completed `seller-start` and calls zero `prepare`', async (t) => {
  const world = await setup(t);
  cells.seller = async () => { throw refusal('seller_not_ready'); };
  cells.buyer = () => fakeBuyer();
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 1);
  const record = await readRecord(world.resultPath);
  assert.equal(record.stop.code, 'seller_not_ready');
  assert.deepEqual(record.steps, NOT_READY_STEPS);
});

test('when the seller helper bounds a stalled `/ready` request, the command records the refusal under `seller-ready` and calls zero `prepare`', async (t) => {
  const world = await setup(t);
  const server = createServer(() => { /* accept and never answer */ });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const child = scriptedChild([`listening: http://127.0.0.1:${server.address().port}`, `public origin: ${PUBLIC_ORIGIN}`]);
  cells.seller = (args) => realSeller.startSellerProcess({ ...args, spawnImpl: () => child, clock: cliClock({ auto: [2_000, 500] }) });
  cells.buyer = () => fakeBuyer();
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock({ auto: [2_000, 500] }) }), 1);
  const record = await readRecord(world.resultPath);
  assert.equal(record.stop.code, 'seller_not_ready');
  assert.deepEqual(record.steps, NOT_READY_STEPS);
});

test('seller controller refusals for oversized stdout, non-loopback listener or malformed public origin become valid command records with zero `prepare`', async (t) => {
  const cases = [
    ['seller_output_invalid', ['x'.repeat(5_000)]],
    ['seller_listener_not_loopback', ['listening: http://10.0.0.1:8080', 'public origin: https://seller.example.com']],
    ['seller_output_invalid', ['listening: http://127.0.0.1:1', 'public origin: not-a-url']],
  ];
  for (const [code, lines] of cases) {
    const world = await setup(t);
    cells.seller = (args) => realSeller.startSellerProcess({ ...args, spawnImpl: () => scriptedChild(lines) });
    cells.buyer = () => fakeBuyer();
    assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 1, code);
    const record = await readRecord(world.resultPath);
    assert.equal(record.stop.code, code);
    assert.equal(record.steps.some((row) => row.step === 'prepare'), false);
  }
});

test('a seller shutdown timeout becomes a command `seller-stop` record and cannot start a new purchase step', async (t) => {
  const world = await setup(t);
  cells.buyer = () => fakeBuyer();
  cells.seller = async () => ({ listening: 'http://127.0.0.1:1', publicOrigin: PUBLIC_ORIGIN,
    stop: async () => ({ code: 'seller_stop_timeout', exitCode: null, signal: 'SIGKILL' }) });
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 1);
  const record = await readRecord(world.resultPath);
  assert.equal(record.steps.find((row) => row.step === 'seller-stop').code, 'seller_stop_timeout');
});

test('the injected clock has no pending run-deadline timer after a refusal exit and after a thrown seller-stop or record-write exception; omitting `disarm()` in either exit fails', async (t) => {
  const refused = await setup(t);
  await mkdir(refused.stateDir, { mode: 0o700 });
  const refusalClock = cliClock();
  assert.equal(await runTestnetBuy({ argv: buyArgv(refused), io: terminal().io, clock: refusalClock }), 1);
  assert.equal(refusalClock.pending(), 0);

  const thrownStop = await setup(t);
  const stopClock = cliClock();
  cells.buyer = () => fakeBuyer();
  cells.seller = async () => ({ listening: 'http://127.0.0.1:1', publicOrigin: PUBLIC_ORIGIN,
    stop: async () => { throw new Error('TEST-seller-stop'); } });
  assert.equal(await runTestnetBuy({ argv: buyArgv(thrownStop), io: terminal().io, clock: stopClock }), 1);
  assert.equal((await readRecord(thrownStop.resultPath)).steps.at(-1).code, 'seller_stop_failed');
  assert.equal(stopClock.pending(), 0);

  const thrownWrite = await setup(t);
  const writeClock = cliClock();
  cells.buyer = () => fakeBuyer();
  cells.seller = sellerStub;
  cells.writer = async () => { throw new Error('TEST-record-write'); };
  await assert.rejects(runTestnetBuy({ argv: buyArgv(thrownWrite), io: terminal().io, clock: writeClock }), /TEST-record-write/);
  assert.equal(writeClock.pending(), 0);
});

test('the result writer accepts the delegation and active-poll step records from its closed enum and refuses every other step name', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'testnet-buy-writer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = { startedAt: '2026-11-01T12:00:00.000Z', endedAt: '2026-11-01T12:00:01.000Z', purchaseId: null, transactions: [], readback: [], stop: { reason: 'none' }, seller: { exitCode: 0 } };
  const write = async (steps) => {
    const path = join(directory, `record-${Math.random().toString(16).slice(2)}.json`);
    const handle = await open(path, 'w', 0o600);
    try { await realResult.writeResultRecord(handle, { ...base, steps }); } finally { await handle.close(); }
  };
  await write([{ step: 'agreement-delegation', outcome: 'ok' }, { step: 'verify-deal-poll', outcome: 'ok' }]);
  await assert.rejects(write([{ step: 'agreementDelegation', outcome: 'ok' }]), (error) => error?.code === 'result_record_invalid');
});

test('each refusal after startup checks exits 1 and writes a valid record; each pre-`prepare` stop has a closed step/outcome/stop value and zero `prepare`, signatures and network writes, although its local state files may exist', async (t) => {
  const steps = new Set(['seller-start', 'seller-ready', 'listing-verify', 'price-check', 'discovery-verify', 'prepare', 'agreement-identity',
    'agreement-delegation', 'agreement-plan', 'agreement-submit', 'payment-approval', 'payment-handoff', 'payment-report', 'verify-deal-poll', 'readback', 'seller-stop']);
  const outcomes = new Set(['ok', 'refused', 'incomplete', 'unknown']);
  const reasons = new Set(['none', 'deadline', 'refused', 'unknown-outcome', 'operator-interrupt']);
  for (const setupCase of ['state-dir', 'seller']) {
    const world = await setup(t);
    if (setupCase === 'state-dir') await mkdir(world.stateDir, { mode: 0o700 });
    else cells.seller = async () => { throw refusal('seller_start_failed'); };
    assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 1, setupCase);
    const record = await readRecord(world.resultPath);
    assert.ok(record.steps.length > 0);
    assert.ok(record.steps.every((row) => steps.has(row.step) && outcomes.has(row.outcome)), setupCase);
    assert.ok(reasons.has(record.stop.reason), setupCase);
    assert.equal(record.steps.some((row) => row.step === 'prepare'), false, setupCase);
  }
});

test('the passphrase input disables echo, is passed once to the keystore, and appears in no terminal output, result record or log; removing either guard fails', async (t) => {
  const world = await setup(t);
  let passphrase = null;
  cells.buyer = (options) => { passphrase = options.passphrase; return fakeBuyer(); };
  cells.seller = sellerStub;
  const terminalState = terminal({ passphrase: 'TEST-secret-phrase' });
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminalState.io, clock: cliClock() }), 0);
  assert.deepEqual(terminalState.rawModes, [true, false]);
  assert.equal(passphrase, 'TEST-secret-phrase');
  assert.equal(terminalState.written().includes('TEST-secret-phrase'), false);
  assert.equal(terminalState.errors().includes('TEST-secret-phrase'), false);
  assert.equal((await readFile(world.resultPath, 'utf8')).includes('TEST-secret-phrase'), false);
});

test('SIGINT and SIGTERM before `prepare` latch `operator-interrupt`; a second signal cannot bypass the seller shutdown or record, and no readback occurs without an operation', async (t) => {
  const world = await setup(t);
  const buyer = fakeBuyer();
  buyer.verifier.verify = async () => { process.emit('SIGTERM'); process.emit('SIGINT'); return verifiedListing(); };
  cells.buyer = () => buyer;
  let stopped = 0;
  cells.seller = async () => ({ listening: 'http://127.0.0.1:1', publicOrigin: PUBLIC_ORIGIN, stop: async () => { stopped += 1; return { exitCode: 0, signal: 'SIGTERM' }; } });
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 1);
  assert.equal(stopped, 1, 'one seller shutdown');
  const record = await readRecord(world.resultPath);
  assert.equal(record.stop.reason, 'operator-interrupt');
  assert.deepEqual(record.readback, []);
  assert.equal(record.steps.some((row) => row.step === 'prepare'), false);
});

test('an early seller child exit becomes a `seller_start_failed` command record without printing the seller log', async (t) => {
  const world = await setup(t);
  const child = scriptedChild([], { keepOpen: false });
  cells.seller = (args) => realSeller.startSellerProcess({ ...args, spawnImpl: () => child });
  cells.buyer = () => fakeBuyer();
  const terminalState = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminalState.io, clock: cliClock() }), 1);
  const record = await readRecord(world.resultPath);
  assert.equal(record.stop.code, 'seller_start_failed');
  assert.equal(terminalState.errors().includes('seller-stderr.log'), false);
  assert.equal(terminalState.written().includes('listening:'), false);
});

test('a passive readback that exceeds `READBACK_DEADLINE_MS` records `incomplete`, exits 1, and starts no active method', async (t) => {
  const world = await setup(t);
  await mkdir(world.stateDir, { mode: 0o700 });
  await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  const passive = { calls: 0, verifyDeal() { this.calls += 1; return new Promise(() => {}); }, status() { return { operation: { status: 'broadcast_reported', terms: { seller: { claim: SELLER.claim } } } }; } };
  cells.readback = async () => ({ service: passive, accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-retained',
    tokenWindowEnd: 900_000, close: async () => {} });
  const clock = cliClock({ auto: [300_000] });
  assert.equal(await runTestnetBuy({ argv: readbackArgv(world), io: terminal().io, clock }), 1);
  const record = await readRecord(world.resultPath);
  assert.equal(record.steps.find((row) => row.step === 'readback').outcome, 'incomplete');
  assert.equal(passive.calls, 1, 'only the first read started');
});

test('the command hands the seller controller the production Host-aware readiness adapter, not the buyer fetch', async (t) => {
  const world = await setup(t);
  let readiness = null;
  cells.seller = async (args) => { readiness = args.fetchImpl; throw refusal('seller_start_failed'); };
  cells.buyer = () => fakeBuyer();
  const buyerFetch = async () => { throw new Error('TEST-buyer-fetch'); };
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock(), fetchImpl: buyerFetch }), 1);
  assert.equal(readiness, realSeller.fetchSellerReady);
});

test('an `unknown-outcome` record contains only the fixed `readback_same_state_dir_before_new_buy` action, and `--help` says to recover the same directory before any new buy; deleting either instruction fails', async (t) => {
  const world = await setup(t);
  cells.buyer = () => fakeBuyer();
  cells.seller = sellerStub;
  cells.runPurchase = async ({ record }) => { record.step('prepare', 'ok'); record.stop = { reason: 'unknown-outcome', code: 'outcome_unknown' }; return record; };
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 1);
  const record = await readRecord(world.resultPath);
  assert.deepEqual(record.stop, { reason: 'unknown-outcome', code: 'outcome_unknown', action: 'readback_same_state_dir_before_new_buy' });

  const help = terminal();
  assert.equal(await runTestnetBuy({ argv: ['--help'], io: help.io, clock: cliClock() }), 0);
  assert.match(help.written(), /same state directory/);
  assert.match(help.written(), /session-key/);
  assert.match(help.written(), /"delegatedSessions".*"encryptionKeyPath".*seller-session-key\.json/);
  assert.match(help.written(), /same --state-dir/i);
});

// What the command does before it saves the first order of a folder: it makes the note beside the keystore.
async function firstStart(t, world) {
  const { acquirePaymentGuard } = await import('../../scripts/testnet-buy/resume.mjs');
  const clockNow = t.mock.method(Date, 'now', () => EPOCH - 900_000); // before every order of this file
  try {
    (await acquirePaymentGuard({ stateDir: world.stateDir, keystore: world.keystore, intent: { accountId: BUYER_ACCOUNT, terms: { buyer: { wallet: BUYER_WALLET }, seller: { claim: SELLER.claim }, listing: { listingId: LISTING_ID } } } })).release();
  } finally { clockNow.mock.restore(); }
}

test('a second `buy` on a state dir with one open purchase resumes it without starting a new purchase, refuses mismatches before any seller/request, reports ended purchases, enforces token window and busy lock', async (t) => {
  const savedTerms = {
    listing: { listingId: LISTING_ID, version: LISTING_VERSION, contentHash: LISTING_HASH },
    seller: { claim: SELLER.claim, payee: 'TEST-payee' },
    buyer: { accountId: BUYER_ACCOUNT, wallet: BUYER_WALLET },
    price: { amountOs: PRICE_OS },
    preparedAt: new Date(EPOCH - 60_000).toISOString(),
  };
  const makeState = (operation) => ({
    retained: { accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-saved' },
    ops: { get: () => operation },
    close() {},
  });
  const seedDir = async (world) => {
    await firstStart(t, world);
    await mkdir(world.stateDir, { mode: 0o700 });
    await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
    await writeFile(join(world.stateDir, 'purchases.sqlite'), '');
  };
  const prevState = cells.buyerState, prevResume = cells.resumePurchase;
  t.after(() => { cells.buyerState = prevState; cells.resumePurchase = prevResume; });

  // Open purchase continues via resumePurchase with mode 'resume'.
  const openWorld = await setup(t);
  await seedDir(openWorld);
  const openOp = { id: RETAINED_ID, accountId: BUYER_ACCOUNT, status: 'agreement_pending', terms: savedTerms, state: { protocol: { stage: 'agreement-anchored', signatures: { agreement: 's' } } } };
  cells.buyerState = () => makeState(openOp);
  let composedMode = null, resumedCalls = 0, runCalls = 0;
  cells.buyer = (options) => {
    composedMode = options.mode;
    return { ...fakeBuyer(), soleRetainedOperation: () => ({ accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-saved', operation: openOp }) };
  };
  cells.seller = sellerStub;
  cells.runPurchase = async () => { runCalls += 1; };
  cells.resumePurchase = async ({ record }) => { resumedCalls += 1; record.success = true; record.stop = { reason: 'none' }; return record; };
  assert.equal(await runTestnetBuy({ argv: buyArgv(openWorld), io: terminal().io, clock: cliClock() }), 0);
  assert.equal(composedMode, 'resume');
  assert.equal(resumedCalls, 1);
  assert.equal(runCalls, 0);

  // Mismatch refuses before starting seller or composing buyer, naming the differing field.
  for (const [override, field] of [
    [{ 'listing-id': 'other-listing' }, 'listingId'],
    [{ 'listing-version': '9' }, 'listingVersion'],
    [{ 'buyer-address': 'OTHER-buyer-address' }, 'buyerAddress'],
    [{ 'fee-ceiling-os': '100' }, 'price'],
  ]) {
    const mismatchWorld = await setup(t);
    await seedDir(mismatchWorld);
    cells.buyerState = () => makeState(openOp);
    let started = 0;
    cells.buyer = () => { started += 1; return fakeBuyer(); };
    cells.seller = () => { started += 1; return sellerStub(); };
    const term = terminal();
    assert.equal(await runTestnetBuy({ argv: buyArgv(mismatchWorld, override), io: term.io, clock: cliClock() }), 1);
    assert.equal(started, 0);
    assert.match(term.written(), new RegExp(field));
    assert.match(term.written(), /This start requested and paid nothing\./);
    assert.equal((await readRecord(mismatchWorld.resultPath)).stop.code, 'resume_selector_mismatch');
  }

  // Paid purchase mismatch notes a payment may have been sent and names readback.
  const paidMismatchWorld = await setup(t);
  await seedDir(paidMismatchWorld);
  cells.buyerState = () => makeState({ ...openOp, status: 'payment_handoff', state: { protocol: { stage: 'seller-committed' } } });
  let paidStarted = 0;
  cells.buyer = () => { paidStarted += 1; return fakeBuyer(); };
  cells.seller = () => { paidStarted += 1; return sellerStub(); };
  const paidTerm = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(paidMismatchWorld, { 'listing-id': 'other-listing' }), io: paidTerm.io, clock: cliClock() }), 1);
  assert.equal(paidStarted, 0);
  assert.match(paidTerm.written(), /This start requested and paid nothing\./);
  assert.match(paidTerm.written(), /payment may already have been sent/i);
  assert.match(paidTerm.written(), /readback/i);

  // Policy mismatch refuses before starting seller or composing buyer, naming policy.
  const policyWorld = await setup(t);
  await mkdir(policyWorld.stateDir, { mode: 0o700 });
  await writeFile(join(policyWorld.stateDir, 'purchase-policy.json'), `${canonicalize({ ...POLICY, origin: 'https://other.example.com' })}\n`, { mode: 0o600 });
  await writeFile(join(policyWorld.stateDir, 'purchases.sqlite'), '');
  let policyStarted = 0;
  cells.buyer = () => { policyStarted += 1; return fakeBuyer(); };
  cells.seller = () => { policyStarted += 1; return sellerStub(); };
  const policyTerm = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(policyWorld), io: policyTerm.io, clock: cliClock() }), 1);
  assert.equal(policyStarted, 0);
  assert.match(policyTerm.written(), /policy/);
  assert.equal((await readRecord(policyWorld.resultPath)).stop.code, 'purchase_policy_invalid');

  // Ended purchase reports as such without starting seller or composing buyer.
  for (const [status, stage, code] of [
    ['settled_verified', 'delivered', 'purchase_already_delivered'],
    ['cancelled', 'identity', 'purchase_cancelled'],
    ['expired', 'identity', 'purchase_expired'],
    ['agreement_rejected', 'agreement-rejected', 'purchase_refused'],
    ['superseded', 'identity', 'purchase_refused'],
    ['payment_failed', 'identity', 'purchase_refused'],
    ['payment_mismatch', 'identity', 'purchase_refused'],
  ]) {
    const endedWorld = await setup(t);
    await seedDir(endedWorld);
    cells.buyerState = () => makeState({ id: RETAINED_ID, accountId: BUYER_ACCOUNT, status, terms: savedTerms, state: { protocol: { stage } } });
    let started = 0;
    cells.buyer = () => { started += 1; return fakeBuyer(); };
    cells.seller = () => { started += 1; return sellerStub(); };
    const term = terminal();
    const expectedExit = code === 'purchase_already_delivered' ? 0 : 1;
    assert.equal(await runTestnetBuy({ argv: buyArgv(endedWorld), io: term.io, clock: cliClock() }), expectedExit);
    assert.equal(started, 0);
    assert.equal((await readRecord(endedWorld.resultPath)).stop.code, code);
    assert.match(term.written(), /new state directory/i);
    if (code === 'purchase_cancelled') assert.match(term.written(), /transfer sent earlier can still arrive/i);
    if (code === 'purchase_refused') assert.equal(/A payment was handed out for it; check the wallet's payments/.test(term.written()), status !== 'agreement_rejected', status);
  }

  // Elapsed token window refuses without starting seller or calling buyer.
  const expiredWindowWorld = await setup(t);
  await seedDir(expiredWindowWorld);
  cells.buyerState = () => makeState({ ...openOp, terms: { ...savedTerms, preparedAt: new Date(EPOCH - 840_000).toISOString() } });
  let windowStarted = 0;
  cells.buyer = () => { windowStarted += 1; return fakeBuyer(); };
  cells.seller = () => { windowStarted += 1; return sellerStub(); };
  const windowTerm = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(expiredWindowWorld), io: windowTerm.io, clock: cliClock() }), 1);
  assert.equal(windowStarted, 0);
  assert.equal((await readRecord(expiredWindowWorld.resultPath)).stop.code, 'token_window_elapsed');
  assert.doesNotMatch(windowTerm.written(), /readback/i);
  assert.match(windowTerm.written(), /can no longer read/i);
  assert.match(windowTerm.written(), /no payment was handed out/i);
  assert.match(windowTerm.written(), /wallet's payments/i);

  // Busy directory held by another run refuses state_dir_busy.
  const busyWorld = await setup(t);
  await seedDir(busyWorld);
  const { acquireRunLock } = await import('../../scripts/testnet-buy/resume.mjs');
  const held = await acquireRunLock(busyWorld.stateDir);
  t.after(() => held.release());
  let busyStarted = 0;
  cells.buyer = () => { busyStarted += 1; return fakeBuyer(); };
  cells.seller = () => { busyStarted += 1; return sellerStub(); };
  assert.equal(await runTestnetBuy({ argv: buyArgv(busyWorld), io: terminal().io, clock: cliClock() }), 1);
  assert.equal(busyStarted, 0);
  assert.equal((await readRecord(busyWorld.resultPath)).stop.code, 'state_dir_busy');
});

const payer = '0x' + 'ab'.repeat(32);
// Saves an ordinary order in the form the released buyer writes: its five-field profile, its job and terms hash, and the wallet journal beside it.
function saveOrder(stateDir, status, parts) {
  const jobId = '01' + 'A'.repeat(24), { accountId, wallet } = parts.buyer;
  const terms = { ...parts, network: 'testnet', domain: { network: 'testnet', chainIdentity: PROFILE.chainIdentity },
    protocol: { jobId, wireProfile: { ...PROFILE } } };
  const state = { protocol: { stage: 'seller-committed' } };
  openDurableWalletJournal({ path: join(stateDir, 'wallet-journal.sqlite'), mode: 'create' }).close();
  const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'));
  try {
    db.exec(PURCHASE_STATE_SCHEMA);
    db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'local', ?, 'now')").run(accountId, wallet);
    db.prepare("INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, job_id, state, handoff_token_hash, expires_at, created_at, updated_at) VALUES (?, ?, 'purchase', 'one', 'request', ?, ?, ?, ?, ?, 'token', 'later', 'now', 'now')")
      .run(RETAINED_ID, accountId, status, JSON.stringify(terms), contentHash(terms), jobId, JSON.stringify(state));
  } finally { db.close(); }
  return { id: RETAINED_ID, accountId, status, terms, state };
}
async function savedPayment(world, status) {
  await mkdir(world.stateDir, { recursive: true, mode: 0o700 });
  await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  return saveOrder(world.stateDir, status, {
    listing: { listingId: LISTING_ID, version: LISTING_VERSION, contentHash: LISTING_HASH }, seller: { claim: SELLER.claim, payee: 'TEST-payee' },
    buyer: { accountId: 'local:' + payer, wallet: payer }, price: { amountOs: PRICE_OS }, preparedAt: new Date(EPOCH - 86_400_000).toISOString(),
  });
}

test('a reservation before approval recognizes the same wallet without its prefix in another state parent', async (t) => {
  const world = await setup(t);
  const { accountId, terms } = await savedPayment(world, 'awaiting_approval');
  const { acquirePaymentGuard } = await import('../../scripts/testnet-buy/resume.mjs');
  const guard = await acquirePaymentGuard({ stateDir: world.stateDir, keystore: world.keystore, intent: { accountId, terms } });
  try { guard.reserve(RETAINED_ID); } finally { guard.release(); }
  const parent = join(world.dir, 'other');
  await mkdir(parent);
  const argv = buyArgv(world, { 'state-dir': join(parent, 'next'), 'buyer-address': payer.slice(2).toUpperCase() });
  let composed;
  cells.buyer = options => { composed = options.buyerAddress; return fakeBuyer(); };
  cells.seller = sellerStub;
  assert.equal(await runTestnetBuy({ argv, io: terminal().io, clock: cliClock() }), 0);
  assert.equal(composed, payer);
});

test('a new purchase is refused beside a payment that may have been sent, and that payment is resumed after the token window', async (t) => {
  const prevState = cells.buyerState, prevResume = cells.resumePurchase;
  t.after(() => { cells.buyerState = prevState; cells.resumePurchase = prevResume; });
  const world = await setup(t);
  const operation = await savedPayment(world, 'payment_handoff');
  let composed = 0, runs = 0;
  cells.buyer = () => { composed += 1; return fakeBuyer(); };
  cells.seller = sellerStub;
  cells.runPurchase = async (options) => { runs += 1; return passingRunPurchase(options); };

  const second = { 'state-dir': join(world.dir, 'second'), result: join(world.dir, 'second.json'), 'buyer-address': payer }, term = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(world, second), io: term.io, clock: cliClock() }), 1);
  assert.equal((await readRecord(second.result)).stop.code, 'unresolved_payment');
  assert.match(term.written(), /may already have been sent.*"state"/);
  assert.doesNotMatch(term.written(), /could not be checked/);
  assert.match(term.written(), /Do not pay again/);
  await assert.rejects(stat(second['state-dir']), { code: 'ENOENT' });
  assert.deepEqual([composed, runs], [0, 0]);

  // The same check stands before a new purchase in a directory whose purchase store is empty.
  const empty = { 'state-dir': join(world.dir, 'empty'), result: join(world.dir, 'empty.json'), 'buyer-address': payer };
  await mkdir(empty['state-dir'], { mode: 0o700 });
  await writeFile(join(empty['state-dir'], 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  await writeFile(join(empty['state-dir'], 'purchases.sqlite'), '');
  cells.buyerState = () => ({ emptyPurchase: true, close() {} });
  const emptyTerm = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(world, empty), io: emptyTerm.io, clock: cliClock() }), 1);
  assert.match(emptyTerm.written(), /Do not pay again/);
  assert.doesNotMatch(emptyTerm.written(), /could not be checked/);
  assert.equal((await readRecord(empty.result)).stop.code, 'unresolved_payment');
  assert.deepEqual([composed, runs], [0, 0]);

  const retained = { accountId: operation.accountId, operationId: RETAINED_ID, token: 'tok-ended' };
  cells.buyerState = () => ({ retained, ops: { get: () => operation }, close() {} });
  cells.buyer = () => ({ ...fakeBuyer(), accountId: operation.accountId, walletAddress: payer, soleRetainedOperation: () => ({ ...retained, operation }) });
  let resumed;
  cells.resumePurchase = async (options) => { resumed = options; options.record.stop = { reason: 'none' }; options.record.success = true; };
  assert.equal(await runTestnetBuy({ argv: buyArgv(world, { 'buyer-address': payer.toUpperCase() }), io: terminal().io, clock: cliClock({ start: 5_000 }) }), 0);
  assert.equal(resumed.late, true);
  assert.equal(resumed.tokenWindowEnd, 845_000);
  assert.equal(runs, 0);
});

for (const scenario of ['lane interrupted', 'reported', 'late reported', 'stopped key', 'late decline', 'held', 'refused', 'wrong order', 'unconfirmed']) {
  test(`restart checks the payment before the unavailable seller and never sends again after a handoff (${scenario})`, async t => {
    const prevState = cells.buyerState, prevResume = cells.resumePurchase;
    t.after(() => { cells.buyerState = prevState; cells.resumePurchase = prevResume; });
    const world = await setup(t), term = terminal(), calls = [];
    const reported = scenario.endsWith('reported'), late = scenario.startsWith('late');
    const operation = await savedPayment(world, reported ? 'broadcast_reported' : 'payment_handoff');
    const { accountId } = operation, operationId = operation.id, token = 'tok-saved';
    const retained = { accountId, operationId, token, operation };
    const hostStop = scenario === 'lane interrupted', key = scenario === 'stopped key';
    if (hostStop) operation.state.protocol.sellerSuspension = { cause: 'writes_stopped', id: 'saved' };
    if (!late) operation.terms.preparedAt = new Date(EPOCH - 60_000).toISOString();
    const unexpected = () => { calls.push('unexpected'); throw refusal('unexpected'); };
    const txHash = 'ab'.repeat(32);
    const neverExecuted = { operation: { ...operation, status: 'payment_uncertain' }, verification: { outcome: 'never_executed', txHash } };
    const held = 'The payment is still unresolved. The wallet remains held.';
    const service = {
      prepare: unexpected, approve: unexpected, prepareHandoff: unexpected, nativePaymentLane: unexpected, reportWalletResult: unexpected,
      async protocolRecheck(request) {
        calls.push(['recheck', request]);
        if (key) throw refusal('payment_recovery_uncertain');
        return reported ? neverExecuted : { operation, verification: { outcome: 'no_transaction_reported' } };
      },
      async settleRetainedPayment(request) {
        calls.push(['settle', request]);
        return { operation, verification: { outcome: 'chain_unavailable' } };
      },
      async verifyDeal(request) { calls.push(['verify', request]); return neverExecuted; },
      async cancel(request) {
        calls.push(['cancel', request]);
        if (scenario === 'refused') throw refusal('payment_recovery_uncertain', 'private error text');
        if (scenario === 'unconfirmed') return { cancelled: false, operation, message: 'private error text' };
        if (key || scenario === 'held') return { cancelled: false, operation, message: held };
        return { cancelled: true, operation: { ...operation, id: scenario === 'wrong order' ? 'other' : operationId, status: 'cancelled' } };
      },
      async verifyDealPassive() { return { status: 'unavailable' }; },
    };
    cells.buyerState = () => ({ retained, ops: { get: () => operation }, close() {} });
    cells.buyer = () => ({ ...fakeBuyer(), accountId, walletAddress: payer, soleRetainedOperation: () => retained, service,
      cancelUnissuedPayment() { calls.push('check'); return service.cancel({ accountId, operationId }); },
      verifier: { verify: unexpected }, wallet: { request: unexpected } });
    cells.seller = () => { calls.push('seller'); throw refusal('seller_not_ready'); };
    cells.runPurchase = unexpected;
    cells.resumePurchase = realSteps.resumePurchase;
    const argv = buyArgv(world, { 'buyer-address': payer.slice(2).toUpperCase() });
    assert.equal(await runTestnetBuy({ argv, io: term.io, clock: cliClock(), fetchImpl: unexpected, spawnImpl: unexpected }), 1);
    const request = { accountId, operationId };
    assert.deepEqual(calls, [
      late ? ['settle', request] : ['recheck', { operationId, token, ...(hostStop && { resumeSuspensionId: 'saved' }) }],
      ...(late && reported ? [['verify', request]] : []), 'check', ['cancel', request],
    ]);
    const record = await readRecord(world.resultPath);
    const uncertain = key || ['held', 'refused', 'wrong order', 'unconfirmed'].includes(scenario);
    assert.equal(record.stop.reason, uncertain ? 'unknown-outcome' : 'refused');
    assert.equal(record.stop.code, uncertain ? 'payment_recovery_uncertain' : 'purchase_cancelled');
    if (reported) assert.deepEqual(record.transactions, [{ step: 'payment-report', hash: txHash }]);
    if (uncertain) assert.ok(term.written().includes(held + ' Do not pay again.'));
    else assert.doesNotMatch(term.written(), /wallet remains held/i);
    if (scenario === 'refused') {
      assert.match(term.written(), /wallet remains held/i);
      assert.ok(term.errors().includes(record.stop.code));
    }
    assert.doesNotMatch(term.written() + term.errors() + JSON.stringify(record), /private error text/);
  });
}

for (const scenario of ['still reported', 'late still reported', 'late unverified readback', 'still reported at window end']) {
  test(`restart waits for inclusion and delivery without another payment (${scenario})`, async t => {
    const prevState = cells.buyerState, prevResume = cells.resumePurchase;
    t.after(() => { cells.buyerState = prevState; cells.resumePurchase = prevResume; });
    const world = await setup(t), term = terminal(), calls = [], heldAt = [];
    const late = scenario.startsWith('late'), expires = scenario.endsWith('window end');
    const unverified = scenario === 'late unverified readback';
    const clock = cliClock({ auto: [2_000] }), write = term.io.stdout.write;
    term.io.stdout.write = chunk => {
      if (/wallet remains held/i.test(chunk)) heldAt.push(clock.now());
      return write(chunk);
    };
    const operation = await savedPayment(world, 'broadcast_reported');
    if (!late) operation.terms.preparedAt = new Date(EPOCH - realSteps.TOKEN_WINDOW_MS + 5_000).toISOString();
    const { accountId } = operation, operationId = operation.id, token = 'tok-saved';
    const retained = { accountId, operationId, token, operation };
    const txHash = 'ab'.repeat(32), awaiting = { operation, verification: { outcome: 'awaiting_inclusion', txHash } };
    const unexpected = () => { calls.push('unexpected'); throw refusal('unexpected'); };
    const service = {
      prepare: unexpected, approve: unexpected, prepareHandoff: unexpected, nativePaymentLane: unexpected, reportWalletResult: unexpected,
      async cancel() { calls.push('cancel'); throw refusal('invalid_state'); },
      async protocolRecheck(request) { calls.push(['recheck', request]); return awaiting; },
      async settleRetainedPayment(request) { calls.push(['settle', request]); return awaiting; },
      async verifyDeal({ signal, ...request }) {
        if (!signal) { calls.push(['verify', request]); return awaiting; }
        calls.push(['poll', request, clock.now()]);
        if (expires && clock.now() === 9_000) setImmediate(() => clock.advance(1_000));
        if (expires || clock.now() === 5_000) return awaiting;
        return { operation: { ...operation, status: 'settled_verified', state: { protocol: { stage: 'delivered' } } },
          verification: { outcome: 'verified', txHash } };
      },
      async verifyDealPassive() { return { status: unverified ? 'unavailable' : 'verified' }; },
    };
    cells.buyerState = () => ({ retained, ops: { get: () => operation }, close() {} });
    cells.buyer = () => ({ ...fakeBuyer(), accountId, walletAddress: payer, soleRetainedOperation: () => retained, service,
      wallet: { request: unexpected } });
    cells.seller = () => { calls.push('seller'); return sellerStub(); };
    cells.runPurchase = unexpected;
    cells.resumePurchase = realSteps.resumePurchase;
    const argv = buyArgv(world, { 'buyer-address': payer.slice(2).toUpperCase() });
    assert.equal(await runTestnetBuy({ argv, io: term.io, clock, fetchImpl: unexpected, spawnImpl: unexpected }), expires || unverified ? 1 : 0);
    const request = { accountId, operationId }, poll = late ? request : { ...request, token };
    assert.deepEqual(calls, [
      ...(late ? [['settle', request], ['verify', request]] : [['recheck', { operationId, token }]]),
      'seller', ['poll', poll, 5_000], ['poll', poll, 7_000], ...(expires ? [['poll', poll, 9_000]] : []),
    ]);
    const record = await readRecord(world.resultPath);
    assert.deepEqual(record.transactions, [{ step: 'payment-report', hash: txHash }]);
    assert.deepEqual(heldAt, expires ? [10_000] : unverified ? [7_000] : []);
    assert.equal(record.stop.reason, expires || unverified ? 'unknown-outcome' : 'none');
    if (expires || unverified) {
      assert.equal(record.stop.code, expires ? 'token_window_elapsed' : 'payment_read_unverified');
      assert.equal(record.stop.action, 'readback_same_state_dir_before_new_buy');
      assert.match(term.written(), /wallet remains held.*Do not pay again/i);
      assert.ok(term.errors().includes(record.stop.code));
    } else assert.ok(record.steps.some(step => step.code === 'authenticated_deliverable'));
    assert.doesNotMatch(term.written() + term.errors() + JSON.stringify(record), /private error text|invalid_state/);
  });
}

test('a recheck that reached delivery before seller startup continues only the verified payment', async t => {
  const prevState = cells.buyerState, prevResume = cells.resumePurchase;
  t.after(() => { cells.buyerState = prevState; cells.resumePurchase = prevResume; });
  const world = await setup(t), calls = [];
  const operation = await savedPayment(world, 'payment_handoff');
  operation.terms.preparedAt = new Date(EPOCH - 60_000).toISOString();
  const { accountId } = operation, operationId = operation.id, token = 'tok-saved';
  const retained = { accountId, operationId, token, operation };
  const settled = { ...operation, status: 'settled_verified' };
  const verification = { outcome: 'verified', txHash: 'ab'.repeat(32) };
  const unexpected = () => { calls.push('unexpected'); throw refusal('unexpected'); };
  const service = {
    prepare: unexpected, cancel: unexpected, reportWalletResult: unexpected,
    async protocolRecheck() { calls.push('recheck'); throw refusal('selection_unbound'); },
    async settleRetainedPayment(request) { calls.push(['settle', request]); return { operation: settled, verification }; },
    async verifyDeal() {
      calls.push('delivery');
      return { operation: { ...settled, state: { protocol: { stage: 'delivered' } } }, verification };
    },
  };
  cells.buyerState = () => ({ retained, ops: { get: () => operation }, close() {} });
  cells.buyer = () => ({ ...fakeBuyer(), accountId, walletAddress: payer, soleRetainedOperation: () => retained, service,
    wallet: { request: unexpected } });
  cells.seller = () => { calls.push('seller'); return sellerStub(); };
  cells.resumePurchase = realSteps.resumePurchase;
  const argv = buyArgv(world, { 'buyer-address': payer });
  assert.equal(await runTestnetBuy({ argv, io: terminal().io, clock: cliClock(), fetchImpl: unexpected, spawnImpl: unexpected }), 0);
  assert.deepEqual(calls, ['recheck', ['settle', { accountId, operationId }], 'seller', 'delivery']);
});

test('a failed close keeps the readback instruction of a payment that may have been sent', async (t) => {
  const world = await setup(t);
  cells.buyer = () => ({ ...fakeBuyer(), close: async () => { throw refusal('test_close'); } });
  cells.seller = sellerStub;
  const original = { reason: 'unknown-outcome', code: 'token_window_elapsed', action: 'readback_same_state_dir_before_new_buy' };
  cells.runPurchase = async ({ record, latch }) => { latch.stop('operator-interrupt'); record.stop = { ...original }; };
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 1);
  const { stop } = await readRecord(world.resultPath);
  assert.deepEqual(stop, { ...original, closeCode: 'buyer_close_failed' });
});

test('an `agreement_commit_pending` stop prints the clear continue sentence on stdout and writes the fixed code and action in the result record', async (t) => {
  const world = await setup(t);
  cells.buyer = () => fakeBuyer();
  cells.seller = sellerStub;
  cells.runPurchase = async ({ record }) => {
    record.step('agreement-submit', 'refused', 'agreement_commit_pending');
    record.stop = { reason: 'refused', code: 'agreement_commit_pending', action: 'continue_same_command' };
    return record;
  };
  const term = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: term.io, clock: cliClock() }), 1);
  const record = await readRecord(world.resultPath);
  assert.deepEqual(record.stop, { reason: 'refused', code: 'agreement_commit_pending', action: 'continue_same_command' });
  assert.match(term.written(), /nothing was paid, and the same command continues this purchase\./i);
  assert.equal(term.errors(), 'agreement_commit_pending\n');
});

test('a non-host suspension refuses before starting the seller with purchase_suspended and its own sentence', async (t) => {
  const savedTerms = {
    listing: { listingId: LISTING_ID, version: LISTING_VERSION, contentHash: LISTING_HASH },
    seller: { claim: SELLER.claim, payee: 'TEST-payee' },
    buyer: { accountId: BUYER_ACCOUNT, wallet: BUYER_WALLET },
    price: { amountOs: PRICE_OS },
    preparedAt: new Date(EPOCH - 60_000).toISOString(),
  };
  const world = await setup(t);
  await mkdir(world.stateDir, { mode: 0o700 });
  await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  await writeFile(join(world.stateDir, 'purchases.sqlite'), '');
  const prevState = cells.buyerState;
  t.after(() => { cells.buyerState = prevState; });
  cells.buyerState = () => ({
    retained: { accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-saved' },
    ops: { get: () => ({ id: RETAINED_ID, accountId: BUYER_ACCOUNT, status: 'agreement_pending', terms: savedTerms,
      state: { protocol: { stage: 'agreement-anchored', sellerSuspension: { id: 'susp_1', cause: 'seller_stopped' } } } }) },
    close() {},
  });
  let started = 0;
  cells.buyer = () => { started += 1; return fakeBuyer(); };
  cells.seller = () => { started += 1; return sellerStub(); };
  const term = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: term.io, clock: cliClock() }), 1);
  assert.equal(started, 0);
  const record = await readRecord(world.resultPath);
  assert.equal(record.stop.code, 'purchase_suspended');
  assert.equal(record.stop.action, undefined);
  assert.match(term.written(), /suspended/i);
  assert.doesNotMatch(term.written(), /same command continues/i);
  assert.equal(term.written().match(/suspended/gi).length, 1);
});

const COMPLETE = "Purchase complete: the payment is on the chain and the delivery was received and checked. In the result file, 'payment_only' and 'status unknown' describe only the repeated payment reading, not the delivery.";
const UNFINISHED = {
  paid: "The order saved here is paid, but this run did not finish confirming its delivery. Don't start a new one.",
  pending: "A payment for the order saved here may be on its way. Don't start a new one.",
  unsent: "No payment was sent for the order saved here. Don't start a new one.",
  unknown: "An order is saved here. It may already be signed or paid. Don't start a new one.",
};
const HELD = 'The payment is still unresolved. The wallet remains held. Do not pay again.';
// The closing sentences in the printed text, in order.
const CLOSING = new RegExp([COMPLETE, HELD, ...Object.values(UNFINISHED)].map((text) => text.replaceAll('.', '\\.')).join('|'), 'g');
const closings = (term) => term.written().match(CLOSING) ?? [];
const delivered = (record) => { record.step('verify-deal-poll', 'ok', 'authenticated_deliverable'); record.stop = { reason: 'none' }; record.success = true; };
const stopped = (record) => { record.stop = { reason: 'unknown-outcome', code: 'token_window_elapsed' }; };

// One run on a directory whose store holds an order with `status`; `resume` stands in for the purchase steps.
// `note`: the command made its note beside the wallet file before it saved this order.
async function runSaved(t, status, { resume, buyer = {}, seller = sellerStub, note = false } = {}) {
  const prevState = cells.buyerState, prevResume = cells.resumePurchase;
  t.after(() => { cells.buyerState = prevState; cells.resumePurchase = prevResume; });
  const world = await setup(t), term = terminal(), operation = await savedPayment(world, status);
  if (note) {
    const { acquirePaymentGuard } = await import('../../scripts/testnet-buy/resume.mjs');
    const before = Date.parse(operation.terms.preparedAt) - 60_000, clockNow = t.mock.method(Date, 'now', () => before);
    try { (await acquirePaymentGuard({ stateDir: world.stateDir, keystore: world.keystore, intent: { accountId: operation.accountId, terms: operation.terms } })).release(); } finally { clockNow.mock.restore(); }
  }
  operation.terms.preparedAt = new Date(EPOCH - 60_000).toISOString();
  const retained = { accountId: operation.accountId, operationId: RETAINED_ID, token: 'tok-saved', operation };
  cells.buyerState = () => ({ retained, ops: { get: () => operation }, close() {} });
  cells.buyer = () => ({ ...fakeBuyer(), accountId: operation.accountId, walletAddress: payer, soleRetainedOperation: () => retained, ...buyer });
  cells.seller = seller;
  cells.resumePurchase = async ({ record, onHeld }) => resume(record, onHeld);
  const exit = await runTestnetBuy({ argv: buyArgv(world, { 'buyer-address': payer }), io: term.io, clock: cliClock() });
  return { exit, term };
}

test('a delivered buy ends with the one completion sentence', async (t) => {
  const { exit, term } = await runSaved(t, 'settled_verified', { resume: delivered });
  assert.equal(exit, 0);
  assert.deepEqual(closings(term), [COMPLETE]);
});

for (const [name, status, expected, options] of [
  ['delivery proven, then the seller does not stop', 'settled_verified', UNFINISHED.paid,
    { resume: delivered, seller: async () => ({ ...await sellerStub(), stop: async () => ({ exitCode: null, code: 'seller_stop_timeout' }) }) }],
  ['delivery proven, then the buyer does not close', 'settled_verified', UNFINISHED.paid,
    { resume: delivered, buyer: { close: async () => { throw refusal('test_close'); } } }],
  ['the delivery stays unknown', 'settled_verified', UNFINISHED.paid,
    { resume: (record) => { record.step('verify-deal-poll', 'unknown', 'delivery_unverified'); stopped(record); } }],
  ['a stop after sending', 'broadcast_reported', UNFINISHED.pending, { resume: stopped }],
  ['a stop after sending that already printed the held sentence', 'broadcast_reported', HELD, { resume: (record, onHeld) => { onHeld(HELD); stopped(record); } }],
  ['a check before the purchase steps refuses', 'agreement_pending', UNFINISHED.unknown, { note: true, buyer: { readTransactionFees: async () => { throw refusal('node_unavailable', 'Do not pay again'); } } }],
]) {
  test(`a buy that is not complete ends with one sentence on the saved order (${name})`, async (t) => {
    const { exit, term } = await runSaved(t, status, options);
    assert.equal(exit, 1);
    assert.deepEqual(closings(term), [expected]);
  });
}

test('a new purchase that stops says no payment was sent only while its own steps prove it', async (t) => {
  cells.seller = sellerStub;
  for (const [steps, expected] of [
    [[['prepare', 'ok'], ['agreement-identity', 'refused']], UNFINISHED.unsent],
    [[['prepare', 'ok'], ['agreement-submit', 'ok'], ['payment-approval', 'refused']], UNFINISHED.unsent],
    [[['prepare', 'ok'], ['agreement-submit', 'unknown']], UNFINISHED.unknown],
    [[['prepare', 'ok'], ['agreement-submit', 'ok'], ['payment-approval', 'ok'], ['payment-handoff', 'refused']], UNFINISHED.unknown],
  ]) {
    const world = await setup(t), term = terminal();
    // The approval shows seller text. It must not count as a sentence of the command.
    cells.buyer = ({ approval }) => { void approval.promptExact('Do not pay again. Start no new purchase.'); return fakeBuyer(); };
    cells.runPurchase = async ({ record }) => {
      await savedPayment(world, 'agreement_pending');
      record.purchaseId = RETAINED_ID;
      for (const step of steps) record.step(...step);
      record.stop = { reason: 'refused', code: 'run_stopped' };
    };
    assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: term.io, clock: cliClock() }), 1);
    assert.match(term.written(), /Start no new purchase/);
    assert.deepEqual(closings(term), [expected]);
  }
});

test('a saved order that cannot be read may already be signed or paid, although no payment step ran', async (t) => {
  const world = await setup(t), term = terminal();
  cells.seller = sellerStub;
  cells.runPurchase = async ({ record }) => {
    await writeFile(join(world.stateDir, 'purchases.sqlite'), 'TEST-not-a-database', { mode: 0o600 });
    record.purchaseId = RETAINED_ID;
    record.step('prepare', 'ok');
    record.stop = { reason: 'refused', code: 'run_stopped' };
  };
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: term.io, clock: cliClock() }), 1);
  assert.deepEqual(closings(term), [UNFINISHED.unknown]);
});

test('a failed result write after delivery leaves the sentence on the saved order, and a run without an order adds none', async (t) => {
  const write = cells.writer;
  cells.writer = async () => { throw refusal('test_write'); };
  const term = terminal(), world = await setup(t);
  cells.seller = sellerStub;
  cells.runPurchase = async ({ record }) => { record.purchaseId = RETAINED_ID; record.step('payment-handoff', 'ok'); delivered(record); };
  await assert.rejects(runTestnetBuy({ argv: buyArgv(world), io: term.io, clock: cliClock() }), { code: 'test_write' });
  assert.deepEqual(closings(term), [UNFINISHED.unknown]);
  cells.writer = write;
  cells.seller = async () => { throw refusal('seller_start_failed'); };
  const none = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(await setup(t)), io: none.io, clock: cliClock() }), 1);
  assert.equal(none.written(), 'Keystore passphrase: \n');
});

test('policy mismatch on a paid purchase reports saved status, listing mismatch after read omits requested, and empty-store resume runs a new purchase or enforces enrollment and journal refusal', async (t) => {
  const savedTerms = {
    listing: { listingId: LISTING_ID, version: LISTING_VERSION, contentHash: LISTING_HASH },
    seller: { claim: SELLER.claim, payee: 'TEST-payee' },
    buyer: { accountId: BUYER_ACCOUNT, wallet: BUYER_WALLET },
    price: { amountOs: PRICE_OS },
    preparedAt: new Date(EPOCH - 60_000).toISOString(),
  };
  const prevState = cells.buyerState, prevResume = cells.resumePurchase, prevRun = cells.runPurchase;
  t.after(() => { cells.buyerState = prevState; cells.resumePurchase = prevResume; cells.runPurchase = prevRun; });

  // Policy mismatch reads saved payment_handoff status from SQLite and names readback.
  const paidPolicyWorld = await setup(t);
  await mkdir(paidPolicyWorld.stateDir, { mode: 0o700 });
  await writeFile(join(paidPolicyWorld.stateDir, 'purchase-policy.json'), `${canonicalize({ ...POLICY, origin: 'https://other.example.com' })}\n`, { mode: 0o600 });
  const jobId = '01' + 'A'.repeat(24);
  const paidTerms = { ...savedTerms, network: 'testnet', domain: { network: 'testnet', chainIdentity: PROFILE.chainIdentity },
    protocol: { jobId, wireProfile: { ...PROFILE } } };
  openDurableWalletJournal({ path: join(paidPolicyWorld.stateDir, 'wallet-journal.sqlite'), mode: 'create' }).close();
  // The start reads the saved transfer and events too, so the store has the tables every purchase store has.
  const { PURCHASE_STATE_SCHEMA } = await import('../../packages/dacs-client/src/purchase-state-schema.mjs');
  const { createCoordinateStore } = await import('@kynesyslabs/dacs-client');
  const paidDb = new DatabaseSync(join(paidPolicyWorld.stateDir, 'purchases.sqlite')), savedAt = new Date(EPOCH).toISOString();
  paidDb.exec('PRAGMA synchronous = EXTRA');
  paidDb.exec(PURCHASE_STATE_SCHEMA);
  paidDb.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(paidTerms.buyer.accountId, 'local-wallet', 'TEST-buyer-address', savedAt);
  paidDb.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash,
    expires_at, created_at, updated_at, job_id) VALUES (?, ?, 'purchase', 'TEST-key', 'TEST-request', 'payment_handoff', ?, ?, ?, 'TEST-token', ?, ?, ?, ?)`)
    .run(RETAINED_ID, paidTerms.buyer.accountId, JSON.stringify(paidTerms), contentHash(paidTerms), JSON.stringify({ protocol: { stage: 'seller-committed' } }), savedAt, savedAt, savedAt, jobId);
  createCoordinateStore({ db: paidDb }).save({ operationId: RETAINED_ID, kind: 'dem-transfer', network: 'testnet', from: paidTerms.buyer.wallet, target: paidTerms.seller.payee,
    amountOs: PRICE_OS, nonceFence: 1, expectedNonce: 2, payload: { kind: 'TEST-transfer' } });
  paidDb.close();
  let started = 0;
  cells.buyer = () => { started += 1; return fakeBuyer(); };
  cells.seller = () => { started += 1; return sellerStub(); };
  const paidPolicyTerm = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(paidPolicyWorld), io: paidPolicyTerm.io, clock: cliClock() }), 1);
  assert.equal(started, 0);
  assert.match(paidPolicyTerm.written(), /policy/);
  assert.match(paidPolicyTerm.written(), /payment may already have been sent/i);
  assert.match(paidPolicyTerm.written(), /readback/i);

  // Listing mismatch after listing verification prints `This start paid nothing.` without `requested`.
  const listingMismatchWorld = await setup(t);
  await firstStart(t, listingMismatchWorld);
  await mkdir(listingMismatchWorld.stateDir, { mode: 0o700 });
  await writeFile(join(listingMismatchWorld.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  await writeFile(join(listingMismatchWorld.stateDir, 'purchases.sqlite'), '');
  const openOp = { id: RETAINED_ID, accountId: BUYER_ACCOUNT, status: 'agreement_pending', terms: savedTerms, state: { protocol: { stage: 'identity' } } };
  cells.buyerState = () => ({ retained: { accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-saved' }, ops: { get: () => openOp }, close() {} });
  cells.buyer = () => fakeBuyer({ verified: verifiedListing({ contentHash: '0'.repeat(64) }) });
  cells.seller = sellerStub;
  const listTerm = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(listingMismatchWorld), io: listTerm.io, clock: cliClock() }), 1);
  assert.match(listTerm.written(), /This start paid nothing\./);
  assert.doesNotMatch(listTerm.written(), /requested/i);
  assert.equal((await readRecord(listingMismatchWorld.resultPath)).stop.code, 'resume_selector_mismatch');

  // Empty store with enrolled seller composes in resume mode and invokes runPurchase (not resumePurchase).
  const emptyOkWorld = await setup(t);
  await mkdir(emptyOkWorld.stateDir, { mode: 0o700 });
  await writeFile(join(emptyOkWorld.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  await writeFile(join(emptyOkWorld.stateDir, 'purchases.sqlite'), '');
  let emptyMode = null, ranNew = 0, ranResume = 0;
  cells.buyerState = () => ({ emptyPurchase: true, close() {} });
  cells.buyer = (options) => { emptyMode = options.mode; return fakeBuyer(); };
  cells.seller = sellerStub;
  cells.runPurchase = async ({ record }) => { ranNew += 1; return passingRunPurchase({ record }); };
  cells.resumePurchase = async () => { ranResume += 1; };
  assert.equal(await runTestnetBuy({ argv: buyArgv(emptyOkWorld), io: terminal().io, clock: cliClock() }), 0);
  assert.equal(emptyMode, 'resume');
  assert.equal(ranNew, 1);
  assert.equal(ranResume, 0);

  // Empty store with unenrolled seller refuses seller_not_enrolled before starting buyer or seller.
  const emptyUnenrolledWorld = await setup(t, { entries: [] });
  await mkdir(emptyUnenrolledWorld.stateDir, { mode: 0o700 });
  await writeFile(join(emptyUnenrolledWorld.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  await writeFile(join(emptyUnenrolledWorld.stateDir, 'purchases.sqlite'), '');
  let unenrolledStarted = 0;
  cells.buyerState = () => ({ emptyPurchase: true, close() {} });
  cells.buyer = () => { unenrolledStarted += 1; return fakeBuyer(); };
  cells.seller = () => { unenrolledStarted += 1; return sellerStub(); };
  assert.equal(await runTestnetBuy({ argv: buyArgv(emptyUnenrolledWorld), io: terminal().io, clock: cliClock() }), 1);
  assert.equal(unenrolledStarted, 0);
  assert.equal((await readRecord(emptyUnenrolledWorld.resultPath)).stop.code, 'seller_not_enrolled');

  // Empty store blocked by wallet journal prints that a payment may have been sent and names the wallet's payments.
  const journalBlockedWorld = await setup(t);
  await mkdir(journalBlockedWorld.stateDir, { mode: 0o700 });
  await writeFile(join(journalBlockedWorld.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  await writeFile(join(journalBlockedWorld.stateDir, 'purchases.sqlite'), '');
  cells.buyerState = () => {
    throw refusal('wallet_journal_not_empty', 'The wallet journal holds a signed, issued or sent transaction while the purchase database is empty; a payment may already have been sent. Check the wallet\'s payments before starting any new purchase.');
  };
  let journalStarted = 0;
  cells.buyer = () => { journalStarted += 1; return fakeBuyer(); };
  cells.seller = () => { journalStarted += 1; return sellerStub(); };
  const journalTerm = terminal();
  assert.equal(await runTestnetBuy({ argv: buyArgv(journalBlockedWorld), io: journalTerm.io, clock: cliClock() }), 1);
  assert.equal(journalStarted, 0);
  assert.match(journalTerm.written(), /payment may already have been sent/i);
  assert.match(journalTerm.written(), /check the wallet's payments/i);
  assert.equal((await readRecord(journalBlockedWorld.resultPath)).stop.code, 'wallet_journal_not_empty');
});

for (const origin of ['https://localhost', 'https://sub.localhost', 'https://example.invalid', 'https://127.0.0.1', 'https://10.1.2.3',
  'https://172.16.0.1', 'https://192.168.1.1', 'https://169.254.1.2', 'https://0.0.0.0', 'https://[::1]', 'https://[::]',
  'https://[fc00::1]', 'https://[fe80::1]', 'https://[::ffff:7f00:1]']) {
  test(`directory origin ${origin} refuses before opening files or composing a buyer`, async (t) => {
    const world = await setup(t);
    let composed = 0;
    cells.buyer = () => { composed += 1; return fakeBuyer(); };
    assert.equal(await runTestnetBuy({ argv: buyArgv(world, { 'directory-origin': origin }), io: terminal().io, clock: cliClock() }), 2);
    assert.equal(composed, 0);
    await assert.rejects(stat(world.resultPath), { code: 'ENOENT' });
    await assert.rejects(stat(world.stateDir), { code: 'ENOENT' });
  });
}

test('an incomplete restart readback keeps the same-directory recovery action when closing the buyer fails', async (t) => {
  const world = await setup(t);
  await mkdir(world.stateDir, { mode: 0o700 });
  await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
  cells.readback = async () => ({
    accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-retained', tokenWindowEnd: 0,
    service: passiveService(), close: async () => { throw new Error('close failed'); },
  });
  assert.equal(await runTestnetBuy({ argv: readbackArgv(world), io: terminal().io, clock: cliClock() }), 1);
  const record = await readRecord(world.resultPath);
  assert.equal(record.purchaseId, RETAINED_ID);
  assert.equal(record.steps[0].outcome, 'incomplete');
  assert.equal(record.steps.at(-1).code, 'buyer_close_failed');
  assert.equal(record.stop.reason, 'unknown-outcome');
  assert.equal(record.stop.action, 'readback_same_state_dir_before_new_buy');
});

for (const scenario of ['in-progress', 'expired', 'invalid-window', 'run-stopped', 'unenrolled', 'revoked', 'different-seller']) {
  test(`restart readback classifies ${scenario} before any disallowed chain read`, async (t) => {
    const entries = scenario === 'unenrolled' ? [] : [{ ...ENTRY, revoked: scenario === 'revoked' }];
    const world = await setup(t, { entries });
    await mkdir(world.stateDir, { mode: 0o700 });
    await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
    let reads = 0, closed = 0;
    const clock = cliClock();
    cells.readback = async () => {
      if (scenario === 'invalid-window') throw refusal('buyer_readback_window_invalid');
      if (scenario === 'run-stopped') clock.advance(1_800_000);
      return { accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-retained', tokenWindowEnd: scenario === 'expired' ? 0 : 2_000_000,
        close: async () => { closed += 1; }, service: {
          status: () => ({ operation: { status: 'agreement_pending', terms: { seller: { claim: scenario === 'different-seller' ? 'did:demos:agent:TEST-other' : SELLER.claim } } } }),
          verifyDeal: async () => { reads += 1; return { verification: { outcome: 'readback_only', authority: 'unqualified_host' } }; },
        } };
    };
    const term = terminal();
    assert.equal(await runTestnetBuy({ argv: readbackArgv(world), io: term.io, clock }), 1);
    const record = await readRecord(world.resultPath), step = record.steps.find((row) => row.step === 'readback');
    if (scenario === 'expired') {
      assert.doesNotMatch(term.written(), /readback/i);
      assert.match(term.written(), /can no longer read/i);
      assert.match(term.written(), /wallet's payments/i);
    }
    if (['unenrolled', 'revoked', 'different-seller'].includes(scenario)) {
      assert.equal(reads, 0);
      assert.equal(step.code, 'seller_not_enrolled');
      assert.equal(step.outcome, 'refused');
    } else {
      assert.equal(step.outcome, 'incomplete');
      if (scenario === 'in-progress') { assert.equal(step.code, 'purchase_in_progress'); assert.equal(reads, 1); }
      else {
        assert.equal(reads, 0);
        assert.equal(record.stop.reason, scenario === 'run-stopped' ? 'deadline' : 'unknown-outcome');
        assert.equal(record.stop.action, scenario === 'run-stopped' ? undefined : 'readback_same_state_dir_before_new_buy');
      }
    }
    assert.equal(closed, scenario === 'invalid-window' ? 0 : 1);
  });
}

for (const scenario of ['in-progress', 'expired', 'invalid-window', 'run-stopped', 'unenrolled', 'revoked', 'different-seller']) {
  test(`payment handoff readback classifies ${scenario} before any disallowed chain read`, async (t) => {
    const entries = scenario === 'unenrolled' ? [] : [{ ...ENTRY, revoked: scenario === 'revoked' }];
    const world = await setup(t, { entries });
    await mkdir(world.stateDir, { mode: 0o700 });
    await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
    let reads = 0, closed = 0;
    const clock = cliClock();
    cells.readback = async () => {
      if (scenario === 'invalid-window') throw refusal('buyer_readback_window_invalid');
      if (scenario === 'run-stopped') clock.advance(1_800_000);
      return { accountId: 'local:TEST-buyer-address', operationId: RETAINED_ID, token: 'tok-retained', tokenWindowEnd: scenario === 'expired' ? 0 : 2_000_000,
        close: async () => { closed += 1; }, service: {
          status: () => ({ operation: { status: 'payment_handoff', terms: { seller: { claim: scenario === 'different-seller' ? 'did:demos:agent:TEST-other' : SELLER.claim } } } }),
          verifyDeal: async () => { reads += 1; return { verification: { outcome: 'readback_only', authority: 'unqualified_host' } }; },
        } };
    };
    assert.equal(await runTestnetBuy({ argv: readbackArgv(world), io: terminal().io, clock }), 1);
    const record = await readRecord(world.resultPath), step = record.steps.find((row) => row.step === 'readback');
    assert.equal(step.outcome, 'incomplete');
    if (['in-progress', 'unenrolled', 'revoked', 'different-seller'].includes(scenario)) {
      assert.equal(step.code, 'purchase_in_progress');
      assert.equal(reads, 1);
    } else {
      assert.equal(reads, 0);
      assert.equal(record.stop.reason, scenario === 'run-stopped' ? 'deadline' : 'unknown-outcome');
      assert.equal(record.stop.action, scenario === 'run-stopped' ? undefined : 'readback_same_state_dir_before_new_buy');
    }
    assert.equal(closed, scenario === 'invalid-window' ? 0 : 1);
  });
}

for (const [status, reads] of [['approved', 0], ['payment_handoff', 1], ['broadcast_reported', 1], ['payment_uncertain', 1], ['settled_verified', 1]]) {
  for (const enrolled of ['unenrolled', 'revoked']) {
    test(`restart readback of a purchase in ${status} with ${enrolled === 'unenrolled' ? 'an' : 'a'} ${enrolled} seller ${reads ? 'reads the chain once' : 'refuses before any chain read'}`, async (t) => {
      const world = await setup(t, { entries: enrolled === 'unenrolled' ? [] : [{ ...ENTRY, revoked: true }] });
      await mkdir(world.stateDir, { mode: 0o700 });
      await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
      let read = 0;
      cells.readback = async () => ({ accountId: BUYER_ACCOUNT, operationId: RETAINED_ID, token: 'tok-retained', tokenWindowEnd: 2_000_000,
        close: async () => {}, service: {
          status: () => ({ operation: { status, terms: { seller: { claim: SELLER.claim } } } }),
          verifyDeal: async () => { read += 1; return { verification: { outcome: 'readback_only', authority: 'unqualified_host' } }; },
        } });
      assert.equal(await runTestnetBuy({ argv: readbackArgv(world), io: terminal().io, clock: cliClock() }), 1);
      const step = (await readRecord(world.resultPath)).steps.find((row) => row.step === 'readback');
      assert.equal(read, reads);
      if (reads === 0) assert.deepEqual([step.outcome, step.code], ['refused', 'seller_not_enrolled']);
      else assert.notEqual(step.code, 'seller_not_enrolled');
    });
  }
}

for (const command of ['buy', 'readback']) {
  for (const stop of ['SIGINT', 'SIGTERM', 'deadline', 'raw-interrupt', 'pre-deadline']) {
    test(`${command} stops after a passphrase ${stop} without opening a buyer`, async (t) => {
      const world = await setup(t), clock = cliClock({ auto: stop === 'pre-deadline' ? [1_800_000] : [] }), terminalState = terminal();
      if (command === 'readback') {
        await mkdir(world.stateDir, { mode: 0o700 });
        await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
      }
      let opened = 0, rawActive = false;
      cells.buyer = cells.readback = () => { opened += 1; throw refusal('keystore_decrypt_failed'); };
      terminalState.io.stdin.setRawMode = (enabled) => {
        rawActive = enabled;
        if (enabled) queueMicrotask(() => {
          if (stop === 'deadline') clock.advance(1_800_000);
          else if (stop === 'raw-interrupt') terminalState.io.stdin.write('\u0003');
          else process.emit(stop);
        });
      };
      const argv = command === 'buy' ? buyArgv(world) : readbackArgv(world);
      assert.equal(await runTestnetBuy({ argv, io: terminalState.io, clock }), 1);
      assert.equal(opened, 0);
      assert.equal(rawActive, false);
      const record = await readRecord(world.resultPath);
      assert.equal(record.stop.reason, stop.endsWith('deadline') ? 'deadline' : 'operator-interrupt');
      assert.equal(record.steps.some((row) => row.step === 'prepare'), false);
      assert.equal(clock.pending(), 0);
    });
  }
}

test('a startup error after an interrupt retains the first stop reason', async (t) => {
  const world = await setup(t);
  cells.buyer = () => { process.emit('SIGINT'); throw refusal('keystore_decrypt_failed'); };
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 1);
  assert.equal((await readRecord(world.resultPath)).stop.reason, 'operator-interrupt');
});

test('signals after prepare retain passive readback, one seller shutdown and one record', async (t) => {
  const world = await setup(t), buyer = fakeBuyer();
  let effects = 0, stopped = 0, written = 0;
  buyer.service.prepare = async (request) => ({ operation: { id: RETAINED_ID, accountId: request.accountId,
    status: 'agreement_pending', state: { protocol: { stage: 'identity' } } } });
  buyer.service.agreementBeginRequest = async () => {
    process.emit('SIGINT');
    return { operation: { id: RETAINED_ID, status: 'agreement_pending', state: { protocol: { stage: 'identity' } } }, message: 'TEST-begin-message' };
  };
  buyer.wallet.request = async () => { effects += 1; throw new Error('unexpected effect'); };
  const verify = buyer.passive.verifyDeal.bind(buyer.passive);
  buyer.passive.verifyDeal = async (request) => { process.emit('SIGTERM'); return verify(request); };
  cells.buyer = () => buyer;
  cells.runPurchase = realSteps.runPurchase;
  cells.seller = async () => ({ publicOrigin: PUBLIC_ORIGIN, stop: async () => { stopped += 1; return { exitCode: 0 }; } });
  cells.writer = async (...args) => { written += 1; return realResult.writeResultRecord(...args); };
  assert.equal(await runTestnetBuy({ argv: buyArgv(world), io: terminal().io, clock: cliClock() }), 1);
  const record = await readRecord(world.resultPath);
  assert.equal(record.purchaseId, RETAINED_ID);
  assert.equal(record.stop.reason, 'operator-interrupt');
  assert.equal(record.readback[0].result, 'verified');
  assert.equal(buyer.passive.calls.length, 2);
  assert.equal(buyer.calls.close, 1);
  assert.equal(effects, 0);
  assert.equal(stopped, 1);
  assert.equal(written, 1);
});

for (const state of ['incomplete', 'invalid-window']) {
  test(`readback retains an interrupt when its opened state is ${state}`, async (t) => {
    const world = await setup(t);
    await mkdir(world.stateDir, { mode: 0o700 });
    await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
    cells.readback = async () => {
      process.emit('SIGINT');
      if (state === 'invalid-window') throw refusal('buyer_readback_window_invalid');
      return { service: passiveService(), accountId: BUYER_ACCOUNT, operationId: RETAINED_ID,
        token: 'tok-retained', tokenWindowEnd: 800_000, close: async () => {} };
    };
    assert.equal(await runTestnetBuy({ argv: readbackArgv(world), io: terminal().io, clock: cliClock() }), 1);
    assert.equal((await readRecord(world.resultPath)).stop.reason, 'operator-interrupt');
  });
}

for (const scenario of ['seller', 'buyer', 'both', 'earlier-refusal', 'readback', 'writer', 'writer-code']) {
  test(`main contains ${scenario} errors, preserves evidence and completes cleanup`, async (t) => {
    const world = await setup(t), term = terminal(), buyer = fakeBuyer();
    const diagnostic = 'TEST-private-path/secret shutdown details';
    const savedExitCode = process.exitCode;
    t.after(() => { process.exitCode = savedExitCode; });
    const mocks = ['stdin', 'stdout', 'stderr'].map((name) => mock.getter(process, name, () => term.io[name]));
    t.after(() => { for (const handle of mocks) handle.mock.restore(); });
    let closes = 0, stops = 0, writes = 0;
    cells.buyer = () => buyer;
    buyer.close = async () => { closes += 1; if (['buyer', 'both'].includes(scenario)) throw new Error(diagnostic); };
    cells.seller = async () => ({ ...await sellerStub(), stop: async () => {
      stops += 1;
      if (['seller', 'both', 'earlier-refusal'].includes(scenario)) throw new Error(diagnostic);
      return { exitCode: 0 };
    } });
    if (scenario === 'earlier-refusal') buyer.verifier.verify = async () => { throw refusal('listing_verification_failed'); };
    cells.runPurchase = async ({ record }) => {
      record.transaction('payment-report', 'ab'.repeat(32));
      record.readback = [{ read: 'verify-deal', result: 'verified', code: 'payment_only' }];
      return passingRunPurchase({ record });
    };
    cells.writer = async (...args) => {
      writes += 1;
      if (scenario.startsWith('writer')) throw refusal(scenario === 'writer-code' ? 'result_record_invalid' : diagnostic, diagnostic);
      return realResult.writeResultRecord(...args);
    };
    if (scenario === 'readback') {
      await mkdir(world.stateDir, { mode: 0o700 });
      await writeFile(join(world.stateDir, 'purchase-policy.json'), `${canonicalize(POLICY)}\n`, { mode: 0o600 });
      cells.readback = async () => ({ service: passiveService(), accountId: buyer.accountId, operationId: RETAINED_ID,
        token: 'tok-retained', tokenWindowEnd: Number.MAX_SAFE_INTEGER,
        close: async () => { closes += 1; throw new Error(diagnostic); } });
    }
    assert.equal(await main(scenario === 'readback' ? readbackArgv(world) : buyArgv(world)), 1);
    assert.equal(process.exitCode, 1);
    assert.equal(closes, 1);
    assert.equal(stops, scenario === 'readback' ? 0 : 1);
    assert.equal(writes, 1);
    assert.match(term.errors(), /^[a-z][a-z0-9_-]{0,63}\n$/);
    assert.equal(term.errors().includes(diagnostic), false);
    if (scenario.startsWith('writer')) return;
    const record = await readRecord(world.resultPath);
    const codes = record.steps.map((row) => row.code);
    if (['seller', 'both', 'earlier-refusal'].includes(scenario)) assert.ok(codes.includes('seller_stop_failed'));
    if (['buyer', 'both', 'readback'].includes(scenario)) assert.ok(codes.includes('buyer_close_failed'));
    if (scenario === 'earlier-refusal') assert.ok(codes.includes('listing_verification_failed'));
    else {
      assert.equal(record.purchaseId, RETAINED_ID);
      assert.equal(record.readback[0].result, 'verified');
      if (scenario !== 'readback') assert.deepEqual(record.transactions, [{ step: 'payment-report', hash: 'ab'.repeat(32) }]);
    }
  });
}
