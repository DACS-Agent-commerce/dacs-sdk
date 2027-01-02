import { ARTIFACT_SEPARATORS } from "../artifacts/registry.js";
import { isCanonicalBase64Url } from "../artifacts/signaturePredicates.js";
import type { ComponentSignature, ListingPin } from "../artifacts/types.js";
import { assertPositiveAmount } from "../canonical/decimal.js";
import { canonicalize, sha256Hex } from "../canonical/index.js";
import { copyRawBytes, RawJsonAdmissionError } from "../canonical/rawJson.js";
import { snapshotCanonicalJsonRead } from "../canonical/snapshot.js";
import { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
import { signedBytes } from "../crypto/signedBytes.js";
import { sameCanonicalClaimIdentity } from "../identity/claimReference.js";
import { canonicalDemosAgentPublicKey } from "../identity/demos.js";
import { hash, is } from "../internal/schema.js";
import {
  convertAgreement, type AgreementPacket, type AgreementView, type ConversionChecks, type StagedAgreement,
} from "./directAgreementConversion.js";
import { refuse, type Conversion } from "./directAgreementPackets.js";
import { resolveExchange, type LocalTalk, type LocalView } from "./directAgreementResolution.js";
import {
  durableRfqLifecycleRecordViolation,
  type DurableRfqAgreementAuthority,
  type DurableRfqLifecycleRecord,
  type DurableRfqLifecycleRole,
  type DurableRfqLifecycleStore,
} from "./durableRfqLifecycle.js";
import type { VerifiedListingInput } from "./fixedPrice.js";
import { createFixedPriceAgreementSigningPlan, type FixedPriceAgreementSigningPlan } from "./fixedPriceExchange.js";
import { isCanonicalJobId } from "./jobId.js";
import { readMessage, readNegotiationMessage } from "./negotiationMessage.js";
import { compareDecimal, isSafeTime, type RfqSessionState } from "./rfq.js";
import { deriveRfqAgreement, deriveProposedRfqAgreement as deriveRfqAgreementForComparison, GENERATED_AT_SKEW_MS } from "./rfqAgreement.js";
import { applyRfqTurn, negotiationMembers, startRfqReplay, turnRefusal } from "./rfqSession.js";

type Role = DurableRfqLifecycleRole;
type Plan = Readonly<FixedPriceAgreementSigningPlan>;
type Target = { generatedAt: number; agreementHash: string };
type Signed = { signature: ComponentSignature & { signatureVersion: "1" } };
type Opening = Signed & {
  openVersion: "1"; contextHash: string; role: Role; fresh: string; lockKey: string; prior: string | null;
};

/** Read-only projection of the authenticated job under its caller's lock. */
export interface DirectAgreementInputs {
  record: DurableRfqLifecycleRecord;
  binding: { role: Role; jobId: string; authority: DurableRfqAgreementAuthority };
  entry: Signed & {
    entryVersion: "1"; jobId: string; listingRef: ListingPin; buyer: string; seller: string;
    origin: string; nodeKey: string; l2psUid: string; entryKey: string; expiresAt: number;
  };
  openings: Record<Role, Opening>;
  paused: boolean;
  stopped: boolean;
  terminalCause?: string;
  closedAt?: number;
  B: number;
  /** Buyer purchase preparation time. The seller uses the saved session end alone. */
  preparedAt?: number;
  lastClock: number;
  ends: { session: number; approval?: number; delegation: number; command: number };
  reviewTarget?: Target;
  agreementApproval?: Target;
  /** Only the reserved target is projected from the signing slot. */
  signatureSlots: { agreement?: Target };
  candidate?: Plan;
  /** First authenticated arrival of the staged candidate, before the lifecycle saves it. */
  firstArrival?: number | null;
}

interface Checks {
  parseRelay(value: unknown): { origin: string; nodeKey: string; l2psUid: string } | null;
  classifyPurchase(listing: VerifiedListingInput):
    | { kind: "rfq"; initiator: "buyer"; maxTurns: number; timeoutSec: number }
    | { kind: "fixed" } | { ok: false; code: string };
  strictlyBefore(end: number, deadline: number): boolean;
  deriveRfqAgreementForComparison?: typeof deriveRfqAgreement;
  talkAllowed(jobId: string): boolean;
  nowMs(): number;
}

type Result = { ok: true; value: Plan } | { ok: false; code: string };
const AGENT = /^did:demos:agent:([0-9a-f]{64})$/;
const same = (left: unknown, right: unknown) => canonicalize(left) === canonicalize(right);
const digest = (value: unknown) => sha256Hex(canonicalize(value));

export function authentic(claim: string, domain: string, bodyHash: string, signature: ComponentSignature): boolean {
  const key = canonicalDemosAgentPublicKey(claim);
  return key !== null && signature.signer === claim && signature.algorithm === "ed25519" &&
    isCanonicalBase64Url(signature.value) &&
    ed25519Verify(signedBytes(domain, bodyHash), Buffer.from(signature.value, "base64url"), publicKeyFromRaw(key));
}

function signedBy({ signature, ...body }: Signed, roleClaim: string, domain: string): boolean {
  return signature.signatureVersion === "1" && Object.keys(signature).length === 4 &&
    authentic(roleClaim, domain, digest(body), signature);
}

export function boundOpenings(
  { entry, openings }: Pick<DirectAgreementInputs, "entry" | "openings">,
  record: { jobId: string; buyerNonce: string; sellerNonce: string; session: Pick<RfqSessionState, "buyer" | "seller" | "listingPin"> },
  choice?: unknown,
  parseRelay?: Checks["parseRelay"],
): boolean {
  const { session, buyerNonce, sellerNonce } = record;
  const buyer = session.buyer.primaryClaim;
  const seller = session.seller.primaryClaim;
  const { origin, nodeKey, l2psUid } = entry;
  const validRelay = parseRelay
    ? Boolean(parseRelay({ origin, nodeKey, l2psUid }))
    : typeof origin === "string" && origin.length > 0 && l2psUid === "dacs-p2-testnet" && is(hash(), nodeKey);
  if (Object.keys(openings).length !== 2 || entry.entryVersion !== "1" || Object.keys(entry).length !== 11 ||
      !validRelay || !is(hash(), entry.entryKey) || !isSafeTime(entry.expiresAt) ||
      entry.jobId !== record.jobId || entry.buyer !== buyer ||
      entry.seller !== seller || !same(entry.listingRef, session.listingPin) ||
      !signedBy(entry, seller, "dacs-x-rfq-entry:v1:")) return false;
  const parties = [{ role: "buyer", ...session.buyer }, { role: "seller", ...session.seller }];
  const contextHash = digest({ contextVersion: "1", entryHash: digest(entry), parties });
  for (const role of ["buyer", "seller"] as const) {
    const opening = openings[role];
    if (opening.openVersion !== "1" || Object.keys(opening).length !== (choice === undefined ? 7 : 8) ||
        (choice !== undefined && (!("choice" in opening) || !same(opening.choice, choice))) ||
        opening.role !== role || opening.contextHash !== contextHash ||
        opening.prior !== (role === "buyer" ? null : buyerNonce) ||
        !is(hash(), opening.fresh) || !is(hash(), opening.lockKey) ||
        !signedBy(opening, session[role].primaryClaim, "dacs-x-rfq-open:v1:") ||
        digest(opening) !== (role === "buyer" ? buyerNonce : sellerNonce)) return false;
  }
  return true;
}

function talkState(input: DirectAgreementInputs, purpose: "sign" | "compare"): Result | undefined {
  const { terminalCause, record: { failure, session, draft, outbox, channelId } } = input;
  if (purpose === "compare") {
    if (input.paused !== false) return refuse("paused");
    if (input.stopped !== false || terminalCause !== undefined || failure) return refuse("stopped");
    return;
  }
  if (input.closedAt !== undefined) return refuse("stopped");
  if (terminalCause !== undefined) {
    if (terminalCause === "timeout" || terminalCause === "timed-out") return refuse("expired");
    return refuse(["agreement", "late", "expired", "negotiation.turn_late", "order_conflict", "number_conflict"]
      .includes(terminalCause) ? terminalCause : "stopped");
  }
  if (failure?.class === "timeout" || session.status === "timed-out") return refuse("expired");
  if (input.stopped !== false || failure || draft?.type === "abort" ||
      (session.status !== "open" && session.status !== "accepted")) return refuse("stopped");
  let pending = false;
  for (const { packet, state } of outbox) {
    if (packet.kind !== "turn" || (state !== "pending" && state !== "indeterminate")) continue;
    const read = readNegotiationMessage(Buffer.from(packet.message, "base64url"), channelId, negotiationMembers(session));
    if (read.decision !== "pass") return refuse("agreement");
    if (read.message.type === "abort") return refuse("stopped");
    pending = true;
  }
  if (input.paused !== false) return refuse("paused");
  if (pending) return refuse("unconfirmed");
  if (session.status === "open") return refuse("waiting");
}

function accepted(record: DurableRfqLifecycleRecord): boolean {
  const { session, transcript, outbox, role } = record;
  // An open own turn or a reserved stop comes before any packet of the Agreement.
  if (session.status !== "accepted" || record.draft || outbox.some(({ packet, state }) =>
    packet.kind === "turn" && (state === "pending" || state === "indeterminate"))) return false;
  const members = negotiationMembers(session);
  const ordinary = (record.rules ?? "ordinary") === "ordinary";
  let state = startRfqReplay(session);
  for (const saved of transcript) {
    const read = readMessage(Buffer.from(saved.message, "base64url"), record.channelId, members, ordinary);
    if (read.decision !== "pass") return false;
    const own = sameCanonicalClaimIdentity(read.message.sender, session[role].primaryClaim);
    if (turnRefusal(state, read.message, false, own ? "local" : "peer", ordinary) !== null) return false;
    if (own && !outbox.some(({ packet, state }) =>
      packet.kind === "turn" && packet.message === saved.message && state === "acknowledged")) return false;
    state = applyRfqTurn(state, read.message, read.messageHash, session.awaitingSince, ordinary);
  }
  return same(state, session);
}

/** Count containers from the root, including the inner envelope. */
export function fitsDirectInner(value: unknown): boolean {
  function bounded(item: unknown, depth: number): boolean {
    return typeof item !== "object" || item === null ||
      (depth <= 16 && Object.values(item).every(child => bounded(child, depth + 1)));
  }
  return bounded(value, 1) && Buffer.byteLength(canonicalize(value)) <= 16_380;
}

export function fitsBoth({ draft, requiredSigners }: Plan, channelId: string): boolean {
  const placeholders = requiredSigners.map(({ party }) => ({
    party, algorithm: "ed25519", value: Buffer.alloc(64).toString("base64url"),
  }));
  return ["propose", "complete"].every((kind, index) => fitsDirectInner({
    directVersion: "1", channelId, kind, agreement: { ...draft, signatures: placeholders.slice(0, index + 1) },
  }));
}

function readClock(checks: Checks): number {
  try { return checks.nowMs(); } catch { return NaN; }
}

function checkWindow(
  input: DirectAgreementInputs, now: number, purpose: "sign" | "compare", generatedAt?: number,
): Result | undefined {
  const { record, B, lastClock } = input;
  const { awaitingSince, timeoutMs } = record.session;
  const acceptEnd = awaitingSince + timeoutMs;
  if (![B, lastClock, now, acceptEnd, B + 1_800_000].every(isSafeTime) ||
      now < lastClock || now < awaitingSince) return refuse("changed");
  const cutoff = B - timeoutMs - 30_000;
  if (generatedAt === undefined) {
    if (now > acceptEnd && acceptEnd <= B) return refuse("expired");
    return refuse(now > B ? "late" : "waiting");
  }
  if (record.role === "buyer") {
    if (purpose === "sign") {
      if (now > acceptEnd && acceptEnd < cutoff) return refuse("expired");
      if (now > cutoff || generatedAt > cutoff) return refuse("late");
      if (now - generatedAt > GENERATED_AT_SKEW_MS) return refuse("expired");
    } else {
      if (generatedAt > cutoff) return refuse("late");
      if (now > B) return refuse(B < acceptEnd ? "late" : "expired");
    }
    if (generatedAt > now) return refuse("agreement");
    return;
  }
  const sellerProposalDecode = purpose === "compare" && !record.agreement;
  // Arrival must be timely. Once it is, review has its own full interval capped at B.
  const first = record.agreementProposal?.arrivedAt ?? input.firstArrival ?? (purpose === "compare" ? awaitingSince : undefined);
  if (first === null || first === undefined) return refuse("missing");
  if (!isSafeTime(first) || first < record.createdAt || first > now || !isSafeTime(first + timeoutMs)) {
    return refuse("changed");
  }
  const end = first > acceptEnd ? acceptEnd : first + timeoutMs;
  if (now > B && purpose === "compare" && record.agreement?.finalized) return refuse("late");
  if (purpose === "sign" && now > end && end <= B) return refuse("expired");
  if (now > B) return refuse(B < end ? "late" : "expired");
  if (!sellerProposalDecode) {
    if (generatedAt > cutoff) return refuse("late");
    if (Math.abs(generatedAt - first) > GENERATED_AT_SKEW_MS) return refuse("expired");
    if (generatedAt > now) return refuse("waiting");
  }
}

function checkTime(
  input: DirectAgreementInputs, checks: Checks, purpose: "sign" | "compare" | "resolve", plan?: Plan,
): Result | undefined {
  const { record, ends, B, preparedAt, agreementApproval, reviewTarget } = input;
  const now = purpose === "resolve" ? input.closedAt : readClock(checks);
  const { listing } = record.authority.verifiedListing;
  const buyer = record.role === "buyer";
  const duration = listing.terms.deadlineSecAfterCommit! * 1_000;
  if (!isSafeTime(now) || ![duration, now + duration].every(isSafeTime)) return refuse("changed");
  const failure = purpose === "resolve" ? undefined : checkWindow(input, now, purpose, plan?.draft.generatedAt);
  if (failure || !plan) return failure;
  const { generatedAt, terms: { deadline } } = plan.draft;
  if (!isSafeTime(generatedAt) || !isSafeTime(deadline) || deadline !== generatedAt + duration) return refuse("changed");
  const sellerProposalDecode = purpose === "compare" && !buyer && !record.agreement;
  // The lifecycle needs the authenticated proposal even for a skew refusal or a future target.
  if (!sellerProposalDecode && (
    deadline <= now || deadline > now + duration ||
    now < listing.validity.notBefore || now > (listing.validity.notAfter ?? Infinity)
  )) return refuse("agreement");
  const times = [ends.session, ends.delegation, ends.command];
  if (buyer) {
    if (!isSafeTime(ends.approval) || preparedAt === undefined) return refuse("missing");
    if (!isSafeTime(preparedAt) || !isSafeTime(preparedAt + duration) || !isSafeTime(preparedAt + 7_200_000) ||
        preparedAt > record.createdAt) return refuse("changed");
    if (ends.session > Math.min(preparedAt + duration, preparedAt + 7_200_000, listing.validity.notAfter ?? Infinity)) {
      return refuse("agreement");
    }
    times.push(ends.approval);
  }
  if (times.some(end => !isSafeTime(end) || end !== B + 1_800_000)) return refuse("agreement");
  let before: boolean[];
  try { before = times.map(end => checks.strictlyBefore(end, deadline)); } catch {
    return refuse(purpose === "compare" ? "runtime" : "proof");
  }
  if (before.every(ok => ok === true)) return;
  if (buyer && !agreementApproval && !reviewTarget && generatedAt === now &&
      now === preparedAt && deadline === ends.session) return refuse("waiting");
  return refuse("agreement");
}

/** Build or recheck one target. No signing, transport or persistence capability is needed. */
export function planDirectAgreement(
  checks: Checks, source: DirectAgreementInputs, request: { generatedAt: number },
): Result {
  return checkedPlan(checks, source, request, "sign");
}

export function encodeDirectAgreement(checks: Checks & ConversionChecks, source: AgreementView, packet: AgreementPacket) {
  return convertAgreement(checks, (view, generatedAt) => checkedPlan(checks, view, { generatedAt }, "compare"),
    source, "encode", packet);
}

export function decodeDirectAgreement(checks: Checks & ConversionChecks, source: AgreementView, input: StagedAgreement) {
  return convertAgreement(checks, (view, generatedAt) => checkedPlan(checks, view, { generatedAt }, "compare", true),
    source, "decode", input);
}

// Conversion compares the same target under the packet's wait, including a closed seller's retry.
function checkedPlan(checks: Checks, source: DirectAgreementInputs, request: { generatedAt: number },
  purpose: "sign" | "compare" | "resolve", decoding = false): Result {
  try {
    const input = snapshotCanonicalJsonRead(source, "Agreement authority");
    const { record, binding, agreementApproval, candidate } = input;
    const { role, jobId, session, authority, channelId } = record;
    const time = snapshotCanonicalJsonRead(request, "Agreement time");
    const { generatedAt } = time;
    if (!isSafeTime(generatedAt) || !same(time, { generatedAt })) return refuse("invalid");
    if (!record.processedMessages || durableRfqLifecycleRecordViolation(record) !== null ||
        !same(binding, { role, jobId, authority })) return refuse("changed");
    const outcome = purpose === "resolve" ? undefined : talkState(input, purpose);
    if (outcome) return outcome;
    if (purpose === "sign" && input.closedAt !== undefined) return refuse("stopped");
    if (typeof checks.strictlyBefore !== "function" || typeof checks.classifyPurchase !== "function" ||
        typeof checks.parseRelay !== "function" ||
        typeof checks.nowMs !== "function" || typeof checks.talkAllowed !== "function") return refuse("runtime");
    const { verifiedListing, buyer, seller } = authority;
    const { listing, pin } = verifiedListing;
    const sellerClaim = AGENT.exec(session.seller.primaryClaim);
    if (!sellerClaim || !AGENT.test(session.buyer.primaryClaim)) return refuse("agreement");
    if (purpose !== "resolve") {
      try { if (checks.talkAllowed(jobId) !== true) return refuse("denied"); } catch {
        return refuse(purpose === "compare" ? "unknown" : "proof");
      }
    }
    let selection: ReturnType<Checks["classifyPurchase"]>;
    try { selection = checks.classifyPurchase(structuredClone(verifiedListing)); } catch {
      return refuse(purpose === "compare" ? "runtime" : "proof");
    }
    if ("code" in selection) return refuse(selection.code);
    if (selection.kind !== "rfq" || session.initiator !== selection.initiator ||
        session.maxTurns !== selection.maxTurns || session.timeoutMs !== selection.timeoutSec * 1_000 ||
        !authentic(session.seller.primaryClaim, ARTIFACT_SEPARATORS.Listing, pin.contentHash, listing.signature)) {
      return refuse("listing");
    }
    if (buyer.encryptionKey !== undefined || seller.encryptionKey !== undefined ||
        !boundOpenings(input, record, undefined, checks.parseRelay) || !accepted(record)) return refuse("agreement");
    const rail = { railId: "demos-native:DEM", railVersion: 1 };
    const payeeAddress = "0x" + sellerClaim[1];
    const payout = [{ railId: rail.railId, phaseIndex: 2, payeeAddress }];
    if (!same(authority.selectedRail, rail) || !same(authority.payoutBindings, payout)) return refuse("agreement");

    const saved = record.agreement?.plan ?? record.agreementProposal?.packet.plan;
    if (purpose === "sign" && role === "seller" && candidate === undefined && !saved) {
      return checkTime(input, checks, purpose) ?? refuse("waiting");
    }
    if (generatedAt < listing.validity.notBefore || generatedAt > (listing.validity.notAfter ?? Infinity)) {
      return refuse("agreement");
    }
    if (!isSafeTime(generatedAt + listing.terms.deadlineSecAfterCommit! * 1_000)) return refuse("changed");
    const derive = role === "buyer" ? deriveRfqAgreement : checks.deriveRfqAgreementForComparison;
    if (!derive) return refuse("runtime");
    const draft = derive({ ...authority, session, generatedAt });
    const deliverable = listing.offering.deliverable;
    if (deliverable.kind !== "storage-program" || !same(draft, {
      payeeBoundAgreementVersion: "1", jobId, listingRef: pin, generatedAt,
      parties: [{ role: "buyer", ...session.buyer }, { role: "seller", ...session.seller }],
      derivedFromPattern: "rfq", derivedFromChannel: { subnet: channelId, lastMessageHash: session.lastMessageHash },
      terms: {
        price: session.standingProposal!.price, rail, payoutBindings: payout, deadline: draft.terms.deadline,
        deliverable: {
          deliverableType: deliverable.kind, hash: digest(deliverable),
          ...(deliverable.schemaUrl === undefined ? {} : { schemaUrl: deliverable.schemaUrl }),
        },
      },
    })) return refuse("agreement");
    const plan = createFixedPriceAgreementSigningPlan(draft);
    if ((purpose === "sign" && role === "seller" && !candidate && !saved) ||
        (candidate !== undefined && !same(plan, candidate)) ||
        (saved && !same(plan, saved))) return refuse("agreement");
    if ((record.agreement || input.signatureSlots.agreement !== undefined) && !agreementApproval) return refuse("missing");
    const target = { generatedAt, agreementHash: plan.agreementHash };
    if ([input.signatureSlots.agreement, agreementApproval, input.reviewTarget].some(
      savedTarget => savedTarget !== undefined && !same(savedTarget, target),
    )) {
      return refuse("agreement");
    }
    if (!fitsBoth(plan, channelId)) return refuse("size");
    const failure = checkTime(input, checks, purpose, plan);
    if (failure) return failure;
    return { ok: true, value: plan };
  } catch {
    return refuse(decoding ? "unknown" : "agreement");
  }
}

type TalkRead = { status: "ok"; record: Readonly<LocalTalk> } |
  { status: "missing" | "unsupported" | "corrupt" | "unavailable" };
interface Host extends Pick<ConversionChecks, "nowMs" | "verifyAgreementContribution" | "talkAllowed"> {
  role: Role;
  lifecycle: Pick<DurableRfqLifecycleStore, "load">;
  /** The authenticated read adapter supplies the profile's two pure validators. */
  talk: Pick<Checks, "classifyPurchase" | "parseRelay"> & {
    load(role: Role, jobId: string): TalkRead | Promise<TalkRead>;
  };
}

async function loadLocal(host: Host, role: Role, jobId: string) {
  try {
    const lifecycle = await host.lifecycle.load(role, jobId);
    if (lifecycle.status !== "ok") return refuse(lifecycle.status === "missing" ? "missing" : "store");
    const record = snapshotCanonicalJsonRead(lifecycle.record, "RFQ lifecycle");
    const read = await host.talk.load(role, jobId);
    if (read.status !== "ok") return refuse(read.status === "missing" ? "missing" : "store");
    const { staged, evidence, ...data } = read.record;
    const talk = snapshotCanonicalJsonRead(data, "RFQ talk");
    if (record.jobId !== jobId || record.role !== role || talk.storeVersion !== 1 || !isSafeTime(talk.revision) ||
        talk.binding.role !== role || talk.binding.jobId !== jobId || record.storeVersion !== 2 ||
        typeof talk.operationId !== "string" || !talk.operationId || (role === "seller" && talk.operationId !== jobId) ||
        typeof talk.paused !== "boolean" || typeof talk.stopped !== "boolean") return refuse("changed");
    return { ok: true as const, view: { ...talk, record, staged, evidence } };
  } catch {
    return refuse("store");
  }
}

function withinLimit({ record: { role, session }, limits, settings }: LocalView) {
  const buyer = role === "buyer";
  if (buyer ? !limits?.topPrice : !settings) return false;
  const limit = buyer ? limits!.topPrice : settings!.lowestPrice;
  if (limit === undefined || !session.agreed) return true;
  try {
    if (assertPositiveAmount(limit) !== limit) return false;
  } catch {
    return false;
  }
  const order = compareDecimal(session.agreed.amount, limit);
  return buyer ? order <= 0 : order >= 0;
}

type Resolved = Extract<Awaited<ReturnType<typeof resolveExchange>>, { ok: true }>["value"] & { live: boolean };

async function resolveLocal(checks: Checks & ConversionChecks, view: LocalView, source: DirectAgreementInputs,
  agreementHash: string, before: number) {
  const { record, stopped, paused, terminalCause, B, closedAt } = view;
  if (!record.agreement?.finalized || closedAt === undefined) return refuse("missing");
  const plan = checkedPlan(checks, source, { generatedAt: record.agreement.plan.draft.generatedAt }, "resolve");
  if (!plan.ok) return plan;
  const result = await resolveExchange(view, agreementHash, checks.verifyAgreementContribution);
  if (!result.ok) return result;
  const now = readClock(checks);
  if (!isSafeTime(now) || now < before) return refuse("changed");
  let live = false;
  if (record.role === "buyer" && view.commitment === undefined && now <= B && !stopped && !paused && terminalCause === undefined) {
    try { live = checks.talkAllowed(record.jobId) === true; } catch { live = false; }
    const current = readClock(checks);
    if (!isSafeTime(current) || current < now) return refuse("changed");
    live &&= current <= B;
  }
  return { ok: true as const, value: { ...result.value, live } };
}

/** The caller holds the job lock. Only the buyer may use a live result to adopt the price. */
export function directAgreement(host: Host, jobId: string, operation: "plan", input: { generatedAt: number }): Promise<Result>;
export function directAgreement(host: Host, jobId: string, operation: "encode", input: AgreementPacket): Promise<Conversion<Uint8Array>>;
export function directAgreement(host: Host, jobId: string, operation: "decode", input: StagedAgreement): Promise<Conversion<AgreementPacket>>;
export function directAgreement(host: Host, jobId: string, operation: "resolve", input: { agreementHash: string }): Promise<Conversion<Resolved>>;
export async function directAgreement(host: Host, jobId: string, operation: string, input: unknown): Promise<Conversion<unknown>> {
  try {
    if (arguments.length !== 4 || !isCanonicalJobId(jobId) ||
        !["plan", "encode", "decode", "resolve"].includes(operation)) return refuse("invalid");
    const role = host?.role;
    if ((role !== "buyer" && role !== "seller") || [host.lifecycle?.load, host.talk?.load,
      host.talk?.parseRelay, host.talk?.classifyPurchase, host.nowMs, host.talkAllowed,
      host.verifyAgreementContribution].some(fn => typeof fn !== "function")) return refuse("runtime");
    const stage = input as StagedAgreement;
    const request = operation === "decode" ? { ...stage, bytes: copyRawBytes(stage?.bytes, { maxBytes: 16_380 }) }
      : snapshotCanonicalJsonRead(input, "Agreement request");
    const agreementHash = (request as Target)?.agreementHash;
    if (operation === "resolve" && (!is(hash(), agreementHash) || !same(request, { agreementHash }))) return refuse("invalid");

    for (let attempt = 0; attempt < 2; attempt++) {
      const loaded = await loadLocal(host, role, jobId);
      if (!loaded.ok) return loaded;
      const view = loaded.view;
      const { record, signatureSlots, staged, evidence, ...data } = view;
      const before = host.nowMs();
      if (!isSafeTime(before) || !isSafeTime(view.lastClock) || before < Math.max(view.lastClock, record.updatedAt)) {
        return refuse("changed");
      }
      if (view.terminalCause === "agreement" && view.closedAt === undefined) return refuse("agreement");
      if (operation !== "resolve" && (view.purchase !== undefined || view.commitment !== undefined)) return refuse("changed");
      // A saved mismatch can return before the converter reaches plan replay.
      if (operation === "decode" && evidence !== undefined && durableRfqLifecycleRecordViolation(record) !== null) {
        return refuse("changed");
      }
      if (!withinLimit(view)) return refuse("limits");
      if (operation !== "resolve" && record.agreement && (!signatureSlots.agreement?.signature ||
          !same(signatureSlots.agreement.signature, record.agreement.contributions[role === "buyer" ? 0 : 1]?.signature))) {
        return refuse("agreement");
      }
      const slots = structuredClone(signatureSlots);
      if (slots.agreement) delete slots.agreement.signature;
      const source = { ...data, record, signatureSlots: slots };
      let changed = false;
      let reloadFailure: ReturnType<typeof refuse> | undefined;
      const checks: Checks & ConversionChecks = {
        deriveRfqAgreementForComparison, parseRelay: host.talk.parseRelay, classifyPurchase: host.talk.classifyPurchase,
        strictlyBefore: (end, deadline) => end < deadline, nowMs: () => host.nowMs(),
        talkAllowed: id => !changed && host.talkAllowed(id), sellerBinding: () => view.agreementBinding ?? null,
        async verifyAgreementContribution(part) {
          if (changed) return "indeterminate";
          try { return await host.verifyAgreementContribution(part); }
          finally {
            const latest = await loadLocal(host, role, jobId);
            if (!latest.ok) reloadFailure = latest;
            changed = !latest.ok || latest.view.revision !== view.revision || latest.view.record.revision !== record.revision;
          }
        },
      };
      if (operation === "plan") return planDirectAgreement(checks, source, request as { generatedAt: number });
      const result = operation === "resolve" ? await resolveLocal(checks, view, source, agreementHash, before)
        : operation === "encode" ? await encodeDirectAgreement(checks, source, request as AgreementPacket)
        : await decodeDirectAgreement(checks, { ...source, staged, evidence }, request as StagedAgreement);
      if (reloadFailure) return reloadFailure;
      if (!changed) return result;
    }
    return refuse("changed");
  } catch (error) {
    if (error instanceof RawJsonAdmissionError && error.code === "BYTE-INPUT-REQUIRED") return refuse("invalid");
    if (operation === "decode" && !(error instanceof RawJsonAdmissionError)) return refuse("unknown");
    return refuse(error instanceof RawJsonAdmissionError && error.code === "BYTE-LIMIT-EXCEEDED" ? "size" : "agreement");
  }
}
