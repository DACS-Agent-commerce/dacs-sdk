import test from 'node:test';
import assert from 'node:assert/strict';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';
import { openDatabase, transaction, isUniqueViolation } from './helpers/purchase-integrity-database.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const { OFFLINE_AGREEMENT_MODE } = await import('../src/dacs/protocol-purchases.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { ADDITIONAL_FEE_UNSUPPORTED } = await import('../src/dacs/chain.mjs');

const wallet = '0x' + 'a'.repeat(64), identity = 'c'.repeat(64);
const unavailable = 'buyer_balance_unavailable';
const failure = (code) => Object.assign(new Error('failed for ' + wallet), { kind: 'invalid', code });

function world(t) {
  setPurchaseAdmission('testnet-tp1');
  const db = openDatabase(':memory:');
  t.after(() => { db.close(); setPurchaseAdmission('held'); });
  const accountId = 'TEST-buyer', warnings = [], starts = [];
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'TEST', accountId, new Date().toISOString());
  const ops = createOperationStore({ db, handoffSecret: 'TEST-' + 'offline-approval-'.repeat(3) });
  const chain = { network: 'testnet', pinnedIdentity: identity, networkIdentity: async () => ({ identity, mode: 'public-chain-read' }),
    getAddressBalance: () => 10n ** 15n, getTransactionFees: () => 1n, getAddressNonce: () => 0 };
  const service = createPurchaseService({ db, ops, chain, coordinates: createCoordinateStore({ db }), store: { transaction, isUniqueViolation },
    purposes: { APPROVE_PURCHASE: 'TEST-host-approval' }, challenges: {}, accounts: { listWallets: () => [{ address: wallet }] },
    logger: { warn: (...args) => warnings.push(args) }, feeCeilingOs: '50000000000',
    verifier: { verify: async () => ({ transactable: true, anchor: { kind: 'storage-program', locator: 'TEST-locator' }, checks: [],
      contentHash: identity, price: { amount: '1', amountOs: '1000000000' }, payee: '0x' + 'b'.repeat(64), evidence: {}, listing: { seller: {}, offering: { title: 'TEST' } } }) },
    protocol: { available: true, supportsMode: () => true, assertSellerAdmission: async () => {}, identityRequest: () => starts.push('identity'),
      prepareTerms: () => ({ terms: { profile: 'TEST-profile' }, state: { stage: 'identity', attempts: [] } }) },
    config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.invalid', purchaseLimits: { maxUnpaidPerAccount: 10, maxUnpaidPerWallet: 10, maxStartsPerHour: 10 } } });
  const prepare = () => service.prepare({ accountId, listingId: 'TEST-listing', version: 1, seller: 'TEST-seller', idempotencyKey: 'TEST-key',
    walletAddress: wallet, protocol: OFFLINE_AGREEMENT_MODE });
  const start = (operationId) => service.agreementIdentity({ operationId, token: ops.handoffTokenFor(operationId), address: wallet });
  const effects = () => [db.prepare('SELECT total_changes() n').get().n, starts.length];
  return { chain, prepare, start, warnings, effects };
}

function checkWarning(warnings, code) {
  assert.equal(warnings.length, 1);
  const [event, data] = warnings.shift();
  assert.equal(event, 'buyer_funds_read_failed');
  assert.equal(data.errorCode, code);
  assert.ok(!JSON.stringify(data).includes(wallet));
}

test('Prepare waits for both failed reads and reports the explicit fee refusal in either order', async (t) => {
  const { chain, prepare, warnings, effects } = world(t);
  const before = effects();
  for (const feeFirst of [false, true]) {
    const balance = Promise.withResolvers(), fees = Promise.withResolvers(), started = Promise.withResolvers();
    const calls = [];
    chain.getAddressBalance = (...args) => { calls.push(args); return balance.promise; };
    chain.getTransactionFees = (...args) => { calls.push(args); started.resolve(); return fees.promise; };
    const refusal = assert.rejects(prepare(), { code: ADDITIONAL_FEE_UNSUPPORTED });
    await started.promise;
    assert.deepEqual(calls, [[wallet, { encoding: 'os-string' }], [{ refuseAdditionalFee: true }]]);
    const rejectBalance = () => balance.reject(failure('balance_timeout'));
    const rejectFees = () => fees.reject(failure(ADDITIONAL_FEE_UNSUPPORTED));
    (feeFirst ? rejectFees : rejectBalance)();
    await Promise.resolve();
    (feeFirst ? rejectBalance : rejectFees)();
    await refusal;
    checkWarning(warnings, ADDITIONAL_FEE_UNSUPPORTED);
    assert.deepEqual(effects(), before);
  }
});

test('Start still reads fees after a synchronous balance throw and never starts on inexact funds', async (t) => {
  const { chain, prepare, start, warnings, effects } = world(t);
  const { operation, created } = await prepare();
  assert.equal(created, true);
  const before = effects();
  let reads = 0;
  chain.getAddressBalance = () => { throw failure('balance_timeout'); };
  chain.getTransactionFees = () => { reads++; throw failure(ADDITIONAL_FEE_UNSUPPORTED); };
  await assert.rejects(start(operation.id), { code: ADDITIONAL_FEE_UNSUPPORTED });
  assert.equal(reads, 1);
  checkWarning(warnings, ADDITIONAL_FEE_UNSUPPORTED);
  for (const [balance, fee] of [[-1n, 1n], [10n, -1n], ['100', 1n], [10n, null], [undefined, 1n], [10n, 0]]) {
    chain.getAddressBalance = () => balance;
    chain.getTransactionFees = () => fee;
    await assert.rejects(start(operation.id), { code: unavailable });
    checkWarning(warnings, null);
  }
  chain.getAddressBalance = () => 10n ** 15n;
  chain.getTransactionFees = () => { throw failure('fee_timeout'); };
  await assert.rejects(start(operation.id), { code: unavailable, buyerFunding: {
    balance: 'unknown', currency: 'DEM', network: 'testnet', priceDem: '1',
    message: 'Your buyer balance is unknown; the price is 1 DEM and the balance or buyer fee reserve could not be read exactly.',
  } });
  checkWarning(warnings, 'fee_timeout');
  assert.deepEqual(effects(), before);
  chain.getTransactionFees = () => 1n;
  await start(operation.id);
  assert.deepEqual(effects(), [before[0], 1]);
  assert.deepEqual(warnings, []);
});

test('Prepare logs a null code when the balance or fee reader throws an uncoded error', async t => {
  for (const reader of ['getAddressBalance', 'getTransactionFees']) {
    await t.test(reader, async t => {
      const { chain, prepare, warnings, effects } = world(t);
      const before = effects();
      chain[reader] = () => { throw Object.assign(new Error('invalid reply for ' + wallet), { kind: 'invalid' }); };
      await assert.rejects(prepare(), { code: unavailable });
      checkWarning(warnings, null);
      assert.deepEqual(effects(), before);
    });
  }
});

test('Prepare keeps a null warning code when the fee read fulfills with null', async t => {
  const { chain, prepare, warnings, effects } = world(t);
  const before = effects();
  chain.getAddressBalance = async () => 10n;
  chain.getTransactionFees = async () => null;
  await assert.rejects(prepare(), { code: unavailable });
  assert.deepEqual(warnings, [['buyer_funds_read_failed', {
    kind: null, errorCode: null, message: 'invalid funds read',
  }]]);
  assert.deepEqual(effects(), before);
});
