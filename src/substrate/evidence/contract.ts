import { isNfc } from "../../canonical/combining.js";
import { logicalToStorageProgramName } from "../../canonical/addressing.js";
import { isDemosChainId } from "../../canonical/demosChainId.js";
import { sha256Hex } from "../../canonical/hash.js";
import { canonicalDemosAgentPublicKey } from "../../identity/demos.js";
import { deepFreeze } from "../../internal/deepFreeze.js";
import { bytesToHex } from "../../internal/hexBytes.js";
import { isRecord } from "../../internal/isRecord.js";
import { isCanonicalJobId } from "../../negotiate/jobId.js";
import type { ExpectedDemosChainIdentity } from "../SubstrateAdapter.js";
import {
  EVIDENCE_CONTRACT_VERSION, EVIDENCE_HARD_LIMITS, EVIDENCE_RECEIPT_STAGES, EVIDENCE_VISIBILITIES,
  PHASE1_PROFILE_REVISION, STATE_COMMIT_OFFSET_BLOCKS, SUPPORTED_EVIDENCE_KINDS,
} from "./types.js";
import type {
  AbsenceProof, AccountIdentityExpect, AgeAssessment, BlockHeaderRef, EvidenceDecision, EvidencePolicyLimits,
  EvidenceReason, EvidenceReceiptStage, EvidenceVisibility, Expect, FreshnessPolicy, NonDefinitiveEffect,
  NonDefinitiveEvidenceDecision, StateCell, StateEvidenceEvaluationInput, StatePoint, SupportedEvidenceKind,
  TrustedClockReading, ValidatorEvidence, ValidatorSet, WriteCapacityDecision, WriteReceiptEvaluationInput,
} from "./types.js";

export * from "./types.js";

const NATIVE_ADDRESS = /^stor-[0-9a-f]{40}$/;
const ACCOUNT = /^0x[0-9a-f]{64}$/;
const BLOCK_HASH = /^[0-9a-f]{64}$/i;
const CONTENT_HASH = /^[0-9a-f]{64}$/;
const UNAVAILABLE_DETAILS: readonly unknown[] = ["missing", "pruned", "inaccessible", "search-miss", "unanchored"];

const NONE: readonly NonDefinitiveEffect[] = Object.freeze(["none"] as const);
const RETAIN: readonly NonDefinitiveEffect[] = Object.freeze(["retain-evidence"] as const);
const REOBSERVE: readonly NonDefinitiveEffect[] = Object.freeze(["retain-evidence", "reobserve-readonly"] as const);

type Decision = Readonly<NonDefinitiveEvidenceDecision>;
type Extra = Readonly<{ stage?: Exclude<EvidenceReceiptStage, "final">; age?: Readonly<AgeAssessment> }>;

const invalid = (
  reason: EvidenceReason, visibility: EvidenceVisibility, effects: readonly NonDefinitiveEffect[], extra: Extra = {},
): Decision => deepFreeze({ verdict: "invalid", reason, visibility, effects, ...extra });
/** Neither a yes nor a no: a read may be repeated, a write or a payment never. */
const unknown = (reason: EvidenceReason, visibility: EvidenceVisibility, extra: Extra = {}): Decision =>
  deepFreeze({ verdict: "unknown", reason, visibility, effects: REOBSERVE, ...extra });
const unsupported = (reason: "unsupported-kind" | "unsupported-profile"): Decision =>
  deepFreeze({ verdict: "unsupported", reason, visibility: "unknown", effects: NONE });

type Check = (value: unknown) => boolean;
const optional = (value: unknown, check: Check): boolean => value === undefined || check(value);
const listOf = (value: unknown, check: Check): boolean => Array.isArray(value) && Array.from(value).every(check);
const isString: Check = (value) => typeof value === "string";
const isText: Check = (value) => typeof value === "string" && value.length > 0;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isLimit = (value: unknown, lowest: number, highest: number): boolean =>
  isCount(value) && value >= lowest && value <= highest;
