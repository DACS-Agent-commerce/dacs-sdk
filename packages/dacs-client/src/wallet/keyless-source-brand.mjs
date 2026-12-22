// The binding each keyless effect source pair was built for. The package ships this module but does not export it,
// so only createKeylessEffectSources can brand a pair and only the keyless boundary looks one up.
import { OperationError } from '../client-errors.mjs';

const sourceBindings = new WeakMap();

/** Records `history` and `fence` as built for `binding`. Returns nothing. */
export function brandKeylessSources(history, fence, binding) {
  sourceBindings.set(history, binding);
  sourceBindings.set(fence, binding);
}

/** Returns nothing when createKeylessEffectSources built both `history` and `fence` for this very `binding` object.
 * @throws {OperationError} keyless_source_foreign for any other history or fence, or a pair built for another binding. */
export function requireBrandedSources(history, fence, binding) {
  if (!sourceBindings.has(history) || sourceBindings.get(history) !== binding || sourceBindings.get(fence) !== binding) {
    throw new OperationError('keyless_source_foreign', 'the keyless boundary takes only the history and fence createKeylessEffectSources built for its binding; nothing was signed or sent');
  }
}
