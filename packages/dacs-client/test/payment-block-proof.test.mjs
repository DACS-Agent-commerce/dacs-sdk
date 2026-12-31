import assert from 'node:assert/strict';
import test from 'node:test';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { handoffStart, lacksProof, ONE_NODE, paymentReading, paymentRelease, PAYMENT_NODE_ONLY, readProofStart } = await import('../src/dacs/payment-inclusion.mjs');
const { deliveryOpen, finalBasis, paymentBasis, paymentNext, paymentReason } = await import('../src/dacs/payment-proof-display.mjs');
const { paymentProofChecks, readBlockSegment } = await import('../src/host/payment-proof-checks.mjs');
const { checkpoint: start, world: proofWorld, wallet, failureReader } = await import('./helpers/payment-proof-world.mjs');
const { EARLIER_PAYMENT_OPEN, PROOF_START_UNKNOWN } = await import('../src/dacs/payment-inclusion.mjs');
const { paymentChecks, startAtHandoff } = await import('../src/dacs/payment-proof-lookups.mjs');
const { PURCHASE_HELD } = await import('../src/purchases.mjs');

const txHash = 'a'.repeat(64), genesisHash = 'b'.repeat(64), chain = { genesisHash };
const at = (height) => ({ height, hash: 'c'.repeat(64) });
const listed = (height) => ({ state: 'listed', txHash, block: at(height) });
const handoff = (proofStart) => ({ type: 'payment_handoff', data: { proofStart } });
const proven = { type: 'payment_in_signed_block', data: { txHash, ...at(103) } };
const operation = { status: 'settled_verified' };
const coords = { reportedTxHash: txHash };
const payment = { txHash, from: 'payer', to: 'payee', amountOs: '100', nonce: 6 };
const executedTx = { ...payment, blockNumber: 103, status: 'confirmed' };
const executedBlock = { number: 103, transactions: [txHash] };

function evaluate({ payment, executedTx, executedBlock, inclusion }) {
  const seen = executedTx?.status === 'confirmed' && Object.keys(payment).every((key) => executedTx[key] === payment[key])
    && executedBlock?.number === executedTx.blockNumber && executedBlock.transactions.includes(payment.txHash);
  return paymentRelease(payment, executedTx, seen, inclusion);
}
const reading = (history, tx = executedTx, block = executedBlock) =>
  paymentReading({ payment, history, executedTx: tx, executedBlock: block }, evaluate);

test('the node observation and the signed block must identify the same payment', () => {
  const history = [handoff(start(100))], read = reading(history);
  assert.equal(read.seen, true);
  assert.equal(read.release, 'locked');
  for (const answer of [null, { state: 'not-listed' }, { state: 'not-checked', reason: 'insufficient-quorum' },
    listed(104), { ...listed(103), txHash: genesisHash }, { ...listed(103), block: { height: 103 } }]) {
    assert.equal(read.decide(answer).reason, 'not-proven');
  }
  for (const change of [{ status: 'failed' }, { amountOs: '1' }, { to: 'other' }, { nonce: 7 }, { blockNumber: 101 }]) {
    const refused = reading(history, { ...executedTx, ...change }).decide(listed(103));
    assert.deepEqual(refused, { release: 'locked', reason: 'not-proven', seen: false });
  }
  assert.deepEqual(read.decide(listed(103)), { release: 'executed', basis: 'signed-block', purchaseOutcome: 'paid', blockNumber: 103, txHash });
});

test('only absence of the handoff member permits the one-node basis', () => {
  for (const value of [null, ONE_NODE, undefined, 'text', { height: 1 }, { ...start(1), hash: 'A'.repeat(64) }, start(-1)]) {
    const history = [handoff(value)];
    assert.equal(handoffStart(history), null);
    assert.equal(reading(history).release, 'locked');
    assert.equal(lacksProof(operation, txHash, history), true);
  }
  const old = [{ type: 'payment_handoff', data: {} }];
  assert.equal(reading(old).basis, ONE_NODE);
  assert.equal(lacksProof(operation, txHash, old), false);
  assert.equal(lacksProof(operation, txHash, [handoff(start(100)), { ...proven, data: { txHash: genesisHash } }]), true);
  assert.equal(lacksProof(operation, txHash, [handoff(start(100)), proven]), false);
});

test('a matching observation opens delivery while only a final basis allows paid and audit', () => {
  const basis = (history, check = () => true) => paymentBasis(operation, coords, history, check);
  const history = [handoff(start(100))];
  assert.equal(basis(history, () => { throw new Error(); }), 'none');
  assert.equal(basis(history, () => false), 'none');
  assert.equal(basis(history), 'node-only');
  assert.equal(finalBasis(basis(history)), false);
  assert.equal(finalBasis(basis([...history, proven])), true);
  assert.equal(paymentReason('', basis([])), 'Paid, according to one node.');
  assert.equal(deliveryOpen('possible', 'node-only'), true);
  assert.equal(deliveryOpen('possible', 'none'), false);
  assert.equal(deliveryOpen('unpaid', 'node-only'), false);
  const words = { withNumber: (s, i) => s + i.job.operationId, PROFILE_NEXT: 'profile', PAYMENT_UNCERTAIN_NEXT: 'check' };
  const input = { job: { operationId: '4' }, paymentBasis: basis(history) };
  const next = (delivery) => paymentNext(input, { state: 'possible' }, delivery, words);
  assert.deepEqual(next('due'), { actions: ['check status'], reason: PAYMENT_NODE_ONLY, next: 'check4' });
  assert.deepEqual(next('verified'), { actions: ['check status', 'fetch delivery'], reason: PAYMENT_NODE_ONLY, next: 'check4' });
  input.mode = 'incompatible';
  assert.deepEqual(next('due').actions, ['check status']);
  assert.deepEqual(next('verified').actions, ['check status', 'fetch delivery']);
});

