import { randomBytes, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import type { WalletSpendPolicyV1 } from "@kynesyslabs/dacs";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";

import {
  ensurePrivateDirectory,
  listRecordNames,
  readRecord,
  removeRecord,
  replaceRecord,
} from "./walletSpendFileRecords.js";
import { openDacsWalletSpendFileWitnessV1 } from "./walletSpendFileWitness.js";
import {
  createDurableDacsWalletSpendContinuityStateStoreV1,
  dacsWalletSpendLineageKeyV1,
  dacsWalletSpendPolicyHashV1,
  type DacsPostgresWalletSpendStateStoreV1,
  type DacsWalletSpendContinuityAttestationRequestV1,
  type DacsWalletSpendContinuityOperationV1,
  type DacsWalletSpendContinuitySnapshotPortV1,
} from "./walletSpendPostgres.js";

const MAXIMUM_STATE_BYTES = 16 * 1024 * 1024;
const WITNESS_DIRECTORY = "witness";
const STATES_DIRECTORY = "states";

/** The wallet-spend state stores of one authority, kept in one data directory. */
export interface DacsWalletSpendFileAuthorityStoresV1 {
  /** The witness's Ed25519 key, unpadded base64url; clients pin it. */
  readonly verificationKey: string;
  readonly lineageKey: string;
  readonly policyHash: string;
  /**
   * Branded view for one request. With no argument it is an internal view; read
   * the head state through `stateStore().read(lineageKey)`.
   *
   * @throws Error `wallet-spend-file-store-closed` after `close()`.
   */
  stateStore(operation?: Readonly<DacsWalletSpendContinuityOperationV1>): DacsPostgresWalletSpendStateStoreV1;
  /** Later stateStore calls refuse with "wallet-spend-file-store-closed". */
  close(): Promise<void>;
}

async function isPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** A fresh identity for a head read that belongs to no request. */
function headReadBinding(purpose: string): DacsWalletSpendContinuityAttestationRequestV1 {
  const operationId = randomUUID();
  const clientNonce = randomBytes(32).toString("hex");
  return {
    operationId,
    clientNonce,
    requestHash: sha256Hex(canonicalize({ purpose, operationId, clientNonce })),
  };
}

/** Keeps each state as `<stateHash>.json` in the directory. */
function stateFilePort(directory: string): DacsWalletSpendContinuitySnapshotPortV1 {
  const pathOf = (stateHash: string) => join(directory, `${stateHash}.json`);
  return {
    async load(stateHash) {
      try {
        return await readRecord(pathOf(stateHash), MAXIMUM_STATE_BYTES);
      } catch (cause) {
        if (cause instanceof Error && cause.message === "wallet-spend-file-record-damaged") {
          throw new Error("wallet-spend-continuity-state-damaged", { cause });
        }
        throw cause;
      }
    },
    persist: (stateHash, state) => replaceRecord(pathOf(stateHash), state),
  };
}

/**
 * Whether the directory holds only the file a first use wrote for `state` before it was
 * stopped ahead of its first witness record: one file, named for `stateHash`, with the
 * same content.
 */
async function isFirstUseLeftover(directory: string, stateHash: string, state: unknown): Promise<boolean> {
  const names = await listRecordNames(directory);
  if (names.length !== 1 || names[0] !== `${stateHash}.json`) return false;
  const stored = await readRecord(join(directory, names[0]), MAXIMUM_STATE_BYTES).catch(() => undefined);
  return stored !== undefined && canonicalize(stored) === canonicalize(state);
}

/** The revision a state file records, or undefined when the file cannot be read as a state. */
async function stateFileRevision(path: string): Promise<number | undefined> {
  const state = await readRecord(path, MAXIMUM_STATE_BYTES).catch(() => undefined);
  const generation = typeof state === "object" && state !== null && "generation" in state
    ? state.generation
    : undefined;
  return typeof generation === "number" && Number.isSafeInteger(generation) ? generation : undefined;
}

/**
 * Removes the state files whose revision is below the head's. Another handle on the
 * directory may have written a state at or above the head that the witness does not
 * name yet, so those files stay, as do files that cannot be read. A removal that fails
 * is left for the next open.
 */
async function removeSupersededStates(
  directory: string,
  head: Readonly<{ revision: number; stateHash: string }>,
): Promise<void> {
  for (const name of await listRecordNames(directory)) {
    if (name === `${head.stateHash}.json`) continue;
    const path = join(directory, name);
    const revision = await stateFileRevision(path);
    if (revision !== undefined && revision < head.revision) await removeRecord(path).catch(() => undefined);
  }
}

/**
 * Opens the authority's data directory: `witness/` holds the continuity witness,
 * `states/` holds each state named by its hash. A directory with no witness head
 * and no states is provisioned with the empty state. A directory with no witness head
 * whose only state file is that empty state, as a first use stopped before its first
 * witness record leaves it, is provisioned again. At open, the state files of
 * revisions below the head's are removed.
 *
 * @returns The stores; the seed is copied, so the caller may zero its buffer.
 * @throws Error `wallet-spend-file-directory-unsafe`, `wallet-spend-file-witness-record-damaged`
 *   or `wallet-spend-file-witness-record-foreign` when the directory cannot be trusted;
 *   `wallet-spend-file-store-witness-missing` when states other than this policy's empty state
 *   exist but the witness has no head;
 *   a `wallet-spend-continuity-*` code when the head state is missing, damaged or for another policy.
 */
export async function openDacsWalletSpendFileAuthorityStoresV1(input: Readonly<{
  directory: string;
  policy: Readonly<WalletSpendPolicyV1>;
  authorityId: string;
  epoch: string;
  seed: Uint8Array;
}>): Promise<Readonly<DacsWalletSpendFileAuthorityStoresV1>> {
  const { directory, policy, authorityId, epoch } = input;
  const lineageKey = dacsWalletSpendLineageKeyV1(policy.wallet, policy.chainId);
  const policyHash = dacsWalletSpendPolicyHashV1(policy);
  const statesDirectory = join(directory, STATES_DIRECTORY);
  const witnessDirectory = join(directory, WITNESS_DIRECTORY);
  await ensurePrivateDirectory(directory);
  await ensurePrivateDirectory(statesDirectory);

  const witnessMissing = () => new Error("wallet-spend-file-store-witness-missing");
  const statesInUse = (await listRecordNames(statesDirectory)).length > 0;
  if (statesInUse && !await isPresent(witnessDirectory)) throw witnessMissing();
  const { witness, verificationKey } = await openDacsWalletSpendFileWitnessV1({
    directory: witnessDirectory, authorityId, epoch, lineageKey, seed: Uint8Array.from(input.seed),
  });
  // States with no witness head: only a first use stopped between its empty state file
  // and its first witness record may be provisioned again; the first write must match it.
  let checkLeftover = statesInUse && await witness.readCurrent({
    authorityId, epoch, lineageKey, ...headReadBinding("file-store-first-use"),
  }) === null;
  let leftoverRefused = false;
  const files = stateFilePort(statesDirectory);
  const snapshots: DacsWalletSpendContinuitySnapshotPortV1 = {
    load: (stateHash) => files.load(stateHash),
    async persist(stateHash, state) {
      if (checkLeftover) {
        if (!await isFirstUseLeftover(statesDirectory, stateHash, state)) {
          leftoverRefused = true;
          throw witnessMissing();
        }
        checkLeftover = false;
      }
      return files.persist(stateHash, state);
    },
  };

  const views = await createDurableDacsWalletSpendContinuityStateStoreV1({
    policy,
    continuity: { authorityId, epoch, verificationKey, witness },
    snapshots,
  }).catch((error: unknown) => {
    throw leftoverRefused ? witnessMissing() : error;
  });
  const head = await views.bind().attestCurrent(headReadBinding("file-store-clean-up"));
  await removeSupersededStates(statesDirectory, head);

  let closed = false;
  return Object.freeze({
    verificationKey,
    lineageKey,
    policyHash,
    stateStore(operation?: Readonly<DacsWalletSpendContinuityOperationV1>) {
      if (closed) throw new Error("wallet-spend-file-store-closed");
      return views.bind(operation);
    },
    async close() {
      closed = true;
    },
  });
}
