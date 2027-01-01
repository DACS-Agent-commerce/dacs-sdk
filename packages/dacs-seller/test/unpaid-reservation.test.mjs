import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { createContextWorkRegistry } = await import('../src/dacs/context-work-registry.mjs');
const { deadRefusedCreate, PASSIVE_RETAINED_READ, provenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { createCheckEnd, createSellerVetRowState, createVetAddressEvidence } = await import('../src/dacs/unpaid-reservation.mjs');
const { agentFixture, firstPayment } = await import('./helpers/seller-agent-isolated-fixture.mjs');
const { job, openWorld, seller } = await import('./helpers/unpaid-reservation-world.mjs');
const { saveTwoSidedAdmission } = await import('./helpers/saved-two-sided-order.mjs');

const id = job();
const unreadable = () => { throw new Error('unreadable'); };
const tick = () => new Promise(resolve => setImmediate(resolve));
const revisions = new URL('./helpers/order-revisions.mjs', import.meta.url).href;
const child = fileURLToPath(new URL('./helpers/unpaid-reservation-world.mjs', import.meta.url));

function fixture(t, single = false) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-reservation-'));
  let current;
  t.after(() => { current?.close(); rmSync(directory, { recursive: true, force: true }); });
  const open = async (options = {}) => {
    if (single) options.single = true;
    current?.close();
    current = await openWorld(directory, options);
    return current;
  };
  const crash = (cut, decision = 'fail') => {
    const result = spawnSync(process.execPath, ['--import', revisions, child, directory, cut, decision], { encoding: 'utf8' });
    assert.equal(result.signal, 'SIGKILL', result.stderr);
  };
  return { directory, open, crash };
}

async function nextPurchase(f) {
  const next = job(2);
  const w = await f.open({ success: next });
  checkClosed(w);
  assert.equal(w.admission.fitsNewPurchase(), true);
  await w.start(next);
  assert.equal(w.row(next).buyer, w.row(id).buyer);
  assert.equal(w.admission.fitsNewPurchase(), false);
  await w.admission.sweep({ startup: false });
  assert.equal(w.row(next).contextOutcome, 'success');
  assert.equal(w.allocation(next).state, 'live');
  // Continue the new admission in the same seller database, using local anchors and a fixture transfer.
  w.keepProfile(next);
  const order = await agentFixture({ directory: join(f.directory, 'seller'), anchorRows: [] });
  try {
    assert.equal(w.row(next).buyer, order.buyer.claim);
    assert.deepEqual(w.row(next).listingPin, order.pin);
    await order.negotiate(next);
    assert.equal((await order.agent.commit({ jobId: next })).status, 'committed');
    assert.equal(w.reservation().facts(next).commitment, 'present');
    const payment = { jobId: next, txHash: firstPayment, payerPayingKey: order.buyer.claim };
    assert.equal((await order.agent.submitPayment(payment)).status, 'delivered');
    assert.equal(w.reservation().facts(next).payment, 'present');
    assert.equal((await w.reservation().end(next)).ended, false);
  } finally { order.close(); }
  checkClosed(w);
}

function checkClosed(w, key = id) {
  assert.equal(w.row(key).state, 'aborted');
  assert.equal(w.allocation(key).state, 'released');
  assert.equal(w.releases(key), 1);
  assert.equal(w.admission.readinessCleanupPending(), false);
}

test('an unpaid reservation ends once after all three facts show no payment', async t => {
  const f = fixture(t, true);
  const w = await f.open();
  await w.start();
  assert.equal(w.admission.fitsNewPurchase(), false);
  const routes = [paths.proposals, paths.commitments, paths.commitmentSignature, paths.payments], seen = [];
  const reservation = w.reservation({ inspectWireOperation: target => {
    seen.push(target);
    return { state: ['none', 'ended', 'none', 'ended'][routes.indexOf(target.path)] };
  } });
  for (let i = 0; i < 2; i++) {
    const answer = await reservation.end(id);
    assert.deepEqual(answer, { ended: true, facts: { commitment: 'none', payment: 'none', attempt: 'none' } });
    assert.ok(Object.isFrozen(answer) && Object.isFrozen(answer.facts));
    assert.deepEqual(seen.splice(0), routes.map(path => ({ jobId: id, seller, path })));
    checkClosed(w);
  }
  await nextPurchase(f);
});

