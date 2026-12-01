import {
  getAuthenticatedRailProvenance,
  isAuthenticatedRailDefinition,
  type AuthenticatedRailDefinition,
  type DemosTransferObservation,
} from "@kynesyslabs/dacs";
import { isAgreementArtifact, type Listing } from "@kynesyslabs/dacs/artifacts";
import { baseUnits, canonicalize, contentHash, sha256Hex } from
  "@kynesyslabs/dacs/canonical";
import { canonicalDemosAgentPublicKey } from "@kynesyslabs/dacs/identity";

import {
  captureDacsGuardedPlanV1,
  type DacsGuardedPayDemPurchasePlanV1,
} from "./guardedCommands.js";
import {
  captureDacsFixedPriceX402ApplicationV1,
  ensureDacsFixedPriceBuyerCommitmentV1,
} from "./fixedPriceX402Profile.js";
import {
  loadDacsFixedPricePayDemBuyerAgreementPublicationV1,
} from "./fixedPricePayDemProfile.js";
import { DacsLiveEffectInputControlError } from "./liveEffects.js";
import { resolveDacsPayDemExistingListingV1 } from "./listingDoctor.js";
import { readDacsPublicJsonV1 } from "./publicJson.js";
import type {
  DacsPayDemBuyerChainReconciliationV1,
  DacsPayDemBuyerPaymentAuthorityV1,
  DacsPayDemBuyerPaymentTrackOptionsV1,
} from "./payDemPayment.js";
import type { DacsLiveRoleOperationContextV1 } from "./roleRuntime.js";
import {
  loadDacsPayDemBuyerSessionAgreementFactsForOrderV1,
} from "./sessionBootstrapAgreementRuntime.js";

const INTEGER_RE = /^[1-9][0-9]*$/;

export interface DacsFixedPricePayDemBuyerPaymentOptionsV1 {
  context: Readonly<DacsLiveRoleOperationContextV1>;
  rail: Readonly<AuthenticatedRailDefinition>;
}

export interface DacsFixedPricePayDemBuyerPaymentV1 {
  resolveAuthority: DacsPayDemBuyerPaymentTrackOptionsV1["resolveAuthority"];
}

export class DacsFixedPricePayDemBuyerPaymentError extends Error {
  override readonly name = "DacsFixedPricePayDemBuyerPaymentError";

  constructor(readonly reasonCode: string) {
    super(reasonCode);
  }
}

function walletAddress(claim: string): string | null {
  const key = canonicalDemosAgentPublicKey(claim);
  return key === null ? null : Buffer.from(key).toString("hex");
}

function loadPlan(
  context: Readonly<DacsLiveRoleOperationContextV1>,
  jobId: string,
  requestHash: string,
): Readonly<DacsGuardedPayDemPurchasePlanV1> {
  const effectId = `purchase:${jobId}:${requestHash}`;
  const captured = captureDacsGuardedPlanV1(
    context.database.loadEffectInput("payment", effectId),
  );
  if (captured?.kind !== "purchase-pay-dem" || captured.effectId !== effectId ||
      captured.jobId !== jobId || captured.requestHash !== requestHash) {
    throw new DacsFixedPricePayDemBuyerPaymentError(
      "pay-dem-purchase-authority-missing",
    );
  }
  return captured;
}

/**
 * Re-read the seller's Listing after the commitment and before any payment
 * authority is returned. The track broadcasts only after that authority
 * exists. A revoked Listing, or one whose bytes or price no longer match the
 * commitment, refuses. An unreadable Listing refuses too. None of those
 * outcomes broadcast, and a smaller price is not accepted as a partial payment.
 */
