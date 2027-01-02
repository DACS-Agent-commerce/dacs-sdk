/** Durable authority for Demos wallet nonce and write recovery. */

export const DEMOS_WRITE_JOURNAL_VERSION = 1;

export type DemosWriteKind = "mutable" | "immutable" | "native-transfer";
export type DemosWriteOperation = "create" | "update";
export type DemosWriteJournalOperation = DemosWriteOperation | "transfer";

/**
 * How far a write got. `prepared`, `signed` and `broadcast-intent` each mean that
 * the node may have the signed transaction. A `canonical-failed` storage write
 * needs a saved proof. Native transfers wait for execution. A record without
 * a `txRef` holds the wallet for an operator.
 */
export type DemosWriteStage =
  | "prepared"
  | "signed"
  | "broadcast-intent"
  | "canonical-confirmed"
  | "canonical-failed"
  | "native-visible"
  | "index-visible";

export interface DemosWriteJournalKey {
  /** Hash of the chain's genesis block, obtained from the connected node. */
  chainIdentity: string;
  /** Lower-case Demos wallet address. */
  wallet: string;
}

export interface DemosNativeReadObservation {
  owner: string;
  programName: string;
  valueHash: string;
  metadataHash?: string;
  observedAt: number;
}

export interface DemosIndexObservation {
  address: string;
  observedAt: number;
}

export interface DemosNativeTransferJournalBinding {
  payer: string;
  payee: string;
  amountOs: string;
  denomination: "os" | "dem";
  network: string;
  maxTotalDebitOs?: string;
  settlementKey?: string;
}

/**
 * Per-write and aggregate fee reservation of an anchor write. `reservedFeeOs` is
 * the per-write maximum until the node confirms the fee.
 */
export interface DemosWriteFeeBudgetReservation {
  budgetId: string;
  maximumPerWriteFeeOs: string;
  maximumTotalFeeOs: string;
  reservedFeeOs: string;
}

export interface DemosWriteJournalRecord {
  writeId: string;
  generation: number;
  kind: DemosWriteKind;
  operation: DemosWriteJournalOperation;
  stage: DemosWriteStage;
  logicalName: string;
  programName: string;
  owner: string;
  nativeAddress: string;
  valueHash: string;
  metadataHash?: string;
  nonce: number;
  txRef?: string;
  /** Canonical portable encoding of the signed Demos transaction envelope. */
  signedTransaction?: string;
  signedTransactionHash?: string;
  /** Highest reference block named by confirmation. Null means named but unreadable. */
  confirmedReference?: number | null;
  /** Saved under the wallet lease before checking the complete execution window. */
  closingBlock?: { number: number; hash: string };
  /** Durable closing ID, including the reviewed commit where required. */
  closingBuild?: string;
  /** Stable endpoint, chain and profile digest. No connection handle or URL. */
  closingRoute?: string;
  /** Last checked block before the closing block, with any listing in the checked range. */
  proofProgress?: {
    number: number;
    hash: string;
    listed: number | null;
    listedHash?: string;
    /** A renewed close carries the old constraints but gives no credit for the prefix. */
    rescan?: true;
    head: number;
    build: string;
    binding: string;
  };
  failureProof?: { kind: "not-sent" | "never-executed"; binding: string };
  blockNumber?: number;
  blockHash?: string;
  blockTimestamp?: number;
  finalityProof?: string;
  finalityProofHash?: string;
  nativeRead?: DemosNativeReadObservation;
  indexRead?: DemosIndexObservation;
  /** Present only for a wallet-serialized native DEM transfer. */
  transfer?: DemosNativeTransferJournalBinding;
  /** Present when this broadcast consumes an explicit retained fee budget. */
  feeBudget?: DemosWriteFeeBudgetReservation;
  updatedAt: number;
}

export interface DemosWriteJournalSnapshot extends DemosWriteJournalKey {
  version: typeof DEMOS_WRITE_JOURNAL_VERSION;
  generation: number;
  records: readonly DemosWriteJournalRecord[];
}

