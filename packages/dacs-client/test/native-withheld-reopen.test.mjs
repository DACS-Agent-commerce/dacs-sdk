// A native broadcast that the final check withheld before any possible transmission is sent once, by a new explicit
// request that names it with a one-use capability. Every other retained broadcast stays readback-only.
// The real transport, effect boundary, dispatch history and durable journal run in this process against a scripted TEST
// node; a restart reopens the same journal with a new transport and a new capability registry. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { code, cutAppend, flush, setPurchaseAdmission } from './helpers/effect-boundary-fixture.mjs';

// Loaded after the admission hook, so everything under test sees the admission double.
const { finalizedWorld } = await import('./helpers/finalized-node-world.mjs');
const { LANE_PREFIX, nativeWorld: world } = await import('./helpers/native-effect-world.mjs');
const { inPass } = await import('./helpers/pass-context-fixture.mjs');
const { inPass: inEffectPass, sellerPublications } = await import('./helpers/effect-gate-world.mjs');
const { listingCreate, signedTransaction, signingWallet } = await import('./helpers/seller-facade-confirm.mjs');
const { api, world: nodeWorld } = await import('./helpers/tp1-node-fixture.mjs');
const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');
const { createEffectHistory } = await import('../src/wallet/effect-history.mjs');
const { isSignedHeldSendHistory } = await import('../src/wallet/native-dispatch-history.mjs');

const gas = (network, rpc) => ({ fees: { network_fee: network, rpc_fee: rpc, additional_fee: '0' } });
const GAS = gas('1000000000', '1000000000');
// The fees of a signed TEST transfer: the 1 DEM network fee and 1 DEM rpc fee of GAS, plus the SDK's 1 DEM gas. Its amount is not counted against the ceiling.
const SIGNED_FEES_OS = '3000000000';
const STOP = { change: w => { w.stopped = true; }, cause: 'writes_stopped' };
const REHOLD = { change: () => setPurchaseAdmission('held'), cause: 'profile_not_admitted' };
const states = records => records.map(record => record.state);
const settle = promise => promise.then(value => ({ value }), error => ({ error }));
const intentKey = tx => `devnet/native-transfer/${tx.hash}`;

// One process: the transport over the shared journal, with its own registry of capabilities, as the session wires it.
// `faults.finish` makes the lane and intent writes that finish a withheld broadcast as failed fail; 'lane' fails the lane's only.
function boot(w) {
  const grants = createReopenGrants(), faults = {};
  let tick = Date.now();
  const failsFinish = (key, value) => value?.stage === 'failed' && (faults.finish === true || (faults.finish === 'lane' && key === laneKey(w)));
  const extra = { reopenGrants: { consume: grants.consume }, stamps: { next: () => ++tick },
    journal: w.faultyJournal((key, value) => { w.puts.push({ key, stage: value?.stage }); return failsFinish(key, value); }),
    fetchImpl: (url, init) => faults.broadcast && JSON.parse(init.body).params?.[0]?.extra === 'broadcastTx' ? Promise.reject(new Error('TEST-answer-lost')) : w.node.fetch(url, init) };
  return { grants, faults, extra };
}
async function start(t) {
  const w = world(t, { bound: await bindFixture() });
  w.puts = [];
  const process = boot(w);
  w.open({}, process.extra);
  w.node.gas = GAS;
  return Object.assign(w, process);
}
async function restart(w) {
  const process = boot(w);
  await w.restart({}, process.extra);
  return Object.assign(w, process);
}

const laneKey = w => `${LANE_PREFIX}${JSON.stringify(['testnet', 'c'.repeat(64), w.address])}`;
const signedRecord = async (w, tx) => (await w.records(tx)).find(record => record.state === 'signed');
async function reopen(w, tx, scope = {}) {
  const capability = w.grants.register({ operationId: (await signedRecord(w, tx)).operationId, lane: laneKey(w), hash: tx.hash, ...scope });
  return w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc });
}
// Adds a history record for the artifact of `tx`, naming the operation of its signed record.
async function plant(w, tx, passId, state, extra = {}) {
  const { operationId, lane, kind, paidWrite, debitOs, pinVersion, artifactHash } = await signedRecord(w, tx);
  await w.history.append({ operationId, lane, kind, paidWrite, debitOs, pinVersion, artifactHash, passId, state, ...extra });
}
const plantRows = async (w, tx, bound = true) => {
  const row = { stage: 'broadcast-started', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx };
  if (bound) row.networkBinding = await w.bind();
  await w.plant(laneKey(w), row);
  await w.plant(intentKey(tx), row);
};

// The first broadcast of `tx`, withheld by `change` at the final check, after its lane rows were retained.
async function withholdBroadcast(w, tx, { change, cause }) {
  const lease = await w.lease(), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  let held, fired = false;
  cutAppend(w, 'dispatch-started', { mutate: () => { if (!fired) { fired = true; held = w.gate.hold(); } } });
  const refused = assert.rejects(w.broadcast(confirmation), code(cause));
  for (let tries = 0; tries < 100 && !held?.reached; tries++) await flush();
  assert.equal(held?.reached, true, 'the broadcast reached its final check');
  change(w);
  held.release();
  await refused;
  w.stopped = false;
  setPurchaseAdmission('testnet-tp1');
}

// A retained transaction whose history and rows are written directly: confirmed, then a withheld dispatch.
async function seeded(t, { confirmed = true, withheld = true, rows = true, bound = true } = {}) {
  const w = await start(t), tx = w.signedTransfer(1);
  if (confirmed) {
    const lease = await w.lease();
    await w.confirm(tx);
    await w.release(lease.leaseId);
  } else {
    await w.boundary.signPass({ operationId: 'TEST-operation', lane: laneKey(w), kind: 'native', paidWrite: true, debitOs: SIGNED_FEES_OS, pinVersion: w.bound.binding.profile.pinVersion },
      async () => Buffer.from(JSON.stringify(tx)));
  }
  await plant(w, tx, 'p1', 'dispatch-started');
  if (withheld) await plant(w, tx, 'p1', 'dispatch-withheld', { cause: { code: 'writes_stopped' } });
  if (rows) await plantRows(w, tx, bound);
  return { w: await restart(w), tx };
}

test('two matching starts without a network binding survive restart but cannot authorize a reopen', async t => {
  const { w, tx } = await seeded(t, { bound: false });
  const scope = { operationId: (await signedRecord(w, tx)).operationId, lane: laneKey(w), hash: tx.hash };
  const row = { stage: 'broadcast-started', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx };
  for (const key of [scope.lane, intentKey(tx)]) assert.deepEqual(await w.journal().get(key), row);
  const before = await w.journalEntries(), confirms = w.node.confirms;
  assert.equal((await w.transport().reopenEligibility(scope)).status, 'unavailable');
  let signatures = 0;
  await assert.rejects(w.transport().reopenWithheldBroadcast({ capability: w.grants.register(scope),
    signRpc: message => { signatures++; return w.signRpc(message); } }), code('outcome_unknown'));
  assert.deepEqual([signatures, w.node.confirms, w.node.broadcasts], [0, confirms, []]);
  assert.deepEqual(await w.journalEntries(), before);
});

