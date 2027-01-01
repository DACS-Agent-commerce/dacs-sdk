import { ARTIFACT_SEPARATORS } from "../../artifacts/registry.js";
import {
  signComponentArtifact,
  verifyComponentSignature,
  type VerifyComponentSignatureDeps,
} from "../../artifacts/signatures.js";
import type {
  AnchorReceipt,
  BundleRequirement,
  ComponentSignature,
  CompositeVerificationRecord,
  VerificationDecision,
} from "../../artifacts/types.js";
import { isAnchorReceipt } from "../../artifacts/validators.js";
import { canonicalize, contentHash, sha256Hex } from "../../canonical/index.js";
import { signedBytes } from "../../crypto/signedBytes.js";
import { DacsError } from "../../errors.js";
import { sameCanonicalClaimIdentity } from "../../identity/claimReference.js";
import {
  evaluationDigest,
  expectedEvaluations,
  presentedRefusal,
  type BothDirections,
  type Direction,
  type Evaluation,
  type ExpectationRefusal,
  type Presented,
  type PresentationSession,
  type PresentedRefusal,
} from "../../identity/presentationContract.js";
import { exactOwnDataKeys } from "../../registry/recipeSelection.js";
import { advancePartyVetPlan, createPartyVetPlan, partyVetCompositeAddress } from "../partyVetPlan.js";
import { isDurableInCodeRecipeSnapshot, type DurableInCodeRecipeSnapshot } from "../durableRecipePin.js";

/** Our own record of one job, from the moment its decision is made. It never holds the bundle or its nonce. */
export interface OwnRecordRow {
  readonly evaluator: string;
  /** `evaluationDigest` of the check that this row answers. */
  readonly evaluation: string;
  /** Replay expectations are absent together on records saved without a registry. */
  readonly registryHash?: string;
  readonly presence?: { readonly sessionRecipeRegistrySnapshotHash: string };
  readonly freshness?: readonly [];
  readonly dealSpecific?: readonly [];
  /** Exactly what is signed; never changed. */
  readonly body: Omit<CompositeVerificationRecord, "signature">;
  /** Of the 82 signed bytes of `body`; never changed. The job's own row keeps it too. */
  readonly operationId: string;
  /** Made by `signComponentArtifact` over `body`. */
  readonly signature: ComponentSignature | null;
  /** True from the moment a write may exist. */
  readonly writing: boolean;
  readonly receipt: Readonly<AnchorReceipt> | null;
}

/** Saved rows by key. `change` is synchronous, runs in one transaction and answers undefined to change nothing. */
export interface VetRows {
  read<T>(key: string): T | null | Promise<T | null>;
  update<T>(key: string, change: (saved: T | null) => T | undefined): T | null | Promise<T | null>;
  entries(): readonly (readonly [string, unknown])[] | Promise<readonly (readonly [string, unknown])[]>;
}

/** The operation id of our record, kept in the job's own row, outside `VetRows`. Both functions are synchronous. */
export interface OwnRecordMark {
  /** The kept id, or null when the job's row says that none was kept. Throws when that row is missing or unreadable. */
  readonly read: (jobId: string) => string | null;
  /** Keeps the id. Throws when the job's row is missing, no longer open, or already holds an id. */
  readonly keep: (jobId: string, operationId: string) => void;
}

export interface OwnRecordPorts<TKey> {
  readonly rows: VetRows;
  readonly mark: OwnRecordMark;
  /**
   * Throws unless the job is open and still ours. Synchronous. A job whose approval was withdrawn is not open. A paid
   * job isn't either, so what is thrown here never says that the job has ended.
   */
  readonly jobOpen: (jobId: string) => void;
  /** Throws unless we may sign and write for this job now. Synchronous. */
  readonly allowed: (jobId: string) => void;
  /**
   * Answers a signature that was kept under `operationId`. Only when none was kept it calls `lastCheck` and then,
   * with nothing awaited in between, the wallet. If an earlier answer was lost, it asks the wallet again for the same
   * bytes. Calls for one id that run together share one request to the wallet. Answers the 64 raw bytes or their
   * unpadded Base64URL.
   */
  readonly sign: (request: { operationId: string; bytes: Uint8Array; lastCheck: () => void }) =>
    Promise<string | Uint8Array>;
  /**
   * Writes the record once at its address. Answers its receipt, state `finalized`, once the write is proven as stored,
   * otherwise null. It calls `lastCheck` right before every request to the wallet.
   */
  readonly write: (request: {
    logicalAddress: string;
    record: Readonly<CompositeVerificationRecord>;
    lastCheck: () => void;
  }) => Promise<Readonly<AnchorReceipt> | null>;
  /** Consult the existing operation only. An unknown outcome has no receipt. */
  readonly recover: OwnRecordPorts<TKey>["write"];
  readonly signatures: Pick<VerifyComponentSignatureDeps<TKey>, "resolvePublicKey" | "verify">;
  readonly now: () => number;
}

