// The seller's session-bound testnet capabilities: what a capability factory's afterFinalize hook gives the host once the
// production wallet-session port is finalized. Each is built from the port's own members, the host's binding and identity
// observer, the opened seller key, the confirmed Listing and the factory's lease; nothing here signs or sends by itself.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { admitTp1Authority, createSellerSr2AgreementAnchor } from '@kynesyslabs/dacs-client/node-wallet';
import { approvedSellerRelease } from '../dacs/two-sided-release.mjs';
import { bindSellerProvider } from '../dacs/two-sided-host.mjs';
import { createDemDeliveryContext } from '../dacs/dem-delivery-context-consumer.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../dacs/demos-sr2-adapter.mjs';
import { railAuthorityConfig } from '../dacs/rail-authority.mjs';
import { requestChainCheck } from '../dacs/request-chain-check.mjs';
import { createDevnetDemoAgreementContextProvider } from '../devnet-demo/agreement-context.mjs';
import { createDevnetDemoDeliveryCapability } from '../devnet-demo/native-delivery.mjs';
import { openPartyVetStore } from '../devnet-demo/party-vet-store.mjs';
import { KIT_TP1_VET_MODE } from '../host.mjs';

/** The party Vet store's file name in the seller's data directory. */
export const PARTY_VET_STORE_FILE = 'seller-party-vet.sqlite';

const runBuild = (name, build) => build();

// The port's current connection, as the host's stages read it: the token is admitted for the binding on this connection.
const connectionOf = (walletSession) => () => {
  const { endpoint, transportAuthority, connectionId } = walletSession.authority.context();
  return { endpoint, transportAuthority, connectionId };
};

// The steward-signed DEM rail record, checked by the rail parser and returned unchanged. The parser answers null for a
// missing record, so a missing one is refused here.
function admitRailAuthority(railAuthority) {
  if (railAuthority === null || railAuthority === undefined) throw new TypeError('railAuthority must be the steward-signed DEM rail record');
  railAuthorityConfig(railAuthority);
  return railAuthority;
}

// The buyer's Agreement as a native SR-2 CREATE, read through the kit's live adapter over the finalized session's transport.
// The seller's own records are held to the exact binding and any other writer's to the shared tuple.
function readerOver({ session, binding, observeIdentity, key, now }) {
  return createDemosSr2Adapter({ rpcUrl: session.transport.pins.endpoint, journal: createInMemoryDemosSr2Journal(), sourceCapability: session.transport,
    binding, observeIdentity, ownWriter: key.claim, now, chainCheck: requestChainCheck });
}

function agreementAnchorOver(reader) {
  const anchor = createSellerSr2AgreementAnchor({ reader });
  // Only a complete miss permits a separate transaction proof. A failed search keeps the place.
  const pending = createSellerSr2AgreementAnchor({ reader: { ...reader, async read(...args) {
    try { return await reader.read(...args); }
    catch (error) {
      if (error?.observation === 'name-index-miss') return { status: 'absent' };
      throw error;
    }
  } } });
  return { ...anchor, readPendingAgreement: pending.readAgreement };
}

// The party Vet store in the data directory: created on the first start, opened on every later one, closed by the lease.
function openVetStore(lease) {
  const path = join(lease.dataDirectory, PARTY_VET_STORE_FILE);
  const store = openPartyVetStore({ path, mode: existsSync(path) ? 'open' : 'create' });
  lease.register(() => store.close());
  return store;
}

