import { isDeepStrictEqual } from "node:util";
import { ARTIFACT_SEPARATORS } from "../../artifacts/registry.js";
import { verifyComponentSignature } from "../../artifacts/signatures.js";
import type { AnchorReceipt } from "../../artifacts/types.js";
import { isAnchorReceipt } from "../../artifacts/validators.js";
import { canonicalize, contentHash, sha256Hex } from "../../canonical/index.js";
import { MAX_NESTING_DEPTH } from "../../canonical/jcs.js";
import { isProxy } from "../../canonical/snapshot.js";
import { DacsError } from "../../errors.js";
import { identityBundleHash } from "../../identity/bundle.js";
import { sameCanonicalClaimIdentity } from "../../identity/claimReference.js";
import { deepFreeze } from "../../internal/deepFreeze.js";
import { isRecord } from "../../internal/isRecord.js";
import {
  verifyCompositeVerificationRecord,
  type VerifyCompositeVerificationDeps,
} from "../compositeVerification.js";
import { partyVetCompositeAddress } from "../partyVetPlan.js";
import type { OneSide, RecordCopy } from "./decide.js";
import { signedRecord, vetKey, type CopyQuestion as OwnQuestion, type OwnRecordRow, type VetRows } from "./ownRecord.js";

type Copy = Readonly<Record<string, unknown>>;

/**
 * How many copies without a proven signature are kept for one job, and how many bytes they may have together. A single
 * copy with more bytes is not looked at: no way in brings one.
 */
export const UNPROVEN_LIMIT = deepFreeze({ copies: 16, bytes: 1_048_576 } as const);

// The store takes 256 KiB of JSON. The largest list with both receipt values removed takes 2,168 bytes.
const MAX_RECEIPT_BYTES = (256 * 1024 - 2_168) / 2;

/** What this direction is about, and what was presented for it. */
export interface CopyQuestion extends OwnQuestion {
  /**
   * Hash of the recipe registry snapshot that this session uses. Null while it has none: then no record is `valid` for a
   * requirement that asks for the mere presence of a claim.
   */
  readonly sessionRecipeRegistrySnapshotHash: string | null;
}

/**
 * A finalized receipt of a proven write, or the proof that the evaluator wrote another record there. `chain`: read from
 * the address. `evaluator`: sent by the evaluator.
 */
export interface FoundReceipt {
  readonly from: "chain" | "evaluator";
  readonly receipt: Readonly<AnchorReceipt>;
}

/** Which copies of the other party's record are saved, in the row `<vetKey of the evaluator>/copies`. */
export interface CopyList {
  /** At most two. A pending place reserves its own row, `<key of the list>/<id>`, until the write is confirmed. */
  readonly proven: readonly {
    readonly id: string;
    readonly content: string;
    readonly pending?: true;
    readonly bytes?: number;
    /** The first fitting finalized receipt read from the chain that fits in the list. A weaker reading never takes it away. */
    readonly receipt?: Readonly<AnchorReceipt> | null;
  }[];
  readonly unproven: readonly { readonly id: string; readonly bytes: number; readonly pending?: true }[];
  /** Whether an unproven copy was not kept. */
  readonly leftOut: boolean;
  /** A batch had more candidates than could be checked. Two different proven records settle the direction. */
  readonly unchecked?: true;
  /** Content hashes of genuine records still waiting for a confirmed write. */
  readonly notKept: readonly string[];
}

/** One arrived copy. `text` is null when it can be neither saved nor proven, `content` while it is not proven. */
interface Arrived {
  readonly id: string;
  readonly bytes: number;
  readonly text: string | null;
  readonly checked?: { record: Copy; copy: RecordCopy };
  readonly content: string | null;
}

const EMPTY: CopyList = deepFreeze({ proven: [], unproven: [], leftOut: false, notKept: [] });

const listKey = ({ evaluation }: CopyQuestion): string =>
  `${vetKey(evaluation.evaluator, evaluation.session.job)}/copies`;

/** The evaluator signed this copy for this job and this party, whatever bundle or requirement it names. */
const isProven = (copy: RecordCopy): boolean => copy.verification.status === "valid" || copy.signed !== null;

