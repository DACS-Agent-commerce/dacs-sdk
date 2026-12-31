// A seller mark also binds the observed fork states. Changing those is not a build upgrade.
import { canReclose, StorageWriteFateError } from '@kynesyslabs/dacs/substrate';

export const OTHER_BUILD = 'the node reports another build than the one its saved closing block was read on';
const unproven = (what) => new StorageWriteFateError(what);

export function canReplaceClosingBuild(prior, current) {
  if (typeof prior !== 'string' || typeof current !== 'string') return false;
  const [before, states, extra] = prior.split(' '), [after, now, tail] = current.split(' ');
  return !!states && states === now && extra === undefined && tail === undefined && canReclose(before, after);
}
// Whether the node's build `now` is the one a closing block was saved with. A transport row keeps the `version` alone.
export const savedOn = ({ build, version }, now) => (build ?? version) !== undefined && (build === undefined || build === now) && (version === undefined || now.startsWith(`${version} `));
export function needsReplacement(block, build, head) {
  if (!block || savedOn(block, build)) return false;
  if (block.version !== undefined) {
    if (head < block.number || !canReclose(block.version, build.split(' ')[0])) throw unproven(OTHER_BUILD);
    if (block.build !== undefined && (!savedOn(block, block.build) || !canReplaceClosingBuild(block.build, build))) throw unproven(OTHER_BUILD);
  } else if (!canReplaceClosingBuild(block.build, build) || head <= block.number) throw unproven(OTHER_BUILD);
  return true;
}
export const withoutBuild = ({ number, build, version }) => (build ?? version) === undefined
  ? `Its saved closing block ${number} does not name the node build it was read on, so nothing is proven from it and it is not replaced. Only a person can close it.` : null;
