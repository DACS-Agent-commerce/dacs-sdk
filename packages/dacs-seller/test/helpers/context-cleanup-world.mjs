// Unshipped test helper: the production seller host whose context request fails during one of its two Vet record CREATEs. The admission
// row, the wallet-session port, the artifact anchor and the approval ledger are the real ones over the scripted node, and each job's buyer is
// read from its admission row as the CLI's composition reads it.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Database from 'better-sqlite3';
import { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL, ENDPOINT, T0, jsonResponse, privateDataDirectory } from './seller-node-wallet-world.mjs';
import { testWallet } from './protocol-fixture.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';

const { createSellerSessionHostWorld } = await import('./seller-session-host-world.mjs');
const { hostBuyer } = await import('./host-context-client.mjs');
const { fetchAsHost } = await import('./listener-host.mjs');
const { composeSellerApproval, createExactOperatorApproval } = await import('../../src/devnet-demo/operator-approval.mjs');
const { SELLER_APPROVAL_LEDGER_FILE } = await import('../../src/cli/config.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');

export const JOB = '01J8N4YV7YVYQ4DB7M8TWWWWWW', NEXT_JOB = '01J8N4YV7YVYQ4DB7M8TXXXXXX';
/** Another buyer than the one whose request fails. */
export const nextBuyer = testWallet(41);
const SWEEP_INTERVAL_MS = 60_000, APPROVAL_MAX_TOTAL_OS = '100000000000', JOURNALS = [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL];
// The last statement of a sweep pass: its slot retirement read.
const SWEEP_END_SQL = /SELECT job FROM \(SELECT jobId AS job FROM kit_context_admissions WHERE state = 'settled'/;

// Keeps the host's 60 s sweep timer; the function it returns runs one periodic sweep and resolves once its pass has ended.
function sweepDriver(t) {
  const callbacks = [], setInterval = globalThis.setInterval, prepare = Database.prototype.prepare;
  let ends = 0;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { if (ms === SWEEP_INTERVAL_MS) callbacks.push(callback); return setInterval(callback, ms, ...rest); });
  t.mock.method(Database.prototype, 'prepare', function (sql) { if (SWEEP_END_SQL.test(sql)) ends++; return prepare.call(this, sql); });
  return async () => {
    const before = ends;
    callbacks.at(-1)();
    for (let waited = 0; ends === before; waited += 5) {
      assert.ok(waited < 20_000, 'TEST timed out waiting for the end of the sweep pass');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
  };
}

// The kit's manual approval over the real ledger in the host's data directory; the operator answers yes to every write.
function manualApproval(t, dataDirectory) {
  const manual = createExactOperatorApproval({ maxTotalOs: APPROVAL_MAX_TOTAL_OS, evidencePath: join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE), now: () => T0,
    sellerApproval: { mode: 'manual' }, authorize: async () => true });
  t.after(() => manual.stop());
  return { approve: composeSellerApproval({ mode: 'manual', manual }), approvalMode: 'manual' };
}

/**
 * Starts the host and resolves the world:
 * - `request()`: the test buyer's challenge and context request for `JOB`; `nextPurchase()`: `nextBuyer`'s for `NEXT_JOB`, answering the
 *   first refusal or the context answer; `ready()`: `/ready`'s status and causes;
 * - `sweep()`: one periodic sweep, to its end; `restart(whileStopped)`: closes the host, awaits `whileStopped()` when given, and starts another
 *   over the same directories and node;
 * - `row(jobId)`: the stored admission row, or null; `ended()`: `JOB`'s row state, context outcome and allocation state;
 *   `editRow(members)`: replaces members of `JOB`'s stored row;
 * - `anchor`: the running host's artifact anchor handle; `node` and `addReply` as the session host world has them;
 * - `journalRecords()`: every kept record of the artifact journal, by key and digest; `breakJournal()`: makes each read of that journal
 *   fail its record count check until `mendJournal()`; `journalLocks()`: how many of that journal's locks are held;
 * - `copyJournals()`: copies both wallet journals as they are now; `restoreJournals()`, for `whileStopped`, puts those copies back;
 *   `replaceVet()`, for `whileStopped`, stores the unsigned intent of a write that replaces the seller's signed Vet CREATE, as publish keeps it;
 * - `approved()`: the addresses of the writes the approval ledger approved; `breakLedger()` makes that ledger unreadable and `removeLedger()`
 *   removes it, each until `mendLedger()`;
 * - `effects()`: how many transactions were signed, confirmed and broadcast so far.
 */
