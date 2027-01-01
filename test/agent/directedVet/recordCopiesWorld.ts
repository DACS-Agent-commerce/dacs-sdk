import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { createRequire } from "node:module";

import type { VerifyCompositeVerificationDeps } from "../../../src/agent/compositeVerification.js";
import { resultKind } from "../../../src/agent/directedVet/contract.js";
import { decidePair, type FetchedRecords, type OneSide } from "../../../src/agent/directedVet/decide.js";
import { vetKey, type OwnRecordRow, type VetRows } from "../../../src/agent/directedVet/ownRecord.js";
import {
  ownSide,
  type CopyList,
  type CopyQuestion,
  type FoundReceipt,
} from "../../../src/agent/directedVet/recordCopies.js";
import { partyVetCompositeAddress } from "../../../src/agent/partyVetPlan.js";
import type { AnchorReceipt, BundleRequirement } from "../../../src/artifacts/types.js";
import { canonicalize, contentHash } from "../../../src/canonical/index.js";
import { ed25519Sign, ed25519Verify, publicKeyFromRaw, rawPublicKey } from "../../../src/crypto/ed25519.js";
import { identityBundleHash } from "../../../src/identity/bundle.js";
import {
  expectedEvaluations,
  type BothDirections,
  type Direction,
} from "../../../src/identity/presentationContract.js";
import { NONCES, NOTHING_ASKED, SESSION } from "../../identity/presentationCases.js";

export type Copy = Record<string, unknown>;
interface Party {
  readonly claim: string;
  readonly key: KeyObject;
}

const AGENT = "did:demos:agent:";
export const JOB = SESSION.job;
export const EMPTY_LIST: CopyList = { proven: [], unproven: [], leftOut: false, notKept: [] };
/** Our own requirement differs from the other party's, so that using the wrong one shows. */
const OWN_REQUIREMENT: BundleRequirement = { requirementVersion: "1", required: [], preferredPresentation: "any" };

function makeParty(): Party {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { claim: `${AGENT}${Buffer.from(rawPublicKey(publicKey)).toString("hex")}`, key: privateKey };
}

// The keys exist only while the tests run.
export const BUYER = makeParty();
const SELLER = makeParty();
export const STRANGER = makeParty();
const STEWARD = generateKeyPairSync("ed25519");

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
export const idOf = (record: Copy): string => sha256(canonicalize(record));
export const bytesOf = (record: Copy): number => Buffer.byteLength(canonicalize(record));

/** A recipe registry that a test key signed. */
export const REGISTRY = sha256('{"recipes":[]}');
const REGISTRY_SIGNATURE = ed25519Sign(Buffer.from(REGISTRY, "utf8"), STEWARD.privateKey);

const notAsked = (): never => { throw new Error("no listed result is checked here"); };
export const DEPS: VerifyCompositeVerificationDeps<KeyObject> = {
  nowMs: () => 800_000,
  resolve: notAsked,
  resolveRecipe: notAsked,
  isRecipeSignerAuthorized: notAsked,
  isVerifyResultSignerAuthorized: notAsked,
  verifyAuthorityAttestation: notAsked,
  resolvePublicKey: ({ signer }) =>
    publicKeyFromRaw(Buffer.from(signer.slice(AGENT.length).split("?")[0]!, "hex")),
  verify: ({ signedBytes, signature, publicKey }) =>
    ed25519Verify(signedBytes, Buffer.from(signature.value, "base64url"), publicKey),
  isSessionRecipeRegistrySnapshotAuthenticated: (hash) =>
    ed25519Verify(Buffer.from(hash, "utf8"), REGISTRY_SIGNATURE, STEWARD.publicKey),
  verifyIdentityPresentation: () => true,
  isPresentedClaimControlled: () => true,
};
export const NO_RECEIPT = async (): Promise<null> => null;

export interface TestRows extends VetRows {
  readonly saved: Map<string, string>;
  /** Every key that was written, in order. */
  readonly written: string[];
  mostBytes: number;
  afterRead: (key: string) => Promise<void> | void;
  afterWrite: (key: string) => void;
}

