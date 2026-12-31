// Registers the unshipped fixture hook for the kit's operation guard. Importing this module registers nothing: the
// admitted preload (kit-guard-fixture.mjs) and the held preload (kit-guard-fixture-held.mjs) call
// registerKitGuardFixture, and so does a test that loads another copy of the guard, such as the installed package's.
import { register } from 'node:module';
register('./order-deployment-hook.mjs', import.meta.url);

/** URL of the checkout's guard module, which every registration serves. */
export const CHECKOUT_GUARD_URL = new URL('../../src/kit-operation-guard.mjs', import.meta.url).href;
const INITIAL_VALUES = ['off', 'testnet-tp1'];
const HELD_PRELOAD_URL = new URL('./kit-guard-fixture-held.mjs', import.meta.url).href;
const FIXTURE_PRELOADS = ['kit-guard-fixture.mjs', 'kit-guard-fixture-held.mjs', 'package-under-test-guard.mjs'];

/**
 * Returns NODE_OPTIONS for a child that checks off-state behaviour: this process's NODE_OPTIONS without either guard fixture
 * preload, plus the held preload. When `extraGuardUrls` names other copies of the guard module, the added import serves
 * them too, all starting at 'off'.
 */
export function heldNodeOptions(extraGuardUrls = []) {
  const kept = (process.env.NODE_OPTIONS ?? '').split(' ').filter((option) => option !== '' && !FIXTURE_PRELOADS.some((file) => option.includes(file)));
  const registration = `import { registerKitGuardFixture } from ${JSON.stringify(import.meta.url)}; registerKitGuardFixture(${JSON.stringify(extraGuardUrls)}, { initial: 'off' });`;
  const held = extraGuardUrls.length === 0 ? HELD_PRELOAD_URL : `data:text/javascript,${encodeURIComponent(registration)}`;
  return [...kept, `--import=${held}`].join(' ');
}

/**
 * Registers the hook for the checkout's guard module and for each URL in `extraGuardUrls`; each served guard starts at
 * `initial`. Throws TypeError unless `initial` is 'off' or 'testnet-tp1', and throws if one of the URLs is already
 * served with another initial value.
 */
export function registerKitGuardFixture(extraGuardUrls = [], { initial = 'testnet-tp1' } = {}) {
  if (!INITIAL_VALUES.includes(initial)) throw new TypeError(`the guard fixture starts at 'off' or 'testnet-tp1', not ${String(initial)}`);
  register('./kit-guard-fixture-hook.mjs', import.meta.url, { data: { guardUrls: [CHECKOUT_GUARD_URL, ...extraGuardUrls], initial } });
}