// The DEM delivery context over the Vet provider, which signs both Vet records with the opened seller key.
function deliveryContextOver({ token, binding, lease, walletSession, key, listing, buyerAccess, now, session, policyDigest, ownCredentials, credentialAges, reader }) {
  const networkRelease = KIT_TP1_VET_MODE === 'counterparty' ? approvedSellerRelease(binding.profile.chainIdentity) : null;
  if (networkRelease && policyDigest !== undefined && policyDigest !== networkRelease.approvedPolicyDigest) {
    throw Object.assign(new TypeError('seller policy differs from the network release'), { code: 'profile_policy_mismatch' });
  }
  const store = openVetStore(lease);
  const provider = createDevnetDemoAgreementContextProvider({ anchor: walletSession.artifactAnchor, wallet: { claim: key.claim, signBytes: key.sign },
    listing, store, buyerAccess, vetMode: KIT_TP1_VET_MODE, now, runCreate: walletSession.runCreate });
  const { resolveBuyer, resolveSeller, release, usage, recoverBuyer, resumableBuyer, bindRetainedScope } = provider;
  const context = createDemDeliveryContext({ authority: token, binding, vetMode: KIT_TP1_VET_MODE, resolveBuyer, resolveSeller, release, usage, recoverBuyer, resumableBuyer,
    bindRetainedScope });
  if (KIT_TP1_VET_MODE === 'counterparty') {
    bindSellerProvider(context, { provider, reader, vetStore: store, release: networkRelease, policyDigest: networkRelease.approvedPolicyDigest, chosen: ownCredentials ?? [], credentialAges,
      node: session.transport.pins.endpoint, chain: { genesisHash: binding.profile.chainIdentity }, fetchImpl: session.evidenceFetch, recordProof: session.recordProof,
      anchor: walletSession.artifactAnchor, runCreate: walletSession.runCreate, signBytes: key.sign });
  } else if (policyDigest !== undefined) bindSellerProvider(context, { policyDigest });
  return context;
}

/**
 * Builds the six session capabilities a host takes from its afterFinalize hook with the production wallet-session port:
 * `{ agreementAnchor, demDeliveryContext, nativeDemDelivery, railAuthority, sessionAdmission, readCommitmentReceipt }`.
 * `inputs` is `{ session, binding, observeIdentity, lease, walletSession, key, listing, buyerAccess, now, railAuthority }`: the
 * hook's finalized session, binding, identity observer and lease (`{ dataDirectory, register }`), the finalized port, the opened
 * seller key, the confirmed Listing, the operator buyer access, the clock and the steward-signed DEM rail record.
 * - `railAuthority` is the given record unchanged, once the rail parser admits it.
 * - `agreementAnchor` reads the buyer's Agreement through the live SR-2 adapter over the session's transport.
 * - `nativeDemDelivery` carries a TP-1 token admitted for `binding` on the port's current connection; `demDeliveryContext` reuses
 *   that token, over a Vet provider that signs with the key and a party Vet store at PARTY_VET_STORE_FILE, which the lease closes.
 * - `sessionAdmission` and `readCommitmentReceipt` are the port's own readers.
 * Each member is built inside `step(name, build)`, which resolves the member or rejects; the default runs `build` and keeps its
 * error. Rejects with the first failing build's error: a TypeError for a missing rail record, the rail parser's TypeError, the token
 * admission's refusal (in the nativeDemDelivery step), or a constructor's or the store's refusal.
 */
export async function buildSessionCapabilities(inputs, { step = runBuild } = {}) {
  const { session, binding, observeIdentity, walletSession, key, now, railAuthority } = inputs;
  const admittedRail = await step('railAuthority', () => admitRailAuthority(railAuthority));
  let reader;
  const agreementAnchor = await step('agreementAnchor', () => {
    reader = readerOver({ session, binding, observeIdentity, key, now });
    return agreementAnchorOver(reader);
  });
  let token;
  const nativeDemDelivery = await step('nativeDemDelivery', async () => {
    token = await admitTp1Authority({ binding, currentLocal: connectionOf(walletSession) });
    return createDevnetDemoDeliveryCapability({ authority: token, binding, anchor: walletSession.artifactAnchor, deliveryEvidenceEnabled: false });
  });
  const demDeliveryContext = await step('demDeliveryContext', () => deliveryContextOver({ token, ...inputs, reader }));
  const sessionAdmission = await step('sessionAdmission', () => walletSession.sessionAdmission);
  const readCommitmentReceipt = await step('readCommitmentReceipt', () => walletSession.readCommitmentReceipt);
  return { agreementAnchor, demDeliveryContext, nativeDemDelivery, railAuthority: admittedRail, sessionAdmission, readCommitmentReceipt };
}
