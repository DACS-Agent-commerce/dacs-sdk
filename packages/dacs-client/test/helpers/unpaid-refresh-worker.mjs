import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BOUND_PIN_VERSION, writingBoundary } from './transport-boundary.mjs';
import { OFFLINE_AGREEMENT_MODE } from '../../src/dacs/protocol-purchases.mjs';
import { closeUnpaid, walletFactsSync } from '../../src/dacs/unpaid-closing.mjs';
import { createPurchaseService } from '../../src/purchases.mjs';
import { createDevnetAgreementTransport } from '../../src/wallet/devnet-native-transport.mjs';
import { networkInfo } from './network-info.mjs';
import { accountId, claimsKey, intentFor, laneFor, now, reopen } from './unpaid-world.mjs';

const input = JSON.parse(readFileSync(0, 'utf8'));
const { action, dir, id, wallet, row, chainIdentity = 'c'.repeat(64) } = input;
const w = reopen(dir), { db, ops, coordinates, journal, transaction } = w;
const expected = { network: 'testnet', chainIdentity, pinVersion: BOUND_PIN_VERSION,
  endpoint: 'https://rpc.invalid/', transportAuthority: 'test' };
const context = { network: expected.network, endpoint: expected.endpoint, transportAuthority: expected.transportAuthority, connectionId: 'test' };
const owner = { getContext: () => context, acquireConnectionFence: () => ({ context, release() {} }) };
const ok = response => Response.json({ result: 200, response, require_reply: false, extra: null });
const calls = [];
const transport = createDevnetAgreementTransport({
  expected, transportOwner: owner, journal, now, inclusionWaitMs: 0,
  boundary: writingBoundary({ owner, journal }),
  fetchImpl: async (_url, init) => {
    const { message, extra, data } = JSON.parse(init.body).params[0];
    calls.push(message ?? extra);
    if (message === 'getBlockByNumber') return ok({ number: data.blockNumber, status: 'confirmed', hash: data.blockNumber ? 'a'.repeat(64) : chainIdentity, content: { ordered_transactions: [] } });
    if (message === 'getNetworkInfo') return ok(networkInfo(true, 0));
    throw new Error(`unexpected ${message ?? extra}`);
  },
});

const read = () => walletFactsSync(journal, { wallet, claimsKey: claimsKey(wallet), now: now() }).signed;
const close = withTransport => closeUnpaid({ db, ops, transaction, ...(withTransport ? { transport } : {}) },
  { accountId, id, why: 'admission-ended', holds: () => true, journal, claimsKey, now });

if (action === 'save') {
  await journal.put(intentFor(row), row);
  if (input.laneOpen) await journal.put(laneFor(row), row);
  assert.equal(read(), 'unknown');
} else if (action === 'check-blocked') {
  assert.equal(read(), 'unknown');
  const blocked = close(false);
  assert.equal(blocked.closed, false);
  const service = createPurchaseService({
    db, ops, coordinates, store: { transaction, isUniqueViolation: () => false }, now,
    accounts: { listWallets: () => [{ address: wallet }] },
    purposes: { APPROVE_PURCHASE: 'approve-purchase' },
    protocol: { supportsMode: mode => mode === OFFLINE_AGREEMENT_MODE },
    chain: { network: 'testnet', pinnedIdentity: chainIdentity },
    verifier: { verify: async () => { throw new Error('must not verify'); } },
    config: { demAmountEncoding: 'os-string' },
  });
  await assert.rejects(
    service.prepare({ accountId, listingId: 'TEST-listing', version: 1, seller: 'TEST-seller', idempotencyKey: 'TEST-new', walletAddress: wallet, protocol: OFFLINE_AGREEMENT_MODE }),
    { code: input.expectedCode },
  );
  assert.deepEqual(calls, []);
  if (input.laneOpen) {
    const { binding } = await transport.binding({ phase: 'bind', address: wallet });
    await assert.rejects(transport.binding({ phase: 'signature', address: wallet, binding }), { code: 'outcome_unknown' });
  }
} else if (action === 'refresh-close' || action === 'replay') {
  assert.equal(read(), 'unknown');
  const result = await close(true);
  assert.equal(result.closed, action === 'refresh-close' && input.expectClosed === true);
  assert.equal(read(), input.expectedSigned);
  assert.deepEqual(calls, input.expectCalls);
  assert.deepEqual(await journal.get(intentFor(row)), row);
}
await transport.close();
process.kill(process.pid, 'SIGKILL');
