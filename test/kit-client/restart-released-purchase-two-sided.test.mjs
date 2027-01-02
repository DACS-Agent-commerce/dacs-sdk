// Two-sided build checks for purchases saved by the released client and by the two-sided client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { brotliDecompressSync } from 'node:zlib';
import { useTP2 } from '../../packages/dacs-client/test/helpers/next-profile.mjs';

useTP2();

const { canonicalize, contentHash, generateCanonicalJobId, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS, wireOperationBinding, wireOperationId } = await import('@kynesyslabs/dacs/wire');
const { checkBuyerFiles } = await import('../../packages/dacs-client/src/dacs/buyer-start.mjs');
const { releasedUnmarked } = await import('../../packages/dacs-client/src/dacs/unpaid-closing.mjs');
const { saveBuyer } = await import('../../packages/dacs-client/test/helpers/purchase-start-buyer.mjs');
const { finish } = await import('../../packages/dacs-client/test/helpers/purchase-start-delivery.mjs');
const { digest, directory, edit, openBuyerRefusal, paths: startPaths, refusal, transport: sellerTransport } = await import('../../packages/dacs-client/test/helpers/purchase-start-files.mjs');
const { checkSellerStart } = await import('../../packages/dacs-seller/src/dacs/seller-start.mjs');
const { createSellerDurableState } = await import('../../packages/dacs-seller/src/dacs/seller-durable-state.mjs');
const { createPurchaseCapacity } = await import('../../packages/dacs-seller/src/dacs/seller-purchase-capacity.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../../packages/dacs-seller/src/dacs/seller-transport-auth.mjs');
const { buyer: fixtureBuyer, seller: fixtureSeller } = await import('../../packages/dacs-seller/test/helpers/protocol-fixture.mjs');
const { buyerAdmission } = await import('../../packages/dacs-seller/test/helpers/two-sided-order.mjs');
const { FIXTURE_PROFILE } = await import('../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { FIXTURE, writeFiles, writeRows } = await import('./released-purchase.mjs');

function setSavedRevision(file, revision) {
  edit(file, (db) => {
    const row = db.prepare("SELECT id, terms FROM operations WHERE kind = 'purchase'").get();
    const terms = JSON.parse(row.terms);
    if (revision === null) delete terms.protocol.wireProfile.revision;
    else terms.protocol.wireProfile.revision = revision;
    db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), row.id);
  });
}

const releasedData = () => JSON.parse(brotliDecompressSync(readFileSync(FIXTURE)));
const journalEntries = (journal) => journal.prepare('SELECT key, value FROM records').all().map((row) => [row.key, JSON.parse(row.value)]);
const checkBuyerDir = (dir) => {
  const [file, wallet] = startPaths(dir);
  return checkBuyerFiles(file, wallet, DatabaseSync, journalEntries, undefined, () => Date.now());
};
const releasedRefusal = (database) => {
  const op = database.rows.operations[0];
  return openBuyerRefusal(op[0], op[6]);
};

test('TP-1 paid: buyer refuses start with previous_purchase_open, the seller starts, and every byte is unchanged', (t) => {
  const data = releasedData(), dir = directory(t), [file, wallet] = startPaths(dir), sellerDir = join(dir, 'seller');
  writeRows(file, data.states.paid.database);
  writeRows(wallet, data.states.paid.journal);
  writeFiles(sellerDir, data.seller.files);
  const before = digest(dir);
  assert.throws(() => checkBuyerDir(dir), releasedRefusal(data.states.paid.database));
  // The seller keeps an ordinary order ordinary in either build, so it starts and holds nothing.
  assert.deepEqual([...checkSellerStart(sellerDir)], []);
  assert.deepEqual(digest(dir), before);
});

test('TP-1 handed out: buyer refuses start with previous_purchase_open and leaves every byte unchanged', (t) => {
  const data = releasedData(), dir = directory(t), [file, wallet] = startPaths(dir);
  writeRows(file, data.states['handed out'].database);
  writeRows(wallet, data.states['handed out'].journal);
  const before = digest(dir);
  assert.throws(() => checkBuyerDir(dir), releasedRefusal(data.states['handed out'].database));
  assert.deepEqual(digest(dir), before);
});

