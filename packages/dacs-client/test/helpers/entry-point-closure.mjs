import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const packageDir = fileURLToPath(new URL('../..', import.meta.url));

/** Modules the package ships that no import reaches: the quiet hook is registered by URL. */
export const LOADING_MODULES = ['src/wallet/demos-quiet-hooks.mjs'];

/** Modules the package ships that no entry point imports. */
const PACKED_UNREACHED_MODULES = [
  'src/wallet/effect-fence.mjs', 'src/dacs/seller-https-connector.mjs',
  // The own list store ships ahead of its entry-point import.
  'src/host/own-list-store.mjs',
  // The two-sided order and the offer rules ship switched off, so no entry point imports them; seller replies are required only when used.
  'src/host/two-sided-composition.mjs', 'src/dacs/negotiation-buyer-rules.mjs', 'src/dacs/attested-read.mjs', 'src/dacs/paid-order-create.mjs', 'src/dacs/seller-replies.mjs',
];

/** Package-relative paths of every module reachable from the given modules, sorted. Throws if an import leaves `src/`. */
export function closureOf(entries) {
  const files = new Set();
  function visit(path) {
    if (files.has(path)) return;
    assert.ok(path.startsWith('src/') && path.endsWith('.mjs'), path);
    files.add(path);
    const source = readFileSync(join(packageDir, path), 'utf8');
    for (const [, specifier] of source.matchAll(/\b(?:from|import)\s*(?:\(\s*)?['"](\.[^'"]+)['"]/g)) {
      visit(relative(packageDir, resolve(packageDir, dirname(path), specifier)));
    }
  }
  for (const path of entries) visit(path);
  return [...files].sort();
}

/** Package-relative paths of every module reachable from the package's entry points, plus the packed unreached modules, sorted. Throws if an import leaves `src/`. */
export function entryPointClosure() {
  return closureOf(['src/index.mjs', 'src/wallet/durable-journal.mjs', 'src/wallet/node-wallet-session.mjs', 'src/substrate/demos.mjs',
    'src/passive-evidence-recorder.mjs', 'src/rpc-endpoint.mjs', 'src/purchase/wallet-bridge.mjs', 'src/wallet/effect-history-public.mjs',
    'src/wallet/devnet-delivery-transport.mjs', 'src/dacs/sr2-receipts.mjs', 'src/listing/read-only-verifier.mjs',
    'src/wallet/keyless-effect-sources.mjs', 'src/host/verified-enrollment-reader.mjs', 'src/host/buyer-protocol-inputs.mjs', ...PACKED_UNREACHED_MODULES]);
}
