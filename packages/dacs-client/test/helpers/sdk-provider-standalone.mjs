import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const SDK_PROVIDER_PATH = new URL('../../src/public/portal/embedded-wallet/sdk-provider.mjs', import.meta.url);

export function loadStandaloneHelpers() {
  const source = readFileSync(SDK_PROVIDER_PATH, 'utf8');
  assert.doesNotMatch(source, /^\s*import\s+/m, 'sdk-provider.mjs stays standalone with zero imports');
  const runnable = source.replace(/^export /gm, '');
  const context = { URL, TextEncoder };
  runInNewContext(
    `${runnable}; globalThis.__helpers = { OS_DENOMINATION_REQUIRED, isCanonicalOsText, hasCanonicalOsSignedContent, assertCanonicalOsSignedContent, signatureDomainFromNetworkInfo, sameSignatureDomain, signatureDomainMessage };`,
    context,
  );
  return context.__helpers;
}
