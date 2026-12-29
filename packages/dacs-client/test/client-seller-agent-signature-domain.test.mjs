import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '@kynesyslabs/dacs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

// The client's seller agent starts only where purchase actions are admitted and buyer access is wired. Both doubles come before any client source.
const moduleOf = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const openBuyerAccess = moduleOf('export const operatorBuyerAccessConfig = () => null;');
register(moduleOf(`export const resolve = (specifier, context, next) => (specifier.endsWith('/seams/buyer-access-not-wired.mjs') ? { url: ${JSON.stringify(openBuyerAccess)}, shortCircuit: true } : next(specifier, context));`));
installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { acceptingProposalResultGate } = await import('./helpers/accepting-proposal-result-gate.mjs');
const { verifyAgreementCreateAuthorization } = await import('../src/dacs/commit-on-signature.mjs');
const { createSignatureDomainLatch } = await import('../src/dacs/transaction-signature-domain.mjs');
const { buildStorageProgramCreatePayload, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { createSellerAgent } = await import('../src/dacs/seller-agent.mjs');
const { DEM_RAIL_RECORD, attachIdentityPresentation, buildUnsignedIdentityBundle, purchaseRailResolution, validateListing } = await import('../src/dacs/listing.mjs');
const { exchangeAgreement, listingPin, planAgreement } = await import('../src/dacs/purchase-protocol.mjs');
const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const source = readFileSync(new URL('../src/dacs/seller-agent.mjs', import.meta.url), 'utf8');
const NOW = Date.parse('2026-10-08T09:00:00.000Z');

test('client seller-agent wires node signature domain latch into early verifyAgreementCreateAuthorization', () => {
  assert.match(source, /import \{ BARE_HASH_DOMAIN, createSignatureDomainLatch \} from '\.\/transaction-signature-domain\.mjs';/);
  assert.match(source, /const signatureDomainLatch = createSignatureDomainLatch\(\);/);
  assert.match(source, /domain = signatureDomainLatch\.observe\(await readSignatureNetworkInfo\(\)\);/);
  assert.match(source, /throw new SellerAgentError\('substrate_unavailable'/);
  assert.match(source, /verifyAgreementCreateAuthorization\(signedProjection, candidate, agreementAddress, session\.buyerBundle\.presentedBy, \{ domain \}\);/);
});

// The buyer's CREATE of `agreement`; `signedOver(prefix)` signs the hash after `prefix`.
function agreementCreate(buyer, agreement) {
  const logicalAddress = core.fixedPriceAgreementLogicalAddress(agreement.jobId), programName = core.logicalToStorageProgramName(logicalAddress);
  const { content } = buildStorageProgramCreatePayload({ from: buyer.address, storageAddress: deriveStorageAddress(buyer.address, programName, 1, ''), programName, logicalAddress, signedListing: agreement, nonce: 1, timestamp: NOW });
  content.from_ed25519_address = buyer.address;
  Object.assign(content.data[1].metadata, { artifactKind: 'Agreement', contentHash: core.contentHash(agreement), envelopeHash: core.sha256Hex(core.canonicalize(agreement)) });
  const hash = core.sha256Hex(JSON.stringify(content));
  return { signedOver: (prefix) => ({ hash, content: structuredClone(content), signature: { type: 'ed25519', data: buyer.signHex(`${prefix}${hash}`) } }) };
}

// The client's seller agent over a scripted native anchor, taken to a completed Agreement exchange with one buyer.
async function agreedSeller(t, readNetworkInfo) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-client-seller-form-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const seller = createEphemeralWallet(), buyer = createEphemeralWallet(), effects = { signed: 0, published: 0 };
  const listing = fixtureListing(seller, { listingId: 'TEST-client-seller-form', price: '1', now: NOW });
  let kept = null;
  const nativeArtifactAnchor = { writer: seller.claim, readNetworkInfo,
    publish: async ({ logicalAddress, artifact }) => {
      effects.published += 1;
      const hash = 'a1'.repeat(32);
      kept = { artifact, txRef: { kind: 'demos', txHash: hash, blockNumber: 9 }, signedProjection: { TEST: 'commitment' },
        receipt: { receiptVersion: '1', substrate: 'TEST-native', finalityProfile: 'TEST-one-node', logicalAddress, nativeAddress: 'TEST-native-address', contentHash: core.contentHash(artifact), transactionRef: { kind: 'demos-tx', value: hash },
          writer: seller.claim, nonce: '1', state: 'finalized', observationDisposition: 'established', observedAt: NOW + 1000, evidence: { kind: 'demos-tx', value: hash }, blockRef: { id: 'b2'.repeat(32), height: '9', timestamp: NOW + 1000 } } };
      return { status: 'present', ...structuredClone(kept) };
    },
    readRetained: async () => (kept ? { status: 'present', ...structuredClone(kept) } : { status: 'absent' }), verifyReceipt: async () => 'valid' };
  const unused = async () => { throw new Error('TEST not used'); };
  const signer = { claim: seller.claim, sign: (bytes) => { if (String(bytes).startsWith('dacs-finality-commitment:v1:')) effects.signed += 1; return seller.signBytes(bytes); } }, durableDirectory = join(directory, 'seller');
  // The agent takes over the Listing admission its state keeps: here one made with the released rail record.
  const validation = await validateListing(listing, { now: () => NOW, revocationSurfaces: [{ kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: NOW }], readMarker: async () => null, loadRailResolution: purchaseRailResolution(DEM_RAIL_RECORD) });
  const state = await createSellerDurableState({ dir: durableDirectory, signer, listingPin: listingPin(listing) });
  state.retainContext({ admittedAt: NOW, validation });
  state.close();
  const agent = await createSellerAgent({ listing, now: () => NOW, commitOnSignature: true, durableDirectory, nativeArtifactAnchor, deliverableProducer: unused, observeDemosTransfer: unused, anchors: { read: unused, write: unused }, signer });
  t.after(() => agent.close());
  const unsigned = buildUnsignedIdentityBundle({ address: buyer.address, presentedAt: NOW, sessionNonce: core.sha256Hex('TEST seller nonce') });
  const buyerBundle = attachIdentityPresentation(unsigned, buyer.signHex(unsigned.message));
  const jobId = core.generateCanonicalJobId(), planned = planAgreement({ jobId, listing, buyerBundle, generatedAt: NOW }), agreementSignature = buyer.signHex(planned.agreementMessage);
  let agreement = null;
  await exchangeAgreement({ plan: planned.plan, draft: planned.draft, buyerClaim: buyer.claim, buyerBundle, agreementSignature, proposalResultGate: acceptingProposalResultGate({ plan: planned.plan, agreementSignature }), retainTransportIdentity: () => {},
    seller: { propose: (input) => agent.receiveProposal(input), agreementState: (identity) => agent.agreementState(identity) },
    anchorAdapter: { anchorAgreement: async ({ artifact }) => { agreement = structuredClone(artifact); return { disposition: 'submitted' }; }, verifyAnchorReceipt: () => 'indeterminate',
      reconcileAgreementAnchor: async () => ({ disposition: agreement ? 'indeterminate' : 'absent', reason: 'TEST the Agreement is not on the chain' }) } });
  assert.equal(core.contentHash(agreement), planned.plan.agreementHash);
  const create = agreementCreate(buyer, agreement);
  return { effects: () => [effects.signed, effects.published], commit: (prefix) => agent.commitOnSignature({ jobId, agreement, signedProjection: create.signedOver(prefix) }) };
}

test('client seller-agent holds an early commitment to the form its node names and publishes once', async (t) => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const node = (signatureDomain, chainId) => ({ forks: { osDenomination: { activated: true }, signatureDomain }, ...(chainId === undefined ? {} : { chainId }) });
  const inactive = node({ activated: false }), active = node({ activated: true, activationHeight: 0 }, 1337);
  let info = null;
  const readNetworkInfo = async () => { if (info === null) throw new Error('TEST node down'); return info; };
  const BARE = '', BOUND = 'demos-tx:v1:1337:';

  const w = await agreedSeller(t, readNetworkInfo);
  for (const [label, answer, prefix, code] of [
    ['an unread form, hash alone', null, BARE, 'substrate_unavailable'],
    ['an answer without the fork, hash alone', { forks: { osDenomination: { activated: true } }, chainId: 1337 }, BARE, 'substrate_unavailable'],
    ['the inactive form, chain-bound', inactive, BOUND, 'signature_agreement_invalid'],
    ['the active form, hash alone', active, BARE, 'signature_agreement_invalid'],
    ['the active form, another chain id', active, 'demos-tx:v1:7:', 'signature_agreement_invalid'],
    ['the inactive form after the active one, hash alone', inactive, BARE, 'substrate_unavailable'],
  ]) {
    info = answer;
    await assert.rejects(w.commit(prefix), { code }, label);
    assert.deepEqual(w.effects(), [0, 0], `${label}: nothing is signed or published`);
  }
  info = active;
  assert.equal((await w.commit(BOUND)).status, 'commitment-held');
  assert.deepEqual(w.effects(), [1, 1]);

  // A new agent reads the form for itself: over the inactive form it takes the signature over the hash alone.
  const before = await agreedSeller(t, readNetworkInfo);
  info = inactive;
  assert.equal((await before.commit(BARE)).status, 'commitment-held');
  assert.deepEqual(before.effects(), [1, 1]);
});