test('with the real transport, history adapter and durable journal, the first native broadcast withheld by a stop and, separately, by a re-hold, then reopened in another process: clearing the stop or re-enabling sends nothing automatically; a new explicit request broadcasts the identical retained transaction once; a repeat and two concurrent explicit requests make no second broadcast; an earlier possible dispatch followed by a withheld pass stays readback-only; a crash before the withheld record commits stays unknown; the public resume and every transport guard are exercised', async t => {
  for (const [name, withheld] of [['a stop', STOP], ['a re-hold', REHOLD]]) {
    await t.test(`a broadcast withheld by ${name} and reopened after a restart is sent once with the identical bytes`, async t => {
      const first = await start(t), tx = first.signedTransfer(1);
      await withholdBroadcast(first, tx, withheld);
      assert.deepEqual(first.node.broadcasts, []);
      assert.deepEqual(states(await first.records(tx)).slice(-2), ['dispatch-started', 'dispatch-withheld']);
      const finished = await first.journal().get(laneKey(first));
      assert.deepEqual([finished.stage, finished.failure], ['failed', { withheld: true }], 'the last check finishes the lane as withheld');
      const w = await restart(first);
      assert.deepEqual(w.node.broadcasts, [], 'clearing the stop or re-enabling sends nothing by itself');
      const confirms = w.node.confirms, puts = w.puts.length;
      const answer = await reopen(w, tx);
      assert.equal(answer.result, 200);
      assert.deepEqual(w.node.broadcasts, [tx.hash]);
      assert.deepEqual(w.node.applied.get(tx.hash), tx, 'the node received the signed transaction unchanged');
      assert.equal(w.node.confirms, confirms, 'the retained confirmation is restored, not asked for again');
      assert.deepEqual(w.puts.slice(puts).map(put => put.stage), ['broadcast-started', 'broadcast-accepted', 'broadcast-accepted'], 'the finished rows are retained together in one save just before the send');
      assert.equal((await w.journal().get(laneKey(w))).stage, 'broadcast-accepted');
      const records = states(await w.records(tx));
      assert.equal(records.filter(state => state === 'dispatch-withheld').length, 1, 'the earlier records are kept');
      assert.equal(records.at(-1), 'dispatch-acknowledged');
      await assert.rejects(reopen(w, tx), code('outcome_unknown'));
      assert.deepEqual(w.node.broadcasts, [tx.hash], 'a repeat makes no second broadcast');
    });
  }
  await t.test('a withheld broadcast whose finishing writes failed keeps its rows at broadcast-started: a new lease refuses it, and the reopen sends it once without retaining its rows again', async t => {
    const first = await start(t), tx = first.signedTransfer(1);
    first.faults.finish = true;
    await withholdBroadcast(first, tx, STOP);
    assert.deepEqual(states(await first.records(tx)).slice(-2), ['dispatch-started', 'dispatch-withheld']);
    assert.equal((await first.journal().get(laneKey(first))).stage, 'broadcast-started');
    const w = await restart(first);
    await assert.rejects(w.lease(), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, []);
    const puts = w.puts.length;
    assert.equal((await reopen(w, tx)).result, 200);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    assert.deepEqual(w.puts.slice(puts).map(put => put.stage), ['broadcast-accepted', 'broadcast-accepted'], 'the lane and intent rows are not retained again before the send');
    await assert.rejects(reopen(w, tx), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, [tx.hash], 'a repeat makes no second broadcast');
  });
  await t.test('a withheld broadcast whose lane finishing write alone failed leaves conflicting rows: the reopen refuses before any send and the lane stays held; a readback finishes the lane as withheld, and a later reopen sends once', async t => {
    const first = await start(t), tx = first.signedTransfer(1);
    first.faults.finish = 'lane';
    await withholdBroadcast(first, tx, STOP);
    assert.equal((await first.journal().get(laneKey(first))).stage, 'broadcast-started');
    const intentRow = await first.journal().get(intentKey(tx));
    assert.deepEqual([intentRow.stage, intentRow.failure], ['failed', { withheld: true }]);
    const w = await restart(first);
    await assert.rejects(reopen(w, tx), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, [], 'nothing was sent');
    assert.equal((await w.journal().get(laneKey(w))).stage, 'broadcast-started', 'the lane is not freed');
    assert.deepEqual(await w.journal().get(intentKey(tx)), intentRow, 'the intent row is unchanged');
    await assert.rejects(w.lease(), code('outcome_unknown'));
    const readback = await w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
    assert.deepEqual([readback.disposition, readback.resolved], ['failed', false]);
    assert.equal((await w.journal().get(laneKey(w))).stage, 'failed', 'the readback finishes the lane as withheld');
    assert.equal((await reopen(w, tx)).result, 200);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    assert.equal((await w.journal().get(intentKey(tx))).stage, 'broadcast-accepted');
  });
  await t.test('two concurrent explicit requests make one broadcast', async t => {
    const first = await start(t), tx = first.signedTransfer(1);
    await withholdBroadcast(first, tx, STOP);
    const w = await restart(first);
    const outcomes = await Promise.all([settle(reopen(w, tx)), settle(reopen(w, tx))]);
    assert.equal(outcomes.filter(outcome => outcome.value).length, 1);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
  });
  await t.test('an earlier possible dispatch followed by a withheld pass stays readback-only', async t => {
    const { w, tx } = await seeded(t, { withheld: false });
    await plant(w, tx, 'p1', 'dispatch-unknown', { cause: { code: 'TEST-answer-lost' } });
    await plant(w, tx, 'p2', 'signed', { bytes: (await signedRecord(w, tx)).bytes });
    await plant(w, tx, 'p2', 'dispatch-started');
    await plant(w, tx, 'p2', 'dispatch-withheld', { cause: { code: 'writes_stopped' } });
    await assert.rejects(reopen(w, tx), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, []);
  });
  await t.test('a crash before the withheld record commits leaves the dispatch unknown and the lane readback-only', async t => {
    const first = await start(t), tx = first.signedTransfer(1);
    const lease = await first.lease(), confirmation = await first.confirm(tx);
    await first.prepareBroadcast(lease.leaseId, tx.hash);
    cutAppend(first, 'dispatch-withheld');
    first.stopped = true;
    await assert.rejects(first.broadcast(confirmation));
    first.stopped = false;
    const w = await restart(first);
    assert.deepEqual(states(await w.records(tx)).slice(-1), ['dispatch-started']);
    await assert.rejects(reopen(w, tx), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, []);
  });
  await t.test('a reopened broadcast whose answer is lost is never reopened again', async t => {
    const { w, tx } = await seeded(t);
    w.faults.broadcast = true;
    await assert.rejects(reopen(w, tx));
    assert.equal(states(await w.records(tx)).at(-1), 'dispatch-unknown');
    w.faults.broadcast = false;
    await assert.rejects(reopen(w, tx), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, []);
  });
  await t.test('a death after the acknowledgement but before the lane rows are updated stays readback-only', async t => {
    const { w, tx } = await seeded(t);
    await plant(w, tx, 'p2', 'signed', { bytes: (await signedRecord(w, tx)).bytes });
    await plant(w, tx, 'p2', 'dispatch-started');
    await plant(w, tx, 'p2', 'dispatch-acknowledged');
    assert.equal((await w.journal().get(laneKey(w))).stage, 'broadcast-started');
    await assert.rejects(reopen(w, tx), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, []);
  });
  await t.test('the reopen is an effect pass: a re-hold refuses it before any effect', async t => {
    const { w, tx } = await seeded(t);
    setPurchaseAdmission('held');
    await assert.rejects(reopen(w, tx), code('profile_not_admitted'));
    setPurchaseAdmission('testnet-tp1');
    assert.deepEqual(w.node.broadcasts, []);
  });
  await t.test('a stop at the reopen withholds it again and a later explicit request still sends once', async t => {
    const { w, tx } = await seeded(t);
    w.stopped = true;
    await assert.rejects(reopen(w, tx), code('writes_stopped'));
    w.stopped = false;
    assert.deepEqual(w.node.broadcasts, []);
    assert.equal((await reopen(w, tx)).result, 200);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
  });
  await t.test('a lane whose broadcast was withheld before its rows were written is reopened without writing them early', async t => {
    const { w, tx } = await seeded(t, { rows: false });
    assert.equal((await reopen(w, tx)).result, 200);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    assert.equal((await w.journal().get(laneKey(w))).stage, 'broadcast-accepted');
  });
  await t.test('a confirmed transaction that no broadcast ever reached is sent once by a reopen after a restart', async t => {
    const first = await start(t), tx = first.signedTransfer(1);
    const lease = await first.lease();
    await first.confirm(tx);
    await first.release(lease.leaseId);
    const w = await restart(first);
    assert.deepEqual(w.node.broadcasts, []);
    assert.equal((await reopen(w, tx)).result, 200);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    assert.equal(w.node.confirms, 1, 'the retained confirmation is restored');
    await assert.rejects(reopen(w, tx), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
  });
});

test('a reopen of a job\'s first CREATE asks the node to confirm the retained bytes once more even after an acknowledged confirmation and broadcasts only that new answer, gas included, and a fee above the ceiling in it sends nothing; a reopen of a job resume restores the retained answer and asks nothing', async t => {
  const create = { operationClass: 'job-create', currentAuthorization: () => true };
  await t.test('the new answer is retained as its own confirmation and is the one broadcast', async t => {
    const { w, tx } = await seeded(t), [earlier] = (await w.records(tx)).filter(record => record.state === 'confirm-acknowledged');
    const answer = await reopen(w, tx, create);
    assert.equal(answer.result, 200);
    assert.equal(w.node.confirms, 2, 'the node was asked to confirm the retained bytes once more');
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    const fresh = (await w.records(tx)).findLast(record => record.state === 'confirm-acknowledged');
    assert.notEqual(fresh.passId, earlier.passId);
    assert.equal(canonicalize(w.node.applied.get(tx.hash)), canonicalize(fresh.confirmation.response.data.transaction));
    assert.deepEqual(fresh.gasOperation, GAS);
  });
  await t.test('a fresh answer whose fee is above the ceiling is withheld and nothing is broadcast', async t => {
    const over = await seeded(t);
    over.w.feeCeilingOs = String(BigInt(SIGNED_FEES_OS) - 1n);
    const low = await restart(over.w);
    await assert.rejects(reopen(low, over.tx, create), code('write-fee-cap'));
    assert.deepEqual(low.node.broadcasts, []);
    assert.equal(low.node.confirms, 1, 'nothing was confirmed above the ceiling');
  });
  await t.test('a job resume restores the retained answer and the node is asked nothing', async t => {
    const { w, tx } = await seeded(t);
    assert.equal((await reopen(w, tx, { operationClass: 'job-resume', currentAuthorization: () => true })).result, 200);
    assert.equal(w.node.confirms, 1);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
  });
});

test('a reopen restores the retained confirmation byte for byte, gas included, and the fee check reads it; without it, or after an unknown confirmation, a new confirmation pass is required and an unknown is never treated as confirmed; a retry path, a timer, a startup sweep and a caller-supplied flag cannot create a reopen operation; missing, conflicting or incomplete history refuses with its cause and transmits nothing; the registration seam exists only on the trusted composition; a capability for another operation id, lane or hash authorizes nothing and every capability is consumed by its first pass; the reopen takes only the capability and sends the retained bytes; the private current-authorization check reaches the final check; an ordinary pass without its check is withheld', async t => {
  await t.test('the retained confirmation is restored byte for byte, gas included, and the fee ceiling is checked against it', async t => {
    const { w, tx } = await seeded(t), restored = (await w.records(tx)).find(record => record.state === 'confirm-acknowledged');
    const answer = await reopen(w, tx);
    assert.equal(answer.result, 200);
    assert.equal(w.node.confirms, 1, 'no new confirmation was asked for');
    assert.equal(canonicalize(w.node.applied.get(tx.hash)), canonicalize(restored.confirmation.response.data.transaction));
    assert.deepEqual(restored.gasOperation, GAS);
    const over = await seeded(t);
    over.w.feeCeilingOs = String(BigInt(SIGNED_FEES_OS) - 1n);
    const low = await restart(over.w);
    await assert.rejects(reopen(low, over.tx), code('write-fee-cap'));
    assert.deepEqual(low.node.broadcasts, []);
    assert.equal(states(await low.records(over.tx)).at(-1), 'dispatch-withheld');
  });
  await t.test('after an unknown confirmation a new confirmation pass runs before the broadcast', async t => {
    const { w, tx } = await seeded(t);
    await plant(w, tx, 'p2', 'signed', { bytes: (await signedRecord(w, tx)).bytes });
    await plant(w, tx, 'p2', 'confirm-started');
    await plant(w, tx, 'p2', 'confirm-unknown', { cause: { code: 'TEST-answer-lost' } });
    await reopen(w, tx);
    assert.equal(w.node.confirms, 2, 'the unknown confirmation did not count as confirmed');
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
  });
  await t.test('without a retained confirmation a new confirmation pass is required', async t => {
    const { w, tx } = await seeded(t, { confirmed: false });
    await reopen(w, tx);
    assert.equal(w.node.confirms, 1);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
  });
  for (const [name, [expected, build]] of Object.entries({
    'an intent row without its lane row': ['outcome_unknown', async t => {
      const made = await seeded(t, { rows: false });
      await made.w.plant(intentKey(made.tx), { stage: 'broadcast-started', hash: made.tx.hash, nonce: 1, signedTransaction: made.tx });
      return made;
    }],
    'a lane row naming another transaction': ['outcome_unknown', async t => {
      const made = await seeded(t);
      await made.w.plant(laneKey(made.w), { stage: 'broadcast-started', hash: 'f'.repeat(64), nonce: 7, signedTransaction: made.w.signedTransfer(7) });
      return made;
    }],
    'a lane row from a retired pin': ['pin_version_retired', async t => {
      const made = await seeded(t);
      const row = await made.w.journal().get(laneKey(made.w));
      await made.w.plant(laneKey(made.w), { ...row, networkBinding: { pinVersion: 'TEST-retired-pin' } });
      return made;
    }],
    'a withheld record that has no start': ['outcome_unknown', async t => {
      const made = await seeded(t);
      await plant(made.w, made.tx, 'p9', 'dispatch-withheld', { cause: { code: 'writes_stopped' } });
      return made;
    }],
    'a history that never recorded the signed bytes': ['outcome_unknown', async t => {
      const w = await start(t), tx = w.signedTransfer(1);
      await plantRows(w, tx);
      return { w, tx };
    }],
  })) {
    await t.test(`${name} refuses with ${expected} and transmits nothing`, async t => {
      const { w, tx } = await build(t);
      const capability = w.grants.register({ operationId: (await signedRecord(w, tx).catch(() => null))?.operationId ?? 'TEST-operation', lane: laneKey(w), hash: tx.hash });
      const { error } = await settle(w.transport().reopenWithheldBroadcast({ signRpc: w.signRpc, capability }));
      assert.equal(error?.code, expected, error?.message);
      assert.notEqual(error.message, '');
      assert.deepEqual(w.node.broadcasts, []);
    });
  }
  await t.test('a capability for an operation that holds no retained transaction refuses and transmits nothing', async t => {
    const { w, tx } = await seeded(t, { rows: false });
    await assert.rejects(reopen(w, tx, { operationId: 'TEST-other-operation' }), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, []);
  });
  await t.test('a retry path, a request flag and an ordinary job pass cannot reopen a withheld lane', async t => {
    const { w, tx } = await seeded(t);
    const { binding } = await w.transport().binding({ phase: 'bind', address: w.address });
    await assert.rejects(w.transport().binding({ phase: 'signature', address: w.address, binding, reopen: true, explicit: true, hash: tx.hash }), code('outcome_unknown'));
    await assert.rejects(inPass({ operationClass: 'job-resume', operationId: 'TEST-operation', currentAuthorization: () => true }, () => w.lease()), code('outcome_unknown'));
    await assert.rejects(w.lease(), code('outcome_unknown'));
    assert.deepEqual(w.node.broadcasts, []);
  });
  await t.test('a capability for another hash or lane authorizes nothing, and every capability is consumed by its first pass', async t => {
    const { w, tx } = await seeded(t);
    await assert.rejects(reopen(w, tx, { hash: 'e'.repeat(64) }), code('reopen_scope_invalid'));
    await assert.rejects(reopen(w, tx, { lane: 'devnet/native-wallet/other' }), code('outcome_unknown'));
    const capability = w.grants.register({ operationId: (await signedRecord(w, tx)).operationId, lane: laneKey(w), hash: tx.hash });
    w.stopped = true;
    await assert.rejects(w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc }), code('writes_stopped'));
    w.stopped = false;
    await assert.rejects(w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc }), code('reopen_capability_invalid'));
    await assert.rejects(w.transport().reopenWithheldBroadcast({ capability: {}, signRpc: w.signRpc }), code('reopen_capability_invalid'));
    assert.deepEqual(w.node.broadcasts, []);
  });
  await t.test('the reopen sends the retained bytes and accepts no caller transaction', async t => {
    const { w, tx } = await seeded(t), other = w.signedTransfer(2);
    const capability = w.grants.register({ operationId: (await signedRecord(w, tx)).operationId, lane: laneKey(w), hash: tx.hash });
    await w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc, signedTransaction: other, transaction: other, tx: other });
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
  });
  await t.test('a job reopen without its current-authorization check, with a false one or with a refusing one is withheld before the send', async t => {
    const original = Object.assign(new Error('TEST-credit-gone'), { code: 'TEST_credit_gone' });
    for (const [name, scope, cause] of [['missing', { operationClass: 'job-resume' }, 'context_authorization_required'], ['false', { operationClass: 'job-resume', currentAuthorization: () => false }, 'context_authorization_refused'],
      ['refusing', { operationClass: 'job-resume', currentAuthorization: () => { throw original; } }, 'TEST_credit_gone']]) {
      const { w, tx } = await seeded(t);
      await assert.rejects(reopen(w, tx, scope), code(cause), name);
      assert.deepEqual(w.node.broadcasts, [], name);
      assert.equal((await w.records(tx)).findLast(record => record.state === 'dispatch-withheld').cause.code, cause, name);
      assert.equal((await w.journal().get(laneKey(w))).stage, 'broadcast-started', name);
    }
    const { w, tx } = await seeded(t);
    assert.equal((await reopen(w, tx, { operationClass: 'job-resume', currentAuthorization: () => true })).result, 200);
  });
  await t.test('a registered capability lost with the process grants nothing to the next process', async t => {
    const { w, tx } = await seeded(t);
    const capability = w.grants.register({ operationId: (await signedRecord(w, tx)).operationId, lane: laneKey(w), hash: tx.hash });
    const next = await restart(w);
    await assert.rejects(next.transport().reopenWithheldBroadcast({ capability, signRpc: next.signRpc }), code('reopen_capability_invalid'));
    assert.deepEqual(next.node.broadcasts, []);
    assert.equal((await reopen(next, tx)).result, 200, 'a new explicit authorization sends once');
  });
  await t.test('the registration seam exists only on the composition result: no request, wallet method or relay call registers', async t => {
    const w = await finalizedWorld(t);
    await w.build();
    const { withheldReopen, wallet, transport } = w.session;
    assert.deepEqual(Object.keys(withheldReopen).sort(), ['eligibility', 'register', 'reopen']);
    assert.equal(Object.isFrozen(withheldReopen), true);
    const buyer = await nodeWorld(t);
    assert.deepEqual(Object.keys(buyer.session.withheldReopen).sort(), ['eligibility', 'register', 'reopen']);
    assert.equal('registerListingSignedHeld' in buyer.session.withheldReopen, false, 'a buyer from createNodeWalletSession has no typed grant');
    const seller = await nodeWorld(t, { createSession: api.createNodeSellerComposition, sessionOptions: { approveConfirmedWrite: null, publications: sellerPublications() } });
    assert.deepEqual(Object.keys(seller.session.withheldReopen).sort(), ['eligibility', 'register', 'registerListingSignedHeld', 'reopen']);
    for (const surface of [wallet, transport]) {
      for (const name of ['register', 'registerListingSignedHeld', 'reopen', 'eligibility', 'reopenWithheldBroadcast', 'reopenEligibility', 'withheldReopen']) assert.equal(name in surface, false, name);
    }
    await assert.rejects(transport.binding({ phase: 'reopen', address: wallet.getPublicAccount().address, hash: 'a'.repeat(64) }));
    await assert.rejects(withheldReopen.reopen({ capability: {}, signRpc: async () => '' }), code('reopen_capability_invalid'));
    assert.deepEqual(w.effects(), []);
  });
  await t.test('an ordinary seller pass without its registered check is withheld with no node call, for each job class', async t => {
    for (const operationClass of ['job-create', 'payment-evidence', 'job-resume']) {
      const w = await start(t), tx = w.signedTransfer(1);
      const lease = await w.lease();
      await assert.rejects(inPass({ operationClass, operationId: lease.leaseId }, () => w.confirm(tx)), code('context_authorization_required'), operationClass);
      assert.equal(w.node.confirms, 0, operationClass);
    }
    const w = await start(t), tx = w.signedTransfer(1);
    await w.lease();
    assert.equal((await inPass({ operationClass: 'job-create', currentAuthorization: () => true }, () => w.confirm(tx))).result, 200, 'the authorized control transmits');
  });
});

