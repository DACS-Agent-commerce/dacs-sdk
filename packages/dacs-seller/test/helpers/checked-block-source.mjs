import { registerHooks } from 'node:module';

// Load the seller with this chain's parent pinned in the current process only.
export async function checksAt(release) {
  const hook = registerHooks({
    load(url, context, next) {
      if (!url.endsWith('/substrate/evidence/releaseBlocks.js')) return next(url, context);
      return { format: 'module', shortCircuit: true, source: 'export const RELEASE_BLOCKS = ' + JSON.stringify([release]) };
    },
  });
  try { return await import('./seller-checks-world.mjs'); }
  finally { hook.deregister(); }
}

export function blockSource(validators, headers) {
  return { async fetch(ask) {
    const response = ask.ask === 'validators' ? { validators } : { headers: headers(ask) };
    return { complete: true, reachedTip: true, replies: [{ bytes: Buffer.from(JSON.stringify({ response })) }] };
  } };
}
