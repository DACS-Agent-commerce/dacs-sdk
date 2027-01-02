import type { PayeeBoundAgreementDocument, PriceTerm } from "../artifacts/types.js";
import { isExactJsonRecord, isPayeeBoundAgreementDocument } from "../artifacts/validators.js";
import { canonicalizeDecimal } from "../canonical/decimal.js";
import { contentHash } from "../canonical/hash.js";
import { validatePricingBinding } from "../negotiate/commitment.js";
type DurableRfqAgreementAuthority = import("../negotiate/durableRfqLifecycle.js").DurableRfqAgreementAuthority;
import { isCanonicalJobId } from "../negotiate/jobId.js";
import type { RfqSessionState } from "../negotiate/rfq.js";
import { deriveProposedRfqAgreement, deriveRfqAgreement, GENERATED_AT_SKEW_MS } from "../negotiate/rfqAgreement.js";
import { rangeEnds } from "./rangeEnds.js";
import { amountOs, classifyPurchase } from "./negotiatedListing.js";
import { hasKeys, isHash, isUint, sameCanonical } from "./validate.js";

type Purpose = "adopt" | "commit" | "pay" | "deliver";
type Pointer = { operationId: string; jobId: string; agreementHash: string };
type Resolved = {
  agreement: PayeeBoundAgreementDocument;
  agreementHash: string;
  rfqSession: RfqSessionState | null;
  output: object;
  contextDelta: object;
  phaseSummary: object;
  live: boolean;
};
type Failure = { ok: false; code: string };
type Result = { ok: true; value: Resolved } | Failure;
type RfqState = {
  lifecycle: { revision: number; session: RfqSessionState; finalized?: PayeeBoundAgreementDocument };
  talk: {
    revision: number; endsAt: number; closedAt?: number;
    terminal?: "stopped" | "late" | "expired"; purchase?: Pointer;
  };
};
type Job = {
  priceTalk?: true; // Explicit opt-in to the direct Agreement resolver and its phase array.
  lifecycle?: RfqState["lifecycle"];
  talk?: RfqState["talk"];
  role: "buyer" | "seller";
  operationId: string;
  jobId: string;
  authority: DurableRfqAgreementAuthority;
  stopped: boolean;
  // The saved ends.session is the only source for the seller's talk end, and the host never lowers, renews or clears it.
  ends: { session: number; approval?: number; delegation: number; command: number };
  preparedAt?: number;
  queuedAt?: number;
  handedOffAt?: number;
  arrivedAt?: number;
  boundHash?: string;
  // Only the buyer's read adapter supplies the first send time from the saved job.
  readingRequest?: number;
  admission?: { agreementHash: string; admittedAt: number };
  topPrice?: string; adopted?: { agreementHash: string; amountOs: string };
  commitment?: { agreementHash: string; pattern: string; chain: string };
  paid?: true; // Set only with the saved claim of the verified payment.
  liveChain?: string;
};
type RfqJob = Job & RfqState;
type Awaitable<T> = T | Promise<T>;

interface Host {
  // Hold the cross-process job lock through all awaits, Stop and closure. Re-entry can deadlock.
  withJob(jobId: string, run: () => Promise<Result>): Awaitable<Result>;
  // Return a fresh snapshot independent of later writes.
  read(jobId: string): Awaitable<Job | undefined>;
  // Persist the highest safe millisecond reading across saved, wall and elapsed time or throw.
  clock(jobId: string): Awaitable<number>;
  // Return strictly true only with matching credentials, original scope and digest, approval and seller binding.
  // Check request authentication, pause and command generation. Leave job untouched.
  // Retain historical rights without renewal. Committed delivery checks the saved talk window without rechecking expiry.
  authorized(job: Job, hash: string, purpose: Purpose): Awaitable<boolean>;
  // Check active RFQ permission only until verified commitment.
  talkAllowed?(jobId: string): Awaitable<boolean>;
  // Within a time limit verify both signatures against the saved plan locally. Only a current, permitted talk is live.
  resolve(jobId: string, operation: "resolve", input: string | { agreementHash: string }): Awaitable<Result>;
  // Atomically require both revisions, no Stop, eligible nonterminal talk and clock <= through, save and release the reservation.
  swap(job: RfqJob, purchase: Pointer, through: number): Awaitable<boolean>;
  // The seller can require fresh payment verification for the committed order.
  verifiedPaid?(job: Job, hash: string): Awaitable<boolean>;
}