export async function assertDacsFixedPricePayDemListingStillOfferedV1(
  options: Readonly<{
    listingRef: string;
    committedListing: Readonly<Listing>;
    committedContentHash: string;
    agreedAmount: string;
    sellerAuthority: string;
    sellerPublicKey: Uint8Array;
    sellerPublicEndpoint: string;
    sellerPayee: string;
    rail: Readonly<AuthenticatedRailDefinition>;
    maximumServiceAmount: string;
    now: number;
    readAnchor(locator: string): Promise<Record<string, unknown> | null>;
    authenticateAnchor(input: Readonly<{
      logicalAddress: string;
      nativeAddress: string;
      contentHash: string;
      writer: string;
    }>): Promise<boolean>;
    readJson(url: string): Promise<unknown>;
  }>,
): Promise<void> {
  let resolution: Awaited<ReturnType<typeof resolveDacsPayDemExistingListingV1>>;
  try {
    resolution = await resolveDacsPayDemExistingListingV1(options);
  } catch {
    throw new DacsFixedPricePayDemBuyerPaymentError("pay-dem-listing-refresh-missing");
  }
  if (resolution.status === "verified") {
    const admitted = resolution.admission;
    let sameListing: boolean;
    try {
      sameListing = canonicalize(admitted.listing) === canonicalize(options.committedListing);
    } catch {
      sameListing = false;
    }
    if (admitted.listingRef !== options.listingRef ||
        admitted.listingContentHash !== options.committedContentHash ||
        admitted.facts.amount !== options.agreedAmount || !sameListing) {
      throw new DacsFixedPricePayDemBuyerPaymentError("pay-dem-listing-terms-changed");
    }
    return;
  }
  if (resolution.status === "fail" && resolution.reasonCode === "listing-existing-revoked") {
    throw new DacsFixedPricePayDemBuyerPaymentError("pay-dem-listing-revoked");
  }
  if (resolution.status === "blocked") {
    throw new DacsFixedPricePayDemBuyerPaymentError("pay-dem-listing-refresh-missing");
  }
  throw new DacsFixedPricePayDemBuyerPaymentError("pay-dem-listing-terms-changed");
}

/**
 * Bind the irreversible native transfer to the consented purchase plan, the
 * authenticated rail registry entry, and the final anchored Agreement.
 */
