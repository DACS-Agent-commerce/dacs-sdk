/**
 * One signed message of a price negotiation, in the version-1 channel form of
 * DACS-3 §8.3.3 (CH-7, CH-8). The Standard leaves the content of each message
 * type open, so the five bodies here are defined by this SDK.
 *
 * Nothing in this file holds a private key, signs, stores or sends.
 */
import { baseUnits } from "../canonical/decimal.js";
import { sha256Hex } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import { signedBytes } from "../crypto/signedBytes.js";
import { DacsError } from "../errors.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { hash, integer, is, literal, object, oneOf, optional, refine, string } from "../internal/schema.js";

/** CH-8 label of the signed bytes. */
const CHANNEL_MESSAGE_SEPARATOR = "dacs-canonical-channel-message:v1:";
/** 1 DEM = 10^9 OS (DACS-4 §9.5.9). */
const DEM_DECIMALS = 9;
/** Minimal-digit decimal (CD-1), at most 18 digits before and 9 after the point. */
const AMOUNT = /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/;

const REJECT_REASONS = ["price-not-accepted", "item-unavailable", "not-now", "other"] as const;
const ABORT_REASONS = ["withdrawn", "timeout", "stopped", "technical-problem", "other"] as const;

export interface NegotiationPrice {
  readonly amount: string;
  readonly currency: "DEM";
}

export type NegotiationRejectReason = (typeof REJECT_REASONS)[number];
export type NegotiationAbortReason = (typeof ABORT_REASONS)[number];

interface PriceBody { readonly price: NegotiationPrice }
interface Reply { readonly repliesTo: number }

/** What each type carries. `accept` repeats the price, so its author signs the amount itself. */
type NegotiationContents =
  | { readonly type: "offer"; readonly body: PriceBody; readonly refs?: undefined }
  | { readonly type: "counter" | "accept"; readonly body: PriceBody; readonly refs: Reply }
  | { readonly type: "reject"; readonly body: { readonly reason: NegotiationRejectReason }; readonly refs: Reply }
  | { readonly type: "abort"; readonly body: { readonly reason: NegotiationAbortReason }; readonly refs?: undefined };

export type UnsignedNegotiationMessage = NegotiationContents & {
  readonly canonicalChannelMessageVersion: "1";
  /** 64 lowercase hex characters. */
  readonly channelId: string;
  readonly sequence: number;
  /** `did:demos:agent:<64 lowercase hex>`. */
  readonly sender: string;
  /** Unix milliseconds, for logs only. It never decides whether a message is on time. */
  readonly sentAt: number;
};

/** What a screen shows of a message: only checked numbers and words from closed lists. */
export interface NegotiationSummary {
  readonly type: UnsignedNegotiationMessage["type"];
  readonly amount?: string;
  readonly currency?: "DEM";
  readonly reason?: NegotiationRejectReason | NegotiationAbortReason;
  readonly repliesTo?: number;
}

export interface NegotiationDraft {
  readonly message: UnsignedNegotiationMessage;
  /** CH-8 hash: lowercase hex of `sha256(JCS(message without signature))`. */
  readonly messageHash: string;
  /** What the author signs. */
  readonly signedBytes: Uint8Array;
  readonly summary: NegotiationSummary;
}

export type NegotiationMessageCode =
  | "negotiation.message_shape"
  | "negotiation.message_type"
  | "negotiation.message_body";

/** Thrown when a message can't be built. It names the code only, never a value from the message. */
export class NegotiationMessageError extends DacsError {
  constructor(override readonly code: NegotiationMessageCode) {
    super(`negotiation message refused: ${code}`);
    this.name = "NegotiationMessageError";
  }
}

const isAmount = (value: unknown): value is string =>
  typeof value === "string" && AMOUNT.test(value) && baseUnits(value, DEM_DECIMALS) !== "0";

const PRICE_BODY = object({ price: object({ amount: refine(isAmount), currency: literal("DEM") }) });

/** Per type: its body, and whether `refs.repliesTo` is required, refused or ignored. */
const CONTENTS = {
  offer: { body: PRICE_BODY, reply: "refused" },
  counter: { body: PRICE_BODY, reply: "required" },
  accept: { body: PRICE_BODY, reply: "required" },
  reject: { body: object({ reason: oneOf(REJECT_REASONS) }), reply: "required" },
  abort: { body: object({ reason: oneOf(ABORT_REASONS) }), reply: "ignored" },
} as const;

const MESSAGE_TYPE = oneOf(["offer", "counter", "accept", "reject", "abort"]);

const CLAIM = string({ pattern: /^did:demos:agent:[0-9a-f]{64}$/ });
const OUTER_FIELDS = {
  channelId: hash(),
  sequence: integer({ min: 1 }),
  sender: CLAIM,
  sentAt: integer({ min: 0 }),
  type: string(),
  body: refine((value) => value !== undefined),
  refs: optional(object({ repliesTo: integer({ min: 1 }) })),
};
const UNSIGNED_MESSAGE = object({ canonicalChannelMessageVersion: literal("1"), ...OUTER_FIELDS });

interface OuterFields {
  readonly channelId: string;
  readonly sequence: number;
  readonly sender: string;
  readonly sentAt: number;
  readonly type: string;
  readonly body: unknown;
  readonly refs?: Reply | undefined;
}

const repliesToEarlier = ({ sequence, refs }: OuterFields): boolean =>
  refs === undefined || refs.repliesTo < sequence;

/** The known fields of a message whose contents fit its type, or null. An ignored `refs` is left out. */
function knownFields(
  { channelId, sequence, sender, sentAt, body, refs }: OuterFields,
  type: UnsignedNegotiationMessage["type"],
): UnsignedNegotiationMessage | null {
  const contents = CONTENTS[type];
  if (!is<unknown>(contents.body, body)) return null;
  if (contents.reply !== "ignored" && (contents.reply === "required") !== (refs !== undefined)) return null;
  return {
    canonicalChannelMessageVersion: "1", channelId, sequence, sender, sentAt, type, body,
    ...(contents.reply === "required" ? { refs } : {}),
  } as UnsignedNegotiationMessage;
}

function summarize({ type, body, refs }: UnsignedNegotiationMessage): NegotiationSummary {
  return {
    type,
    ...("price" in body ? body.price : { reason: body.reason }),
    ...(refs === undefined ? {} : { repliesTo: refs.repliesTo }),
  };
}

/**
 * Checks the fields of a new message and returns it with its hash, the bytes
 * its author signs, and the summary to show before signing. All four come from
 * one copy of the fields. Throws {@link NegotiationMessageError}.
 */
export function buildNegotiationMessage(fields: UnsignedNegotiationMessage): NegotiationDraft {
  let text: string;
  try {
    text = canonicalize(fields);
  } catch {
    throw new NegotiationMessageError("negotiation.message_shape");
  }
  const copy: unknown = JSON.parse(text);
  if (!is(UNSIGNED_MESSAGE, copy) || !repliesToEarlier(copy)) {
    throw new NegotiationMessageError("negotiation.message_shape");
  }
  if (!is(MESSAGE_TYPE, copy.type)) throw new NegotiationMessageError("negotiation.message_type");
  const message = knownFields(copy, copy.type);
  if (message === null || (message.type === "abort" && copy.refs !== undefined)) {
    throw new NegotiationMessageError("negotiation.message_body");
  }
  const messageHash = sha256Hex(text);
  return deepFreeze({
    message,
    messageHash,
    signedBytes: signedBytes(CHANNEL_MESSAGE_SEPARATOR, messageHash),
    summary: summarize(message),
  });
}
