import { randomBytes, randomUUID } from "node:crypto";

import {
  DacsError,
  canonicalWalletSpendWalletV1,
  captureWalletSpendPolicyV1,
  resumeWalletSpendAuthorityOperationV1,
  validateWalletSpendAuthorityOperationV1,
  type WalletSpendAuthorityReplayV1,
  type WalletSpendAuthorityV1,
  type WalletSpendPolicyV1,
  type WalletSpendRecoveryObservationV1,
  type WalletSpendReservationClaimV1,
  type WalletSpendReservationV1,
  type WalletSpendSettlementObservationV1,
  type WalletSpendStatusV1,
} from "@kynesyslabs/dacs";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";

import { isUnpaidClaim } from "./payDemListingRefusal.js";
import { loadDacsSecretV1 } from "./secrets.js";
import {
  dacsWalletSpendRemoteOperationRetentionV1,
  type DacsWalletSpendRemoteOperationRetentionV1,
} from "./walletSpendOperationRetention.js";
import {
  dacsWalletSpendLineageKeyV1,
  dacsWalletSpendPolicyHashV1,
  isDacsWalletSpendContinuityAuthorityV2,
  verifyDacsWalletSpendContinuityReceiptV1,
  type DacsWalletSpendContinuityAuthorityV2,
  type DacsWalletSpendContinuityAttestationRequestV1,
  type DacsWalletSpendContinuityReceiptV1,
} from "./walletSpendPostgres.js";

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const HASH_RE = /^[0-9a-f]{64}$/;
const AMOUNT_RE = /^(?:0|[1-9][0-9]*)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DENIAL_REASONS = new Set([
  "balance-unavailable", "insufficient-reserve", "per-order-limit",
  "network-fee-limit", "rolling-limit", "cumulative-limit",
  "counterparty-limit", "concurrency-limit", "retention-limit",
  "operator-approval-required", "operator-approval-invalid",
  "authorization-window-unsupported",
]);

type RemoteOperation = "reserve" | WalletSpendAuthorityReplayV1["operation"] |
  "reconcile" | "inspect";

interface RemoteRequestV1 {
  protocolVersion: "1";
  operationId: string;
  policyHash: string;
  wallet: string;
  chainId: string;
  operation: RemoteOperation;
  payload: unknown;
}

interface RemoteResponseV1 {
  protocolVersion: "1";
  operationId: string;
  requestHash: string;
  revision: number;
  status: "ok";
  result: unknown;
}

interface RemoteRequestV2 {
  protocolVersion: "2";
  operationId: string;
  requestHashVersion: "1";
  clientNonce: string;
  authorityId: string;
  epoch: string;
  lineageKey: string;
  policyHash: string;
  wallet: string;
  chainId: string;
  operation: RemoteOperation;
  payload: unknown;
}

interface RemoteResponseV2 {
  protocolVersion: "2";
  operationId: string;
  requestHash: string;
  revision: number;
  status: "ok";
  result: unknown;
  continuity: Readonly<DacsWalletSpendContinuityReceiptV1>;
}

type RemoteRequest = RemoteRequestV1 | RemoteRequestV2;
type RemoteResponse = RemoteResponseV1 | RemoteResponseV2;

export interface DacsWalletSpendRemoteOperationStoreV1 {
  load(input: Readonly<{
    roleId: string;
    operationId: string;
  }>): Promise<Readonly<{
    requestHash: string;
    request: Readonly<RemoteRequest>;
    response?: Readonly<RemoteResponse>;
  }> | undefined>;
  claim(input: Readonly<{
    roleId: string;
    operationId: string;
    requestHash: string;
    request: Readonly<RemoteRequest>;
  }>): Promise<"new" | "existing" | "full">;
  complete(input: Readonly<{
    roleId: string;
    operationId: string;
    requestHash: string;
    response: Readonly<RemoteResponse>;
  }>): Promise<void>;
  /**
   * Reports a run that ended without a response. `refused` means the wallet
   * authority refused the operation and changed nothing; otherwise the outcome
   * is unknown. A store without this method keeps both as unresolved.
   */
  failed?(input: Readonly<{
    roleId: string;
    operationId: string;
    requestHash: string;
    refused: boolean;
  }>): Promise<void>;
}

export {
  DACS_WALLET_SPEND_DEFAULT_MAXIMUM_OPERATIONS,
  DACS_WALLET_SPEND_DEFAULT_MAXIMUM_OPERATIONS_PER_ROLE,
  type DacsWalletSpendRemoteOperationRetentionV1,
} from "./walletSpendOperationRetention.js";

export class DacsWalletSpendRemoteError extends Error {
  override readonly name = "DacsWalletSpendRemoteError";

  constructor(
    readonly reasonCode: string,
    readonly operationId?: string,
    readonly requestHash?: string,
  ) {
    super(reasonCode);
  }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exact(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field));
}

function nonnegativeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function loopback(hostname: string): boolean {
  const value = hostname.toLowerCase().replace(/\.$/, "");
  return value === "localhost" || value.endsWith(".localhost") || value === "[::1]" ||
    value === "::1" || /^127(?:\.\d{1,3}){3}$/.test(value);
}

function endpointUrl(value: string, allowInsecureLoopback: boolean): URL {
  const endpoint = new URL(value);
  if (endpoint.username !== "" || endpoint.password !== "" || endpoint.search !== "" ||
      endpoint.hash !== "" || endpoint.pathname !== "/") {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-endpoint-invalid");
  }
  if (endpoint.protocol !== "https:" &&
      !(allowInsecureLoopback && endpoint.protocol === "http:" && loopback(endpoint.hostname))) {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-tls-required");
  }
  return endpoint;
}

function responseShape(value: unknown): value is RemoteResponseV1 {
  return plainObject(value) && exact(value, [
    "protocolVersion", "operationId", "requestHash", "revision", "status", "result",
  ]) && value.protocolVersion === "1" && typeof value.operationId === "string" &&
    UUID_RE.test(value.operationId) && typeof value.requestHash === "string" &&
    HASH_RE.test(value.requestHash) && Number.isSafeInteger(value.revision) &&
    (value.revision as number) >= 0 && value.status === "ok";
}

function responseShapeV2(value: unknown): value is RemoteResponseV2 {
  return plainObject(value) && exact(value, [
    "protocolVersion", "operationId", "requestHash", "revision", "status", "result",
    "continuity",
  ]) && value.protocolVersion === "2" && typeof value.operationId === "string" &&
    UUID_RE.test(value.operationId) && typeof value.requestHash === "string" &&
    HASH_RE.test(value.requestHash) && Number.isSafeInteger(value.revision) &&
    (value.revision as number) >= 0 && value.status === "ok";
}

function cancelBody(body: ReadableStream<Uint8Array> | null, reason?: unknown): void {
  if (body !== null && !body.locked) void body.cancel(reason).catch(() => {});
}

async function boundedBody(
  source: Readonly<{ headers: Headers; body: ReadableStream<Uint8Array> | null }>,
  errors: Readonly<{ tooLarge: string; sizeInvalid: string }>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const declaredHeader = source.headers.get("content-length");
  if (declaredHeader !== null && (!/^(?:0|[1-9][0-9]*)$/.test(declaredHeader) ||
      Number(declaredHeader) > MAX_BODY_BYTES)) {
    cancelBody(source.body);
    throw new DacsWalletSpendRemoteError(errors.tooLarge);
  }
  const declared = declaredHeader === null ? undefined : Number(declaredHeader);
  if (source.body === null || declared === 0) {
    cancelBody(source.body);
    throw new DacsWalletSpendRemoteError(errors.sizeInvalid);
  }
  const reader = source.body.getReader();
  const bytes = new Uint8Array(declared ?? MAX_BODY_BYTES);
  let length = 0;
  let cancelled = false;
  const cancel = (reason?: unknown) => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel(reason).catch(() => {});
  };
  const abort = () => cancel(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      if (!(item.value instanceof Uint8Array) ||
          item.value.byteLength > bytes.byteLength - length) {
        cancel();
        throw new DacsWalletSpendRemoteError(errors.sizeInvalid);
      }
      bytes.set(item.value, length);
      length += item.value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  if (signal?.aborted) throw signal.reason;
  if (length === 0 || (declared !== undefined && length !== declared)) {
    throw new DacsWalletSpendRemoteError(errors.sizeInvalid);
  }
  return bytes.subarray(0, length);
}

