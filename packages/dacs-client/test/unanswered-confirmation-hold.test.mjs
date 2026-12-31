// A payment that stops before its broadcast is saved: the answer to its confirmation is lost, or the wallet's process ends during the
// confirmation or just before the broadcast rows are saved. No case here sent a broadcast. The node answers normally again afterwards.
// Only the calls a buyer has are used: recheck, cancel, the next purchase. A payment whose confirmation was answered ends by the
// whole-window proof of its own signed bytes. One whose confirmation was never answered stays held far past every window.
import { BOUND_PIN_VERSION, NOW, confirmPayment, leasePayment, openPaymentRelay, releasePayment, sendPayment, signPayment } from './helpers/native-payment-relay.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

const CHILD = fileURLToPath(new URL('./fixtures/payment-relay-child.mjs', import.meta.url));
const RELAY_CLOCK = NOW - 30_000; // a lease of the stopped wallet process ends exactly at NOW
const SIGNED_AT = 100, CLOSING = SIGNED_AT + 11, END = CLOSING + 16;
const CONFIRMED = ['signed', 'confirm-started', 'confirm-acknowledged'];

// A wallet process that ends with SIGKILL as soon as the `nth` record of state `killAt` is saved.
function killedAt(killAt, nth = 1) {
  return async ({ w, request }) => {
    const child = spawnSync(process.execPath, [...process.execArgv, CHILD, JSON.stringify({ journalPath: w.journalPath, clock: RELAY_CLOCK, request, killAt, nth })],
      { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
    assert.equal(child.signal, 'SIGKILL', child.stdout + child.stderr);
  };
}
function unanswered(confirm) {
  return async ({ w, request }) => {
    const relay = openPaymentRelay(w.durable, { now: () => RELAY_CLOCK, nonce: () => 1, confirm });
    try {
      const lease = await leasePayment(relay, request);
      await assert.rejects(confirmPayment(relay, request));
      await releasePayment(relay, request, lease);
      assert.deepEqual([relay.confirms, relay.broadcasts], [[request.hash], []]);
    } finally { await relay.transport.close(); }
  };
}

const CASES = [
  { name: '(a) the answer to the confirmation is lost', stop: unanswered('lost'), states: ['signed', 'confirm-started', 'confirm-unknown'], reopens: true },
  { name: '(a) the node is silent on the confirmation', stop: unanswered('silent'), states: ['signed', 'confirm-started', 'confirm-unknown'], reopens: true },
  { name: '(b) the wallet restarts after confirm-started', stop: killedAt('confirm-started'), states: ['signed', 'confirm-started'], reopens: true },
  { name: '(c) the wallet restarts after the second signed', stop: killedAt('signed', 2), states: [...CONFIRMED, 'signed'], reopens: true, ends: true },
  { name: '(c) the wallet restarts after dispatch-started', stop: killedAt('dispatch-started'), states: [...CONFIRMED, 'signed', 'dispatch-started'], reopens: false, ends: true, closesAtHead: true },
];
// `closesAtHead`: a dispatch that started closes at the head of that moment, and one that never started at the end of its own window.

/** A purchase whose payment stopped as `stop` says, over a reopened journal and a node that answers every read normally. */
async function stopped(t, { stop, states }) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const p = await w.issue('TEST-payment', { createNonce: 1, deadline: NOW + 1_800_000 });
  const request = await signPayment(w, p, { clock: RELAY_CLOCK, change: { reference_block: SIGNED_AT } }), { hash, address } = request;
  await stop({ w, request });
  const connectionId = w.native.context.connectionId;
  const restart = async () => { await w.restart(); w.native.context.connectionId = connectionId; };
  await restart();
  const chain = createReferenceBlockNode({ address, signHex: w.wallet.signHex, notFoundMode: '404', head: SIGNED_AT });
  chain.number = 1;
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
    return Response.json(answer);
  };
  const lane = nativeWalletLaneKey(w.native.source.pins, address), intent = `devnet/native-transfer/${hash}`;
  const records = () => createEffectHistory({ journal: w.durable }).readLane({ lane });
  assert.deepEqual((await records()).map(({ state }) => state), states);
  assert.deepEqual([await w.durable.get(lane), await w.durable.get(intent)], [undefined, undefined], 'no broadcast row was saved');
  const answer = (call) => call().then(({ operation, verification, cancelled }) => ({ status: operation.status, ...(cancelled === undefined ? { outcome: verification.outcome } : { cancelled }) }),
    ({ code }) => ({ refused: code }));
  const withRelay = async (options, work) => {
    const relay = openPaymentRelay(w.durable, { nonce: () => 1, ...options });
    try { return { ...await work(relay), confirms: relay.confirms, broadcasts: relay.broadcasts }; } finally { await relay.transport.close(); }
  };
  const s = { w, p, chain, request, hash, lane, intent, records, restart,
    row: () => w.durable.get(intent),
    recheck: () => answer(() => w.recheck(p)),
    cancel: () => answer(() => w.service.cancel({ accountId: w.accountId, operationId: p.operationId })),
    next: () => w.handOff('TEST-blocked', { createNonce: 1 }).then(() => 'handed off', ({ code }) => code),
    // A relay whose host may ask for the reopen of these bytes.
    async reopen() {
      const grants = createReopenGrants(), scope = { operationId: (await records())[0].operationId, lane, hash };
      return withRelay({ reopenGrants: { consume: grants.consume } }, async ({ transport }) => ({
        status: (await transport.reopenEligibility(scope)).status,
        result: await transport.reopenWithheldBroadcast({ capability: grants.register(scope), signRpc: async (message) => w.wallet.signHex(message).slice(2) })
          .then((reply) => reply.result, ({ code }) => code),
      }));
    },
    // The wallet asks for the same signed payment again under a new lease.
    resend: () => withRelay({}, async (relay) => ({ result: await sendPayment(relay, request).then((reply) => reply.result, ({ code }) => code) })),
    // Nothing is confirmed or sent again, by either way.
    async assertClosed(code) {
      const [reopened, resent] = [await s.reopen(), await s.resend()];
      assert.deepEqual([reopened.confirms, reopened.broadcasts, resent.confirms, resent.broadcasts], [[], [], [], []]);
      assert.deepEqual([reopened.result, resent.result], code);
    },
    async assertHeld() {
      assert.notEqual((await s.cancel()).cancelled, true);
      assert.equal(await s.next(), 'unresolved_payment');
      assert.ok(!w.history(p).some(({ type }) => ['cancelled', 'settled_verified'].includes(type)));
      assert.equal(w.sends(), 0);
    },
    include(height) {
      chain.record(request.tx, 'confirmed', height);
      chain.number = w.chainNonce = 2;
    },
    assertPaidOnce() {
      assert.equal(w.operation(p).status, 'settled_verified');
      for (const type of ['payment_handoff', 'settled_verified']) assert.equal(w.history(p).filter((event) => event.type === type).length, 1);
      assert.equal(w.history(p).some(({ type }) => type === 'cancelled'), false);
      assert.equal(w.sends(), 0);
    } };
  return s;
}