/** What another writer put on the chain counts for nothing. What the evaluator itself sent is judged by `decidePair`. */
const countedReceipt = (found: FoundReceipt | null, evaluator: string): Readonly<AnchorReceipt> | null =>
  found !== null && (found.from === "evaluator" || sameCanonicalClaimIdentity(found.receipt.writer, evaluator))
    ? found.receipt
    : null;

const isReceiptOf = (content: string, receipt: Readonly<AnchorReceipt>, { evaluation }: CopyQuestion): boolean =>
  isAnchorReceipt(receipt) && receipt.state === "finalized" &&
  receipt.observationDisposition === "established" &&
  receipt.contentHash === content &&
  receipt.logicalAddress === partyVetCompositeAddress(evaluation.session.job, evaluation.subject) &&
  sameCanonicalClaimIdentity(receipt.writer, evaluation.evaluator);

/** Count raw UTF-8 JSON bytes, including escapes, without building any of the text. */
function withinLimit(root: Copy): boolean {
  let remaining: number = UNPROVEN_LIMIT.bytes;
  function stringFits(value: string): boolean {
    remaining -= 2;
    if (value.length > remaining) return false;
    for (let at = 0; at < value.length; at++) {
      const code = value.charCodeAt(at);
      if (code === 34 || code === 92) remaining -= 2;
      else if (code < 32) remaining -= [8, 9, 10, 12, 13].includes(code) ? 2 : 6;
      else if (code >= 0xd800 && code <= 0xdfff) {
        const next = value.charCodeAt(++at);
        if (code > 0xdbff || !(next >= 0xdc00 && next <= 0xdfff)) return false;
        remaining -= 4;
      } else remaining -= code < 128 ? 1 : code < 2048 ? 2 : 3;
      if (remaining < 0) return false;
    }
    return true;
  }

  function fits(value: unknown, depth: number): boolean {
    if (typeof value === "string") return stringFits(value);
    if (value === null || typeof value === "boolean" || typeof value === "number") {
      remaining -= String(value).length;
      return remaining >= 0 && (typeof value !== "number" || Number.isFinite(value));
    }
    if (typeof value !== "object" || depth >= MAX_NESTING_DEPTH || isProxy(value)) return false;
    remaining -= 2;
    if (remaining < 0) return false;
    if (Array.isArray(value)) {
      if (value.length * 2 - 1 > remaining) return false;
      remaining -= Math.max(0, value.length - 1);
      for (let at = 0; at < value.length; at++) {
        const item = Object.getOwnPropertyDescriptor(value, at);
        if (!item || !("value" in item) || !fits(item.value, depth + 1)) return false;
      }
    } else {
      let first = true;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        remaining -= first ? 1 : 2;
        first = false;
        if (!stringFits(key)) return false;
        const member = Object.getOwnPropertyDescriptor(value, key);
        if (!member || !("value" in member) || !fits(member.value, depth + 1)) return false;
      }
    }
    return true;
  }
  return fits(root, 0);
}

function candidate(record: Copy, { evaluation }: CopyQuestion): boolean {
  if (isProxy(record) || !isRecord(record) || !withinLimit(record)) return false;
  const field = (object: Copy, key: string): unknown => Object.getOwnPropertyDescriptor(object, key)?.value;
  const signature = field(record, "signature");
  return field(record, "jobId") === evaluation.session.job &&
    sameCanonicalClaimIdentity(field(record, "evaluatedParty"), evaluation.subject) &&
    isRecord(signature) && sameCanonicalClaimIdentity(field(signature, "signer"), evaluation.evaluator);
}

/** Checks one copy and gives it the form that `decidePair` takes. */
export async function checkCopy<TKey>(
  record: Copy,
  found: FoundReceipt | null,
  question: CopyQuestion,
  deps: VerifyCompositeVerificationDeps<TKey>,
): Promise<RecordCopy> {
  const receipt = countedReceipt(found, question.evaluation.evaluator);
  if (!candidate(record, question)) {
    return { verification: { status: "invalid", code: "record-shape" }, signed: null, receipt };
  }
  return verifyCopy(record, receipt, question, deps);
}

