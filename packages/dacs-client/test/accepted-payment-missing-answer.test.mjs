import { BOUND_PIN_VERSION, NOW, openPaymentRelay } from './helpers/native-payment-relay.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { walletPaymentContent } from './helpers/signed-transfer.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { createDevnetAgreementWalletTransport, createSdkWalletSession } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const origin = 'https://wallet.test';
let connections = 0;

// The SDK adapter uses the buyer's ephemeral key and routes every call through the Agreement relay.
// The wallet session itself handles approval, the signature lease, confirmation, broadcast and readback.
async function openWallet(w, relay, chain, signed) {
  const { address, signHex } = w.wallet, { transport } = relay;
  let tick = NOW;
  const stamp = () => tick++;
  const signature = message => ({ type: 'ed25519', data: signHex(message).slice(2) });
  const execute = (extra, data) => {
    const identity = 'ed25519:' + address, timestamp = String(stamp());
    return transport.rpc({ method: 'execute', params: [{ extra, data }] },
      { identity, timestamp, signature: signature(sha256Hex(identity + ':' + timestamp)).data });
  };
  class TestDemos {
    newMnemonic() { return 'TEST stand-in'; }
    async connectWallet() {}
    getAddress() { return address; }
    disconnect() {}
    async connect(url) { this.rpc_url = url; }
    async signMessage(message) { return signature(message); }
    async nodeCall(message, data) {
      return (await transport.rpc({ method: 'nodeCall', params: [{ message, data }] }, {})).response;
    }
    async sign(tx, { finalContent }) {
      const content = { ...walletPaymentContent(tx.content), reference_block: chain.head };
      finalContent(content);
      const hash = sha256Hex(JSON.stringify(content));
      signed.push(hash);
      return { content, signature: signature(hash), hash, status: '', blockNumber: null };
    }
    confirm(tx) { return execute('confirmTx', tx); }
    broadcast(confirmation) { return execute('broadcastTx', confirmation); }
  }
  const wallet = createSdkWalletSession({ DemosCtor: TestDemos, approve: async () => true, stamp,
    anchorJournal: w.durable, relayOrigin: origin,
    transactionTransport: createDevnetAgreementWalletTransport(transport.profile(origin), { relayOrigin: origin }),
    bindingRelay: async (body, headers) => Response.json(await transport.walletBinding(body, headers)) });
  await wallet.create();
  return wallet;
}

async function acceptedWithoutAnswer(t) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const issue = createNonce => w.issue('TEST-payment-' + createNonce, { createNonce, deadline: NOW + 1_800_000 });
  const first = await issue(1), { address } = w.wallet;
  const chain = createReferenceBlockNode({ address, notFoundMode: '404', reviewed: true });
  chain.number = 1;
  const connectionId = `TEST-missing-answer-${++connections}`;
  const blocks = new Set(), relays = [], signed = [];
  let changeReply;
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) {
      blocks.add(data.blockNumber);
      answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
    }
    changeReply?.(message, data, answer);
    return Response.json(answer);
  };
  let wallet, relay;
  const open = async journal => {
    w.native.context.connectionId = connectionId;
    relay = openPaymentRelay(journal, { readNode: w.readNode, connectionId });
    relays.push(relay);
    wallet = await openWallet(w, relay, chain, signed);
  };
  const close = async () => { wallet.lock(); await relay.transport.close(); };
  const restart = async () => {
    await close();
    await w.restart();
    await open(w.durable);
  };
  const send = purchase => wallet.request({ method: 'sendTransaction', params: [w.coordinates.get(purchase.operationId).payload] });
  const checkSends = hashes => {
    assert.deepEqual(signed, hashes);
    assert.deepEqual(relays.flatMap(r => r.confirms), hashes);
    assert.deepEqual(relays.flatMap(r => r.broadcasts), hashes);
    assert.equal(w.sends(), 0);
  };
  // Leave the durable history at dispatch-started. All reopens use the unmodified journal.
  const journal = w.durable;
  await open({ ...journal, async appendUnderLock(lane, key, record) {
    if (record.state !== 'dispatch-acknowledged') await journal.appendUnderLock(lane, key, record);
  } });
  t.after(close);
  const sent = await send(first);
  assert.equal(sent.data?.status, 'broadcast_accepted', JSON.stringify(sent));
  const { hash, nonce } = sent.data;
  assert.equal(nonce, first.expectedNonce);
  checkSends([hash]);
  const lane = nativeWalletLaneKey(w.native.source.pins, address), intent = 'devnet/native-transfer/' + hash;
  const rows = () => Promise.all([w.durable.get(lane), w.durable.get(intent)]);
  const read = async () => {
    const result = await wallet.request({ method: 'readNativeTransfer', params: [{ hash }] });
    assert.equal(result.success, true, JSON.stringify(result));
    return result.data;
  };
  const pending = async () => {
    assert.deepEqual(await read(), { disposition: 'pending', hash, nonce, noResend: true });
    assert.deepEqual((await rows()).map(row => row.stage), ['broadcast-accepted', 'broadcast-accepted']);
    assert.equal((await send(first)).error?.code, 'outcome_unknown');
    checkSends([hash]);
  };
  chain.later(11);
  assert.equal((await w.recheck(first)).verification.outcome, 'awaiting_inclusion');
  await restart();
  const records = await createEffectHistory({ journal: w.durable }).readLane({ lane });
  assert.deepEqual(records.map(r => r.state), ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started']);
  assert.equal(w.coordinates.get(first.operationId).reportedTxHash, hash);
  for (const row of await rows()) {
    assert.equal(row.hash, hash);
    assert.equal(row.closing.block.number, 111);
    assert.equal(row.closing.build, '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a');
  }
  chain.later(15);
  await pending();
  blocks.clear();
  chain.later(1);
  const cancel = () => w.service.cancel({ accountId: w.accountId, operationId: first.operationId });
  const free = async () => assert.equal((await relay.transport.binding({ phase: 'bind', address })).pending, null);
  return { w, first, hash, nonce, lane, chain, blocks, rows, read, pending, cancel, restart, send, issue, checkSends, free,
    changeNode(fn) { changeReply = fn; } };
}