export async function contextCleanupWorld(t) {
  const sweep = sweepDriver(t), files = { dataDirectory: privateDataDirectory(t), vetDirectory: privateDataDirectory(t), journalMode: 'create' };
  let port = null;
  const world = await createSellerSessionHostWorld(t, { files, rowBuyers: [nextBuyer.claim], onPortOpen: (opened) => { port = opened.port; },
    approval: (dataDirectory) => manualApproval(t, dataDirectory), readDeploymentEvidence: shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } }) });
  let host = { url: world.url, close: world.stopHost };
  const { listingPin } = world.driver.http.scopeFor(JOB);
  // Each file is opened with the SQLite library the host opens it with: two libraries in one process do not see each other's file locks.
  const inFile = (Library, path, work) => { const db = new Library(join(files.dataDirectory, ...path)); try { return work(db); } finally { db.close(); } };
  const inStore = (work) => inFile(Database, ['transport', 'transport.sqlite'], work), inJournal = (work) => inFile(DatabaseSync, [ARTIFACT_JOURNAL], work);
  const row = (jobId = JOB) => inStore((db) => JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId)?.record ?? 'null'));
  const purchase = async (buyer, jobId) => {
    const issued = await buyer.challenge(jobId);
    return issued.status === 200 ? buyer.context(jobId, issued.body.sessionNonce) : issued;
  };
  const get = fetchAsHost({ authority: new URL(world.listing.seller.publicEndpoint).host });
  const setRecordCount = (value) => inJournal((db) => db.prepare("UPDATE meta SET value = ? WHERE key = 'records'").run(value));
  let recordCount = null, ledgerText = null;
  const copies = privateDataDirectory(t), ledgerPath = join(files.dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
  const readLedger = () => (existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : null);
  return { node: world.node, addReply: world.addReply, row, sweep, get anchor() { return port.artifactAnchor; },
    request: () => purchase(world.driver.http, JOB),
    nextPurchase: async () => purchase(await hostBuyer({ url: host.url, listingPin }, world.listing, { buyer: nextBuyer, seller: world.signer, clock: () => T0 }), NEXT_JOB),
    async ready() { const answer = await get(`${host.url}/ready`), { causes } = await answer.json(); return [answer.status, causes]; },
    async restart(whileStopped = () => {}) { await host.close(); await whileStopped(); host = await world.startAnother(); },
    ended() { const { state, contextOutcome } = row(); return [state, contextOutcome, inStore((db) => db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(JOB).state)]; },
    allocationRev: () => inStore((db) => db.prepare('SELECT rev FROM kit_allocations WHERE jobId = ?').get(JOB).rev),
    editRow(members) { const next = { ...row(), ...members }; inStore((db) => db.prepare('UPDATE kit_context_admissions SET state = ?, record = ? WHERE jobId = ?').run(next.state, JSON.stringify(next), JOB)); },
    journalRecords: () => inJournal((db) => db.prepare('SELECT key, digest FROM records ORDER BY seq').all()),
    breakJournal() { recordCount = inJournal((db) => db.prepare("SELECT value FROM meta WHERE key = 'records'").get().value); setRecordCount('99999'); },
    mendJournal: () => setRecordCount(recordCount),
    journalLocks: () => inJournal((db) => db.prepare('SELECT count(*) AS held FROM locks').get().held),
    copyJournals() { for (const name of JOURNALS) inFile(DatabaseSync, [name], (db) => db.prepare('VACUUM INTO ?').run(join(copies, name))); },
    restoreJournals() {
      for (const name of JOURNALS) {
        for (const suffix of ['', '-wal', '-shm']) rmSync(join(files.dataDirectory, `${name}${suffix}`), { force: true });
        copyFileSync(join(copies, name), join(files.dataDirectory, name));
      }
    },
    async replaceVet() {
      const journal = openDurableWalletJournal({ path: join(files.dataDirectory, ARTIFACT_JOURNAL), mode: 'open' });
      try {
        const [key, signed] = (await journal.entries()).find(([, record]) => record?.input?.logicalAddress === row().vetAddresses.seller);
        const { inputHash, input, transaction, signatureDomain } = signed, { hash } = world.node.broadcasts.at(-1);
        await journal.put(key, { stage: 'unsigned', inputHash, input, transaction, signatureDomain, supersedes: { hash, transaction }, error: 'nonce-lane-changed' });
      } finally { journal.close(); }
    },
    approved: () => (readLedger() ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter(({ decision }) => decision === 'approved')
      .map(({ requestBytes }) => JSON.parse(requestBytes).content.logicalAddress),
    breakLedger() { ledgerText = readLedger(); writeFileSync(ledgerPath, `${ledgerText ?? ''}TEST not a ledger line\n`, { mode: 0o600 }); },
    removeLedger() { ledgerText = readLedger(); rmSync(ledgerPath); },
    mendLedger() { if (ledgerText === null) rmSync(ledgerPath); else writeFileSync(ledgerPath, ledgerText, { mode: 0o600 }); },
    effects: () => ({ signed: world.trace.events().filter((event) => event === 'sign').length, confirmed: world.node.confirms.length, broadcast: world.node.broadcasts.length }) };
}

// Makes the node's nonce read fail from the first one at which `begins()` answers true; `onFailure` runs at the first failure. Returns the removal.
function failNonceOnce(w, begins, onFailure = () => {}) {
  let failures = 0;
  return w.addReply((row) => {
    if (row.body?.params?.[0]?.message !== 'getAddressNonce' || (failures === 0 && !begins())) return undefined;
    if (failures++ === 0) onFailure();
    return jsonResponse({ result: 500, response: null, require_reply: false, extra: 'TEST the node cannot answer' });
  });
}

/**
 * Makes the node's nonce read fail once `landed` CREATEs were broadcast, so the next CREATE is refused before anything is signed;
 * `onFailure` runs at the first failure. Returns the removal.
 */
export const failNonceAfter = (w, landed, onFailure) => failNonceOnce(w, () => w.node.broadcasts.length >= landed, onFailure);

/** Makes the node's nonce read fail once the approval ledger approved a write, so that write stays an open intent with its approval kept. */
export const failNonceOnceApproved = (w) => failNonceOnce(w, () => w.approved().length > 0);

/** Makes the node refuse the first signed CREATE it is sent, so its outcome stays unknown while its nonce is free; `include()` includes it. */
export function refuseBroadcast(w) {
  let refused = null;
  const remove = w.addReply((row) => {
    const call = row.body?.params?.[0];
    if (call?.extra !== 'broadcastTx') return undefined;
    refused = structuredClone(call.data.response.data.transaction);
    return jsonResponse({ result: 400, response: 'TEST reference block expired', require_reply: false, extra: null });
  });
  return { include() { remove(); w.node.applied.set(refused.hash, refused); w.node.nonce = refused.content.nonce; } };
}