const refuse = (code: string): Failure => ({ ok: false, code });

function canonicalAmountOs(amount: string): string | undefined {
  const os = amountOs(amount);
  return os && canonicalizeDecimal(amount) === amount ? os : undefined;
}

function exactPrice(price: PriceTerm, job: Job): string | Failure {
  if (!hasKeys(price, ["amount", "currency"]) || price.currency !== "DEM") return refuse("agreement");
  const os = canonicalAmountOs(price.amount);
  if (!os) return refuse("agreement");
  if (job.role === "buyer") {
    const top = canonicalAmountOs(job.topPrice ?? "");
    if (!top || BigInt(os) > BigInt(top)) return refuse("limits");
  }
  return os;
}

function hasTalk(job: Job): job is RfqJob {
  if (!job.talk || !isUint(job.talk.revision)) return false;
  return isUint(job.lifecycle?.revision);
}

function matchesFinal(job: RfqJob, value: Resolved): boolean {
  const { session, finalized } = job.lifecycle;
  const { signatures, ...draft } = value.agreement;
  const derive = job.role === "seller" ? deriveProposedRfqAgreement : deriveRfqAgreement;
  try {
    return sameCanonical(finalized, value.agreement) && sameCanonical(session, value.rfqSession) &&
      session.jobId === job.jobId && session.status === "accepted" &&
      signatures.length === 2 && signatures[0]?.party === session.buyer.primaryClaim &&
      signatures[1]?.party === session.seller.primaryClaim &&
      sameCanonical(draft, derive({ ...job.authority, session, generatedAt: draft.generatedAt }));
  } catch {
    return false;
  }
}

function talkEnd(job: RfqJob): number {
  return job.role === "buyer" ? job.talk.endsAt : job.ends.session - 1_800_000;
}

function checkTime(job: RfqJob, value: Resolved, purpose: Purpose, now: number, wait: number): Failure | { through: number } | undefined {
  const { ends, talk, admission, preparedAt } = job;
  const buyer = job.role === "buyer";
  const { generatedAt, terms: { deadline } } = value.agreement;
  const end = talkEnd(job);
  const start = buyer ? job.queuedAt : job.arrivedAt;
  if (!isUint(now) || !isUint(end) || !isUint(start) || !isUint(talk.closedAt)) return refuse("runtime");
  const limit = start + wait + (buyer ? 30_000 : 0);
  if (!isUint(limit) || start > talk.closedAt || talk.closedAt > now) return refuse("changed");
  if (generatedAt > end - wait - 30_000 || talk.closedAt > Math.min(end, limit)) return refuse("late");
  if (!buyer && Math.abs(start - generatedAt) > GENERATED_AT_SKEW_MS) return refuse("agreement");
  if (job.commitment && purpose === "deliver") return;
  const checked = rangeEnds(job.role, ends, deadline);
  if (!checked.ok) return checked;
  const { times } = checked;
  if (buyer) {
    if (!isUint(preparedAt) || generatedAt < preparedAt) return refuse("agreement");
    if (!isUint(ends.approval)) return refuse("missing");
    const { validity, terms } = job.authority.verifiedListing.listing;
    const deliveryMs = terms.deadlineSecAfterCommit! * 1_000;
    const deliveryEnd = preparedAt + deliveryMs;
    const twoHours = preparedAt + 7_200_000;
    if (!isUint(deliveryMs) || !isUint(twoHours) || !isUint(deliveryEnd)) return refuse("runtime");
    if (end > Math.min(twoHours, deliveryEnd, validity.notAfter ?? Infinity) - 1_800_000) return refuse("late");
    if (times.some(time => time > twoHours)) return refuse("late");
  }
  if (times.some(time => !isUint(time) || time >= deadline)) return refuse("agreement");
  if (times.some(time => time > end + 1_800_000)) return refuse("late");
  if (purpose === "pay") {
    const payEnd = Math.min(ends.session, ends.approval ?? deadline, ends.delegation, deadline);
    const handoff = job.handedOffAt ?? now;
    if (!isUint(handoff) || handoff < talk.closedAt || handoff > now) return refuse("changed");
    if (handoff > payEnd - 420_000) return refuse("late");
    return now >= payEnd ? refuse("expired") : undefined;
  }

  const requestEnd = end + 1_260_000;
  const committing = purpose === "commit" && !job.commitment;
  if (buyer && committing) {
    const sent = job.readingRequest === undefined ? now : job.readingRequest;
    if (!isUint(sent) || sent < talk.closedAt || sent > now) return refuse("changed");
    if (sent > requestEnd) return refuse("late");
  }
  if (!buyer && (!talk.purchase || purpose === "adopt" || committing)) {
    if (!admission || !isUint(admission.admittedAt)) return refuse("missing");
    if (admission.agreementHash !== value.agreementHash || admission.admittedAt < talk.closedAt ||
        admission.admittedAt > now) return refuse("changed");
    if (admission.admittedAt > requestEnd) return refuse("late");
  }
  const cutoff = buyer ? end : requestEnd;
  if (!talk.purchase || (buyer && !job.adopted)) {
    if (now > cutoff) return refuse("late");
    if (buyer && value.live !== true) return refuse("denied");
  }
  const expires = Math.min(...times);
  if (now >= expires) return refuse("expired");
  if (!talk.purchase) return { through: Math.min(cutoff, expires - 1) };
}

