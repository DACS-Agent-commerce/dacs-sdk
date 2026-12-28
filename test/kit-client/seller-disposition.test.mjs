// The installed seller's first payments answer and what later passive reads do with it. The seller is installed from the
// prepared consumer (npm run seller:prepare, DACS_SELLER_SMOKE_DIR) and started from its packed unit's start line; the buyer
// runs in a process of its own (disposition-world.mjs). Before the purchase's Agreement is signed, the seller's own key signs a
// SettlementEvidence for the purchase that names another transfer, so the seller's first payments answer is its signed
// rejection, and every later read must leave that purchase unsettled without a new write, payment or approval.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { ARTIFACT_SEPARATORS, canonicalize, finalityCommitmentAddress, isComponentSignature, isSettlementEvidence, sha256Hex, verifyComponentSignature } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { buildNativeTransferPayload } from '../../packages/dacs-client/src/dacs/wallet-transactions.mjs';
import { PURCHASE_CREATE_CHECKPOINTS } from '../../packages/dacs-client/src/index.mjs';
import { SELLER_APPROVAL_LEDGER_FILE, sellerEnrollmentTrustPin } from '../../packages/dacs-seller/src/cli/config.mjs';
import { addressForClaim } from '../../packages/dacs-seller/src/dacs/demos-claims.mjs';
import { verifyEnrollmentAnswer } from '../../packages/dacs-seller/src/dacs/enrollment-proof.mjs';
import { claimPublicKeyRaw, listingPin } from '../../packages/dacs-seller/src/dacs/purchase-protocol.mjs';
import { UNCERTAIN } from '../../packages/dacs-seller/src/dacs/seller-agent.mjs';
import { PAYMENT_IN_PROGRESS } from '../../packages/dacs-seller/src/dacs/seller-payment-dispatch.mjs';
import { parsePolicyLedger } from '../../packages/dacs-seller/src/devnet-demo/operator-approval.mjs';
import { cliFixtureLoader } from '../../packages/dacs-seller/test/helpers/cli-fixture-loader.mjs';
import { FIXTURE_ENROLLMENT_KEY } from '../../packages/dacs-seller/test/helpers/installed-cli-world.mjs';
import { disposeInReverse, MANDATE_CAP_OS, readBuyerEvents } from './client-purchase.mjs';
import { dispositionCounts, pairCreatesWithApprovals } from './disposition-counts.mjs';
import { checkSeedSignature, flippedSignatureValue, httpsJson, nodeRead, openRejectionWorld, PUBLIC_ORIGIN, runConflictSigner, seedConflictingEvidence,
  sendConflictTransfer, waitForChildProgress } from './disposition-world.mjs';
import { WORLD_RECEIPT_FEE_CEILINGS } from './shared-purchase-node.mjs';

const INSTALLED_TEST_TIMEOUT_MS = 900_000;
// The preload of a re-held kit. The kit-client runner's own loader serves the admitted guard, and the two cannot be loaded together.
const HELD_KIT_PRELOAD_URL = new URL('../../packages/dacs-seller/test/helpers/kit-guard-fixture-held.mjs', import.meta.url).href;
const PAYMENTS_PATH = DACS_SELLER_HTTP_PATHS.payments;
const CONFLICT = Object.freeze({ status: 'held', readback: 'rejected', reason: 'native-payment-evidence-scope-mismatch' });
// Members that would carry the seller's private error text or code into a public answer.
const PRIVATE_MEMBERS = ['anchorError', 'reconcileError', 'nativeReadCode', 'message', 'cause'];
// The stages a buyer reaches only once a payment is settled and its delivery ready.
const FINAL_STAGES = ['delivery-ready', 'delivered'];
const OS_PER_DEM = 1_000_000_000n;
// The buyer's seller request timeout when it rechecks a reply the seller holds back: the shortest the buyer accepts.
const HELD_REPLY_REQUEST_TIMEOUT_MS = 1000;
const OVER_CEILINGS = Object.freeze({ payFeeCeilingOs: '4000000000', anchorFeeCeilingOs: '4000000000' });
// The block whose identity the fixture node signs into every enrollment answer.
const ENROLLMENT_BLOCK_NUMBER = 1;
// The seller's signed answer to a payments request whose evidence it wrote.
const EVIDENCED = 'payment-evidenced';

// One installed rejection world and its one rejected purchase, shared by the tests that read it and closed after the last test.
const sharedClosers = [];
after(() => disposeInReverse(sharedClosers));
let shared = null;

