// The suspension consult of a CREATE pass that carries more than its own operation: an explicit resume's pass and the other
// operation ids it depends on, read under the kit fence before its work, through the production session's runCreate. Then the
// read-time resend of a retained CREATE: a stop its read sees before the pass, and the operations its signed CREATE belongs to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, paymentEvidenceAddress, sha256Hex } from '@kynesyslabs/dacs';
import { privateDataDirectory } from './helpers/seller-node-wallet-world.mjs';
import { walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';

const { createStopCheck } = await import('../src/kill-switch.mjs');
const { suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const guard = await import('../src/kit-operation-guard.mjs');
const { ebWorld, gate } = await import('./helpers/effect-boundary-fixture.mjs');
const { testRunCreate } = await import('./helpers/agent-signing.mjs');
const { suspensionLines } = await import('./helpers/suspension-world.mjs');
const { signSdkCreate } = await import('./helpers/anchor-isolated-fixture.mjs');
const { RETAINED_JOB, closableStopCheck, countedRunCreate, pendingCreate, recoveryHost } =await import('./helpers/retained-create-recovery.mjs');
const { countTries } = await import('./helpers/transport-tries.mjs');

const SUSPENDED = { code: 'seller_stopped', cause: 'operation_suspended' };
const REQUEST_HASH = 'c'.repeat(64);
const OTHER_JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
// The suspension items of `directory` as [operationId, state, cause, boundary, acknowledged], in operation id order.
const suspensionRows = async (directory) => (await suspensionState(directory))
  .map(({ operationId, state, cause, boundary, acknowledged }) => [operationId, state, cause, boundary, acknowledged]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The suspension rows of `directory` once `count` are written, at most `ms` of real time (the write is file I/O, so event-loop turns do not bound it).
async function rowsWithin(directory, count, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const rows = await suspensionRows(directory);
    if (rows.length >= count || Date.now() > end) return rows;
    await sleep(20);
  }
}

/**
 * The production session finalized over the real KILL check of a private data directory. `pass(operationId, input, work)` runs
 * the port's runCreate for a job-resume pass of `operationId` with `input` (`resume`, `suspensionOf`) added; `stop(operationId)`
 * has a pass of that id observe KILL at its EB2, then removes KILL; `world.restart()` restarts the host's stages over the same files.
 */
async function suspensionWorld(t) {
  const directory = privateDataDirectory(t), kill = join(directory, 'KILL');
  const world = await walletSessionWorld(t, { directory, stopped: createStopCheck(directory) });
  await world.finalize();
  const pass = (operationId, input, work) => world.port.runCreate({ operationId, lane: 'seller-wallet', operationClass: 'job-resume', currentAuthorization: () => true, ...input }, work);
  return { world, directory, pass,
    async stop(operationId) {
      writeFileSync(kill, '');
      try { await assert.rejects(pass(operationId, {}, async () => {}), { code: 'seller_stopped' }); } finally { rmSync(kill, { force: true }); }
    } };
}

test('a CREATE pass given a verified resume input and associated suspension ids consults its own id and each associated id before work, and a suspended associated id refuses it', async (t) => {
  const s = await suspensionWorld(t);
  const own = 'demo/artifact/TEST-resumed', publication = 'demo/artifact/TEST-publication', signature = 'payment-evidence-sign-TEST', send = 'payment-evidence-send-TEST';
  const resume = { requestHash: REQUEST_HASH, operationId: own, acknowledged: () => true };
  let works = 0;
  const work = async () => { works += 1; return 'resumed'; };
  await s.stop(publication);
  await assert.rejects(s.pass(own, { resume, suspensionOf: [publication] }, work), SUSPENDED, 'its one associated id is suspended');
  await assert.rejects(s.pass(own, { resume, suspensionOf: [signature, publication] }, work), SUSPENDED, 'the second of two associated ids is suspended');
  await s.world.restart();
  await assert.rejects(s.pass(own, { resume, suspensionOf: [publication] }, work), SUSPENDED, 'still refused after a restart');
  // The pass's own id is consulted beside its associated ids: a resume of its own suspended id is refused while an associated id is suspended.
  const stoppedOwn = 'demo/artifact/TEST-own-stopped';
  const ownResume = { requestHash: REQUEST_HASH, operationId: stoppedOwn, acknowledged: () => true };
  await s.stop(stoppedOwn);
  await assert.rejects(s.pass(stoppedOwn, { resume: ownResume, suspensionOf: [publication] }, work), SUSPENDED, 'an associated id is suspended');
  assert.equal(works, 0, 'no refused pass ran its work');
  const stateOf = async () => Object.fromEntries((await suspensionState(s.directory)).map((item) => [item.operationId, item.state]));
  assert.deepEqual(await stateOf(), { [publication]: 'suspended', [stoppedOwn]: 'suspended' });
  // A resume of its own suspended id, with its associated ids clear, runs once and clears only that suspension.
  assert.equal(await s.pass(stoppedOwn, { resume: ownResume, suspensionOf: [signature] }, work), 'resumed');
  assert.equal(works, 1);
  assert.deepEqual(await stateOf(), { [publication]: 'suspended', [stoppedOwn]: 'resumed' }, 'only its own suspension was cleared');
  // A clear pair lets the unchanged resume pass run once.
  assert.equal(await s.pass(own, { resume, suspensionOf: [signature, send] }, work), 'resumed');
  assert.equal(works, 2);
  assert.deepEqual(await stateOf(), { [publication]: 'suspended', [stoppedOwn]: 'resumed' }, 'a pass with no suspension of its own clears nothing');
  // The list names one or two operation ids; anything else is refused before the fence.
  for (const suspensionOf of [[], [signature, send, publication], [''], 'TEST']) {
    await assert.rejects(s.pass(own, { resume, suspensionOf }, work), { code: 'eb_operation_invalid' }, JSON.stringify(suspensionOf));
  }
  assert.equal(works, 2);
});

// An isolated anchor (pendingCreate) over a recovery host whose runCreate is its read-time resend's pass.
async function retainedOver(t, host) {
  const p = await pendingCreate(t, host.isStopped, { resendDue: true });
  p.w.controls.runCreate = countedRunCreate(host.runCreate, p.counts);
  return p;
}

// A readback that finds `p`'s retained CREATE included and its record present, so a read of it is verified and resends nothing.
async function includedReadback(p) {
  const { input } = await p.w.journal.get(p.publicationKey);
  p.w.source.binding = async () => ({ disposition: 'included' });
  p.w.controls.reader.read = async () => ({ status: 'present', artifact: input.artifact, demosEvidence: {},
    receipt: { contentHash: input.receiptContentHash, nativeAddress: 'TEST-native-address', transactionRef: { value: p.signed.hash } } });
  p.w.controls.reader.verifyReceipt = async () => 'valid';
}

test('a stop observed before a recovery pass records its recovery id and keeps its retained resend blocked after KILL removal', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const lines = suspensionLines(t);
  // The hook alone, through an issued runCreate over a real boundary and store, while another pass holds the fence.
  const e = await ebWorld(t);
  const { boundary } = e.build();
  const { runCreate } = testRunCreate({ effectBoundary: boundary });
  const held = 'demo/recovery/TEST-held';
  const hold = gate();
  const holder = boundary.withFence(e.op({ operationId: 'op-holder', lane: 'lane-holder' }), () => hold.arrive());
  await hold.reached;
  assert.equal(runCreate.recordStoppedBeforePass({ operationId: held, cause: 'seller_stopped' }), undefined, 'it returns nothing and starts no pass');
  runCreate.recordStoppedBeforePass({ operationId: held, cause: 'stop_check_failed' });
  for (const stop of [{ operationId: '', cause: 'seller_stopped' }, { operationId: 'x'.repeat(257), cause: 'seller_stopped' }, { operationId: held, cause: 'operation_suspended' }, { operationId: held }]) {
    assert.throws(() => runCreate.recordStoppedBeforePass(stop), { code: 'eb_operation_invalid' }, JSON.stringify(stop));
  }
  assert.deepEqual(await suspensionState(e.dataDirectory), [], 'nothing is written while the other pass holds the fence');
  hold.release();
  await holder;
  // The fence is first come, first served: a pass queued now runs once the queued stop has been written.
  await boundary.withFence(e.op({ operationId: 'op-after', lane: 'lane-after' }), async () => {});
  assert.deepEqual(await suspensionRows(e.dataDirectory), [[held, 'suspended', 'seller_stopped', 'EB1', true]], 'one record: the second call shared the first call\'s entry');
  await assert.rejects(runCreate({ operationId: held, lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true }, () => assert.fail('TEST the recovery ran')), SUSPENDED);
  assert.deepEqual(lines, [], 'every stop was recorded, so nothing was logged');
  // The bound: with 256 stops pending the 257th makes no entry; its line is written at once and it gets no record.
  const bound = await ebWorld(t);
  const { boundary: bounded } = bound.build();
  const boundedRunCreate = testRunCreate({ effectBoundary: bounded }).runCreate;
  const holdBound = gate();
  const passBound = bounded.withFence(bound.op({ operationId: 'op-holder', lane: 'lane-holder' }), () => holdBound.arrive());
  await holdBound.reached;
  for (let index = 0; index < 257; index += 1) boundedRunCreate.recordStoppedBeforePass({ operationId: `demo/recovery/TEST-${index}`, cause: 'seller_stopped' });
  assert.deepEqual(lines, [{ code: 'seller_suspension_unrecorded', boundary: 'EB1', stopCause: 'seller_stopped' }], 'the 257th logs at once');
  holdBound.release();
  await passBound;
  await bounded.withFence(bound.op({ operationId: 'op-after', lane: 'lane-after' }), async () => {});
  const recorded = (await suspensionState(bound.dataDirectory)).map((item) => item.operationId);
  assert.deepEqual([recorded.length, recorded.includes('demo/recovery/TEST-256')], [256, false], 'the first 256 were written');

  // The anchor's first stop check: a resend-eligible read under KILL answers readback only, with no caller check and no kit pass,
  // and the recovery id is suspended. After KILL is removed and a restart the read consults it and resends nothing.
  let asked = 0;
  const authorizeResend = async () => { asked += 1; return true; };
  const first = await recoveryHost(t);
  const p = await retainedOver(t, first);
  first.createKill();
  assert.equal(typeof (await p.read(authorizeResend)).status, 'string', 'the read under KILL answers its readback');
  assert.deepEqual([asked, p.counts.runCreates], [0, 0], 'no caller check and no kit pass');
  assert.deepEqual(await rowsWithin(first.directory, 1), [[`demo/recovery/${p.signed.hash}`, 'suspended', 'seller_stopped', 'EB1', true]]);
  first.removeKill();
  await first.restart();
  assert.equal(typeof (await p.read(authorizeResend)).status, 'string', 'after KILL is removed and a restart the read answers its readback');
  assert.deepEqual([p.counts.recoveries, p.resends.length, p.recoveryRow()], [0, 0, null], 'no recovery intent, signature or send');
  // The second stop check, right after the caller's check and before the pass: the same record, the same refusal after restart.
  const second = await recoveryHost(t);
  const q = await retainedOver(t, second);
  assert.equal(typeof (await q.read(async () => { second.createKill(); return true; })).status, 'string');
  assert.equal(q.counts.runCreates, 0, 'KILL was seen before the pass');
  assert.deepEqual(await rowsWithin(second.directory, 1), [[`demo/recovery/${q.signed.hash}`, 'suspended', 'seller_stopped', 'EB1', true]]);
  second.removeKill();
  await second.restart();
  await q.read();
  assert.deepEqual([q.counts.recoveries, q.resends.length, q.recoveryRow()], [0, 0, null], 'the second check\'s record also holds the resend');
  // The guard switched off with the stop check clear: the guard's cause, under the same recovery id; switched on again and after a
  // restart, the resend still makes no intent or send.
  const third = await recoveryHost(t);
  const g = await retainedOver(t, third);
  guard.setKitOperationGuardForTest('off');
  assert.equal(typeof (await g.read()).status, 'string', 'with the guard off the read answers its readback');
  guard.setKitOperationGuardForTest('testnet-tp1');
  assert.equal(g.counts.runCreates, 0);
  assert.deepEqual(await rowsWithin(third.directory, 1), [[`demo/recovery/${g.signed.hash}`, 'suspended', 'kit_operation_guard_off', 'EB1', true]]);
  await third.restart();
  await g.read();
  assert.deepEqual([g.counts.recoveries, g.resends.length, g.recoveryRow()], [0, 0, null], 'the guard\'s record holds the resend');
  // Controls under either stop: a resend:false read and a read whose readback is included record nothing and do not reject.
  const controls = await recoveryHost(t);
  for (const [stop, on, off] of [['KILL', controls.createKill, controls.removeKill],
    ['guard off', () => guard.setKitOperationGuardForTest('off'), () => guard.setKitOperationGuardForTest('testnet-tp1')]]) {
    const passive = await retainedOver(t, controls), included = await retainedOver(t, controls);
    await includedReadback(included);
    on();
    try {
      assert.equal(typeof (await passive.passive()).status, 'string', `${stop}: the resend:false read answers its readback`);
      assert.equal((await included.read()).status, 'present', `${stop}: the included read answers present`);
    } finally { off(); }
    assert.deepEqual([passive.counts.runCreates, included.counts.runCreates], [0, 0], stop);
  }
  await controls.restart();
  assert.deepEqual([await suspensionState(controls.directory), lines.length], [[], 1], 'the controls recorded and logged nothing');
});

test('a graceful close before a recovery pass records nothing and its resend is made after one clean restart, while KILL, a failed check and the guard switched off are still recorded', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const lines = suspensionLines(t);
  // The hook alone, over a real boundary whose stop check answers a graceful close: nothing is queued, and an id or cause the
  // boundary refuses still throws first.
  const e = await ebWorld(t);
  e.control.shutdownOnly = () => true;
  const { boundary } = e.build();
  const { runCreate } = testRunCreate({ effectBoundary: boundary });
  for (const cause of ['seller_stopped', 'writes_stopped']) {
    assert.equal(runCreate.recordStoppedBeforePass({ operationId: `demo/recovery/TEST-close-${cause}`, cause }), undefined, cause);
  }
  assert.throws(() => runCreate.recordStoppedBeforePass({ operationId: '', cause: 'seller_stopped' }), { code: 'eb_operation_invalid' });
  assert.throws(() => runCreate.recordStoppedBeforePass({ operationId: 'demo/recovery/TEST-close', cause: 'operation_suspended' }), { code: 'eb_operation_invalid' });
  await boundary.withFence(e.op({ operationId: 'op-after', lane: 'lane-after' }), async () => {});
  assert.deepEqual([await suspensionState(e.dataDirectory), lines], [[], []], 'the close was not recorded, and nothing was logged');
  // A cause that is not a close is recorded under the same flag.
  for (const cause of ['stop_check_failed', 'stop_check_invalid', 'stop_check_timeout', 'kit_operation_guard_off']) {
    runCreate.recordStoppedBeforePass({ operationId: `demo/recovery/TEST-${cause}`, cause });
  }
  await boundary.withFence(e.op({ operationId: 'op-last', lane: 'lane-last' }), async () => {});
  assert.deepEqual((await suspensionRows(e.dataDirectory)).map(([id, state, cause]) => [id, state, cause]),
    ['kit_operation_guard_off', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout'].map((cause) => [`demo/recovery/TEST-${cause}`, 'suspended', cause]));

  // The anchor's first stop check under a graceful close: the read answers its readback with no caller check and no kit pass,
  // records nothing, and after the flag is cleared and one clean restart the retained CREATE is resent once.
  let asked = 0;
  const first = await recoveryHost(t, { stopCheck: closableStopCheck });
  const p = await retainedOver(t, first);
  first.isStopped.close();
  assert.equal(typeof (await p.read(async () => { asked += 1; return true; })).status, 'string', 'the read under the close answers its readback');
  assert.deepEqual([asked, p.counts.runCreates], [0, 0], 'no caller check and no kit pass');
  await sleep(300);
  assert.deepEqual(await suspensionRows(first.directory), [], 'the close left no suspension');
  first.isStopped.reopen();
  await first.restart();
  await p.read();
  assert.deepEqual([p.counts.recoveries, p.resends.length, p.recoveryRow()?.stage], [1, 1, 'issued'], 'the one resend is made after the restart');
  assert.deepEqual(p.resends[0], p.signed.signedTransaction, 'it sent the retained bytes');
  // The second stop check, right after the caller's check: the same.
  const second = await recoveryHost(t, { stopCheck: closableStopCheck });
  const q = await retainedOver(t, second);
  assert.equal(typeof (await q.read(async () => { asked += 1; second.isStopped.close(); return true; })).status, 'string');
  assert.equal(q.counts.runCreates, 0, 'the close was seen before the pass');
  await sleep(300);
  assert.deepEqual([await suspensionRows(second.directory), q.recoveryRow()], [[], null]);
  second.isStopped.reopen();
  await second.restart();
  await q.read();
  assert.deepEqual([q.counts.recoveries, q.resends.length, q.recoveryRow()?.stage], [1, 1, 'issued'], 'the second check\'s close did not hold the resend');
  // KILL present with the flag set is not a graceful close: it is recorded, and removing KILL, clearing the flag and a restart resend nothing.
  const both = await recoveryHost(t, { stopCheck: closableStopCheck });
  const r = await retainedOver(t, both);
  both.isStopped.close();
  both.createKill();
  await r.read();
  assert.deepEqual(await rowsWithin(both.directory, 1), [[`demo/recovery/${r.signed.hash}`, 'suspended', 'seller_stopped', 'EB1', true]]);
  both.removeKill();
  both.isStopped.reopen();
  await both.restart();
  await r.read();
  assert.deepEqual([r.counts.recoveries, r.resends.length, r.recoveryRow()], [0, 0, null], 'KILL\'s record holds the resend');
});

const PAYMENT_RAIL = 'demos-native:DEM', PAYMENT_PHASE = 2;
const PAY_ADDRESS = paymentEvidenceAddress(RETAINED_JOB, PAYMENT_RAIL, PAYMENT_PHASE);
const DELIVERY_ADDRESS = `dacs4:evidence:${RETAINED_JOB}`;
const PAY_SIGN_ID = `payment-evidence-sign-${sha256Hex(PAY_ADDRESS)}`;
const paySendId = (hash) => `payment-evidence-send-${hash}`;
// The anchor's publication id of `address`, for the isolated anchor's local-only pins and its writer `claim`.
const publicationId = (claim, address) => `demo/artifact/${sha256Hex(canonicalize(['local-only', 'local-only', claim, address]))}`;
// Edits of the anchor's own CREATE operation: the payment-evidence adapter's pay-dem SettlementEvidence (no anchor binding), and
// the anchor's delivery SettlementEvidence with its binding.
const payDem = (op) => {
  Object.assign(op.metadata, { artifactKind: 'SettlementEvidence', logicalAddress: PAY_ADDRESS });
  delete op.metadata.artifactBinding;
  op.data = { phase: 'pay-dem', jobId: RETAINED_JOB };
};
const deliveryEvidence = (op) => {
  Object.assign(op.metadata, { artifactKind: 'SettlementEvidence', logicalAddress: DELIVERY_ADDRESS });
  op.metadata.artifactBinding = { ...op.metadata.artifactBinding, artifactKind: 'SettlementEvidence', logicalAddress: DELIVERY_ADDRESS };
};
// A signed CREATE whose signature does not verify for its hash.
const badlySigned = async (transaction) => ({ ...await signSdkCreate(transaction), signature: { type: 'ed25519', data: `0x${'0'.repeat(128)}` } });

/**
 * One prior-source case over `host`: an isolated anchor whose source lane holds only the anchor's own CREATE with `edit` applied
 * (signed by `sign`, kept under `rowHash` or its own hash), the ids `suspend({ hash, publicationKey })` names stopped through real
 * passes, one restart, then a publication of another job, which reconciles that lane first and resends it when it may. `stop(count)`
 * runs as the `count`-th resend is checked, before the caller's check. `transport` replaces the source's recoverStorageWrite, and
 * `supersedes` is the released CREATE the publication's own row says it replaces. `again()` publishes once more and resolves the new
 * counts; `tries.due()` makes the next try due.
 */
async function priorSourceCase(t, host, edit, { suspend = () => [], sign = signSdkCreate, rowHash = null, stop = () => {}, transport = null, supersedes = null } = {}) {
  const p = await retainedOver(t, host);
  p.w.source.settlementPublication = { railId: PAYMENT_RAIL, phaseIndex: PAYMENT_PHASE };
  if (transport !== null) p.w.source.recoverStorageWrite = transport;
  const tries = transport === null ? p.tries : countTries(p.w.source);
  if (supersedes !== null) await p.w.journal.put(p.publicationKey, { ...await p.w.journal.get(p.publicationKey), supersedes });
  const phases = [];
  p.w.controls.qualify = async ({ phase }) => {
    phases.push(phase);
    if (phase === 'recovery') stop(phases.filter((entry) => entry === 'recovery').length);
    return 'TEST-connection-generation';
  };
  const transaction = structuredClone((await p.w.journal.get(p.publicationKey)).transaction);
  edit(transaction.content.data[1]);
  const signedTransaction = await sign(transaction), hash = rowHash ?? signedTransaction.hash;
  p.w.sourceJournal.rows.clear();
  await p.w.sourceJournal.put('source/prior', { stage: 'signed', hash, signedTransaction });
  // What a seller keeps before it signs: the approval of these bytes and, for its anchor's own CREATE, the publication's row. The
  // payment-evidence journal keeps its own CREATE and answers whether that one may go out again.
  const { logicalAddress, artifactKind } = transaction.content.data[1].metadata;
  await p.w.controls.approval({ jobId: RETAINED_JOB, transaction });
  const retained = await p.w.journal.get(p.publicationKey);
  if ([retained.input.logicalAddress, DELIVERY_ADDRESS].includes(logicalAddress)) {
    p.w.journal.rows.delete(p.publicationKey);
    await p.w.journal.put(publicationId(p.w.seller, logicalAddress), { ...retained, transaction, hash, input: { ...retained.input, logicalAddress, artifactKind } });
  }
  p.w.controls.evidenceResend = (projection) => projection.hash === hash;
  for (const id of suspend({ hash, publicationKey: p.publicationKey })) await host.stop(id);
  await host.restart();
  const again = async () => {
    const error = await p.w.publish(p.w.open(), OTHER_JOB).then(() => null, (refusal) => refusal);
    return { error, phases, hash, runCreates: p.counts.runCreates, resent: p.resends.map((sent) => sent.hash), recoveryRow: p.w.journal.rows.get(`demo/recovery/${hash}`) ?? null, claim: p.w.seller, tries, again };
  };
  return again();
}

for (const [title, edit] of [['payment evidence', payDem], ['delivery evidence', deliveryEvidence]]) {
  test(`KILL seen right before the recovery pass of a paid order's ${title} is not recorded, and once KILL is removed the one resend is made`, async (t) => {
    const host = await recoveryHost(t);
    const stopped = await priorSourceCase(t, host, edit, { stop: (count) => { if (count === 1) host.createKill(); } });
    assert.deepEqual([stopped.phases.at(-1), stopped.runCreates, stopped.resent, stopped.recoveryRow], ['recovery', 0, [], null], 'the pass was not started');
    host.removeKill();
    await host.restart();
    assert.deepEqual(await suspensionRows(host.directory), []);
    const later = await stopped.again();
    assert.deepEqual([later.resent, later.recoveryRow?.stage], [[later.hash], 'issued']);
  });
}

for (const [when, killAt] of [
  ['after the confirmation is authenticated', 'confirmation'],
  ['after the resend is authenticated and before the transport reserves it', 'resend'],
  ['after the transport reserved the resend', 'reserved'],
]) {
  test(`KILL ${when} suspends nothing, leaves a paid order's recovery row issued, and later claims send the CREATE once, when the next try is due`, async (t) => {
    const host = await recoveryHost(t), sent = [];
    let killed = false;
    const killOnce = (at) => { if (at === killAt && !killed) { killed = true; host.createKill(); } };
    // As the client's transport: it counts the try, authenticates the confirmation and the resend, checks the stop, reserves the resend
    // and transmits. A refusal answers pending.
    const transport = async ({ signedTransaction: { hash }, signRpc }) => {
      try {
        for (const step of ['confirmation', 'resend']) { await signRpc('TEST-authentication'); killOnce(step); }
        if (host.isStopped()) return { disposition: 'pending' };
        killOnce('reserved');
        if (!host.isStopped()) sent.push(hash);
      } catch { /* answered as pending */ }
      return { disposition: 'pending' };
    };
    const stopped = await priorSourceCase(t, host, deliveryEvidence, { transport });
    assert.deepEqual([stopped.runCreates, stopped.recoveryRow?.stage, sent, await suspensionRows(host.directory)], [1, 'issued', [], []]);
    host.removeKill();
    await host.restart();
    assert.deepEqual([(await stopped.again()).recoveryRow?.stage, sent], ['issued', []], 'nothing is sent before the next try is due');
    stopped.tries.due();
    for (let claim = 0; claim < 2; claim += 1) await stopped.again();
    assert.deepEqual([sent, (await stopped.again()).recoveryRow?.stage], [[stopped.hash], 'issued']);
  });
}

test('the resend of a replacement consults its publication id and its own operation id', async (t) => {
  const supersedes = { hash: 'b'.repeat(64), transaction: { content: { nonce: 0 } } }, keep = () => {}, own = `demo/replacement/${supersedes.hash}`;
  for (const [label, suspend] of [['its publication', ({ publicationKey }) => [publicationKey]], ['its own operation', () => [own]]]) {
    const held = await priorSourceCase(t, await recoveryHost(t), keep, { suspend, supersedes });
    assert.deepEqual([held.error?.code, held.runCreates, held.resent, held.recoveryRow], ['indeterminate', 1, [], null], `${label} is suspended: nothing is sent`);
  }
  // Without the link the same id belongs to another write, and with nothing suspended the replacement's bytes go out once.
  for (const options of [{ suspend: () => [own] }, { supersedes }]) {
    const sent = await priorSourceCase(t, await recoveryHost(t), keep, options);
    assert.deepEqual([sent.resent, sent.recoveryRow?.stage], [[sent.hash], 'issued']);
  }
});

test('retained pay-dem evidence consults its sign and send suspension ids; delivery evidence consults its publication id', async (t) => {
  // Pay-dem evidence with its sign id, then its send id, suspended (its recovery id clear): the reconciliation's pass is refused
  // after a restart, and the lane stays readback only.
  for (const [label, suspend] of [['sign', () => [PAY_SIGN_ID]], ['send', ({ hash }) => [paySendId(hash)]]]) {
    const c = await priorSourceCase(t, await recoveryHost(t), payDem, { suspend });
    assert.equal(c.error?.code, 'indeterminate', `${label}: ${c.error?.message}`);
    assert.match(c.error.message, /requires readback \(pending\)/, label);
    assert.deepEqual([c.runCreates, c.resent, c.recoveryRow], [1, [], null], `${label}: the pass was refused before its intent and nothing was sent`);
  }
  // The unrelated anchor publication suspended: the pay-dem CREATE does not belong to it, so its one resend is made.
  const unrelated = await priorSourceCase(t, await recoveryHost(t), payDem, { suspend: ({ publicationKey }) => [publicationKey] });
  assert.deepEqual([unrelated.resent, unrelated.recoveryRow?.stage], [[unrelated.hash], 'issued'], 'the pay-dem resend is made once');
  // Delivery evidence consults its own publication id only: suspended, it is refused; with only the payment ids suspended it resends.
  const delivery = await priorSourceCase(t, await recoveryHost(t), deliveryEvidence, { suspend: () => [publicationId(unrelated.claim, DELIVERY_ADDRESS)] });
  assert.deepEqual([delivery.error?.code, delivery.runCreates, delivery.resent, delivery.recoveryRow], ['indeterminate', 1, [], null], 'the delivery evidence\'s publication holds it');
  const deliveryClear = await priorSourceCase(t, await recoveryHost(t), deliveryEvidence, { suspend: ({ hash }) => [PAY_SIGN_ID, paySendId(hash)] });
  assert.deepEqual([deliveryClear.resent, deliveryClear.recoveryRow?.stage], [[deliveryClear.hash], 'issued'], 'the delivery evidence\'s retained resend is made once');
  // Before any id is derived: a forged kind, a wrong payment address, an unexpected binding, a row naming another hash, and a
  // plausible anchor-bound CREATE whose signature does not verify are refused, before the caller's check or any pass.
  const forged = await recoveryHost(t);
  const cases = {
    'a forged kind': [(op) => { payDem(op); op.metadata.artifactKind = 'Deliverable'; }],
    'a wrong payment address': [(op) => { payDem(op); op.metadata.logicalAddress = paymentEvidenceAddress(RETAINED_JOB, PAYMENT_RAIL, PAYMENT_PHASE + 1); }],
    'an unexpected binding': [(op) => { const { artifactBinding } = op.metadata; payDem(op); op.metadata.artifactBinding = { ...artifactBinding, logicalAddress: PAY_ADDRESS }; }],
    'another transaction hash': [payDem, { rowHash: 'd'.repeat(64) }],
    'a signature that does not verify': [deliveryEvidence, { sign: badlySigned }],
  };
  for (const [label, [edit, options]] of Object.entries(cases)) {
    const c = await priorSourceCase(t, forged, edit, options);
    assert.equal(c.error?.code, 'indeterminate', `${label}: ${c.error?.message}`);
    assert.match(c.error.message, /^the retained CREATE /, label);
    assert.deepEqual([c.phases.includes('recovery'), c.runCreates, c.resent, c.recoveryRow], [false, 0, [], null], `${label}: refused before the caller's check, any pass or send`);
  }
});

test('a later unsent recovery try does not move an issued recovery row back to unsent', async (t) => {
  // Trigger 1: transport answers { resent: false } after an earlier try already recorded stage 'issued'.
  const p = await pendingCreate(t, () => false, { resendDue: true });
  let reply = { disposition: 'pending', reason: 'sent_again' };
  const baseRecover = p.w.source.recoverStorageWrite;
  p.w.source.recoverStorageWrite = async (input) => { await baseRecover(input); return reply; };
  await p.read();
  assert.deepEqual([p.recoveryRow()?.stage, p.recoveryRow()?.reason], ['issued', 'sent_again']);
  p.tries.due();
  reply = { disposition: 'pending', resent: false, reason: 'write_not_clearly_unknown' };
  await p.read();
  assert.deepEqual([p.recoveryRow()?.stage, p.recoveryRow()?.reason], ['issued', 'write_not_clearly_unknown'], 'stage stays issued after a later unsent try');

  // Trigger 2: for a paid order's CREATE, a stop before the resend announcement on a later try keeps stage 'issued'.
  const host = await recoveryHost(t), listeners = new Set();
  let shouldKill = false;
  const transport = async ({ signedTransaction: { hash } }) => {
    if (shouldKill) { host.createKill(); return { disposition: 'pending', reason: 'not_sent_again' }; }
    for (const listener of listeners) listener({ hash });
    return { disposition: 'pending', reason: 'sent_again' };
  };
  const onResend = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
  const paid = await priorSourceCase(t, host, deliveryEvidence, { transport, onResend });
  assert.deepEqual([paid.recoveryRow?.stage, paid.recoveryRow?.reason], ['issued', 'sent_again']);
  paid.tries.due();
  shouldKill = true;
  const after = await paid.again();
  host.removeKill();
  assert.deepEqual([after.recoveryRow?.stage, after.recoveryRow?.reason], ['issued', 'not_sent_again'], 'paid-order stopped-unsent try does not revert issued to unsent');
});
