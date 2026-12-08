// The client archive as it ships, installed in an empty directory outside the checkout: a new purchase's Start reads and verifies
// the seller's discovery document through the installed modules, and a held copy of the same package reads nothing. The only
// unshipped piece is the test's discovery loader, copied into the app, which gives the installed endpoint-proof module a stand-in
// seller instead of DNS and TLS; the Listing verifier and service are the host's inputs, as in any composition.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { copyCompositionFiles, copyWithAdmission, installPackedPair, sdkDir } from './helpers/packed-install.mjs';

// Prepares a purchase in the composition world over the installed package and runs its Start; prints one line of JSON.
const START_APP = `
import { registerHooks } from 'node:module';
import { resolve } from './test/helpers/discovery-connector-loader.mjs';
registerHooks({ resolve });
const { compositionWorld } = await import('./test/helpers/public-composition-world.mjs');
const outcome = (work) => work().then(() => 'ok', (error) => error.code ?? error.cause?.code ?? String(error));
const world = await compositionWorld({ after() {} });
let operation;
const prepared = await outcome(async () => { ({ operation } = await world.prepare()); });
const started = operation
  ? await outcome(() => world.service.agreementIdentity({ operationId: operation.id, token: world.ops.handoffTokenFor(operation.id), address: world.wallet.address }))
  : 'not prepared';
process.stdout.write(JSON.stringify({ prepared, started, discoveryReads: world.counters.sellerLookups }) + '\\n');
process.exit(0);
`;
// Loads the installed package root and reports the installed purchase admission.
const ROOT_APP = `
const client = await import('@kynesyslabs/dacs-client');
const { PURCHASE_ADMISSION } = await import('./node_modules/@kynesyslabs/dacs-client/src/dacs/purchase-admission-state.mjs');
process.stdout.write(JSON.stringify({ loaded: typeof client.createProtocolPurchases === 'function', admission: PURCHASE_ADMISSION }) + '\\n');
`;
const lastLine = (output) => JSON.parse(String(output).trim().split('\n').at(-1));