// Opens the world, sends the conflict transfer, then drives the purchase while the operator approves the seller's held writes;
// at the purchase's seed point the seller key signs the conflicting evidence, which is held and read back before the Agreement
// is signed.
async function rejectPurchase() {
  const world = await openRejectionWorld({ close: (name, close) => sharedClosers.push({ name, close }) }), { node, buyer, install, sellerClaim } = world;
  const opened = await buyer.call({ type: 'open', access: 'installed' });
  const transfer = await sendConflictTransfer(node, sellerClaim);
  const before = node.snapshot();
  const { result, approved } = await world.approving(async () => {
    const from = buyer.messages.length, driving = buyer.call({ type: 'drive' });
    const ids = await waitForChildProgress(buyer, 'drive', from, buyer.waitFor('identifiers', from), driving);
    if (ids?.type !== 'identifiers') return { drive: await driving };
    const seed = await seedConflictingEvidence({ node, dataDirectory: install.dataDirectory, rpcUrl: node.rpcUrl, caFile: node.caFile, work: world.signerWork, loader: world.signerLoader,
      sellerClaim, jobId: ids.jobId, railId: ids.railId, phaseIndex: ids.phaseIndex, terms: ids.terms, otherTransferHash: transfer.hash, otherBlockNumber: transfer.blockNumber,
      now: () => Date.now() });
    const seedRead = { tx: await nodeRead(node, 'getTxByHash', { hash: seed.hash }), program: await httpsJson(new URL(`storage-program/${seed.signedTransaction.content.to}`, node.rpcUrl), node.ca) };
    buyer.send({ type: 'seeded' });
    return { ids, seed, seedRead, drive: await driving };
  });
  const ledgerPath = join(install.dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
  const counts = () => dispositionCounts({ node, sellerLedgerPath: ledgerPath, buyerEventsPath: world.paths.buyerEventsPath });
  const atAnswer = counts(), afterAnswer = node.snapshot();
  // The exact replay of the first payments request, sent within its signed lifetime.
  const replay = await buyer.call({ type: 'replay' });
  return { world, opened, transfer, before, approved, ...result, ledgerPath, counts, atAnswer, afterAnswer, replay };
}
const rejectedPurchase = () => (shared ??= rejectPurchase());

// Whether a request body the buyer proxy received is the broadcast of a native payment signed by `payer`: a native transaction
// whose sender is the payer's address.
const isPaymentBroadcast = (payer) => (body) => {
  const content = body?.params?.[0]?.data?.response?.data?.transaction?.content;
  return content?.type === 'native' && content.from === payer;
};
let crashed = null;

// A second installed world, shared by the crash tests: the buyer process completes a purchase while the proxy holds the node's
// answer to its payment broadcast, and is killed with SIGKILL once the node included that payment and before the buyer saw the
// answer. A fresh buyer process over the same paths then resumes the purchase with protocolRecheck. Everything the parent reads
// at the crash is taken before the fresh process starts.
async function crashAndResume() {
  const world = await openRejectionWorld({ close: (name, close) => sharedClosers.push({ name, close }) }), { buyer, proxy, node } = world;
  await buyer.call({ type: 'open', access: 'installed' });
  const before = node.snapshot(), holding = proxy.hold({ method: 'broadcastTx', phase: 'response', matches: isPaymentBroadcast(world.buyerIdentity.address) });
  const { result: cut } = await world.approving(async () => {
    const from = buyer.messages.length;
    buyer.send({ type: 'complete' });
    const prepared = await waitForChildProgress(buyer, 'complete', from, buyer.waitFor('prepared', from));
    const held = await waitForChildProgress(buyer, 'complete', from, holding);
    return { prepared, held, killed: await buyer.kill(), requestsAtKill: proxy.requests.length };
  });
  const ledgerPath = join(world.install.dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
  const counts = () => dispositionCounts({ node, sellerLedgerPath: ledgerPath, buyerEventsPath: world.paths.buyerEventsPath });
  const ledgerRows = () => parsePolicyLedger(readFileSync(ledgerPath, 'utf8')).rows;
  const atCrash = { snapshot: node.snapshot(), counts: counts(), frames: readBuyerEvents(world.paths.buyerEventsPath), rows: ledgerRows() };
  const ids = { operationId: cut.prepared?.operationId, token: cut.prepared?.token }, resumedBuyer = world.startBuyer('resumed-buyer');
  await resumedBuyer.call({ type: 'open', access: 'installed' });
  const { result: resumed } = await world.approving(() => resumedBuyer.call({ type: 'resume', ...ids }));
  return { world, before, cut, crashTx: cut.held?.body.params[0].data.response.data.transaction ?? null, atCrash, ids, resumedBuyer, resumed, ledgerPath, counts, ledgerRows };
}
const crashedPurchase = () => (crashed ??= crashAndResume());

// The CREATEs of `snapshot` that `before` does not hold.
const createsSince = (before, snapshot) => snapshot.creates.filter((create) => !before.creates.some((old) => old.hash === create.hash));
// The applied transactions of `snapshot`, other than CREATEs, that `before` does not hold: the native payments.
const paymentsSince = (before, snapshot) => snapshot.hashes.filter((hash) => !before.hashes.includes(hash) && !snapshot.creates.some((create) => create.hash === hash));
const signDecisions = (rows) => rows.filter((row) => row.signAuthorized === true);

// The checkpoint entry `{ role, artifactKind }` of one CREATE of the purchase of job `jobId`, its role read from its logical address
// (null for an address no role has).
function checkpointOf({ artifactKind, logicalAddress }, { jobId, buyerClaim, sellerClaim }) {
  const roles = { [`dacs2:composite:${jobId}:${encodeURIComponent(buyerClaim)}`]: 'buyer-verification', [`dacs2:composite:${jobId}:${encodeURIComponent(sellerClaim)}`]: 'seller-verification',
    [`dacs3:agreement:${jobId}`]: 'agreement', [finalityCommitmentAddress(jobId)]: 'finality-commitment', [`dacs4:deliverable:${jobId}`]: 'deliverable' };
  return { role: roles[logicalAddress] ?? (logicalAddress.startsWith(`dacs4:payment:${jobId}:`) ? 'payment-settlement' : null), artifactKind };
}
const byRole = (entries) => [...entries].sort((a, b) => String(a.role).localeCompare(String(b.role)));

// Whether `value`, at any depth, is a native transaction (`type: 'native'`) or a request with the native transfer's action text.
const isNativeTransfer = (value) => value !== null && typeof value === 'object'
  && (value.type === 'native' || value.action === 'native DEM transfer' || Object.values(value).some(isNativeTransfer));

// The lines of the ledger text `text` that name the payment `paymentHash` or whose stored request is a native transfer.
function paymentLines(text, paymentHash) {
  return text.split('\n').filter(Boolean).filter((line) => line.includes(paymentHash)
    || isNativeTransfer(JSON.parse(JSON.parse(line).requestBytes ?? 'null')));
}

// Asserts `paymentLines` finds a line added to `ledger` that names the payment, that carries the transfer's action text, or whose
// request is a native transaction with neither, at the top of the request or nested.
function assertPaymentLinesFindInserted(ledger, paymentHash) {
  const first = JSON.parse(ledger.split('\n')[0]);
  // A seller's own SettlementEvidence or Deliverable CREATE may name the payment (its receipt carries the native transfer); the check
  // counts only the other lines, exactly as the assertion above does.
  const evidence = (line) => ['SettlementEvidence', 'Deliverable'].includes(JSON.parse(JSON.parse(line).requestBytes ?? 'null')?.content?.artifactKind);
  for (const request of [{ content: { action: 'native DEM transfer' } }, { content: { txHash: paymentHash } }, { content: { type: 'native', amount: 1 } },
    { transaction: { content: { type: 'native' } } }]) {
    const inserted = JSON.stringify({ ...first, requestBytes: JSON.stringify(request) });
    assert.equal(paymentLines(`${ledger}${inserted}\n`, paymentHash).filter((line) => !evidence(line)).length, 1, JSON.stringify(request));
  }
}

// Every entry the fixture node signs for `participantClaim` in the installed seller's Listing, read over HTTPS and verified with the
// install's own trust pin at the block the node signs at.
async function verifiedEnrollment(world, participantClaim) {
  const request = { sellerClaim: world.sellerClaim, participantClaim, listingPin: listingPin(world.listing), nonce: randomBytes(32).toString('hex') };
  const answer = await httpsJson(world.node.rpcUrl, world.node.ca, { method: 'nodeCall', params: [{ message: 'getParticipantEnrollmentProof', data: { version: 1, ...request } }] });
  const block = await nodeRead(world.node, 'getBlockByNumber', { blockNumber: ENROLLMENT_BLOCK_NUMBER });
  return verifyEnrollmentAnswer(answer, { request, trustedNode: sellerEnrollmentTrustPin(world.startConfig.config), observedBlock: { height: block.number, blockHash: block.hash } });
}

// The paths of every member of `value`, at any depth, named in PRIVATE_MEMBERS.
function privateMembers(value, path = '') {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, member]) => [...(PRIVATE_MEMBERS.includes(key) ? [`${path}${key}`] : []), ...privateMembers(member, `${path}${key}.`)]);
}

