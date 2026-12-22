import { types as nodeTypes } from "node:util";

import {
  combineWalletSpendEffectFenceV1,
  settlementKey,
  type PayDemPreparedTransfer,
  type PayDemRail,
  type PayDemReconciledSettlement,
  type PayDemSettlementRecoveryContext,
  type DemosTransferObservation,
  type SettleResult,
  type SettlementEffectFence,
  type WalletSpendAuthorityDependenciesV1,
  type WalletSpendAuthorityV1,
  type WalletSpendPolicyV1,
  type WalletSpendRecoveryObservationV1,
  type WalletSpendReservationClaimV1,
  type WalletSpendReservationV1,
  type WalletSpendSettlementObservationV1,
} from "@kynesyslabs/dacs";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import type {
  FixedPricePayDemOrderInput,
  FixedPricePayDemOrderRecord,
  FixedPricePayDemTrackOperation,
  FixedPricePayDemTrackOperationInput,
} from "@kynesyslabs/dacs/commerce";

import {
  createDacsLiveEffectTrackV1,
  type DacsLiveEffectExecutionControlV1,
  type DacsLiveEffectFenceV1,
  type DacsLiveEffectReconciliationV1,
} from "./liveEffects.js";
import {
  loadDacsLiveOrderInputForTrackV1,
  type DacsLiveOrderInputV1,
} from "./orderInput.js";
import { isDacsSdkPreparedPayDemRailV1 } from "./payDemRailCapabilities.js";
import {
  recordUnsentTransfer,
  requireReadableDemBalance,
  unsentTransferProof,
  WALLET_BALANCE_UNAVAILABLE,
} from "./payDemUnreadableBalance.js";
import type { DacsNodeSqliteDatabase } from "./sqlite.js";

const HASH_RE = /^[0-9a-f]{64}$/;
const ADDRESS_RE = /^(?:0[xX])?([0-9a-fA-F]{64})$/;
const INTEGER_RE = /^[1-9][0-9]*$/;
const PREPARED_CHECKPOINT = "pay-dem-prepared-transfer";
const WALLET_POLICY_MISMATCH = "pay-dem-wallet-policy-mismatch";

function exactOwnRecoveryData(
  value: unknown,
  required: readonly string[],
): Readonly<Record<string, unknown>> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      nodeTypes.isProxy(value)) return null;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(value);
    if (keys.length !== required.length ||
        keys.some((key) => typeof key !== "string" || !required.includes(key)) ||
        required.some((key) => !Object.hasOwn(descriptors, key))) return null;
    const captured: Record<string, unknown> = {};
    for (const key of keys as string[]) {
      const descriptor = descriptors[key];
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
        return null;
      }
      captured[key] = descriptor.value;
    }
    return Object.freeze(captured);
  } catch {
    return null;
  }
}

