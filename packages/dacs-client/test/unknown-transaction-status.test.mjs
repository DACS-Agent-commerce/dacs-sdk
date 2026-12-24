// Unknown transaction status envelope handling across the native transport wait,
// readback, passive transfer readers, and read-only issued transfer observation.
import { BOUND_PIN_VERSION, writingBoundary } from './helpers/transport-boundary.mjs';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { networkInfo } from './helpers/network-info.mjs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { createDemosChainReader } from '../src/dacs/chain.mjs';
import { observeTransferReadOnly } from '../src/devnet-demo/issued-readback.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';
import { createDevnetNativeTransport, DEVNET_NATIVE_BINDING_PATH } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { isDacsProof } from '../src/wallet/node-signing-inputs.mjs';
import { createDevnetNativeWalletTransport, createSdkWalletSession } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { HASH, NOW, PAYEE, passiveNativeWorld } from './helpers/passive-native-world.mjs';

const OWNER = 'TEST-native-owner', ORIGIN = 'https://wallet.test';
const PINS = { network: 'testnet', chainIdentity: 'c'.repeat(64), pinVersion: BOUND_PIN_VERSION, endpoint: 'https://rpc.invalid/', transportAuthority: OWNER };
const CONTEXT = { network: PINS.network, endpoint: PINS.endpoint, transportAuthority: OWNER, connectionId: 'TEST-connection' };
const sha = (v) => createHash('sha256').update(v).digest('hex');
const ok = (response) => ({ result: 200, response, require_reply: false, extra: null });
const jsonResponse = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const olderUnknown = () => ({ result: 200, response: { state: 'unknown' }, extra: '', require_reply: false });
const currentUnknown = (checkedThroughBlock = 5) => ({
  result: 404,
  response: { state: 'unknown', checkedThroughBlock },
  extra: { reason: 'not_found' },
  require_reply: false,
});

const nearMisses = (height = 5) => [
  ['extra member', { ...currentUnknown(height), unexpected: true }],
  ['checkedThroughBlock as text', currentUnknown(String(height))],
  ['negative checkedThroughBlock', currentUnknown(-1)],
  ['another reason', { ...currentUnknown(height), extra: { reason: 'other' } }],
  ['result 200 with checkedThroughBlock', { result: 200, response: { state: 'unknown', checkedThroughBlock: height }, extra: '', require_reply: false }],
  ['result 404 with null', { result: 404, response: null, extra: { reason: 'not_found' }, require_reply: false }],
];

