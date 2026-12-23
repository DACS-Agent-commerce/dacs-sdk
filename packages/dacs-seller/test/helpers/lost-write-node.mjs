// Unshipped test helper: a node that loses writes. It stands in front of a world's scripted node (`replayNode`) and answers each
// broadcast as told; a write it did not apply reads as exactly unknown, its body as not found and its account number as unused.
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { jsonResponse, ok } from './seller-node-wallet-world.mjs';

const envelope = (result, response, extra) => ({ result, response, require_reply: false, extra });
// The scripted confirmation names reference block 1, so a search through block 3 covers every block the write could be in.
const SEARCHED_THROUGH = 3;
/** The two answers a node gives for a body it does not have: with the last block it searched, or without one. */
export const NOT_FOUND = Object.freeze({ searched: envelope(404, null, { reason: 'not_found', checkedThroughBlock: SEARCHED_THROUGH }), bare: envelope(400, 'error', null) });
const BROADCASTS = {
  forgotten: (hash) => jsonResponse(ok({ hash })),
  refused: () => jsonResponse(envelope(400, 'TEST the node refused the write', null)),
  unanswered: () => { throw new TypeError('TEST the connection closed before the answer'); },
  lands: () => undefined,
};

/**
 * Puts the losing node in front of `world.node`. Resolves its control: `next` is what it does with the next broadcasts, 'forgotten'
 * (accepted, never applied), 'refused', 'unanswered' or 'lands' (the scripted node applies it), and may be set at any time;
 * `notFound` is one of NOT_FOUND. The first status read after an accepted broadcast fails at once, so the wallet's inclusion wait ends
 * there; a refused or unanswered broadcast has no such wait. `unsent` is the hash of a signed write that never reached the node: it
 * reads as lost too.
 */
export function losingNode(world, { next = 'forgotten', notFound = NOT_FOUND.searched, unsent = null } = {}) {
  const { node } = world, previous = node.reply, control = { next, notFound }, waited = new Set(), seen = new Set();
  const { chainIdentity } = TP1_APPROVED_IDENTITY_RECORD;
  node.reply = async (row) => {
    const call = row.body?.params?.[0];
    if (call?.extra === 'broadcastTx') {
      const { hash } = call.data.response.data.transaction;
      if (control.next === 'forgotten' && !seen.has(hash)) waited.add(hash);
      seen.add(hash);
      const answer = BROADCASTS[control.next](hash);
      if (answer !== undefined) return answer;
    }
    // The recovery reads block 0 in the exact envelope of a real node.
    if (node.broadcasts.length > 0 && call?.message === 'getBlockByNumber' && call.data?.blockNumber === 0) return jsonResponse(envelope(200, { number: 0, status: 'confirmed', hash: chainIdentity }, ''));
    const hash = call?.data?.hash;
    if (hash === undefined || node.applied.has(hash) || (hash !== unsent && !node.broadcasts.some((transaction) => transaction.hash === hash))) return previous?.(row);
    if (call.message === 'getTransactionStatus') {
      return waited.delete(hash) ? jsonResponse(envelope(503, 'TEST-unavailable', null)) : jsonResponse(envelope(200, { state: 'unknown' }, ''));
    }
    return call.message === 'getTxByHash' ? jsonResponse(control.notFound) : previous?.(row);
  };
  return control;
}