function bindStableRecoveryCapability<T>(source: unknown, name: string): T | null {
  if (source === null || (typeof source !== "object" && typeof source !== "function") ||
      nodeTypes.isProxy(source)) return null;
  try {
    let cursor: object | null = source as object;
    while (cursor !== null) {
      if (nodeTypes.isProxy(cursor)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(cursor, name);
      if (descriptor) {
        if (!("value" in descriptor) || typeof descriptor.value !== "function" ||
            nodeTypes.isProxy(descriptor.value)) return null;
        const capability = descriptor.value as (...args: unknown[]) => unknown;
        return Object.freeze((...args: unknown[]) =>
          Reflect.apply(capability, source, args)) as T;
      }
      cursor = Object.getPrototypeOf(cursor) as object | null;
    }
  } catch {
    return null;
  }
  return null;
}

export interface DacsPayDemBuyerPaymentAuthorityV1 {
  authorityVersion: "1";
  jobId: string;
  phaseIndex: number;
  railId: string;
  railVersion: number;
  railDescriptorHash: string;
  network: "demos";
  payer: string;
  payee: string;
  amountOs: string;
  maxTotalDebitOs: string;
  agreementHash: string;
  termsHash: string;
  payoutBindingHash: string;
}

export interface DacsPayDemBuyerPaymentInputV1
  extends DacsPayDemBuyerPaymentAuthorityV1 {
  paymentInputVersion: "1";
  orderBindingHash: string;
  orderLocalBindingHash: string;
  settlementKey: string;
}

export interface DacsPayDemBuyerPaymentResultV1 {
  paymentResultVersion: "1";
  settlement: Readonly<SettleResult>;
}

/**
 * Authenticated operational handoff from the native DEM buyer to the seller.
 * The seller treats every field except the transaction hash as an asserted
 * binding and independently reconstructs the finalized transfer from Demos.
 */
export interface DacsPayDemPaymentNoticeV1 {
  paymentNoticeVersion: "1";
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>;
  /**
   * Version 1 wire shape. Internal fee accounting is deliberately not added
   * to this already-deployed notice version.
   */
  settlement: Readonly<{
    ok: true;
    txHash: string;
    chainId: "demos";
    payer: string;
    payee: string;
    finality: Readonly<{ model: "bft-final" }>;
    blockNumber: number;
    txRefKind: "demos";
  }>;
}

export type DacsPayDemBuyerChainReconciliationV1 = Readonly<
  | {
      status: "completed";
      settlement: Readonly<PayDemReconciledSettlement & { execution: "executed" }>;
    }
  | { status: "absent"; absenceProofHash: string }
  | { status: "indeterminate"; reasonCode: string; retryAt?: number }
  | { status: "operator-action"; reasonCode: string }
>;

export interface DacsPayDemBuyerPaymentTrackOptionsV1 {
  database: DacsNodeSqliteDatabase;
  workerId: string;
  rail: Readonly<PayDemRail>;
  /** Mandatory wallet/chain-wide authority for every unattended native debit. */
  walletSpendAuthority: Readonly<WalletSpendAuthorityV1>;
  resolveAuthority(input: Readonly<{
    operation: Readonly<FixedPricePayDemTrackOperationInput>;
    retained: Readonly<DacsLiveOrderInputV1<FixedPricePayDemOrderInput>>;
  }>): Promise<Readonly<DacsPayDemBuyerPaymentAuthorityV1>> |
    Readonly<DacsPayDemBuyerPaymentAuthorityV1>;
  /**
   * Return `completed` only when the node's transaction record for the
   * prepared hash shows the transfer executed. A status-index `included`
   * alone is not execution: a node reports it for a transaction whose record
   * `failed`. Every completed settlement must attest
   * `execution: "executed"` after checking a bound confirmed record. The track
   * checks and removes that attestation before storing the settlement or
   * publishing its notice. Missing or other execution evidence stays
   * indeterminate without changing wallet accounting or publishing a notice.
   *
   * This is not only the first reconciliation read. The track also calls
   * `reconcile` each time it replays a payment that has already completed,
   * to re-authenticate the stored settlement, and that replay fence refuses
   * checkpoints. `reconcile` must therefore only read: it must never write a
   * checkpoint or perform any other effect through the fence. A reconciler
   * that writes a checkpoint leaves an already completed payment
   * indeterminate on every replay.
   */
  reconcile(input: Readonly<{
    payment: Readonly<DacsPayDemBuyerPaymentInputV1>;
    prepared?: Readonly<PayDemPreparedTransfer>;
    fence: Readonly<DacsLiveEffectFenceV1>;
  }>): Promise<DacsPayDemBuyerChainReconciliationV1> |
    DacsPayDemBuyerChainReconciliationV1;
  /**
   * Durably queue the authenticated seller notice. Returning means the notice
   * can survive process loss; a peer acknowledgement is not required here.
   */
  publishNotice(input: Readonly<{
    notice: Readonly<DacsPayDemPaymentNoticeV1>;
    fence: Readonly<DacsLiveEffectFenceV1>;
  }>): Promise<void> | void;
  effectLeaseDurationMs?: number;
  retryDelayMs?: number;
}

export interface DacsPayDemWalletSpendRecoveryAuthenticatorOptionsV1 {
  /** Integrity-checked generated buyer effect/checkpoint store. */
  database: DacsNodeSqliteDatabase;
  /** Finalized Demos transfer observer, including the exact prepared hash and nonce. */
  observeDemosTransfer(txHash: string): Promise<DemosTransferObservation>;
}

export class DacsPayDemBuyerPaymentError extends Error {
  override readonly name = "DacsPayDemBuyerPaymentError";

  constructor(readonly reasonCode: string) {
    super(reasonCode);
  }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return (prototype === Object.prototype || prototype === null) &&
      Reflect.ownKeys(value).every((key) => {
        if (typeof key !== "string") return false;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return descriptor !== undefined && descriptor.enumerable && "value" in descriptor;
      });
  } catch {
    return false;
  }
}

function canonicalAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.match(ADDRESS_RE)?.[1]?.toLowerCase() ?? null;
}

function text(value: unknown, maximum = 4_096): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum &&
    value.trim() === value && !value.includes("\0");
}

function safeReason(value: unknown): value is string {
  return typeof value === "string" &&
    /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/.test(value);
}

function exactKeys(
  value: Readonly<Record<string, unknown>>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key));
}

function captureAuthority(
  value: unknown,
  operation: Readonly<FixedPricePayDemTrackOperationInput>,
  rail: Readonly<PayDemRail>,
): Readonly<DacsPayDemBuyerPaymentAuthorityV1> {
  if (!plainObject(value) || !exactKeys(value, [
    "authorityVersion", "jobId", "phaseIndex", "railId", "railVersion",
    "railDescriptorHash", "network", "payer", "payee", "amountOs",
    "maxTotalDebitOs", "agreementHash", "termsHash", "payoutBindingHash",
  ]) || value.authorityVersion !== "1" || value.jobId !== operation.order.jobId ||
      !Number.isSafeInteger(value.phaseIndex) || (value.phaseIndex as number) < 0 ||
      value.railId !== operation.order.protocol.rail.railId ||
      value.railVersion !== operation.order.protocol.rail.railVersion ||
      value.railDescriptorHash !== operation.order.protocol.rail.railDefinitionHash ||
      value.network !== "demos" ||
      typeof value.amountOs !== "string" || !INTEGER_RE.test(value.amountOs) ||
      typeof value.maxTotalDebitOs !== "string" ||
      !INTEGER_RE.test(value.maxTotalDebitOs) ||
      BigInt(value.maxTotalDebitOs) < BigInt(value.amountOs) ||
      typeof value.agreementHash !== "string" || !HASH_RE.test(value.agreementHash) ||
      typeof value.termsHash !== "string" || !HASH_RE.test(value.termsHash) ||
      typeof value.payoutBindingHash !== "string" ||
      !HASH_RE.test(value.payoutBindingHash)) {
    throw new DacsPayDemBuyerPaymentError("pay-dem-payment-authority-invalid");
  }
  const payer = canonicalAddress(value.payer);
  const railPayer = canonicalAddress(rail.address);
  const payee = canonicalAddress(value.payee);
  if (payer === null || payee === null || payer !== railPayer) {
    throw new DacsPayDemBuyerPaymentError("pay-dem-payment-authority-invalid");
  }
  return Object.freeze({
    authorityVersion: "1",
    jobId: value.jobId as string,
    phaseIndex: value.phaseIndex as number,
    railId: value.railId as string,
    railVersion: value.railVersion as number,
    railDescriptorHash: value.railDescriptorHash as string,
    network: "demos",
    payer,
    payee,
    amountOs: value.amountOs,
    maxTotalDebitOs: value.maxTotalDebitOs,
    agreementHash: value.agreementHash,
    termsHash: value.termsHash,
    payoutBindingHash: value.payoutBindingHash,
  });
}

