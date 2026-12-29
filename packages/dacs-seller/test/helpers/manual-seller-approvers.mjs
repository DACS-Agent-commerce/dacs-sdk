// Unshipped test helper: the approvers `dacs-seller start` composes, in manual mode, for the tests of what the person is shown.
import { createOperatorBuyerAccess } from '../../src/devnet-demo/buyer-access.mjs';
import { createSellerApprovers } from '../../src/cli/seller-approvers.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { artifactAuthority, T0 } from './d5-policy-fixtures.mjs';
import { seller } from './protocol-fixture.mjs';

/** The line that comes with a payment evidence's request. */
export const HEIGHT_NOTICE = 'Only the block height is not in this approval. The wallet fills it in when it signs. Everything else stays as shown.';

/** createSellerApprovers in manual mode over `dataDirectory`; the caller installs the source binding and stops it. */
export const manualSellerApprovers = (dataDirectory) => createSellerApprovers({ config: { sellerApproval: { mode: 'manual' } }, dataDirectory, claim: seller.claim,
  listing: fixtureListing(seller, { now: T0 }), buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true }), sellerSessions: { durableSessionOf: () => null },
  observePayment: () => null, artifactAuthority, manualApprovalSignal: new AbortController().signal, now: () => T0 });

/** A Deliverable and a Listing request, made from `requestFor`. */
export function requestsWithoutNotice(requestFor) {
  const deliverable = requestFor(), listing = requestFor({ nonce: 2 });
  listing.content.artifactKind = 'Listing';
  return [deliverable, listing];
}
