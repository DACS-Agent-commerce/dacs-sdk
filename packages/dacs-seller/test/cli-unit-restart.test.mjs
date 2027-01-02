// Restarts of the installed seller through the packed systemd unit's command line, run by hand as the unit runs it (no systemd),
// against the prepared consumer (npm run seller:prepare, DACS_SELLER_SMOKE_DIR) and the HTTPS fixture node: a second `start` on a
// running seller's data directory refuses on its lock, and a `start` after the holder was killed takes the directory over with no
// chain write and only private files. A seller started the same way completes one paid purchase for a buyer in its own child
// that verified the served discovery, with the operator approving held writes through the installed `approvals`; killed at that
// purchase's payment evidence broadcast and relaunched, it answers the payment from the evidence it kept once the dead holder's
// lease ends on its clock when the process exit proof is unavailable, without sending it again. Also the seller-user child's read of a kept
// payment-evidence CREATE from the seller's journal, which compares a retained effect's signed bytes across a relaunch without
// opening anything for writing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import DatabaseSync from 'better-sqlite3';
import { cliFixtureLoader } from './helpers/cli-fixture-loader.mjs';
import { substitutedQualificationSource } from './helpers/cli-fixture-loader-hook.mjs';
import { makeFixtureDeploymentRecord } from './helpers/fixture-deployment-record.mjs';
import { FIXTURE_ENROLLMENT_KEY, FIXTURE_START_CEILINGS, approvingAsks, closeInReverse, installedUnitText, launchUnitStart, preparePaidPurchase, prepareStartWorld,
  readRoutedCommitment, rewriteSellerStartConfig, runSellerUserChild, sellerChildMode, startFromUnit, startInstalledBuyer } from './helpers/installed-cli-world.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { staleSetupReason } from '../../../scripts/prepare-seller-consumer.mjs';
import { leaseFile } from '../src/dacs/process-lease.mjs';

const { contentHash, finalityCommitmentAddress, paymentEvidenceAddress } = await import('@kynesyslabs/dacs');
const { verifyDeploymentRecord } = await import('../src/devnet-demo/deployment-record-verifier.mjs');
const { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_LIMITS } = await import('@kynesyslabs/dacs/wire');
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
// The age bound the seller applies to its packaged deployment evidence.
const DEPLOYMENT_MAX_AGE_MS = 2_592_000_000;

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

// The seller clock that reads a start's deployment evidence reports whole seconds. A fixture record made inside a second
// must not be stamped later than that clock in the same second, or the start refuses it as from the future.
test('a fixture deployment record made within a second is current on the whole-second seller clock', (t) => {
  const base = 1_700_000_000_000;
  const record = makeFixtureDeploymentRecord({ rpcUrl: 'https://node.example.invalid/', now: base + 500, directory: privateDirectory(t) });
  const evidence = verifyDeploymentRecord(record.recordBytes, { digest: record.digest, publicKey: record.publicKeyHex,
    clock: { now: () => base }, maxAgeMs: DEPLOYMENT_MAX_AGE_MS, testnetOnly: true });
  assert.equal(evidence.observedAt, base, 'the observation is stamped on its whole second');
});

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

// The fixture record's three private files hold its exact bytes, the record names the fixture node's endpoint, and the start
// children's qualification module takes its two pins and three file URLs, each in exactly one place. Returns that module's URL.
function checkFixtureRecord({ app, fixtureRecord, node }) {
  assert.deepEqual([readFileSync(fixtureRecord.paths.record), readFileSync(fixtureRecord.paths.digest, 'utf8'), readFileSync(fixtureRecord.paths.key, 'utf8')],
    [Buffer.from(fixtureRecord.recordBytes), fixtureRecord.digest, JSON.stringify(fixtureRecord.publicKeyHex)]);
  assert.equal(JSON.parse(Buffer.from(fixtureRecord.recordBytes).toString('utf8')).payload.endpoint, node.rpcUrl);
  for (const path of Object.values(fixtureRecord.paths)) assert.equal(lstatSync(path).mode & 0o777, 0o600, path);
  const qualificationPath = realpathSync(join(app, ...QUALIFICATION_MODULE)), qualificationUrl = pathToFileURL(qualificationPath).href;
  const served = substitutedQualificationSource(readFileSync(qualificationPath, 'utf8'), fixtureRecord);
  for (const value of [fixtureRecord.digest, fixtureRecord.publicKeyHex, ...Object.values(fixtureRecord.paths).map((path) => pathToFileURL(path).href)]) {
    assert.equal(served.split(value).length, 2, value);
  }
  return qualificationUrl;
}

