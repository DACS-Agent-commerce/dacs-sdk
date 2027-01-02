import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { chain, prepared, sellerAnswer } from './negotiation-purchase.mjs';
import { digest, feeLimits, generatedAt, iso, projection, snapshot, terminal } from './rfq-buyer.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { valuesDigest } from '../../src/dacs/rfq-approval.mjs';
import { commitmentFields } from '../../src/dacs/rfq-purchase-checks.mjs';
import { walletLane } from '../../src/wallet/wallet-lane.mjs';
import { createDevnetAgreementTransport, registerHeldTransportFacade } from '../../src/wallet/devnet-native-transport.mjs';
import { createDevnetNativeCommitmentCapability } from '../../src/devnet-demo/commitment-consumer.mjs';
import { NATIVE_AGREEMENT_PAYMENT, nativeAgreementPaymentConfig } from '../../src/dacs/native-agreement-payment-consumer.mjs';
import { HANDED_TO_WALLET } from '../../src/dacs/unpaid-closing.mjs';

export const unused = () => assert.fail('Unexpected effect');
export const expected = { network: 'testnet', chainIdentity: chain, pinVersion: 'TEST-pin',
  endpoint: 'https://payment.invalid/', transportAuthority: 'TEST-owner' };

export function consumer(getCoordinates) {
  const effects = { records: [], pending: [], gets: [], observations: 0 };
  const journal = {
    entries: () => effects.records,
    get(key) { effects.gets.push(key); return effects.lane; },
    put: unused, withWalletLock: (_, run) => run(),
  };
  const inner = createDevnetAgreementTransport({ expected, journal, boundary: readOnlyBoundary, fetchImpl: unused,
    transportOwner: { acquireConnectionFence: unused, getContext: unused } });
  const source = { journal, pins: inner.pins, transportBinding: inner.transportBinding,
    nativeTransferCancelled: inner.nativeTransferCancelled,
    observeBinding() {
      effects.observations++;
      if (effects.offline) throw new Error('offline');
      return effects.onObserve?.();
    } };
  registerHeldTransportFacade(source, inner);
  const sellerSr2Commitment = createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-payment-record' });
  const config = nativeAgreementPaymentConfig(source, { sellerSr2Commitment, fetchImpl: unused,
    walletConfig: { sourceCapability: source, rpcUrl: expected.endpoint, journal },
    ops: { history: unused }, coordinates: { get: getCoordinates, unresolvedForSender: () => effects.pending } });
  return { config, effects, source, journal, transportBinding: source.transportBinding, sellerSr2Commitment };
}

export async function payment(t, withLocal = false, options) {
  const store = prepared(t, options), before = store.read(), { terms } = before;
  const source = consumer(), { transportBinding, sellerSr2Commitment } = source;
  Object.assign(terms.protocol, { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', substrate: 'source-pinned-native-rfq',
    nativePayment: NATIVE_AGREEMENT_PAYMENT, transportBinding, sellerCommitment: sellerSr2Commitment.source });
  const { network, chainIdentity } = expected;
  Object.assign(terms.domain, { chainIdentity, mode: 'public-chain-read' });
  before.termsHash = contentHash(terms);
  Object.assign(snapshot(before), { termsHash: before.termsHash, valuesDigest: valuesDigest(before, feeLimits) });
  store.replace(before);
  const local = withLocal ? await terminal(store) : null;
  const result = local ? await local.run() : await store.project({ ...projection, ...(options?.jobId && { jobId: options.jobId, agreementHash: digest(options.jobId) }), price: { currency: 'DEM', amount: '2.3' } });
  assert.equal(result.ok, true, result.code);
  const row = store.read(), p = row.state.protocol;
  const committedAt = generatedAt + 1000, answer = sellerAnswer(row, committedAt);
  answer.sellerReceipt.reservedMaximumOs = String(BigInt(row.terms.price.amountOs) + 1_000_000_010n);
  const fields = commitmentFields(row, answer, committedAt);
  const guard = { agreementHash: row.terms.agreementHash, commitmentHash: contentHash(answer.commitment.record),
    signer: terms.seller.claim, committedAt: answer.receipt.blockRef.timestamp };
  const lane = walletLane({ network, chainIdentity, address: terms.buyer.wallet });
  Object.assign(p, { stage: 'seller-committed', paymentRequest: HANDED_TO_WALLET,
    commitment: { ...fields, verifiedAt: iso(committedAt + 1) }, sellerReceipt: answer.sellerReceipt });
  row.status = 'payment_handoff';
  row.state.preparedVerification = { evidence: { chainMode: 'public-chain-read' } };
  if (local) {
    Object.assign(local.job, { adopted: { agreementHash: guard.agreementHash, amountOs: row.terms.price.amountOs },
      commitment: { agreementHash: guard.agreementHash, pattern: 'rfq', chain: chainIdentity, anchorReceipt: answer.receipt } });
    store.state.time = committedAt + 2;
  }
  return { ...source, store, before, row, p, guard, lane, local };
}