test('the host uses its own network and the saved checkpoint for each proof', async () => {
  let row = start(100), trusted, reads = 0;
  const signal = new AbortController().signal;
  const checks = paymentProofChecks({
    chain, signing: 'rules', nodeSource: 'source', readCheckedBlock: () => row,
    readWalk(source, from, count, stop) { reads++; return [source, from, count, stop]; },
  }, {
    startFor: (net, signing, saved) => ({ checkpoint: saved }),
    trustFrom(net, signing, saved, reached, height) {
      trusted = [net, signing, saved, reached, height];
      return { checkpoint: saved?.genesisHash === net.genesisHash ? saved : null };
    },
    provePayment: ({ read, start }) => read(start.checkpoint.height, 4),
  });
  const proofStart = readProofStart(checks);
  assert.deepEqual(proofStart, start(100));
  row = null;
  assert.equal(readProofStart(checks), null);
  row = { ...start(101), genesisHash: txHash };
  assert.equal(readProofStart(checks), null);
  assert.equal(readProofStart({ proofStart() { throw new Error(); } }), null);
  const request = { txHash, blockNumber: 103, proofStart, reached: start(101), signal };
  assert.equal((await checks.provePayment({ ...request, proofStart: row })).state, 'not-checked');
  row = start(900);
  assert.deepEqual(await checks.provePayment(request), ['source', 100, 4, signal]);
  assert.deepEqual(trusted, [chain, 'rules', start(100), start(101), 103]);
  assert.equal(reads, 1);
});

test('a large block reply reduces the count and keeps the checkpoint and at least one successor', async () => {
  const counts = [], signal = new AbortController().signal;
  const source = { async fetch(q, options) {
    assert.equal(options.signal, signal);
    assert.equal(q.from, 100);
    counts.push(q.count);
    return { complete: counts.length === 2, decision: { verdict: 'unknown', reason: 'input-too-large' } };
  } };
  await readBlockSegment(source, 100, 256, signal);
  await assert.rejects(readBlockSegment(source, 100, 7, signal), /evidence-unavailable/);
  assert.deepEqual(counts, [256, 128, 7, 3, 2]);
});

import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// These cases test the separate signed-block check after a node observation.
function world(...args) {
  const w = proofWorld(...args);
  w.checks.finalResultFrom = 'not-active';
  return w;
}

