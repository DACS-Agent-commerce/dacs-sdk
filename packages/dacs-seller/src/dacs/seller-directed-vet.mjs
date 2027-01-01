import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';

// Both checks are synchronous and throw on refusal. A pending read cannot authorize a signature or write.
function checked(answer) {
  if (answer !== undefined && answer !== true) throw new TypeError('the seller needs a synchronous Vet check');
}

export function createSellerDirectedVet({ createOwnRecord, store, admission, purchaseOpen, buyerListed, sign, write, recover, signatures, now }) {
  if (typeof buyerListed !== 'function') throw new TypeError('the seller needs its own list to sign a Vet record');
  return createOwnRecord('sellerAboutBuyer', {
    rows: store,
    mark: { read: admission.vetOperation, keep: admission.keepVetOperation },
    jobOpen: (jobId) => checked(purchaseOpen(jobId)),
    allowed: (jobId) => { assertKitOperationAdmitted('sellerDirectedVet'); checked(buyerListed(jobId)); },
    sign, write, recover, signatures, now,
  });
}