// Asserts the buyer's purchase `state` keeps the verified payment receipt of `drive`'s transfer, reads the seller's evidence as
// indeterminate for want of a public projection, and has neither delivered nor settled.
function assertUnsettled(state, drive) {
  assert.equal(state.payment?.txHash, drive.paymentHash, 'the verified buyer payment receipt is kept');
  assert.deepEqual([state.nativeEvidence?.sellerStatus, state.nativeEvidence?.nativeReadback, state.nativeEvidence?.nativeReadStatus],
    ['held', 'indeterminate', 'public-projection-missing']);
  assert.equal(state.nativeEvidence.delivery, 'pending');
  assert.ok(!FINAL_STAGES.includes(state.stage), `the purchase stays short of delivery: ${state.stage}`);
  assert.deepEqual([state.delivery, state.settlement], [null, null], 'no delivery and no settlement');
}

const stateOf = async (buyer) => (await buyer.call({ type: 'state' })).state;
// True when nothing accepts a connection on loopback `port`.
const refusesConnection = (port) => new Promise((resolve) => {
  const socket = connect({ host: '127.0.0.1', port });
  socket.on('connect', () => { socket.destroy(); resolve(false); });
  socket.on('error', () => resolve(true));
});
// True while the process `pid` exists.
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };

test('Policy mode: a buyer child reaches the installed seller and the receipt ceilings of both sides match', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const run = await rejectedPurchase(), { world, drive, ids, opened } = run, { buyer, credit, startConfig, route, listing } = world;

  // The buyer was credited before its child opened, and the node reads that exact balance back.
  assert.equal(credit.minimumBuyerOs, credit.priceOs + 2n * credit.networkFeeOs + 3_000_000_000n);
  assert.equal(credit.creditDem, (credit.minimumBuyerOs + OS_PER_DEM - 1n) / OS_PER_DEM + 20n);
  assert.equal(credit.balanceOs, credit.creditDem * OS_PER_DEM);
  assert.ok(credit.balanceOs > credit.minimumBuyerOs);
  assert.equal(opened.buyerAddress, world.buyerIdentity.address, 'the world opened with the derived buyer');

  // The seller started from the install's own seller.json, ready, on the route the parent sent the child.
  assert.deepEqual([startConfig.mode, startConfig.config.enrollmentAttestationKey, { ...startConfig.config.receiptFeeCeilings }], [0o600, FIXTURE_ENROLLMENT_KEY, { ...WORLD_RECEIPT_FEE_CEILINGS }]);
  assert.deepEqual([startConfig.config.listener.mode, Number.isSafeInteger(startConfig.config.listener.port), startConfig.config.publicOrigin],
    ['proxy', true, listing.seller.publicEndpoint]);
  assert.deepEqual(world.ready, { status: 200, body: { ready: true, causes: [] } });
  for (const path of Object.values(world.fixtureRecord.paths)) assert.equal(dirname(path), join(world.directory, 'deployment-record'));

  // Every request went to the listener's loopback port with the Listing's authority as Host: first the discovery read of the
  // proof, then signed requests whose answers verify under the installed seller's key.
  const { requests } = await buyer.call({ type: 'requests' });
  assert.ok(requests.every((entry) => entry.port === Number(new URL(route.url).port) && entry.host === new URL(PUBLIC_ORIGIN).host));
  assert.deepEqual([requests[0].route, requests[0].response.status], [DACS_SELLER_DISCOVERY_PATH, 200]);
  assert.equal(requests.find((entry) => entry.response.header !== null).verified, true, 'the first signed command answer verifies');

  // The commit answer carried the seller's signed commitment CREATE, which the buyer authenticated: it passed agreement_pending.
  const commitAnswer = requests.map((entry) => JSON.parse(Buffer.from(entry.response.body, 'base64').toString('utf8'))).map((body) => body.result?.answer ?? body)
    .find((body) => body?.publicSignedCreates);
  const commitment = run.afterAnswer.creates.find((create) => create.artifactKind === 'FinalityCommitmentRecord');
  const signedCommitment = commitAnswer.publicSignedCreates[finalityCommitmentAddress(ids.jobId)];
  assert.equal((typeof signedCommitment === 'string' ? JSON.parse(signedCommitment) : signedCommitment).hash, commitment.hash);
  assert.notEqual((await stateOf(buyer)).status, 'agreement_pending');
  assert.deepEqual([drive.paymentsRequests, drive.httpStatus], [1, 200], 'the committed payments request passed the proof check and reached the seller');

  // The fee arithmetic: the node's fee fits the seller's reservation, the reservation equals the buyer's ceilings and stays under
  // the mandate cap; the ceilings the seller ran with before (4 DEM each) fail the second term.
  const { response: parameters } = await httpsJson(world.proxy.endpoint, world.node.ca, { method: 'nodeCall', params: [{ message: 'getNetworkParameters', data: {} }] });
  assert.deepEqual([parameters.networkFee, parameters.rpcFee, parameters.additionalFee], [1, 0, 0]);
  const fee = (1n + BigInt(parameters.networkFee) + BigInt(parameters.rpcFee) + BigInt(parameters.additionalFee)) * OS_PER_DEM;
  const terms = (ceilings) => {
    const reserved = credit.priceOs + BigInt(ceilings.payFeeCeilingOs) + BigInt(ceilings.anchorFeeCeilingOs);
    return [credit.priceOs + fee <= reserved, reserved <= credit.priceOs + BigInt(WORLD_RECEIPT_FEE_CEILINGS.payFeeCeilingOs) + BigInt(WORLD_RECEIPT_FEE_CEILINGS.anchorFeeCeilingOs),
      reserved <= BigInt(MANDATE_CAP_OS)];
  };
  assert.deepEqual(terms(startConfig.config.receiptFeeCeilings), [true, true, true]);
  assert.deepEqual(terms(OVER_CEILINGS), [true, false, true]);
  assert.ok(run.approved.every(({ status }) => status === 0), 'every held write was approved');
});

