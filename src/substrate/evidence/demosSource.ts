import { admitRawJson } from "../../canonical/rawJson.js";
import { deepFreeze } from "../../internal/deepFreeze.js";
import { isRecord } from "../../internal/isRecord.js";
import {
  EVIDENCE_CONTRACT_VERSION,
  EVIDENCE_HARD_LIMITS,
  PHASE1_PROFILE_REVISION,
  evaluateStateEvidence,
  isWithinInputByteLimit,
} from "./contract.js";
import type {
  AccountIdentityExpect,
  EvidencePacket,
  EvidencePolicyLimits,
  EvidenceReason,
  NonDefinitiveEffect,
  NonDefinitiveEvidenceDecision,
  OrdinaryReadExpect,
} from "./contract.js";

/** The most time one request may take, its reply's body included. */
export const EVIDENCE_REQUEST_TIMEOUT_MS = 15_000;
/** The most time one question may take, all its requests included. */
export const EVIDENCE_QUESTION_TIMEOUT_MS = 120_000;

/** Everything this reader can ask a node. */
export type OrdinaryQuestion =
  | { readonly ask: "finalized-head" }
  /** Block segment from `from` through `from + count - 1` inclusive, at most 256 blocks (`getBlockSegment`). */
  | { readonly ask: "blocks"; readonly from: number; readonly count: number }
  /** Validator list named by `validator_set_hash` in block `height` (`>= 1`); asks `getValidatorSet` for `blockNumber: height - 1`. */
  | { readonly ask: "validators"; readonly height: number }
  | { readonly ask: "state"; readonly expect: OrdinaryReadExpect | AccountIdentityExpect }
  /** Result proof for one transaction hash (`getTransactionProof`). */
  | { readonly ask: "result"; readonly hash: string };

/** One reply as it arrived. Nothing in it has been checked against the chain. */
export interface NodeReply {
  /** Scheme, host and port of the node that was asked. */
  readonly node: string;
  /** The request body as sent, or `GET ` and the path below the configured address, which itself can hold a key. */
  readonly request: string;
  readonly httpStatus: number;
  readonly receivedAtMs: number;
  readonly bytes: Uint8Array;
}

/** `complete` means that every request was answered. It never means that an answer is true. */
export type SourceReading =
  | { readonly complete: true; readonly packet: Readonly<EvidencePacket>; readonly replies: readonly NodeReply[]; readonly reachedTip?: boolean }
  | { readonly complete: false; readonly decision: Readonly<NonDefinitiveEvidenceDecision>; readonly replies: readonly NodeReply[] };

/** A complete answer to `blocks` always carries `reachedTip`; it is `true` only when the last header served is the node's `head` in the same reply (`to === head`), and `false` whenever size or a shorter range cut the reply before `head`. */
export type BlockHistoryReading =
  | { readonly complete: true; readonly packet: Readonly<EvidencePacket>; readonly replies: readonly NodeReply[]; readonly reachedTip: boolean }
  | { readonly complete: false; readonly decision: Readonly<NonDefinitiveEvidenceDecision>; readonly replies: readonly NodeReply[] };

export interface Source {
  /**
   * Asks one question once. Resolves with the replies as they came, or with the reason why the question ended early.
   * Rejects only with the reason of the caller's `signal`.
   */
  fetch(question: Extract<OrdinaryQuestion, { readonly ask: "blocks" }>, options?: Readonly<{ signal?: AbortSignal }>): Promise<BlockHistoryReading>;
  fetch(question: OrdinaryQuestion, options?: Readonly<{ signal?: AbortSignal }>): Promise<SourceReading>;
}

type Decision = Readonly<NonDefinitiveEvidenceDecision>;
type PlannedRequest = Readonly<{
  url: string;
  method: "POST" | "GET";
  request: string;
  body?: string;
  answers(decoded: unknown): "ok" | "malformed" | "mismatch";
}>;

const KNOWN_ASKS = new Set(["finalized-head", "blocks", "validators", "state", "result"]);
const HEX64 = /^[0-9a-f]{64}$/;
const NONE: readonly NonDefinitiveEffect[] = Object.freeze(["none"] as const);
const RETAIN: readonly NonDefinitiveEffect[] = Object.freeze(["retain-evidence"] as const);
const REOBSERVE: readonly NonDefinitiveEffect[] = Object.freeze(["retain-evidence", "reobserve-readonly"] as const);

