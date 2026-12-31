// What a node does by its own version and fork state: which signed block heights it surely accepts, until which block signed bytes can run,
// whether a failed transaction uses its number, and whether it ever applies a transaction again that stands in a block. Internal.
import { knownNode, QUALIFIED_LEGACY_ROOM1_COMMIT } from '@kynesyslabs/dacs/substrate';
import { activeRig } from '../util/network-selection.mjs';
import { EXECUTION_WINDOW_BLOCKS } from './storage-write-fate.mjs';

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
    if (version !== null) rule = knownNode(networkInfo.nodeVersion)?.heights[forkState(networkInfo.forks)] ?? 'unknown';
  } catch { /* an answer of another shape is an unknown node */ }
  const surelyAccepted = (signedHeight, head) => isHeight(signedHeight) && isHeight(head)
    && signedHeight <= head && head - signedHeight <= (BLOCKS_BEHIND[rule] ?? -1);
  return Object.freeze({ rule, version, surelyAccepted });
}

/** Only a clean, writable legacy profile returns null. A numeric search span alone gives no proof of expiry. */
export function executionWindow() {
  const rig = activeRig(), build = rig?.readOnly === false ? rig.deployment.payload : undefined;
  return build?.dirty === false && build.commit === QUALIFIED_LEGACY_ROOM1_COMMIT ? null : EXECUTION_WINDOW_BLOCKS;
}

/** Whether a node's unchanged `getNetworkInfo` answer names the reference-block rule it enforces. Without it no signed bytes are known to expire. */
export const namesReferenceBlockRule = networkInfo => ['room-1', 'room-10'].includes(referenceBlockWindow(networkInfo).rule)
  && !Object.keys(networkInfo.forks).some(name => name.startsWith('referenceBlockRoom') && name !== 'referenceBlockRoom10');

/** The last block that can run bytes signed at `signedHeight` and confirmed under `confirmedHeight`, if any; null for bytes that name no block. */
export const lastRunBlock = (signedHeight, confirmedHeight) => (isHeight(signedHeight)
  ? Math.max(signedHeight, isHeight(confirmedHeight) ? confirmedHeight : 0) + EXECUTION_WINDOW_BLOCKS : null);

/**
 * failureUsesNumber(networkInfo, blockNumber) is true only when a transaction that failed in block `blockNumber` surely used its number: the
 * table says so for this node's version, and the same unchanged `getNetworkInfo` answer reports the fork as active from an earlier block. Any other
 * answer, one that contradicts the table included, is false. It never throws.
 */
export function failureUsesNumber(networkInfo, blockNumber) {
  const activationHeight = activeFrom(networkInfo, 'failedNumber');
  return activationHeight !== null && isHeight(blockNumber) && blockNumber > activationHeight;
}

/**
 * neverAppliesAgain(networkInfo, blockNumber) is true only when the node surely never applies a transaction again that stands in its confirmed block
 * `blockNumber`, as failed or as executed: the table names the rule for this node's version, and the same unchanged `getNetworkInfo` answer reports it
 * as active at that block. Any other answer is false. It never throws.
 */
export function neverAppliesAgain(networkInfo, blockNumber) {
  const activationHeight = activeFrom(networkInfo, 'listedHash');
  return activationHeight !== null && isHeight(blockNumber) && blockNumber >= activationHeight;
}

// The height from which the fork that the table names as `member` for this node's version is reported active; null without one.
function activeFrom(networkInfo, member) {
  const { rule } = referenceBlockWindow(networkInfo), name = rule === 'unknown' ? null : knownNode(networkInfo.nodeVersion)?.[member] ?? null;
  const fork = name !== null && Object.hasOwn(networkInfo.forks, name) ? networkInfo.forks[name] : null;
  return fork?.activated === true && isHeight(fork.activationHeight) ? fork.activationHeight : null;
}