test('Policy mode: without seller access or on another origin no seller request is sent, and without the receipt reader a delegated start reaches the seed point', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const closers = [];
  t.after(() => disposeInReverse(closers));
  const world = await openRejectionWorld({ close: (name, close) => closers.push({ name, close }) }), { buyer } = world;

  // These worlds are opened here, not in the shared one: each open replaces the buyer's world and its session key, and the
  // purchase's later passive reads need the key of the world that made it.
  // A world with no seller access refuses the first seller request and sends nothing; one whose route serves another public
  // origin refuses to open, creating nothing.
  const controlDirectory = dirname(world.paths.dbPath), sent = (await buyer.call({ type: 'requests' })).requests.length;
  const controlPaths = (name) => ({ dbPath: join(controlDirectory, `${name}.sqlite`), journalPath: join(controlDirectory, `${name}-wallet.sqlite`), buyerEventsPath: join(controlDirectory, `${name}.bin`) });
  assert.equal((await buyer.call({ type: 'open', access: 'none', paths: controlPaths('no-access') })).sentAtOpen, 0);
  await assert.rejects(buyer.call({ type: 'drive' }), /the buyer world has no seller host/);
  const otherOrigin = controlPaths('other-origin');
  await assert.rejects(buyer.call({ type: 'open', access: 'wrong-origin', paths: otherOrigin }), /sellerAccess\.sellerRoute\.publicOrigin must match fixture\.sellerPublicEndpoint/);
  assert.deepEqual(Object.values(otherOrigin).map(existsSync), [false, false, false]);
  assert.equal((await buyer.call({ type: 'requests' })).requests.length, sent, 'neither control sent a seller request');

  // A delegated command takes its authority from the session, not from a continued buyer request, so the proof's receipt reader is
  // not needed: the start and the plan reach the seed point. The drive is stopped there, before any payments command.
  await buyer.call({ type: 'open', access: 'no-reader' });
  const { result: { ids, outcome } } = await world.approving(async () => {
    const from = buyer.messages.length, driving = buyer.call({ type: 'drive' }).then(() => null, (error) => error);
    const identifiers = await waitForChildProgress(buyer, 'drive', from, buyer.waitFor('identifiers', from));
    if (identifiers?.type === 'identifiers') buyer.send({ type: 'stop' });
    return { ids: identifiers, outcome: await driving };
  });
  assert.equal(ids?.type, 'identifiers', `the delegated start and the plan reached the seed point without the receipt reader: ${JSON.stringify(outcome)}`);
  const { requests } = await buyer.call({ type: 'requests' });
  assert.equal(requests.filter((entry) => entry.route === PAYMENTS_PATH).length, 0, 'no payments command was sent');
  assert.ok(requests.some((entry) => entry.response?.status === 200 && entry.verified === true), 'the earlier signed command answers reached the seller');
});

test('Policy mode: the first payments answer comes from the seller for the exact request and exposes no private cause', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const { world, drive, ids, seed, seedRead, transfer } = await rejectedPurchase(), { buyer, node, sellerClaim } = world;

  // The signed answer keeps the paid claim open and rejects the conflicting record.
  assert.deepEqual([drive.httpStatus, drive.answer.status, drive.answer.readback, drive.answer.reason], [200, CONFLICT.status, CONFLICT.readback, CONFLICT.reason]);
  assert.deepEqual([drive.wire.payload.path, drive.wire.payload.jobId, drive.wire.payload.seller, drive.wire.status], [PAYMENTS_PATH, ids.jobId, sellerClaim, 200]);
  assert.deepEqual(JSON.parse(Buffer.from(drive.wire.body, 'base64').toString('utf8')), drive.outer);
  assert.equal(drive.verified, true);
  assert.deepEqual([drive.receipt.principal, drive.receipt.audience, canonicalize(drive.receipt.body)], [sellerClaim, world.buyerIdentity.claim, canonicalize(drive.outer)]);
  const { codes } = await buyer.call({ type: 'variants' });
  assert.deepEqual(codes.altered, { verified: false, code: 'peer_response_mismatch' }, 'one changed body byte is refused');
  assert.deepEqual(codes.flippedHeader, { verified: false, code: 'wire_json_rejected' }, 'one changed header byte is refused');

  // No private text or code in the answer; the check finds one that is added.
  assert.deepEqual(privateMembers(drive.answer), []);
  assert.deepEqual(privateMembers({ ...drive.answer, detail: { message: 'TEST private' } }), ['detail.message']);

  // The driver's identifiers are the saved purchase's.
  assert.deepEqual((await stateOf(buyer)).terms, { jobId: ids.jobId, rail: ids.railId, phaseIndex: ids.phaseIndex });

  // The seed names another transfer than the buyer's payment, is the seller's signed SettlementEvidence field by field, and
  // the node held it under the seller as signed before the Agreement was signed.
  assert.notEqual(transfer.from, world.buyerIdentity.address);
  assert.notEqual(drive.paymentHash, transfer.hash);
  const { evidence } = seed;
  assert.deepEqual([evidence.evidenceVersion, evidence.jobId, evidence.phase, evidence.outcome], ['1', ids.jobId, 'pay-dem', 'success']);
  assert.deepEqual(evidence.paymentTxRefs, [{ kind: 'demos', txHash: transfer.hash, blockNumber: transfer.blockNumber }]);
  assert.deepEqual(evidence.paymentAmount, { amount: ids.terms.price.amount, currency: 'DEM' });
  const includedAt = (await nodeRead(node, 'getBlockByNumber', { blockNumber: transfer.blockNumber })).content.timestamp * 1000;
  assert.deepEqual([evidence.observedAt, evidence.settlementFinality], [includedAt, { model: 'bft-final', finalityObservedAt: includedAt }]);
  assert.equal(isSettlementEvidence(evidence), true);
  assert.deepEqual(await checkSeedSignature(evidence, sellerClaim), { status: 'valid', signature: evidence.signature });
  assert.deepEqual([seedRead.tx.hash, seedRead.tx.content, seedRead.tx.signature], [seed.hash, seed.signedTransaction.content, seed.signedTransaction.signature]);
  assert.deepEqual([seedRead.program.owner, seedRead.program.data], [addressForClaim(sellerClaim), evidence]);

  // The signer under a held kit (its guard served at 'off') is refused by the kit's operation guard before it signs.
  const input = { dataDirectory: world.install.dataDirectory, rpcUrl: node.rpcUrl, caFile: node.caFile, sellerClaim, jobId: ids.jobId, railId: ids.railId, phaseIndex: ids.phaseIndex,
    terms: ids.terms, otherTransferHash: transfer.hash, otherBlockNumber: transfer.blockNumber, nowMs: Date.now() };
  const heldEnv = { PATH: process.env.PATH, TMPDIR: world.signerWork, NODE_OPTIONS: `--import=${HELD_KIT_PRELOAD_URL}` };
  await assert.rejects(runConflictSigner({ env: heldEnv, input }, () => assert.fail('nothing is handed off')),
    { code: 'kit_operation_guard_off' });
});

