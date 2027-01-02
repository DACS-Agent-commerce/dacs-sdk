import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/wire-client-fixture.mjs';
import { BOUND_PIN_VERSION, NOW, openPaymentRelay, sendPayment, signPayment } from './helpers/native-payment-relay.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { interruptedClose } from '../src/wallet/native-dispatch-history.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
let connections = 0;

async function interruptedPayment(t, last, cut) {
  const wallet = createEphemeralWallet();
  let signs = 0;
  const w = await retainedLaneWorld(t, standIns, {
    fileBacked: true, pinVersion: BOUND_PIN_VERSION,
    buyerWallet: { ...wallet, signHex(message) { signs++; return wallet.signHex(message); } },
  });
  const connectionId = `TEST-interrupted-${++connections}`;
  w.native.context.connectionId = connectionId;
  const p = await w.issue('TEST-reply', { createNonce: 1, deadline: NOW + 1_800_000 });
  const request = await signPayment(w, p, { change: { reference_block: 100 } });
  const { address, hash, tx } = request;
  const lane = nativeWalletLaneKey(w.native.source.pins, address), intent = `devnet/native-transfer/${hash}`;
  const rows = () => Promise.all([w.durable.get(lane), w.durable.get(intent)]);

  // Stop after the durable refusal, before it can replace the broadcast rows with failed rows.
  let stopped = false;
  const relay = openPaymentRelay({ ...w.durable, async putPaymentPair(wallet, key, row, expected) {
    if (stopped && key === intent && row.failure?.withheld) throw new Error('TEST-stop-after-refusal');
    await w.durable.putPaymentPair(wallet, key, row, expected);
  } }, {
    nonce: () => 1, stopped: () => stopped,
    onWrite(key, row) {
      if (last === 'dispatch-withheld' && key === intent && row.stage === 'broadcast-started') stopped = true;
    },
    broadcastReply() { throw new Error('TEST-no-reply'); },
  });
  try {
    await assert.rejects(sendPayment(relay, request), last === 'dispatch-withheld' ? { code: 'writes_stopped' } : /request failed/);
  } finally { await relay.transport.close(); }
  const before = signs;
  function noRetry() {
    assert.equal(signs, before);
    assert.deepEqual(relay.confirms, [hash]);
    assert.deepEqual(relay.broadcasts, last === 'dispatch-withheld' ? [] : [hash]);
    assert.equal(w.sends(), 0);
  }

  const chain = createReferenceBlockNode({ reviewed: true, address, signHex: w.wallet.signHex, notFoundMode: '404' });
  chain.number = 1;
  const blocks = new Set();
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) {
      blocks.add(data.blockNumber);
      answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
    }
    return Response.json(answer);
  };
  const read = () => w.recheck(p);
  const cancel = () => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
  assert.equal((await read()).verification.outcome, 'awaiting_inclusion');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);

  // Reproduce the legacy intent-only commit at the requested step of the real close.
  const { put, putPaymentPair } = w.native.journal;
  let interrupted = false;
  w.native.journal.putPaymentPair = async (wallet, key, row, expected) => {
    if (!interrupted && key === intent && (cut === 'mark' ? row.closing?.block === null : row.closing?.block?.number === 111)) {
      await put(key, row);
      interrupted = true;
    }
    if (interrupted) throw new Error('TEST-stop-before-lane');
    await putPaymentPair(wallet, key, row, expected);
  };
  chain.later(11);
  assert.equal((await read()).verification.outcome, 'awaiting_inclusion');
  assert.equal(interrupted, true);
  noRetry();
  await w.restart();
  w.native.context.connectionId = connectionId;

  const records = await createEffectHistory({ journal: w.durable }).readLane({ lane });
  assert.equal(records.at(-1).state, last);
  const [older, saved] = await rows();
  assert.notDeepEqual(older, saved);
  assert.equal(interruptedClose(older, saved, w.native.source.pins, p.expectedNonce), true);
  assert.deepEqual(older.signedTransaction, tx);
  assert.equal(older.stage, 'broadcast-started');
  assert.equal(older.failure, undefined);
  const mark = { stage: older.stage, block: null };
  const block = { number: 111, hash: chain.blockHash(111) };
  assert.deepEqual(older.closing, cut === 'mark' ? undefined : mark);
  assert.equal(older.storageWriteReferenceBlock, cut === 'mark' ? undefined : 100);
  assert.deepEqual(saved.closing.block, cut === 'mark' ? null : block);
  assert.equal(saved.closing.stage, older.stage);
  assert.equal(saved.storageWriteReferenceBlock, 100);

  async function held() {
    assert.equal((await read()).verification.outcome, 'awaiting_inclusion');
    assert.equal(w.operation(p).status, 'broadcast_reported');
    const [current, copy] = await rows();
    assert.deepEqual(current, copy);
    assert.equal(current.hash, hash);
    assert.deepEqual(current.closing.block, block);
    assert.equal(current.stage, 'broadcast-started');
    assert.equal(current.failure, undefined);
    noRetry();
  }
  async function advance(head) {
    // A mark still needs to choose its closing block. Keep the same head until it does.
    if (cut === 'mark') await held();
    chain.later(head - chain.head);
    assert.equal(chain.head, head);
  }
  return { w, p, hash, tx, block, chain, blocks, lane, rows, read, cancel, noRetry, held, advance };
}