const REFUSED = { refused: 'payment_recovery_uncertain' }, WAITING = { status: 'broadcast_reported', outcome: 'awaiting_inclusion' };
const ENDED = { status: 'payment_uncertain', outcome: 'never_executed' }, SETTLED = { status: 'settled_verified', outcome: 'verified' };

for (const entry of CASES.filter(({ ends }) => !ends)) {
  test(`${entry.name}: never included, the wallet stays held far past every window`, async (t) => {
    const s = await stopped(t, entry), { w, p, chain } = s;
    const say = (when, seen) => t.diagnostic(`${when}: ${JSON.stringify(seen)}`);
    // Without a hash: the end of the signed window, the end of the proof's window, and far past both, also over a restart.
    for (const [when, blocks] of [['closing height', 11], ['whole window', 16], ['1000 blocks later', 1000]]) {
      chain.later(blocks);
      const seen = { head: chain.head, recheck: await s.recheck(), cancel: await s.cancel(), next: await s.next() };
      say(when, seen);
      assert.deepEqual(seen, { head: chain.head, recheck: REFUSED, cancel: { status: 'payment_uncertain', cancelled: false }, next: 'unresolved_payment' });
      await s.restart();
    }
    // With the hash named by the wallet the chain is asked for it, and nothing ends either.
    await w.reportWalletError(p, s.hash);
    for (const blocks of [11, 16, 1000]) {
      chain.later(blocks);
      const seen = { head: chain.head, recheck: await s.recheck(), cancel: await s.cancel(), next: await s.next() };
      say('hash reported', seen);
      assert.deepEqual(seen, { head: chain.head, recheck: WAITING, cancel: { refused: 'invalid_state' }, next: 'unresolved_payment' });
      await s.restart();
    }
    assert.equal(await s.row(), undefined, 'no closing began');
    assert.deepEqual((await s.records()).map(({ state }) => state), entry.states);
    assert.equal(w.sends(), 0);
  });
}

