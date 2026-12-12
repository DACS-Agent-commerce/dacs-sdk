// Unshipped test helper: the buyer's shipped protocol-purchases coordinator over the kit host of a resume world
// (seller-resume-host-world.mjs). The coordinator is the client test suite's flow composition (stored-request-flows.mjs and
// wire-client-fixture.mjs's `purchase`): its seller client, wire authentication, request records and SQLite purchase row are the
// shipped ones, and only the Agreement exchange, the chain readers and the payment consumers are stand-ins. Every seller request
// it signs goes to the kit host over HTTP. Its session key signs under a delegation the test buyer's key signs.
import { fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { buyer } from './protocol-fixture.mjs';
import { fetchAsHost } from './listener-host.mjs';

// Loaded first: it registers the flow loader, which serves the coordinator below with its stand-ins.
await import('../../../dacs-client/test/helpers/stored-request-flows.mjs');
const { createProtocolPurchases } = await import('../../../dacs-client/src/dacs/protocol-purchases.mjs?stored-flow');
const { party, purchase, FIXTURE_RECEIPT_LIMITS } = await import('../../../dacs-client/test/helpers/wire-client-fixture.mjs');
const { requestBoundary } = await import('../../../dacs-client/test/helpers/request-boundary.mjs');
const { createSqlitePurchaseStore } = await import('../../../dacs-client/src/seams/purchase-store-not-wired.mjs');
const { forwardDiscovery } = await import('../../../dacs-client/test/helpers/discovery-connector-loader.mjs');
const { agreementTerms } = await import('../../../dacs-client/src/dacs/purchase-protocol.mjs');

const CLAIM_PREFIX = 'did:demos:agent:';
// The buyer's session key, which the coordinator signs each seller request with.
const SESSION_SEED = 7;
// How long before the request clock the delegation starts.
const DELEGATION_LEAD_MS = 30_000;
// The flow loader's stand-ins, read through this global by the coordinator it serves.
const FLOW_STATE = Symbol.for('TEST-stored-request-flows');

/**
 * The coordinator of one purchase of `jobId`, a job `r.agree(jobId)` drove to its anchored Agreement. Resolves:
 * - `service`, `get()` (the stored purchase row) and `reload()` (the purchase database reopened, as after a buyer restart);
 * - `sent`: each seller request and its answer as `{ path, header, body, resumeProof, suspended, status, answer }`: `header` is the
 *   signed request header, `resumeProof` the resume header or null, and `suspended` says whether the stored row held a seller
 *   suspension as the request was sent;
 * - `identity`: the six-member transport identity the kit's own buyer drove the job's proposal under.
 */
export async function resumeBuyer(t, r, jobId) {
  const { agreementHash, transportIdentity: identity, agreement, amountOs } = r.world.driver.state(jobId);
  const { wire: kitWire } = r.world.driver, listing = r.world.listing, publicEndpoint = listing.seller.publicEndpoint;
  const local = kitWire.connection(), binding = kitWire.binding, admission = { binding, currentLocal: () => ({ ...local }) };
  const session = party(SESSION_SEED), seller = r.world.signer.claim;
  const { listingId, version, contentHash } = agreement.listingRef, listingPin = { listingId, version, contentHash };
  const payload = { version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, sessionPublicKey: session.raw, seller, listingPin, jobId,
    notBefore: r.clock.now() - DELEGATION_LEAD_MS, expiresAt: agreement.terms.deadline, profile: binding.profile };
  const delegation = { payload, signature: buyer.signBytes(await wire.sellerSessionDelegationSigningBytes(payload, binding, local)).toString('base64url') };
  const requests = requestBoundary(t, { binding, currentLocal: admission.currentLocal });
  const clientWorld = { buyer: { address: buyer.address, claim: buyer.claim }, seller: { claim: seller, address: `0x${seller.slice(CLAIM_PREFIX.length)}` },
    publicEndpoint, binding, local, admission, endpointProof: kitWire.endpointProof, state: { get time() { return r.clock.now(); } },
    options: { sessionSigner: { claim: session.claim, sign: session.sign }, effectBoundary: requests.boundary } };
  // The purchase's prepared terms are the Agreement's: its job, Listing, payee, rail and price.
  const [payout] = agreement.terms.payoutBindings;
  const p = await purchase(t, clientWorld, { paid: true, signedListing: listing, status: 'agreement_pending', configureTerms(terms) {
    Object.assign(terms, { listing: listingPin, rail: payout.railId, price: { amount: agreement.terms.price.amount, currency: agreement.terms.price.currency, amountOs } });
    terms.seller.payee = payout.payeeAddress;
    terms.protocol.jobId = jobId;
    delete terms.protocol.sellerAgreementProjection;
  } });
  const address = fixedPriceAgreementLogicalAddress(jobId), ref = { anchor: { kind: 'storage-program', locator: address }, contentHash: agreementHash };
  patchRow(p, { planned: { plan: { agreementHash, planHash: identity.planHash }, draft: agreement }, signatures: { agreement: 'TEST-retained-contribution' },
    agreement: { artifact: agreement, hash: agreementHash, ref, anchorReceipt: { logicalAddress: address }, terms: agreementTerms(agreement) }, sessionDelegation: delegation,
    stage: 'agreement-signing', paymentEvidence: null });
  const sent = [], hostFetch = fetchAsHost({ authority: new URL(publicEndpoint).host });
  // The coordinator reads the seller's discovery document from the kit host, as its new-purchase requests are signed with that proof.
  forwardDiscovery(t, (url, init) => hostFetch(r.world.url + new URL(url).pathname, init));
  globalThis[FLOW_STATE] = {
    signature: null,
    payment: { unresolved() {}, withWorkflow: (_operation, work) => work(), verifyAgreement: async () => {} },
    evidence: { rpcOrigin: new URL(local.endpoint).origin, readEvidence: async () => ({ disposition: 'indeterminate', reason: 'TEST-readback-pending' }) },
    chain: { readCommitment: async () => ({ status: 'indeterminate', reason: 'TEST-readback-pending' }) },
    clock: { now: r.clock.now, sleep: async (ms) => r.clock.advance(ms) },
    // The coordinator's own save of the proposal identity, as its Agreement exchange makes it, then the Agreement the kit's buyer anchored.
    exchange: async ({ retainTransportIdentity }) => {
      await retainTransportIdentity({ ...identity });
      return { disposition: 'anchored', result: { agreement, agreementHash, agreementRef: ref, anchorReceipt: { logicalAddress: address } } };
    },
    fetch: async (url, init) => {
      const { pathname } = new URL(url);
      const request = { path: pathname, header: init.headers[wire.DACS_SELLER_HTTP_HEADER], body: JSON.parse(Buffer.from(init.body).toString('utf8')),
        resumeProof: init.headers[wire.DACS_SELLER_RESUME_HEADER] ?? null,
        suspended: Boolean(p.get().state.protocol.sellerSuspension) };
      const response = await hostFetch(r.world.url + pathname, init);
      sent.push({ ...request, status: response.status, answer: JSON.parse(await response.clone().text()) });
      return response;
    },
  };
  t.after(() => { delete globalThis[FLOW_STATE]; });
  let service;
  const open = () => {
    service = createProtocolPurchases({ db: p.db, ops: p.ops, dacsProtocol: p.config, admission, coordinates: { unresolvedForSender: () => [] }, buyerAccess: { assertWallet() {} },
      store: createSqlitePurchaseStore(), now: r.clock.now, feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n }, ...FIXTURE_RECEIPT_LIMITS, ...p.factory });
  };
  open();
  return { get service() { return service; }, get: p.get, reload() { p.reopen(); open(); }, sent, identity };
}

// A request-only change of the purchase row's protocol state, as the client flow tests make one.
function patchRow(p, protocol) {
  const saved = p.get();
  p.ops.transition(saved.id, saved.status, saved.status, { state: { protocol: { ...saved.state.protocol, ...protocol, revision: (saved.state.protocol.revision ?? 0) + 1 } },
    event: 'test_progress', data: {} });
}
