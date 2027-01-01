// Populate both release tables in the test loader only, before either host imports the SDK.
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { PHASE1_POLICY } from '../../../../dist/ingress/v1/profile/policy.js';
import { load as loadBlocks } from '../../../../test/kit-client/seller-release-fixture.mjs';
export { initialize } from '../../../../test/kit-client/seller-release-fixture.mjs';

export async function load(url, context, next) {
  const loaded = await loadBlocks(url, context, next);
  if (!url.endsWith('/dist/ingress/v1/profile/policy.js')) return loaded;
  const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const profile = { ...PHASE1_POLICY.active, chainIdentity, pinVersion };
  const source = String(loaded.source);
  if (!source.includes('declared: []')) throw new Error('expected an undeclared build');
  return { ...loaded, source: source.replace('declared: []', 'declared: [' + JSON.stringify(profile) + ']') };
}
