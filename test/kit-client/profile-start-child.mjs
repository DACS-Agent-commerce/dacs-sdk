import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';

const [, , side, root, revision, action] = process.argv;
const moduleURL = new URL('../../dist/ingress/v1/profile/policy.js', import.meta.url).href;
if (revision === 'TEST-next') registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url !== moduleURL) return loaded;
  const source = Buffer.from(loaded.source).toString().replace(/(export const PHASE1_PROFILE_REVISION = )"[^"]+"/, '$1"TEST-next"');
  return { ...loaded, source };
} });
const { PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { TP1_PROFILE_REVISION, TP1_PROFILE_REVISIONS } = await import('@kynesyslabs/dacs/wire');
assert.equal(TP1_PROFILE_REVISION, revision === 'TEST-next' ? 'TEST-next' : PHASE1_PROFILE_REVISION);
assert.deepEqual(TP1_PROFILE_REVISIONS, [TP1_PROFILE_REVISION]);

if (action === 'inspect') {
  if (side === 'seller') (await import('../../packages/dacs-seller/src/dacs/seller-start.mjs')).checkSellerStart(root);
  else await (await import('../../scripts/testnet-buy/buyer.mjs')).checkBuyerDirectory(root);
} else if (side === 'seller') {
  const { main } = await import('../../packages/dacs-seller/src/cli/main.mjs');
  process.exitCode = await main(['start', '--data-dir', root]);
} else {
  const { runTestnetBuy } = await import('../../scripts/testnet-buy.mjs');
  const absent = join(root, 'unused');
  process.exitCode = await runTestnetBuy({ argv: ['readback', '--state-dir', root, '--rpc', 'TEST', '--transport-authority', 'TEST',
    '--keystore', absent, '--buyer-address', 'TEST', '--purchase-policy', absent, '--result', root + '.result'],
  io: { stdin: { isTTY: true }, stdout: { isTTY: true, write: text => process.stdout.write(text) } } });
}
