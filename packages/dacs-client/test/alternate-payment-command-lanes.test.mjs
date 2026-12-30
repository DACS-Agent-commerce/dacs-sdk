// Real delegatedCommands / effectCommand isolation between alternate-hash requests
// (protocol.alternateCommandHandoffs) and approved-payment requests (protocol.delegatedCommandHandoffs):
// all four orderings (alt answered then first, alt pending then first, first answered then alt,
// first pending then alt), each with a real SIGKILL child process reading the persisted SQLite file
// in between, plus older purchase compatibility and withheld-refusal isolation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalSellerSettlementId, contentHash, paymentEvidenceAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');

const CHILD = fileURLToPath(new URL('./fixtures/alternate-command-lanes-child.mjs', import.meta.url));
const PAYMENTS = DACS_SELLER_HTTP_PATHS.payments;
const COMMANDS = '/dacs/v1/sessions/commands';
const ALT_HASH = sha256Hex('TEST-alt-command-lane');
const RAIL = 'demos-native:DEM';
const PHASE = 2;

const protocolOf = (b, p) => b.stored(p.id).state.protocol;
const decodeBody = (entry) => JSON.parse(Buffer.from(entry.bodyB64, 'base64url').toString('utf8'));
const bodyOf = (request) => JSON.parse(request.body.toString('utf8'));
const paymentEntries = (map) => Object.entries(map ?? {}).filter(([, entry]) => entry.route === PAYMENTS);
const sentPayments = (b) => b.sent(COMMANDS).map(bodyOf).filter((body) => body.body.route === PAYMENTS);
const altOf = (txHash, blockNumber = 9) => ({
  txHash,
  blockNumber,
  signerDiffers: true,
  observedAt: new Date().toISOString(),
  eligible: true,
});

function killAfterCheckingLanes(savedBuyer, operationId, expectPrimary, expectAlternate) {
  const child = spawnSync(process.execPath, [...process.execArgv, CHILD, JSON.stringify({
    dbPath: savedBuyer,
    operationId,
    expectPrimary,
    expectAlternate,
  })], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

function restartAfterKill(b, p, savedBuyer, expectPrimary, expectAlternate) {
  killAfterCheckingLanes(savedBuyer, p.id, expectPrimary, expectAlternate);
  const row = b.db.prepare('SELECT terms FROM operations WHERE id = ?').get(p.id);
  const savedTerms = row.terms, savedHash = b.db.prepare('SELECT terms_hash FROM operations WHERE id = ?').get(p.id).terms_hash;
  const aligned = JSON.parse(savedTerms);
  aligned.protocol.wireProfile = { ...aligned.protocol.wireProfile, chainIdentity: aligned.domain.chainIdentity };
  b.writeStore('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?', JSON.stringify(aligned), contentHash(aligned), p.id);
  b.restart();
  b.writeStore('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?', savedTerms, savedHash, p.id);
}

function signedAlternateAnswer(b, jobId, txHash) {
  const evAddr = paymentEvidenceAddress(jobId, RAIL, PHASE);
  const settlementId = canonicalSellerSettlementId({ kind: 'demos', txHash });
  return resignedAnswer(b, () => ({
    status: 'payment-evidenced',
    jobId,
    settlementId,
    evidenceAddress: evAddr,
    signedProjection: JSON.stringify({ hash: sha256Hex('TEST-alt-proj'), content: { from: 'TEST-seller' } }),
    delivery: { status: 'delivery-ready', logicalAddress: `dacs4:deliverable:${jobId}` },
  }), 200);
}

function withheldAnswer(b) {
  const cause = ['explicit', 'resume', 'required'].join('_');
  return resignedAnswer(b, () => ({ error: 'seller_stopped', message: 'TEST stopped', cause }), 503);
}

async function setupPaid(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-alt-lanes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const savedBuyer = join(dir, 'state.sqlite');
  const b = await delegatedBuyerWorld(t, { paid: true, savedBuyer, createBuyer: true });
  const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: b.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: b.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
  const presentationSignature = b.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: presentationSignature });
  await p.call('agreementSubmit', { agreementSignature: b.walletSign(request.agreementMessage) });
  await b.handOff(p);
  return { b, p, savedBuyer, jobId: b.stored(p.id).terms.protocol.jobId };
}

