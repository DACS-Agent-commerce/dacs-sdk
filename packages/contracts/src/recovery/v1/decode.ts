import { isUint8Array } from "node:util/types";
import { deepFreeze } from "../../../../../src/internal/deepFreeze.js";
import { isRecord } from "../../../../../src/internal/isRecord.js";
import { encode, isExpected, isRecoveryInput } from "./encode.js";
import table from "./transitions.json" with { type: "json" };
import type { DecodeResult, Expected, Problem, ReadAction, RecoveryInput } from "./types.js";

const maxBytes = 16_384;
const fields = ["format", "version", "operationId", "subject", "revision", "requestDigest", "journalId", "plan", "prior", "event"];

function refuse(problem: Problem): DecodeResult {
  return { ok: false, problem };
}

function checkBinding(input: RecoveryInput, expected: Expected): Problem | undefined {
  if (input.revision < expected.revision) return "stale_revision";
  if (input.requestDigest !== expected.request || input.plan.exact !== expected.request) return "changed_request";
  const { observation } = input.event;
  const source = observation.kind === "unknown" ? null : observation.source;
  if (input.journalId !== expected.journalId || (source && source.journalId !== expected.journalId)) {
    return "different_wallet";
  }
  const { subject, prior } = input;
  if (input.operationId !== expected.operationId || subject.role !== expected.subject.role ||
      subject.accountId !== expected.subject.accountId || subject.jobId !== expected.subject.jobId ||
      subject.profileId !== expected.subject.profileId ||
      (source && (source.laneKey !== expected.laneKey || source.entryKey !== expected.entryKey))) {
    return "wrong_identity";
  }
  if (prior.state !== expected.prior.state || prior.exposure !== expected.prior.exposure) return "wrong_prior";
}

function isRead(action: string): action is ReadAction {
  return action === "none" || action === "readOperation" || action === "readJournal" ||
    action === "readSourceEvent" || action === "requestProof";
}

function transition(input: RecoveryInput): DecodeResult {
  const { prior, event } = input;
  if (prior.state === "blocked" && prior.exposure !== "none") return refuse("invalid_transition");
  const { observation, nextExposure } = event;
  const why = "why" in observation ? observation.why : null;
  const proof = "artifacts" in observation && observation.artifacts.length === 2;
  const matches = table.rows.filter(row =>
    row.from === prior.state && row.observation === observation.kind && row.why === why && row.proof === proof);
  const [row] = matches;
  if (matches.length !== 1 || !row || (row.to !== "blocked" && row.to !== "unresolved") || !row.allowed.every(isRead)) {
    return refuse("invalid_transition");
  }
  if (nextExposure !== row.exposure[prior.exposure]) return refuse("invalid_exposure");
  deepFreeze(input.plan);
  return {
    ok: true,
    value: { ...input, state: row.to, exposure: nextExposure, permittedCalls: [...row.allowed] },
  };
}

/** Checks one observation and returns its snapshot or the first problem without advancing on refusal. */
export function decode(bytes: Uint8Array, expected: Expected): DecodeResult {
  if (!isExpected(expected)) return refuse("invalid_expected");
  if (!isUint8Array(bytes)) return refuse("invalid_bytes");
  if (bytes.byteLength > maxBytes) return refuse("too_large");

  let input: unknown;
  try {
    // Preserve a leading BOM so the JSON parser rejects it.
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return refuse("malformed");
  }
  if (!isRecord(input) || !fields.every(field => Object.hasOwn(input, field))) return refuse("invalid_shape");
  if (input.format !== "dacs-recovery" || input.version !== 1) return refuse("unsupported_version");
  if (!isRecoveryInput(input)) return refuse("invalid_shape");
  const canonical = encode(input);
  if (canonical.length !== bytes.length || canonical.some((byte, index) => byte !== bytes[index])) {
    return refuse("noncanonical");
  }
  const problem = checkBinding(input, expected);
  return problem ? refuse(problem) : transition(input);
}