export interface OwnRecordQuestion {
  readonly session: PresentationSession;
  readonly requirements: BothDirections<Readonly<BundleRequirement>>;
  readonly presented: Presented;
  readonly registry?: DurableInCodeRecipeSnapshot;
}

type OwnRecordDecision =
  | { readonly ok: true; readonly row: OwnRecordRow }
  | { readonly ok: false; readonly refusal: ExpectationRefusal | PresentedRefusal };

/** Runs synchronously in the row transaction for a new decision. Throws unless all related writes succeed. */
type SaveCredentials = (binding: Pick<OwnRecordRow["body"], "jobId" | "bundleHash" | "requirementHash">) => void;

interface OwnRecord {
  /** Decides once and saves the unsigned record. Asked again it answers the saved row. */
  decide(question: OwnRecordQuestion, saveCredentials?: SaveCredentials): Promise<OwnRecordDecision>;
  /** Signs and writes the saved record, going on from what is saved. Null: nothing was decided. */
  finish(evaluator: string, jobId: string): Promise<OwnRecordRow | null>;
  /** The row after the comparison; only reads. Null: nothing was decided. */
  saved(evaluator: string, jobId: string): Promise<OwnRecordRow | null>;
  /**
   * The records that still need `finish`: each unsigned one, except a pass whose job is not open, and each signed one
   * that isn't a pass and has no saved receipt, whether its write was begun or not. After them, each damaged row by its
   * key in `VetRows`. Report these keys separately. For a known job, `finish` can recover a damaged receipt.
   */
  unsigned(): Promise<readonly ({ evaluator: string; jobId: string } | { damaged: string })[]>;
}

/**
 * The decisions whose record is written to the chain, and whether the job must still be open for its signature and its
 * write. All four are written (DACS-2 7.7.2, VPC-3). This table is for the test network; two tests in the kit hold it
 * to that. Before another network is added it must depend on the network.
 */
const WRITTEN: Readonly<Partial<Record<VerificationDecision, { readonly openJob: boolean }>>> = Object.freeze({
  pass: { openJob: true },
  fail: { openJob: false },
  indeterminate: { openJob: false },
  error: { openJob: false },
});
const SEPARATOR = ARTIFACT_SEPARATORS.CompositeVerificationRecord;
// Include truncated digests so they can be reported, but leave nested copy rows alone.
const OWN_KEY = /^directed-vet\/[0-9a-f]{0,64}$/;

/** `directed-vet/` and the SHA-256 of the canonical JSON of [evaluator, jobId]. */
export const vetKey = (evaluator: string, jobId: string): string =>
  `directed-vet/${sha256Hex(canonicalize([evaluator, jobId]))}`;

/** Whether a record with this decision is also written to the chain. */
export const isWritten = (decision: VerificationDecision): boolean => WRITTEN[decision] !== undefined;

/** The signed record of a row, or null while it is not signed. */
export const signedRecord = (row: OwnRecordRow): Readonly<CompositeVerificationRecord> | null =>
  row.signature === null ? null : { ...row.body, signature: row.signature };

export interface CopyQuestion {
  readonly evaluation: Evaluation;
  readonly requirement: Readonly<BundleRequirement>;
  readonly presented: Presented;
  readonly sessionRecipeRegistrySnapshotHash?: string | null;
}
export interface FoundReceipt { readonly from: "chain" | "evaluator"; readonly receipt: Readonly<AnchorReceipt> }
export interface CopyList {
  readonly proven: readonly { readonly id: string; readonly content: string; readonly receipt?: Readonly<AnchorReceipt> | null }[];
  readonly unproven: readonly { readonly id: string; readonly bytes: number }[];
  readonly leftOut: boolean;
  readonly notKept: readonly string[];
}

