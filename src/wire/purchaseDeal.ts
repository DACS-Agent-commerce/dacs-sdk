import type { PayeeBoundAgreementDocument, PriceTerm } from "../artifacts/types.js";
import { isExactJsonRecord, isPayeeBoundAgreementDocument } from "../artifacts/validators.js";
import { canonicalizeDecimal } from "../canonical/decimal.js";
import { contentHash } from "../canonical/hash.js";
import { validatePricingBinding } from "../negotiate/commitment.js";
import type { DurableRfqAgreementAuthority } from "../negotiate/durableRfqLifecycle.js";
import { isCanonicalJobId } from "../negotiate/jobId.js";
import type { RfqSessionState } from "../negotiate/rfq.js";
import { deriveProposedRfqAgreement, deriveRfqAgreement, GENERATED_AT_SKEW_MS } from "../negotiate/rfqAgreement.js";
import { amountOs, classifyPurchase } from "./negotiatedListing.js";
import { hasKeys, isHash, isUint, sameCanonical } from "./validate.js";

type Purpose = "adopt" | "commit" | "pay" | "deliver";
type Pointer = { operationId: string; jobId: string; agreementHash: string };
type Resolved = {
  agreement: PayeeBoundAgreementDocument; agreementHash: string;
  rfqSession: RfqSessionState | null; live: boolean;
  output: object; contextDelta: object; phaseSummary: object;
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
type Job = Partial<RfqState> & {
  role: "buyer" | "seller"; operationId: string; jobId: string;
  authority: DurableRfqAgreementAuthority; stopped: boolean;
  // session is the end saved when the talk began, the only source; the host never lowers or clears it.
  ends: { session: number; approval?: number; delegation: number; command: number };
  preparedAt?: number; queuedAt?: number; handedOffAt?: number;
  arrivedAt?: number; boundHash?: string;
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
  resolve(jobId: string, operation: "resolve", hash: string): Awaitable<Result>;
  // Atomically require both revisions, no Stop, eligible nonterminal talk and clock <= through, save and release the reservation.
  swap(job: RfqJob, purchase: Pointer, through: number): Awaitable<boolean>;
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

const hasTalk = (job: Job): job is RfqJob => isUint(job.lifecycle?.revision) && isUint(job.talk?.revision);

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

function checkTime(job: RfqJob, value: Resolved, purpose: Purpose, now: number): Failure | { through: number } | undefined {
  const { ends, talk, admission, preparedAt } = job;
  const buyer = job.role === "buyer";
  const { generatedAt, terms: { deadline } } = value.agreement;
  const end = buyer ? talk.endsAt : ends.session - 1_800_000;
  const wait = job.lifecycle.session.timeoutMs;
  const start = buyer ? job.queuedAt : job.arrivedAt;
  if (!isUint(now) || !isUint(end) || !isUint(start) || !isUint(talk.closedAt)) return refuse("runtime");
  const limit = start + wait + (buyer ? 30_000 : 0);
  if (!isUint(limit) || start > talk.closedAt || talk.closedAt > now) return refuse("changed");
  if (generatedAt > end - wait - 30_000 || talk.closedAt > Math.min(end, limit)) return refuse("late");
  if (!buyer && Math.abs(start - generatedAt) > GENERATED_AT_SKEW_MS) return refuse("agreement");
  if (job.commitment && purpose === "deliver") return;
  const times = [ends.session, ends.delegation, ends.command];
  if (buyer) {
    if (!isUint(preparedAt) || generatedAt < preparedAt) return refuse("agreement");
    if (!isUint(ends.approval)) return refuse("missing");
    times.push(ends.approval);
    const { validity, terms } = job.authority.verifiedListing.listing;
    const deliveryEnd = preparedAt + terms.deadlineSecAfterCommit! * 1000;
    const twoHours = preparedAt + 7_200_000;
    if (!isUint(twoHours) || !isUint(deliveryEnd)) return refuse("runtime");
    if (end > Math.min(twoHours, deliveryEnd, validity.notAfter ?? Infinity) - 1_800_000) return refuse("late");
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
  if (buyer && committing && now > requestEnd) return refuse("late");
  if (!buyer && (purpose === "adopt" || committing)) {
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
      ![value.output, value.contextDelta, value.phaseSummary].every(isExactJsonRecord)) return refuse("agreement");
  const { agreement } = value;
  const pattern = selection.kind === "fixed" ? "fixed-price" : "rfq";
  if (!isPayeeBoundAgreementDocument(agreement) || agreement.derivedFromPattern !== pattern ||
      agreement.jobId !== job.jobId || !sameCanonical(agreement.listingRef, job.authority.verifiedListing.pin) ||
      value.agreementHash !== hash || contentHash({ ...agreement }) !== hash) return refuse("agreement");
  const { commitment } = job;
  if (commitment ? commitment.pattern !== pattern || commitment.agreementHash !== hash :
      purpose === "pay" || purpose === "deliver") return refuse("commitment");
  if (selection.kind === "fixed") {
    if (value.rfqSession !== null) return refuse("agreement");
    try {
      validatePricingBinding(job.authority.verifiedListing.listing, agreement, pattern);
    } catch {
      return refuse("agreement");
    }
    return;
  }
  if (!hasTalk(job) || !job.lifecycle.finalized || job.lifecycle.session == null ||
      job.talk.closedAt === undefined) return refuse("missing");

  const { role, jobId, operationId, adopted, talk, lifecycle: { session } } = job;
  if (session.timeoutMs !== selection.timeoutSec * 1000 || session.initiator !== selection.initiator ||
      session.maxTurns !== selection.maxTurns || !matchesFinal(job, value)) return refuse("agreement");
  const os = exactPrice(agreement.terms.price, job);
  if (typeof os !== "string") return os;
  const pointer = { operationId: role === "seller" ? jobId : operationId, jobId, agreementHash: hash };
  if (talk.purchase && !sameCanonical(talk.purchase, pointer)) return refuse("changed");
  if (adopted && (!talk.purchase || !sameCanonical(adopted, { agreementHash: hash, amountOs: os }))) return refuse("changed");
  if ((purpose !== "adopt" || commitment) && (!talk.purchase || (role === "buyer" && !adopted))) return refuse("missing");
  const time = checkTime(job, value, purpose, await host.clock(jobId));
  if (time && "through" in time) return { job, pointer, through: time.through };
  return time;
}

async function permission(host: Host, job: Job, hash: string, purpose: Purpose, kind: "fixed" | "rfq") {
  const recovery = purpose === "deliver" && job.paid === true && job.commitment;
  if (job.stopped !== false && !recovery) return refuse("stopped");
  if (recovery && (recovery.agreementHash !== hash ||
      recovery.pattern !== (kind === "fixed" ? "fixed-price" : "rfq"))) return refuse("commitment");
  if (job.role === "seller" && purpose === "pay") return refuse("denied");
  if (kind === "rfq") {
    if (job.role === "seller" && job.operationId !== job.jobId) return refuse("changed");
    const terminal = job.talk?.terminal;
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
        const selection = classifyPurchase(job.authority.verifiedListing);
        if ("ok" in selection) return selection;
        if (selection.kind === "rfq" && !hasTalk(job)) return refuse("changed");
        const denied = await permission(host, job, agreementHash, purpose, selection.kind);
        if (denied) return denied;
        const result = await host.resolve(jobId, "resolve", agreementHash);
        if (!hasKeys(result, ["ok", "value"]) || result.ok !== true) {
          return hasKeys(result, ["ok", "code"]) && result.ok === false && typeof result.code === "string" && result.code
            ? refuse(result.code) : refuse("invalid");
        }
        const current = await host.read(jobId);
        if (!current?.authority) return refuse("missing");
        if (current.talk?.revision !== job.talk?.revision || current.lifecycle?.revision !== job.lifecycle?.revision) continue;
        if (current.jobId !== jobId || current.operationId !== job.operationId || current.role !== job.role ||
            !sameCanonical(current.authority, job.authority)) return refuse("changed");
        const changed = await permission(host, current, agreementHash, purpose, selection.kind);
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