test('TP-1 unreadable alpha.2 awaiting approval: proven unpaid by releasedUnmarked so buyer starts with every byte unchanged', (t) => {
  const data = releasedData(), dir = directory(t), [file, wallet] = startPaths(dir);
  writeRows(file, data.states['awaiting approval'].database);
  writeRows(wallet, data.states['awaiting approval'].journal);
  const op = data.states['awaiting approval'].database.rows.operations[0];
  const terms = JSON.parse(op[7]), state = JSON.parse(op[9]);
  assert.equal(releasedUnmarked(terms, state.protocol), true);
  const before = digest(dir);
  checkBuyerDir(dir);
  assert.deepEqual(digest(dir), before);
});

test('TP-1 proven unpaid starts and stays readable; missing version is refused byte for byte', async (t) => {
  const dir = directory(t), [file] = startPaths(dir), sellerDir = join(dir, 'seller');
  await saveBuyer(dir, ['unpaid']);
  setSavedRevision(file, 'TP-1');
  const job = generateCanonicalJobId(), tp1Profile = { ...FIXTURE_PROFILE, revision: 'TP-1' };
  const listingPin = { listingId: 'TEST-listing', version: 1, contentHash: contentHash({ test: 'listing' }) };
  const agreementHash = contentHash({ job, test: 'agreement' });
  const durable = await createSellerDurableState({ dir: join(sellerDir, 'seller'),
    integritySigner: { claim: fixtureSeller.claim, sign: fixtureSeller.signBytes },
    listingPin });
  durable.close();
  mkdirSync(join(sellerDir, 'transport'), { recursive: true, mode: 0o700 });
  const proposalsPath = DACS_SELLER_HTTP_PATHS.proposals;
  const binding = wireOperationBinding({ profile: tp1Profile, buyer: fixtureBuyer.claim, agreementHash });
  let time = 1_000_000, sessionState = null;
  const store = createSellerTransportStore({
    path: sellerTransport(sellerDir),
    now: () => time,
    contextSessionState: () => sessionState,
    wireOperationView: ({ path }) => path === proposalsPath ? { state: 'completed', closed: false, binding } : { state: 'none' },
    buyerAdmission,
    retainsUnfinishedWork: () => false,
    keepsPurchase: () => true,
    retainsCommitmentWork: () => false,
    holdsPayment: () => false,
    retainsOrder: () => true,
  });
  store.bind({ seller: fixtureSeller.claim, listingPin }, tp1Profile);
  const { db: transportDb, sessionState: readSessionState, transaction, closeUnpaidOrder, retireSlots } = sellerStoreInternals(store);
  const capacity = createPurchaseCapacity({ store, sessionState: readSessionState, now: () => time });
  const payload = {
    version: '1', kind: 'request', method: 'POST', path: proposalsPath,
    bodyHash: sha256Hex('TEST-proposal-' + job), jobId: job, buyer: fixtureBuyer.claim, seller: fixtureSeller.claim,
    listingPin, agreementHash, nonce: Buffer.alloc(16, 1).toString('base64url'), expiresAt: time + 60_000, profile: tp1Profile,
  };
  await store.reservationAccounting.reserveAccounted({
    checked: { reserve: async () => ({ state: 'completed', binding }) },
    payload, route: proposalsPath, operationId: wireOperationId(payload), keepProfile: tp1Profile,
  });
  transaction(() => {
    transportDb.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, ?, 'settled', 4, ?)").run(
      job, fixtureBuyer.claim, time,
      canonicalize({ jobId: job, seller: fixtureSeller.claim, buyer: fixtureBuyer.claim, listingPin,
        vetOperationId: sha256Hex('vet ' + job), cleanup: { releasePending: false, holdCall: 'none', cause: null } }),
    );
    capacity.allocateWithin({ jobId: job, buyer: fixtureBuyer.claim, seller: fixtureSeller.claim, listingPin });
  });
  sessionState = 'aborted-by-self';
  time += 2 * 60 * 60 * 1000;
  closeUnpaidOrder((id) => id === job ? { jobId: job, seller: fixtureSeller.claim, proof: sha256Hex('unpaid proof'), proven: () => true } : undefined);
  retireSlots(time, job, { capacity: true, jobs: [] });
  assert.equal(store.jobSlotReleased(job), true);
  store.close();
  const before = digest(dir);
  checkBuyerDir(dir);
  checkSellerStart(sellerDir);
  assert.deepEqual(digest(dir), before);
  let buyerId;
  edit(file, (db) => {
    const row = db.prepare("SELECT id, terms FROM operations WHERE kind = 'purchase'").get();
    buyerId = row.id;
    assert.equal(JSON.parse(row.terms).protocol.wireProfile.revision, 'TP-1');
  });
  edit(sellerTransport(sellerDir), (db) => {
    const row = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(job);
    assert.equal(JSON.parse(row.profile).revision, 'TP-1');
    const retired = db.prepare('SELECT job_retired, context_retired FROM kit_slot_retirements WHERE job = ?').get(job);
    assert.deepEqual({ ...retired }, { job_retired: 1, context_retired: 1 });
  });
  setSavedRevision(file, null);
  edit(sellerTransport(sellerDir), (db) => {
    const missing = structuredClone(tp1Profile);
    delete missing.revision;
    db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run(canonicalize(missing), job);
  });
  const missingBefore = digest(dir);
  assert.throws(() => checkBuyerDir(dir), openBuyerRefusal(buyerId, fixtureSeller.claim));
  assert.throws(() => checkSellerStart(sellerDir), { code: 'previous_purchase_open', message: `${refusal.message} Purchase: ${job.slice(0, 10)}...` });
  assert.deepEqual(digest(dir), missingBefore);
});

