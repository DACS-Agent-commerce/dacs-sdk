// What a completed purchase leaves on the node and on the wire, in the members of the in-process purchase's observer, so that both can be compared.
import assert from "node:assert/strict";
import { ARTIFACT_SEPARATORS, canonicalize, contentHash, sha256Hex, signedBytes } from "@kynesyslabs/dacs";
import { addressForClaim, verifyDemosSignature } from "../../../packages/dacs-seller/src/dacs/demos-claims.mjs";
import { effectOf } from "./effect-history.mjs";

const claimOf = address => "did:demos:agent:" + address.slice(2);

/** Reads the seven members from the node's history and the seller's own answers. The buyer's output is no source. */
export function transcriptOf({ history, parties, challenges, deliveries }) {
  const writes = Object.fromEntries(history.map(({ transaction }) => [effectOf(transaction, parties).key, transaction]));
  const operation = key => writes[key].content.data[1], jobId = operation("agreement").data.jobId;
  const vet = key => {
    const { data, metadata } = operation(key);
    return { anchor: { kind: "storage-program", locator: metadata.logicalAddress }, contentHash: contentHash(data), signer: data.signature.signer };
  };
  // One challenge was answered, and the seller's answer carried the final delivery.
  assert.deepEqual([challenges.length, deliveries.length], [1, 1]);
  return { challenge: challenges[0], buyerVetRef: vet("buyerVet"), sellerVetRef: vet("sellerVet"), agreementCreateTxHash: writes.agreement.hash, paymentTxHash: writes.payment.hash,
    deliverable: { payloadHash: sha256Hex(canonicalize(operation("deliverable").data)), status: "delivered" }, jobId };
}

/** Replaces what differs from run to run by its role: the job, both parties, and every value that has the form of a hash. */
export function transcriptForm(transcript, { buyer, seller }) {
  let text = JSON.stringify(transcript);
  for (const [value, role] of [[transcript.jobId, "job"], [claimOf(buyer), "buyer"], [claimOf(seller), "seller"]]) {
    for (const form of new Set([value, encodeURIComponent(value)])) text = text.replaceAll(form, "<" + role + ">");
  }
  return text.replace(/"[0-9a-f]{64}"/g, "\"<hash>\"");
}

/** The Agreement names both check records by their content, and the seller signed both. */
export function assertVetReferences(history, parties) {
  const seller = claimOf(parties.seller), writes = Object.fromEntries(history.map(({ transaction }) => [effectOf(transaction, parties).key, transaction.content.data[1]]));
  for (const role of ["buyer", "seller"]) {
    const { vetRecordRef: ref } = writes.agreement.data.parties.find(party => party.role === role), { data, metadata } = writes[role + "Vet"];
    assert.deepEqual(ref, { anchor: { kind: "storage-program", locator: metadata.logicalAddress }, contentHash: contentHash(data), signer: seller });
    const message = Buffer.from(signedBytes(ARTIFACT_SEPARATORS.CompositeVerificationRecord, contentHash(data))).toString("utf8");
    assert.ok(data.signature.signer === seller && verifyDemosSignature({ address: addressForClaim(seller), message, signature: data.signature.value }), role + " check record signature");
  }
}
