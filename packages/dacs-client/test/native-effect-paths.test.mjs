// The native transport's pinned chain identity and pin version, and its
// effect boundary: the signature lease holds the boundary's connection fence,
// confirmation is retained as its own stage in the dispatch history, and the
// broadcast and CREATE recovery run as boundary passes whose last check sits
// right before the request.
// A lower-case chain identity written with or without 0x is the same pin: it is
// canonicalised once to its bare form, and every lane key and stored binding
// uses that form. Upper-case or padded identities are refused with the
// binder's own cause. A retained transfer stamped by another pin version stays
// readback-only: it is never reconfirmed, resent or re-keyed.
// The real transport and durable journal run in this process against a
// scripted TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TP1_APPROVED_IDENTITY_RECORD, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from '@kynesyslabs/dacs/wire';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { boundaryWorld, createEffectBoundary, cutAppend, flush, refusedAfterContext, setPurchaseAdmission, settleUntil, signedBytes } from './helpers/effect-boundary-fixture.mjs';

// Loaded after the admission hook, so everything under test sees the admission double.
const { NetworkBindingError } = await import('../src/dacs/network-binding.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { sendThenDrop } = await import('./helpers/windowed-commitment.mjs');
const { boundedCreateWorld } = await import('./helpers/native-create-boundary.mjs');
const { JOB_IDS } = await import('./helpers/native-create-world.mjs');
const { CURRENT_PIN, IDENTITY, LANE_PREFIX, PINS, RETIRED_PIN, nativeWorld: world } = await import('./helpers/native-effect-world.mjs');
const { inPass } = await import('./helpers/pass-context-fixture.mjs');

const LEASE_MS = 1000;
const OTHER_PURCHASE = '0x' + '9'.repeat(64);
const states = records => records.map(record => record.state);

test('a 0x-prefixed lower-case chain identity binds and keys its lane the same as the bare form', async t => {
  const w = world(t), prefixed = '0x' + IDENTITY;
  assert.equal(nativeWalletLaneKey({ ...PINS, chainIdentity: prefixed }, w.address), nativeWalletLaneKey(PINS, w.address));
  w.open({ chainIdentity: prefixed });
  const { binding } = await w.transport().binding({ phase: 'bind', address: w.address });
  assert.equal(binding.chainIdentity, IDENTITY);
  const { tx, answer } = await w.send(1);
  assert.equal(answer.result, 200);
  const lanes = (await w.journalEntries()).filter(([key]) => key.startsWith(LANE_PREFIX));
  assert.deepEqual(lanes.map(([key]) => key), [nativeWalletLaneKey(PINS, w.address)]);
  assert.equal(lanes[0][1].networkBinding.chainIdentity, IDENTITY);
  assert.equal(JSON.stringify(lanes[0][1].signedTransaction), JSON.stringify(tx), 'the stored signed bytes are the signed bytes');
  // A transport pinned with the bare form finds the same lane and refuses to resend it.
  w.open({});
  await assert.rejects(w.lease(), { code: 'outcome_unknown' });
  // Readback under the prefixed pin reports the bare identity and accepts the stored binding.
  w.open({ chainIdentity: prefixed });
  const read = await w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
  assert.equal(read.disposition, 'included');
  assert.equal(read.receipt.chainIdentity, IDENTITY);
});

test('an upper-case or padded chain identity is refused with its cause and never normalised', async t => {
  const w = world(t);
  for (const chainIdentity of [IDENTITY.toUpperCase(), '0X' + IDENTITY, `0x${IDENTITY.toUpperCase().slice(0, 2)}${IDENTITY.slice(2)}`, ` ${IDENTITY}`, `${IDENTITY}\n`, `0x ${IDENTITY}`, IDENTITY.slice(1)]) {
    assert.throws(() => w.open({ chainIdentity }), error => error instanceof NetworkBindingError && error.code === 'unpinned_network' && /canonical lowercase 64-hex/.test(error.message), JSON.stringify(chainIdentity));
  }
  // An upper-case identity observed from the node is refused as well, with its own cause.
  w.node.genesisHash = IDENTITY.toUpperCase();
  w.open({});
  await assert.rejects(w.transport().binding({ phase: 'bind', address: w.address }), error => error instanceof NetworkBindingError && error.code === 'malformed_observation');
  assert.deepEqual((await w.journalEntries()).filter(([key]) => key.startsWith(LANE_PREFIX)), []);
});

test('a lane stamped with a retired pin version is readback-only: no lease, no resend, no re-key', async t => {
  const w = world(t);
  w.open({});
  const { tx } = await w.send(1);
  for (const [key, row] of await w.journalEntries()) {
    if (row.networkBinding) await w.plant(key, { ...row, networkBinding: { ...row.networkBinding, pinVersion: RETIRED_PIN } });
  }
  const retained = JSON.stringify(await w.journalEntries());
  assert.equal(w.node.confirms, 1);
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
  for (const restart of [false, true]) {
    if (restart) await w.restart({ pinVersion: CURRENT_PIN });
    else w.open({ pinVersion: CURRENT_PIN });
    const acquired = w.fence.acquired;
    await assert.rejects(w.lease(), { code: 'pin_version_retired' });
    assert.equal(w.fence.released, w.fence.acquired, 'the connection fence is released after the refusal');
    assert.ok(w.fence.acquired >= acquired);
    assert.equal(JSON.stringify(await w.journalEntries()), retained, 'the retained lane keeps its key and bytes');
  }
  assert.equal(w.node.confirms, 1);
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});

test('confirm refuses a retained transfer stamped with a retired pin version and sends nothing', async t => {
  const w = world(t);
  w.open({});
  const lease = await w.lease(), tx = w.signedTransfer(1);
  await w.plant(`devnet/native-transfer/${tx.hash}`, { stage: 'broadcast-accepted', hash: tx.hash, nonce: 1, signedTransaction: tx, networkBinding: { ...lease.binding, pinVersion: RETIRED_PIN } });
  await assert.rejects(w.confirm(tx), { code: 'pin_version_retired' });
  assert.equal(w.node.confirms, 0);
  assert.deepEqual(w.node.broadcasts, []);
});

test('broadcast refuses a lane stamped with a retired pin version and sends nothing', async t => {
  const w = world(t);
  w.open({});
  const lease = await w.lease(), tx = w.signedTransfer(1), other = w.signedTransfer(2);
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  const laneKey = nativeWalletLaneKey(PINS, w.address);
  await w.plant(laneKey, { stage: 'broadcast-accepted', hash: other.hash, nonce: 2, signedTransaction: other, networkBinding: { ...lease.binding, pinVersion: RETIRED_PIN } });
  const retained = JSON.stringify(await w.journalEntries());
  await assert.rejects(w.broadcast(confirmation), { code: 'pin_version_retired' });
  assert.deepEqual(w.node.broadcasts, []);
  assert.equal(JSON.stringify(await w.journalEntries()), retained, 'the retired lane is neither rewritten nor re-keyed');
});

test('a transport refuses a missing or malformed boundary with a TypeError and sends with a real one', async t => {
  const w = world(t);
  for (const boundary of [undefined, null, 'boundary', {}, { holdFence() {}, signPass() {} }, { holdFence() {}, signPass() {}, dispatchPass: 1 }]) {
    assert.throws(() => w.open({}, { boundary }), TypeError, JSON.stringify(boundary));
  }
  w.open({});
  const { answer } = await w.send(1);
  assert.equal(answer.result, 200);
});

test('a transaction signed with its own attrs is confirmed, broadcast once and kept byte for byte, and attrs the node adds are refused', async t => {
  const own = world(t);
  own.open({});
  const lease = await own.lease(), tx = { ...own.signedTransfer(1), attrs: { note: 'TEST-own-attrs' } };
  const confirmation = await own.confirm(tx);
  await own.prepareBroadcast(lease.leaseId, tx.hash);
  assert.equal((await own.broadcast(confirmation)).result, 200);
  assert.deepEqual(own.node.broadcasts, [tx.hash]);
  const [, lane] = (await own.journalEntries()).find(([key]) => key.startsWith(LANE_PREFIX));
  assert.equal(JSON.stringify(lane.signedTransaction), JSON.stringify(tx), 'the stored signed bytes are the signed bytes');

  // Attributes that were not signed change the confirmed bytes.
  const added = world(t);
  added.open({}, { fetchImpl: async (url, init) => {
    const response = await added.node.fetch(url, init);
    if (JSON.parse(init.body).params[0].extra !== 'confirmTx') return response;
    const reply = await response.json();
    reply.response.data.transaction.attrs = { reference_block: 1, total_fee: '2000000000' };
    return new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } });
  } });
  await added.lease();
  await assert.rejects(added.confirm(added.signedTransfer(1)), { code: 'signed_bytes_changed' });
  assert.deepEqual(added.node.broadcasts, []);
});