for (const last of ['dispatch-unknown', 'dispatch-withheld']) {
  for (const cut of ['mark', 'block']) {
    const prefix = `${last} interrupted at closing ${cut}`;

    test(`${prefix} ends only with the full window and permits the next purchase`, async t => {
      const { w, p, hash, blocks, rows, read, cancel, noRetry, advance } = await interruptedPayment(t, last, cut);
      await advance(127);
      blocks.clear();
      assert.equal((await read()).verification.outcome, 'never_executed');
      for (let height = 100; height <= 127; height++) assert.ok(blocks.has(height), `missing block ${height}`);
      const [closed, ended] = await rows();
      assert.deepEqual(closed, ended);
      assert.deepEqual([closed.hash, closed.stage, closed.failure.blockNumber, closed.failure.nonceFence], [hash, 'failed', 111, 1]);
      assert.equal((await cancel()).cancelled, true);
      assert.equal(w.operation(p).status, 'cancelled');
      noRetry();
      const next = await w.issue('TEST-next', { createNonce: 2 });
      assert.notEqual(next.operationId, p.operationId);
      assert.equal(w.operation(next).status, 'payment_handoff');
    });

    test(`${prefix} stays held one block short`, async t => {
      const { advance, held, cancel, noRetry } = await interruptedPayment(t, last, cut);
      await advance(126);
      await held();
      await assert.rejects(cancel(), { code: 'invalid_state' });
      noRetry();
    });

    test(`${prefix} holds an inclusion after the history read and verifies it on the next read`, async t => {
      const { w, p, hash, tx, block, chain, rows, read, cancel, noRetry, advance } = await interruptedPayment(t, last, cut);
      await advance(127);
      const readNode = w.readNode;
      let history = false, included = false;
      w.readNode = async (message, data) => {
        if (history && !included && message === 'getTransactionStatus' && data.hash === hash) {
          chain.record(tx, 'confirmed', 108);
          chain.number = w.chainNonce = p.expectedNonce;
          included = true;
        }
        const reply = await readNode(message, data);
        if (message === 'getTransactionHistory') history = true;
        return reply;
      };
      // The last status names the inclusion, so the same read takes it.
      let verified;
      if (cut === 'mark') {
        verified = await read();
        assert.equal(verified.verification.outcome, 'verified');
        assert.equal(w.operation(p).status, 'settled_verified');
      } else {
        await assert.rejects(read(), { code: 'payment_recovery_uncertain' });
        assert.equal(w.operation(p).status, 'broadcast_reported');
      }
      for (const row of await rows()) assert.deepEqual([row.hash, row.failure, row.closing.block], [hash, undefined, block]);
      assert.equal(included, true);
      noRetry();
      w.readNode = readNode;
      await assert.rejects(cancel(), { code: 'invalid_state' });
      await assert.rejects(w.handOff('TEST-blocked', { createNonce: p.expectedNonce }), { code: cut === 'mark' ? 'open_paid_order' : 'unresolved_payment' });
      const next = await read();
      assert.equal(next.operation.status, 'settled_verified');
      const { operation, verification } = verified ?? next;
      assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['settled_verified', 'verified', hash]);
      const [observed, copy] = await rows();
      assert.deepEqual(observed, copy);
      assert.equal(observed.stage, 'observed');
      noRetry();
    });

    for (const difference of ['height', 'signature']) {
      test(`${prefix} stays held with a different ${difference}`, async t => {
        const { w, tx, chain, lane, rows, read, cancel, noRetry } = await interruptedPayment(t, last, cut);
        const [older, saved] = await rows();
        const other = difference === 'height' ? { ...older, storageWriteReferenceBlock: 99 }
          : { ...older, signedTransaction: { ...tx, signature: { ...tx.signature, data: createEphemeralWallet().signHex(tx.hash) } } };
        await w.durable.put(lane, other);
        assert.deepEqual(await rows(), [other, saved]);
        chain.later(16);
        assert.equal((await read()).verification.outcome, 'awaiting_inclusion');
        assert.deepEqual(await rows(), [other, saved]);
        await assert.rejects(cancel(), { code: 'invalid_state' });
        noRetry();
      });
    }
  }
}
