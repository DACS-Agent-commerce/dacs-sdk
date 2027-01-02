// The test's own simulated node with the rules of 1.0.0-rc.35, commit 6efbaae1, as read in the node's source.
// It is a layer over the node the course already has, because both parties are bound to that node's chain identity, signed blocks and
// storage proofs. From the opening on: real clock, one block every 10 s, writes wait in the mempool, and the 10-block rule and the
// account number are checked by confirmTx, by broadcastTx and by the block. It keeps its own history of every question and write.
//
// Its version and forks are those of test/helpers/rc35-node-answer.mjs, put over it by onRc35 (price-talk-network.mjs). This stays the
// course's own: the row signatureDomain is inactive; getChainIdentity, blocks and proofs.
import { sha256Hex } from '@kynesyslabs/dacs/canonical';
import replies from '../rig/node-replies-b4f11ef.json' with { type: 'json' };
import { nodeTransactionAnswer } from '../helpers/node-transaction-answer.mjs';
import { rc35IncludedStatus, rc35UnknownStatus, rc35UnknownTransaction } from '../helpers/rc35-node-answer.mjs';
import { counts, keep, mark, sinceOpening } from './price-talk-course-log.mjs';

export const BLOCK_MS = 10_000, ROOM = 10;
const ok = (response, extra = null) => ({ result: 200, response, require_reply: false, extra });
const inWindow = (signed, head) => Number.isSafeInteger(signed) && signed <= head && signed >= head - ROOM;
const windowText = (signed, head) => `[Tx Validation] [REFERENCE BLOCK ERROR] content.reference_block ${signed} is outside the allowed window at block ${head}; sign the transaction again\n`;
const numberText = (used, got) => `[Tx Validation] [NONCE ERROR] Transaction nonce error. Expected >=${used + 1}, got: ${got}`;
export const kindOf = ({ content }) => (content.type === 'native' ? 'payment' : content.data?.[1]?.metadata?.artifactKind ?? content.type);