test('a write starts after the caller\'s current step, like every other call of the transport', async t => {
  const w = world(t);
  w.open({});
  const tx = w.signedTransfer(1);
  let read = false;
  const body = { method: 'execute', get params() { read = true; return [{ extra: 'confirmTx', data: tx }]; } };
  await w.lease();
  const confirming = w.transport().rpc(body, w.authHeaders());
  assert.equal(read, false);
  assert.equal((await confirming).result, 200);
  assert.equal(read, true);
});

test('a reconnect made behind the fence while the signer is awaited leaves signed-held; a fenced replacement waits', async t => {
  const bound = await bindFixture(), w = world(t, { bound });
  w.open({});
  const lease = await w.lease(), tx = w.signedTransfer(1);
  // The connection is replaced behind the fence after the signed bytes are retained.
  let reconnecting = true;
  cutAppend(w, 'signed', { mutate: () => { if (reconnecting) bound.current.connectionId = 'TEST-reconnected'; } });
  await assert.rejects(w.confirm(tx), { code: 'tp1_local_binding_changed' });
  assert.equal(w.node.confirms, 0);
  const records = await w.records(tx);
  assert.deepEqual(states(records), ['signed', 'signed-held']);
  assert.equal(records[1].cause.code, 'tp1_local_binding_changed');
  await w.release(lease.leaseId);
  assert.equal(w.fence.released, w.fence.acquired);

  reconnecting = false;
  // A replacement requested through the fence waits for the lease; the lease confirms and broadcasts once on its own connection.
  bound.current.connectionId = 'vector-conn-1';
  const next = await w.lease(), other = w.signedTransfer(2);
  let replaced = false;
  const replacement = w.boundary.replaceConnection(() => { replaced = true; bound.current.connectionId = 'TEST-replaced'; });
  await flush();
  assert.equal(replaced, false, 'the replacement waits while the lease holds the fence');
  const confirmation = await w.confirm(other);
  await w.prepareBroadcast(next.leaseId, other.hash);
  assert.equal(replaced, false, 'the replacement still waits before the broadcast');
  const answer = await w.broadcast(confirmation);
  await replacement;
  assert.equal(answer.result, 200);
  assert.equal(replaced, true, 'the replacement ran once the broadcast ended the lease');
  assert.equal(w.node.confirms, 1);
  assert.deepEqual(w.node.broadcasts, [other.hash]);
});

test('the signature lease is one acquisition of the owner connection fence, held through confirm and broadcast and released at the end', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const binding = await w.bind(), before = { acquired: w.fence.acquired, released: w.fence.released };
  const lease = await w.signature(binding), tx = w.signedTransfer(1);
  assert.equal(w.fence.acquired - before.acquired, 1);
  assert.equal(w.fence.released - before.released, 0, 'the fence is held after the signature phase');
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  assert.equal(w.fence.acquired - before.acquired, 1, 'confirm and the broadcast preparation acquire nothing');
  assert.equal(w.fence.released - before.released, 0);
  assert.deepEqual(states(await w.records(tx)), ['signed', 'confirm-started', 'confirm-acknowledged'], 'the confirmation passes ran inside the lease');
  await w.broadcast(confirmation);
  assert.equal(w.fence.acquired - before.acquired, 1);
  assert.equal(w.fence.released - before.released, 1, 'the end of the broadcast releases the fence');
  assert.equal(w.node.confirms, 1);
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});

test('a signature lease waiting more than 10,000 ms for the fence refuses tp1_fence_timeout and its late grant is released', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const binding = await w.bind();
  let release;
  const holder = w.effectFence.withFence('TEST-holder', () => new Promise(resolve => { release = resolve; }));
  await flush();
  let settled = false;
  const waiting = w.signature(binding).finally(() => { settled = true; });
  const refused = assert.rejects(waiting, { code: 'tp1_fence_timeout' });
  await flush();
  w.clock.advance(9999);
  await flush();
  assert.equal(settled, false, 'the wait is still open before 10,000 ms');
  w.clock.advance(1);
  await refused;
  release();
  await holder;
  await flush();
  assert.equal(w.fence.released, w.fence.acquired, 'every acquisition is released, the late one too');
});

test('a stop or a held profile refuses the signature phase before the fence is acquired', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const binding = await w.bind(), acquired = w.fence.acquired;
  w.stopped = true;
  await assert.rejects(w.signature(binding), { code: 'writes_stopped' });
  w.stopped = false;
  setPurchaseAdmission('held');
  await assert.rejects(w.signature(binding), { code: 'profile_not_admitted' });
  assert.equal(w.fence.acquired, acquired, 'nothing was acquired for a refused lease');
});

test('a signature phase that fails after the fence is held releases it', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const binding = await w.bind();
  await assert.rejects(w.signature({ ...binding, chainIdentity: 'd'.repeat(64) }));
  assert.equal(w.fence.released, w.fence.acquired);
  assert.ok((await w.lease()).leaseId, 'the next signature phase gets its lease');
});

test('closing the transport releases the fence of a lease that is still held', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  await w.lease();
  assert.notEqual(w.fence.released, w.fence.acquired);
  await w.transport().close();
  assert.equal(w.fence.released, w.fence.acquired);
});

test('a lease nobody uses frees the owner fence when it expires', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let at = Date.now();
  const w = world(t, { bound: await bindFixture() });
  w.open({}, { now: () => at, leaseMs: LEASE_MS });
  await w.lease();
  assert.notEqual(w.fence.released, w.fence.acquired);
  at += LEASE_MS;
  t.mock.timers.tick(LEASE_MS + 1);
  await settleUntil(() => w.fence.released === w.fence.acquired);
});

test('a lease that expires during a confirmation keeps its fence until the confirmation ends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let at = Date.now(), open;
  const w = world(t, { bound: await bindFixture() });
  w.open({}, { now: () => at, leaseMs: LEASE_MS });
  await w.lease();
  w.node.confirmGate = new Promise(resolve => { open = resolve; });
  const confirming = w.confirm(w.signedTransfer(1));
  await settleUntil(() => w.node.confirms === 1);
  at += LEASE_MS;
  t.mock.timers.tick(LEASE_MS + 1);
  await flush();
  assert.notEqual(w.fence.released, w.fence.acquired, 'a running confirmation keeps the lease');
  open();
  await confirming;
  await settleUntil(() => w.fence.released === w.fence.acquired);
});

test('two purchases on one buyer connection when its fence changes: neither signs under the old generation', async t => {
  const bound = await bindFixture(), w = world(t, { bound });
  w.open({});
  const firstBinding = await w.bind(), secondBinding = await w.bind(OTHER_PURCHASE);
  const first = await w.signature(firstBinding), tx = w.signedTransfer(1);
  // A fenced replacement is queued before the second purchase asks for its lease.
  const replacement = w.boundary.replaceConnection(() => { bound.current.connectionId = 'TEST-replaced'; });
  const secondRefused = assert.rejects(w.signature(secondBinding, OTHER_PURCHASE), { code: 'tp1_local_binding_changed' });
  await flush();
  assert.ok(await w.confirm(tx), 'the first purchase still confirms on the generation it holds');
  await w.release(first.leaseId);
  await replacement;
  await secondRefused;
  await assert.rejects(w.transport().binding({ phase: 'broadcast', address: OTHER_PURCHASE, leaseId: 'none', hash: tx.hash }), { code: 'network_binding_required' });
  assert.equal(w.node.confirms, 1);
  assert.equal(w.fence.released, w.fence.acquired);
});

test('a confirmation is retained as the signed bytes, a started record and an acknowledged record with the node answer and gas', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  w.node.gas = { fees: { network: '1000000000', rpc: '1000000000', additional: '0' } };
  const lease = await w.lease(), tx = w.signedTransfer(1);
  const answer = await w.confirm(tx);
  const records = await w.records(tx);
  assert.deepEqual(states(records), ['signed', 'confirm-started', 'confirm-acknowledged']);
  assert.equal(Buffer.from(records[0].bytes, 'base64').toString(), JSON.stringify(tx), 'the exact signed bytes are retained');
  assert.deepEqual(records[2].confirmation, answer);
  assert.deepEqual(records[2].gasOperation, w.node.gas);
  assert.ok(records.every(record => record.operationId === lease.leaseId));
  const keys = (await w.journalEntries()).map(([key]) => key);
  assert.deepEqual(keys.filter(key => key.startsWith(LANE_PREFIX) || key.startsWith('devnet/native-transfer/')), [], 'confirmation writes no lane record and no broadcast intent');
});