for (const reopen of [false, true]) {
  test('the full proof ends an accepted payment without its dispatch answer and the next payment goes once' + (reopen ? ' after another restart' : ''), async t => {
    const { w, first, hash, nonce, chain, blocks, rows, read, cancel, restart, send, issue, checkSends, free } = await acceptedWithoutAnswer(t);
    assert.deepEqual(await read(), { disposition: 'failed', hash, nonce, noResend: true, resolved: true, neverExecuted: true });
    for (let height = 100; height <= 127; height++) assert.ok(blocks.has(height), 'missing block ' + height);
    assert.deepEqual((await rows()).map(row => [row.hash, row.stage]), [[hash, 'failed'], [hash, 'failed']]);
    assert.equal((await w.recheck(first)).verification.outcome, 'never_executed');
    assert.equal((await cancel()).cancelled, true);
    await free();
    if (reopen) {
      await restart();
      await free();
    }
    assert.equal(w.operation(first).status, 'cancelled');
    assert.equal(w.history(first).filter(event => event.type === 'cancelled').length, 1);
    checkSends([hash]);
    chain.number = 2;
    const next = await issue(2);
    assert.notEqual(next.operationId, first.operationId);
    const sent = await send(next);
    assert.equal(sent.data?.status, 'broadcast_accepted', JSON.stringify(sent));
    assert.equal(sent.data.nonce, next.expectedNonce);
    assert.notEqual(sent.data.hash, hash);
    checkSends([hash, sent.data.hash]);
    await restart();
    const [current, ended] = await rows();
    assert.deepEqual([current.hash, current.stage, ended.hash, ended.stage], [sent.data.hash, 'broadcast-accepted', hash, 'failed']);
    assert.equal((await send(next)).error?.code, 'outcome_unknown');
    checkSends([hash, sent.data.hash]);
  });
}

for (const fault of ['another hash on the wallet row', 'an unknown node build', 'a missing block', 'the payment in the last block']) {
  test('an accepted payment without its dispatch answer stays held across restart with ' + fault, async t => {
    const { w, first, hash, lane, rows, pending, changeNode, cancel, checkSends } = await acceptedWithoutAnswer(t);
    let seen = false;
    if (fault === 'another hash on the wallet row') {
      const [row] = await rows();
      const other = sha256Hex('TEST-other-payment');
      assert.notEqual(other, hash);
      await w.durable.withWalletLock(lane, () => w.durable.put(lane, { ...row, hash: other }));
      assert.deepEqual((await rows()).map(r => r.hash), [other, hash]);
      seen = true;
    } else {
      changeNode((message, data, answer) => {
        if (fault === 'an unknown node build' && message === 'getNetworkInfo') answer.response.nodeVersion.version = '9.9.9';
        else if (fault === 'a missing block' && message === 'getBlockByNumber' && data.blockNumber === 118) answer.response = null;
        else if (fault === 'the payment in the last block' && message === 'getBlockByNumber' && data.blockNumber === 127) answer.response.content.ordered_transactions.push(hash);
        else return;
        seen = true;
      });
    }
    await pending();
    assert.equal(seen, true);
    await assert.rejects(cancel(), { code: 'invalid_state' });
    assert.equal(w.operation(first).status, 'broadcast_reported');
    assert.equal(w.history(first).some(event => event.type === 'cancelled'), false);
    checkSends([hash]);
  });
}
