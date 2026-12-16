import { register } from 'node:module';
import { sellerSessionDelegationSigningBytes } from '@kynesyslabs/dacs/wire';
import { contentHash, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { storedWorld, PATHS, bodyFor } from './stored-request-fixture.mjs';
import { FIXTURE_RECEIPT_LIMITS } from './wire-client-fixture.mjs';
import { createSqlitePurchaseStore } from '../../src/seams/purchase-store-not-wired.mjs';
import { agreementTerms } from '../../src/dacs/purchase-protocol.mjs';
register('./retained-route-loader.mjs', import.meta.url);
const { createProtocolPurchases } = await import('../../src/dacs/protocol-purchases.mjs?retained-route');

/** An ordinary wire route over the stored purchase, with the coordinator and wallet at their test seams. */
export async function retainedRouteFlow(t, beforeRun = () => {}, configOverrides = {}, factoryOptions = {}) {
  const { listingValidity, effectClock, ...overrides } = typeof configOverrides === 'function' ? {} : configOverrides;
  const s = await storedWorld(t, { paid: true, listingValidity, effectClock, configureTerms(terms, listing) {
    const unsigned = { ...listing };
    delete unsigned.signature;
    terms.listing = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(unsigned) };
    terms.price = { amount: '1', currency: 'DEM', amountOs: '1000000000' };
    terms.seller.payee = terms.seller.claim.slice('did:demos:agent:'.length);
  } });
  return run(s, beforeRun, typeof configOverrides === 'function' ? configOverrides : overrides, factoryOptions);
}

async function run(s, beforeRun, configOverrides, factoryOptions) {
  const { p, w, made } = s, jobId = w.job.jobId, address = fixedPriceAgreementLogicalAddress(jobId);
  const agreement = { artifact: made.agreement, hash: made.agreementHash,
    ref: { anchor: { kind: 'storage-program', locator: address }, contentHash: made.agreementHash },
    anchorReceipt: { logicalAddress: address }, terms: agreementTerms(made.agreement) };
  const payload = { ...w.delegation.payload, expiresAt: made.agreement.terms.deadline };
  const delegation = { payload, signature: w.buyer.sign(await sellerSessionDelegationSigningBytes(payload, w.binding, w.local)).toString('base64url') };
  s.patch({ planned: { plan: { agreementHash: made.agreementHash }, draft: made.agreement, anchorAddress: address },
    agreement, sessionDelegation: delegation, signatures: { agreement: 'TEST-retained-contribution' }, paymentEvidence: null });
  const pendingReadback = async () => ({ status: 'indeterminate', reason: 'TEST-readback-pending' });
  const state = globalThis[Symbol.for('TEST-stored-request-flows')] = {
    signature: null,
    sessionSigner: w.options.sessionSigner, readbackReplay: false,
    payment: { unresolved() {}, withWorkflow: (_op, work) => work(), verifyAgreement: async () => {} },
    evidence: { rpcOrigin: new URL(p.config.walletAgreement.rpcUrl).origin, readEvidence: async () => ({ disposition: 'indeterminate', reason: 'TEST-readback-pending' }) },
    chain: { readCommitment: pendingReadback },
    async fetch(_url, init) { s.fetches.push(init); return s.reply(init); },
    exchange: async ({ seller }) => { await seller.propose(bodyFor(PATHS.proposals)); return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-retained' }; },
  };
  const overrides = typeof configOverrides === 'function' ? await configOverrides(s) : configOverrides;
  const config = { ...p.config, ...overrides, walletAgreement: { ...p.config.walletAgreement, ...overrides.walletAgreement } };
  const rebuild = (configPatch = {}) => {
    const service = createProtocolPurchases({ db: p.db, ops: p.ops, dacsProtocol: { ...config, ...configPatch }, admission: w.admission,
    coordinates: { unresolvedForSender: () => [] }, buyerAccess: { assertWallet() {} }, store: createSqlitePurchaseStore(), now: () => w.state.time,
    feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n }, ...FIXTURE_RECEIPT_LIMITS, ...p.factory, ...factoryOptions });
    return { ...service, async recheck(...args) {
      state.readbackReplay = true;
      try { return await service.recheck(...args); } finally { state.readbackReplay = false; }
    } };
  };
  const service = rebuild();
  await beforeRun(s, state, service);
  const result = await service.submitAgreement(p.get());
  return { s, result, path: PATHS.proposals, service, rebuild, commitmentAddress: finalityCommitmentAddress(jobId) };
}
