import { logicalToStorageProgramName } from "../../canonical/addressing.js";
import { admitRawJson } from "../../canonical/rawJson.js";
import { isRecord } from "../../internal/isRecord.js";
import { demosRowAnswer, demosStatusAnswer } from "../demosNodeAnswers.js";
import { isValidStorageAddress, ownerHex } from "./contract.js";
import type { OrdinaryQuestion, Source } from "./demosSource.js";
import { EvidenceStop } from "./history.js";
import { nodeCanonicalJson } from "./nodeJson.js";
import { provePayment } from "./payment.js";
import { expectedPeerWrite, MAX_WRITE_PROOF_AGE_MS, provenOtherRecord, whatWriteDid } from "./receipt.js";
import type { SentWrite, WriteFacts } from "./receipt.js";
import { advanceStart, type SavedStart } from "./start.js";
import { checkedBlocks, stateFactsFromRaw } from "./state.js";
import type { RawStateProofBundle } from "./state.js";
import { EVIDENCE_CONTRACT_VERSION, EVIDENCE_HARD_LIMITS, PHASE1_PROFILE_REVISION, STATE_COMMIT_OFFSET_BLOCKS } from "./types.js";
import type { EvidenceReason, OrdinaryReadExpect, TrustedClockReading, TrustedStart } from "./types.js";

export type StorageAnswer =
  | { state: "stored"; reason: "verified"; metadataHash?: string; block: { height: number; hash: string; timestampMs: number } }
  | { state: "not stored"; reason: "other-record" }
  | { state: "unknown"; reason: EvidenceReason; next: "read-again" | "new-check" };

export interface StorageReader {
  /** Local release trust only. Never take a checkpoint, rule or clock from a receipt or source. */
  readonly start: TrustedStart;
  /** This installation's own proven block to walk from, once the claimed execution height is known. Default `start`. */
  readonly startAt?: (execution: number) => TrustedStart;
  /** Receives each block proven on the way, below the execution, so that a later read can go on from there. */
  readonly onReached?: (block: SavedStart) => void;
  /** Display only. The node's claimed remaining distance is not evidence. */
  readonly onHistoryLimit?: (progress: { done: number; all: number }) => void;
  /** Receives the reason of an `unknown` answer. */
  readonly onUnknown?: (reason: EvidenceReason) => void;
  readonly source: Source;
  readonly readTransaction: (hash: string, signal?: AbortSignal) => Promise<Pick<WriteFacts, "status" | "row">>;
  readonly finalResultFrom: WriteFacts["finalResultFrom"];
  readonly clock: () => Pick<TrustedClockReading, "evaluatedAtMs" | "clockUncertaintyMs">;
  readonly maxFutureSkewMs: number;
  readonly signal?: AbortSignal;
}

/** The writer is the locally expected counterparty. Address and transaction are lookup hints. */
interface PeerCreate {
  readonly writer: string;
  readonly logicalAddress: string;
  readonly nativeAddress: string;
  readonly transactionHash: string;
  readonly record: Record<string, unknown>;
}

const unknown = (reason: EvidenceReason, next: "read-again" | "new-check" = "read-again"): StorageAnswer =>
  ({ state: "unknown", reason, next });
const height = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const hash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const hard = EVIDENCE_HARD_LIMITS;

export function storageLimits(maxFutureSkewMs: number) {
  return {
    maxPacketBytes: hard.maxInputBytes, maxHistoryBlocks: hard.maxHistoryBlocks,
    maxRosterTransitions: hard.maxRosterTransitions, maxSelectedKeys: 1,
    freshness: { maxAgeMs: MAX_WRITE_PROOF_AGE_MS, maxFutureSkewMs },
  };
}

function requireProof(ok: unknown, reason: EvidenceReason = "evidence-contradictory"): asserts ok {
  if (!ok) throw new EvidenceStop("unknown", reason);
}

class MissingResult extends Error {}