function capturePaymentInput(value: unknown): Readonly<DacsPayDemBuyerPaymentInputV1> {
  if (!plainObject(value) || !exactKeys(value, [
    "authorityVersion", "jobId", "phaseIndex", "railId", "railVersion",
    "railDescriptorHash", "network", "payer", "payee", "amountOs",
    "maxTotalDebitOs", "agreementHash", "termsHash", "payoutBindingHash",
    "paymentInputVersion", "orderBindingHash", "orderLocalBindingHash",
    "settlementKey",
  ]) || value.authorityVersion !== "1" || value.paymentInputVersion !== "1" ||
      typeof value.jobId !== "string" || !Number.isSafeInteger(value.phaseIndex) ||
      (value.phaseIndex as number) < 0 || !text(value.railId) ||
      !Number.isSafeInteger(value.railVersion) || (value.railVersion as number) <= 0 ||
      typeof value.railDescriptorHash !== "string" ||
      !HASH_RE.test(value.railDescriptorHash) || value.network !== "demos" ||
      canonicalAddress(value.payer) !== value.payer ||
      canonicalAddress(value.payee) !== value.payee ||
      typeof value.amountOs !== "string" || !INTEGER_RE.test(value.amountOs) ||
      typeof value.maxTotalDebitOs !== "string" ||
      !INTEGER_RE.test(value.maxTotalDebitOs) ||
      BigInt(value.maxTotalDebitOs) < BigInt(value.amountOs) ||
      [value.agreementHash, value.termsHash, value.payoutBindingHash,
        value.orderBindingHash, value.orderLocalBindingHash]
        .some((hash) => typeof hash !== "string" || !HASH_RE.test(hash)) ||
      value.settlementKey !== settlementKey(
        value.railId,
        value.jobId,
        value.phaseIndex as number,
      )) {
    throw new DacsPayDemBuyerPaymentError("pay-dem-payment-input-invalid");
  }
  return Object.freeze(JSON.parse(canonicalize(value)) as DacsPayDemBuyerPaymentInputV1);
}

function recoveryContext(
  input: Readonly<DacsPayDemBuyerPaymentInputV1>,
): Readonly<PayDemSettlementRecoveryContext> {
  return Object.freeze({
    railId: input.railId,
    jobId: input.jobId,
    phaseIndex: input.phaseIndex,
    settlementKey: input.settlementKey,
    network: input.network,
    payer: input.payer,
    payee: input.payee,
    amountOs: input.amountOs,
  });
}

/**
 * A reservation names the wallet in the policy's own spelling, and recovery
 * keeps the spelling it was stored under. Returns that spelling when it
 * canonically identifies the payer, or null when the policy names another wallet.
 */
function policyWalletSpelling(
  policy: Readonly<WalletSpendPolicyV1>,
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
): string | null {
  return canonicalAddress(policy.wallet) === payment.payer ? policy.wallet : null;
}

function walletReservation(
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
  wallet: string,
): Readonly<WalletSpendReservationV1> {
  const maximumFee = BigInt(payment.maxTotalDebitOs) - BigInt(payment.amountOs);
  return Object.freeze({
    reservationVersion: "1",
    reservationId: `pay-dem:${payment.settlementKey}`,
    jobId: payment.jobId,
    phaseIndex: payment.phaseIndex,
    phase: "pay-dem",
    agreementHash: payment.agreementHash,
    settlementBindingHash: payment.orderLocalBindingHash,
    railId: payment.railId,
    railDefinitionHash: payment.railDescriptorHash,
    wallet,
    chainId: payment.network,
    payee: payment.payee,
    finality: Object.freeze({ model: "bft-final" }),
    debits: Object.freeze([
      Object.freeze({
        asset: "DEM",
        purpose: "service" as const,
        expectedAmount: payment.amountOs,
        maximumAmount: payment.amountOs,
      }),
      ...(maximumFee === 0n ? [] : [Object.freeze({
          asset: "DEM",
          purpose: "network-fee" as const,
          expectedAmount: "0",
          maximumAmount: maximumFee.toString(),
        })]),
    ]),
  });
}

function walletSettlement(
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
  settlement: Readonly<SettleResult>,
): Readonly<WalletSpendSettlementObservationV1> {
  if (settlement.networkFeeOs === undefined) {
    throw new DacsPayDemBuyerPaymentError("pay-dem-network-fee-accounting-missing");
  }
  return Object.freeze({
    disposition: "settled",
    // The recovery authenticator needs the canonical transaction identifier so
    // it can independently re-read the finalized transfer. The reservation and
    // exact debit tuple remain bound by the authority's durable state.
    evidenceHash: settlement.txHash,
    debits: Object.freeze([
      Object.freeze({ asset: "DEM", purpose: "service" as const,
        amount: payment.amountOs }),
      ...(BigInt(payment.maxTotalDebitOs) === BigInt(payment.amountOs)
        ? []
        : [Object.freeze({ asset: "DEM", purpose: "network-fee" as const,
            amount: settlement.networkFeeOs })]),
    ]),
  });
}

