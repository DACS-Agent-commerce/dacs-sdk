// Each writer is killed with the database open. The next process repeats the reads and the same idempotent request.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentHash } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
setPurchaseAdmission('testnet-tp1');
const client = await import('../../src/index.mjs');
const { answeredHandoffEntry } = await import('../../src/dacs/delegated-commands.mjs');
const { bindHostStop } = await import('../../src/host-stop.mjs');
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createOperationStore } = await import('./purchase-integrity-operations.mjs');
const [, , file, step] = process.argv, db = openDatabase(file), store = client.createSqlitePurchaseStore();
const options = { db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86400000 };
const ops = client.createPurchaseOperations(options), raw = createOperationStore(options);
const answer = JSON.parse(readFileSync(0, 'utf8')), signature = answer.message.split(' ').at(-1);
function check(name, value) {
  const text = JSON.stringify(value);
  for (const word of ['refusedAnswer', answer.error, signature]) assert.ok(!text.includes(word), name);
}

const accounts = client.createLocalPurchaseAccount({ db, store, wallet: '0x' + 'a'.repeat(64) });
const { binding, currentLocal } = await bindFixture();
const { accountId } = accounts, jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV', idempotencyKey = 'TEST-purchase', seller = 'TEST-seller';
const agreement = { hash: 'TEST-hash', ref: { contentHash: 'TEST-hash' }, terms: { seller, deadline: 1 },
  artifact: { terms: { deadline: 1 }, parties: [{ role: 'seller', primaryClaim: seller }] } };
const terms = { buyer: { wallet: accounts.listWallets(accountId)[0].address }, seller: { claim: seller, payee: 'TEST-payee' }, protocol: { jobId, wireProfile: binding.profile },
  price: { amountOs: '1000000000' }, listing: { listingId: 'TEST', version: 1, contentHash: 'f'.repeat(64) },
  network: 'testnet', rail: 'demos-native:DEM', domain: { network: 'testnet', chainIdentity: binding.profile.chainIdentity, mode: 'public-chain-read' } };
const route = DACS_SELLER_HTTP_PATHS.payments, sellerSuspension = { id: 'TEST-held', cause: 'explicit_resume_required', path: route };
const pending = { jobId, route, resumeOf: 'TEST-withheld', stage: 'pending', unresolved: true, resumeSuspension: sellerSuspension };
const wire = { request: { requestId: 'TEST-resume' }, result: { answer } };
const received = answeredHandoffEntry(pending, wire.request, Buffer.from(JSON.stringify(wire)), 503);
const entry = { ...pending, refusedAnswer: { status: received.refusal.status, answer: received.answer } };
const state = { protocol: { stage: 'payment-evidenced', agreement, commitment: { verifiedAt: 1 }, sellerSuspension,
  delegatedCommandHandoffs: { first: entry, second: entry } } };
const created = ops.createIdempotent({ accountId, jobId, idempotencyKey, kind: 'purchase', request: {}, status: 'broadcast_reported',
  terms, termsHash: contentHash(terms), expiresAt: new Date(Date.now() + 86400000).toISOString(), state });
const { operation, handoffToken: token } = created, { id } = operation;
assert.equal(created.created, step === 'create');
check('idempotent result', created);
check('store readers', [ops.get(accountId, id), ops.findByKey(accountId, 'purchase', idempotencyKey), ops.getByHandoff(id, token)]);
assert.deepEqual(operation.state.protocol.delegatedCommandHandoffs, { first: pending, second: pending });
if (step === 'transition') {
  let observed;
  ops.onTransition(row => { observed = row; });
  const next = structuredClone(operation.state);
  next.protocol.delegatedCommandHandoffs.second.refusedAnswer = undefined;
  const saved = ops.transition(id, 'broadcast_reported', 'settled_verified', { state: next });
  await Promise.resolve();
  assert.deepEqual(observed, saved);
  check('transition and listener', [saved, observed]);
}

const logs = [], logger = { warn: (...args) => logs.push(args) }, coordinates = client.createCoordinateStore({ db });
let held = false;
const stopped = () => held, feeCeilingOs = '50000000000';
const inputs = client.createBuyerHostInputs({ db, ops: raw, selection: { listingId: 'TEST' }, publicOrigin: 'https://test.invalid',
  stopped, feeCeilingOs, approval: () => false, enrollment: { entriesFor: () => [] } });
check('host job lookup', inputs.purchases.findByJobId(jobId));
const dependencies = { db, store, ops: raw, coordinates, stopped, admission: { binding, currentLocal }, feeCeilingOs,
  chain: { getTransactionFees: async () => assert.fail('unexpected fee read') } };
const protocol = client.createProtocolPurchases(dependencies);
// Enable the service's protocol entry point with only the local reader wired.
const service = client.createPurchaseService({ ...dependencies, accounts, logger, config: {}, purposes: { APPROVE_PURCHASE: 'TEST' },
  protocol: bindHostStop({ ...protocol, available: true }, stopped) });
const row = raw.get(accountId, id), request = { operationId: id, token };
assert.deepEqual(row.state, state);
const stale = new client.StaleProtocolCheck(row);
assert.equal(stale.operation.id, id);
check('stale check error', [stale, stale.message, stale.stack]);
const views = () => [service.status(accountId, id, token), service.portalOperation(id, token), service.portalEvidence(id, token), client.protocolView(row)];
check('status, portal and plugin views', views());
check('direct protocol result', await protocol.recheck(row, null));
const result = await service.protocolRecheck(request);
check('automatic recheck', result);
assert.deepEqual(result.operation.state.protocol.delegatedCommandHandoffs, { first: pending, second: pending });
assert.deepEqual(result.operation.state.protocol.sellerSuspension, sellerSuspension);
held = true;
const read = await service.verifyDeal({ accountId, operationId: id });
assert.equal(read.verification.outcome, 'readback_only');
check('held readback', read);
await assert.rejects(service.protocolRecheck(request), error => {
  check('error', [error.message, error.stack, error, error.cause]);
  return error.code === 'writes_stopped';
});
setPurchaseAdmission('held');
check('diagnostic views', views());
const passive = { accountId, operationId: id, stage: 'payment' };
const unavailable = { status: 'unavailable', operationId: id, stage: 'payment' };
assert.deepEqual(await service.verifyDealPassive(passive), unavailable);
assert.deepEqual(await client.verifyDealPassive({ service, ...passive }), unavailable);
check('history and logs', [ops.history(id), logs]);
assert.deepEqual(raw.get(accountId, id), row);
assert.deepEqual(row.state.protocol.delegatedCommandHandoffs.first.refusedAnswer, { status: 503, answer: wire });
assert.deepEqual(row.state.protocol.delegatedCommandHandoffs.second.refusedAnswer, { status: 503, answer: wire });
assert.equal(ops.history(id).length, step === 'create' ? 1 : 2);
if (step !== 'read') process.kill(process.pid, 'SIGKILL');

const watch = client.createDeliveryDeadlineWatch({ db, store, ops: raw, enabled: true, coordinates: { get: () => ({ verifiedAt: 1 }) }, logger });
let checked;
watch.setDeliveryCheck(value => { checked = value; throw new Error('TEST read unavailable'); });
await watch.sweep();
assert.equal(checked.id, id);
check('deadline observer and callback', [watch.observe(row, null), checked]);
assert.deepEqual(logs, [['delivery_deadline_purchase_check_failed', { operationId: id }]]);
db.close();
