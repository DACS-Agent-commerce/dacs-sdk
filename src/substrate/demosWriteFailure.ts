import { canonicalize, sha256Hex } from "../canonical/index.js";
import { DacsError } from "../errors.js";
import { isNonNegativeBlockNumber } from "../internal/demosTransactionStatus.js";
import { isRecord } from "../internal/isRecord.js";
import { failedStorageWriteMismatchReason } from "./demosWriteComparison.js";
import { demosSignedTransactionProofHash } from "./demosWriteEvidence.js";
import type { DemosWriteJournalLease, DemosWriteJournalRecord as WriteRecord } from "./demosWriteJournal.js";
import { closingVersion, windowVersion } from "./knownNodes.js";
import { writeProgress } from "./demosWriteProgress.js";
import { EXECUTION_WINDOW_BLOCKS, checkStorageWriteFate, rpcEnvelope } from "./storageWriteFate.js";

type ProofKind = NonNullable<WriteRecord["failureProof"]>["kind"];

function binding(record: WriteRecord, chain: string, kind: ProofKind): string {
  return sha256Hex(canonicalize({
    kind, chain, writeId: record.writeId, owner: record.owner, nonce: record.nonce,
    txRef: record.txRef, signed: record.signedTransaction, digest: record.signedTransactionHash,
    ...(kind === "never-executed" ? { build: record.closingBuild ?? null } : {}),
    reference: record.confirmedReference ?? null, closing: record.closingBlock ?? null,
  }));
}

/** A terminal stage counts only with a saved decision for these bytes on this chain. */
export function hasWriteFailureProof(record: WriteRecord, chain: string): boolean {
  const proof = record.failureProof;
  if (record.kind === "native-transfer" || record.stage !== "canonical-failed" ||
      !record.txRef || !record.signedTransaction || !record.signedTransactionHash ||
      !proof || (proof.kind !== "not-sent" && proof.kind !== "never-executed")) return false;
  if (proof.kind === "never-executed" && (!record.closingBlock || !windowVersion(record.closingBuild) ||
      record.confirmedReference === null)) return false;
  return proof.binding === binding(record, chain, proof.kind);
}

export async function saveWriteFailure(
  lease: DemosWriteJournalLease,
  record: WriteRecord,
  kind: ProofKind,
): Promise<void> {
  await lease.assertCurrent();
  const chain = lease.key.chainIdentity;
  const failureProof = { kind, binding: binding(record, chain, kind) };
  const final: WriteRecord = { ...record, stage: "canonical-failed", failureProof, updatedAt: Date.now() };
  delete final.proofProgress;
  await lease.put(final);
  const saved = lease.snapshot.records.find((row) => row.writeId === record.writeId);
  if (!saved || saved.failureProof?.binding !== failureProof.binding || !hasWriteFailureProof(saved, chain)) {
    throw new DacsError("The journal has no saved proof for this write");
  }
}

function answer(reply: unknown): unknown {
  if (!rpcEnvelope(reply, 200, (extra: unknown) => extra === null || extra === "")) {
    throw new DacsError("The node did not return a readable proof reply");
  }
  return reply.response;
}

/** Reconciliation holds the wallet lease. No confirmation or broadcast is started here. */
export async function proveWriteFailure(
  lease: DemosWriteJournalLease,
  record: WriteRecord,
  request: (init: RequestInit) => Promise<unknown>,
  genesis: () => Promise<string>,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  if (!record.signedTransaction) throw new DacsError("The kept write needs its signed envelope");
  const hash = record.txRef;
  const signed: unknown = JSON.parse(record.signedTransaction);
  if (!hash || !/^[0-9a-f]{64}$/.test(hash) || !isRecord(signed) || signed.hash !== hash ||
      !isRecord(signed.content) || signed.content.nonce !== record.nonce ||
      !isNonNegativeBlockNumber(signed.content.reference_block)) {
    throw new DacsError("The kept write needs its hash, nonce and signed reference block");
  }
  if (canonicalize(signed) !== record.signedTransaction ||
      demosSignedTransactionProofHash(signed) !== record.signedTransactionHash) {
    throw new DacsError("The kept signed envelope must match its canonical bytes and digest");
  }
  if (record.confirmedReference !== undefined && !isNonNegativeBlockNumber(record.confirmedReference)) {
    throw new DacsError("The reference block from confirmation cannot be read");
  }
  const signedReference = signed.content.reference_block;
  const call = (message: string, data: Record<string, unknown>) => request({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "nodeCall", params: [{ message, data }] }),
  });
  const chain = lease.key.chainIdentity;
  const connection = async () => {
    if (await genesis() !== chain) throw new DacsError("The chain of the write cannot be verified");
    return chain;
  };
  if (!record.closingBlock) {
    await connection();
    const closingBuild = closingVersion(answer(await call("getNetworkInfo", {})));
    const number = answer(await call("getLastBlockNumber", {}));
    const last = Math.max(signedReference, record.confirmedReference ?? 0) + EXECUTION_WINDOW_BLOCKS;
    if (!isNonNegativeBlockNumber(number) || number < last) {
      throw new DacsError(`The write needs a confirmed closing block at or above ${last}`);
    }
    const block = answer(await call("getBlockByNumber", { blockNumber: number }));
    if (!isRecord(block) || block.number !== number || block.status !== "confirmed" ||
        typeof block.hash !== "string" || !/^[0-9a-f]{64}$/.test(block.hash)) {
      throw new DacsError("The closing block cannot be verified");
    }
    if (closingVersion(answer(await call("getNetworkInfo", {}))) !== closingBuild) {
      throw new DacsError("The node build changed while reading the closing block");
    }
    await connection();
    signal.throwIfAborted();
    await lease.assertCurrent();
    await lease.put({
      ...record, closingBuild, closingBlock: { number, hash: block.hash }, updatedAt: Date.now(),
      stage: record.stage === "canonical-failed" ? "broadcast-intent" : record.stage,
    });
    throw new DacsError(`Waiting for the blocks after closing block ${number}`);
  }

  if (!windowVersion(record.closingBuild)) {
    throw new DacsError("The saved closing block needs a known node build with an execution window");
  }
  let matched: Record<string, unknown> | undefined;
  await checkStorageWriteFate({
    hash, nonce: record.nonce, signedReference, referenceBlock: record.confirmedReference,
    closingBlock: record.closingBlock, address: record.owner,
    pins: { network: "demos-testnet", chainIdentity: chain }, signal,
    reads: {
      connection,
      async call(message, data) {
        const reply = await call(message, data);
        if (message === "getNetworkInfo" && closingVersion(answer(reply)) !== record.closingBuild) {
          throw new DacsError("The node build differs from the saved closing block");
        }
        if (message === "getTxByHash" && isRecord(reply) && reply.result === 200) {
          const body = answer(reply);
          if (isRecord(body) && body.status === "failed" && await failedStorageWriteMismatchReason({
            txRef: hash, record, failedRow: body,
            readNetworkInfo: async () => answer(await call("getNetworkInfo", {})),
          }) === null) matched = body;
        }
        return reply;
      },
      failedMatches: (body) => body === matched,
    },
  }, writeProgress(lease, record, binding(record, chain, "never-executed")));
  await saveWriteFailure(lease, record, "never-executed");
}