test('withheldReopen.eligibility reads never-transmitted, earlier-possible and unavailable from the history the reopen reads, writes nothing and is absent from the held transport facade', async t => {
  const scopeOf = async (w, tx) => ({ operationId: (await signedRecord(w, tx)).operationId, lane: laneKey(w), hash: tx.hash });
  // The classification of `scope`, checked to be a frozen answer with no transaction and to leave the journal as it was.
  const readUnchanged = async (w, scope) => {
    const entries = JSON.stringify(await w.journalEntries()), puts = w.puts.length;
    const answer = await w.transport().reopenEligibility(scope);
    assert.equal(Object.isFrozen(answer), true);
    assert.deepEqual(Object.keys(answer).filter(key => !['status', 'message', 'cause'].includes(key)), [], 'no transaction is returned');
    assert.deepEqual([JSON.stringify(await w.journalEntries()), w.puts.length], [entries, puts], 'the read writes nothing');
    return answer;
  };
  const withheld = await seeded(t);
  const scope = await scopeOf(withheld.w, withheld.tx);
  assert.equal((await readUnchanged(withheld.w, scope)).status, 'never-transmitted');
  assert.equal((await reopen(withheld.w, withheld.tx)).result, 200, 'the reopen reads the same history and sends');
  assert.equal((await readUnchanged(withheld.w, scope)).status, 'earlier-possible', 'once dispatched, the same scope reads earlier-possible');

  const unpaired = await seeded(t, { withheld: false });
  assert.equal((await readUnchanged(unpaired.w, await scopeOf(unpaired.w, unpaired.tx))).status, 'earlier-possible', 'an unpaired dispatch-started');
  await assert.rejects(reopen(unpaired.w, unpaired.tx), code('outcome_unknown'));

  const unreadable = await seeded(t), readError = new Error('TEST-history-read');
  const unreadableScope = await scopeOf(unreadable.w, unreadable.tx);
  let failReads = false;
  const journal = unreadable.w.faultyJournal(() => false);
  await unreadable.w.restart({}, { ...unreadable.w.extra, journal: { ...journal, entries: () => (failReads ? Promise.reject(readError) : journal.entries()) } });
  failReads = true;
  const answer = await unreadable.w.transport().reopenEligibility(unreadableScope);
  failReads = false;
  assert.equal(answer.status, 'unavailable');
  assert.equal(answer.cause?.code, 'eb_history_unavailable', 'the history refusal is the cause');
  assert.equal(answer.cause.cause, readError, 'and keeps the journal read error');
  assert.deepEqual(unreadable.w.node.broadcasts, []);

  const finalized = await finalizedWorld(t);
  await finalized.build();
  const { withheldReopen, transport } = finalized.session;
  assert.equal((await withheldReopen.eligibility({ operationId: 'TEST-no-operation', lane: 'TEST-no-lane', hash: 'a'.repeat(64) })).status, 'unavailable',
    'the composition answers through the raw transport');
  assert.equal('reopenEligibility' in transport, false, 'the held facade drops the read');
  assert.deepEqual(finalized.effects(), []);
});