const worker = fileURLToPath(new URL('./helpers/payment-proof-worker.mjs', import.meta.url));
const directory = t => {
  const path = mkdtempSync(join(tmpdir(), 'payment-proof-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
};
const proof = 'payment_in_signed_block', progress = 'payment_look_up_reached';
const blocked = { code: 'unresolved_payment', message: EARLIER_PAYMENT_OPEN };
async function heldHandoff(service, request) {
  const { operation, payload, refused, refusal } = await service.prepareHandoff(request);
  assert.deepEqual([operation.status, payload, refused, refusal], ['approved', null, 'payment_state_unknown', PURCHASE_HELD]);
}
const stored = w => w.db.prepare('SELECT id FROM operations').get().id;
const pause = () => new Promise(resolve => setImmediate(resolve));

test('public preparation reserves a new purchase once and respects an outstanding handoff', async t => {
  const { createPurchaseService } = await import('../src/index.mjs');
  const { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD: record } = await import('@kynesyslabs/dacs/wire');
  const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
  const binding = await bindTp1Profile({ record, local, readAuthority: async ({ local, sessionId }) =>
    ({ local, chainIdentity: record.chainIdentity, provenance: 'TEST-authority', sessionId, participants: [] }) });
  const w = world(t, directory(t));
  const service = w.service(options => createPurchaseService({ ...options, admission: { binding, currentLocal: () => ({ ...local }) } }));
  const first = await service.prepare(w.prepare('free'));
  assert.equal(first.created, true);
  assert.deepEqual(first.operation, w.get(first.operation.id));
  assert.equal((await service.prepare(w.prepare('free'))).created, false);
  const id = w.approved('held');
  assert.ok((await service.prepareHandoff(w.args(id))).payload);
  const reads = w.stats.nonce;
  await assert.rejects(service.prepare(w.prepare('blocked')), blocked);
  assert.equal(w.stats.nonce, reads);
  assert.equal(w.db.prepare('SELECT count(*) n FROM operations').get().n, 2);
});

test('a two-sided service requires both proof methods and a passive service cannot prove', t => {
  const w = world(t, directory(t));
  for (const name of ['proofStart', 'provePayment']) {
    const saved = w.checks[name];
    delete w.checks[name];
    assert.throws(w.service, /purchase_checks_required/);
    assert.equal(paymentChecks(true, w.checks, true), null);
    w.checks[name] = saved;
  }
  assert.equal(startAtHandoff({}, w.checks), undefined);
});

test('the handoff saves its own start once and an unknown checkpoint retains approval', async t => {
  const w = world(t, directory(t)), service = w.service(), id = w.approved('one');
  for (const fn of [() => null, () => { throw new Error(); }, () => start(-1)]) {
    w.checks.proofStart = fn;
    const refusal = await service.prepareHandoff(w.args(id));
    assert.equal(refusal.refused, 'proof_start_unknown');
    assert.equal(refusal.refusal, PROOF_START_UNKNOWN);
    assert.equal(w.get(id).status, 'approved');
    assert.equal(w.coordinates.get(id), null);
  }
  w.checks.proofStart = () => start(100);
  const handed = await Promise.all([service.prepareHandoff(w.args(id)), service.prepareHandoff(w.args(id))]);
  assert.equal(handed.filter(result => result.payload).length, 1);
  assert.deepEqual(handoffStart(w.ops.history(id)), start(100));
  assert.equal(w.event(id, 'payment_handoff').length, 1);
  const again = await service.prepareHandoff(w.args(id));
  assert.equal(again.payload, null);
  assert.equal(w.stats.proofs.length, 0);
  const other = world(t, directory(t)), old = other.approved('old', wallet, false);
  await other.service().prepareHandoff(other.args(old));
  assert.equal(Object.hasOwn(other.event(old, 'payment_handoff')[0].data, 'proofStart'), false);
});

test('payment lookups leave the delivery open and hold both completion steps until the event', async t => {
  const w = world(t, directory(t)), id = w.seed(), service = w.service();
  const next = w.approved('next');
  const before = w.ops.history(id);
  w.state.prove = () => ({ state: 'not-checked', reason: 'insufficient-quorum' });
  await w.look(id);
  assert.deepEqual(w.stats.warnings, [['not-proven', 'insufficient-quorum']]);
  assert.equal(w.get(id).state.protocol.delivery.report, 'kept');
  assert.equal(w.held(), true);
  assert.equal(w.writes(), 1);
  assert.throws(() => w.proofs.assertNoUnresolved(wallet), blocked);
  await assert.rejects(service.prepare(w.prepare('new')), blocked);
  await heldHandoff(service, w.args(next));
  assert.equal(w.stats.nonce, 0);
  assert.equal(w.coordinates.get(next), null);
  assert.equal((await service.prepare(w.prepare('next'))).operation.id, next);
  assert.equal(w.db.prepare('SELECT count(*) n FROM operations').get().n, 2);
  for (const method of ['completionRequest', 'completionCountersign']) {
    await assert.rejects(service[method](w.args(id)), { code: 'payment_state_unknown', message: PAYMENT_NODE_ONLY });
  }
  assert.equal(w.stats.completion, 0);
  assert.deepEqual(w.ops.history(id), before);
  w.state.prove = () => listed(103);
  await w.proofs.askForMissingProofs(wallet, next);
  assert.equal(w.event(id, proof).length, 1);
  assert.equal(w.held(), false);
  w.proofs.assertNoUnresolved(wallet);
  await service.completionRequest(w.args(id));
  await service.completionCountersign(w.args(id));
  assert.equal(w.stats.completion, 2);
  assert.ok((await service.prepareHandoff(w.args(next))).payload);
});

test('the latest checked progress survives a lower hint and a restart without replacing the start', async t => {
  const path = directory(t);
  const first = world(t, path), id = first.seed();
  first.state.height = 9_000_000;
  const advance = last => ({ onReached }) => { onReached(start(last - 1)); return { state: 'further', last: start(last) }; };
  first.state.prove = advance(10300);
  await first.look(id);
  first.state.prove = advance(20500);
  await first.look(id);
  const w = world(t, path);
  w.state.height = 15000;
  w.state.prove = advance(10300);
  await w.look(id);
  assert.deepEqual(w.stats.proofs[0].reached, start(20500));
  assert.deepEqual(w.event(id, progress).map(e => e.data.height), [10300, 20500, 10300]);
  w.state.prove = () => listed(15000);
  await w.look(id);
  assert.deepEqual(w.stats.proofs[1].reached, start(10300));
  assert.deepEqual(w.stats.proofs[1].proofStart, start(100));
  const p = w.get(id).state.protocol;
  assert.equal(p.transfer.blockNumber, 15000);
  assert.equal(w.coordinates.get(id).observation.observation.blockNumber, 15000);
  assert.equal(p.revision, 6);
  assert.equal(p.progressGeneration, 4);
  assert.deepEqual(w.event(id, proof)[0].data, { txHash, ...at(15000) });
});

test('a kept payment survives failed and missing rereads, damaged progress and a changed block hint', async t => {
  const w = world(t, directory(t)), id = w.seed({ transfer: false });
  const original = w.get(id);
  for (const status of ['failed', 'missing']) {
    w.state.status = status;
    await w.look(id);
    assert.deepEqual(w.get(id), original);
    assert.equal(w.event(id, proof).length, 0);
  }
  w.state.status = 'confirmed';
  for (const data of [{ ...start(102), genesisHash: txHash }, { ...start(102), hash: 'A'.repeat(64) }]) {
    w.ops.record(id, progress, data);
    w.state.prove = () => ({ state: 'not-listed' });
    await w.look(id);
    assert.equal(w.stats.proofs.at(-1).reached, null);
  }
  w.state.prove = () => listed(103);
  await w.look(id);
  await w.look(id);
  assert.equal(w.stats.reads, 5);
  assert.equal(w.writes(), 2);
  assert.equal(w.get(id).state.protocol.transfer, undefined);
  assert.equal(w.coordinates.get(id).observation.observation.blockNumber, 103);
});

test('waiters share the lookup, bound their wait and save checked progress on stop', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const w = world(t, directory(t)), id = w.seed();
  const other = w.seed({ key: 'other', address: '8'.repeat(64), height: 200, txHash: 'e'.repeat(64) });
  w.state.height = 250;
  w.state.prove = ({ signal, onReached, txHash: hash }) => {
    if (hash !== txHash) return { ...listed(250), txHash: hash };
    onReached(start(101));
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  const lookup = w.look(id), joined = w.proofs.askForMissingProofs(wallet);
  await pause();
  await w.look(other);
  assert.equal(w.event(other, proof).length, 1);
  assert.deepEqual(w.stats.proofs.map(p => p.proofStart.height), [100, 200]);
  t.mock.timers.tick(15000);
  await Promise.all([lookup, joined]);
  assert.throws(() => w.proofs.assertNoUnresolved(wallet), blocked);
  const later = w.proofs.askForMissingProofs(wallet);
  w.state.stopped = true;
  t.mock.timers.tick(1000);
  await assert.rejects(later, { code: 'writes_stopped' });
  assert.equal(w.stats.reads, 2);
  assert.equal(w.event(id, progress)[0].data.height, 101);
  assert.equal(w.event(id, proof).length, 0);
  assert.equal(w.writes(), 1);
});

test('a proof that fails is logged with its code and keeps the payment held', async t => {
  const w = world(t, directory(t)), id = w.seed();
  w.state.prove = () => { throw Object.assign(new Error('TEST'), { code: 'TEST_READ_FAILED' }); };
  await w.look(id);
  assert.deepEqual(w.stats.warnings.map(([code]) => code), ['not-proven', 'payment_proof_failed']);
  assert.deepEqual(w.logged.at(-1), { operationId: id, errorCode: 'TEST_READ_FAILED' });
  assert.equal(w.held(), true);
  w.state.prove = () => listed(103);
  await w.look(id);
  assert.equal(w.event(id, proof).length, 1);
});

test('a second unresolved outcome prevents a proof request', async t => {
  const w = world(t, directory(t));
  w.seed();
  const id = w.approved('waiting');
  w.coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: wallet, target: 'other',
    nonceFence: 6, expectedNonce: 7, payload: {} });
  w.ops.transition(id, 'approved', 'payment_uncertain');
  await w.proofs.askForMissingProofs(wallet);
  assert.equal(w.stats.reads, 0);
  assert.throws(() => w.proofs.assertNoUnresolved(wallet), blocked);
});

