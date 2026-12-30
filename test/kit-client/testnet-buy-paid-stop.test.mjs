import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs-client';
import { createPaidApprovedWalletFactory } from '../../scripts/testnet-buy/approval.mjs';

for (const payment of [true, false]) {
  const write = payment ? 'payment' : 'Agreement';
  test('the approved ' + write + ' checks the terminal stop synchronously before each effect', async () => {
    let stopped = false, pass, released = 0;
    const local = Object.freeze({ connectionId: 'test' });
    const binding = Object.freeze({ local, localDigest: createHash('sha256').update(canonicalize(local)).digest('hex'),
      profile: Object.freeze({}), recordDigest: 'test', authorityDigest: 'test' });
    const approval = { stopped: () => stopped, promptExact: () => true };
    const owner = { currentLocal: () => local, acquireConnectionFence: () => ({ release() { released++; } }) };
    const view = { preparePaidWrite: () => ({ content: {}, prepared: {} }), authorizePaidWrite: () => ({}),
      request() { assert.fail('no wallet request'); } };
    const session = { binding, walletFactory: () => view, effectPass: options => options, runInEffectPass(handle) { pass = handle; } };
    const factory = createPaidApprovedWalletFactory({ session, owner, binding, approval, ceilingOs: '1', now: Date.now });
    const transfer = { type: 'native', amount: '1', data: ['native', { nativeOperation: 'send', args: ['recipient', '1'] }] };
    const request = { method: 'sendTransaction', params: [payment ? { content: transfer } : { artifactKind: 'Agreement' }] };
    await factory().request(request, { agreedAmountOs: '1' });
    assert.equal(released, 1);
    for (const phase of ['sign', 'confirmTx', 'broadcastTx']) {
      const check = () => { for (const step of pass.synchronousChecks) step({ phase }); };
      stopped = false;
      assert.equal(await pass.finalStop({ phase }), false);
      check();
      stopped = true;
      assert.throws(check, { code: 'writes_stopped' }, phase);
    }
  });
}
