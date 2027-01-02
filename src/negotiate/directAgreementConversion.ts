import { canonicalize } from "../canonical/index.js";
import { copyRawBytes, RawJsonAdmissionError } from "../canonical/rawJson.js";
import { snapshotCanonicalJsonRead } from "../canonical/snapshot.js";
import { hash, is } from "../internal/schema.js";
import type { DirectAgreementInputs, planDirectAgreement } from "./directAgreement.js";
import {
  agreementPackets, readDirectInner, refuse, verifyDirectExchange, type Conversion, type MismatchEvidence,
} from "./directAgreementPackets.js";
import type {
  RfqLifecycleAgreementContributionPacket, RfqLifecycleAgreementProposalPacket,
} from "./durableRfqLifecycle.js";
import type { FixedPriceAgreementContributionVerifier } from "./fixedPriceExchange.js";
import { isSafeTime } from "./rfq.js";
import { GENERATED_AT_SKEW_MS } from "./rfqAgreement.js";

export type AgreementPacket = RfqLifecycleAgreementProposalPacket | RfqLifecycleAgreementContributionPacket;
export type StagedAgreement = { kind: "propose" | "complete"; bytes: Uint8Array; label: string; observedAt: number };
/** `revision` and `record` must be read live across the async verifier call. */
export type AgreementView = DirectAgreementInputs & {
  revision: number;
  staged?: StagedAgreement;
  evidence?: unknown;
  generation?: number;
  purchase?: unknown;
};
export interface ConversionChecks {
  nowMs(): number;
  talkAllowed(jobId: string): boolean;
  verifyAgreementContribution: FixedPriceAgreementContributionVerifier;
  sellerBinding?(jobId: string): { agreementHash: string; generation: number } | null;
}

type Compare = (input: DirectAgreementInputs, generatedAt: number) => ReturnType<typeof planDirectAgreement>;
type Inner = ReturnType<typeof agreementPackets>["inner"];
type SavedStaged = { parsed: Record<string, unknown> | unknown; bytes: Uint8Array; label: string; observedAt: number };
type SavedEvidence = { bytes: Uint8Array; label: string; observedAt: number };
const same = (left: unknown, right: unknown) => canonicalize(left) === canonicalize(right);
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const limits = { maxBytes: 16_380 };

function copyLimited(bytes: Uint8Array, rfq = false): Conversion<Uint8Array> {
  try {
    return { ok: true, value: copyRawBytes(bytes, limits) };
  } catch (error) {
    if (rfq && !(error instanceof RawJsonAdmissionError)) return refuse("unknown");
    return refuse(error instanceof RawJsonAdmissionError && error.code === "BYTE-LIMIT-EXCEEDED" ? "size" : "agreement");
  }
}

function isClearComplete(value: unknown): boolean {
  return isPlainObject(value) && value.directVersion === "1" && value.kind === "complete" &&
    !Object.hasOwn(value, "canonicalChannelMessageVersion") &&
    !Object.hasOwn(value, "openVersion") &&
    !Object.hasOwn(value, "channelReceiptVersion");
}

function isSignatureShape(value: unknown): boolean {
  return isPlainObject(value) && Object.keys(value).length === 3 &&
    typeof value.party === "string" && typeof value.algorithm === "string" && typeof value.value === "string";
}

function readSavedEvidence(value: unknown): Conversion<SavedEvidence | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isPlainObject(value) || value.kind !== "malformed-complete") return { ok: true, value: undefined };
  const { bytes, label, observedAt } = value;
  if (!is(hash(), label) || !isSafeTime(observedAt)) return refuse("changed");
  const copied = copyLimited(bytes as Uint8Array);
  if (!copied.ok) return refuse("changed");
  return { ok: true, value: { bytes: copied.value, label, observedAt } };
}

