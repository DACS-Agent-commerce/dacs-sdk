// The CLI chooses the retained seller and the real driver resumes the host stop. No wallet, seller process or network.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash } from '@kynesyslabs/dacs/canonical';
import { createScriptedTerminal } from './testnet-buy-terminal.mjs';

const buyerUrl = new URL('../../scripts/testnet-buy/buyer.mjs', import.meta.url).href;
const sellerUrl = new URL('../../scripts/testnet-buy/seller-process.mjs', import.meta.url).href;
const buyer = await import(buyerUrl), seller = await import(sellerUrl);
const walletAddress = 'TEST-buyer-address', accountId = 'local:' + walletAddress, operationId = 'pur_0123456789ABCDEF';
const claim = 'did:demos:agent:' + 'ab'.repeat(32), publicOrigin = 'https://seller.example.com';
const listing = { listingId: 'item', listingVersion: 1, seller: { identity: { presentedBy: claim }, publicEndpoint: publicOrigin } };
const terms = { listing: { listingId: 'item', version: 1, contentHash: contentHash(listing) }, seller: { claim },
  buyer: { accountId, wallet: walletAddress }, protocol: { sellerAgent: publicOrigin }, price: { amountOs: '1000000000' },
  preparedAt: '2026-11-01T12:00:00.000Z' };
const operation = { id: operationId, accountId, terms, termsHash: contentHash(terms), status: 'payment_handoff',
  state: { protocol: { listing, stage: 'seller-committed', sellerSuspension: { cause: 'writes_stopped', id: 'saved' } } } };
const retained = { accountId, operationId, token: 'tok-ended', operation };
const calls = [];
let failReadAndClose = false;
const unexpected = () => { calls.push('unexpected'); throw new Error('unexpected action'); };

mock.module(sellerUrl, { namedExports: { ...seller, startSellerProcess: async () => ({ publicOrigin, stop: async () => ({ exitCode: 0 }) }) } });
mock.module(buyerUrl, { namedExports: { ...buyer,
  openBuyerState: async () => ({ ops: { get: () => operation }, close() {} }),
  soleRetainedPurchase: () => retained,
  async composeTestnetBuyer({ selection }) {
    const binder = buyer.createSelectionBinder({ selection }), commands = buyer.sellerCommandsResolver(binder);
    const settled = { ...operation, status: 'settled_verified' };
    const service = {
      prepare: unexpected, protocolRecheck: unexpected, reportWalletResult: unexpected,
      async settleRetainedPayment(request) {
        assert.deepEqual(request, { accountId, operationId });
        return { operation: settled, verification: { outcome: 'verified', txHash: 'ab'.repeat(32) } };
      },
      verifyDealPassive: async () => ({ status: failReadAndClose ? 'unavailable' : 'verified' }),
    };
    const protocol = { async recheck(order, coords, options) {
      calls.push({ endpoint: commands(order).endpoint, id: options.resumeSuspensionId });
      return { ...order, state: { protocol: { listing, stage: 'delivered' } } };
    } };
    return {
      accountId, walletAddress, service, wallet: { request: unexpected }, async close() { if (failReadAndClose) throw new Error('test close'); },
      soleRetainedOperation: () => retained, soleRetainedPurchase: () => retained, openPassiveService: () => ({}),
      verifier: { async verify() { calls.push('missing'); return { transactable: false, disposition: 'not-found' }; } },
      registerVerifiedSeller: unexpected, retainPaidSeller: binder.retainPaidSeller,
      ...buyer.paidRecovery({ service, protocol, accountId, operationId, coordinates: { get: () => ({ verifiedAt: terms.preparedAt }) } }),
    };
  },
} });
const { runTestnetBuy } = await import('../../scripts/testnet-buy.mjs');

async function recover(t) {
  calls.length = 0;
  const root = await mkdtemp(join(tmpdir(), 'dacs-recovery-')), dir = join(root, 'saved');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir, { mode: 0o700 });
  const policy = { use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 };
  const options = { 'state-dir': dir, 'seller-data-dir': join(root, 'seller'), 'seller-enrollment-file': join(root, 'enrollment.json'),
    'directory-origin': 'https://directory.example.com', rpc: 'https://rpc.example.com/', 'transport-authority': 'TEST-authority',
    'buyer-address': walletAddress, 'listing-id': 'item', 'listing-version': '1', 'seller-claim': claim, 'fee-ceiling-os': '18000000000',
    'purchase-policy': join(dir, 'purchase-policy.json'), keystore: join(root, 'unused'), result: join(root, 'result.json') };
  await writeFile(options['purchase-policy'], canonicalize(policy) + '\n', { mode: 0o600 });
  await writeFile(options['seller-enrollment-file'], '{"entries":[]}', { mode: 0o600 });
  await writeFile(join(dir, 'purchases.sqlite'), '', { mode: 0o600 });
  const term = createScriptedTerminal();
  term.input.isTTY = term.output.isTTY = true;
  term.input.setRawMode = on => { if (on) queueMicrotask(() => term.send('TEST')); };
  const io = { stdin: term.input, stdout: term.output, stderr: term.output, now: () => Date.parse(terms.preparedAt) + 3600_000 };
  const argv = ['buy', ...Object.entries(options).flatMap(([name, value]) => ['--' + name, value])];
  const clock = { now: () => 5000, setTimer: setTimeout, clearTimer: clearTimeout };
  const exit = await runTestnetBuy({ argv, io, clock, fetchImpl: unexpected, spawnImpl: unexpected });
  return { exit, output: term.written(), record: JSON.parse(await readFile(options.result, 'utf8')) };
}

test('buy after expiry reaches the original delegated seller without a current directory summary', async t => {
  const { exit, output, record } = await recover(t);
  assert.equal(exit, 0, output);
  assert.deepEqual(calls, ['missing', { endpoint: publicOrigin, id: 'saved' }]);
  assert.equal(record.stop.reason, 'none');
});

test('a failed buyer close preserves the original readback failure and action', async t => {
  failReadAndClose = true;
  t.after(() => { failReadAndClose = false; });
  const { exit, record } = await recover(t);
  assert.equal(exit, 1);
  assert.deepEqual(record.stop, { reason: 'unknown-outcome', code: 'payment_read_unverified',
    action: 'readback_same_state_dir_before_new_buy', closeCode: 'buyer_close_failed' });
  assert.equal(record.steps.at(-1).code, 'buyer_close_failed');
});
