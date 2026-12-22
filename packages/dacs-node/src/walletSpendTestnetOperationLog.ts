import { performance } from "node:perf_hooks";

import { canonicalize } from "@kynesyslabs/dacs/canonical";

import { DacsWalletSpendRemoteError, type DacsWalletSpendRemoteOperationStoreV1 } from "./walletSpendRemote.js";

type Claim = Parameters<DacsWalletSpendRemoteOperationStoreV1["claim"]>[0];
type Retained = NonNullable<Awaited<ReturnType<DacsWalletSpendRemoteOperationStoreV1["load"]>>>;

/** When an operation whose outcome is unknown ended: never, so it is always kept. */
const OUTCOME_UNKNOWN = Number.POSITIVE_INFINITY;

/**
 * In-memory operation log for a long-running service. It keeps at most `limit`
 * operations. Once full, a new claim drops the oldest completed or refused
 * operation that has been kept for at least `minRetainMs`, so a client that
 * lost a reply can still read its outcome by an exact query. A refused
 * operation changed nothing; a query runs it again, which restarts its time.
 * An operation that is still running, or whose run ended without a known
 * outcome, is never dropped. A new claim is refused as `full` while nothing can
 * be dropped. A dropped operation can no longer be looked up: a query by its
 * operation id answers `wallet-spend-authority-operation-missing` (HTTP 404). A
 * client recovering a lost reply must therefore query within `minRetainMs` of
 * the operation's end. Retention is measured on a monotonic clock by default,
 * so a step in the system clock neither shortens nor stretches it.
 */
export function createRetainingDacsWalletSpendOperationLogV1(
  limit: number,
  minRetainMs = 0,
  now: () => number = () => performance.now(),
): DacsWalletSpendRemoteOperationStoreV1 {
  if (!Number.isSafeInteger(limit) || limit <= 0 ||
      !Number.isSafeInteger(minRetainMs) || minRetainMs < 0) {
    throw new Error("wallet-spend-authority-operation-retention-invalid");
  }
  const values = new Map<string, Retained>();
  const endedAt = new Map<string, number>();
  const key = (roleId: string, operationId: string) => `${roleId}\0${operationId}`;
  const conflict = () => new DacsWalletSpendRemoteError("wallet-spend-authority-operation-conflict");
  const dropOldestEnded = (): boolean => {
    const cutoff = now() - minRetainMs;
    for (const identity of values.keys()) {
      if ((endedAt.get(identity) ?? OUTCOME_UNKNOWN) > cutoff) continue;
      endedAt.delete(identity);
      return values.delete(identity);
    }
    return false;
  };
  const store: DacsWalletSpendRemoteOperationStoreV1 = {
    async load(input) {
      const identity = key(input.roleId, input.operationId);
      const retained = values.get(identity);
      const ended = endedAt.get(identity);
      if (retained?.response === undefined && ended !== undefined && ended !== OUTCOME_UNKNOWN) {
        endedAt.set(identity, now());
      }
      return retained;
    },
    async claim(input: Claim) {
      const prior = values.get(key(input.roleId, input.operationId));
      if (prior !== undefined) {
        if (prior.requestHash !== input.requestHash ||
            canonicalize(prior.request) !== canonicalize(input.request)) throw conflict();
        return "existing";
      }
      if (values.size >= limit && !dropOldestEnded()) return "full";
      values.set(key(input.roleId, input.operationId), {
        requestHash: input.requestHash,
        request: structuredClone(input.request),
      });
      return "new";
    },
    async complete(input) {
      const identity = key(input.roleId, input.operationId);
      const prior = values.get(identity);
      if (prior === undefined || prior.requestHash !== input.requestHash) throw conflict();
      if (prior.response !== undefined &&
          canonicalize(prior.response) !== canonicalize(input.response)) throw conflict();
      if (prior.response === undefined) endedAt.set(identity, now());
      values.set(identity, { ...prior, response: input.response });
    },
    async failed(input) {
      const identity = key(input.roleId, input.operationId);
      const prior = values.get(identity);
      if (prior === undefined || prior.requestHash !== input.requestHash ||
          prior.response !== undefined || endedAt.get(identity) === OUTCOME_UNKNOWN) return;
      endedAt.set(identity, input.refused ? now() : OUTCOME_UNKNOWN);
    },
  };
  return Object.freeze(store);
}
