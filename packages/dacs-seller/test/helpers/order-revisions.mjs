// These restart fixtures include orders from both builds. Select the revisions
// kept by seller-start only. Requests still use the real wire and each order
// must pass its own profile, admission and record checks.
import { registerHooks } from 'node:module';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './wire-authority-fixture.mjs';

export * from '@kynesyslabs/dacs/wire';
export const TP1_PROFILE_REVISIONS = Object.freeze([PUBLIC_PROFILE.revision, FIXTURE_PROFILE.revision]);

const start = new URL('../../src/dacs/seller-start.mjs', import.meta.url).href;
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === start && specifier === '@kynesyslabs/dacs/wire') {
    hook.deregister();
    return { url: import.meta.url, shortCircuit: true };
  }
  return next(specifier, context);
} });
