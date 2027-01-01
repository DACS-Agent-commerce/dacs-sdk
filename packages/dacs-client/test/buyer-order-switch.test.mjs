// Run directly with a driver path to exercise a temporary patched copy. Default to the checked-in driver.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { PURCHASE_STATE_SCHEMA } = await import('../src/purchase-state-schema.mjs');
const path = fileURLToPath(import.meta.url), driver = new URL('../../../scripts/qualification-client-driver.mjs', import.meta.url);
const calls = [];
const count = name => () => { calls.push(name); };
const close = () => {}, authority = {}, binding = { profile: {} };
const inputs = { authority, sourceCapability: { chainReader: () => ({}), pins: {} }, nativePaymentEvidence: {},
  demDeliveryContext: {}, directory: {}, receiptFeeCeilings: {}, buyerMandateCapOs: '100000', close,
  nativeSellerCommitment: {}, buyerAccess: {} };
const vet = { prepareTerms: count('prepareTerms') }, checks = {};
const client = '@kynesyslabs/dacs-client';
const doubles = globalThis.switchDoubles = {
  [client]: {
    openBuyerEnrollment: () => ({ close }),
    createBuyerHostInputs: opts => ({ transportAuthority: opts.enrollment.transportAuthority ?? globalThis.transportAuthority,
      config: {}, purposes: {} }),
    createListingVerifier: () => ({}), createNativeDemDeliveryCapability: () => ({}),
    createSourceDemoSellerTransport: () => ({}), createPaidSendAuthorizer: () => count('paid'),
    createAgeSettingStore() { calls.push('ages'); return { read() {} }; },
    composePurchaseChecks() { calls.push('checks'); return { purchaseChecks: checks }; },
    createProtocolPurchases({ dacsProtocol }) {
      calls.push('protocol');
      const selected = Object.hasOwn(dacsProtocol, 'twoSidedVet');
      return { ...(selected && { vetClientFor() {}, vetStep() {} }), prepare() {
        calls.push('prepare');
        if (selected) dacsProtocol.twoSidedVet.prepareTerms();
        return selected ? { partyCheck: 'two-sided' } : {};
      } };
    },
    createPurchaseChallenges() { calls.push('challenges'); return {}; },
    createPurchaseService(options) {
      calls.push('service');
      if ('purchaseChecks' in options) {
        assert.equal(options.purchaseChecks, checks);
        calls.push('serviceChecks');
      }
      return { prepare: options.protocol.prepare };
    },
  },
  [client + '/host/buyer-protocol-inputs']: { createBuyerProtocolInputs: () => inputs },
  [client + '/host/verified-enrollment-reader']: { parseTrustedNodePin() {} },
  [client + '/node-wallet']: { createNodeTransportOwner: () => ({ close }),
    openKeystoreWalletSession: () => ({ binding, wallet: {}, close }) },
  [client + '/substrate/demos']: { createDemosPublicChainReader: () => ({}) },
  [client + '/dacs/sr2-receipts']: { createAuthenticatedReceiptReader: () => ({}) },
  [client + '/wallet/durable-journal']: { assertBuyerStoreReady() {
    if (process.argv[5] === 'ordinary-held') throw new Error('held_by_start_check');
  }, openDurableWalletJournal: () => ({ close }) },
  composition: { composeBuyerTwoSided({ recipes }) {
    calls.push('registry');
    if (!recipes) throw new Error('two_sided_registry_required');
    return { twoSidedVet: vet, purchaseChecks: checks, close: count('registryClose'),
      startCatchUp() { calls.push('catchUp'); return { stop: count('stop') }; } };
  } },
};

