import { nodeDrop } from '../../../test/helpers/dropped-status.mjs';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { QUALIFIED_LEGACY_ROOM1_COMMIT, SAFETY_MARGIN_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';

// Supply the local deployment profile only to the window reader. The transport
// and its journal use the same testnet fixture for both profiles.
const selection = 'data:text/javascript,export let profile = {}; export const activeRig = () => profile';
const hook = registerHooks({ resolve(name, context, next) {
  if (name === '../util/network-selection.mjs' && context.parentURL?.endsWith('/reference-block-window.mjs')) {
    return { shortCircuit: true, url: selection };
  }
  return next(name, context);
} });
const { profile } = await import(selection);
const { boundedCreateWorld } = await import('./helpers/native-create-boundary.mjs');
const { JOB_IDS, NOW } = await import('./helpers/native-create-world.mjs');
const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');
hook.deregister();

async function withholdBroadcast(c, tx) {
  c.putFault = (_key, value) => {
    if (value?.stage === 'broadcast-started') c.stopped = true;
    return value?.stage === 'failed';
  };
  const lease = await c.world.lease();
  await assert.rejects(c.world.confirm(tx).then(confirmation => c.world.broadcast(lease, confirmation, tx.hash)), { code: 'writes_stopped' });
  c.stopped = false;
  c.putFault = null;
}

for (const legacy of [true, false]) test(legacy
  ? 'a qualified legacy CREATE can reopen at its signed height'
  : 'an unknown deployment retains the CREATE height limit', async t => {
  const commit = legacy ? QUALIFIED_LEGACY_ROOM1_COMMIT : 'e'.repeat(40);
  Object.assign(profile, { readOnly: false, deployment: { payload: { dirty: false, commit } } });
  const grants = createReopenGrants();
  let requests = 0;
  const stamps = { next: () => NOW + c.elapsedMs + ++requests };
  const c = await boundedCreateWorld(t, { reopenGrants: { consume: grants.consume }, stamps });
  const { wallet } = c.world;
  const chain = createReferenceBlockNode({ head: 5, room10: true, address: wallet.address, signHex: wallet.signHex });
  chain.reply = (message, data) => message === 'getBlockByNumber' && data.blockNumber === 0
    ? { result: 200, response: { number: 0, status: 'confirmed', hash: 'c'.repeat(64), content: { ordered_transactions: [] } }, require_reply: false, extra: null }
    : undefined;
  c.answer = (message, call) => ['confirmTx', 'broadcastTx'].includes(message) ? undefined
    : chain.handle({ method: 'nodeCall', params: [call] });
  c.referenceBlock = 5;
  const made = await c.world.makeCreate(JOB_IDS[0], 1);
  const tx = { ...made, ...signedTransaction(signedCreateContent(made.content, { referenceBlock: 5 }), wallet.signHex) };
  await withholdBroadcast(c, tx);
  c.elapsedMs = 86_400_000;
  if (!legacy) chain.head = 16;
  const [{ operationId }] = await c.records(tx);
  const capability = grants.register({ operationId, lane: c.world.laneKey, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => true });
  const result = c.world.capability.reopenWithheldBroadcast({ capability, signRpc: async message => wallet.signHex(message) });
  if (legacy) assert.equal((await result).result, 200);
  else await assert.rejects(result, { code: 'native_confirmation_required' });
  assert.equal(c.calls.broadcastTx, legacy ? 1 : 0);
});

const { releaseNetworkInfo } = await import('./helpers/network-info.mjs');
const reply = (response, extra = null, result = 200) => ({ result, response, extra, require_reply: false });
const gap = 600_000;

async function sendCommitment(t) {
  const c = await boundedCreateWorld(t, { networkInfoAnswer: releaseNetworkInfo });
  const { wallet } = c.world, made = await c.world.makeCreate(JOB_IDS[0], 1);
  const reads = [], transaction = t.mock.method(wallet, 'signHex'), rpc = t.mock.method(wallet, 'signText');
  c.nodeHook = message => { if (!['confirmTx', 'broadcastTx'].includes(message)) reads.push(message); };
  const tx = { ...made, ...signedTransaction(signedCreateContent(made.content, { referenceBlock: 1 }), wallet.signHex) };
  c.referenceBlock = 1;
  const lease = await c.world.lease();
  await c.world.broadcast(lease, await c.world.confirm(tx), tx.hash);
  assert.deepEqual(c.world.sent.broadcasts, [tx.hash]);
  c.nodeHook = null;
  return { c, tx, reads, transaction, rpc };
}

test('a normal seller commitment keeps the original read, signature and send counts', async t => {
  const { c, reads, transaction, rpc } = await sendCommitment(t);
  assert.deepEqual(reads, ['getBlockByNumber', 'getBlockByNumber', 'getBlockByNumber', 'getNetworkInfo', 'getBlockByNumber']);
  assert.equal(transaction.mock.callCount(), 1);
  assert.equal(rpc.mock.callCount(), 2);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

async function droppedCommitment(t) {
  const { c, tx } = await sendCommitment(t);
  const node = { head: 1, number: 0, build: '1.0.0-rc.33', status: { state: 'dropped' }, found: null };
  c.answer = message => {
    if (message === 'getNetworkInfo') return reply({ ...releaseNetworkInfo(), nodeVersion: { version: node.build } });
    if (message === 'getLastBlockNumber') return reply(node.head);
    if (message === 'getAddressNonce') return reply(node.number);
    if (message === 'getTransactionStatus') return reply(node.status);
    if (message === 'getTxByHash') return node.found ?? reply(null, { reason: 'not_found', checkedThroughBlock: node.head }, 404);
  };
  c.elapsedMs = gap;
  return { c, node, tx, recover: () => c.world.recover(tx) };
}

test('a dropped commitment waits for its saved due time and goes out once more with the same bytes', async t => {
  const { c, tx, recover } = await droppedCommitment(t);
  c.elapsedMs--;
  await recover();
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  c.elapsedMs++;
  const broadcasts = [];
  c.nodeHook = (message, call) => {
    if (message === 'broadcastTx') broadcasts.push(call.data.response.data.transaction);
  };
  assert.equal((await recover()).reason, 'sent_again');
  assert.deepEqual(broadcasts, [tx]);
  c.elapsedMs += 100 * gap;
  await recover();
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 });
});

for (const [change, mutate] of Object.entries({
  'the window ends': node => { node.head = 12; },
  'the build changes': node => { node.build = '0.9.8'; },
  'the connection changes': (_, c) => {
    const current = c.owner.getContext;
    c.owner.getContext = async () => ({ ...await current(), connectionId: 'TEST-reconnected' });
  },
  'the account number is used': node => { node.number = 1; },
  'the status becomes unknown': node => { node.status = { state: 'unknown' }; },
  'the transaction is found': node => { node.found = reply({ status: 'confirmed' }); },
  'the transaction index falls behind': node => { node.head = 2; node.found = reply(null, { reason: 'not_found', checkedThroughBlock: 1 }, 404); },
  'the lane row changes': async (_, c) => {
    const key = c.world.laneKey, row = await c.journal.get(key);
    await c.journal.put(key, { ...row, storageWriteResends: 1 });
  },
})) {
  test('a dropped commitment stays held when ' + change + ' at confirmation', async t => {
    const { c, node, tx, recover } = await droppedCommitment(t);
    c.nodeHook = message => message === 'confirmTx' ? mutate(node, c) : undefined;
    await recover();
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 });
    assert.deepEqual(c.world.sent.broadcasts, [tx.hash]);
  });
}