async function boundedJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  const bytes = await boundedBody(response, {
    tooLarge: "wallet-spend-authority-response-too-large",
    sizeInvalid: "wallet-spend-authority-response-size-invalid",
  }, signal);
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-response-invalid");
  }
}

function serializeClaim(claim: WalletSpendReservationClaimV1): unknown {
  if (claim.status !== "reserved") return claim;
  return {
    status: "reserved",
    permit: {
      reservationId: claim.permit.reservationId,
      bindingHash: claim.permit.bindingHash,
      settlementBindingHash: claim.permit.settlementBindingHash,
      owner: claim.permit.owner,
      generation: claim.permit.generation,
      reservation: claim.permit.reservation,
      ...(claim.permit.authorizationValidBefore === undefined ? {} : {
        authorizationValidBefore: claim.permit.authorizationValidBefore,
      }),
      ...(claim.permit.plannedTransferNonce === undefined ? {} : {
        plannedTransferNonce: claim.permit.plannedTransferNonce,
      }),
    },
  };
}

interface RemotePermitDataV1 {
  authorizationValidBefore?: number;
  plannedTransferNonce?: number;
  reservationId: string;
  bindingHash: string;
  settlementBindingHash: string;
  owner: string;
  generation: number;
  reservation: Readonly<WalletSpendReservationV1>;
}

/** Only a claim that ends a DEM payment that had taken a hold can report that none is stored. */
function isReconcileAnswer(
  value: unknown, reservation: unknown, observation: unknown,
): value is Awaited<ReturnType<WalletSpendAuthorityV1["reconcile"]>> {
  if (value !== "not-held") return value === "settled" || value === "released" || value === "existing";
  return plainObject(reservation) && reservation.phase === "pay-dem" && typeof reservation.reservationId === "string" &&
    plainObject(observation) && observation.disposition === "not-invoked" && typeof observation.evidenceHash === "string" &&
    observation.requiresHold === true && isUnpaidClaim(reservation.reservationId, observation.evidenceHash);
}

function permitData(value: unknown): RemotePermitDataV1 {
  const optional = plainObject(value)
    ? ["authorizationValidBefore", "plannedTransferNonce"].filter((key) => Object.hasOwn(value, key))
    : [];
  if (!plainObject(value) || !exact(value, [
    "reservationId", "bindingHash", "settlementBindingHash", "owner", "generation", "reservation", ...optional,
  ]) || (Object.hasOwn(value, "authorizationValidBefore") &&
      (!Number.isSafeInteger(value.authorizationValidBefore) ||
        (value.authorizationValidBefore as number) <= 0)) ||
      (Object.hasOwn(value, "plannedTransferNonce") &&
        (!Number.isSafeInteger(value.plannedTransferNonce) || (value.plannedTransferNonce as number) < 0)) ||
      typeof value.reservationId !== "string" ||
      typeof value.bindingHash !== "string" || !HASH_RE.test(value.bindingHash) ||
      typeof value.settlementBindingHash !== "string" ||
      !HASH_RE.test(value.settlementBindingHash) || typeof value.owner !== "string" ||
      !Number.isSafeInteger(value.generation) || (value.generation as number) <= 0 ||
      !plainObject(value.reservation)) {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-permit-invalid");
  }
  return value as unknown as RemotePermitDataV1;
}

function remoteClaim(
  value: unknown,
  expectedReservation: Readonly<WalletSpendReservationV1>,
): WalletSpendReservationClaimV1 {
  if (!plainObject(value) || typeof value.status !== "string") {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-claim-invalid");
  }
  if (value.status === "reserved") {
    if (!exact(value, ["status", "permit"])) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-claim-invalid");
    }
    const retained = permitData(value.permit);
    if (canonicalize(retained.reservation) !== canonicalize(expectedReservation)) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-claim-invalid");
    }
    return value as unknown as WalletSpendReservationClaimV1;
  }
  if (value.status === "held") {
    if (!exact(value, ["status", "bindingHash", "stage"]) ||
        typeof value.bindingHash !== "string" || !HASH_RE.test(value.bindingHash) ||
        (value.stage !== "reserved" && value.stage !== "effect-pending")) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-claim-invalid");
    }
  } else if (value.status === "settled" || value.status === "released") {
    if (!exact(value, ["status", "bindingHash", "evidenceHash"]) ||
        typeof value.bindingHash !== "string" || !HASH_RE.test(value.bindingHash) ||
        typeof value.evidenceHash !== "string" || !HASH_RE.test(value.evidenceHash)) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-claim-invalid");
    }
  } else if (value.status === "conflict") {
    if (!exact(value, ["status", "bindingHash"]) ||
        typeof value.bindingHash !== "string" || !HASH_RE.test(value.bindingHash)) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-claim-invalid");
    }
  } else if (value.status === "denied") {
    if (!exact(value, ["status", "reason"]) || typeof value.reason !== "string" ||
        !DENIAL_REASONS.has(value.reason)) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-claim-invalid");
    }
  } else {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-claim-invalid");
  }
  return value as unknown as WalletSpendReservationClaimV1;
}

function remoteStatus(value: unknown): Readonly<WalletSpendStatusV1> {
  if (!plainObject(value) || !exact(value, [
    "revision", "policyId", "policyHash", "wallet", "chainId",
    "maximumConcurrentEffects", "activeEffects", "retainedReservations",
    "maximumRetainedReservations", "operatorActionReservations", "assets",
  ]) || !nonnegativeInteger(value.revision) ||
      typeof value.policyId !== "string" || typeof value.policyHash !== "string" ||
      !HASH_RE.test(value.policyHash) || typeof value.wallet !== "string" ||
      typeof value.chainId !== "string" ||
      !nonnegativeInteger(value.maximumConcurrentEffects) ||
      !nonnegativeInteger(value.activeEffects) ||
      !nonnegativeInteger(value.retainedReservations) ||
      !nonnegativeInteger(value.maximumRetainedReservations) ||
      !Array.isArray(value.operatorActionReservations) ||
      !value.operatorActionReservations.every((entry) => typeof entry === "string") ||
      !Array.isArray(value.assets)) {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-status-invalid");
  }
  const requiredAssetFields = [
    "asset", "maximumPerOrderDebit", "maximumNetworkFeeDebit", "minimumReserve",
    "rollingWindowMs", "maximumRollingEffects", "maximumRollingDebit",
    "maximumCumulativeDebit", "maximumCounterpartyDebit", "balance",
    "reservedWorstCaseDebit", "rollingSettledDebit", "cumulativeSettledDebit",
    "availableHeadroom",
  ] as const;
  for (const asset of value.assets) {
    if (!plainObject(asset) || ![
      requiredAssetFields.length, requiredAssetFields.length + 1,
    ].includes(Object.keys(asset).length) ||
        !requiredAssetFields.every((field) => Object.hasOwn(asset, field)) ||
        (Object.keys(asset).some((field) =>
          !requiredAssetFields.includes(field as typeof requiredAssetFields[number]) &&
          field !== "operatorApprovalThreshold")) ||
        typeof asset.asset !== "string" ||
        !["maximumPerOrderDebit", "maximumNetworkFeeDebit", "minimumReserve",
          "maximumRollingDebit", "maximumCumulativeDebit", "maximumCounterpartyDebit",
          "reservedWorstCaseDebit", "rollingSettledDebit", "cumulativeSettledDebit"]
          .every((field) => typeof asset[field] === "string" &&
            AMOUNT_RE.test(asset[field] as string)) ||
        !nonnegativeInteger(asset.rollingWindowMs) ||
        !nonnegativeInteger(asset.maximumRollingEffects) ||
        (asset.balance !== null && (typeof asset.balance !== "string" ||
          !AMOUNT_RE.test(asset.balance))) ||
        (asset.availableHeadroom !== null &&
          (typeof asset.availableHeadroom !== "string" ||
            !AMOUNT_RE.test(asset.availableHeadroom))) ||
        (asset.operatorApprovalThreshold !== undefined &&
          (typeof asset.operatorApprovalThreshold !== "string" ||
            !AMOUNT_RE.test(asset.operatorApprovalThreshold)))) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-status-invalid");
    }
  }
  return value as unknown as Readonly<WalletSpendStatusV1>;
}

