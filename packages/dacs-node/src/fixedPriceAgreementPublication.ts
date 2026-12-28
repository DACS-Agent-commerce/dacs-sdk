import { fixedPriceAgreementLogicalAddress } from "@kynesyslabs/dacs";
import { isAgreementArtifact } from "@kynesyslabs/dacs/artifacts";
import { contentHash, sha256Hex } from "@kynesyslabs/dacs/canonical";

import type { DacsNodeSqliteDatabase } from "./sqlite.js";

const AGREEMENT_PUBLICATION_DOMAIN =
  "dacs-fixed-price-x402-agreement-publication:v1:" as const;

/** The effect under which a buyer retains the Agreement published at this logical address. */
export function fixedPriceAgreementPublicationId(logicalAddress: string): string {
  return sha256Hex(`${AGREEMENT_PUBLICATION_DOMAIN}${logicalAddress}`);
}

/**
 * The deadline in the signed terms of one order's retained Agreement, in milliseconds. Undefined when the
 * database retains no Agreement for the order with exactly this hash.
 */
export function retainedFixedPriceDeadline(
  database: Readonly<Pick<DacsNodeSqliteDatabase, "loadEffectInput">>,
  order: Readonly<{ jobId: string; agreementHash: string }>,
): number | undefined {
  const publication = database.loadEffectInput(
    "artifact-publication",
    fixedPriceAgreementPublicationId(fixedPriceAgreementLogicalAddress(order.jobId)),
  );
  const artifact = (publication as Readonly<{ artifact?: unknown }> | null | undefined)?.artifact;
  return isAgreementArtifact(artifact) && artifact.jobId === order.jobId &&
      contentHash(artifact as unknown as Record<string, unknown>) === order.agreementHash
    ? artifact.terms.deadline
    : undefined;
}