// Each start child `pid` was served the qualification module pinned to the fixture record once, never twice.
const assertQualifiedOnce = (loader, qualificationUrl, pids) => {
  for (const pid of pids) assert.deepEqual(substitutionsOf(loader, pid).filter((url) => url === qualificationUrl), [qualificationUrl], `child ${pid}`);
};

test('the shipped unit\'s start line takes over a killed holder\'s directory with no chain write and only private files', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), defer = closeInReverse(t);
  const { node, world, fixtureRecord } = await prepareStartWorld({ app, directory: join(work, 'world'), defer, publicOrigin: PUBLIC_ORIGIN });
  const { dataDirectory } = world;

  const qualificationUrl = checkFixtureRecord({ app, fixtureRecord, node });
  const startWork = join(work, 'world', 'start');
  mkdirSync(startWork, { mode: PRIVATE_DIRECTORY_MODE });
  const loader = cliFixtureLoader({ app, work: startWork, allowedPorts: [Number(new URL(node.rpcUrl).port)], nodeCa: node.caFile, fixtureRecord, windowDeployment: true });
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
  assertQualifiedOnce(loader, qualificationUrl, [holder.pid, second.pid, takeover.pid]);
});

// The buyer's key: the seed byte of the test wallet the buyer child derives it from.
const BUYER_SEED_BYTE = 12;
const BUYER_SEED = Buffer.alloc(32, BUYER_SEED_BYTE).toString('hex');
const PURCHASE_JOB_ID = '01J8N4YV7YVYQ4DB7M8T000001';
const DELIVERED = ['delivered', 'delivery-ready'];
// The writes the seller's policy holds for the operator in one purchase, sorted: its Vet record of each party, then its commitment.
const HELD_WRITES = ['CompositeVerificationRecord', 'CompositeVerificationRecord', 'FinalityCommitmentRecord'];
// The name, in the start directory, of the loader seller clock file every seller child of a purchase world runs on.
const SELLER_CLOCK_FILE = 'seller-clock';

// The artifact kind of the storage CREATE a write record's transaction text carries.
const writtenKind = (write) => JSON.parse(write.signedTransaction).content.data[1].metadata.artifactKind;

/**
 * A seller started from the packed unit's start line on a fresh fixture world with both parties' enrollments seeded, and the buyer
 * in its own child, reaching only the node and the seller's listener: it read the held Listing back from the node, refused the
 * served discovery document with its signature changed, and verified the document as served. Every seller child runs on the loader
 * seller clock (SELLER_CLOCK_FILE in the start directory), floored to whole seconds to match the fixture node's block times, so a
 * test can move it forward. Resolves `{ node, dataDirectory, sellerClaim, loader, launch, seller, buyerChild, operator, modesBefore,
 * qualificationUrl }`: `launch()` readies seller.json and starts the unit's line again, `modesBefore` is the data directory's
 * files before the first start, and `qualificationUrl` is the qualification module every start child is served pinned to the
 * fixture record (checked here: the record's files, endpoint and substitutions).
 */
async function startPurchaseWorld(t) {
  const app = preparedConsumer(), work = privateDirectory(t), defer = closeInReverse(t);
  const { node, world, listenerPort, fixtureRecord } = await prepareStartWorld({ app, directory: join(work, 'world'), defer, publicOrigin: PUBLIC_ORIGIN });
  // Evidence readback checks the node's complete block, including its identity columns.
  node.serveCompleteHeaders();
  const qualificationUrl = checkFixtureRecord({ app, fixtureRecord, node });
  const { dataDirectory, listing } = world, sellerClaim = listing.seller.identity.presentedBy, buyer = testWallet(BUYER_SEED_BYTE), nodePort = Number(new URL(node.rpcUrl).port);
  const entries = preparePaidPurchase({ node, sellerClaim, buyerClaim: buyer.claim });
  assert.deepEqual([entries.buyer.claim, entries.seller.claim, entries.buyer.revoked], [buyer.claim, sellerClaim, false]);

  // The seller starts from the packed unit's start line.
  const startWork = join(work, 'world', 'start');
  mkdirSync(startWork, { mode: PRIVATE_DIRECTORY_MODE });
  const loader = cliFixtureLoader({ app, work: startWork, allowedPorts: [nodePort], nodeCa: node.caFile, fixtureRecord, windowDeployment: true, sellerClockFile: join(startWork, SELLER_CLOCK_FILE),
    wholeSecondClock: true });
  const launch = async () => {
    await rewriteBeforeStart({ dataDirectory, loader });
    const started = await launchUnitStart({ app, work: startWork, dataDirectory, loader });
    defer(() => started.stop());
    assert.ok(started.url !== null, started.output().stderr);
    return started;
  };
  const modesBefore = modesUnder(dataDirectory), seller = await launch();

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
  return { node, dataDirectory, sellerClaim, loader, launch, seller, buyerChild, operator: { app, work: startWork, loader, dataDirectory }, modesBefore, qualificationUrl };
}

