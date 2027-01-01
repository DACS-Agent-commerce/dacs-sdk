// A two-sided order of the delegated buyer world after its check. The world's seller host is an ordinary one and cannot answer the check,
// so the order is taken to the seller's commitment first and is then saved with what the check leaves: the mark, the requirement and the
// admission of the seller from the buyer's own list. From there on the purchase service, the wallet lane and the seller are the real ones.
import assert from 'node:assert/strict';
import { NO_PAYMENT_REQUEST } from '../../src/dacs/unpaid-closing.mjs';
import { contentHash } from '@kynesyslabs/dacs';
import { timedHost } from './pay-order.mjs';

const { bindHostStop, hostStopSourceOf } = await import('../../src/host-stop.mjs');
const { unpaidProofOf, registerPlanFlightReader } = await import('../../src/dacs/protocol-purchases.mjs');
const { bindBuyerPayments } = await import('../../src/dacs/wallet-release-reader.mjs');
const { bindPaymentLane } = await import('../../src/wallet/payment-proof-lane.mjs');
const { walletLane, walletLaneKey } = await import('../../src/wallet/wallet-lane.mjs');
const { issuedTransfer, laneFor, intentFor } = await import('./unpaid-world.mjs');

/**
 * Returns `(open) => ({ protocol, purchaseChecks, save(row) })` for one open store of the world: the service's protocol and checks, and
 * `save`, which turns the committed, not yet approved order `row` into the two-sided one and keeps the wallet's row of its Agreement CREATE,
 * as the wallet that sent it does.
 */
export function checkedDelegatedOrders({ accountId, identity, chain, nodeOf, source, journal, now }) {
  return ({ db, store, protocol: base }) => {
    const host = timedHost({ db, accountId, identity, transaction: store.transaction, provenUnpaid: unpaidProofOf(base), startHeight: () => nodeOf().blockHeight() });
    const protocol = bindHostStop({ ...base, ...host.methods }, hostStopSourceOf(base));
    registerPlanFlightReader(protocol, base);
    bindPaymentLane(protocol, source, db);
    const node = async (message, data, signal) => {
      const reply = await source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal });
      return reply?.result === 200 ? reply.response : null;
    };
    // The scripted node's blocks carry no signatures, so its own block that lists the transfer stands for the proven one.
    const provePayment = async ({ txHash, blockNumber, signal }) => {
      const block = await node('getBlockByNumber', { blockNumber }, signal);
      return block?.content.ordered_transactions.includes(txHash) ? { state: 'listed', txHash, block: { height: block.number, hash: block.hash } } : { state: 'not-checked', reason: 'evidence-unavailable' };
    };
    const purchaseChecks = bindBuyerPayments(chain, { ...host.checks, finalResultFrom: 'not-active', provePayment }, node, accountId, { chainIdentity: identity, network: chain.network });
    const save = async ({ id, status, terms, state }) => {
      assert.deepEqual([status, state.protocol.stage], ['awaiting_approval', 'seller-committed']);
      const { wireProfile } = terms.protocol;
      host.seed(terms, state, now());
      state.protocol.paymentRequest = NO_PAYMENT_REQUEST;
      terms.protocol.wireProfile = wireProfile;
      terms.buyer.accountId = accountId;
      const { changes } = db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), JSON.stringify(state), id);
      assert.equal(changes, 1);
      const { authorizedTransaction } = await journal.get(`sr2/adapter/${state.protocol.agreement.anchorReceipt.transactionRef.value}`);
      const create = issuedTransfer('broadcast-accepted', { ...authorizedTransaction, status: '', blockNumber: null }, await source.observeBinding());
      await journal.put(intentFor(create), create);
      await journal.put(laneFor(create), create);
      const lane = walletLane({ network: terms.network, chainIdentity: terms.domain.chainIdentity, address: terms.buyer.wallet });
      await journal.put(walletLaneKey(lane), { ...create, lane });
    };
    return { protocol, purchaseChecks, save };
  };
}
