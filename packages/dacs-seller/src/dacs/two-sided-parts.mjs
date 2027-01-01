// Production proof readers require local release trust and transaction reads supplied by the host.
import { createOwnRecord, requiredStanding, unprovenDomainLink } from '@kynesyslabs/dacs';
import { createDemosSource, provePayment, readRecordReceipt, storageLimits, stored, trustFrom } from '@kynesyslabs/dacs/evidence';
import { createSellerDirectedVet } from './seller-directed-vet.mjs';
import { createSellerReplies } from './seller-replies.mjs';
import { createCheckEnd, createSellerVetRowState, createUnpaidReservation, recoverSellerVetAtStartup } from './unpaid-reservation.mjs';

export const twoSidedParts = Object.freeze({
  // src/agent/directedVet/ownRecord.ts:241 (exported at src/index.ts:753)
  createOwnRecord,
  // src/credentials/requirement.ts:485 (exported at src/index.ts:20)
  requiredStanding,
  // src/credentials/identityRecord.ts:124 (exported at src/index.ts:34); honest fallback until a provable domain-link resolver exists
  provenLink: unprovenDomainLink,
  // src/substrate/evidence/payment.ts:82 (exported at src/substrate/evidence/index.ts:17)
  provePayment,
  // src/substrate/evidence/payment.ts:49 (exported at src/substrate/evidence/index.ts:17)
  trustFrom,
  // packages/dacs-seller/src/dacs/seller-directed-vet.mjs:8
  createSellerDirectedVet,
  // packages/dacs-seller/src/dacs/seller-replies.mjs:25 at START (line 33 after adding bindSellerReplies)
  createSellerReplies,
  // packages/dacs-seller/src/dacs/unpaid-reservation.mjs:43
  createUnpaidReservation,
  // packages/dacs-seller/src/dacs/unpaid-reservation.mjs:68
  createSellerVetRowState,
  // packages/dacs-seller/src/dacs/unpaid-reservation.mjs:57
  createCheckEnd,
  // packages/dacs-seller/src/dacs/unpaid-reservation.mjs:100
  recoverSellerVetAtStartup,
  createDemosSource,
  // Supplied only by the network release.
  signing: undefined,
  storageLimits,
  stored,
  receiptOf: readRecordReceipt,
});
