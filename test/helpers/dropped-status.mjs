// kynesyslabs/node b4f11efe and 6efbaae1, src/libs/blockchain/chainTypes.ts:33-54,
// droppedTransactions.ts:41-49 and chainTransactions.ts:171. The RPC adds coverage
// in src/libs/network/routines/nodecalls/getTransactionStatus.ts:63-74.
// Model a drop at the scripted head. A missing hash by itself stays unknown.
export function nodeDrop(checkedThroughBlock) {
  return { state: 'dropped', reason: 'evicted_fee', droppedAtBlock: checkedThroughBlock,
    droppedAt: 1_793_102_400_000, checkedThroughBlock };
}
