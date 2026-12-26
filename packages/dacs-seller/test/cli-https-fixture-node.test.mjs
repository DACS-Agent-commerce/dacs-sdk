// The HTTPS fixture node and the installed-seller harness around it, checked against the prepared consumer
// (npm run seller:prepare, DACS_SELLER_SMOKE_DIR): the installed bin's `listing publish` adopts a Listing the fixture holds only
// over a trusted certificate and the approved chain, the production passive reader authenticates that Listing, the installed
// `start` runs on a test-only signed deployment record only with that trust and chain while the shipped pins refuse the record's
// bytes at the packaged paths, the start config writer replaces seller.json atomically, the fixture answers a paid purchase's
// buyer transactions and seller writes in their own blocks to the production readers, and the helpers later installed-seller
// tests build on (the broadcast cut, the reviewed build's version, the unit's command-line mapping and the seller-user child's
// protocol) do exactly what they say.
import { DEFAULT_AGE_REPORT } from './helpers/credential-age-report.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request } from 'node:https';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startHttpsCliFixtureNode } from './helpers/cli-https-fixture-node.mjs';
import { cliFixtureLoader, installedGuardUrl } from './helpers/cli-fixture-loader.mjs';
import { admittedPurchaseHoldSource } from './helpers/cli-fixture-loader-hook.mjs';
import { makeFixtureDeploymentRecord } from './helpers/fixture-deployment-record.mjs';
import { FIXTURE_ENROLLMENT_KEY, FIXTURE_START_CEILINGS, childEnvironment, closeInReverse, configureSellerStart, installedBin, launchUnitStart, prepareInstalledSeller,
  preparePrepublicationSeller, prepareStartWorld, rewriteSellerStartConfig, runChild, runInstalledBin, runSellerUserChild, sellerChildMode, startFromUnit } from './helpers/installed-cli-world.mjs';
import { staleSetupReason } from '../../../scripts/prepare-seller-consumer.mjs';

const { canonicalize, contentHash, createPayDemSellerObserver, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, logicalToStorageProgramName,
  sha256Hex } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD: RECORD } = await import('@kynesyslabs/dacs/wire');
const { createNodeObserver, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { buyer, protocolFixture, seller: otherWriter } = await import('./helpers/protocol-fixture.mjs');
const { parseSellerConfig, sellerReceiptFeeCeilings } = await import('../src/cli/config.mjs');
const { loadServiceProducer } = await import('../src/cli/service-producer.mjs');
const { createDemosSr2Adapter, createInMemoryDemosSr2Journal, refuseSimulatedReply } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { buildStorageProgramCreatePayload, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { QUALIFIED_NODE_BUILDS } = await import('../src/devnet-demo/deployment-qualification.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');

const root = fileURLToPath(new URL('../../../', import.meta.url));
const SELLER_CHILD = fileURLToPath(new URL('./helpers/seller-user-child.mjs', import.meta.url));
const PUBLIC_ORIGIN = 'https://seller.example.invalid';
const INSTALLED_TEST_TIMEOUT_MS = 600_000;
const OTHER_GENESIS = sha256Hex('TEST another chain');
// What the installed `listing publish` reads to adopt a held Listing: the history scan's chain check (the identity call's 404,
// then the genesis block), its prefix page and the candidate program; then the passive reader's genesis check, exact-name
// search and storage program, the owner's storage history (its page, the end and the head again), the CREATE transaction it is
// rebuilt from and the program again; then the CREATE transaction, its status, node build, the block that includes the CREATE
// and the status once more.
const ADOPTION_READS = ['getChainIdentity', 'getBlockByNumber', 'searchStoragePrograms', 'GET /storage-program/', 'getBlockByNumber', 'searchStoragePrograms',
  'GET /storage-program/', 'getTransactionHistory', 'getTransactionHistory', 'getTransactionHistory', 'getTxByHash', 'GET /storage-program/', 'getTxByHash', 'getTransactionStatus', 'getNetworkInfo', 'getBlockByNumber', 'getTransactionStatus'];

// The prepared seller consumer, outside the repository and current for these sources.
function preparedConsumer() {
  assert.ok(process.env.DACS_SELLER_SMOKE_DIR, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(process.env.DACS_SELLER_SMOKE_DIR);
  assert.ok(relative(root, app).startsWith('..') && isAbsolute(app), 'prepared consumer is outside the repository');
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  return app;
}

function privateDirectory(t, path = null) {
  const directory = path ?? realpathSync(mkdtempSync(join(tmpdir(), 'TEST-https-fixture-')));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  if (path === null) t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// A fetch that trusts only `ca`, as the installed bin does with NODE_EXTRA_CA_CERTS.
const trustingFetch = (ca) => (url, init = {}) => new Promise((resolve, reject) => {
  const sent = request(url, { method: init.method ?? 'GET', headers: Object.fromEntries(new Headers(init.headers ?? {})), ca, signal: init.signal }, (reply) => {
    const chunks = [];
    reply.on('data', (chunk) => chunks.push(chunk));
    reply.on('error', reject);
    reply.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: reply.statusCode, headers: { 'content-type': reply.headers['content-type'] ?? 'application/json' } })));
  });
  sent.on('error', reject);
  sent.end(init.body);
});

const post = (node, body) => trustingFetch(node.ca)(node.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const portOf = (node) => Number(new URL(node.rpcUrl).port);
const readNames = (reads) => reads.map((read) => (read.startsWith('GET /storage-program/') ? 'GET /storage-program/' : read));

test('a child run through runChild reads the HTTPS fixture node that lives in this process', async (t) => {
  const { node } = await fixtureNode(t, privateDirectory(t), 'child-read');
  const read = `const status = await fetch(process.argv[1]).then((reply) => reply.status, (error) => error.cause?.code ?? error.message);
process.stdout.write(JSON.stringify({ status }));`;
  const child = await runChild([process.execPath, '--input-type=module', '-e', read, node.rpcUrl], { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: node.caFile } });
  const { status } = JSON.parse(child.stdout);
  assert.deepEqual([child.status, typeof status], [0, 'number'], `${child.stdout}${child.stderr}`);
});

// A fixture node in its own private directory under `work`, closed after the test.
async function fixtureNode(t, work, label, options = {}) {
  const directory = privateDirectory(t, join(work, label));
  const node = await startHttpsCliFixtureNode({ directory, stateFile: join(directory, 'chain.json'), ...options });
  t.after(() => node.close());
  return { node, directory };
}

const inspect = (world, loader) => runSellerUserChild({ operation: 'inspectSellerState', input: { dataDirectory: world.dataDirectory, listingId: world.config.listing.listingId },
  env: loader.env, mode: 'same-user' });

// A fresh seller whose Listing `node` holds, with no stage, then one run of the installed `listing publish` with `nodeCa` trusted.
async function adoptionVariant(t, { app, node, directory, nodeCa }) {
  const loader = cliFixtureLoader({ app, work: directory, allowedPorts: [portOf(node)], nodeCa });
  const world = await preparePrepublicationSeller({ app, work: directory, fixtureNode: node, loader, publicOrigin: PUBLIC_ORIGIN });
  t.after(() => world.close());
  assert.deepEqual((await inspect(world, loader)).publication, [], 'no stage before the installed bin runs');
  const before = node.reads().length;
  const published = await runInstalledBin({ app, work: directory, loader, args: ['listing', 'publish', '--data-dir', world.dataDirectory] });
  const reads = node.reads().slice(before);
  return { loader, world, published, reads, after: await inspect(world, loader) };
}

// The trap's records of one child, in order.
const connectionsOf = (loader, pid) => loader.transcript().connections.filter((record) => record.pid === pid).map((record) => {
  const destination = { ...record };
  delete destination.pid;
  return destination;
});

// Runs, under `loader`, a child that looks up a name, fetches an unlisted loopback port and connects to an outside address.
function runTrapProbe(work, loader, unlistedPort) {
  const probe = `import dns from 'node:dns'; import net from 'node:net';
const lookup = await new Promise((resolve) => dns.lookup('outside.invalid', (error) => resolve(error ? 'refused' : 'answered')));
const fetched = await fetch('https://127.0.0.1:${unlistedPort}/').then(() => 'answered', () => 'refused');
const connected = await new Promise((resolve) => { const socket = net.connect(443, '192.0.2.1'); socket.on('connect', () => { socket.destroy(); resolve('answered'); }); socket.on('error', () => resolve('refused')); });
process.stdout.write(JSON.stringify({ lookup, fetched, connected }));`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: work, env: childEnvironment(work, loader), encoding: 'utf8', timeout: 60_000 });
}

