// Restarts of the installed seller through the packed systemd unit's command line, run by hand as the unit runs it (no systemd),
// against the prepared consumer (npm run seller:prepare, DACS_SELLER_SMOKE_DIR) and the HTTPS fixture node: a second `start` on a
// running seller's data directory refuses on its lock, and a `start` after the holder was killed takes the directory over with no
// chain write and only private files. A seller started the same way completes one paid purchase for a buyer in its own child
// that verified the served discovery, with the operator approving held writes through the installed `approvals`. Also the
// seller-user child's read of a kept payment-evidence CREATE from the seller's journal, which compares a retained effect's signed
// bytes across a relaunch without opening anything for writing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import DatabaseSync from 'better-sqlite3';
import { cliFixtureLoader } from './helpers/cli-fixture-loader.mjs';
import { substitutedQualificationSource } from './helpers/cli-fixture-loader-hook.mjs';
import { FIXTURE_ENROLLMENT_KEY, FIXTURE_START_CEILINGS, approvingAsks, closeInReverse, installedUnitText, launchUnitStart, preparePaidPurchase, prepareStartWorld,
  readRoutedCommitment, rewriteSellerStartConfig, runSellerUserChild, sellerChildMode, startFromUnit, startInstalledBuyer } from './helpers/installed-cli-world.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { staleSetupReason } from '../../../scripts/prepare-seller-consumer.mjs';

const { contentHash, finalityCommitmentAddress } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_DISCOVERY_PATH } = await import('@kynesyslabs/dacs/wire');
const { SELLER_CONFIG_FILE, parseSellerConfig, sellerReceiptFeeCeilings } = await import('../src/cli/config.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');

const root = fileURLToPath(new URL('../../../', import.meta.url));
const PUBLIC_ORIGIN = 'https://seller.example.invalid';
const INSTALLED_TEST_TIMEOUT_MS = 600_000;
const PRIVATE_DIRECTORY_MODE = 0o700;
const GROUP_OTHER_BITS = 0o077;
const LOCK_FILE = 'seller-state.lock';
const QUALIFICATION_MODULE = ['node_modules', '@kynesyslabs', 'dacs-seller', 'src', 'devnet-demo', 'deployment-qualification.mjs'];
const PAYMENT_EVIDENCE_JOURNAL = 'seller-payment-evidence.sqlite';