/** Saved rows that outlive a restart as texts. Each update is one transaction. */
export function makeRows(saved = new Map<string, string>()): TestRows {
  const read = <T>(key: string): T | null => {
    const text = saved.get(key);
    return text === undefined ? null : JSON.parse(text) as T;
  };
  const rows: TestRows = {
    saved,
    written: [],
    mostBytes: Infinity,
    afterRead: () => {},
    afterWrite: () => {},
    read: async <T>(key: string) => {
      const row = read<T>(key);
      await rows.afterRead(key);
      return row;
    },
    update: async <T>(key: string, change: (row: T | null) => T | undefined) => {
      const next = change(read<T>(key));
      if (next === undefined) return read<T>(key);
      const text = JSON.stringify(next);
      if (Buffer.byteLength(text) > rows.mostBytes) throw new Error("the row is too large");
      saved.set(key, text);
      rows.written.push(key);
      rows.afterWrite(key);
      return read<T>(key);
    },
    entries: () => [...saved].map(([key, text]) => [key, JSON.parse(text) as unknown] as const),
  };
  return rows;
}

/** One job, seen from the party that `direction` evaluates. */
export function makeWorld(direction: Direction, requirement: BundleRequirement = NOTHING_ASKED) {
  const [evaluator, subject] = direction === "buyerAboutSeller" ? [BUYER, SELLER] : [SELLER, BUYER];
  const ownDirection: Direction = direction === "buyerAboutSeller" ? "sellerAboutBuyer" : "buyerAboutSeller";
  const session = { ...SESSION, parties: { buyer: BUYER.claim, seller: SELLER.claim } };
  const requirements = { [direction]: requirement, [ownDirection]: OWN_REQUIREMENT } as unknown as
    BothDirections<BundleRequirement>;
  const expected = expectedEvaluations(session, requirements);
  if (!expected.ok) throw new Error(`unexpected setup failure: ${expected.refusal}`);

  const questionFor = (asked: Direction): CopyQuestion => {
    const evaluation = expected.evaluations[asked];
    return {
      evaluation,
      requirement: requirements[asked],
      presented: {
        for: evaluation,
        challenge: "d".repeat(64),
        bundle: {
          bundleVersion: "1",
          presentedBy: evaluation.subject,
          presentedAt: 500_000,
          sessionNonce: NONCES[asked],
          claims: [{ ref: evaluation.subject }],
          presentation: {
            kind: "per-claim",
            signatures: [{ ref: evaluation.subject, signature: "A".repeat(86) }],
          },
        },
      },
      sessionRecipeRegistrySnapshotHash: null,
    };
  };
  const question = questionFor(direction);
  const ownQuestion = questionFor(ownDirection);

  const recordOf = (asked: CopyQuestion, by: Party, change: Copy = {}, name = by.claim): Copy => {
    const body: Copy = {
      recordVersion: "1",
      jobId: JOB,
      evaluatedParty: asked.evaluation.subject,
      bundleHash: identityBundleHash(asked.presented.bundle),
      requirementHash: asked.evaluation.requirement,
      freshness: [],
      supplementary: [],
      dealSpecific: [],
      overallDecision: "pass",
      generatedAt: 700_000,
      ...change,
    };
    const value = ed25519Sign(Buffer.from(`dacs-composite:v1:${contentHash(body)}`, "utf8"), by.key);
    return { ...body, signature: { algorithm: "ed25519", signer: name, value: Buffer.from(value).toString("base64url") } };
  };
  /** The other party's record, signed by it. */
  const genuine = (change: Copy = {}, name?: string): Copy => recordOf(question, evaluator, change, name);
  /** The genuine record with another signature value. */
  const forged = (at: number, change: Copy = {}): Copy => ({
    ...genuine(change),
    signature: {
      algorithm: "ed25519",
      signer: evaluator.claim,
      value: createHash("sha512").update(`forged ${at}`).digest("base64url"),
    },
  });
  const receiptOf = (record: Copy, asked = question, change: Partial<AnchorReceipt> = {}): AnchorReceipt => ({
    receiptVersion: "1",
    substrate: "demos",
    finalityProfile: "test",
    logicalAddress: partyVetCompositeAddress(JOB, asked.evaluation.subject),
    nativeAddress: `stor-${"0".repeat(40)}`,
    contentHash: contentHash(record),
    transactionRef: { kind: "transaction-hash", value: "a".repeat(64) },
    writer: asked.evaluation.evaluator,
    state: "finalized",
    observationDisposition: "established",
    observedAt: 710_000,
    blockRef: { id: "c".repeat(64), height: "7" },
    evidence: { kind: "test", value: "b".repeat(64) },
    ...change,
  });
  const chain = (change: Partial<AnchorReceipt> = {}) => async (record: Copy): Promise<FoundReceipt> =>
    ({ from: "chain", receipt: receiptOf(record, question, change) });
  const ownRow = (overallDecision = "pass"): OwnRecordRow => {
    const { signature, ...body } = recordOf(ownQuestion, subject, { overallDecision });
    const receipt = receiptOf(body, ownQuestion);
    return {
      evaluator: subject.claim, evaluation: "", body, operationId: "", signature, writing: true, receipt,
    } as unknown as OwnRecordRow;
  };

  const key = `${vetKey(evaluator.claim, JOB)}/copies`;
  return {
    evaluator, subject, question, ownQuestion, genuine, forged, recordOf, receiptOf, chain, ownRow, key,
    list: (rows: Pick<VetRows, "entries">): CopyList =>
      (new Map(rows.entries() as readonly (readonly [string, unknown])[]).get(key) ?? EMPTY_LIST) as CopyList,
    /** What both directions together decide when our own record has passed. */
    decide: async (side: OneSide) => {
      const decision = decidePair({
        session,
        requirements,
        sides: { [direction]: side, [ownDirection]: await ownSide(ownRow(), ownQuestion, DEPS) } as unknown as
          BothDirections<OneSide>,
        time: { now: 800_000, uncertainty: 0 },
        deadline: 2_000_000,
      });
      const result = decision.pair?.[direction] ?? null;
      return { ...decision, result, kind: result === null ? null : resultKind(result) };
    },
  };
}