test('TP-1 finished starts and stays readable', async (t) => {
  const dir = directory(t), [file] = startPaths(dir), sellerDir = join(dir, 'seller');
  await saveBuyer(dir, ['finished']);
  setSavedRevision(file, 'TP-1');
  const job = generateCanonicalJobId();
  mkdirSync(join(sellerDir, 'transport'), { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: sellerTransport(sellerDir) });
  store.close();
  const durable = await createSellerDurableState({ dir: join(sellerDir, 'seller'),
    integritySigner: { claim: fixtureSeller.claim, sign: fixtureSeller.signBytes },
    listingPin: { contentHash: contentHash({ test: 'listing' }) } });
  try {
    const bytes = Buffer.from('TEST-proposal-' + job), key = 'signature:' + sha256Hex(bytes);
    await durable.withJob(job, () => {
      durable.signOnce(key, bytes, fixtureSeller.signBytes);
      finish(sellerDir, durable, job, key, 'delivered');
    });
  } finally { durable.close(); }
  edit(sellerTransport(sellerDir), (db) => {
    db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(job, canonicalize({ ...FIXTURE_PROFILE, revision: 'TP-1' }), Date.now());
  });
  const before = digest(dir);
  checkBuyerDir(dir);
  checkSellerStart(sellerDir);
  assert.deepEqual(digest(dir), before);
  edit(file, (db) => {
    const row = db.prepare("SELECT status, terms FROM operations WHERE kind = 'purchase'").get();
    assert.equal(row.status, 'settled_verified');
    assert.equal(JSON.parse(row.terms).protocol.wireProfile.revision, 'TP-1');
  });
  edit(sellerTransport(sellerDir), (db) => {
    const row = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(job);
    assert.equal(JSON.parse(row.profile).revision, 'TP-1');
  });
});