/** The wallet service is too old for a DEM purchase: it cannot record how far the signing got. */
export const DACS_WALLET_SPEND_UPDATE_REQUIRED = "wallet-spend-authority-update-required";

/** The answer of a service that has the DEM preparation step to a request for it without a permit. */
const PREPARATION_PERMIT_REQUIRED = "wallet-spend-authority-preparation-permit-required";

/** Refuses a request for the DEM preparation step without a permit, before anything is loaded or stored. */
function requirePreparationPermit(request: Readonly<{ operation: RemoteOperation; payload: unknown }>): void {
  if (request.operation === "dem-signing" && exact(request.payload as Record<string, unknown>, [])) {
    throw new DacsWalletSpendRemoteError(PREPARATION_PERMIT_REQUIRED);
  }
}

/**
 * Asks the service for the DEM preparation step without a permit. Only a service that has the step answers
 * that the permit is missing; one that lacks the step refuses the name of the operation. Any other outcome
 * says nothing about the service's age and is thrown as it is.
 */
async function requireDemPreparationStep(
  send: (operation: RemoteOperation, payload: unknown) => Promise<unknown>,
): Promise<void> {
  try {
    await send("dem-signing", {});
  } catch (error) {
    const reasonCode = error instanceof DacsWalletSpendRemoteError ? error.reasonCode : undefined;
    if (reasonCode === PREPARATION_PERMIT_REQUIRED) return;
    throw reasonCode === "wallet-spend-authority-request-invalid"
      ? new DacsWalletSpendRemoteError(DACS_WALLET_SPEND_UPDATE_REQUIRED) : error;
  }
  throw new DacsWalletSpendRemoteError("wallet-spend-authority-response-invalid");
}

/** Funded-agent client. It exposes only the existing narrow authority surface. */
export async function createDacsRemoteWalletSpendAuthorityV1(input: Readonly<{
  policy: Readonly<WalletSpendPolicyV1>;
  endpoint: string;
  tokenFilePath: string;
  allowInsecureLoopback?: boolean;
  timeoutMs?: number;
  fetch?: typeof fetch;
}>): Promise<Readonly<WalletSpendAuthorityV1>> {
  const endpoint = endpointUrl(input.endpoint, input.allowInsecureLoopback === true);
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-timeout-invalid");
  }
  const requestFetch = input.fetch ?? globalThis.fetch;
  const secret = await loadDacsSecretV1({
    name: "wallet-spend-authority-token",
    mode: "live-demos",
    filePath: input.tokenFilePath,
  });
  const token = secret.text().trim();
  secret.destroy();
  if (token.length < 32 || token.length > 4_096 || /[\0\r\n]/.test(token)) {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-token-invalid");
  }
  const policy = captureWalletSpendPolicyV1(input.policy);
  const policyHash = dacsWalletSpendPolicyHashV1(policy);
  const requestWallet = input.policy.wallet;
  let latestRevision = -1;

  const send = async (operation: RemoteOperation, payload: unknown): Promise<unknown> => {
    const operationId = randomUUID();
    const request: RemoteRequestV1 = {
      protocolVersion: "1",
      operationId,
      policyHash,
      wallet: requestWallet,
      chainId: policy.chainId,
      operation,
      payload,
    };
    const requestHash = sha256Hex(canonicalize(request));
    const resolveExactOperation = async (): Promise<unknown> => {
      const query = new URL(`v1/wallet-spend/operations/${operationId}`, endpoint);
      query.searchParams.set("requestHash", requestHash);
      const signal = AbortSignal.timeout(timeoutMs);
      const resolved = await requestFetch(query, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        signal,
      });
      const resolvedBody = await boundedJson(resolved, signal);
      if (!resolved.ok || !responseShape(resolvedBody) ||
          resolvedBody.operationId !== operationId ||
          resolvedBody.requestHash !== requestHash ||
          resolvedBody.revision < latestRevision) {
        throw new DacsWalletSpendRemoteError(
          "wallet-spend-authority-operation-unresolved",
          operationId,
          requestHash,
        );
      }
      latestRevision = resolvedBody.revision;
      return resolvedBody.result;
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await requestFetch(new URL("v1/wallet-spend/operations", endpoint), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(canonicalize(request), "utf8")),
        },
        body: canonicalize(request),
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      try {
        if (operation !== "inspect") return await resolveExactOperation();
      } catch { /* preserve the exact unknown operation identity below */ }
      throw new DacsWalletSpendRemoteError(
        "wallet-spend-authority-outcome-unknown",
        operationId,
        requestHash,
      );
    }
    let body: unknown;
    try {
      body = await boundedJson(response, controller.signal);
    } catch (error) {
      clearTimeout(timer);
      if (operation !== "inspect") {
        try { return await resolveExactOperation(); } catch {
          throw new DacsWalletSpendRemoteError(
            "wallet-spend-authority-outcome-unknown",
            operationId,
            requestHash,
          );
        }
      }
      throw error;
    }
    clearTimeout(timer);
    if (!response.ok || !responseShape(body) || body.operationId !== operationId ||
        body.requestHash !== requestHash || body.revision < latestRevision) {
      if (operation !== "inspect") {
        try { return await resolveExactOperation(); } catch { /* report the initial refusal */ }
      }
      throw new DacsWalletSpendRemoteError(
        body && plainObject(body) && exact(body, ["reasonCode"]) &&
            typeof body.reasonCode === "string"
          ? body.reasonCode : "wallet-spend-authority-response-invalid",
        operationId,
      );
    }
    latestRevision = body.revision;
    return body.result;
  };

  const remotePermit = (raw: unknown) => {
    const retained = permitData(raw);
    const invoke = async (
      operation: WalletSpendAuthorityReplayV1["operation"],
      observation?: unknown,
    ): Promise<void> => {
      const result = await send(operation, {
        permit: retained,
        ...(observation === undefined ? {} : { observation }),
      });
      if (result !== null) {
        throw new DacsWalletSpendRemoteError("wallet-spend-authority-response-invalid");
      }
    };
    return Object.freeze({
      ...retained,
      assertCurrent: async () => { await invoke("current"); },
      recordDemPreparation: (step: "signing" | "checkpoint") =>
        invoke(step === "signing" ? "dem-signing" : "dem-checkpoint"),
      beginEffect: async () => { await invoke("begin"); },
      settle: async (observation: Readonly<WalletSpendSettlementObservationV1>) => {
        await invoke("settle", observation);
      },
    });
  };

  const authority: WalletSpendAuthorityV1 = {
    policy,
    policyHash,
    requireDemPreparation: () => requireDemPreparationStep(send),
    async reserve(reservation, options = {}) {
      const result = await send("reserve", { reservation, options });
      const claim = remoteClaim(result, reservation);
      return claim.status === "reserved"
        ? { status: "reserved" as const, permit: remotePermit(
            (result as Record<string, unknown>).permit,
          ) }
        : claim;
    },
    async reconcile(reservation, observation) {
      const result = await send("reconcile", { reservation, observation });
      if (!isReconcileAnswer(result, reservation, observation)) {
        throw new DacsWalletSpendRemoteError("wallet-spend-authority-reconcile-invalid");
      }
      return result;
    },
    async inspect() {
      const result = await send("inspect", {});
      const status = remoteStatus(result);
      if (status.revision !== latestRevision || status.policyHash !== policyHash ||
          canonicalWalletSpendWalletV1(status.wallet) !== policy.wallet ||
          status.chainId !== policy.chainId ||
          status.policyId !== policy.policyId) {
        throw new DacsWalletSpendRemoteError("wallet-spend-authority-status-invalid");
      }
      return status;
    },
  };
  return Object.freeze(authority);
}