/**
 * The purchase of PURCHASE_JOB_ID in startPurchaseWorld's world up to its payment, while the operator approves each write the
 * seller holds for approval: the Agreement and the commitment through the public routes, the buyer's transfer held, its payment
 * request signed and each signing mutant refused. Then `payStep({ agreed, commitment })` runs, still under the operator's
 * approvals. Checks the operator approved exactly the two Vet records and the commitment, and resolves `payStep`'s result.
 */
async function purchase({ node, buyerChild, operator, sellerClaim }, payStep) {
  const { result, approved } = await approvingAsks(operator, async () => {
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
    return payStep({ agreed, commitment });
  });
  // The policy held the two Vet records and the commitment for this job; the operator's approvals all succeeded.
  assert.deepEqual(approved.map(({ artifactKind, jobId, status }) => [artifactKind, jobId, status]).sort(), HELD_WRITES.map((kind) => [kind, PURCHASE_JOB_ID, 0]));
  return result;
}

test('the installed seller started from the unit\'s start line completes one paid purchase for a buyer that verified its served discovery, and refuses a tampered discovery signature and the three signing mutants', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const world = await startPurchaseWorld(t), { node, seller, buyerChild, loader, qualificationUrl } = world;
  // The seller runs on the loader seller clock, still at offset 0.
  assert.equal(readFileSync(join(world.operator.work, SELLER_CLOCK_FILE), 'utf8'), '0');
  const paid = await purchase(world, ({ commitment }) => buyerChild.call('pay', { jobId: PURCHASE_JOB_ID, commitment }));

  // The payment is evidenced by the seller's SettlementEvidence CREATE, sent once, and the report is delivered.
  assert.deepEqual([paid.status, paid.body.status], [200, 'payment-evidenced'], JSON.stringify(paid.body));
  assert.ok(DELIVERED.includes(paid.body.delivery?.status), JSON.stringify(paid.body.delivery));
  const evidenceWrites = node.writeRecords().filter((write) => write.logicalAddress === paid.body.evidenceAddress);
  assert.deepEqual(evidenceWrites.map(writtenKind), ['SettlementEvidence']);

  const ready = await listenerGet(seller.url, '/ready');
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.deepEqual(await buyerChild.close(), { code: 0, signal: null });
  assert.deepEqual(await seller.stop(), { status: 0, signal: null });
  assertQualifiedOnce(loader, qualificationUrl, [seller.pid]);
});

// The seller's wire journal lease (host.mjs) when the successor cannot prove the previous payment holder exited.
const WIRE_LEASE_MS = 300_000;
const PAST_LEASE_MS = WIRE_LEASE_MS + 1;
// A payment answer the seller could only read back, with its evidence held: not a recovered payment.
const HELD_READBACK_ONLY = 'held-readback-only';

