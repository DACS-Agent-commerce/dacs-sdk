import { BOUND_PIN_VERSION, NOW, confirmPayment, openPaymentRelay, releasePayment, signPayment } from './helpers/native-payment-relay.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import './helpers/wire-client-fixture.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

// The signed reference is 100. The last execution block is 111, followed by 11 window and 5 safety blocks.
const REFERENCE = 100, CLOSE = 111, END = 127;
const OTHER = 'a'.repeat(64);

async function confirmedPayment(t, permission, fault) {
  const wallet = createEphemeralWallet(), signatures = [], relays = [], reads = [], substitutions = [];
  const connectionId = 'TEST-row16-' + randomUUID();
  const chain = createReferenceBlockNode({ reviewed: true, address: wallet.address, signHex: wallet.signHex, head: REFERENCE, notFoundMode: '404' });
  const w = await retainedLaneWorld(t, standIns, {
    fileBacked: true, pinVersion: BOUND_PIN_VERSION,
    buyerWallet: { ...wallet, signHex(message) { signatures.push(message); return wallet.signHex(message); } },
    // Change only the hash on a real, completed wallet answer as it crosses into the purchase service.
    ownRpc: fault !== 'other hash', sourceMembers: source => ({
      rpc: source.rpc,
      async binding(request) {
        const answer = await source.binding(request);
        if (request.phase !== 'readback' || !answer.neverExecuted) return answer;
        substitutions.push(answer.hash);
        return { ...answer, hash: OTHER };
      },
    }),
  });
  w.native.context.connectionId = connectionId;
  const purchase = await w.handOff('TEST-row16', { createNonce: 1, deadline: NOW + 1_800_000 });
  const { operationId } = purchase, account = { accountId: w.accountId, operationId };
  chain.number = w.chainNonce;
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    reads.push({ message, ...data });
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) {
      answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
      if (fault === 'unread block' && data.blockNumber === 105) answer.response = null;
    }
    if (message === 'getNetworkInfo') {
      if (fault === 'unknown build') answer.response.nodeVersion.version = 'TEST-unknown';
      answer.response.nodeVersion.dirty = fault === 'dirty build';
    }
    return Response.json(answer);
  };

  // The same portal call must win the one-time guard before the wallet can sign. No intent or
  // dispatch record is planted. The node and the wallet share only the ordinary transport messages.
  async function pay({ operationId, token, key }, cut) {
    await w.service.nativePaymentLane({ operationId, token, key });
    const { from: address, expectedNonce: nonce, target: to, amountOs, payload } = w.coordinates.get(operationId);
    let clock = NOW, refuse = false;
    const relay = openPaymentRelay(w.durable, {
      now: () => clock, nonce: () => w.chainNonce,
      readNode(message, data) {
        // Only the check immediately before broadcast sees a different chain.
        if (refuse && message === 'getBlockByNumber' && data.blockNumber === 0) {
          return Response.json({ result: 200, response: { number: 0, status: 'confirmed', hash: OTHER, content: {} },
            require_reply: false, extra: null });
        }
      },
    });
    relays.push(relay);
    const { transport } = relay;
    try {
      const { binding } = await transport.binding({ phase: 'bind', address });
      const transfer = { nonce, to, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
      const { leaseId, expiresAt } = await transport.binding({ phase: 'signature', address, binding, transfer });
      try {
        const request = await signPayment(w, { operationId }, { change: { reference_block: chain.head } });
        const confirmation = await confirmPayment(relay, request);
        assert.equal(confirmation.response.data.valid, true);
        assert.deepEqual(confirmation.response.data.transaction, request.tx);
        assert.deepEqual(relay.confirms, [request.hash]);
        assert.ok(clock < expiresAt);
        if (cut === 'expired') clock = expiresAt;
        if (cut === 'refused') refuse = true;
        const permit = transport.binding({ phase: 'broadcast', address, leaseId, hash: request.hash });
        if (cut) {
          const code = refuse ? 'identity_mismatch' : 'network_binding_required';
          await assert.rejects(permit, { code });
          return { ...request, code };
        }
        await permit;
        const sent = await transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, request.headers.shift());
        assert.equal(sent.result, 200);
        return request;
      } finally { await releasePayment(relay, { address }, leaseId); }
    } finally { await transport.close(); }
  }

  const request = await pay(purchase, permission);
  const { address, hash, tx, code } = request;
  const lane = nativeWalletLaneKey(w.native.source.pins, address);
  const records = await createEffectHistory({ journal: w.durable }).readLane({ lane });
  assert.deepEqual(records.map(row => row.state), ['signed', 'confirm-started', 'confirm-acknowledged']);
  assert.deepEqual(records.at(-1).confirmation.response.data.transaction, tx);
  assert.equal(await w.durable.get('devnet/native-transfer/' + hash), undefined);
  const report = await w.service.reportWalletResult({ operationId, token: purchase.token, walletError: code, walletErrorCode: code });
  assert.equal(report.operation.status, 'payment_uncertain');

  const effects = (next = []) => {
    // RPC header signatures and purchase approvals sign different messages.
    const expected = [hash, ...next];
    assert.equal(relays.length, expected.length);
    assert.deepEqual(signatures.filter(message => expected.includes(message)), expected);
    assert.deepEqual(relays.flatMap(relay => relay.confirms), expected);
    assert.deepEqual(relays.flatMap(relay => relay.broadcasts), next);
    assert.equal(w.sends(), 0);
  };
  const restart = async () => {
    effects();
    await w.restart();
    w.native.context.connectionId = connectionId;
  };
  const read = async () => {
    try { return await w.native.source.binding({ phase: 'readback', address, hash }); }
    catch (error) {
      // Without a usable build the wallet can decline to save even the first closing mark.
      if (error.code !== 'not_issued' || !['unknown build', 'dirty build'].includes(fault)) throw error;
      return { disposition: error.code };
    }
  };
  const cancel = () => w.service.cancel(account);
  const recheck = async () => {
    try { return (await w.recheck(purchase)).verification?.outcome; }
    catch (error) {
      if (error.code !== 'payment_recovery_uncertain') throw error;
      return error.code;
    }
  };
  const held = async () => {
    const { status, terms } = w.operation(purchase), coords = w.coordinates.get(operationId);
    assert.ok(['payment_uncertain', 'broadcast_reported'].includes(status), status);
    assert.equal(coords.verifiedAt, null);
    assert.equal(coords.amountOs, terms.price.amountOs);
    assert.equal(coords.amountOs, tx.content.amount);
    assert.equal(w.history(purchase).filter(event => event.type === 'protocol_native_wallet_guard_issued').length, 1);
    assert.equal(w.history(purchase).some(event => ['cancelled', 'settled_verified'].includes(event.type)), false);
    if (status === 'broadcast_reported') await assert.rejects(cancel(), { code: 'invalid_state' });
    else assert.equal((await cancel()).cancelled, false);
    await assert.rejects(pay(purchase, permission), { code: 'native_payment_lane_held' });
    effects();
  };
  const blocked = async () => {
    await assert.rejects(w.handOff('TEST-blocked-' + chain.head, { createNonce: 1 }), { code: 'unresolved_payment' });
    effects();
  };
  effects();
  return { w, purchase, account, chain, reads, substitutions, hash, tx, restart, effects, read, recheck, cancel, held, blocked, pay };
}

