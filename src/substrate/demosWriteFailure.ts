import { canonicalize, sha256Hex } from "../canonical/index.js";
import { DacsError } from "../errors.js";
import { isNonNegativeBlockNumber } from "../internal/demosTransactionStatus.js";
import { isRecord } from "../internal/isRecord.js";
import { failedStorageWriteMismatchReason } from "./demosWriteComparison.js";
import { demosSignedTransactionProofHash } from "./demosWriteEvidence.js";
import type { DemosWriteJournalLease, DemosWriteJournalRecord as WriteRecord } from "./demosWriteJournal.js";
import { canReclose, closingVersion, savedWindowBuild } from "./knownNodes.js";
import { observedBuild, onStorageWriteChain } from "./storageWriteFateBlocks.js";
import { activeRig } from "../internal/rig-context.js";
import { progressRoute, qualifiedWindowBuild, type ProofConnection } from "./operatorRoute.js";
import { writeProgress } from "./demosWriteProgress.js";
import { EXECUTION_WINDOW_BLOCKS, checkStorageWriteFate, rpcEnvelope } from "./storageWriteFate.js";

type ProofKind = NonNullable<WriteRecord["failureProof"]>["kind"];

function binding(record: WriteRecord, chain: string, kind: ProofKind): string {
  return sha256Hex(canonicalize({
    kind, chain, writeId: record.writeId, owner: record.owner, nonce: record.nonce,
    txRef: record.txRef, signed: record.signedTransaction, digest: record.signedTransactionHash,
    ...(kind === "never-executed" ? { build: record.closingBuild ?? null, ...(record.closingRoute === undefined ? {} : { route: record.closingRoute }) } : {}),
    reference: record.confirmedReference ?? null, closing: record.closingBlock ?? null,
  }));
}

/** A terminal stage counts only with a saved decision for these bytes on this chain. */
export function hasWriteFailureProof(record: WriteRecord, chain: string): boolean {
  const proof = record.failureProof;
  if (record.kind === "native-transfer" || record.stage !== "canonical-failed" ||
      !record.txRef || !record.signedTransaction || !record.signedTransactionHash ||
      !proof || (proof.kind !== "not-sent" && proof.kind !== "never-executed")) return false;
  const signed = activeRig()?.deployment.payload;
  if (proof.kind === "never-executed" && (!record.closingBlock || !savedWindowBuild(record.closingBuild) || record.confirmedReference === null ||
      (signed ? record.closingRoute !== progressRoute(signed.endpoint, chain) :
        record.closingRoute !== undefined && !/^[0-9a-f]{64}$/.test(record.closingRoute)))) return false;
  return proof.binding === binding(record, chain, proof.kind);
}

export async function saveWriteFailure(
  lease: DemosWriteJournalLease,
  record: WriteRecord,
  kind: ProofKind,
  beforePublish?: () => Promise<void>,
): Promise<void> {
  await lease.assertCurrent();
  const chain = lease.key.chainIdentity;
  const failureProof = { kind, binding: binding(record, chain, kind) };
  const final: WriteRecord = { ...record, stage: "canonical-failed", failureProof, updatedAt: Date.now() };
  delete final.proofProgress;
  if (beforePublish) await beforePublish();
  await lease.put(final, beforePublish);
  const saved = lease.snapshot.records.find((row) => row.writeId === record.writeId);
  if (!saved || saved.failureProof?.binding !== failureProof.binding || !hasWriteFailureProof(saved, chain)) {
    throw new DacsError("The journal has no saved proof for this write");
  }
}

function answer(reply: unknown): unknown {
  if (!rpcEnvelope(reply, 200, (extra: unknown) => extra === null || extra === "")) {
    throw new DacsError("The node did not return a readable proof reply");
  }
  return reply.response ?? null;
}