// The unit's start line relaunched after the seller was killed at its payment evidence broadcast refuses the replayed and a new
// payment request without proof of exit during the dead holder's lease, then answers from the kept CREATE with no second broadcast.
test('shipped_unit_execstart_relaunch_preserves_recovery_state', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const world = await startPurchaseWorld(t);
  const { node, dataDirectory, sellerClaim, loader, launch, seller: holder, buyerChild, operator, modesBefore, qualificationUrl } = world;
  const clockOffset = () => readFileSync(join(operator.work, SELLER_CLOCK_FILE), 'utf8');
  assert.equal(clockOffset(), '0');
  const readKept = (logicalAddress) => runSellerUserChild({ operation: 'readPaymentEvidenceProjection', input: { dataDirectory, logicalAddress }, env: loader.env,
    mode: sellerChildMode(loader.env) });

  // A, the first holder, is killed once the node applied its first write after the payment request and before it answers. The
  // buyer gets no answer.
  let cutWrite = null;
  const { agreed, commitment, unanswered } = await purchase(world, async (paying) => {
    node.cutOnBroadcast(async () => {
      cutWrite = node.writeRecords().at(-1);
      holder.signal('SIGKILL');
      await holder.exit;
    });
    return { ...paying, unanswered: await buyerChild.call('pay', { jobId: PURCHASE_JOB_ID, commitment: paying.commitment }).then(() => null, (error) => error.code) };
  });
  assert.deepEqual(await holder.exit, { status: null, signal: 'SIGKILL' });
  assert.equal(unanswered, 'ECONNRESET');

  // That write, X, is the SettlementEvidence CREATE at the job's payment evidence address; the node holds it once.
  const [payout] = agreed.agreement.terms.payoutBindings;
  const evidenceAddress = paymentEvidenceAddress(PURCHASE_JOB_ID, payout.railId, payout.phaseIndex);
  assert.deepEqual([cutWrite.logicalAddress, writtenKind(cutWrite)], [evidenceAddress, 'SettlementEvidence']);
  const evidenceWrites = () => node.writeRecords().filter((write) => write.logicalAddress === evidenceAddress);
  assert.deepEqual(evidenceWrites(), [cutWrite]);

  // With no seller running, the seller's journal keeps X's exact signed bytes.
  const kept = { signedTransaction: cutWrite.signedTransaction, txHash: cutWrite.txHash };
  assert.deepEqual(await readKept(evidenceAddress), kept);

  // B needs A's process lease to take over the directory. Even with that proof the same nonce is a replay.
  const previous = JSON.parse(readFileSync(join(dataDirectory, LOCK_FILE), 'utf8'));
  assert.equal(previous.pid, holder.pid);
  const lease = leaseFile(dataDirectory, previous.process);
  const relaunched = await launch();
  const replayed = await buyerChild.call('replayPayment', { jobId: PURCHASE_JOB_ID });
  assert.deepEqual([replayed.status, replayed.body.error], [409, 'peer_request_replayed'], JSON.stringify(replayed.body));
  // A fresh nonce can recover early only with independent proof of A's exit at the time of the request.
  // Leave the wire journal intact and make just A's process lease unavailable for that check.
  const writes = node.writeRecords();
  renameSync(lease, lease + '.away');
  let pending;
  try { pending = await buyerChild.call('pay', { jobId: PURCHASE_JOB_ID, commitment }); }
  finally { renameSync(lease + '.away', lease); }
  assert.deepEqual([pending.status, pending.body.error], [503, 'seller_effect_pending'], JSON.stringify(pending.body));
  assert.deepEqual(node.writeRecords(), writes);
  assert.ok(pending.expiresAt <= Date.now() + DACS_SELLER_HTTP_LIMITS.maxMessageLifetimeMs, String(pending.expiresAt));
  assert.deepEqual(evidenceWrites(), [cutWrite]);

  // Past the lease on B's clock, the buyer, on the same time, verifies B's discovery again and pays with a new request. B answers
  // it from X: the payment is evidenced at X's address by X's signed projection and the report delivered, X is not sent again,
  // and nothing more is held for the operator.
  assert.equal(loader.advanceSellerClockBy(PAST_LEASE_MS), PAST_LEASE_MS);
  assert.equal(clockOffset(), String(PAST_LEASE_MS));
  assert.deepEqual(await buyerChild.call('advanceClock', { ms: PAST_LEASE_MS }), { offsetMs: PAST_LEASE_MS, discoveredSeller: sellerClaim });
  const paidAfter = Date.now();
  const { result: paid, approved } = await approvingAsks(operator, () => buyerChild.call('pay', { jobId: PURCHASE_JOB_ID, commitment }));
  assert.deepEqual(approved, []);
  assert.deepEqual([paid.status, paid.body.status, paid.body.evidenceAddress], [200, 'payment-evidenced', evidenceAddress], JSON.stringify(paid.body));
  assert.deepEqual(paid.body.signedProjection, JSON.parse(kept.signedTransaction));
  assert.ok(DELIVERED.includes(paid.body.delivery?.status), JSON.stringify(paid.body.delivery));
  assert.ok(![paid.body.evidencePublication, paid.body.delivery?.evidencePublication].includes(HELD_READBACK_ONLY), JSON.stringify(paid.body));
  // B signed its answer on its moved clock: unlike the answer before the advance, it expires more than a message lifetime after
  // the real time.
  assert.ok(paid.expiresAt > paidAfter + DACS_SELLER_HTTP_LIMITS.maxMessageLifetimeMs, String(paid.expiresAt));
  assert.deepEqual(evidenceWrites(), [cutWrite]);

  const ready = await listenerGet(relaunched.url, '/ready');
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.deepEqual(await buyerChild.close(), { code: 0, signal: null });
  assert.deepEqual(await relaunched.stop(), { status: 0, signal: null });
  // A and B were each served the qualification module pinned to the fixture record once.
  assertQualifiedOnce(loader, qualificationUrl, [holder.pid, relaunched.pid]);

  // After B exits, the journal still keeps X's exact bytes; every file A or B made is private, and the directory is still 0700.
  assert.deepEqual(await readKept(evidenceAddress), kept);
  const after = modesUnder(dataDirectory), made = [...after.keys()].filter((path) => !modesBefore.has(path));
  assert.ok(made.includes(PAYMENT_EVIDENCE_JOURNAL), made.join());
  for (const path of made) assert.equal(after.get(path) & GROUP_OTHER_BITS, 0, path);
  assert.equal(lstatSync(dataDirectory).mode & 0o777, PRIVATE_DIRECTORY_MODE);
});