export function createDacsFixedPricePayDemBuyerPaymentV1(
  options: Readonly<DacsFixedPricePayDemBuyerPaymentOptionsV1>,
): Readonly<DacsFixedPricePayDemBuyerPaymentV1> {
  const context = options?.context;
  const rail = options?.rail;
  const provenance = getAuthenticatedRailProvenance(rail);
  if (context?.role !== "buyer" || context.demos.payDem === undefined ||
      !isAuthenticatedRailDefinition(rail) || provenance === null ||
      rail.railType !== "demos-native" || rail.phaseHandler !== "pay-dem" ||
      rail.availability !== "live" || rail.asset.kind !== "native-dem" ||
      rail.asset.symbol !== "DEM" || rail.asset.decimals !== 9 ||
      rail.network.kind !== "demos") {
    throw new TypeError("fixed-price pay-dem buyer payment options are invalid");
  }
  const payDemRail = context.demos.payDem.rail;

  const resolveAuthority: DacsFixedPricePayDemBuyerPaymentV1["resolveAuthority"] =
    async ({ operation, retained }) => {
      try {
        const application = captureDacsFixedPriceX402ApplicationV1(retained.application);
        const agreement = await loadDacsFixedPricePayDemBuyerAgreementPublicationV1(
          context,
          operation.order,
        );
        const session = loadDacsPayDemBuyerSessionAgreementFactsForOrderV1(
          context,
          operation.order,
        );
        const commitment = await ensureDacsFixedPriceBuyerCommitmentV1({
          context,
          operation,
          retained,
          application,
          agreement,
          session,
        });
        const artifact = agreement.artifact;
        if (!isAgreementArtifact(artifact) ||
            !("payeeBoundAgreementVersion" in artifact)) {
          throw new DacsFixedPricePayDemBuyerPaymentError(
            "pay-dem-agreement-invalid",
          );
        }
        const phaseIndexes = application.listing.pipeline.flatMap((phase, index) =>
          phase.kind === "pay-dem" ? [index] : []);
        const selectedRails = application.listing.acceptedRails?.filter((candidate) =>
          candidate.railId === rail.railId && candidate.railVersion === rail.railVersion) ?? [];
        const phaseIndex = phaseIndexes[0];
        const selected = selectedRails[0];
        const payout = phaseIndex === undefined || !("payoutBindings" in artifact.terms)
          ? []
          : artifact.terms.payoutBindings.filter((candidate) =>
              candidate.railId === rail.railId && candidate.phaseIndex === phaseIndex);
        const binding = payout[0];
        const payee = typeof selected?.parameters?.payTo === "string"
          ? selected.parameters.payTo : undefined;
        const payer = walletAddress(operation.order.buyer);
        const seller = walletAddress(operation.order.seller);
        const plan = loadPlan(context, operation.order.jobId, application.requestHash);
        let amountOs: string;
        let maxTotalDebitOs: string;
        try {
          amountOs = baseUnits(artifact.terms.price.amount, 9);
          maxTotalDebitOs = baseUnits(plan.maximumTotalDebitDem, 9);
        } catch {
          throw new DacsFixedPricePayDemBuyerPaymentError(
            "pay-dem-payment-amount-invalid",
          );
        }
        if (operation.order.role !== "buyer" || retained.role !== "buyer" ||
            retained.jobId !== operation.order.jobId ||
            retained.localBindingHash !== operation.order.localBindingHash ||
            operation.order.buyer !== context.authority ||
            operation.order.seller !== context.peerAuthority ||
            operation.order.protocol.phase !== "pay-dem" ||
            operation.order.protocol.rail.railId !== rail.railId ||
            operation.order.protocol.rail.railVersion !== rail.railVersion ||
            operation.order.protocol.rail.registryIndexHash !== provenance.indexContentHash ||
            operation.order.protocol.rail.railDefinitionHash !==
              provenance.definitionContentHash ||
            phaseIndexes.length !== 1 || phaseIndex !== 2 ||
            application.listing.pipeline.length !== 4 ||
            selectedRails.length !== 1 || selected === undefined ||
            selected.parameters?.network !== "demos" ||
            payout.length !== 1 || binding === undefined ||
            typeof payee !== "string" || payer === null || seller === null ||
            payee !== seller || binding.payeeAddress !== payee ||
            artifact.jobId !== operation.order.jobId ||
            artifact.terms.price.currency !== "DEM" ||
            agreement.agreementHash !== contentHash(
              artifact as unknown as Record<string, unknown>,
            ) || commitment.agreementHash !== agreement.agreementHash ||
            context.database.readTime() > artifact.terms.deadline ||
            plan.listingRef !== application.listingRef ||
            plan.buyerAuthority !== operation.order.buyer ||
            plan.sellerAuthority !== operation.order.seller ||
            plan.payer !== payer || plan.payee !== payee ||
            plan.railId !== rail.railId || plan.serviceAmount !== artifact.terms.price.amount ||
            !INTEGER_RE.test(amountOs) || !INTEGER_RE.test(maxTotalDebitOs) ||
            BigInt(maxTotalDebitOs) < BigInt(amountOs) ||
            payDemRail.address.toLowerCase().replace(/^0x/, "") !== payer) {
          throw new DacsFixedPricePayDemBuyerPaymentError(
            "pay-dem-payment-authority-invalid",
          );
        }
        const sellerPublicKey = canonicalDemosAgentPublicKey(operation.order.seller);
        const sellerPublicEndpoint = application.listing.seller.publicEndpoint;
        if (sellerPublicKey === null || typeof sellerPublicEndpoint !== "string") {
          throw new DacsFixedPricePayDemBuyerPaymentError(
            "pay-dem-listing-refresh-missing",
          );
        }
        await assertDacsFixedPricePayDemListingStillOfferedV1({
          listingRef: application.listingRef,
          committedListing: application.listing,
          committedContentHash: application.listingContentHash,
          agreedAmount: artifact.terms.price.amount,
          sellerAuthority: operation.order.seller,
          sellerPublicKey,
          sellerPublicEndpoint,
          sellerPayee: payee,
          rail,
          maximumServiceAmount: plan.maximumServiceAmount,
          now: context.database.readTime(),
          readAnchor: (locator) => context.demos.adapter.readAnchor(locator),
          async authenticateAnchor(anchor) {
            const receipt = await context.demos.adapter.resolveDemosAnchorReceipt(anchor);
            return receipt !== null &&
              await context.demos.adapter.verifyDemosAnchorReceipt(receipt) === true;
          },
          readJson: (url) => readDacsPublicJsonV1(url),
        });
        return Object.freeze({
          authorityVersion: "1" as const,
          jobId: operation.order.jobId,
          phaseIndex,
          railId: rail.railId,
          railVersion: rail.railVersion,
          railDescriptorHash: provenance.definitionContentHash,
          network: "demos" as const,
          payer,
          payee,
          amountOs,
          maxTotalDebitOs,
          agreementHash: agreement.agreementHash,
          termsHash: sha256Hex(canonicalize(artifact.terms)),
          payoutBindingHash: sha256Hex(canonicalize(binding)),
        }) satisfies Readonly<DacsPayDemBuyerPaymentAuthorityV1>;
      } catch (cause) {
        if (cause instanceof DacsLiveEffectInputControlError) throw cause;
        throw new DacsLiveEffectInputControlError(
          cause instanceof DacsFixedPricePayDemBuyerPaymentError &&
              cause.reasonCode.endsWith("-missing")
            ? "pending-retry" : "operator-action",
          cause instanceof DacsFixedPricePayDemBuyerPaymentError
            ? cause.reasonCode : "pay-dem-payment-authority-invalid",
        );
      }
    };
  return Object.freeze({ resolveAuthority });
}