/** Source packets are unread placeholders. Only the bounded reply bytes supply raw evidence. */
async function ask(reader: StorageReader, question: OrdinaryQuestion): Promise<{
  response: Record<string, unknown>; inline: unknown; size: number; receivedAtMs: number;
}> {
  const { source, signal } = reader;
  signal?.throwIfAborted();
  const answer = await source.fetch(question, signal ? { signal } : {});
  signal?.throwIfAborted();
  if (!answer.complete) {
    if (question.ask === "blocks" && answer.decision.reason === "input-too-large" && question.count > 2) {
      return ask(reader, { ...question, count: Math.max(2, Math.floor(question.count / 2)) });
    }
    if (question.ask === "result" && answer.decision.reason === "evidence-unavailable") {
      const reply = answer.replies[0];
      if (reply?.httpStatus === 404) throw new MissingResult();
      if (reply?.httpStatus === 200) {
        // Some nodes carry the status inside a successful HTTP response.
        const body = admitRawJson(reply.bytes, { maxBytes: hard.maxInputBytes });
        if (isRecord(body) && isRecord(body.response) &&
            ((body.result === 404 && body.response.error === "no_result_commitment") ||
             (body.result === 409 && body.response.error === "not_yet_committed"))) throw new MissingResult();
      }
    }
    throw new EvidenceStop("unknown", answer.decision.reason);
  }
  const { replies } = answer;
  requireProof(replies.length === (question.ask === "state" ? 2 : 1), "evidence-unavailable");
  const size = replies.reduce((sum, reply) => sum + reply.bytes.byteLength, 0);
  requireProof(size <= hard.maxInputBytes, "input-too-large");
  const [envelope, inline] = replies.map(r => admitRawJson(r.bytes, { maxBytes: hard.maxInputBytes }));
  requireProof(isRecord(envelope) && envelope.result === 200 && isRecord(envelope.response), "input-malformed");
  return { response: envelope.response, inline, size, receivedAtMs: replies[0]!.receivedAtMs };
}

type Walk = Pick<RawStateProofBundle, "blocks" | "validatorLists" | "refreshBlocks"> & { size: number };

async function walk(reader: StorageReader, trust: TrustedStart, count: number, tx: string, execution: number, finalRoom: number): Promise<Walk> {
  requireProof(finalRoom > 0, "input-too-large");
  const from = trust.checkpoint!.height;
  const segment = await ask(reader, { ask: "blocks", from, count });
  const blocks = segment.response.headers;
  requireProof(Array.isArray(blocks) && blocks.length >= 2 && blocks.length <= count, "evidence-unavailable");
  const validatorLists: unknown[] = [], refreshBlocks: unknown[] = [], seen = new Set<string>();
  let size = segment.size;
  for (const [index, header] of blocks.entries()) {
    requireProof(header.number === from + index && typeof header.contentBytes === "string");
    const content = JSON.parse(header.contentBytes);
    const list = content.ordered_transactions;
    // Refuse an unreadable list or a second listing, even in an earlier walk.
    requireProof(Array.isArray(list) && list.every(hash), "input-malformed");
    requireProof(!list.includes(tx) || (header.number === execution && list.indexOf(tx) === list.lastIndexOf(tx)));
    const set = content.validator_set_hash;
    requireProof(hash(set), "input-malformed");
    if (seen.has(set)) continue;
    seen.add(set);
    requireProof(seen.size <= hard.maxRosterTransitions + 1, "validator-list-changed");
    const answer = await ask(reader, { ask: "validators", height: header.number + 1 });
    requireProof(answer.response.blockNumber === header.number);
    validatorLists.push(answer.response.validators);
    size += answer.size;
  }
  for (const block of trust.refreshBlocks ?? []) {
    if (block.height >= from) continue;
    const answer = await ask(reader, { ask: "blocks", from: block.height, count: 1 });
    const headers = answer.response.headers;
    requireProof(Array.isArray(headers) && headers.length === 1 && headers[0].hash === block.hash);
    refreshBlocks.push(headers[0]);
    size += answer.size;
  }
  // Only walks ending below execution can advance without the anchor, even after a short reply.
  const room = from + blocks.length - 1 < execution ? hard.maxInputBytes : finalRoom;
  // The lists count too. Cut the segment as `ask` does, or every later read stops at this same place.
  if (size > room && blocks.length > 2) return walk(reader, trust, Math.max(2, Math.floor(blocks.length / 2)), tx, execution, finalRoom);
  requireProof(size <= room, "input-too-large");
  return { blocks, validatorLists, refreshBlocks, size };
}