const isBlockHash: Check = (value) => typeof value === "string" && BLOCK_HASH.test(value);
const isContentHash: Check = (value) => typeof value === "string" && CONTENT_HASH.test(value);
const isAccount: Check = (value) => typeof value === "string" && ACCOUNT.test(value);
const isOperation: Check = (value) => value === "create" || value === "update";
const isVisibility: Check = (value) => (EVIDENCE_VISIBILITIES as readonly unknown[]).includes(value);
const isStage: Check = (value) => (EVIDENCE_RECEIPT_STAGES as readonly unknown[]).includes(value);

const isChain: Check = (value) => isRecord(value) && isBlockHash(value.genesisHash) &&
  optional(value.chainId, isDemosChainId);
const isHeader: Check = (value) => isRecord(value) && isCount(value.height) && isCount(value.timestampMs) &&
  [value.hash, value.parentHash, value.stateRoot, value.validatorSetHash].every(isBlockHash);
const isPoint: Check = (value) => isRecord(value) && isChain(value.chain) && isHeader(value.stateBlock) &&
  isHeader(value.anchorBlock) && isRecord(value.checkpoint) && isCount(value.checkpoint.height) &&
  isBlockHash(value.checkpoint.hash) && isBlockHash(value.checkpoint.validatorSetHash) &&
  listOf(value.history, isHeader) && isString(value.finalityProofHash);
const isMember: Check = (value) => isRecord(value) && isText(value.id) && isText(value.publicKey) &&
  typeof value.weight === "number";
const isRoster: Check = (value) => isRecord(value) && isBlockHash(value.setHash) &&
  typeof value.quorumWeight === "number" && listOf(value.members, isMember);
const isTransition: Check = (value) => isRecord(value) && isCount(value.atHeight) &&
  [value.fromSetHash, value.toSetHash, value.proofHash].every(isBlockHash);
const isValidatorEvidence: Check = (value) => isRecord(value) && isRoster(value.pinnedRoster) &&
  isRoster(value.activeRoster) && listOf(value.transitions, isTransition);
const isCell: Check = (value) => isRecord(value) && isText(value.key) && isContentHash(value.valueHash) &&
  optional(value.valueBytes, (bytes) => bytes instanceof Uint8Array) &&
  [value.owner, value.programName, value.nativeAddress].every(isString) && isVisibility(value.visibility) &&
  [value.metadataHash, value.createdByTx, value.latestMutationTx].every((hash) => optional(hash, isContentHash));
const isAbsenceProof: Check = (value) => isRecord(value) && isText(value.key) && isString(value.logicalAddress) &&
  optional(value.nativeAddress, isString) && isText(value.proofKind) &&
  isBlockHash(value.stateRoot) && isBlockHash(value.proofHash);
const isObservedValue: Check = (value) => isRecord(value) && (
  (value.status === "present" && listOf(value.cells, isCell)) ||
  (value.status === "absent" && listOf(value.proofs, isAbsenceProof)) ||
  (value.status === "unavailable" && isVisibility(value.visibility) && UNAVAILABLE_DETAILS.includes(value.detail)));
const isFreshness: Check = (value) => isRecord(value) && isCount(value.maxAgeMs) && isCount(value.maxFutureSkewMs);
const isLimits: Check = (value) => isRecord(value) &&
  isLimit(value.maxPacketBytes, 1, EVIDENCE_HARD_LIMITS.maxInputBytes) &&
  isLimit(value.maxHistoryBlocks, 1, EVIDENCE_HARD_LIMITS.maxHistoryBlocks) &&
  isLimit(value.maxRosterTransitions, 0, EVIDENCE_HARD_LIMITS.maxRosterTransitions) &&
  isLimit(value.maxSelectedKeys, 1, EVIDENCE_HARD_LIMITS.maxSelectedKeys) && isFreshness(value.freshness);

const isExpect: Check = (value) => isRecord(value) && value.contractVersion === EVIDENCE_CONTRACT_VERSION &&
  [value.profileRevision, value.mode, value.kind, value.logicalAddress, value.expectedOwner].every(isString) &&
  isText(value.purpose) && isChain(value.chain) && listOf(value.selectedKeys, isText) &&
  [value.nativeAddress, value.expectedProgramName].every((text) => optional(text, isString)) &&
  typeof value.requireInlineValue === "boolean" && typeof value.requirePublicVisibility === "boolean" &&
  optional(value.expectedContentHash, isContentHash) && optional(value.jobId, isCanonicalJobId);