for (const fault of ['another artifact', 'a retired dispatch pin', 'a changed pin during lookup', 'unreadable history during lookup']) {
  test('a dropped commitment spends no try or RPC signature with ' + fault, async t => {
    const { c, tx } = await droppedCommitment(t);
    const entries = await c.journal.entries(), [key, signed] = entries.find(([, row]) => row.state === 'signed');
    const rows = async () => [await c.journal.get(c.world.laneKey), await c.journal.get('devnet/native-transfer/' + tx.hash)];
    const before = await rows();
    let signatures = 0, changed = false;
    if (fault === 'another artifact') {
      await c.history.append({ ...signed, artifactHash: 'a'.repeat(64), state: 'observed' });
    } else if (fault === 'a retired dispatch pin') {
      const [dispatch, started] = entries.find(([, row]) => row.state === 'dispatch-started');
      await c.journal.put(dispatch, { ...started, pinVersion: 'TEST-retired' });
    } else {
      c.nodeHook = async message => {
        if (message !== 'getTxByHash') return;
        if (fault === 'a changed pin during lookup') await c.journal.put(key, { ...signed, pinVersion: 'TEST-retired' });
        else await c.journal.put(key, { ...signed, state: 'TEST-unreadable' });
        changed = true;
      };
    }
    const result = await c.world.capability.recoverStorageWrite({
      signedTransaction: tx, signRpc: async message => { signatures++; return c.world.wallet.signHex(message); },
    });
    if (fault.endsWith('during lookup')) assert.equal(changed, true);
    assert.equal(result.reason, 'not_sent_again');
    assert.deepEqual(await rows(), before);
    assert.equal(signatures, 0);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  });
}

