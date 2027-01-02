import type { AnchorReceipt } from "../../artifacts/types.js";
import { contentHash, sha256Hex } from "../../canonical/hash.js";
import { isRecord } from "../../internal/isRecord.js";
import { demosNonNegativeInteger } from "../demosNodeAnswers.js";
import { readDemosAnchorReceiptProof, demosSignedTransactionProofHash } from "../demosWriteEvidence.js";
import type { DemosWriteJournalRecord } from "../demosWriteJournal.js";
import { ownerHex } from "./contract.js";
import { nodeCanonicalJson } from "./nodeJson.js";
import { expectedOwnWrite } from "./receipt.js";
import { readStoredWrite, writeGone } from "./stored.js";
import type { RenewedWays, StorageReader } from "./stored.js";

function decodeProofText(value: string): string {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (encoded !== value) throw new Error("Noncanonical Base64URL");
  // Preserve the BOM so the canonical JSON check can reject it.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
}

/** The caller checks the signed record and supplies the address and evaluator from the job. */
export type RecordRead = StorageReader & {
  readonly expectedWriter: string;
  readonly logicalAddress: string;
  readonly record: Record<string, unknown>;
  readonly receipt: AnchorReceipt;
} & ({ direction: "own"; journal: DemosWriteJournalRecord } | { direction: "peer" });

// The write that the record and its receipt name together, or null when they do not fit. It proves nothing about the storage.
function namedWrite(request: RecordRead) {
  const { record, receipt, logicalAddress, expectedWriter, start, signal } = request;
  if (!start?.checkpoint || signal?.aborted || !isRecord(record.signature) ||
      record.signature.signer !== expectedWriter || receipt.writer !== expectedWriter ||
      receipt.logicalAddress !== logicalAddress || receipt.contentHash !== contentHash(record)) return null;
  const proof = readDemosAnchorReceiptProof(receipt, decodeProofText);
  const valueHash = sha256Hex(nodeCanonicalJson(record));
  if (proof.operation !== "create" || proof.chainIdentity !== start.chain.genesisHash ||
      proof.nativeRead.valueHash !== valueHash || !/^[0-9a-f]{64}$/.test(proof.finalityProofHash)) return null;

  const transactionHash = receipt.transactionRef.value, nativeAddress = receipt.nativeAddress;
  const expected = request.direction === "own"
    ? expectedOwnWrite(request.journal, { chain: start.chain, kind: "vet-receipt" })
    : request.direction === "peer" ? { record, logicalAddress, writer: expectedWriter, nativeAddress, transactionHash } : null;
  if (!expected || expected.logicalAddress !== logicalAddress || expected.nativeAddress !== nativeAddress ||
      ownerHex(expected.writer) !== ownerHex(expectedWriter) || expected.transactionHash !== transactionHash) return null;
  if ("operation" in expected && (expected.operation !== proof.operation || expected.contentHash !== valueHash ||
      expected.nonce !== Number(receipt.nonce) || expected.signedTransactionHash !== proof.signedTransactionHash)) return null;
  const readTransaction: StorageReader["readTransaction"] = async (hash, stop) => {
    const facts = await request.readTransaction(hash, stop);
    const row = facts.row;
    // A peer nonce can disagree with a descriptor. Agreement does not prove that nonce.
    if (!isRecord(row) || !isRecord(row.content) || demosNonNegativeInteger(row.content.nonce) !== Number(receipt.nonce) ||
        demosSignedTransactionProofHash(row) !== proof.signedTransactionHash) throw new Error("receipt row mismatch");
    return facts;
  };
  return { proof, expected, readTransaction };
}

/** Storage gate for an existing candidate. The host still checks the portable receipt independently. */
export async function stored(request: RecordRead): Promise<boolean> {
  try {
    const { receipt, signal } = request, named = namedWrite(request);
    if (!named) return false;
    const { proof, expected, readTransaction } = named;
    const answer = await readStoredWrite({ ...request, expected, readTransaction });
    const block = receipt.blockRef;
    return !signal?.aborted && answer.state === "stored" && answer.metadataHash === proof.nativeRead.metadataHash &&
      block?.id === answer.block.hash && block.height === String(answer.block.height) && block.timestamp === answer.block.timestampMs;
  } catch {
    return false;
  }
}

/** Whether a record that was proven before is withdrawn or replaced for good. `false` is also every doubt. */
export async function isRecordGone(request: RecordRead & { readonly renewed: RenewedWays }): Promise<boolean> {
  try {
    const named = namedWrite(request);
    return named !== null && await writeGone({ ...request, expected: named.expected, readTransaction: named.readTransaction });
  } catch {
    return false;
  }
}

/** Common receiptOf result for the buyer's and seller's read and recovery ports. */
export async function readRecordReceipt(input: RecordRead & {
  verifyReceipt: (receipt: AnchorReceipt) => Promise<string>;
}): Promise<{ from: "chain"; receipt: AnchorReceipt } | null> {
  try {
    const receipt = structuredClone(input.receipt);
    return await stored({ ...input, receipt }) && await input.verifyReceipt(structuredClone(receipt)) === "valid" &&
      !input.signal?.aborted ? { from: "chain", receipt } : null;
  } catch {
    return null;
  }
}