for (const name of ['proposals', 'commitments', 'commitmentSignature', 'payments']) {
  test(`a completed ${name} operation keeps a running admission open across restart`, async t => {
    const f = fixture(t);
    f.crash('running');
    for (let i = 0; i < 2; i++) {
      const w = await f.open();
      const reservation = w.reservation({ inspectWireOperation: ({ path }) => ({
        state: path === paths[name] ? 'completed' : path === paths.commitments ? 'ended' : 'none',
      }) });
      assert.deepEqual(await reservation.end(id), { ended: false, facts: { commitment: 'none', payment: 'none', attempt: 'unknown' } });
      assert.deepEqual([w.row(id).state, w.allocation(id).state, w.releases(id)], ['running', 'live', 0]);
    }
  });
}

const present = () => true;
for (const [title, port, read, fact, expected] of [
  ['retained commitment', 'retainsCommitmentWork', present, 'commitment', 'present'],
  ['recorded payment', 'holdsRecordedPayment', present, 'payment', 'present'],
  ['retained payment', 'retainsPaymentWork', present, 'payment', 'present'],
  ['unreadable commitment', 'retainsCommitmentWork', unreadable, 'commitment', 'unknown'],
  ['missing commitment answer', 'retainsCommitmentWork', () => null, 'commitment', 'unknown'],
  ['unreadable payment', 'holdsRecordedPayment', unreadable, 'payment', 'unknown'],
  ['unreadable retained work', 'retainsPaymentWork', unreadable, 'payment', 'unknown'],
  ['unexpected attempt', 'inspectWireOperation', () => ({ state: 'unexpected' }), 'attempt', 'unknown'],
  ['unreadable attempt', 'inspectWireOperation', unreadable, 'attempt', 'unknown'],
  ...['proposals', 'commitments', 'commitmentSignature', 'payments'].map(name => ['open attempt on ' + name, 'inspectWireOperation',
    ({ path }) => ({ state: path === paths[name] ? 'pending' : 'ended' }), 'attempt', 'present']),
]) test('the seller keeps the reservation with ' + title, async t => {
  const w = await fixture(t).open();
  await w.start();
  const { ended, facts } = await w.reservation({ [port]: read }).end(id);
  assert.equal(facts[fact], expected);
  assert.equal(ended, false);
  assert.equal(w.row(id).state, 'running');
  assert.equal(w.allocation(id).state, 'live');
  assert.equal(w.releases(id), 0);
});

for (const cut of ['admitted', 'running', 'operation']) test('an interrupted check releases once after saving ' + cut, async t => {
  const f = fixture(t, true);
  f.crash(cut);
  for (let i = 0; i < 2; i++) {
    const w = await f.open();
    assert.deepEqual(await (await w.recover()).finished, []);
    checkClosed(w);
    assert.equal(w.row(id).compensation.cause.code, 'context_start_failed');
    assert.equal(await w.directedVet.saved(seller, id), null);
  }
  await nextPurchase(f);
});

for (const cut of ['compensating', 'proof', 'aborted', 'release unavailable', 'released', 'cleared', 'signature', 'receipt']) {
  test('cleanup resumes once after a stop at ' + cut, async t => {
    const f = fixture(t, true);
    f.crash(cut);
    for (let i = 0; i < 2; i++) {
      const w = await f.open();
      if (!i && ['aborted', 'release unavailable', 'released'].includes(cut)) {
        assert.equal(w.row(id).state, 'aborted');
        assert.equal(w.allocation(id).state, 'released');
        assert.equal(w.admission.readinessCleanupPending(), true);
        assert.equal(w.releases(id), cut === 'released' ? 1 : 0);
      }
      const results = await (await w.recover()).finished;
      checkClosed(w);
      assert.ok(results.every(result => result.ok));
      assert.deepEqual(await w.directedVet.unsigned(), []);
      assert.equal(readFileSync(join(f.directory, id + '.written'), 'utf8'), seller);
    }
    await nextPurchase(f);
  });
}