test('two zero counts with different send times keep a seller CREATE held across restart', async t => {
  const grants = createReopenGrants();
  const c = await boundedCreateWorld(t, { reopenGrants: { consume: grants.consume } });
  const { laneKey: lane, wallet } = c.world, made = await c.world.makeCreate(JOB_IDS[0], 1);
  const tx = { ...made, ...signedTransaction(signedCreateContent(made.content, { referenceBlock: 1 }), wallet.signHex) };
  c.referenceBlock = 1;
  await withholdBroadcast(c, tx);
  const [{ operationId }] = await c.records(tx), scope = { operationId, lane, hash: tx.hash };
  assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'never-transmitted');
  const capability = grants.register(scope);
  const row = await c.journal.get(lane);
  assert.deepEqual(row.storageWriteTries, { count: 0, lastAt: NOW });
  await c.journal.put(lane, { ...row, storageWriteTries: { count: 0, lastAt: NOW + 1 } });
  const before = await c.journal.entries();
  c.restart();
  c.elapsedMs = gap + 1;
  let signatures = 0;
  assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'unavailable');
  await assert.rejects(c.world.capability.reopenWithheldBroadcast({
    capability, signRpc: async () => { signatures++; },
  }), { code: 'outcome_unknown', eligibility: 'unavailable' });
  assert.equal((await c.world.recover(tx)).reason, 'not_sent_again');
  const held = await c.world.readback(tx.hash);
  assert.equal(held.disposition, 'pending');
  assert.deepEqual(held.tries, { count: 0, nextAt: null });
  assert.equal(signatures, 0);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });
  assert.deepEqual(await c.journal.entries(), before);
});

test('a five-member dropped commitment enforces the margin, allows at most one send per mark, and never signs again', async t => {
  // Inside safety margin (head + SAFETY_MARGIN_BLOCKS === end) refuses five-member drop; old form is unchanged.
  {
    const { c, node, tx, recover } = await droppedCommitment(t);
    node.head = 12 - SAFETY_MARGIN_BLOCKS; // signedAt=1, end=12, 7+5=12
    node.status = nodeDrop(node.head);
    assert.equal((await recover()).reason, 'write_not_clearly_unknown');
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
    assert.equal((await c.journal.get(c.world.laneKey)).closing, undefined);
    // Repeated five-member drop at same height still holds and signs nothing.
    assert.equal((await recover()).reason, 'write_not_clearly_unknown');
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
    assert.deepEqual(c.world.sent.broadcasts, [tx.hash]);
  }
  // Once per mark: crash after saving storageWriteResends blocks any second send across restart.
  {
    const { c, node, tx } = await droppedCommitment(t);
    const origSign = c.world.wallet.signHex.bind(c.world.wallet);
    const signTx = t.mock.method(c.world.wallet, 'signHex');
    const recoverOnly = () => c.world.capability.recoverStorageWrite({ signedTransaction: tx, signRpc: async m => origSign(m) });
    node.status = nodeDrop(node.head);
    c.putFault = (_key, value) => { if (value.storageWriteResends === 1) c.stopped = true; return false; };
    assert.equal((await recoverOnly()).reason, 'not_sent_again');
    c.stopped = false;
    c.putFault = null;
    c.restart();
    c.elapsedMs += 100 * gap;
    assert.equal((await recoverOnly()).reason, 'not_sent_again');
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 });
    assert.equal(signTx.mock.callCount(), 0);
    assert.equal((await c.journal.get(c.world.laneKey)).storageWriteResends, 1);
    assert.equal((await c.journal.get(c.world.laneKey)).closing, undefined);
  }
  // Failed confirmation after saving storageWriteTries consumes the mark and blocks immediate retry.
  {
    const { c, node, tx, recover } = await droppedCommitment(t);
    node.status = nodeDrop(node.head);
    c.nodeHook = message => { if (message === 'confirmTx') throw new Error('TEST-confirm-down'); };
    assert.equal((await recover()).reason, 'not_sent_again');
    c.nodeHook = null;
    assert.equal((await recover()).reason, 'resend_not_due');
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 });
    assert.equal((await c.journal.get(c.world.laneKey)).storageWriteTries.count, 1);
  }
  // Five-member drop alone and repeated leaves rows open/retained and sends exact bytes once.
  {
    const { c, node, tx } = await droppedCommitment(t);
    const origSign = c.world.wallet.signHex.bind(c.world.wallet);
    const signTx = t.mock.method(c.world.wallet, 'signHex');
    const recoverOnly = () => c.world.capability.recoverStorageWrite({ signedTransaction: tx, signRpc: async m => origSign(m) });
    node.status = nodeDrop(node.head);
    const broadcasts = [];
    c.nodeHook = (message, call) => { if (message === 'broadcastTx') broadcasts.push(call.data.response.data.transaction); };
    assert.equal((await recoverOnly()).reason, 'sent_again');
    assert.deepEqual(broadcasts, [tx]);
    c.elapsedMs += 100 * gap;
    assert.equal((await recoverOnly()).reason, 'not_sent_again');
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 });
    assert.equal(signTx.mock.callCount(), 0);
    const lane = await c.journal.get(c.world.laneKey);
    assert.equal(lane.closing, undefined);
    assert.equal(lane.hash, tx.hash);
  }
});