test('the HTTPS fixture holds the signed Listing CREATE and passes the passive authenticated adoption readback; its endpoint passes seller.json and node-client gates, and installed `listing publish` reaches it only with trusted CA and approved genesis; the real passive reader accepts the held CREATE', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t);
  const guardUrl = installedGuardUrl(app);

  // Trusted certificate and approved chain: the held Listing is adopted, read, and nothing is written.
  const trusted = await fixtureNode(t, work, 'accepted');
  const accepted = await adoptionVariant(t, { app, ...trusted, nodeCa: trusted.node.caFile });
  const { world, published, after } = accepted, address = `0x${world.listing.seller.identity.presentedBy.slice('did:demos:agent:'.length)}`;
  assert.equal(published.status, 0, published.stderr);
  assert.equal(published.stdout, `listing: ${logicalListingAddress(world.listing)}\nversion: 1\nThis Listing asks buyers for no credential.\n${DEFAULT_AGE_REPORT}`);
  assert.deepEqual(readNames(accepted.reads), ADOPTION_READS);
  assert.equal(after.publication.length, 1);
  const [stage] = after.publication;
  assert.deepEqual({ stage: stage.stage, origin: stage.origin, listing: canonicalize(stage.listing) }, { stage: 5, origin: 'adopted', listing: canonicalize(world.listing) });
  assert.equal(sha256Hex(JSON.stringify(stage.signedProjection.content)), stage.reference.transactionRef.value, 'the stage keeps the signed CREATE that proved the Listing');
  assert.deepEqual([after.keyStat.mode, after.configStat.mode, after.directoryStat.mode], [0o600, 0o600, 0o700]);
  assert.equal(trusted.node.chainWrites(), 0, 'adoption writes nothing to the chain');

  // The trap admitted only the node's port for the adoption child, with no lookup, and each child that loaded the installed
  // guard had exactly that module served substituted.
  const adoptionConnections = connectionsOf(accepted.loader, published.pid);
  assert.ok(adoptionConnections.length > 0);
  assert.deepEqual(new Set(adoptionConnections.map(canonicalize)), new Set([canonicalize({ call: 'net.Socket.connect', admitted: true, host: '127.0.0.1', port: portOf(trusted.node) })]));
  const substitutions = accepted.loader.transcript().moduleSubstitutions;
  assert.deepEqual([...new Set(substitutions.map((record) => record.url))], [guardUrl]);
  assert.equal(new Set(substitutions.map((record) => record.pid)).size, substitutions.length, 'one substitution per child');
  assert.ok(substitutions.some((record) => record.pid === published.pid), 'the adoption child ran the substituted guard');
  assert.ok(substitutions.length >= 3, 'init, the signing child and the adoption child each ran it');

  // A CREATE that is not the Listing's own signed one is refused and nothing is held, so the reader below still finds one program.
  const now = Date.now();
  const resigned = await runSellerUserChild({ operation: 'signHeldListing', env: accepted.loader.env, mode: 'same-user', input: { dataDirectory: world.dataDirectory,
    presentedAt: now, sessionNonce: sha256Hex('TEST second presentation'), listingVersion: 1, notBefore: now - 60_000, notAfter: now + 3600_000, createNonce: 2, timestamp: now } });
  const tampered = structuredClone(resigned.signedTransaction);
  tampered.content.data[1].metadata.contentHash = sha256Hex('TEST other content');
  assert.throws(() => trusted.node.holdListing({ listing: resigned.listing, signedTransaction: tampered }), { message: 'TEST-held-listing-mismatch:hash' });
  tampered.hash = sha256Hex(JSON.stringify(tampered.content));
  assert.throws(() => trusted.node.holdListing({ listing: resigned.listing, signedTransaction: tampered }), { message: 'TEST-held-listing-mismatch:contentHash' });
  const forged = structuredClone(resigned.signedTransaction);
  forged.signature.data = `0x${'0'.repeat(128)}`;
  assert.throws(() => trusted.node.holdListing({ listing: resigned.listing, signedTransaction: forged }), { message: 'TEST-held-listing-mismatch:signature' });

  // The production passive reader, given the fixture's certificate, authenticates the held CREATE at the adopted reference.
  const readerStart = trusted.node.reads().length;
  const reader = createPassiveListingReader({ endpoint: trusted.node.rpcUrl, fetchImpl: trustingFetch(trusted.node.ca) });
  t.after(() => reader.close());
  const answer = await reader.readPublishedListing({ logicalAddress: logicalListingAddress(world.listing), writer: world.listing.seller.identity.presentedBy });
  assert.deepEqual(readNames(trusted.node.reads().slice(readerStart)), ADOPTION_READS.slice(4));
  assert.equal(answer.status, 'present');
  assert.equal(canonicalize(answer.listing), canonicalize(world.listing));
  assert.deepEqual({ state: answer.receipt.state, disposition: answer.receipt.observationDisposition, writer: answer.receipt.writer, nativeAddress: answer.receipt.nativeAddress },
    { state: 'finalized', disposition: 'established', writer: world.listing.seller.identity.presentedBy, nativeAddress: stage.reference.nativeAddress });
  const evidence = answer.demosEvidence, { content } = JSON.parse(evidence.signedTransaction);
  assert.deepEqual({ from: content.from, nonce: content.nonce, kind: content.data[1].metadata.artifactKind, binding: content.data[1].metadata.networkBinding },
    { from: address, nonce: 1, kind: 'Listing', binding: { network: RECORD.network, chainIdentity: RECORD.chainIdentity, pinVersion: RECORD.pinVersion } });
  assert.deepEqual({ nonce: evidence.nonce, owner: evidence.nativeRead.owner, nativeAddress: evidence.nativeAddress, blockTimestamp: evidence.blockTimestamp, finalityProof: evidence.finalityProof },
    { nonce: 1, owner: address, nativeAddress: content.to, blockTimestamp: Math.floor(content.timestamp / 1000) * 1000, finalityProof: canonicalize({ chainIdentity: RECORD.chainIdentity }) });

  // The same endpoint passes seller.json's rpcUrl rule and the node client's; the loopback http form passes neither.
  assert.equal(parseSellerConfig(Buffer.from(JSON.stringify(world.config))).rpcUrl, trusted.node.rpcUrl);
  const owner = createNodeTransportOwner({ endpoint: trusted.node.rpcUrl, transportAuthority: 'TEST-https-fixture', fetchImpl: trustingFetch(trusted.node.ca) });
  assert.equal(owner.local.endpoint, trusted.node.rpcUrl);
  await owner.close();
  const plain = `http://127.0.0.1:${portOf(trusted.node)}/`;
  assert.throws(() => parseSellerConfig(Buffer.from(JSON.stringify({ ...world.config, rpcUrl: plain }))), { code: 'seller_config_invalid', field: 'rpcUrl' });
  assert.throws(() => createNodeTransportOwner({ endpoint: plain, transportAuthority: 'TEST-https-fixture', fetchImpl: trustingFetch(trusted.node.ca) }), { code: 'transport_mismatch' });

  // The trap refuses and records a lookup, an unlisted loopback port and an outside address, and none reaches the node.
  const sentinel = createServer(), sentinelConnections = [];
  sentinel.on('connection', (socket) => { sentinelConnections.push(socket); socket.destroy(); });
  await new Promise((resolve) => sentinel.listen(0, '127.0.0.1', resolve));
  t.after(() => sentinel.close());
  const readsBeforeProbe = trusted.node.reads().length;
  const probe = runTrapProbe(trusted.directory, accepted.loader, sentinel.address().port);
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout), { lookup: 'refused', fetched: 'refused', connected: 'refused' });
  assert.deepEqual(connectionsOf(accepted.loader, probe.pid), [{ call: 'dns.lookup', admitted: false, hostname: 'outside.invalid' },
    { call: 'net.Socket.connect', admitted: false, host: '127.0.0.1', port: sentinel.address().port },
    { call: 'net.Socket.connect', admitted: false, host: '192.0.2.1', port: 443 }]);
  assert.deepEqual([trusted.node.reads().length, trusted.node.chainWrites(), sentinelConnections.length], [readsBeforeProbe, 0, 0]);

  // No trusted certificate, or another node's: the bin stops at TLS, before any node read, and records no stage.
  const otherCertificate = await fixtureNode(t, work, 'other-certificate');
  for (const [label, caFile] of [['no CA', undefined], ['another CA', otherCertificate.node.caFile]]) {
    const untrusted = await fixtureNode(t, work, label.replaceAll(' ', '-'));
    const refused = await adoptionVariant(t, { app, ...untrusted, nodeCa: caFile });
    assert.equal(refused.published.status, 1, label);
    assert.match(refused.published.stderr, /listing_publication_unresolved/, label);
    assert.deepEqual([untrusted.node.reads(), untrusted.node.chainWrites(), refused.after.publication], [[], 0, []], label);
    assert.ok(connectionsOf(refused.loader, refused.published.pid).some((record) => record.admitted && record.port === portOf(untrusted.node)), `${label}: the TLS connection was made`);
  }

  // Another chain's genesis after the identity call's 404: refused before any Listing read, with no write and no stage.
  const otherChain = await fixtureNode(t, work, 'other-genesis', { genesisHash: OTHER_GENESIS });
  const wrongChain = await adoptionVariant(t, { app, ...otherChain, nodeCa: otherChain.node.caFile });
  assert.equal(wrongChain.published.status, 1);
  assert.match(wrongChain.published.stderr, /listing_publication_unresolved/);
  assert.match(wrongChain.published.stderr, /history-unavailable/);
  assert.deepEqual([wrongChain.reads, otherChain.node.chainWrites(), wrongChain.after.publication], [['getChainIdentity', 'getBlockByNumber'], 0, []]);
});