function generatedBuyerPaymentEffectId(
  reservation: Readonly<WalletSpendReservationV1>,
): string {
  return sha256Hex(canonicalize({
    localBindingHash: reservation.settlementBindingHash,
    role: "buyer",
    track: "payment",
    roleLocalJob: `dacs-live:buyer:payment:${reservation.jobId}`,
  }));
}

/**
 * Authenticate generated native-DEM wallet recovery against both finalized
 * chain facts and the pre-broadcast checkpoint's exact confirmed fee debit.
 * Missing checkpoints never authenticate absence because actor-local backups
 * can roll back independently of the wallet authority and the Demos chain.
 */
export function createDacsPayDemWalletSpendRecoveryAuthenticatorV1(
  options: Readonly<DacsPayDemWalletSpendRecoveryAuthenticatorOptionsV1>,
): WalletSpendAuthorityDependenciesV1["authenticateRecovery"] {
  const captured = exactOwnRecoveryData(options, [
    "database", "observeDemosTransfer",
  ]);
  const loadEffectInput =
    bindStableRecoveryCapability<DacsNodeSqliteDatabase["loadEffectInput"]>(
      captured?.database,
      "loadEffectInput",
    );
  const loadEffectCheckpoint =
    bindStableRecoveryCapability<DacsNodeSqliteDatabase["loadEffectCheckpoint"]>(
      captured?.database,
      "loadEffectCheckpoint",
    );
  const observeDemosTransfer =
    bindStableRecoveryCapability<
      DacsPayDemWalletSpendRecoveryAuthenticatorOptionsV1["observeDemosTransfer"]
    >(options, "observeDemosTransfer");
  if (!captured || !loadEffectInput || !loadEffectCheckpoint ||
      !observeDemosTransfer) {
    throw new TypeError("pay-dem wallet recovery authenticator options are invalid");
  }
  const database = Object.freeze({ loadEffectInput, loadEffectCheckpoint });

  return Object.freeze(async (
    reservation: Readonly<WalletSpendReservationV1>,
    observation: Readonly<WalletSpendRecoveryObservationV1>,
  ): Promise<boolean> => {
    try {
      const effectId = generatedBuyerPaymentEffectId(reservation);
      const rawPayment = database.loadEffectInput("payment", effectId);
      if (rawPayment === undefined) return false;
      const payment = capturePaymentInput(rawPayment);
      // The stored reservation keeps the spelling it was reserved under; only
      // its canonical identity is checked against the payer.
      if (canonicalAddress(reservation.wallet) !== payment.payer ||
          canonicalize(walletReservation(payment, reservation.wallet)) !==
            canonicalize(reservation)) {
        return false;
      }
      const checkpoint = database.loadEffectCheckpoint(
        "payment",
        effectId,
        PREPARED_CHECKPOINT,
      );
      if (observation.disposition !== "settled") return false;
      if (checkpoint === undefined) return false;
      const prepared = capturePrepared(checkpoint.value, payment);
      if (prepared.txHash !== observation.evidenceHash ||
          prepared.confirmedTotalDebitOs === undefined) {
        return false;
      }
      const chain = await observeDemosTransfer(prepared.txHash);
      if (chain.status !== "included" || chain.execution !== "executed" ||
          typeof chain.nonce !== "number" || !Number.isSafeInteger(chain.nonce) ||
          chain.nonce < 0 || Object.is(chain.nonce, -0) || chain.nonce !== prepared.nonce ||
          chain.txHash !== prepared.txHash ||
          chain.payer !== payment.payer || chain.payee !== reservation.payee ||
          chain.amountOs !== payment.amountOs) {
        return false;
      }
      const networkFeeOs = (
        BigInt(prepared.confirmedTotalDebitOs) - BigInt(payment.amountOs)
      ).toString();
      const expected: WalletSpendSettlementObservationV1 = Object.freeze({
        disposition: "settled",
        evidenceHash: prepared.txHash,
        debits: Object.freeze([
          Object.freeze({
            asset: "DEM",
            purpose: "service" as const,
            amount: payment.amountOs,
          }),
          ...(BigInt(payment.maxTotalDebitOs) === BigInt(payment.amountOs)
            ? []
            : [Object.freeze({
                asset: "DEM",
                purpose: "network-fee" as const,
                amount: networkFeeOs,
              })]),
        ]),
      });
      return canonicalize(expected) === canonicalize(observation);
    } catch {
      return false;
    }
  });
}

function settlementFence(
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
  fence: Readonly<DacsLiveEffectFenceV1>,
): Readonly<SettlementEffectFence> {
  return Object.freeze({
    settlementKey: payment.settlementKey,
    bindingHash: payment.orderLocalBindingHash,
    owner: fence.effectId,
    generation: fence.generation,
    effectIdentity: fence.effectId,
    assertCurrent: () => fence.assertCurrent(),
  });
}

