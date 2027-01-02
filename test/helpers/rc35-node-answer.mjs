// Unshipped test helper: the one place that answers as the real node 1.0.0-rc.35 does. Field names, types and fork states follow the recorded
// answers of a real private node (test/rig/node-replies-b4f11ef.json): l2psSettlement and referenceBlockRoom10 are active from block 0,
// l2psGate is listed but inactive. Only the forks that the product or a test reads are listed. A test about an older build, a missing fork
// fact or a changing build keeps its own answer.
export const RC35_VERSION = '1.0.0-rc.35';
export const RC35_COMMIT = '6efbaae1d337adc89009955b59585dc25bee568a';

export const rc35NodeVersion = () => ({ version: RC35_VERSION, commit: RC35_COMMIT, commitShort: RC35_COMMIT.slice(0, 7), dirty: false });

/**
 * The `response` of getNetworkInfo. `signatureDomainHeight` is the block the chain-bound signature form begins at, null while it is inactive;
 * `room10` is the state of referenceBlockRoom10; `forks` replaces single forks for a test about that fork.
 */
export function rc35NetworkInfo({ currentHeight = 100, chainId = 1, signatureDomainHeight = null, room10 = true, forks = {} } = {}) {
  const active = { activationHeight: 0, activated: true, currentHeight }, inactive = { activationHeight: null, activated: false, currentHeight };
  return {
    forks: {
      osDenomination: { ...active },
      nonceEnforcement: { ...active },
      signatureDomain: signatureDomainHeight === null ? { ...inactive } : { ...active, activationHeight: signatureDomainHeight },
      nonceIntegrity: { ...active },
      l2psSettlement: { ...active },
      l2psGate: { ...inactive },
      referenceBlockRoom10: room10 ? { ...active } : { ...inactive },
      ...forks,
    },
    chainId,
    nodeVersion: rc35NodeVersion(),
  };
}

const answer = (result, response, extra) => ({ result, response, require_reply: false, extra });
/** getTransactionStatus and getTxByHash for a hash the node does not hold, after a search through `head`. */
export const rc35UnknownStatus = (head) => answer(404, { state: 'unknown', checkedThroughBlock: head }, { reason: 'not_found' });
export const rc35UnknownTransaction = (head) => answer(404, null, { reason: 'not_found', checkedThroughBlock: head });
/** getTransactionStatus for a transaction of block `blockNumber` whose result the next block holds. */
export const rc35IncludedStatus = (blockNumber, head) =>
  answer(200, { state: 'included', blockNumber, resultCommittedInBlock: blockNumber + 1, checkedThroughBlock: head }, '');
