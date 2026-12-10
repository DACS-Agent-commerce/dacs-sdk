// The installed seller's first payments answer and what later passive reads do with it. The seller is installed from the
// prepared consumer (npm run seller:prepare, DACS_SELLER_SMOKE_DIR) and started from its packed unit's start line; the buyer
// runs in a process of its own (disposition-world.mjs). Before the purchase's Agreement is signed, the seller's own key signs a
// SettlementEvidence for the purchase that names another transfer, so the seller's first payments answer is its signed
// rejection, and every later read must leave that purchase unsettled without a new write, payment or approval.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { ARTIFACT_SEPARATORS, canonicalize, finalityCommitmentAddress, isComponentSignature, isSettlementEvidence, verifyComponentSignature } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { PURCHASE_CREATE_CHECKPOINTS } from '../../packages/dacs-client/src/index.mjs';
import { SELLER_APPROVAL_LEDGER_FILE } from '../../packages/dacs-seller/src/cli/config.mjs';
import { addressForClaim } from '../../packages/dacs-seller/src/dacs/demos-claims.mjs';
import { claimPublicKeyRaw } from '../../packages/dacs-seller/src/dacs/purchase-protocol.mjs';
import { parsePolicyLedger } from '../../packages/dacs-seller/src/devnet-demo/operator-approval.mjs';
import { cliFixtureLoader } from '../../packages/dacs-seller/test/helpers/cli-fixture-loader.mjs';
import { FIXTURE_ENROLLMENT_KEY } from '../../packages/dacs-seller/test/helpers/installed-cli-world.mjs';
import { disposeInReverse, MANDATE_CAP_OS, readBuyerEvents } from './client-purchase.mjs';
import { dispositionCounts } from './disposition-counts.mjs';
import { checkSeedSignature, flippedSignatureValue, httpsJson, nodeRead, openRejectionWorld, PUBLIC_ORIGIN, runConflictSigner, seedConflictingEvidence,
  sendConflictTransfer } from './disposition-world.mjs';
import { WORLD_RECEIPT_FEE_CEILINGS } from './shared-purchase-node.mjs';

const INSTALLED_TEST_TIMEOUT_MS = 900_000;
// The preload of a re-held kit. The kit-client runner's own loader serves the admitted guard, and the two cannot be loaded together.
const HELD_KIT_PRELOAD_URL = new URL('../../packages/dacs-seller/test/helpers/kit-guard-fixture-held.mjs', import.meta.url).href;
const PAYMENTS_PATH = DACS_SELLER_HTTP_PATHS.payments;
const REJECTION = Object.freeze({ status: 'rejected', reason: 'native-payment-evidence-scope-mismatch' });
// Members that would carry the seller's private error text or code into a public answer.
const PRIVATE_MEMBERS = ['anchorError', 'reconcileError', 'nativeReadCode', 'message', 'cause'];
// The stages a buyer reaches only once a payment is settled and its delivery ready.
const FINAL_STAGES = ['delivery-ready', 'delivered'];
const OS_PER_DEM = 1_000_000_000n;
// The buyer's seller request timeout when it rechecks a reply the seller holds back: the shortest the buyer accepts.
const HELD_REPLY_REQUEST_TIMEOUT_MS = 1000;
const OVER_CEILINGS = Object.freeze({ payFeeCeilingOs: '4000000000', anchorFeeCeilingOs: '4000000000' });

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
    const ids = await buyer.waitFor('identifiers', from);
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
    ['rejected', 'indeterminate', 'public-projection-missing']);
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
  assert.equal(requests.find((entry) => entry.request.header !== null).verified, true, 'the first signed answer verifies');

  // The commit answer carried the seller's signed commitment CREATE, which the buyer authenticated: it passed agreement_pending.
  const commitAnswer = requests.map((entry) => JSON.parse(Buffer.from(entry.response.body, 'base64').toString('utf8'))).find((body) => body.publicSignedCreates);
  const commitment = run.afterAnswer.creates.find((create) => create.artifactKind === 'FinalityCommitmentRecord');
  assert.equal(commitAnswer.publicSignedCreates[finalityCommitmentAddress(ids.jobId)].hash, commitment.hash);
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

test('Policy mode: without seller access, on another origin or without the commitment receipt reader, no seller request is sent', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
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
  await assert.rejects(buyer.call({ type: 'drive' }), /the buyer world has no seller signer/);
  const otherOrigin = controlPaths('other-origin');
  await assert.rejects(buyer.call({ type: 'open', access: 'wrong-origin', paths: otherOrigin }), /sellerAccess\.sellerRoute\.publicOrigin must match fixture\.sellerPublicEndpoint/);
  assert.deepEqual(Object.values(otherOrigin).map(existsSync), [false, false, false]);
  assert.equal((await buyer.call({ type: 'requests' })).requests.length, sent, 'neither control sent a seller request');

  await buyer.call({ type: 'open', access: 'no-reader' });
  const unread = await world.approving(async () => {
    const from = buyer.messages.length, driving = buyer.call({ type: 'drive' }).then(() => null, (error) => error);
    if ((await buyer.waitFor('identifiers', from))?.type === 'identifiers') buyer.send({ type: 'seeded' });
    return driving;
  });
  // The report observed the payment, then its payments request failed at the buyer's own signing step.
  const saved = JSON.parse(unread.result.message.slice(unread.result.message.indexOf('{')));
  assert.equal(saved.stage, 'payment-observed');
  assert.match(JSON.stringify(saved), /"causeCode":"client-sign"/);
  const { requests } = await buyer.call({ type: 'requests' });
  assert.equal(requests.filter((entry) => entry.route === PAYMENTS_PATH).length, 0, 'no payments request was sent');
  assert.ok(requests.some((entry) => entry.response?.status === 200 && entry.verified === true), 'the earlier signed requests reached the seller');
});