for (const decision of ['fail', 'indeterminate', 'error']) test('the switch holds signing after a saved result of ' + decision, async t => {
  const f = fixture(t, true);
  f.crash('decision', decision);
  const program = `
    import { openWorld, job } from './helpers/unpaid-reservation-world.mjs';
    import assert from 'node:assert/strict';
    const w = await openWorld(process.argv[1]);
    await assert.rejects(w.reservation().end(job()), { code: 'kit_operation_guard_off' });
    assert.deepEqual(await (await w.recover()).finished, [{ jobId: job(), ok: false, code: 'kit_operation_guard_off' }]);
    w.close();`;
  const off = spawnSync(process.execPath, ['--import', revisions, '--input-type=module', '-e', program, f.directory],
    { cwd: fileURLToPath(new URL('.', import.meta.url)), env: { ...process.env, NODE_OPTIONS: heldNodeOptions() }, encoding: 'utf8' });
  assert.equal(off.status, 0, off.stderr);
  assert.equal(existsSync(join(f.directory, id + '.signed')), false);
  for (let i = 0; i < 2; i++) {
    const w = await f.open();
    checkClosed(w);
    assert.equal(w.row(id).compensation.cause.code, 'context_operator_abort');
    assert.deepEqual(await (await w.recover()).finished, i ? [] : [{ jobId: id, ok: true }]);
    assert.equal(readFileSync(join(f.directory, id + '.signed'), 'utf8'), JSON.stringify({ jobId: id, overallDecision: decision }));
    assert.equal(readFileSync(join(f.directory, id + '.written'), 'utf8'), seller);
    assert.deepEqual(await w.directedVet.unsigned(), []);
  }
  await nextPurchase(f);
});

for (const [title, read] of [['throws', unreadable], ['has no proof', () => ({ status: 'indeterminate' })]]) {
  test('cleanup keeps the place until a read that ' + title + ' gives proof', async t => {
    const anchor = { readRetained: read };
    const w = await fixture(t).open({ anchor });
    await w.start();
    assert.equal((await w.reservation().end(id)).ended, true);
    await w.admission.sweep({ startup: false });
    assert.equal(w.row(id).state, 'compensating');
    assert.equal(w.row(id).cleanup.cause.code, 'context_compensation_undetermined');
    assert.equal(w.allocation(id).state, 'live');
    assert.equal(w.releases(id), 0);
    anchor.readRetained = () => provenUnsignedAbsence();
    await w.admission.sweep({ startup: false });
    checkClosed(w);
  });
}

for (const [title, anchor, free] of [
  ['nothing was signed', { readRetained: () => provenUnsignedAbsence() }, true],
  ['the refusal is final', { readRetained: () => deadRefusedCreate() }, true],
  ['a send is possible', { readRetained: () => ({ status: 'indeterminate' }) }, false],
  ['only the anchor reports absence', { unsignedProof: () => null, readRetained: () => provenUnsignedAbsence() }, false],
  ['the seller journals prove absence', { unsignedProof: () => provenUnsignedAbsence(), readRetained: unreadable }, true],
]) test('a begun write and its place when ' + title, async t => {
  const w = await fixture(t).open({ anchor });
  await w.start();
  w.directedVet.keep(id);
  w.directedVet.save(id, 'fail');
  w.directedVet.beginWrite(id);
  const saved = await w.directedVet.saved(seller, id);
  await w.reservation().end(id);
  for (let i = 0; i < 2; i++) {
    await w.admission.sweep({ startup: false });
    if (free) checkClosed(w);
    else {
      assert.equal(w.row(id).state, 'compensating');
      assert.equal(w.allocation(id).state, 'live');
      assert.equal(w.releases(id), 0);
      assert.equal(w.admission.cleanupPending(), true);
      assert.equal(w.admission.readinessCleanupPending(), false);
    }
  }
  assert.deepEqual(await w.directedVet.saved(seller, id), saved);
});

