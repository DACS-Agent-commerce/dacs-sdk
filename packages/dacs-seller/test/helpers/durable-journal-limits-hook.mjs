// Unshipped test helper: a resolve hook that gives the seller durable-journal-limits.mjs as the client's durable journal module.
// registerHooks exists from Node 22.15; module.register works at the 22.13 floor.
import * as moduleApi from 'node:module';

const JOURNAL_MODULE = '@kynesyslabs/dacs-client/wallet/durable-journal';
const LIMITED_URL = new URL('./durable-journal-limits.mjs', import.meta.url).href;

export function resolve(specifier, context, next) {
  return specifier === JOURNAL_MODULE ? { url: LIMITED_URL, shortCircuit: true } : next(specifier, context);
}

/** Installs the hook; call it before the seller first opens a journal. */
export function installJournalLimitsHook() {
  if (moduleApi.registerHooks) moduleApi.registerHooks({ resolve });
  else moduleApi.register(import.meta.url);
}