test('a repeated confirmation of the same bytes after a lost answer runs a new pass and can be broadcast', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const lease = await w.lease(), tx = w.signedTransfer(1);
  w.node.failConfirm = new Error('TEST-lost-answer');
  await assert.rejects(w.confirm(tx));
  w.node.failConfirm = null;
  const confirmation = await w.confirm(tx);
  assert.deepEqual(states(await w.records(tx)), ['signed', 'confirm-started', 'confirm-unknown', 'signed', 'confirm-started', 'confirm-acknowledged']);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  assert.equal((await w.broadcast(confirmation)).result, 200);
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});

test('an answer that is not a valid confirmation is returned to the wallet, recorded unknown and never broadcast', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  w.node.invalid = true;
  const lease = await w.lease(), tx = w.signedTransfer(1);
  const answer = await w.confirm(tx);
  assert.equal(answer.response.data.valid, false);
  const records = await w.records(tx);
  assert.deepEqual(states(records), ['signed', 'confirm-started', 'confirm-unknown']);
  assert.equal(records[2].cause.code, 'stage_answer_not_accepted');
  await assert.rejects(w.prepareBroadcast(lease.leaseId, tx.hash), { code: 'native_confirmation_required' });
  assert.deepEqual(w.node.broadcasts, []);
});

test('a confirmation answered with a changed transaction is refused, recorded unknown and never broadcast', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  w.node.altered = true;
  const lease = await w.lease(), tx = w.signedTransfer(1);
  await assert.rejects(w.confirm(tx), { code: 'signed_bytes_changed' });
  const records = await w.records(tx);
  assert.deepEqual(states(records), ['signed', 'confirm-started', 'confirm-unknown']);
  assert.equal(records[2].cause.code, 'signed_bytes_changed');
  await assert.rejects(w.prepareBroadcast(lease.leaseId, tx.hash), { code: 'native_confirmation_required' });
  assert.deepEqual(w.node.broadcasts, []);
});

test('a confirmation the seller policy refuses is refused after the node acknowledgement is recorded, and never broadcast', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({}, { approveConfirmedWrite: async () => false });
  const lease = await w.lease(), tx = w.signedTransfer(1);
  await assert.rejects(w.confirm(tx), { code: 'approval_required' });
  const records = await w.records(tx);
  assert.deepEqual(states(records), ['signed', 'confirm-started', 'confirm-acknowledged']);
  await assert.rejects(w.prepareBroadcast(lease.leaseId, tx.hash), { code: 'native_confirmation_required' });
  assert.deepEqual(w.node.broadcasts, []);
});

// A signed TEST transfer pays a 1 DEM network fee and a 1 DEM rpc fee, plus the SDK's 1 DEM gas, whatever its amount.
const SIGNED_FEES_OS = 3_000_000_000n;

test('a transfer whose signed fees are above the fee ceiling is refused at confirmation before the node sees it, and one at the ceiling is confirmed', async t => {
  const over = world(t, { bound: await bindFixture() });
  over.feeCeilingOs = String(SIGNED_FEES_OS - 1n);
  over.open({});
  await over.lease();
  const refused = over.signedTransfer(1);
  await assert.rejects(over.confirm(refused), { code: 'write-fee-cap' });
  assert.equal(over.node.confirms, 0);
  assert.deepEqual(await over.records(refused), []);
  const at = world(t, { bound: await bindFixture() });
  at.feeCeilingOs = String(SIGNED_FEES_OS);
  at.open({});
  await at.lease();
  assert.equal((await at.confirm(at.signedTransfer(1))).response.data.valid, true);
  assert.equal(at.node.confirms, 1);
});

test('a transfer whose amount is above the fee ceiling is confirmed when its signed fees are within it', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  await w.lease();
  assert.equal((await w.confirm(w.signedTransfer(1, '50000000001'))).response.data.valid, true);
  assert.equal(w.node.confirms, 1);
});

test('a second transaction signed in a lease that already retained one is refused', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  await w.lease();
  await w.confirm(w.signedTransfer(1));
  await assert.rejects(w.confirm(w.signedTransfer(2)), { code: 'eb_operation_signed' });
  assert.equal(w.node.confirms, 1);
});

// Broadcast and recovery through the boundary.
const RECORD_REFUSALS = [[{ ...TP1_APPROVED_IDENTITY_RECORD, recordId: 'self-made/2026-01-01' }, 'tp1_identity_unapproved'],
  [{ ...TP1_APPROVED_IDENTITY_RECORD, network: 'demos-mainnet' }, 'tp1_identity_record_invalid'],
  [{ ...TP1_APPROVED_IDENTITY_RECORD, chainIdentity: TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES[0] }, 'tp1_identity_fixture']];
const CHANGES = [['a stop', 'writes_stopped', w => { w.stopped = true; }],
  ['a re-hold', 'profile_not_admitted', () => setPurchaseAdmission('held')],
  ['a reconnect behind the fence', 'tp1_local_binding_changed', w => { w.bound.current.connectionId = 'TEST-reconnected'; }]];
const NOTHING_SENT = { confirmTx: 1, broadcastTx: 1 };
// A recovery sends the same bytes again no sooner than this after the last send.
const RESEND_GAP_MS = 10 * 60_000;
const settled = promise => promise.then(value => ({ value }), error => ({ error }));

// Makes `target.stopped` a counted stop read that answers false; read number `changeAt` first moves the live connection.
function changeConnectionAtRead(target, bound, changeAt) {
  const reads = { count: 0 };
  Object.defineProperty(target, 'stopped', { configurable: true, set() {},
    get() { if (++reads.count === changeAt) bound.current.connectionId = 'TEST-reconnected'; return false; } });
  return reads;
}

// A boundary bound by the approved record whose signer counts its calls; `readsAtSign` is the stop read count when the signer ran.
async function countingSigner(t, changeAt) {
  const b = await boundaryWorld(t), reads = { count: 0 }, counts = { signatures: 0, readsAtSign: null };
  b.resetBoundary({ stopped: async () => { if (++reads.count === changeAt) b.current.connectionId = 'TEST-reconnected'; return false; } });
  const sign = () => b.boundary.signPass(b.op, () => { counts.readsAtSign ??= reads.count; counts.signatures++; return signedBytes; });
  return { sign, counts };
}

// Each send runs on approved retained bytes; `changeAt` moves the live connection at that stop read. Each returns the send's
// transmission count, the stop read count when it reached the node, and the outcome.
const SENDS = [
  ['initial confirmation', async (t, changeAt) => {
    const bound = await bindFixture(), w = world(t, { bound }), reads = changeConnectionAtRead(w, bound, changeAt);
    w.open({});
    await w.lease();
    const tx = w.signedTransfer(1), atNode = { value: null };
    // The node reads its confirmation gate once per confirmation it receives.
    Object.defineProperty(w.node, 'confirmGate', { get() { atNode.value ??= reads.count; return null; } });
    const outcome = await settled(w.confirm(tx));
    assert.ok(states(await w.records(tx)).includes('signed'), 'the approved signed bytes are retained');
    return { outcome, sent: w.node.confirms, atNode: atNode.value };
  }],
  ['initial broadcast', async (t, changeAt) => {
    const bound = await bindFixture(), w = world(t, { bound }), reads = changeConnectionAtRead(w, bound, changeAt);
    w.open({});
    const lease = await w.lease(), tx = w.signedTransfer(1), confirmation = await w.confirm(tx);
    await w.prepareBroadcast(lease.leaseId, tx.hash);
    const atNode = { value: null }, applied = w.node.applied, set = applied.set.bind(applied);
    applied.set = (key, value) => { atNode.value ??= reads.count; return set(key, value); };
    const outcome = await settled(w.broadcast(confirmation));
    return { outcome, sent: w.node.broadcasts.length, atNode: atNode.value };
  }],
  ['recovery resend', async (t, changeAt) => {
    const c = await boundedCreateWorld(t), reads = changeConnectionAtRead(c, c.bound, changeAt), tx = await sendThenDrop(c), atNode = { value: null };
    c.elapsedMs = RESEND_GAP_MS;
    c.nodeHook = message => { if (message === 'broadcastTx') atNode.value ??= reads.count; };
    const outcome = await settled(c.world.recover(tx));
    return { outcome, sent: c.calls.broadcastTx - 1, atNode: atNode.value };
  }],
];