async function transportWorld(t, { inclusionWaitMs = 0, statusResponder } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'unknown-status-transport-')), path = join(dir, 'journal.sqlite');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const address = '0x' + Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const signText = (m) => sign(null, Buffer.from(m, 'utf8'), privateKey).toString('hex');
  let stamp = Date.now() + 60_000, clock = 0;
  const sdkAuth = () => {
    const identity = `ed25519:${address}`, timestamp = String(stamp++);
    return { identity, timestamp, signature: signText(sha(`${identity}:${timestamp}`)) };
  };
  const node = { nonce: 0, broadcasts: [], statusPolls: 0, applied: new Map(), statusAnswer: statusResponder };
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body), call = body.params[0];
    if (body.method === 'nodeCall') {
      const { message, data } = call;
      if (message === 'getBlockByNumber') {
        return jsonResponse(ok(data.blockNumber === 0
          ? { number: 0, status: 'confirmed', hash: PINS.chainIdentity, content: {} }
          : { number: data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [...node.applied.keys()] } }));
      }
      if (message === 'getAddressNonce') return jsonResponse(ok(node.nonce));
      if (message === 'getNetworkInfo') return jsonResponse(ok(networkInfo()));
      if (message === 'getNetworkParameters') return jsonResponse(ok({ networkFee: 1, rpcFee: 1, additionalFee: 0 }));
      if (message === 'getTransactionStatus') {
        node.statusPolls += 1;
        const custom = node.statusAnswer?.(node.statusPolls, data.hash, node);
        if (custom !== undefined) return jsonResponse(custom);
        return jsonResponse(node.applied.has(data.hash) ? ok({ state: 'included', blockNumber: 1 }) : currentUnknown(1));
      }
      if (message === 'getTxByHash') {
        return jsonResponse(node.applied.has(data.hash)
          ? ok(nodeTransactionAnswer(node.applied.get(data.hash), { blockNumber: 1 }))
          : { result: 400, response: 'error', require_reply: false, extra: null });
      }
      throw new Error(`unexpected node read ${message}`);
    }
    if (call.extra === 'confirmTx') return jsonResponse(ok({ data: { valid: true, gas_operation: null, transaction: call.data } }));
    const tx = call.data.response.data.transaction;
    node.broadcasts.push(tx.hash);
    node.applied.set(tx.hash, structuredClone(tx));
    node.nonce = tx.content.nonce;
    return jsonResponse({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: tx.hash, disposition: 'mempool' } });
  };

  const journal = openDurableWalletJournal({ path, mode: 'create' });
  const transportOwner = { getContext: () => ({ ...CONTEXT }), acquireConnectionFence: () => ({ context: { ...CONTEXT }, release() {} }) };
  const transport = createDevnetNativeTransport({
    expected: PINS,
    journal,
    fetchImpl,
    inclusionWaitMs,
    inclusionPollMs: 1,
    monotonicNow: () => clock,
    sleep: async (ms) => { clock += ms; },
    boundary: writingBoundary({ owner: transportOwner, journal }),
    transportOwner,
  });
  const saved = { location: globalThis.location, fetch: globalThis.fetch };
  globalThis.location = new URL(ORIGIN + '/');
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).pathname, DEVNET_NATIVE_BINDING_PATH);
    await new Promise((resolve) => setTimeout(resolve, 2));
    try { return Response.json(await transport.walletBinding(JSON.parse(init.body), init.headers)); }
    catch (error) { return Response.json({ error: error.code ?? 'internal_error' }, { status: 409 }); }
  };
  t.after(async () => { Object.assign(globalThis, saved); await transport.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });

  let broadcastAnswer = null;
  class TestDemos {
    rpc_url = null;
    newMnemonic() { return 'TEST stand-in'; }
    async connectWallet() {}
    getAddress() { return address; }
    disconnect() {}
    async signMessage(message) { return { type: 'ed25519', data: signText(message) }; }
    async connect(url) { this.rpc_url = url; }
    async nodeCall(message, data) {
      const answer = await transport.rpc({ method: 'nodeCall', params: [{ message, data }] }, {});
      return answer?.result === 200 ? answer.response : null;
    }
    async sign(tx, { nonce }) {
      const c = structuredClone(tx.content);
      const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
      Object.assign(c, {
        from: address, from_ed25519_address: address, nonce,
        transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null },
        gcr_edits: [edit('balance', 'remove', address, c.amount), edit('balance', 'add', c.to, c.amount), edit('balance', 'remove', address, '1000000000'), edit('nonce', 'add', address, 1)],
      });
      const hash = sha(JSON.stringify(c));
      return { content: c, signature: { type: 'ed25519', data: signText(hash) }, hash, status: '', blockNumber: null };
    }
    async confirm(signed) { return transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, sdkAuth()); }
    async broadcast(confirmed) { broadcastAnswer = await transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, sdkAuth()); return broadcastAnswer; }
  }
  const profile = transport.profile(ORIGIN);
  const wallet = createSdkWalletSession({
    DemosCtor: TestDemos,
    isDacsProof,
    transactionTransport: createDevnetNativeWalletTransport(profile),
    approve: async () => true,
  });
  await wallet.create();
  const payload = buildNativeTransferPayload({ from: address, to: PAYEE, amountOs: '2500000000', nonce: 1, timestamp: Date.now(), encoding: 'os-string' });
  return {
    node, address, transport,
    send: () => wallet.request({ method: 'sendTransaction', params: [payload] }),
    broadcastAnswer: () => broadcastAnswer,
    readback: (hash) => transport.binding({ phase: 'readback', address, hash }),
    lane: async () => (await journal.entries()).find(([key]) => key.startsWith('devnet/native-wallet/'))?.[1],
  };
}