test('alternate hash answered then approved payment lands across SIGKILL restart sends each hash with its own bytes', async (t) => {
  const { b, p, savedBuyer, jobId } = await setupPaid(t);
  const sigsBefore = b.signatures();
  b.changeNext(PAYMENTS, signedAlternateAnswer(b, jobId, ALT_HASH));
  await b.internalProtocol.readAlternateDelivery(b.stored(p.id), b.coordinates(p.id), altOf(ALT_HASH));

  assert.equal(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs).length, 0);
  const altEntries = paymentEntries(protocolOf(b, p).alternateCommandHandoffs);
  assert.equal(altEntries.length, 1);
  assert.equal(altEntries[0][1].stage, 'answered');
  assert.equal(decodeBody(altEntries[0][1]).body.payload.txHash, ALT_HASH);

  restartAfterKill(b, p, savedBuyer, [], [{ stage: 'answered', txHash: ALT_HASH }]);

  const firstHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash: firstHash });

  const primaryEntries = paymentEntries(protocolOf(b, p).delegatedCommandHandoffs);
  assert.equal(primaryEntries.length, 1);
  assert.equal(decodeBody(primaryEntries[0][1]).body.payload.txHash, firstHash);
  assert.equal(primaryEntries[0][1].stage, 'answered');
  assert.deepEqual(sentPayments(b).map((body) => body.body.payload.txHash), [ALT_HASH, firstHash]);
  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(b.signatures(), sigsBefore);
});

test('alternate hash pending then approved payment lands across SIGKILL restart does not block with stored_request_mismatch', async (t) => {
  const { b, p, savedBuyer } = await setupPaid(t);
  const sigsBefore = b.signatures();
  b.gate(PAYMENTS, 'lose-request');
  await b.internalProtocol.readAlternateDelivery(b.stored(p.id), b.coordinates(p.id), altOf(ALT_HASH));

  assert.equal(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs).length, 0);
  const altEntries = paymentEntries(protocolOf(b, p).alternateCommandHandoffs);
  assert.equal(altEntries.length, 1);
  assert.equal(altEntries[0][1].stage, 'pending');
  assert.equal(decodeBody(altEntries[0][1]).body.payload.txHash, ALT_HASH);

  restartAfterKill(b, p, savedBuyer, [], [{ stage: 'pending', txHash: ALT_HASH }]);

  const firstHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash: firstHash });

  const primaryEntries = paymentEntries(protocolOf(b, p).delegatedCommandHandoffs);
  assert.equal(primaryEntries.length, 1);
  assert.equal(decodeBody(primaryEntries[0][1]).body.payload.txHash, firstHash);
  assert.equal(primaryEntries[0][1].stage, 'answered');
  assert.equal(paymentEntries(protocolOf(b, p).alternateCommandHandoffs)[0][1].stage, 'pending');
  assert.deepEqual(sentPayments(b).map((body) => body.body.payload.txHash), [ALT_HASH, firstHash]);
  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(b.signatures(), sigsBefore);
});

test('approved payment answered then alternate hash asked across SIGKILL restart sends each hash with its own bytes', async (t) => {
  const { b, p, savedBuyer, jobId } = await setupPaid(t);
  const sigsBefore = b.signatures();
  const firstHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash: firstHash });

  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs).length, 1);
  assert.equal(paymentEntries(protocolOf(b, p).alternateCommandHandoffs).length, 0);

  restartAfterKill(b, p, savedBuyer, [{ stage: 'answered', txHash: firstHash }], []);

  b.changeNext(PAYMENTS, signedAlternateAnswer(b, jobId, ALT_HASH));
  await b.internalProtocol.readAlternateDelivery(b.stored(p.id), b.coordinates(p.id), altOf(ALT_HASH));

  const primaryEntries = paymentEntries(protocolOf(b, p).delegatedCommandHandoffs);
  const altEntries = paymentEntries(protocolOf(b, p).alternateCommandHandoffs);
  assert.equal(primaryEntries.length, 1);
  assert.equal(decodeBody(primaryEntries[0][1]).body.payload.txHash, firstHash);
  assert.equal(altEntries.length, 1);
  assert.equal(decodeBody(altEntries[0][1]).body.payload.txHash, ALT_HASH);
  assert.deepEqual(sentPayments(b).map((body) => body.body.payload.txHash), [firstHash, ALT_HASH]);
  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(b.signatures(), sigsBefore);
});