const isPacket: Check = (value) => isRecord(value) && value.contractVersion === EVIDENCE_CONTRACT_VERSION &&
  isString(value.profileRevision) && isString(value.mode) && isCount(value.receivedAtMs) &&
  isCount(value.byteLength) && optional(value.point, isPoint) && optional(value.validators, isValidatorEvidence) &&
  isObservedValue(value.value) && optional(value.contradictory, (flag) => typeof flag === "boolean");

/** The members that an expected write and its receipt have in common. */
const isWrite = (value: Record<string, unknown>): boolean => isChain(value.chain) &&
  [value.writer, value.logicalAddress, value.nativeAddress].every(isString) && isOperation(value.operation) &&
  isCount(value.nonce) && isContentHash(value.transactionHash) && isContentHash(value.contentHash) &&
  optional(value.signedTransactionHash, isContentHash) && optional(value.metadataHash, isContentHash);
const isExpectedWrite: Check = (value) => isRecord(value) && isWrite(value) &&
  value.contractVersion === EVIDENCE_CONTRACT_VERSION && isString(value.profileRevision) && isString(value.kind) &&
  isString(value.expectedProgramName) && optional(value.expectedResultIndex, isCount);
const isObservedReceipt: Check = (value) => isRecord(value) && isWrite(value) && isStage(value.stage) &&
  isString(value.programName) && isVisibility(value.visibility) &&
  [value.packetBytes, value.executionBlockHeight, value.observedResultIndex].every((count) => optional(count, isCount)) &&
  [value.createdByTx, value.latestMutationTx, value.replacementTransactionHash]
    .every((hash) => optional(hash, isContentHash)) &&
  optional(value.point, isPoint) && optional(value.validators, isValidatorEvidence);

const sameHash = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();
const sameHeader = (left: BlockHeaderRef, right: BlockHeaderRef): boolean =>
  left.height === right.height && left.timestampMs === right.timestampMs && sameHash(left.hash, right.hash) &&
  sameHash(left.parentHash, right.parentHash) && sameHash(left.stateRoot, right.stateRoot) &&
  sameHash(left.validatorSetHash, right.validatorSetHash);
const otherChain = (
  expected: Readonly<ExpectedDemosChainIdentity>, seen: Readonly<ExpectedDemosChainIdentity>,
): boolean => !sameHash(expected.genesisHash, seen.genesisHash) ||
  (expected.chainId != null && seen.chainId !== expected.chainId);

/** The 64 lower-case digits of an account in any form that a node or a claim uses, else `null`. */
export function ownerHex(owner: string): string | null {
  const plain = /^(?:0x)?([0-9a-f]{64})$/i.exec(owner);
  if (plain) return plain[1]!.toLowerCase();
  const key = canonicalDemosAgentPublicKey(owner);
  const hex = key === null ? null : bytesToHex(key);
  // A reference with parameters isn't the plain name of an account.
  return owner === `did:demos:agent:${hex}` ? hex : null;
}

function isLogicalAddress(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\s\p{Cc}]/u.test(value) &&
    isNfc(value);
}

/** True only for a kind of record that this contract knows. */
export function isSupportedEvidenceKind(kind: unknown): kind is SupportedEvidenceKind {
  return (SUPPORTED_EVIDENCE_KINDS as readonly unknown[]).includes(kind);
}

/** True when the logical address, the `stor-` address and, when given, the program name fit the address rule. */
export function isValidStorageAddress(
  logicalAddress: unknown, nativeAddress: unknown, expectedProgramName?: unknown,
): boolean {
  if (!isLogicalAddress(logicalAddress) || typeof nativeAddress !== "string" || !NATIVE_ADDRESS.test(nativeAddress)) return false;
  return expectedProgramName === undefined || expectedProgramName === logicalToStorageProgramName(logicalAddress);
}

/** Checks the size of outside bytes. Call it before parsing them. */
export function isWithinInputByteLimit(byteLength: unknown, policyMaxBytes?: number): boolean {
  const highest = policyMaxBytes ?? EVIDENCE_HARD_LIMITS.maxInputBytes;
  return isLimit(highest, 1, EVIDENCE_HARD_LIMITS.maxInputBytes) && isLimit(byteLength, 0, highest);
}

