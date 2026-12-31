import { signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { walletPaymentContent } from './helpers/signed-transfer.mjs';
import { withTransaction } from '../src/dacs/transfer-record.mjs';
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
import { buildNativeTransferPayload, createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';

const store = { transaction, isUniqueViolation }, purposes = { APPROVE_PURCHASE: 'approve-purchase' };
const { binding: { profile: wireProfile } } = await bindFixture();
const { chainIdentity: CHAIN } = wireProfile;
const wallet = createEphemeralWallet(), WALLET = wallet.address, PAYEE = '0x' + '7'.repeat(64), AMOUNT = '2500000000';
const HANDOFF_SECRET = 'TEST-'.repeat(8);
const NATIVE_PROTOCOL = { partyCheck: 'two-sided', profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment', sellerAgreementProjection: 'public-signed-create' };

// The source retains signed bytes only for the first handoff. The second
// reserves the same nonce but has no proof that its own transfer ended.
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-composed-reopen-')), file = join(dir, 'state.sqlite');
  const resolutions = [], issued = new Map();
  let active, body;
  t.after(() => { active?.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const chain = { network: 'testnet', pinnedIdentity: CHAIN, rpcOrigin: 'https://rpc.invalid', evidenceMode: 'public-chain-read',
    networkIdentity: async () => ({ identity: CHAIN, mode: 'public-chain-read' }),
    getAddressNonce: async () => 7,
    getTransaction: async hash => hash === body.hash ? body : null,
    observeTransfer: async hash => hash !== body.hash ? { status: 'pending' } : withTransaction({
      status: 'included', execution: 'executed', nonce: 7, txHash: hash, payer: WALLET, payee: PAYEE, amountOs: AMOUNT,
      blockNumber: body.blockNumber, includedAt: body.content.timestamp, sourceDisposition: 'included',
    }, body) };
  const protocol = {
    readIssuedPaymentForHandoff: async op => issued.get(op.id) ?? { status: 'none' },
    nativePaymentSuperseded: async op => { resolutions.push(op.id); return true; },
    nativeIntentsSupersededBy: async () => [],
  };
  const open = () => {
    const db = openDatabase(file, { twoSided: true });
    const { accountId } = createLocalPurchaseAccount({ db, store, wallet: WALLET });
    const ops = createOperationStore({ db, handoffSecret: HANDOFF_SECRET }), coordinates = createCoordinateStore({ db });
    const purchases = createPurchaseService({ db, ops, coordinates, chain, store, purposes, config: { nonceSlotProof: 'account' }, protocol, purchaseChecks: { finalResultFrom: 'not-active' } });
    active = { db, accountId, ops, coordinates, purchases };
  };
  open();
  const terms = { buyer: { wallet: WALLET }, seller: { payee: PAYEE, claim: 'TEST-seller' }, price: { amountOs: AMOUNT, amount: '2.5' },
    listing: { listingId: 'TEST-listing', version: 1, contentHash: CHAIN }, network: 'testnet', rail: 'demos-native:DEM',
    domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: CHAIN } };
  const make = (key, sent = false) => {
    const { ops, coordinates, accountId } = active;
    const jobId = generateCanonicalJobId(), status = sent ? 'broadcast_reported' : 'payment_handoff';
    const opTerms = { ...terms, protocol: { ...NATIVE_PROTOCOL, jobId, wireProfile } };
    const op = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status,
      jobId, terms: opTerms, termsHash: contentHash(opTerms), state: { protocol: { stage: status } }, expiresAt: new Date(Date.now() + 3600000).toISOString() }).operation;
    const payload = buildNativeTransferPayload({ from: WALLET, to: PAYEE, nonce: 7, amountOs: AMOUNT, timestamp: Date.now(), encoding: 'os-string' });
    coordinates.save({ operationId: op.id, kind: 'dem-transfer', network: 'testnet', from: WALLET, nonceFence: 6, expectedNonce: 7, target: PAYEE, amountOs: AMOUNT, payload });
    if (sent) {
      const tx = signedTransaction(walletPaymentContent(payload.content), wallet.signHex);
      issued.set(op.id, { status: 'issued', hash: tx.hash, signedTransaction: tx });
      body = { ...tx, status: 'confirmed', blockNumber: 10 };
      assert.equal(coordinates.reportHash(op.id, tx.hash), true);
    }
    return op;
  };
  return {
    resolutions, make,
    reopen: () => { active.db.close(); open(); },
    current: () => active,
    verify: (op) => active.purchases.verifyDeal({ accountId: active.accountId, operationId: op.id }),
    snapshot: (op) => ({ operation: active.ops.get(active.accountId, op.id), coordinate: active.coordinates.get(op.id), events: active.ops.history(op.id),
      consumptions: active.db.prepare('SELECT * FROM wallet_nonce_consumptions ORDER BY tx_hash').all() }),
  };
}

test('another native payment at the same number stays open after the state file reopens', async (t) => {
  const w = world(t), settler = w.make('reopen-settler', true), other = w.make('reopen-other');
  assert.equal((await w.verify(settler)).verification.outcome, 'verified');
  const saved = w.snapshot(other), settled = w.snapshot(settler);
  assert.equal(saved.operation.status, 'payment_handoff');
  assert.equal(saved.coordinate.observation, null);
  assert.deepEqual(w.resolutions, [settler.id]);
  w.reopen();
  assert.equal((await w.verify(settler)).verification.outcome, 'verified');
  // An open competitor requires another source check, without a second resolution event.
  assert.deepEqual(w.resolutions, [settler.id, settler.id]);
  assert.deepEqual(w.snapshot(settler), settled);
  assert.deepEqual(w.snapshot(other), saved, 'reopening and retrying append no resolution event');

  // Explicitly checking the second handoff sees an advanced nonce, but no hash for it.
  const checked = await w.verify(other);
  assert.deepEqual([checked.operation.status, checked.verification.outcome], ['payment_uncertain', 'hash_required']);
  const held = w.snapshot(other);
  assert.deepEqual(held.coordinate, saved.coordinate);
  assert.deepEqual(held.consumptions, saved.consumptions);
  assert.equal((await w.verify(other)).verification.outcome, 'hash_required');
  assert.deepEqual(w.snapshot(other), held);
  assert.deepEqual(w.resolutions, [settler.id, settler.id]);
});