// The prepared seller consumer, outside the repository and current for these sources.
function preparedConsumer() {
  assert.ok(process.env.DACS_SELLER_SMOKE_DIR, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(process.env.DACS_SELLER_SMOKE_DIR);
  assert.ok(relative(root, app).startsWith('..') && isAbsolute(app), 'prepared consumer is outside the repository');
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  return app;
}

// A new private (0700) directory, removed after the test.
function privateDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-unit-restart-')));
  chmodSync(directory, PRIVATE_DIRECTORY_MODE);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// GET `path` from the listener at `url` with the seller's public Host (fetch cannot set Host): `{ status, body }`, the body parsed.
const listenerGet = (url, path) => new Promise((resolve, reject) => {
  const sent = request(new URL(path, url), { headers: { host: new URL(PUBLIC_ORIGIN).host } }, (reply) => {
    const chunks = [];
    reply.on('data', (chunk) => chunks.push(chunk));
    reply.on('error', reject);
    reply.on('end', () => resolve({ status: reply.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
  });
  sent.on('error', reject);
  sent.end();
});

// Every file and directory under `directory` (itself excluded), by path relative to it, with its permission bits.
function modesUnder(directory) {
  const modes = new Map();
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name), stat = lstatSync(path);
      modes.set(relative(directory, path), stat.mode & 0o7777);
      if (stat.isDirectory()) walk(path);
    }
  };
  walk(directory);
  return modes;
}

// The `code` of each JSON refusal line the child wrote to stdout or stderr.
const refusalCodes = ({ stdout, stderr }) => `${stdout}\n${stderr}`.split('\n').filter((line) => line.startsWith('{'))
  .map((line) => { try { return JSON.parse(line).code; } catch { return null; } });

// Readies seller.json for one `start` through the seller-user child and checks what it wrote: the private file, the fixture
// enrollment pin and both receipt fee ceilings, as the installed parser and sellerReceiptFeeCeilings read them.
async function rewriteBeforeStart({ dataDirectory, loader }) {
  const result = await rewriteSellerStartConfig({ dataDirectory, loader, enrollmentAttestationKey: FIXTURE_ENROLLMENT_KEY, receiptFeeCeilings: FIXTURE_START_CEILINGS });
  assert.deepEqual([result.configPath, result.mode, result.config.enrollmentAttestationKey, result.config.receiptFeeCeilings],
    [join(dataDirectory, SELLER_CONFIG_FILE), 0o600, FIXTURE_ENROLLMENT_KEY, { ...FIXTURE_START_CEILINGS }]);
  assert.deepEqual({ ...sellerReceiptFeeCeilings(parseSellerConfig(readFileSync(result.configPath))) }, { ...FIXTURE_START_CEILINGS });
}

// The modules the loader served substituted to the child `pid`, by URL.
const substitutionsOf = (loader, pid) => loader.transcript().moduleSubstitutions.filter((record) => record.pid === pid).map((record) => record.url);

test('the shipped unit\'s start line takes over a killed holder\'s directory with no chain write and only private files', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), defer = closeInReverse(t);
  const { node, world, fixtureRecord } = await prepareStartWorld({ app, directory: join(work, 'world'), defer, publicOrigin: PUBLIC_ORIGIN });
  const { dataDirectory } = world;

  // The fixture record's three private files hold its exact bytes, and the start children's qualification module takes its two
  // pins and three file URLs, each in exactly one place.
  assert.deepEqual([readFileSync(fixtureRecord.paths.record), readFileSync(fixtureRecord.paths.digest, 'utf8'), readFileSync(fixtureRecord.paths.key, 'utf8')],
    [Buffer.from(fixtureRecord.recordBytes), fixtureRecord.digest, JSON.stringify(fixtureRecord.publicKeyHex)]);
  for (const path of Object.values(fixtureRecord.paths)) assert.equal(lstatSync(path).mode & 0o777, 0o600, path);
  const qualificationPath = realpathSync(join(app, ...QUALIFICATION_MODULE)), qualificationUrl = pathToFileURL(qualificationPath).href;
  const served = substitutedQualificationSource(readFileSync(qualificationPath, 'utf8'), fixtureRecord);
  for (const value of [fixtureRecord.digest, fixtureRecord.publicKeyHex, ...Object.values(fixtureRecord.paths).map((path) => pathToFileURL(path).href)]) {
    assert.equal(served.split(value).length, 2, value);
  }
  const startWork = join(work, 'world', 'start');
  mkdirSync(startWork, { mode: PRIVATE_DIRECTORY_MODE });
  const loader = cliFixtureLoader({ app, work: startWork, allowedPorts: [Number(new URL(node.rpcUrl).port)], nodeCa: node.caFile, fixtureRecord });
  const launch = async () => {
    await rewriteBeforeStart({ dataDirectory, loader });
    return launchUnitStart({ app, work: startWork, dataDirectory, loader });
  };
  const before = modesUnder(dataDirectory);

  // A: the first holder serves; the node's write count is W0.
  const holder = await launch();
  defer(() => holder.stop());
  assert.ok(holder.url !== null, holder.output().stderr);
  const writesAtStart = node.chainWrites();
  const { body: discovered } = await listenerGet(holder.url, DACS_SELLER_DISCOVERY_PATH);

  // B, while A lives: refused on the state lock.
  await rewriteBeforeStart({ dataDirectory, loader });
  const second = await startFromUnit({ unitText: installedUnitText(app), app, work: startWork, dataDirectory, loader });
  defer(async () => { second.signal('SIGTERM'); await second.exited; });
  assert.equal((await second.exited).code, 1);
  assert.ok(refusalCodes(second).includes('seller_state_locked'), `${second.stdout}\n${second.stderr}`);

  // A is killed; C takes the directory over and serves discovery for the same seller, with no chain write.
  holder.signal('SIGKILL');
  assert.deepEqual(await holder.exit, { status: null, signal: 'SIGKILL' });
  assert.ok(existsSync(join(dataDirectory, LOCK_FILE)), 'the killed holder left its lock');
  const takeover = await launch();
  defer(() => takeover.stop());
  assert.ok(takeover.url !== null, takeover.output().stderr);
  const { status, body } = await listenerGet(takeover.url, DACS_SELLER_DISCOVERY_PATH);
  assert.deepEqual([status, body.payload.seller, body.payload.seller], [200, discovered.payload.seller, world.listing.seller.identity.presentedBy]);
  assert.equal(node.chainWrites(), writesAtStart);

  // Every file A or C made is private, and the data directory is still 0700.
  const after = modesUnder(dataDirectory), made = [...after.keys()].filter((path) => !before.has(path));
  assert.ok(made.includes(LOCK_FILE), made.join());
  for (const path of made) assert.equal(after.get(path) & GROUP_OTHER_BITS, 0, path);
  assert.equal(lstatSync(dataDirectory).mode & 0o777, PRIVATE_DIRECTORY_MODE);

  assert.deepEqual(await takeover.stop(), { status: 0, signal: null });
  // Each of the three start children was served the qualification module pinned to the fixture record, once.
  for (const pid of [holder.pid, second.pid, takeover.pid]) assert.deepEqual(substitutionsOf(loader, pid).filter((url) => url === qualificationUrl), [qualificationUrl], `child ${pid}`);
});

