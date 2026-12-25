import { types as nodeTypes } from "node:util";

import type {
  AttestationRef,
  ListingPin,
  PriceTerm,
  PricingSpec,
  VerificationDecision,
} from "../artifacts/types.js";
import {
  isAttestationRef,
  isIdentityBundle,
  isListing,
} from "../artifacts/validators.js";
import {
  canonicalize,
  canonicalizeDecimal,
  contentHash,
  sha256Hex,
} from "../canonical/index.js";
import {
  snapshotCanonicalJson,
  snapshotCanonicalJsonRead,
} from "../canonical/snapshot.js";
import { DacsError } from "../errors.js";
import { identityBundleHash } from "../identity/bundle.js";
import { sameCanonicalClaimIdentity } from "../identity/claimReference.js";
import { parseDemosAgentClaimReference } from "../identity/demos.js";
import type { ChannelMessageAdmissionFailure } from "./channel.js";
import {
  deriveMeteredPriceTerm,
  type FixedPricePartyInput,
  type MeteredQuantityInput,
  type VerifiedListingInput,
} from "./fixedPrice.js";
import { requireCanonicalJobId } from "./jobId.js";
import { negotiationChannelId } from "./negotiationId.js";
import {
  readNegotiationMessage,
  type NegotiationMember,
  type NegotiationRefusal,
  type UnsignedNegotiationMessage,
} from "./negotiationMessage.js";
import {
  nothingHappened,
  refuseTurn,
  type NegotiationTurnCode,
  type NegotiationTurnRefusal,
} from "./negotiationRefusals.js";
import { deepFreeze } from "../internal/deepFreeze.js";

/** What this SDK negotiates: the buyer starts, 2 to 4 turns, 1 minute to 4 hours per turn. */
const MAX_TURNS = 4;
const MIN_TIMEOUT_SEC = 60;
const MAX_TIMEOUT_SEC = 14_400;

export type RfqPricing = Extract<
  PricingSpec,
  { kind: "negotiable" | "metered" }
>;

export type RfqPartyInput = FixedPricePartyInput;

export interface RfqPriceBand {
  minimum: PriceTerm;
  maximum: PriceTerm;
}

export interface RfqProposal {
  rfqProposalVersion: "1";
  price: PriceTerm;
  meteredQuantity?: MeteredQuantityInput;
}

export interface RfqProposalBody {
  rfqBodyVersion: "1";
  proposal: RfqProposal;
}

export interface RfqAcceptBody {
  rfqBodyVersion: "1";
  acceptedSequence: number;
}

export interface RfqTerminalBody {
  rfqBodyVersion: "1";
  reason?: string;
}

export type RfqTurnBody = RfqProposalBody | RfqAcceptBody | RfqTerminalBody;

export interface RfqSessionPartyBinding {
  primaryClaim: string;
  bundleHash: string;
  vetRecordRef: AttestationRef;
}

export type RfqSessionStatus =
  | "open"
  | "accepted"
  | "rejected"
  | "aborted"
  | "timed-out"
  | "max-turns";

export interface RfqStandingProposal extends RfqProposal {
  sequence: number;
  proposer: string;
}

/** Immutable, transport-neutral state suitable for an authenticated store. */
export interface RfqSessionState {
  rfqSessionVersion: "1";
  jobId: string;
  listingPin: ListingPin;
  channelId: string;
  buyer: RfqSessionPartyBinding;
  seller: RfqSessionPartyBinding;
  pricing: RfqPricing;
  initiator: "buyer" | "seller";
  maxTurns: number;
  timeoutMs: number;
  startedAt: number;
  awaitingSince: number;
  expectedSender: string;
  lastSequence: number;
  /** CH-8 hash of the last accepted message. */
  lastMessageHash?: string;
  turnCount: number;
  status: RfqSessionStatus;
  standingProposal?: RfqStandingProposal;
  /** The price of the accept and the accept itself, exactly while the status is `accepted`. */
  agreed?: { amount: string; currency: string; sequence: number; messageHash: string };
  /** Our own sentence for the end, never text from the other side. */
  terminalReason?: string;
}

export interface OpenRfqSessionInput {
  jobId: string;
  verifiedListing: VerifiedListingInput;
  buyer: RfqPartyInput;
  seller: RfqPartyInput;
  /** One fresh value from each side. With the job, the Listing and the parties they make the `channelId`. */
  buyerNonce: string;
  sellerNonce: string;
  startedAt: number;
}