const invalid = (reason: EvidenceReason, effects: readonly NonDefinitiveEffect[] = NONE): Decision =>
  deepFreeze({ verdict: "invalid", reason, visibility: "unknown", effects });
const unavailable = (): Decision =>
  deepFreeze({ verdict: "unknown", reason: "evidence-unavailable", visibility: "unknown", effects: REOBSERVE });
const tooLarge = (asBlocks: boolean): Decision =>
  deepFreeze(asBlocks
    ? { verdict: "unknown", reason: "input-too-large", visibility: "unknown", effects: REOBSERVE }
    : { verdict: "invalid", reason: "input-too-large", visibility: "unknown", effects: NONE });
const unsupported = (reason: "unsupported-capability"): Decision =>
  deepFreeze({ verdict: "unsupported", reason, visibility: "unknown", effects: NONE });

const isNonNegSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

class TooLargeError extends Error {}

// Node reply shapes for calls without a recorded sample yet are kept together here.
const isBlockSegmentHeader = (value: unknown): value is Readonly<{ number: number }> =>
  isRecord(value) &&
  isNonNegSafeInt(value.number) &&
  typeof value.hash === "string" &&
  typeof value.contentBytes === "string" &&
  (value.round === null || isNonNegSafeInt(value.round)) &&
  (value.signedMessage === null || typeof value.signedMessage === "string") &&
  isRecord(value.signatures) &&
  Object.values(value.signatures).every((entry) => typeof entry === "string");

const isValidatorEntry = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.identity === "string" &&
  typeof value.stake === "string" &&
  (value.status === null || typeof value.status === "string") &&
  (value.validAt === null || typeof value.validAt === "number");

function unreadPacket(byteLength: number): Readonly<EvidencePacket> {
  return deepFreeze({
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    profileRevision: PHASE1_PROFILE_REVISION ?? "",
    mode: "ordinary-read",
    receivedAtMs: Date.now(),
    byteLength,
    value: { status: "unavailable", visibility: "unknown", detail: "unanchored" },
  });
}

function refusedBeforeSending(question: unknown, limits: EvidencePolicyLimits): Decision | null {
  if (!isRecord(question) || typeof question.ask !== "string" || !KNOWN_ASKS.has(question.ask)) {
    return invalid("scope-invalid");
  }
  if (question.ask === "blocks") {
    if (!isNonNegSafeInt(question.from) || typeof question.count !== "number" || !Number.isSafeInteger(question.count)) {
      return invalid("input-malformed");
    }
    const maxBlocks = Math.min(limits.maxHistoryBlocks, EVIDENCE_HARD_LIMITS.maxHistoryBlocks);
    if (!Number.isSafeInteger(maxBlocks) || question.count < 1 || question.count > maxBlocks) {
      return invalid("history-too-long");
    }
    if (question.from > Number.MAX_SAFE_INTEGER - (question.count - 1)) return invalid("input-malformed");
    return null;
  }
  if (question.ask === "validators") {
    if (typeof question.height !== "number" || !Number.isSafeInteger(question.height) || question.height < 1) {
      return invalid("input-malformed");
    }
    return null;
  }
  if (question.ask === "result") {
    if (typeof question.hash !== "string" || !HEX64.test(question.hash)) {
      return invalid("input-malformed");
    }
    return null;
  }
  if (question.ask === "state") {
    const decision = evaluateStateEvidence({
      expect: question.expect as OrdinaryReadExpect | AccountIdentityExpect,
      packet: unreadPacket(0),
      limits,
    });
    if (decision.reason !== "evidence-unavailable") return decision;
    const expect = question.expect as OrdinaryReadExpect | AccountIdentityExpect;
    if (expect.kind === "account-identity") return unsupported("unsupported-capability");
    if (expect.nativeAddress === undefined) return invalid("address-invalid");
  }
  return null;
}

function nodeCall(root: URL, call: Readonly<Record<string, unknown>>, answers: PlannedRequest["answers"]): PlannedRequest {
  const body = JSON.stringify({ method: "nodeCall", params: [call] });
  return { url: root.href, method: "POST", request: body, body, answers };
}

function nodeEnvelopeResponse(decoded: unknown): Record<string, unknown> | null {
  if (!isRecord(decoded) || decoded.result !== 200 || !isRecord(decoded.response)) return null;
  return decoded.response;
}