/** Reads the word only; it doesn't show that a receipt is final. */
export function isFinalReceiptStage(stage: unknown): stage is "final" {
  return stage === "final";
}

/** Reads the word only; it doesn't show that a decision was proven. `unknown` is neither yes nor no. */
export function isDefinitiveStateVerdict(
  decision: Readonly<EvidenceDecision>,
): decision is Extract<EvidenceDecision, { verdict: "present" | "absent" }> {
  return decision.verdict === "present" || decision.verdict === "absent";
}

/** The age of the state block by the given clock, and whether the trusted block lies on the history. */
export function assessEvidenceAge(
  point: Readonly<StatePoint>, clock: Readonly<TrustedClockReading>, freshness: Readonly<FreshnessPolicy>,
): Readonly<AgeAssessment> | null {
  if (!isPoint(point) || !isFreshness(freshness) || !isRecord(clock) || !isBlockHash(clock.floorHash) ||
      ![clock.evaluatedAtMs, clock.clockUncertaintyMs, clock.floorHeight].every(isCount)) return null;
  const { history, stateBlock } = point;
  if (history.some((header, index) => index > 0 && header.height !== history[index - 1]!.height + 1)) return null;
  const { evaluatedAtMs, clockUncertaintyMs, floorHeight, floorHash } = clock;
  const ageMs = evaluatedAtMs - stateBlock.timestampMs;
  const effectiveAgeMs = Math.max(0, ageMs) + clockUncertaintyMs;
  const futureSkewMs = Math.max(0, stateBlock.timestampMs - evaluatedAtMs);
  const floorHeader = history.find((header) => header.height === floorHeight);
  const floorMatches = floorHeader !== undefined && sameHash(floorHeader.hash, floorHash);
  const floorOnHistory = floorMatches && floorHeight <= stateBlock.height;
  return deepFreeze({
    pointTimestampMs: stateBlock.timestampMs, evaluatedAtMs, clockUncertaintyMs, ageMs, effectiveAgeMs, futureSkewMs,
    floorHeight, floorHash, floorOnHistory, floorForkConflict: floorHeader !== undefined && !floorMatches,
    pointHeight: stateBlock.height,
    withinAgeLimit: effectiveAgeMs < freshness.maxAgeMs && stateBlock.height >= floorHeight && floorOnHistory,
    withinFutureSkew: futureSkewMs <= freshness.maxFutureSkewMs + clockUncertaintyMs,
  });
}

/** Fills the question about the identity record of one account. Throws for another spelling of the account. */
export function accountIdentityExpect(ask: Readonly<{
  account: string; chain: Readonly<ExpectedDemosChainIdentity>; purpose: string; jobId?: string;
}>): Readonly<AccountIdentityExpect> {
  if (!isAccount(ask.account)) throw new TypeError("account must be 0x and 64 lower-case hex digits");
  return deepFreeze({
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    // Without a set revision the question names none, and the evaluator refuses it.
    profileRevision: PHASE1_PROFILE_REVISION ?? "",
    chain: { ...ask.chain }, purpose: ask.purpose,
    mode: "ordinary-read", kind: "account-identity",
    logicalAddress: ask.account, expectedOwner: ask.account, selectedKeys: [ask.account],
    requireInlineValue: true, requirePublicVisibility: true,
    ...(ask.jobId === undefined ? {} : { jobId: ask.jobId }),
  });
}

/** Compares a measured write with the network's limit, before signing. It permits no signing by itself. */
export function evaluateWriteCapacity(
  encodedWriteBytes: unknown, maxEncodedWriteBytes: unknown,
): Readonly<WriteCapacityDecision> {
  const effects = ["none"] as const;
  const refused = { permitsCapacity: false, effects } as const;
  if (encodedWriteBytes === undefined || maxEncodedWriteBytes === undefined) return deepFreeze({ status: "unsupported", reason: "unsupported-capability", ...refused });
  if (!isCount(encodedWriteBytes) || encodedWriteBytes === 0 || !isCount(maxEncodedWriteBytes) || maxEncodedWriteBytes === 0) return deepFreeze({ status: "invalid", reason: "input-malformed", ...refused });
  if (encodedWriteBytes > maxEncodedWriteBytes) return deepFreeze({ status: "invalid", reason: "write-limit-exceeded", ...refused });
  return deepFreeze({ status: "within-limit", encodedWriteBytes, maxEncodedWriteBytes, permitsCapacity: true, effects });
}

