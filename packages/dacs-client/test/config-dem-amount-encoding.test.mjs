// DACS_DEM_AMOUNT_ENCODING=dem-number stays available for reading, while signing paths refuse it with os_denomination_required.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { beforeEach } from 'node:test';
import { pathToFileURL } from 'node:url';
import { setPurchaseAdmission, T0 } from './helpers/wire-client-fixture.mjs';

beforeEach((t) => t.mock.method(Date, 'now', () => T0));

const { compositionWorld, ACCOUNT_ID } = await import('./helpers/public-composition-world.mjs');
const { createPurchaseService: createInternalPurchaseService } = await import('../src/purchases.mjs');

const SCRATCH_SWITCH = {
  env: 'DACS_SCRATCH_SWITCH',
  configKey: 'scratchSwitch',
  kind: 'enum',
  values: ['off', 'on'],
  default: 'off',
  deployValue: 'off',
  operatorNote: 'An unrelated switch that lets config.mjs load.',
};
const sourceText = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');

async function loadConfigModule(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dem-amount-encoding-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'switches'));
  writeFileSync(join(dir, 'switches', `${SCRATCH_SWITCH.env}.switch`), JSON.stringify(SCRATCH_SWITCH));
  for (const file of ['purchase-limits.mjs', 'switch-files.mjs']) writeFileSync(join(dir, file), sourceText(file));
  writeFileSync(join(dir, 'config.mjs'), sourceText('config.mjs'));
  return import(pathToFileURL(join(dir, 'config.mjs')).href);
}

const BASE_ENV = {
  DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:8787',
  DACS_ALLOW_INSECURE_LOCALHOST: '1',
  DACS_OAUTH_COOKIE_KEYS: 'a'.repeat(64),
  DACS_DATA_DIR: '.data',
};

test('loadConfig keeps dem-number for reading and refuses it when embedded wallet signing is enabled', async (t) => {
  const { loadConfig } = await loadConfigModule(t);
  assert.equal(loadConfig(BASE_ENV).demAmountEncoding, 'os-string');
  assert.equal(loadConfig({ ...BASE_ENV, DACS_DEM_AMOUNT_ENCODING: 'dem-number' }).demAmountEncoding, 'dem-number');
  assert.equal(
    loadConfig({
      ...BASE_ENV,
      DACS_DEM_AMOUNT_ENCODING: 'dem-number',
      DACS_EMBEDDED_WALLET_WRITES: 'testnet-held',
      DACS_CHAIN_RPC_URL: 'https://rpc.example.invalid',
      DACS_CHAIN_NETWORK: 'demos-testnet',
    }).demAmountEncoding,
    'dem-number',
  );
  assert.throws(
    () => loadConfig({
      ...BASE_ENV,
      DACS_DEM_AMOUNT_ENCODING: 'dem-number',
      DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback',
      DACS_CHAIN_RPC_URL: 'http://127.0.0.1:53550',
    }),
    (err) => err?.code === 'os_denomination_required',
  );
});

test('purchase signing paths refuse dem-number with os_denomination_required while readback stays available', async (t) => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const world = await compositionWorld(t);
  const service = createInternalPurchaseService({
    db: world.db,
    ops: world.ops,
    coordinates: world.coordinates,
    store: world.store,
    chain: world.chain,
    protocol: world.protocol,
    accounts: { listWallets: () => [{ address: world.wallet.address }] },
    verifier: { verify: async () => assert.fail('dem-number refuses before listing verification') },
    challenges: {},
    config: { demAmountEncoding: 'dem-number', publicOrigin: 'https://portal.example.invalid' },
    purposes: { APPROVE_PURCHASE: 'TEST-approve' },
    feeCeilingOs: '50000000000',
  });

  // Preparing a payment handoff for signing refuses with os_denomination_required and leaves DB untouched.
  const approved = world.seed({ status: 'approved', key: 'TEST-dem-number-handoff', protocolTerms: world.nativeTerms, currentListing: true });
  const beforeHandoff = world.rows();
  await assert.rejects(
    service.prepareHandoff({ operationId: approved.operation.id, token: approved.token }),
    (err) => err?.code === 'os_denomination_required',
  );
  assert.equal(world.rows(), beforeHandoff);

  // Preparing a cancel release self-transfer for signing refuses with os_denomination_required and leaves DB untouched.
  const handedOff = world.seed({ status: 'payment_handoff', key: 'TEST-dem-number-cancel', handoff: true });
  const beforeCancel = world.rows();
  await assert.rejects(
    service.cancel({ accountId: ACCOUNT_ID, operationId: handedOff.operation.id }),
    (err) => err?.code === 'os_denomination_required',
  );
  assert.equal(world.rows(), beforeCancel);

  // An already handed-off purchase stays readback-only without throwing os_denomination_required.
  const readback = await service.prepareHandoff({ operationId: handedOff.operation.id, token: handedOff.token });
  assert.equal(readback.payload, null);
  assert.equal(readback.refused, 'native_payment_already_issued');
});