test('the installed-seller world leaves the held Listing adopted by the installed listing publish, with stage 5 recorded and no chain write', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t);
  const { node, directory } = await fixtureNode(t, work, 'installed');
  const loader = cliFixtureLoader({ app, work: directory, allowedPorts: [portOf(node)], nodeCa: node.caFile });
  const world = await prepareInstalledSeller({ app, work: directory, fixtureNode: node, loader, publicOrigin: PUBLIC_ORIGIN });
  t.after(() => world.close());
  const [stage] = (await inspect(world, loader)).publication;
  assert.deepEqual({ stage: stage.stage, origin: stage.origin, listing: canonicalize(stage.listing) }, { stage: 5, origin: 'adopted', listing: canonicalize(world.listing) });
  assert.equal(world.node, node);
  assert.equal(node.chainWrites(), 0);
});

const PURCHASE_READ_LIMITS = Object.freeze({ timeoutMs: 10_000, maxResponseBytes: 1024 * 1024 });
const APPROVED_BINDING = Object.freeze({ network: RECORD.network, chainIdentity: RECORD.chainIdentity, pinVersion: RECORD.pinVersion });
const nodeCall = async (node, message, data) => (await post(node, { method: 'nodeCall', params: [{ message, data }] })).json();

// `transaction` hashed over its content and signed by `wallet` (a testWallet), as a Demos wallet signs it.
function signedBy(wallet, transaction) {
  transaction.hash = sha256Hex(JSON.stringify(transaction.content));
  transaction.signature = { type: 'ed25519', data: `0x${wallet.signBytes(Buffer.from(transaction.hash)).toString('hex')}` };
  return transaction;
}

// `writer`'s signed storage CREATE of `artifact` at `logicalAddress` on the approved chain.
function signedCreate(writer, { artifact, artifactKind, logicalAddress, nonce, timestamp }) {
  const programName = logicalToStorageProgramName(logicalAddress);
  const transaction = buildStorageProgramCreatePayload({ from: writer.address, storageAddress: deriveStorageAddress(writer.address, programName, nonce), programName,
    logicalAddress, signedListing: artifact, nonce, timestamp });
  Object.assign(transaction.content, { from_ed25519_address: writer.address, network: RECORD.network, chainIdentity: RECORD.chainIdentity });
  transaction.content.data[1].metadata = { logicalAddress, artifactKind, contentHash: contentHash(artifact), envelopeHash: sha256Hex(canonicalize(artifact)),
    networkBinding: { ...APPROVED_BINDING } };
  return signedBy(writer, transaction);
}

// `payer`'s signed native DEM send of `amountOs` to `payee` on the approved chain.
const signedTransfer = (payer, { payee, amountOs, nonce, timestamp }) => signedBy(payer, { content: { type: 'native', from: payer.address, from_ed25519_address: payer.address,
  to: payee, amount: amountOs, data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }], nonce, timestamp,
  transaction_fee: { network_fee: 1, rpc_fee: 0, additional_fee: 0, rpc_address: null }, network: RECORD.network, chainIdentity: RECORD.chainIdentity },
signature: null, hash: '', status: '', blockNumber: null });

// A read-only SR-2 reader of any writer's CREATE over `node`, set up as the passive Listing reader sets up its own.
function passiveCreateReader(t, node) {
  const fetchImpl = async (url, options) => {
    const response = await trustingFetch(node.ca)(url, options);
    await refuseSimulatedReply(response);
    return response;
  };
  const owner = createNodeTransportOwner({ endpoint: node.rpcUrl, transportAuthority: 'TEST-passive-create-reader', fetchImpl });
  t.after(() => owner.close());
  const observer = createNodeObserver({ owner, reviewedNodeReplies: true });
  return createDemosSr2Adapter({ rpcUrl: node.rpcUrl, journal: createInMemoryDemosSr2Journal(), fetchImpl: owner.fetchImpl, identityRecord: RECORD,
    observeIdentity: async ({ signal }) => (await observer.observe({ signal })).chainIdentity });
}

test('the HTTPS fixture node answers a paid purchase\'s Agreement CREATE, transfer and block reads past height 1, and its held Listing\'s expected size matches the fixed-text report', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t);
  const { node, directory } = await fixtureNode(t, work, 'purchase');
  const loader = cliFixtureLoader({ app, work: directory, allowedPorts: [portOf(node)], nodeCa: node.caFile });
  const world = await preparePrepublicationSeller({ app, work: directory, fixtureNode: node, loader, publicOrigin: PUBLIC_ORIGIN });
  t.after(() => world.close());
  const { agreement } = await protocolFixture(), [payout] = agreement.terms.payoutBindings, amountOs = '2500000000';
  const sellerClaim = world.listing.seller.identity.presentedBy, sellerAddress = `0x${sellerClaim.slice('did:demos:agent:'.length)}`;
  const sellerNonce = await nodeCall(node, 'getAddressNonce', { address: sellerAddress });
  const agreementAddress = fixedPriceAgreementLogicalAddress(agreement.jobId), now = Date.now();

  // The buyer's signed Agreement CREATE and transfer are held in blocks two and three, after the Listing in block one; a CREATE
  // another writer signs, one for another chain, and a transfer whose amount or signature is not the payer's are refused unheld.
  const create = signedCreate(buyer, { artifact: agreement, artifactKind: 'Agreement', logicalAddress: agreementAddress, nonce: 1, timestamp: now });
  const otherChain = structuredClone(create);
  otherChain.content.chainIdentity = OTHER_GENESIS;
  assert.throws(() => node.holdAgreement({ agreement, signedTransaction: signedBy(buyer, otherChain) }), { message: 'TEST-held-agreement-mismatch:chainIdentity' });
  assert.throws(() => node.holdAgreement({ agreement, signedTransaction: signedCreate(otherWriter, { artifact: agreement, artifactKind: 'Agreement', logicalAddress: agreementAddress,
    nonce: 1, timestamp: now }) }), { message: 'TEST-held-agreement-mismatch:from' });
  assert.deepEqual(node.holdAgreement({ agreement, signedTransaction: create }), { txHash: create.hash, blockNumber: 2 });
  const transfer = signedTransfer(buyer, { payee: payout.payeeAddress, amountOs, nonce: 2, timestamp: now + 1000 });
  const otherAmount = structuredClone(transfer);
  otherAmount.content.data[1].args[1] = '1';
  assert.throws(() => node.holdTransfer({ signedTransaction: signedBy(buyer, otherAmount) }), { message: 'TEST-held-transfer-mismatch:amount' });
  const forged = structuredClone(transfer);
  forged.signature.data = `0x${'0'.repeat(128)}`;
  assert.throws(() => node.holdTransfer({ signedTransaction: forged }), { message: 'TEST-held-transfer-mismatch:signature' });
  assert.deepEqual(node.holdTransfer({ signedTransaction: transfer }), { txHash: transfer.hash, blockNumber: 3 });
  assert.equal((await post(node, { method: 'nodeCall', params: [{ message: 'getBlockByNumber', data: { blockNumber: 4 } }] })).status, 500, 'no fourth block before a write');
  assert.deepEqual(await nodeCall(node, 'getAddressNonce', { address: sellerAddress }), sellerNonce, 'held buyer transactions change no account nonce');
  assert.equal(node.chainWrites(), 0, 'held buyer transactions are not chain writes');
  assert.deepEqual(node.seedFixtureEnrollment({ participantClaim: buyer.claim, entries: [] }), [], 'the held Agreement is not a second held Listing');

  // The production SR-2 readback authenticates the buyer's Agreement CREATE at block two, by its name, program, transaction and block.
  const read = await passiveCreateReader(t, node).read(agreementAddress, { expectedWriter: buyer.claim, expectedArtifactKind: 'Agreement', signedProjection: create });
  assert.equal(read.status, 'present');
  assert.equal(canonicalize(read.artifact), canonicalize(agreement));
  const block2 = (await nodeCall(node, 'getBlockByNumber', { blockNumber: 2 })).response;
  assert.deepEqual({ transactionRef: read.demosEvidence.transactionRef, blockNumber: read.demosEvidence.blockNumber, blockHash: read.demosEvidence.blockHash },
    { transactionRef: create.hash, blockNumber: 2, blockHash: block2.hash });

  // The production pay-DEM observer sees the transfer executed in block three, from the buyer's key to the agreed payee and amount
  // (it reports addresses without their 0x prefix).
  const observer = createPayDemSellerObserver({ rpc: node.rpcUrl, ...PURCHASE_READ_LIMITS, fetchImpl: trustingFetch(node.ca) });
  const block3 = (await nodeCall(node, 'getBlockByNumber', { blockNumber: 3 })).response;
  assert.deepEqual(await observer.observeDemosTransfer(transfer.hash), { status: 'included', execution: 'executed', nonce: 2, txHash: transfer.hash,
    payer: buyer.address.slice(2), payee: payout.payeeAddress.slice(2), amountOs, blockNumber: 3, includedAt: block3.content.timestamp * 1000 });

  // A seller write is recorded with its hash, logical address and exact JSON text, and included in block four, linked to block three.
  const commitment = signedCreate(otherWriter, { artifact: { record: 'TEST commitment' }, artifactKind: 'FinalityCommitmentRecord',
    logicalAddress: finalityCommitmentAddress(agreement.jobId), nonce: 2, timestamp: now + 2000 });
  const written = await post(node, { method: 'execute', params: [{ extra: 'broadcastTx', data: { response: { data: { transaction: commitment } } } }] });
  assert.equal(written.status, 200);
  assert.deepEqual(node.writeRecords(), [{ txHash: commitment.hash, logicalAddress: finalityCommitmentAddress(agreement.jobId), signedTransaction: JSON.stringify(commitment) }]);
  assert.equal(node.chainWrites(), 1);
  const [tx4, status4, block4] = await Promise.all([nodeCall(node, 'getTxByHash', { hash: commitment.hash }), nodeCall(node, 'getTransactionStatus', { hash: commitment.hash }),
    nodeCall(node, 'getBlockByNumber', { blockNumber: 4 })]);
  assert.deepEqual([tx4.response.blockNumber, tx4.response.status, status4.response], [4, 'confirmed', { state: 'included', blockNumber: 4 }]);
  assert.deepEqual([block4.response.content.ordered_transactions, block4.response.content.previousHash], [[commitment.hash], block3.hash]);
  const times = await Promise.all([1, 2, 3, 4].map(async (number) => (await nodeCall(node, 'getBlockByNumber', { blockNumber: number })).response.content.timestamp));
  assert.deepEqual(times, [...times].sort((a, b) => a - b), 'block times never go back');

  // A fixture restarted on the same chain file still answers the held buyer transactions in their blocks.
  const restarted = await startHttpsCliFixtureNode({ directory: privateDirectory(t, join(work, 'purchase-restarted')), stateFile: join(directory, 'chain.json') });
  t.after(() => restarted.close());
  assert.deepEqual(await Promise.all([create.hash, transfer.hash].map(async (hash) => (await nodeCall(restarted, 'getTransactionStatus', { hash })).response)),
    [{ state: 'included', blockNumber: 2 }, { state: 'included', blockNumber: 3 }]);

  // The held Listing declares the exact size of the fixed-text report its seller produces for a paid job, so delivery is not refused.
  const produce = await loadServiceProducer(world.config.service, sellerClaim);
  const report = produce({ agreement: { ...agreement, listingRef: listingPin(world.listing) }, listing: world.listing, settlementId: `demos:${transfer.hash}` });
  assert.equal(world.listing.offering.deliverable.expectedSizeBytes, Buffer.byteLength(canonicalize(report)));
});