/** Puts the rules over `node` (the course's own, its chain already installed). `open(roles)` starts the clock of the chain. */
export function installRc35(t, node) {
  const chain = node.provenChain, inner = node.fetch;
  const waiting = new Map(), dropped = new Map(), failed = new Map(), history = [], roles = {};
  let isOpen = false, next = 0, timer = null;
  const note = (event) => { const line = { at: sinceOpening(), height: chain.head, ...event }; history.push(line); keep('node-writes.ndjson', line); return line; };
  const usedNumber = (address) => Math.max(0, ...[...node.applied.values(), ...failed.values()].filter((tx) => tx.content.from === address).map((tx) => tx.content.nonce));
  const waitingOf = (address) => [...waiting.values()].filter((tx) => tx.content.from === address).length;
  const facts = (tx) => ({ kind: kindOf(tx), hash: tx.hash, by: roles[tx.content.from] ?? 'unknown', account: tx.content.from, to: tx.content.to, amount: tx.content.amount, nonce: tx.content.nonce,
    signedReference: tx.content.reference_block, logicalAddress: tx.content.data?.[1]?.metadata?.logicalAddress });

  function makeBlock() {
    const head = chain.head, stamp = Math.floor(Date.now() / 1000) * 1000, taken = [], used = new Map(), left = new Set();
    for (const [hash, tx] of [...waiting].sort(([, a], [, b]) => a.content.nonce - b.content.nonce)) {
      const { from, nonce, reference_block: signed, timestamp } = tx.content;
      // The rule at the block counts from the height before it, so the last possible block is R + 11.
      const late = !inWindow(signed, head);
      // A block's time is a whole second. A write signed after it waits for the next block.
      if (!late && (left.has(from) || timestamp > stamp)) { left.add(from); continue; }
      waiting.delete(hash);
      const reason = late ? 'reference_block_expired' : nonce !== (used.get(from) ?? usedNumber(from)) + 1 ? 'nonce_stranded' : null;
      if (reason) { dropped.set(hash, { reason, block: head + 1, at: Date.now() }); note({ event: 'dropped-by-block', reason, ...facts(tx) }); continue; }
      used.set(from, nonce);
      taken.push(tx);
    }
    if (taken.length) chain.appendTransactions(taken, { deferCommit: true }); else chain.appendCommit();
    node.head = chain.head;
    for (const tx of taken) {
      if (chain.getTxByHash(tx.hash).status === 'failed') { failed.set(tx.hash, tx); note({ event: 'failed-in-block', block: chain.head, ...facts(tx) }); continue; }
      node.applied.set(tx.hash, structuredClone(tx));
      note({ event: 'executed', block: chain.head, ...facts(tx) });
      mark(`node: ${roles[tx.content.from] ?? 'unknown'}'s ${kindOf(tx)} executed in a block`);
    }
    note({ event: 'block', block: chain.head, hashes: taken.map(({ hash }) => hash), lateMs: Date.now() - next });
  }
  const schedule = () => { timer = setTimeout(() => { while (Date.now() >= next) { makeBlock(); next += BLOCK_MS; } schedule(); }, Math.max(1, next - Date.now())); };

  // Why the node does not take these bytes now, in its own words; null when it takes them.
  function refusal(tx) {
    const { from, nonce, reference_block: signed } = tx.content, used = usedNumber(from);
    if (sha256Hex(JSON.stringify(tx.content)) !== tx.hash) return '[Tx Validation] [HASH ERROR] the hash is not the hash of the content';
    if (!inWindow(signed, chain.head)) return windowText(signed, chain.head);
    if (chain.hasTx(tx.hash) || waiting.has(tx.hash)) return null;
    return nonce === used + waitingOf(from) + 1 ? null : numberText(nonce <= used ? used : used + waitingOf(from), nonce);
  }
  function confirm(tx) {
    const message = refusal(tx), valid = message === null;
    node.confirms.push(structuredClone(tx));
    note({ event: 'confirm', valid, ...(valid ? {} : { message }), ...facts(tx) });
    return ok({ data: { valid, reference_block: chain.head, message: valid ? 'TEST-valid' : message, gas_operation: null, transaction: tx },
      signature: { type: 'ed25519', data: `0x${'5'.repeat(128)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'6'.repeat(64)}` } });
  }
  function broadcast(tx) {
    const again = chain.hasTx(tx.hash) || waiting.has(tx.hash), message = refusal(tx);
    node.broadcasts.push(structuredClone(tx));
    counts.sends += 1;
    if (message !== null && !again) {
      note({ event: 'broadcast-refused', message, ...facts(tx) });
      return { result: 400, response: null, require_reply: false, extra: { error: message } };
    }
    if (!again) { dropped.delete(tx.hash); waiting.set(tx.hash, structuredClone(tx)); }
    note({ event: again ? 'sent-again' : 'broadcast', ...facts(tx) });
    mark(`node: took ${roles[tx.content.from] ?? 'unknown'}'s ${kindOf(tx)}${again ? ' again' : ''}`);
    return ok(null, { confirmationBlock: chain.head + 2, lastBlockNumber: chain.head, published: true, hash: tx.hash, disposition: 'mempool' });
  }
  const answers = {
    getLastBlockNumber: () => ok(chain.head),
    getAddressNonce: ({ address }) => ok(usedNumber(address)),
    getAddressInfo: ({ address }) => {
      const answer = JSON.parse(replies.find((row) => row.message === 'getAddressInfo').raw);
      Object.assign(answer.response, { pubkey: address, nonce: usedNumber(address), balance: '1000000000000' });
      return answer;
    },
    getTransactionStatus: ({ hash }) => {
      const head = chain.head, block = chain.blockOf(hash), gone = dropped.get(hash);
      if (block !== undefined) {
        const answer = rc35IncludedStatus(block, head);
        if (failed.has(hash)) answer.response.state = 'failed';
        // The next block holds the result.
        if (head === block) answer.response.resultCommittedInBlock = null;
        return answer;
      }
      if (waiting.has(hash)) return ok({ state: 'pending' }, '');
      if (gone) return ok({ state: 'dropped', reason: gone.reason, droppedAtBlock: gone.block, droppedAt: gone.at, checkedThroughBlock: head }, '');
      return rc35UnknownStatus(head);
    },
    getTxByHash: ({ hash }) => { const found = chain.getTxByHash(hash); return found ? ok(found) : rc35UnknownTransaction(chain.head); },
    getTransactionHistory: ({ address, type, start, limit }) => {
      if (!['all', 'storageProgram', 'native'].includes(type) || !Number.isSafeInteger(start) || !Number.isSafeInteger(limit)) throw new Error(`history read not scripted: ${type}`);
      const rows = [...node.applied.values()].filter(({ content }) => (content.from === address || content.to === address) && (type === 'all' || content.type === type))
        .reverse().slice(start, start + limit).map((tx) => nodeTransactionAnswer(tx, { blockNumber: chain.blockOf(tx.hash) }));
      return ok(rows, { start, limit, returned: rows.length });
    },
  };
  const named = (data) => (data && typeof data === 'object' ? Object.fromEntries(Object.entries(data).filter(([name, value]) => ['hash', 'blockNumber', 'address', 'type', 'start', 'limit', 'query', 'from', 'to'].includes(name) && typeof value !== 'object')) : {});

  node.fetch = async (url, init) => {
    const call = JSON.parse(init?.body ?? 'null')?.params?.[0], name = call ? call.message || call.extra || call.method : `GET ${new URL(url).pathname}`;
    const read = { at: sinceOpening(), height: chain.head, name, ...(['confirmTx', 'broadcastTx'].includes(name) ? {} : named(call?.data)) };
    if (name === 'getNetworkInfo') { keep('node-reads.ndjson', read); return inner(url, init); }
    if (!isOpen) return inner(url, init);
    init?.signal?.throwIfAborted();
    let value;
    if (name === 'confirmTx') value = confirm(call.data);
    else if (name === 'broadcastTx') value = broadcast(call.data.response.data.transaction);
    else if (Object.hasOwn(answers, name)) value = answers[name](call.data ?? {});
    if (value !== undefined) {
      keep('node-reads.ndjson', { ...read, result: value.result, ...(name === 'getTransactionStatus' ? { answer: value.response.state } : ['getLastBlockNumber', 'getAddressNonce'].includes(name) ? { answer: value.response } : {}) });
      return Response.json(value);
    }
    const response = await inner(url, init);
    keep('node-reads.ndjson', { ...read, http: response.status });
    return response;
  };
  node.rc35 = { history, open(known) {
    Object.assign(roles, known);
    isOpen = true;
    next = Math.ceil(Date.now() / 1000) * 1000 + BLOCK_MS;
    note({ event: 'open' });
    schedule();
  } };
  t.after(() => clearTimeout(timer));
}

/** In place of sharePurchaseClock: the world's time starts at the same date as before and then follows the real time. Nothing moves it. */
export function shareRealClock(t, world) {
  const from = process.hrtime.bigint(), elapsed = () => Number((process.hrtime.bigint() - from) / 1_000_000n);
  Object.defineProperty(world.wall, 'offsetMs', { get: elapsed });
  t.mock.method(Date, 'now', world.options.now);
  Object.assign(world.clock, { now: elapsed, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (id) => clearTimeout(id),
    advance() { throw new Error('the real clock is never moved'); } });
}
