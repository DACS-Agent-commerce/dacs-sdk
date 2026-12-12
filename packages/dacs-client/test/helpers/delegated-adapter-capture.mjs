// Unshipped test helper: the seller adapter each Agreement exchange wraps for commitment on signature, which for a delegated
// purchase is the command adapter `delegatedCommands(holder)` built. A test reaches that adapter's entries with arguments the
// wallet's callback never passes. Importing this module registers the resolve hook, so a test imports it before any client source.
import * as moduleApi from 'node:module';
import { resolve } from './delegated-adapter-capture-loader.mjs';

if (moduleApi.registerHooks) moduleApi.registerHooks({ resolve });
else moduleApi.register(new URL('./delegated-adapter-capture-loader.mjs', import.meta.url));
const ADAPTERS = Symbol.for('TEST-delegated-adapters');

/** Returns the array that receives each adapter an Agreement exchange wraps from now until the end of test `t`. */
export function captureDelegatedAdapters(t) {
  const adapters = [];
  globalThis[ADAPTERS] = adapters;
  t.after(() => { delete globalThis[ADAPTERS]; });
  return adapters;
}
