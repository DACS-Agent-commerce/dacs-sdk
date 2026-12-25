// Which signed block heights a node surely accepts, by its own version and fork state. Internal.

// Each known node version, matched exactly, with the rule for each state of its `referenceBlockRoom10` fork. A state that is missing
// here contradicts the version, so it is not the node of the table.
const KNOWN_NODES = new Map([
  ['0.9.8', { unlisted: 'height-unchecked' }],
  ['1.0.0-rc.33', { active: 'room-10', inactive: 'room-1' }],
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
    rule = KNOWN_NODES.get(version)?.[forkState(networkInfo.forks)] ?? 'unknown';
  } catch { /* an answer of another shape is an unknown node */ }
  const surelyAccepted = (signedHeight, head) => isHeight(signedHeight) && isHeight(head)
    && signedHeight <= head && head - signedHeight <= (BLOCKS_BEHIND[rule] ?? -1);
  return Object.freeze({ rule, version, surelyAccepted });
}