async function checkDeal(
  job: Job, value: Resolved, hash: string, purpose: Purpose, host: Host,
  selection: Exclude<ReturnType<typeof classifyPurchase>, Failure>,
): Promise<Failure | { job: RfqJob; pointer: Pointer; through: number } | undefined> {
  if (!value || !Object.getOwnPropertyDescriptor(value, "agreement")?.value) return refuse("missing");
  if (!hasKeys(value, ["agreement", "agreementHash", "rfqSession", "output", "contextDelta", "phaseSummary", "live"]) ||
      typeof value.live !== "boolean" ||
      !isExactJsonRecord(value.output) || !isExactJsonRecord(value.contextDelta)) return refuse("agreement");
  const { kind } = selection;
  const direct = job.priceTalk === true && kind === "rfq";
  if (direct ? !Array.isArray(value.phaseSummary) || !isExactJsonRecord({ summary: value.phaseSummary }) ||
      !sameCanonical(value.phaseSummary, [{ index: 0, kind: "negotiate-rfq", outcome: "ok" }])
    : !isExactJsonRecord(value.phaseSummary)) return refuse("agreement");
  const { agreement } = value;
  const pattern = kind === "fixed" ? "fixed-price" : "rfq";
  if (!isPayeeBoundAgreementDocument(agreement) || agreement.derivedFromPattern !== pattern ||
      agreement.jobId !== job.jobId || !sameCanonical(agreement.listingRef, job.authority.verifiedListing.pin) ||
      value.agreementHash !== hash || contentHash({ ...agreement }) !== hash) return refuse("agreement");
  const { commitment } = job;
  if (commitment ? commitment.pattern !== pattern || commitment.agreementHash !== hash :
      purpose === "pay" || purpose === "deliver") return refuse("commitment");
  if (kind === "fixed") {
    if (value.rfqSession !== null) return refuse("agreement");
    try {
      validatePricingBinding(job.authority.verifiedListing.listing, agreement, pattern);
    } catch {
      return refuse("agreement");
    }
    return;
  }
  if (!hasTalk(job) || job.talk.closedAt === undefined) return refuse("missing");
  if (!job.lifecycle.finalized || job.lifecycle.session == null) return refuse("missing");
  const { session } = job.lifecycle;
  if ("choice" in selection || session.timeoutMs !== selection.timeoutSec * 1000 || session.initiator !== selection.initiator ||
      session.maxTurns !== selection.maxTurns || !matchesFinal(job, value)) return refuse("agreement");
  const os = exactPrice(agreement.terms.price, job);
  if (typeof os !== "string") return os;
  const { role, jobId, operationId, adopted, talk } = job;
  const pointer = { operationId: role === "seller" ? jobId : operationId, jobId, agreementHash: hash };
  if (talk.purchase && !sameCanonical(talk.purchase, pointer)) return refuse("changed");
  if (adopted && (!talk.purchase || !sameCanonical(adopted, { agreementHash: hash, amountOs: os }))) return refuse("changed");
  if ((purpose !== "adopt" || commitment) && (!talk.purchase || (role === "buyer" && !adopted))) return refuse("missing");
  const time = checkTime(job, value, purpose, await host.clock(jobId), selection.timeoutSec * 1000);
  if (time && "through" in time) return { job, pointer, through: time.through };
  return time;
}