test('two-sided order: another network (case 18), missing begin request after payment (case 18) and before payment (case 20)', async (t) => {
  const dir = directory(t), passFile = join(dir, 'fixture');
  const { PASSPHRASE } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
  writeFileSync(passFile, PASSPHRASE, { mode: 0o600 });
  const baseUrl = new URL('./', import.meta.url).href;
  const repoUrl = new URL('../../', import.meta.url).href;
  const script = `
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const baseUrl = ${JSON.stringify(baseUrl)};
const repoUrl = ${JSON.stringify(repoUrl)};
await import(repoUrl + 'test/wire/privateProfile.mjs');
register(baseUrl + 'whole-purchase-mode.mjs', baseUrl);
register(baseUrl + 'seller-release-fixture.mjs', baseUrl, { data: { omit: 'complete', early: true, declareProfile: true } });
const { windowDeployment } = await import(repoUrl + 'packages/dacs-seller/test/helpers/asked-line-deployment.mjs');
const { installFactoryStandIns } = await import(repoUrl + 'packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs');
installFactoryStandIns();
register(baseUrl + 'testnet-buy-https-loader.mjs', baseUrl, { data: { url: repoUrl + 'packages/dacs-client/src/dacs/seller-https-connector.mjs' } });
// The real connector runs the program's last check (beforeTransmit) before the first byte, and a refusal there sends nothing.
const checkBeforeSend = async function load(url, context, next) {
  const loaded = await next(url, context);
  if (!url.endsWith('/packages/dacs-client/src/dacs/seller-https-connector.mjs')) return loaded;
  const source = String(loaded.source), send = 'const answer = await fetchImpl(';
  if (source.split(send).length !== 2) throw new Error('expected one send in the stand-in connector');
  const check = "try { options.beforeTransmit?.(); } catch (error) { throw new SellerHttpsConnectorError('prepare', 'other', 'seller https call failed', error); } ";
  return { ...loaded, source: source.replace(send, check + send) };
};
register('data:text/javascript,' + encodeURIComponent('export ' + checkBeforeSend));
const { contentHash: hashJson } = await import('@kynesyslabs/dacs');
const { createPaidWorld } = await import(baseUrl + 'paid-world.mjs');
const { paidNetwork } = await import(baseUrl + 'whole-purchase-network.mjs');
const { acceptContext } = await import(baseUrl + 'whole-purchase-context.mjs');
const { sharePurchaseClock } = await import(baseUrl + 'whole-purchase-clock.mjs');
const { keepFixtureFd } = await import(baseUrl + 'whole-restart.mjs');
const { simulatedBuyerRelease, simulatedClockBounds } = await import(baseUrl + 'whole-purchase-release.mjs');
const { composeBuyer } = await import(repoUrl + 'scripts/qualification-client-driver.mjs');
const { TEST_ENROLLMENT_KEY } = await import(repoUrl + 'packages/dacs-seller/test/helpers/cli-start-world.mjs');
const { TP1_APPROVED_IDENTITY_RECORD, DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { requestPayment } = await import(repoUrl + 'packages/dacs-client/src/drive-completed-public-purchase.mjs');
const { COMMIT_WAIT_INTERVAL_MS, COMMIT_WAIT_MAX_ATTEMPTS } = await import(repoUrl + 'scripts/testnet-buy/steps.mjs');
const { createOwnListStore: buyerOwnList } = await import(repoUrl + 'packages/dacs-client/src/host/own-list-store.mjs');
const { createOwnListStore: sellerOwnList } = await import(repoUrl + 'packages/dacs-seller/src/dacs/own-list-store.mjs');
const { claimForAddress } = await import(repoUrl + 'packages/dacs-client/src/signatures.mjs');

const cleanups = [];
const fakeT = {
  after: (fn) => cleanups.push(fn),
  mock: { method: (obj, key, fn) => { const prev = obj[key]; obj[key] = fn; const restore = () => { obj[key] = prev; }; cleanups.push(restore); return { mock: { restore } }; } },
};
let opened;
try {
  keepFixtureFd(fakeT);
  const network = await paidNetwork(fakeT, { early: true, commitResults: true, deployment: windowDeployment(fakeT) });
  Object.assign(network.config, simulatedClockBounds);
  const world = await createPaidWorld(fakeT, { seams: {}, network });
  sharePurchaseClock(fakeT, world);
  const { stateDir, rpcUrl, keystorePath, buyerAddress, directoryOrigin, paymentInclusionMarginMs } = world.options;
  const { listingId, version, seller, contentHash, anchor } = world.verification;
  const sellerOrigin = world.config.publicOrigin, buyerPublicOrigin = 'https://buyer.test';
  const input = { sellerOrigin, buyerPublicOrigin, terms: { protocol: { partyCheck: 'two-sided' } },
    pinnedIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    listing: { listingId, version, seller, contentHash, endpoint: sellerOrigin, provenance: { anchor } } };
  mkdirSync(stateDir, { mode: 0o700 });
  const configPath = join(world.root, 'buyer.json');
  writeFileSync(configPath, JSON.stringify({ buyerKeystorePath: keystorePath, buyerAddress, buyerPassphraseFd: '3',
    durableStoreDir: stateDir, chainRpcOrigin: new URL(rpcUrl).origin, directoryOrigin, publicOrigin: buyerPublicOrigin,
    listingId, trustedNode: TEST_ENROLLMENT_KEY.trustedNode, buyerMandateCapOs: '100000000000', paymentInclusionMarginMs }), { mode: 0o600 });
  let losePayments = false, lostPayments = 0;
  const baseFetch = world.options.fetchImpl;
  const wrappedFetch = async (url, init) => {
    if (losePayments && init?.body) {
      const text = typeof init.body === 'string' ? init.body : Buffer.from(init.body).toString('utf8');
      if (text.includes(DACS_SELLER_HTTP_PATHS.payments)) {
        lostPayments++;
        throw new TypeError('TEST payment report lost');
      }
    }
    return baseFetch(url, init);
  };
  fakeT.mock.method(globalThis, 'fetch', wrappedFetch);
  // The buyer's seller connection sends through this one, not through the global fetch (testnet-buy-https-loader.mjs).
  fakeT.mock.method(globalThis, '__dacsTestnetBuyFetchImpl', wrappedFetch);
  const openBuyer = async () => composeBuyer({ configPath, input, twoSided: await simulatedBuyerRelease({ early: true }),
    stopped: world.options.latch.stopped, approval: async () => true });
  opened = await openBuyer();
  let buyer = opened.purchase, service = buyer.purchaseService;
  const { accountId } = buyer, address = buyerAddress;
  const sign = async (message) => {
    const reply = await buyer.wallet.request({ method: 'sign', params: [message] });
    if (!reply.success) throw Object.assign(new Error(), { code: reply.error?.code ?? 'wallet_sign_refused' });
    return reply.data.signature ?? reply.data;
  };
  const dbPath = join(stateDir, 'purchases.sqlite');
  let db = new DatabaseSync(dbPath);
  try { buyerOwnList({ db, accountId }).add(world.signer.claim, Date.now()); } finally { db.close(); }
  const sel = world.selection(buyer);
  const { operation: prepared } = await service.prepare({ accountId, listingId: sel.listingId, version: sel.version, seller: sel.seller, protocol: sel.protocol, idempotencyKey: sel.idempotencyKey, walletAddress: address });
  assert.equal(prepared.terms.protocol.partyCheck, 'two-sided');
  const operationId = prepared.id, token = buyer.handoffTokenFor(operationId), auth = { operationId, token };
  db = new DatabaseSync(join(world.dataDirectory, 'transport', 'transport.sqlite'));
  try { sellerOwnList({ db }).add(claimForAddress(address), Date.now()); } finally { db.close(); }
  const begin = await service.agreementBeginRequest({ ...auth, address });
  await service.agreementBeginAccept({ ...auth, buyerProofSignature: await sign(begin.message) });
  const identity = await service.agreementIdentity({ ...auth, address });
  const presentation = await service.agreementDelegation({ ...auth, delegationSignature: await sign(identity.delegation.message) });
  const presentationSignature = await sign(presentation.message);
  await service.agreementIdentityAccept({ ...auth, presentationSignature });
  await acceptContext(service, auth, sign);
  const { request: plan } = await service.agreementPlan({ ...auth, signature: presentationSignature });
  const agreementSignature = await sign(plan.agreementMessage);
  const anchorSignature = plan.anchorMessage == null ? null : await sign(plan.anchorMessage);
  let { operation } = await service.agreementSubmit({ ...auth, agreementSignature, anchorSignature });
  for (let i = 0; operation.status === 'agreement_pending' && i < COMMIT_WAIT_MAX_ATTEMPTS; i++) {
    if (operation.state.protocol.stage !== 'agreement-anchored' || operation.state.protocol.sellerSuspension) break;
    world.clock.advance(COMMIT_WAIT_INTERVAL_MS);
    ({ operation } = await service.protocolRecheck(auth));
  }
  assert.equal(operation.status, 'awaiting_approval');
  const nativeCount = () => world.node.broadcasts.filter((tx) => tx.content?.type === 'native').length;
  const savedRow = () => { const c = new DatabaseSync(dbPath, { readOnly: true }); try { return c.prepare('SELECT status, subject_id, terms, terms_hash, state FROM operations WHERE id = ?').get(operationId); } finally { c.close(); } };
  const writeRow = (status, state) => { const c = new DatabaseSync(dbPath); try { c.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run(status, state, operationId); } finally { c.close(); } };
  const withoutBegin = (stateJson) => {
    const st = JSON.parse(stateJson);
    const { sellerRequests, sessionBegin } = st.protocol;
    for (const key of Object.keys(sellerRequests)) if (key.endsWith(sessionBegin.requestId)) delete sellerRequests[key];
    return JSON.stringify(st);
  };
  const before20 = savedRow();
  await opened.close();
  writeRow(before20.status, withoutBegin(before20.state));
  opened = await openBuyer();
  buyer = opened.purchase; service = buyer.purchaseService;
  await assert.rejects(service.issueApprovalChallenge({ ...auth, address }), (error) => error?.code === 'approval_scope_changed' && /saved begin request.*missing/.test(error.message));
  writeRow('approved', withoutBegin(before20.state));
  const handoff20 = await service.prepareHandoff(auth);
  assert.equal(handoff20.payload, null);
  assert.equal(handoff20.refused, 'approval_scope_changed');
  assert.match(handoff20.refusal, /saved begin request.*missing/);
  assert.equal(world.nativeSignatures.length, 0);
  assert.equal(nativeCount(), 0);
  await opened.close();
  writeRow(before20.status, before20.state);
  opened = await openBuyer();
  buyer = opened.purchase; service = buyer.purchaseService;
  const challenge = await service.issueApprovalChallenge({ ...auth, address });
  const handoff = await service.approve({ ...auth, challengeId: challenge.challengeId, signature: await sign(challenge.message) });
  const sent = await requestPayment({ input: buyer, service, auth, current: handoff.operation }, handoff);
  assert.equal(sent.success, true);
  assert.equal(nativeCount(), 1);
  assert.equal(world.nativeSignatures.length, 1);
  losePayments = true;
  const reported = await service.reportWalletResult({ ...auth, txHash: sent.data.hash });
  assert.equal(reported.operation.status, 'settled_verified');
  assert.equal(reported.operation.state.protocol.stage, 'payment-observed');
  losePayments = false;
  assert.ok(lostPayments > 0, 'the payment report was sent and did not reach the seller');
  const before18 = savedRow();
  await opened.close();
  writeRow(before18.status, withoutBegin(before18.state));
  opened = await openBuyer();
  buyer = opened.purchase; service = buyer.purchaseService;
  const callsBefore18 = world.sellerCalls.length;
  const recheckOutcome = await service.protocolRecheck(auth).then(
    ({ operation: op }) => op.state.protocol.attempts.at(-1)?.reason ?? '',
    (error) => error?.code + ':' + error?.message,
  );
  assert.match(String(recheckOutcome), /saved begin request.*missing|approval_scope_changed/);
  assert.equal(world.sellerCalls.length, callsBefore18, 'nothing was sent to the seller');
  assert.equal(nativeCount(), 1);
  assert.equal(world.nativeSignatures.length, 1);
  // Case 18 another network: change saved chainIdentity and reopen buyer.
  await opened.close();
  const changedTerms = JSON.parse(before18.terms);
  changedTerms.domain.chainIdentity = 'f'.repeat(64);
  {
    const c = new DatabaseSync(dbPath);
    try {
      c.prepare('UPDATE operations SET status = ?, terms = ?, terms_hash = ?, state = ? WHERE id = ?')
        .run(before18.status, JSON.stringify(changedTerms), hashJson(changedTerms), before18.state, operationId);
    } finally { c.close(); }
  }
  const ref = before18.subject_id || seller;
  await assert.rejects(() => openBuyer(), {
    code: 'previous_purchase_open',
    message: 'Open purchase ' + operationId + ' (' + ref + ') must be finished or ended with the previous version first. Nothing was changed.',
  });
  console.log('TWO_SIDED_OK');
} finally {
  await opened?.close().catch(() => {});
  for (const fn of cleanups.reverse()) await Promise.resolve(fn()).catch(() => {});
}
`;
  const fd = openSync(passFile, 'r');
  let child;
  try {
    child = spawnSync(process.execPath, [
      '--import', new URL('./test-loader.mjs', import.meta.url).href,
      '--experimental-vm-modules', '--experimental-test-module-mocks',
      '--input-type=module', '-e', script,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', fd], timeout: 600_000 });
  } finally { closeSync(fd); }
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout, /TWO_SIDED_OK/);
});