function requestsFor(root: URL, question: OrdinaryQuestion): PlannedRequest[] {
  if (question.ask === "finalized-head") {
    return [nodeCall(root, { message: "getFinalizedHead" }, (decoded) =>
      nodeEnvelopeResponse(decoded) === null ? "malformed" : "ok")];
  }
  if (question.ask === "blocks") {
    const { from, count } = question;
    const to = from + count - 1;
    return [nodeCall(root, { message: "getBlockSegment", data: { from, to } }, (decoded) => {
      const response = nodeEnvelopeResponse(decoded);
      if (response === null) return "malformed";
      if (!isNonNegSafeInt(response.from) || !isNonNegSafeInt(response.to) ||
          !isNonNegSafeInt(response.head) || !Array.isArray(response.headers) ||
          !response.headers.every(isBlockSegmentHeader)) return "malformed";
      if (response.from === from && from > response.head && response.headers.length === 0) return "malformed"; // Not there yet.
      if (response.from !== from || response.to < from || response.to > to ||
          response.to > response.head || response.headers.length !== response.to - response.from + 1) return "mismatch";
      for (let i = 0; i < response.headers.length; i += 1) {
        if ((response.headers[i] as { number: number }).number !== from + i) return "mismatch";
      }
      return "ok";
    })];
  }
  if (question.ask === "validators") {
    const blockNumber = question.height - 1;
    return [nodeCall(root, { message: "getValidatorSet", data: { blockNumber } }, (decoded) => {
      const response = nodeEnvelopeResponse(decoded);
      if (response === null) return "malformed";
      if (!isNonNegSafeInt(response.blockNumber) || !Array.isArray(response.validators) ||
          !response.validators.every(isValidatorEntry)) return "malformed";
      if (response.blockNumber !== blockNumber ||
          response.validators.length > EVIDENCE_HARD_LIMITS.maxRosterEntries) return "mismatch";
      return "ok";
    })];
  }
  if (question.ask === "result") {
    const { hash } = question;
    return [nodeCall(root, { message: "getTransactionProof", data: { hash } }, (decoded) => {
      const response = nodeEnvelopeResponse(decoded);
      if (response === null) return "malformed";
      if (typeof response.hash !== "string") return "malformed";
      return response.hash === hash ? "ok" : "mismatch";
    })];
  }
  const expect = question.expect as OrdinaryReadExpect;
  const nativeAddress = expect.nativeAddress!;
  const list: PlannedRequest[] = [
    nodeCall(root, { message: "getStorageProof", data: { storageAddresses: [nativeAddress] } }, (decoded) => {
      const response = nodeEnvelopeResponse(decoded);
      if (response === null) return "malformed";
      if (!Array.isArray(response.proofs) || response.proofs.length !== 1) return "mismatch";
      const entry = response.proofs[0];
      return isRecord(entry) && entry.storageAddress === nativeAddress ? "ok" : "mismatch";
    }),
  ];
  if (expect.requireInlineValue) {
    const path = `/storage-program/${encodeURIComponent(nativeAddress)}`;
    const url = new URL(root.href);
    url.pathname = `${root.pathname.replace(/\/+$/, "")}${path}`;
    list.push({
      url: url.href,
      method: "GET",
      request: `GET ${path}`,
      answers(decoded) {
        if (!isRecord(decoded) || decoded.success !== true) return "malformed";
        return decoded.storageAddress === nativeAddress ? "ok" : "mismatch";
      },
    });
  }
  return list;
}

async function boundedBytes(response: Response, receivedSoFar: number, maxBytes: number): Promise<Uint8Array> {
  const body = response.body;
  if (body === null) return new Uint8Array(0);
  let total = receivedSoFar;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (!isWithinInputByteLimit(total, maxBytes)) {
        controller.error(new TooLargeError("reply exceeds byte limit"));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  return new Uint8Array(await new Response(body.pipeThrough(limiter)).arrayBuffer());
}

function tooDeepOrWide(root: unknown): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (value === null || typeof value !== "object") continue;
    const nextDepth = depth + 1;
    if (nextDepth > EVIDENCE_HARD_LIMITS.maxJsonDepth) return true;
    const items = Array.isArray(value) ? value : Object.values(value);
    if (items.length > EVIDENCE_HARD_LIMITS.maxCollectionMembers) return true;
    for (const item of items) stack.push({ value: item, depth: nextDepth });
  }
  return false;
}