test('Policy mode: a conflict seed with an altered signature byte fails the independent signature check', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const { world, ids, transfer } = await rejectedPurchase(), { node, sellerClaim } = world;
  const input = { dataDirectory: world.install.dataDirectory, rpcUrl: node.rpcUrl, caFile: node.caFile, sellerClaim, jobId: ids.jobId, railId: ids.railId, phaseIndex: ids.phaseIndex,
    terms: ids.terms, otherTransferHash: transfer.hash, otherBlockNumber: transfer.blockNumber, nowMs: Date.now() };
  const { signedTransaction } = await runConflictSigner({ work: world.signerWork, loader: world.signerLoader, input }, (signed) => signed);
  const evidence = signedTransaction.content.data[1].data, { signature } = evidence;
  assert.deepEqual(await checkSeedSignature(evidence, sellerClaim), { status: 'valid', signature });

  // One flipped bit keeps the signature well formed and fails the check.
  const value = flippedSignatureValue(signature.value), decoded = Buffer.from(value, 'base64url');
  assert.deepEqual([decoded.length, decoded.toString('base64url'), value === signature.value], [64, value, false]);
  const altered = { ...evidence, signature: { ...signature, value } };
  assert.equal(isComponentSignature(altered.signature), true);
  assert.deepEqual(await checkSeedSignature(altered, sellerClaim), { status: 'invalid', reason: 'cryptographic-verification-failed', signature: altered.signature });

  // Seeded through the parent's helper, the altered seed is refused before the node is asked to hold it.
  const before = node.snapshot();
  let holds = 0;
  const countingNode = { holdSignedCreate: (held) => { holds += 1; return node.holdSignedCreate(held); } };
  await assert.rejects(seedConflictingEvidence({ ...input, node: countingNode, work: world.signerWork, loader: world.signerLoader, now: () => Date.now(), alterSignatureByte: true }),
    (error) => error.message === 'seed-signature-invalid' && error.result.reason === 'cryptographic-verification-failed');
  assert.equal(holds, 0);
  assert.deepEqual(node.snapshot(), before, 'no seed was held');

  // The check binds the installed seller: another signer is not authorized, missing callbacks resolve nothing, and a verify that
  // accepts every signature would pass the altered one.
  const buyerSigned = { ...evidence, signature: { ...signature, signer: world.buyerIdentity.claim } };
  assert.deepEqual(await checkSeedSignature(buyerSigned, sellerClaim), { status: 'invalid', reason: 'signer-not-authorized', signature: buyerSigned.signature });
  assert.deepEqual(await verifyComponentSignature(evidence, ARTIFACT_SEPARATORS.SettlementEvidence, {}), { status: 'unresolved', reason: 'authorization-unresolved', signature });
  const acceptsAll = { isSignerAuthorized: () => true, resolvePublicKey: () => claimPublicKeyRaw(sellerClaim), verify: () => true };
  assert.equal((await verifyComponentSignature(altered, ARTIFACT_SEPARATORS.SettlementEvidence, acceptsAll)).status, 'valid');

  // A seed for another seller's terms is refused in the signer before anything is signed or sent.
  await assert.rejects(runConflictSigner({ work: world.signerWork, loader: world.signerLoader, input: { ...input, terms: { ...ids.terms, seller: world.buyerIdentity.claim } } },
    () => assert.fail('nothing is handed off')), { code: 'TEST-conflict-seller' });
  assert.deepEqual(node.snapshot(), before);
});

test('Policy mode: a recheck retains the first signed mismatch and asks again without settling', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const run = await rejectedPurchase(), { world, drive } = run, { buyer } = world;
  const counts = run.counts(), state = await stateOf(buyer);
  assertUnsettled(state, drive);

  assert.deepEqual([state.nativeEvidence.sellerStatus, state.nativeEvidence.reason], [CONFLICT.status, CONFLICT.reason], 'the first answer is kept as it was');

  // The stored command, sent again as it was, is refused unsigned: it is no second signed outcome and carries no finality.
  const { replay } = run, replayBody = JSON.parse(Buffer.from(replay.body, 'base64').toString('utf8'));
  assert.deepEqual([replay.status, replay.verified, replay.receipt], [503, false, undefined]);
  assert.equal(typeof replayBody.error, 'string', 'the replay is an unsigned error, not a seller answer');
  assert.equal(replayBody.result, undefined);

  // The buyer sends one more claim for the same payment. The original signed response stays saved.
  const recheck = await buyer.call({ type: 'recheck' });
  assert.deepEqual([recheck.paymentsRequests, recheck.unserved], [1, 0]);
  assertUnsettled(recheck.state, drive);
  assertClaimRetry(state, recheck.state, 'answered');
  assert.deepEqual(await stateOf(buyer), recheck.state);
  assert.deepEqual(run.counts(), counts);
});

test('Policy mode: same-process passive reconciliation changes no payment, CREATE, sendTransaction or approval count', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const run = await rejectedPurchase(), { world, drive, seed, before, afterAnswer, ledgerPath } = run, { buyer } = world;

  // At the first answer: the four pre-observation CREATEs and the one payment, the seed being the only CREATE left out.
  const newCreates = afterAnswer.creates.filter((create) => !before.creates.some((old) => old.hash === create.hash));
  assert.deepEqual(newCreates.filter((create) => create.hash === seed.hash).map((create) => create.hash), [seed.hash]);
  assert.deepEqual(newCreates.filter((create) => create.hash !== seed.hash).map((create) => create.artifactKind).sort(),
    PURCHASE_CREATE_CHECKPOINTS['post-issue-pre-observation'].map((entry) => entry.artifactKind).sort());
  const createHashes = new Set(afterAnswer.creates.map((create) => create.hash));
  assert.deepEqual(afterAnswer.hashes.filter((hash) => !before.hashes.includes(hash) && !createHashes.has(hash)), [drive.paymentHash], 'exactly one issued payment');
  assert.equal((await stateOf(buyer)).payment?.txHash, drive.paymentHash);
  const frames = readBuyerEvents(world.paths.buyerEventsPath).filter((frame) => frame.operationId === drive.operationId);
  assert.deepEqual(['approval-attempt', 'approval-grant', 'send'].map((kind) => frames.filter((frame) => frame.kind === kind).length), [1, 1, 1]);
  assert.equal(drive.paymentsRequests, 1, 'the report sent one payments request');

  // The passive reads change none of the seven counts and add no sign decision.
  const signDecisions = () => parsePolicyLedger(readFileSync(ledgerPath, 'utf8')).rows.filter((row) => row.signAuthorized === true).map((row) => row.reservationId).sort();
  const counts = run.counts(), decisions = signDecisions();
  assert.deepEqual(counts, run.atAnswer, 'nothing read since the first answer changed a count');
  await stateOf(buyer);
  await buyer.call({ type: 'recheck' });
  await buyer.call({ type: 'replay' });
  assert.deepEqual(run.counts(), counts);
  assert.deepEqual(signDecisions(), decisions);

  // No ledger line asks for a native transfer or names the buyer's payment; the check finds an inserted one.
  const ledger = readFileSync(ledgerPath, 'utf8');
  assert.deepEqual(paymentLines(ledger, drive.paymentHash), []);
  assertPaymentLinesFindInserted(ledger, drive.paymentHash);
});

// A recheck can add a linked payment command or repeat a pending one. Every other field stays fixed.
function assertClaimRetry(before, after, stage) {
  const commands = { ...after.commandHandoffs };
  const [id, entry] = Object.entries(commands).filter(([, row]) => row.route === PAYMENTS_PATH)
    .sort(([, a], [, b]) => b.revision - a.revision)[0];
  const original = before.commandHandoffs[entry.reaskOf];
  const payload = row => JSON.parse(Buffer.from(row.bodyB64, 'base64url')).body.payload;
  assert.equal(original.stage, 'answered');
  assert.deepEqual(payload(entry), payload(original));
  assert.equal(entry.stage, stage);
  if (stage === 'answered') {
    const { status, readback, reason } = entry.answer.result.answer;
    assert.deepEqual({ status, readback, reason }, CONFLICT);
  } else assert.deepEqual([entry.answer, entry.refusal], [undefined, undefined]);
  if (Object.hasOwn(before.commandHandoffs, id)) {
    assert.equal(before.commandHandoffs[id].stage, 'pending');
    assert.equal(entry.bodyB64, before.commandHandoffs[id].bodyB64);
    commands[id] = before.commandHandoffs[id];
  } else delete commands[id];
  assert.deepEqual({ ...after, commandHandoffs: commands }, before);
}

