import { registerHooks } from 'node:module';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';

// Only the selected reader sees the later revision. Keep both revisions in its
// list so the caller still has to make the decision about an open TP-1 order.
export * from '@kynesyslabs/dacs/wire';
export const TP1_PROFILE_REVISION = PHASE1_PROFILE_REVISION;
export const TP1_PROFILE_REVISIONS = Object.freeze(['TP-1', PHASE1_PROFILE_REVISION]);

export async function phaseOneReader(file) {
  const target = new URL(file + '?phase-one-reader', import.meta.url).href;
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === target && specifier === '@kynesyslabs/dacs/wire') {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  } });
  try { return await import(target); } finally { hook.deregister(); }
}