// Continues a committed purchase over the installed package: the purchase is seeded at its payment stage with a commitment a fixture
// node serves, and the installed protocol service's payment recheck signs and sends the committed payment request to an in-process
// seller. Prints one line of JSON on stdout, or on failure one on stderr and exits 1. Every cleanup the helpers register runs once,
// newest first, whatever happens.
const CONTINUE_APP = `
import { registerHooks } from 'node:module';
import * as loader from './test/helpers/installed-flow-loader.mjs';
registerHooks({ resolve: loader.resolve });
const SEAMS = Symbol.for('TEST-installed-flow');
const cleanups = [], cleanupErrors = [], posts = [];
let cleanupsRun = 0, registered = 0, w;
const t = { after(cleanup) { cleanups.push(cleanup); } };
async function dispose() {
  registered = cleanups.length;
  for (const cleanup of cleanups.reverse()) {
    cleanupsRun++;
    try { await cleanup(); } catch (error) { cleanupErrors.push(error.message); }
  }
}
// The protocol entry's seams, before the first helper import: the copied helpers already load the installed entry. Until step 3b
// sets its stand-ins no seam can be used, and until step 6 no seller is reachable.
const seams = globalThis[SEAMS] = { state: { fetch: undefined } };
t.after(() => { delete globalThis[SEAMS]; });
let report, failure;
try {
  const { world, purchase, JOB, PUBLIC_ENDPOINT, FIXTURE_RECEIPT_LIMITS, validReceipt } = await import('./test/helpers/wire-client-fixture.mjs');
  const { committedPurchase } = await import('./test/helpers/wire-committed-purchase.mjs');
  const { commitmentFixtureNode, signedCreate } = await import('./test/helpers/commitment-fixture-node.mjs');
  const { contentHash, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress } = await import('@kynesyslabs/dacs');
  const wire = await import('@kynesyslabs/dacs/wire');
  const { anchoredTupleMembers } = await import('./src/dacs/continuation-evidence.mjs');
  const { agreementTerms } = await import('./src/dacs/purchase-protocol.mjs');
  const { createSqlitePurchaseStore } = await import('./src/seams/purchase-store-not-wired.mjs');
  const { createProtocolPurchases } = await import('@kynesyslabs/dacs-client');
  // 1. The signed Listing, Agreement and commitment of the job, and the buyer's world over the seller that signed them.
  const made = await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT });
  w = await world(t, { pin: made.pin, agreementHash: made.agreementHash, readCommitmentReceipt: validReceipt });
  // 2-3. The fixture node that serves the commitment on the world's own source pins, and the anchored tuple the seller offers.
  const pins = { network: 'testnet', chainIdentity: w.binding.profile.chainIdentity, pinVersion: w.binding.profile.pinVersion, endpoint: w.local.endpoint, transportAuthority: w.local.transportAuthority };
  const projection = signedCreate(made.anchored.record, { writer: { owner: w.seller.address, sign: w.seller.sign }, logicalAddress: finalityCommitmentAddress(JOB), pins });
  const node = await commitmentFixtureNode({ record: made.anchored.record, projection, settlement: true, pins });
  const anchored = await node.offer();
  // 3b. The payment and payment-evidence stand-ins, before any service is built.
  Object.assign(seams, { pay: { unresolved() {}, withWorkflow: (_op, work) => work(), verifyAgreement: async () => {} },
    evidence: { rpcOrigin: new URL(w.local.endpoint).origin, readEvidence: async () => ({ disposition: 'indeterminate', reason: 'TEST-readback-pending' }) } });
  // 4. The paid purchase on the committed Listing's terms, naming the node's source.
  const p = await purchase(t, w, { paid: true, signedListing: made.listing, protocolPatch: { stage: 'agreement-signing', planned: { draft: made.agreement }, paymentEvidence: { retained: true } },
    configureTerms(terms, listing) {
      const unsigned = { ...listing };
      delete unsigned.signature;
      terms.listing = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(unsigned) };
      terms.price = { amount: '1', currency: 'DEM', amountOs: '1000000000' };
      terms.seller.payee = terms.seller.claim.slice('did:demos:agent:'.length);
      terms.protocol.transportBinding = node.sourceCapability.transportBinding;
    } });
  // 5. The purchase at its committed payment stage, keeping the node's offered tuple and its CREATE; no request record is seeded.
  const patch = (protocol, nextStatus) => {
    const saved = p.get(), { revision = 0, progressGeneration = revision } = saved.state.protocol;
    p.ops.transition(saved.id, saved.status, nextStatus ?? saved.status, { state: { protocol: { ...saved.state.protocol, ...protocol, revision: revision + 1, progressGeneration: progressGeneration + 1 } },
      event: 'test_progress', data: {} });
  };
  const address = fixedPriceAgreementLogicalAddress(JOB);
  const delegationPayload = { ...w.delegation.payload, expiresAt: made.agreement.terms.deadline };
  patch({ planned: { plan: { agreementHash: made.agreementHash }, draft: made.agreement, anchorAddress: address },
    agreement: { artifact: made.agreement, hash: made.agreementHash, ref: { anchor: { kind: 'storage-program', locator: address }, contentHash: made.agreementHash },
      anchorReceipt: { logicalAddress: address }, terms: agreementTerms(made.agreement) },
    sessionDelegation: { payload: delegationPayload, signature: w.buyer.sign(await wire.sellerSessionDelegationSigningBytes(delegationPayload, w.binding, w.local)).toString('base64url') },
    signatures: { agreement: 'TEST-retained-contribution' }, commitment: { ...made.summary, ...anchoredTupleMembers(anchored) },
    chainReadback: { [finalityCommitmentAddress(JOB)]: node.projection }, paymentEvidence: null });
  patch({ stage: 'payment-observed' }, 'settled_verified');
  // 6. The in-process seller: it answers each request with a reply signed by the world's seller.
  seams.state.fetch = async (_url, init) => {
    posts.push(init.body);
    const { payload } = JSON.parse(Buffer.from(init.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url'));
    const text = JSON.stringify({ status: 'complete' });
    const header = await wire.signWireResponse(payload, 200, text, { signer: w.seller, binding: w.binding, local: w.local, purchaseProfile: w.binding.profile, now: w.state.time });
    return new Response(text, { status: 200, headers: { 'content-type': 'application/json', [wire.DACS_SELLER_HTTP_HEADER]: header } });
  };
  t.after(() => { seams.state.fetch = undefined; });
  // 7-8. The installed service reads the node as its source, and its payment recheck continues the committed purchase.
  const config = { ...p.config, walletAgreement: { ...p.config.walletAgreement, sourceCapability: node.sourceCapability } };
  const service = createProtocolPurchases({ db: p.db, ops: p.ops, dacsProtocol: config, admission: w.admission, coordinates: { unresolvedForSender: () => [] },
    buyerAccess: { assertWallet() {} }, store: createSqlitePurchaseStore(), now: () => w.state.time, feeCeilingOs: '50000000000',
    chain: { getTransactionFees: async () => 1n }, ...FIXTURE_RECEIPT_LIMITS, ...p.factory });
  await service.recheck(p.get(), { verifiedAt: 'TEST-verified', reportedTxHash: 'a'.repeat(64), observation: { observation: { blockNumber: 1 } } });
  // 9. What the node served and the bytes the production flow stored for the payment request.
  const record = p.get().state.protocol.sellerRequests?.['/dacs/v1/payments'];
  report = { ok: true, signatures: w.state.signs.length, posts, storedBody: record ? Buffer.from(record.bodyB64, 'base64url').toString() : null,
    discoveryReads: p.discovery.reads.length, receiptReads: node.sites(), bindingReads: node.trace.filter((name) => name === 'binding').length,
    resolvedUrls: [...new Set(loader.resolvedUrls)], sellerConnectorUrl: loader.sellerConnectorUrl };
} catch (error) {
  failure = error;
} finally {
  await dispose();
}
const cleanup = { registered, cleanupsRun, cleanupErrors };
if (failure === undefined && cleanupErrors.length === 0) {
  process.stdout.write(JSON.stringify({ ...report, ...cleanup }) + '\\n');
  process.exit(0);
}
process.stderr.write(JSON.stringify({ error: failure === undefined ? 'TEST-cleanup-failed' : failure.code ?? failure.message, message: String(failure?.message),
  signatures: w?.state.signs.length ?? 0, posts: posts.length, resolvedUrls: [...new Set(loader.resolvedUrls)], ...cleanup }) + '\\n');
process.exit(1);
`;
// The packed install of the continuation test is bounded: each step is killed after 90 s and the whole install after 300 s, so the
// install and two runs of the child fit inside the test's own limit.
const INSTALL_STEP_TIMEOUT_MS = 90_000;
const INSTALL_DEADLINE_MS = 300_000;
const INSTALLED_FLOW_TIMEOUT_MS = 540_000;
// The test files the continuation child imports besides the composition world's.
const CONTINUATION_FILES = ['wire-client-fixture.mjs', 'wire-committed-purchase.mjs', 'seller-https-rig.mjs', 'loopback-test-ca.mjs', 'purchase-admission-hook.mjs',
  'purchase-admission-double.mjs', 'request-boundary.mjs', 'seller-stand-in.mjs', 'stored-request-flow-loader.mjs', 'effect-boundary-fixture.mjs',
  'commitment-fixture-node.mjs', 'installed-flow-loader.mjs'].map((name) => `test/helpers/${name}`);