test('the fixture node signs an enrollment answer only for a request whose every member is valid for the held Listing, and answers HTTP 400 for a missing or non-string participant claim, a bad version or nonce, another seller or pin, and any extra or absent member', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t);
  const { node, directory } = await fixtureNode(t, work, 'enrollment-request');
  const loader = cliFixtureLoader({ app, work: directory, allowedPorts: [portOf(node)], nodeCa: node.caFile });
  const world = await preparePrepublicationSeller({ app, work: directory, fixtureNode: node, loader, publicOrigin: PUBLIC_ORIGIN });
  t.after(() => world.close());
  const sellerClaim = world.listing.seller.identity.presentedBy, pin = listingPin(world.listing);
  const valid = { version: 1, sellerClaim, participantClaim: sellerClaim, listingPin: pin, nonce: 'a'.repeat(64) };
  const ask = async (request) => {
    const response = await post(node, { method: 'nodeCall', params: [{ message: 'getParticipantEnrollmentProof', data: request }] });
    return { status: response.status, body: await response.text() };
  };
  assert.equal((await ask(valid)).status, 200);
  const withoutParticipant = { ...valid };
  delete withoutParticipant.participantClaim;
  const refused = [
    ['null participant claim', { ...valid, participantClaim: null }],
    ['empty participant claim', { ...valid, participantClaim: '' }],
    ['numeric participant claim', { ...valid, participantClaim: 7 }],
    ['object participant claim', { ...valid, participantClaim: {} }],
    ['absent participant claim', withoutParticipant],
    ['other version', { ...valid, version: 2 }],
    ['short nonce', { ...valid, nonce: 'a'.repeat(63) }],
    ['nonce in an array', { ...valid, nonce: ['a'.repeat(64)] }],
    ['numeric nonce', { ...valid, nonce: 7 }],    ['other seller', { ...valid, sellerClaim: `${sellerClaim}x` }],
    ['other pin', { ...valid, listingPin: { ...pin, version: pin.version + 1 } }],
    ['extra member', { ...valid, extra: true }],
    ['no request', null],
  ];
  for (const [label, request] of refused) {
    const answer = await ask(request);
    assert.equal(answer.status, 400, `${label}: ${answer.body}`);
    assert.match(answer.body, /^TEST-enrollment-request-refused:/, label);
  }
  assert.throws(() => node.seedFixtureEnrollment({ participantClaim: null, entries: [] }), { message: 'TEST-enrollment-seed:participantClaim' });
  assert.throws(() => node.seedFixtureEnrollment({ participantClaim: '', entries: [] }), { message: 'TEST-enrollment-seed:participantClaim' });
  assert.equal(node.chainWrites(), 0);
});

test('arm `cutOnBroadcast` on a synthetic test-only broadcast and prove its one callback sees persisted application before the HTTP answer; removing the cut fails, and the adoption\'s write count remains zero', async (t) => {
  const directory = privateDirectory(t), stateFile = join(directory, 'chain.json');
  const node = await startHttpsCliFixtureNode({ directory, stateFile });
  t.after(() => node.close());
  const broadcast = (label, nonce) => {
    const transaction = { hash: sha256Hex(label), content: { nonce, timestamp: 0 } };
    return { transaction, body: { method: 'execute', params: [{ extra: 'broadcastTx', data: { response: { data: { transaction } } } }] } };
  };
  const seen = [];
  let answered = false;
  node.cutOnBroadcast(async () => {
    seen.push({ applied: JSON.parse(readFileSync(stateFile, 'utf8')).applied.map((tx) => tx.hash), answered });
  });
  const first = broadcast('TEST synthetic broadcast', 1);
  const reply = await post(node, first.body);
  answered = true;
  assert.equal(reply.status, 200);
  assert.deepEqual(seen, [{ applied: [first.transaction.hash], answered: false }], 'one callback, after the node saved the application and before the answer');
  const second = broadcast('TEST later broadcast', 2);
  assert.equal((await post(node, second.body)).status, 200);
  assert.equal(seen.length, 1, 'the cut runs for the next broadcast only');
  assert.equal(node.chainWrites(), 2);
  assert.deepEqual(node.reads(), [], 'a broadcast is a write, not a read');
});

test('a broadcast transaction closes its block at the first whole second at or after its timestamp and is answered only then; one stamped on a whole second closes at it', async (t) => {
  const directory = privateDirectory(t);
  const node = await startHttpsCliFixtureNode({ directory, stateFile: join(directory, 'chain.json') });
  t.after(() => node.close());
  const wholeSecond = Math.floor(Date.now() / 1000) + 10;
  const broadcastAt = async (label, nonce, timestamp) => {
    const transaction = { hash: sha256Hex(label), content: { nonce, timestamp } }, started = Date.now();
    const reply = await post(node, { method: 'execute', params: [{ extra: 'broadcastTx', data: { response: { data: { transaction } } } }] });
    return { status: reply.status, answeredAfterMs: Date.now() - started };
  };
  const blockTime = async (blockNumber) => (await nodeCall(node, 'getBlockByNumber', { blockNumber })).response.content.timestamp;

  const part = await broadcastAt('TEST part of a second', 1, wholeSecond * 1000 + 250);
  assert.equal(part.status, 200);
  assert.ok(part.answeredAfterMs >= 700, `answered after ${part.answeredAfterMs} ms, before the block's second`);
  assert.equal(await blockTime(1), wholeSecond + 1);

  const exact = await broadcastAt('TEST whole second', 2, (wholeSecond + 5) * 1000);
  assert.equal(exact.status, 200);
  assert.ok(exact.answeredAfterMs < 700, `answered after ${exact.answeredAfterMs} ms, though its timestamp is a whole second`);
  assert.equal(await blockTime(2), wholeSecond + 5);
});

