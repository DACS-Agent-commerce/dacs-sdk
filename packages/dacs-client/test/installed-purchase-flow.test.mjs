// The client archive as it ships, installed in an empty directory outside the checkout: a new purchase's Start reads and verifies
// the seller's discovery document through the installed modules, and a held copy of the same package reads nothing. The only
// unshipped piece is the test's discovery loader, copied into the app, which gives the installed endpoint-proof module a stand-in
// seller instead of DNS and TLS; the Listing verifier and service are the host's inputs, as in any composition.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyCompositionFiles, copyWithAdmission, installPackedPair } from './helpers/packed-install.mjs';

// Prepares a purchase in the composition world over the installed package and runs its Start; prints one line of JSON.
const START_APP = `
import { registerHooks } from 'node:module';
import { resolve } from './test/helpers/discovery-connector-loader.mjs';
registerHooks({ resolve });
const { compositionWorld } = await import('./test/helpers/public-composition-world.mjs');
const outcome = (work) => work().then(() => 'ok', (error) => error.code ?? error.cause?.code ?? String(error));
const world = await compositionWorld({ after() {} });
let operation;
const prepared = await outcome(async () => { operation = world.saveBegin((await world.prepare()).operation); });
const started = operation
  ? await outcome(() => world.service.agreementIdentity({ operationId: operation.id, token: world.ops.handoffTokenFor(operation.id), address: world.wallet.address }))
  : 'not prepared';
process.stdout.write(JSON.stringify({ prepared, started, discoveryReads: world.counters.sellerLookups }) + '\\n');
process.exit(0);
`;
// Loads the installed package root and reports the installed purchase admission.
const ROOT_APP = `
const client = await import('@kynesyslabs/dacs-client');
const { PURCHASE_ADMISSION } = await import('./node_modules/@kynesyslabs/dacs-client/src/dacs/purchase-admission-state.mjs');
process.stdout.write(JSON.stringify({ loaded: typeof client.createProtocolPurchases === 'function', admission: PURCHASE_ADMISSION }) + '\\n');
`;
const lastLine = (output) => JSON.parse(String(output).trim().split('\n').at(-1));

test('an archive installed outside the checkout runs the production new-purchase discovery path through the unshipped fixture loader and fails if a required client module is missing from files', (t) => {
  const { app, run } = installPackedPair(t);
  copyCompositionFiles(app);
  writeFileSync(join(app, 'start.mjs'), START_APP);
  writeFileSync(join(app, 'root.mjs'), ROOT_APP);
  assert.deepEqual(lastLine(run(process.execPath, ['start.mjs'], app)), { prepared: 'ok', started: 'ok', discoveryReads: 1 });
  assert.deepEqual(lastLine(run(process.execPath, ['root.mjs'], app)), { loaded: true, admission: 'testnet-tp1' });
  // Without a module the root's import closure reaches, the installed package does not load.
  rmSync(join(app, 'node_modules/@kynesyslabs/dacs-client/src/dacs/endpoint-proof.mjs'));
  assert.throws(() => run(process.execPath, ['root.mjs'], app), /ERR_MODULE_NOT_FOUND|Cannot find module/);
  // The hold control: a held copy of the same package installs and loads with purchases held, and its Start reads no discovery.
  const held = installPackedPair(t, { clientDir: copyWithAdmission(t, 'held') });
  copyCompositionFiles(held.app);
  writeFileSync(join(held.app, 'start.mjs'), START_APP);
  writeFileSync(join(held.app, 'root.mjs'), ROOT_APP);
  assert.deepEqual(lastLine(held.run(process.execPath, ['root.mjs'], held.app)), { loaded: true, admission: 'held' });
  const heldStart = lastLine(held.run(process.execPath, ['start.mjs'], held.app));
  assert.equal(heldStart.discoveryReads, 0, JSON.stringify(heldStart));
  assert.notEqual(heldStart.started, 'ok', JSON.stringify(heldStart));
});