test('both addresses need fresh passive reads and verified final receipts to prove execution', async () => {
  const anchor = { readRetained(input, options) {
    assert.equal(options, PASSIVE_RETAINED_READ);
    assert.equal(input.fresh && input.proofOfNoIntent, true);
    return { status: 'present', receipt: { logicalAddress: input.logicalAddress, state: 'finalized' } };
  }, verifyReceipt: ({ logicalAddress, fresh }) => fresh && logicalAddress === 'a' ? 'valid' : 'invalid' };
  const read = createVetAddressEvidence({ anchor });
  assert.deepEqual(await read({ vetAddresses: { buyer: 'a', seller: 'b' } }), [
    { address: 'a', kind: 'executed' }, { address: 'b', kind: 'undetermined' },
  ]);
});

test('a finalized receipt proves execution only for its address and a valid verification result', async () => {
  const verified = [];
  const anchor = {
    readRetained({ logicalAddress }) {
      return { status: 'present', receipt: logicalAddress === 'a'
        ? { logicalAddress: 'b', state: 'finalized' } : { logicalAddress, state: 'pending' } };
    },
    verifyReceipt({ logicalAddress }) { verified.push(logicalAddress); return 'valid'; },
  };
  const read = createVetAddressEvidence({ anchor });
  assert.deepEqual(await read({ vetAddresses: { buyer: 'a', seller: 'b' } }), [
    { address: 'a', kind: 'undetermined' }, { address: 'b', kind: 'undetermined' },
  ]);
  assert.deepEqual(verified, []);
});

test('startup keeps the job when a Vet reader has no payment reader', async t => {
  const f = fixture(t);
  await (await f.open()).start();
  const w = await f.open({ readers: { vetRowState: () => 'interrupted', paymentExposed: null } });
  await w.admission.sweep({ startup: true });
  assert.equal(w.row(id).state, 'running');
  assert.equal(w.allocation(id).state, 'live');
  assert.equal(w.releases(id), 0);
});

test('execution needs a final receipt for this address and a positive verification', async () => {
  const row = { vetAddresses: { buyer: 'a', seller: 'b' } };
  for (const [logicalAddress, state, verdict] of [
    ['b', 'finalized', 'valid'],
    ['a', 'pending', 'valid'],
    ['a', 'finalized', 'unknown'],
  ]) {
    const read = createVetAddressEvidence({ anchor: {
      readRetained: () => ({ status: 'present', receipt: { logicalAddress, state } }),
      verifyReceipt: () => verdict,
    } });
    assert.equal((await read(row))[0].kind, 'undetermined', [logicalAddress, state, verdict].join(' '));
  }
});

test('startup keeps the place and leaves the decision unsigned without a payment reader', async t => {
  const f = fixture(t);
  f.crash('decision');
  const w = await f.open({ readers: { paymentExposed: null } });
  assert.deepEqual(await (await w.recover()).finished, []);
  assert.equal(w.row(id).state, 'running');
  assert.equal(w.allocation(id).state, 'live');
  assert.equal(w.releases(id), 0);
  assert.equal((await w.directedVet.saved(seller, id)).signature, null);
});

test('startup leaves a pass and jobs with present or unreadable payment open without finishing them', async t => {
  const f = fixture(t);
  const first = await f.open();
  const ids = [id, job(2), job(3), job(4)];
  for (const key of ids) {
    await first.start(key);
    first.directedVet.keep(key);
    first.directedVet.save(key, key === id ? 'pass' : 'fail');
  }
  const w = await f.open({ readers: { paymentExposed: key => {
    if (key === job(3)) return unreadable();
    if (key === job(4)) return null;
    return key === job(2);
  } } });
  const held = [];
  const result = await (await w.recover({ onEntryError: key => held.push(key) })).finished;
  assert.deepEqual(held.sort(), ids.slice(1).sort());
  for (const key of ids) {
    assert.equal(w.row(key).state, 'running', key);
    assert.equal(w.allocation(key).state, 'live');
    assert.equal(w.releases(key), 0);
    assert.equal((await w.directedVet.saved(seller, key)).signature, null);
  }
  assert.deepEqual(result, []);
});

test('a deadline cannot release a place with unresolved payment evidence', async t => {
  const f = fixture(t);
  const first = await f.open();
  await first.start();
  await first.start(job(2), true, true);
  const w = await f.open({ age: 300001, readers: { paymentExposed: unreadable } });
  await w.admission.sweep({ startup: true });
  for (const key of [id, job(2)]) assert.equal(w.row(key).state, 'running');
});