test('call `getNetworkInfo` through the fixture and assert `nodeVersion.version` equals the reviewed node build entry, with wrong or missing version failing', async (t) => {
  const directory = privateDirectory(t);
  const node = await startHttpsCliFixtureNode({ directory, stateFile: join(directory, 'chain.json') });
  t.after(() => node.close());
  const reviewed = QUALIFIED_NODE_BUILDS.find((build) => build.chainIdentity === RECORD.chainIdentity);
  const assertReviewedVersion = (reply) => assert.equal(reply?.response?.nodeVersion?.version, reviewed.reportedVersion, 'the node reports the reviewed build');
  const reply = await (await post(node, { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] })).json();
  assert.equal(reply.result, 200);
  assertReviewedVersion(reply);
  assert.deepEqual(node.reads(), ['getNetworkInfo']);
  assert.throws(() => assertReviewedVersion({ ...reply, response: { ...reply.response, nodeVersion: { version: `${reviewed.reportedVersion}-other` } } }), assert.AssertionError);
  const missing = { ...reply.response };
  delete missing.nodeVersion;
  assert.throws(() => assertReviewedVersion({ ...reply, response: missing }), assert.AssertionError);
});

test('`startFromUnit({dryRun:true})` maps the packed unit\'s one `ExecStart`, absolute Node path, app and data paths and `UMask=0077` to an exact returned argv, environment and umask; removing the mapping fails without spawning seller `start`', async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), dataDirectory = join(work, 'data');
  const unitText = readFileSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'templates', 'dacs-seller.service'), 'utf8');
  const loader = cliFixtureLoader({ app, work, allowedPorts: [], nodeCa: join(work, 'node-cert.pem') });
  const unit = { app, work, dataDirectory, loader, dryRun: true };
  assert.deepEqual(await startFromUnit({ ...unit, unitText }), {
    argv: ['/bin/sh', '-c', 'umask 0077; exec "$@"', 'sh', realpathSync(process.execPath), installedBin(app), 'start', '--data-dir', dataDirectory],
    env: { PATH: process.env.PATH, TMPDIR: work, NODE_OPTIONS: loader.env.NODE_OPTIONS, DACS_SELLER_APP: app, NODE_EXTRA_CA_CERTS: join(work, 'node-cert.pem') },
    umask: '0077',
  });
  const execStart = /^ExecStart=.*$/m.exec(unitText)[0];
  const unmappable = {
    'TEST-unit-mapping:ExecStart': unitText.replace(execStart, `${execStart}\n${execStart}`),
    'TEST-unit-mapping:UMask': unitText.replace(/^UMask=.*\n/m, ''),
    'TEST-unit-mapping:/srv/dacs-seller': unitText.replace(execStart, execStart.replace('/var/lib/dacs-seller', '/srv/dacs-seller')),
    'TEST-unit-mapping:<other-path>': unitText.replace(execStart, execStart.replace('<node-path>', '<other-path>')),
  };
  for (const [message, text] of Object.entries(unmappable)) await assert.rejects(startFromUnit({ ...unit, unitText: text }), { message });
  assert.equal(existsSync(dataDirectory), false, 'no seller ran');
});

