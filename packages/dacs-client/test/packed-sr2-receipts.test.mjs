// The SR-2 receipt entry as a consumer installs it: packed archives in an empty directory outside the checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { relative } from 'node:path';
import { installPackedPair, sdkDir } from './helpers/packed-install.mjs';
import { childOwnStderr, runFreshChild } from './helpers/fresh-node-child.mjs';

test('the installed client exposes only the bounded SR-2 read and receipt methods', t => {
  const { app } = installPackedPair(t);
  assert.ok(relative(sdkDir, app).startsWith('..'));
  // The source is the installed transport module itself, loaded by file so it shares the entry's capability registry.
  const child = runFreshChild(t, `
    import assert from 'node:assert/strict';
    import {writeFileSync} from 'node:fs';
    import {pathToFileURL} from 'node:url';
    const entry = await import('@kynesyslabs/dacs-client/dacs/sr2-receipts');
    const installed = pathToFileURL(process.cwd() + '/node_modules/@kynesyslabs/dacs-client/src/wallet/devnet-native-transport.mjs');
    const {createDevnetAgreementTransport} = await import(installed.href);
    const refuse = () => { throw new Error('TEST-read-only'); };
    const pins = {network: 'testnet', chainIdentity: 'f'.repeat(64), pinVersion: 'TEST-sr2', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-sr2-owner'};
    const context = {network: pins.network, endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, connectionId: 'TEST-connection'};
    const source = createDevnetAgreementTransport({expected: pins, fetchImpl: refuse,
      boundary: {holdFence: refuse, withOperation: refuse, signPass: refuse, dispatchPass: refuse, signAuthentication: refuse},
      journal: {get: async () => null, put: refuse, entries: async () => [], withWalletLock: (_key, work) => work()},
      transportOwner: {getContext: () => ({...context}), acquireConnectionFence: () => ({context: {...context}, release() {}})}});
    const reader = entry.createAuthenticatedReceiptReader({rpcUrl: pins.endpoint, sourceCapability: source});
    const refused = [];
    for (const path of ['dacs/demos-sr2-adapter', 'src/dacs/demos-sr2-adapter.mjs', 'src/dacs/sr2-receipts.mjs']) {
      await assert.rejects(import('@kynesyslabs/dacs-client/' + path), {code: 'ERR_PACKAGE_PATH_NOT_EXPORTED'}, path);
      refused.push(path);
    }
    const root = await import('@kynesyslabs/dacs-client');
    writeFileSync('result.json', JSON.stringify({exports: Object.keys(entry), methods: Object.keys(reader).sort(), frozen: Object.isFrozen(reader),
      refused: refused.length, rootNames: ['createDemosSr2Adapter', 'createAuthenticatedReceiptReader'].filter(name => name in root)}));
  `, [], { directory: app });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(childOwnStderr(child.stderr), '');
  assert.deepEqual(child.result, { exports: ['createAuthenticatedReceiptReader'], methods: ['read', 'verifyReceipt'], frozen: true, refused: 3, rootNames: [] });
});