/**
 * Continuity-capable funded client. It speaks only V2 and requires an
 * operator-pinned witness identity; it never retries through the V1 route.
 */
export async function createDacsRemoteWalletSpendAuthorityV2(input: Readonly<{
  policy: Readonly<WalletSpendPolicyV1>;
  endpoint: string;
  tokenFilePath: string;
  authorityId: string;
  epoch: string;
  witnessVerificationKey: string;
  allowInsecureLoopback?: boolean;
  timeoutMs?: number;
  fetch?: typeof fetch;
}>): Promise<Readonly<WalletSpendAuthorityV1>> {
  const endpoint = endpointUrl(input.endpoint, input.allowInsecureLoopback === true);
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000 ||
      input.authorityId.length === 0 || input.authorityId.trim() !== input.authorityId ||
      input.authorityId.normalize("NFC") !== input.authorityId || input.epoch.length === 0 ||
      input.epoch.trim() !== input.epoch || input.epoch.normalize("NFC") !== input.epoch ||
      !/^[A-Za-z0-9_-]{43}$/.test(input.witnessVerificationKey)) {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-continuity-config-invalid");
  }
  const requestFetch = input.fetch ?? globalThis.fetch;
  const secret = await loadDacsSecretV1({
    name: "wallet-spend-authority-token",
    mode: "live-demos",
    filePath: input.tokenFilePath,
  });
  const token = secret.text().trim();
  secret.destroy();
  if (token.length < 32 || token.length > 4_096 || /[\0\r\n]/.test(token)) {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-token-invalid");
  }
  const policy = captureWalletSpendPolicyV1(input.policy);
  const policyHash = dacsWalletSpendPolicyHashV1(policy);
  const lineageKey = dacsWalletSpendLineageKeyV1(policy.wallet, policy.chainId);
  const requestWallet = input.policy.wallet;
  const pin = Object.freeze({
    authorityId: input.authorityId,
    epoch: input.epoch,
    verificationKey: input.witnessVerificationKey,
  });
  let latestRevision = -1;
  let latestStateHash: string | undefined;

  const validatedResponse = (
    value: unknown,
    expected: Readonly<{
      operationId: string;
      requestHash: string;
      clientNonce: string;
    }>,
  ): RemoteResponseV2 => {
    if (!responseShapeV2(value) || value.operationId !== expected.operationId ||
        value.requestHash !== expected.requestHash ||
        !verifyDacsWalletSpendContinuityReceiptV1(value.continuity, pin) ||
        value.continuity.kind !== "current" ||
        value.continuity.lineageKey !== lineageKey ||
        value.continuity.operationId !== expected.operationId ||
        value.continuity.requestHash !== expected.requestHash ||
        value.continuity.clientNonce !== expected.clientNonce ||
        value.continuity.revision !== value.revision || value.revision < latestRevision ||
        (value.revision === latestRevision && latestStateHash !== undefined &&
          value.continuity.stateHash !== latestStateHash)) {
      throw new DacsWalletSpendRemoteError(
        "wallet-spend-authority-continuity-proof-invalid",
        expected.operationId,
        expected.requestHash,
      );
    }
    latestRevision = value.revision;
    latestStateHash = value.continuity.stateHash;
    return value;
  };

  const send = async (operation: RemoteOperation, payload: unknown): Promise<unknown> => {
    const operationId = randomUUID();
    const clientNonce = randomBytes(32).toString("hex");
    const request: RemoteRequestV2 = {
      protocolVersion: "2", operationId, requestHashVersion: "1", clientNonce,
      authorityId: input.authorityId, epoch: input.epoch, lineageKey, policyHash,
      wallet: requestWallet, chainId: policy.chainId, operation, payload,
    };
    const requestHash = sha256Hex(canonicalize(request));
    const expected = { operationId, requestHash, clientNonce };
    const resolveExactOperation = async (): Promise<unknown> => {
      const query = new URL(`v2/wallet-spend/operations/${operationId}`, endpoint);
      query.searchParams.set("requestHash", requestHash);
      const signal = AbortSignal.timeout(timeoutMs);
      const resolved = await requestFetch(query, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        signal,
      });
      const body = await boundedJson(resolved, signal);
      if (!resolved.ok) {
        throw new DacsWalletSpendRemoteError(
          "wallet-spend-authority-operation-unresolved", operationId, requestHash,
        );
      }
      return validatedResponse(body, expected).result;
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      const encoded = canonicalize(request);
      response = await requestFetch(new URL("v2/wallet-spend/operations", endpoint), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(encoded, "utf8")),
        },
        body: encoded,
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      if (operation !== "inspect") {
        try { return await resolveExactOperation(); } catch { /* fail closed below */ }
      }
      throw new DacsWalletSpendRemoteError(
        "wallet-spend-authority-outcome-unknown", operationId, requestHash,
      );
    }
    let body: unknown;
    try {
      body = await boundedJson(response, controller.signal);
    } catch (error) {
      clearTimeout(timer);
      if (operation !== "inspect") {
        try { return await resolveExactOperation(); } catch { /* fail closed below */ }
      }
      throw error;
    }
    clearTimeout(timer);
    if (!response.ok) {
      if (operation !== "inspect") {
        try { return await resolveExactOperation(); } catch { /* report refusal */ }
      }
      throw new DacsWalletSpendRemoteError(
        plainObject(body) && exact(body, ["reasonCode"]) &&
            typeof body.reasonCode === "string"
          ? body.reasonCode : "wallet-spend-authority-response-invalid",
        operationId,
        requestHash,
      );
    }
    try {
      return validatedResponse(body, expected).result;
    } catch (error) {
      if (operation !== "inspect") {
        try { return await resolveExactOperation(); } catch { /* preserve validation failure */ }
      }
      throw error;
    }
  };

  const remotePermit = (raw: unknown) => {
    const retained = permitData(raw);
    const invoke = async (
      operation: WalletSpendAuthorityReplayV1["operation"],
      observation?: unknown,
    ): Promise<void> => {
      const result = await send(operation, {
        permit: retained,
        ...(observation === undefined ? {} : { observation }),
      });
      if (result !== null) {
        throw new DacsWalletSpendRemoteError("wallet-spend-authority-response-invalid");
      }
    };
    return Object.freeze({
      ...retained,
      assertCurrent: async () => { await invoke("current"); },
      recordDemPreparation: (step: "signing" | "checkpoint") =>
        invoke(step === "signing" ? "dem-signing" : "dem-checkpoint"),
      beginEffect: async () => { await invoke("begin"); },
      settle: async (observation: Readonly<WalletSpendSettlementObservationV1>) => {
        await invoke("settle", observation);
      },
    });
  };
  return Object.freeze({
    policy,
    policyHash,
    requireDemPreparation: () => requireDemPreparationStep(send),
    async reserve(reservation, options = {}) {
      const result = await send("reserve", { reservation, options });
      const claim = remoteClaim(result, reservation);
      return claim.status === "reserved"
        ? { status: "reserved" as const, permit: remotePermit(
            (result as Record<string, unknown>).permit,
          ) }
        : claim;
    },
    async reconcile(reservation, observation) {
      const result = await send("reconcile", { reservation, observation });
      if (!isReconcileAnswer(result, reservation, observation)) {
        throw new DacsWalletSpendRemoteError("wallet-spend-authority-reconcile-invalid");
      }
      return result;
    },
    async inspect() {
      const result = await send("inspect", {});
      const status = remoteStatus(result);
      if (status.revision !== latestRevision || status.policyHash !== policyHash ||
          canonicalWalletSpendWalletV1(status.wallet) !== policy.wallet ||
          status.chainId !== policy.chainId ||
          status.policyId !== policy.policyId) {
        throw new DacsWalletSpendRemoteError("wallet-spend-authority-status-invalid");
      }
      return status;
    },
  } satisfies WalletSpendAuthorityV1);
}

