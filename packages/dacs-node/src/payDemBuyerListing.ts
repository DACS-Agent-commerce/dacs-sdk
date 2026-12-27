import type { AuthenticatedRailDefinition } from "@kynesyslabs/dacs";
import { isListing } from "@kynesyslabs/dacs/artifacts";
import { canonicalize, contentHash } from "@kynesyslabs/dacs/canonical";
import { ed25519Verify, publicKeyFromRaw, signedBytes } from "@kynesyslabs/dacs/crypto";
import { canonicalDemosAgentPublicKey } from "@kynesyslabs/dacs/identity";

import type { DacsFixedPriceX402ApplicationV1 } from "./fixedPriceX402Profile.js";
import type { DacsGuardedPayDemPurchasePlanV1 } from "./guardedCommands.js";
import {
  type DacsPayDemExistingListingResolutionOptionsV1,
  resolveDacsPayDemExistingListingV1,
} from "./listingDoctor.js";
import { DacsLiveEffectInputControlError } from "./liveEffects.js";
import { readDacsPublicJsonV1 } from "./publicJson.js";
import type { DacsLiveRoleOperationContextV1 } from "./roleRuntime.js";

async function readListing(
  context: Readonly<DacsLiveRoleOperationContextV1>,
  rail: Readonly<AuthenticatedRailDefinition>,
  application: Readonly<DacsFixedPriceX402ApplicationV1>,
  plan: Readonly<DacsGuardedPayDemPurchasePlanV1>,
) {
  const { adapter } = context.demos;
  const { listingRef, listingContentHash, listingLogicalAddress } = application;
  const sellerPublicKey = canonicalDemosAgentPublicKey(plan.sellerAuthority);
  const sellerPublicEndpoint = application.listing.seller.publicEndpoint;
  if (sellerPublicKey === null || sellerPublicEndpoint === undefined) return;

  const authenticateAnchor: DacsPayDemExistingListingResolutionOptionsV1["authenticateAnchor"] = async (anchor) => {
    const receipt = await adapter.resolveDemosAnchorReceipt(anchor);
    return receipt !== null && receipt.writer === anchor.writer && receipt.logicalAddress === anchor.logicalAddress &&
      receipt.nativeAddress === anchor.nativeAddress && receipt.contentHash === anchor.contentHash &&
      await adapter.verifyDemosAnchorReceipt(receipt) === true;
  };

  const current = JSON.parse(canonicalize(await adapter.readAnchor(listingRef))) as Record<string, unknown> | null;
  if (!isListing(current)) return;
  const hash = contentHash(current);
  if (hash !== listingContentHash) {
    // The seller's receipt binds the new content at the agreed address even while discovery is catching up.
    if (!await authenticateAnchor({
      logicalAddress: listingLogicalAddress, nativeAddress: listingRef, contentHash: hash, writer: plan.sellerAuthority,
    })) return;
    const signer = canonicalDemosAgentPublicKey(current.signature.signer);
    const signature = Buffer.from(current.signature.value, "base64url");
    if (signer === null || current.signature.algorithm !== "ed25519" || signature.length !== 64 ||
        ed25519Verify(signedBytes("dacs-listing:v1:", hash), signature, publicKeyFromRaw(signer)) !== true) return;
    return "changed";
  }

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
    authenticateAnchor,
    readJson: (url) => readDacsPublicJsonV1(url),
  });
  if (result.status !== "verified") {
    return result.status === "fail" && result.reasonCode === "listing-existing-revoked" ? "revoked" : undefined;
  }
  if (result.admission.listingContentHash !== listingContentHash ||
      result.admission.logicalAddress !== listingLogicalAddress ||
      result.admission.facts.amount !== plan.serviceAmount ||
      result.admission.facts.seller !== plan.sellerAuthority ||
      result.admission.facts.payee !== plan.payee ||
      result.admission.facts.network !== plan.network) return "changed";
  return "active";
}

/** Require the agreed Listing and its current revocation status for the first payment authority. */
export async function recheckPayDemBuyerListing(
  context: Readonly<DacsLiveRoleOperationContextV1>,
  rail: Readonly<AuthenticatedRailDefinition>,
  application: Readonly<DacsFixedPriceX402ApplicationV1>,
  plan: Readonly<DacsGuardedPayDemPurchasePlanV1>,
): Promise<void> {
  const result = await readListing(context, rail, application, plan).catch(() => undefined);
  if (result === "active") return;
  if (result === "revoked") {
    throw new DacsLiveEffectInputControlError("operator-action", "pay-dem-listing-revoked");
  }
  if (result === "changed") {
    throw new DacsLiveEffectInputControlError("operator-action", "pay-dem-listing-terms-changed");
  }
  throw new DacsLiveEffectInputControlError("pending-retry", "pay-dem-listing-recheck-unavailable");
}
