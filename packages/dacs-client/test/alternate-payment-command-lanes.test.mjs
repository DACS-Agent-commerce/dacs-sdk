// Real delegatedCommands / effectCommand isolation between alternate-hash requests
// (protocol.alternateCommandHandoffs) and approved-payment requests (protocol.delegatedCommandHandoffs):
// all four orderings (alt answered then first, alt pending then first, first answered then alt,
// first pending then alt), each with a real SIGKILL child process reading the persisted SQLite file
// in between, plus older purchase compatibility and withheld-refusal isolation.
import assert from 'node:assert/strict';
import test from 'node:test';

const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { ALT_HASH, PAYMENTS, altOf, decodeBody, paymentEntries, protocolOf, restartAfterKill, sentPayments, setupPaid, signedAlternateAnswer, withheldAnswer } = await import('./helpers/alternate-payment-lanes.mjs');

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
      const ops = { get: pipe.holder.get, transition: (id, from, to, change) => ({ ...pipe.holder.get(), id, status: to, state: change.state }) };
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
  const terms = { protocol: { partyCheck: 'two-sided' } };
  let row = { terms, state: { protocol: { delegatedCommandHandoffs: original,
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
  row = { terms, state: { protocol: { sessionBegin: { scope: {} }, sellerRequests: { 'session:alt': { answer: 'old' } },
    paymentProgress: progress, alternatePaymentProgress: { requestId: 'alt', lookup: false },
    delegatedCommandHandoffs: primary, alternateCommandHandoffs: { previous: prior, alt: lookup } } } };
  run(pipe, DACS_SELLER_HTTP_PATHS, prior);
  const updated = row.state.protocol;
  assert.deepEqual(Object.keys(updated.alternateCommandHandoffs), ['alt']);
  assert.deepEqual(Object.keys(updated.delegatedCommandHandoffs), ['previous']);
  assert.deepEqual(updated.paymentProgress, progress);
  assert.equal(updated.sellerRequests['session:alt'].answer, undefined);
});