// The packages whose modules are product code, and the node reads of one offered-receipt check after its binding reads.
const PRODUCT_PACKAGES = ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client', '@kynesyslabs/dacs-node'];
const RECEIPT_CHECK = ['storage', 'getTxByHash', 'getNetworkInfo', 'getBlockByNumber'];

test('an archive installed outside the checkout runs the production new-purchase discovery path through the unshipped fixture loader and fails if a required client module is missing from files', (t) => {
  const { app, run } = installPackedPair(t);
  copyCompositionFiles(app);
  writeFileSync(join(app, 'start.mjs'), START_APP);
  writeFileSync(join(app, 'root.mjs'), ROOT_APP);
  assert.deepEqual(lastLine(run(process.execPath, ['start.mjs'], app)), { prepared: 'ok', started: 'ok', discoveryReads: 1 });
  assert.deepEqual(lastLine(run(process.execPath, ['root.mjs'], app)), { loaded: true, admission: 'testnet-tp1' });
  // Without a module the root's import closure reaches, the installed package does not load.
  rmSync(join(app, 'node_modules/@kynesyslabs/dacs-client/src/dacs/endpoint-proof.mjs'));
  assert.throws(() => run(process.execPath, ['root.mjs'], app), /ERR_MODULE_NOT_FOUND|Cannot find module/);
  // The hold control: a held copy of the same package installs and loads with purchases held, and its Start reads no discovery.
  const held = installPackedPair(t, { clientDir: copyWithAdmission(t, 'held') });
  copyCompositionFiles(held.app);
  writeFileSync(join(held.app, 'start.mjs'), START_APP);
  writeFileSync(join(held.app, 'root.mjs'), ROOT_APP);
  assert.deepEqual(lastLine(held.run(process.execPath, ['root.mjs'], held.app)), { loaded: true, admission: 'held' });
  const heldStart = lastLine(held.run(process.execPath, ['start.mjs'], held.app));
  assert.equal(heldStart.discoveryReads, 0, JSON.stringify(heldStart));
  assert.notEqual(heldStart.started, 'ok', JSON.stringify(heldStart));
});

