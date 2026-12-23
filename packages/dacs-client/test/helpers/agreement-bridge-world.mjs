// The scripted node a wallet bridge reads its CREATE back from, that bridge's configuration, and the Agreement CREATE it anchors.
import { agreementRequest, ok, T0 } from './tp1-node-fixture.mjs';

export const SECOND_JOB = '01M5YKPJG0248H248H248H249A';
export const reply = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

// The scripted node plus what a full native readback needs: the name index, the block's validation data and the
// program's creating transaction. `unavailable` makes the transaction read fail; `networkFee` replaces the node's network fee.
export function readableNode(node, chainIdentity) {
  const control = { unavailable: false, networkFee: undefined };
  node.intercept = async row => {
    const created = [...node.applied.values()].filter(tx => tx.content.data?.[0] === 'storageProgram');
    if (row.body === null) {
      const address = new URL(row.url).pathname.split('/storage-program/')[1], tx = created.find(c => c.content.to === address);
      if (!tx) return undefined;
      const op = tx.content.data[1];
      return reply({ success: true, data: op.data, owner: tx.content.from, programName: op.programName, storageAddress: address, metadata: op.metadata, createdByTx: tx.hash, interactionTxs: [tx.hash] });
    }
    const { message, data } = row.body.params[0];
    if (message === 'getTxByHash' && control.unavailable) throw new Error('TEST-node-unavailable');
    if (message === 'getNetworkParameters' && control.networkFee !== undefined) return reply(ok({ networkFee: control.networkFee, rpcFee: 0, additionalFee: 0 }));
    if (message === 'searchStoragePrograms') return reply(ok(created.filter(tx => tx.content.data[1].programName === data.query)
      .map(tx => ({ storageAddress: tx.content.to, programName: tx.content.data[1].programName }))));
    if (message === 'getBlockByNumber' && data.blockNumber > 0) return reply(ok({ number: data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64),
      content: { timestamp: T0 / 1000, previousHash: chainIdentity, ordered_transactions: [...node.applied.keys()] }, validation_data: { TEST: 'single-node-observation', chainIdentity } }));
    return undefined;
  };
  return control;
}

export const agreementConfiguration = w => ({ rpcUrl: w.owner.local.endpoint, network: w.session.wallet.getWriteProfile().network, journal: w.journal, sourceCapability: w.session.transport });

export async function agreementInput(w, jobId) {
  const raw = (await agreementRequest(w, { complete: true, ...(jobId ? { jobId } : {}) })).params[0];
  return { writer: raw.owner, artifactKind: 'Agreement', logicalAddress: raw.logicalAddress, artifact: raw.transaction.content.data[1].data };
}
