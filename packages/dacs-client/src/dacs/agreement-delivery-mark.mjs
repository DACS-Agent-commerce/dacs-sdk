// The host may close one fetched Agreement request without ever granting permission to sign.
import { namesAddress, signedCreateRecords, signedTransactionOf } from './sr2-signed-history.mjs';
import { savedCreateCall } from './create-call-journal.mjs';

const CLAIM = ['planId', 'nonce', 'nativeAddress', 'logicalAddress', 'agreementHash', 'requestHash'];
const text = value => typeof value === 'string' && value.length > 0;
const exact = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Reflect.ownKeys(value).length === names.length && names.every(name => {
    const field = Object.getOwnPropertyDescriptor(value, name);
    return field?.enumerable && Object.hasOwn(field, 'value');
  });

export function matchesRequest(mark, plan, requestHash, pins) {
  return mark.state === 'claimed' && text(mark.deliveryId) && mark.requestHash === requestHash && mark.wallet === plan.owner
    && mark.jobId === plan.artifact.jobId && mark.network === pins.network && mark.chainIdentity === pins.chainIdentity
    && mark.planId === plan.planId && mark.nonce === plan.nonce && mark.nativeAddress === plan.nativeAddress
    && mark.logicalAddress === plan.logicalAddress && mark.agreementHash === plan.hash;
}

// Even an ended signed copy contradicts a statement that the signer was never used.
export async function unsignedRequest(plan, journal, sourceCapability, requestHash) {
  if ('transactionHash' in plan || 'authorizedTransaction' in plan || 'signedTransaction' in plan
    || plan.payload.signature !== null || plan.payload.hash !== '') return false;
  const call = await savedCreateCall(plan, journal, sourceCapability);
  if (call && (call.direct || call.store !== journal || call.row.stage !== 'key-closed' || call.row.requestHash !== requestHash)) return false;
  for (const store of new Set([journal, sourceCapability.journal])) {
    // Both the live journal and the wallet's saved Map of rows use one snapshot for the two checks.
    const rows = [...await store.entries()], snapshot = { entries: () => rows };
    for await (const record of signedCreateRecords({ journal: snapshot, sourceCapability: { journal: snapshot, pins: sourceCapability.pins } }, plan.owner)) {
      if (namesAddress(signedTransactionOf(record), plan)) return false;
    }
    for (const [, row] of rows) {
      const signed = row?.signedTransaction ?? row?.authorizedTransaction;
      if (signed && (namesAddress(signed, plan) || row.approved?.logicalAddress === plan.logicalAddress)) return false;
    }
  }
  return true;
}

// Compare a synchronous answer with the purchase's sole claim and the actual wallet request.
export function readClosedDelivery(record, operation, hostClaim, plan, requestHash, pins) {
  try {
    const { accountId, id: operationId, termsHash, terms, state: { protocol } } = operation;
    const { wallet } = terms.buyer, { jobId } = terms.protocol, { network, chainIdentity } = pins;
    const { hostDelivery, ...claim } = hostClaim;
    if (hostDelivery !== true || protocol.agreement || protocol.walletAnchorReceipt || protocol.walletAnchorFailure
      || !exact(claim, Object.hasOwn(claim, 'feeCeilingOs') ? [...CLAIM, 'feeCeilingOs'] : CLAIM)
      || !exact(record, ['complete', 'operationId', 'delivery'])
      || !exact(record.delivery, ['state', 'requestHash', 'signer', 'mark'])) return null;
    const wanted = { accountId, operationId, termsHash, wallet, jobId, network, chainIdentity, ...claim, state: 'claimed' };
    const names = Object.keys(wanted);
    if (!exact(record.delivery.mark, [...names, 'deliveryId'])) return null;
    const copy = structuredClone(record), { state, signer, mark } = copy.delivery;
    if (copy.complete !== true || copy.operationId !== operationId || state !== 'retired' || signer !== 'closed-unused'
      || copy.delivery.requestHash !== requestHash || !matchesRequest(mark, plan, requestHash, pins) || !names.every(name => mark[name] === wanted[name]
        && (name === 'nonce' ? Number.isSafeInteger(mark.nonce) && mark.nonce > 0 : text(mark[name])))) return null;
    return mark;
  } catch { return null; }
}