async function verifyCopy<TKey>(
  record: Copy,
  receipt: Readonly<AnchorReceipt> | null,
  question: CopyQuestion,
  deps: VerifyCompositeVerificationDeps<TKey>,
  ownWithoutSnapshot = false,
): Promise<RecordCopy> {
  const { evaluation, requirement, presented, sessionRecipeRegistrySnapshotHash } = question;
  const { session, evaluator, subject } = evaluation;
  const verification = await verifyCompositeVerificationRecord(record, {
    jobId: session.job,
    evaluatedParty: subject,
    bundleHash: identityBundleHash(presented.bundle),
    requirement: structuredClone(requirement),
    verifier: evaluator,
    freshness: [],
    dealSpecific: [],
    ...(sessionRecipeRegistrySnapshotHash === null
      ? {}
      // The same rule as in `ownRecord`. It needs the presented bundle, so it applies only under a snapshot.
      : { acceptedAnchoring: "in-code" as const, presence: { bundle: structuredClone(presented.bundle), sessionRecipeRegistrySnapshotHash } }),
  }, deps);
  let signed: Copy | null = null;
  if (verification.status !== "valid" && (ownWithoutSnapshot
    ? record.jobId === session.job && sameCanonicalClaimIdentity(record.evaluatedParty, subject)
    : verification.code !== "record-signature")) {
    const answer = await verifyComponentSignature({ ...record }, ARTIFACT_SEPARATORS.CompositeVerificationRecord, {
      resolvePublicKey: deps.resolvePublicKey,
      verify: deps.verify,
      isSignerAuthorized: (_artifact, { signer }) => sameCanonicalClaimIdentity(signer, evaluator),
    });
    if (answer.status === "valid") signed = record;
  }
  return { verification, signed, receipt };
}

function textOf(record: Copy, question: CopyQuestion): string | null {
  if (!candidate(record, question)) return null;
  try {
    const text = canonicalize(record);
    return Buffer.byteLength(text) > UNPROVEN_LIMIT.bytes ? null : text;
  } catch {
    return null;
  }
}

async function readArrived<TKey>(
  record: Copy,
  question: CopyQuestion,
  deps: VerifyCompositeVerificationDeps<TKey>,
): Promise<Arrived> {
  const text = textOf(record, question);
  if (text === null) return { id: "", bytes: 0, text, content: null };
  const snapshot = JSON.parse(text) as Copy;
  const copy = await verifyCopy(snapshot, null, question, deps);
  return {
    id: sha256Hex(text),
    bytes: Buffer.byteLength(text),
    text,
    checked: { record: snapshot, copy },
    content: isProven(copy) ? contentHash({ ...snapshot }) : null,
  };
}

const isSaved = (list: CopyList, copy: Arrived): boolean =>
  copy.content === null
    ? [...list.proven, ...list.unproven].some(({ id, pending }) => !pending && id === copy.id)
    : list.proven.some(({ content, pending }) => !pending && content === copy.content);

function reserve(list: CopyList, copy: Arrived): CopyList | undefined {
  const { id, bytes, content } = copy;
  if (list.proven.some((entry) => entry.id === id || entry.content === content)) return undefined;
  const existing = list.unproven.find((entry) => entry.id === id);
  if (content === null) {
    if (existing) return undefined;
    const used = list.unproven.reduce((sum, kept) => sum + kept.bytes, 0);
    const hasRoom = list.unproven.length < UNPROVEN_LIMIT.copies && used + bytes <= UNPROVEN_LIMIT.bytes;
    if (copy.text === null || !hasRoom) return list.leftOut ? undefined : { ...list, leftOut: true };
    return { ...list, unproven: [...list.unproven, { id, bytes, pending: true }] };
  }
  // Two that differ already leave the direction undecided. A third changes nothing.
  if (list.proven.length >= 2) return undefined;
  const saved = existing && !existing.pending;
  const { unchecked, ...rest } = list;
  const entry = saved ? { id, content } : { id, content, bytes, pending: true as const };
  return {
    ...rest,
    ...(unchecked && list.proven.length === 0 && { unchecked }),
    proven: [...list.proven, entry],
    unproven: list.unproven.filter((kept) => kept.id !== id),
    notKept: saved ? list.notKept : [...list.notKept, content],
  };
}

function confirm(list: CopyList | null, id: string): CopyList | undefined {
  if (!list) return undefined;
  const entry = list.proven.find((kept) => kept.id === id && kept.pending);
  if (entry) {
    return {
      ...list,
      proven: list.proven.map((kept) => kept === entry ? { id, content: entry.content } : kept),
      notKept: list.notKept.filter((content) => content !== entry.content),
    };
  }
  if (!list.unproven.some((kept) => kept.id === id && kept.pending)) return undefined;
  return {
    ...list,
    unproven: list.unproven.map((kept) => kept.id === id ? { id, bytes: kept.bytes } : kept),
  };
}