// The payment walk checks the same parent links, validator sets and transaction list.
// Stop advances below execution. Extend its last request through the state commitment
// so E4 can check the entire receipt in that one walk. No inclusion result proves storage.
async function receiptWalk(reader: StorageReader, tx: string, execution: number, anchor: number, room: number) {
  let trust = reader.start;
  const result: { last?: Walk; failure?: unknown } = {};
  const read = async (from: number, count: number) => {
    try {
      const throughAnchor = anchor - from + 1;
      const length = throughAnchor <= hard.maxHistoryBlocks ? throughAnchor : Math.min(count, Math.max(2, execution - from));
      requireProof(length >= 2, "history-too-long");
      let last = await walk(reader, trust, length, tx, execution, room);
      const end = from + last.blocks.length - 1;
      // A cut segment can hold the execution without the state block. Stop below it, so the next walk can hold both.
      if (end >= execution && end < anchor && execution - from >= 2) {
        last = await walk(reader, trust, execution - from, tx, execution, room);
      }
      return result.last = last;
    } catch (error) {
      result.failure = error;
      throw error;
    }
  };
  if (execution === trust.checkpoint!.height) {
    // The trusted first block itself can be in E4's walk.
    await read(execution, hard.maxHistoryBlocks);
  } else {
    const found = await provePayment({
      start: trust, read, txHash: tx, blockNumber: execution,
      ...(reader.signal ? { signal: reader.signal } : {}),
      onReached: next => {
        trust = { ...trust, checkpoint: next, refreshBlocks: next.refreshBlocks };
        reader.onReached?.(next);
      },
    });
    if (result.failure) throw result.failure;
    if (found.state === "not-checked") throw new EvidenceStop("unknown", found.reason);
    if (found.state === "further") {
      const first = reader.start.checkpoint!.height;
      reader.onHistoryLimit?.({ done: found.last.height - first, all: anchor - first });
      throw new EvidenceStop("unknown", "evidence-unavailable");
    }
    requireProof(found.state === "listed");
    // A cut just one block from execution cannot stop below it. Use the verified
    // transaction block as a local join only. E4 still needs the entire suffix.
    if (result.last && execution === trust.checkpoint!.height + 1 && result.last.blocks.length < anchor - execution + 2) {
      const blocks = await checkedBlocks(result.last, trust);
      if ("verdict" in blocks) throw new EvidenceStop(blocks.verdict, blocks.reason);
      const joined = advanceStart(trust, blocks.slice(0, 2));
      trust = { ...trust, checkpoint: joined, refreshBlocks: joined.refreshBlocks };
      await read(execution, hard.maxHistoryBlocks);
    }
  }
  const { last } = result;
  requireProof(last && last.blocks.length === anchor - trust.checkpoint!.height + 1, "evidence-unavailable");
  return { last, trust };
}

/** Read-only. No result authorizes a resend, a release of a nonce or a purchase transition. */
export async function readStoredWrite(reader: StorageReader & { expected: SentWrite | PeerCreate }): Promise<StorageAnswer> {
  const answer = await storedWrite(reader);
  if (answer.state === "unknown") reader.onUnknown?.(answer.reason);
  return answer;
}