test('the seller child runs as this user unless every disposable-runner gate holds, reaches the seller account only through sudo on a staged copy, imports only Node builtins statically, refuses a request outside its protocol, and stages a fresh key that the installed init keeps', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t);
  const gates = { DACS_SELLER_DISPOSABLE_RUNNER: '1', CI: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
  for (const name of Object.keys(gates)) assert.equal(sellerChildMode({ ...gates, [name]: undefined }), 'same-user', `${name} missing`);

  const loader = cliFixtureLoader({ app, work, allowedPorts: [], nodeCa: undefined });
  const input = { dataDirectory: join(work, 'data'), listingId: 'TEST-listing' };
  const sameUser = await runSellerUserChild({ operation: 'inspectSellerState', input, env: loader.env, mode: 'same-user', dryRun: true });
  assert.deepEqual(sameUser, { argv: [process.execPath, SELLER_CHILD, 'inspectSellerState'], env: { PATH: process.env.PATH, ...loader.env }, stdin: JSON.stringify(input) });
  const runnerTemp = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = work;
  t.after(() => { if (runnerTemp === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = runnerTemp; });
  const staged = join(work, 'dacs-seller-user-child', 'seller-user-child.mjs');
  const sellerUser = await runSellerUserChild({ operation: 'inspectSellerState', input, env: loader.env, mode: 'seller-user', dryRun: true });
  assert.deepEqual(sellerUser.argv, ['sudo', '-n', '-u', 'dacs-seller', process.execPath, staged, 'inspectSellerState']);
  assert.equal(existsSync(staged), false, 'a dry run stages nothing');
  await assert.rejects(runSellerUserChild({ operation: 'inspectSellerState', input, env: loader.env, dryRun: true }), { message: 'TEST-seller-child:mode' });

  const staticImports = [...readFileSync(SELLER_CHILD, 'utf8').matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
  assert.ok(staticImports.length > 0 && staticImports.every((specifier) => specifier.startsWith('node:')), staticImports.join(', '));

  const child = (args, stdin) => spawnSync(process.execPath, [SELLER_CHILD, ...args], { cwd: work, env: { PATH: process.env.PATH, DACS_SELLER_APP: app }, input: stdin, encoding: 'utf8', timeout: 60_000 });
  const refusals = {
    'TEST-seller-child:argv': child(['inspectSellerState', 'extra'], JSON.stringify(input)),
    'TEST-seller-child:input-fields': child(['inspectSellerState'], JSON.stringify({ ...input, extra: true })),
    'TEST-seller-child:input-malformed': child(['inspectSellerState'], '{'),
    'TEST-seller-child:input-too-large': child(['inspectSellerState'], JSON.stringify({ ...input, listingId: 'x'.repeat(64 * 1024) })),
  };
  for (const [refusal, result] of Object.entries(refusals)) assert.deepEqual([result.status, JSON.parse(result.stdout)], [2, { refusal }], refusal);

  await assert.rejects(runSellerUserChild({ operation: 'stageAdoptedKey', input: { dataDirectory: join(work, 'absent') }, env: loader.env, mode: 'same-user' }),
    { code: 'TEST-seller-child:data-directory-missing', field: 'dataDirectory' });
  const dataDirectory = privateDirectory(t, join(work, 'adopted'));
  const stagedKey = await runSellerUserChild({ operation: 'stageAdoptedKey', input: { dataDirectory }, env: loader.env, mode: 'same-user' });
  assert.equal(stagedKey.keyStat.mode, 0o600);
  assert.match(stagedKey.claim, /^did:demos:agent:[0-9a-f]{64}$/);
  const init = await runInstalledBin({ app, work, loader, args: ['init', '--data-dir', dataDirectory] });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(init.stdout, `claim: ${stagedKey.claim}\naddress: ${stagedKey.address}\n`, 'init keeps the staged key');
});

// What the installed `start` reads to confirm its adopted Listing before the host binds: the passive reader's genesis check,
// storage program at its known address, CREATE transaction, its status, node build, the block that includes the CREATE and the status
// once more, then the exact-name search for a second program of the same owner.
const START_CONFIRMATION_READS = ['getBlockByNumber', 'GET /storage-program/', 'getTxByHash', 'getTransactionStatus', 'getNetworkInfo', 'getBlockByNumber', 'getTransactionStatus', 'searchStoragePrograms'];
const LOCK_FILE = 'seller-state.lock';
const INSTALLED_SELLER = ['node_modules', '@kynesyslabs', 'dacs-seller'];
const QUALIFICATION_MODULE = [...INSTALLED_SELLER, 'src', 'devnet-demo', 'deployment-qualification.mjs'];
const PACKAGED_RECORDS = [...INSTALLED_SELLER, 'vectors', 'testnet-records'];
const RECORD_FILE_NAMES = { record: 'deployment-record.json', digest: 'deployment.sha256', key: 'deployer-public-key.json' };
const installedUrl = (app, segments) => pathToFileURL(realpathSync(join(app, ...segments))).href;

// A loader for the `start` children of a world in `directory`, writing its transcript in its own new directory `label`.
function startLoader(directory, label, { app, node, nodeCa, fixtureRecord }) {
  const work = join(directory, label);
  mkdirSync(work, { mode: 0o700 });
  return { work, loader: cliFixtureLoader({ app, work, allowedPorts: [portOf(node)], nodeCa, fixtureRecord }) };
}

// GET `path` from the listener at `url` with the given Host (fetch cannot set Host): `{ status, body }`, the body parsed.
const listenerGet = (url, path, host = new URL(PUBLIC_ORIGIN).host) => new Promise((resolve, reject) => {
  const sent = httpRequest(new URL(path, url), { headers: { host } }, (reply) => {
    const chunks = [];
    reply.on('data', (chunk) => chunks.push(chunk));
    reply.on('error', reject);
    reply.on('end', () => resolve({ status: reply.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
  });
  sent.on('error', reject);
  sent.end();
});

// The child's one refusal line on stderr, parsed.
const refusalLine = (started) => JSON.parse(started.output().stderr.split('\n').findLast((line) => line.startsWith('{')));

// The three packaged record files of the install at `app`, by name.
const packagedRecordBytes = (app) => Object.fromEntries(Object.values(RECORD_FILE_NAMES).map((name) => [name, readFileSync(join(app, ...PACKAGED_RECORDS, name))]));

// A private install in `directory` whose seller package is a copy of `app`'s and whose every other package links to `app`'s,
// with `files` (packaged record file name to bytes) written over the copy's records. The copy's modules stay as shipped.
function installCopy(app, directory, files) {
  const modules = join(directory, 'node_modules'), scope = join(modules, '@kynesyslabs');
  mkdirSync(scope, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(join(app, 'node_modules')).filter((entry) => entry !== '@kynesyslabs')) symlinkSync(join(app, 'node_modules', name), join(modules, name));
  for (const name of readdirSync(join(app, 'node_modules', '@kynesyslabs')).filter((entry) => entry !== 'dacs-seller')) symlinkSync(join(app, 'node_modules', '@kynesyslabs', name), join(scope, name));
  cpSync(realpathSync(join(app, ...INSTALLED_SELLER)), join(scope, 'dacs-seller'), { recursive: true });
  copyFileSync(join(app, 'package.json'), join(directory, 'package.json'));
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(directory, ...PACKAGED_RECORDS, name), bytes);
  assert.deepEqual(readFileSync(join(directory, ...QUALIFICATION_MODULE)), readFileSync(join(app, ...QUALIFICATION_MODULE)), 'the copy keeps the shipped pins');
  return directory;
}

// Runs the copied install's `start` on `world` under the guard-only loader with the node's CA trusted, and checks that it refuses
// deployment_unqualified before the lock, a node read, a write or a listener.
async function assertCopiedStartRefused(defer, { copy, directory, label, prepared }) {
  const { node, world } = prepared;
  const { work, loader } = startLoader(directory, label, { app: copy, node, nodeCa: node.caFile });
  const readsBefore = node.reads().length;
  const started = await launchUnitStart({ app: copy, work, dataDirectory: world.dataDirectory, loader });
  defer(() => started.stop());
  assert.deepEqual([started.url, (await started.exit).status, refusalLine(started).code], [null, 1, 'deployment_unqualified'], label);
  assert.deepEqual([existsSync(join(world.dataDirectory, LOCK_FILE)), node.reads().length, node.chainWrites()], [false, readsBefore, 0], label);
}

test('installed `start` loads the test-only signed record and reaches the HTTPS fixture with trusted CA and approved genesis; the shipped pins refuse fixture record bytes at the packaged paths before listener startup', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), defer = closeInReverse(t);
  const shippedRecords = packagedRecordBytes(app);

  // Trusted CA, approved chain and the fixture record: start confirms its adopted Listing over the node, then serves readiness.
  const accepted = await prepareStartWorld({ app, directory: join(work, 'accepted'), defer, publicOrigin: PUBLIC_ORIGIN });
  const { node, world, fixtureRecord } = accepted;
  const trusted = startLoader(join(work, 'accepted'), 'start', { app, node, nodeCa: node.caFile, fixtureRecord });
  const before = node.reads().length;
  const started = await launchUnitStart({ app, work: trusted.work, dataDirectory: world.dataDirectory, loader: trusted.loader });
  defer(() => started.stop());
  assert.equal(started.url, `http://127.0.0.1:${accepted.listenerPort}`, started.output().stderr);
  const reads = readNames(node.reads().slice(before));
  assert.deepEqual(reads.slice(0, START_CONFIRMATION_READS.length), START_CONFIRMATION_READS);
  assert.ok(reads.slice(START_CONFIRMATION_READS.length).every((read) => read === 'getBlockByNumber'), 'later reads only observe the chain identity');
  assert.deepEqual(await listenerGet(started.url, '/ready'), { status: 200, body: { ready: true, causes: [] } });
  assert.equal(node.chainWrites(), 0);
  assert.deepEqual(await started.stop(), { status: 0, signal: null });
  // The start child ran exactly the guard and the record-pinned qualification module substituted (the shipped purchase hold already
  // admits, so its source is served as it is), and connected only to the node's port, looking up nothing but its own listener's IP
  // literal (the trap writes these as it exits).
  const { moduleSubstitutions, connections } = trusted.loader.transcript(), [{ pid: startPid }] = moduleSubstitutions;
  assert.deepEqual(moduleSubstitutions.map((record) => record.url).sort(),
    [installedGuardUrl(app), installedUrl(app, QUALIFICATION_MODULE)].sort());
  assert.ok(moduleSubstitutions.every((record) => record.pid === startPid) && connections.every((record) => record.pid === startPid), 'one start child');
  assert.deepEqual(new Set(connectionsOf(trusted.loader, startPid).map(canonicalize)), new Set([canonicalize({ call: 'net.Socket.connect', admitted: true, host: '127.0.0.1', port: portOf(node) }),
    canonicalize({ call: 'dns.lookup', admitted: true, hostname: '127.0.0.1' })]));

  // No trusted CA, or another node's: start stops at TLS, before any node read, with no write and no listener.
  const otherCertificate = await startHttpsCliFixtureNode({ directory: privateDirectory(t, join(work, 'other-certificate')), stateFile: join(work, 'other-certificate', 'chain.json') });
  defer(() => otherCertificate.close());
  for (const [label, nodeCa] of [['no-ca', undefined], ['another-ca', otherCertificate.caFile]]) {
    const variant = await prepareStartWorld({ app, directory: join(work, label), defer, publicOrigin: PUBLIC_ORIGIN });
    const untrusted = startLoader(join(work, label), 'start', { app, node: variant.node, nodeCa, fixtureRecord: variant.fixtureRecord });
    const readsBefore = variant.node.reads().length;
    const refused = await launchUnitStart({ app, work: untrusted.work, dataDirectory: variant.world.dataDirectory, loader: untrusted.loader });
    defer(() => refused.stop());
    assert.deepEqual([refused.url, (await refused.exit).status, refusalLine(refused)], [null, 1, { code: 'listing_publication_unconfirmed', detail: 'read-failed' }], label);
    assert.deepEqual([variant.node.reads().length, variant.node.chainWrites()], [readsBefore, 0], label);
    assert.ok(untrusted.loader.transcript().connections.some((record) => record.admitted && record.port === portOf(variant.node)), `${label}: the TLS connection was made`);
  }

  // The same chain state behind a node that answers another genesis: start refuses its Listing read before any Listing read.
  const moved = await prepareStartWorld({ app, directory: join(work, 'other-genesis'), defer, publicOrigin: PUBLIC_ORIGIN });
  await moved.node.close();
  const restartedDirectory = privateDirectory(t, join(work, 'other-genesis', 'restarted'));
  const restarted = await startHttpsCliFixtureNode({ directory: restartedDirectory, stateFile: join(work, 'other-genesis', 'chain.json'), genesisHash: OTHER_GENESIS });
  defer(() => restarted.close());
  const restartedRecord = makeFixtureDeploymentRecord({ rpcUrl: restarted.rpcUrl, now: Date.now(), directory: join(restartedDirectory, 'deployment-record') });
  const otherChain = startLoader(restartedDirectory, 'start', { app, node: restarted, nodeCa: restarted.caFile, fixtureRecord: restartedRecord });
  await configureSellerStart({ world: moved.world, loader: otherChain.loader, listenerPort: moved.listenerPort, rpcUrl: restarted.rpcUrl });
  const wrongChain = await launchUnitStart({ app, work: otherChain.work, dataDirectory: moved.world.dataDirectory, loader: otherChain.loader });
  defer(() => wrongChain.stop());
  assert.deepEqual([wrongChain.url, (await wrongChain.exit).status, refusalLine(wrongChain)], [null, 1, { code: 'listing_publication_unconfirmed', detail: 'read-failed' }]);
  assert.deepEqual([restarted.reads(), restarted.chainWrites()], [['getBlockByNumber'], 0], 'only the genesis was read');

  // The fixture record's exact bytes, digest and key at the packaged paths of an install that keeps the shipped pins are refused.
  const fixtureBytes = { [RECORD_FILE_NAMES.record]: fixtureRecord.recordBytes, [RECORD_FILE_NAMES.digest]: fixtureRecord.digest,
    [RECORD_FILE_NAMES.key]: JSON.stringify(fixtureRecord.publicKeyHex) };
  const copy = installCopy(app, privateDirectory(t, join(work, 'install-fixture-bytes')), fixtureBytes);
  await assertCopiedStartRefused(defer, { copy, directory: join(work, 'accepted'), label: 'start-fixture-bytes', prepared: accepted });
  const { readPackagedDeploymentRecord } = await import(pathToFileURL(join(copy, ...QUALIFICATION_MODULE)).href);
  await assert.rejects(readPackagedDeploymentRecord(), { code: 'deployment_unqualified', details: 'node_build_unverified' });
  assert.deepEqual(packagedRecordBytes(app), shippedRecords, 'the prepared install keeps its records');
  for (const name of Object.values(RECORD_FILE_NAMES)) assert.deepEqual(shippedRecords[name], readFileSync(new URL(`../vectors/testnet-records/${name}`, import.meta.url)));
  assert.deepEqual(readFileSync(join(app, ...INSTALLED_SELLER, 'templates', 'dacs-seller.service')), readFileSync(new URL('../templates/dacs-seller.service', import.meta.url)));
});

test('an install whose packaged deployment digest alone, or deployer key alone, is not the pinned one refuses `start` with deployment_unqualified before the lock, a node read or a listener', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), defer = closeInReverse(t);
  const prepared = await prepareStartWorld({ app, directory: join(work, 'world'), defer, publicOrigin: PUBLIC_ORIGIN });
  const changed = { 'digest-only': { [RECORD_FILE_NAMES.digest]: sha256Hex('TEST another deployment record') },
    'key-only': { [RECORD_FILE_NAMES.key]: JSON.stringify(sha256Hex('TEST another deployer key')) } };
  for (const [label, files] of Object.entries(changed)) {
    const copy = installCopy(app, privateDirectory(t, join(work, `install-${label}`)), files);
    await assertCopiedStartRefused(defer, { copy, directory: join(work, 'world'), label, prepared });
  }
});

