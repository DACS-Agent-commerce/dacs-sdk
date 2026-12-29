// Reopen a stopped evidence writer on a node which reports the last height searched for its exact hash.
import { join } from 'node:path';
import { windowDeployment } from './asked-line-deployment.mjs';
import { jsonResponse, persistedApproval, replayNode, sellerApproval, sellerWalletWorld } from './seller-node-wallet-world.mjs';

export async function restartOnWindowBuild(t, directory, stateDirectory, deployment = windowDeployment(t)) {
  const node = Object.assign(replayNode(join(stateDirectory, 'chain.json')), { version: '1.0.0-rc.33', room10: true });
  node.reply = row => {
    const { message, data } = row.body.params[0];
    if (!data?.hash || data.hash !== node.confirms[0]?.hash || node.applied.has(data.hash)) return undefined;
    const checkedThroughBlock = node.head;
    if (message === 'getTransactionStatus') return jsonResponse({ result: 404, require_reply: false,
      response: { state: 'unknown', checkedThroughBlock }, extra: { reason: 'not_found' } });
    if (message === 'getTxByHash') return jsonResponse({ result: 404, require_reply: false,
      response: null, extra: { reason: 'not_found', checkedThroughBlock } });
    return undefined;
  };
  return sellerWalletWorld(t, { directory, node, deployment,
    options: { journalMode: 'open', approve: sellerApproval(persistedApproval(join(stateDirectory, 'approval.json'))) } });
}
