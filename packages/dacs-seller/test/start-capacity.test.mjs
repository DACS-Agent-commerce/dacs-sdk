import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Select the mode for the composition alone. The real host stays in its shipped mode.
const modes = 'data:text/javascript,export let KIT_TP1_VET_MODE;export function select(mode){KIT_TP1_VET_MODE=mode}';
const { select } = await import(modes);
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/cli/seller-composition.mjs') && specifier === '../host.mjs')
    return { shortCircuit: true, url: modes };
  return next(specifier, context);
} });
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs').finally(() => hook.deregister());
const { SellerConfigError } = await import('../src/cli/config.mjs');

const policy = (maxWritesPerHour, maxTotalOsPerHour) => ({ mode: 'policy', maxWritesPerHour, maxTotalOsPerHour });
for (const [mode, approval, expected] of [
  ['tp1-g3-orchestrator', policy(5, '1200000000000'), undefined],
  ['counterparty', policy(24, '1200000000000'), 4],
  ['counterparty', policy(72, '600000000000'), 2],
  ['counterparty', { mode: 'manual' }, 12],
  ['counterparty', policy(5, '1200000000000'), 'sellerApproval.maxWritesPerHour'],
  ['counterparty', policy(72, '299999999999'), 'sellerApproval.maxTotalOsPerHour'],
]) {
  test(mode + ' start capacity ' + (expected ?? 'uses the host default'), async t => {
    select(mode);
    const world = await purchaseWorld(t, { config: config => ({ ...config, sellerApproval: approval,
      ...(mode === 'counterparty' ? { clockUncertaintyMs: 0, maxFutureSkewMs: 0 } : {}) }) });
    if (typeof expected === 'string') {
      await assert.rejects(world.start({ afterFactory: () => assert.fail('invalid budget reached build') }), error => {
        assert.ok(error instanceof SellerConfigError);
        assert.equal(error.code, 'seller_config_invalid');
        assert.equal(error.field, expected);
        assert.equal(error.message, 'seller_config_invalid{' + expected + '}');
        return true;
      });
      return;
    }
    const done = new Error('stop after capability construction');
    await assert.rejects(world.start({ afterFactory(caps) {
      assert.equal(Object.hasOwn(caps, 'maxStartsPerHour'), expected !== undefined);
      assert.equal(caps.maxStartsPerHour, expected);
      throw done;
    } }), error => error === done);
  });
}
