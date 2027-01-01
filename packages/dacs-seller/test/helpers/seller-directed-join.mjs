import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ARTIFACT_SEPARATORS, BASE_REQUIREMENT, canonicalize, expectedEvaluations, identityBundleHash,
  presentationSignedBytes, sha256Hex, signComponentArtifact } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createContextAdmissionTransaction } from '../../src/dacs/seller-admission-transaction.mjs';
import { createPurchaseCapacity } from '../../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { SELLER_PROFILE } from '../../src/dacs/session-admission.mjs';
import { checkAnswer } from '../../src/dacs/seller-presentation.mjs';
import { bindSellerProvider, wireTwoSidedHost } from '../../src/dacs/two-sided-host.mjs';
import { twoSidedParts } from '../../src/dacs/two-sided-parts.mjs';
import { createDevnetDemoAgreementContextProvider } from '../../src/devnet-demo/agreement-context.mjs';
import { createOperatorBuyerAccess } from '../../src/devnet-demo/buyer-access.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../../src/dacs/demos-sr2-adapter.mjs';
import { openPartyVetStore } from '../../src/devnet-demo/party-vet-store.mjs';
import { testEffectBoundary, testRunCreate } from './agent-signing.mjs';
import { anchorFixture } from './anchor-isolated-fixture.mjs';
import { buyer, seller, JOB as jobId, NOW } from './protocol-fixture.mjs';
import { inCodeSessionRegistry } from './session-registry-fixture.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { listingPin } from '../../src/dacs/purchase-protocol.mjs';

// In-code anchoring rejects the ordinary fixture's empty requirement for a DID presenter.
const draft = fixtureListing(seller, { now: NOW });
delete draft.signature;
export const LISTING = await signComponentArtifact({ ...draft, buyerRequirement: structuredClone(BASE_REQUIREMENT) },
  ARTIFACT_SEPARATORS.Listing, { algorithm: 'ed25519', signer: seller.claim, sign: seller.signBytes });
export const PIN = listingPin(LISTING);
export const now = () => NOW;
const stopped = () => false;
const parties = { seller: seller.claim, buyer: buyer.claim };
const session = { job: jobId, parties };
const noNetwork = () => assert.fail('unexpected network or storage proof request');