test('an archive installed outside the checkout loads a seeded committed purchase, fetches signed discovery and a fresh offered receipt through the unshipped fixture loader, signs and POSTs a committed continuation, and fails if a new product module is missing from files', { timeout: INSTALLED_FLOW_TIMEOUT_MS }, async (t) => {
  const { app, run } = installPackedPair(t, { stepTimeoutMs: INSTALL_STEP_TIMEOUT_MS, installDeadlineMs: INSTALL_DEADLINE_MS });
  const installed = realpathSync(app), installedModules = join(installed, 'node_modules') + sep, checkout = sdkDir + sep;
  assert.ok(!installed.startsWith(checkout), 'the app is outside the checkout');
  copyCompositionFiles(app, CONTINUATION_FILES);
  writeFileSync(join(app, 'continue.mjs'), CONTINUE_APP);
  const clientModule = (path) => pathToFileURL(join(installedModules, '@kynesyslabs/dacs-client', path)).href;

  await t.test('the installed client continues the committed purchase with every product module from the archive', () => {
    const outcome = lastLine(run(process.execPath, ['continue.mjs'], app));    assert.ok(outcome.receiptReads.length > 0 && outcome.receiptReads.length % RECEIPT_CHECK.length === 0, JSON.stringify(outcome.receiptReads));
    for (let at = 0; at < outcome.receiptReads.length; at += RECEIPT_CHECK.length) {
      assert.deepEqual(outcome.receiptReads.slice(at, at + RECEIPT_CHECK.length), RECEIPT_CHECK, 'each receipt check reads the native record, its transaction, the node information and its block');
    }
    assert.ok(outcome.bindingReads >= 1, 'the receipt check observed the node binding');
    assert.deepEqual({ discoveryReads: outcome.discoveryReads, signatures: outcome.signatures, posts: outcome.posts.length }, { discoveryReads: 1, signatures: 1, posts: 1 });
    assert.equal(outcome.posts[0], outcome.storedBody, 'the payment request sent the body bytes the production flow stored');
    const products = outcome.resolvedUrls.map((url) => fileURLToPath(url)).filter((path) => PRODUCT_PACKAGES.some((name) => path.includes(`/node_modules/${name}/`)) || path.startsWith(checkout));
    assert.deepEqual(products.filter((path) => !path.startsWith(installedModules)), [], 'no product module was loaded from outside the install');
    for (const path of ['src/dacs/protocol-purchases.mjs', 'src/dacs/commitment-receipt-reader.mjs']) assert.ok(outcome.resolvedUrls.includes(clientModule(path)), path);
    assert.ok(products.some((path) => path.startsWith(join(installedModules, '@kynesyslabs/dacs') + sep)), 'a core module was loaded from the install');
    assert.equal(outcome.sellerConnectorUrl, clientModule('src/dacs/seller-https-connector.mjs'), 'the copied stored-flow loader replaced nothing');
    assert.deepEqual({ cleanupsRun: outcome.cleanupsRun, cleanupErrors: outcome.cleanupErrors }, { cleanupsRun: outcome.registered, cleanupErrors: [] });
    assert.ok(outcome.registered >= 3, 'the world and purchase registered their cleanups');
  });

  // Runs last: it removes a module from the shared install.
  await t.test('without the commitment receipt reader in the install the continuation fails before any signature or request', () => {
    const reader = join(app, 'node_modules/@kynesyslabs/dacs-client/src/dacs/commitment-receipt-reader.mjs');
    assert.ok(existsSync(reader), 'the installed client contains the reader');
    rmSync(reader);
    assert.throws(() => run(process.execPath, ['continue.mjs'], app), (error) => {
      // The runner's message holds the child's output; its failure report is the last line that is one.
      const failed = JSON.parse(error.message.split('\n').findLast((line) => line.startsWith('{"error"')));
      assert.equal(failed.error, 'ERR_MODULE_NOT_FOUND', failed.message);
      assert.match(failed.message, /commitment-receipt-reader\.mjs/);
      assert.deepEqual({ signatures: failed.signatures, posts: failed.posts, cleanupsRun: failed.cleanupsRun, cleanupErrors: failed.cleanupErrors },
        { signatures: 0, posts: 0, cleanupsRun: failed.registered, cleanupErrors: [] });
      assert.ok(failed.registered >= 1, 'a helper had registered its cleanup before the failing import');
      return true;
    });
  });
});
