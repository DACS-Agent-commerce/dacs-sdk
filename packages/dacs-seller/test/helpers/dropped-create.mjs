// Script a positive drop only for the missing transaction. Other writes and
// inclusion readback still come from the node underneath.
import { jsonResponse, ok } from './seller-node-wallet-world.mjs';

export function showDrop(node, hash) {
  const prior = node.reply;
  node.reply = row => {
    const call = row.body?.params?.[0];
    if (call?.data?.hash === hash && !node.applied.has(hash)) {
      if (call.message === 'getTransactionStatus') return jsonResponse(ok({ state: 'dropped' }));
      if (call.message === 'getTxByHash') return jsonResponse({ result: 404, response: null, require_reply: false,
        extra: { reason: 'not_found', checkedThroughBlock: node.head } });
    }
    return prior?.(row);
  };
}

// seedPendingCreate backdates the intent to make a resend due. A Listing or
// commitment also checks that the wallet lane kept exactly the same record.
export async function dueDrop(world, hash) {
  const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  const { transport, address } = world.session;
  const lane = nativeWalletLaneKey(transport.pins, address);
  const saved = await transport.journal.get(lane);
  if (saved.hash !== hash) throw new Error('expected the dropped CREATE in the wallet lane');
  await transport.journal.put(lane, { ...saved, storageWriteTries: { ...saved.storageWriteTries, lastAt: 0 } });
  showDrop(world.node, hash);
}
