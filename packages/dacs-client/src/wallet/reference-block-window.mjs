// What a node does by its own version and fork state: which signed block heights it surely accepts, and whether a failed transaction uses its
// number. Internal.

// Each known node version, matched exactly. `heights` has the rule for each state of its `referenceBlockRoom10` fork. A state that is missing
// there contradicts the version, so it is not the node of the table. `failedNumber` names the fork from which on a failed transaction uses its
// number; null for a version that never reports a transaction as failed.
const KNOWN_NODES = new Map([
  ['0.9.8', { heights: { unlisted: 'height-unchecked' }, failedNumber: null }],
  ['1.0.0-rc.33', { heights: { active: 'room-10', inactive: 'room-1' }, failedNumber: 'nonceIntegrity' }],
]);
// How far the signed height may be behind the head: half the node's room, the other half is for the way to the node.
const BLOCKS_BEHIND = { 'height-unchecked': 0, 'room-1': 0, 'room-10': 5 };
const isHeight = value => Number.isSafeInteger(value) && value >= 0;

function forkState(forks) {
  if (typeof forks !== 'object' || Array.isArray(forks)) return undefined;
  if (!Object.hasOwn(forks, 'referenceBlockRoom10')) return 'unlisted';
  return { true: 'active', false: 'inactive' }[JSON.stringify(forks.referenceBlockRoom10?.activated)];
}

/**
 * referenceBlockWindow(networkInfo) reads one node's unchanged `getNetworkInfo` answer and returns a frozen `{rule, version, surelyAccepted(signedHeight,
 * head)}`. `rule` is `height-unchecked`, `room-1`, `room-10` or `unknown`, `version` the node's own text or null, and `surelyAccepted` true only when
 * that node accepts the height now and after a few more blocks. False means "do not sign"; an unknown node accepts nothing. It never throws.
 */
export function referenceBlockWindow(networkInfo) {
  let version = null, rule = 'unknown';
  try {
    const named = networkInfo.nodeVersion.version;
    if (typeof named === 'string') version = named;
    rule = KNOWN_NODES.get(version)?.heights[forkState(networkInfo.forks)] ?? 'unknown';
  } catch { /* an answer of another shape is an unknown node */ }
  const surelyAccepted = (signedHeight, head) => isHeight(signedHeight) && isHeight(head)
    && signedHeight <= head && head - signedHeight <= (BLOCKS_BEHIND[rule] ?? -1);
  return Object.freeze({ rule, version, surelyAccepted });
}

/**
 * failureUsesNumber(networkInfo, blockNumber) is true only when a transaction that failed in block `blockNumber` surely used its number: the
 * table says so for this node's version, and the same unchanged `getNetworkInfo` answer reports the fork as active from an earlier block. Any other
 * answer, one that contradicts the table included, is false. It never throws.
 */
export function failureUsesNumber(networkInfo, blockNumber) {
  const { rule, version } = referenceBlockWindow(networkInfo), name = rule === 'unknown' ? null : KNOWN_NODES.get(version).failedNumber;
  const fork = name !== null && Object.hasOwn(networkInfo.forks, name) ? networkInfo.forks[name] : null;
  return fork?.activated === true && isHeight(fork.activationHeight) && isHeight(blockNumber) && blockNumber > fork.activationHeight;
}
