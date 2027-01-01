import { registerHooks } from 'node:module';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';

export const RECOVERY_PROFILE = Object.freeze({ ...FIXTURE_PROFILE, revision: PHASE1_PROFILE_REVISION });

// Model a seller that keeps this revision on restart. The released wire still
// selects TP-1, which seller-start excludes even if it is in the list.
export * from '@kynesyslabs/dacs/wire';
export const TP1_PROFILE_REVISIONS = Object.freeze([RECOVERY_PROFILE.revision]);

// Load before the lock, transport or durable state imports seller-start. Only
// that reader gets the fixture's revision list. All wire operations stay real.
export async function loadRecoveryStart() {
  const start = new URL('../../src/dacs/seller-start.mjs', import.meta.url).href;
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === start && specifier === '@kynesyslabs/dacs/wire') {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  } });
  try { return await import(start); } finally { hook.deregister(); }
}