async function storedWrite(reader: StorageReader & { expected: SentWrite | PeerCreate }): Promise<StorageAnswer> {
  try {
    const { start, signal, maxFutureSkewMs, finalResultFrom } = reader;
    const cp = start?.checkpoint, rules = start?.signing;
    if (!cp || !height(cp.height) || !hash(cp.hash) || !hash(start.chain.genesisHash) ||
        !height(rules?.shardSize) || !rules.shardSize || typeof rules.commitLock !== "boolean" ||
        (rules.widePoolFrom !== null && !height(rules.widePoolFrom))) return unknown("proof-unverified", "new-check");
    if (!height(maxFutureSkewMs) || !reader.clock) return unknown("freshness-unverified", "new-check");
    if (finalResultFrom !== "not-active" && !height(finalResultFrom)) return unknown("receipt-not-final", "new-check");

    const expected = structuredClone(reader.expected);
    if ("chain" in expected && (expected.chain.genesisHash.toLowerCase() !== start.chain.genesisHash ||
        (expected.chain.chainId != null && expected.chain.chainId !== start.chain.chainId))) {
      return unknown("wrong-chain", "new-check");
    }
    const { nativeAddress, logicalAddress, transactionHash: tx, writer } = expected;
    if (!hash(tx) || !ownerHex(writer) || !isValidStorageAddress(logicalAddress, nativeAddress)) {
      return unknown("input-malformed", "new-check");
    }
    signal?.throwIfAborted();
    const { status, row } = structuredClone(await reader.readTransaction(tx, signal));
    const inclusion = demosStatusAnswer(status), result = demosRowAnswer(row);
    if (inclusion.state === "transport-failure" || result.status === "transport-failure") return unknown("evidence-unavailable");
    if (inclusion.state === "unrecognised" || result.status === "unrecognised") return unknown("input-malformed");
    if ((inclusion.state !== "included" && inclusion.state !== "failed") ||
        (result.status !== "confirmed" && result.status !== "failed") || result.blockNumber === undefined) {
      return unknown("receipt-not-final");
    }
    const execution = result.blockNumber;
    requireProof(result.row.hash === tx && inclusion.blockNumber === execution);
    requireProof(inclusion.state !== "failed" || result.status !== "confirmed");
    // A saved checkpoint can move the start, but the order fixes the chain and signing rules.
    const from = reader.startAt === undefined ? start : structuredClone(reader.startAt(execution));
    if (!from?.checkpoint) return unknown("history-too-long", "new-check");
    if (from.chain?.genesisHash !== start.chain.genesisHash || from.chain.chainId !== start.chain.chainId) {
      return unknown("wrong-chain", "new-check");
    }
    if (!height(from.checkpoint.height) || !hash(from.checkpoint.hash) ||
        from.signing?.shardSize !== rules.shardSize || from.signing.commitLock !== rules.commitLock ||
        from.signing.widePoolFrom !== rules.widePoolFrom) return unknown("proof-unverified", "new-check");
    if (execution < from.checkpoint.height) return unknown("history-too-long", "new-check");
    const active = finalResultFrom !== "not-active" && execution >= finalResultFrom;
    // A failed row cannot prove displacement under the result rule. An incomplete row cannot identify our write.
    if (active && (result.status !== "confirmed" || !isRecord(result.row.content))) {
      return unknown("receipt-not-final", "new-check");
    }
    const proof = active ? await ask(reader, { ask: "result", hash: tx }) : undefined;
    const mode = "ordinary-read";
    const version = { contractVersion: EVIDENCE_CONTRACT_VERSION, profileRevision: PHASE1_PROFILE_REVISION } as const;
    const expect: OrdinaryReadExpect = {
      ...version, mode, chain: start.chain, purpose: "verify stored write", expectedOwner: writer,
      kind: "record" in expected ? "vet-receipt" : expected.kind, nativeAddress, logicalAddress,
      expectedProgramName: logicalToStorageProgramName(logicalAddress), selectedKeys: [nativeAddress],
      requirePublicVisibility: true, requireInlineValue: true,
    };
    const state = await ask(reader, { ask: "state", expect });
    const { proofs: entries, asOfBlock } = state.response;
    requireProof(height(asOfBlock) && Array.isArray(entries) && entries.length === 1 && entries[0].storageAddress === nativeAddress);
    const anchor = asOfBlock + STATE_COMMIT_OFFSET_BLOCKS;
    requireProof(height(anchor) && asOfBlock >= execution, "receipt-not-final");
    if (anchor - execution >= hard.maxHistoryBlocks) return unknown("history-too-long", "new-check");
    const inputSize = state.size + (proof?.size ?? 0);
    const { last, trust } = await receiptWalk({ ...reader, start: from }, tx, execution, anchor, hard.maxInputBytes - inputSize);
    const byteLength = last.size + inputSize;
    requireProof(byteLength <= hard.maxInputBytes, "input-too-large");
    const raw = { ...last, entries, asOfBlock };
    const facts = stateFactsFromRaw(raw, rules);
    if ("reason" in facts) return unknown(facts.reason);
    const { point, validators, value } = facts;
    for (const [name, block] of [["anchor", point.anchorBlock], ["anchorParent", point.stateBlock]] as const) {
      const hint = state.response[name];
      if (hint !== undefined) requireProof(isRecord(hint) && hint.number === block.height && hint.hash === block.hash);
    }
    if (value.status !== "present") return unknown("receipt-not-final");
    const inline = state.inline;
    requireProof(isRecord(inline) && inline.success === true && inline.storageAddress === nativeAddress);
    requireProof(isRecord(inline.data), "hash-without-value");
    const valueBytes = new TextEncoder().encode(nodeCanonicalJson(inline.data));
    const cell = { ...value.cells[0]!, valueBytes, visibility: "public" as const };
    if (inline.owner !== undefined) requireProof(typeof inline.owner === "string" && ownerHex(inline.owner) === ownerHex(cell.owner));
    for (const [field, proven] of [["programName", cell.programName], ["createdByTx", cell.createdByTx],
      ["lastModifiedByTx", cell.latestMutationTx], ["dataHash", cell.valueHash]] as const) {
      if (field in inline) requireProof(inline[field] === proven);
    }
    const write = "record" in expected
      ? expectedPeerWrite(expected, cell, row, { chain: start.chain, kind: "vet-receipt" }) : expected;
    requireProof(write && write.transactionHash === tx);
    const input = {
      expect, limits: storageLimits(maxFutureSkewMs),
      clock: { ...reader.clock(), floorHeight: trust.checkpoint!.height, floorHash: trust.checkpoint!.hash },
      packet: { ...version, mode: expect.mode, byteLength, receivedAtMs: state.receivedAtMs,
        point: { ...point, chain: start.chain }, validators, value: { status: "present" as const, cells: [cell] } },
    };
    const evidence = { trust, raw, input };
    const statement = await whatWriteDid(write, { status, row, finalResultFrom, result: proof?.response }, evidence);
    signal?.throwIfAborted();
    if (statement.did === "stored") {
      const { height, hash, timestampMs } = point.history.find(b => b.height === statement.block)!;
      return { state: "stored", reason: "verified", ...(cell.metadataHash ? { metadataHash: cell.metadataHash } : {}), block: { height, hash, timestampMs } };
    }
    // Another account can hold the address: ask for the proven owner. `write` still names our own writer.
    const held = { ...evidence, input: { ...input, expect: { ...expect, expectedOwner: cell.owner } } };
    if (statement.did === "included" && statement.ran === "failed" && await provenOtherRecord(write, held)) {
      signal?.throwIfAborted();
      return { state: "not stored", reason: "other-record" };
    }
    return unknown(statement.reason);
  } catch (error) {
    if (error instanceof MissingResult) return unknown("receipt-not-final", "new-check");
    return unknown(error instanceof EvidenceStop ? error.reason : "evidence-unavailable");
  }
}
