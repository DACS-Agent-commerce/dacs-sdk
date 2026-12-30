import { transferAnswers } from './helpers/transfer-answers.mjs';
// Purchase verification on the store an SDK buyer composes, with the state file
// closed between steps and reopened with new adapters, as after a process exit.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase, transaction, isUniqueViolation, createOperationStore } from './helpers/composed-purchase-store.mjs';
import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { createLocalPurchaseAccount } from '../src/host/local-account.mjs';
import { createPurchaseService } from '../src/purchases.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';

const store = { transaction, isUniqueViolation }, purposes = { APPROVE_PURCHASE: 'approve-purchase' };
const { binding: { profile: wireProfile } } = await bindFixture();
const { chainIdentity: CHAIN } = wireProfile;
const WALLET = '0x' + 'a'.repeat(64), PAYEE = '0x' + '7'.repeat(64), A = '1'.repeat(64), B = '2'.repeat(64), AMOUNT = '2500000000';
const HANDOFF_SECRET = 'TEST-'.repeat(8);
// The hash of the payment the source keeps for the other purchase.
const KEPT = '3'.repeat(64);
const NATIVE_PROTOCOL = { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment', sellerAgreementProjection: 'public-signed-create' };
const included = (hash) => ({ status: 'included', txHash: hash, payer: WALLET, payee: PAYEE, amountOs: AMOUNT, blockNumber: 10 });

// `chainSays` maps a hash to what the chain reports for it; a hash not in it is pending.
function world(t, { native = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-composed-reopen-')), file = join(dir, 'state.sqlite');
  const chainSays = new Map(), resolutions = [];
  let active = null, proven = false;
  t.after(() => { active?.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const chain = { network: 'testnet', pinnedIdentity: CHAIN, rpcOrigin: 'https://rpc.invalid', evidenceMode: native ? 'public-chain-read' : 'TEST-stub',
    networkIdentity: async () => ({ identity: CHAIN, mode: 'public-chain-read' }),
    ...transferAnswers(async (hash) => chainSays.get(hash) ?? { status: 'pending' }, 7) };
  const protocol = { nativePaymentSuperseded: async (op) => { resolutions.push(op.id); return true; }, nativeIntentsSupersededBy: async () => (proven ? [KEPT] : []) };
  const open = () => {
    const db = openDatabase(file);
    const { accountId } = createLocalPurchaseAccount({ db, store, wallet: WALLET });
    const ops = createOperationStore({ db, handoffSecret: HANDOFF_SECRET }), coordinates = createCoordinateStore({ db });
    const purchases = createPurchaseService({ db, ops, coordinates, chain, store, purposes, config: native ? { nonceSlotProof: 'account' } : {}, ...(native ? { protocol } : {}) });
    active = { db, accountId, ops, coordinates, purchases };
  };
  open();
  const terms = { buyer: { wallet: WALLET }, seller: { payee: PAYEE, claim: 'TEST-seller' }, price: { amountOs: AMOUNT, amount: '2.5' },
    listing: { listingId: 'TEST-listing', version: 1, contentHash: CHAIN }, network: 'testnet', rail: 'demos-native:DEM',
    domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: CHAIN } };
  const make = (key, hash = null) => {
    const { ops, coordinates, accountId } = active;
    const jobId = generateCanonicalJobId(), status = hash ? 'broadcast_reported' : 'payment_handoff';
    const opTerms = { ...terms, protocol: { ...(native ? NATIVE_PROTOCOL : {}), jobId, wireProfile } };
    const op = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status,
      jobId, terms: opTerms, termsHash: contentHash(opTerms), state: { protocol: { stage: status } }, expiresAt: new Date(Date.now() + 3600000).toISOString() }).operation;
    coordinates.save({ operationId: op.id, kind: 'native-dem-transfer', network: 'testnet', from: WALLET, nonceFence: 6, expectedNonce: 7, target: PAYEE, amountOs: AMOUNT, payload: { content: { nonce: 7 } } });
    if (hash) assert.equal(coordinates.reportHash(op.id, hash), true);
    return op;
  };
  return {
    chainSays, resolutions, make,
    // From here on the source proves that the kept payment can never run.
    prove: () => { proven = true; },
    reopen: () => { active.db.close(); open(); },
    current: () => active,
    verify: (op) => active.purchases.verifyDeal({ accountId: active.accountId, operationId: op.id }),
    snapshot: (op) => ({ operation: active.ops.get(active.accountId, op.id), coordinate: active.coordinates.get(op.id), events: active.ops.history(op.id),
      consumptions: active.db.prepare('SELECT * FROM wallet_nonce_consumptions ORDER BY tx_hash').all() }),
  };
}




test('another native payment at the same number stays open after the state file reopens', async (t) => {
  const w = world(t, { native: true }), settler = w.make('reopen-settler'), other = w.make('reopen-other');
  const hash = w.recordIssued(settler);
  w.chainSays.set(hash, w.included(hash));
  assert.equal((await w.verify(settler)).verification.outcome, 'verified');
  const saved = w.snapshot(other);
  assert.equal(saved.operation.status, 'payment_handoff');
  assert.equal(saved.coordinate.observation, null);
  const resolved = w.resolutions.length;
  w.reopen();
  await w.verify(settler);
  // With no row naming the transfer, verify answers no_transaction_reported and leaves the purchase open.
  assert.equal((await w.verify(other)).verification.outcome, 'no_transaction_reported');
  assert.equal(w.resolutions.length, resolved, 'the resolved lane is not resolved again');
  assert.deepEqual(w.snapshot(other), saved, 'reopening and retrying append no resolution event');
});