/** The smaller of the policy's byte limit and the fixed one. Also reads limits that nothing has checked yet. */
function maxBytes(limits: unknown): number {
  const policy = isRecord(limits) && isCount(limits.maxPacketBytes) ? limits.maxPacketBytes : Infinity;
  return Math.min(policy, EVIDENCE_HARD_LIMITS.maxInputBytes);
}

function checkPointHistoryLength(
  point: StatePoint, limits: EvidencePolicyLimits, visibility: EvidenceVisibility,
): Decision | null {
  if (point.history.length === 0) return invalid("history-too-long", visibility, RETAIN);
  if (point.history.length > Math.min(limits.maxHistoryBlocks, EVIDENCE_HARD_LIMITS.maxHistoryBlocks)) return invalid("history-too-long", visibility, RETAIN);
  return null;
}

function checkPointAncestry(point: StatePoint, visibility: EvidenceVisibility): Decision | null {
  const { history, checkpoint, stateBlock, anchorBlock } = point;
  const first = history[0]!;
  const stateHeader = history.find((header) => header.height === stateBlock.height);
  const linked = history.every((header, index) => index === 0 || (
    header.height === history[index - 1]!.height + 1 && sameHash(header.parentHash, history[index - 1]!.hash)));
  if (!linked || first.height !== checkpoint.height || !sameHash(first.hash, checkpoint.hash) ||
      !sameHash(first.validatorSetHash, checkpoint.validatorSetHash) ||
      !sameHeader(history[history.length - 1]!, anchorBlock) ||
      stateHeader === undefined || !sameHeader(stateHeader, stateBlock) ||
      !isBlockHash(point.finalityProofHash)) return invalid("ancestry-broken", visibility, RETAIN);
  if (point.anchorBlock.height < point.stateBlock.height + STATE_COMMIT_OFFSET_BLOCKS) return invalid("ancestry-broken", visibility, RETAIN);
  return null;
}

function isUsableRoster({ members, quorumWeight }: ValidatorSet): boolean {
  const total = members.reduce((sum, member) => sum + member.weight, 0);
  return isLimit(members.length, 1, EVIDENCE_HARD_LIMITS.maxRosterEntries) &&
    new Set(members.map((member) => member.id)).size === members.length &&
    members.every((member) => isLimit(member.weight, 1, Number.MAX_SAFE_INTEGER)) &&
    isLimit(total, 1, Number.MAX_SAFE_INTEGER) && isLimit(quorumWeight, 1, total);
}

function checkValidatorList(
  point: StatePoint, validators: ValidatorEvidence, limits: EvidencePolicyLimits, visibility: EvidenceVisibility,
): Decision | null {
  const { pinnedRoster, activeRoster, transitions } = validators;
  let setHash = pinnedRoster.setHash;
  let height = point.checkpoint.height;
  const chained = transitions.every((transition) => {
    const follows = sameHash(transition.fromSetHash, setHash) && !sameHash(transition.toSetHash, setHash) &&
      transition.atHeight > height && transition.atHeight <= point.anchorBlock.height;
    setHash = transition.toSetHash;
    height = transition.atHeight;
    return follows;
  });
  const holds = isUsableRoster(pinnedRoster) && isUsableRoster(activeRoster) && chained &&
    sameHash(setHash, activeRoster.setHash) && sameHash(point.checkpoint.validatorSetHash, pinnedRoster.setHash) &&
    sameHash(point.anchorBlock.validatorSetHash, activeRoster.setHash) &&
    transitions.length <= Math.min(limits.maxRosterTransitions, EVIDENCE_HARD_LIMITS.maxRosterTransitions);
  return holds ? null : invalid("validator-list-changed", visibility, RETAIN);
}