function everyBlock(reads) {
  const heights = new Set(reads.filter(r => r.message === 'getBlockByNumber').map(r => r.blockNumber));
  for (let height = REFERENCE; height <= END; height++) assert.ok(heights.has(height), 'unread block ' + height);
}

async function startWindow(row) {
  row.chain.later(CLOSE - REFERENCE);
  const mark = await row.read();
  if (mark.disposition !== 'not_issued') {
    assert.equal(mark.disposition, 'pending');
    assert.equal(mark.hash, row.hash);
  }
  await row.restart();
  row.chain.later(END - CLOSE);
}

for (const permission of ['refused', 'expired']) {
  const label = 'broadcast permission ' + permission + ' after confirmation';

  test(label + ' keeps the amount and wallet held across retry and restart, even one block short', async t => {
    const row = await confirmedPayment(t, permission);
    await row.held();
    await row.restart();
    await row.held();
    await row.blocked();
    row.chain.later(CLOSE - REFERENCE);
    assert.equal((await row.read()).disposition, 'pending');
    row.chain.later(END - CLOSE - 1);
    assert.equal(row.chain.head, END - 1);
    assert.equal((await row.read()).disposition, 'pending');
    assert.notEqual(await row.recheck(), 'never_executed');
    await row.held();
    await row.blocked();
  });

  test(label + ' can be resolved by the buyer without supplying a hash or driving wallet recovery separately', async t => {
    const row = await confirmedPayment(t, permission);
    row.chain.later(CLOSE - REFERENCE);
    const first = await row.recheck();
    assert.notEqual(first, 'never_executed');
    await row.held();
    await row.restart();
    row.chain.later(END - CLOSE);
    const outcome = await row.recheck();
    const ended = await row.cancel();
    row.effects();
    assert.deepEqual({ outcome, cancelled: ended.cancelled }, { outcome: 'never_executed', cancelled: true },
      'buyer rechecks returned ' + first + ' then ' + outcome + ', cancelled=' + ended.cancelled);
    everyBlock(row.reads);
  });

  test(label + ' lets the buyer end the order on the exact full proof and pay the next order once', async t => {
    const row = await confirmedPayment(t, permission);
    const { w, purchase, chain, hash } = row;
    await startWindow(row);
    const proof = await row.read();
    assert.deepEqual(proof, { disposition: 'failed', hash, nonce: row.tx.content.nonce,
      noResend: true, resolved: true, neverExecuted: true });
    everyBlock(row.reads);
    const outcome = await row.recheck();
    const ended = await row.cancel().catch(error => {
      if (error.code !== 'invalid_state') throw error;
      return { cancelled: false };
    });
    row.effects();
    if (!ended.cancelled) await row.blocked();
    assert.deepEqual({ outcome, cancelled: ended.cancelled, status: w.operation(purchase).status },
      { outcome: 'never_executed', cancelled: true, status: 'cancelled' });
    const cancellations = w.history(purchase).filter(event => event.type === 'cancelled');
    assert.deepEqual(cancellations.map(event => event.data.txHash), [hash]);
    assert.equal(w.coordinates.get(purchase.operationId).verifiedAt, null);
    await row.restart();
    const next = await w.handOff('TEST-next', { createNonce: 2 });
    chain.number = w.chainNonce;
    const paid = await row.pay(next);
    assert.notEqual(paid.hash, hash);
    row.effects([paid.hash]);
  });

  for (const fault of ['other hash', 'unread block', 'unknown build']) {
    test(label + ' stays held with ' + fault, async t => {
      const row = await confirmedPayment(t, permission, fault);
      const { w, purchase, reads, substitutions } = row;
      await startWindow(row);
      const proof = await row.read();
      const outcome = await row.recheck();
      await row.held();
      await row.blocked();
      assert.notEqual(outcome, 'never_executed');
      if (fault === 'other hash') {
        assert.equal(proof.neverExecuted, true);
        everyBlock(reads);
        assert.ok(substitutions.includes(row.hash), 'the purchase must inspect the wallet answer');
        assert.notEqual(w.coordinates.get(purchase.operationId).reportedTxHash, OTHER);
      } else {
        assert.ok(reads.some(r => r.message === 'getNetworkInfo'));
        if (fault === 'unread block') assert.ok(reads.some(r => r.message === 'getBlockByNumber' && r.blockNumber === 105));
        assert.notEqual(proof.neverExecuted, true, 'the wallet must not release this payment');
      }
    });
  }

  test(label + ' still lets readback find a late inclusion and count the payment once', async t => {
    const row = await confirmedPayment(t, permission);
    const { w, purchase, account, chain, hash, tx } = row;
    await row.held();
    await row.restart();
    chain.later(8);
    chain.record(tx, 'confirmed', chain.head);
    chain.number = w.chainNonce = tx.content.nonce;
    const observed = await w.service.verifyDealPassive({ ...account, stage: 'payment' });
    assert.equal(observed.status, 'verified');
    assert.equal(observed.evidence.txHash, hash);
    assert.ok(row.reads.some(r => r.message === 'getTxByHash' && r.hash === hash));
    assert.equal(w.coordinates.get(purchase.operationId).verifiedAt, null);
    await row.restart();
    const { operation, verification } = await w.service.settleRetainedPayment(account);
    assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['settled_verified', 'verified', hash]);
    assert.equal(w.coordinates.get(purchase.operationId).reportedTxHash, hash);
    await assert.rejects(row.cancel(), { code: 'invalid_state' });
    assert.equal(w.history(purchase).filter(event => event.type === 'settled_verified').length, 1);
    assert.equal(w.history(purchase).some(event => event.type === 'cancelled'), false);
    row.effects();
  });
}