/**
 * Reconcile only the exact signed hash retained before broadcast. A missing
 * prepared checkpoint requires operator recovery because actor-local backups
 * can roll back independently of the wallet authority and the Demos chain.
 * An included observation must attest `execution: "executed"` after checking
 * the bound confirmed transaction record, including the retained signed nonce;
 * otherwise the payment stays held.
 */
export function createDacsFixedPricePayDemBuyerReconciliationV1(
  observeDemosTransfer: (txHash: string) => Promise<DemosTransferObservation>,
): DacsPayDemBuyerPaymentTrackOptionsV1["reconcile"] {
  if (typeof observeDemosTransfer !== "function") {
    throw new TypeError("pay-dem buyer reconciliation requires a Demos observer");
  }
  return async ({ payment, prepared, fence }): Promise<
    DacsPayDemBuyerChainReconciliationV1
  > => {
    await fence.assertCurrent();
    if (prepared === undefined) {
      return Object.freeze({
        status: "operator-action" as const,
        reasonCode: "pay-dem-prepared-transfer-checkpoint-missing",
      });
    }
    let observation: DemosTransferObservation;
    try {
      observation = await observeDemosTransfer(prepared.txHash);
      await fence.assertCurrent();
    } catch {
      return Object.freeze({ status: "indeterminate" as const,
        reasonCode: "pay-dem-chain-observation-unavailable" });
    }
    if (observation.status === "included") {
      if ((observation.nonce !== undefined &&
          (typeof observation.nonce !== "number" ||
           !Number.isSafeInteger(observation.nonce) || observation.nonce < 0 ||
           Object.is(observation.nonce, -0) || observation.nonce !== prepared.nonce)) ||
          observation.txHash !== prepared.txHash ||
          observation.payer !== payment.payer || observation.payee !== payment.payee ||
          observation.amountOs !== payment.amountOs ||
          prepared.confirmedTotalDebitOs === undefined ||
          !INTEGER_RE.test(prepared.confirmedTotalDebitOs) ||
          BigInt(prepared.confirmedTotalDebitOs) < BigInt(payment.amountOs) ||
          BigInt(prepared.confirmedTotalDebitOs) > BigInt(payment.maxTotalDebitOs)) {
        return Object.freeze({ status: "operator-action" as const,
          reasonCode: "pay-dem-chain-observation-conflict" });
      }
      if (observation.execution !== "executed") {
        return Object.freeze({ status: "indeterminate" as const,
          reasonCode: "pay-dem-chain-execution-unconfirmed" });
      }
      if (observation.nonce === undefined) {
        return Object.freeze({ status: "operator-action" as const,
          reasonCode: "pay-dem-chain-observation-conflict" });
      }
      return Object.freeze({
        status: "completed" as const,
        settlement: Object.freeze({
          execution: "executed" as const,
          ok: true,
          txHash: observation.txHash,
          chainId: "demos",
          payer: observation.payer,
          payee: observation.payee,
          finality: Object.freeze({ model: "bft-final" as const }),
          blockNumber: observation.blockNumber,
          txRefKind: "demos" as const,
          amountOs: observation.amountOs,
          networkFeeOs: (
            BigInt(prepared.confirmedTotalDebitOs) - BigInt(payment.amountOs)
          ).toString(),
        }),
      });
    }
    if (observation.status === "failed" || observation.status === "invalid") {
      return Object.freeze({ status: "operator-action" as const,
        reasonCode: "pay-dem-prepared-transfer-invalid" });
    }
    return Object.freeze({ status: "indeterminate" as const,
      reasonCode: "pay-dem-prepared-transfer-pending" });
  };
}
