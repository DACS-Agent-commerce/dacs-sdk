// Child process for host-lifecycle-ownership.test.mjs: runs one role of a seller host start over the data directory it is
// given and reports what happened as JSON lines on stdout. The parent kills it, or tells it to go on, at the moments it reports.
// Roles:
// - `factory-hold`: the capability factory reports `factory` and then never returns.
// - `journal-hold`: the factory opens and registers one payment-evidence journal, reports `journal`, waits for a line on stdin
//   and then throws; the start's outcome is reported as `ended`.
// - `hook-hold`: the factory leaves the session capabilities to afterFinalize, which registers one closer, reports `hook` and
//   then never returns.
// - `start`: one start with a counting factory; reports `refused` with the error code and the factory's call count.
// - `answer-then-pause`: starts the spied host, answers one proposal, reports `answered` with the proposal and the answer,
//   closes the host and reports `paused` immediately before the controller releases the state lock, where it blocks.
// - `close-unsettled`: the factory registers work that ignores cancellation (it ends, and writes `TEST-late-write` into the data
//   directory, only once the file named by the fourth argument exists); the host closes with a 200 ms deadline and the child reports
//   `closed` with the outcome and then stays alive until it is killed.
// - `abort-unsettled`: a start with a 200 ms abort deadline whose factory reports `factory`, aborts the start and ignores that until
//   the file named by the fourth argument exists; then it writes `TEST-late-write` into the data directory and registers a resource.
//   The child reports `unsettled` with the start's error and then stays alive until it is killed.
// The test starts this process with `--import` of count-database-opens.mjs; this is the same module instance.
import { databaseOpens } from './count-database-opens.mjs';
import { createInterface } from 'node:readline';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startSellerHost } from '../../src/host.mjs';
import { SELLER_STATE_LOCK_FILE } from '../../src/devnet-demo/seller-state-lock.mjs';
import { paymentEvidenceFor } from './commitment-fixture.mjs';
import { contextHostFixture } from './host-context-client.mjs';
import { faults, importSpiedHost } from './host-start-spies.mjs';
import { NOW, buyer, seller } from './protocol-fixture.mjs';
import { wireBuyer } from './wire-buyer.mjs';
import { PATHS } from './wire-routes-world.mjs';

const [role, dataDirectory] = process.argv.slice(2);
// The writable databases this process opened in the shared data directory, counted at the database constructor. The state lock's own
// holder entries (`holders/`) are how the processes compete for the lock, not state of the host, so they are not counted.
const lockEntries = () => join(dataDirectory, 'holders');
const writableOpens = () => databaseOpens.filter((open) => !open.readonly && open.path.startsWith(`${dataDirectory}/`) && !open.path.startsWith(`${lockEntries()}/`)).length;
const report = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
// The fixtures register cleanups for a test's end; this process is killed or exits instead.
const childTest = Object.freeze({ after: () => {} });
const never = () => new Promise(() => {});
// The session capabilities the `hook-hold` factory leaves to its afterFinalize hook.
const SESSION_MEMBERS = Object.freeze(['agreementAnchor', 'demDeliveryContext', 'railAuthority', 'sessionAdmission', 'readCommitmentReceipt']);
const nextLine = () => new Promise((resolve) => createInterface({ input: process.stdin }).once('line', resolve));
// The fixture's start, with the factory's own work run first.
const withFactory = (startHost, before) => (options) => startHost({ ...options, buildCapabilities: async (lease) => { await before(lease); return options.buildCapabilities(lease); } });