const operationIdOf = (body: OwnRecordRow["body"]): string =>
  `vet-signature-${sha256Hex(signedBytes(SEPARATOR, contentHash({ ...body })))}`;

function receiptFits(row: OwnRecordRow, receipt: OwnRecordRow["receipt"]): boolean {
  const record = signedRecord(row);
  if (!row.writing || record === null) return false;
  try {
    return isAnchorReceipt(receipt) && receipt.state === "finalized" && receipt.observationDisposition === "established" &&
      receipt.logicalAddress === partyVetCompositeAddress(record.jobId, record.evaluatedParty) &&
      receipt.contentHash === contentHash({ ...record }) &&
      sameCanonicalClaimIdentity(receipt.writer, row.evaluator);
  } catch {
    return false;
  }
}

function withCheckedReceipt(row: OwnRecordRow): OwnRecordRow {
  return row.receipt === null || receiptFits(row, row.receipt) ? row : { ...row, receipt: null };
}

function intactExpectations(row: OwnRecordRow): boolean {
  if (!["registryHash", "presence", "freshness", "dealSpecific"].some((key) => Object.hasOwn(row, key))) return true;
  return typeof row.registryHash === "string" && /^[0-9a-f]{64}$/.test(row.registryHash) &&
    exactOwnDataKeys(row.presence, ["sessionRecipeRegistrySnapshotHash"]) &&
    row.presence.sessionRecipeRegistrySnapshotHash === row.registryHash &&
    [row.freshness, row.dealSpecific, row.body.freshness, row.body.dealSpecific]
      .every((list) => Array.isArray(list) && list.length === 0);
}

/** The receipt can be recovered independently from the writer. */
const intactRecord = (key: string, row: OwnRecordRow, jobId = row?.body?.jobId): boolean => {
  try {
    if (row.signature === undefined || row.receipt === undefined || !intactExpectations(row)) return false;
    if (typeof row.evaluation !== "string" || !/^[0-9a-f]{64}$/.test(row.evaluation)) return false;
    if (typeof row.writing !== "boolean" || (row.signature === null && (row.writing || row.receipt !== null))) return false;
    return row.body.jobId === jobId && vetKey(row.evaluator, jobId) === key && operationIdOf(row.body) === row.operationId;
  } catch {
    return false;
  }
};

/** The code lets a caller tell this case from the others without comparing words. */
const changed = (): DacsError =>
  new DacsError("the saved Vet record is missing or was changed", { code: "vet.record_changed" });

