// The two-sided twin of purchase-review-races.test.mjs. Two saved two-sided orders of one wallet hold the same number; each has its own mark,
// admission, approval and start point. The purchase service and its store are the real ones; the node and the source's answers are stand-ins.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { contentHash, DACS_STANDARD_PIN, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { buyer } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { createPurchaseService } from '../src/purchases.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { timedHost } from './helpers/pay-order.mjs';
import { savePaymentApproval } from './helpers/payment-approval.mjs';
import { openDatabase, transaction, isUniqueViolation } from './helpers/purchase-integrity-database.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';
import { signedTransfer } from './helpers/signed-transfer.mjs';
import { confirmedBody, transferAnswers } from './helpers/transfer-answers.mjs';
import { handoff, includedBlock, nativeTerms } from './helpers/two-sided-order.mjs';

const ACCOUNT = 'TEST-buyer', { chainIdentity: CHAIN, pinVersion } = TP1_APPROVED_IDENTITY_RECORD, WALLET = buyer.address, PAYEE = '0x' + '7'.repeat(64), AMOUNT = '2500000000', NUMBER = 7;
const PROFILE = { id: 'dacs-testnet-tp1', revision: 'TP-1', base: DACS_STANDARD_PIN, chainIdentity: CHAIN, pinVersion };
const included = (hash) => ({ status: 'included', txHash: hash, payer: WALLET, payee: PAYEE, amountOs: AMOUNT, ...includedBlock(10, Date.now()) });

function world(t, { observe = included } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-review-')), file = join(dir, 'state.sqlite'), connections = [], resolved = [], issued = new Map();
  t.after(() => { for (const db of connections) db.close(); rmSync(dir, { recursive: true, force: true }); });
  const chain = { network: 'testnet', pinnedIdentity: CHAIN, rpcOrigin: 'https://rpc.invalid', evidenceMode: 'public-chain-read',
    networkIdentity: async () => ({ identity: CHAIN, mode: 'public-chain-read' }), ...transferAnswers((hash) => observe(hash), NUMBER) };
  const source = {
    readIssuedPaymentForHandoff(op) {
      const signedTransaction = issued.get(op.id);
      return signedTransaction ? { status: 'issued', hash: signedTransaction.hash, signedTransaction } : { status: 'none' };
    },
    nativePaymentSuperseded: async (op) => { resolved.push(op.id); return true; }, nativeIntentsSupersededBy: async () => null,
  };
  let active;
  const open = () => {
    const db = openDatabase(file, { twoSided: true }), ops = createOperationStore({ db, handoffSecret: 'TEST-review-secret-'.repeat(3) }), coordinates = createCoordinateStore({ db });
    connections.push(db);
    const host = timedHost({ db, transaction, accountId: ACCOUNT, provenUnpaid: () => false, identity: CHAIN });
    const service = createPurchaseService({ db, ops, coordinates, config: { nonceSlotProof: 'account' }, chain, protocol: { ...source, ...host.methods },
      store: { transaction, isUniqueViolation }, purposes: { APPROVE_PURCHASE: 'approve-purchase' }, paymentInclusionMarginMs: 180_000, networkName: 'testnet',
      purchaseChecks: { ...host.checks, finalResultFrom: 'not-active' } });
    active = { db, ops, coordinates, host, service };
  };
  open();
  active.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT, 'TEST', ACCOUNT, new Date().toISOString());

  // One order whose payment was handed to the wallet, which signed it. `reported` is an order whose hash the wallet already gave back.
  const make = (key, { reported = false, signed = true } = {}) => {
    const { db, ops, coordinates, host } = active, jobId = generateCanonicalJobId();
    const terms = { buyer: { accountId: ACCOUNT, wallet: WALLET }, seller: { payee: PAYEE, claim: 'did:demos:agent:' + '7'.repeat(64) }, price: { amountOs: AMOUNT, amount: '2.5' },
      listing: { listingId: 'TEST-listing', version: 1, contentHash: CHAIN }, network: 'testnet', rail: 'demos-native:DEM',
      domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: CHAIN },
      protocol: { ...nativeTerms, jobId, wireProfile: PROFILE } };
    const state = { protocol: { stage: 'seller-committed' } };
    host.seed(terms, state, Date.now());
    // A restart goes on with an order of the released profile only.
    terms.protocol.wireProfile = PROFILE;
    const { operation } = ops.createIdempotent({ accountId: ACCOUNT, kind: 'purchase', idempotencyKey: key, request: { key }, status: 'approved', terms, termsHash: contentHash(terms), state, jobId,
      expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    savePaymentApproval(db, operation, Date.now());
    const content = { ...confirmedBody(included(CHAIN), NUMBER).content, timestamp: Date.now() + issued.size }, number = { nonceFence: NUMBER - 1, expectedNonce: NUMBER };
    const { payloadHash } = coordinates.save({ operationId: operation.id, kind: 'native-dem-transfer', network: 'testnet', from: WALLET, ...number, target: PAYEE, amountOs: AMOUNT, payload: { content } });
    ops.transition(operation.id, 'approved', 'payment_handoff', handoff(operation, { ...number, payloadHash, proofStart: host.checks.proofStart() }));
    if (signed) issued.set(operation.id, signedTransfer(content, { address: WALLET, signHex: (hash) => '0x' + buyer.signBytes(Buffer.from(hash)).toString('hex') }));
    if (reported) {
      assert.equal(coordinates.reportHash(operation.id, issued.get(operation.id).hash), true);
      ops.transition(operation.id, 'payment_handoff', 'broadcast_reported');
    }
    return operation;
  };
  return { make, resolved, restart: open, hashOf: (op) => issued.get(op.id)?.hash,
    verify: (op) => active.service.verifyDeal({ accountId: ACCOUNT, operationId: op.id, txHash: issued.get(op.id)?.hash }),
    snapshot: (op) => ({ operation: active.ops.get(ACCOUNT, op.id), coordinate: active.coordinates.get(op.id), events: active.ops.history(op.id) }) };
}

