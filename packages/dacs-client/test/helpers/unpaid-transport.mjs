import { BOUND_PIN_VERSION, writingBoundary } from './transport-boundary.mjs';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { nodeBroadcastAnswer, nodeInclusionAnswer, nodeStorageAnswer, nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { createDevnetAgreementTransport } from '../../src/wallet/devnet-native-transport.mjs';
import { markNotSent, savingReopen } from '../../src/wallet/not-sent-refusal.mjs';
import { nativeWalletLaneKey } from '../../src/wallet/effect-history.mjs';
import { networkInfo } from './network-info.mjs';
import { paymentPairWriter } from './payment-pair-writer.mjs';
import { buyer, digest, intentFor, laneFor, now, signText, transfer } from './unpaid-world.mjs';

const expected = { network: 'testnet', chainIdentity: 'c'.repeat(64), pinVersion: BOUND_PIN_VERSION,
  endpoint: 'https://rpc.invalid/', transportAuthority: 'test' };
const { network, endpoint, transportAuthority } = expected;
const context = { network, endpoint, transportAuthority, connectionId: 'test' };
const owner = { getContext: () => context, acquireConnectionFence: () => ({ context, release() {} }) };
const ok = response => Response.json({ result: 200, response, require_reply: false, extra: null });

export async function writtenTransfers(t, type, chainId, outcome, options = {}) {
  const { chainIdentity = expected.chainIdentity, offset = 0, journal, afterConfirm } = options;
  let observed = chainIdentity;
  // Capture the single writer's intermediate values before its next put replaces them.
  const saved = [], entries = new Map();
  const held = new AsyncLocalStorage();
  const withLock = async (key, work) => held.run(new Set(held.getStore()).add(key), work);
  // Match durable-journal's broadcastLane, including the lock and explicit reopen.
  function broadcastLane(path, row) {
    if (row?.stage !== 'broadcast-started' || path !== intentFor(row)
        || !row.networkBinding || row.signedTransaction?.hash !== row.hash || !row.signedTransaction?.content?.from
        || row.closing !== undefined || row.storageWriteResends !== undefined
        || (row.storageWriteTries?.count > 0 && !savingReopen(row))) return null;
    const lane = laneFor(row);
    return held.getStore()?.has(lane) ? lane : null;
  }
  const writePair = paymentPairWriter(entries, nativeWalletLaneKey, undefined, { has: key => held.getStore()?.has(key) });
  const view = journal ?? {
    get: async path => structuredClone(entries.get(path)),
    entries: async () => structuredClone([...entries]),
    withWalletLock: withLock,
    withOwnedOrAcquiredLane: withLock,
    // A payment saves its lane and intent rows in one step, as the durable journal does.
    async putPaymentPair(lane, key, row, expected) {
      await writePair(lane, key, row, expected);
      saved.push([lane, structuredClone(row)], [key, structuredClone(row)]);
    },
    async appendUnderLock(_, path, row) {
      assert.equal(entries.has(path), false);
      entries.set(path, structuredClone(row));
    },
    async put(path, row) {
      const lane = broadcastLane(path, row);
      const writes = (lane === null ? [path] : [lane, path]).map(key => [key, structuredClone(row)]);
      for (const [key, value] of writes) entries.set(key, value);
      if (row?.signedTransaction) saved.push(...writes);
    },
  };
  const tx = transfer('broadcast-started', type).signedTransaction;
  tx.content.timestamp += offset;
  const fetchImpl = async (_url, init) => {
    if (!init.body) return Response.json(nodeStorageAnswer(tx));
    const { message, extra, data } = JSON.parse(init.body).params[0];
    switch (message ?? extra) {
      case 'getNetworkInfo': return ok(networkInfo(chainId !== null, chainId));
      case 'getAddressNonce': return ok(1);
      case 'getBlockByNumber': return ok({ number: data.blockNumber, status: 'confirmed',
        hash: data.blockNumber ? 'a'.repeat(64) : observed, content: { ordered_transactions: [tx.hash] } });
      case 'confirmTx': return ok({ data: { valid: true, gas_operation: null, reference_block: 1, transaction: data } });
      case 'broadcastTx':
        if (outcome === 'failed') throw markNotSent(new Error('withheld'));
        if (outcome === 'broadcast-answered') return Response.json({ result: 400, response: 'refused', require_reply: false, extra: null });
        return Response.json(nodeBroadcastAnswer(tx.hash));
      case 'getTransactionStatus': return ok(nodeInclusionAnswer({ blockNumber: 2 }));
      case 'getTxByHash': return ok(nodeTransactionAnswer(tx, { blockNumber: 2 }));
      default: throw new Error(`unexpected call ${message ?? extra}`);
    }
  };
  const transport = createDevnetAgreementTransport({ expected: { ...expected, chainIdentity }, transportOwner: owner, journal: view, fetchImpl, now,
    inclusionWaitMs: 0, boundary: writingBoundary({ owner, journal: view }) });
  t.after(() => transport.close());
  if (type === 'storageProgram') {
    Object.assign(tx.content, { network, chainIdentity });
    tx.content.data[1].metadata.networkBinding = transport.profile('https://wallet.test').transportBinding;
  }
  tx.hash = digest(tx.content);
  tx.signature.data = signText(buyer, chainId === null ? tx.hash : `demos-tx:v1:${chainId}:${tx.hash}`);
  const bind = (phase, fields) => transport.binding({ phase, address: buyer, ...fields });
  const { binding } = await bind('bind');
  const { leaseId } = await bind('signature', { binding });
  let stamp = now();
  function rpc(extra, data) {
    const identity = `ed25519:${buyer}`, timestamp = String(stamp++);
    const signature = signText(buyer, createHash('sha256').update(`${identity}:${timestamp}`).digest('hex'));
    return transport.rpc({ method: 'execute', params: [{ extra, data }] }, { identity, timestamp, signature });
  }
  try {
    const answer = await rpc('confirmTx', tx);
    if (afterConfirm?.() === false) observed = 'f'.repeat(64);
    await bind('broadcast', { leaseId, hash: tx.hash });
    if (journal) return;
    const result = rpc('broadcastTx', answer);
    if (outcome === 'failed') await assert.rejects(result);
    else await result;
  } finally { await bind('release', { leaseId }); }
  if (outcome === 'observed') await bind('readback', { hash: tx.hash });
  const stages = ['broadcast-started', ...(outcome === 'observed' ? ['broadcast-accepted'] : []), outcome];
  for (const path of [intentFor(tx), laneFor(saved[0][1])]) {
    assert.deepEqual(saved.filter(([key]) => key === path).map(([, row]) => row.stage), stages);
  }
  return saved;
}
