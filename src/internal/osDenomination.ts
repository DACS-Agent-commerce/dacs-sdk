/**
 * Enforces that transaction signing proceeds only when the target node reports
 * `forks.osDenomination.activated === true` and signed amounts, fees and balance
 * edits use canonical decimal OS text.
 */
import { DacsError, type FaultCategory } from "../errors.js";
import { isRecord } from "./isRecord.js";

/** Refusal code when the node does not report the OS denomination fork active or signed amounts are not canonical OS text. */
export const OS_DENOMINATION_REQUIRED = "os_denomination_required" as const;

/** Canonical non-negative integer decimal OS string (no leading zeros, signs or whitespace). */
export const OS_AMOUNT_TEXT = /^(?:0|[1-9][0-9]*)$/;

/** Refusal thrown when OS text denomination is not active or signed amounts are not canonical OS text. */
export class OsDenominationRequiredError extends DacsError {
  override readonly code = OS_DENOMINATION_REQUIRED;

  constructor(
    message: string,
    options?: { cause?: unknown; category?: FaultCategory },
  ) {
    super(message, {
      ...(options?.cause === undefined ? {} : { cause: options.cause }),
      category: options?.category ?? "substrate",
    });
    this.name = "OsDenominationRequiredError";
  }
}

export type OsDenominationErrorFactory = (message: string, cause?: unknown) => Error;

export type DemosNodeCall = (
  message: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

const defaultError: OsDenominationErrorFactory = (message, cause) =>
  new OsDenominationRequiredError(message, cause === undefined ? undefined : { cause });

const isNodeCallErrorAnswer = (value: unknown): boolean =>
  isRecord(value) &&
  ((typeof value.result === "number" && value.result !== 200) ||
    Object.hasOwn(value, "error"));

/** True when `value` is canonical non-negative decimal OS text. */
export const isCanonicalOsText = (value: unknown): value is string =>
  typeof value === "string" && OS_AMOUNT_TEXT.test(value);

/** True only when a `getNetworkInfo` reply explicitly reports `forks.osDenomination.activated === true`. */
export const isOsDenominationActive = (info: unknown): boolean =>
  isRecord(info) &&
  isRecord(info.forks) &&
  isRecord(info.forks.osDenomination) &&
  info.forks.osDenomination.activated === true;

export type OsDenominationStage = "before-sign" | "signed-unsaved" | "after-confirm";

const stageSuffix = (stage: OsDenominationStage): string =>
  stage === "before-sign"
    ? "; nothing was signed"
    : stage === "signed-unsaved"
      ? "; a transaction was signed and nothing was saved or sent"
      : "";

/**
 * Throws `os_denomination_required` unless `info` reports `forks.osDenomination.activated === true`.
 * Uses `errorFactory(message, cause)` when supplied so callers keep their own error class.
 */
export function assertOsDenominationActive<T>(
  info: T,
  {
    errorFactory = defaultError,
    cause,
    stage = "before-sign",
  }: { errorFactory?: OsDenominationErrorFactory; cause?: unknown; stage?: OsDenominationStage } = {},
): T {
  if (!isOsDenominationActive(info)) {
    throw errorFactory(
      `the node does not report the OS denomination fork as active${stageSuffix(stage)}`,
      cause,
    );
  }
  return info;
}

/**
 * Awaits `readNetworkInfo()` and verifies `forks.osDenomination.activated === true`.
 * Any error, timeout, missing field, malformed value or `false` flag rejects with
 * `os_denomination_required`, keeping the original error as `cause`.
 */
export async function requireOsDenominationActive<T>(
  readNetworkInfo: () => Promise<T> | T,
  {
    errorFactory = defaultError,
    stage = "before-sign",
  }: { errorFactory?: OsDenominationErrorFactory; stage?: OsDenominationStage } = {},
): Promise<T> {
  let info: T;
  try {
    info = await readNetworkInfo();
  } catch (cause) {
    throw errorFactory(
      `the node could not confirm that the OS denomination fork is active${stageSuffix(stage)}`,
      cause,
    );
  }
  return assertOsDenominationActive(info, { errorFactory, stage });
}

/**
 * Queries `nodeCall("getNetworkInfo", {})` directly on each call (bypassing any
 * SDK cache) and verifies `forks.osDenomination.activated === true`. Any error,
 * timeout, error answer, missing field, malformed value or `false` flag rejects
 * with `os_denomination_required`, keeping any thrown cause.
 */
export async function readOsActiveNetworkInfo(
  nodeCall: DemosNodeCall,
  {
    errorFactory = defaultError,
    snapshot,
    stage = "before-sign",
  }: {
    errorFactory?: OsDenominationErrorFactory;
    snapshot?: (value: unknown) => unknown;
    stage?: OsDenominationStage;
  } = {},
): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await nodeCall("getNetworkInfo", {});
    if (snapshot) raw = snapshot(raw);
  } catch (cause) {
    throw errorFactory(
      `the node could not confirm that the OS denomination fork is active${stageSuffix(stage)}`,
      cause,
    );
  }
  if (isNodeCallErrorAnswer(raw)) {
    throw errorFactory(
      `the node could not confirm that the OS denomination fork is active${stageSuffix(stage)}`,
    );
  }
  return assertOsDenominationActive(raw, { errorFactory, stage }) as Record<string, unknown>;
}