test('approved payment pending then alternate hash asked across SIGKILL restart does not block either lane', async (t) => {
  const { b, p, savedBuyer, jobId } = await setupPaid(t);
  const sigsBefore = b.signatures();
  b.gate(PAYMENTS, 'lose-request');
  const firstHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash: firstHash });

  const primaryBefore = paymentEntries(protocolOf(b, p).delegatedCommandHandoffs);
  assert.equal(primaryBefore.length, 1);
  assert.equal(primaryBefore[0][1].stage, 'pending');
  assert.equal(paymentEntries(protocolOf(b, p).alternateCommandHandoffs).length, 0);

  restartAfterKill(b, p, savedBuyer, [{ stage: 'pending', txHash: firstHash }], []);

  b.changeNext(PAYMENTS, signedAlternateAnswer(b, jobId, ALT_HASH));
  await b.internalProtocol.readAlternateDelivery(b.stored(p.id), b.coordinates(p.id), altOf(ALT_HASH));

  assert.equal(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs)[0][1].stage, 'pending');
  assert.equal(paymentEntries(protocolOf(b, p).alternateCommandHandoffs).length, 1);
  assert.equal(decodeBody(paymentEntries(protocolOf(b, p).alternateCommandHandoffs)[0][1]).body.payload.txHash, ALT_HASH);
  assert.deepEqual(sentPayments(b).map((body) => body.body.payload.txHash), [firstHash, ALT_HASH]);

  await b.internalProtocol.recheck(b.stored(p.id), b.coordinates(p.id), {});
  assert.equal(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs).some(([, e]) => e.stage === 'answered' && decodeBody(e).body.payload.txHash === firstHash), true);
  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(b.signatures(), sigsBefore);
});

test('older purchase without alternateCommandHandoffs opens cleanly and withheld refusal on alternate lane does not suspend approved payment', async (t) => {
  const { b, p } = await setupPaid(t);
  assert.equal(Object.hasOwn(protocolOf(b, p), 'alternateCommandHandoffs'), false);
  b.changeNext(PAYMENTS, withheldAnswer(b));
  await b.internalProtocol.readAlternateDelivery(b.stored(p.id), b.coordinates(p.id), altOf(ALT_HASH));
  assert.equal(protocolOf(b, p).sellerSuspension, undefined);
  assert.equal(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs).length, 0);
  assert.equal(paymentEntries(protocolOf(b, p).alternateCommandHandoffs).length, 1);

  const firstHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash: firstHash });
  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(decodeBody(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs)[0][1]).body.payload.txHash, firstHash);
});

test('reading a saved withheld alternate answer again preserves the original lane and suspension state', async t => {
  const { b, p } = await setupPaid(t);
  const read = () => b.internalProtocol.readAlternateDelivery(b.stored(p.id), b.coordinates(p.id), altOf(ALT_HASH));
  b.changeNext(PAYMENTS, withheldAnswer(b));
  await read();
  const saved = paymentEntries(protocolOf(b, p).alternateCommandHandoffs);
  assert.equal(saved.length, 1);
  assert.equal(saved[0][1].stage, 'answered');
  const answers = () => b.events(p.id).filter(event => event.type === 'protocol_seller_command_answered' &&
    event.data.route === PAYMENTS && event.data.requestId === saved[0][0]);
  assert.equal(answers().length, 1);
  const sent = sentPayments(b).length;
  await read();
  assert.equal(answers().length, 1);
  assert.equal(sentPayments(b).length, sent);
  assert.deepEqual(paymentEntries(protocolOf(b, p).alternateCommandHandoffs), saved);
  assert.deepEqual(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs), []);
  assert.equal(protocolOf(b, p).sellerSuspension, undefined);
});