test('Policy mode: an unauthenticated or late reply leaves the paid claim open without delivery', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const run = await rejectedPurchase(), { world, drive } = run, { buyer } = world;
  const counts = run.counts(), state = await stateOf(buyer);

  // Checked as the buyer checks a seller answer: the unsigned, foreign-key-signed and altered copies of the rejection are refused.
  const { codes } = await buyer.call({ type: 'variants' });
  assert.deepEqual([codes.unsigned.verified, codes.resigned.verified, codes.altered.verified], [false, false, false]);
  assert.deepEqual([codes.unsigned.code, codes.resigned.code, codes.altered.code], ['peer_envelope_invalid', 'peer_signature_invalid', 'peer_response_mismatch']);

  let prior = state;
  for (const variant of [undefined, 'unsigned', 'resigned', 'altered']) {
    const recheck = await buyer.call({ type: 'recheck', variant });
    assert.deepEqual([recheck.paymentsRequests, recheck.unserved], [1, 0], variant ?? 'genuine');
    assertUnsettled(recheck.state, drive);
    assertClaimRetry(prior, recheck.state, variant === undefined ? 'answered' : 'pending');
    prior = recheck.state;
  }

  // A reply arriving after the buyer's timeout changes no saved result.
  await buyer.call({ type: 'open', access: 'installed', sellerRequestTimeoutMs: HELD_REPLY_REQUEST_TIMEOUT_MS });
  assert.deepEqual(await stateOf(buyer), prior, 'the reopened buyer reads the same purchase');
  const held = await buyer.call({ type: 'recheck', variant: 'held' });
  assert.deepEqual([held.outcome.result?.status, held.paymentsRequests, held.unserved], [state.status, 1, 0]);
  assertClaimRetry(prior, held.state, 'pending');
  assert.deepEqual((await buyer.call({ type: 'release' })).state, held.state, 'the late reply changes nothing');
  assert.deepEqual(await stateOf(buyer), held.state);
  assert.deepEqual(run.counts(), counts);
});

test('Policy mode: a failed conflict signing leaves no child process and no open world', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const opened = [], closed = [], closers = [];
  t.after(() => disposeInReverse(closers));
  const world = await openRejectionWorld({ close: (name, close) => { opened.push(name); closers.push({ name, close: async () => { closed.push(name); await close(); } }); } });
  const { node, sellerClaim } = world;
  await world.buyer.call({ type: 'open', access: 'installed' });
  const input = { dataDirectory: world.install.dataDirectory, rpcUrl: node.rpcUrl, caFile: node.caFile, sellerClaim, jobId: '01J8N4YV7YVYQ4DB7M8T000001', railId: 'demos-native:DEM',
    phaseIndex: 2, terms: { seller: sellerClaim, price: { amount: '1' } }, otherTransferHash: 'a'.repeat(64), otherBlockNumber: 1, nowMs: Date.now() };

  // The signer's node read is refused (its loader admits no port): the refusal is reported and the child is gone.
  const work = join(world.directory, 'refused-signer');
  mkdirSync(work, { mode: 0o700 });
  chmodSync(work, 0o700);
  const loader = cliFixtureLoader({ app: world.app, work, allowedPorts: [], nodeCa: node.caFile });
  const refused = await runConflictSigner({ work, loader, input }, () => assert.fail('nothing is handed off')).then(() => null, (error) => error);
  assert.match(refused?.code ?? '', /no-network trap/);
  assert.equal(alive(refused.signerPid), false, 'the signer child has exited');

  // The hand-off of the signed CREATE throws: that error is the one reported, and the child is gone.
  const handOff = new Error('TEST-hand-off-refused');
  const thrown = await seedConflictingEvidence({ ...input, node: { holdSignedCreate: async () => { throw handOff; } }, work: world.signerWork, loader: world.signerLoader, now: () => Date.now() })
    .then(() => null, (error) => error);
  assert.equal(thrown, handOff);
  assert.equal(alive(thrown.signerPid), false, 'the signer child has exited');

  // Everything the world opened closes, last first, and no port it served still listens.
  const ports = [node.rpcUrl, world.route.url, world.proxy.endpoint].map((url) => Number(new URL(url).port));
  await disposeInReverse(closers);
  assert.deepEqual(closed, [...opened].reverse());
  assert.deepEqual(await Promise.all(ports.map(refusesConnection)), [true, true, true]);
});

test('Policy mode: the first purchase has six CREATEs of five kinds and one payment', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const closers = [];
  t.after(() => disposeInReverse(closers));
  const world = await openRejectionWorld({ close: (name, close) => closers.push({ name, close }) }), { buyer, node, buyerIdentity, sellerClaim, credit, startConfig } = world;

  // The installed check: the seller runs the install's parsed config, and the node's enrollment answers, verified with that
  // config's trust pin, select exactly one current entry for each party.
  assert.deepEqual([startConfig.mode, startConfig.config.enrollmentAttestationKey, world.ready.status], [0o600, FIXTURE_ENROLLMENT_KEY, 200]);
  for (const claim of [buyerIdentity.claim, sellerClaim]) {
    assert.deepEqual((await verifiedEnrollment(world, claim)).map((entry) => [entry.claim, entry.revoked]), [[claim, false]], claim);
  }

  // Driven to a verified Deliverable, with no conflicting evidence seeded: the seller's first payments answer is its signed evidence.
  await buyer.call({ type: 'open', access: 'installed' });
  const before = node.snapshot(), { result: run } = await world.approving(() => buyer.call({ type: 'complete' })), after = node.snapshot();
  assert.equal(run.outcome.checkpoint, 'delivery-ready', JSON.stringify(run.outcome));
  assert.deepEqual(run.payments.map((entry) => [entry.route, entry.response.status, entry.verified, JSON.parse(Buffer.from(entry.response.body, 'base64').toString('utf8')).status]),
    [[PAYMENTS_PATH, 200, true, EVIDENCED]]);

  // The CREATEs since the snapshot, by role, are the ruled delivery-ready set; the one other new transaction is the payer's payment.
  const created = createsSince(before, after), parties = { jobId: run.outcome.jobId, buyerClaim: buyerIdentity.claim, sellerClaim };
  assert.deepEqual(byRole(created.map((create) => checkpointOf(create, parties))), byRole(PURCHASE_CREATE_CHECKPOINTS['delivery-ready']));
  assert.deepEqual(paymentsSince(before, after), [run.outcome.paymentHash]);
  const payment = (await nodeRead(node, 'getTxByHash', { hash: run.outcome.paymentHash })).content;
  assert.deepEqual([payment.type, payment.from, payment.to, payment.amount], ['native', buyerIdentity.address, addressForClaim(sellerClaim), Number(credit.priceOs)]);

  // The commitment's block time lies between the Agreement's generatedAt and now plus the allowed clock skew.
  const createOf = (kind) => created.find((create) => create.artifactKind === kind);
  const { generatedAt } = (await nodeRead(node, 'getTxByHash', { hash: createOf('Agreement').hash })).content.data[1].data;
  const { blockNumber } = await nodeRead(node, 'getTransactionStatus', { hash: createOf('FinalityCommitmentRecord').hash });
  const committedAt = (await nodeRead(node, 'getBlockByNumber', { blockNumber })).content.timestamp * 1000;
  assert.ok(generatedAt <= committedAt && committedAt <= Date.now() + DACS_SELLER_HTTP_LIMITS.maxClockSkewMs, `${generatedAt} <= ${committedAt}`);
});

