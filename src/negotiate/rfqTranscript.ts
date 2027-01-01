import { types as nodeTypes } from "node:util";

import type {
  AgreementArtifact,
  VerificationDecision,
} from "../artifacts/types.js";
import { isAgreementArtifact, isListing } from "../artifacts/validators.js";
import { canonicalize, contentHash, sha256Hex } from "../canonical/index.js";
import { snapshotWireJsonRead } from "../canonical/snapshot.js";
import { DacsError, isDacsErrorCode, type DacsErrorCode } from "../errors.js";
import type {
  ChannelMessageAdmissionFailure,
  UnsignedChannelMessage,
} from "./channel.js";
import { isRecord } from "../internal/isRecord.js";
import {
  isSafeTime,
  rfqSessionCheckpointHash,
  validateRfqProposal,
  type RfqAcceptBody,
  type RfqSessionState,
  type RfqTurnBody,
} from "./rfq.js";
import type { VerifiedListingInput } from "./fixedPrice.js";
import { deepFreeze } from "../internal/deepFreeze.js";

type TranscriptUnsigned = UnsignedChannelMessage<RfqTurnBody> & {
  canonicalChannelMessageVersion: "1";
  [field: string]: unknown;
};

type TranscriptMessage<TSignature> = TranscriptUnsigned & { signature: TSignature };

type TranscriptVerifier<TSignature> = (input: Readonly<{
  message: Readonly<TranscriptMessage<TSignature>>;
  unsignedEnvelope: Readonly<TranscriptUnsigned>;
  envelopeHash: string;
}>) => Promise<VerificationDecision> | VerificationDecision;

export interface VerifiedRfqTranscript<TSignature = unknown> {
  transcriptVersion: "1";
  channelId: string;
  members: [string, string];
  messages: Array<TranscriptMessage<TSignature>>;
  generatedAt: number;
}

export interface PrepareRfqTranscriptInput<TSignature = unknown> {
  session: RfqSessionState;
  agreement: AgreementArtifact;
  messages: Array<TranscriptMessage<TSignature>>;
  generatedAt: number;
}

export interface RfqTranscriptConsentInput {
  member: string;
  evidence: unknown;
}

export interface RfqTranscriptConsentVerificationInput {
  member: string;
  channelId: string;
  transcriptHash: string;
  evidence: unknown;
}

export type RfqTranscriptConsentVerifier = (
  input: Readonly<RfqTranscriptConsentVerificationInput>,
) => Promise<VerificationDecision> | VerificationDecision;

export interface RfqTranscriptDisclosureVerifiers<TSignature = unknown> {
  verifyMessageSignature: TranscriptVerifier<TSignature>;
  verifyConsent: RfqTranscriptConsentVerifier;
}

/**
 * A transcript turn that is not an exact proposal or acceptance. `code` is
 * present when the underlying check raised a catalog-coded `DacsError`, such
 * as `rfq.transcript_invalid`, so callers can branch without matching text.
 */
export interface RfqTranscriptTurnFailure {
  decision: "fail";
  reason: string;
  code?: DacsErrorCode;
}

export type RfqTranscriptDisclosureAction =
  | "retain-private"
  | "publish-encrypted";

export type RfqTranscriptDisclosureResult =
  | {
      decision: "pass";
      action: RfqTranscriptDisclosureAction;
      policy:
        | "none"
        | "encrypted-anchored-recommended"
        | "encrypted-anchored-required";
      transcriptHash: string;
      reason: string;
    }
  | ChannelMessageAdmissionFailure
  | RfqTranscriptTurnFailure;

export interface PlanRfqTranscriptDisclosureInput<TSignature = unknown> {
  verifiedListing: VerifiedListingInput;
  session: RfqSessionState;
  agreement: AgreementArtifact;
  transcript: VerifiedRfqTranscript<TSignature>;
  consents?: RfqTranscriptConsentInput[];
}

type DataRecord = Record<string, unknown>;

const DECISIONS: ReadonlySet<string> = new Set<VerificationDecision>([
  "pass",
  "fail",
  "indeterminate",
  "error",
]);

function exact(left: unknown, right: unknown): boolean {
  return canonicalize(left) === canonicalize(right);
}