test('installed `start` refuses absent receipt fee ceilings as incomplete and a pay-only or anchor-only pair as invalid, as the parser does, before the lock, a node read or a listener', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), defer = closeInReverse(t);
  const { node, world, listenerPort, fixtureRecord } = await prepareStartWorld({ app, directory: join(work, 'world'), defer, publicOrigin: PUBLIC_ORIGIN });
  const { payFeeCeilingOs, anchorFeeCeilingOs } = FIXTURE_START_CEILINGS;
  const startConfig = { ...world.config, listener: { ...world.config.listener, port: listenerPort }, enrollmentAttestationKey: FIXTURE_ENROLLMENT_KEY };
  const variants = { absent: [startConfig, 'seller_config_incomplete'], 'pay-only': [{ ...startConfig, receiptFeeCeilings: { payFeeCeilingOs } }, 'seller_config_invalid'],
    'anchor-only': [{ ...startConfig, receiptFeeCeilings: { anchorFeeCeilingOs } }, 'seller_config_invalid'] };
  const writer = cliFixtureLoader({ app, work, allowedPorts: [] });
  const keyPath = join(world.dataDirectory, 'seller-key.json'), heldKeyPath = `${keyPath}.held`;
  for (const [label, [config, code]] of Object.entries(variants)) {
    await runSellerUserChild({ operation: 'writeSellerConfig', input: { dataDirectory: world.dataDirectory, config }, env: writer.env, mode: 'same-user' });
    let expected;
    try { sellerReceiptFeeCeilings(parseSellerConfig(readFileSync(join(world.dataDirectory, 'seller.json')))); } catch (error) { expected = { code: error.code, field: error.field }; }
    assert.equal(expected?.code, code, label);
    assert.equal(expected.field, label === 'absent' ? 'receiptFeeCeilings.payFeeCeilingOs,receiptFeeCeilings.anchorFeeCeilingOs' : 'receiptFeeCeilings', label);
    const { work: startWork, loader } = startLoader(join(work, 'world'), `start-${label}`, { app, node, nodeCa: node.caFile, fixtureRecord });
    const readsBefore = node.reads().length;
    // The seller key is moved away while start runs: a start that opened it before refusing the config would refuse for the key instead.
    renameSync(keyPath, heldKeyPath);
    let refused;
    try {
      refused = await launchUnitStart({ app, work: startWork, dataDirectory: world.dataDirectory, loader });
      defer(() => refused.stop());
      assert.deepEqual([refused.url, (await refused.exit).status, refusalLine(refused)], [null, 1, expected], label);
    } finally { renameSync(heldKeyPath, keyPath); }
    assert.deepEqual([existsSync(join(world.dataDirectory, LOCK_FILE)), node.reads().length, node.chainWrites()], [false, readsBefore, 0], label);
    // No HTTPS or other connection was attempted (the trap writes its calls as the child exits), and nothing listens for readiness.
    assert.deepEqual(loader.transcript().connections, [], `${label}: no connection`);
    await assert.rejects(new Promise((resolve, reject) => connect(listenerPort, '127.0.0.1').on('connect', resolve).on('error', reject)), { code: 'ECONNREFUSED' }, `${label}: no listener`);
  }
});

// A child under `loader` that imports the installed qualification module (which the loader pins to its fixture record) and runs
// the qualification read a native write makes, over one read-only connection it opens to `rpcUrl` and closes once. It prints
// `{ stage, connectionId, current, refusal, closes, closed, closeError }`.
function runQualificationProbe({ app, work, loader, rpcUrl, sellerClaim }) {
  const sellerRoot = `${pathToFileURL(realpathSync(join(app, ...INSTALLED_SELLER))).href}/`;
  const source = `import { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { createNodeTransportOwner, createQualificationObserverSource } from '@kynesyslabs/dacs-client/node-wallet';
const seller = (path) => import(new URL(path, ${JSON.stringify(sellerRoot)}).href);
const [{ SELLER_TRANSPORT_AUTHORITY }, { createNodeAuthorityReader }, qualification] = await Promise.all([seller('src/devnet-demo/connection-authority.mjs'),
  seller('src/devnet-demo/seller-wallet-session.mjs'), seller('src/devnet-demo/deployment-qualification.mjs')]);
const clock = { now: () => Date.now() }, signal = AbortSignal.timeout(60000), report = { closes: 0 };
const owner = createNodeTransportOwner({ endpoint: ${JSON.stringify(rpcUrl)}, transportAuthority: SELLER_TRANSPORT_AUTHORITY, fetchImpl: globalThis.fetch });
try {
  const { connectionAuthority } = createNodeAuthorityReader({ owner, claim: () => ${JSON.stringify(sellerClaim)} });
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(), readAuthority: connectionAuthority });
  const { observer, source, currentLocal } = await createQualificationObserverSource({ owner, binding, clock });
  report.stage = 'qualification';
  const recordBytes = await qualification.readPackagedDeploymentRecord({ signal });
  const readDeploymentEvidence = qualification.createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: 2592000000, clock });
  report.connectionId = await qualification.assertQualifiedDeployment({ phase: 'publish', binding, currentLocal, observer, readDeploymentEvidence, source, clock, signal });
  report.current = owner.currentLocal().connectionId;
} catch (error) { report.refusal = { code: error.code, details: error.details ?? null, message: error.message }; } finally {
  report.closes += 1;
  try { await owner.close(); } catch (error) { report.closeError = error.message; }
  try { owner.currentLocal(); report.closed = false; } catch (error) { report.closed = error.code; }
}
process.stdout.write(JSON.stringify(report));`;
  return new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', source], { cwd: app, env: childEnvironment(work, loader), timeout: 120_000 },
    (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(JSON.parse(stdout)))));
}

