// The scripted node a wallet bridge reads its CREATE back from, that bridge's configuration, and the Agreement CREATE it anchors.
import { agreementRequest, ok, T0 } from './tp1-node-fixture.mjs';
import { nodeStorageAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { RC35_COMMIT, RC35_VERSION } from '../../../../test/helpers/rc35-node-answer.mjs';

export const SECOND_JOB = '01M5YKPJG0248H248H248H249A';
export const reply = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

// The scripted node plus what a full native readback needs: the name index, the block's validation data and the
// created program. Each block has the node's own hash and names the one before it. `unavailable` makes the transaction read fail; `networkFee` replaces the node's network fee.
export function readableNode(node, chainIdentity) {
  const control = { unavailable: false, networkFee: undefined };
  node.intercept = async row => {
    const created = [...node.applied.values()].filter(tx => tx.content.data?.[0] === 'storageProgram');
    if (row.body === null) {
      const address = new URL(row.url).pathname.split('/storage-program/')[1], tx = created.find(c => c.content.to === address);
      if (!tx) return undefined;
      return reply(nodeStorageAnswer(tx));
    }
    const { message, data } = row.body.params[0];
    if (message === 'getTxByHash' && control.unavailable) throw new Error('TEST-node-unavailable');
    if (message === 'getNetworkParameters' && control.networkFee !== undefined) return reply(ok({ networkFee: control.networkFee, rpcFee: 0, additionalFee: 0 }));
    if (message === 'searchStoragePrograms') return reply(ok(created.filter(tx => tx.content.data[1].programName === data.query)
      .map(tx => ({ storageAddress: tx.content.to, programName: tx.content.data[1].programName }))));
    if (message === 'getBlockByNumber' && data.blockNumber > 0) return reply(ok({ number: data.blockNumber, status: 'confirmed', hash: node.blockHash(data.blockNumber),
      content: { timestamp: T0 / 1000, previousHash: data.blockNumber === 1 ? chainIdentity : node.blockHash(data.blockNumber - 1), ordered_transactions: [...node.applied.keys()] }, validation_data: { TEST: 'single-node-observation', chainIdentity } }));
    return undefined;
  };
  return control;
}

// The reviewed node build: only such a build can close a signed or called request. The scripted node adds its commit and its forks.
export const listedBuild = Object.freeze({ version: RC35_VERSION, room10: true });
// What a wallet saves of that build: its name in the closing record, and its fork facts beside a finished proof.
export const LISTED_CLOSING_BUILD = `${RC35_VERSION}@${RC35_COMMIT}`;
export const LISTED_FORKS = Object.freeze({ l2psSettlement: 0, referenceBlockRoom10: true });

export const agreementConfiguration = w => ({ rpcUrl: w.owner.local.endpoint, network: w.session.wallet.getWriteProfile().network, journal: w.journal, sourceCapability: w.session.transport });

export async function agreementInput(w, jobId, { deadline } = {}) {
  const raw = (await agreementRequest(w, { complete: true, deadline, ...(jobId ? { jobId } : {}) })).params[0];
  return { writer: raw.owner, artifactKind: 'Agreement', logicalAddress: raw.logicalAddress, artifact: raw.transaction.content.data[1].data };
}