// The history of a first send of a CREATE held after its signature, in the order the boundary writes it: the first pass's signed
// and signed-held records, then the send's confirmation pass p2 and dispatch pass p3, each opened by a copy of the signed record.
const HELD_OPERATION = { operationId: 'TEST-listing-create', lane: 'TEST-lane', kind: 'create', paidWrite: true, debitOs: '0', pinVersion: 'TEST-pin', artifactHash: 'a'.repeat(64) };
const heldRecord = (passId, state, extra = {}) => ({ ...HELD_OPERATION, passId, state, ...extra });
const heldSigned = (passId, extra = {}) => heldRecord(passId, 'signed', { bytes: 'VEVTVC1ieXRlcw==', ...extra });
const HELD_SEND = [heldSigned('p1'), heldRecord('p1', 'signed-held', { cause: { code: 'seller_stopped' } }), heldSigned('p2'), heldRecord('p2', 'confirm-started'),
  heldRecord('p2', 'confirm-acknowledged', { confirmation: { result: 200 } }), heldSigned('p3'), heldRecord('p3', 'dispatch-started')];

test('the first send of a signed-held CREATE accepts only the held pass followed by the exact ordered prefix of its own confirmation and dispatch records, each copied signed record identical to the first', () => {
  for (let count = 0; count <= 5; count += 1) assert.equal(isSignedHeldSendHistory(HELD_SEND.slice(0, 2 + count), count), true, `the prefix of ${count}`);
  const refused = {
    'a missing suffix record': [HELD_SEND.slice(0, 4), 3],
    'a later suffix record': [HELD_SEND.slice(0, 5), 2],
    'no signed-held record': [[HELD_SEND[0]], 0],
    'the first copied signed record omitted': [[...HELD_SEND.slice(0, 2), ...HELD_SEND.slice(3, 5), heldSigned('p3')], 4],
    'the second copied signed record omitted': [[...HELD_SEND.slice(0, 5), heldRecord('p3', 'dispatch-started'), heldRecord('p3', 'dispatch-started')], 5],
    'the first copied signed record with other bytes': [[...HELD_SEND.slice(0, 2), heldSigned('p2', { bytes: 'T1RIRVI=' }), ...HELD_SEND.slice(3)], 5],
    'the second copied signed record with other bytes': [[...HELD_SEND.slice(0, 5), heldSigned('p3', { bytes: 'T1RIRVI=' }), HELD_SEND[6]], 5],
    'a copied signed record of another operation': [[...HELD_SEND.slice(0, 2), heldSigned('p2', { operationId: 'TEST-other' }), HELD_SEND[3]], 2],
    'a copied signed record under another pin': [[...HELD_SEND.slice(0, 2), heldSigned('p2', { pinVersion: 'TEST-other-pin' }), HELD_SEND[3]], 2],
    'reordered suffix records': [[...HELD_SEND.slice(0, 2), HELD_SEND[3], HELD_SEND[2]], 2],
    'an earlier pass\'s confirmation': [[...HELD_SEND.slice(0, 2), heldRecord('p1', 'confirm-acknowledged')], 1],
    'a confirmation under the dispatch pass': [[...HELD_SEND.slice(0, 3), heldRecord('p3', 'confirm-started')], 2],
    'a foreign record': [[...HELD_SEND.slice(0, 3), heldRecord('p2', 'confirm-started', { operationId: 'TEST-other' })], 2],
    'a dispatch in the confirmation pass': [[...HELD_SEND.slice(0, 5), heldSigned('p3'), heldRecord('p2', 'dispatch-started')], 5],
    'a confirmation pass withheld before the send': [[...HELD_SEND.slice(0, 2), heldSigned('p2'), heldRecord('p2', 'confirm-started'), heldRecord('p2', 'confirm-withheld')], 0],
    'a withheld confirmation pass, then the send numbered after it': [[...HELD_SEND.slice(0, 2), heldSigned('p2'), heldRecord('p2', 'confirm-started'), heldRecord('p2', 'confirm-withheld'),
      heldSigned('p3'), heldRecord('p3', 'confirm-started')], 4],
    'a dispatch pass withheld before the send': [[...HELD_SEND.slice(0, 2), heldSigned('p2'), heldRecord('p2', 'dispatch-started'), heldRecord('p2', 'dispatch-withheld')], 0],
  };
  for (const [label, [records, count]] of Object.entries(refused)) assert.equal(isSignedHeldSendHistory(records, count), false, label);
});