test('the installed qualification module, pinned to a test-only record, qualifies the fixture endpoint after the genesis and node build reads, refuses a valid record for another endpoint at the endpoint comparison and a node of another chain before any qualification read, and closes its one connection once in each case', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), defer = closeInReverse(t);
  const { node, world, fixtureRecord } = await prepareStartWorld({ app, directory: join(work, 'world'), defer, publicOrigin: PUBLIC_ORIGIN });
  const sellerClaim = world.listing.seller.identity.presentedBy;
  const probe = async (label, probeNode, record) => {
    const { work: probeWork, loader } = startLoader(join(work, 'world'), label, { app, node: probeNode, nodeCa: probeNode.caFile, fixtureRecord: record });
    const readsBefore = probeNode.reads().length;
    const report = await runQualificationProbe({ app, work: probeWork, loader, rpcUrl: probeNode.rpcUrl, sellerClaim });
    assert.deepEqual([report.closes, report.closed, report.closeError, probeNode.chainWrites()], [1, 'transport_closed', undefined, 0], `${label}: one close, no write`);
    return { report, reads: probeNode.reads().slice(readsBefore) };
  };

  const qualified = await probe('probe-fixture-endpoint', node, fixtureRecord);
  assert.equal(qualified.report.refusal, undefined, qualified.report.refusal?.message);
  assert.equal(qualified.report.connectionId, qualified.report.current);
  assert.ok(qualified.reads.includes('getBlockByNumber') && qualified.reads.at(-1) === 'getNetworkInfo', qualified.reads.join());

  // A valid record signed for another canonical root, against a fresh node: refused at the endpoint comparison.
  const freshDirectory = privateDirectory(t, join(work, 'fresh-node'));
  const fresh = await startHttpsCliFixtureNode({ directory: freshDirectory, stateFile: join(freshDirectory, 'chain.json') });
  defer(() => fresh.close());
  const elsewhere = makeFixtureDeploymentRecord({ rpcUrl: 'https://node.example.invalid/', now: Date.now(), directory: join(freshDirectory, 'deployment-record') });
  const unqualified = await probe('probe-another-endpoint', fresh, elsewhere);
  assert.deepEqual([unqualified.report.stage, unqualified.report.refusal.code, unqualified.report.refusal.details], ['qualification', 'deployment_unqualified', 'node_build_unverified']);
  assert.match(unqualified.report.refusal.message, /another endpoint/);

  // A node answering another genesis: the binding is refused while it is built, before the qualification read.
  const otherDirectory = privateDirectory(t, join(work, 'other-genesis'));
  const other = await startHttpsCliFixtureNode({ directory: otherDirectory, stateFile: join(otherDirectory, 'chain.json'), genesisHash: OTHER_GENESIS });
  defer(() => other.close());
  const otherRecord = makeFixtureDeploymentRecord({ rpcUrl: other.rpcUrl, now: Date.now(), directory: join(otherDirectory, 'deployment-record') });
  const unbound = await probe('probe-another-chain', other, otherRecord);
  assert.equal(unbound.report.stage, undefined);
  assert.equal(typeof unbound.report.refusal.code, 'string');
  assert.ok(!unbound.reads.includes('getNetworkInfo'), unbound.reads.join());
});

// The bytes a reader that opened a file earlier reads through its descriptor now.
function readOpened(handle) {
  const bytes = Buffer.alloc(fstatSync(handle).size);
  readSync(handle, bytes, 0, bytes.length, 0);
  return bytes;
}

test('`rewriteSellerStartConfig` through the seller child sets the enrollment key and both fee ceilings, keeps every other member, replaces seller.json atomically with mode 0600 while a reader reads it, and refuses a missing directory, a non-private file, a malformed key, a malformed ceiling pair or a pair the parser refuses with no change to the file', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), defer = closeInReverse(t);
  const node = await startHttpsCliFixtureNode({ directory: work, stateFile: join(work, 'chain.json') });
  defer(() => node.close());
  const loader = cliFixtureLoader({ app, work, allowedPorts: [portOf(node)], nodeCa: node.caFile });
  const world = await preparePrepublicationSeller({ app, work, fixtureNode: node, loader, publicOrigin: PUBLIC_ORIGIN });
  defer(() => world.close());
  const configPath = join(world.dataDirectory, 'seller.json'), oldBytes = readFileSync(configPath), oldInode = statSync(configPath).ino;
  const rewrite = (fields) => rewriteSellerStartConfig({ app, work, dataDirectory: world.dataDirectory, loader, enrollmentAttestationKey: FIXTURE_ENROLLMENT_KEY,
    receiptFeeCeilings: FIXTURE_START_CEILINGS, ...fields });

  // A reader that opened the file before, and one that reads it over and over during the rewrite, see only whole files.
  const opened = openSync(configPath, 'r');
  defer(() => closeSync(opened));
  const seen = [];
  let rewriting = true;
  const polling = (async () => { while (rewriting) { seen.push(readFileSync(configPath)); await new Promise(setImmediate); } })();
  const rewritten = await rewrite({}).finally(() => { rewriting = false; });
  await polling;
  const newBytes = readFileSync(configPath);
  assert.deepEqual(rewritten, { configPath, mode: 0o600, config: { ...world.config, enrollmentAttestationKey: FIXTURE_ENROLLMENT_KEY, receiptFeeCeilings: { ...FIXTURE_START_CEILINGS } } });
  assert.deepEqual([JSON.parse(newBytes), statSync(configPath).mode & 0o777], [rewritten.config, 0o600]);
  assert.ok(seen.length > 0 && seen.every((bytes) => bytes.equals(oldBytes) || bytes.equals(newBytes)), 'a concurrent reader saw only the whole old or new file');
  assert.deepEqual([readOpened(opened), statSync(configPath).ino !== oldInode], [oldBytes, true], 'the old file was replaced, not written in place');
  assert.deepEqual(readdirSync(world.dataDirectory).filter((name) => name.startsWith('seller.json.')), [], 'no candidate is left');
  // The same checks catch a write in place: the earlier reader sees the new bytes and the file keeps its inode.
  const openedBefore = openSync(configPath, 'r'), inode = statSync(configPath).ino;
  writeFileSync(configPath, `${newBytes.toString('utf8')} `);
  assert.deepEqual([readOpened(openedBefore).equals(newBytes), statSync(configPath).ino === inode], [false, true]);
  closeSync(openedBefore);

  const refusals = [
    [{ dataDirectory: join(work, 'absent') }, { code: 'fixture_start_config_unavailable' }],
    [{ enrollmentAttestationKey: 'TEST-not-a-key' }, { code: 'fixture_start_config_invalid', field: 'enrollmentAttestationKey' }],
    [{ receiptFeeCeilings: { payFeeCeilingOs: '1.5', anchorFeeCeilingOs: '1' } }, { code: 'fixture_start_config_invalid', field: 'receiptFeeCeilings' }],
    [{ receiptFeeCeilings: { ...FIXTURE_START_CEILINGS, payFeeCeilingOs: '0' } }, { code: 'seller_config_invalid', field: 'receiptFeeCeilings' }],
  ];
  const unchanged = (label, bytes, mode) => assert.deepEqual([readFileSync(configPath), statSync(configPath).mode & 0o777,
    readdirSync(world.dataDirectory).filter((name) => name.startsWith('seller.json.'))], [bytes, mode, []], label);
  for (const [fields, refusal] of refusals) {
    const before = readFileSync(configPath);
    await assert.rejects(rewrite(fields), refusal);
    unchanged(refusal.code, before, 0o600);
  }
  chmodSync(configPath, 0o644);
  const shared = readFileSync(configPath);
  await assert.rejects(rewrite({}), { code: 'fixture_start_config_unavailable', field: 'seller.json' });
  unchanged('non-private', shared, 0o644);
});

test('the installed purchase hold is served admitted over either shipped declaration and refused for any other text', () => {
  const admitted = "export const PURCHASE_ADMISSION = 'testnet-tp1';";
  for (const declaration of ["export const PURCHASE_ADMISSION = 'held';", admitted]) {
    assert.equal(admittedPurchaseHoldSource(`// fixture\n${declaration}\n`), `// fixture\n${admitted}\n`);
  }
  for (const source of ['', "// fixture\nexport const PURCHASE_ADMISSION = 'on';\n", `// fixture\n${admitted}\n${admitted}\n`, `// fixture\n${admitted}\nexport const PURCHASE_ADMISSION = 'held';\n`]) {
    assert.throws(() => admittedPurchaseHoldSource(source), /TEST-cli-fixture-loader:purchase-hold-source:declaration/);
  }
});

test('closeInReverse runs every closer once after the test, last added first, and reports a failed close instead of losing it', async () => {
  let afterTest;
  const defer = closeInReverse({ after: (hook) => { afterTest = hook; } });
  const closed = [];
  defer(() => closed.push('node'));
  defer(() => { closed.push('world'); throw new Error('TEST world close failed'); });
  defer(async () => closed.push('start child'));
  await assert.rejects(afterTest(), (error) => error instanceof AggregateError && error.errors.map(({ message }) => message).join() === 'TEST world close failed');
  assert.deepEqual(closed, ['start child', 'world', 'node']);
});