test('process exits at durable writes preserve one handoff, one lane release and one proof', async t => {
  for (const step of ['handoff', 'intent', 'settled', 'read', 'progress', 'lane', 'event']) {
    const path = directory(t);
    const child = spawnSync(process.execPath, ['--import', privateBuild, worker, path, step], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', step + child.stderr);
    const w = world(t, path), id = stored(w);
    assert.equal(w.event(id, 'payment_handoff').length, 1);
    assert.equal(w.event(id, proof).length, Number(step === 'event'));
    if (step !== 'event') assert.throws(() => w.proofs.assertNoUnresolved(wallet), blocked);
    if (['handoff', 'intent'].includes(step)) {
      assert.equal(w.get(id).status, 'payment_handoff');
      assert.equal((await w.service().prepareHandoff(w.args(id))).payload, null);
      continue;
    }
    assert.equal(w.writes(), ['lane', 'event'].includes(step) ? 2 : 1);
    assert.equal(w.get(id).state.protocol.delivery.report, 'kept');
    await w.look(id);
    await w.look(id);
    if (step === 'progress') assert.equal(w.stats.proofs[0].reached.height, 101);
    assert.equal(w.event(id, proof).length, 1);
    assert.equal(w.writes(), 2);
    w.proofs.assertNoUnresolved(wallet);
  }
});

test('two processes finishing the same proof record the event and lane once', async t => {
  const path = directory(t), w = world(t, path), id = w.seed();
  const children = [1, 2].map(() => fork(worker, [path, 'race'], { silent: true, execArgv: ['--import', privateBuild] }));
  t.after(() => children.forEach(child => { if (child.exitCode === null) child.kill(); }));
  const exits = children.map(child => once(child, 'exit'));
  await Promise.all(children.map((child, i) => Promise.race([once(child, 'message'), exits[i].then(() => assert.fail('early exit'))])));
  children.forEach(child => child.send('go'));
  for (const result of await Promise.all(exits)) assert.deepEqual(result, [0, null]);
  assert.equal(w.event(id, proof).length, 1);
  assert.equal(w.writes(), 2);
});

test('a link, new preparation, unpaid replay and handoff each recheck a kept payment independently', async t => {
  for (const action of ['link', 'prepare', 'replay', 'handoff']) {
    const w = world(t, directory(t)), service = w.service(), id = w.seed();
    const next = action === 'prepare' ? null : w.approved('next');
    const prove = w.state.prove;
    w.state.prove = args => { assert.equal(w.stats.nonce, 0); return prove(args); };
    if (action === 'link') await service.protocolRecheck(w.args(id));
    if (action === 'prepare') assert.equal((await service.prepare(w.prepare('new'))).created, true);
    if (action === 'replay') assert.equal((await service.prepare(w.prepare('next'))).operation.id, next);
    if (action === 'handoff') assert.ok((await service.prepareHandoff(w.args(next))).payload);
    assert.equal(w.event(id, proof).length, 1, action);
    assert.equal(w.stats.reads, 1, action);
    assert.equal(w.writes(), 2, action);
    assert.equal((await service.prepare(w.prepare('paid'))).operation.id, id);
    assert.equal(w.stats.reads, 1);
  }
});

test('the handoff transaction checks the lane again after the wait', async t => {
  const w = world(t, directory(t)), service = w.service();
  w.seed();
  const next = w.approved('next'), third = w.approved('third');
  w.protocol.nativePaymentTermsCancelled = () => {
    w.coordinates.save({ operationId: third, kind: 'dem-transfer', network: 'testnet', from: wallet, target: 'other', nonceFence: 5, expectedNonce: 6, payload: {} });
    w.ops.transition(third, 'approved', 'payment_handoff');
    return false;
  };
  await heldHandoff(service, w.args(next));
  assert.equal(w.get(third).status, 'payment_handoff');
  assert.equal(w.coordinates.get(next), null);
  assert.equal(w.get(next).status, 'approved');
});

test('only an unissued cancellation with matching evidence leaves the nonce available', async t => {
  const w = world(t, directory(t));
  w.allowUnissuedCancel();
  const id = w.approved('first'), service = w.service();
  await service.prepareHandoff(w.args(id));
  assert.equal(w.held(), true);
  assert.equal((await service.cancel({ accountId: 'account', operationId: id })).cancelled, true);
  assert.equal(w.held(), false);
  assert.equal(w.event(id, proof).length, 0);
  const change = w.db.prepare("UPDATE operation_events SET data=? WHERE operation_id=? AND type='cancelled'");
  const data = w.event(id, 'cancelled')[0].data;
  for (const damaged of [{}, { ...data, nonceFence: 4 }, { ...data, reason: 'cancelled by account owner' }]) {
    change.run(JSON.stringify(damaged), id);
    assert.equal(w.held(), true);
  }
  change.run(JSON.stringify(data), id);
  w.ops.record(id, 'wallet_hash_unreadable', { hashNamed: true });
  assert.equal(w.held(), true);
  const later = w.seed({ key: 'later' });
  await w.look(later);
  assert.equal(w.event(later, proof).length, 0);
  assert.equal(w.writes(), 1);
});

test('a checked close names the same handoff and payload as the cancellation', async t => {
  const w = world(t, directory(t)), id = w.approved('closed');
  await w.service().prepareHandoff(w.args(id));
  const { nonceFence, payloadHash } = w.coordinates.get(id);
  w.ops.record(id, 'payment_close_checked', { nonceFence, payloadHash });
  w.ops.transition(id, 'payment_handoff', 'cancelled', { data: {
    reason: 'native payment closed before signing; the source refuses this transfer', nonceFence,
  } });
  assert.equal(w.held(), false);
  w.db.prepare("UPDATE operation_events SET data='{}' WHERE operation_id=? AND type='payment_close_checked'").run(id);
  assert.equal(w.held(), true);
});

test('two purchases can share a nonce after an unissued cancellation across restarts', async t => {
  const reuse = fileURLToPath(new URL('./helpers/payment-reuse-worker.mjs', import.meta.url));
  for (const step of ['approved', 'issued', 'refusal', 'cancelled', 'approved-again', 'handoff', 'broadcast', 'intent', 'settled', 'lane', 'event']) {
    const path = directory(t);
    const child = spawnSync(process.execPath, ['--import', privateBuild, reuse, path, step], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', step + child.stderr);
    const w = world(t, path), first = w.ops.findByKey('account', 'purchase', 'first');
    const second = w.ops.findByKey('account', 'purchase', 'second');
    assert.equal(w.event(first.id, proof).length, 0);
    assert.equal(w.event(first.id, 'payment_handoff').length, Number(step !== 'approved'));
    if (step === 'approved') {
      assert.equal(first.status, 'approved');
      assert.equal(w.coordinates.get(first.id), null);
      continue;
    }
    if (first.status === 'payment_handoff') {
      assert.equal(w.held(), true);
      w.allowUnissuedCancel();
      const service = w.service();
      assert.equal((await service.prepareHandoff(w.args(first.id))).payload, null);
      assert.equal((await service.cancel({ accountId: 'account', operationId: first.id })).cancelled, true);
    }
    assert.equal(w.refusals(first.id), 1);
    assert.equal(w.event(first.id, 'cancelled').length, 1);
    if (!second || second.status === 'approved') {
      assert.equal(w.held(), false, step);
      continue;
    }
    assert.equal(w.coordinates.get(first.id).expectedNonce, w.coordinates.get(second.id).expectedNonce);
    assert.equal(w.event(second.id, 'payment_handoff').length, 1);
    assert.equal(w.held(), step !== 'event', step);
    if (second.status === 'payment_handoff') {
      assert.equal((await w.service().prepareHandoff(w.args(second.id))).payload, null);
      continue;
    }
    await w.look(second.id);
    await w.look(second.id);
    assert.equal(w.event(second.id, proof).length, 1);
    assert.equal(w.held(), false);
    assert.equal(w.writes(), 2);
  }
});

test('suspended seller lookups share the final proof and return the saved transfer', async t => {
  const w = world(t, directory(t)), id = w.seed(), service = w.service();
  const protocol = { ...w.get(id).state.protocol, sellerSuspension: { id: 'held' } };
  w.ops.transition(id, 'settled_verified', 'settled_verified', { state: { protocol } });
  const done = Promise.withResolvers();
  w.state.prove = () => done.promise;
  const calls = [
    service.protocolRecheck(w.args(id)),
    service.verifyDeal({ accountId: 'account', operationId: id }),
    service.reportWalletResult({ ...w.args(id), txHash }),
  ];
  let returned = 0;
  const pending = Promise.all(calls.map(async call => { const result = await call; returned++; return result; }));
  await pause();
  const before = returned;
  done.resolve(listed(103));
  const results = await pending;
  assert.equal(before, 0);
  assert.equal(w.stats.continuation, 0);
  assert.equal(w.stats.reads, 1);
  assert.equal(w.event(id, proof).length, 1);
  for (const result of results) assert.deepEqual(result.operation, w.get(id));
});

test('wallet errors and readback answers join the proof before returning the saved row', async t => {
  const w = world(t, directory(t)), id = w.seed(), service = w.service();
  const done = Promise.withResolvers();
  w.state.prove = () => done.promise;
  const running = service.protocolRecheck(w.args(id));
  await pause();
  const report = service.reportWalletResult({ ...w.args(id), walletError: 'unavailable' });
  w.protocol.assertBuyerAccess = () => { throw Object.assign(new Error(), { code: 'buyer_access_closed' }); };
  w.protocol.readIssuedPayment = () => ({});
  w.protocol.readIssued = () => true;
  const calls = [report, service.verifyDeal({ accountId: 'account', operationId: id }), service.protocolRecheck(w.args(id))];
  const returned = [];
  const pending = Promise.all(calls.map(async (call, index) => { const result = await call; returned.push(index); return result; }));
  await pause();
  const before = returned.slice();
  done.resolve(listed(103));
  const results = await pending;
  await running;
  assert.deepEqual(before, []);
  assert.equal(w.get(id).state.protocol.transfer.blockNumber, 103);
  assert.equal(w.event(id, proof).length, 1);
  for (const result of results) assert.deepEqual(result.operation, w.get(id));
});

test('a pending proof uses one wait budget and leaves the delivery available', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const w = world(t, directory(t)), id = w.seed(), service = w.service();
  const done = Promise.withResolvers();
  w.state.prove = () => done.promise;
  const waiting = service.protocolRecheck(w.args(id));
  await pause();
  t.mock.timers.tick(15000);
  await pause();
  const answer = await Promise.race([waiting, Promise.resolve(null)]);
  done.resolve(listed(103));
  await waiting;
  await pause();
  assert.equal(answer?.verification?.outcome, 'not-proven');
  assert.equal(answer.operation.state.protocol.delivery.report, 'kept');
  assert.equal(w.stats.continuation, 1);
  assert.equal(w.event(id, proof).length, 1);
});

test('inclusion and the listed block each require records', () => {
  const valid = listed(103);
  for (const candidate of [Object.assign([], valid), { ...valid, block: Object.assign([], valid.block) }]) {
    assert.deepEqual(paymentRelease(payment, executedTx, true, candidate), { release: 'locked', reason: 'not-proven', seen: true });
  }
});

test('saved payer and payee addresses must both match in normal form', async t => {
  const w = world(t, directory(t)), id = w.seed({ address: 'a'.repeat(64) });
  const update = w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.buyer.wallet', ?, '$.seller.payee', ?) WHERE id = ?");
  const payer = '0x' + 'A'.repeat(64), payee = '0X' + '2'.repeat(64);
  for (const [from, to] of [[wallet, payee], [payer, wallet], ['invalid', payee], [payer, 'invalid']]) {
    update.run(from, to, id);
    await w.look(id);
    assert.equal(w.stats.reads, 0);
    assert.equal(w.event(id, proof).length, 0);
  }
  update.run(payer, payee, id);
  const prove = w.state.prove;
  w.state.prove = args => Object.assign([], prove(args));
  await w.look(id);
  assert.equal(w.stats.reads, 1);
  assert.equal(w.event(id, proof).length, 0);
  w.state.prove = prove;
  await w.look(id);
  assert.equal(w.event(id, proof).length, 1);
  assert.equal(w.get(id).state.protocol.transfer.blockNumber, 103);
});

test('checked failed payments allow one proven reuse across durable writes', async t => {
  const reuse = fileURLToPath(new URL('./helpers/payment-reuse-worker.mjs', import.meta.url));
  for (const step of ['reported', 'failed', 'uncertain', 'checked', 'ended', 'settled', 'lane', 'event']) {
    const path = directory(t);
    const child = spawnSync(process.execPath, ['--import', privateBuild, reuse, path, step, 'failed'], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', step + child.stderr);
    const w = world(t, path), first = w.ops.findByKey('account', 'purchase', 'first');
    if (first.status !== 'cancelled') {
      assert.equal(w.held(), true, step);
      assert.equal(w.event(first.id, 'payment_failure_checked').length, 0);
      continue;
    }
    assert.equal(w.event(first.id, 'payment_failure_checked').length, 1);
    const id = w.ops.findByKey('account', 'purchase', 'second')?.id ?? w.seed({ key: 'second' });
    await w.look(id);
    await w.look(id);
    assert.equal(w.event(id, proof).length, 1, step);
    assert.equal(w.event(first.id, proof).length, 0);
    assert.equal(w.held(), false);
    assert.equal(w.writes(), 2);
  }
});

for (const [kind, status] of [['failed', 'failed'], ['body', 'invalid']]) {
  test('a failed ' + (kind === 'failed' ? 'status' : kind) + ' permits a distinct listed payment at the same number', async t => {
    const path = directory(t);
    const worker = fileURLToPath(new URL('./helpers/payment-reuse-worker.mjs', import.meta.url));
    const child = spawnSync(process.execPath, ['--import', privateBuild, worker, path, 'settled', kind], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const w = world(t, path);
    const first = w.ops.findByKey('account', 'purchase', 'first'), second = w.ops.findByKey('account', 'purchase', 'second');
    const { reportedTxHash, observation, expectedNonce } = w.coordinates.get(first.id);
    assert.equal(first.status, 'cancelled');
    assert.equal(observation.observation.status, status);
    assert.equal(Object.hasOwn(observation.observation, 'txHash'), false);
    assert.equal(w.coordinates.get(second.id).expectedNonce, expectedNonce);
    await w.look(second.id);
    await w.look(second.id);
    assert.deepEqual(w.event(second.id, proof).map(e => e.data.txHash), [txHash]);
    assert.equal(w.held(), false);
    await assert.rejects(w.service().reportWalletResult({ ...w.args(second.id), txHash: reportedTxHash }), { code: 'hash_conflict' });
    const again = await failureReader(w, first.id, kind).reportWalletResult({ ...w.args(first.id), txHash: reportedTxHash });
    assert.equal(again.operation.status, 'cancelled');
    assert.equal(again.verification.outcome, 'execution_failed');
    assert.equal(w.event(first.id, proof).length, 0);
    assert.equal(w.writes(), 2);
  });
}

test('a wallet error naming the checked failure permits one listed reuse', async t => {
  const worker = fileURLToPath(new URL('./helpers/payment-reuse-worker.mjs', import.meta.url));
  for (const step of ['settled', 'error', 'reported', 'uncertain', 'checked', 'ended', 'lane', 'event']) {
    const path = directory(t);
    const child = spawnSync(process.execPath, ['--import', privateBuild, worker, path, step, 'error'], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', step + child.stderr);
    const w = world(t, path), first = w.ops.findByKey('account', 'purchase', 'first');
    assert.equal(w.event(first.id, 'wallet_error').length, 1);
    if (first.status !== 'cancelled') {
      assert.equal(w.held(), true);
      assert.equal(w.event(first.id, 'payment_failure_checked').length, 0);
      continue;
    }
    const id = w.ops.findByKey('account', 'purchase', 'second')?.id ?? w.seed({ key: 'second' });
    await w.look(id);
    assert.equal(w.event(id, proof).length, 1, step);
    assert.equal(w.held(), false);
    assert.equal(w.writes(), 2);
    const reported = w.event(first.id, 'wallet_error')[0].data;
    assert.equal(reported.txHash, w.coordinates.get(first.id).reportedTxHash);
    assert.equal(reported.hashNamed, true);
    w.db.prepare("UPDATE operation_events SET data=json_remove(data,'$.txHash') WHERE type='wallet_error'").run();
    assert.equal(w.held(), true);
    w.db.prepare("UPDATE operation_events SET data=json_set(data,'$.txHash',?) WHERE type='wallet_error'").run(txHash);
    assert.equal(w.held(), true);
  }
});

test('each failed cancellation fact must agree before the lane can be released', async t => {
  const path = directory(t);
  const reuse = fileURLToPath(new URL('./helpers/payment-reuse-worker.mjs', import.meta.url));
  const child = spawnSync(process.execPath, ['--import', privateBuild, reuse, path, 'ended', 'failed'], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const w = world(t, path), id = w.ops.findByKey('account', 'purchase', 'first').id;
  assert.equal(w.held(), false);
  const change = w.db.prepare("UPDATE operation_events SET data = json_set(data, '$.reason', ?) WHERE operation_id = ? AND type = 'cancelled'");
  change.run('native payment execution failed and used its own nonce; read again after that, it is still failed in the same block', id);
  assert.equal(w.held(), false);
  const event = (type, key, value) => () => w.db.prepare('UPDATE operation_events SET data=json_set(data, ?, ?) WHERE operation_id=? AND type=?')
    .run('$.' + key, value, id, type);
  const observed = (field, value) => () => w.db.prepare('UPDATE write_coordinates SET observation=json_set(observation, ?, ?) WHERE operation_id=?')
    .run('$.' + field, value, id);
  const damages = [
    event('cancelled', 'reason', 'unknown'), event('cancelled', 'txHash', txHash), event('cancelled', 'nonceFence', 4),
    event('payment_handoff', 'nonceFence', 4), event('payment_handoff', 'expectedNonce', 7), event('payment_handoff', 'payloadHash', 'other'),
    event('payment_failure_checked', 'nonceFence', 4), event('payment_failure_checked', 'txHash', null),
    () => w.db.prepare("DELETE FROM operation_events WHERE operation_id=? AND type='payment_failure_checked'").run(id),
    observed('observation.txHash', null), observed('txHash', null), observed('txHash', txHash), observed('txStatus', 'confirmed'), observed('txNonce', 7), observed('observation.txHash', txHash),
    () => w.db.prepare('UPDATE write_coordinates SET reported_tx_hash=? WHERE operation_id=?').run('d'.repeat(64), id),
    ...[{ txHash }, { hashNamed: true }, { nonce: 6 }, { usedNonce: 7 }].map(data => () => w.ops.appendEvent(id, 'cancel_deferred', data)),
  ];
  for (const [index, damage] of damages.entries()) {
    w.db.exec('SAVEPOINT evidence');
    damage();
    assert.equal(w.held(), true, String(index));
    w.db.exec('ROLLBACK TO evidence; RELEASE evidence');
    assert.equal(w.held(), false);
  }
  damages[0]();
  const restarted = world(t, path), second = restarted.seed({ key: 'second' });
  await restarted.look(second);
  assert.equal(restarted.event(second, proof).length, 0);
  assert.equal(restarted.writes(), 1);
  change.run('native payment execution failed; bound chain nonce still equals the saved fence', id);
  await restarted.look(second);
  assert.equal(restarted.event(second, proof).length, 1);
  assert.equal(restarted.held(), false);
});

test('the first proof survives a restart and the next Agreement broadcast without touching its lane', async t => {
  const worker = fileURLToPath(new URL('./helpers/payment-proof-worker.mjs', import.meta.url));
  for (const step of ['sent', 'claimed', 'next-lane', 'next-intent']) {
    const path = directory(t);
    const stop = at => {
      const child = spawnSync(process.execPath, ['--import', privateBuild, worker, path, at, 'next'], { encoding: 'utf8' });
      assert.equal(child.signal, 'SIGKILL', at + child.stderr);
    };
    stop('lane');
    const w = world(t, path), first = w.ops.findByKey('account', 'purchase', 'paid');
    assert.equal(w.held(), true);
    assert.equal(w.writes(), 2);
    assert.equal(w.event(first.id, proof).length, 0);
    stop(step);
    const next = w.ops.findByKey('account', 'purchase', 'next');
    assert.equal(w.event(next.id, 'protocol_wallet_anchor_claimed').length, 1);
    const rows = () => w.journal.prepare('SELECT * FROM rows ORDER BY name').all();
    const before = rows();
    if (step === 'sent') {
      const lane = 'lane/' + wallet, intent = 'intent/' + txHash;
      const change = w.journal.prepare('UPDATE rows SET value=json_set(value, ?, ?) WHERE name=?');
      for (const [name, field, value] of [[lane, 'hash', null], [lane, 'nonce', 6], [lane, 'signedTransaction.content.from', 'other'],
        [lane, 'stage', 'unknown'], [intent, 'stage', 'broadcast-accepted'], [intent, 'nonce', 5], [intent, 'signedTransaction.hash', 'other'],
        [lane, 'earlier'], [lane, 'missing'], [lane, 'unreadable']]) {
        const original = before.find(row => row.name === name);
        if (field === 'missing') w.journal.prepare('DELETE FROM rows WHERE name=?').run(name);
        else if (field === 'unreadable') w.journal.prepare("UPDATE rows SET value='{' WHERE name=?").run(name);
        else if (field === 'earlier') {
          change.run('$.nonce', 5, lane);
          change.run('$.signedTransaction.content.nonce', 5, lane);
        } else change.run('$.' + field, value, name);
        await w.look(first.id);
        assert.equal(w.event(first.id, proof).length, 0, field);
        assert.equal(w.held(), true);
        w.journal.prepare('INSERT OR REPLACE INTO rows VALUES (?,?,?)').run(name, original.value, original.saves);
      }
    }
    stop('event');
    const restarted = world(t, path);
    assert.equal(restarted.event(first.id, proof).length, 1, step);
    await restarted.look(first.id);
    assert.equal(restarted.event(first.id, proof).length, 1);
    assert.equal(restarted.held(), false);
    assert.deepEqual(rows(), before);
  }
});

test('Agreement sources share the held payment and release through their own journal', async t => {
  const { api, world: transportWorld, finalization, setPurchaseAdmission } = await import('./helpers/tp1-node-fixture.mjs');
  const { loadNodeDemos } = await import('../src/wallet/node-demos-loading.mjs');
  const { Demos } = await loadNodeDemos();
  const address = '0x' + wallet;
  t.mock.method(Demos.prototype, 'connectWallet', async function () {
    this.getAddress = () => address;
    this.disconnect = () => {};
  });
  const w = await transportWorld(t);
  t.after(() => setPurchaseAdmission('testnet-tp1'));
  const options = { owner: w.owner, admission: w.admission, journal: w.journal() };
  const { sourceCapability } = await api.createKeylessPurchaseSource({ ...options, ...finalization });
  const relay = await api.createKeylessAgreementTransport({ ...options, walletAddress: address });
  t.after(async () => { await sourceCapability.close(); await relay.close(); });
  const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
  const { bindPaymentLane, paymentLaneHeld, releasePaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');
  const lane = nativeWalletLaneKey(w.session.transport.pins, address);
  const orders = world(t, directory(t)), id = orders.seed({ address });
  const row = { hash: txHash, stage: 'broadcast-accepted', nonce: 6, signedTransaction: { content: { from: address, type: 'native' } } };
  await w.journal().put('devnet/native-transfer/' + txHash, { ...row, stage: 'observed' });
  for (const [name, source] of Object.entries({ wallet: w.session.transport, sourceCapability, relay })) {
    await t.test(name, async () => {
      const protocol = {};
      await w.journal().put(lane, row);
      bindPaymentLane(protocol, source, orders.db);
      assert.equal(paymentLaneHeld(source, address, 6), true);
      assert.equal(await releasePaymentLane(protocol, address, txHash, id, 6), true);
      assert.equal((await w.journal().get(lane)).stage, 'observed');
    });
  }
  await t.test('only active Agreement sources require a writer', () => {
    const detached = { ...w.session.transport };
    assert.doesNotThrow(() => bindPaymentLane({}, null, orders.db));
    assert.doesNotThrow(() => bindPaymentLane({}, detached, orders.db, true));
    assert.throws(() => bindPaymentLane({}, detached, orders.db), /Agreement.*payment lane writer/);
  });
  assert.equal(w.node.broadcasts.length, 0);
});