// The buyer's key: the seed byte of the test wallet the buyer child derives it from.
const BUYER_SEED_BYTE = 12;
const BUYER_SEED = Buffer.alloc(32, BUYER_SEED_BYTE).toString('hex');
const PURCHASE_JOB_ID = '01J8N4YV7YVYQ4DB7M8T000001';
const DELIVERED = ['delivered', 'delivery-ready'];
// The writes the seller's policy holds for the operator in one purchase, sorted: its Vet record of each party, then its commitment.
const HELD_WRITES = ['CompositeVerificationRecord', 'CompositeVerificationRecord', 'FinalityCommitmentRecord'];

// The artifact kind of the storage CREATE a write record's transaction text carries.
const writtenKind = (write) => JSON.parse(write.signedTransaction).content.data[1].metadata.artifactKind;

test('the installed seller started from the unit\'s start line completes one paid purchase for a buyer that verified its served discovery, and refuses a tampered discovery signature and the three signing mutants', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), defer = closeInReverse(t);
  const { node, world, listenerPort, fixtureRecord } = await prepareStartWorld({ app, directory: join(work, 'world'), defer, publicOrigin: PUBLIC_ORIGIN });
  const { dataDirectory, listing } = world, sellerClaim = listing.seller.identity.presentedBy, buyer = testWallet(BUYER_SEED_BYTE), nodePort = Number(new URL(node.rpcUrl).port);
  const entries = preparePaidPurchase({ node, sellerClaim, buyerClaim: buyer.claim });
  assert.deepEqual([entries.buyer.claim, entries.seller.claim, entries.buyer.revoked], [buyer.claim, sellerClaim, false]);

  // The seller starts from the packed unit's start line.
  const startWork = join(work, 'world', 'start');
  mkdirSync(startWork, { mode: PRIVATE_DIRECTORY_MODE });
  const loader = cliFixtureLoader({ app, work: startWork, allowedPorts: [nodePort], nodeCa: node.caFile, fixtureRecord });
  await rewriteBeforeStart({ dataDirectory, loader });
  const seller = await launchUnitStart({ app, work: startWork, dataDirectory, loader });
  defer(() => seller.stop());
  assert.ok(seller.url !== null, seller.output().stderr);
  const operator = { app, work: startWork, loader, dataDirectory };

  // The buyer, in its own child, reaches only the node and the seller's listener. It reads the held Listing back from the node,
  // refuses the served discovery document with its signature changed, and verifies the document as served.
  const buyerWork = join(work, 'buyer');
  mkdirSync(buyerWork, { mode: PRIVATE_DIRECTORY_MODE });
  const buyerChild = startInstalledBuyer({ work: buyerWork, loader: cliFixtureLoader({ app, work: buyerWork, allowedPorts: [nodePort, listenerPort], nodeCa: node.caFile }) });
  defer(() => buyerChild.close());
  const opened = await buyerChild.call('open', { rpcUrl: node.rpcUrl, listenerUrl: seller.url, publicOrigin: PUBLIC_ORIGIN, sellerClaim, listing, buyerSeed: BUYER_SEED,
    attestationKey: FIXTURE_ENROLLMENT_KEY });
  assert.deepEqual(opened, { claim: buyer.claim, address: buyer.address, discoveredSeller: sellerClaim, tamperedRefusal: 'discovery_signature_invalid',
    sellerEntries: [entries.seller], discoveryParticipants: [sellerClaim] });
  assert.equal(opened.sellerEntries[0].revoked, false);
  // Before the paid write, the node's signed answer for the buyer is its one current entry.
  assert.deepEqual(await buyerChild.call('entriesFor', { claim: buyer.claim }), [entries.buyer]);
  assert.equal(node.chainWrites(), 0);

  // The operator approves each write the seller holds for approval while the buyer purchases.
  const { result: paid, approved } = await approvingAsks(operator, async () => {
    // Challenge, context and proposal through the public routes; the node holds the buyer's signed Agreement CREATE after the
    // seller's two Vet records.
    const agreed = await buyerChild.call('agree', { jobId: PURCHASE_JOB_ID });
    assert.deepEqual([agreed.agreement.jobId, contentHash(agreed.agreement)], [PURCHASE_JOB_ID, agreed.agreementHash]);
    assert.deepEqual(node.holdAgreement({ agreement: agreed.agreement, signedTransaction: agreed.signedTransaction }),
      { txHash: agreed.signedTransaction.hash, blockNumber: node.writeRecords().length + 2 });

    // The commitment route writes the seller's commitment; the buyer reads that one write back from the node, so a purchase
    // whose route wrote nothing fails here.
    const committed = await buyerChild.call('commit', { jobId: PURCHASE_JOB_ID });
    assert.deepEqual([committed.status, committed.body.status, committed.body.address], [200, 'committed', finalityCommitmentAddress(PURCHASE_JOB_ID)], JSON.stringify(committed.body));
    const commitment = await readRoutedCommitment({ node, buyer: buyerChild, jobId: PURCHASE_JOB_ID });
    assert.deepEqual([commitment.record.jobId, commitment.record.agreementHash, commitment.record.signature.signer], [PURCHASE_JOB_ID, agreed.agreementHash, sellerClaim]);

    // The buyer's transfer is held in the block after the Listing, the Agreement and every seller write. Its payment request is
    // signed, and each signing mutant is refused.
    const transfer = await buyerChild.call('transfer', { jobId: PURCHASE_JOB_ID });
    assert.deepEqual(node.holdTransfer({ signedTransaction: transfer }), { txHash: transfer.hash, blockNumber: node.writeRecords().length + 3 });
    assert.deepEqual(await buyerChild.call('signingMutants', { jobId: PURCHASE_JOB_ID, commitment }), { signed: true,
      refusals: { noPurchaseRow: 'tp1_participant_profile_mismatch', noReceiptReader: 'commitment_reader_required', otherChainReader: 'commitment_reader_chain_mismatch' } });
    return buyerChild.call('pay', { jobId: PURCHASE_JOB_ID, commitment });
  });
  // The policy held the two Vet records and the commitment for this job; the operator's approvals all succeeded.
  assert.deepEqual(approved.map(({ artifactKind, jobId, status }) => [artifactKind, jobId, status]).sort(), HELD_WRITES.map((kind) => [kind, PURCHASE_JOB_ID, 0]));

  // The payment is evidenced by the seller's SettlementEvidence CREATE, sent once, and the report is delivered.
  assert.deepEqual([paid.status, paid.body.status], [200, 'payment-evidenced'], JSON.stringify(paid.body));
  assert.ok(DELIVERED.includes(paid.body.delivery?.status), JSON.stringify(paid.body.delivery));
  const evidenceWrites = node.writeRecords().filter((write) => write.logicalAddress === paid.body.evidenceAddress);
  assert.deepEqual(evidenceWrites.map(writtenKind), ['SettlementEvidence']);

  const ready = await listenerGet(seller.url, '/ready');
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.deepEqual(await buyerChild.close(), { code: 0, signal: null });
  assert.deepEqual(await seller.stop(), { status: 0, signal: null });
});