/** The refusal for the age or the trusted block, or the age that passed. */
function checkAge(
  point: StatePoint, clock: TrustedClockReading | undefined, freshness: FreshnessPolicy, visibility: EvidenceVisibility,
): { refusal: Decision } | { refusal: null; age: Readonly<AgeAssessment> } {
  if (clock === undefined) return { refusal: unknown("freshness-unverified", visibility) };
  const age = assessEvidenceAge(point, clock, freshness);
  if (age === null) return { refusal: invalid("input-malformed", visibility, RETAIN) };
  if (age.floorForkConflict) return { refusal: invalid("ancestry-broken", visibility, RETAIN, { age }) };
  if (!age.withinFutureSkew) return { refusal: invalid("evidence-future-skew", visibility, RETAIN, { age }) };
  if (age.effectiveAgeMs >= freshness.maxAgeMs || age.pointHeight < age.floorHeight) return { refusal: invalid("evidence-too-old", visibility, RETAIN, { age }) };
  if (!age.floorOnHistory) return { refusal: unknown("freshness-unverified", visibility, { age }) };
  return { refusal: null, age };
}

/** An identity question names one account three times, and nothing of a stored program. */
const namesOneAccount = (expect: Expect): boolean => isAccount(expect.logicalAddress) &&
  expect.expectedOwner === expect.logicalAddress && expect.selectedKeys.length === 1 &&
  expect.selectedKeys[0] === expect.logicalAddress && expect.requireInlineValue &&
  expect.nativeAddress === undefined && expect.expectedProgramName === undefined;

const fitsStorageRule = (expect: Expect): boolean => isLogicalAddress(expect.logicalAddress) &&
  (expect.nativeAddress === undefined || NATIVE_ADDRESS.test(expect.nativeAddress)) &&
  (expect.expectedProgramName ?? logicalToStorageProgramName(expect.logicalAddress)) === logicalToStorageProgramName(expect.logicalAddress);

function cellAddressFits(expect: Expect, cell: StateCell): boolean {
  if (expect.kind === "account-identity") return cell.nativeAddress === expect.logicalAddress && cell.programName === "";
  return isValidStorageAddress(expect.logicalAddress, cell.nativeAddress, cell.programName) &&
    (expect.nativeAddress === undefined || cell.nativeAddress === expect.nativeAddress);
}

function proofAddressFits(expect: Expect, proof: AbsenceProof): boolean {
  if (proof.logicalAddress !== expect.logicalAddress) return false;
  if (proof.nativeAddress === undefined) return true;
  if (expect.kind === "account-identity") return proof.nativeAddress === expect.logicalAddress;
  return NATIVE_ADDRESS.test(proof.nativeAddress) &&
    (expect.nativeAddress === undefined || proof.nativeAddress === expect.nativeAddress);
}

function coversKeys(selected: readonly string[], items: readonly { readonly key: string }[]): boolean {
  const keys = new Set(items.map((item) => item.key));
  return items.length === selected.length && keys.size === items.length && selected.every((key) => keys.has(key));
}

/**
 * Checks the form of an answer about the chain's state. It proves nothing, so its best answer is
 * `unknown` with `proof-unverified`: never `present`, never `absent`.
 */