function mismatchResult(evidence: SavedEvidence, alreadySaved: boolean): Conversion<never> {
  const details: MismatchEvidence = {
    kind: "malformed-complete",
    bytes: evidence.bytes,
    label: evidence.label,
    observedAt: evidence.observedAt,
    terminalCause: "agreement",
    saveOnceBeforeEnding: true,
    alreadySaved,
    requireSellerSender: true,
    noDirectEffects: true,
  };
  return { ok: false, code: "agreement", evidence: details };
}

function readStagedInput(saved: StagedAgreement | undefined, input: StagedAgreement, kind: Inner["kind"], rfq = false): Conversion<SavedStaged> {
  if (!saved) return refuse("missing");
  if (!isPlainObject(saved) || !isPlainObject(input)) return refuse("agreement");
  const observedAt = input.observedAt;
  const label = input.label;
  const inputKind = input.kind;
  const inputBytes = input.bytes;
  if (!isSafeTime(observedAt)) return refuse("changed");
  if (Object.keys(input).length !== 4 || Object.keys(saved).length !== 4 || inputKind !== kind || saved.kind !== kind ||
      !is(hash(), label) || saved.label !== label || saved.observedAt !== observedAt) return refuse("agreement");
  const copied = copyLimited(saved.bytes, rfq);
  if (!copied.ok) return copied;
  const read = readDirectInner(inputBytes, rfq);
  if (!read.ok) return read;
  if (!Buffer.from(canonicalize(read.value)).equals(copied.value)) return refuse("agreement");
  // The whole object is compared to the rebuilt envelope before verification.
  return { ok: true, value: { parsed: read.value, bytes: copied.value, label, observedAt } };
}

function windowFailure(view: AgreementView, now: number, arrival: number | undefined, queued: number | undefined) {
  const { record, B, lastClock, closedAt } = view;
  const { timeoutMs, awaitingSince } = record.session;
  if (![now, lastClock, B, now + timeoutMs + 30_000].every(isSafeTime) || now < lastClock ||
      now < record.updatedAt || (arrival !== undefined && (!isSafeTime(arrival) || arrival < record.createdAt ||
      arrival > now))) return refuse("changed");
  if (record.role === "buyer") {
    if (!isSafeTime(queued) || queued > now || queued < record.agreement!.plan.draft.generatedAt ||
        queued > awaitingSince + timeoutMs) return refuse("expired");
    if (queued > B - timeoutMs - 30_000) return refuse("late");
    if (!isSafeTime(queued + timeoutMs + 30_000)) return refuse("changed");
    const ordinaryEnd = queued + timeoutMs + 30_000;
    if (now > Math.min(ordinaryEnd, B)) return refuse(B < ordinaryEnd ? "late" : "expired");
  } else {
    const first = record.agreementProposal?.arrivedAt ?? arrival;
    if (!isSafeTime(first)) return refuse("missing");
    if (closedAt !== undefined) {
      if (now > B) return refuse("late");
      if (!isSafeTime(closedAt) || !isSafeTime(queued) || closedAt < Math.max(first, queued) ||
          closedAt > lastClock || closedAt > first + timeoutMs) return refuse("changed");
    } else {
      if (!isSafeTime(first + timeoutMs) || !isSafeTime(awaitingSince + timeoutMs)) return refuse("changed");
      const ordinaryEnd = record.agreementProposal
        ? first + timeoutMs
        : Math.min(first + timeoutMs, awaitingSince + timeoutMs);
      if (now > Math.min(ordinaryEnd, B)) return refuse(B < ordinaryEnd ? "late" : "expired");
    }
  }
}

export function convertAgreement(checks: ConversionChecks, compare: Compare, source: AgreementView,
  operation: "encode", input: AgreementPacket): Promise<Conversion<Uint8Array>>;
export function convertAgreement(checks: ConversionChecks, compare: Compare, source: AgreementView,
  operation: "decode", input: StagedAgreement): Promise<Conversion<AgreementPacket>>;
