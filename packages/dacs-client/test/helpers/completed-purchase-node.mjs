import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { nodeStorageAnswer, nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';

/** Start of the millisecond clock that the ledger and its readers share. The seller host takes new DEM orders only until its packaged
 * deployment record ends, so the clock starts before that. */
export const WORLD_TIME = 1793102400000;
const ok = response => ({ result: 200, response, require_reply: false, extra: null });
/** One answer of the public testnet node to each of the exact-name search and a block read, recorded once and kept as is. */
const recordedReads = JSON.parse(readFileSync(new URL('./tp1-node-recorded-reads.json', import.meta.url), 'utf8'));
/** One deterministic RPC ledger for both wallets. Reusing an occupied nonce throws. A block's time is the first whole second of `now`
 * at or after its transaction arrived, so no block is older than what it holds. */
export function scriptedNode({ now = () => WORLD_TIME } = {}) {
  // `arrivals` holds the hash of every transaction sent here, a repeated one again.
  const node = { calls: [], broadcasts: [], confirms: [], arrivals: [], applied: new Map(), mode: 'accept', intercept: null };
  const nonces = new Map(), blocks = new Map(), bytes = new Map();
  const blockTime = () => Math.ceil(now() / 1000) * 1000;
  node.chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
  node.accountNonce = address => nonces.get(address) ?? 0;
  node.blockHeight = () => blocks.size + 1;
  node.inclusion = hash => blocks.get(hash);
  node.transactionState = hash => node.applied.has(hash) ? 'applied' : 'absent';
  node.receive = text => {
    const tx = JSON.parse(text), { content, hash } = tx;
    node.arrivals.push(hash);
    if (bytes.has(hash)) {
      assert.equal(bytes.get(hash), text);
      return;
    }
    const writer = content.from_ed25519_address ?? content.from;
    assert.equal(content.nonce, node.accountNonce(writer) + 1);
    nonces.set(writer, content.nonce);
    bytes.set(hash, text);
    blocks.set(hash, { blockNumber: node.blockHeight() + 1, includedAt: blockTime() });
    node.applied.set(hash, tx);
  };
  node.close = () => {
    for (const map of [nonces, blocks, bytes, node.applied]) map.clear();
  };
  // The recorded answers, with only the world's own values put in: its block number, hash, chain identity, clock and applied
  // transactions, and for the name page one recorded row per applied storage CREATE of that name.
  const recordedAnswer = message => JSON.parse(recordedReads.reads.find(read => read.message === message).rawAnswer);
  const recordedBlock = number => {
    const answer = recordedAnswer('getBlockByNumber'), held = [...blocks.values()].find(block => block.blockNumber === number);
    Object.assign(answer.response, { number, hash: number.toString(16).padStart(64, 'b') });
    Object.assign(answer.response.content, { timestamp: (held?.includedAt ?? blockTime()) / 1000, previousHash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ordered_transactions: [...node.applied.keys()].filter(hash => blocks.get(hash).blockNumber === number) });
    return answer;
  };
  const recordedNamePage = ({ query, options } = {}) => {
    // Only the exact-name search the production reader sends was recorded; nothing is guessed for any other search.
    if (typeof query !== 'string' || options?.exactMatch !== true || !Number.isSafeInteger(options.limit) || options.limit < 1
      || !Number.isSafeInteger(options.offset) || options.offset < 0) throw new Error('TEST-unscripted-node-read:searchStoragePrograms');
    const answer = recordedAnswer('searchStoragePrograms'), [row] = answer.response;
    answer.response = [...node.applied.values()]
      .filter(tx => tx.content.data?.[0] === 'storageProgram' && tx.content.data[1]?.operation === 'CREATE_STORAGE_PROGRAM' && tx.content.data[1].programName === query)
      .slice(options.offset, options.offset + options.limit).map(tx => ({ ...row, programName: query, storageAddress: tx.content.to }));
    return answer;
  };
  node.fetch = async (url, init) => {
    const body = init.body === undefined ? null : JSON.parse(init.body), call = body?.params[0];
    const row = { url: String(url), body, headers: { ...init.headers }, redirect: init.redirect };
    node.calls.push(row);
    const intercepted = await node.intercept?.(row);
    if (intercepted) return intercepted;
    let answer;
    if (body === null) {
      // The storage program read: the program an applied storage CREATE made, or a 404.
      const address = new URL(url).pathname.split('/storage-program/')[1];
      const created = [...node.applied.values()].find(tx => tx.content.to === address && tx.content.data?.[0] === 'storageProgram');
      if (!created) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
      answer = nodeStorageAnswer(created);
    } else if (body.method === 'nodeCall') {
      const { message, data } = call;
      if (message === 'getBlockByNumber') answer = data.blockNumber === 0
        ? ok({ number: 0, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, content: {} }) : recordedBlock(data.blockNumber);
      else if (message === 'searchStoragePrograms') answer = recordedNamePage(data ?? {});
      else if (message === 'getAddressNonce') answer = ok(node.accountNonce(data.address));
      else if (message === 'getNetworkParameters') answer = ok({ networkFee: 1, rpcFee: 0, additionalFee: 0 });
      else if (message === 'getLastBlockNumber') answer = ok(1);
      else if (message === 'getNetworkInfo') answer = ok({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1, nodeVersion: { version: '0.9.8' } });
      else if (message === 'getTransactionStatus') answer = ok(node.applied.has(data.hash) ? { state: 'included', blockNumber: blocks.get(data.hash).blockNumber } : { state: 'unknown' });
      else if (message === 'getTxByHash') answer = node.applied.has(data.hash) ? ok(nodeTransactionAnswer(node.applied.get(data.hash), { blockNumber: blocks.get(data.hash).blockNumber })) : { result: 400, response: 'error' };
      else throw new Error('TEST-unscripted-node-read:' + message);
    } else if (call.extra === 'confirmTx') {
      node.confirms.push(structuredClone(call.data));
      if (node.mode === 'confirm-lost') throw new Error('TEST-confirm-lost');
      answer = ok({ data: { valid: node.mode !== 'confirm-refuse', message: 'TEST-insufficient-balance', gas_operation: null, reference_block: call.data.content.reference_block, transaction: call.data } });
    } else {
      assert.equal(call.extra, 'broadcastTx');
      const tx = call.data.response.data.transaction;
      node.broadcasts.push(structuredClone(tx));
      if (node.mode === '503') return new Response('TEST-unavailable', { status: 503 });
      if (['auth-refuse','auth-stale'].includes(node.mode)) answer = { result: 401, response: node.mode==='auth-stale'?'wallet_auth_stale':'wallet_auth_replayed' };
      else if (node.mode === 'refuse') answer = { result: 400, response: 'TEST-refused' };
      else {
        node.receive(JSON.stringify(tx));
        if (node.mode === 'drop') throw new Error('TEST-acknowledgement-lost');
        answer = { result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: tx.hash, disposition: 'mempool' } };
      }
    }
    return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  };
  return node;
}