export function evaluateStateEvidence(input: Readonly<StateEvidenceEvaluationInput>): Decision {
  const outer: unknown = input;
  if (!isRecord(outer)) return invalid("input-malformed", "unknown", NONE);
  const byteLength = isRecord(outer.packet) ? outer.packet.byteLength : undefined;
  if (typeof byteLength === "number" && byteLength > maxBytes(outer.limits)) return invalid("input-too-large", "unknown", NONE);
  if (!isExpect(outer.expect) || !isPacket(outer.packet) || !isLimits(outer.limits)) return invalid("input-malformed", "unknown", NONE);

  const { expect, packet, limits, clock } = input;
  const { selectedKeys } = expect;
  if (selectedKeys.length === 0 || new Set(selectedKeys).size !== selectedKeys.length ||
      selectedKeys.length > Math.min(limits.maxSelectedKeys, EVIDENCE_HARD_LIMITS.maxSelectedKeys)) return invalid("input-malformed", "unknown", NONE);
  if (!isSupportedEvidenceKind(expect.kind)) return unsupported("unsupported-kind");
  if (expect.profileRevision !== PHASE1_PROFILE_REVISION || packet.profileRevision !== expect.profileRevision) return unsupported("unsupported-profile");
  if (expect.mode !== "ordinary-read") return invalid("scope-invalid", "unknown", NONE);
  if (packet.mode !== expect.mode) return invalid("scope-invalid", "unknown", NONE);
  if (expect.kind === "account-identity" && !namesOneAccount(expect)) return invalid("scope-invalid", "unknown", NONE);
  if (expect.kind !== "account-identity" && !fitsStorageRule(expect)) return invalid("address-invalid", "unknown", NONE);
  const expectedOwnerHex = ownerHex(expect.expectedOwner);
  if (expectedOwnerHex === null) return invalid("address-invalid", "unknown", NONE);

  const { value, point, validators } = packet;
  if (value.status === "unavailable") return unknown("evidence-unavailable", value.visibility);
  if (point === undefined || validators === undefined) return unknown("evidence-unavailable", "unknown");
  if (otherChain(expect.chain, point.chain)) return invalid("wrong-chain", "unknown", RETAIN);
  const structure = checkPointHistoryLength(point, limits, "unknown") ?? checkPointAncestry(point, "unknown") ??
    checkValidatorList(point, validators, limits, "unknown");
  if (structure !== null) return structure;
  const aged = checkAge(point, clock, limits.freshness, "unknown");
  if (aged.refusal !== null) return aged.refusal;
  if (packet.contradictory === true) return invalid("evidence-contradictory", "unknown", RETAIN);

  if (value.status === "absent") {
    if (!coversKeys(selectedKeys, value.proofs)) return invalid("coverage-mismatch", "unknown", RETAIN);
    if (!value.proofs.every((proof) => proofAddressFits(expect, proof))) return invalid("address-invalid", "unknown", RETAIN);
    if (!value.proofs.every((proof) => sameHash(proof.stateRoot, point.stateBlock.stateRoot))) return invalid("ancestry-broken", "unknown", RETAIN);
    return unknown("proof-unverified", "unknown", { age: aged.age });
  }

  const { cells } = value;
  if (!coversKeys(selectedKeys, cells)) return invalid("coverage-mismatch", "unknown", RETAIN);
  if (!cells.every((cell) => cellAddressFits(expect, cell))) return invalid("address-invalid", "unknown", RETAIN);
  if (expect.requireInlineValue && cells.some((cell) => cell.valueBytes === undefined)) return invalid("hash-without-value", "unknown", RETAIN);
  if (cells.some((cell) => cell.valueBytes !== undefined && cell.valueBytes.byteLength > maxBytes(limits))) return invalid("input-too-large", "unknown", RETAIN);
  if (cells.some((cell) => ownerHex(cell.owner) !== expectedOwnerHex)) return invalid("evidence-contradictory", "unknown", RETAIN);
  if (expect.expectedContentHash !== undefined && cells.some((cell) => cell.valueHash !== expect.expectedContentHash)) return invalid("evidence-contradictory", "unknown", RETAIN);
  if (cells.some((cell) => cell.valueBytes !== undefined && sha256Hex(cell.valueBytes) !== cell.valueHash)) return unknown("evidence-unavailable", "unknown");
  if (cells.some((cell) => cell.visibility === "denied")) return unknown("visibility-denied", "denied");
  if (expect.requirePublicVisibility && cells.some((cell) => cell.visibility === "entitled")) return unknown("visibility-denied", "entitled");
  const unseen = cells.find((cell) => cell.visibility === "unavailable" || cell.visibility === "unknown");
  if (unseen !== undefined) return unknown("evidence-unavailable", unseen.visibility);
  return unknown("proof-unverified", "unknown", { age: aged.age });
}

/**
 * Checks the form of a write receipt against the write that was sent. It proves nothing, so a receipt
 * that says `final` ends as `unknown` with `proof-unverified` and no stage.
 */