test('Policy mode: the first payments answer comes from the seller for the exact request and exposes no private cause', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const { world, drive, ids, seed, seedRead, transfer } = await rejectedPurchase(), { buyer, node, sellerClaim } = world;

  // The seller's own signed HTTP 200 rejection of the exact request the buyer signed.
  assert.deepEqual([drive.httpStatus, drive.answer.status, drive.answer.reason], [200, REJECTION.status, REJECTION.reason]);
  assert.deepEqual([drive.wire.payload.path, drive.wire.payload.jobId, drive.wire.payload.seller, drive.wire.status], [PAYMENTS_PATH, ids.jobId, sellerClaim, 200]);
  assert.deepEqual(JSON.parse(Buffer.from(drive.wire.body, 'base64').toString('utf8')), drive.answer);
  assert.equal(drive.verified, true);
  assert.deepEqual([drive.receipt.principal, drive.receipt.audience, canonicalize(drive.receipt.body)], [sellerClaim, world.buyerIdentity.claim, canonicalize(drive.answer)]);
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

test('Policy mode: same-process passive reconciliation keeps the genuine first rejection and fabricates no finality', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const run = await rejectedPurchase(), { world, drive } = run, { buyer } = world;
  const counts = run.counts(), state = await stateOf(buyer);
  assertUnsettled(state, drive);

  assert.deepEqual([state.nativeEvidence.sellerStatus, state.nativeEvidence.reason], [REJECTION.status, REJECTION.reason], 'the first answer is kept as it was');

  // The stored signed request, sent again as it was within its signed lifetime, is refused by the seller as a replay, in a
  // signed answer for that same request: it is no second outcome.
  const { replay } = run;
  assert.deepEqual([replay.status, replay.verified, replay.receipt.messageHash], [409, true, drive.receipt.messageHash]);
  assert.deepEqual(JSON.parse(Buffer.from(replay.body, 'base64').toString('utf8')), { error: 'peer_request_replayed', message: 'peer_request_replayed' });

  // The buyer's own recheck, in the world that made the purchase, sends the seller one new signed payments request, keeps the
  // receipt and settles nothing.
  const recheck = await buyer.call({ type: 'recheck' });
  assert.equal(recheck.paymentsRequests, 1);
  assertUnsettled(recheck.state, drive);
  assert.deepEqual(recheck.state, state);
  assert.deepEqual(await stateOf(buyer), state);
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
  const paymentLines = (text) => text.split('\n').filter(Boolean).filter((line) => line.includes(drive.paymentHash) || line.includes('native DEM transfer'));
  const ledger = readFileSync(ledgerPath, 'utf8');
  assert.deepEqual(paymentLines(ledger), []);
  const inserted = JSON.stringify({ ...JSON.parse(ledger.split('\n')[0]), requestBytes: canonicalize({ content: { action: 'native DEM transfer', txHash: drive.paymentHash } }) });
  assert.equal(paymentLines(`${ledger}${inserted}\n`).length, 1);
});

test('Policy mode: a passive answer that is not the authenticated signed rejection stays indeterminate and never settles', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async () => {
  const run = await rejectedPurchase(), { world, drive } = run, { buyer } = world;
  const counts = run.counts(), state = await stateOf(buyer);

  // Checked as the buyer checks a seller answer: the unsigned, foreign-key-signed and altered copies of the rejection are refused.
  const { codes } = await buyer.call({ type: 'variants' });
  assert.deepEqual([codes.unsigned.verified, codes.resigned.verified, codes.altered.verified], [false, false, false]);
  assert.deepEqual([codes.unsigned.code, codes.resigned.code, codes.altered.code], ['peer_envelope_invalid', 'peer_signature_invalid', 'peer_response_mismatch']);

  // Each copy is served in place of the seller's answer to the new signed payments request the recheck sends, in the world that
  // made the purchase; the purchase stays as it was.
  for (const variant of [undefined, 'unsigned', 'resigned', 'altered']) {
    const recheck = await buyer.call({ type: 'recheck', variant });
    assert.deepEqual([recheck.paymentsRequests, recheck.unserved], [1, 0], variant ?? 'genuine');
    assertUnsettled(recheck.state, drive);
    assert.deepEqual(recheck.state, state, variant ?? 'genuine');
  }

  // A reply held past the buyer's own request deadline ends the recheck the same way, with the timeout as its recorded cause, and so
  // does the held reply's later release. The buyer reopens on the same files with a one second seller request timeout: the purchase
  // itself waits longer than that for the operator's approvals.
  await buyer.call({ type: 'open', access: 'installed', sellerRequestTimeoutMs: HELD_REPLY_REQUEST_TIMEOUT_MS });
  assert.deepEqual(await stateOf(buyer), state, 'the reopened buyer reads the same purchase');
  const held = await buyer.call({ type: 'recheck', variant: 'held' });
  assert.deepEqual([held.outcome.result?.status, held.paymentsRequests, held.unserved], [state.status, 1, 0]);
  assert.equal(held.outcome.result?.attempt?.causeCode, 'timeout', 'the recheck ended when the held reply ran into its deadline');
  assert.deepEqual(held.state, state);
  assert.deepEqual((await buyer.call({ type: 'release' })).state, state, 'the late reply changes nothing');
  assert.deepEqual(await stateOf(buyer), state);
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
