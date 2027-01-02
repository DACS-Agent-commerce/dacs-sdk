import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// Exercise the private pass builder without opening a buyer or reading the driver's input descriptors.
const driver = readFileSync(new URL('../../scripts/qualification-client-driver.mjs', import.meta.url), 'utf8');
const definitions = driver.slice(driver.indexOf('const PASSPHRASE_CHILD_FD'), driver.indexOf('async function dispose('))
  .replace(/^export (?=function readClientConfig\()/m, '');
const paidAdapters = runInNewContext(definitions + '\npaidAdapters', {
  passContext: () => ({}), createPaidSendAuthorizer: () => async () => ({}),
  canonicalize: JSON.stringify, sha256Hex: () => 'payload',
});

for (const payment of [true, false]) {
  const write = payment ? 'payment' : 'Agreement';
  test('the ' + write + ' pass checks the stop synchronously before each effect', async () => {
    let stopped = false, pass, released = 0, reads = 0;
    const owner = { acquireConnectionFence: () => ({ release() { released++; } }) };
    const wallet = { request() { assert.fail('no wallet request'); } };
    const session = { wallet, walletFactory: () => wallet, effectPass: options => options, runInEffectPass(handle) { pass = handle; } };
    const expires = new Date(Date.now() + 60000).toISOString();
    const db = { prepare: () => ({ all() {
      reads++;
      return [{ terms: JSON.stringify({ approvalExpiresAt: expires }), state: '{}', expires_at: expires }];
    } }) };
    const adapters = paidAdapters({ session, owner, stopped: () => stopped, db });
    const request = { method: 'sendTransaction', params: [payment ? { content: { type: 'native' } } : { artifactKind: 'Agreement' }] };
    const view = payment ? adapters.walletForCall : adapters.walletFactoryForBridge({});
    const authorize = payment ? adapters.authorizeForCall : adapters.obtainPaidWritePermit;
    const paidApproval = await authorize(request, { feeCeilingOs: '1' });
    await view.request(request, { paidApproval });
    assert.equal(released, 1);
    for (const phase of ['sign', 'confirmTx', 'broadcastTx']) {
      const check = () => { for (const step of pass.synchronousChecks) step({ phase }); };
      stopped = false;
      assert.equal(await pass.finalStop({ phase }), false);
      check();
      stopped = true;
      assert.throws(check, { code: 'writes_stopped' }, phase);
    }
    assert.equal(reads, payment ? 2 : 0);
  });
}