if (role === 'factory-hold') {
  const f = await contextHostFixture(childTest, { startHost: withFactory(startSellerHost, async () => { report({ event: 'factory' }); await never(); }) });
  await f.start({ dataDirectory });
} else if (role === 'journal-hold') {
  const failure = new Error('TEST the factory failed after opening its journal');
  const f = await contextHostFixture(childTest, { startHost: (options) => startSellerHost({ dataDirectory: options.dataDirectory, buildCapabilities: async (lease) => {
    paymentEvidenceFor(lease);
    report({ event: 'journal', opens: writableOpens() });
    await nextLine();
    throw failure;
  } }) });
  const outcome = await f.start({ dataDirectory }).then(() => 'started', (error) => error.message);
  report({ event: 'ended', outcome, lockPresent: existsSync(join(dataDirectory, SELLER_STATE_LOCK_FILE)), opens: writableOpens() });
  process.exit(0);
} else if (role === 'hook-hold') {
  const f = await contextHostFixture(childTest, { startHost: (options) => startSellerHost({ ...options, buildCapabilities: async (lease) => {
    const members = await options.buildCapabilities(lease);
    const factory = Object.fromEntries(Object.entries(members).filter(([name]) => !SESSION_MEMBERS.includes(name)));
    return { ...factory, afterFinalize: async (input) => { input.lease.register(() => {}); report({ event: 'hook' }); await never(); } };
  } }) });
  await f.start({ dataDirectory });
} else if (role === 'start') {
  let factory = 0;
  const f = await contextHostFixture(childTest, { startHost: withFactory(startSellerHost, () => { factory++; }) });
  const code = await f.start({ dataDirectory }).then(async (host) => { await host.close(); return null; }, (error) => error.code);
  report({ event: 'refused', code, factory, opens: writableOpens() });
} else if (role === 'close-unsettled') {
  const goFile = process.argv[4], lateWrite = join(dataDirectory, 'TEST-late-write');
  const ignoring = new Promise((resolve) => { const poll = setInterval(() => { if (existsSync(goFile)) { clearInterval(poll); writeFileSync(lateWrite, ''); resolve(); } }, 20); });
  const f = await contextHostFixture(childTest, { startHost: withFactory(startSellerHost, (lease) => { lease.register(() => {}, ignoring); }) });
  const host = await f.start({ dataDirectory });
  const outcome = await host.close({ deadlineMs: 200 });
  report({ event: 'closed', settled: outcome.settled, name: outcome.cause?.name, pending: outcome.cause?.pending, lockPresent: existsSync(join(dataDirectory, SELLER_STATE_LOCK_FILE)) });
  await never();
} else if (role === 'abort-unsettled') {
  const goFile = process.argv[4], controller = new AbortController();
  const ignoring = () => new Promise((resolve) => { const poll = setInterval(() => { if (existsSync(goFile)) { clearInterval(poll); resolve(); } }, 20); });
  const startAborting = (options) => startSellerHost({ ...options, signal: controller.signal, abortDeadlineMs: 200 });
  const f = await contextHostFixture(childTest, { startHost: withFactory(startAborting, async (lease) => {
    report({ event: 'factory' });
    controller.abort();
    await ignoring();
    writeFileSync(join(dataDirectory, 'TEST-late-write'), '');
    lease.register(() => {});
  }) });
  const error = await f.start({ dataDirectory }).then(() => null, (failure) => failure);
  report({ event: 'unsettled', code: error?.code, causeCode: error?.cause?.code, pending: error?.pending, lockPresent: existsSync(join(dataDirectory, SELLER_STATE_LOCK_FILE)) });
  await never();
} else if (role === 'answer-then-pause') {
  const spied = await importSpiedHost();
  const f = await contextHostFixture(childTest, { startHost: spied.startSellerHost });
  const host = await f.start({ dataDirectory, demDeliveryContext: f.config.demDeliveryContext }), client = await f.buyerFor(host), jobId = process.argv[4];
  const wire = await wireBuyer({ buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: seller.claim, sign: seller.signBytes }, listingPin: host.listingPin, clock: () => NOW });
  const body = await f.proposal(host, jobId);
  const answer = await client.post(PATHS.proposals, await wire.signRequest(PATHS.proposals, body, { jobId, agreementHash: body.transportIdentity.agreementHash }));
  // The fixture's anchor, session admission and buyer contexts stand in for the chain and the operator's records, which
  // outlive this process: they go to the parent.
  report({ event: 'answered', body, status: answer.status, text: answer.text, retained: { anchorRows: [...f.local.rows], admission: f.admission.retain(), contexts: [...f.contexts] } });
  faults.beforeLockRelease = () => {
    report({ event: 'paused', lockPresent: existsSync(join(dataDirectory, SELLER_STATE_LOCK_FILE)) });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  await host.close();
}
