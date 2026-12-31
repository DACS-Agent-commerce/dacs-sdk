// A buyer's purchase database on disk for the identity check tests, with the package's own store, operations and purchase service.
// Started as a program it is the second process of those tests: it reads its orders from stdin and can kill itself around a commit.
// `jobs`, `startPayment` and `prepareAnswer` stand in for the purchase flow that will call buyer-presentation.mjs.
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { realpathSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { bindFixture } = await import('../fixtures/tp1-authority-reader.mjs');
const { binding: { profile: wireProfile } } = await bindFixture();
(await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
const { expectedEvaluations } = await import('@kynesyslabs/dacs');
const { identityBundleHash, signedBytes } = await import('@kynesyslabs/dacs/listing/read-only');
const { openBuyerPresentation, prepareBuyerAnswer } = await import('../../src/dacs/buyer-presentation.mjs');
const { OFFLINE_AGREEMENT_MODE } = await import('../../src/dacs/protocol-purchases.mjs');
const { createCoordinateStore } = await import('../../src/dacs/wallet-transactions.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');
const { claimForAddress } = await import('../../src/signatures.mjs');
const { createOperationStore, isUniqueViolation, openDatabase, transaction } = await import('./composed-purchase-store.mjs');

const SELF = fileURLToPath(import.meta.url);
const HASH = 'c'.repeat(64), PAYEE = `0x${'b'.repeat(64)}`;
const UNPAID = new Set(['agreement_pending', 'awaiting_approval', 'approved']);
const ENDED = new Set(['settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);
const REQUIREMENT = { requirementVersion: '1', required: [], preferredPresentation: 'any' };

// The two tables the purchase schema does not have yet.
const IDENTITY_TABLES = `CREATE TABLE IF NOT EXISTS identity_challenges (
  nonce TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(id),
  position INTEGER NOT NULL CHECK (position >= 1),
  request TEXT NOT NULL,
  digest TEXT NOT NULL UNIQUE,
  challenge TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('issued', 'attempted', 'accepted', 'failed')),
  owner TEXT,
  why TEXT CHECK (why IN ('wrong-sender', 'late', 'unsupported-kind', 'control-failed', 'check-lost', 'job-stopped')),
  answer_hash TEXT,
  answer TEXT,
  issued_at TEXT NOT NULL,
  answered_at TEXT,
  finished_at TEXT,
  UNIQUE (operation_id, position),
  UNIQUE (operation_id, request),
  CHECK ((owner IS NOT NULL) = (state = 'attempted')),
  CHECK ((why IS NOT NULL) = (state = 'failed')),
  CHECK ((answer IS NOT NULL) = (state = 'accepted'))
);
CREATE UNIQUE INDEX IF NOT EXISTS identity_challenges_one_answer ON identity_challenges (operation_id) WHERE state IN ('attempted', 'accepted');
CREATE TABLE IF NOT EXISTS identity_refusals (place INTEGER PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS identity_refusals_source ON identity_refusals (source, at)`;

/** A party with a fresh key: its claim, its address and `sign(message)` in base64url. */
export function makeParty() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const hex = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  return { hex, claim: `did:demos:agent:${hex}`, address: `0x${hex}`, sign: (message) => sign(null, Buffer.from(message), privateKey).toString('base64url') };
}

/** The bundle with which `party` answers `sessionNonce`. */
export function presentationOf(party, sessionNonce, { presentedBy = party.claim, claims = [], presentation } = {}) {
  const bundle = { bundleVersion: '1', presentedBy, presentedAt: 1_800_000_000_000, sessionNonce, claims: [{ ref: presentedBy }, ...claims] };
  if (presentation) return { ...bundle, presentation };
  const signature = party.sign(signedBytes('dacs-bundle-presentation:v1:', identityBundleHash(bundle)));
  return { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: presentedBy, signature }] } };
}

