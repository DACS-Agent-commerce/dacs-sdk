/** The Agreement of a test's DEM order, and the record a buyer's database retains of it. */
import { fixedPriceAgreementLogicalAddress } from "@kynesyslabs/dacs";
import { contentHash } from "@kynesyslabs/dacs/canonical";

import { fixedPriceAgreementPublicationId } from "../../src/fixedPriceAgreementPublication.js";
import type { DacsNodeSqliteDatabase } from "../../src/sqlite.js";
import { DEMOS_PAYEE } from "./walletSpendDemosNode.js";

export const PAY_DEM_BUYER = "did:example:pay-dem-buyer";
export const PAY_DEM_SELLER = "did:example:pay-dem-seller";

/** The Agreement both parties signed, whose terms hold the order's deadline. */
export function signedAgreement(jobId: string, deadline: number): Record<string, unknown> {
  const party = (role: string, primaryClaim: string) => ({
    role, primaryClaim, bundleHash: "1".repeat(64),
    vetRecordRef: { anchor: { kind: "storage-program", locator: `${role}-vet` }, contentHash: "2".repeat(64) },
  });
  return {
    payeeBoundAgreementVersion: "1",
    jobId,
    listingRef: { listingId: "stored-result", version: 1, contentHash: "3".repeat(64) },
    parties: [party("buyer", PAY_DEM_BUYER), party("seller", PAY_DEM_SELLER)],
    terms: {
      deliverable: { deliverableType: "storage-program", hash: "6".repeat(64) },
      price: { amount: "1", currency: "DEM" },
      deadline,
      payoutBindings: [{ railId: "demos-native:DEM", phaseIndex: 2, payeeAddress: DEMOS_PAYEE }],
    },
    derivedFromPattern: "fixed-price",
    generatedAt: 1,
    signatures: [PAY_DEM_BUYER, PAY_DEM_SELLER].map((signer) => ({
      party: signer, algorithm: "ed25519", value: Buffer.alloc(64, 7).toString("base64url"),
    })),
  };
}

/** Retains the order's Agreement in the buyer's database, as its agreement step does. */
export function retainAgreement(
  database: Readonly<Pick<DacsNodeSqliteDatabase, "putEffectIntent">>, jobId: string, deadline: number,
): void {
  const artifact = signedAgreement(jobId, deadline);
  const logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
  const effectId = fixedPriceAgreementPublicationId(logicalAddress);
  const bindingHash = "9".repeat(64);
  database.putEffectIntent({
    kind: "artifact-publication", effectId, bindingHash, idempotencyKey: effectId, jobId,
    input: {
      publicationVersion: "1", jobId, localBindingHash: bindingHash, writer: PAY_DEM_BUYER, logicalAddress,
      agreementHash: contentHash(artifact), artifact,
    },
  });
}