test('native payment, storage CREATE, confirmation, broadcast and recovery sign and transmit zero times for a mainnet-labelled, self-approved or refused record', async t => {
  const w = world(t), c = await boundedCreateWorld(t);
  for (const [record, code] of RECORD_REFUSALS) {
    await assert.rejects(bindFixture({ record }), { code });
    assert.throws(() => createEffectBoundary({ currentLocal: () => ({}), stopped: async () => false, history: w.history, fence: {}, binding: undefined }), TypeError, 'no binding, no boundary');
  }
  assert.equal(w.node.confirms + w.node.broadcasts.length, 0);
  assert.equal(w.fence.acquired, 0);
  assert.deepEqual(c.calls, { confirmTx: 0, broadcastTx: 0 });
  assert.equal(c.owner.events.length, 0);

  // A boundary built over the approved record: the live connection changes after construction, at the last stop read before the
  // signer, so only the final synchronous check stands between it and the signer. The unchanged control signs once.
  const control = await countingSigner(t, null);
  await control.sign();
  assert.equal(control.counts.signatures, 1, 'the unchanged control signs once');
  const changed = await countingSigner(t, control.counts.readsAtSign);
  await assert.rejects(changed.sign(), { code: 'tp1_local_binding_changed' });
  assert.equal(changed.counts.signatures, 0, 'inner signatures after the connection changed at the final check');

  // The same change at the last stop read before each send: the unchanged control transmits once, the changed run never.
  for (const [name, run] of SENDS) {
    const sent = await run(t, null);
    assert.equal(sent.sent, 1, `${name}: the unchanged control transmits once`);
    assert.equal(sent.outcome.error, undefined, `${name}: the unchanged control succeeds`);
    const refused = await run(t, sent.atNode);
    assert.equal(refused.sent, 0, `${name}: transmissions after the connection changed at the final check`);
  }
});

test('the approved record signs and transmits once on each native path', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const { tx } = await w.send(1);
  assert.equal(w.node.confirms, 1);
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
  assert.deepEqual(states(await w.records(tx)), ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-acknowledged']);
  const c = await boundedCreateWorld(t), create = await sendThenDrop(c);
  assert.deepEqual(c.calls, NOTHING_SENT);
  c.elapsedMs = RESEND_GAP_MS;
  assert.deepEqual(await c.world.recover(create), { disposition: 'pending', hash: create.hash, noResend: true, reason: 'sent_again' });
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 }, 'recovery confirms once and resends once');
  assert.deepEqual((await c.states(create)).slice(6), ['signed', 'recovery-confirm-started', 'recovery-confirm-acknowledged', 'signed', 'recovery-dispatch-started', 'recovery-dispatch-acknowledged']);
});

test('a swap between transmit and recovery leaves recovery readback-only', async t => {
  const c = await boundedCreateWorld(t), { tx } = await c.send(JOB_IDS[0], 1);
  const retained = JSON.stringify(await c.journal.entries());
  c.bound.current.connectionId = 'TEST-swapped';
  c.elapsedMs = RESEND_GAP_MS;
  assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true, reason: 'not_sent_again' });
  assert.deepEqual(c.calls, NOTHING_SENT);
  assert.equal(JSON.stringify(await c.journal.entries()), retained, 'recovery keeps the lane key, the bytes and the history');
});

test('the connection changing at fence acquisition, the final authority read and intent persistence signs nothing where signing had not begun and transmits nothing', async t => {
  const bound = await bindFixture(), w = world(t, { bound });
  w.open({});
  // At fence acquisition: no lease is granted, so nothing is signed, and the fence is released.
  const binding = await w.bind();
  w.fence.onAcquire = () => { bound.current.connectionId = 'TEST-moved'; };
  await assert.rejects(w.signature(binding), { code: 'tp1_local_binding_changed' });
  w.fence.onAcquire = null;
  assert.equal(w.fence.released, w.fence.acquired);
  assert.equal(w.node.confirms, 0);
  // At the authority read that starts the signed record, and at the final one of the confirmation pass (its third).
  bound.current.connectionId = 'vector-conn-1';
  const lease = await w.lease(), tx = w.signedTransfer(1), early = w.signedTransfer(9);
  for (const [read, target, expected] of [[1, early, []], [3, tx, ['signed', 'confirm-started', 'confirm-withheld']]]) {
    let reads = 0;
    bound.authority.state.gate = async () => { if (++reads === read) bound.current.connectionId = 'TEST-moved'; };
    await assert.rejects(w.confirm(target), { code: 'tp1_local_binding_changed' });
    bound.authority.state.gate = null;
    bound.current.connectionId = 'vector-conn-1';
    assert.deepEqual(states(await w.records(target)).slice(0, 3), expected);
  }
  // At the persistence of the broadcast intent.
  bound.current.connectionId = 'vector-conn-1';
  await w.release(lease.leaseId);
  const next = await w.lease(), other = w.signedTransfer(2), confirmation = await w.confirm(other);
  await w.prepareBroadcast(next.leaseId, other.hash);
  cutAppend(w, 'dispatch-started', { mutate: () => { bound.current.connectionId = 'TEST-moved'; } });
  await assert.rejects(w.broadcast(confirmation), { code: 'tp1_local_binding_changed' });
  assert.deepEqual(w.node.broadcasts, []);
  assert.deepEqual(states(await w.records(other)).slice(-2), ['dispatch-started', 'dispatch-withheld']);
  assert.equal(w.node.confirms, 1);
});

test('no host ceiling refuses fee_ceiling_required; a send whose fees are within the ceiling passes; a node fee view other than the signed fees refuses before broadcast', async t => {
  const none = world(t, { bound: await bindFixture() });
  none.feeCeilingOs = undefined;
  none.open({});
  await assert.rejects(none.lease(), { code: 'fee_ceiling_required' });
  assert.equal(none.fence.released, none.fence.acquired);

  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const fees = (network, rpc, additional) => ({ fees: { network_fee: network, rpc_fee: rpc, additional_fee: additional } });
  w.node.gas = fees('1000000000', '1000000000', '0');
  const lease = await w.lease(), edge = w.signedTransfer(1, '48000000000');
  const confirmation = await w.confirm(edge);
  await w.prepareBroadcast(lease.leaseId, edge.hash);
  assert.equal((await w.broadcast(confirmation)).result, 200, 'a confirmed send with fees within the ceiling passes');

  for (const [gas, label] of [[fees('1000000000', '1000000000', '1'), 'a fee view one OS above the signed fees'], [fees('1000000000', 1000000000, '0'), 'a fee that is not a decimal string'],
    [fees('1000000000', '1000000000', undefined), 'a missing fee']]) {
    const retry = world(t, { bound: await bindFixture() });
    retry.open({});
    retry.node.gas = gas;
    const own = await retry.lease(), tx = retry.signedTransfer(1, '48000000000'), answer = await retry.confirm(tx);
    await retry.prepareBroadcast(own.leaseId, tx.hash);
    await assert.rejects(retry.broadcast(answer), { code: 'fee_view_mismatch' }, label);
    assert.deepEqual(retry.node.broadcasts, [], label);
    // A fee view other than the signed fees is refused before a dispatch starts.
    assert.deepEqual(states(await retry.records(tx)).slice(-2), ['confirm-started', 'confirm-acknowledged'], label);
    assert.equal((await retry.journalEntries()).some(([key]) => key.startsWith(LANE_PREFIX)), false, `${label}: no lane row is written`);
  }
});

test('a native send is broadcast once and stays readback-only across restart; a dropped commitment is resent only once and never under a stop or a re-hold', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const { tx } = await w.send(1);
  await w.restart({});
  await assert.rejects(w.lease(), { code: 'outcome_unknown' });
  assert.deepEqual(w.node.broadcasts, [tx.hash]);

  const c = await boundedCreateWorld(t), create = await sendThenDrop(c), pending = reason => ({ disposition: 'pending', hash: create.hash, noResend: true, reason });
  c.elapsedMs = RESEND_GAP_MS;
  c.stopped = true;
  assert.deepEqual(await c.world.recover(create), pending('not_sent_again'));
  c.stopped = false;
  setPurchaseAdmission('held');
  assert.deepEqual(await c.world.recover(create), pending('not_sent_again'));
  assert.deepEqual(c.calls, NOTHING_SENT, 'a stop or a re-hold sends nothing');
  setPurchaseAdmission('testnet-tp1');
  assert.deepEqual(await c.world.recover(create), pending('sent_again'));
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 }, 'once admitted, recovery resends once');
  assert.deepEqual(await c.world.recover(create), pending('not_sent_again'));
  c.restart();
  assert.deepEqual(await c.world.recover(create), pending('not_sent_again'));
  c.elapsedMs += 2 * RESEND_GAP_MS;
  assert.deepEqual(await c.world.recover(create), pending('not_sent_again'));
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 }, 'neither a repeat nor a restart permits a second resend');
});