interface Database {
  exec(sql: string): void;
  prepare(sql: string): { get(...values: string[]): unknown; all(): unknown[]; run(...values: string[]): unknown };
  close(): void;
}
/** Saved rows in a SQLite file. `committed` runs right after each commit that saved something, with its number. */
export function openRows(file: string, committed: (count: number) => void = () => {}) {
  const { DatabaseSync }: { DatabaseSync: new (path: string) => Database } =
    createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = EXTRA;");
  db.exec("CREATE TABLE IF NOT EXISTS vet_rows (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;");
  let commits = 0;
  const read = <T>(key: string): T | null => {
    const row = db.prepare("SELECT value FROM vet_rows WHERE key = ?").get(key) as { value: string } | undefined;
    return row === undefined ? null : JSON.parse(row.value) as T;
  };
  return {
    read,
    update<T>(key: string, change: (saved: T | null) => T | undefined): T | null {
      db.exec("BEGIN IMMEDIATE");
      let next: T | undefined;
      try {
        next = change(read<T>(key));
        if (next !== undefined) {
          db.prepare("INSERT INTO vet_rows VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
            .run(key, JSON.stringify(next));
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (next !== undefined) committed(commits += 1);
      return read<T>(key);
    },
    entries: () =>
      (db.prepare("SELECT key, value FROM vet_rows ORDER BY key").all() as { key: string; value: string }[])
        .map(({ key, value }) => [key, JSON.parse(value) as unknown] as const),
    close: () => db.close(),
  };
}

export const range = (count: number): number[] => Array.from({ length: count }, (_, at) => at);
export const fetched = (side: OneSide): FetchedRecords => {
  if (side.state !== "fetched") throw new Error(`the direction answers ${side.state}`);
  return side;
};