export async function convertAgreement(checks: ConversionChecks, compare: Compare, source: AgreementView,
  operation: "encode" | "decode", input: AgreementPacket | StagedAgreement): Promise<Conversion<AgreementPacket | Uint8Array>> {
  try {
    if (operation !== "encode" && operation !== "decode") return refuse("invalid");
    if (typeof checks.verifyAgreementContribution !== "function" || typeof compare !== "function" ||
        typeof checks.nowMs !== "function" || typeof checks.talkAllowed !== "function") return refuse("runtime");
    const { staged, evidence, ...data } = source;
    const view = snapshotCanonicalJsonRead(data, "Agreement view");
    const { record, closedAt, generation, revision } = view;
    const { agreement, agreementProposal, role, jobId } = record;
    const encode = operation === "encode";
    const seller = role === "seller";
    const complete = encode ? seller : !seller;
    if (!isSafeTime(revision) || view.purchase !== undefined) return refuse("changed");
    if (seller && encode) {
      if (!agreement?.finalized || !isSafeTime(closedAt) || !agreementProposal) return refuse("missing");
      if (typeof checks.sellerBinding !== "function") return refuse("runtime");
    } else if (closedAt !== undefined || agreement?.finalized) return refuse("stopped");
    if ((!seller || encode) && (!agreement || !view.agreementApproval || !view.signatureSlots.agreement)) {
      return refuse("missing");
    }
    if (complete && !encode) {
      if (view.stopped !== false || view.terminalCause !== undefined || record.failure) return refuse("stopped");
      const saved = readSavedEvidence(evidence);
      if (!saved.ok) return saved;
      if (saved.value) return mismatchResult(saved.value, true);
      if (view.paused !== false) return refuse("paused");
    }

    let stagedRead: SavedStaged | undefined;
    if (!encode) {
      const read = readStagedInput(staged, input as StagedAgreement, complete ? "complete" : "propose", true);
      if (!read.ok) return read;
      stagedRead = read.value;
    }
    const received = stagedRead?.parsed;
    const rawAgreement = isPlainObject(received) && isPlainObject(received.agreement) ? received.agreement : undefined;
    const generatedAt = agreement?.plan.draft.generatedAt ?? rawAgreement?.generatedAt;
    if (!isSafeTime(generatedAt)) return refuse("agreement");
    const result = compare(view, generatedAt);
    if (!result.ok) return result;
    const plan = result.value;

    const clearComplete = complete && !encode && isClearComplete(received);
    const completeMismatch = () => clearComplete
      ? mismatchResult({ bytes: stagedRead!.bytes, label: stagedRead!.label, observedAt: stagedRead!.observedAt }, false)
      : refuse("agreement");
    const clock = () => { try { return checks.nowMs(); } catch { return NaN; } };
    const allowed = () => {
      try { return checks.talkAllowed(jobId) === true ? undefined : refuse("denied"); }
      catch { return refuse("unknown"); }
    };
    const checkBinding = () => {
      let current: ReturnType<NonNullable<ConversionChecks["sellerBinding"]>>;
      try { current = checks.sellerBinding!(jobId); } catch { return refuse("store"); }
      if (!isSafeTime(generation) || !current ||
          !same(current, { generation, agreementHash: plan.agreementHash })) return refuse("changed");
    };

    const arrival = encode ? undefined : stagedRead!.observedAt;
    let preNow: number | undefined;
    let ownEntry: typeof record.outbox[number] | undefined;
    let expectedProposal: typeof agreementPackets extends (...args: never[]) => infer R
      ? R extends { proposal: infer P } ? P : never
      : never;
    if (!encode && complete) {
      expectedProposal = agreementPackets(plan, [agreement!.contributions[0]!.signature]).proposal;
      ownEntry = record.outbox.find(e => e.packet.packetId === expectedProposal.packetId);
      if (!ownEntry || !same(ownEntry.packet, expectedProposal) || ownEntry.state === "rejected") {
        return refuse("changed");
      }
      if (agreementProposal && !same(agreementProposal.packet, expectedProposal)) return refuse("changed");
      if (!same(agreement!.plan, plan) || !same(agreement!.contributions[0], expectedProposal.buyerContribution)) {
        return refuse("changed");
      }
      preNow = clock();
      const pre = windowFailure(view, preNow, arrival, ownEntry.queuedAt);
      if (pre) return pre;
    }

    const expectedCount = complete ? 2 : 1;
    const rawSignatures = encode ? agreement!.contributions.map(c => c.signature) : rawAgreement?.signatures;
    if (!encode && (!isPlainObject(received) || Object.keys(received).length !== 4 ||
        received.directVersion !== "1" || received.kind !== (complete ? "complete" : "propose") ||
        received.channelId !== plan.draft.derivedFromChannel!.subnet || !rawAgreement ||
        !Array.isArray(rawSignatures) || rawSignatures.length !== expectedCount ||
        !rawSignatures.every(isSignatureShape))) {
      return completeMismatch();
    }
    const exchange = agreementPackets(plan, rawSignatures as Inner["agreement"]["signatures"]);
    const { inner, proposal, response } = exchange;
    const packet = response ?? proposal;
    if (complete !== !!response || (encode ? !same(packet, snapshotCanonicalJsonRead(input, "Agreement packet"))
      : !same(inner, received))) return completeMismatch();

    const entry = (!encode && complete) ? ownEntry : record.outbox.find(e => e.packet.packetId === (seller ? response : proposal)?.packetId);
    if (!encode && complete) {
      if (!same(proposal, expectedProposal!)) return completeMismatch();
    } else {
      const ours = seller ? response : proposal;
      if (ours && (!entry || !same(entry.packet, ours) || entry.state === "rejected" ||
          (encode && entry.state === "acknowledged"))) return refuse("agreement");
      if (agreementProposal && !same(agreementProposal.packet, proposal)) return refuse("agreement");
      if (agreement && (!same(agreement.plan, plan) || !same(agreement.contributions[0], proposal.buyerContribution))) {
        return refuse("agreement");
      }
      if (seller && encode && (!record.inboxPacketIds.includes(proposal.packetId) ||
          !same(agreement!.contributions[1], response!.sellerContribution) ||
          !same(agreement!.finalized, inner.agreement))) return refuse("agreement");
    }

    if (preNow === undefined) {
      preNow = clock();
      const before = windowFailure(view, preNow, arrival, entry?.queuedAt);
      if (before) return before;
    }
    if (seller && encode) {
      const boundBefore = checkBinding();
      if (boundBefore) return boundBefore;
    }
    const verified = await verifyDirectExchange(exchange, checks.verifyAgreementContribution);
    if (source.revision !== revision || source.record.revision !== record.revision ||
        source.purchase !== undefined || (seller && encode && source.closedAt !== closedAt)) return refuse("changed");
    if (source.paused !== false) return refuse("paused");
    if (source.stopped !== false || source.terminalCause !== undefined ||
        (!(seller && encode) && (source.closedAt !== undefined || source.record.agreement?.finalized !== undefined)) ||
        source.record.failure) return refuse("stopped");
    if (seller && encode) {
      const boundAfter = checkBinding();
      if (boundAfter) return boundAfter;
    }
    const permitted = allowed();
    if (permitted) return permitted;
    const postNow = clock();
    if (!isSafeTime(postNow) || postNow < preNow) return refuse("changed");
    const after = windowFailure(view, postNow, arrival, entry?.queuedAt);
    if (after) return after;
    if (!verified.ok) return complete && !encode && verified.code === "agreement" ? completeMismatch() : verified;
    if (seller && !encode && !agreement) {
      const first = agreementProposal?.arrivedAt ?? arrival!;
      if (Math.abs(generatedAt - first) > GENERATED_AT_SKEW_MS) {
        return { ok: true, value: packet, refusalOnly: true };
      }
      if (generatedAt > view.B - record.session.timeoutMs - 30_000) return refuse("late");
    }
    return { ok: true, value: encode ? new TextEncoder().encode(canonicalize(inner)) : packet };
  } catch {
    return refuse(operation === "decode" ? "unknown" : "agreement");
  }
}