function capturePrepared(
  value: unknown,
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
): Readonly<PayDemPreparedTransfer> {
  if (!plainObject(value) || !exactKeys(value, [
    "txHash", "nonce", "payer", "payee", "amountOs", "network",
    "maxTotalDebitOs", "recovery",
  ], ["denomination", "confirmedTotalDebitOs", "confirmedRecordFeeOs"]) || typeof value.txHash !== "string" ||
      !HASH_RE.test(value.txHash) ||
      !Number.isSafeInteger(value.nonce) || (value.nonce as number) < 0 ||
      value.payer !== payment.payer || value.payee !== payment.payee ||
      value.amountOs !== payment.amountOs ||
      (value.denomination !== undefined && value.denomination !== "os" &&
        value.denomination !== "dem") ||
      value.network !== payment.network ||
      value.maxTotalDebitOs !== payment.maxTotalDebitOs ||
      (value.confirmedTotalDebitOs !== undefined &&
        (typeof value.confirmedTotalDebitOs !== "string" ||
          !INTEGER_RE.test(value.confirmedTotalDebitOs) ||
          BigInt(value.confirmedTotalDebitOs) < BigInt(payment.amountOs) ||
          BigInt(value.confirmedTotalDebitOs) > BigInt(payment.maxTotalDebitOs))) ||
      // The record's declared fee is kept beside the real debit, never alone.
      (value.confirmedRecordFeeOs !== undefined &&
        (value.confirmedTotalDebitOs === undefined ||
          typeof value.confirmedRecordFeeOs !== "string" ||
          !/^(?:0|[1-9][0-9]*)$/.test(value.confirmedRecordFeeOs))) ||
      canonicalize(value.recovery) !== canonicalize(recoveryContext(payment))) {
    throw new DacsPayDemBuyerPaymentError("pay-dem-prepared-transfer-invalid");
  }
  return Object.freeze(JSON.parse(canonicalize(value)) as PayDemPreparedTransfer);
}

function captureSettlement(
  value: unknown,
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
  requireNetworkFee = true,
): Readonly<SettleResult> {
  if (!plainObject(value) || !exactKeys(value, [
    "ok", "txHash", "chainId", "payer", "payee", "finality",
    "blockNumber", "txRefKind", ...(requireNetworkFee ? ["networkFeeOs"] : []),
  ], requireNetworkFee ? ["recordFeeOs"] : ["networkFeeOs", "recordFeeOs"]) ||
      value.ok !== true || typeof value.txHash !== "string" ||
      !HASH_RE.test(value.txHash) || value.chainId !== payment.network ||
      canonicalAddress(value.payer) !== payment.payer ||
      canonicalAddress(value.payee) !== payment.payee ||
      !plainObject(value.finality) || !exactKeys(value.finality, ["model"]) ||
      value.finality.model !== "bft-final" ||
      (Object.hasOwn(value, "networkFeeOs") &&
        (typeof value.networkFeeOs !== "string" ||
          !/^(?:0|[1-9][0-9]*)$/.test(value.networkFeeOs) ||
          BigInt(payment.amountOs) + BigInt(value.networkFeeOs) >
            BigInt(payment.maxTotalDebitOs))) ||
      (Object.hasOwn(value, "recordFeeOs") &&
        (!Object.hasOwn(value, "networkFeeOs") || typeof value.recordFeeOs !== "string" ||
          !/^(?:0|[1-9][0-9]*)$/.test(value.recordFeeOs))) ||
      !Number.isSafeInteger(value.blockNumber) || (value.blockNumber as number) < 0 ||
      value.txRefKind !== "demos") {
    throw new DacsPayDemBuyerPaymentError("pay-dem-settlement-invalid");
  }
  return Object.freeze(JSON.parse(canonicalize({
    ...value,
    payer: payment.payer,
    payee: payment.payee,
  })) as SettleResult);
}

function result(settlement: Readonly<SettleResult>): DacsPayDemBuyerPaymentResultV1 {
  return Object.freeze({ paymentResultVersion: "1", settlement });
}

export function createDacsPayDemPaymentNoticeV1(
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
  settlement: Readonly<SettleResult>,
): Readonly<DacsPayDemPaymentNoticeV1> {
  const capturedPayment = capturePaymentInput(payment);
  // The public v1 notice predates funded wallet accounting and has no fee
  // field on the wire. Internal funded settlement paths still require it.
  const capturedSettlement = captureSettlement(settlement, capturedPayment, false);
  return Object.freeze({
    paymentNoticeVersion: "1",
    payment: capturedPayment,
    settlement: Object.freeze({
      ok: true as const,
      txHash: capturedSettlement.txHash,
      chainId: "demos" as const,
      payer: capturedSettlement.payer,
      payee: capturedSettlement.payee,
      finality: Object.freeze({ model: "bft-final" as const }),
      blockNumber: capturedSettlement.blockNumber!,
      txRefKind: "demos" as const,
    }),
  });
}

