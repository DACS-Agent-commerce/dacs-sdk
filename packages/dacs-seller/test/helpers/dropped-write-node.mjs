// Unshipped test helper: a node that received a write and says that it dropped it.
import { jsonResponse, ok } from './seller-node-wallet-world.mjs';

/**
 * From now on `node` answers for each write it received and did not apply: its status is `dropped`, and its body is not found in a search
 * through the node's last block. Every other request is answered by the scripted node, which applies the next broadcast.
 */
export function answerDropped(node) {
  node.reply = ({ body }) => {
    const { message, data } = body.params[0];
    if (!['getTransactionStatus', 'getTxByHash'].includes(message) || node.applied.has(data.hash)
      || !node.broadcasts.some(({ hash }) => hash === data.hash)) return undefined;
    return jsonResponse(message === 'getTransactionStatus' ? ok({ state: 'dropped' })
      : { result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: node.head } });
  };
}