function sameOptional(left: unknown, right: unknown): boolean {
  if ((left === undefined) !== (right === undefined)) return false;
  return left === undefined || exact(left, right);
}

function agreementBindsSession(
  agreement: AgreementArtifact,
  session: RfqSessionState,
): boolean {
  const buyer = agreement.parties.find((party) => party.role === "buyer");
  const seller = agreement.parties.find((party) => party.role === "seller");
  const accepted = session.standingProposal;
  const channel = agreement.derivedFromChannel;
  if (buyer === undefined || seller === undefined || accepted === undefined) {
    return false;
  }
  return (
    agreement.derivedFromPattern === "rfq" &&
    agreement.jobId === session.jobId &&
    exact(agreement.listingRef, session.listingPin) &&
    channel !== undefined &&
    channel.subnet === session.channelId &&
    channel.lastMessageHash === session.lastMessageHash &&
    buyer.primaryClaim === session.buyer.primaryClaim &&
    buyer.bundleHash === session.buyer.bundleHash &&
    exact(buyer.vetRecordRef, session.buyer.vetRecordRef) &&
    seller.primaryClaim === session.seller.primaryClaim &&
    seller.bundleHash === session.seller.bundleHash &&
    exact(seller.vetRecordRef, session.seller.vetRecordRef) &&
    exact(agreement.terms.price, accepted.price) &&
    sameOptional(
      agreement.terms.meteredQuantity,
      accepted.meteredQuantity,
    )
  );
}

function acceptSequence(body: unknown): number | undefined {
  if (
    body === null ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    nodeTypes.isProxy(body)
  ) {
    return undefined;
  }
  const candidate = body as Partial<RfqAcceptBody> & DataRecord;
  if (
    Object.keys(candidate).length !== 2 ||
    candidate.rfqBodyVersion !== "1" ||
    !Number.isSafeInteger(candidate.acceptedSequence) ||
    (candidate.acceptedSequence ?? 0) < 1
  ) {
    return undefined;
  }
  return candidate.acceptedSequence;
}

function originalFields<TSignature>(message: TranscriptMessage<TSignature>) {
  const { signature: _signature, ...unsignedEnvelope } = message;
  return { message, unsignedEnvelope, envelopeHash: sha256Hex(canonicalize(unsignedEnvelope)) };
}

function validReply(refs: unknown, standing: number | undefined): boolean {
  if (refs === undefined) return true;
  if (!isRecord(refs)) return false;
  const keys = Object.keys(refs);
  return keys.length === 0 ||
    (keys.length === 1 && keys[0] === "repliesTo" && standing !== undefined && refs.repliesTo === standing);
}

function canonicalString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.trim().normalize("NFC") === value;
}

async function verifyTurn<TSignature>(
  message: TranscriptMessage<TSignature>,
  channelId: string,
  previous: number,
  verifySignature: TranscriptVerifier<TSignature>,
): Promise<{ decision: "pass"; envelopeHash: string } | ChannelMessageAdmissionFailure> {
  if (
    !isRecord(message) ||
    message.canonicalChannelMessageVersion !== "1" ||
    !canonicalString(message.channelId) ||
    !canonicalString(message.sender) ||
    !Number.isSafeInteger(message.sequence) || message.sequence < 1 ||
    !isSafeTime(message.sentAt) ||
    !["offer", "counter", "accept", "reject", "abort", "sealed-envelope-commit", "sealed-envelope-reveal"].includes(message.type) ||
    !Object.hasOwn(message, "body") ||
    !Object.hasOwn(message, "signature") || message.signature === null
  ) return { decision: "error", reason: "channel message envelope is malformed" };
  if (message.channelId !== channelId) return { decision: "fail", reason: "message belongs to a different channel" };
  if (message.sequence <= previous) return { decision: "fail", reason: "message sequence is not strictly increasing" };
  let decision: unknown;
  let envelopeHash: string;
  try {
    const input = deepFreeze(originalFields(message));
    envelopeHash = input.envelopeHash;
    decision = await verifySignature(input);
  } catch {
    return { decision: "error", reason: "channel signature verifier failed" };
  }
  if (typeof decision !== "string" || !DECISIONS.has(decision)) {
    return { decision: "error", reason: "channel signature verifier returned a malformed decision" };
  }
  return decision === "pass"
    ? { decision, envelopeHash }
    : { decision: decision as Exclude<VerificationDecision, "pass">, reason: `channel signature verification returned ${decision}` };
}