test('a missing or unreadable check answer keeps a job until its deadline', async t => {
  const f = fixture(t);
  const first = await f.open();
  await first.start();
  await first.start(job(2));
  const readers = { vetRowState: key => key === id ? null : unreadable() };
  const w = await f.open({ readers });
  await w.admission.sweep({ startup: true });
  for (const key of [id, job(2)]) assert.equal(w.row(key).state, 'running');
  const later = await f.open({ age: 300001, readers });
  await later.admission.sweep({ startup: false });
  for (const key of [id, job(2)]) checkClosed(later, key);
});

test('without the two readers startup fences a running job and keeps an admitted job', async t => {
  const f = fixture(t);
  const first = await f.open();
  await first.start();
  await first.start(job(2), false);
  const w = await f.open({ legacy: true });
  await w.admission.sweep({ startup: true });
  checkClosed(w);
  assert.equal(w.row(job(2)).state, 'admitted');
});

test('a settled successful context keeps its share while an unreadable write holds a fenced place', async t => {
  const options = { anchor: { readRetained: unreadable } };
  const w = await fixture(t).open(options);
  await w.start();
  await w.start(job(2));
  options.success = id;
  await w.admission.sweep({ startup: false });
  assert.equal(w.row(id).contextOutcome, 'success');
  const before = w.allocation(id);
  const reservation = w.reservation();
  assert.equal((await reservation.end(id)).ended, false);
  assert.equal(w.row(id).state, 'settled');
  assert.deepEqual(w.allocation(id), before);
  assert.equal((await reservation.end(job(2))).ended, true);
  assert.equal(w.row(job(2)).state, 'compensating');
  assert.equal(w.allocation(job(2)).state, 'live');
});

for (const mode of ['failure', 'unreadable payment', 'no signature', 'rejected compensation']) {
  test('work holding the lease can end a check with ' + mode, async t => {
    const w = await fixture(t).open();
    await w.start();
    const registry = createContextWorkRegistry(), signatures = [], errors = [];
    const problem = new Error('unavailable');
    const reservation = w.reservation({
      holdsRecordedPayment: mode === 'unreadable payment' ? unreadable : () => false,
      admission: mode === 'rejected compensation' ? { compensate: async () => { throw problem; } } : w.admission,
    });
    const directedVet = { finish: async (who, key) => signatures.push([who, key, w.row(key).state, w.allocation(key).state]) };
    const end = createCheckEnd({ reservation, directedVet, seller, track: registry.track, onError: (...args) => errors.push(args) });
    const closes = mode === 'failure' || mode === 'no signature';
    await w.admission.jobEffectMutex(id).run(async () => {
      assert.equal(end(id, { sign: mode !== 'no signature' }), undefined);
      assert.equal(w.row(id).state, closes ? 'compensating' : 'running');
      await tick();
      assert.equal(signatures.length, 0);
    });
    await registry.drain();
    await tick();
    assert.deepEqual(errors, mode === 'rejected compensation' ? [[id, problem]] : []);
    assert.deepEqual(signatures, mode === 'failure' ? [[seller, id, 'aborted', 'released']] : []);
    assert.equal(w.row(id).state, closes ? 'aborted' : 'running');
  });
}

test('the seller distinguishes missing, changed, unreadable and saved checks', async () => {
  const state = (vetOperation, saved) => createSellerVetRowState({ seller, admission: { vetOperation }, directedVet: { saved } })(id);
  const absent = () => null;
  assert.equal(await state(() => 'kept', absent), 'corrupt');
  assert.equal(await state(absent, absent), 'interrupted');
  assert.equal(await state(absent, () => { throw Object.assign(new Error(), { code: 'vet.record_changed' }); }), 'corrupt');
  assert.equal(await state(absent, unreadable), 'unknown');
  assert.equal(await state(unreadable, absent), 'unknown');
  assert.equal(await state(() => undefined, absent), 'unknown');
  for (const [decision, expected] of [['fail', 'not-passed'], ['pass', 'pass'], ['indeterminate', 'not-passed'], ['error', 'not-passed'], ['other', 'unknown']]) {
    assert.equal(await state(() => 'kept', () => ({ body: { overallDecision: decision } })), expected, decision);
  }
});