// A seller composition over the scripted TP-1 node with one own Listing CREATE that the client signed in pass p1 and then held:
// its `signed` and `signed-held` records, and nothing else. `afterAppend(record)` runs after each durable history append.
// `pinVersion` writes the first pass's records under that pin version instead of the session's; `retained: false` plants no `signed-held` record.
async function heldListingCreate(t, { transaction = listingCreate, pinVersion, retained = true } = {}) {
  const hooks = { afterAppend: null };
  const journalWrap = journal => new Proxy(journal, { get(target, name) {
    const member = Reflect.get(target, name);
    if (typeof member !== 'function') return member;
    if (name !== 'appendUnderLock') return member.bind(target);
    return async (...args) => {
      if (pinVersion !== undefined) args[2] = { ...args[2], pinVersion };
      const answer = await member.apply(target, args);
      await hooks.afterAppend?.(args[2], target);
      return answer;
    };
  } });
  const w = await nodeWorld(t, { createSession: api.createNodeSellerComposition, journalWrap, sessionOptions: { approveConfirmedWrite: null, publications: sellerPublications() } });
  const wallet = await signingWallet(w), tx = transaction(w, wallet), { pins } = w.session.transport;
  const lane = `devnet/native-wallet/${JSON.stringify([pins.network, pins.chainIdentity, wallet.address])}`;
  const operation = { operationId: 'TEST-listing-create', lane, kind: 'create', paidWrite: true, debitOs: '0', pinVersion: pins.pinVersion };
  await w.session.effectBoundary.signPass(operation, () => Buffer.from(JSON.stringify(tx)));
  const history = createEffectHistory({ journal: w.journal() });
  const [signed] = await history.readOperation(operation);
  // Only a signed record carries the bytes.
  const artifact = { ...signed };
  delete artifact.bytes;
  const plant = (passId, state, extra = {}, journal = w.journal()) => createEffectHistory({ journal }).append({ ...artifact, passId, state, ...extra });
  if (retained) await plant('p1', 'signed-held', { cause: { code: 'seller_stopped' } });
  const scope = { operationId: operation.operationId, lane, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => true };
  const signRpc = async digest => wallet.signBytes(Buffer.from(digest)).toString('hex');
  const states = async () => (await history.readOperation(operation)).map(record => `${record.passId} ${record.state}`);
  // As the seller's paid pass does, the reopen runs inside an effect pass of the composition.
  const reopen = capability => inEffectPass(w, () => w.session.withheldReopen.reopen({ capability, signRpc }));
  return { w, tx, scope, plant, states, hooks, reopen, sent: () => ({ confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length }) };
}