// A payment-evidence journal at `path` holding one kept CREATE for `logicalAddress`, as the seller's wallet session writes it:
// made by the journal itself, then given one live row.
function seededJournal(path, { logicalAddress, signedTransaction }) {
  const unused = () => { throw new Error('TEST the journal was asked to act'); };
  createPaymentEvidenceWalletJournal({ path, signCreate: unused, broadcast: unused, readAccountNonce: unused, readTransactionState: unused }).close();
  const db = new DatabaseSync(path);
  try {
    db.prepare('INSERT INTO evidence_creates (logical_address, receipt_content_hash, tx_hash, nonce, signed_transaction, signed_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(logicalAddress, 'a'.repeat(64), signedTransaction.hash, 2, JSON.stringify(signedTransaction), 1);
  } finally { db.close(); }
}

test('the seller-user journal read returns a kept payment-evidence CREATE\'s exact signed bytes and refuses a malformed request, a missing journal and an address with no kept CREATE, creating no journal', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t);
  const loader = cliFixtureLoader({ app, work, allowedPorts: [] });
  assert.equal(sellerChildMode(loader.env), 'same-user');
  const read = (input) => runSellerUserChild({ operation: 'readPaymentEvidenceProjection', input, env: loader.env, mode: 'same-user' });
  const dataDirectory = join(work, 'data');
  mkdirSync(dataDirectory, { mode: PRIVATE_DIRECTORY_MODE });
  const journal = join(dataDirectory, PAYMENT_EVIDENCE_JOURNAL), logicalAddress = 'TEST-evidence-address';

  // Refused before any journal is opened: a relative directory, an empty address and a directory with no journal.
  await assert.rejects(read({ dataDirectory: 'data', logicalAddress }), { code: 'input_invalid', field: 'dataDirectory' });
  await assert.rejects(read({ dataDirectory, logicalAddress: '' }), { code: 'input_invalid', field: 'logicalAddress' });
  await assert.rejects(read({ dataDirectory, logicalAddress }), { code: 'journal_missing', field: 'dataDirectory' });
  assert.equal(existsSync(journal), false, 'no refused read created the journal');

  const signedTransaction = { hash: 'b'.repeat(64), content: { type: 'storageProgram', nonce: 2, data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM' }] },
    signature: { type: 'ed25519', data: `0x${'c'.repeat(128)}` } };
  seededJournal(journal, { logicalAddress, signedTransaction });
  const before = readFileSync(journal);
  assert.deepEqual(await read({ dataDirectory, logicalAddress }), { signedTransaction: JSON.stringify(signedTransaction), txHash: signedTransaction.hash });
  await assert.rejects(read({ dataDirectory, logicalAddress: 'TEST-another-address' }), { code: 'projection_missing', field: 'logicalAddress' });
  assert.deepEqual(readFileSync(journal), before, 'the reads left the journal as it was');
});
