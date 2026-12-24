import { DACS_NODE_LIVE_PROFILE } from "../../src/config.js";
import type {
  DacsNodeSqliteDatabase,
  DacsNodeSqliteEffectCheckpoint,
  DacsNodeSqliteEffectLease,
  DacsNodeSqliteEffectRecord,
  DacsNodeSqliteEffectWrite,
  DacsNodeSqliteReservation,
} from "../../src/sqlite.js";

interface StoredEffect {
  record: DacsNodeSqliteEffectRecord;
  readonly input: unknown;
  readonly checkpoints: Map<string, DacsNodeSqliteEffectCheckpoint>;
}

type HeldEffect = Readonly<{
  kind: string;
  effectId: string;
  bindingHash: string;
  lease: Readonly<DacsNodeSqliteEffectLease>;
}>;

/**
 * The effects and reserved identities of a live buyer database, kept in memory with the claim rules of the
 * SQLite store: an effect that was claimed once is only reconciled afterwards. It has no other part of it.
 */
export function createMemoryEffectDatabase(options: Readonly<{
  authority: string;
  now: () => number;
}>): DacsNodeSqliteDatabase {
  const { authority, now } = options;
  const effects = new Map<string, StoredEffect>();
  const reservations = new Map<string, DacsNodeSqliteReservation>();
  const find = (kind: string, effectId: string) => effects.get(`${kind}:${effectId}`);
  const held = (input: HeldEffect): StoredEffect | undefined => {
    const effect = find(input.kind, input.effectId);
    const lease = effect?.record.lease;
    return effect?.record.state === "active" && effect.record.bindingHash === input.bindingHash &&
      lease?.generation === input.lease.generation && lease.expiresAt > now() ? effect : undefined;
  };
  const finish = (
    input: HeldEffect,
    change: Pick<DacsNodeSqliteEffectRecord, "state"> & Partial<DacsNodeSqliteEffectRecord>,
  ): DacsNodeSqliteEffectWrite => {
    const effect = held(input);
    if (effect === undefined) return { status: "stale" };
    effect.record = { ...effect.record, lease: undefined, ...change, updatedAt: now() };
    return { status: "recorded", record: effect.record };
  };

  const database: Partial<DacsNodeSqliteDatabase> = {
    metadata: {
      mode: "live-demos", profile: DACS_NODE_LIVE_PROFILE, role: "buyer", authority,
      sdkVersion: "test", standardRevision: "test",
    },
    readTime: now,
    reserveIdentity(input) {
      const key = `${input.kind}:${input.identity}`;
      const existing = reservations.get(key);
      if (existing !== undefined) return { status: "existing", reservation: existing };
      const reservation = { ...input, createdAt: now() };
      reservations.set(key, reservation);
      return { status: "created", reservation };
    },
    loadReservation: (kind, identity) => reservations.get(`${kind}:${identity}`),
    putEffectIntent({ kind, effectId, bindingHash, input, idempotencyKey, jobId }) {
      const existing = find(kind, effectId);
      if (existing !== undefined) return { status: "existing", record: existing.record };
      const record: DacsNodeSqliteEffectRecord = {
        kind, effectId, bindingHash, inputHash: "test", idempotencyKey, state: "intent", generation: 0, attempts: 0,
        createdAt: now(), updatedAt: now(), ...(jobId === undefined ? {} : { jobId }),
      };
      effects.set(`${kind}:${effectId}`, { record, input: structuredClone(input), checkpoints: new Map() });
      return { status: "created", record };
    },
    loadEffect: (kind, effectId) => find(kind, effectId)?.record,
    loadEffectInput: (kind, effectId) => find(kind, effectId)?.input,
    claimEffect({ kind, effectId, owner, leaseDurationMs }) {
      const effect = find(kind, effectId);
      if (effect === undefined) return { status: "missing" };
      const { record } = effect;
      if (record.state === "completed") return { status: "completed", record };
      if (record.state === "operator-action" || (record.retryAt ?? 0) > now()) return { status: "not-runnable", record };
      if (record.state === "active" && record.lease!.expiresAt > now()) {
        return { status: "waiting", record, lease: record.lease! };
      }
      const mode = record.state === "intent" ? "perform" as const : "reconcile" as const;
      const lease = { owner, generation: record.generation + 1, expiresAt: now() + leaseDurationMs, mode };
      effect.record = {
        ...record, retryAt: undefined, reasonCode: undefined,
        state: "active", generation: lease.generation, attempts: record.attempts + 1, lease,
      };
      return { status: "acquired", mode, record: effect.record, lease };
    },
    isCurrentEffect: (input) => held(input) !== undefined,
    recordEffectCheckpoint(input) {
      const effect = held(input);
      if (effect === undefined) return { status: "stale" };
      const checkpoint = {
        name: input.name, generation: input.lease.generation, valueHash: "test",
        value: structuredClone(input.value), recordedAt: now(),
      };
      effect.checkpoints.set(input.name, checkpoint);
      return { status: "recorded", checkpoint };
    },
    loadEffectCheckpoint: (kind, effectId, name) => find(kind, effectId)?.checkpoints.get(name),
    recordEffectCompleted: ({ result, ...input }) => finish(input, { state: "completed", result }),
    recordEffectAmbiguous: ({ reasonCode, retryAt, ...input }) =>
      finish(input, { state: "reconciliation-required", reasonCode, ...(retryAt === undefined ? {} : { retryAt }) }),
    recordEffectReconciliation({ result, ...input }) {
      if (result.disposition === "performed") return finish(input, { state: "completed", result: result.result });
      if (result.disposition === "absent") return finish(input, { state: "intent", absenceProofHash: result.absenceProofHash });
      const { reasonCode, retryAt } = result;
      return finish(input, { state: "reconciliation-required", reasonCode, ...(retryAt === undefined ? {} : { retryAt }) });
    },
    requireEffectOperatorAction: ({ reasonCode, ...input }) => finish(input, { state: "operator-action", reasonCode }),
  };
  return database as DacsNodeSqliteDatabase;
}