export function isDacsPayDemPaymentNoticeV1(
  value: unknown,
): value is Readonly<DacsPayDemPaymentNoticeV1> {
  if (!plainObject(value) || !exactKeys(value, [
    "paymentNoticeVersion", "payment", "settlement",
  ]) || value.paymentNoticeVersion !== "1") return false;
  try {
    const payment = capturePaymentInput(value.payment as DacsPayDemBuyerPaymentInputV1);
    const settlement = value.settlement;
    if (!plainObject(settlement) || !exactKeys(settlement, [
      "ok", "txHash", "chainId", "payer", "payee", "finality",
      "blockNumber", "txRefKind",
    ]) || settlement.ok !== true || typeof settlement.txHash !== "string" ||
        !HASH_RE.test(settlement.txHash) || settlement.chainId !== "demos" ||
        canonicalAddress(settlement.payer) !== payment.payer ||
        canonicalAddress(settlement.payee) !== payment.payee ||
        !plainObject(settlement.finality) ||
        !exactKeys(settlement.finality, ["model"]) ||
        settlement.finality.model !== "bft-final" ||
        !Number.isSafeInteger(settlement.blockNumber) ||
        (settlement.blockNumber as number) < 0 || settlement.txRefKind !== "demos") {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function control(reasonCode: string): DacsLiveEffectExecutionControlV1 {
  return Object.freeze({
    effectControlVersion: "1",
    status: "indeterminate",
    reasonCode,
  });
}

function walletClaimControl(
  claim: Exclude<WalletSpendReservationClaimV1, { status: "reserved" }>,
): DacsLiveEffectExecutionControlV1 {
  if (claim.status === "held" || claim.status === "settled") {
    return control("wallet-spend-reconciliation-required");
  }
  return Object.freeze({
    effectControlVersion: "1" as const,
    status: "operator-action" as const,
    reasonCode: claim.status === "denied"
      ? `wallet-spend-${claim.reason}`
      : `wallet-spend-${claim.status}`,
  });
}

function buyerPaymentEffectId(
  order: Readonly<FixedPricePayDemOrderRecord>,
): string {
  return sha256Hex(canonicalize({
    localBindingHash: order.localBindingHash,
    role: "buyer",
    track: "payment",
    roleLocalJob: order.sdkJobs.payment,
  }));
}

/** Read the exact completed native payment and its retained authority. */
export function loadDacsPayDemBuyerPaymentForOrderV1(
  context: Readonly<{
    role: "buyer" | "seller";
    authority: string;
    peerAuthority: string;
    database: DacsNodeSqliteDatabase;
  }>,
  order: Readonly<FixedPricePayDemOrderRecord>,
): Readonly<{
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>;
  result: Readonly<DacsPayDemBuyerPaymentResultV1>;
}> {
  if (context.role !== "buyer" || order.role !== "buyer" ||
      order.buyer !== context.authority || order.seller !== context.peerAuthority ||
      order.protocol.phase !== "pay-dem") {
    throw new DacsPayDemBuyerPaymentError("pay-dem-buyer-payment-order-mismatch");
  }
  const effectId = buyerPaymentEffectId(order);
  const effect = context.database.loadEffect("payment", effectId);
  const rawInput = context.database.loadEffectInput("payment", effectId);
  if (effect === undefined || effect.state !== "completed" ||
      effect.bindingHash !== order.localBindingHash || effect.result === undefined ||
      rawInput === undefined) {
    throw new DacsPayDemBuyerPaymentError("pay-dem-buyer-payment-result-pending");
  }
  const payment = capturePaymentInput(rawInput);
  const rawResult = effect.result;
  if (!plainObject(rawResult) || !exactKeys(rawResult, [
    "paymentResultVersion", "settlement",
  ]) || rawResult.paymentResultVersion !== "1") {
    throw new DacsPayDemBuyerPaymentError("pay-dem-buyer-payment-result-invalid");
  }
  const settlement = captureSettlement(rawResult.settlement, payment);
  if (payment.jobId !== order.jobId ||
      payment.orderBindingHash !== order.bindingHash ||
      payment.orderLocalBindingHash !== order.localBindingHash ||
      payment.railId !== order.protocol.rail.railId ||
      payment.railVersion !== order.protocol.rail.railVersion) {
    throw new DacsPayDemBuyerPaymentError("pay-dem-buyer-payment-result-corrupt");
  }
  return Object.freeze({ payment, result: result(settlement) });
}

function captureChainReconciliation(
  value: unknown,
  payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
): Readonly<DacsLiveEffectReconciliationV1<DacsPayDemBuyerPaymentResultV1>> {
  if (!plainObject(value) || typeof value.status !== "string") {
    throw new DacsPayDemBuyerPaymentError("pay-dem-reconciliation-invalid");
  }
  if (value.status === "completed" && exactKeys(value, ["status", "settlement"])) {
    const raw = value.settlement;
    if (!plainObject(raw) || raw.amountOs !== payment.amountOs) {
      throw new DacsPayDemBuyerPaymentError("pay-dem-reconciliation-invalid");
    }
    if (raw.execution !== undefined && raw.execution !== "executed") {
      throw new DacsPayDemBuyerPaymentError("pay-dem-reconciliation-invalid");
    }
    const settlement = { ...raw };
    delete settlement.amountOs;
    delete settlement.execution;
    const captured = captureSettlement(settlement, payment);
    if (raw.execution === undefined) {
      return Object.freeze({ status: "indeterminate",
        reasonCode: "pay-dem-chain-execution-unconfirmed" });
    }
    return Object.freeze({ status: "completed", result: result(captured) });
  }
  if (value.status === "absent" && exactKeys(value, ["status", "absenceProofHash"]) &&
      typeof value.absenceProofHash === "string" && HASH_RE.test(value.absenceProofHash)) {
    return Object.freeze({ status: "absent", absenceProofHash: value.absenceProofHash });
  }
  if (value.status === "indeterminate" &&
      exactKeys(value, ["status", "reasonCode"], ["retryAt"]) &&
      safeReason(value.reasonCode) && (value.retryAt === undefined ||
        (Number.isSafeInteger(value.retryAt) && (value.retryAt as number) >= 0))) {
    return Object.freeze({
      status: "indeterminate",
      reasonCode: value.reasonCode,
      ...(value.retryAt === undefined ? {} : { retryAt: value.retryAt as number }),
    });
  }
  if (value.status === "operator-action" &&
      exactKeys(value, ["status", "reasonCode"]) && safeReason(value.reasonCode)) {
    return Object.freeze({ status: "operator-action", reasonCode: value.reasonCode });
  }
  throw new DacsPayDemBuyerPaymentError("pay-dem-reconciliation-invalid");
}

/**
 * Compose native DEM settlement into the buyer coordinator. The SQLite outer
 * effect is the sole execution grant; the signed hash/nonce checkpoint commits
 * before broadcast, and every ambiguous restart enters read-only reconciliation.
 */
export function createDacsPayDemBuyerPaymentTrackV1(
  options: Readonly<DacsPayDemBuyerPaymentTrackOptionsV1>,
): FixedPricePayDemTrackOperation {
  if (!plainObject(options) || !text(options.workerId) ||
      !plainObject(options.rail) || typeof options.rail.settle !== "function" ||
      canonicalAddress(options.rail.address) === null ||
      !plainObject(options.walletSpendAuthority) ||
      typeof options.walletSpendAuthority.reserve !== "function" ||
      typeof options.walletSpendAuthority.reconcile !== "function" ||
      typeof options.resolveAuthority !== "function" ||
      typeof options.reconcile !== "function" ||
      typeof options.publishNotice !== "function" ||
      options.database.metadata.mode !== "live-demos" ||
      options.database.metadata.role !== "buyer") {
    throw new TypeError("pay-dem buyer payment track options are invalid");
  }
  const database = options.database;
  const rail = options.rail;
  const walletSpendAuthority = options.walletSpendAuthority;
  const deferWalletReservationUntilPrepared = isDacsSdkPreparedPayDemRailV1(rail);

  const readChain = async (
    payment: Readonly<DacsPayDemBuyerPaymentInputV1>,
    fence: Readonly<DacsLiveEffectFenceV1>,
  ) => {
    const checkpoint = database.loadEffectCheckpoint(
      "payment",
      fence.effectId,
      PREPARED_CHECKPOINT,
    );
    const prepared = checkpoint === undefined
      ? undefined
      : capturePrepared(checkpoint.value, payment);
    return captureChainReconciliation(
      await options.reconcile({
        payment,
        ...(prepared === undefined ? {} : { prepared }),
        fence,
      }),
      payment,
    );
  };

  return createDacsLiveEffectTrackV1<
    DacsPayDemBuyerPaymentInputV1,
    DacsPayDemBuyerPaymentResultV1,
    FixedPricePayDemTrackOperationInput
  >({
    database,
    kind: "payment",
    role: "buyer",
    track: "payment",
    workerId: options.workerId,
    rebuildInputForRetry: true,
    async buildInput(operation) {
      const retained = loadDacsLiveOrderInputForTrackV1(operation, database);
      const authority = captureAuthority(
        await options.resolveAuthority({ operation, retained }),
        operation,
        rail,
      );
      await requireReadableDemBalance(walletSpendAuthority);
      return capturePaymentInput({
        ...authority,
        paymentInputVersion: "1",
        orderBindingHash: operation.order.bindingHash,
        orderLocalBindingHash: operation.order.localBindingHash,
        settlementKey: settlementKey(
          authority.railId,
          authority.jobId,
          authority.phaseIndex,
        ),
      });
    },
    adapter: {
      async execute({ input, fence }) {
        const payment = capturePaymentInput(input);
        await fence.assertCurrent();
        const wallet = policyWalletSpelling(walletSpendAuthority.policy, payment);
        if (wallet === null) return control(WALLET_POLICY_MISMATCH);
        const reservation = walletReservation(payment, wallet);
        let claim: Extract<WalletSpendReservationClaimV1, { status: "reserved" }> |
          undefined;
        let claimFailure: DacsLiveEffectExecutionControlV1 | undefined;
        let balanceUnavailable = false;
        let preparedHash: string | undefined;
        // The rail type makes the pre-broadcast hook optional. A failure is
        // named "before broadcast" only when the hook was entered and did not
        // pass; a rail that skipped the hook may already have broadcast.
        let broadcastHookEntered = false;
        let broadcastReleased = false;
        let reserveFailed = false;
        const reserveWallet = async (): Promise<NonNullable<typeof claim>> => {
          if (claim !== undefined) return claim;
          let next: WalletSpendReservationClaimV1;
          try {
            next = await walletSpendAuthority.reserve(reservation);
          } catch (error) {
            reserveFailed = true;
            throw error;
          }
          if (next.status !== "reserved") {
            claimFailure = walletClaimControl(next);
            balanceUnavailable = next.status === "denied" && next.reason === "balance-unavailable";
            throw new DacsPayDemBuyerPaymentError(
              "pay-dem-wallet-reservation-unavailable",
            );
          }
          claim = next;
          return next;
        };
        if (!deferWalletReservationUntilPrepared) {
          try {
            await reserveWallet();
          } catch {
            return claimFailure ?? control("pay-dem-wallet-reservation-unavailable");
          }
        }
        let settlement: Readonly<SettleResult>;
        try {
          let preparedNonce: number | undefined;
          let beginEffect: Promise<void> | undefined;
          const beginPreparedEffect = async (): Promise<void> => {
            if (preparedNonce === undefined) {
              throw new DacsPayDemBuyerPaymentError(
                "pay-dem-prepared-transfer-checkpoint-missing",
              );
            }
            const reserved = await reserveWallet();
            // A hold that plans a nonce may only be paid by a transfer signed with that nonce.
            const planned = reserved.permit.plannedTransferNonce;
            if (planned !== undefined && planned !== preparedNonce) {
              throw new DacsPayDemBuyerPaymentError("pay-dem-planned-nonce-mismatch");
            }
            beginEffect ??= reserved.permit.beginEffect();
            await beginEffect;
          };
          const actorEffectFence = settlementFence(payment, fence);
          const railEffectFence = deferWalletReservationUntilPrepared
            ? Object.freeze({
                ...actorEffectFence,
                async assertCurrent(): Promise<void> {
                  await actorEffectFence.assertCurrent();
                  if (claim === undefined) {
                    // The core rail asserts once before preparing a transfer.
                    // Deferred reservation is safe there only while no
                    // prepared checkpoint exists; the mandatory pre-broadcast
                    // hook acquires and begins the wallet effect later.
                    if (preparedNonce === undefined) return;
                    throw new DacsPayDemBuyerPaymentError(
                      "pay-dem-wallet-reservation-missing",
                    );
                  }
                  if (beginEffect === undefined) {
                    throw new DacsPayDemBuyerPaymentError(
                      "pay-dem-wallet-effect-not-begun",
                    );
                  }
                  await beginEffect;
                  await claim.permit.assertCurrent();
                },
              })
            : combineWalletSpendEffectFenceV1(actorEffectFence, claim!.permit);
          const raw = await rail.settle({
            recipient: payment.payee,
            amount: payment.amountOs,
            maxTotalDebitOs: payment.maxTotalDebitOs,
            network: payment.network,
            recovery: recoveryContext(payment),
            journalPreparedTransfer: async (rawPrepared) => {
              const captured = capturePrepared(rawPrepared, payment);
              await fence.checkpoint(PREPARED_CHECKPOINT, captured);
              preparedNonce = captured.nonce;
              preparedHash = captured.txHash;
            },
            assertCurrentBeforeBroadcast: async () => {
              broadcastHookEntered = true;
              await beginPreparedEffect();
              await fence.assertCurrent();
              broadcastReleased = true;
            },
          }, railEffectFence);
          if (beginEffect === undefined) {
            throw new DacsPayDemBuyerPaymentError(
              "pay-dem-pre-broadcast-fence-not-invoked",
            );
          }
          await beginEffect;
          if (!plainObject(raw) || raw.execution !== "executed") {
            throw new DacsPayDemBuyerPaymentError("pay-dem-chain-execution-unconfirmed");
          }
          const { execution: _execution, message: _message, ...settlementData } = raw;
          settlement = captureSettlement(settlementData, payment);
          await claim!.permit.settle(walletSettlement(payment, settlement));
          await options.publishNotice({
            notice: createDacsPayDemPaymentNoticeV1(payment, settlement),
            fence,
          });
        } catch {
          if (balanceUnavailable && claim === undefined && preparedHash !== undefined) {
            // Without a hold the pre-broadcast hook never passed, so this signed
            // transfer was not sent. Reconciliation drops it and the purchase retries.
            await recordUnsentTransfer(fence, preparedHash);
            return control(WALLET_BALANCE_UNAVAILABLE);
          }
          if (claimFailure !== undefined) return claimFailure;
          // Still indeterminate either way: a prepared checkpoint may exist and
          // only reconciliation can retire it. The reason says how far it got.
          if (!broadcastHookEntered || broadcastReleased) {
            return control("pay-dem-settlement-ambiguous");
          }
          return control(reserveFailed
            ? "pay-dem-wallet-reservation-failed"
            : "pay-dem-stopped-before-broadcast");
        }
        return result(settlement);
      },
      async reconcile({ input, fence }) {
        const payment = capturePaymentInput(input);
        const wallet = policyWalletSpelling(walletSpendAuthority.policy, payment);
        if (wallet === null) {
          return Object.freeze({
            status: "operator-action" as const,
            reasonCode: WALLET_POLICY_MISMATCH,
          });
        }
        const unsentProof = unsentTransferProof(database, fence.effectId, PREPARED_CHECKPOINT);
        if (unsentProof !== undefined) {
          // No hold was granted either, so there is none to release.
          return Object.freeze({ status: "absent" as const, absenceProofHash: unsentProof });
        }
        const captured = await readChain(payment, fence);
        const reservation = walletReservation(payment, wallet);
        if (captured.status === "completed") {
          try {
            await walletSpendAuthority.reconcile(
              reservation,
              walletSettlement(payment, captured.result.settlement),
            );
            await options.publishNotice({
              notice: createDacsPayDemPaymentNoticeV1(
                payment,
                captured.result.settlement,
              ),
              fence,
            });
          } catch {
            return Object.freeze({
              status: "indeterminate" as const,
              reasonCode: "pay-dem-payment-notice-pending",
            });
          }
        }
        if (captured.status === "absent") {
          await walletSpendAuthority.reconcile(reservation, Object.freeze({
            disposition: "terminal-absent",
            evidenceHash: captured.absenceProofHash,
          }));
        }
        return captured;
      },
      // A completed payment is read from the node again before it is reported.
      // This only reads: no wallet accounting and no notice. The payment is
      // already recorded as made, so a read that shows no transfer is not proof
      // the transfer never happened: it stays unconfirmed and is read again.
      async reauthenticate({ input, fence }) {
        const captured = await readChain(capturePaymentInput(input), fence);
        return captured.status === "absent"
          ? Object.freeze({
              status: "indeterminate" as const,
              reasonCode: "pay-dem-recorded-transfer-unconfirmed",
            })
          : captured;
      },
    },
    projectResult(value) {
      const settlement = value.settlement;
      if (value.paymentResultVersion !== "1" || !plainObject(settlement) ||
          settlement.ok !== true || !HASH_RE.test(settlement.txHash) ||
          settlement.chainId !== "demos" ||
          canonicalAddress(settlement.payer) === null ||
          canonicalAddress(settlement.payee) === null ||
          !plainObject(settlement.finality) ||
          settlement.finality.model !== "bft-final" ||
          !Number.isSafeInteger(settlement.blockNumber) ||
          (settlement.blockNumber as number) < 0 ||
          settlement.txRefKind !== "demos") {
        throw new DacsPayDemBuyerPaymentError("pay-dem-payment-result-invalid");
      }
      return {
        reference: `demos:${settlement.txHash}:${settlement.blockNumber}`,
        authenticationHash: settlement.txHash,
      };
    },
    ...(options.effectLeaseDurationMs === undefined
      ? {}
      : { leaseDurationMs: options.effectLeaseDurationMs }),
    ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
  });
}