for (const [label, status] of [['older', olderUnknown()], ['current 404', currentUnknown(5)]]) {
  test(`broadcast inclusion wait keeps polling until its deadline on ${label} unknown answers`, async (t) => {
    const w = await transportWorld(t, { inclusionWaitMs: 3, statusResponder: () => status });
    const sent = await w.send();
    assert.equal(sent.success, true);
    assert.equal(w.node.statusPolls, 3, 'polled until its deadline rather than stopping on the first miss');
    assert.equal(w.broadcastAnswer().writeProof, undefined);
    assert.equal(w.node.broadcasts.length, 1);
  });
}

for (const [label, badStatus] of nearMisses(5)) {
  test(`broadcast inclusion wait stops on error for malformed status (${label})`, async (t) => {
    const w = await transportWorld(t, { inclusionWaitMs: 3, statusResponder: () => badStatus });
    const sent = await w.send();
    assert.equal(sent.success, true);
    assert.equal(w.node.statusPolls, 1, 'stopped on the malformed error answer');
    assert.equal(w.broadcastAnswer().writeProof, undefined);
    assert.equal(w.node.broadcasts.length, 1);
  });
}

test('broadcast inclusion wait finds the write once after two current 404 misses', async (t) => {
  const w = await transportWorld(t, {
    inclusionWaitMs: 5,
    statusResponder: (poll) => (poll <= 2 ? currentUnknown(poll) : undefined),
  });
  const sent = await w.send();
  assert.equal(sent.success, true);
  assert.equal(w.node.statusPolls, 3);
  assert.equal(w.broadcastAnswer().writeProof?.disposition, 'included');
  assert.equal(w.broadcastAnswer().writeProof?.receipt.hash, sent.data.hash);
  assert.equal(w.node.broadcasts.length, 1);
});

test('transport readback returns pending for older and current unknown answers, throws on near misses, and finds inclusion once after two current misses', async (t) => {
  const w = await transportWorld(t, { inclusionWaitMs: 0 });
  const sent = await w.send();
  assert.equal(sent.success, true);
  const { hash } = sent.data;

  for (const [label, status] of [['older', olderUnknown()], ['current 404', currentUnknown(5)]]) {
    w.node.statusAnswer = () => status;
    const result = await w.readback(hash);
    assert.equal(result.disposition, 'pending', label);
    assert.equal(result.noResend, true, label);
    assert.equal((await w.lane()).stage, 'broadcast-accepted', label);
  }

  for (const [label, badStatus] of nearMisses(5)) {
    w.node.statusAnswer = () => badStatus;
    await assert.rejects(() => w.readback(hash), { code: 'upstream_unavailable' }, label);
    assert.equal((await w.lane()).stage, 'broadcast-accepted', label);
  }

  let misses = 0;
  w.node.statusAnswer = () => {
    if (misses < 2) {
      misses += 1;
      return currentUnknown(misses);
    }
    return undefined;
  };
  assert.equal((await w.readback(hash)).disposition, 'pending');
  assert.equal((await w.readback(hash)).disposition, 'pending');
  const included = await w.readback(hash);
  assert.equal(included.disposition, 'included');
  assert.equal(included.receipt.hash, hash);
  assert.equal((await w.lane()).stage, 'observed');
  assert.equal(w.node.broadcasts.length, 1);
});

