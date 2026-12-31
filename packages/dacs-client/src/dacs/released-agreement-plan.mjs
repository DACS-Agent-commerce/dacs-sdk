// Earlier plans keep their decision in the plan itself. Check it at both wallet gates and on repeat retirement.
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { BUYER_RECORD, signedBuyerCreate } from '../wallet/buyer-record-create.mjs';
import { planRequestHash } from './agreement-create-delivery.mjs';
import { matchesRequest, unsignedRequest } from './agreement-delivery-mark.mjs';
import { closedCreate } from '../wallet/key-calls.mjs';
import { savedCreateCall } from './create-call-journal.mjs';
import { addressForClaim } from './read-only-address.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from './wallet-transactions.mjs';

const planId = plan => sha256Hex(canonicalize([plan.scope, plan.writer, plan.logicalAddress]));

export async function releasedAgreementPlan(plan, journal, source) {
  const { pins } = source, { retirement, nonce, owner, payload } = plan;
  if (plan.artifactKind === BUYER_RECORD) {
    if (!['refused-before-signature', 'purchase-ended-before-handoff'].includes(retirement?.reason) || !signedBuyerCreate(payload.content)) return false;
  } else if (plan.artifactKind !== 'Agreement') return false;
  if (plan.handoffMark !== 1 || plan.planId !== planId(plan)
    || owner !== addressForClaim(plan.writer) || !Number.isSafeInteger(nonce) || nonce < 1
    || payload.content.nonce !== nonce || payload.content.from !== owner || payload.content.to !== plan.nativeAddress
    || plan.nativeAddress !== deriveStorageAddress(owner, plan.programName, nonce)
    || contentHash(plan.artifact) !== plan.hash || sha256Hex(canonicalize(plan.artifact)) !== plan.envelopeHash) return false;
  if (plan.stage !== 'denied-unsigned' || 'authorizedTransaction' in plan || 'transactionHash' in plan
    || payload.signature !== null || payload.hash !== '') return false;
  const request = structuredClone(plan);
  Object.assign(request.payload.content, { network: pins.network, chainIdentity: pins.chainIdentity });
  const expected = planRequestHash(pins.network, request);
  const closed = retirement?.reason === 'host-closed-unused';
  if (closed && (!matchesRequest(retirement.mark, plan, expected, pins) || retirement.markHash !== sha256Hex(canonicalize(retirement.mark))
    || (Object.hasOwn(plan, 'closing') && plan.closing?.requestHash !== expected) || !await unsignedRequest(plan, journal, source, expected))) return false;
  if (retirement?.reason === 'purchase-ended-before-handoff' || (closed && !('authorizationProfile' in plan))) {
    if ('authorizationProfile' in plan || await savedCreateCall(plan, journal, source)) return false;
    const unsigned = buildStorageProgramCreatePayload({ from: owner, storageAddress: plan.nativeAddress, programName: plan.programName,
      logicalAddress: plan.logicalAddress, signedListing: plan.artifact, nonce, timestamp: payload.content.timestamp });
    unsigned.content.data[1].metadata = plan.metadata;
    unsigned.content.from_ed25519_address = owner;
    return canonicalize(unsigned) === canonicalize(payload);
  }
  const denied = ['refused-before-signature', 'explicit-wallet-denial-without-signed-record'].includes(retirement?.reason);
  if (closed || denied || ['purchase-ended-before-fetch', 'purchase-ended-key-never-called'].includes(retirement?.reason)) {
    if (denied && retirement.observedAccountNonce !== nonce - 1) return false;
    if (('authorizationProfile' in plan || retirement.reason !== 'purchase-ended-key-never-called')
      && (plan.authorizationProfile !== 'embedded-storage-anchor-create' || payload.content.network !== pins.network
        || payload.content.chainIdentity !== pins.chainIdentity)) return false;
    if (Object.hasOwn(plan, 'closing') && plan.closing?.requestHash !== expected) return false;
    const call = await savedCreateCall(plan, journal, source);
    return call?.store === journal && !call.direct && closedCreate(call.row, expected);
  }
  return false;
}
