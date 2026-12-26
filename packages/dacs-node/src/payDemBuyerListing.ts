import type { AuthenticatedRailDefinition } from "@kynesyslabs/dacs";
import { isListingEnvelope } from "@kynesyslabs/dacs/artifacts";
import { contentHash } from "@kynesyslabs/dacs/canonical";
import { canonicalDemosAgentPublicKey } from "@kynesyslabs/dacs/identity";

import type { DacsFixedPriceX402ApplicationV1 } from "./fixedPriceX402Profile.js";
import type { DacsGuardedPayDemPurchasePlanV1 } from "./guardedCommands.js";
import { resolveDacsPayDemExistingListingV1 } from "./listingDoctor.js";
import { DacsLiveEffectInputControlError } from "./liveEffects.js";
import { readDacsPublicJsonV1 } from "./publicJson.js";
import type { DacsLiveRoleOperationContextV1 } from "./roleRuntime.js";

function unavailable(): DacsLiveEffectInputControlError {
  return new DacsLiveEffectInputControlError("pending-retry", "pay-dem-listing-recheck-unavailable");
}

function changed(): DacsLiveEffectInputControlError {
  return new DacsLiveEffectInputControlError("operator-action", "pay-dem-listing-terms-changed");
}

/** Require the agreed Listing and its current revocation status for the first payment authority. */
export async function recheckPayDemBuyerListing(
  context: Readonly<DacsLiveRoleOperationContextV1>,
  rail: Readonly<AuthenticatedRailDefinition>,
  application: Readonly<DacsFixedPriceX402ApplicationV1>,
  plan: Readonly<DacsGuardedPayDemPurchasePlanV1>,
): Promise<void> {
  const { adapter } = context.demos;
  const { listingRef, listingContentHash, listingLogicalAddress } = application;
  const sellerPublicKey = canonicalDemosAgentPublicKey(plan.sellerAuthority);
  const sellerPublicEndpoint = application.listing.seller.publicEndpoint;
  if (sellerPublicKey === null || sellerPublicEndpoint === undefined) throw changed();

  // Compare the signed content first. The discovery index can still describe the earlier version.
  let current: Record<string, unknown> | null;
  try {
    current = await adapter.readAnchor(listingRef);
  } catch {
    throw unavailable();
  }
  if (!isListingEnvelope(current)) throw unavailable();
  if (contentHash(current) !== listingContentHash) throw changed();

  const result = await resolveDacsPayDemExistingListingV1({
    listingRef,
    sellerAuthority: plan.sellerAuthority,
    sellerPublicKey,
    sellerPublicEndpoint,
    sellerPayee: plan.payee,
    rail,
    maximumServiceAmount: plan.maximumServiceAmount,
    now: context.database.readTime(),
    readAnchor: async (ref) => ref === listingRef ? current : adapter.readAnchor(ref),
    async authenticateAnchor(anchor) {
      const receipt = await adapter.resolveDemosAnchorReceipt(anchor);
      return receipt !== null && await adapter.verifyDemosAnchorReceipt(receipt) === true;
    },
    readJson: (url) => readDacsPublicJsonV1(url),
  });
  if (result.status !== "verified") {
    if (result.status === "blocked" || result.reasonCode === "listing-anchor-authentication-invalid") {
      throw unavailable();
    }
    if (result.reasonCode === "listing-existing-revoked") {
      throw new DacsLiveEffectInputControlError("operator-action", "pay-dem-listing-revoked");
    }
    throw changed();
  }
  if (result.admission.listingContentHash !== listingContentHash ||
      result.admission.logicalAddress !== listingLogicalAddress ||
      result.admission.facts.amount !== plan.serviceAmount ||
      result.admission.facts.seller !== plan.sellerAuthority ||
      result.admission.facts.payee !== plan.payee ||
      result.admission.facts.network !== plan.network) throw changed();
}
