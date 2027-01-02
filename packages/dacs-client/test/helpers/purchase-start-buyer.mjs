import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { createLocalPurchaseAccount, createPurchaseOperations, createSqlitePurchaseStore, PURCHASE_STATE_SCHEMA } from '../../src/index.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { transferClaimsKey } from '../../src/wallet/devnet-native-transport.mjs';
import { createCoordinateStore } from '../../src/dacs/wallet-transactions.mjs';
import { seller, buyer } from '../../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE } from '../../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { paths, edit } from './purchase-start-files.mjs';

const domain = { network: 'test', chainIdentity: FIXTURE_PROFILE.chainIdentity };
const wallet = '0x' + buyer.claim.slice(16);
const target = '0x' + seller.claim.slice(16);
const txHash = contentHash({ test: 'payment' });

/** The value a readback expects in the secret file of a saved buyer directory. */
export const handoffSecret = 'ab'.repeat(32);

/** @param {import('@kynesyslabs/dacs/wire').Tp1WireProfile} [wireProfile] */
export async function saveBuyer(root, stages, wireProfile = FIXTURE_PROFILE) {
  const [file, path] = paths(root);
  const journal = openDurableWalletJournal({ path, mode: 'create' });
  try {
    if (stages.includes('claim')) await journal.put(transferClaimsKey(domain, wallet), {
      claims: [{ expiresAt: new Date(Date.now() + 60000).toISOString() }],
    });
  } finally { journal.close(); }
  edit(file, db => {
    db.exec('PRAGMA synchronous=EXTRA');
    db.exec(PURCHASE_STATE_SCHEMA);
    const store = createSqlitePurchaseStore(), { accountId } = createLocalPurchaseAccount({ db, store, wallet });
    const ops = createPurchaseOperations({ db, store, handoffSecret, handoffTtlMs: 86400000 });
    const coords = createCoordinateStore({ db });
    for (const stage of stages) {
      const jobId = generateCanonicalJobId();
      const terms = { domain, network: domain.network, buyer: { accountId, wallet }, seller: { payee: target, claim: seller.claim },
        // Every release saved an ordinary order with this kind.
        price: { amountOs: '1' }, protocol: { jobId, wireProfile, substrate: 'source-pinned-native-fixed-price-demo; finality-held' } };
      const protocol = { stage: 'identity', paymentRequest: 'no payment request yet' };
      const { operation: { id } } = ops.createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending',
        idempotencyKey: jobId, request: { jobId }, jobId, terms, termsHash: contentHash(terms), state: { protocol },
        expiresAt: new Date(Date.now() + 60000).toISOString() });
      if (stage === 'unpaid' || stage === 'claim') continue;
      coords.save({ operationId: id, kind: 'payment', network: domain.network, from: wallet, target, amountOs: '1',
        nonceFence: 1, expectedNonce: 2, payload: { amount: '1' } });
      if (stage === 'uncertain') {
        // An order of the private build saves its transfer together with the handoff; only the released form is left unmarked here.
        if (Object.hasOwn(wireProfile, 'modules')) {
          Object.assign(protocol, { stage: 'seller-committed', paymentRequest: 'handed to the wallet' });
          ops.transition(id, 'agreement_pending', 'payment_handoff', { state: { protocol } });
        }
        continue;
      }
      protocol.paymentRequest = 'handed to the wallet';
      protocol.transfer = { txHash, blockNumber: 20 };
      protocol.paymentEvidence = { txHash, blockNumber: 20 };
      coords.reportHash(id, txHash);
      coords.recordObservation(id, { txHash, chainMode: 'public-chain-read', txStatus: 'confirmed', txNonce: 2,
        slotConsumed: true, mismatches: [], observation: { status: 'included', txHash, blockNumber: 20, payer: wallet, payee: target, amountOs: '1' } }, true);
      ops.transition(id, 'agreement_pending', 'broadcast_reported', { data: { txHash, source: 'portal' } });
      if (stage === 'finished') {
        const report = { test: 'delivered' }, payloadHash = contentHash(report);
        protocol.stage = 'delivery-ready';
        protocol.delivery = { status: 'delivery-ready', report, payloadHash, deliverableRef: { contentHash: payloadHash },
          anchorReceipt: { contentHash: payloadHash, writer: seller.claim } };
      }
      ops.transition(id, 'broadcast_reported', 'settled_verified', { state: { protocol } });
    }
  });
}
