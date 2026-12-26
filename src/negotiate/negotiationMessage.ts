/**
 * One signed message of a price negotiation, in the version-1 channel form of
 * DACS-3 §8.3.3 (CH-7, CH-8). The Standard leaves the content of each message
 * type open, so the five bodies here are defined by this SDK.
 *
 * Nothing in this file holds a private key, signs, stores or sends.
 */
import type { KeyObject } from "node:crypto";

import { COMPONENT_SIGNATURE_ALGORITHMS, isCanonicalBase64Url } from "../artifacts/signaturePredicates.js";
import type { ComponentSignatureAlgorithm, VerificationDecision } from "../artifacts/types.js";
import { baseUnits } from "../canonical/decimal.js";
import { sha256Hex } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import { admitRawJson, RawJsonAdmissionError } from "../canonical/rawJson.js";
import { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
import { signedBytes } from "../crypto/signedBytes.js";
import { DacsError } from "../errors.js";
import { sameCanonicalClaimIdentity } from "../identity/claimReference.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { isRecord } from "../internal/isRecord.js";
import { hash, integer, is, literal, object, oneOf, optional, refine, string } from "../internal/schema.js";

/** CH-8 label of the signed bytes. */
const CHANNEL_MESSAGE_SEPARATOR = "dacs-canonical-channel-message:v1:";
const MAX_MESSAGE_BYTES = 4096;
/** An Ed25519 signature is 64 bytes, so 86 characters of unpadded Base64URL. */
const ED25519_VALUE_LENGTH = 86;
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

export interface NegotiationSignature {
  readonly signatureVersion: "1";
  readonly signer: string;
  readonly algorithm: ComponentSignatureAlgorithm;
  /** Canonical unpadded Base64URL (CORE SIG-6). */
  readonly value: string;
}

export type NegotiationMessage = UnsignedNegotiationMessage & { readonly signature: NegotiationSignature };

/**
 * One party as the caller knows it from its own verified source, never from
 * the message. `null` stands for a key or key type that can't be read now.
 */
export interface NegotiationMember {
  readonly claim: string;
  readonly keyType: ComponentSignatureAlgorithm | null;
  readonly publicKey: Uint8Array | null;
}

const UNREADABLE = "The other side sent a message this app can't read. It was ignored.";
const WRONG_SIGNATURE = "The signature on a message is not right. It was ignored.";

/** Each refusal code with its result and its sentence for the user. */
const REFUSALS = {
  "negotiation.message_too_large": ["error", "The other side sent a message that is too long. It was ignored."],
  "negotiation.message_not_json": ["error", UNREADABLE],
  "negotiation.message_old_form": ["error", "The other side uses an older message form that is no longer accepted."],
  "negotiation.message_version": ["error", "The other side uses a message version this app doesn't know."],
  "negotiation.message_shape": ["error", UNREADABLE],
  "negotiation.message_other_talk": ["fail", "A message from another negotiation arrived here. It was ignored."],
  "negotiation.message_not_member": ["fail", "A message came from someone who isn't part of this negotiation. It was ignored."],
  "negotiation.message_algorithm": ["fail", WRONG_SIGNATURE],
  "negotiation.message_key_unavailable": ["indeterminate", "The sender's key couldn't be checked now, so the message wasn't accepted."],
  "negotiation.message_signature": ["fail", WRONG_SIGNATURE],
  "negotiation.message_type": ["error", "The other side sent a kind of message this app doesn't support."],
  "negotiation.message_body": ["error", "The other side sent an offer or answer with contents this app doesn't accept."],
} as const satisfies Record<string, readonly [Exclude<VerificationDecision, "pass">, string]>;

export type NegotiationMessageCode = keyof typeof REFUSALS;
export const messageCodes = Object.keys(REFUSALS) as readonly NegotiationMessageCode[];

export interface NegotiationRefusal {
  readonly decision: Exclude<VerificationDecision, "pass">;
  readonly code: NegotiationMessageCode;
  /** What the user reads. It holds no text from the message. */
  readonly sentence: string;
}

export type NegotiationReadResult =
  | {
      readonly decision: "pass";
      /** The known fields. Unknown outer fields count in `messageHash` and are left out here, as is an abort's `refs`. */
      readonly message: NegotiationMessage;
      readonly messageHash: string;
      readonly summary: NegotiationSummary;
    }
  | NegotiationRefusal;

/** Thrown when a message can't be built or signed. It names the code only, never a value from the message. */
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
/** Open, because an unknown outer field is no reason to refuse a message (CORE SIG-5). */
const RECEIVED_MESSAGE = object({
  ...OUTER_FIELDS,
  signature: object({
    signatureVersion: literal("1"),
    signer: CLAIM,
    algorithm: oneOf(COMPONENT_SIGNATURE_ALGORITHMS),
    value: refine(isCanonicalBase64Url),
  }),
}, { mode: "open" });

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

/**
 * The finished bytes of a message, returned only when {@link readNegotiationMessage}'s
 * checks pass against the author's own key. Throws {@link NegotiationMessageError}.
 */
export function attachNegotiationSignature(
  unsigned: UnsignedNegotiationMessage,
  signature: NegotiationSignature,
  author: NegotiationMember,
): Uint8Array {
  const { message } = buildNegotiationMessage(unsigned);
  let bytes: Uint8Array;
  try {
    bytes = new TextEncoder().encode(canonicalize({ ...message, signature }));
  } catch {
    throw new NegotiationMessageError("negotiation.message_shape");
  }
  const result = readMessage(bytes, message.channelId, [author]);
  if (result.decision !== "pass") throw new NegotiationMessageError(result.code);
  return bytes;
}

/**
 * Reads one received message. The first check that fails decides, and a
 * refusal changes nothing. `channelId` and `members` come from the caller's own
 * verified state. There is no import of the older form (CH-9 `current-read`).
 */
export function readNegotiationMessage(
  bytes: Uint8Array,
  channelId: string,
  members: readonly [NegotiationMember, NegotiationMember],
): NegotiationReadResult {
  return readMessage(bytes, channelId, members);
}

export function refuse(code: NegotiationMessageCode): NegotiationRefusal {
  const [decision, sentence] = REFUSALS[code];
  return { decision, code, sentence };
}

/** The member's key, or null when it can't be read. This SDK verifies Ed25519 only. */
function readableKey({ keyType, publicKey }: NegotiationMember): KeyObject | null {
  if (keyType !== "ed25519" || !publicKey) return null;
  try {
    return publicKeyFromRaw(publicKey);
  } catch {
    return null;
  }
}

function readMessage(
  bytes: Uint8Array,
  channelId: string,
  members: readonly NegotiationMember[],
): NegotiationReadResult {
  let received: unknown;
  try {
    received = admitRawJson(bytes, { maxBytes: MAX_MESSAGE_BYTES });
  } catch (error) {
    if (!(error instanceof RawJsonAdmissionError)) throw error;
    return refuse(error.code === "BYTE-LIMIT-EXCEEDED" ? "negotiation.message_too_large" : "negotiation.message_not_json");
  }
  if (!isRecord(received)) return refuse("negotiation.message_shape");
  if (!Object.hasOwn(received, "canonicalChannelMessageVersion")) return refuse("negotiation.message_old_form");
  if (received.canonicalChannelMessageVersion !== "1") return refuse("negotiation.message_version");
  if (!is(RECEIVED_MESSAGE, received) || !repliesToEarlier(received) ||
      (received.signature.algorithm === "ed25519" && received.signature.value.length !== ED25519_VALUE_LENGTH)) {
    return refuse("negotiation.message_shape");
  }
  // CH-8 omits `signature` alone; every other received field stays in the hash.
  const { signature, ...unsigned } = received;
  if (unsigned.channelId !== channelId) return refuse("negotiation.message_other_talk");
  const authors = members.filter((member) => sameCanonicalClaimIdentity(member.claim, unsigned.sender));
  const author = authors[0];
  if (signature.signer !== unsigned.sender || author === undefined || authors.length !== 1) {
    return refuse("negotiation.message_not_member");
  }
  if (author.keyType && signature.algorithm !== author.keyType) return refuse("negotiation.message_algorithm");
  const key = readableKey(author);
  if (key === null) return refuse("negotiation.message_key_unavailable");
  const messageHash = sha256Hex(canonicalize(unsigned));
  const signed = signedBytes(CHANNEL_MESSAGE_SEPARATOR, messageHash);
  if (!ed25519Verify(signed, Buffer.from(signature.value, "base64url"), key)) {
    return refuse("negotiation.message_signature");
  }
  if (!is(MESSAGE_TYPE, unsigned.type)) return refuse("negotiation.message_type");
  const known = knownFields(unsigned, unsigned.type);
  if (known === null) return refuse("negotiation.message_body");
  return deepFreeze({ decision: "pass", message: { ...known, signature }, messageHash, summary: summarize(known) });
}