async function permission(
  host: Host, job: Job, hash: string, purpose: Purpose,
  selection: Exclude<ReturnType<typeof classifyPurchase>, Failure>,
) {
  const { kind } = selection;
  const pattern = kind === "fixed" ? "fixed-price" : "rfq";
  const delivery = purpose === "deliver" && job.commitment;
  const fresh = kind === "rfq" && job.role === "seller" && host.verifiedPaid !== undefined;
  const paid = delivery && (fresh ? await host.verifiedPaid?.(job, hash) === true : job.paid === true);
  if ((job.stopped !== false || (delivery && fresh && job.talk?.terminal === "stopped")) && !paid) return refuse("stopped");
  if (paid && (delivery.agreementHash !== hash || delivery.pattern !== pattern)) return refuse("commitment");
  if (job.role === "seller" && purpose === "pay") return refuse("denied");
  if (kind === "rfq") {
    if (job.role === "seller" && job.operationId !== job.jobId) return refuse("changed");
    const terminal = job.talk?.terminal;
    // After commitment a talk ending is evidence only, also for the exact repeat of adopt.
    if (!job.commitment && terminal !== undefined) {
      return refuse(["stopped", "late", "expired"].includes(terminal) ? terminal : "changed");
    }
    if (job.role === "seller" && !job.commitment && job.boundHash !== hash) return refuse("commitment");
  }
  if (await host.authorized(job, hash, purpose) !== true) return refuse("denied");
  if (kind === "fixed") return;
  if (!job.commitment) {
    if (typeof host.talkAllowed !== "function") return refuse("runtime");
    if (await host.talkAllowed(job.jobId) !== true) return refuse("denied");
  } else if (job.role === "seller" && (!job.liveChain || job.liveChain !== job.commitment.chain)) return refuse("commitment");
}

/** An ok holds only under the job lock. Recheck Stop at each write. Deliver alone proves no payment. */
export async function purchaseDeal(host: Host, jobId: string, agreementHash: string, purpose: Purpose): Promise<Result> {
  if (arguments.length !== 4 || !isCanonicalJobId(jobId) || !isHash(agreementHash) ||
      !["adopt", "commit", "pay", "deliver"].includes(purpose)) return refuse("invalid");
  const hooks = ["withJob", "read", "authorized", "resolve", "swap", "clock"] as const;
  if (hooks.some(name => typeof host?.[name] !== "function")) return refuse("runtime");
  try {
    return await host.withJob(jobId, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const job = await host.read(jobId);
        if (!job?.authority) return refuse("missing");
        if (job.jobId !== jobId || typeof job.operationId !== "string" || !job.operationId ||
            !["buyer", "seller"].includes(job.role)) return refuse("changed");
        const { verifiedListing } = job.authority;
        const selection = classifyPurchase(verifiedListing);
        // Only a price range reads the talk. A fixed price stands on the pinned Listing alone.
        const range = "kind" in selection && selection.kind === "rfq";
        if (range && typeof job.talk !== "object") return refuse("changed");
        if ("ok" in selection) return selection;
        if (range && !hasTalk(job)) return refuse("changed");
        const denied = await permission(host, job, agreementHash, purpose, selection);
        if (denied) return denied;
        const input = job.priceTalk === true && range ? { agreementHash } : agreementHash;
        const result = await host.resolve(jobId, "resolve", input);
        if (!hasKeys(result, ["ok", "value"]) || result.ok !== true) {
          return hasKeys(result, ["ok", "code"]) && result.ok === false && typeof result.code === "string" && result.code
            ? refuse(result.code) : refuse("invalid");
        }
        const current = await host.read(jobId);
        if (!current?.authority) return refuse("missing");
        if (range && (current.priceTalk !== job.priceTalk || current.talk?.revision !== job.talk?.revision ||
            current.lifecycle?.revision !== job.lifecycle?.revision)) continue;
        if (current.jobId !== jobId || current.operationId !== job.operationId || current.role !== job.role ||
            !sameCanonical(current.authority, job.authority)) return refuse("changed");
        const changed = await permission(host, current, agreementHash, purpose, selection);
        if (changed) return changed;
        const check = await checkDeal(current, result.value, agreementHash, purpose, host, selection);
        if (!check) return result;
        if ("ok" in check) return check;
        if (await host.swap(check.job, check.pointer, check.through) === true) return result;
      }
      return refuse("changed");
    });
  } catch {
    return refuse("store");
  }
}