test('while held, every native path refuses profile_not_admitted with zero signer, fence and transport calls', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const binding = await w.bind(), tx = w.signedTransfer(1), lease = await w.signature(binding), acquired = w.fence.acquired;
  setPurchaseAdmission('held');
  await assert.rejects(w.confirm(tx), { code: 'profile_not_admitted' });
  setPurchaseAdmission('testnet-tp1');
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  setPurchaseAdmission('held');
  await assert.rejects(w.broadcast(confirmation), { code: 'profile_not_admitted' });
  await assert.rejects(w.signature(binding), { code: 'profile_not_admitted' });
  assert.equal(w.fence.acquired, acquired, 'no fence is taken');
  assert.equal(w.node.confirms, 1, 'the one confirmation is the one made while admitted');
  assert.deepEqual(w.node.broadcasts, []);

  setPurchaseAdmission('testnet-tp1');
  const c = await boundedCreateWorld(t), { tx: create } = await c.send(JOB_IDS[0], 1), fences = c.owner.events.length;
  c.elapsedMs = RESEND_GAP_MS;
  setPurchaseAdmission('held');
  assert.deepEqual(await c.world.recover(create), { disposition: 'pending', hash: create.hash, noResend: true, reason: 'not_sent_again' });
  assert.equal(c.owner.events.length, fences, 'recovery takes no fence');
  assert.deepEqual(c.calls, NOTHING_SENT);
});

test("with the real transport's final getContext() held pending, a stop, a re-hold or a reconnect behind the fence, then release: zero fetchImpl calls and the withheld state on initial confirmation, initial broadcast, recovery confirmation and recovery resend", async t => {
  for (const [label, code, change] of CHANGES) {
    const bound = await bindFixture(), w = world(t, { bound });
    w.open({});
    const lease = await w.lease(), tx = w.signedTransfer(1);
    let outcome = await refusedAfterContext(w, mutate => cutAppend(w, 'confirm-started', { mutate }), () => w.confirm(tx), () => change(w));
    assert.equal(outcome.error?.code, code, `initial confirmation after ${label}`);
    assert.equal(w.node.confirms, 0);
    assert.equal(states(await w.records(tx)).at(-1), 'confirm-withheld');
    assert.equal((await w.records(tx)).at(-1).cause.code, code);

    setPurchaseAdmission('testnet-tp1'); w.stopped = false; bound.current.connectionId = 'vector-conn-1';
    await w.release(lease.leaseId);
    const next = await w.lease(), other = w.signedTransfer(2), confirmation = await w.confirm(other);
    await w.prepareBroadcast(next.leaseId, other.hash);
    outcome = await refusedAfterContext(w, mutate => cutAppend(w, 'dispatch-started', { mutate }), () => w.broadcast(confirmation), () => change(w));
    assert.equal(outcome.error?.code, code, `initial broadcast after ${label}`);
    assert.deepEqual(w.node.broadcasts, []);
    assert.equal(states(await w.records(other)).at(-1), 'dispatch-withheld');

    setPurchaseAdmission('testnet-tp1');
    const c = await boundedCreateWorld(t), create = await sendThenDrop(c);
    c.elapsedMs = RESEND_GAP_MS;
    outcome = await refusedAfterContext(c, mutate => cutAppend(c, 'recovery-confirm-started', { mutate }), () => c.world.recover(create), () => change(c));
    assert.equal(outcome.value?.disposition, 'pending');
    assert.deepEqual(c.calls, NOTHING_SENT, `recovery confirmation after ${label}`);
    assert.equal((await c.states(create)).at(-1), 'recovery-confirm-withheld');
    assert.equal((await c.records(create)).at(-1).cause.code, code);
  }
  for (const [label, code, change] of CHANGES) {
    setPurchaseAdmission('testnet-tp1');
    const c = await boundedCreateWorld(t), create = await sendThenDrop(c);
    c.elapsedMs = RESEND_GAP_MS;
    const outcome = await refusedAfterContext(c, rearm => c.world.capability.onStorageWriteResend(rearm), () => c.world.recover(create), () => change(c));
    assert.equal(outcome.value?.disposition, 'pending');
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 }, `recovery resend after ${label}`);
    assert.equal((await c.states(create)).at(-1), 'recovery-dispatch-withheld');
    assert.equal((await c.records(create)).at(-1).cause.code, code);
  }
});

test('a job pass is withheld when its current-authorization check refuses, is missing, answers false or answers asynchronously, and transmits once when it answers true', async t => {
  const refused = Object.assign(new Error('TEST-settlement-credit-gone'), { code: 'TEST_credit_gone' });
  for (const operationClass of ['job-create', 'payment-evidence', 'job-resume']) {
    const w = world(t, { bound: await bindFixture() });
    w.open({});
    await w.lease();
    const tx = w.signedTransfer(1), body = { method: 'execute', params: [{ extra: 'confirmTx', data: tx, operationClass: 'job-create', currentAuthorization: () => true }] };
    for (const [check, code] of [[undefined, 'context_authorization_required'], [() => false, 'context_authorization_refused'], [async () => true, 'context_authorization_refused'], [() => { throw refused; }, 'TEST_credit_gone']]) {
      await assert.rejects(inPass({ operationClass, currentAuthorization: check }, () => w.transport().rpc(body, w.authHeaders())), error => error.code === code && (code !== 'TEST_credit_gone' || error === refused), `${operationClass} with ${String(check)}`);
      assert.equal(w.node.confirms, 0);
      assert.equal((await w.records(tx)).at(-1).cause.code, code);
    }
    assert.equal((await inPass({ operationClass, currentAuthorization: () => true }, () => w.confirm(tx))).response.data.valid, true);
    assert.equal(w.node.confirms, 1);
  }
});

test('a check that starts refusing during the final context wait makes zero requests and keeps its cause', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  await w.lease();
  const tx = w.signedTransfer(1), refused = Object.assign(new Error('TEST-ownership-lost'), { code: 'TEST_ownership_lost' });
  let owned = true;
  const outcome = await refusedAfterContext(w, mutate => cutAppend(w, 'confirm-started', { mutate }),
    () => inPass({ operationClass: 'job-create', currentAuthorization: () => { if (!owned) throw refused; return true; } }, () => w.confirm(tx)), () => { owned = false; });
  assert.equal(outcome.error, refused);
  assert.equal(w.node.confirms, 0);
  assert.equal((await w.records(tx)).at(-1).state, 'confirm-withheld');
});

test("a pass that names an operation id gives the lease's records that id", async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  const binding = await w.bind(), lease = await inPass({ operationId: 'TEST-job-operation' }, () => w.signature(binding)), tx = w.signedTransfer(1);
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await w.broadcast(confirmation);
  assert.ok((await w.records(tx)).length > 0 && (await w.records(tx)).every(record => record.operationId === 'TEST-job-operation'));
});

test('a broadcast that is not the retained confirmation, byte for byte with its gas, is refused and sends nothing', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  w.node.gas = { fees: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0' } };
  const lease = await w.lease(), tx = w.signedTransfer(1), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  const cheaper = structuredClone(confirmation);
  cheaper.response.data.gas_operation.fees.network_fee = '1';
  await assert.rejects(w.broadcast(cheaper), { code: 'native_confirmation_required' });
  assert.deepEqual(w.node.broadcasts, []);
  assert.equal((await w.broadcast(confirmation)).result, 200);
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});