/** Only the reserved id can finish a pending write. A retry may find the row already written. */
async function keep(rows: VetRows, copy: Arrived, key: string): Promise<boolean> {
  try {
    const { id, text } = copy;
    const previous = (await rows.read<CopyList>(key)) ?? EMPTY;
    if (isSaved(previous, copy)) return true;
    if (text === null && previous.leftOut) return false;
    const list = await rows.update<CopyList>(key, (now) => reserve(now ?? EMPTY, copy));
    if (!list || text === null) return false;
    if (isSaved(list, copy)) return true;
    const places = copy.content === null ? [...list.proven, ...list.unproven] : list.proven;
    if (!places.some((entry) => entry.pending && entry.id === id)) return false;
    try {
      const saved = await rows.update<Copy>(`${key}/${id}`, (row) => row === null ? JSON.parse(text) as Copy : undefined);
      if (saved === null) return false;
    } catch {
      if (copy.content === null) {
        await rows.update<CopyList>(key, (now) => now && !now.leftOut ? { ...now, leftOut: true } : undefined);
      }
      return false;
    }
    const confirmed = await rows.update<CopyList>(key, (now) => confirm(now, id));
    return confirmed !== null && isSaved(confirmed, copy);
  } catch {
    return false;
  }
}

/** Whether this content is saved now. False: it is not, and a genuine record must be fetched again. */
export async function keepCopy<TKey>(
  rows: VetRows,
  record: Copy,
  question: CopyQuestion,
  deps: VerifyCompositeVerificationDeps<TKey>,
): Promise<boolean> {
  return keep(rows, await readArrived(record, question, deps), listKey(question));
}

/** Saves each fitting receipt beside its copy, unless that copy has one already. */
async function keepReceipts(
  rows: VetRows,
  key: string,
  saved: CopyList,
  fitting: ReadonlyMap<string, Readonly<AnchorReceipt>>,
): Promise<void> {
  const lacksReceipt = ({ content, receipt, pending }: CopyList["proven"][number]): boolean =>
    !pending && receipt == null && fitting.has(content);
  if (!saved.proven.some(lacksReceipt)) return;
  try {
    await rows.update<CopyList>(key, (now) => now === null ? undefined : {
      ...now,
      proven: now.proven.map((entry) =>
        lacksReceipt(entry) ? { ...entry, receipt: fitting.get(entry.content)! } : entry),
    });
  } catch {
    // The store is full or busy: the receipt still counts in this call.
  }
}

/**
 * The direction in which the other party evaluates us. Keeps the copies that `arrived` just now, then checks them and
 * every saved copy. A genuine record counts here also when it could not be saved. `receiptOf` is asked for proven copies
 * only. When the channel or the chain could not be read, the caller says `unavailable` itself: an empty `arrived` means
 * that nothing new was there. A buyer requiring stored proof checks the full fetch and
 * waits for a durable copy before proceeding. Its storage allowance stays unchanged.
 */