test('a Listing CREATE held after its signature, with nothing else in its history, is sent once through the typed one-use grant: one fresh node confirmation and one broadcast of the identical retained bytes, each guard seeing the held pass followed by its own ordered records', async t => {
  const held = await heldListingCreate(t), seen = [];
  held.w.node.intercept = async row => { if (row.body?.method === 'execute') seen.push([row.body.params[0].extra, await held.states()]); };
  const answer = await held.reopen(held.w.session.withheldReopen.registerListingSignedHeld(held.scope));
  assert.equal(answer.result, 200, JSON.stringify(answer));
  const snapshot = ['p1 signed', 'p1 signed-held'];
  assert.deepEqual(seen, [['confirmTx', [...snapshot, 'p2 signed', 'p2 confirm-started']],
    ['broadcastTx', [...snapshot, 'p2 signed', 'p2 confirm-started', 'p2 confirm-acknowledged', 'p3 signed', 'p3 dispatch-started']]]);
  assert.deepEqual(held.sent(), { confirms: 1, broadcasts: 1 });
  assert.deepEqual(held.w.node.confirms[0], held.tx, 'the node confirmed the retained bytes');
  assert.deepEqual(held.w.node.broadcasts[0], held.tx, 'the broadcast carried the retained bytes');
  const records = await createEffectHistory({ journal: held.w.journal() }).readOperation(held.scope);
  for (const copy of records.filter(record => record.state === 'signed')) assert.equal(copy.bytes, records[0].bytes, `${copy.passId}: the identical retained bytes`);
  await assert.rejects(held.reopen(held.w.session.withheldReopen.registerListingSignedHeld(held.scope)), code('outcome_unknown'));
  assert.deepEqual(held.sent(), { confirms: 1, broadcasts: 1 }, 'a later grant takes a new proof and refuses the sent bytes');
});

