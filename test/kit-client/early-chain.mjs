// A separate simulated network. Only the fixture validator policy, network
// identity and activation are shared. Always build the state from empty.
import { testBlockHash } from '../helpers/node-transaction-answer.mjs';
import { createProvenChain, PROVEN_NETWORK_RELEASE } from './proven-chain.mjs';

export const EARLY_ENROLLMENT = Object.freeze({ height: 120245, blockHash: testBlockHash(120245) });

export function createEarlyChain(blockClock) {
  return createProvenChain({
    startHeight: EARLY_ENROLLMENT.height + 1,
    startParentHash: EARLY_ENROLLMENT.blockHash,
    signCheckpoint: true,
    beforeHeight: PROVEN_NETWORK_RELEASE.finalResultFrom,
    blockClock,
  });
}

export function earlyRelease() {
  return Object.freeze({ ...PROVEN_NETWORK_RELEASE, ...createEarlyChain().startBlock });
}