for (const scenario of ['pending finish', 'entry error', 'stopping', 'damaged entry']) {
  test('startup sweeps before serial recovery with a ' + scenario, async t => {
    const w = await fixture(t).open();
    const ids = [id, job(2)];
    for (const key of ids) {
      await w.start(key);
      w.directedVet.keep(key);
      w.directedVet.save(key, 'fail');
    }
    const calls = [], errors = [];
    let began;
    const first = new Promise(resolve => { began = resolve; });
    const directedVet = {
      async unsigned() {
        const entries = ids.map(jobId => ({ jobId, evaluator: seller }));
        if (scenario === 'damaged entry') entries.unshift({ damaged: 'unreadable' });
        return entries;
      },
      async finish(who, key) {
        calls.push([who, key, w.row(key).state]);
        began();
        if (key !== id) return;
        if (scenario === 'pending finish') await new Promise(() => {});
        if (scenario === 'entry error') throw Object.assign(new Error('busy'), { code: 'busy' });
      },
    };
    const starting = w.recover({ directedVet, onEntryError: (key, error) => errors.push([key, error.code]),
      stopped: () => scenario === 'stopping' && calls.length === 1 });
    const recovery = await Promise.race([starting, first.then(tick)]);
    assert.ok(recovery?.finished);
    for (const key of ids) checkClosed(w, key);
    if (scenario !== 'pending finish') {
      const results = await recovery.finished;
      assert.deepEqual(results.map(entry => entry.ok), scenario === 'entry error' ? [false, true] : scenario === 'stopping' ? [true] : [true, true]);
    }
    assert.deepEqual(calls, ids.slice(0, ['entry error', 'damaged entry'].includes(scenario) ? 2 : 1).map(key => [seller, key, 'aborted']));
    assert.deepEqual(errors, scenario === 'entry error' ? [[id, 'busy']] : scenario === 'damaged entry' ? [[null, 'vet.record_changed']] : []);
  });
}

test('a settlement recorded during the evidence read prevents release across restart', async t => {
  const f = fixture(t, true);
  let recorded;
  const w = await f.open({ anchor: { async readRetained() {
    recorded ??= w.state.withJob(id, () => w.state.bindSettlement('TEST-payment', id, { phaseIndex: 0 }));
    await recorded;
    return provenUnsignedAbsence();
  } } });
  await w.start();
  w.keepProfile(id);
  await w.reservation().end(id);
  assert.equal(await recorded, true);
  for (let i = 0; i < 2; i++) {
    const current = i ? await f.open() : w;
    await current.admission.sweep({ startup: true });
    assert.equal(current.reservation().facts(id).payment, 'present');
    assert.equal(current.row(id).state, 'compensating');
    assert.equal(current.allocation(id).state, 'live');
    assert.equal(current.releases(id), 0);
    assert.equal(current.admission.fitsNewPurchase(), false);
  }
});

test('saved proof cannot replace fresh commitment, payment or send evidence', async t => {
  const f = fixture(t, true);
  f.crash('proof');
  // An ordinary order ends on its saved proof, as in Phase 0. This one is two-sided.
  const saved = await f.open(), { buyer, admittedAt } = saved.row(id);
  saveTwoSidedAdmission(saved.db, id, buyer, admittedAt);
  for (const options of [
    { orderReaders: { retainsCommitmentWork: undefined } },
    { orderReaders: { holdsPayment: unreadable } },
    { anchor: { readRetained: () => ({ status: 'indeterminate' }) } },
  ]) {
    const held = await f.open(options);
    for (let i = 0; i < 2; i++) {
      await held.admission.sweep({ startup: true });
      assert.equal(held.row(id).state, 'compensating');
      assert.equal(held.allocation(id).state, 'live');
      assert.equal(held.releases(id), 0);
      assert.equal(held.admission.fitsNewPurchase(), false);
    }
  }
  const w = await f.open();
  await w.admission.sweep({ startup: true });
  checkClosed(w);
  await nextPurchase(f);
});