/** The message `claim` sends over `connection`; `message` is an object, or the exact text. */
export const inputOf = (claim, message, connection = 'https://seller.example') => ({
  connection, sender: () => claim, bytes: Buffer.from(typeof message === 'string' ? message : JSON.stringify(message)),
});

/**
 * Opens the database at `path`. `time` is the clock's reading and may be changed. `hooks.beforeLock()` runs before each wait for the write
 * lock, `hooks.beforeCommit(n)` and `hooks.afterCommit(n)` around the nth commit in which the purchase was read: the store commits its own
 * guards too, and a place is a commit of its own. `hooks.onPause(ms)` replaces the pause before a result is saved again.
 */
export function openWorld({ path, time = { now: Date.now(), uncertainty: 0 }, busyTimeout = 25, limits = { maxUnpaidPerAccount: 1000, maxUnpaidPerWallet: 1000, maxStartsPerHour: 1000 },
  parties = { buyer: makeParty(), seller: makeParty(), stranger: makeParty() }, hooks = {} }) {
  const { buyer, seller, stranger } = parties;
  const db = openDatabase(path, { twoSided: true });
  db.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
  db.exec(IDENTITY_TABLES);
  for (const id of ['TEST-one', 'TEST-two']) db.prepare('INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(id, 'TEST', id, 'TEST-time');
  const started = new Set();
  let read = false, commits = 0;
  db.exec = (sql) => {
    // The store's first statement of each transaction, before it waits for the lock.
    if (sql.startsWith('SAVEPOINT dacs_purchase_host_probe')) hooks.beforeLock?.();
    const counted = read && sql === 'COMMIT';
    if (sql === 'COMMIT' || sql === 'ROLLBACK') read = false;
    if (counted) hooks.beforeCommit?.(commits += 1);
    DatabaseSync.prototype.exec.call(db, sql);
    if (counted) hooks.afterCommit?.(commits);
  };
  const store = { transaction, isUniqueViolation };
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => time.now });
  const chain = { network: 'testnet', pinnedIdentity: wireProfile.chainIdentity, networkIdentity: async () => ({ identity: wireProfile.chainIdentity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 15n, getTransactionFees: async () => 1n, getAddressNonce: async () => 0 };
  const purchases = createPurchaseService({ db, ops, store, chain, coordinates: createCoordinateStore({ db }), challenges: {}, now: () => time.now,
    purposes: { APPROVE_PURCHASE: 'TEST-approval' }, accounts: { listWallets: () => [{ address: buyer.address }] },
    verifier: { verify: async () => ({ transactable: true, anchor: { kind: 'storage-program', locator: 'TEST' }, checks: [], contentHash: HASH, price: { amount: '1', amountOs: '1000000000' }, payee: PAYEE, evidence: {}, listing: { seller: {} } }) },
    protocol: { supportsMode: () => true, prepareTerms: () => ({ terms: { profile: 'TEST-profile', wireProfile }, state: { stage: 'identity', attempts: [] } }) },
    config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.invalid', purchaseLimits: limits } });

  const operationOf = (id) => db.prepare('SELECT * FROM operations WHERE id = ?').get(id);
  const jobs = {
    read(jobId) {
      read = true;
      const row = db.prepare('SELECT * FROM operations WHERE job_id = ?').get(jobId);
      if (!row) return null;
      const terms = JSON.parse(row.terms);
      return { operationId: row.id, standing: ENDED.has(row.status) ? 'ended' : UNPAID.has(row.status) ? 'unpaid' : 'may-be-paid', deadline: Date.parse(row.expires_at),
        session: { job: jobId, parties: { buyer: claimForAddress(terms.buyer.wallet), seller: terms.seller.claim } },
        requirements: { buyerAboutSeller: REQUIREMENT, sellerAboutBuyer: REQUIREMENT } };
    },
    end: (operationId, why) => { ops.transition(operationId, operationOf(operationId).status, 'cancelled', { data: { why } }); },
  };
  const world = {
    db, ops, purchases, jobs, time, parties, hooks,
    transaction: (work) => transaction(db, work),
    /** Starts a second process on this database, with the same time and the public side of the parties. */
    start(orders) { const child = startProcess({ path, time, parties, ...orders }); started.add(child); return child; },
    /** Closes the database and ends every process this world started. */
    close() { for (const child of started) child.stop(); if (db.isOpen) db.close(); },
    /** Opens the buyer's challenges; until then the world holds only purchases. */
    async present() {
      Object.assign(world, await openBuyerPresentation({ db, store, jobs, clock: () => ({ ...time }), pause: (ms) => (hooks.onPause ?? sleep)(ms) }));
      return world;
    },
    /** Closes the database and opens it again, with the same time and parties. */
    async restart(changes = {}) {
      world.close();
      return openWorld({ path, time, busyTimeout, limits, parties, ...changes }).present();
    },
    async open(key = randomUUID(), accountId = 'TEST-one') {
      const { operation } = await purchases.prepare({ accountId, listingId: 'TEST-listing', version: 1, seller: seller.claim, idempotencyKey: key, walletAddress: buyer.address, protocol: OFFLINE_AGREEMENT_MODE });
      return { id: operation.id, jobId: operation.terms.protocol.jobId, deadline: Date.parse(operation.expiresAt) };
    },
    request: (purchase, changes = {}) => ({ jobId: purchase.jobId, buyer: buyer.claim, seller: seller.claim, idempotencyKey: randomUUID(), ...changes }),
    ask: (purchase, changes) => world.issue(inputOf(seller.claim, world.request(purchase, changes))),
    answer: (purchase, identityBundle, { claim = seller.claim, connection } = {}) => world.receive(inputOf(claim, { jobId: purchase.jobId, identityBundle }, connection)),
    /** Opens a purchase, asks for its challenge and builds the seller's right answer. */
    async opened(key) {
      const purchase = await world.open(key), { challenge } = await world.ask(purchase);
      return { ...purchase, challenge, right: presentationOf(seller, challenge.sessionNonce) };
    },
    /** What `stranger` answers with a nonce it should not have. */
    foreign: (nonce) => presentationOf(stranger, nonce),
    status: (purchase) => operationOf(purchase.id).status,
    operation: (purchase) => ({ ...operationOf(purchase.id) }),
    rows: (purchase) => db.prepare('SELECT * FROM identity_challenges WHERE operation_id = ? ORDER BY position').all(purchase.id).map((row) => ({ ...row })),
    states: (purchase) => world.rows(purchase).map(({ state, why }) => why ?? state),
    places: (source = '') => db.prepare("SELECT count(*) AS n FROM identity_refusals WHERE source LIKE ? || '%'").get(source).n,
    startPayment: (id) => { ops.transition(id, 'agreement_pending', 'payment_handoff'); },
    /** Saves the patch of the buyer's own answer; the message is given back only when that save succeeded. */
    prepareAnswer: ({ jobId }, { issuer = seller.claim, job = jobId, sessionNonce = 'a'.repeat(64), claims = [] } = {}) => transaction(db, () => {
      const { operationId, session, requirements } = jobs.read(jobId), { status, state } = operationOf(operationId), { protocol } = JSON.parse(state);
      const evaluation = expectedEvaluations(session, requirements).evaluations.sellerAboutBuyer;
      const prepared = prepareBuyerAnswer(protocol, { evaluation, issuer, job, challenge: { sessionNonce, expiresAt: time.now + 60_000 }, address: buyer.address, time, claims });
      if (prepared.refusal) return { refusal: prepared.refusal };
      ops.transition(operationId, status, status, { state: { protocol: { ...protocol, ...prepared.patch } } });
      return { refusal: null, message: prepared.message };
    }),
    protocol: (purchase) => JSON.parse(operationOf(purchase.id).state).protocol,
    evaluation: (purchase) => { const { session, requirements } = jobs.read(purchase.jobId); return expectedEvaluations(session, requirements).evaluations.sellerAboutBuyer; },
  };
  return world;
}

/** Holds the write lock of the database at `path` from another connection until `release()`. */
export function holdLock(path) {
  const db = new DatabaseSync(path);
  db.exec('BEGIN IMMEDIATE');
  return { db, release: (end = 'ROLLBACK') => { db.exec(end); db.close(); } };
}

/**
 * Starts a second process on the database. `orders`: `steps` (`{ call: 'receive' | 'issue', claim, message, connection }`, `{ pay: id }` or
 * `{ prepare: purchase }`), `kill` (`[when, n]`: before or after the nth commit), `gate` (wait for `go()` before the steps), `gateSender`
 * (wait for `go()` when the sender is asked), `lock` (only hold the write lock until `go()`).
 * `next(name)` resolves to the next line that has `name`; `finished` to the results of all steps.
 */
function startProcess(orders) {
  const child = spawn(process.execPath, [SELF], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = [], waiting = new Set();
  const wake = () => { for (const look of waiting) look(); };
  let exit = null;
  createInterface({ input: child.stdout }).on('line', (line) => { lines.push(JSON.parse(line)); wake(); });
  child.stdin.on('error', () => { /* a killed process reads no more orders */ });
  const closed = new Promise((resolve) => { child.on('close', (code, signal) => { exit = { code, signal }; wake(); resolve(exit); }); });
  child.stdin.write(`${JSON.stringify(orders)}\n`);
  const next = (name) => new Promise((resolve, reject) => {
    const look = () => {
      const at = lines.findIndex((line) => name in line);
      if (at < 0 && !exit) return;
      waiting.delete(look);
      if (at < 0) reject(new Error(`the second process ended (${exit.code ?? exit.signal}) without "${name}"`));
      else resolve(lines.splice(at, 1)[0][name]);
    };
    waiting.add(look);
    look();
  });
  return { next, go: () => { child.stdin.write('go\n'); }, stop: () => { child.kill('SIGKILL'); }, closed, finished: closed.then(() => lines.filter((line) => 'result' in line).map(({ result }) => result)) };
}

async function secondProcess() {
  const orders = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const { path, time, parties, busyTimeout = 5000, steps = [], kill = [], gate, gateSender, lock } = JSON.parse((await orders.next()).value);
  const say = (line) => { writeSync(1, `${JSON.stringify(line)}\n`); };
  if (lock) {
    const held = holdLock(path);
    say({ locked: true });
    await orders.next();
    held.release();
    process.exit(0);
  }
  let ready = false;
  const dieAt = (when) => (n) => { if (kill[0] === when && kill[1] === n) { process.kill(process.pid, 'SIGKILL'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); } };
  const hooks = { beforeLock: () => { if (ready) say({ waits: true }); }, beforeCommit: dieAt('before'), afterCommit: dieAt('after') };
  const world = await openWorld({ path, time, parties, busyTimeout, hooks }).present();
  ready = true;
  say({ ready: true });
  if (gate) await orders.next();
  const run = async ({ call, pay, prepare, claim, message, connection }) => {
    if (pay) { world.startPayment(pay); return { paid: true }; }
    if (prepare) return world.prepareAnswer(prepare.purchase, prepare.values);
    const input = inputOf(claim, message, connection);
    return world[call](gateSender ? { ...input, sender: async () => { say({ sender: true }); await orders.next(); return claim; } } : input);
  };
  for (const step of steps) {
    let result;
    try { result = await run(step); } catch (error) { result = { error: error.code ?? error.message }; }
    say({ result });
    // Without a pause one of two processes starves the other's wait for the lock.
    await sleep(5);
  }
  process.exit(0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === SELF) await secondProcess();