export async function otherSide<TKey>(
  rows: VetRows & { readonly requireStoredProof?: true },
  arrived: readonly { readonly from: FoundReceipt["from"]; readonly record: Copy }[],
  question: CopyQuestion,
  deps: VerifyCompositeVerificationDeps<TKey>,
  receiptOf: (record: Copy) => Promise<FoundReceipt | null>,
): Promise<OneSide> {
  const key = listKey(question);
  type Checked = NonNullable<Arrived["checked"]>;
  const checked = new Map<string, Checked>();
  const genuine: Checked[] = [];
  let leftOut = false;
  let unchecked = false;
  let missedProof = false;
  const requireStored = rows.requireStoredProof === true;
  let remaining: number = UNPROVEN_LIMIT.copies;
  for (const source of ["chain", "evaluator"] as const) {
    for (const arrival of arrived) {
      if (arrival?.from !== source) continue;
      if (!requireStored && source === "evaluator" && remaining === 0) {
        unchecked = true;
        break;
      }
      const copy = await readArrived(arrival.record, question, deps);
      if (copy.checked) {
        if (source === "evaluator") remaining--;
        // Bound the buyer's cache too. A saved cache miss is verified again below.
        if (!requireStored || checked.size < UNPROVEN_LIMIT.copies + 2) checked.set(copy.id, copy.checked);
      }
      if (await keep(rows, copy, key)) continue;
      if (copy.content === null) leftOut = true;
      else if (requireStored) missedProof = true;
      else genuine.push(copy.checked!);
    }
  }
  if (unchecked) {
    try {
      await rows.update<CopyList>(key, (now) => {
        const list = now ?? EMPTY;
        if (list.unchecked || list.proven.length >= 2) return undefined;
        return { ...list, leftOut: true, unchecked: true };
      });
    } catch {
      // The unanswered arrivals still count in this call.
    }
  }

  const list = (await rows.read<CopyList>(key)) ?? EMPTY;
  if (missedProof && list.proven.length < 2) {
    return { for: question.evaluation, state: "unavailable" };
  }
  const kept: Checked[] = [];
  for (const { id, pending } of [...list.proven, ...list.unproven]) {
    if (pending) {
      leftOut = true;
      continue;
    }
    const record = await rows.read<Copy>(`${key}/${id}`);
    if (record === null) throw new DacsError("a saved copy of the other party's Vet record is missing");
    const fresh = checked.get(id);
    kept.push(fresh && isDeepStrictEqual(record, fresh.record)
      ? fresh
      : { record, copy: await checkCopy(record, null, question, deps) });
  }

  const copies: RecordCopy[] = [];
  const proven = new Set<string>();
  const fitting = new Map<string, Readonly<AnchorReceipt>>();
  for (const { record, copy } of [...kept, ...genuine]) {
    if (!isProven(copy)) {
      copies.push(copy);
      continue;
    }
    const content = contentHash({ ...record });
    const found = await receiptOf(record);
    const receipt = countedReceipt(found, question.evaluation.evaluator);
    proven.add(content);
    if (found?.from === "chain" && receipt !== null && isReceiptOf(content, receipt, question)) {
      const text = JSON.stringify(receipt);
      if (Buffer.byteLength(text) <= MAX_RECEIPT_BYTES) fitting.set(content, JSON.parse(text) as AnchorReceipt);
    }
    copies.push({ ...copy, receipt });
  }
  await keepReceipts(rows, key, list, fitting);

  const side = (state: "absent" | "unavailable"): OneSide => ({ for: question.evaluation, state });
  const known = [...list.proven.map(({ content }) => content), ...list.notKept];
  if (!requireStored && (unchecked || list.unchecked) && proven.size < 2) return side("unavailable");
  if (known.some((content) => !proven.has(content))) return side("unavailable");
  if (proven.size === 0 && (leftOut || list.leftOut)) return side("unavailable");
  if (copies.length === 0) return side("absent");
  return { state: "fetched", presented: question.presented, copies };
}

/** The direction in which we evaluate. `row` is what `saved` answered; when that throws, the side is `unavailable`. */
export async function ownSide<TKey>(
  row: OwnRecordRow | null,
  question: OwnQuestion,
  deps: VerifyCompositeVerificationDeps<TKey>,
): Promise<OneSide> {
  const hash = question.sessionRecipeRegistrySnapshotHash;
  const record = row && signedRecord(row);
  if (!row || !record) {
    const decision = row?.body.overallDecision;
    // The original public question omitted the snapshot field, even for an unsigned error.
    if (hash !== undefined && (decision === "error" || decision === "indeterminate")) {
      return { for: question.evaluation, state: "unavailable" };
    }
    const state = decision === "fail" ? "failed-unsigned" : "absent";
    return { for: question.evaluation, state };
  }
  const asked = { ...question, sessionRecipeRegistrySnapshotHash: hash ?? null };
  const receipt = row.receipt ?? null;
  let copy: RecordCopy;
  if (hash === undefined) {
    copy = await verifyCopy({ ...record }, receipt, asked, deps, true);
  } else if (hash !== null && ((row.registryHash !== undefined && row.registryHash !== hash) ||
      (row.presence !== undefined && row.presence.sessionRecipeRegistrySnapshotHash !== hash))) {
    copy = { verification: { status: "invalid", code: "expectation-shape" }, signed: null, receipt };
  } else {
    copy = await checkCopy({ ...record }, receipt && { from: "evaluator", receipt }, asked, deps);
  }
  return { state: "fetched", presented: question.presented, copies: [copy] };
}