if (process.argv[2] === 'probe') {
  const [, , , file, configPath, mode] = process.argv;
  const url = pathToFileURL(file).href;
  const realHost = mode === 'selected-real-settings';
  const factories = {};
  for (const [module, exports] of Object.entries(doubles)) {
    if (module === 'composition') continue;
    for (const [key, fn] of Object.entries(exports)) {
      exports[key] = (...args) => {
        factories[key] = (factories[key] ?? 0) + 1;
        return fn(...args);
      };
    }
  }
  const parentURL = new URL('../src/index.mjs', import.meta.url).href;
  const sdk = await import('../src/index.mjs');
  globalThis.transportAuthority = sdk.BUYER_HOST_TRANSPORT_AUTHORITY;
  registerHooks({ resolve(name, ctx, next) {
    if (ctx.parentURL !== url) return next(name, ctx);
    if (realHost && name === client + '/substrate/demos') return next(name, ctx);
    if (name.startsWith('.') && (realHost || !name.endsWith('/two-sided-composition.mjs'))) return next(name, ctx);
    if (name.endsWith('/two-sided-composition.mjs')) name = 'composition';
    if (!Object.hasOwn(doubles, name)) return next(name, { ...ctx, parentURL });
    const real = name === 'composition' ? '' : 'export * from ' + JSON.stringify(next(name, { ...ctx, parentURL }).url) + ';';
    const source = real + 'export const {' + Object.keys(doubles[name]).join() + '} = globalThis.switchDoubles[' + JSON.stringify(name) + '];';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  } });
  const { composeBuyer } = await import(url);
  const input = { pinnedIdentity: 'a'.repeat(64), buyerPublicOrigin: 'https://buyer.invalid', listing: { listingId: 'item' },
    ...(mode.startsWith('selected') && { terms: { protocol: { partyCheck: 'two-sided' } } }) };
  const settings = { recipes: {}, partyCheck: 'two-sided' };
  if (realHost) Object.assign(settings, {
    recipes: await (await import('./helpers/simulated-buyer-recipes.mjs')).simulatedBuyerRecipes(),
    leaseMs: 10000, clockUncertaintyMs: 17, maxFutureSkewMs: 21, finalResultFrom: 'not-active',
  });
  const buyer = await composeBuyer({ configPath, input, approval: () => false, stopped: () => false,
    ...(mode.endsWith('settings') && { twoSided: settings }) }).catch(error => {
      if (!realHost) throw error;
      // The next missing release fact is deliberate. Neither reader nor composer is mocked here.
      assert.equal(error.code, 'two_sided_chain_required');
      return null;
    });
  if (!buyer) { process.stdout.write(JSON.stringify({ calls })); process.exit(0); }
  const result = await buyer.purchase.purchaseService.prepare();
  await buyer.close();
  process.stdout.write(JSON.stringify({ result, calls, factories, keys: Object.keys(buyer).sort() }));
} else {
  const file = process.argv[2] ?? fileURLToPath(driver);
  const variant = process.argv[3];
  function run(t, mode, savedTerms, refusal = 'held_by_start_check') {
    const dir = mkdtempSync(join(tmpdir(), 'switch-'));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const store = join(dir, 'store'), config = join(dir, 'config'), pass = join(dir, 'pass');
    mkdirSync(store, { mode: 0o700 });
    if (savedTerms !== undefined) {
      const db = new DatabaseSync(join(store, 'purchases.sqlite'));
      db.exec(PURCHASE_STATE_SCHEMA);
      db.exec("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('a', 'i', 's', '0')");
      db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, handoff_token_hash, expires_at, created_at, updated_at)
        VALUES ('o', 'a', 'purchase', 'k', 'r', 'agreement_pending', ?, 'h', 't', '0', '0', '0')`).run(savedTerms);
      db.close();
    }
    writeFileSync(pass, 'TEST', { mode: 0o600 });
    writeFileSync(config, JSON.stringify({ buyerKeystorePath: join(dir, 'unused'), buyerAddress: '0x' + 'a'.repeat(64),
      buyerPassphraseFd: '3', durableStoreDir: store, chainRpcOrigin: 'https://node.invalid', directoryOrigin: 'https://dir.invalid',
      publicOrigin: 'https://buyer.invalid', listingId: 'item', trustedNode: {}, buyerMandateCapOs: '100000',
      ...(mode.startsWith('selected') && { paymentInclusionMarginMs: 1000 }) }));
    const fd = openSync(pass, 'r');
    try {
      const probe = spawnSync(process.execPath, [path, 'probe', file, config, mode],
        { stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8' });
      if (mode === 'selected') {
        assert.notEqual(probe.status, 0);
        return assert.match(probe.stderr, /Error: two_sided_registry_required/);
      }
      if (mode === 'ordinary-held') {
        assert.notEqual(probe.status, 0);
        return assert.ok(probe.stderr.includes('Error: ' + refusal), probe.stderr);
      }
      assert.equal(probe.status, 0, probe.stderr);
      return JSON.parse(probe.stdout);
    } finally { closeSync(fd); }
  }
  for (const mode of ['ordinary', 'ordinary-settings']) test(mode + ' keeps the phase 0 answer and calls', t => {
    assert.deepEqual(run(t, mode), { result: {}, calls: ['protocol', 'challenges', 'service', 'prepare'],
      factories: {
        parseTrustedNodePin: 1, openDurableWalletJournal: 1, openBuyerEnrollment: 1, createBuyerHostInputs: 1,
        createNodeTransportOwner: 1, openKeystoreWalletSession: 1, createBuyerProtocolInputs: 1, createPaidSendAuthorizer: 1,
        createDemosPublicChainReader: 1, createListingVerifier: 1, createSourceDemoSellerTransport: 1,
        createAuthenticatedReceiptReader: 1, createNativeDemDeliveryCapability: 1, createProtocolPurchases: 1,
        createPurchaseChallenges: 1, createPurchaseService: 1,
      },
      keys: ['authorizeForCall', 'close', 'feeChain', 'journal', 'obtainPaidWritePermit', 'owner', 'purchase',
        'session', 'walletFactoryForBridge', 'walletForCall'] });
  });
  if (variant !== 'phase0') {
    // Past the store the next phase 0 answer is the missing secret of this folder.
    test('an ordinary start does not ask the start check about a saved ordinary order', t => run(t, 'ordinary-held', '{"protocol":{}}', 'handoff_secret_missing'));
    for (const saved of ['{"protocol":{"partyCheck":"two-sided"}}', '{"protocol":{"partyCheck":"other"}}', '{']) {
      test('an ordinary start still asks the start check about the saved terms ' + saved, t => run(t, 'ordinary-held', saved));
    }
    test('real two-sided composition passes the identity reader gate before requiring release evidence', t => {
      assert.deepEqual(run(t, 'selected-real-settings').calls, ['ages']);
    });
    test('only an explicitly selected order uses the local release', t => {
      const { result, calls } = run(t, 'selected-settings');
      assert.deepEqual(result, { partyCheck: 'two-sided' });
      assert.deepEqual(calls, ['ages', 'registry', 'protocol', 'catchUp', 'challenges', 'service', 'serviceChecks', 'prepare', 'prepareTerms', 'stop', 'registryClose']);
    });
    test('a selected order without settings cannot silently become ordinary', t => run(t, 'selected'));
  }
}