// Exercise saving and replaying the refusal independently of host startup and the restart worker.
test('an alternate command writes and reuses a withheld answer without suspending the purchase', async () => {
  const { privateModule } = await import('../../dacs-seller/test/helpers/private-module.mjs');
  const { run } = await privateModule(new URL('../src/dacs/protocol-purchases.mjs', import.meta.url), [], source => `
    import { paymentLookup } from './payment-progress.mjs';
    import { sessionRequestKey } from './seller-session-records.mjs';
    import { SELLER_ANSWER_CLASS } from './seller-response-class.mjs';
    ${source.match(/const progressGenerationOf = .*;/)[0]}
    ${source.match(/const sameProgress = .*;/)[0]}
    import { routeEntries } from './delegated-commands.mjs';
    import { canonicalize } from '@kynesyslabs/dacs';
    ${source.match(/const heldEvidence = .*;/)[0]}
    export function run(pipe, DACS_SELLER_HTTP_PATHS, replacement) {
      const BINDING_GATED_ROUTES = new Set([DACS_SELLER_HTTP_PATHS.payments]), sellerRequestTimeoutMs = 100;
      const EXPLICIT_RESUME_REQUIRED = 'withheld', withheldPaymentError = () => Error('withheld');
      const savedCommandBody = entry => entry.body, commandExpectation = () => ({}), keepBinding = () => {};
      const refusedWithoutResult = () => false;
      const answeredHandoffEntry = entry => ({ ...entry, answer: {}, refusal: { cause: EXPLICIT_RESUME_REQUIRED }, stage: 'answered' });
      const db = {}, transaction = (_, work) => work();
      const ops = { get: pipe.holder.get, transition: (id, from, to, change) => ({ id, status: to, state: change.state }) };
      ${source.slice(source.indexOf('  function save(operation, patch,'), source.indexOf('  // chain readback: keep signed CREATE'))}
      ${source.slice(source.indexOf('  const ALT_HANDOFFS ='), source.indexOf('  function delegatedCommands('))}
      ${source.slice(source.indexOf('  async function runCommand('), source.indexOf('  function sendResume('))}
      ${source.slice(source.indexOf('  function saveAnswer('), source.indexOf('  function keepBinding('))}
      ${source.slice(source.indexOf('  const saveHandoffEntry ='), source.indexOf('  const listingPinFor ='))}
      if (replacement) return saveAnswer(pipe.holder, 'alt', () => ({ entry: replacement, patch: {} }), undefined, ALT_HANDOFFS);
      return runCommand({ ...pipe, handoffs: ALT_HANDOFFS }, 'alt');
    }
  `);
  const original = { approved: { stage: 'pending', route: PAYMENTS } };
  let row = { state: { protocol: { delegatedCommandHandoffs: original,
    alternateCommandHandoffs: { alt: { route: PAYMENTS, body: { txHash: ALT_HASH }, stage: 'pending' } } } } };
  const sent = [], finished = [];
  const pipe = { holder: { get: () => row, set: value => { row = value; } },
    failures: { send: work => work() }, requestRecords: { suspend: () => assert.fail('unexpected suspension') },
    client: { command: async ({ body }) => { sent.push(body.txHash); return { finish: value => finished.push(value) }; } } };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(run(pipe, DACS_SELLER_HTTP_PATHS), /withheld/);
    assert.equal(row.state.protocol.alternateCommandHandoffs.alt.stage, 'answered');
    assert.equal(row.state.protocol.revision, 1);
    assert.equal(row.state.protocol.progressGeneration, 1);
    assert.deepEqual(row.state.protocol.delegatedCommandHandoffs, original);
  }
  assert.deepEqual(sent, [ALT_HASH]);
  assert.deepEqual(finished, [undefined]);

  // A lookup replaces progress and compacts matching evidence only in the lane being saved.
  const prior = { route: PAYMENTS, reaskOf: 'first', stage: 'answered', body: { body: { payload: { txHash: ALT_HASH } } },
    answer: { result: { answer: { delivery: { status: 'delivery-ready', evidencePublication: 'held-readback-only' } } } } };
  const lookup = { ...prior, answer: { result: { answer: { status: 'held', reason: 'payment_in_progress' } } } };
  const primary = { previous: prior }, progress = { requestId: 'approved' };
  row = { state: { protocol: { sessionBegin: { scope: {} }, sellerRequests: { 'session:alt': { answer: 'old' } },
    paymentProgress: progress, alternatePaymentProgress: { requestId: 'alt', lookup: false },
    delegatedCommandHandoffs: primary, alternateCommandHandoffs: { previous: prior, alt: lookup } } } };
  run(pipe, DACS_SELLER_HTTP_PATHS, prior);
  const updated = row.state.protocol;
  assert.deepEqual(Object.keys(updated.alternateCommandHandoffs), ['alt']);
  assert.deepEqual(Object.keys(updated.delegatedCommandHandoffs), ['previous']);
  assert.deepEqual(updated.paymentProgress, progress);
  assert.equal(updated.sellerRequests['session:alt'].answer, undefined);
});
