// Use the active policy only for fabricated two-sided orders. Keep the network
// pins from the bound profile and the three-field admission pin separate.
import { PHASE1_POLICY } from '../../../../dist/ingress/v1/profile/policy.js';

export function twoSidedProfile({ chainIdentity, pinVersion }) {
  return { ...PHASE1_POLICY.active, chainIdentity, pinVersion };
}

export const partyCheck = Object.freeze({ partyCheck: 'two-sided' });

// These payment fixtures start after vetting. Advertising the capability
// selects the checked service, but a second vet request is an error.
export const vettedProtocol = Object.freeze({
  vetStep() { throw new Error('unexpected vet request after approval'); },
});

export function includedBlock(blockNumber, includedAt) {
  return { blockNumber, includedAt };
}

// A payment event and its request mark are saved in the same transition.
export function handoff(row, data) {
  const protocol = { ...row.state.protocol, paymentRequest: 'handed to the wallet' };
  return { data, state: { ...row.state, protocol } };
}

// Use the same tables and coordinate encoding as the wallet's payment reader.
export async function paymentStore(t) {
  const { DatabaseSync } = await import('node:sqlite');
  const { PURCHASE_STATE_SCHEMA } = await import('../../src/purchase-state-schema.mjs');
  const { createCoordinateStore } = await import('../../src/dacs/wallet-transactions.mjs');
  const { contentHash } = await import('@kynesyslabs/dacs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(PURCHASE_STATE_SCHEMA);
  const at = new Date().toISOString();
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('local','test','local',?)").run(at);
  const coordinates = createCoordinateStore({ db });
  function save(id, content, status, timed) {
    const terms = { buyer: { wallet: content.from }, protocol: timed ? partyCheck : {} };
    db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status,
      terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at)
      VALUES (?, 'local', 'purchase', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, id, contentHash({ id }), status, JSON.stringify(terms), contentHash(terms),
      JSON.stringify(timed ? handoff({ state: {} }).state : {}), contentHash({ handoff: id }), at, at, at);
    coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: content.from,
      nonceFence: content.nonce - 1, expectedNonce: content.nonce, target: content.to,
      amountOs: String(content.amount), payload: { content } });
  }
  return { db, save };
}

// Install the test payment ports before seeding an order, and again on reopen.
// Never add a party check to a row after the approval digest has been saved.
export async function timedLane(w) {
  const { timedHost } = await import('./pay-order.mjs');
  const { bindHostStop, hostStopSourceOf } = await import('../../src/host-stop.mjs');
  const { unpaidProofOf, registerPlanFlightReader } = await import('../../src/dacs/protocol-purchases.mjs');
  const { bindPaymentLane } = await import('../../src/wallet/payment-proof-lane.mjs');
  const { bindPaymentReader, paymentReading, paymentRelease } = await import('../../src/dacs/payment-inclusion.mjs');
  const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');
  const { IDENTITY } = await import('./retained-native-lane-world-two-sided.mjs');
  const seed = w.seedCommitted, restart = w.restart;
  function attachStore() {
    const host = timedHost({ db: w.db, accountId: w.accountId, identity: IDENTITY,
      transaction: createSqlitePurchaseStore().transaction, provenUnpaid: unpaidProofOf(w.protocol) });
    const checks = { ...host.checks, finalResultFrom: 'not-active',
      provePayment({ txHash, blockNumber }) {
        const block = w.native.block;
        if (block?.status !== 'confirmed' || block.number !== blockNumber ||
            !block.content?.ordered_transactions?.includes(txHash)) {
          return { state: 'not-checked', reason: 'evidence-unavailable' };
        }
        return { state: 'listed', txHash, block: { height: block.number, hash: block.hash } };
      } };
    const attach = (base) => {
      const protocol = bindHostStop({ ...base, ...host.methods }, hostStopSourceOf(base));
      registerPlanFlightReader(protocol, base);
      bindPaymentLane(protocol, w.native.source, w.db);
      return protocol;
    };
    w.protocol = attach(w.protocol);
    bindPaymentReader(w.chain, async ({ payment, history }) => {
      const body = await w.chain.getTransaction(payment.txHash);
      const executedTx = { ...payment, blockNumber: body.blockNumber, status: body.status };
      return paymentReading({ payment, history, executedTx }, ({ inclusion }) => paymentRelease(payment, executedTx, body.status === 'confirmed', inclusion));
    });
    w.service = w.serviceWith(w.protocol, { purchaseChecks: checks });
    w.seedCommitted = (key, input) => seed(key, { ...input, twoSided: true, seedOrder: host.seed });
    w.twoSidedHost = { checks, attach };
  }
  attachStore();
  w.restart = async () => { await restart(); attachStore(); };
  return w;
}

export const nativeTerms = Object.freeze({
  profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
  nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment',
  sellerAgreementProjection: 'public-signed-create',
});