function bearer(request: Request): string | null {
  const authorization = request.headers.get("authorization");
  const match = /^Bearer ([^\s]{32,4096})$/.exec(authorization ?? "");
  return match?.[1] ?? null;
}

async function requestJson(request: Request): Promise<unknown> {
  const bytes = await boundedBody(request, {
    tooLarge: "wallet-spend-authority-request-too-large",
    sizeInvalid: "wallet-spend-authority-request-size-invalid",
  }, request.signal);
  try { return JSON.parse(new TextDecoder().decode(bytes)) as unknown; } catch {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-request-invalid");
  }
}

function captureRequest(value: unknown): RemoteRequestV1 {
  if (!plainObject(value) || !exact(value, [
    "protocolVersion", "operationId", "policyHash", "wallet", "chainId",
    "operation", "payload",
  ]) || value.protocolVersion !== "1" || typeof value.operationId !== "string" ||
      !UUID_RE.test(value.operationId) || typeof value.policyHash !== "string" ||
      !HASH_RE.test(value.policyHash) ||
      canonicalWalletSpendWalletV1(value.wallet) === null ||
      typeof value.chainId !== "string" ||
      value.chainId.length === 0 || ![
        "reserve", "current", "dem-signing", "dem-checkpoint", "begin", "settle", "reconcile", "inspect",
      ].includes(value.operation as string) || !plainObject(value.payload)) {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-request-invalid");
  }
  return value as unknown as RemoteRequestV1;
}

function captureRequestV2(value: unknown): RemoteRequestV2 {
  if (!plainObject(value) || !exact(value, [
    "protocolVersion", "operationId", "requestHashVersion", "clientNonce",
    "authorityId", "epoch", "lineageKey", "policyHash", "wallet", "chainId",
    "operation", "payload",
  ]) || value.protocolVersion !== "2" || typeof value.operationId !== "string" ||
      !UUID_RE.test(value.operationId) || value.requestHashVersion !== "1" ||
      typeof value.clientNonce !== "string" || !HASH_RE.test(value.clientNonce) ||
      typeof value.authorityId !== "string" || value.authorityId.length === 0 ||
      value.authorityId.trim() !== value.authorityId ||
      value.authorityId.normalize("NFC") !== value.authorityId ||
      typeof value.epoch !== "string" || value.epoch.length === 0 ||
      value.epoch.trim() !== value.epoch || value.epoch.normalize("NFC") !== value.epoch ||
      typeof value.lineageKey !== "string" || !HASH_RE.test(value.lineageKey) ||
      typeof value.policyHash !== "string" || !HASH_RE.test(value.policyHash) ||
      typeof value.wallet !== "string" ||
      canonicalWalletSpendWalletV1(value.wallet) === null ||
      typeof value.chainId !== "string" || value.chainId.length === 0 ||
      !["reserve", "current", "dem-signing", "dem-checkpoint", "begin", "settle", "reconcile", "inspect"]
        .includes(value.operation as string) || !plainObject(value.payload) ||
      value.lineageKey !== dacsWalletSpendLineageKeyV1(value.wallet, value.chainId)) {
    throw new DacsWalletSpendRemoteError("wallet-spend-authority-request-invalid");
  }
  return value as unknown as RemoteRequestV2;
}

function jsonResponse(value: unknown, status = 200): Response {
  let body = canonicalize(value);
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    body = canonicalize({ reasonCode: "wallet-spend-authority-response-too-large" });
    status = 500;
  }
  return new Response(body, {
    status,
    headers: { "content-type": "application/json", "content-length": String(
      Buffer.byteLength(body, "utf8"),
    ) },
  });
}