/**
 * Exclusive, generation-fenced wallet lease. Implementations must serialize
 * leases across processes that share the same journal backend.
 */
export interface DemosWriteJournalLease {
  readonly key: Readonly<DemosWriteJournalKey>;
  readonly generation: number;
  readonly snapshot: Readonly<DemosWriteJournalSnapshot>;
  /** Replace or append one record while retaining the wallet fence. */
  put(record: DemosWriteJournalRecord, beforePublish?: () => Promise<void>): Promise<void>;
  /**
   * Fail if another generation has superseded this worker. An error with the
   * code `demos-write-lease-lost` says that this lease can never be current again;
   * any other error is a failed check, and a held write is checked again.
   */
  assertCurrent(): Promise<void>;
  /** Idempotently release the exclusive wallet lease. */
  release(): Promise<void>;
}

export interface DemosWriteJournal {
  acquire(key: DemosWriteJournalKey): Promise<DemosWriteJournalLease>;
}

/** @internal The `code` of an `assertCurrent` error for a lease that can never be current again. */
export const DEMOS_WRITE_LEASE_LOST = "demos-write-lease-lost";

/** @internal */
export const isDemosWriteLeaseLost = (error: unknown): boolean =>
  error instanceof Error && (error as { code?: unknown }).code === DEMOS_WRITE_LEASE_LOST;

function journalKey(key: DemosWriteJournalKey): string {
  return `${key.chainIdentity}\0${key.wallet}`;
}

function cloneRecord(record: DemosWriteJournalRecord): DemosWriteJournalRecord {
  return structuredClone(record);
}

/** In-memory implementation for deterministic tests and ephemeral tooling. */
export function createInMemoryDemosWriteJournal(): DemosWriteJournal {
  const states = new Map<string, DemosWriteJournalSnapshot>();
  const tails = new Map<string, Promise<void>>();

  return {
    async acquire(input) {
      const key = Object.freeze({
        chainIdentity: input.chainIdentity,
        wallet: input.wallet,
      });
      const encoded = journalKey(key);
      const previous = tails.get(encoded) ?? Promise.resolve();
      let unlock!: () => void;
      const held = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      const tail = previous.catch(() => undefined).then(() => held);
      tails.set(encoded, tail);
      await previous.catch(() => undefined);

      const prior = states.get(encoded);
      const generation = (prior?.generation ?? 0) + 1;
      let current: DemosWriteJournalSnapshot = {
        version: DEMOS_WRITE_JOURNAL_VERSION,
        ...key,
        generation,
        records: (prior?.records ?? []).map(cloneRecord),
      };
      states.set(encoded, current);
      let released = false;
      let putTail = Promise.resolve();

      const assertCurrent = async (): Promise<void> => {
        if (released || states.get(encoded)?.generation !== generation) {
          const error = new Error(`Demos write journal fence ${generation} is no longer current`);
          throw Object.assign(error, { code: DEMOS_WRITE_LEASE_LOST });
        }
      };

      return {
        key,
        generation,
        get snapshot() {
          return structuredClone(current);
        },
        async put(record, beforePublish) {
          const operation = putTail.then(async () => {
            await assertCurrent();
            if (record.generation !== generation) {
              throw new Error(
                `Demos write record generation ${record.generation} does not match lease ${generation}`,
              );
            }
            const records = current.records
              .filter((candidate) => candidate.writeId !== record.writeId)
              .map(cloneRecord);
            records.push(cloneRecord(record));
            if (beforePublish) {
              await beforePublish();
              await assertCurrent();
            }
            current = { ...current, records };
            states.set(encoded, current);
          });
          putTail = operation.catch(() => undefined);
          await operation;
        },
        assertCurrent,
        async release() {
          if (released) return;
          await putTail;
          released = true;
          unlock();
          if (tails.get(encoded) === tail) {
            void tail.finally(() => {
              if (tails.get(encoded) === tail) tails.delete(encoded);
            });
          }
        },
      };
    },
  };
}
