import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const [, , side, root, revision] = process.argv;
const moduleURL = new URL('../../dist/ingress/v1/profile/policy.js', import.meta.url).href;
if (revision === 'TEST-next') registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url !== moduleURL) return loaded;
  const source = Buffer.from(loaded.source).toString().replace(/(export const PHASE1_PROFILE_REVISION = )"[^"]+"/, '$1"TEST-next"');
  return { ...loaded, source };
} });
const { TP1_PROFILE_REVISION, TP1_PROFILE_REVISIONS } = await import('@kynesyslabs/dacs/wire');
assert.equal(TP1_PROFILE_REVISION, revision);
assert.deepEqual(TP1_PROFILE_REVISIONS, [TP1_PROFILE_REVISION]);

if (side === 'seller') (await import('../../packages/dacs-seller/src/dacs/seller-start.mjs')).checkSellerStart(root);
else {
  // The check of the buyer command before it opens the directory. The command itself prints only the code.
  try { await (await import('../../scripts/testnet-buy/buyer.mjs')).checkBuyerDirectory(root); }
  catch (error) {
    if (error?.code !== 'previous_purchase_open') throw error;
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