export function evaluateWriteReceipt(input: Readonly<WriteReceiptEvaluationInput>): Decision {
  const outer: unknown = input;
  if (!isRecord(outer)) return invalid("input-malformed", "unknown", NONE);
  const packetBytes = isRecord(outer.observed) ? outer.observed.packetBytes : undefined;
  if (typeof packetBytes === "number" && packetBytes > maxBytes(outer.limits)) return invalid("input-too-large", "unknown", NONE);
  if (!isExpectedWrite(outer.expected) || !isObservedReceipt(outer.observed) || !isLimits(outer.limits)) return invalid("input-malformed", "unknown", NONE);

  const { expected, observed, limits, clock } = input;
  if (!isSupportedEvidenceKind(expected.kind)) return unsupported("unsupported-kind");
  if (expected.profileRevision !== PHASE1_PROFILE_REVISION) return unsupported("unsupported-profile");
  if (!isValidStorageAddress(expected.logicalAddress, expected.nativeAddress, expected.expectedProgramName) ||
      observed.logicalAddress !== expected.logicalAddress || observed.nativeAddress !== expected.nativeAddress ||
      observed.programName !== expected.expectedProgramName) return invalid("address-invalid", "unknown", NONE);
  const expectedWriterHex = ownerHex(expected.writer);
  if (expectedWriterHex === null || ownerHex(observed.writer) !== expectedWriterHex) return invalid("address-invalid", "unknown", NONE);
  if (otherChain(expected.chain, observed.chain) ||
      (observed.point !== undefined && otherChain(expected.chain, observed.point.chain))) return invalid("wrong-chain", "unknown", RETAIN);

  const { stage, visibility, point, validators, executionBlockHeight } = observed;
  const shown: Extra = stage === "final" ? {} : { stage };
  if (observed.nonce !== expected.nonce) return invalid("nonce-mismatch", visibility, RETAIN, shown);
  if (stage === "replaced") return invalid("execution-mismatch", visibility, RETAIN, shown);
  if (observed.transactionHash !== expected.transactionHash) return invalid("tx-hash-mismatch", visibility, RETAIN, shown);
  if (expected.signedTransactionHash !== undefined && observed.signedTransactionHash !== expected.signedTransactionHash) return invalid("tx-hash-mismatch", visibility, RETAIN, shown);
  const otherIndex = expected.expectedResultIndex !== undefined && observed.observedResultIndex !== undefined &&
    observed.observedResultIndex !== expected.expectedResultIndex;
  const otherCreation = expected.operation === "create" && observed.createdByTx !== expected.transactionHash &&
    (stage === "final" || observed.createdByTx !== undefined);
  if (observed.operation !== expected.operation || observed.contentHash !== expected.contentHash ||
      observed.metadataHash !== expected.metadataHash || otherIndex || otherCreation) return invalid("execution-mismatch", visibility, RETAIN, shown);
  if (stage === "failed" || stage === "rejected" || stage === "expired") return unknown("execution-failed", visibility, shown);
  if (stage === "accepted" || stage === "included") return unknown("receipt-not-final", visibility, shown);
  if (stage === "unknown") return unknown("evidence-unavailable", visibility, shown);

  if (point === undefined || validators === undefined || executionBlockHeight === undefined ||
      observed.latestMutationTx === undefined) return unknown("evidence-unavailable", visibility);
  if (expected.expectedResultIndex === undefined) return unknown("evidence-unavailable", visibility);
  if (observed.observedResultIndex === undefined) return unknown("evidence-unavailable", visibility);
  const ancestry = checkPointHistoryLength(point, limits, visibility) ?? checkPointAncestry(point, visibility);
  if (ancestry !== null) return ancestry;
  if (point.stateBlock.height < executionBlockHeight) return invalid("ancestry-broken", visibility, RETAIN);
  const list = checkValidatorList(point, validators, limits, visibility);
  if (list !== null) return list;
  const aged = checkAge(point, clock, limits.freshness, visibility);
  if (aged.refusal !== null) return aged.refusal;
  if (executionBlockHeight < point.history[0]!.height) return unknown("evidence-unavailable", visibility);
  if (observed.latestMutationTx !== expected.transactionHash) return unknown("receipt-not-final", visibility);
  if (visibility === "denied") return unknown("visibility-denied", visibility);
  if (visibility === "unavailable" || visibility === "unknown") return unknown("evidence-unavailable", visibility);
  return unknown("proof-unverified", visibility, { age: aged.age });
}