test('Policy mode: SIGKILL after payment issue leaves one proven payment before observation', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const { world, before, cut, crashTx, atCrash, resumed } = await crashedPurchase(), { node, buyerIdentity, sellerClaim, credit } = world;

  // The buyer was killed while its payment broadcast's answer was held, and the node had included that payer-signed transfer.
  assert.deepEqual([cut.prepared?.type, cut.held?.method, cut.killed.signal], ['prepared', 'broadcastTx', 'SIGKILL']);
  assert.deepEqual([cut.held.answer.status, cut.held.answer.body?.result], [200, 200], 'the node accepted the held payment broadcast');  assert.deepEqual([crashTx.content.type, crashTx.content.from, crashTx.content.to, crashTx.content.amount], ['native', buyerIdentity.address, addressForClaim(sellerClaim), String(credit.priceOs)]);
  assert.equal((await nodeRead(node, 'getTransactionStatus', { hash: crashTx.hash })).state, 'included');
  assert.deepEqual(paymentsSince(before, atCrash.snapshot), [crashTx.hash], 'exactly one accepted payment');

  // The intent rebuilt from the price, the parties and the transfer's nonce and time is the guarded payload the wallet was asked to
  // send; the wallet call never returned, so no grant or send was written.
  const rebuilt = buildNativeTransferPayload({ from: buyerIdentity.address, to: addressForClaim(sellerClaim), amountOs: String(credit.priceOs), nonce: crashTx.content.nonce,
    timestamp: crashTx.content.timestamp, encoding: 'os-string' });
  assert.equal(sha256Hex(canonicalize(rebuilt.content.data)), sha256Hex(canonicalize(crashTx.content.data)));
  const frames = atCrash.frames.filter((frame) => frame.operationId === cut.prepared.operationId);
  assert.deepEqual(frames.map((frame) => [frame.kind, frame.requestHash]), ['guard-issue', 'approval-attempt'].map((kind) => [kind, sha256Hex(canonicalize(rebuilt))]));

  // The ruled pre-observation CREATEs, by role, and no payment evidence: the seller was never asked about the payment.
  const parties = { jobId: resumed.recheck.operation.terms.protocol.jobId, buyerClaim: buyerIdentity.claim, sellerClaim };
  assert.deepEqual(byRole(createsSince(before, atCrash.snapshot).map((create) => checkpointOf(create, parties))), byRole(PURCHASE_CREATE_CHECKPOINTS['post-issue-pre-observation']));

  // The fresh process found that transfer in the retained journal and sent nothing.
  assert.deepEqual([resumed.status.protocol.paymentRecovery?.txHash, resumed.status.protocol.paymentRecovery?.source], [crashTx.hash, 'retained-native-journal']);
  assert.deepEqual(paymentsSince(before, node.snapshot()), [crashTx.hash]);
});

test('Policy mode: a fresh buyer process resumes without another payment, sendTransaction or buyer approval', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const { world, cut, crashTx, atCrash, resumed, counts, ledgerRows } = await crashedPurchase();

  // Across both processes: one attempt, no grant and no send for the payment; the resumed process wrote no record at all.
  const frames = readBuyerEvents(world.paths.buyerEventsPath);
  assert.deepEqual(frames, atCrash.frames, 'the resumed process added no event record');
  assert.deepEqual(['approval-attempt', 'approval-grant', 'send'].map((kind) => frames.filter((frame) => frame.kind === kind && frame.operationId === cut.prepared.operationId).length), [1, 0, 0]);
  const counted = counts();
  assert.deepEqual([counted.payments, counted.nativePaymentApprovalAttempts, counted.nativePaymentApprovals, counted.buyerSendTransactions], [atCrash.counts.payments, 1, 0, 0]);

  // Nothing was signed or sent again: after the kill the proxy forwarded no confirmTx or broadcastTx.
  assert.deepEqual(world.proxy.requests.slice(cut.requestsAtKill).filter(({ method }) => method === 'confirmTx' || method === 'broadcastTx'), []);

  // The payment is the original one: the journal's hash, read back by the node in the block the receipt names.
  const status = await nodeRead(world.node, 'getTransactionStatus', { hash: crashTx.hash });
  assert.deepEqual([resumed.status.protocol.payment?.txHash, resumed.status.protocol.payment?.blockNumber, status.state], [crashTx.hash, status.blockNumber, 'included']);

  // Seller approvals are unique reservation-linked sign decisions. A recovered payment lets the seller's own SettlementEvidence and
  // Deliverable CREATEs follow, so every decision the resumed process adds pairs with one of those CREATEs; nothing else is added.
  const rows = ledgerRows(), reservations = signDecisions(rows).map((row) => row.reservationId);
  assert.equal(counted.sellerApprovals, reservations.length);
  const atCrashReservations = new Set(signDecisions(atCrash.rows).map((row) => row.reservationId));
  const added = signDecisions(rows).filter((row) => !atCrashReservations.has(row.reservationId)), sellerAddress = addressForClaim(world.sellerClaim);
  const resumedCreates = createsSince(atCrash.snapshot, world.node.snapshot());
  assert.ok(resumedCreates.every((create) => create.from === sellerAddress && ['SettlementEvidence', 'Deliverable'].includes(create.artifactKind)),
    JSON.stringify(resumedCreates));
  const pairing = pairCreatesWithApprovals(resumedCreates, rows);
  assert.deepEqual([added.map((row) => row.reservationId).sort(), pairing.pairs.length], [pairing.pairs.map(({ approval }) => approval.reservationId).sort(), resumedCreates.length]);
  assert.equal(new Set(reservations).size, reservations.length);

  // The resumed report's recheck is the observation of that hash and carries no send result.
  assert.deepEqual([Object.keys(resumed.recheck).sort(), resumed.recheck.verification.txHash, resumed.outcome], [['operation', 'verification'], crashTx.hash, { status: 'settled_verified' }]);
});

