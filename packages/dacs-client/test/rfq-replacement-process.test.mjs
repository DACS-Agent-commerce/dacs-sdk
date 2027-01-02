import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { world } from './helpers/rfq-payment-world.mjs';
import { CANCELLED, cancel, handed, lane } from './helpers/rfq-page-wallet.mjs';

const { paymentLane, PAYMENT_KEY_PREFIX } = await import('../src/wallet/payment-key-end.mjs');
const { cancelledPaymentsKey } = await import('../src/wallet/devnet-native-transport.mjs');

function buyer(t, file, path, jobId, cut) {
  const child = fork(new URL('./helpers/rfq-replacement-child.mjs', import.meta.url), [file, path, jobId, cut]);
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  const messages = [];
  child.on('message', data => messages.push(data));
  const exit = once(child, 'exit');
  const ready = () => Promise.race([once(child, 'message').then(([data]) => data),
    exit.then(([code, signal]) => assert.fail('buyer stopped before approval ' + (signal ?? code)))]);
  return { ready, start: () => child.send('go'), exit, messages };
}

for (const cut of ['answer', 'kill']) {
  test('Two approved buyers replace one cancellation across processes, winner ' + cut, { timeout: 240_000 }, async t => {
    const first = await world(t), { w, request } = await handed(first);
    await lane(first, w);
    assert.equal((await cancel(first, w)).cancelled, true);
    assert.deepEqual(await w.step('recover'), CANCELLED);
    const { content } = request.payload, { key } = paymentLane(w.source, content);
    const list = cancelledPaymentsKey(w.source.pins, content.from);
    const file = w.db.prepare('PRAGMA database_list').get().file;
    const buyers = [], orders = [];
    // Complete fixture setup before either process runs its payment. Startup checks all open orders.
    for (const job of ['01M5YKPJG0248H248H248H248M', '01M5YKPJG0248H248H248H248N']) {
      const b = buyer(t, file, w.composed.path, job, cut);
      assert.equal(await b.ready(), 'open');
      buyers.push(b);
    }
    for (const b of buyers) {
      const approved = b.ready();
      b.start();
      orders.push(await approved);
    }
    assert.equal(new Set([first.operationId, ...orders.map(o => o.id)]).size, 3);
    assert.notEqual(orders[0].challenge, orders[1].challenge);
    assert.notEqual(orders[0].approval, orders[1].approval);
    for (const { id, target } of orders) {
      assert.equal(w.ops.get(first.accountId, id).status, 'awaiting_approval');
      assert.deepEqual([target.payer, target.nonce, target.payee, target.amountOs],
        [content.from, content.nonce, content.to, content.amount]);
    }
    assert.equal((await w.source.journal.get(key)).operationId, first.operationId);
    for (const b of buyers) b.start();
    const exits = await Promise.all(buyers.map(b => b.exit));
    const { journal } = w.source;
    const rows = (await journal.entries()).filter(([name]) => name.startsWith(PAYMENT_KEY_PREFIX));
    assert.equal(rows.length, 1);
    const [[name, row]] = rows;
    assert.deepEqual([name, row.stage], [key, 'prepared']);
    const i = orders.findIndex(o => o.id === row.operationId);
    assert.notEqual(i, -1, JSON.stringify(exits));
    const held = orders[1 - i];
    assert.deepEqual(exits[1 - i], [0, null]);
    // A competing payer can time out taking the store lock, or observe the unresolved handoff.
    const loser = buyers[1 - i].messages.slice(2);
    assert.ok(['store', 'busy'].includes(loser[0]?.refused?.code), JSON.stringify(loser));
    assert.equal(held.holdOs, '4300000010');
    assert.deepEqual(loser, [{ refused: { ok: false, code: loser[0].refused.code },
      status: 'awaiting_approval', coords: null, holdOs: held.holdOs, asked: 0, sent: [0, 0, 0] }]);
    assert.deepEqual(exits[i], cut === 'kill' ? [null, 'SIGKILL'] : [0, null]);
    assert.deepEqual(buyers[i].messages.slice(2), cut === 'kill' ? [] : [{ winner: true, sent: [0, 0, 0] }]);
    const winner = w.ops.get(first.accountId, row.operationId);
    assert.equal(winner.status, 'payment_handoff');
    assert.equal(winner.state.protocol.nativePaymentLaneIssued, cut === 'kill' ? undefined : true);
    assert.equal(w.coordinates.get(winner.id).payloadHash, row.requestHash);
    assert.equal(w.coordinates.get(held.id), null);
    assert.equal(w.ops.get(first.accountId, held.id).status, 'awaiting_approval');
    assert.equal(w.read().status, 'cancelled');
    const history = await journal.get('devnet/closed-payment-key/' + first.operationId);
    assert.deepEqual([history.key, history.row.operationId, history.cancellation.operationId],
      [key, first.operationId, first.operationId]);
    assert.deepEqual((await journal.get(list)).transfers, []);
  });
}