// A child run under the loader's seller clock: it reads `Date.now()` thirty times a few milliseconds apart, then writes
// PROBE_LOWERED to the clock file and reads once more. Prints `{ reads, afterLowering }`, the last being the error's message if that
// read threw.
const CLOCK_PROBE = `import { writeFileSync } from 'node:fs';
const reads = [], pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);
for (let i = 0; i < 30; i += 1) { reads.push(Date.now()); pause(); }
writeFileSync(process.env.PROBE_CLOCK_FILE, process.env.PROBE_LOWERED);
let afterLowering;
try { afterLowering = Date.now(); } catch (error) { afterLowering = error.message; }
console.log(JSON.stringify({ reads, afterLowering }));
`;

test("the loader's seller clock is the real time plus the file's offset to the millisecond, refuses a missing, malformed or lowered offset, and moves forward while a child runs", { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), clockFile = join(work, SELLER_CLOCK_FILE), probeFile = join(work, 'probe.mjs');
  const loader = cliFixtureLoader({ app, work, allowedPorts: [], sellerClockFile: clockFile });
  writeFileSync(probeFile, CLOCK_PROBE);
  const probe = (lowered) => {
    const before = Date.now();
    const child = spawnSync(process.execPath, [probeFile], { env: { ...process.env, ...loader.env, PROBE_CLOCK_FILE: clockFile, PROBE_LOWERED: lowered }, encoding: 'utf8' });
    return { before, after: Date.now(), child, ...(child.status === 0 ? JSON.parse(child.stdout) : {}) };
  };
  const assertOn = ({ before, after, reads }, offset) => {
    assert.ok(reads.every((read) => read >= before + offset && read <= after + offset), `${reads[0]} is not within [${before}, ${after}] + ${offset}`);
    // A clock that rounded to whole seconds would end every read in 000.
    assert.ok(reads.some((read) => read % 1000 !== 0), reads.join());
  };

  // At offset 0 the child's clock is the real one, unrounded.
  const atZero = probe('0');
  assert.equal(atZero.child.status, 0, atZero.child.stderr);
  assertOn(atZero, 0);
  assert.equal(typeof atZero.afterLowering, 'number', 'writing the same offset again is no decrease');

  // After the clock is moved forward, every read is that many milliseconds ahead of the real time; lowering it is refused.
  assert.equal(loader.advanceSellerClockBy(PAST_LEASE_MS), PAST_LEASE_MS);
  const advanced = probe('1');
  assert.equal(advanced.child.status, 0, advanced.child.stderr);
  assertOn(advanced, PAST_LEASE_MS);
  assert.equal(advanced.afterLowering, 'TEST-seller-clock:decreasing');

  // A missing or malformed file stops a child before its entry loads.
  for (const [text, code] of [['not a number', 'malformed'], ['-1', 'malformed'], ['01', 'malformed'], ['', 'malformed']]) {
    writeFileSync(clockFile, text);
    const refused = probe('0');
    assert.notEqual(refused.child.status, 0, text);
    assert.match(refused.child.stderr, new RegExp(`TEST-seller-clock:${code}`), text);
  }
  rmSync(clockFile);
  const missing = probe('0');
  assert.notEqual(missing.child.status, 0);
  assert.match(missing.child.stderr, /TEST-seller-clock:missing/);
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