function replyProblem(
  httpStatus: number,
  bytes: Uint8Array,
  maxBytes: number,
  planned: PlannedRequest,
): { decision: Decision } | { decision: null; decoded: unknown } {
  let decoded: unknown;
  try {
    decoded = admitRawJson(bytes, { maxBytes: Math.min(maxBytes, EVIDENCE_HARD_LIMITS.maxInputBytes) });
  } catch {
    return { decision: unavailable() };
  }
  if (tooDeepOrWide(decoded)) return { decision: invalid("input-too-large") };
  if (httpStatus < 200 || httpStatus > 299) return { decision: unavailable() };
  const match = planned.answers(decoded);
  if (match === "malformed") return { decision: unavailable() };
  if (match === "mismatch") return { decision: invalid("evidence-contradictory", RETAIN) };
  return { decision: null, decoded };
}

/** Throws TypeError when `node`, the address of one node, is not a URL. */
export function createDemosSource(input: Readonly<{
  node: string;
  limits: EvidencePolicyLimits;
  fetchImpl?: typeof fetch;
}>): Readonly<Source> {
  const root = new URL(input.node);
  if (root.protocol !== "http:" && root.protocol !== "https:") {
    throw new TypeError("node must be an http or https URL");
  }
  const { limits } = input;
  const fetchFn = input.fetchImpl ?? globalThis.fetch;

  async function fetchQuestion(
    question: OrdinaryQuestion,
    options?: Readonly<{ signal?: AbortSignal }>,
  ): Promise<SourceReading> {
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) throw callerSignal.reason;
    const refused = refusedBeforeSending(question, limits);
    if (refused !== null) {
      return deepFreeze({ complete: false as const, decision: refused, replies: [] });
    }
    const isBlocks = question.ask === "blocks";
    const requests = requestsFor(root, question);
    const replies: NodeReply[] = [];
    let received = 0;
    let reachedTip: boolean | undefined;
    const questionTimeout = AbortSignal.timeout(EVIDENCE_QUESTION_TIMEOUT_MS);

    for (const planned of requests) {
      if (callerSignal?.aborted) throw callerSignal.reason;
      if (questionTimeout.aborted) {
        return deepFreeze({ complete: false as const, decision: unavailable(), replies });
      }
      const requestTimeout = AbortSignal.timeout(EVIDENCE_REQUEST_TIMEOUT_MS);
      const localAbort = new AbortController();
      const signals = callerSignal === undefined
        ? [questionTimeout, requestTimeout, localAbort.signal]
        : [callerSignal, questionTimeout, requestTimeout, localAbort.signal];
      const signal = AbortSignal.any(signals);
      const init: RequestInit = {
        method: planned.method,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal,
        ...(planned.body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: planned.body }),
      };

      let httpStatus: number;
      let bytes: Uint8Array;
      try {
        const response = await fetchFn(planned.url, init);
        httpStatus = response.status;
        bytes = await boundedBytes(response, received, limits.maxPacketBytes);
      } catch (error) {
        localAbort.abort();
        if (callerSignal?.aborted) throw callerSignal.reason;
        const decision = error instanceof TooLargeError ? tooLarge(isBlocks) : unavailable();
        return deepFreeze({ complete: false as const, decision, replies });
      }

      const receivedAtMs = Date.now();
      received += bytes.byteLength;
      replies.push({ node: root.origin, request: planned.request, httpStatus, receivedAtMs, bytes });
      const checked = replyProblem(httpStatus, bytes, limits.maxPacketBytes, planned);
      if (checked.decision !== null) {
        return deepFreeze({ complete: false as const, decision: checked.decision, replies });
      }
      if (isBlocks) {
        const response = (checked.decoded as { response: { to: number; head: number } }).response;
        reachedTip = response.to === response.head;
      }
    }

    const packet = unreadPacket(received);
    if (isBlocks) {
      return deepFreeze({ complete: true as const, packet, replies, reachedTip: reachedTip === true });
    }
    return deepFreeze({ complete: true as const, packet, replies });
  }

  return Object.freeze({ fetch: fetchQuestion }) as Readonly<Source>;
}