function transcriptBindsSession<TSignature>(
  transcript: VerifiedRfqTranscript<TSignature>,
  session: RfqSessionState,
): boolean {
  if (
    transcript === null ||
    typeof transcript !== "object" ||
    transcript.transcriptVersion !== "1" ||
    !Array.isArray(transcript.members) ||
    !Array.isArray(transcript.messages) ||
    !Number.isSafeInteger(transcript.generatedAt)
  ) {
    return false;
  }
  const last = transcript.messages.at(-1);
  if (last === undefined) return false;
  let lastHash: string;
  try {
    lastHash = originalFields(last).envelopeHash;
  } catch {
    return false;
  }
  return (
    transcript.channelId === session.channelId &&
    transcript.members.length === 2 &&
    transcript.members[0] === session.buyer.primaryClaim &&
    transcript.members[1] === session.seller.primaryClaim &&
    transcript.messages.length === session.turnCount + 1 &&
    last.sequence === session.lastSequence &&
    lastHash === session.lastMessageHash
  );
}

/**
 * Verify and own the complete private transcript behind an accepted RFQ.
 * This is deliberately a `VerifiedRfqTranscript`, not the underspecified
 * normative `ChannelTranscript` signature/encryption wire, which the DACS
 * Standard does not yet fully define.
 */
export async function prepareRfqTranscript<TSignature = unknown>(
  callerInput: PrepareRfqTranscriptInput<TSignature>,
  verifySignature: TranscriptVerifier<TSignature>,
): Promise<
  | { decision: "pass"; transcript: Readonly<VerifiedRfqTranscript<TSignature>> }
  | ChannelMessageAdmissionFailure
  | RfqTranscriptTurnFailure
> {
  if (typeof verifySignature !== "function" || nodeTypes.isProxy(verifySignature)) {
    return { decision: "error", reason: "RFQ transcript verifier is unsafe" };
  }
  let input: PrepareRfqTranscriptInput<TSignature>;
  try {
    input = snapshotWireJsonRead(
      callerInput,
      "RFQ transcript input",
    );
    rfqSessionCheckpointHash(input.session);
  } catch {
    return { decision: "error", reason: "RFQ transcript input is malformed" };
  }
  const { session, agreement } = input;
  if (
    session.status !== "accepted" ||
    session.lastMessageHash === undefined ||
    !isAgreementArtifact(agreement) ||
    !agreementBindsSession(agreement, session) ||
    !Number.isSafeInteger(input.generatedAt) ||
    input.generatedAt < agreement.generatedAt ||
    !Array.isArray(input.messages) ||
    input.messages.length !== session.turnCount + 1 ||
    input.messages.length < 2
  ) {
    return {
      decision: "fail",
      reason: "RFQ transcript does not bind the accepted agreement/session",
    };
  }

  let priorSequence = 0;
  let expectedSender =
    session.initiator === "buyer"
      ? session.buyer.primaryClaim
      : session.seller.primaryClaim;
  let standingSequence: number | undefined;
  let standingProposal: RfqSessionState["standingProposal"];
  let lastHash: string | undefined;
  for (let index = 0; index < input.messages.length; index += 1) {
    const message = input.messages[index]!;
    const admitted = await verifyTurn(message, session.channelId, priorSequence, verifySignature);
    if (admitted.decision !== "pass") return admitted;
    if (message.sender !== expectedSender) {
      return {
        decision: "fail",
        reason: "RFQ transcript member turn order is invalid",
      };
    }
    const final = index === input.messages.length - 1;
    try {
      if (!final) {
        const expectedType = index === 0 ? "offer" : "counter";
        if (message.type !== expectedType) {
          throw new DacsError("RFQ transcript proposal type is invalid", {
            code: "rfq.transcript_invalid",
          });
        }
        const body = message.body as unknown as DataRecord;
        if (
          !isRecord(body) ||
          body.rfqBodyVersion !== "1" ||
          !Object.hasOwn(body, "price") ||
          Object.keys(body).length !== 2 ||
          !validReply(message.refs, standingSequence)
        ) {
          throw new DacsError("RFQ transcript proposal body is malformed", {
            code: "rfq.transcript_invalid",
          });
        }
        const proposal = validateRfqProposal({ rfqProposalVersion: "1", price: body.price }, session.pricing);
        standingSequence = message.sequence;
        standingProposal = {
          ...proposal,
          sequence: message.sequence,
          proposer: message.sender,
        };
      } else if (
        message.type !== "accept" ||
        standingSequence === undefined ||
        !validReply(message.refs, standingSequence) ||
        acceptSequence(message.body) !== standingSequence
      ) {
        throw new DacsError("RFQ transcript acceptance is not exact", {
          code: "rfq.transcript_invalid",
        });
      }
    } catch (cause) {
      if (cause instanceof DacsError) {
        const code = cause.code;
        return {
          decision: "fail",
          reason: cause.message,
          ...(code !== undefined && isDacsErrorCode(code) ? { code } : {}),
        };
      }
      return { decision: "fail", reason: "RFQ transcript turn is malformed" };
    }
    priorSequence = message.sequence;
    lastHash = admitted.envelopeHash;
    expectedSender =
      message.sender === session.buyer.primaryClaim
        ? session.seller.primaryClaim
        : session.buyer.primaryClaim;
  }
  if (
    priorSequence !== session.lastSequence ||
    standingSequence !== session.standingProposal?.sequence ||
    !exact(standingProposal, session.standingProposal) ||
    lastHash !== session.lastMessageHash
  ) {
    return {
      decision: "fail",
      reason: "RFQ transcript endpoint differs from the accepted checkpoint",
    };
  }
  return {
    decision: "pass",
    transcript: deepFreeze({
      transcriptVersion: "1",
      channelId: session.channelId,
      members: [session.buyer.primaryClaim, session.seller.primaryClaim],
      messages: input.messages,
      generatedAt: input.generatedAt,
    }),
  };
}