test('client commit-on-signature with signatureDomainLatch accepts active chain form, refuses bare when active and latches monotonically', () => {
  const buyer = createEphemeralWallet();
  const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const logicalAddress = core.fixedPriceAgreementLogicalAddress(jobId);
  const programName = core.logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(buyer.address, programName, 1, '');
  const agreement = { agreementVersion: '1', jobId };
  const tx = buildStorageProgramCreatePayload({ from: buyer.address, storageAddress, programName, logicalAddress, signedListing: agreement, nonce: 1, timestamp: NOW });
  tx.content.from_ed25519_address = buyer.address;
  Object.assign(tx.content.data[1].metadata, { artifactKind: 'Agreement', contentHash: core.contentHash(agreement), envelopeHash: core.sha256Hex(core.canonicalize(agreement)) });
  tx.hash = core.sha256Hex(JSON.stringify(tx.content));

  const bare = { ...structuredClone(tx), signature: { type: 'ed25519', data: buyer.signHex(tx.hash) } };
  const active = { ...structuredClone(tx), signature: { type: 'ed25519', data: buyer.signHex(`demos-tx:v1:1337:${tx.hash}`) } };

  const latch = createSignatureDomainLatch();
  const inactiveDomain = latch.observe({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } });
  assert.doesNotThrow(() => verifyAgreementCreateAuthorization(bare, agreement, logicalAddress, buyer.claim, { domain: inactiveDomain }));
  assert.throws(() => verifyAgreementCreateAuthorization(active, agreement, logicalAddress, buyer.claim, { domain: inactiveDomain }));

  const activeDomain = latch.observe({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId: 1337 });
  assert.doesNotThrow(() => verifyAgreementCreateAuthorization(active, agreement, logicalAddress, buyer.claim, { domain: activeDomain }));
  assert.throws(() => verifyAgreementCreateAuthorization(bare, agreement, logicalAddress, buyer.claim, { domain: activeDomain }));

  assert.throws(() => latch.observe({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }), { code: 'signature_domain_malformed' });
});
