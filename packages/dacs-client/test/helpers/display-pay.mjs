import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { account, orders } from './display-orders.mjs';
import { checkpoint } from './payment-proof-world.mjs';

const { createPurchaseService, createCoordinateStore, createSqlitePurchaseStore } = await import('../../src/index.mjs');
const { bindHostStop } = await import('../../src/host-stop.mjs');
const { binding, currentLocal } = await bindFixture();

export function payHost(t, file, existing) {
  const w = orders(t, file), { ops, db, checks } = w;
  const id = existing ?? w.seed('payment', true);
  const { terms, state, expiresAt } = w.get(id);
  if (!existing) {
    Object.assign(terms.domain, { network: terms.network, rail: terms.rail });
    Object.assign(terms.protocol, {
      profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment',
      sellerAgreementProjection: 'public-signed-create',
    });
    state.protocol.agreement.artifact = { terms: { deadline: Date.parse(expiresAt) } };
    db.prepare('UPDATE operations SET terms=?, terms_hash=?, state=? WHERE id=?')
      .run(JSON.stringify(terms), contentHash(terms), JSON.stringify(state), id);
  }
  const store = createSqlitePurchaseStore(), coordinates = createCoordinateStore({ db });
  // The host and wallet are local doubles. Use the actual SDK challenge binding,
  // approval transition, handoff, payment lane gate, permit and result path.
  const calls = [], permit = {}, address = terms.buyer.wallet;
  const challenges = {
    issue({ purpose, address, accountId, binding }) {
      db.prepare('INSERT INTO challenges VALUES (?,?,?,?,?,?,?,?,NULL,NULL)').run(id, id, purpose, accountId,
        JSON.stringify(binding), 'test approval', new Date().toISOString(), expiresAt);
      return { challengeId: id, binding, address, message: 'test approval' };
    },
    verifyAndConsume({ expectedBinding, signature, challengeId, consumedBy }) {
      const row = db.prepare('SELECT binding FROM challenges WHERE id=?').get(challengeId);
      assert.deepEqual(expectedBinding, { ...JSON.parse(row.binding), address });
      assert.equal(signature, '0x' + '1'.repeat(128));
      const saved = db.prepare("UPDATE challenges SET consumed_by=?, consumed_at=? WHERE id=? AND consumed_at IS NULL").run(consumedBy, new Date().toISOString(), challengeId);
      assert.equal(saved.changes, 1);
      return { challengeId, address };
    },
  };
  Object.assign(checks, { requiredCredentials: () => 'current', proofStart: () => checkpoint(100),
    walletFactsSync: assert.fail, closeUnpaid: assert.fail, closingText: assert.fail, provePayment: assert.fail });
  const protocol = {
    available: true, usePaymentClock() {}, vetStep: assert.fail, recheckCommitment() {}, refreshCredentials: () => true,
    twoSidedStep: (_op, save) => store.transaction(db, save), assertSellerReceiptReservation() {},
    withNativePaymentLane: (_op, run) => run(), nativePaymentTermsCancelled: () => false,
    nativePaymentRefused: () => false, readIssuedPaymentForHandoff: () => ({ status: 'unknown' }),
    readNativePaymentLane(op, _key, timeLeft) {
      assert.ok(timeLeft() > 0);
      assert.ok(coordinates.get(op.id));
      ops.transition(id, 'payment_handoff', 'payment_handoff', {
        event: 'lane', state: { protocol: { ...op.state.protocol, nativePaymentLaneIssued: true } },
      });
    },
  };
  const chain = { network: terms.network, pinnedIdentity: terms.domain.chainIdentity,
    networkIdentity: () => ({ identity: terms.domain.chainIdentity }), getAddressNonce: () => 1,
    getTransactionFees: () => 1n, getAddressBalance: () => 100000000000n };
  const host = { stopped: false, disconnected: false };
  const stopped = () => host.stopped;
  bindHostStop(protocol, stopped);
  const service = createPurchaseService({
    db, store, ops, coordinates, purchaseChecks: checks, stopped,
    admission: { binding, currentLocal: () => host.disconnected ? { ...currentLocal(), connectionId: 'changed' } : currentLocal() }, networkName: 'testnet',
    config: { demAmountEncoding: 'os-string' }, protocol, chain, challenges, purposes: { APPROVE_PURCHASE: 'approve' },
    accounts: { listWallets: () => [{ address }] }, feeCeilingOs: '5000000000', paymentInclusionMarginMs: 180000,
    verifier: { verify: () => ({ transactable: true, price: terms.price, contentHash: terms.listing.contentHash,
      payee: terms.seller.payee, checks: [], evidence: { chainMode: terms.domain.mode } }) },
  });
  const input = () => {
    const { operationId, jobId, step, hash, revision, expiresAt } = service.readApprovalPrompt(account, id);
    return { operationId, jobId, account, step, hash, revision, expiresAt };
  };
  let permitted;
  const ports = {
    authorizePaidSend(request, { feeCeilingOs }) {
      calls.push(['permit', feeCeilingOs, w.get(id).status, coordinates.get(id)?.expectedNonce]);
      permitted = request;
      return permit;
    },
    wallet: { request(request, options) {
      if (request.method === 'sign') {
        calls.push(['sign', ...request.params]);
        return { success: true, data: { signature: '1'.repeat(128) } };
      }
      calls.push([request.method, request === permitted, options.paidApproval === permit,
        w.get(id).state.protocol.nativePaymentLaneIssued, coordinates.get(id)?.expectedNonce]);
      throw new Error('dropped');
    } },
  };
  const send = async step => {
    try {
      assert.equal(await service.sendApprovedStep(step, ports), undefined);
      return { code: 'done', calls };
    } catch (error) {
      if (error.code !== 'challenge_replayed') throw error;
      return { code: error.code, calls };
    }
  };
  return { ...w, service, id, input, send, host, ports, calls };
}

if (process.send && process.argv[1]?.endsWith('/display-pay.mjs')) {
  const input = JSON.parse(process.argv[3]);
  const w = payHost({ after() {} }, process.argv[2], input.operationId);
  process.once('message', async () => {
    const result = await w.send(input);
    w.db.close();
    process.send(result);
    process.disconnect();
  });
  process.send('ready');
}
