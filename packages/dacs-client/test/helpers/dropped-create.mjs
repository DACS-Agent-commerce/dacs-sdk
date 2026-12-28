import { releaseNetworkInfo } from './network-info.mjs';

// The seller's signed and confirmed heights are still current. The node looked
// through that same head and explicitly reports the retained CREATE dropped.
export const referenceBlock = 1;
export function droppedCreateRead(message) {
  const ok = response => ({ result: 200, response, require_reply: false, extra: null });
  if (message === 'getNetworkInfo') return ok(releaseNetworkInfo());
  if (message === 'getLastBlockNumber') return ok(referenceBlock);
  if (message === 'getTransactionStatus') return ok({ state: 'dropped' });
  if (message === 'getTxByHash') return { result: 404, response: null, require_reply: false,
    extra: { reason: 'not_found', checkedThroughBlock: referenceBlock } };
}