test('a record that appears after the held pass and is not the send\'s own next record refuses before the next node effect: before the confirmation, before the broadcast and at the final transmit check', async t => {
  // Inside a stage the refusal is that pass's withheld record: nothing was sent. Before the broadcast no stage is open yet.
  for (const [after, expected, last] of [['confirm-started', { confirms: 0, broadcasts: 0 }, 'p2 confirm-withheld'], ['confirm-acknowledged', { confirms: 1, broadcasts: 0 }, 'p9 confirm-started'],
    ['dispatch-started', { confirms: 1, broadcasts: 0 }, 'p3 dispatch-withheld']]) {
    const held = await heldListingCreate(t);
    let planted = false;
    held.hooks.afterAppend = async (record, journal) => {
      if (planted || record.state !== after) return;
      planted = true;
      await held.plant('p9', 'confirm-started', {}, journal);
    };
    await assert.rejects(held.reopen(held.w.session.withheldReopen.registerListingSignedHeld(held.scope)), code('outcome_unknown'), after);
    assert.equal(planted, true, after);
    assert.deepEqual(held.sent(), expected, after);
    assert.equal((await held.states()).at(-1), last, after);
  }
});

test('a signed-held CREATE whose history is not exactly the held pass, a transaction that is not a Listing CREATE, the ordinary grant and a forged, reused or lost grant reach no node effect', async t => {
  const copySigned = async held => {
    const [signed] = await createEffectHistory({ journal: held.w.journal() }).readOperation(held.scope);
    await createEffectHistory({ journal: held.w.journal() }).append({ ...signed, passId: 'p2' });
  };
  const histories = {
    'an earlier pass\'s confirmation start': async held => { await copySigned(held); await held.plant('p2', 'confirm-started'); },
    'an earlier acknowledged confirmation': async held => {
      await copySigned(held);
      await held.plant('p2', 'confirm-started');
      await held.plant('p2', 'confirm-acknowledged', { confirmation: { result: 200 } });
    },
    'an unpaired dispatch start': async held => { await copySigned(held); await held.plant('p2', 'dispatch-started'); },
    'a paired withheld dispatch': async held => {
      await copySigned(held);
      await held.plant('p2', 'dispatch-started');
      await held.plant('p2', 'dispatch-withheld', { cause: { code: 'writes_stopped' } });
    },
    'an intent row naming the hash': async held => { await held.w.journal().put(`devnet/native-transfer/${held.tx.hash}`, { stage: 'broadcast-started', hash: held.tx.hash, nonce: 1, signedTransaction: held.tx }); },
  };
  for (const [label, change] of Object.entries(histories)) {
    const held = await heldListingCreate(t);
    await change(held);
    await assert.rejects(held.reopen(held.w.session.withheldReopen.registerListingSignedHeld(held.scope)), code('outcome_unknown'), label);
    assert.deepEqual(held.sent(), { confirms: 0, broadcasts: 0 }, label);
  }
  const native = await heldListingCreate(t, { transaction: (w, wallet) => signedTransaction(wallet, w.request.params[0]) });
  await assert.rejects(native.reopen(native.w.session.withheldReopen.registerListingSignedHeld(native.scope)), code('reopen_scope_invalid'), 'a native transfer is not a Listing CREATE');
  assert.deepEqual(native.sent(), { confirms: 0, broadcasts: 0 });

  const held = await heldListingCreate(t);
  const { withheldReopen } = held.w.session;
  await assert.rejects(held.reopen(withheldReopen.register(held.scope)), code('outcome_unknown'), 'the ordinary grant reopens no signed-held operation, a Listing included');
  await assert.rejects(held.reopen(Object.freeze({})), code('reopen_capability_invalid'), 'a forged grant');
  assert.throws(() => withheldReopen.registerListingSignedHeld({ ...held.scope, hash: 'not a hash' }), code('reopen_scope_invalid'));
  const lost = withheldReopen.registerListingSignedHeld(held.scope);
  Object.assign(held.w, await held.w.restart());
  await assert.rejects(held.reopen(lost), code('reopen_capability_invalid'), 'a grant lost with its process');
  assert.deepEqual(held.sent(), { confirms: 0, broadcasts: 0 });
  const capability = held.w.session.withheldReopen.registerListingSignedHeld(held.scope);
  assert.equal((await held.reopen(capability)).result, 200, 'the new grant sends once');
  await assert.rejects(held.reopen(capability), code('reopen_capability_invalid'), 'a reused grant');
  assert.deepEqual(held.sent(), { confirms: 1, broadcasts: 1 });
});

test('the typed grant refuses a held pass under a retired pin, a lane row that names the hash or holds another unfinished transfer, and a signature whose retention failed, each with no node effect', async t => {
  const refusals = [
    ['a held pass written under another pin version', 'pin_version_retired', { pinVersion: 'TEST-retired-pin' }, async () => {}],
    ['a lane row naming the held hash', 'outcome_unknown', {}, async held => { await held.w.journal().put(held.scope.lane, { stage: 'observed', hash: held.tx.hash }); }],
    ['a lane row of another transfer at an unfinished stage', 'outcome_unknown', {}, async held => { await held.w.journal().put(held.scope.lane, { stage: 'broadcast-started', hash: 'b'.repeat(64) }); }],
    ['a signed pass whose signed-held retention never happened', 'outcome_unknown', { retained: false }, async () => {}],
  ];
  for (const [label, refusal, options, change] of refusals) {
    const held = await heldListingCreate(t, options);
    await change(held);
    await assert.rejects(held.reopen(held.w.session.withheldReopen.registerListingSignedHeld(held.scope)), code(refusal), label);
    assert.deepEqual(held.sent(), { confirms: 0, broadcasts: 0 }, label);
  }
});

// A signed-held record is a pass refused before its send whose bytes the wallet keeps; the history is not never-transmitted.
async function heldHistory(t, { confirmed, listing }) {
  const w = await start(t);
  const tx = w.signedTransfer(1);
  if (listing) {
    tx.content.data = ['create', { metadata: { artifactKind: 'Listing' } }];
    tx.hash = createHash('sha256').update(JSON.stringify(tx.content)).digest('hex');
    tx.signature = { type: 'ed25519', data: await w.signRpc(tx.hash) };
  }
  if (confirmed) {
    const lease = await w.lease();
    await w.confirm(tx);
    await w.release(lease.leaseId);
  } else {
    await w.boundary.signPass({ operationId: 'TEST-operation', lane: laneKey(w), kind: 'native', paidWrite: true, debitOs: SIGNED_FEES_OS, pinVersion: w.bound.binding.profile.pinVersion },
      async () => Buffer.from(JSON.stringify(tx)));
  }
  await plant(w, tx, (await signedRecord(w, tx)).passId, 'signed-held', { cause: { code: 'writes_stopped' } });
  return { w: await restart(w), tx };
}