/** Reconciliation holds the wallet lease. No confirmation or broadcast is started here. */
export async function proveWriteFailure(
  lease: DemosWriteJournalLease,
  record: WriteRecord,
  request: (init: RequestInit) => Promise<unknown>,
  genesis: () => Promise<string>,
  local: ProofConnection,
  assertConnection: () => void,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  if (record.kind === "native-transfer") throw new DacsError("Storage recovery requires a storage write");
  if (!record.signedTransaction) throw new DacsError("The kept write needs its signed envelope");
  const hash = record.txRef;
  const signed: unknown = JSON.parse(record.signedTransaction);
  if (!hash || !/^[0-9a-f]{64}$/.test(hash) || !isRecord(signed) || signed.hash !== hash ||
      !isRecord(signed.content) || signed.content.type !== "storageProgram" || signed.content.nonce !== record.nonce ||
      typeof signed.content.from !== "string" ||
      signed.content.from.toLowerCase().replace(/^0x/, "") !== record.owner.toLowerCase().replace(/^0x/, "") ||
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
  const pins = { network: "demos-testnet", chainIdentity: chain };
  let observation: string | undefined;
  const observe = (info: unknown) => {
    const version = closingVersion(info);
    if (!isRecord(info) || !onStorageWriteChain(info, pins)) throw new DacsError("The proof names another chain");
    const build = observedBuild(info);
    observation ??= build;
    if (observation !== build) throw new DacsError("The node build changed during recovery");
    return version;
  };
  if (record.closingBlock && !savedWindowBuild(record.closingBuild)) {
    throw new DacsError("The saved closing block needs a known node build with an execution window");
  }
  const profile = activeRig();
  let live: string | undefined;
  const connection = async (info?: unknown) => {
    const network = info ?? (profile && answer(await call("getNetworkInfo", {})));
    if (local.chainIdentity !== chain || await genesis() !== chain) throw new DacsError("The chain of the write cannot be verified");
    assertConnection();
    signal.throwIfAborted();
    if (network !== undefined && observe(network) !== closingBuild) throw new DacsError("The node build changed during recovery");
    const next = qualifiedWindowBuild(network, local);
    if ((live ??= next) !== next) throw new DacsError("The proof route or build changed");
    return local.connectionId;
  };
  assertConnection();
  const initial = answer(await call("getNetworkInfo", {}));
  const closingBuild = observe(initial);
  await connection(initial);
  const closingRoute = progressRoute(local.endpoint, chain);
  const scope = binding(record, chain, "never-executed");
  const checked = { ...record, closingRoute };
  const checkedScope = binding(checked, chain, "never-executed");
  const guard = async () => {
    await lease.assertCurrent();
    await connection();
    const row = lease.snapshot.records.find(r => r.writeId === record.writeId);
    if (!row || ![scope, checkedScope].includes(binding(row, chain, "never-executed")) || row.stage !== record.stage) {
      throw new DacsError("The kept write changed during recovery");
    }
  };
  // Check the bytes against the original row, even when its route or build is obsolete.
  const legacy = !profile && record.closingRoute === undefined && record.closingBuild === "1.0.0-rc.33";
  const progress = writeProgress(lease, checked, checkedScope, guard, scope,
    record.closingRoute === closingRoute, legacy);
  if (record.closingBlock && record.closingBuild !== closingBuild && !canReclose(record.closingBuild, closingBuild)) {
    throw new DacsError("The node build differs from the saved closing block");
  }
  if (!record.closingBlock || canReclose(record.closingBuild, closingBuild)) {
    const number = answer(await call("getLastBlockNumber", {}));
    const last = Math.max(signedReference, record.confirmedReference ?? 0) + EXECUTION_WINDOW_BLOCKS;
    if (!isNonNegativeBlockNumber(number) || number < last) {
      throw new DacsError(`The write needs a confirmed closing block at or above ${last}`);
    }
    if (record.closingBlock) {
      // A replacement closing block cannot erase a contradictory observation.
      progress.validate(signedReference, record.closingBlock.number);
      if (number < Math.max(record.closingBlock.number, record.proofProgress?.head ?? 0)) {
        throw new DacsError("The chain is behind the saved write observations");
      }
    }
    const block = answer(await call("getBlockByNumber", { blockNumber: number }));
    if (!isRecord(block) || block.number !== number || block.status !== "confirmed" ||
        typeof block.hash !== "string" || !/^[0-9a-f]{64}$/.test(block.hash)) {
      throw new DacsError("The closing block cannot be verified");
    }
    await connection(answer(await call("getNetworkInfo", {})));
    await guard();
    const next: WriteRecord = {
      ...record, closingBuild, closingRoute, closingBlock: { number, hash: block.hash }, updatedAt: Date.now(),
      stage: record.stage === "canonical-failed" ? "broadcast-intent" : record.stage,
    };
    delete next.failureProof;
    if (record.closingBlock && record.proofProgress) {
      const carried = progress.forRenewal(signedReference, record.closingBlock.number, number,
        binding(next, chain, "never-executed"));
      if (!carried) throw new DacsError("The saved range is missing during renewal");
      next.proofProgress = carried;
    }
    await lease.put(next, guard);
    throw new DacsError(`Waiting for the blocks after closing block ${number}`);
  }

  let matched: Record<string, unknown> | undefined;
  await checkStorageWriteFate({
    fresh: true, hash, nonce: record.nonce, signedReference, referenceBlock: record.confirmedReference,
    closingBlock: record.closingBlock, address: record.owner,
    pins, signal,
    reads: {
      connection, endpoint: local.endpoint,
      async call(message, data) {
        const reply = await call(message, data);
        if (message === "getNetworkInfo") await connection(answer(reply));
        if (message === "getTxByHash" && isRecord(reply) && reply.result === 200) {
          const body = answer(reply);
          if (isRecord(body) && body.status === "failed" && await failedStorageWriteMismatchReason({
            txRef: hash, record, failedRow: body,
            readNetworkInfo: async () => {
              const info = answer(await call("getNetworkInfo", {}));
              await connection(info);
              return info;
            },
          }) === null) matched = body;
        }
        return reply;
      },
      failedMatches: (body) => body === matched,
    },
  }, progress);
  await saveWriteFailure(lease, checked, "never-executed", guard);
}
