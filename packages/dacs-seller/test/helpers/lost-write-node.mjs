// Unshipped test helper: a node that loses writes. It stands in front of a world's scripted node (`replayNode`) and answers each
// broadcast as told; a write it did not apply reads as exactly unknown, its body as not found and its account number as unused.
// It pages the wallet's whole history, and `spendNumber` lets another transaction of the wallet use the next account number.
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { T0, jsonResponse, ok } from './seller-node-wallet-world.mjs';

const envelope = (result, response, extra) => ({ result, response, require_reply: false, extra });
// The scripted confirmation names reference block 1, so a search through block 3 covers every block the write could be in.
const SEARCHED_THROUGH = 3;
/** The two answers a node gives for a body it does not have: with the last block it searched, or without one. */
export const NOT_FOUND = Object.freeze({ searched: envelope(404, null, { reason: 'not_found', checkedThroughBlock: SEARCHED_THROUGH }), bare: envelope(400, 'error', null) });
/** What the node shows of a write whose state a test sets in `control.shown`. */
export const SHOWN = Object.freeze({ pending: envelope(200, { state: 'pending' }, ''), unknown: envelope(200, { state: 'unknown' }, '') });
const RECEIVER = `0x${'5'.repeat(64)}`;
const BROADCASTS = {
  // The node's answer to a write it took: src/libs/network/endpointExecution.ts of node build b4f11efe2.
  forgotten: (hash) => jsonResponse(envelope(200, null, { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' })),
  refused: () => jsonResponse(envelope(400, 'TEST the node refused the write', null)),
  unanswered: () => { throw new TypeError('TEST the connection closed before the answer'); },
  lands: () => undefined,
  hidden: () => undefined,
};

/**
 * Includes a native transfer of the wallet `address` at its next account number in block 1 of `node`, as another program with the
 * same key would send it. Returns its hash.
 */
export function spendNumber(node, address) {
  const nonce = node.nonce + 1, hash = nonce.toString(16).padStart(2, '0').repeat(32);
  node.applied.set(hash, { hash, signature: { type: 'ed25519', data: `0x${'7'.repeat(128)}` }, content: { type: 'native', from: address, to: RECEIVER, from_ed25519_address: address, amount: 1, nonce,
    timestamp: T0, transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null }, data: ['native', { nativeOperation: 'send', args: [RECEIVER, 1] }],
    gcr_edits: [{ type: 'nonce', operation: 'add', account: address, amount: 1, txhash: '', isRollback: false }] } });
  node.nonce = nonce;
  node.save?.();
  return hash;
}

/**
 * Puts the losing node in front of `world.node`. Resolves its control: `next` is what it does with the next broadcasts, 'forgotten'
 * (accepted, never applied), 'refused', 'unanswered', 'lands' (the scripted node applies it) or 'hidden' (it applies it, and the write
 * and its history row read as unknown while `hidden` holds the hash), and may be set at any time; `notFound` is one of NOT_FOUND.
 * `shown` maps a hash to the status envelope the node gives for it. `history(rows, { start, limit })` answers a history page in place
 * of the page of `rows`, the wallet's transactions newest first, and `number()` the account number. `reads` lists the message of each
 * read of the history, the number, a status or a body, with the hash asked. The first status read after an accepted broadcast fails at
 * once, so the wallet's inclusion wait ends there; a refused or unanswered broadcast has no such wait. `unsent` is the hash of a signed
 * write that never reached the node: it reads as lost too.
 */
export function losingNode(world, { next = 'forgotten', notFound = NOT_FOUND.searched, unsent = null } = {}) {
  const { node } = world, previous = node.reply, waited = new Set(), seen = new Set();
  const control = { next, notFound, hidden: new Set(), shown: new Map(), history: null, number: null, reads: [] };
  const { chainIdentity } = TP1_APPROVED_IDENTITY_RECORD;
  const visible = (hash) => node.applied.has(hash) && !control.hidden.has(hash);
  node.reply = async (row) => {
    const call = row.body?.params?.[0];
    if (call?.extra === 'broadcastTx') {
      const { hash } = call.data.response.data.transaction;
      if (['forgotten', 'hidden'].includes(control.next) && !seen.has(hash)) waited.add(hash);
      if (control.next === 'hidden') control.hidden.add(hash);
      seen.add(hash);
      const answer = BROADCASTS[control.next](hash);
      if (answer !== undefined) return answer;
    }
    // The recovery reads block 0 in the exact envelope of a real node.
    if (node.broadcasts.length > 0 && call?.message === 'getBlockByNumber' && call.data?.blockNumber === 0) return jsonResponse(envelope(200, { number: 0, status: 'confirmed', hash: chainIdentity }, ''));
    const hash = call?.data?.hash;
    if (['getTransactionHistory', 'getAddressNonce', 'getTransactionStatus', 'getTxByHash'].includes(call?.message)) control.reads.push(hash === undefined ? call.message : `${call.message} ${hash}`);
    if (call?.message === 'getAddressNonce' && control.number !== null) return control.number();
    if (call?.message === 'getTransactionHistory' && call.data.type === 'all') {
      const { address, start, limit } = call.data;
      const rows = [...node.applied.values()].filter((tx) => tx.content.from === address && visible(tx.hash)).reverse().map((tx) => nodeTransactionAnswer(tx));
      return control.history === null ? jsonResponse(ok(rows.slice(start, start + limit))) : control.history(rows, { start, limit });
    }
    if (control.shown.has(hash) && call.message === 'getTransactionStatus') return jsonResponse(control.shown.get(hash));
    if (hash === undefined || visible(hash) || (hash !== unsent && !node.broadcasts.some((transaction) => transaction.hash === hash))) return previous?.(row);
    if (call.message === 'getTransactionStatus') {
      return jsonResponse(waited.delete(hash) ? envelope(503, 'TEST-unavailable', null) : SHOWN.unknown);
    }
    return call.message === 'getTxByHash' ? jsonResponse(control.notFound) : previous?.(row);
  };
  return control;
}
