// The durable dispatch history and actor fence of one buyer's keyless effect boundary. The host opens the durable
// wallet journal and the one connection owner of its process; this module only builds the pair over them for one
// admitted binding, so the boundary never runs on an in-memory history or a fence of another buyer.
import { createHash } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { createEffectFence } from './effect-fence.mjs';
import { createEffectHistory } from './effect-history.mjs';
import { registeredJournal } from './journal-identity.mjs';
import { brandKeylessSources } from './keyless-source-brand.mjs';

const OPTION_NAMES = ['binding', 'journal', 'acquire', 'currentLocal'];

const invalid = (reason) => new OperationError('keyless_sources_invalid', `the keyless effect sources were refused: ${reason}; nothing was built`);
// The connection's digest as the node wallet session's fence records it: SHA-256 of the canonical local binding.
const localDigest = (local) => createHash('sha256').update(canonicalize(local)).digest('hex');

// Reads the options' own keys and descriptors before any value, then each value's kind.
function checkOptions(options) {
  if (typeof options !== 'object' || options === null || ![Object.prototype, null].includes(Object.getPrototypeOf(options))) throw invalid('the options are not a plain object');
  const descriptors = Object.getOwnPropertyDescriptors(options), names = Reflect.ownKeys(descriptors);
  if (names.length !== OPTION_NAMES.length || names.some((name) => !OPTION_NAMES.includes(name) || !Object.hasOwn(descriptors[name], 'value'))) {
    throw invalid('the options must be exactly binding, journal, acquire and currentLocal as data members');
  }
  const { binding, journal, acquire, currentLocal } = options;
  if (typeof binding !== 'object' || binding === null || Array.isArray(binding)) throw invalid('binding is not an admitted binding object');
  if (typeof acquire !== 'function' || typeof currentLocal !== 'function') throw invalid('acquire and currentLocal must be functions');
  if (!registeredJournal(journal)) throw invalid('journal is not a handle openDurableWalletJournal returned');
}

/**
 * Builds the dispatch history and actor fence a keyless effect boundary takes for one buyer.
 * `binding` is the buyer's admitted binding (from bindTp1Profile), `journal` a handle openDurableWalletJournal returned, and
 * `acquire` and `currentLocal` the process connection owner's `acquireConnectionFence` and `currentLocal`; one owner serves
 * every buyer, and its fence is held by one effect at a time. Returns a frozen `{ binding, history, fence }` with the same
 * binding object; createKeylessEffectBoundary takes `history` and `fence` only with that binding. The host keeps and closes
 * the journal and the owner; this function holds neither.
 * @throws {OperationError} keyless_sources_invalid for options that are not exactly these four data members, a binding that
 * is not an object, an acquire or currentLocal that is not a function, or any journal openDurableWalletJournal did not return.
 */
export function createKeylessEffectSources(options) {
  checkOptions(options);
  const { binding, journal, acquire, currentLocal } = options;
  const history = createEffectHistory({ journal });
  const fence = createEffectFence({ acquire, currentLocal: () => localDigest(currentLocal()) });
  brandKeylessSources(history, fence, binding);
  return Object.freeze({ binding, history, fence });
}