/** Repository-native operator service boundary; it exposes no admin operation. */
export function createDacsWalletSpendAuthorityServiceV1(input: Readonly<{
  authenticate(token: string): Promise<string | null> | string | null;
  /**
   * A PostgreSQL authority resolver must bind roleId/operationId/requestHash
   * to the state store operation callback and use one stable service owner
   * identity. The resolver is called again before any retained response is
   * disclosed. `scope.wallet` arrives in the spelling the client configured,
   * while the returned authority's `policy.wallet` is canonical (`0x` followed
   * by lowercase hex), so look the wallet up by its canonical form
   * (`canonicalWalletSpendWalletV1`), not by comparing the two strings.
   */
  resolveAuthority(scope: Readonly<{
    roleId: string;
    operationId: string;
    requestHash: string;
    wallet: string;
    chainId: string;
    policyHash: string;
  }>): Promise<Readonly<WalletSpendAuthorityV1> | null> |
    Readonly<WalletSpendAuthorityV1> | null;
  operations: DacsWalletSpendRemoteOperationStoreV1;
}>): (request: Request) => Promise<Response> {
  const resolveAvailableAuthority = async (
    roleId: string,
    body: Readonly<RemoteRequestV1>,
    requestHash: string,
  ): Promise<Readonly<WalletSpendAuthorityV1>> => {
    const authority = await input.resolveAuthority({
      roleId,
      operationId: body.operationId,
      requestHash,
      wallet: body.wallet,
      chainId: body.chainId,
      policyHash: body.policyHash,
    });
    if (authority === null || authority.policyHash !== body.policyHash ||
        authority.policy.wallet !== canonicalWalletSpendWalletV1(body.wallet) ||
        authority.policy.chainId !== body.chainId) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-lineage-unavailable");
    }
    return authority;
  };

  const admitOperation = async (
    roleId: string,
    body: Readonly<RemoteRequestV1>,
    requestHash: string,
  ): Promise<Readonly<WalletSpendAuthorityV1>> => {
    const authority = await resolveAvailableAuthority(roleId, body, requestHash);
    validateWalletSpendAuthorityOperationV1(
      authority.policy,
      body.operation,
      body.payload,
    );
    return authority;
  };

  const executeOperation = async (
    roleId: string,
    body: Readonly<RemoteRequestV1>,
    requestHash: string,
    admittedAuthority?: Readonly<WalletSpendAuthorityV1>,
  ): Promise<RemoteResponseV1> => {
    const authority = admittedAuthority ?? await admitOperation(roleId, body, requestHash);
    const payload = body.payload as Record<string, unknown>;
    let result: unknown;
    if (body.operation === "inspect") {
      if (!exact(payload, [])) throw new Error("request-shape");
      result = await authority.inspect();
    } else if (body.operation === "reserve") {
      if (!exact(payload, ["reservation", "options"])) throw new Error("request-shape");
      result = serializeClaim(await authority.reserve(
        payload.reservation as Readonly<WalletSpendReservationV1>,
        payload.options as Readonly<{ operatorApproval?: string }>,
      ));
    } else if (body.operation === "reconcile") {
      if (!exact(payload, ["reservation", "observation"])) throw new Error("request-shape");
      result = await authority.reconcile(
        payload.reservation as Readonly<WalletSpendReservationV1>,
        payload.observation as Readonly<WalletSpendRecoveryObservationV1>,
      );
    } else {
      const expected = body.operation === "settle" ? ["permit", "observation"] : ["permit"];
      if (!exact(payload, expected)) throw new Error("request-shape");
      const retained = permitData(payload.permit);
      await resumeWalletSpendAuthorityOperationV1(authority, {
        operation: body.operation,
        permit: retained,
        ...(body.operation === "settle"
          ? { observation: payload.observation as WalletSpendAuthorityReplayV1["observation"] }
          : {}),
      });
      result = null;
    }
    const status = body.operation === "inspect"
      ? result as Readonly<WalletSpendStatusV1>
      : await authority.inspect();
    return {
      protocolVersion: "1",
      operationId: body.operationId,
      requestHash,
      revision: status.revision,
      status: "ok",
      result,
    };
  };

  const revalidateStoredResponse = async (
    roleId: string,
    body: Readonly<RemoteRequestV1>,
    requestHash: string,
    response: Readonly<RemoteResponse>,
  ): Promise<RemoteResponseV1> => {
    if (!responseShape(response) || response.operationId !== body.operationId ||
        response.requestHash !== requestHash) {
      throw new Error("stored-response-invalid");
    }
    const authority = await resolveAvailableAuthority(roleId, body, requestHash);
    const status = await authority.inspect();
    if (response.revision > status.revision) {
      throw new Error("stored-response-invalid");
    }
    const payload = body.payload as Record<string, unknown>;
    if (body.operation === "inspect") {
      // Inspect responses are never retained by this service. Do not disclose
      // an injected or legacy retained snapshot in place of the live status.
      throw new Error("stored-response-invalid");
    } else if (body.operation === "reserve") {
      if (!exact(payload, ["reservation", "options"])) {
        throw new Error("stored-request-invalid");
      }
      const claim = remoteClaim(
        response.result,
        payload.reservation as Readonly<WalletSpendReservationV1>,
      );
      if (claim.status === "reserved") {
        await resumeWalletSpendAuthorityOperationV1(authority, {
          operation: "current",
          permit: permitData((response.result as Record<string, unknown>).permit),
        });
      }
    } else if (body.operation === "current" || body.operation === "begin" ||
        body.operation === "dem-signing" || body.operation === "dem-checkpoint" ||
        body.operation === "settle") {
      const expected = body.operation === "settle" ? ["permit", "observation"] : ["permit"];
      if (!exact(payload, expected) || response.result !== null) {
        throw new Error("stored-response-invalid");
      }
      await resumeWalletSpendAuthorityOperationV1(authority, {
        operation: body.operation,
        permit: permitData(payload.permit),
        ...(body.operation === "settle"
          ? { observation: payload.observation as WalletSpendAuthorityReplayV1["observation"] }
          : {}),
      });
    } else if (body.operation === "reconcile") {
      if (!exact(payload, ["reservation", "observation"]) ||
          !isReconcileAnswer(response.result, payload.reservation, payload.observation)) {
        throw new Error("stored-response-invalid");
      }
    }
    return { ...response, revision: status.revision };
  };

  const reloadCompletedResponse = async (
    roleId: string,
    body: Readonly<RemoteRequestV1>,
    requestHash: string,
  ): Promise<RemoteResponseV1 | undefined> => {
    const retained = await input.operations.load({ roleId, operationId: body.operationId });
    if (retained === undefined) return undefined;
    const retainedRequest = captureRequest(retained.request);
    if (retained.requestHash !== requestHash ||
        retainedRequest.operationId !== body.operationId ||
        canonicalize(retainedRequest) !== canonicalize(body) ||
        sha256Hex(canonicalize(retainedRequest)) !== requestHash) {
      throw new Error("stored-request-invalid");
    }
    return retained.response === undefined
      ? undefined
      : revalidateStoredResponse(roleId, retainedRequest, requestHash, retained.response);
  };

  const executeRecoverableOperation = async (
    roleId: string,
    body: Readonly<RemoteRequestV1>,
    requestHash: string,
    admittedAuthority?: Readonly<WalletSpendAuthorityV1>,
  ): Promise<RemoteResponseV1> => {
    try {
      const response = await executeOperation(
        roleId,
        body,
        requestHash,
        admittedAuthority,
      );
      await input.operations.complete({
        roleId, operationId: body.operationId, requestHash, response,
      });
    } catch (error) {
      const recovered = await reloadCompletedResponse(roleId, body, requestHash);
      if (recovered !== undefined) return recovered;
      throw error;
    }
    const completed = await reloadCompletedResponse(roleId, body, requestHash);
    if (completed === undefined) throw new Error("stored-response-invalid");
    return completed;
  };

  return async (request) => {
    try {
      const url = new URL(request.url);
      const token = bearer(request);
      if (token === null) {
        return jsonResponse({ reasonCode: "wallet-spend-authority-authentication-required" }, 401);
      }
      const roleId = await input.authenticate(token);
      if (roleId === null || roleId.length === 0 || roleId.trim() !== roleId ||
          roleId.normalize("NFC") !== roleId) {
        return jsonResponse({ reasonCode: "wallet-spend-authority-authentication-invalid" }, 403);
      }
      const queryMatch = /^\/v1\/wallet-spend\/operations\/([0-9a-f-]+)$/i.exec(
        url.pathname,
      );
      if (request.method === "GET" && queryMatch !== null) {
        const operationId = queryMatch[1]!;
        const requestHash = url.searchParams.get("requestHash");
        if (!UUID_RE.test(operationId) || requestHash === null ||
            !HASH_RE.test(requestHash) || [...url.searchParams.keys()].some((key) =>
              key !== "requestHash")) {
          return jsonResponse({ reasonCode: "wallet-spend-authority-query-invalid" }, 400);
        }
        const retained = await input.operations.load({ roleId, operationId });
        if (retained === undefined) {
          return jsonResponse({ reasonCode: "wallet-spend-authority-operation-missing" }, 404);
        }
        if (retained.requestHash !== requestHash) {
          return jsonResponse({ reasonCode: "wallet-spend-authority-operation-conflict" }, 409);
        }
        const retainedRequest = captureRequest(retained.request);
        if (retainedRequest.operationId !== operationId ||
            sha256Hex(canonicalize(retainedRequest)) !== requestHash) {
          throw new Error("stored-request-invalid");
        }
        if (retained.response !== undefined) {
          return jsonResponse(await revalidateStoredResponse(
            roleId, retainedRequest, requestHash, retained.response,
          ));
        }
        if (retainedRequest.operation === "inspect") {
          throw new Error("stored-request-invalid");
        }
        return jsonResponse(await executeRecoverableOperation(
          roleId, retainedRequest, requestHash,
        ));
      }
      if (request.method !== "POST" ||
          url.pathname !== "/v1/wallet-spend/operations" || url.search !== "") {
        return jsonResponse({ reasonCode: "wallet-spend-authority-route-not-found" }, 404);
      }
      const body = captureRequest(await requestJson(request));
      requirePreparationPermit(body);
      const requestHash = sha256Hex(canonicalize(body));
      const prior = await input.operations.load({ roleId, operationId: body.operationId });
      if (prior !== undefined && (prior.requestHash !== requestHash ||
          canonicalize(prior.request) !== canonicalize(body))) {
        return jsonResponse({ reasonCode: "wallet-spend-authority-operation-conflict" }, 409);
      }
      if (prior?.response !== undefined) {
        return jsonResponse(await revalidateStoredResponse(
          roleId, body, requestHash, prior.response,
        ));
      }
      if (body.operation === "inspect") {
        return jsonResponse(await executeOperation(roleId, body, requestHash));
      }
      const admittedAuthority = await admitOperation(roleId, body, requestHash);
      const claimed = await input.operations.claim({
        roleId, operationId: body.operationId, requestHash, request: body,
      });
      if (claimed === "full") {
        throw new DacsWalletSpendRemoteError(
          "wallet-spend-authority-operation-capacity-exceeded",
        );
      }
      return jsonResponse(await executeRecoverableOperation(
        roleId,
        body,
        requestHash,
        admittedAuthority,
      ));
    } catch (error) {
      const reasonCode = error instanceof DacsWalletSpendRemoteError
        ? error.reasonCode : "wallet-spend-authority-request-rejected";
      return jsonResponse(
        { reasonCode },
        reasonCode === "wallet-spend-authority-operation-capacity-exceeded" ? 429 : 400,
      );
    }
  };
}

