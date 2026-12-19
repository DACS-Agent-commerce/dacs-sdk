import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('node-wallet loads with the original alpha.1 wire exports and no rig subpath', () => {
  // Hide only the later exports. Keep real TP-1 code, the package entry and
  // its entire dependency graph. Isolate the loader from the test process.
  const source = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    const wire = '@kynesyslabs/dacs/wire';
    const names = Object.keys(await import(wire)).filter(name => !['selectedNodeEndpoint', 'selectedRig'].includes(name));
    const legacy = 'data:text/javascript,' + encodeURIComponent('export { ' + names.join(',') + ' } from ' + JSON.stringify(import.meta.resolve(wire)));
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '@kynesyslabs/dacs/rig') throw new Error('original core has no rig subpath');
      if (specifier === wire) return { url: legacy, shortCircuit: true };
      return next(specifier, context);
    } });
    const wallet = await import('@kynesyslabs/dacs-client/node-wallet');
    const client = await import('@kynesyslabs/dacs-client');
    const { TP1_APPROVED_IDENTITY_RECORD } = await import(wire);
    const owner = wallet.createNodeTransportOwner({ endpoint: 'http://h/', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      transportAuthority: 'test', fetchImpl: async () => assert.fail('unexpected read') });
    try { assert.equal(owner.currentLocal().endpoint, 'http://h/'); } finally { owner.close(); }
    assert.equal(client.assertNodeRpcEndpoint({ rpcUrl: 'https://h/' }), 'https://h/');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});