/**
 * True only when finalized transaction `content` carries canonical decimal OS text
 * for `amount`, all three `transaction_fee` components (`network_fee`, `rpc_fee`,
 * `additional_fee`), and every `balance` edit in `gcr_edits`.
 */
export function hasCanonicalOsSignedContent(content: unknown): boolean {
  if (!isRecord(content) || !isCanonicalOsText(content.amount)) return false;
  const fee = content.transaction_fee;
  if (
    !isRecord(fee) ||
    !isCanonicalOsText(fee.network_fee) ||
    !isCanonicalOsText(fee.rpc_fee) ||
    !isCanonicalOsText(fee.additional_fee)
  ) {
    return false;
  }
  if (!Array.isArray(content.gcr_edits)) return false;
  return content.gcr_edits.every(
    (edit) => isRecord(edit) && (edit.type !== "balance" || isCanonicalOsText(edit.amount)),
  );
}

/**
 * Throws `os_denomination_required` unless finalized transaction `content` carries
 * canonical decimal OS text for its amount, fees and balance edits.
 */
export function assertCanonicalOsSignedContent(
  content: unknown,
  { errorFactory = defaultError }: { errorFactory?: OsDenominationErrorFactory } = {},
): void {
  if (!hasCanonicalOsSignedContent(content)) {
    throw errorFactory(
      "signed transaction amounts, fees and balance edits must be canonical decimal OS text; nothing was signed",
    );
  }
}

/**
 * Throws `os_denomination_required` when any present amount, native send payload
 * amount, transaction fee component, or balance edit on `content` is not canonical
 * decimal OS text.
 */
export function assertPresentOsTextFields(
  content: unknown,
  { errorFactory = defaultError }: { errorFactory?: OsDenominationErrorFactory } = {},
): void {
  const afterSign = "a transaction was signed and nothing was saved or sent";
  if (!isRecord(content)) {
    throw errorFactory(
      `signed transaction amounts, fees and balance edits must be canonical decimal OS text; ${afterSign}`,
    );
  }
  if (content.amount !== undefined && !isCanonicalOsText(content.amount)) {
    throw errorFactory(
      `signed transaction amount must be canonical decimal OS text; ${afterSign}`,
    );
  }
  if (
    Array.isArray(content.data) &&
    content.data.length === 2 &&
    content.data[0] === "native" &&
    isRecord(content.data[1]) &&
    content.data[1].nativeOperation === "send" &&
    Array.isArray(content.data[1].args) &&
    content.data[1].args.length === 2 &&
    !isCanonicalOsText(content.data[1].args[1])
  ) {
    throw errorFactory(
      `signed native transfer amount must be canonical decimal OS text; ${afterSign}`,
    );
  }
  if (content.transaction_fee !== undefined) {
    const fee = content.transaction_fee;
    if (
      !isRecord(fee) ||
      !isCanonicalOsText(fee.network_fee) ||
      !isCanonicalOsText(fee.rpc_fee) ||
      !isCanonicalOsText(fee.additional_fee)
    ) {
      throw errorFactory(
        `signed transaction fees must be canonical decimal OS text; ${afterSign}`,
      );
    }
  }
  if (content.gcr_edits !== undefined) {
    if (
      !Array.isArray(content.gcr_edits) ||
      !content.gcr_edits.every(
        (edit) => isRecord(edit) && (edit.type !== "balance" || isCanonicalOsText(edit.amount)),
      )
    ) {
      throw errorFactory(
        `signed balance edits must be canonical decimal OS text; ${afterSign}`,
      );
    }
  }
}