test('a signed-held history reopens nothing, for a transfer, held right after signing and after an acknowledged confirmation, and for a Listing CREATE held right after signing, and for every pass class a reopen takes: the reopen refuses outcome_unknown, the eligibility read says earlier-possible, the node is asked and sent nothing, and the history stays as it was', async t => {
  // The node confirms a Listing CREATE only through the seller's admission, which the seller tests run; here one is signed and held.
  for (const [listing, confirmed] of [[false, false], [false, true], [true, false]]) {
    await t.test(`${listing ? 'a Listing CREATE' : 'a transfer'} held ${confirmed ? 'after an acknowledged confirmation' : 'right after it was signed'}`, async t => {
      const { w, tx } = await heldHistory(t, { confirmed, listing });
      const kept = states(await w.records(tx)), confirms = w.node.confirms;
      assert.deepEqual(kept.slice(-1), ['signed-held']);
      const scope = { operationId: (await signedRecord(w, tx)).operationId, lane: laneKey(w), hash: tx.hash };
      assert.equal((await w.transport().reopenEligibility(scope)).status, 'earlier-possible');
      for (const operationClass of [undefined, 'job-create', 'payment-evidence', 'job-resume']) {
        const { error } = await settle(reopen(w, tx, operationClass ? { operationClass, currentAuthorization: () => true } : {}));
        assert.equal(error?.code, 'outcome_unknown', `${operationClass}: ${error?.message}`);
      }
      assert.deepEqual([w.node.confirms, w.node.broadcasts, states(await w.records(tx))], [confirms, [], kept]);
    });
  }
});

test('the real wallet session refuses to reopen a withheld native payment until a purchase store is bound, also after a restart', async t => {
  const { bindPaymentLane, requirePaymentStoreForReopen } = await import('../src/wallet/payment-proof-lane.mjs');
  const { openDatabase, createOperationStore } = await import('./helpers/composed-purchase-store.mjs');
  const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
  const { savePaymentApproval } = await import('./helpers/payment-approval.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  let fenceCalls = 0;
  const w = await nodeWorld(t, { ownerWrap: owner => ({
    ...owner,
    acquireConnectionFence: (...args) => { fenceCalls++; return owner.acquireConnectionFence(...args); },
  }) });
  const { address, signed, hash, lane, operationId, signRpc } = await retainedWalletPayment(t, w);
  for (let i = 0; i < 2; i++) {
    await w.restart();
    requirePaymentStoreForReopen(w.session.transport);
    const callsBefore = w.node.calls.length, fencesBefore = fenceCalls;
    const capability = w.session.withheldReopen.register({ operationId, lane, hash });
    await assert.rejects(() => w.session.withheldReopen.reopen({ capability, signRpc }), { code: 'outcome_unknown', message: /not known yet.*purchase store/i });
    assert.equal(signRpc.mock.callCount(), 0);
    assert.deepEqual([w.node.confirms, w.node.broadcasts], [[], []]);
    assert.equal(fenceCalls, fencesBefore, 'unbound reopen must not enter the connection fence');
    assert.equal(w.node.calls.length, callsBefore, 'unbound reopen must not bind against the node');
  }
  const dir = mkdtempSync(join(tmpdir(), 'unbound-reopen-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, 'store.sqlite'));
  t.after(() => db.close());
  const nowMs = Date.now();
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now: () => nowMs });
  const coordinates = createCoordinateStore({ db, now: () => nowMs });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('local', 'local', 'local', new Date(nowMs).toISOString());
  const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'unbound-1', status: 'approved',
    terms: { network: 'testnet', buyer: { wallet: address }, seller: { payee: signed.content.to }, price: { amountOs: String(signed.content.amount) } },
    termsHash: createHash('sha256').update('terms').digest('hex'), expiresAt: new Date(nowMs + 3600_000).toISOString() });
  savePaymentApproval(db, operation, nowMs);
  coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from: address, nonceFence: signed.content.nonce - 1,
    expectedNonce: signed.content.nonce, target: signed.content.to, amountOs: String(signed.content.amount), payload: { content: signed.content } });
  ops.transition(operation.id, 'approved', 'payment_handoff');
  bindPaymentLane({}, w.session.transport, db);
  const boundFencesBefore = fenceCalls;
  const capability = w.session.withheldReopen.register({ operationId, lane, hash });
  const answer = await w.session.withheldReopen.reopen({ capability, signRpc });
  assert.equal(answer.result, 200);
  assert.deepEqual(w.node.broadcasts.map(b => b.hash), [hash]);
  assert.equal(fenceCalls > boundFencesBefore, true, 'bound reopen enters the connection fence');
  await assert.rejects(w.session.withheldReopen.reopen({
    capability: w.session.withheldReopen.register({ operationId, lane, hash }), signRpc,
  }), { code: 'outcome_unknown' });
  assert.deepEqual(w.node.broadcasts.map(b => b.hash), [hash]);
});

test('with two-sided checks off the real unbound wallet reopens once across restarts', async t => {
  const w = await nodeWorld(t);
  const { hash, lane, operationId, signRpc } = await retainedWalletPayment(t, w);
  const reopen = () => w.session.withheldReopen.reopen({
    capability: w.session.withheldReopen.register({ operationId, lane, hash }), signRpc,
  });
  await w.restart();
  assert.equal((await reopen()).result, 200);
  const signatures = signRpc.mock.callCount();
  assert.ok(signatures > 0);
  await assert.rejects(reopen, { code: 'outcome_unknown' });
  await w.restart();
  await assert.rejects(reopen, { code: 'outcome_unknown' });
  assert.equal(signRpc.mock.callCount(), signatures);
  assert.deepEqual(w.node.broadcasts.map(b => b.hash), [hash]);
});

async function retainedWalletPayment(t, w) {
  const { nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
  const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
  const wallet = await signingWallet(w);
  const address = w.session.wallet.getPublicAccount().address;
  const tx = structuredClone(w.request.params[0]);
  tx.content.from_ed25519_address = address;
  tx.content.transaction_fee = { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null };
  const hash = createHash('sha256').update(JSON.stringify(tx.content)).digest('hex');
  const signed = { content: tx.content, signature: { type: 'ed25519', data: wallet.signBytes(Buffer.from(hash)).toString('hex') }, hash, status: '', blockNumber: null };
  const lane = nativeWalletLaneKey({ network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }, address);
  const pinVersion = w.admission.binding.profile.pinVersion;
  const operationId = 'TEST-unbound-reopen';
  const artifact = { operationId, lane, kind: 'native', paidWrite: true, debitOs: SIGNED_FEES_OS, pinVersion, artifactHash: createHash('sha256').update(JSON.stringify(signed)).digest('hex') };
  const history = createEffectHistory({ journal: w.journal() });
  await history.append({ ...artifact, passId: 'p1', state: 'signed', bytes: Buffer.from(JSON.stringify(signed)).toString('base64') });
  await history.append({ ...artifact, passId: 'p1', state: 'dispatch-started' });
  await history.append({ ...artifact, passId: 'p1', state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const row = { stage: 'failed', hash, nonce: signed.content.nonce, signedTransaction: signed, pinVersion, failure: { withheld: true } };
  await w.journal().put(lane, row);
  await w.journal().put(`devnet/native-transfer/${hash}`, row);
  const signRpc = t.mock.fn(async message => wallet.signBytes(Buffer.from(message)).toString('hex'));
  return { address, signed, hash, lane, operationId, signRpc };
}