test('Policy mode: resumed seller CREATEs pair one for one with SettlementEvidence or Deliverable approvals', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const { world, before, atCrash, ledgerRows } = await crashedPurchase(), sellerAddress = addressForClaim(world.sellerClaim);

  // Zero to two CREATEs since the crash, each a SettlementEvidence or a Deliverable of the seller.
  const sellerCreates = createsSince(before, world.node.snapshot()).filter((create) => create.from === sellerAddress), resumedCreates = createsSince(atCrash.snapshot, world.node.snapshot());
  assert.ok(resumedCreates.length <= 2 && resumedCreates.every((create) => create.from === sellerAddress && ['SettlementEvidence', 'Deliverable'].includes(create.artifactKind)),
    JSON.stringify(resumedCreates));

  // Every seller CREATE of the purchase pairs with exactly one sign decision and its linked confirmation, and no decision is left over.
  const rows = ledgerRows(), pairing = pairCreatesWithApprovals(sellerCreates, rows);
  assert.deepEqual([pairing.pairs.length, pairing.unpairedCreates, pairing.unpairedApprovals], [sellerCreates.length, [], []]);

  // The sign decisions made since the crash are exactly those of the resumed CREATEs.
  const atCrashReservations = new Set(signDecisions(atCrash.rows).map((row) => row.reservationId)), resumedHashes = new Set(resumedCreates.map((create) => create.hash));
  assert.deepEqual(signDecisions(rows).filter((row) => !atCrashReservations.has(row.reservationId)).map((row) => row.reservationId).sort(),
    pairing.pairs.filter(({ create }) => resumedHashes.has(create.hash)).map(({ approval }) => approval.reservationId).sort());
});

test('Policy mode: resumed operation keeps job, Agreement and original payment hash', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const { world, before, cut, crashTx, atCrash, resumed } = await crashedPurchase(), { node, buyerIdentity, sellerClaim, credit } = world;

  // The resumed process rechecked the operation the first one prepared, for the job and Agreement the chain holds.
  const operation = resumed.recheck.operation, jobId = operation.terms.protocol.jobId;
  assert.equal(operation.id, cut.prepared.operationId);
  const agreement = createsSince(before, atCrash.snapshot).find((create) => create.artifactKind === 'Agreement');
  assert.deepEqual([agreement.from, agreement.logicalAddress], [buyerIdentity.address, `dacs3:agreement:${jobId}`]);
  const program = (await nodeRead(node, 'getTxByHash', { hash: agreement.hash })).content.data[1];
  assert.deepEqual([program.data.jobId, program.metadata.contentHash], [jobId, operation.state.protocol.planned.plan.agreementHash]);

  // After the recheck the public status projects the crash transfer itself, bound to its nonce and parties, from the retained journal.
  const { blockNumber } = await nodeRead(node, 'getTransactionStatus', { hash: crashTx.hash });
  assert.deepEqual(resumed.status.protocol.payment, { txHash: crashTx.hash, nonce: crashTx.content.nonce, payer: buyerIdentity.address, payee: addressForClaim(sellerClaim),
    amount: String(credit.priceOs), blockNumber });
  assert.deepEqual(resumed.status.protocol.paymentRecovery, { txHash: crashTx.hash, nonce: crashTx.content.nonce, source: 'retained-native-journal' });
  // A recovered payment's seller delivery follows the recovered transfer, so the resumed operation reaches delivery-ready.
  assert.deepEqual([resumed.status.status, resumed.status.protocol.stage], ['settled_verified', 'delivery-ready']);
});

test('Policy mode: resumed public statuses and private ledger disclose no seller cause or payment approval', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const { world, before, crashTx, ids, resumedBuyer, resumed, ledgerPath, counts, ledgerRows } = await crashedPurchase();

  // Every seller answer during the resume is a signed evidence answer, the signed fixed answer that the payment is in progress, which
  // the seller gives when its work takes longer than its answer wait, or the fixed operation_uncertain projection. None has a private member.
  let evidence = 0;
  for (const answer of resumed.sellerAnswers) {
    const body = JSON.parse(Buffer.from(answer.response.body, 'base64').toString('utf8'));
    const evidenced = answer.route === PAYMENTS_PATH && answer.response.status === 200 && answer.verified === true && body.status === EVIDENCED;
    const inProgress = answer.route === PAYMENTS_PATH && answer.response.status === 200 && answer.verified === true && canonicalize(body) === canonicalize(PAYMENT_IN_PROGRESS);
    if (evidenced) evidence++;
    assert.ok(evidenced || inProgress || (answer.response.status === 503 && canonicalize(body) === canonicalize(UNCERTAIN)), `seller answer ${answer.index}: ${answer.response.status} ${body.status ?? body.error} ${body.reason ?? ''}`);
    assert.deepEqual(privateMembers(body), []);
  }
  assert.ok(evidence > 0, 'the resume ends on signed evidence');
  assert.deepEqual(privateMembers(resumed.status), []);

  // Every sign decision keeps its exact request text, its hash and a reservation of its own; the ledger stays private.
  const decisions = signDecisions(ledgerRows());
  assert.ok(decisions.every((row) => sha256Hex(JSON.stringify(row.request)) === row.approvalHash));
  assert.equal(new Set(decisions.map((row) => row.reservationId)).size, decisions.length);
  assert.deepEqual([statSync(dirname(ledgerPath)).mode & 0o777, statSync(ledgerPath).mode & 0o777], [0o700, 0o600]);

  // A repeated reconciliation leaves the status, all seven counts and every sign decision as they were.
  const counted = counts(), { result: again } = await world.approving(() => resumedBuyer.call({ type: 'resume', ...ids }));
  assert.deepEqual(again.status, resumed.status);
  assert.deepEqual(counts(), counted);
  assert.deepEqual(signDecisions(ledgerRows()), decisions);

  // No ledger line asks for a native transfer. The seller's own evidence CREATEs may name the recovered payment; nothing else may.
  const ledger = readFileSync(ledgerPath, 'utf8');
  const naming = paymentLines(ledger, crashTx.hash).map((line) => JSON.parse(JSON.parse(line).requestBytes ?? 'null'));
  assert.deepEqual(naming.filter((request) => !['SettlementEvidence', 'Deliverable'].includes(request?.content?.artifactKind) || isNativeTransfer(request)), []);
  assertPaymentLinesFindInserted(ledger, crashTx.hash);

  // Without the commitment's sign decision, or without that decision's confirmation link, its CREATE pairs with nothing.
  const commitment = createsSince(before, world.node.snapshot()).find((create) => create.artifactKind === 'FinalityCommitmentRecord'), rows = ledgerRows();
  const sign = pairCreatesWithApprovals([commitment], rows).pairs[0]?.approval;
  assert.equal(sign?.artifactKind, 'FinalityCommitmentRecord', 'control: the commitment pairs with its sign decision');
  assert.deepEqual(pairCreatesWithApprovals([commitment], rows.filter((row) => row !== sign)).unpairedCreates, [commitment]);
  const unlinked = pairCreatesWithApprovals([commitment], rows.map((row) => (row === sign ? { ...row, confirmed: null } : row)));
  assert.deepEqual([unlinked.pairs, unlinked.unpairedCreates], [[], [commitment]]);
});