/** The wallet authority refused an operation, so nothing changed. */
class RefusedOperationError extends Error {}

/** The authority raises `DacsError` only before it commits; any other failure may follow a commit. */
async function namingRefusals<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof DacsError) throw new RefusedOperationError(error.message, { cause: error });
    throw error;
  }
}

/** V2-only funded service boundary with required current-head attestation. */
export function createDacsWalletSpendAuthorityServiceV2(input: Readonly<{
  authenticate(token: string): Promise<string | null> | string | null;
  /**
   * `scope.wallet` arrives in the spelling the client configured, while the
   * returned authority's policy wallet is canonical (`0x` followed by
   * lowercase hex), so look the wallet up by its canonical form
   * (`canonicalWalletSpendWalletV1`), not by comparing the two strings.
   */
  resolveAuthority(scope: Readonly<{
    roleId: string;
    operationId: string;
    requestHash: string;
    clientNonce: string;
    authorityId: string;
    epoch: string;
    lineageKey: string;
    wallet: string;
    chainId: string;
    policyHash: string;
  }>): Promise<Readonly<DacsWalletSpendContinuityAuthorityV2> | null> |
    Readonly<DacsWalletSpendContinuityAuthorityV2> | null;
  operations: DacsWalletSpendRemoteOperationStoreV1;
}>): (request: Request) => Promise<Response> {
  const resolveAvailableAuthority = async (
    roleId: string,
    body: Readonly<RemoteRequestV2>,
    requestHash: string,
  ): Promise<Readonly<DacsWalletSpendContinuityAuthorityV2>> => {
    const resolved = await input.resolveAuthority({
      roleId, operationId: body.operationId, requestHash,
      clientNonce: body.clientNonce, authorityId: body.authorityId, epoch: body.epoch,
      lineageKey: body.lineageKey, wallet: body.wallet, chainId: body.chainId,
      policyHash: body.policyHash,
    });
    if (!isDacsWalletSpendContinuityAuthorityV2(resolved) ||
        resolved.authority.policyHash !== body.policyHash ||
        resolved.authority.policy.wallet !== canonicalWalletSpendWalletV1(body.wallet) ||
        resolved.authority.policy.chainId !== body.chainId) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-lineage-unavailable");
    }
    return resolved;
  };

  const admitOperation = async (
    roleId: string,
    body: Readonly<RemoteRequestV2>,
    requestHash: string,
  ): Promise<Readonly<DacsWalletSpendContinuityAuthorityV2>> => {
    const resolved = await resolveAvailableAuthority(roleId, body, requestHash);
    validateWalletSpendAuthorityOperationV1(
      resolved.authority.policy,
      body.operation,
      body.payload,
    );
    return resolved;
  };

  const currentResponse = async (
    resolved: Readonly<DacsWalletSpendContinuityAuthorityV2>,
    body: Readonly<RemoteRequestV2>,
    requestHash: string,
    result: unknown,
    knownStatus?: Readonly<WalletSpendStatusV1>,
  ): Promise<RemoteResponseV2> => {
    const status = knownStatus ?? await resolved.authority.inspect();
    const continuity = await resolved.attestCurrent({
      operationId: body.operationId,
      requestHash,
      clientNonce: body.clientNonce,
    });
    if (continuity.kind !== "current" || continuity.authorityId !== body.authorityId ||
        continuity.epoch !== body.epoch || continuity.lineageKey !== body.lineageKey ||
        continuity.operationId !== body.operationId ||
        continuity.requestHash !== requestHash ||
        continuity.clientNonce !== body.clientNonce || continuity.revision !== status.revision) {
      throw new DacsWalletSpendRemoteError("wallet-spend-authority-continuity-proof-invalid");
    }
    return {
      protocolVersion: "2", operationId: body.operationId, requestHash,
      revision: status.revision, status: "ok", result, continuity,
    };
  };

  const executeOperation = async (
    roleId: string,
    body: Readonly<RemoteRequestV2>,
    requestHash: string,
    admittedAuthority?: Readonly<DacsWalletSpendContinuityAuthorityV2>,
  ): Promise<RemoteResponseV2> => {
    const resolved = admittedAuthority ?? await admitOperation(roleId, body, requestHash);
    const authority = resolved.authority;
    const payload = body.payload as Record<string, unknown>;
    let result: unknown;
    let status: Readonly<WalletSpendStatusV1> | undefined;
    if (body.operation === "inspect") {
      if (!exact(payload, [])) throw new Error("request-shape");
      result = await authority.inspect();
      status = result as Readonly<WalletSpendStatusV1>;
    } else if (body.operation === "reserve") {
      if (!exact(payload, ["reservation", "options"])) throw new Error("request-shape");
      result = serializeClaim(await namingRefusals(authority.reserve(
        payload.reservation as Readonly<WalletSpendReservationV1>,
        payload.options as Readonly<{ operatorApproval?: string }>,
      )));
    } else if (body.operation === "reconcile") {
      if (!exact(payload, ["reservation", "observation"])) throw new Error("request-shape");
      result = await namingRefusals(authority.reconcile(
        payload.reservation as Readonly<WalletSpendReservationV1>,
        payload.observation as Readonly<WalletSpendRecoveryObservationV1>,
      ));
    } else {
      const expected = body.operation === "settle" ? ["permit", "observation"] : ["permit"];
      if (!exact(payload, expected)) throw new Error("request-shape");
      const retained = permitData(payload.permit);
      await namingRefusals(resumeWalletSpendAuthorityOperationV1(authority, {
        operation: body.operation,
        permit: retained,
        ...(body.operation === "settle"
          ? { observation: payload.observation as WalletSpendAuthorityReplayV1["observation"] }
          : {}),
      }));
      result = null;
    }
    return currentResponse(resolved, body, requestHash, result, status);
  };

  const refreshedStoredResponse = async (
    roleId: string,
    body: Readonly<RemoteRequestV2>,
    requestHash: string,
    response: Readonly<RemoteResponse>,
  ): Promise<RemoteResponseV2> => {
    // The PostgreSQL operation store can reconstruct the exact reserved result
    // from an applied candidate after a lost response-log write. Its internal
    // recovery envelope predates V2; it is never sent directly and is upgraded
    // here only after the current authority and witness are re-resolved.
    if ((!responseShapeV2(response) && !responseShape(response)) ||
        response.operationId !== body.operationId || response.requestHash !== requestHash) {
      throw new Error("stored-response-invalid");
    }
    const resolved = await resolveAvailableAuthority(roleId, body, requestHash);
    const payload = body.payload as Record<string, unknown>;
    if (body.operation === "inspect") {
      if (!exact(payload, [])) throw new Error("stored-request-invalid");
      const status = await resolved.authority.inspect();
      return currentResponse(resolved, body, requestHash, status, status);
    }
    if (body.operation === "reserve") {
      if (!exact(payload, ["reservation", "options"])) throw new Error("stored-request-invalid");
      const claim = remoteClaim(
        response.result,
        payload.reservation as Readonly<WalletSpendReservationV1>,
      );
      if (claim.status === "reserved") {
        await resumeWalletSpendAuthorityOperationV1(resolved.authority, {
          operation: "current",
          permit: permitData((response.result as Record<string, unknown>).permit),
        });
      }
    } else if (body.operation === "current" || body.operation === "begin" ||
        body.operation === "dem-signing" || body.operation === "dem-checkpoint" ||
        body.operation === "settle") {
      const expected = body.operation === "settle" ? ["permit", "observation"] : ["permit"];
      if (!exact(payload, expected) || response.result !== null) {
        throw new Error("stored-response-invalid");
      }
      await resumeWalletSpendAuthorityOperationV1(resolved.authority, {
        operation: body.operation,
        permit: permitData(payload.permit),
        ...(body.operation === "settle"
          ? { observation: payload.observation as WalletSpendAuthorityReplayV1["observation"] }
          : {}),
      });
    }
    return currentResponse(resolved, body, requestHash, response.result);
  };

  const reloadCompletedResponse = async (
    roleId: string,
    body: Readonly<RemoteRequestV2>,
    requestHash: string,
  ): Promise<RemoteResponseV2 | undefined> => {
    const retained = await input.operations.load({ roleId, operationId: body.operationId });
    if (retained === undefined) return undefined;
    const retainedRequest = captureRequestV2(retained.request);
    if (retained.requestHash !== requestHash ||
        retainedRequest.operationId !== body.operationId ||
        canonicalize(retainedRequest) !== canonicalize(body) ||
        sha256Hex(canonicalize(retainedRequest)) !== requestHash) {
      throw new Error("stored-request-invalid");
    }
    return retained.response === undefined
      ? undefined
      : refreshedStoredResponse(roleId, retainedRequest, requestHash, retained.response);
  };

  const executeRecoverableOperation = async (
    roleId: string,
    body: Readonly<RemoteRequestV2>,
    requestHash: string,
    admittedAuthority?: Readonly<DacsWalletSpendContinuityAuthorityV2>,
  ): Promise<RemoteResponseV2> => {
    try {
      const response = await executeOperation(
        roleId,
        body,
        requestHash,
        admittedAuthority,
      );
      await input.operations.complete({
        roleId, operationId: body.operationId, requestHash, response,
      });
    } catch (error) {
      const recovered = await reloadCompletedResponse(roleId, body, requestHash);
      if (recovered !== undefined) return recovered;
      await input.operations.failed?.({
        roleId, operationId: body.operationId, requestHash,
        refused: error instanceof RefusedOperationError,
      });
      throw error;
    }
    const completed = await reloadCompletedResponse(roleId, body, requestHash);
    if (completed === undefined) throw new Error("stored-response-invalid");
    return completed;
  };

  return async (request) => {
    try {
      const url = new URL(request.url);
      const token = bearer(request);
      if (token === null) {
        return jsonResponse({ reasonCode: "wallet-spend-authority-authentication-required" }, 401);
      }
      const roleId = await input.authenticate(token);
      if (roleId === null || roleId.length === 0 || roleId.trim() !== roleId ||
          roleId.normalize("NFC") !== roleId) {
        return jsonResponse({ reasonCode: "wallet-spend-authority-authentication-invalid" }, 403);
      }
      const queryMatch = /^\/v2\/wallet-spend\/operations\/([0-9a-f-]+)$/i.exec(
        url.pathname,
      );
      if (request.method === "GET" && queryMatch !== null) {
        const operationId = queryMatch[1]!;
        const requestHash = url.searchParams.get("requestHash");
        if (!UUID_RE.test(operationId) || requestHash === null ||
            !HASH_RE.test(requestHash) || [...url.searchParams.keys()].some((key) =>
              key !== "requestHash")) {
          return jsonResponse({ reasonCode: "wallet-spend-authority-query-invalid" }, 400);
        }
        const retained = await input.operations.load({ roleId, operationId });
        if (retained === undefined) {
          return jsonResponse({ reasonCode: "wallet-spend-authority-operation-missing" }, 404);
        }
        if (retained.requestHash !== requestHash) {
          return jsonResponse({ reasonCode: "wallet-spend-authority-operation-conflict" }, 409);
        }
        const retainedRequest = captureRequestV2(retained.request);
        if (retainedRequest.operationId !== operationId ||
            sha256Hex(canonicalize(retainedRequest)) !== requestHash) {
          throw new Error("stored-request-invalid");
        }
        if (retained.response !== undefined) {
          return jsonResponse(await refreshedStoredResponse(
            roleId, retainedRequest, requestHash, retained.response,
          ));
        }
        if (retainedRequest.operation === "inspect") throw new Error("stored-request-invalid");
        return jsonResponse(await executeRecoverableOperation(
          roleId, retainedRequest, requestHash,
        ));
      }
      if (request.method !== "POST" ||
          url.pathname !== "/v2/wallet-spend/operations" || url.search !== "") {
        return jsonResponse({ reasonCode: "wallet-spend-authority-route-not-found" }, 404);
      }
      const body = captureRequestV2(await requestJson(request));
      requirePreparationPermit(body);
      const requestHash = sha256Hex(canonicalize(body));
      const prior = await input.operations.load({ roleId, operationId: body.operationId });
      if (prior !== undefined && (prior.requestHash !== requestHash ||
          canonicalize(prior.request) !== canonicalize(body))) {
        return jsonResponse({ reasonCode: "wallet-spend-authority-operation-conflict" }, 409);
      }
      if (prior?.response !== undefined) {
        return jsonResponse(await refreshedStoredResponse(
          roleId, body, requestHash, prior.response,
        ));
      }
      if (body.operation === "inspect") {
        return jsonResponse(await executeOperation(roleId, body, requestHash));
      }
      const admittedAuthority = await admitOperation(roleId, body, requestHash);
      const claimed = await input.operations.claim({
        roleId, operationId: body.operationId, requestHash, request: body,
      });
      if (claimed === "full") {
        throw new DacsWalletSpendRemoteError(
          "wallet-spend-authority-operation-capacity-exceeded",
        );
      }
      return jsonResponse(await executeRecoverableOperation(
        roleId,
        body,
        requestHash,
        admittedAuthority,
      ));
    } catch (error) {
      const reasonCode = error instanceof DacsWalletSpendRemoteError
        ? error.reasonCode : "wallet-spend-authority-request-rejected";
      return jsonResponse(
        { reasonCode },
        reasonCode === "wallet-spend-authority-operation-capacity-exceeded" ? 429 : 400,
      );
    }
  };
}

