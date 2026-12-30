// Wrong states of the simulated release, each for one check of the seller start.
const STEP = 720;
const refreshBlocks = ({ height }) => [0, 1, 2].map(i => ({ height: height - height % STEP - i * STEP, hash: String(i + 1).repeat(64) }));
// The policy record shares the signing object, so give the release its own.
const widePoolFrom = (block, from) => { block.signing = { ...block.signing, widePoolFrom: from }; };

export const releaseChanges = {
  widePool: block => widePoolFrom(block, 0),
  widePoolOtherOrder: block => { widePoolFrom(block, 0); block.refreshBlocks = refreshBlocks(block).reverse(); },
  // These two have the refresh blocks they need, so the start goes on to the policy, which was made for "never".
  widePoolComplete: block => { widePoolFrom(block, 0); block.refreshBlocks = refreshBlocks(block); },
  widePoolLater: block => widePoolFrom(block, block.height + 4 * STEP),
  noPolicy: block => { delete block.policy; },
  otherDigest: block => { block.approvedPolicyDigest = 'b'.repeat(64); },
  otherFinalResult: block => { block.finalResultFrom++; },
  otherRecipe: (_block, recipes) => { recipes.list.entries[0].defaultMaxAgeSec++; },
};