export function createOwnRecord<TKey>(direction: Direction, ports: OwnRecordPorts<TKey>): Readonly<OwnRecord> {
  /** The one comparison. Null: neither a row nor a kept id. A kept id without its row is never read as "none". */
  function compared(key: string, jobId: string, row: OwnRecordRow | null): OwnRecordRow | null {
    const kept = ports.mark.read(jobId);
    if (row === null && kept === null) return null;
    if (row === null || !intactRecord(key, row, jobId)) throw changed();
    if (row.operationId !== kept) throw changed();
    return row;
  }

  /** Changes a decided row in one transaction, after the comparison. */
  async function change(key: string, jobId: string, next: (row: OwnRecordRow) => OwnRecordRow | undefined) {
    const row = await ports.rows.update<OwnRecordRow>(key, (saved) => {
      const found = compared(key, jobId, saved);
      if (found === null) throw changed();
      return next(found);
    });
    return row as OwnRecordRow;
  }

  const needsOpenJob = (row: OwnRecordRow): boolean => WRITTEN[row.body.overallDecision]?.openJob === true;

  async function signatureStatus(row: OwnRecordRow, signature: ComponentSignature) {
    if (signature.algorithm !== "ed25519") return "invalid";
    const result = await verifyComponentSignature({ ...row.body, signature }, SEPARATOR, {
      ...ports.signatures,
      isSignerAuthorized: (_artifact, { signer }) => signer === row.evaluator,
    });
    return result.status;
  }

  async function signatureProblem(row: OwnRecordRow, signature: ComponentSignature): Promise<boolean> {
    const status = await signatureStatus(row, signature);
    if (status === "unresolved") {
      throw new DacsError("the Vet signature could not be checked yet", { code: "vet.signature_unresolved" });
    }
    return status !== "valid";
  }

  function newRow(
    { session, requirements, presented }: OwnRecordQuestion,
    evaluation: Evaluation,
    registry: OwnRecordQuestion["registry"],
  ): OwnRecordRow {
    const plan = createPartyVetPlan({
      jobId: session.job,
      evaluatedParty: evaluation.subject,
      identityBundle: presented.bundle,
      requirement: requirements[direction],
      verifier: { algorithm: "ed25519", signer: evaluation.evaluator },
      attempts: [],
      acceptedAnchoring: "in-code",
      ...(registry === undefined ? {} : { sessionRecipeRegistrySnapshot: registry }),
      presentedClaimControlled: true,
    });
    const state = advancePartyVetPlan(plan, []);
    if (state.status !== "complete") throw new DacsError("the check needs results that nobody can make");
    const registryHash = plan.sessionRecipeRegistrySnapshotHash;
    if (registryHash === undefined) throw new DacsError("the check requires the authenticated session registry snapshot");
    const body: OwnRecordRow["body"] = {
      recordVersion: "1",
      jobId: plan.jobId,
      evaluatedParty: evaluation.subject,
      bundleHash: plan.bundleHash,
      requirementHash: plan.requirementHash,
      freshness: [],
      supplementary: [],
      dealSpecific: [],
      overallDecision: state.overallDecision,
      generatedAt: ports.now(),
    };
    return {
      evaluator: evaluation.evaluator,
      evaluation: evaluationDigest(evaluation),
      registryHash,
      presence: { sessionRecipeRegistrySnapshotHash: registryHash },
      freshness: [],
      dealSpecific: [],
      body,
      operationId: operationIdOf(body),
      signature: null,
      writing: false,
      receipt: null,
    };
  }

  async function decide(question: OwnRecordQuestion, saveCredentials?: SaveCredentials): Promise<OwnRecordDecision> {
    const expected = expectedEvaluations(question.session, question.requirements);
    if (!expected.ok) return expected;
    const evaluation = expected.evaluations[direction];
    const jobId = question.session.job;
    const refusal = presentedRefusal(question.presented, evaluation);
    if (refusal !== null) return { ok: false, refusal };
    const key = vetKey(evaluation.evaluator, jobId);
    const registry = question.registry;
    const row = await ports.rows.update<OwnRecordRow>(key, (saved) => {
      if (compared(key, jobId, saved) !== null) return undefined;
      ports.jobOpen(jobId);
      ports.allowed(jobId);
      const made = newRow(question, evaluation, registry);
      if (saveCredentials) {
        const { bundleHash, requirementHash } = made.body;
        const result: unknown = saveCredentials({ jobId, bundleHash, requirementHash });
        if (result !== undefined) {
          void Promise.resolve(result).catch(() => {});
          throw new DacsError("saving credentials must complete synchronously and return nothing");
        }
      }
      ports.mark.keep(jobId, made.operationId);
      return made;
    }) as OwnRecordRow;
    if (row.evaluation !== evaluationDigest(evaluation)) return { ok: false, refusal: "other-evaluation" };
    if (row.registryHash !== undefined &&
        (!isDurableInCodeRecipeSnapshot(registry) || registry.snapshotHash !== row.registryHash)) {
      throw changed();
    }
    return { ok: true, row: withCheckedReceipt(row) };
  }

  async function sign(key: string, jobId: string, row: OwnRecordRow): Promise<OwnRecordRow> {
    if (row.signature !== null) return row;
    const lastCheck = (): void => {
      compared(key, jobId, row);
      if (needsOpenJob(row)) ports.jobOpen(jobId);
      ports.allowed(jobId);
    };
    const { signature } = await signComponentArtifact(row.body, SEPARATOR, {
      algorithm: "ed25519",
      signer: row.evaluator,
      sign: (bytes) => ports.sign({ operationId: row.operationId, bytes, lastCheck }),
    });
    if (await signatureProblem(row, signature)) {
      throw new DacsError("the wallet's signature of the saved Vet record is not valid");
    }
    return change(key, jobId, (saved) => {
      if (saved.signature !== null) return undefined;
      if (needsOpenJob(saved)) {
        ports.jobOpen(jobId);
        ports.allowed(jobId);
      }
      return { ...saved, signature };
    });
  }

  async function write(key: string, jobId: string, signed: OwnRecordRow): Promise<OwnRecordRow> {
    if (await signatureProblem(signed, signed.signature!)) throw changed();
    // Both commits must still refer to the signature that was checked.
    const changeSigned = (next: (saved: OwnRecordRow) => OwnRecordRow | undefined) => change(key, jobId, (saved) => {
      if (saved.operationId !== signed.operationId || canonicalize(saved.signature) !== canonicalize(signed.signature)) throw changed();
      return next(saved);
    });
    let claimed = false;
    const row = signed.writing ? signed : await changeSigned((saved) => {
      if (saved.writing !== false || saved.receipt !== null) return undefined;
      if (needsOpenJob(saved)) ports.jobOpen(jobId);
      ports.allowed(jobId);
      claimed = true;
      return { ...saved, writing: true };
    });
    if (!signed.writing && await signatureProblem(row, row.signature!)) throw changed();
    if (receiptFits(row, row.receipt) || (!claimed && !ports.recover)) return withCheckedReceipt(row);
    const record = signedRecord(row)!;
    const logicalAddress = partyVetCompositeAddress(jobId, row.body.evaluatedParty);
    const lastCheck = (): void => {
      if (needsOpenJob(row)) ports.jobOpen(jobId);
      ports.allowed(jobId);
    };
    const request = { logicalAddress, record, lastCheck };
    const answer = await (claimed ? ports.write(request) : ports.recover(request));
    const receipt = receiptFits(row, answer) ? answer : null;
    if (receipt === null && row.receipt === null) return row;
    return changeSigned((saved) => receiptFits(saved, saved.receipt) ? undefined : { ...saved, receipt });
  }

  async function readRow(key: string, jobId: string): Promise<OwnRecordRow | null> {
    // Read the row and its mark in the same transaction, including during the first decision.
    return ports.rows.update<OwnRecordRow>(key, (row) => {
      compared(key, jobId, row);
      return undefined;
    });
  }

  async function saved(evaluator: string, jobId: string): Promise<OwnRecordRow | null> {
    const row = await readRow(vetKey(evaluator, jobId), jobId);
    return row === null ? null : withCheckedReceipt(row);
  }

  async function finish(evaluator: string, jobId: string): Promise<OwnRecordRow | null> {
    const key = vetKey(evaluator, jobId);
    const row = await readRow(key, jobId);
    if (row === null) return null;
    const signed = await sign(key, jobId, row);
    if (!isWritten(signed.body.overallDecision)) return signed;
    return write(key, jobId, signed);
  }

  async function unsigned(): ReturnType<OwnRecord["unsigned"]> {
    const jobIsOpen = (jobId: string): boolean => {
      try {
        ports.jobOpen(jobId);
        return true;
      } catch {
        return false;
      }
    };
    const open = [], damaged = [];
    for (const [key, saved] of await ports.rows.entries()) {
      if (!OWN_KEY.test(key)) continue;
      const row = saved as OwnRecordRow;
      if (!intactRecord(key, row) || (row.receipt !== null && !receiptFits(row, row.receipt))) {
        damaged.push({ damaged: key });
        continue;
      }
      if (row.signature !== null) {
        const status = await signatureStatus(row, row.signature);
        // An unresolved lookup leaves the same work pending. Only finish can authorize a write.
        if (status !== "valid" && status !== "unresolved") {
          damaged.push({ damaged: key });
          continue;
        }
        if (WRITTEN[row.body.overallDecision]?.openJob !== false || row.receipt !== null) continue;
      } else if (needsOpenJob(row) && !jobIsOpen(row.body.jobId)) continue;
      open.push({ evaluator: row.evaluator, jobId: row.body.jobId });
    }
    return [...open, ...damaged];
  }

  return Object.freeze({ decide, finish, saved, unsigned });
}