// The tests below run the real Node wallet session over the real transport, effect boundary and SQLite journal, with only the node scripted.
const { fork } = await import('node:child_process');
const { once } = await import('node:events');
const { fileURLToPath } = await import('node:url');
const { finalizedWorld, cutHistory } = await import('./helpers/finalized-node-world.mjs');
const { agreementRequest } = await import('./helpers/tp1-node-fixture.mjs');
const { createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { gateWorld, inPass: inGatePass, openPass } = await import('./helpers/effect-gate-world.mjs');
const { passContext } = await import('../src/wallet/pass-context.mjs');
const { OS_IDENTITY } = await import('../src/wallet/holder-incarnation.mjs');
const { resumeRetainedConfirmation } = await import('./helpers/resume-retained-confirmation.mjs');
const CHILD = fileURLToPath(new URL('./helpers/finalized-node-child.mjs', import.meta.url));

test('through the Node wallet session a send survives a restart at each history cut, refuses at each barrier, never resends a lost answer and honours the host fee ceiling', async t => {
  for (const cut of ['before-signed', 'signed', 'signed-held', 'dispatch-started', 'dispatch-acknowledged']) await t.test('restart after ' + cut, async t => {
    let armed = true;
    const w = await finalizedWorld(t, { journalWrap: journal => ({ ...journal, appendUnderLock: async (lane, key, record) => {
      if (armed && cut === 'before-signed' && record.state === 'signed') { armed = false; throw Object.assign(new Error('TEST-write-failed'), { code: 'EIO' }); }
      await journal.appendUnderLock(lane, key, record);
      if (cut === 'signed-held' && record.state === 'signed') w.state.stopped = true;
      if (armed && record.state === cut) { armed = false; throw new Error('TEST-crash-after-' + cut); }
    } }) });
    await w.build();
    const request = w.request();
    await w.send(request);
    const before = w.node.broadcasts.length, retained = await w.records();
    assert.ok(cut === 'before-signed' || retained.some(record => record.state === cut), cut);
    const next = await w.restart();
    next.state.stopped = false;
    await next.send(request);
    // Signed bytes the node never saw (no record past `signed`) go out once when the same request comes again.
    assert.equal(next.node.broadcasts.length, cut === 'before-signed' || cut === 'signed' ? 1 : before, cut);
    if (retained[0]?.bytes && next.node.broadcasts[0]) assert.equal(JSON.stringify(next.node.broadcasts[0]), Buffer.from(retained[0].bytes, 'base64').toString());
  });
  for (const phase of ['signed', 'confirm-started', 'dispatch-started']) {
    for (const change of ['stop', 'hold', 'connection']) await t.test(`a ${change} right after ${phase} withholds the send`, async t => {
      const w = await finalizedWorld(t, { journalWrap: cutHistory(record => {
        if (record.state !== phase) return;
        if (change === 'stop') w.state.stopped = true;
        if (change === 'hold') setPurchaseAdmission('held');
        if (change === 'connection') w.owner.replaceConnection();
      }) });
      await w.build(); await w.send();
      assert.equal(w.node.broadcasts.length, 0);
      assert.ok((await w.records()).some(record => /held|withheld/.test(record.state)), phase + '/' + change);
      if (phase === 'dispatch-started') {
        const next = await w.restart(); next.state.stopped = false;
        await next.send(); assert.equal(next.node.broadcasts.length, 1, 'a broadcast withheld before its send goes out once when the same request comes again after a restart');
      }
    });
  }
  await t.test('a lost broadcast answer is never resent', async t => {
    const w = await finalizedWorld(t); await w.build(); w.node.mode = 'drop';
    await w.send();
    assert.equal(w.node.broadcasts.length, 1);
    const next = await w.restart(); await next.send();
    assert.equal(next.node.broadcasts.length, 1);
    assert.ok((await next.records()).some(record => record.state === 'dispatch-unknown'));
  });
  await t.test('the host fee ceiling includes the fee and has no default', async t => {
    const w = await finalizedWorld(t, { input: { feeCeilingOs: '1' } }); await w.build();
    assert.equal((await w.send()).success, false); assert.equal(w.node.broadcasts.length, 0);
  });
});

test('a job pass transmits only while its current-authorization check answers true, and a seller pass without a job context is refused', async t => {
  for (const operationClass of ['job-create', 'payment-evidence', 'job-resume']) {
    for (const check of ['missing', 'false', 'thenable', 'withdrawn before the boundary check', 'withdrawn while the pass awaits', 'allowed']) await t.test(`${operationClass} pass, check ${check}`, async t => {
      let current = true;
      const cause = Object.assign(new Error('TEST-current-authorization'), { code: 'context_admission_closed' });
      const w = await gateWorld(t, { seller: false, journalWrap: cutHistory(record => { if (check === 'withdrawn before the boundary check' && record.state === 'dispatch-started') current = false; }) });
      const currentAuthorization = check === 'missing' ? undefined : () => {
        if (check === 'false') return false;
        if (check === 'thenable') return Promise.resolve(true);
        if (!current) throw cause;
        return true;
      };
      const context = passContext({ operationClass, currentAuthorization });
      const finalStop = ({ phase }) => { if (check === 'withdrawn while the pass awaits' && phase === 'broadcastTx') current = false; };
      const result = await (await openPass(w, { pass: { context, finalStop } })).run(() => w.send());
      assert.equal(w.node.broadcasts.length, check === 'allowed' ? 1 : 0);
      if (check === 'withdrawn before the boundary check') assert.ok((await w.journal().entries()).some(([, record]) => record.state === 'dispatch-withheld'));
      if (check.startsWith('withdrawn')) {
        let error = w.session.internalCauseOf(result);
        while (error && error !== cause) error = error.cause;
        assert.equal(error, cause, 'the check\'s own error is kept');
      }
    });
  }
  await t.test('a seller composition takes only a job pass: a pass with no context, a plain context or a context passContext did not make is refused and signs, confirms and sends nothing', async t => {
    const w = await gateWorld(t);
    const lease = await w.currentOwner().acquireConnectionFence();
    const base = { fence: lease, deadline: w.clock.now() + 1000, refreshAuthority: async () => {}, finalStop: async () => {}, synchronousChecks: [], feeCeilingOs: '50000000000' };
    for (const context of [undefined, passContext(), {}, { operationClass: 'job-create', currentAuthorization: () => true }]) {
      assert.throws(() => w.session.effectPass({ ...base, ...(context === undefined ? {} : { context }) }), { code: 'effect_pass_invalid' });
    }
    assert.equal(typeof w.session.effectPass({ ...base, context: passContext({ operationClass: 'job-create', currentAuthorization: () => true }) }), 'object');
    // A host's pass made without a context, then a send in it.
    let outcome;
    try { outcome = await w.session.runInEffectPass(w.session.effectPass(base), () => w.send()); } catch (error) { outcome = error; } finally { lease.release(); }
    assert.equal(outcome?.code, 'effect_pass_invalid');
    assert.deepEqual({ signs: w.innerSigns.length, confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length }, { signs: 0, confirms: 0, broadcasts: 0 });
  });
});

test('a job pass whose authority is withdrawn before the broadcast is withheld before any lane record is written, and the wallet can send again', async t => {
  const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
  const { T0 } = await import('./helpers/tp1-node-fixture.mjs');
  let current = true, withdrawOnce = true;
  const cause = Object.assign(new Error('TEST-current-authorization'), { code: 'context_admission_closed' });
  const currentAuthorization = () => { if (!current) throw cause; return true; };
  const w = await gateWorld(t, { seller: false, journalWrap: cutHistory(record => { if (withdrawOnce && record.state === 'dispatch-started') { withdrawOnce = false; current = false; } }) });
  const first = await (await openPass(w, { pass: { context: passContext({ operationClass: 'job-create', currentAuthorization }) } })).run(() => w.send());
  assert.equal(first.success, false);
  assert.equal(w.node.broadcasts.length, 0);
  const records = (await w.journal().entries()).map(([, record]) => record);
  assert.ok(records.some(record => record.state === 'dispatch-withheld'), 'the boundary records the broadcast as withheld');
  // The transport's lane and intent records carry a `stage` (a withheld one is finished as `failed`); the boundary's own records carry a `state`.
  assert.deepEqual(records.filter(record => 'stage' in record), [], 'no lane or intent record names bytes that were never sent');
  current = true;
  const other = { method: 'sendTransaction', params: [buildNativeTransferPayload({ from: w.session.wallet.getPublicAccount().address, to: '0x' + '3'.repeat(64),
    amountOs: '2600000000', nonce: 1, timestamp: T0, encoding: 'os-string' })] };
  const second = await (await openPass(w, { pass: { context: passContext({ operationClass: 'job-create', currentAuthorization }) } })).run(() => w.session.wallet.request(other));
  assert.equal(second.success, true);
  assert.equal(w.node.broadcasts.length, 1);
});

test('the Node wallet session refuses construction without a stop check and asks it at each effect boundary stage', async t => {
  const absent = await finalizedWorld(t, { input: { stopped: undefined } });
  await assert.rejects(absent.build(), TypeError);
  for (const at of [1, 3, 4, 5]) {
    let calls = 0;
    const w = await finalizedWorld(t, { input: { stopped: async () => ++calls === at } });
    await w.build(); await w.send();
    assert.equal(w.node.broadcasts.length, 0, 'stop read ' + at);
    assert.ok(calls >= at);
  }
});

test('a session built without a positive fee ceiling, or whose build fails, is refused with its key zeroed and no connection fence held', async t => {
  for (const feeCeilingOs of [undefined, null, '', 0, '0', '01', '-1']) {
    const w = await finalizedWorld(t, { input: { feeCeilingOs } });
    await assert.rejects(w.build(), TypeError);
    assert.ok(w.key.every(byte => byte === 0));
    assert.deepEqual(w.effects(), []);
    assert.equal(w.session, undefined);
  }
  const withoutHistoryMethods = { get: async () => null, put: async () => {}, entries: async () => [], withWalletLock: async (key, work) => work() };
  for (const input of [{ journal: {} }, { journal: withoutHistoryMethods }, { key: Uint8Array.of(255) }]) {
    const w = await finalizedWorld(t, { input });
    await assert.rejects(w.build(), input.journal ? TypeError : () => true);
    assert.ok((input.key ?? w.key).every(byte => byte === 0));
    assert.equal(w.session, undefined);
    (await w.owner.acquireConnectionFence()).release();
  }
});

test('through the Node wallet session a crash after confirmation is resumed once from the original bytes, a lost confirmation sends nothing, and a killed holder is recovered only when provably dead', async t => {
  await t.test('a confirmation acknowledged before the crash is broadcast once from the retained bytes after restart, with no lane record before the broadcast', async t => {
    let cut = true;
    const w = await finalizedWorld(t, { journalWrap: cutHistory(record => { if (cut && record.state === 'confirm-acknowledged') { cut = false; throw new Error('TEST-after-confirm'); } }) });
    await w.build(); const request = w.request(); await w.send(request);
    assert.equal(w.node.broadcasts.length, 0);
    assert.ok((await w.records()).some(record => record.state === 'confirm-acknowledged'));
    assert.ok(!(await w.journal.entries()).some(([key]) => key.startsWith('devnet/native-wallet/') || key.startsWith('devnet/native-transfer/')));
    const next = await w.restart();
    await resumeRetainedConfirmation(next);
    assert.equal(next.node.broadcasts.length, 1);
    assert.deepEqual(next.node.broadcasts[0], next.node.confirms[next.node.confirms.length - 1]);
    assert.equal(JSON.stringify(next.node.broadcasts[0]), Buffer.from((await next.records()).find(record => record.bytes).bytes, 'base64').toString());
  });
  await t.test('a lost confirmation answer is recorded unknown across a restart and nothing is broadcast', async t => {
    const w = await finalizedWorld(t); await w.build(); w.node.mode = 'confirm-lost'; await w.send();
    assert.ok((await w.records()).some(record => record.state === 'confirm-unknown'));
    const next = await w.restart(); assert.equal(w.node.broadcasts.length, 0);
    assert.ok((await next.records()).some(record => record.state === 'confirm-unknown'));
  });
  await t.test('a confirmation whose gas changed before the broadcast is refused and nothing is broadcast', async t => {
    const w = await finalizedWorld(t); await w.build();
    const boundary = w.session.effectBoundary, dispatch = boundary.dispatchPass;
    t.mock.method(boundary, 'dispatchPass', async (operation, send, options) => {
      const answer = await dispatch(operation, send, options);
      if (options?.stage === 'confirm') answer.response.data.gas_operation = { fees: { network_fee: '1', rpc_fee: '0', additional_fee: '0' } };
      return answer;
    });
    await w.send(); assert.equal(w.node.broadcasts.length, 0);
  });
  await t.test('an uncrashed send confirms and then broadcasts', async t => {
    const w = await finalizedWorld(t); await w.build(); assert.equal((await w.send()).success, true);
    assert.deepEqual(w.effects(), ['confirmTx', 'broadcastTx']);
  });
  for (const cut of ['confirm-acknowledged', 'signed-held', 'dispatch-started']) await t.test('a real child killed at ' + cut + ' leaves a lock that only proof of death recovers', async t => {
    const w = await finalizedWorld(t); const path = w.path; await w.close();
    const child = fork(CHILD, [path, cut], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = once(child, 'exit');
    t.after(() => child.kill('SIGKILL'));
    const [message] = await Promise.race([once(child, 'message'), exited.then(([exit]) => { throw new Error('TEST-child-exited:' + exit); })]);
    assert.equal(message.record.state, cut);
    const paused = await finalizedWorld(t, { path, journalOptions: { lockTimeoutMs: 1 } }); await paused.build();
    assert.equal((await paused.send()).success, false, 'a live paused owner stays busy');
    await paused.close();
    child.kill('SIGKILL'); assert.equal((await exited)[1], 'SIGKILL');
    if (cut === 'confirm-acknowledged') {
      const unproven = await finalizedWorld(t, { path, journalOptions: { lockTimeoutMs: 0, identity: { ...OS_IDENTITY, self: null } } });
      await unproven.build();
      for (let repeat = 0; repeat < 3; repeat++) assert.equal((await unproven.send()).success, false, 'no identity and repeated timeout never prove death');
      await unproven.close();
      const originalLive = await finalizedWorld(t, { path, journalOptions: { lockTimeoutMs: 0, identity: { ...OS_IDENTITY, runningStart: () => message.namespace.start } } });
      await originalLive.build(); assert.equal((await originalLive.send()).success, false, 'the original start still appears live'); await originalLive.close();
      const racers = Array.from({ length: 2 }, () => {
        const racer = fork(CHILD, [path, 'recover-race'], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        const exit = once(racer, 'exit');
        t.after(() => racer.kill('SIGKILL'));
        return { racer, exit, reply: once(racer, 'message') };
      });
      const replies = await Promise.all(racers.map(async ({ reply, exit }) => (await Promise.race([reply, exit.then(() => { throw new Error('TEST-racer-exited'); })]))[0]));
      assert.equal(replies.filter(reply => reply.event === 'cut').length, 1, 'one new owner reaches confirmation');
      assert.equal(replies.filter(reply => reply.event === 'done' && reply.success === false).length, 1, 'the other remains busy');
      for (const { racer, exit } of racers) { racer.kill('SIGKILL'); await exit; }
    }
    const next = await finalizedWorld(t, { path, journalOptions: { identity: { ...OS_IDENTITY, runningStart: () => 'TEST-different-start' } } }); await next.build();
    assert.ok((await next.records()).some(record => record.state === cut), 'recovery preserves the committed history');
    if (cut === 'confirm-acknowledged') await resumeRetainedConfirmation(next);
    if (cut === 'dispatch-started') { await next.send(); await next.send(); }
    assert.equal(next.node.broadcasts.length, cut === 'confirm-acknowledged' ? 1 : 0);
    if (cut === 'confirm-acknowledged') assert.equal(JSON.stringify(next.node.broadcasts[0]), Buffer.from((await next.records()).find(record => record.bytes).bytes, 'base64').toString());
  });
});

test('a wallet request whose answer is lost after the node took the CREATE is reconciled by readback after a restart without a second CREATE', async t => {
  let w = await finalizedWorld(t); await w.build();
  const request = await agreementRequest(w, { complete: true }), raw = request.params[0];
  w.node.intercept = row => row.body.params[0].message === 'searchStoragePrograms'
    ? new Response(JSON.stringify({ result: 200, response: [], require_reply: false, extra: null }), { headers: { 'content-type': 'application/json' } }) : undefined;
  const bridge = () => createDemosSr2WalletBridge({ rpcUrl: w.owner.local.endpoint, network: w.session.wallet.getWriteProfile().network, journal: w.journal,
    sourceCapability: w.session.transport, walletFactory: options => {
      const wallet = w.session.walletFactory(options);
      return { ...wallet, request: async input => { const answer = await wallet.request(input); return answer.success ? { success: false, error: { code: 'outcome_unknown' } } : answer; } };
    }, fetchImpl: w.node.fetch, now: w.clock.now });
  const input = { writer: raw.owner, artifactKind: 'Agreement', logicalAddress: raw.logicalAddress, artifact: raw.transaction.content.data[1].data };
  const first = await bridge().anchor(input);
  assert.equal(first.status, 'indeterminate');
  assert.equal(w.node.broadcasts.length, 1);
  assert.ok((await w.records()).some(record => record.state === 'dispatch-acknowledged'));
  w = await w.restart();
  await bridge().anchor(input);
  assert.equal(w.node.broadcasts.length, 1, 'the issued plan reconciles without another CREATE');
});

const { ARTIFACT_SEPARATORS, canonicalize, paymentEvidenceAddress, signComponentArtifact } = await import('@kynesyslabs/dacs');
const { signingWallet } = await import('./helpers/seller-facade-confirm.mjs');

// What becomes of a payment evidence CREATE the node lost: the broadcasts it saw and the resends the wallet started.
const LOST_EVIDENCE = {
  'the one resend is lost too': { broadcasts: 2, resends: 1 },
  'the one resend was counted and never left': { broadcasts: 1, resends: 1 },
  'the first answer was lost': { broadcasts: 1, resends: 0 },
};
for (const [label, expected] of Object.entries(LOST_EVIDENCE)) {
  test(`a lost payment evidence CREATE gets no second resend through the wallet bridge after the gap: ${label}`, async t => {
    let cut = label === 'the one resend was counted and never left';
    const w = await gateWorld(t, { journalWrap: journal => ({ ...journal, put: async (key, value) => {
      await journal.put(key, value);
      if (cut && key.startsWith('devnet/native-wallet/') && value.storageWriteResends === 1) { cut = false; throw new Error('TEST-stopped-after-the-count'); }
    } }) });
    const writer = await signingWallet(w), jobId = JOB_IDS[0], start = w.clock.now(), waited = new Set();
    const reply = (result, response, extra) => new Response(JSON.stringify({ result, response, require_reply: false, extra }), { headers: { 'content-type': 'application/json' } });
    // The node takes the CREATE and forgets it. The status read right after an accepted broadcast fails, which ends the inclusion wait.
    w.node.intercept = ({ body }) => {
      const call = body?.params?.[0];
      if (call?.extra === 'confirmTx') {
        w.node.confirms.push(structuredClone(call.data));
        return reply(200, { data: { valid: true, reference_block: 1, message: 'TEST-valid', gas_operation: null, transaction: call.data },
          signature: { type: 'ed25519', data: `0x${'7'.repeat(128)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'6'.repeat(64)}` } }, null);
      }
      if (call?.extra === 'broadcastTx') {
        const tx = call.data.response.data.transaction;
        w.node.broadcasts.push(structuredClone(tx));
        if (label === 'the first answer was lost') throw new Error('TEST-answer-lost');
        // Only the first send waits for inclusion.
        if (w.node.broadcasts.length === 1) waited.add(tx.hash);
        // The node's answer to a write it took: src/libs/network/endpointExecution.ts of node build b4f11efe2.
        return reply(200, null, { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: tx.hash, disposition: 'mempool' });
      }
      if (call?.message === 'searchStoragePrograms') return reply(200, [], null);
      if (call?.message === 'getBlockByNumber' && call.data.blockNumber === 0) return reply(200, { number: 0, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }, '');
      if (call?.message === 'getTransactionStatus') return waited.delete(call.data.hash) ? reply(503, 'TEST-unavailable', null) : reply(200, { state: 'unknown' }, '');
      // Block 12 is the last one that could run a write confirmed under block 1, without a signed network record.
      return call?.message === 'getTxByHash' ? reply(404, null, { reason: 'not_found', checkedThroughBlock: 12 }) : undefined;
    };
    const artifact = await signComponentArtifact({ evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', observedAt: start,
      paymentTxRefs: [{ kind: 'demos', txHash: 'a'.repeat(64), blockNumber: 7 }], paymentAmount: { amount: '2.5', currency: 'DEM' }, settlementFinality: { model: 'bft-final', finalityObservedAt: start } },
    ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: writer.claim, sign: bytes => writer.signBytes(bytes) });
    const input = { writer: writer.claim, artifactKind: 'SettlementEvidence', logicalAddress: paymentEvidenceAddress(jobId, 'demos-native:DEM', 2), artifact };
    const anchor = () => inGatePass(w, () => createDemosSr2WalletBridge({ rpcUrl: w.currentOwner().currentLocal().endpoint, network: w.session.wallet.getWriteProfile().network, journal: w.journal(),
      sourceCapability: w.session.transport, walletFactory: w.session.walletFactory, signer: { claim: writer.claim, sign: async bytes => writer.signBytes(bytes) }, fetchImpl: w.node.fetch, now: () => w.clock.now() }).anchor(input));
    const seen = async () => {
      const entries = await w.journal().entries();
      assert.ok(entries.every(([, value]) => !Object.hasOwn(value ?? {}, 'storageWriteTries')), 'no row takes the mark');
      return { broadcasts: w.node.broadcasts.length, resends: entries.filter(([key, value]) => key.startsWith('eb/') && value.state === 'recovery-dispatch-started').length };
    };
    assert.equal((await anchor()).status, 'indeterminate');
    assert.deepEqual(await seen(), expected, 'the first call');
    const confirms = w.node.confirms.length, [{ hash, content: { from } }] = w.node.broadcasts;
    for (const [when, elapsed, restart] of [['15 minutes later', 15 * 60_000], ['a day later', 24 * 3600_000], ['two days later, after a restart', 48 * 3600_000, true]]) {
      w.clock.now = () => start + elapsed;
      if (restart) await w.restart();
      assert.equal((await anchor()).status, 'indeterminate', when);
      assert.deepEqual([await seen(), w.node.confirms.length], [expected, confirms], when);
      const readback = await w.session.transport.binding({ phase: 'readback', address: from, hash });
      assert.deepEqual([readback.disposition, Object.hasOwn(readback, 'tries')], ['pending', false], when);
    }
    assert.equal(new Set(w.node.broadcasts.map(tx => JSON.stringify(tx))).size, 1, 'the same signed bytes');
  });
}

// A send whose confirmation was acknowledged and whose process died before its broadcast intent was written, restarted once
// over the same journal under the approved record, with its retained operation registered for one explicit reopen. Stop reads
// are counted from the reopen on; `replaceAt` replaces the live connection at that read.
async function retainedReopenWorld(t, replaceAt) {
  let cut = true;
  const first = await finalizedWorld(t, { journalWrap: journal => ({ ...journal, appendUnderLock: async (lane, key, record) => {
    if (cut && record.state === 'dispatch-started') { cut = false; throw new Error('TEST-before-broadcast-intent'); }
    return journal.appendUnderLock(lane, key, record);
  } }) });
  await first.build(); await first.send();
  assert.equal(first.node.broadcasts.length, 0);
  const next = await first.restart(), records = await next.records();
  const signed = records.find(record => record.state === 'signed' && record.bytes), restored = records.find(record => record.state === 'confirm-acknowledged');
  const tx = JSON.parse(Buffer.from(signed.bytes, 'base64').toString()), wallet = await signingWallet(next);
  const reads = { counting: false, count: 0, beforeBroadcast: null };
  next.state.onStop = () => { if (reads.counting && ++reads.count === replaceAt) next.owner.replaceConnection(); };
  next.node.intercept = row => { if (row.body?.params?.[0]?.extra === 'broadcastTx') reads.beforeBroadcast ??= reads.count; };
  const capability = next.session.withheldReopen.register({ operationId: signed.operationId, lane: signed.lane, hash: tx.hash, operationClass: 'job-resume', currentAuthorization: () => true });
  const reopen = () => { reads.counting = true; return settled(next.session.withheldReopen.reopen({ capability, signRpc: async message => wallet.signBytes(Buffer.from(message)).toString('hex') })); };
  return { next, signed, restored, tx, reads, reopen, confirms: next.node.confirms.length };
}

test('the explicit withheld reopen refuses a changed live connection after restart with retained bytes and zero transmissions', async t => {
  // The control: the same cut, restart and entry with no replacement sends the retained bytes once, answered from the retained confirmation.
  const control = await retainedReopenWorld(t, null), sent = await control.reopen();
  assert.equal(sent.error, undefined, 'the unchanged control is sent');
  assert.equal(control.next.node.broadcasts.length, 1, 'the unchanged control broadcasts once');
  assert.equal(control.next.node.confirms.length, control.confirms, 'the retained confirmation answers it; the node is not asked again');
  assert.equal(canonicalize(control.next.node.applied.get(control.tx.hash)), canonicalize(control.restored.confirmation.response.data.transaction));
  assert.notEqual(control.reads.beforeBroadcast, null);

  // The live connection is replaced at the last stop read before the broadcast, after the session was built over the approved record.
  const w = await retainedReopenWorld(t, control.reads.beforeBroadcast), refused = await w.reopen();
  assert.equal(w.next.node.calls.filter(row => row.body?.params?.[0]?.extra === 'broadcastTx').length, 0, 'transmissions after the live connection changed at the final check');
  assert.equal(refused.error?.code, 'tp1_local_binding_changed', 'the reopen was invoked and refused at its final check');
  assert.equal(w.reads.count >= control.reads.beforeBroadcast, true, 'the replacement happened at the last send check');
  assert.equal(w.next.node.confirms.length, w.confirms, 'the reopen asked the node for no confirmation');
  const records = await w.next.records();
  assert.equal(records.find(record => record.state === 'signed' && record.bytes).bytes, w.signed.bytes, 'the retained signed bytes are unchanged');
  assert.ok(records.some(record => record.state === 'dispatch-started'), 'the reopen started its dispatch');
  assert.ok(records.some(record => record.state === 'dispatch-withheld'), 'the dispatch is recorded withheld');
  assert.deepEqual(w.next.node.broadcasts, []);
});
