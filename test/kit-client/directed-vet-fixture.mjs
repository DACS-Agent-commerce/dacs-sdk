import { registerHooks } from 'node:module';
import { installPurchaseAdmissionHook } from '../../packages/dacs-client/test/helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
// Exercise the presentation checks with a fixed test signature and no signing key.
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/identity/presentationControl.js') && specifier.endsWith('/crypto/ed25519Verify.js')) {
    return { shortCircuit: true, url: import.meta.url };
  }
  return next(specifier, context);
} });

export const publicKeyFromRaw = raw => raw;
// The seller's key is 'bb…' and the buyer's 'aa…': both sides present in this world, each with its own key.
export const ed25519Verify = (_, signature, raw) => signature.equals(Buffer.alloc(64, 1))
  && [187, 170].some(byte => Buffer.from(raw).equals(Buffer.alloc(32, byte)));