test('passive payment readers map older and current unknown envelopes to not-found, reject near misses, and find inclusion once after two current misses', async (t) => {
  const included = async (statusSequence) => {
    let index = 0;
    const w = passiveNativeWorld({
      onFetch: (message) => {
        if (message !== 'getTransactionStatus') return undefined;
        const reply = statusSequence[Math.min(index, statusSequence.length - 1)];
        index += 1;
        return reply === undefined ? undefined : jsonResponse(reply);
      },
    });
    t.after(() => w.source.close());
    await w.seed();
    return w;
  };

  for (const [label, status] of [['older', olderUnknown()], ['current 404', currentUnknown(7)]]) {
    const w = await included([status]);
    assert.equal((await w.source.chainReader().observePassiveTransfer(HASH)).status, 'not-found', `passive ${label}`);
    assert.equal((await w.source.chainReader().observeTransfer(HASH)).status, 'not-found', `chainReader ${label}`);
    assert.equal((await observeTransferReadOnly({ sourceCapability: w.source, hash: HASH })).status, 'not-found', `readOnly ${label}`);
  }

  for (const [label, badStatus] of nearMisses(7)) {
    const w = await included([badStatus]);
    assert.equal((await w.source.chainReader().observePassiveTransfer(HASH)).status, 'unavailable', `passive ${label}`);
    assert.equal((await w.source.chainReader().observeTransfer(HASH)).status, 'unavailable', `chainReader ${label}`);
    assert.equal((await observeTransferReadOnly({ sourceCapability: w.source, hash: HASH })).status, 'unavailable', `readOnly ${label}`);
  }

  // Chain reader standalone observeTransfer
  let chainMisses = 0, chainBodyCalls = 0;
  const sender = '0x' + 'b'.repeat(64);
  const reader = createDemosChainReader({
    rpcUrl: 'https://rpc.invalid/',
    network: 'testnet',
    fetchImpl: async (_url, init) => {
      const { message } = JSON.parse(init.body).params[0];
      if (message === 'getTransactionStatus') {
        chainMisses += 1;
        return jsonResponse(chainMisses <= 2 ? currentUnknown(chainMisses) : ok({ state: 'included', blockNumber: 7 }));
      }
      if (message === 'getTxByHash') {
        chainBodyCalls += 1;
        return jsonResponse(ok({
          hash: HASH, status: 'confirmed', blockNumber: 7,
          content: {
            type: 'native', from: sender, from_ed25519_address: sender, to: PAYEE, amount: 1_000_000_000, nonce: '7',
            data: ['native', { nativeOperation: 'send', args: [PAYEE, '1000000000'] }],
          },
        }));
      }
      return jsonResponse(ok({ number: 7, status: 'confirmed', content: { ordered_transactions: [HASH], timestamp: NOW / 1000 } }));
    },
  });
  assert.equal((await reader.observeTransfer(HASH)).status, 'not-found');
  assert.equal((await reader.observeTransfer(HASH)).status, 'not-found');
  assert.equal((await reader.observeTransfer(HASH)).status, 'included');
  assert.equal(chainBodyCalls, 1);

  // Passive transfer reader and observeTransferReadOnly: two current misses then included once
  const wPassive = await included([currentUnknown(5), currentUnknown(6), undefined]);
  assert.equal((await wPassive.source.chainReader().observePassiveTransfer(HASH)).status, 'not-found');
  assert.equal((await wPassive.source.chainReader().observePassiveTransfer(HASH)).status, 'not-found');
  const passiveIncluded = await wPassive.source.chainReader().observePassiveTransfer(HASH);
  assert.equal(passiveIncluded.status, 'included');
  assert.equal(passiveIncluded.sourceDisposition, 'included');
  assert.equal(wPassive.calls.filter((call) => call === 'getTxByHash').length, 1);
  assert.deepEqual(wPassive.writes, []);

  const wReadOnly = await included([currentUnknown(5), currentUnknown(6), undefined]);
  assert.equal((await observeTransferReadOnly({ sourceCapability: wReadOnly.source, hash: HASH })).status, 'not-found');
  assert.equal((await observeTransferReadOnly({ sourceCapability: wReadOnly.source, hash: HASH })).status, 'not-found');
  assert.equal((await observeTransferReadOnly({ sourceCapability: wReadOnly.source, hash: HASH })).status, 'included');
  assert.equal(wReadOnly.calls.filter((call) => call === 'getTxByHash').length, 1);
  assert.deepEqual(wReadOnly.writes, []);
});
