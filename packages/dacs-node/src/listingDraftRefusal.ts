import {
  hasListingDraftShape, LISTING_SIZE_LIMIT_OCTETS, oversizedListingOctets,
} from "@kynesyslabs/dacs/listing/read-only";

import type { DacsLiveDoctorProbeResultV1 } from "./doctor.js";
import { TWO_SIDED_BUILD } from "./twoSidedBuild.js";

/** The doctor's answer for a JSON value that `isListingDraft` refuses: over the size limit, or of another shape. */
export function listingDraftRefusal(
  value: unknown,
): Readonly<DacsLiveDoctorProbeResultV1> {
  const unsignedBytes = TWO_SIDED_BUILD && hasListingDraftShape(value) ? oversizedListingOctets(value) : null;
  if (unsignedBytes === null) {
    return Object.freeze({ status: "fail", reasonCode: "listing-candidate-schema-invalid" });
  }
  return Object.freeze({
    status: "fail",
    reasonCode: "listing-candidate-too-large",
    facts: Object.freeze({
      unsignedBytes,
      limitBytes: LISTING_SIZE_LIMIT_OCTETS,
      detail: `the Listing draft has ${unsignedBytes} canonical bytes without its signature, over the ` +
        `${LISTING_SIZE_LIMIT_OCTETS} bytes of DACS-1 §6.3.4; shorten its text, or publish the long text elsewhere ` +
        "and name it in offering.extendedDescriptionUrl with offering.extendedDescriptionHash",
    }),
  });
}