export interface RfqChannelReservationInput {
  reservationVersion: "1";
  jobId: string;
  listingPin: ListingPin;
  channelId: string;
  members: readonly [string, string];
}

/**
 * Must durably and idempotently reserve the exact channelId. `pass` means this
 * same reservation owns it; `fail` means it belongs to a prior/different
 * session. Unavailable durable state is `indeterminate`, never a fresh pass.
 */
export type RfqChannelReservation = (
  input: Readonly<RfqChannelReservationInput>,
) => Promise<VerificationDecision> | VerificationDecision;

export type OpenRfqSessionResult =
  | { decision: "pass"; state: Readonly<RfqSessionState> }
  | NegotiationTurnRefusal
  | ChannelMessageAdmissionFailure;

/** `repeated`: the message was saved before and changes nothing. A late message brings the ended `state` to save. */
export type AdvanceRfqSessionResult =
  | { decision: "pass"; state: Readonly<RfqSessionState>; repeated: boolean }
  | (NegotiationTurnRefusal & { state?: Readonly<RfqSessionState> })
  | (NegotiationRefusal & { reason: string })
  | (ChannelMessageAdmissionFailure & { code?: undefined });

type DataRecord = Record<string, unknown>;

const DECISIONS: ReadonlySet<string> = new Set<VerificationDecision>([
  "pass",
  "fail",
  "indeterminate",
  "error",
]);

const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

function isRecord(value: unknown): value is DataRecord {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !nodeTypes.isProxy(value)
  );
}

function exactKeys(
  value: Readonly<DataRecord>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => hasOwn(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key)) &&
    optional.every((key) => !hasOwn(value, key) || value[key] !== undefined)
  );
}

function isNonEmptyString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.normalize("NFC") === value
  );
}

