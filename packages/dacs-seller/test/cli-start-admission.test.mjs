// The testnet admission `start` wraps around the session admission. Rows read the Listing back for real, through the production
// passive reader over the CLI start world's fixture node holding the seller's signed CREATE, and decide admission with the core's
// own revocation check (listingRevocationProblem: null admits, 409 revoked, 503 unavailable). The revoked and production rows use
// the kit's real chain readers over a source serving the seller's signed revocation marker. Three rows also load a changed copy
// of the wrapper and require their own assertions to fail under it. The rows "through the bin" run the shipped bin from a test
// copy of the package in a child (helpers/cli-start-child.mjs), whose finalized production port reads the fixture node over
// HTTPS; a buyer in this process sends the context request, and the changed wrapper goes into a second copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalize, contentHash, encodeAddressSegment, logicalToStorageProgramName, sha256Hex, signComponentArtifact } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD as RECORD } from '@kynesyslabs/dacs/wire';
import { nodeInclusionAnswer, nodeStorageAnswer } from '../../../test/helpers/node-transaction-answer.mjs';

const { startWorld } = await import('./helpers/cli-start-world.mjs');
const { packageCopy, runStartChild, startChildWorld } = await import('./helpers/cli-start-child.mjs');
const { T0 } = await import('./helpers/seller-node-wallet-world.mjs');
const { buildStorageProgramCreatePayload, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { markerWorld } = await import('./helpers/revocation-marker-world.mjs');
const { NOW, protocolFixture } = await import('./helpers/protocol-fixture.mjs');
const { createTestnetAdmission } = await import('../src/cli/testnet-admission.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');
const { authenticatedListingReadback } = await import('../src/devnet-demo/listing.mjs');
const { listingRevocationProblem } = await import('../src/dacs/session-admission.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { SELLER_ISSUANCE_JOURNALS } = await import('../src/devnet-demo/operator-approval.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const binPath = fileURLToPath(new URL('../bin/dacs-seller.mjs', import.meta.url));
const WRAPPER_SOURCE = fileURLToPath(new URL('../src/cli/testnet-admission.mjs', import.meta.url));
const CHILD_TIMEOUT_MS = 60_000;
const JOB_ID = '01J8N4YV7YVYQ4DB7M8T4C7W0A';
// The node's answer for a marker whose name index it cannot find: one unavailable surface, exactly these keys and values.
const NAME_INDEX_MISS = Object.freeze({ kind: 'catalog', status: 'active', readStatus: 'unavailable', readFailureReason: 'name-index-miss' });
const PRODUCTION_CHAIN = 'f'.repeat(64);
const SESSION_METHODS = ['admit', 'resolveVetRecord', 'readVetAnchorReceipt', 'verifyVetAnchorReceipt', 'readRevocationMarker'];

const missAnswer = () => [{ ...NAME_INDEX_MISS }];

/** A stdout whose writes complete through their callback; `fail` makes each write call back with that error. */
function recordSink({ fail = null } = {}) {
  const sink = { lines: [], write(chunk, callback) { if (fail === null) sink.lines.push(String(chunk)); queueMicrotask(() => callback(fail)); return fail === null; } };
  return sink;
}

/** A session admission whose revocation read answers `answer()` and records each call's arguments; its other methods refuse. */
function sessionAdmissionAnswering(answer) {
  const calls = [];
  const refuse = (name) => () => { throw new Error(`TEST ${name} is not part of the revocation read`); };
  return { calls, admission: { ...Object.fromEntries(SESSION_METHODS.map((name) => [name, refuse(name)])),
    readRevocationSurfaces: async (...args) => { calls.push(args); return answer(); } } };
}

/** A passive reader over `world`'s fixture node that counts reads and lets `change(answer)` alter each answer. */
function countingReader(t, world, change = (answer) => answer) {
  const reader = createPassiveListingReader({ endpoint: world.endpoint, fetchImpl: world.node.fetch });
  t.after(() => reader.close());
  const counted = { reads: 0, readPublishedListing: async (query) => { counted.reads += 1; return change(await reader.readPublishedListing(query)); }, close: () => reader.close() };
  return counted;
}

/**
 * The wrapper made by `create` (createTestnetAdmission or a changed copy) over a start world's retained stage 5; `listing` replaces
 * the retained Listing the wrapper is pinned to.
 */
function testnetAdmission(world, { create = createTestnetAdmission, sessionAdmission, chainIdentity = RECORD.chainIdentity, observed = RECORD.chainIdentity, reader, stdout,
  listing = world.listing }) {
  const identityReads = [];
  const observeIdentity = async (limits) => { identityReads.push(limits); return observed; };
  const { logicalAddress, reference, signedProjection } = world.stage5;
  const admission = create({ sessionAdmission, chainIdentity, observeIdentity, reader, logicalAddress, listing, reference, signedProjection,
    endpoint: world.endpoint, stdout, now: () => NOW });
  return { admission, identityReads };
}

/** The core's revocation decision for `listing` through `admission`: null (admitted), or `{ status }`. */
async function admissionStatus(admission, listing, pin = listingPin(listing)) {
  const problem = await listingRevocationProblem(admission, { listing, listingPin: pin, jobId: JOB_ID, now: () => NOW });
  return problem === null ? null : problem.status;
}

/** createTestnetAdmission from a copy of the wrapper with `from` replaced by `to` once, removed after the test. */
async function changedWrapper(t, from, to) {
  const source = readFileSync(WRAPPER_SOURCE, 'utf8');
  assert.equal(source.split(from).length, 2, 'the wrapper holds the changed text once');
  const directory = mkdtempSync(join(packageDirectory, 'test', 'TEST-changed-wrapper-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const absolute = source.replace(from, to).replace(/from '(\.\.\/[^']+)'/g, (_, path) => `from '${new URL(path, pathToFileURL(WRAPPER_SOURCE)).href}'`);
  const file = join(directory, 'testnet-admission.mjs');
  writeFileSync(file, absolute);
  return (await import(pathToFileURL(file).href)).createTestnetAdmission;
}

test('a matching live Listing admits a testnet buyer when the port\'s own revocation read answers exactly `name-index-miss`, keeping the port\'s other five methods, with one readback and one admission record; an unverified-enrollment answer refuses the same buyer', async (t) => {
  const world = await startWorld(t);
  const { calls, admission: port } = sessionAdmissionAnswering(missAnswer);
  const reader = countingReader(t, world), stdout = recordSink();
  const { admission, identityReads } = testnetAdmission(world, { sessionAdmission: port, reader, stdout });
  for (const name of SESSION_METHODS) assert.equal(admission[name], port[name], `${name} is the port's own`);
  assert.ok(Object.isFrozen(admission));
  assert.equal(await admissionStatus(admission, world.listing), null, 'the buyer is admitted');
  assert.deepEqual(calls[0][0], { jobId: JOB_ID, listingPin: listingPin(world.listing) });
  assert.equal(calls[0][1].signal instanceof AbortSignal, true, 'the port read gets the caller\'s own limits');
  assert.deepEqual({ reads: reader.reads, records: stdout.lines.length, identityReads: identityReads.length }, { reads: 1, records: 1, identityReads: 1 });

  // The same buyer when the node's answer is anything but the exact miss: no readback, so admission stays unavailable.
  const unproven = sessionAdmissionAnswering(() => [{ ...NAME_INDEX_MISS, readFailureReason: 'enrollment_unverified' }]);
  const refused = testnetAdmission(world, { sessionAdmission: unproven.admission, reader: countingReader(t, world), stdout: recordSink() });
  assert.equal(await admissionStatus(refused.admission, world.listing), 503);
});

test('a node reporting any chain identity other than the pinned testnet identity refuses before testnet admission, even with a matching Listing', async (t) => {
  const world = await startWorld(t);
  const otherChain = sessionAdmissionAnswering(missAnswer), stdout = recordSink(), reader = countingReader(t, world);
  const observedElsewhere = testnetAdmission(world, { sessionAdmission: otherChain.admission, observed: PRODUCTION_CHAIN, reader, stdout });
  assert.equal(await admissionStatus(observedElsewhere.admission, world.listing), 503, 'the connection reads as another chain');
  assert.deepEqual({ reads: reader.reads, records: stdout.lines.length }, { reads: 0, records: 0 });

  // The node's authenticated receipt proof names another chain: the Listing itself still authenticates.
  const proofElsewhere = (answer) => {
    const proof = JSON.parse(Buffer.from(answer.receipt.evidence.value, 'base64url').toString('utf8'));
    const evidence = { ...answer.receipt.evidence, value: Buffer.from(canonicalize({ ...proof, chainIdentity: PRODUCTION_CHAIN })).toString('base64url') };
    return { ...answer, receipt: { ...answer.receipt, evidence } };
  };
  const receiptStdout = recordSink(), receiptReader = countingReader(t, world, proofElsewhere);
  const receiptElsewhere = testnetAdmission(world, { sessionAdmission: sessionAdmissionAnswering(missAnswer).admission, reader: receiptReader, stdout: receiptStdout });
  assert.equal(await admissionStatus(receiptElsewhere.admission, world.listing), 503, 'the receipt proof is for another chain');
  assert.deepEqual({ reads: receiptReader.reads, records: receiptStdout.lines.length }, { reads: 1, records: 0 });
});

test('every testnet admission logs the node endpoint, authenticated receipt height, exact Listing bytes and the hash of those bytes; a missing or invalid receipt height or failed log refuses', async (t) => {
  const world = await startWorld(t);
  const { logicalAddress, reference, signedProjection } = world.stage5;
  const expected = await authenticatedListingReadback({ reader: countingReader(t, world), logicalAddress, listing: world.listing, expectedReference: reference, signedProjection });
  const stdout = recordSink();
  const { admission } = testnetAdmission(world, { sessionAdmission: sessionAdmissionAnswering(missAnswer).admission, reader: countingReader(t, world), stdout });
  assert.equal(await admissionStatus(admission, world.listing), null);
  const listingCanonical = canonicalize(world.listing);
  assert.equal(stdout.lines.length, 1);
  assert.ok(stdout.lines[0].endsWith('\n'));
  assert.deepEqual(JSON.parse(stdout.lines[0]), { testnetListingAdmission: { endpoint: world.endpoint, blockHeight: expected.receipt.blockRef.height, listingCanonical,
    listingSha256: sha256Hex(Buffer.from(listingCanonical, 'utf8')) } });
  assert.match(expected.receipt.blockRef.height, /^[1-9][0-9]*$/);

  for (const height of [undefined, '0', '-1', '01', '1.5', 'abc', String(Number.MAX_SAFE_INTEGER + 2), 7]) {
    const withHeight = (answer) => ({ ...answer, receipt: { ...answer.receipt, blockRef: { ...answer.receipt.blockRef, height } } });
    const refusedStdout = recordSink();
    const refused = testnetAdmission(world, { sessionAdmission: sessionAdmissionAnswering(missAnswer).admission, reader: countingReader(t, world, withHeight), stdout: refusedStdout });
    assert.equal(await admissionStatus(refused.admission, world.listing), 503, `height ${height}`);
    assert.equal(refusedStdout.lines.length, 0, `height ${height}: no record`);
  }
  const failedLog = testnetAdmission(world, { sessionAdmission: sessionAdmissionAnswering(missAnswer).admission, reader: countingReader(t, world),
    stdout: recordSink({ fail: new Error('TEST the log write failed') }) });
  assert.equal(await admissionStatus(failedLog.admission, world.listing), 503, 'a failed log write refuses');
});

test('the live Listing exception refuses on a production chain and leaves the complete proof path and its fail-closed default in force', async (t) => {
  const world = await startWorld(t);
  const revoked = { kind: 'catalog', status: 'revoked', readStatus: 'ok', catalogObservedAt: 1 };
  const active = { kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: 1 };
  for (const [label, answer] of [['miss', missAnswer], ['revoked', () => [revoked]], ['active', () => [active]]]) {
    const { calls, admission: port } = sessionAdmissionAnswering(answer);
    const reader = countingReader(t, world), stdout = recordSink();
    const { admission, identityReads } = testnetAdmission(world, { sessionAdmission: port, chainIdentity: PRODUCTION_CHAIN, reader, stdout });
    assert.equal(admission, port, `${label}: the production chain keeps the port's own admission`);
    await admission.readRevocationSurfaces({ jobId: JOB_ID, listingPin: listingPin(world.listing) }, {});
    assert.deepEqual({ calls: calls.length, reads: reader.reads, records: stdout.lines.length, identityReads: identityReads.length }, { calls: 1, reads: 0, records: 0, identityReads: 0 }, label);
  }
  const { admission } = testnetAdmission(world, { sessionAdmission: sessionAdmissionAnswering(missAnswer).admission, chainIdentity: PRODUCTION_CHAIN,
    reader: countingReader(t, world), stdout: recordSink() });
  assert.equal(await admissionStatus(admission, world.listing), 503, 'the miss stays unavailable on production');
});

test('on testnet, over the kit\'s real revocation readers, an authenticated present revoked marker keeps its 409 with zero active catalog surfaces, no Listing readback and no admission record; treating it as active fails this test', async (t) => {
  const world = await startWorld(t), marker = await markerWorld(t);
  // The wrapper is pinned to the marker world's own Listing, so only the surface decides whether a readback starts.
  const { listing } = await protocolFixture();
  assert.deepEqual(listingPin(listing), marker.listingPin);
  const keepsRevoked = async (create) => {
    const reader = countingReader(t, world), stdout = recordSink();
    const { admission, identityReads } = testnetAdmission(world, { create, sessionAdmission: marker.readers().sessionAdmission, listing, reader, stdout });
    const surfaces = await admission.readRevocationSurfaces({ jobId: JOB_ID, listingPin: marker.listingPin }, {});
    assert.deepEqual(surfaces.map(({ status, readStatus }) => ({ status, readStatus })), [{ status: 'revoked', readStatus: 'ok' }]);
    assert.equal((await marker.coreCheck({ sessionAdmission: admission }))?.status, 409, 'the revoked marker refuses 409');
    assert.deepEqual({ identityReads: identityReads.length, reads: reader.reads, records: stdout.lines.length }, { identityReads: 0, reads: 0, records: 0 },
      'the testnet exception never started');
  };
  await keepsRevoked(createTestnetAdmission);
  const admitsAnyOne = await changedWrapper(t, 'if (!isNameIndexMiss(surfaces)) return surfaces;', 'if (!Array.isArray(surfaces) || surfaces.length !== 1) return surfaces;');
  await assert.rejects(keepsRevoked(admitsAnyOne), 'a wrapper that treats the revoked surface as a miss fails this row');
});

test('on testnet, an unavailable revocation result whose reason is not `name-index-miss` is returned unchanged and keeps its 503 with zero active catalog surfaces, no Listing readback and no admission record; treating it as active fails this test', async (t) => {
  const world = await startWorld(t);
  const answers = [
    ['a native address miss', () => [{ ...NAME_INDEX_MISS, readFailureReason: 'native-address-miss' }]],
    ['a read past its deadline', () => [{ ...NAME_INDEX_MISS, readFailureReason: 'TimeoutError' }]],
    ['an extra member', () => [{ ...NAME_INDEX_MISS, binding: null }]],
    ['two surfaces', () => [{ ...NAME_INDEX_MISS }, { ...NAME_INDEX_MISS }]],
  ];
  const staysUnavailable = async (create) => {
    for (const [label, answer] of answers) {
      const reader = countingReader(t, world), stdout = recordSink();
      const original = answer();
      const { admission } = testnetAdmission(world, { create, sessionAdmission: sessionAdmissionAnswering(() => original).admission, reader, stdout });
      assert.equal(await admission.readRevocationSurfaces({ jobId: JOB_ID, listingPin: listingPin(world.listing) }, {}), original, `${label}: the port's own answer`);
      assert.equal(await admissionStatus(admission, world.listing), 503, label);
      assert.deepEqual({ reads: reader.reads, records: stdout.lines.length }, { reads: 0, records: 0 }, label);
    }
  };
  await staysUnavailable(createTestnetAdmission);
  const admitsUnavailable = await changedWrapper(t, 'if (!isNameIndexMiss(surfaces)) return surfaces;', 'if (surfaces?.[0]?.readStatus !== \'unavailable\') return surfaces;');
  await assert.rejects(staysUnavailable(admitsUnavailable), 'a wrapper that admits any unavailable answer fails this row');
});

test('on testnet, changing only the query\'s full Listing pin keeps the unavailable answer with no active catalog surface and no admission record while the unchanged pin admits; deleting the pin comparison fails this row', async (t) => {
  const world = await startWorld(t);
  const refusesOtherPin = async (create) => {
    for (const change of [{ version: 2 }, { contentHash: 'c'.repeat(64) }, { listingId: 'TEST-other-listing' }]) {
      const pin = { ...listingPin(world.listing), ...change }, stdout = recordSink();
      const { admission } = testnetAdmission(world, { create, sessionAdmission: sessionAdmissionAnswering(missAnswer).admission, reader: countingReader(t, world), stdout });
      const surfaces = await admission.readRevocationSurfaces({ jobId: JOB_ID, listingPin: pin }, {});
      assert.deepEqual(surfaces, missAnswer(), `${JSON.stringify(change)}: no active surface`);
      assert.equal(stdout.lines.length, 0, `${JSON.stringify(change)}: no admission record`);
    }
    const control = testnetAdmission(world, { create, sessionAdmission: sessionAdmissionAnswering(missAnswer).admission, reader: countingReader(t, world), stdout: recordSink() });
    assert.equal(await admissionStatus(control.admission, world.listing), null, 'the unchanged pin admits');
  };
  await refusesOtherPin(createTestnetAdmission);
  const withoutPinCheck = await changedWrapper(t, "if (canonicalize(query?.listingPin ?? null) !== pin) throw new TypeError('the query names another Listing');", '');
  await assert.rejects(refusesOtherPin(withoutPinCheck), 'a wrapper without the pin comparison fails this row');
});

test('start passes no production `trustedFinality` and no fixture trust wiring, and on a production chain identity the wrapper is the readers\' own admission: an ordinary missing marker refuses 503 and a core-verified present revoked marker refuses 409, both with zero `getStorageProof` and `getFinalizedHead` RPCs', async (t) => {
  const world = await startWorld(t);
  const proofReads = (marker) => marker.rpc.filter(({ body }) => ['getStorageProof', 'getFinalizedHead'].includes(body?.params?.[0]?.message ?? body?.method));
  const revokedMarker = await markerWorld(t), missingMarker = await markerWorld(t, { storageMiss: true });
  for (const [label, marker, status] of [['revoked marker', revokedMarker, 409], ['missing marker', missingMarker, 503]]) {
    const readers = marker.readers();
    const { admission } = testnetAdmission(world, { sessionAdmission: readers.sessionAdmission, chainIdentity: PRODUCTION_CHAIN, reader: countingReader(t, world), stdout: recordSink() });
    assert.equal(admission, readers.sessionAdmission, `${label}: production keeps the reader's own admission`);
    assert.equal((await marker.coreCheck({ sessionAdmission: admission }))?.status, status, label);
    assert.deepEqual(proofReads(marker), [], `${label}: no storage proof or finalized head read`);
  }
  const startSource = readFileSync(fileURLToPath(new URL('../src/cli/start.mjs', import.meta.url)), 'utf8');
  for (const wiring of ['trustedFinality', 'absenceProofTestContext']) assert.equal(startSource.includes(wiring), false, `start passes no ${wiring}`);
});

test('the seller bin\'s start refuses a plain http RPC root for every chain identity, the approved testnet one included, before opening the node owner, and admits an https root', async (t) => {
  const world = await startWorld(t, { config: (config) => ({ ...config, rpcUrl: 'http://rpc.example.invalid/' }) });
  const run = () => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', binPath, 'start', '--data-dir', world.dataDirectory],
    { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: process.env });
  const refused = run();
  assert.deepEqual({ status: refused.status, stdout: refused.stdout, stderr: refused.stderr }, { status: 1, stdout: '', stderr: '{"code":"seller_config_invalid","field":"rpcUrl"}\n' });
  assert.equal(existsSync(join(world.dataDirectory, SELLER_STATE_LOCK_FILE)), false, 'nothing past the config ran');
  const config = JSON.parse(readFileSync(join(world.dataDirectory, 'seller.json'), 'utf8'));
  writeFileSync(join(world.dataDirectory, 'seller.json'), `${JSON.stringify({ ...config, rpcUrl: 'https://rpc.example.invalid/' }, null, 2)}\n`);
  const admitted = run();
  assert.equal(admitted.status, 1, 'the unreachable test node refuses later');
  assert.notEqual(JSON.parse(admitted.stderr.split('\n').find((line) => line.startsWith('{'))).code, 'seller_config_invalid', 'the https root passes the config');
});

// The rows below run the bin in a child (helpers/cli-start-child.mjs).
const CHILD_TEST = { timeout: 120_000 };
const CHILD_JOBS = ['01J8N4YV7YVYQ4DB7M8T000001', '01J8N4YV7YVYQ4DB7M8T000002'];
const PROOF_READS = ['getStorageProof', 'getFinalizedHead'];
const ADMISSION_RECORD = /"testnetListingAdmission"/;
const ADMITS_ANY_ONE = ['if (!isNameIndexMiss(surfaces)) return surfaces;', 'if (!Array.isArray(surfaces) || surfaces.length !== 1) return surfaces;'];
const ADMITS_UNAVAILABLE = ['if (!isNameIndexMiss(surfaces)) return surfaces;', 'if (surfaces?.[0]?.readStatus !== \'unavailable\') return surfaces;'];
const nodeAnswer = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

/** A package copy for `world` (startChildWorld's) whose testnet admission wrapper has `from` replaced by `to` once. */
function changedCopy(world, [from, to]) {
  const { kit } = packageCopy(world.t, { endpoint: world.https.endpoint }), wrapper = join(kit, 'src', 'cli', 'testnet-admission.mjs');
  const source = readFileSync(wrapper, 'utf8');
  assert.equal(source.split(from).length, 2, 'the wrapper holds the changed text once');
  writeFileSync(wrapper, source.replace(from, to));
  return kit;
}

/**
 * Puts on `world`'s fixture node the seller's signed revocation marker of its Listing, in a CREATE the seller signed on its
 * port's own transport `binding`, in richer answers than a TP-1 node gives: the transaction in the form it was signed in, and a
 * program that names it. The marker reader holds no signed CREATE to compare. Resolves the marker program's storage address.
 */
async function serveRevokedMarker(world, binding) {
  const { signer, node } = world, pin = listingPin(world.listing);
  const marker = await signComponentArtifact({ listingId: pin.listingId, listingVersion: pin.version, listingContentHash: pin.contentHash, revokedAt: T0 - 1,
    reason: 'TEST withdrawn' }, 'dacs-revocation:v1:', { algorithm: 'ed25519', signer: signer.claim, sign: signer.signBytes });
  const logicalAddress = `dacs1-revoked:${encodeAddressSegment(signer.claim)}:${pin.listingId}:v${pin.version}`, programName = logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(signer.address, programName, 1);
  const tx = buildStorageProgramCreatePayload({ from: signer.address, storageAddress, programName, logicalAddress, signedListing: marker, nonce: 1, timestamp: T0 });
  Object.assign(tx.content, { from_ed25519_address: signer.address, network: RECORD.network, chainIdentity: RECORD.chainIdentity });
  tx.content.data[1].metadata = { logicalAddress, artifactKind: 'RevocationMarker', contentHash: contentHash(marker), envelopeHash: sha256Hex(canonicalize(marker)), networkBinding: binding };
  tx.hash = sha256Hex(JSON.stringify(tx.content));
  tx.signature = { type: 'ed25519', data: `0x${signer.signBytes(Buffer.from(tx.hash)).toString('hex')}` };
  node.applied.set(tx.hash, tx);
  const answerOthers = node.intercept;
  node.intercept = async (row) => {
    const call = row.body?.params?.[0];
    if (row.body === null && new URL(row.url).pathname === `/storage-program/${storageAddress}`) {
      return nodeAnswer({ ...nodeStorageAnswer(tx), createdByTx: tx.hash, interactionTxs: [tx.hash] });
    }
    if (call?.message === 'getTxByHash' && call.data.hash === tx.hash) return nodeAnswer({ result: 200, response: { ...tx, status: 'confirmed', blockNumber: 1 } });
    if (call?.message === 'getTransactionStatus' && call.data.hash === tx.hash) return nodeAnswer({ result: 200, response: nodeInclusionAnswer({ blockNumber: 1 }) });
    return answerOthers(row);
  };
  return storageAddress;
}

/**
 * Sends `jobId`'s challenge and context request, with `pin` as the query's Listing pin when given, to the listening `child`.
 * Resolves `{ status, surfaces, readbacks, admissions }`: the answer's status, or 'admitted' once the request passed admission and
 * its seller Vet write waits for the manual answer; the port's revocation surfaces for the request; the Listing readbacks it
 * made; and the admission records start printed for it.
 */
async function contextOutcome(world, child, jobId, { pin } = {}) {
  const asks = child.recordsOf('manualAsk').length, surfaces = child.recordsOf('revocationSurfaces').length, readbacks = world.listingProgram.reads;
  const admissions = () => child.stdout.text.split('\n').filter((line) => ADMISSION_RECORD.test(line));
  const printed = admissions().length;
  const buyer = await child.buyer({ pin }), issued = await buyer.challenge(jobId);
  assert.equal(issued.status, 200, issued.text);
  const answered = buyer.context(jobId, issued.body.sessionNonce).then(({ status }) => status);
  const status = await Promise.race([answered, child.recorded('manualAsk', asks + 1).then(() => 'admitted')]);
  return { status, surfaces: child.recordsOf('revocationSurfaces').slice(surfaces).map((entry) => entry.surfaces), readbacks: world.listingProgram.reads - readbacks,
    admissions: admissions().slice(printed).map((line) => JSON.parse(line)) };
}

/** Stops `child` and waits for its exit, which must be clean. */
async function stopChild(child) {
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
}

test('a matching live Listing admits a testnet buyer when the port\'s own revocation read answers exactly `name-index-miss`, keeping the port\'s other five methods, with one admission record and two readbacks, the admission\'s and the fresh one before the seller\'s Vet write; an unverified-enrollment answer refuses the same buyer (through the bin)', CHILD_TEST, async (t) => {
  const world = await startChildWorld(t), child = runStartChild(world);
  await child.host();
  const admitted = await contextOutcome(world, child, CHILD_JOBS[0]);
  // Two Listing reads: the buyer admission's own, then the seller policy's read before it holds its Vet write.
  assert.deepEqual({ status: admitted.status, surfaces: admitted.surfaces, readbacks: admitted.readbacks }, { status: 'admitted', surfaces: [missAnswer()], readbacks: 2 });
  assert.deepEqual(admitted.admissions.map(({ testnetListingAdmission: { endpoint, listingCanonical } }) => ({ endpoint, listingCanonical })),
    [{ endpoint: world.https.endpoint, listingCanonical: canonicalize(world.listing) }], 'one admission record for the node and the exact Listing');
  // Without the node's signed enrollment proof the same buyer's next job is refused at its challenge.
  world.https.answer = ({ message }) => (message === 'getParticipantEnrollmentProof' ? nodeAnswer({ result: 500, response: 'TEST no enrollment proof' }) : undefined);
  assert.equal((await (await child.buyer()).challenge(CHILD_JOBS[1])).status, 503);
  await stopChild(child);
});

test('a signature fork that activates while the seller runs: a Listing CREATE signed over the hash alone still admits a buyer by the seller\'s journals, and refuses the buyer without them (through the bin)', CHILD_TEST, async (t) => {
  const outcomeWith = async (journals) => {
    const world = await startChildWorld(t), projection = world.stage5.signedProjection, { hash } = projection;
    world.node.blockOf = () => 120;
    world.node.nonce = projection.content.nonce;
    const input = { logicalAddress: world.stage5.logicalAddress, artifact: world.listing, artifactKind: 'Listing', writer: world.listing.seller.identity.presentedBy };
    const rows = [['TEST/source', { stage: 'observed', hash, signedTransaction: projection }], ['demo/artifact/TEST-listing', { stage: 'verified', hash, input }]];
    for (const [index, row] of journals ? rows.entries() : []) {
      const journal = openDurableWalletJournal({ path: join(world.dataDirectory, SELLER_ISSUANCE_JOURNALS[index]), mode: 'create' });
      try { await journal.put(...row); } finally { await journal.close(); }
    }
    const child = runStartChild(world);
    await child.host();
    // The node's own answer, which also names its build, with the fork active from block 100.
    const own = await (await world.node.fetch(world.https.endpoint, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getNetworkInfo' }] }) })).json();
    const response = { ...own.response, forks: { ...own.response.forks, signatureDomain: { activated: true, activationHeight: 100 } }, chainId: 1337 };
    world.https.answer = ({ message }) => (message === 'getNetworkInfo' ? nodeAnswer({ ...own, response }) : undefined);
    const { status, admissions } = await contextOutcome(world, child, CHILD_JOBS[0]);
    await stopChild(child);
    return { status, buyers: admissions.length };
  };
  assert.deepEqual(await outcomeWith(true), { status: 'admitted', buyers: 1 });
  assert.deepEqual(await outcomeWith(false), { status: 503, buyers: 0 });
});

test('a buyer admission reads the Listing exactly once; the default policy adds one read of its own before its write and manual approval adds none (through the bin)', CHILD_TEST, async (t) => {
  const readsFor = async (config) => {
    const world = await startChildWorld(t, { config }), child = runStartChild(world);
    await child.host();
    const { readbacks } = await contextOutcome(world, child, CHILD_JOBS[0]);
    await stopChild(child);
    return readbacks;
  };
  assert.deepEqual({ manual: await readsFor((config) => ({ ...config, sellerApproval: { mode: 'manual' } })), policy: await readsFor((config) => config) }, { manual: 1, policy: 2 });
});

test('start passes no production `trustedFinality` and no fixture trust wiring, and on a production chain identity the wrapper is the readers\' own admission: an ordinary missing marker refuses 503 and a core-verified present revoked marker refuses 409, both with zero `getStorageProof` and `getFinalizedHead` RPCs (through the bin)', CHILD_TEST, async (t) => {
  const proofReads = (world) => world.https.requests.filter(({ method, message }) => PROOF_READS.includes(method) || PROOF_READS.includes(message));
  const missingWorld = await startChildWorld(t), missing = runStartChild(missingWorld);
  await missing.host();
  assert.deepEqual((await contextOutcome(missingWorld, missing, CHILD_JOBS[0])).surfaces, [missAnswer()], 'the port\'s own answer for a missing marker');
  await stopChild(missing);
  assert.deepEqual(proofReads(missingWorld), [], 'missing marker: no storage proof or finalized head was read');

  const revokedWorld = await startChildWorld(t), revoked = runStartChild(revokedWorld);
  await serveRevokedMarker(revokedWorld, (await revoked.recorded('sourceBinding')).binding);
  await revoked.host();
  const outcome = await contextOutcome(revokedWorld, revoked, CHILD_JOBS[0]);
  assert.equal(outcome.status, 409);
  assert.deepEqual(outcome.surfaces.map((surfaces) => surfaces.map(({ status, readStatus }) => ({ status, readStatus }))), [[{ status: 'revoked', readStatus: 'ok' }]]);
  await stopChild(revoked);
  assert.deepEqual(proofReads(revokedWorld), [], 'revoked marker: no storage proof or finalized head was read');
});

test('on testnet, over the kit\'s real revocation readers, an authenticated present revoked marker keeps its 409 with zero active catalog surfaces, no Listing readback and no admission record; treating it as active fails this test (through the bin)', CHILD_TEST, async (t) => {
  // Each run is a fresh world whose package copy `kitOf(world)` names.
  const keepsRevoked = async (kitOf) => {
    const world = await startChildWorld(t), child = runStartChild(world, { kit: kitOf(world) });
    await serveRevokedMarker(world, (await child.recorded('sourceBinding')).binding);
    await child.host();
    const outcome = await contextOutcome(world, child, CHILD_JOBS[0]);
    assert.deepEqual({ status: outcome.status, readbacks: outcome.readbacks, admissions: outcome.admissions }, { status: 409, readbacks: 0, admissions: [] });
    assert.deepEqual(outcome.surfaces.flat().filter(({ status }) => status === 'active'), [], 'no active catalog surface');
    await stopChild(child);
  };
  await keepsRevoked((world) => world.kit);
  await assert.rejects(keepsRevoked((world) => changedCopy(world, ADMITS_ANY_ONE)), (error) => error.actual?.status === 'admitted',
    'a wrapper that treats the revoked surface as a miss admits the buyer and fails this row');
});

test('on testnet, an unavailable revocation result whose reason is not `name-index-miss` is returned unchanged and keeps its 503 with zero active catalog surfaces, no Listing readback and no admission record; treating it as active fails this test (through the bin)', CHILD_TEST, async (t) => {
  // Each run is a fresh world whose package copy `kitOf(world)` names.
  const staysUnavailable = async (kitOf) => {
    const world = await startChildWorld(t), child = runStartChild(world, { kit: kitOf(world) });
    const marker = await serveRevokedMarker(world, (await child.recorded('sourceBinding')).binding);
    await child.host();
    const answers = [
      ['indeterminate', ({ path }) => (path === `/storage-program/${marker}` ? new Response('{}', { status: 404 }) : undefined)],
      ['indeterminate', ({ message }) => (message === 'searchStoragePrograms' ? nodeAnswer({ result: 200, response: 'TEST not a page' }) : undefined)],
    ];
    for (const [index, [reason, answer]] of answers.entries()) {
      world.https.answer = answer;
      const outcome = await contextOutcome(world, child, CHILD_JOBS[index]);
      assert.deepEqual({ status: outcome.status, readbacks: outcome.readbacks, admissions: outcome.admissions }, { status: 503, readbacks: 0, admissions: [] }, reason);
      assert.deepEqual(outcome.surfaces.map((surfaces) => surfaces.map(({ status, readStatus, readFailureReason }) => ({ status, readStatus, readFailureReason }))),
        [[{ status: 'active', readStatus: 'unavailable', readFailureReason: reason }]], `${reason}: the port's own answer, unchanged`);
    }
    world.https.answer = null;
    await stopChild(child);
  };
  await staysUnavailable((world) => world.kit);
  await assert.rejects(staysUnavailable((world) => changedCopy(world, ADMITS_UNAVAILABLE)), (error) => error.actual?.status === 'admitted',
    'a wrapper that admits any unavailable answer admits the buyer and fails this row');
});

test('on testnet, changing only the query\'s full Listing pin keeps the unavailable answer with no active catalog surface and no admission record while the unchanged pin admits; deleting the pin comparison fails this row (through the bin)', CHILD_TEST, async (t) => {
  // Through the bin a buyer naming another Listing pin is refused at its challenge, before any revocation read: the session's
  // participant profile is bound to the served Listing. The wrapper's own pin comparison and its deletion are the row above.
  const world = await startChildWorld(t), child = runStartChild(world);
  await child.host();
  const issued = await (await child.buyer({ pin: { ...listingPin(world.listing), version: 2 } })).challenge(CHILD_JOBS[0]);
  assert.deepEqual({ status: issued.status, error: issued.body.error }, { status: 500, error: 'tp1_participant_profile_mismatch' }, 'another pin is refused');
  assert.deepEqual({ surfaces: child.recordsOf('revocationSurfaces'), admitted: ADMISSION_RECORD.test(child.stdout.text) }, { surfaces: [], admitted: false },
    'with no revocation read and no admission record');
  const control = await contextOutcome(world, child, CHILD_JOBS[1]);
  assert.deepEqual({ status: control.status, admissions: control.admissions.length }, { status: 'admitted', admissions: 1 }, 'the unchanged pin admits');
  await stopChild(child);
});

test('on testnet, a listed marker address that answers 404 holds admission, and the same address answering for another wallet opens it without a restart (through the bin)', CHILD_TEST, async (t) => {
  const world = await startChildWorld(t), child = runStartChild(world);
  const path = `/storage-program/${await serveRevokedMarker(world, (await child.recorded('sourceBinding')).binding)}`;
  await child.host();
  const markerAnswers = (reply) => { world.https.answer = (request) => (request.path === path ? reply() : undefined); };
  markerAnswers(() => new Response('{}', { status: 404 }));
  const held = await contextOutcome(world, child, CHILD_JOBS[0]);
  assert.deepEqual({ status: held.status, readbacks: held.readbacks, admissions: held.admissions, reason: held.surfaces[0][0].readFailureReason },
    { status: 503, readbacks: 0, admissions: [], reason: 'indeterminate' });
  const program = await (await world.node.fetch(new URL(path, world.https.endpoint), { method: 'GET' })).json();
  markerAnswers(() => nodeAnswer({ ...program, owner: `0x${'2'.repeat(64)}` }));
  const opened = await contextOutcome(world, child, CHILD_JOBS[1]);
  assert.deepEqual({ status: opened.status, admissions: opened.admissions.length, surfaces: opened.surfaces[0] }, { status: 'admitted', admissions: 1, surfaces: missAnswer() });
  await stopChild(child);
});
