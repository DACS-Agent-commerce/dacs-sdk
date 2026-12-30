// Only the startup reader sees the later build during a migration test.
// Offer both revisions so the reader itself must retire TP-1.
import { registerHooks } from 'node:module';
import { TP1_PROFILE_REVISION as current, TP1_PROFILE_REVISIONS as kept } from '@kynesyslabs/dacs/wire';
export * from '@kynesyslabs/dacs/wire';
export let TP1_PROFILE_REVISION = current, TP1_PROFILE_REVISIONS = kept;

registerHooks({ resolve(name, context, next) {
  if (name === '@kynesyslabs/dacs/wire' && context.parentURL?.endsWith('/buyer-start.mjs')) {
    return { url: import.meta.url, shortCircuit: true };
  }
  return next(name, context);
} });

export async function restartLater(w) {
  TP1_PROFILE_REVISION = 'TP-2';
  TP1_PROFILE_REVISIONS = Object.freeze([...kept, TP1_PROFILE_REVISION]);
  try { return await w.restart(); }
  finally { TP1_PROFILE_REVISION = current; TP1_PROFILE_REVISIONS = kept; }
}