/** Deterministic test/reference operation log; production services use PostgreSQL. */
export function createInMemoryDacsWalletSpendRemoteOperationStoreV1(
  retentionInput: Readonly<DacsWalletSpendRemoteOperationRetentionV1> = {},
):
  DacsWalletSpendRemoteOperationStoreV1 {
  const retention = dacsWalletSpendRemoteOperationRetentionV1(retentionInput);
  const values = new Map<string, {
    requestHash: string;
    request: RemoteRequest;
    response?: RemoteResponse;
  }>();
  const roleOperations = new Map<string, number>();
  const key = (roleId: string, operationId: string) => `${roleId}\0${operationId}`;
  const store: DacsWalletSpendRemoteOperationStoreV1 = {
    async load(input) { return values.get(key(input.roleId, input.operationId)); },
    async claim(input) {
      const identity = key(input.roleId, input.operationId);
      const prior = values.get(identity);
      if (prior !== undefined) {
        if (prior.requestHash !== input.requestHash ||
            canonicalize(prior.request) !== canonicalize(input.request)) {
          throw new DacsWalletSpendRemoteError("wallet-spend-authority-operation-conflict");
        }
        return "existing";
      }
      if ((roleOperations.get(input.roleId) ?? 0) >= retention.maximumOperationsPerRole ||
          values.size >= retention.maximumOperations) {
        return "full";
      }
      values.set(identity, {
        requestHash: input.requestHash,
        request: structuredClone(input.request),
      });
      roleOperations.set(input.roleId, (roleOperations.get(input.roleId) ?? 0) + 1);
      return "new";
    },
    async complete(input) {
      const identity = key(input.roleId, input.operationId);
      const prior = values.get(identity);
      if (prior === undefined || prior.requestHash !== input.requestHash) {
        throw new DacsWalletSpendRemoteError("wallet-spend-authority-operation-conflict");
      }
      if (prior.response !== undefined &&
          canonicalize(prior.response) !== canonicalize(input.response)) {
        throw new DacsWalletSpendRemoteError("wallet-spend-authority-operation-conflict");
      }
      values.set(identity, {
        requestHash: input.requestHash,
        request: prior.request,
        response: input.response,
      });
    },
  };
  return Object.freeze(store);
}