/**
 * Enforce the Listing's disclosure policy before any injected encrypted
 * publisher is invoked. Consent evidence stays opaque until the DACS Standard defines its
 * wire format, but every member's evidence must authenticate as `pass`.
 */
export async function planRfqTranscriptDisclosure<TSignature = unknown>(
  callerInput: PlanRfqTranscriptDisclosureInput<TSignature>,
  verifiers: RfqTranscriptDisclosureVerifiers<TSignature>,
): Promise<RfqTranscriptDisclosureResult> {
  if (
    verifiers === null ||
    typeof verifiers !== "object" ||
    nodeTypes.isProxy(verifiers)
  ) {
    return { decision: "error", reason: "RFQ disclosure verifiers are unsafe" };
  }
  let messageVerifier: RfqTranscriptDisclosureVerifiers<TSignature>["verifyMessageSignature"];
  let consentVerifier: RfqTranscriptConsentVerifier;
  try {
    messageVerifier = verifiers.verifyMessageSignature;
    consentVerifier = verifiers.verifyConsent;
  } catch {
    return { decision: "error", reason: "RFQ disclosure verifiers are unsafe" };
  }
  if (
    typeof messageVerifier !== "function" ||
    nodeTypes.isProxy(messageVerifier) ||
    typeof consentVerifier !== "function" ||
    nodeTypes.isProxy(consentVerifier)
  ) {
    return { decision: "error", reason: "RFQ disclosure verifiers are unsafe" };
  }
  let verifyMessageSignature: TranscriptVerifier<TSignature>;
  let verifyConsent: RfqTranscriptConsentVerifier;
  try {
    verifyMessageSignature = Function.prototype.bind.call(
      messageVerifier,
      verifiers,
    ) as TranscriptVerifier<TSignature>;
    verifyConsent = Function.prototype.bind.call(
      consentVerifier,
      verifiers,
    ) as RfqTranscriptConsentVerifier;
  } catch {
    return { decision: "error", reason: "RFQ disclosure verifiers are unsafe" };
  }
  let input: PlanRfqTranscriptDisclosureInput<TSignature>;
  try {
    input = snapshotWireJsonRead(
      callerInput,
      "RFQ transcript disclosure input",
    );
  } catch {
    return { decision: "error", reason: "RFQ disclosure input is malformed" };
  }
  const verifiedListing = input.verifiedListing;
  if (
    verifiedListing === null ||
    typeof verifiedListing !== "object" ||
    verifiedListing.pin === null ||
    typeof verifiedListing.pin !== "object"
  ) {
    return { decision: "error", reason: "RFQ disclosure authority is invalid" };
  }
  const { listing, pin } = verifiedListing;
  try {
    rfqSessionCheckpointHash(input.session);
  } catch {
    return { decision: "error", reason: "RFQ disclosure session is malformed" };
  }
  if (
    verifiedListing.disposition !== "verified" ||
    !isListing(listing) ||
    pin.listingId !== listing.listingId ||
    pin.version !== listing.listingVersion ||
    pin.contentHash !== contentHash(listing as unknown as DataRecord) ||
    input.session.status !== "accepted" ||
    !isAgreementArtifact(input.agreement) ||
    !agreementBindsSession(input.agreement, input.session) ||
    !transcriptBindsSession(input.transcript, input.session)
  ) {
    return { decision: "error", reason: "RFQ disclosure authority is invalid" };
  }
  const prepared = await prepareRfqTranscript(
    {
      session: input.session,
      agreement: input.agreement,
      messages: input.transcript.messages,
      generatedAt: input.transcript.generatedAt,
    },
    verifyMessageSignature,
  );
  if (prepared.decision !== "pass") return prepared;
  if (!exact(prepared.transcript, input.transcript)) {
    return { decision: "error", reason: "RFQ disclosure transcript is malformed" };
  }
  const policy = listing.terms.transcriptDisclosurePolicy ?? "none";
  const transcriptHash = sha256Hex(canonicalize(prepared.transcript));
  if (policy === "none") {
    return {
      decision: "pass",
      action: "retain-private",
      policy,
      transcriptHash,
      reason: "Listing policy keeps the transcript private",
    };
  }
  const consents = input.consents ?? [];
  const members = prepared.transcript.members;
  if (
    !Array.isArray(consents) ||
    consents.some(
      (consent) =>
        consent === null ||
        typeof consent !== "object" ||
        Object.keys(consent).length !== 2 ||
        typeof consent.member !== "string" ||
        consent.member.length === 0,
    )
  ) {
    return { decision: "error", reason: "RFQ consent evidence is malformed" };
  }
  const byMember = new Map(consents.map((consent) => [consent.member, consent]));
  if (
    consents.length !== members.length ||
    byMember.size !== members.length ||
    members.some((member) => !byMember.has(member))
  ) {
    if (policy === "encrypted-anchored-required") {
      return { decision: "fail", reason: "required transcript consent is incomplete" };
    }
    return {
      decision: "pass",
      action: "retain-private",
      policy,
      transcriptHash,
      reason: "recommended transcript publication lacks unanimous consent",
    };
  }

  const decisions: VerificationDecision[] = [];
  for (const member of members) {
    const consent = byMember.get(member)!;
    let decision: unknown;
    try {
      decision = await verifyConsent(
        deepFreeze({
          member,
          channelId: prepared.transcript.channelId,
          transcriptHash,
          evidence: consent.evidence,
        }),
      );
    } catch {
      decision = "error";
    }
    if (typeof decision !== "string" || !DECISIONS.has(decision)) {
      decision = "error";
    }
    decisions.push(decision as VerificationDecision);
  }
  if (decisions.every((decision) => decision === "pass")) {
    return {
      decision: "pass",
      action: "publish-encrypted",
      policy,
      transcriptHash,
      reason: "every channel member authenticated publication consent",
    };
  }
  if (policy === "encrypted-anchored-recommended") {
    return {
      decision: "pass",
      action: "retain-private",
      policy,
      transcriptHash,
      reason: "recommended transcript publication lacks unanimous consent",
    };
  }
  if (decisions.includes("fail")) {
    return { decision: "fail", reason: "a channel member refused transcript publication" };
  }
  if (decisions.includes("indeterminate")) {
    return {
      decision: "indeterminate",
      reason: "required transcript consent is not currently verifiable",
    };
  }
  return { decision: "error", reason: "required transcript consent verification errored" };
}