export async function openJoin(dataDirectory, mode, observe = {}) {
  const listing = observe.listing ?? LISTING;
  const pin = listingPin(listing);
  const file = name => join(dataDirectory, name);
  const rows = openPartyVetStore({ path: file('vet.sqlite'), mode });
  const vetStore = { ...rows, async update(...args) {
    const saved = await rows.update(...args);
    observe.saved?.(saved);
    return saved;
  } };
  const store = createSellerTransportStore({ path: file('transport.sqlite'), now });
  const { db, sessionState, keepPurchaseProfileWithin } = sellerStoreInternals(store);
  const capacity = createPurchaseCapacity({ store, now, sessionState });
  const admission = createContextAdmissionTransaction({ store, capacity, now, ready: () => true, stopped,
    policy: { reserve: async () => null, release: assert.fail }, deadlines: { policyMs: 10000 },
    effectEvidence: assert.fail, inspectContextOutcome: () => ({ state: 'none' }), completeWire: assert.fail });
  const journal = openDurableWalletJournal({ path: file('artifacts.sqlite'), mode });
  const sourceJournal = openDurableWalletJournal({ path: file('wallet.sqlite'), mode });
  const vetMode = 'counterparty';
  const native = await anchorFixture({ journal, sourceJournal, vetMode, now });
  const original = native.open();
  const anchor = { ...original,
    async readRetained(...args) {
      const read = await original.readRetained(...args);
      observe.read?.(read, ...args);
      return read;
    },
    publish(input) { observe.publish?.(input); return original.publish(input); },
  };
  const { runCreate } = testRunCreate(testEffectBoundary({ dataDirectory }));
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: buyer.claim, buyerForJob: () => buyer.address });
  const provider = createDevnetDemoAgreementContextProvider({ wallet: seller, listing, store: vetStore,
    anchor, runCreate, buyerAccess, vetMode, now });
  const controller = new AbortController(), context = {};
  const node = 'http://127.0.0.1:1';
  const reader = createDemosSr2Adapter({ rpcUrl: node, journal: createInMemoryDemosSr2Journal(), fetchImpl: noNetwork, now });
  bindSellerProvider(context, { provider, vetStore, anchor, reader, runCreate, chosen: [], release: observe.release,
    signBytes(bytes) { observe.sign?.(bytes); return seller.signBytes(bytes); },
    chain: { genesisHash: 'd'.repeat(64) }, node, fetchImpl: noNetwork, recordProof: { finalResultFrom: 'not-active' } });
  const host = wireTwoSidedHost({ context, db, store, dataDirectory, seller: seller.claim, listing,
    profile: FIXTURE_PROFILE, admission: () => admission, now, stopped, signal: controller.signal,
    inspectWireOperation: () => ({ state: 'none' }), track: fn => Promise.resolve().then(fn),
    agent: { retainsCommitmentWork: stopped, retainsPaymentWork: stopped, holdsRecordedPayment: stopped } },
  { ...twoSidedParts, signing: { shardSize: 4, commitLock: true, widePoolFrom: null }, stored: noNetwork });
  const route = host.bind();
  const { directedVet, BASE_REQUIREMENT: base } = route;
  assert.equal(base, BASE_REQUIREMENT);
  const requirements = { sellerAboutBuyer: listing.buyerRequirement, buyerAboutSeller: BASE_REQUIREMENT };
  const { evaluations } = expectedEvaluations(session, requirements);

  admission.addAcceptanceHook(({ accepted, jobId }) => {
    const bytes = Buffer.from(accepted.buyerBundleText);
    keepPurchaseProfileWithin(jobId, FIXTURE_PROFILE, NOW, { bytes, hash: sha256Hex(bytes), policyDigest: sha256Hex('test') },
      host.buyerAdmission.admitted(jobId, buyer.claim, NOW));
  });
  async function prepare(jobId = session.job) {
    const { evaluations } = expectedEvaluations({ job: jobId, parties }, requirements);
    host.agent.ownList.add(buyer.claim, NOW);
    const challengeScopeHash = sha256Hex('challenge');
    const { sessionNonce: nonce } = store.challenges.issue({ jobId, buyer: buyer.claim }, challengeScopeHash);
    const bundle = { bundleVersion: '1', presentedBy: buyer.claim, presentedAt: NOW, sessionNonce: nonce, claims: [{ ref: buyer.claim }] };
    const signature = buyer.signBytes(presentationSignedBytes(bundle)).toString('base64url');
    bundle.presentation = { kind: 'per-claim', signatures: [{ ref: buyer.claim, signature }] };
    const { presented } = checkAnswer(bundle, { for: evaluations.sellerAboutBuyer, nonce, until: NOW + 600000 });
    const buyerBundleText = canonicalize(bundle), buyerBundleHash = identityBundleHash(bundle);
    const presentationHash = sha256Hex(buyerBundleText);
    const { owner } = store.challenges.attempt({ nonce, jobId, buyer: buyer.claim, challengeScopeHash, presentationHash, path: 'context' });
    const accepted = { buyerBundleText, buyerBundleHash, admission: {
      disposition: 'admitted', jobId, buyer: buyer.claim, buyerBundleHash, listingPin: pin,
      participants: Object.entries(parties).reverse().map(([role, claim]) => ({ role, claim, ...SELLER_PROFILE })) },
      firstAdmission: { challengeExpiresAt: NOW + 600000, generatedAt: NOW, checkedAt: NOW } };
    await admission.begin({ jobId, ...parties, listingPin: pin, contextScopeHash: sha256Hex('context' + jobId), nonce, presentationHash,
      owner, accepted, sellerBundlePresentedBy: seller.claim, delegationExpiresAt: null, purchaseProfile: FIXTURE_PROFILE });
    await admission.reserveContext(jobId, async () => ({ state: 'new', attempt: 0, operationId: sha256Hex('wire' + jobId) }));
    return { session: { job: jobId, parties }, requirements, presented };
  }
  async function decide() {
    const question = await prepare();
    const bundle = question.presented.bundle;
    const { row } = await directedVet.decide({ ...question, registry: await inCodeSessionRegistry(jobId) });
    assert.equal(row.body.overallDecision, 'pass');
    return { row, bundle };
  }
  return { db, route, prepare, host, vetStore, provider, native, anchor, controller, admission, evaluations, decide,
    saved: () => directedVet.saved(seller.claim, jobId), finish: () => directedVet.finish(seller.claim, jobId),
    close() { controller.abort(); store.close(); vetStore.close(); journal.close(); sourceJournal.close(); } };
}