for (const entry of CASES) {
  test(`${entry.name}: the reopen of the same bytes ${entry.reopens ? 'is a way out that sends them' : 'is refused'}`, async (t) => {
    const s = await stopped(t, entry), seen = await s.reopen();
    t.diagnostic(JSON.stringify(seen));
    assert.deepEqual(seen.broadcasts, entry.reopens ? [s.hash] : []);
    assert.deepEqual([seen.status, seen.result], entry.reopens ? ['never-transmitted', 200] : ['earlier-possible', 'outcome_unknown']);
  });

  test(`${entry.name}: a late inclusion settles the purchase as paid`, async (t) => {
    const s = await stopped(t, entry), { w, p, chain } = s;
    chain.later(5);
    assert.deepEqual(await s.recheck(), entry.ends ? WAITING : REFUSED);
    chain.makeBlock([s.request.tx]);
    w.chainNonce = 2;
    const { operation, verification } = await w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId });
    assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['settled_verified', 'verified', s.hash]);
    s.assertPaidOnce();
  });
}

for (const entry of CASES.filter(({ ends }) => ends)) {
  test(`${entry.name}: never included, it ends after the whole window over a restart at each saved step, and the wallet buys again`, async (t) => {
    const s = await stopped(t, entry), { w, p, chain, hash } = s;
    // One block short of the last one that can run the bytes: the hash is known, nothing is closed.
    chain.later(CLOSING - 1 - SIGNED_AT);
    assert.deepEqual(await s.recheck(), WAITING);
    assert.equal(await s.row(), undefined);
    await s.assertHeld();
    await s.restart();
    // The mark is saved and the closing block cannot be read.
    chain.later(1);
    const { readNode } = w;
    let heads = 0;
    w.readNode = (message, data) => (message === 'getLastBlockNumber' && ++heads > 1 ? Response.json({ result: 500, response: null, require_reply: false, extra: null }) : readNode(message, data));
    assert.deepEqual(await s.recheck(), WAITING);
    assert.deepEqual((await s.row()).closing, { block: null });
    w.readNode = readNode;
    await s.restart();
    await s.assertClosed(['outcome_unknown', 'outcome_unknown']);
    await s.assertHeld();
    // The closing block is saved. Its number does not move with a later head.
    assert.deepEqual(await s.recheck(), WAITING);
    const { closing, storageWriteReferenceBlock } = await s.row();
    assert.deepEqual([closing.block, storageWriteReferenceBlock], [{ number: CLOSING, hash: chain.blockHash(CLOSING) }, SIGNED_AT]);
    await s.restart();
    chain.later(END - 1 - CLOSING);
    assert.deepEqual(await s.recheck(), WAITING);
    assert.deepEqual((await s.row()).closing, closing);
    await s.assertHeld();
    await s.restart();
    // The whole window is read. The proof is saved, and only the cancel ends the purchase.
    chain.later(1);
    assert.deepEqual(await s.recheck(), ENDED);
    assert.deepEqual((await s.row()).failure, { blockNumber: CLOSING, nonceFence: 1 });
    assert.equal(await s.next(), 'unresolved_payment');
    await s.restart();
    await s.assertClosed(['outcome_unknown', 'outcome_unknown']);
    assert.deepEqual(await s.cancel(), { status: 'cancelled', cancelled: true });
    await s.restart();
    await s.assertClosed(['outcome_unknown', 'payment_cancelled']);
    assert.deepEqual(await s.cancel(), { refused: 'invalid_state' });
    assert.equal(w.history(p).filter(({ type }) => type === 'cancelled').length, 1);
    // The next purchase is handed over and its own payment is the only one that reaches the node.
    const next = await w.issue('TEST-next', { createNonce: 2 }), request = await signPayment(w, next, { change: { reference_block: chain.head } });
    const relay = openPaymentRelay(w.durable, { nonce: () => 2 });
    try { assert.equal((await sendPayment(relay, request)).result, 200); } finally { await relay.transport.close(); }
    assert.deepEqual([relay.confirms, relay.broadcasts], [[request.hash], [request.hash]]);
    assert.notEqual(request.hash, hash);
    assert.equal(w.sends(), 0);
  });

  for (const [where, height] of [['first', SIGNED_AT + 1], ['middle', CLOSING + 3], ['last', END]]) {
    test(`${entry.name}: included in the ${where} block of the window, it ends as paid`, async (t) => {
      const s = await stopped(t, entry), { chain } = s;
      chain.later(CLOSING - SIGNED_AT);
      assert.deepEqual(await s.recheck(), WAITING);
      assert.equal((await s.row()).closing.block.number, CLOSING);
      await s.restart();
      chain.later(END - CLOSING);
      s.include(height);
      // As for every payment closed without a broadcast row, the first recheck saves the inclusion on the row and the next one settles.
      assert.deepEqual(await s.recheck(), REFUSED);
      assert.equal((await s.row()).stage, 'observed');
      await s.assertHeld();
      assert.deepEqual(await s.recheck(), SETTLED);
      s.assertPaidOnce();
    });
  }

  test(`${entry.name}: an inclusion found after the proof and before the cancel ends it as paid`, async (t) => {
    const s = await stopped(t, entry), { chain } = s;
    chain.later(CLOSING - SIGNED_AT);
    assert.deepEqual(await s.recheck(), WAITING);
    chain.later(END - CLOSING);
    assert.deepEqual(await s.recheck(), ENDED);
    s.include(END);
    assert.notEqual((await s.cancel()).cancelled, true);
    s.assertPaidOnce();
  });

  for (const [what, status, body] of [
    ['pending', { result: 200, response: { state: 'pending' } }],
    ['dropped', { result: 200, response: { state: 'dropped' } }],
    ['failed', { result: 200, response: { state: 'failed', blockNumber: SIGNED_AT + 4 } }],
    ['an error', { result: 500, response: null }],
    ['unknown for the status and an error for the body', undefined, { result: 500, response: null }],
  ]) {
    test(`${entry.name}: held while the node answers ${what}`, async (t) => {
      const s = await stopped(t, entry), { w, chain, hash } = s;
      const answer = { extra: null, require_reply: false };
      const say = () => { chain.reply = (message, data) => (data?.hash !== hash ? undefined
        : message === 'getTransactionStatus' && status ? { ...status, ...answer } : message === 'getTxByHash' && body ? { ...body, ...answer } : undefined); };
      const heldNow = async () => {
        const seen = await s.recheck();
        t.diagnostic(`head ${chain.head}: ${JSON.stringify(seen)}`);
        assert.ok(!['never_executed', 'verified'].includes(seen.outcome));
        await s.assertHeld();
      };
      // From the first check on, and again once the closing block is saved.
      say();
      for (const blocks of [CLOSING - SIGNED_AT, END - CLOSING, 1000]) { chain.later(blocks); await heldNow(); await s.restart(); }
      assert.equal((await s.row())?.failure?.blockNumber, undefined, 'no end is saved');
      // A clear unknown status can save the closing block. The unclear answer then stops the proof itself.
      chain.reply = (message, data) => (message === 'getTxByHash' && data.hash === hash ? { result: 500, response: null, ...answer } : undefined);
      assert.deepEqual(await s.recheck(), WAITING);
      const saved = (await s.row()).closing.block.number;
      assert.ok(saved === CLOSING || (entry.closesAtHead && saved === chain.head));
      chain.later(END);
      say();
      await heldNow();
      chain.reply = () => undefined;
      await s.restart();
      assert.deepEqual(await s.recheck(), ENDED);
      assert.equal(w.sends(), 0);
    });
  }

  test(`${entry.name}: held while a block of the window lists it or cannot be read`, async (t) => {
    const s = await stopped(t, entry), { w, chain, hash } = s, { readNode } = w;
    chain.later(CLOSING - SIGNED_AT);
    assert.deepEqual(await s.recheck(), WAITING);
    chain.later(END - CLOSING);
    const row = await s.row();
    for (const [height, change] of [[SIGNED_AT, null], [CLOSING, null], [END, null], [SIGNED_AT + 1, hash], [END, hash]]) {
      w.readNode = async (message, data) => {
        const reply = await readNode(message, data);
        if (message !== 'getBlockByNumber' || data.blockNumber !== height) return reply;
        const answer = await reply.json();
        if (change === null) answer.response = null; else answer.response.content.ordered_transactions = [change];
        return Response.json(answer);
      };
      assert.notEqual((await s.recheck()).outcome, 'never_executed', `block ${height}`);
      assert.deepEqual(await s.row(), row);
      await s.assertHeld();
    }
    w.readNode = readNode;
    assert.deepEqual(await s.recheck(), ENDED);
  });

  // `spoil` changes one part of the saved history. Nothing closes then, however far the chain goes.
  const history = async ({ w }) => (await w.durable.entries()).filter(([key]) => key.startsWith('eb/'));
  const change = (state, edit) => async (s) => { const [key, record] = (await history(s)).findLast(([, row]) => row.state === state); await s.w.durable.put(key, edit(structuredClone(record))); };
  for (const [what, spoil] of [
    ['under another pin version', change('confirm-started', (row) => ({ ...row, pinVersion: 'TEST-other-pin' }))],
    ['with an unreadable signed record', change('signed', (row) => ({ ...row, bytes: 'TEST-unreadable' }))],
    ['with a refused confirmation', change('confirm-acknowledged', (row) => { row.confirmation.response.data.valid = false; return row; })],
    ['with a confirmation that names no height', change('confirm-acknowledged', (row) => { delete row.confirmation.response.data.reference_block; return row; })],
    ['with a later broadcast of unknown outcome', ({ w, request }) => w.recordPasses(request.tx, [['late', 'signed'], ['late', 'dispatch-started'], ['late', 'dispatch-unknown']])],
    ['with a record of another operation', ({ w, request }) => w.recordPasses(request.tx, [['late', 'signed']], { operationId: 'TEST-other' })],
    ['with a second signature for its number', async ({ w, p }) => w.recordPasses((await signPayment(w, p, { change: { reference_block: SIGNED_AT + 1 } })).tx, [['p1', 'signed']], { operationId: 'TEST-second' })],
  ]) {
    test(`${entry.name}: ${what} it stays held`, async (t) => {
      const s = await stopped(t, entry), { chain } = s;
      await spoil(s);
      await s.restart();
      for (const blocks of [CLOSING - SIGNED_AT, END - CLOSING, 1000]) {
        chain.later(blocks);
        const seen = await s.recheck();
        t.diagnostic(`head ${chain.head}: ${JSON.stringify(seen)}`);
        assert.notEqual(seen.outcome, 'never_executed');
        await s.assertHeld();
      }
      assert.equal(await s.row(), undefined);
    });
  }
}