function isSafeTime(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function failure(
  decision: Exclude<VerificationDecision, "pass">,
  reason: string,
): ChannelMessageAdmissionFailure {
  return { decision, reason };
}

function decimalParts(value: string): { digits: bigint; scale: number } {
  const canonical = canonicalizeDecimal(value);
  const [whole = "0", fraction = ""] = canonical.split(".");
  return {
    digits: BigInt(`${whole}${fraction}`),
    scale: fraction.length,
  };
}

function numberAsPlainDecimal(value: number): string {
  const encoded = JSON.stringify(value);
  if (!encoded || encoded.startsWith("-") || !Number.isFinite(value)) {
    throw new DacsError("RFQ percentage must be a non-negative finite number");
  }
  if (!/[eE]/.test(encoded)) return canonicalizeDecimal(encoded);
  const [coefficient = "0", exponentText = "0"] = encoded
    .toLowerCase()
    .split("e");
  const exponent = Number(exponentText);
  const [whole = "0", fraction = ""] = coefficient.split(".");
  const digits = `${whole}${fraction}`;
  const decimalIndex = whole.length + exponent;
  const expanded =
    decimalIndex <= 0
      ? `0.${"0".repeat(-decimalIndex)}${digits}`
      : decimalIndex >= digits.length
        ? `${digits}${"0".repeat(decimalIndex - digits.length)}`
        : `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
  return canonicalizeDecimal(expanded);
}

function canonicalAmountFromUnits(units: bigint, scale: number): string {
  const digits = units.toString().padStart(scale + 1, "0");
  if (scale === 0) return digits;
  const split = digits.length - scale;
  return canonicalizeDecimal(
    `${digits.slice(0, split)}.${digits.slice(split)}`,
  );
}

function roundedBandAmount(
  centerAmount: string,
  percentage: number,
  direction: "down" | "up",
): string {
  const center = decimalParts(centerAmount);
  const percent = decimalParts(numberAsPlainDecimal(percentage));
  const pctScale = 10n ** BigInt(percent.scale);
  const hundred = 100n * pctScale;
  const factor =
    direction === "down" ? hundred - percent.digits : hundred + percent.digits;
  if (factor <= 0n) {
    throw new DacsError("RFQ negotiable lower bound must remain positive");
  }
  const numerator = center.digits * factor;
  // Positive rational, rounded half-up to the centre amount's precision.
  const rounded = (2n * numerator + hundred) / (2n * hundred);
  if (rounded <= 0n) {
    throw new DacsError("RFQ negotiable lower bound must remain positive");
  }
  return canonicalAmountFromUnits(rounded, center.scale);
}

function compareDecimal(left: string, right: string): number {
  const a = decimalParts(left);
  const b = decimalParts(right);
  const scale = Math.max(a.scale, b.scale);
  const leftUnits = a.digits * 10n ** BigInt(scale - a.scale);
  const rightUnits = b.digits * 10n ** BigInt(scale - b.scale);
  return leftUnits === rightUnits ? 0 : leftUnits < rightUnits ? -1 : 1;
}

/** DACS-3 §8.5.2 inclusive, centre-precision, half-up negotiable band. */
export function deriveRfqPriceBand(
  callerPricing: Extract<PricingSpec, { kind: "negotiable" }>,
): RfqPriceBand {
  const pricing = snapshotCanonicalJsonRead(
    callerPricing,
    "RFQ negotiable pricing",
  );
  if (
    pricing.kind !== "negotiable" ||
    !Number.isFinite(pricing.minPct) ||
    pricing.minPct < 0 ||
    pricing.minPct >= 100 ||
    !Number.isFinite(pricing.maxPct) ||
    pricing.maxPct < 0 ||
    !validatePriceTerm(pricing.bandCenter, false) ||
    canonicalizeDecimal(pricing.bandCenter.amount) !==
      pricing.bandCenter.amount ||
    pricing.bandCenter.amount === "0" ||
    !isNonEmptyString(pricing.bandCenter.currency)
  ) {
    throw new DacsError("RFQ negotiable pricing is malformed");
  }
  const common = {
    currency: pricing.bandCenter.currency,
    ...(pricing.bandCenter.unit === undefined
      ? {}
      : { unit: pricing.bandCenter.unit }),
  };
  return deepFreeze({
    minimum: {
      amount: roundedBandAmount(
        pricing.bandCenter.amount,
        pricing.minPct,
        "down",
      ),
      ...common,
    },
    maximum: {
      amount: roundedBandAmount(
        pricing.bandCenter.amount,
        pricing.maxPct,
        "up",
      ),
      ...common,
    },
  });
}

function validatePriceTerm(
  value: unknown,
  requireExactKeys = true,
): value is PriceTerm {
  if (
    !isRecord(value) ||
    (requireExactKeys && !exactKeys(value, ["amount", "currency"], ["unit"])) ||
    !isNonEmptyString(value.amount) ||
    !isNonEmptyString(value.currency) ||
    (value.unit !== undefined && !isNonEmptyString(value.unit))
  ) {
    return false;
  }
  try {
    return (
      canonicalizeDecimal(value.amount) === value.amount && value.amount !== "0"
    );
  } catch {
    return false;
  }
}

/** RFQ-3 client-side hard guard. Policy callbacks may narrow, never widen it. */
export function validateRfqProposal(
  callerProposal: unknown,
  callerPricing: RfqPricing,
): Readonly<RfqProposal> {
  const proposal = snapshotCanonicalJsonRead(callerProposal, "RFQ proposal");
  const pricing = snapshotCanonicalJsonRead(
    callerPricing,
    "RFQ pricing authority",
  );
  if (
    !isRecord(proposal) ||
    !exactKeys(
      proposal,
      ["rfqProposalVersion", "price"],
      ["meteredQuantity"],
    ) ||
    proposal.rfqProposalVersion !== "1" ||
    !validatePriceTerm(proposal.price)
  ) {
    throw new DacsError("RFQ proposal is malformed");
  }

  if (pricing.kind === "negotiable") {
    if (proposal.meteredQuantity !== undefined) {
      throw new DacsError("negotiable RFQ proposal must omit meteredQuantity");
    }
    const band = deriveRfqPriceBand(pricing);
    if (
      proposal.price.currency !== pricing.bandCenter.currency ||
      proposal.price.unit !== pricing.bandCenter.unit ||
      compareDecimal(proposal.price.amount, band.minimum.amount) < 0 ||
      compareDecimal(proposal.price.amount, band.maximum.amount) > 0
    ) {
      throw new DacsError(
        "RFQ proposal is outside the signed Listing price band (RFQ-3)",
      );
    }
  } else if (pricing.kind === "metered") {
    if (
      !isRecord(proposal.meteredQuantity) ||
      !exactKeys(proposal.meteredQuantity, ["quantity", "unit"])
    ) {
      throw new DacsError("metered RFQ proposal requires a canonical quantity");
    }
    const expected = deriveMeteredPriceTerm(
      pricing,
      proposal.meteredQuantity as unknown as MeteredQuantityInput,
    );
    if (canonicalize(proposal.price) !== canonicalize(expected)) {
      throw new DacsError(
        "metered RFQ proposal price does not match its Listing quantity",
      );
    }
  } else {
    throw new DacsError(
      "RFQ requires negotiable or metered Listing pricing (PS-3)",
    );
  }
  return deepFreeze(proposal as unknown as RfqProposal);
}

function partyBinding(
  role: "buyer" | "seller",
  input: RfqPartyInput,
): RfqSessionPartyBinding {
  if (!isIdentityBundle(input.identityBundle)) {
    throw new DacsError(`${role} IdentityBundle is not normative`);
  }
  if (!isAttestationRef(input.vetRecordRef)) {
    throw new DacsError(`${role} Vet reference is not normative`);
  }
  return {
    primaryClaim: input.identityBundle.presentedBy,
    bundleHash: identityBundleHash(input.identityBundle),
    vetRecordRef: structuredClone(input.vetRecordRef),
  };
}

function rfqAuthority(input: OpenRfqSessionInput): {
  listingPin: ListingPin;
  pricing: RfqPricing;
  initiator: "buyer" | "seller";
  maxTurns: number;
  timeoutMs: number;
  supported: boolean;
  buyer: RfqSessionPartyBinding;
  seller: RfqSessionPartyBinding;
} {
  const { listing, pin } = input.verifiedListing;
  if (input.verifiedListing.disposition !== "verified" || !isListing(listing)) {
    throw new DacsError("RFQ requires an exact verified Listing");
  }
  requireCanonicalJobId(input.jobId);
  const exactPin: ListingPin = {
    listingId: listing.listingId,
    version: listing.listingVersion,
    contentHash: contentHash(listing as unknown as DataRecord),
  };
  if (canonicalize(pin) !== canonicalize(exactPin)) {
    throw new DacsError(
      "RFQ Listing pin does not match the exact verified bytes",
    );
  }
  if (
    input.startedAt < listing.validity.notBefore ||
    (listing.validity.notAfter !== undefined &&
      input.startedAt > listing.validity.notAfter)
  ) {
    throw new DacsError("RFQ Listing is outside its validity window");
  }
  const phases = listing.pipeline.filter((phase) =>
    phase.kind.startsWith("negotiate-"),
  );
  if (phases.length !== 1 || phases[0]!.kind !== "negotiate-rfq") {
    throw new DacsError(
      "Listing does not select exactly one RFQ negotiation phase",
    );
  }
  const params = phases[0]!.parameters;
  if (
    !isRecord(params) ||
    !Number.isSafeInteger(params.maxTurns) ||
    (params.maxTurns as number) < 2 ||
    !Number.isSafeInteger(params.timeoutSec) ||
    (params.timeoutSec as number) <= 0 ||
    (params.rfqInitiator !== undefined &&
      params.rfqInitiator !== "buyer" &&
      params.rfqInitiator !== "seller")
  ) {
    throw new DacsError("Listing RFQ parameters do not authorize this session");
  }
  if (
    listing.pricing.kind !== "negotiable" &&
    listing.pricing.kind !== "metered"
  ) {
    throw new DacsError(
      "RFQ requires negotiable or metered Listing pricing (PS-3)",
    );
  }
  const timeoutMs = (params.timeoutSec as number) * 1_000;
  if (!Number.isSafeInteger(timeoutMs))
    throw new DacsError("RFQ timeout overflows unix ms");
  const buyer = partyBinding("buyer", input.buyer);
  const seller = partyBinding("seller", input.seller);
  if (
    sameCanonicalClaimIdentity(buyer.primaryClaim, seller.primaryClaim) ||
    !sameCanonicalClaimIdentity(
      seller.primaryClaim,
      listing.seller.identity.presentedBy,
    )
  ) {
    throw new DacsError(
      "RFQ members do not match the buyer/seller Listing authority",
    );
  }
  return {
    listingPin: exactPin,
    pricing: structuredClone(listing.pricing),
    initiator: params.rfqInitiator === "seller" ? "seller" : "buyer",
    maxTurns: params.maxTurns as number,
    timeoutMs,
    supported:
      (params.maxTurns as number) <= MAX_TURNS &&
      (params.timeoutSec as number) >= MIN_TIMEOUT_SEC &&
      (params.timeoutSec as number) <= MAX_TIMEOUT_SEC &&
      params.rfqInitiator !== "seller" &&
      params.channelSubnet === undefined,
    buyer,
    seller,
  };
}

/** Open a CH-6-reserved RFQ session from the exact signed Listing authority. */
export async function openRfqSession(
  callerInput: OpenRfqSessionInput,
  reserveChannelId: RfqChannelReservation,
): Promise<OpenRfqSessionResult> {
  if (
    typeof reserveChannelId !== "function" ||
    nodeTypes.isProxy(reserveChannelId)
  ) {
    return failure(
      "error",
      "durable RFQ channel reservation is unavailable or unsafe",
    );
  }
  let input: OpenRfqSessionInput;
  let authority: ReturnType<typeof rfqAuthority>;
  let channelId: string;
  try {
    input = snapshotCanonicalJson(callerInput, "RFQ session input");
    if (!isSafeTime(input.startedAt)) {
      return failure("error", "RFQ session start time is malformed");
    }
    authority = rfqAuthority(input);
    if (!authority.supported) return refuseTurn("negotiation.talk_limits");
    channelId = negotiationChannelId({
      jobId: input.jobId,
      listingRef: authority.listingPin,
      buyer: authority.buyer.primaryClaim,
      seller: authority.seller.primaryClaim,
      buyerNonce: input.buyerNonce,
      sellerNonce: input.sellerNonce,
    });
  } catch {
    return failure(
      "error",
      "RFQ session authority is malformed or inconsistent",
    );
  }

  const reservation = deepFreeze({
    reservationVersion: "1" as const,
    jobId: input.jobId,
    listingPin: authority.listingPin,
    channelId,
    members: [authority.buyer.primaryClaim, authority.seller.primaryClaim] as [
      string,
      string,
    ],
  });
  let decision: unknown;
  try {
    decision = await reserveChannelId(reservation);
  } catch {
    return failure("error", "durable RFQ channel reservation failed");
  }
  if (typeof decision !== "string" || !DECISIONS.has(decision)) {
    return failure(
      "error",
      "durable RFQ channel reservation returned malformed state",
    );
  }
  if (decision !== "pass") {
    return failure(
      decision as Exclude<VerificationDecision, "pass">,
      `durable RFQ channel reservation returned ${decision}`,
    );
  }

  const initiator =
    authority.initiator === "buyer"
      ? authority.buyer.primaryClaim
      : authority.seller.primaryClaim;
  return {
    decision: "pass",
    state: deepFreeze({
      rfqSessionVersion: "1",
      jobId: input.jobId,
      listingPin: authority.listingPin,
      channelId,
      buyer: authority.buyer,
      seller: authority.seller,
      pricing: authority.pricing,
      initiator: authority.initiator,
      maxTurns: authority.maxTurns,
      timeoutMs: authority.timeoutMs,
      startedAt: input.startedAt,
      awaitingSince: input.startedAt,
      expectedSender: initiator,
      lastSequence: 0,
      turnCount: 0,
      status: "open",
    }),
  };
}

function otherMember(state: Readonly<RfqSessionState>, sender: string): string {
  return sender === state.buyer.primaryClaim
    ? state.seller.primaryClaim
    : state.buyer.primaryClaim;
}

function validListingPin(value: unknown): value is ListingPin {
  return (
    isRecord(value) &&
    exactKeys(value, ["listingId", "version", "contentHash"]) &&
    isNonEmptyString(value.listingId) &&
    Number.isSafeInteger(value.version) &&
    (value.version as number) >= 1 &&
    typeof value.contentHash === "string" &&
    /^[0-9a-f]{64}$/.test(value.contentHash)
  );
}

function validPartyBinding(value: unknown): value is RfqSessionPartyBinding {
  return (
    isRecord(value) &&
    exactKeys(value, ["primaryClaim", "bundleHash", "vetRecordRef"]) &&
    isNonEmptyString(value.primaryClaim) &&
    typeof value.bundleHash === "string" &&
    /^[0-9a-f]{64}$/.test(value.bundleHash) &&
    isAttestationRef(value.vetRecordRef)
  );
}

function validPricing(value: unknown): value is RfqPricing {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  try {
    if (value.kind === "negotiable") {
      deriveRfqPriceBand(
        value as unknown as Extract<PricingSpec, { kind: "negotiable" }>,
      );
      return true;
    }
    if (value.kind === "metered") {
      if (
        !isNonEmptyString(value.unit) ||
        !validatePriceTerm(value.unitPrice, false) ||
        (value.minTotal !== undefined &&
          !validatePriceTerm(value.minTotal, false))
      ) {
        return false;
      }
      deriveMeteredPriceTerm(
        value as unknown as Extract<PricingSpec, { kind: "metered" }>,
        { quantity: "1", unit: value.unit },
      );
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function validStandingProposal(
  value: unknown,
  state: Readonly<RfqSessionState>,
): value is RfqStandingProposal {
  if (
    !isRecord(value) ||
    !exactKeys(
      value,
      ["rfqProposalVersion", "price", "sequence", "proposer"],
      ["meteredQuantity"],
    ) ||
    !Number.isSafeInteger(value.sequence) ||
    (value.sequence as number) < 1 ||
    (value.sequence as number) > state.lastSequence ||
    (value.proposer !== state.buyer.primaryClaim &&
      value.proposer !== state.seller.primaryClaim)
  ) {
    return false;
  }
  try {
    validateRfqProposal(
      {
        rfqProposalVersion: value.rfqProposalVersion,
        price: value.price,
        ...(value.meteredQuantity === undefined
          ? {}
          : { meteredQuantity: value.meteredQuantity }),
      },
      state.pricing,
    );
    return true;
  } catch {
    return false;
  }
}

function validateStoredState(value: RfqSessionState): boolean {
  if (
    !isRecord(value) ||
    !exactKeys(
      value,
      [
        "rfqSessionVersion",
        "jobId",
        "listingPin",
        "channelId",
        "buyer",
        "seller",
        "pricing",
        "initiator",
        "maxTurns",
        "timeoutMs",
        "startedAt",
        "awaitingSince",
        "expectedSender",
        "lastSequence",
        "turnCount",
        "status",
      ],
      ["lastMessageHash", "standingProposal", "agreed", "terminalReason"],
    )
  ) {
    return false;
  }
  try {
    requireCanonicalJobId(value.jobId);
  } catch {
    return false;
  }
  if (
    value.rfqSessionVersion !== "1" ||
    !validListingPin(value.listingPin) ||
    !isNonEmptyString(value.channelId) ||
    !validPartyBinding(value.buyer) ||
    !validPartyBinding(value.seller) ||
    !validPricing(value.pricing)
  ) {
    return false;
  }
  if (
    !isSafeTime(value.startedAt) ||
    !isSafeTime(value.awaitingSince) ||
    value.awaitingSince < value.startedAt ||
    !Number.isSafeInteger(value.lastSequence) ||
    value.lastSequence < 0 ||
    !Number.isSafeInteger(value.turnCount) ||
    value.turnCount < 0 ||
    !Number.isSafeInteger(value.maxTurns) ||
    value.maxTurns < 2 ||
    !Number.isSafeInteger(value.timeoutMs) ||
    value.timeoutMs <= 0 ||
    value.turnCount > value.maxTurns ||
    value.lastSequence < value.turnCount
  ) {
    return false;
  }
  if (
    (value.lastSequence === 0 && value.lastMessageHash !== undefined) ||
    (value.lastSequence > 0 &&
      (typeof value.lastMessageHash !== "string" ||
        !/^[0-9a-f]{64}$/.test(value.lastMessageHash)))
  ) {
    return false;
  }
  if (
    sameCanonicalClaimIdentity(
      value.buyer.primaryClaim,
      value.seller.primaryClaim,
    ) ||
    (value.initiator !== "buyer" && value.initiator !== "seller") ||
    (value.expectedSender === value.buyer.primaryClaim ||
      value.expectedSender === value.seller.primaryClaim) === false ||
    !(
      [
        "open",
        "accepted",
        "rejected",
        "aborted",
        "timed-out",
        "max-turns",
      ] as const
    ).includes(value.status) ||
    (value.terminalReason !== undefined &&
      !isNonEmptyString(value.terminalReason))
  ) {
    return false;
  }
  const standing = value.standingProposal;
  if (standing !== undefined && !validStandingProposal(standing, value)) {
    return false;
  }
  if (value.status !== "accepted" && value.agreed !== undefined) return false;
  const initiatorClaim =
    value.initiator === "buyer"
      ? value.buyer.primaryClaim
      : value.seller.primaryClaim;
  if (value.turnCount === 0) {
    if (
      (value.lastSequence !== 0) !== (value.status === "aborted") ||
      standing !== undefined ||
      value.expectedSender !== initiatorClaim
    ) {
      return false;
    }
    return value.status === "open"
      ? value.terminalReason === undefined
      : (value.status === "timed-out" || value.status === "aborted") &&
          value.terminalReason !== undefined;
  }
  if (standing === undefined) return false;
  if (value.status === "open") {
    return (
      value.turnCount < value.maxTurns &&
      standing.sequence === value.lastSequence &&
      value.expectedSender === otherMember(value, standing.proposer) &&
      value.terminalReason === undefined
    );
  }
  if (value.status === "max-turns") {
    return (
      value.turnCount === value.maxTurns &&
      standing.sequence === value.lastSequence &&
      value.terminalReason !== undefined
    );
  }
  if (value.status === "accepted") {
    return (
      value.turnCount >= 2 &&
      value.lastSequence > standing.sequence &&
      value.terminalReason === undefined &&
      canonicalize(value.agreed ?? null) ===
        canonicalize({
          amount: standing.price.amount,
          currency: standing.price.currency,
          sequence: value.lastSequence,
          messageHash: value.lastMessageHash,
        })
    );
  }
  if (value.status === "timed-out") {
    return value.terminalReason !== undefined;
  }
  return value.lastSequence > standing.sequence && value.terminalReason !== undefined;
}

/** Buyer and seller as message authors. Each claim holds its own key, so the two always belong together. */
export function negotiationMembers(
  { buyer, seller }: Readonly<RfqSessionState>,
): [NegotiationMember, NegotiationMember] {
  const member = ({ primaryClaim }: RfqSessionPartyBinding): NegotiationMember => {
    const agent = parseDemosAgentClaimReference(primaryClaim);
    return {
      claim: agent?.canonicalIdentity ?? primaryClaim,
      keyType: "ed25519",
      publicKey: agent?.publicKey ?? null,
    };
  };
  return [member(buyer), member(seller)];
}

function ended(
  state: Readonly<RfqSessionState>,
  status: Exclude<RfqSessionStatus, "open" | "accepted">,
  sentence: string,
): Readonly<RfqSessionState> {
  const next: RfqSessionState = { ...state, status, terminalReason: nothingHappened(sentence) };
  delete next.agreed;
  return deepFreeze(next);
}

/** Ends a talk that has waited past `deadline`, the last moment that is on time. It needs no message. */
export function closeIfOverdue(
  state: Readonly<RfqSessionState>,
  now: number,
  deadline = state.awaitingSince + state.timeoutMs,
): Readonly<RfqSessionState> {
  const running = state.status === "open" || state.status === "accepted";
  return running && now > deadline
    ? ended(state, "timed-out", "No answer in time.")
    : state;
}

/**
 * Why a message doesn't fit the state, or null. The first check that fails
 * decides. The same checks run before this side signs a message of its own.
 */
export function turnRefusal(
  state: Readonly<RfqSessionState>,
  message: UnsignedNegotiationMessage,
  agreementSigned: boolean,
): NegotiationTurnCode | null {
  if (state.status !== "open" && state.status !== "accepted") return "negotiation.talk_ended";
  if (agreementSigned) return "negotiation.talk_accepted";
  if (message.sequence <= state.lastSequence) return "negotiation.number_old";
  if (message.type === "abort") return null;
  if (state.status === "accepted") return "negotiation.talk_accepted";
  if (!sameCanonicalClaimIdentity(message.sender, state.expectedSender)) return "negotiation.turn_not_yours";
  if ((message.type === "offer") !== (state.turnCount === 0)) return "negotiation.turn_type";
  if (message.refs !== undefined && message.refs.repliesTo !== state.lastSequence) return "negotiation.turn_reply";
  if (message.type === "reject") return null;
  const { price } = message.body;
  if (message.type === "accept") {
    const offered = state.standingProposal?.price;
    return offered !== undefined && price.currency === offered.currency &&
      compareDecimal(price.amount, offered.amount) === 0
      ? null
      : "negotiation.price_mismatch";
  }
  try {
    validateRfqProposal({ rfqProposalVersion: "1", price }, state.pricing);
    return null;
  } catch {
    return "negotiation.price_range";
  }
}

/** The state after a message that {@link turnRefusal} let pass, saved at `savedAt`. */
export function applyRfqTurn(
  state: Readonly<RfqSessionState>,
  message: UnsignedNegotiationMessage,
  messageHash: string,
  savedAt: number,
): Readonly<RfqSessionState> {
  const { sequence } = message;
  const sender = sameCanonicalClaimIdentity(message.sender, state.buyer.primaryClaim) ? "Buyer" : "Seller";
  const next = { ...state, lastSequence: sequence, lastMessageHash: messageHash };
  if (message.type === "abort") return ended(next, "aborted", `${sender} ended the negotiation.`);
  next.turnCount += 1;
  if (message.type === "reject") return ended(next, "rejected", `${sender} declined.`);
  next.awaitingSince = Math.max(state.awaitingSince, savedAt);
  const { price } = message.body;
  if (message.type === "accept") {
    return deepFreeze({ ...next, status: "accepted", agreed: { ...price, sequence, messageHash } });
  }
  const proposer = state.expectedSender;
  next.standingProposal = { rfqProposalVersion: "1", price, sequence, proposer };
  if (next.turnCount >= state.maxTurns) return ended(next, "max-turns", "No more turns.");
  return deepFreeze({ ...next, expectedSender: otherMember(state, proposer) });
}

/**
 * Apply one received message. `receivedAt` is this side's own clock; the
 * sender's `sentAt` decides nothing. `saved` holds the messages this side has
 * already saved, and `agreementSigned` says whether its own signature on the
 * Agreement is among them. `deadline` replaces the time limit of the state. A
 * refusal changes nothing, except that a late message brings the `timed-out`
 * state to save.
 */
export async function advanceRfqSession(
  callerState: RfqSessionState,
  candidateMessage: Uint8Array,
  receivedAt: number,
  saved: readonly { sequence: number; messageHash: string }[] = [],
  agreementSigned = false,
  deadline?: number,
): Promise<AdvanceRfqSessionResult> {
  let state: RfqSessionState;
  try {
    state = snapshotCanonicalJsonRead(callerState, "RFQ session state");
  } catch {
    return failure("error", "RFQ session state is malformed");
  }
  if (!validateStoredState(state) || !isSafeTime(receivedAt)) {
    return failure(
      "error",
      "RFQ session state or trusted receipt time is inconsistent",
    );
  }
  const read = readNegotiationMessage(candidateMessage, state.channelId, negotiationMembers(state));
  if (read.decision !== "pass") {
    return { ...read, reason: `negotiation message refused: ${read.code}` };
  }
  const { message, messageHash } = read;
  if (saved.some((earlier) => earlier.messageHash === messageHash)) {
    return { decision: "pass", state: deepFreeze(state), repeated: true };
  }
  if (saved.some((earlier) => earlier.sequence === message.sequence)) {
    return refuseTurn("negotiation.number_conflict");
  }
  const current = agreementSigned ? state : closeIfOverdue(state, receivedAt, deadline);
  if (current.status === "timed-out") {
    return { ...refuseTurn("negotiation.turn_late"), state: deepFreeze(current) };
  }
  const code = turnRefusal(state, message, agreementSigned);
  if (code !== null) return refuseTurn(code);
  return {
    decision: "pass",
    state: applyRfqTurn(state, message, messageHash, receivedAt),
    repeated: false,
  };
}

/** Stable content key for an authenticated durable RFQ state checkpoint. */
export function rfqSessionCheckpointHash(state: RfqSessionState): string {
  const snapshot = snapshotCanonicalJsonRead(state, "RFQ session checkpoint");
  if (!validateStoredState(snapshot)) {
    throw new DacsError("RFQ session checkpoint is malformed");
  }
  return sha256Hex(canonicalize(snapshot));
}