for (const terminal of ['settled_verified', 'payment_mismatch', 'superseded']) for (const late of ['failed', 'unknown']) {
  test(`a late ${late} read preserves the two-sided purchase after a ${terminal} check`, async (t) => {
    let enter, release, calls = 0;
    const entered = new Promise((resolve) => { enter = resolve; }), gate = new Promise((resolve) => { release = resolve; });
    const w = world(t, { observe: async (hash) => {
      if (++calls === 1) { enter(); await gate; return { status: late, txHash: hash }; }
      return { ...included(hash), ...(terminal === 'payment_mismatch' ? { payee: '0x' + '8'.repeat(64) } : {}) };
    } });
    const op = w.make('delayed', { reported: true }), pending = w.verify(op);
    await entered;
    try {
      const winner = terminal === 'superseded' ? w.make('settler', { reported: true }) : op;
      await w.verify(winner);
      const before = w.snapshot(op);
      assert.equal(before.operation.status, { settled_verified: 'settled_verified', payment_mismatch: 'payment_uncertain', superseded: 'broadcast_reported' }[terminal]);
      release();
      await pending;
      if (terminal !== 'superseded') return assert.deepEqual(w.snapshot(op), before, 'late unverified data writes neither state, observation nor events');
      const after = w.snapshot(op);
      assert.equal(w.snapshot(winner).operation.status, 'settled_verified');
      assert.deepEqual([after.coordinate.verifiedAt, after.coordinate.reportedTxHash, after.operation.status], [null, w.hashOf(op), late === 'failed' ? 'payment_uncertain' : 'broadcast_reported']);
    } finally { release(); }
  });
}

test('a competing two-sided purchase stays open through retry and restart', async (t) => {
  const w = world(t), settler = w.make('settler'), other = w.make('other', { signed: false });
  const first = await w.verify(settler);
  assert.deepEqual([first.operation.status, first.verification.outcome], ['settled_verified', 'not-proven'], 'paid at one node; this world has no signed blocks to prove it');
  const saved = w.snapshot(other);
  assert.equal(saved.operation.status, 'payment_handoff');
  assert.deepEqual([saved.coordinate.reportedTxHash, saved.coordinate.observation, saved.coordinate.verifiedAt], [null, null, null]);
  const paid = w.snapshot(settler);
  w.restart();
  await w.verify(settler);
  await w.verify(other);
  // While the other order is open, each check asks the source again about the paid order, and only about that one.
  assert.deepEqual([...new Set(w.resolved)], [settler.id]);
  assert.deepEqual([w.snapshot(settler), w.snapshot(other)], [paid, saved], 'a retry changes neither order and adds no second event');
});
