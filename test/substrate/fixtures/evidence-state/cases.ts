import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { EvidenceReason, PermissibleEffect } from "../../../../src/substrate/evidence/types.js";
import { EVIDENCE_HARD_LIMITS } from "../../../../src/substrate/evidence/types.js";
import type { FixtureBlock, FixtureStateCaseInput, FixtureValidatorRow, MutableChain } from "./builder.js";
import {
  absenceProofHash,
  buildNestedArray,
  buildSignedChain,
  FIXTURE_BASE_HEIGHT,
  FIXTURE_MAX_AGE_MS,
  FIXTURE_OTHER_CHAIN_GENESIS,
  FIXTURE_TX_A,
  FIXTURE_TX_B,
  fixtureCanonicalJson,
  fixtureJcs,
  makeTree,
  makeValidator,
  makeValidators,
  precommitMessage,
  resignBlock,
  sha256Hex,
  signBlockMessage,
  storageAddressFor,
  validatorRowOf,
} from "./builder.js";
import { loadStoredVector, STORED_VECTOR_SPECS } from "./vectorCases.js";

export type CaseGroup = number | "review";

export type CaseExpected =
  | { readonly verdict: "accepted" }
  | { readonly verdict: "present" | "absent"; readonly effects: readonly PermissibleEffect[] }
  | { readonly verdict: "unknown" | "invalid" | "unsupported"; readonly reason: EvidenceReason }
  | { readonly status: "within-limit" }
  | { readonly status: "invalid" | "unsupported"; readonly reason: "input-malformed" | "write-limit-exceeded" | "unsupported-capability" }
  | { readonly selectedStart: "own" | "release" | "null" }
  | { readonly resumedAtHeight: "saved-second-walk" }
  | { readonly storeOutcome: "refused" | "ignored" }
  | { readonly catchUpStopped: "unknown"; readonly reason: "evidence-unavailable"; readonly maxWalks: 40 };

export type CaseKind =
  | "vector"
  | "recorded"
  | "walk"
  | "state"
  | "machine"
  | "write-capacity"
  | "start"
  | "catch-up"
  | "store";

export interface EvidenceStateCase {
  readonly name: string;
  readonly group: CaseGroup;
  readonly kind: CaseKind;
  readonly what: string;
  readonly change: string | null;
  readonly expected: CaseExpected | null;
  readonly openNote?: string;
  readonly source: string;
  readonly build: () => BuiltCase;
}

export type BuiltCase =
  | {
      readonly kind: "vector";
      readonly vectorName: string;
      readonly nodeVerdict: "final" | "invalid" | "indeterminate";
      readonly data: ReturnType<typeof loadStoredVector>;
    }
  | {
      readonly kind: "recorded";
      readonly path: string;
      readonly block: FixtureBlock;
      readonly blocks: readonly FixtureBlock[];
      readonly validatorLists: readonly (readonly FixtureValidatorRow[])[];
    }
  | {
      readonly kind: "walk";
      readonly baseline: MutableChain;
      readonly mutatedBlocks: unknown[];
      readonly mutatedValidatorLists: unknown[];
      readonly mutatedSigning?: MutableChain["signing"];
      readonly mutatedTrust?: MutableChain["trust"];
      readonly extraChecks?: Record<string, unknown>;
    }
  | {
      readonly kind: "state";
      readonly baseline: MutableChain;
      readonly mutated: FixtureStateCaseInput;
      readonly skipDeepCompare?: boolean;
      readonly extraChecks?: Record<string, unknown>;
    }
  | {
      readonly kind: "machine";
      readonly baseline: MutableChain;
      readonly fault: "subtle-missing" | "import-key-not-supported";
    }
  | {
      readonly kind: "write-capacity";
      readonly tx: unknown;
      readonly maxEncodedWriteBytes: number | undefined;
    }
  | {
      readonly kind: "start";
      readonly chainGenesis: string;
      readonly releaseBlocks: readonly { readonly genesisHash: string; readonly height: number; readonly hash: string }[];
      readonly own: { readonly height: number; readonly hash: string } | null;
    }
  | {
      readonly kind: "catch-up";
      readonly walkLength: number;
      readonly totalWalks: number;
      readonly stopAfterSaveCount: number | null;
      readonly maxWalks?: number;
      readonly distanceBlocks?: number;
    }
  | {
      readonly kind: "store";
      readonly current: { readonly height: number; readonly hash: string };
      readonly candidateSource: "lower-save" | "seller-document" | "directory-answer" | "node-reply";
      readonly candidate: { readonly height: number; readonly hash: string };
    };

const BOTH_EFFECTS: readonly PermissibleEffect[] = Object.freeze(["retain-evidence", "allow-consumer-check"] as const);

function relinkAndResignAfter(
  blocks: FixtureBlock[],
  fromIndex: number,
  signers: readonly MutableChain["validators"][number][],
  signing: MutableChain["signing"],
): void {
  for (let i = fromIndex + 1; i < blocks.length; i += 1) {
    const nextParsed = JSON.parse(blocks[i]!.contentBytes) as Record<string, unknown>;
    nextParsed.previousHash = blocks[i - 1]!.hash;
    blocks[i] = resignBlock(blocks[i]!, nextParsed, signers, signing);
  }
}

function loadRecordedBlock(relativePath: string): FixtureBlock {
  const fullPath = resolve(import.meta.dirname, "../../../..", relativePath);
  const outer = JSON.parse(readFileSync(fullPath, "utf8")) as { body: string };
  const body = JSON.parse(outer.body) as {
    response: { number: number; hash: string; content: Record<string, unknown> };
  };
  return {
    number: body.response.number,
    hash: body.response.hash,
    contentBytes: JSON.stringify(body.response.content),
    round: null,
    signedMessage: null,
    signatures: {},
  };
}

function cloneStateCase(chain: MutableChain): {
  input: Record<string, unknown>;
  raw: Record<string, unknown>;
  trust: Record<string, unknown>;
} {
  const cloneBytes = (value: unknown): unknown => {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (Array.isArray(value)) return value.map(cloneBytes);
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[key] = cloneBytes(item);
      return out;
    }
    return value;
  };
  return {
    input: cloneBytes(chain.input) as Record<string, unknown>,
    raw: cloneBytes(chain.raw) as Record<string, unknown>,
    trust: cloneBytes(chain.trust) as Record<string, unknown>,
  };
}

function asStateInput(cloned: {
  input: Record<string, unknown>;
  raw: Record<string, unknown>;
  trust: Record<string, unknown>;
}): FixtureStateCaseInput {
  return cloned as unknown as FixtureStateCaseInput;
}

const vectorCases: EvidenceStateCase[] = STORED_VECTOR_SPECS.map((spec) => ({
  name: spec.name,
  group: 2,
  kind: "vector",
  what: spec.what,
  change: spec.expected.outcome === "accepted" ? null : spec.what,
  expected: spec.expected.outcome === "accepted"
    ? { verdict: "accepted" }
    : { verdict: spec.expected.outcome, reason: spec.expected.reason },
  source: spec.source,
  build: () => ({
    kind: "vector",
    vectorName: spec.vectorName,
    nodeVerdict: spec.nodeVerdict,
    data: loadStoredVector(spec.vectorName),
  }),
}));

const walkCases: EvidenceStateCase[] = [
  // Test 3
  {
    name: "walk-six-blocks-commit-lock",
    group: 3,
    kind: "walk",
    what: "Six signed blocks with commit lock enabled",
    change: null,
    expected: { verdict: "accepted" },
    source: "precommit message format with and without commit lock; DACS-4 FV-7",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6, commitLock: true });
      return { kind: "walk", baseline, mutatedBlocks: structuredClone(baseline.blocks), mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "walk-six-blocks-bare-hash",
    group: 3,
    kind: "walk",
    what: "Six signed blocks with commit lock disabled (bare hash)",
    change: null,
    expected: { verdict: "accepted" },
    source: "precommit message format with and without commit lock; DACS-4 FV-7",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6, commitLock: false });
      return { kind: "walk", baseline, mutatedBlocks: structuredClone(baseline.blocks), mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  // Test 4
  {
    name: "sig-empty-middle",
    group: 4,
    kind: "walk",
    what: "Middle block has an empty signatures object",
    change: "blocks[3].signatures = {}",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "missing or empty signatures on non-trusted block; CORE 5.1 SR2-4",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      blocks[3]!.signatures = {};
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "sig-empty-last",
    group: 4,
    kind: "walk",
    what: "Last block has an empty signatures object",
    change: "blocks[5].signatures = {}",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "missing or empty signatures on non-trusted block; CORE 5.1 SR2-4",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      blocks[5]!.signatures = {};
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "sig-member-missing",
    group: 4,
    kind: "walk",
    what: "Middle block omits the signatures member",
    change: "delete blocks[3].signatures",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "missing or empty signatures on non-trusted block; CORE 5.1 SR2-4",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      delete blocks[3]!.signatures;
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "sig-signed-message-null",
    group: 4,
    kind: "walk",
    what: "Middle block has signedMessage set to null",
    change: "blocks[3].signedMessage = null",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "commit-lock precommit requires signedMessage and round",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      blocks[3]!.signedMessage = null;
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "sig-round-null-commit-lock",
    group: 4,
    kind: "walk",
    what: "Middle block has round set to null while commit lock is active",
    change: "blocks[3].round = null",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "commit-lock precommit requires a round number",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6, commitLock: true });
      const blocks = structuredClone(baseline.blocks);
      blocks[3]!.round = null;
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "sig-round-non-positive-commit-lock",
    group: 4,
    kind: "walk",
    what: "Middle block has non-positive round 0 while commit lock is active and signedMessage matches it",
    change: "resign blocks[3] with round = 0 and matching demos-precommit signedMessage",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "commit-lock precommit requires a positive integer round; DACS-4 FV-7",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6, commitLock: true });
      const blocks = structuredClone(baseline.blocks);
      const parsed = JSON.parse(blocks[3]!.contentBytes) as Record<string, unknown>;
      blocks[3] = resignBlock(blocks[3]!, parsed, baseline.validators, baseline.signing, 0);
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "sig-empty-trusted-first",
    group: 4,
    kind: "walk",
    what: "Trusted first block carries empty signatures while later blocks are signed",
    change: null,
    expected: { verdict: "accepted" },
    source: "trusted start block requires no signatures; DACS-4 FV-6",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      blocks[0]!.signatures = {};
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  // Test 5
  {
    name: "quorum-two-good-of-four",
    group: 5,
    kind: "walk",
    what: "Middle block has two valid signatures out of four (below quorum of three)",
    change: "keep only 2 signatures on blocks[3]",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "valid eligible signer count below quorum; DACS-4 FV-7",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const entries = Object.entries(blocks[3]!.signatures!).slice(0, 2);
      blocks[3]!.signatures = Object.fromEntries(entries);
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "quorum-two-good-one-forged",
    group: 5,
    kind: "walk",
    what: "Middle block has two valid signatures and one forged eligible signature",
    change: "corrupt one signature on blocks[3] and drop the fourth",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "forged signature of eligible signer below quorum; DACS-4 FV-7",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const entries = Object.entries(blocks[3]!.signatures!).slice(0, 3);
      const [key, sig] = entries[2]!;
      entries[2] = [key, `${sig[0] === "0" ? "1" : "0"}${sig.slice(1)}`];
      blocks[3]!.signatures = Object.fromEntries(entries);
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "quorum-duplicate-signer-plus-one",
    group: 5,
    kind: "walk",
    what: "Middle block repeats one signer (0x and bare) plus one other signer",
    change: "replace signatures on blocks[3] with signer 0 twice and signer 1 once",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "each eligible signer counts at most once toward quorum",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const [first, second] = baseline.validators;
      const sig0 = blocks[3]!.signatures![first!.identity]!;
      const sig1 = blocks[3]!.signatures![second!.identity]!;
      blocks[3]!.signatures = {
        [first!.identity]: sig0,
        [first!.identity.slice(2)]: sig0,
        [second!.identity]: sig1,
      };
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "quorum-three-good-of-four",
    group: 5,
    kind: "walk",
    what: "Middle block has exactly quorum (three valid signatures out of four)",
    change: "keep 3 valid signatures on blocks[3]",
    expected: { verdict: "accepted" },
    source: "distinct eligible signers reach quorum; DACS-4 FV-7",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      blocks[3]!.signatures = Object.fromEntries(Object.entries(blocks[3]!.signatures!).slice(0, 3));
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  // Test 6
  {
    name: "signer-stranger-excluded",
    group: 6,
    kind: "walk",
    what: "Middle block signed by two active validators and one stranger",
    change: "replace signatures on blocks[3] with 2 active and 1 non-member key",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "only active eligible signers with validAt at or below height count",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const stranger = makeValidator();
      const blocks = structuredClone(baseline.blocks);
      const target = blocks[3]!;
      const two = Object.entries(target.signatures!).slice(0, 2);
      target.signatures = Object.fromEntries([
        ...two,
        [stranger.identity, signBlockMessage(stranger, target.signedMessage!)],
      ]);
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "signer-wrong-status-excluded",
    group: 6,
    kind: "walk",
    what: "Middle block signed by two active validators and one with non-active status",
    change: "keep 3 signers while validator 2 has status '1'",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "only active eligible signers with validAt at or below height count",
    build: () => {
      const validators = makeValidators(4);
      validators[2] = makeValidator({ status: "1" });
      const baseline = buildSignedChain({ validators, blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const target = blocks[3]!;
      target.signatures = {
        [validators[0]!.identity]: signBlockMessage(validators[0]!, target.signedMessage!),
        [validators[1]!.identity]: signBlockMessage(validators[1]!, target.signedMessage!),
        [validators[2]!.identity]: signBlockMessage(validators[2]!, target.signedMessage!),
      };
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "signer-future-valid-at-excluded",
    group: 6,
    kind: "walk",
    what: "Middle block signed by two active validators and one with validAt above block height",
    change: "keep 3 signers while validator 2 has validAt above blocks[3].number",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "only active eligible signers with validAt at or below height count",
    build: () => {
      const validators = makeValidators(4);
      validators[2] = makeValidator({ validAt: FIXTURE_BASE_HEIGHT + 20 });
      const baseline = buildSignedChain({ validators, blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const target = blocks[3]!;
      target.signatures = {
        [validators[0]!.identity]: signBlockMessage(validators[0]!, target.signedMessage!),
        [validators[1]!.identity]: signBlockMessage(validators[1]!, target.signedMessage!),
        [validators[2]!.identity]: signBlockMessage(validators[2]!, target.signedMessage!),
      };
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  // Test 7
  {
    name: "sig-from-next-block",
    group: 7,
    kind: "walk",
    what: "Middle block carries the signatures from the next block",
    change: "blocks[3].signatures = blocks[4].signatures",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "signature must verify against the signed block itself; DACS-4 FV-7",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      blocks[3]!.signatures = structuredClone(blocks[4]!.signatures);
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  // Test 8
  {
    name: "ancestry-missing-block",
    group: 8,
    kind: "walk",
    what: "One middle block is omitted from the walk",
    change: "remove blocks[2] from history",
    expected: { verdict: "invalid", reason: "ancestry-broken" },
    source: "contiguous block numbers and matching previousHash links; DACS-4 FV-6",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      blocks.splice(2, 1);
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "ancestry-other-chain",
    group: 8,
    kind: "walk",
    what: "Blocks after the trusted block belong to another chain",
    change: "replace blocks[1..] with a separately built chain sharing the same validator set",
    expected: { verdict: "invalid", reason: "ancestry-broken" },
    source: "contiguous block numbers and matching previousHash links; DACS-4 FV-6",
    build: () => {
      const validators = makeValidators(4);
      const baseline = buildSignedChain({ validators, blockCount: 6 });
      const fork = buildSignedChain({ validators, blockCount: 6, startTimestampSec: 1_767_226_000 });
      const blocks = [structuredClone(baseline.blocks[0]!), ...structuredClone(fork.blocks.slice(1))];
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "ancestry-height-gap-linked-hash",
    group: 8,
    kind: "walk",
    what: "Block height skips by two while previousHash still matches the previous block",
    change: "shift block numbers at index 3 and later by +1 while preserving previousHash links and signatures",
    expected: { verdict: "invalid", reason: "ancestry-broken" },
    source: "block numbers must increase by exactly one per step; DACS-4 FV-6",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      for (let i = 3; i < blocks.length; i += 1) {
        const parsed = JSON.parse(blocks[i]!.contentBytes) as Record<string, unknown>;
        parsed.number = (parsed.number as number) + 1;
        parsed.previousHash = blocks[i - 1]!.hash;
        blocks[i] = resignBlock({ ...blocks[i]!, number: parsed.number as number }, parsed, baseline.validators, baseline.signing);
      }
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  // Test 9
  {
    name: "block-tampered-timestamp",
    group: 9,
    kind: "walk",
    what: "Timestamp in contentBytes is changed without updating the block hash",
    change: "increment timestamp in blocks[3].contentBytes",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "SHA-256 of contentBytes must equal block hash; DACS-4 FV-6",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const parsed = JSON.parse(blocks[3]!.contentBytes) as Record<string, unknown>;
      parsed.timestamp = (parsed.timestamp as number) + 1;
      blocks[3]!.contentBytes = JSON.stringify(parsed);
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "block-lone-surrogate",
    group: 9,
    kind: "walk",
    what: "contentBytes contains an unpaired UTF-16 surrogate",
    change: "set lone surrogate in blocks[3].contentBytes",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "SHA-256 of contentBytes must equal block hash; DACS-4 FV-6",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      blocks[3]!.contentBytes = blocks[3]!.contentBytes.slice(0, -1) + ',"x":"\uD800"}';
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  // Test 10
  {
    name: "list-change-both-lists",
    group: 10,
    kind: "walk",
    what: "Validator list rotates at block 102 and takes effect at block 103 with both lists supplied",
    change: null,
    expected: { verdict: "accepted" },
    source: "validator list is taken from the previous block hash; DACS-4 FV-7",
    build: () => {
      const listA = makeValidators(4);
      const listB = makeValidators(4);
      const baseline = buildSignedChain({
        validators: listA,
        blockCount: 6,
        listAt: (i) => (i >= 2 ? listB : listA),
      });
      return { kind: "walk", baseline, mutatedBlocks: structuredClone(baseline.blocks), mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "list-change-missing-new-list",
    group: 10,
    kind: "walk",
    what: "Validator list rotates at block 102 but the new list is omitted from validatorLists",
    change: "drop second validator list from validatorLists",
    expected: { verdict: "unknown", reason: "validator-list-changed" },
    source: "every validator list named by a block must be supplied",
    build: () => {
      const listA = makeValidators(4);
      const listB = makeValidators(4);
      const baseline = buildSignedChain({
        validators: listA,
        blockCount: 6,
        listAt: (i) => (i >= 2 ? listB : listA),
      });
      return {
        kind: "walk",
        baseline,
        mutatedBlocks: structuredClone(baseline.blocks),
        mutatedValidatorLists: [structuredClone(baseline.validatorLists[0]!)],
      };
    },
  },
  {
    name: "list-change-signers-one-block-early",
    group: 10,
    kind: "walk",
    what: "New list's validators sign block 102 instead of waiting until block 103",
    change: "replace blocks[2].signatures with signatures from listB",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "new validator list applies only from the block after naming it",
    build: () => {
      const listA = makeValidators(4);
      const listB = makeValidators(4);
      const baseline = buildSignedChain({
        validators: listA,
        blockCount: 6,
        listAt: (i) => (i >= 2 ? listB : listA),
      });
      const blocks = structuredClone(baseline.blocks);
      const target = blocks[2]!;
      target.signatures = Object.fromEntries(
        listB.map((v) => [v.identity, signBlockMessage(v, target.signedMessage!)]),
      );
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  // Test 11
  {
    name: "pool-six-validators-shard-four",
    group: 11,
    kind: "walk",
    what: "Six active eligible validators with shardSize four",
    change: "eligible validator pool (6) exceeds shardSize (4)",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "eligible signer pool must not exceed shardSize; CORE 5.1 SR2-4",
    build: () => {
      const baseline = buildSignedChain({ validatorCount: 4, shardSize: 4, blockCount: 6 });
      const six = makeValidators(6);
      const oversize = buildSignedChain({ validators: six, shardSize: 4, blockCount: 6 });
      return {
        kind: "walk",
        baseline,
        mutatedBlocks: structuredClone(oversize.blocks),
        mutatedValidatorLists: structuredClone(oversize.validatorLists),
        mutatedSigning: { shardSize: 4, commitLock: true },
        mutatedTrust: structuredClone(oversize.trust),
      };
    },
  },
  // Test 12
  {
    name: "recorded-block-1",
    group: 12,
    kind: "recorded",
    what: "Recorded public test network block 1 (paired with recorded block 2) lacks content.number, storage root, and validator_set_hash",
    change: null,
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "conformance/tp1-node-observations/block1-2026-10-20.json and block2-2026-11-08.json lack required header fields",
    build: () => {
      const block1 = loadRecordedBlock("conformance/tp1-node-observations/block1-2026-10-20.json");
      const block2 = loadRecordedBlock("conformance/tp1-node-observations-2026-11-08/block2-2026-11-08.json");
      return {
        kind: "recorded",
        path: "conformance/tp1-node-observations/block1-2026-10-20.json",
        block: block1,
        blocks: [block1, block2],
        validatorLists: [],
      };
    },
  },
  {
    name: "recorded-block-2",
    group: 12,
    kind: "recorded",
    what: "Recorded public test network block 2 (paired with a synthetic block 3) lacks content.number, storage root, and validator_set_hash",
    change: null,
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "conformance/tp1-node-observations/block1-2026-10-20.json and block2-2026-11-08.json lack required header fields",
    build: () => {
      const block2 = loadRecordedBlock("conformance/tp1-node-observations-2026-11-08/block2-2026-11-08.json");
      const chain = buildSignedChain({ blockCount: 2, startHeight: block2.number, startTimestampSec: 1_792_496_207 });
      const nextParsed = JSON.parse(chain.blocks[1]!.contentBytes) as Record<string, unknown>;
      nextParsed.number = block2.number + 1;
      nextParsed.previousHash = block2.hash;
      const syntheticNext = resignBlock(chain.blocks[1]!, nextParsed, chain.validators, chain.signing);
      return {
        kind: "recorded",
        path: "conformance/tp1-node-observations-2026-11-08/block2-2026-11-08.json",
        block: block2,
        blocks: [block2, syntheticNext],
        validatorLists: structuredClone(chain.validatorLists),
      };
    },
  },
  // Test 13
  {
    name: "walk-max-256-blocks",
    group: 13,
    kind: "walk",
    what: "Longest accepted walk of 256 signed blocks",
    change: null,
    expected: { verdict: "accepted" },
    source: "src/substrate/evidence/types.ts (EVIDENCE_HARD_LIMITS.maxHistoryBlocks = 256)",
    build: () => {
      const baseline = buildSignedChain({ blockCount: EVIDENCE_HARD_LIMITS.maxHistoryBlocks });
      return { kind: "walk", baseline, mutatedBlocks: structuredClone(baseline.blocks), mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "walk-over-257-blocks",
    group: 13,
    kind: "walk",
    what: "Walk of 257 signed blocks exceeds maxHistoryBlocks",
    change: "append block 257",
    expected: { verdict: "invalid", reason: "history-too-long" },
    source: "src/substrate/evidence/types.ts (EVIDENCE_HARD_LIMITS.maxHistoryBlocks = 256)",
    build: () => {
      const validators = makeValidators(4);
      const baseline = buildSignedChain({ validators, blockCount: EVIDENCE_HARD_LIMITS.maxHistoryBlocks + 1 });
      const trimmedBlocks = baseline.blocks.slice(0, EVIDENCE_HARD_LIMITS.maxHistoryBlocks);
      const trimmed: MutableChain = {
        ...baseline,
        blocks: trimmedBlocks,
        raw: {
          ...baseline.raw,
          blocks: trimmedBlocks,
          asOfBlock: trimmedBlocks[trimmedBlocks.length - 2]!.number,
        },
      };
      return {
        kind: "walk",
        baseline: trimmed,
        mutatedBlocks: structuredClone(baseline.blocks),
        mutatedValidatorLists: structuredClone(baseline.validatorLists),
      };
    },
  },
  {
    name: "walk-max-1mib-bytes",
    group: 13,
    kind: "walk",
    what: "Walk whose block contentBytes total exactly 1,048,576 UTF-8 bytes",
    change: null,
    expected: { verdict: "accepted" },
    source: "src/substrate/evidence/types.ts (EVIDENCE_HARD_LIMITS.maxInputBytes = 1,048,576)",
    build: () => {
      const baseline = buildSignedChain({
        blockCount: 18,
        extraPaddingBytes: (index) => (index < 17 ? 60_000 : 28_576),
      });
      return { kind: "walk", baseline, mutatedBlocks: structuredClone(baseline.blocks), mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "walk-over-1mib-bytes",
    group: 13,
    kind: "walk",
    what: "Walk whose block contentBytes total 1,048,577 UTF-8 bytes",
    change: "add 1 byte to final block contentBytes padding",
    expected: { verdict: "invalid", reason: "input-too-large" },
    source: "src/substrate/evidence/types.ts (EVIDENCE_HARD_LIMITS.maxInputBytes = 1,048,576)",
    build: () => {
      const baseline = buildSignedChain({
        blockCount: 18,
        extraPaddingBytes: (index) => (index < 17 ? 60_000 : 28_576),
      });
      const blocks = structuredClone(baseline.blocks);
      const last = blocks[17]!;
      const parsed = JSON.parse(last.contentBytes) as Record<string, unknown>;
      parsed.pad = `${parsed.pad as string}x`;
      blocks[17] = resignBlock(last, parsed, baseline.validators, baseline.signing);
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
];

const stateCases: EvidenceStateCase[] = [
  // Account identity reads have no state proof yet
  {
    name: "account-identity-unsupported",
    group: 1,
    kind: "state",
    what: "An account-identity state question passes contract form checks but has no supported proof",
    change: "set expect.kind to account-identity naming the owner account and clear cell programName",
    expected: { verdict: "unsupported", reason: "unsupported-capability" },
    source: "account-identity proof root is not defined yet; src/substrate/evidence/contract.ts",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const account = baseline.owner;
      const expectObj = copy.input.expect as Record<string, unknown>;
      expectObj.kind = "account-identity";
      expectObj.logicalAddress = account;
      expectObj.expectedOwner = account;
      expectObj.selectedKeys = [account];
      expectObj.requireInlineValue = true;
      expectObj.requirePublicVisibility = true;
      delete expectObj.nativeAddress;
      delete expectObj.expectedProgramName;
      const cells = ((copy.input.packet as Record<string, unknown>).value as { cells: Record<string, unknown>[] }).cells;
      cells[0]!.key = account;
      cells[0]!.nativeAddress = account;
      cells[0]!.programName = "";
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  // Test 14
  {
    name: "state-present-record",
    group: 14,
    kind: "state",
    what: "Valid signed chain with a proven stored record at the queried address",
    change: null,
    expected: { verdict: "present", effects: BOTH_EFFECTS },
    source: "complete verified state proof yields present or absent; CORE 5.1 SR2-4",
    build: () => {
      const baseline = buildSignedChain();
      return { kind: "state", baseline, mutated: asStateInput(cloneStateCase(baseline)) };
    },
  },
  {
    name: "state-absent-record",
    group: 14,
    kind: "state",
    what: "Valid signed chain with a proven empty queried address",
    change: null,
    expected: { verdict: "absent", effects: BOTH_EFFECTS },
    source: "complete verified state proof yields present or absent; CORE 5.1 SR2-4",
    build: () => {
      const baseline = buildSignedChain({ absenceLabel: "empty-slot" });
      return { kind: "state", baseline, mutated: asStateInput(cloneStateCase(baseline)) };
    },
  },
  // Test 15 (updated: floor time mismatch case removed)
  {
    name: "start-no-checkpoint",
    group: 15,
    kind: "state",
    what: "Trusted start holds no checkpoint block",
    change: "trust.checkpoint = null",
    expected: { verdict: "unknown", reason: "proof-unverified" },
    source: "state check requires a trusted start checkpoint; DACS-4 FV-6",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      copy.trust.checkpoint = null;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "start-other-chain",
    group: 15,
    kind: "state",
    what: "Trusted start names another chain genesisHash",
    change: "trust.chain.genesisHash = other genesis",
    expected: { verdict: "invalid", reason: "wrong-chain" },
    source: "trusted start chain must match requested chain; DACS-4 FV-4",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      (copy.trust.chain as Record<string, unknown>).genesisHash = FIXTURE_OTHER_CHAIN_GENESIS;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "start-walk-late-floor-first",
    group: 15,
    kind: "state",
    what: "Walk starts one block after trust.checkpoint with clock floor at the walk's first block",
    change: "trust.checkpoint shifted one block earlier while walk and clock floor start at block 101",
    expected: { verdict: "invalid", reason: "ancestry-broken" },
    source: "walk must begin at trusted checkpoint height and hash; DACS-4 FV-6",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const copy = cloneStateCase(baseline);
      const blocks = copy.raw.blocks as FixtureBlock[];
      const firstBlock = blocks[0]!;
      const secondBlock = blocks[1]!;
      copy.raw.blocks = blocks.slice(1);
      const point = (copy.input.packet as Record<string, unknown>).point as Record<string, unknown>;
      const history = point.history as Record<string, unknown>[];
      point.history = history.slice(1);
      point.checkpoint = {
        height: history[1]!.height,
        hash: history[1]!.hash,
        validatorSetHash: history[1]!.validatorSetHash,
      };
      const clock = copy.input.clock as Record<string, unknown>;
      clock.floorHeight = secondBlock.number;
      clock.floorHash = secondBlock.hash;
      copy.trust.checkpoint = { height: firstBlock.number, hash: firstBlock.hash };
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "start-walk-late-floor-trusted",
    group: 15,
    kind: "state",
    what: "Walk starts one block after trust.checkpoint with clock floor at trust.checkpoint",
    change: "drop blocks[0] from walk while clock floor stays at blocks[0]",
    expected: { verdict: "unknown", reason: "freshness-unverified" },
    source: "src/substrate/evidence/contract.ts (floorOnHistory); DACS-4 FV-8",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const copy = cloneStateCase(baseline);
      copy.raw.blocks = (copy.raw.blocks as FixtureBlock[]).slice(1);
      const point = (copy.input.packet as Record<string, unknown>).point as Record<string, unknown>;
      const history = point.history as Record<string, unknown>[];
      point.history = history.slice(1);
      point.checkpoint = {
        height: history[1]!.height,
        hash: history[1]!.hash,
        validatorSetHash: history[1]!.validatorSetHash,
      };
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "start-floor-differs-from-checkpoint",
    group: 15,
    kind: "state",
    what: "Walk starts at trust.checkpoint while clock floor names a later block on the history",
    change: "set clock.floorHeight and clock.floorHash to history[1] while raw.blocks[0] stays trust.checkpoint",
    expected: { verdict: "unknown", reason: "freshness-unverified" },
    source: "clock floor height and hash must match trusted checkpoint; DACS-4 FV-8",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const later = baseline.blocks[1]!;
      (copy.input.clock as Record<string, unknown>).floorHeight = later.number;
      (copy.input.clock as Record<string, unknown>).floorHash = later.hash;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "start-state-block-below-as-of",
    group: 15,
    kind: "state",
    what: "Walk state block is one below raw.asOfBlock",
    change: "raw.asOfBlock += 1",
    expected: { verdict: "unknown", reason: "evidence-unavailable" },
    source: "state block height must equal raw asOfBlock",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      copy.raw.asOfBlock = baseline.stateBlockNumber + 1;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  // Test 16
  {
    name: "state-entry-other-tree",
    group: 16,
    kind: "state",
    what: "Storage entry comes from another Merkle tree root",
    change: "replace raw.entries[0] sibling hash with another tree's sibling",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "storage entry must fold to the authenticated storage root; CORE 5.1 SR2-4",
    build: () => {
      const baseline = buildSignedChain();
      const otherTree = makeTree(baseline.owner, [
        { label: "item-1", value: { kind: "listing", slot: 1 } },
        { label: "item-2", value: { kind: "listing", slot: 99 } },
      ]);
      const copy = cloneStateCase(baseline);
      const entry = (copy.raw.entries as Record<string, unknown>[])[0]!;
      entry.siblings = structuredClone(otherTree.entries[baseline.tree.items[0]!.storageAddress]!.siblings);
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "state-entry-other-address",
    group: 16,
    kind: "state",
    what: "Storage entry proves another address than expect.selectedKeys",
    change: "replace raw.entries[0] and cell with item-2 while expect asks for item-1",
    expected: { verdict: "invalid", reason: "coverage-mismatch" },
    source: "src/substrate/evidence/contract.ts (key coverage); CORE 5.1 SR2-5",
    build: () => {
      const baseline = buildSignedChain();
      const second = baseline.tree.items[1]!;
      const copy = cloneStateCase(baseline);
      copy.raw.entries = [structuredClone(baseline.tree.entries[second.storageAddress]!)];
      const cell = ((copy.input.packet as Record<string, unknown>).value as { cells: Record<string, unknown>[] }).cells[0]!;
      cell.key = second.storageAddress;
      cell.nativeAddress = second.storageAddress;
      cell.programName = second.record.programName;
      cell.valueHash = second.record.dataHash;
      cell.valueBytes = new Uint8Array(second.valueBytes);
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  // Test 17 (updated: no enrollment-once)
  {
    name: "packet-owner-other-spelling",
    group: 17,
    kind: "state",
    what: "Packet cell owner uses bare 64-hex spelling instead of the raw 0x spelling",
    change: "strip 0x prefix from packet cell.owner",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet fields must match facts derived from raw proofs; CORE 5.1 SR2-5",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const cell = ((copy.input.packet as Record<string, unknown>).value as { cells: Record<string, unknown>[] }).cells[0]!;
      cell.owner = (cell.owner as string).slice(2);
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "packet-owner-changed-with-expect",
    group: 17,
    kind: "state",
    what: "Packet cell owner and expect.expectedOwner are both changed to another key",
    change: "set cell.owner and expect.expectedOwner to another account",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet fields must match facts derived from raw proofs; CORE 5.1 SR2-5",
    build: () => {
      const baseline = buildSignedChain();
      const otherOwner = makeValidator().identity;
      const copy = cloneStateCase(baseline);
      (copy.input.expect as Record<string, unknown>).expectedOwner = otherOwner;
      const cell = ((copy.input.packet as Record<string, unknown>).value as { cells: Record<string, unknown>[] }).cells[0]!;
      cell.owner = otherOwner;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "packet-value-hash-changed",
    group: 17,
    kind: "state",
    what: "Packet cell valueHash differs from the proven record dataHash (inline value omitted)",
    change: "change cell.valueHash and omit valueBytes with requireInlineValue false",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet fields must match facts derived from raw proofs; CORE 5.1 SR2-5",
    build: () => {
      const baseline = buildSignedChain({ requireInlineValue: false });
      const copy = cloneStateCase(baseline);
      const cell = ((copy.input.packet as Record<string, unknown>).value as { cells: Record<string, unknown>[] }).cells[0]!;
      cell.valueHash = sha256Hex("other-value");
      delete cell.valueBytes;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "packet-latest-tx-changed",
    group: 17,
    kind: "state",
    what: "Packet cell latestMutationTx differs from the proven record",
    change: "set cell.latestMutationTx to another tx hash",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet fields must match facts derived from raw proofs; CORE 5.1 SR2-5",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const cell = ((copy.input.packet as Record<string, unknown>).value as { cells: Record<string, unknown>[] }).cells[0]!;
      cell.latestMutationTx = FIXTURE_TX_B;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "packet-quorum-changed",
    group: 17,
    kind: "state",
    what: "Packet rosters claim a lower quorumWeight than the signing rules",
    change: "set pinnedRoster.quorumWeight and activeRoster.quorumWeight to 1",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet quorumWeight must match local signing rules; DACS-4 FV-7",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const validators = (copy.input.packet as Record<string, unknown>).validators as {
        pinnedRoster: Record<string, unknown>;
        activeRoster: Record<string, unknown>;
      };
      validators.pinnedRoster.quorumWeight = 1;
      validators.activeRoster.quorumWeight = 1;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "packet-from-other-reply",
    group: 17,
    kind: "state",
    what: "Packet comes from a different valid chain reply sharing the trusted block",
    change: "replace packet.point and packet.validators from a second chain that shares the trusted block",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet point and validators must match raw block proofs; CORE 5.1 SR2-4",
    build: () => {
      const baseline = buildSignedChain();
      const other = buildSignedChain({
        validators: baseline.validators,
        owner: baseline.owner,
        tree: baseline.tree,
        genesisHash: baseline.genesisHash,
        chainId: baseline.chainId,
        transactionsFor: (index) => (index === 1 ? [FIXTURE_TX_B] : []),
      });
      const copy = cloneStateCase(baseline);
      const packet = copy.input.packet as Record<string, unknown>;
      packet.point = structuredClone(other.input.packet.point);
      packet.validators = structuredClone(other.input.packet.validators);
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  // Test 18 (updated: unknown / evidence-unavailable in ordinary-read)
  {
    name: "value-different-bytes",
    group: 18,
    kind: "state",
    what: "Packet valueBytes holds a different JSON value than the proven dataHash",
    change: "replace cell.valueBytes with different JSON bytes",
    expected: { verdict: "unknown", reason: "evidence-unavailable" },
    source: "src/substrate/evidence/contract.ts (ordinary-read valueHash mismatch)",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const cell = ((copy.input.packet as Record<string, unknown>).value as { cells: Record<string, unknown>[] }).cells[0]!;
      cell.valueBytes = new TextEncoder().encode('{"kind":"listing","slot":999}');
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "value-composed-normalization",
    group: 18,
    kind: "state",
    what: "Stored value uses NFD characters while packet valueBytes uses composed NFC form",
    change: "replace cell.valueBytes with NFC-normalized equivalent text",
    expected: { verdict: "unknown", reason: "evidence-unavailable" },
    source: "src/substrate/evidence/contract.ts (exact byte binding without Unicode normalization)",
    build: () => {
      const owner = makeValidator().identity;
      const nfdValue = { label: "cafe\u0301" };
      const tree = makeTree(owner, [{ label: "norm-item", value: nfdValue }]);
      const baseline = buildSignedChain({ owner, tree });
      const copy = cloneStateCase(baseline);
      const cell = ((copy.input.packet as Record<string, unknown>).value as { cells: Record<string, unknown>[] }).cells[0]!;
      cell.valueBytes = new TextEncoder().encode(fixtureCanonicalJson({ label: "caf\u00e9" }));
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  // Test 19
  {
    name: "age-just-inside-limit",
    group: 19,
    kind: "state",
    what: "State block age is maxAgeMs - 1 millisecond",
    change: null,
    expected: { verdict: "present", effects: BOTH_EFFECTS },
    source: "age measured from verified state block timestamp; DACS-4 FV-8",
    build: () => {
      const baseline = buildSignedChain({ evaluatedAtOffsetMs: FIXTURE_MAX_AGE_MS - 1 });
      return { kind: "state", baseline, mutated: asStateInput(cloneStateCase(baseline)) };
    },
  },
  {
    name: "age-exactly-at-limit",
    group: 19,
    kind: "state",
    what: "State block age equals maxAgeMs exactly",
    change: "clock.evaluatedAtMs = stateBlock.timestampMs + maxAgeMs",
    expected: { verdict: "invalid", reason: "evidence-too-old" },
    source: "src/substrate/evidence/contract.ts (effectiveAgeMs >= maxAgeMs); DACS-4 FV-8",
    build: () => {
      const baseline = buildSignedChain({ evaluatedAtOffsetMs: FIXTURE_MAX_AGE_MS - 1 });
      const copy = cloneStateCase(baseline);
      (copy.input.clock as Record<string, unknown>).evaluatedAtMs =
        baseline.input.packet.point!.stateBlock.timestampMs + FIXTURE_MAX_AGE_MS;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "age-past-limit-newer-packet-time",
    group: 19,
    kind: "state",
    what: "Checked block is past maxAgeMs while packet claims a newer timestampMs",
    change: "advance packet stateBlock/history timestamps so packet passes age check while raw stays old",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet block timestamp must match verified block content; DACS-4 FV-8",
    build: () => {
      const baseline = buildSignedChain({ evaluatedAtOffsetMs: FIXTURE_MAX_AGE_MS + 10_000 });
      const copy = cloneStateCase(baseline);
      const newerMs = baseline.input.clock!.evaluatedAtMs - 5_000;
      const point = (copy.input.packet as Record<string, unknown>).point as Record<string, unknown>;
      const stateBlock = point.stateBlock as Record<string, unknown>;
      stateBlock.timestampMs = newerMs;
      const history = point.history as Record<string, unknown>[];
      history[baseline.blocks.length - 2]!.timestampMs = newerMs;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "age-block-time-in-ms",
    group: 19,
    kind: "state",
    what: "Raw block timestamp is encoded in milliseconds instead of seconds",
    change: "multiply block timestamp by 1000 and resign blocks",
    expected: { verdict: "invalid", reason: "evidence-future-skew" },
    source: "block content timestamps are seconds multiplied by 1,000; DACS-4 FV-8",
    build: () => {
      const validators = makeValidators(4);
      const baseline = buildSignedChain({ validators, timestampUnit: "seconds" });
      const inMs = buildSignedChain({
        validators,
        owner: baseline.owner,
        tree: baseline.tree,
        genesisHash: baseline.genesisHash,
        timestampUnit: "milliseconds",
      });
      const copy = cloneStateCase(inMs);
      (copy.input.clock as Record<string, unknown>).evaluatedAtMs = baseline.input.clock!.evaluatedAtMs;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  // Test 20
  {
    name: "absence-record-removed-from-leaf",
    group: 20,
    kind: "state",
    what: "Present storage entry has its record replaced with null while terminal leaf names the same key",
    change: "set raw.entries[0].record = null and switch packet value to absent",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "absence proof terminal leaf must name a different key",
    build: () => {
      const baseline = buildSignedChain();
      const item = baseline.tree.items[0]!;
      const copy = cloneStateCase(baseline);
      const entry = (copy.raw.entries as Record<string, unknown>[])[0]!;
      entry.record = null;
      (copy.input.packet as Record<string, unknown>).value = {
        status: "absent",
        proofs: [
          {
            key: item.storageAddress,
            logicalAddress: item.logicalAddress,
            nativeAddress: item.storageAddress,
            stateRoot: baseline.input.packet.point!.stateBlock.stateRoot,
            proofKind: "sparse-merkle-empty-address",
            proofHash: absenceProofHash(
              baseline.input.packet.point!.stateBlock.stateRoot,
              item.storageAddress,
              entry.siblings as string[],
              entry.terminal as { kind: "empty" } | { kind: "leaf"; key: string; valueHash: string },
            ),
          },
        ],
      };
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "absence-entry-other-tree",
    group: 20,
    kind: "state",
    what: "Empty absence entry does not fold to the authenticated storage root",
    change: "replace raw.entries[0] with an empty absence proof and update packet value to absent with matching proofHash",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "absence proof must fold to the authenticated storage root; CORE 5.1 SR2-4",
    build: () => {
      const baseline = buildSignedChain();
      const item = baseline.tree.items[0]!;
      const copy = cloneStateCase(baseline);
      const stateRoot = baseline.input.packet.point!.stateBlock.stateRoot;
      const entry = {
        storageAddress: item.storageAddress,
        record: null,
        siblings: [] as string[],
        terminal: { kind: "empty" as const },
      };
      (copy.raw.entries as unknown[])[0] = entry;
      (copy.input.packet as Record<string, unknown>).value = {
        status: "absent",
        proofs: [
          {
            key: item.storageAddress,
            logicalAddress: item.logicalAddress,
            nativeAddress: item.storageAddress,
            stateRoot,
            proofKind: "sparse-merkle-empty-address",
            proofHash: absenceProofHash(stateRoot, item.storageAddress, entry.siblings, entry.terminal),
          },
        ],
      };
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  // Test 21
  {
    name: "record-is-deleted-true",
    group: 21,
    kind: "state",
    what: "Proven storage record has isDeleted set to true",
    change: "rebuild tree with isDeleted: true on item-1",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "present storage record must carry isDeleted: false",
    build: () => {
      const validators = makeValidators(4);
      const owner = validators[0]!.identity;
      const baseline = buildSignedChain({ validators, owner });
      const deletedTree = makeTree(owner, [
        { label: "item-1", value: { kind: "listing", slot: 1 }, isDeleted: true },
        { label: "item-2", value: { kind: "listing", slot: 2 } },
      ]);
      const mutated = buildSignedChain({ validators, owner, tree: deletedTree, genesisHash: baseline.genesisHash });
      return { kind: "state", baseline, mutated: asStateInput(cloneStateCase(mutated)) };
    },
  },
  {
    name: "record-is-deleted-missing",
    group: 21,
    kind: "state",
    what: "Proven storage record omits the isDeleted member",
    change: "rebuild tree with isDeleted omitted on item-1",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "present storage record must carry isDeleted: false",
    build: () => {
      const validators = makeValidators(4);
      const owner = validators[0]!.identity;
      const baseline = buildSignedChain({ validators, owner });
      const missingFlagTree = makeTree(owner, [
        { label: "item-1", value: { kind: "listing", slot: 1 }, omitIsDeleted: true },
        { label: "item-2", value: { kind: "listing", slot: 2 } },
      ]);
      const mutated = buildSignedChain({ validators, owner, tree: missingFlagTree, genesisHash: baseline.genesisHash });
      return { kind: "state", baseline, mutated: asStateInput(cloneStateCase(mutated)) };
    },
  },
  // Test 22
  {
    name: "record-encoding-binary",
    group: 22,
    kind: "state",
    what: "Proven storage record has encoding set to binary",
    change: "rebuild tree with encoding: 'binary' on item-1",
    expected: { verdict: "unsupported", reason: "unsupported-capability" },
    source: "non-JSON storage record encoding is unsupported",
    build: () => {
      const validators = makeValidators(4);
      const owner = validators[0]!.identity;
      const baseline = buildSignedChain({ validators, owner });
      const binaryTree = makeTree(owner, [
        { label: "item-1", value: { kind: "listing", slot: 1 }, encoding: "binary" },
        { label: "item-2", value: { kind: "listing", slot: 2 } },
      ]);
      const mutated = buildSignedChain({ validators, owner, tree: binaryTree, genesisHash: baseline.genesisHash });
      return { kind: "state", baseline, mutated: asStateInput(cloneStateCase(mutated)) };
    },
  },
  // Test 23
  {
    name: "entries-mixed-present-and-absent",
    group: 23,
    kind: "state",
    what: "Two queried addresses where one holds a record and one is empty",
    change: "add both addresses to expect and packet.value.cells and an absence entry for the second address to raw.entries",
    expected: { verdict: "invalid", reason: "coverage-mismatch" },
    source: "storage entries must be all present or all absent",
    build: () => {
      const baseline = buildSignedChain();
      const secondAddr = storageAddressFor("empty-slot");
      const copy = cloneStateCase(baseline);
      const expectObj = copy.input.expect as Record<string, unknown>;
      expectObj.selectedKeys = [baseline.tree.items[0]!.storageAddress, secondAddr];
      delete expectObj.nativeAddress;
      const packetValue = (copy.input.packet as Record<string, unknown>).value as {
        status: "present";
        cells: Record<string, unknown>[];
      };
      const firstCell = packetValue.cells[0]!;
      packetValue.cells.push({
        ...firstCell,
        key: secondAddr,
        nativeAddress: secondAddr,
        valueBytes: new Uint8Array(firstCell.valueBytes as Uint8Array),
      });
      (copy.raw.entries as unknown[]).push(baseline.tree.absenceEntryFor("dacs1:listing:empty-slot", secondAddr));
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  // Test 24
  {
    name: "deep-array-validator-row",
    group: 24,
    kind: "state",
    what: "Validator row carries a 100,000-level nested array",
    change: "set validatorLists[0][0].stake to 100,000-deep nested array",
    expected: { verdict: "invalid", reason: "input-malformed" },
    source: "validator row must hold the four expected primitive fields",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const lists = copy.raw.validatorLists as Record<string, unknown>[][];
      lists[0]![0]!.stake = buildNestedArray(100_000);
      return {
        kind: "state",
        baseline,
        mutated: asStateInput(copy),
        skipDeepCompare: true,
        extraChecks: { target: "validator-row-stake", expectedDepth: 100_000 },
      };
    },
  },
  {
    name: "deep-array-record",
    group: 24,
    kind: "state",
    what: "Storage record carries a 100,000-level nested array",
    change: "set raw.entries[0].record.extra to 100,000-deep nested array",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "storage record must match its canonical JSON proof hash",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const entry = (copy.raw.entries as Record<string, unknown>[])[0]!;
      (entry.record as Record<string, unknown>).extra = buildNestedArray(100_000);
      return {
        kind: "state",
        baseline,
        mutated: asStateInput(copy),
        skipDeepCompare: true,
        extraChecks: { target: "record-extra", expectedDepth: 100_000 },
      };
    },
  },
  // Test 25
  {
    name: "crypto-subtle-missing",
    group: 25,
    kind: "machine",
    what: "Runtime lacks crypto.subtle",
    change: "globalThis.crypto.subtle is undefined",
    expected: { verdict: "unsupported", reason: "unsupported-capability" },
    source: "missing or unsupported crypto.subtle Ed25519 verification",
    build: () => ({ kind: "machine", baseline: buildSignedChain(), fault: "subtle-missing" }),
  },
  {
    name: "crypto-import-not-supported",
    group: 25,
    kind: "machine",
    what: "subtle.importKey rejects with NotSupportedError",
    change: "subtle.importKey rejects with DOMException NotSupportedError",
    expected: { verdict: "unsupported", reason: "unsupported-capability" },
    source: "missing or unsupported crypto.subtle Ed25519 verification",
    build: () => ({ kind: "machine", baseline: buildSignedChain(), fault: "import-key-not-supported" }),
  },
  // Test 26
  {
    name: "write-capacity-at-limit",
    group: 26,
    kind: "write-capacity",
    what: "Complete native write transaction equals maxEncodedWriteBytes with metadata included",
    change: null,
    expected: { status: "within-limit" },
    source: "write capacity check measures full serialized transaction bytes",
    build: () => {
      const tx = { name: "p", value: { ok: true }, metadata: { tag: "alpha" }, acl: "public" };
      return { kind: "write-capacity", tx, maxEncodedWriteBytes: Buffer.byteLength(JSON.stringify(tx), "utf8") };
    },
  },
  {
    name: "write-capacity-over-by-one",
    group: 26,
    kind: "write-capacity",
    what: "Complete native write transaction is one byte above maxEncodedWriteBytes",
    change: "maxEncodedWriteBytes set to encoded length minus 1",
    expected: { status: "invalid", reason: "write-limit-exceeded" },
    source: "write capacity check measures full serialized transaction bytes",
    build: () => {
      const tx = { name: "p", value: { ok: true }, metadata: { tag: "alpha" }, acl: "public" };
      return { kind: "write-capacity", tx, maxEncodedWriteBytes: Buffer.byteLength(JSON.stringify(tx), "utf8") - 1 };
    },
  },
  {
    name: "write-capacity-no-limit",
    group: 26,
    kind: "write-capacity",
    what: "maxEncodedWriteBytes is undefined because no node limit is confirmed",
    change: "maxEncodedWriteBytes = undefined",
    expected: { status: "unsupported", reason: "unsupported-capability" },
    source: "write capacity check measures full serialized transaction bytes",
    build: () => ({
      kind: "write-capacity",
      tx: { name: "p", value: { ok: true } },
      maxEncodedWriteBytes: undefined,
    }),
  },
  {
    name: "write-capacity-cycle",
    group: 26,
    kind: "write-capacity",
    what: "Write transaction contains a circular object reference",
    change: "tx.self = tx",
    expected: { status: "invalid", reason: "input-malformed" },
    source: "write capacity check measures full serialized transaction bytes",
    build: () => {
      const tx: Record<string, unknown> = { name: "p" };
      tx.self = tx;
      return { kind: "write-capacity", tx, maxEncodedWriteBytes: 1024 };
    },
  },
  // Test 27 (refusals 5-7, 9, 11, 13, 15, 17)
  {
    name: "malformed-row5-too-few-blocks",
    group: 27,
    kind: "walk",
    what: "Only one block supplied (fewer than STATE_COMMIT_OFFSET_BLOCKS + 1)",
    change: "keep only blocks[0]",
    expected: { verdict: "unknown", reason: "evidence-unavailable" },
    source: "walk must include at least STATE_COMMIT_OFFSET_BLOCKS + 1 blocks",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      return { kind: "walk", baseline, mutatedBlocks: [structuredClone(baseline.blocks[0]!)], mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "malformed-row6-block-form",
    group: 27,
    kind: "walk",
    what: "Block carries a non-string contentBytes value",
    change: "blocks[2].contentBytes = 123",
    expected: { verdict: "invalid", reason: "input-malformed" },
    source: "block entry must carry valid number, hash, and contentBytes",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks: unknown[] = structuredClone(baseline.blocks);
      (blocks[2] as Record<string, unknown>).contentBytes = 123;
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "malformed-row7-block-over-65536",
    group: 27,
    kind: "walk",
    what: "Single block contentBytes is 65,537 UTF-8 bytes",
    change: "pad blocks[2].contentBytes to 65,537 bytes and resign",
    expected: { verdict: "invalid", reason: "input-too-large" },
    source: "per-block contentBytes limit is 65,536 bytes",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const parsed = JSON.parse(blocks[2]!.contentBytes) as Record<string, unknown>;
      const overhead = Buffer.byteLength(JSON.stringify({ ...parsed, pad: "" }), "utf8");
      parsed.pad = "p".repeat(65_537 - overhead);
      blocks[2] = resignBlock(blocks[2]!, parsed, baseline.validators, baseline.signing);
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "malformed-row9-content-not-object",
    group: 27,
    kind: "walk",
    what: "contentBytes hashes to block.hash but parses as a JSON array instead of an object",
    change: "set blocks[2].contentBytes to '[1,2,3]' with matching hash",
    expected: { verdict: "invalid", reason: "input-malformed" },
    source: "block contentBytes must parse to a JSON object",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const text = "[1,2,3]";
      blocks[2] = { ...blocks[2]!, contentBytes: text, hash: sha256Hex(text) };
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "malformed-row11-content-number-mismatch",
    group: 27,
    kind: "walk",
    what: "Outer block.number differs from content.number while contentBytes hash and chain links match",
    change: "set outer blocks[2].number = blocks[2].number + 1 without changing contentBytes",
    expected: { verdict: "invalid", reason: "ancestry-broken" },
    source: "outer block number must equal content.number; DACS-4 FV-6",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      blocks[2] = { ...blocks[2]!, number: blocks[2]!.number + 1 };
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "content-number-all-shifted",
    group: 27,
    kind: "walk",
    what: "All outer block numbers are shifted by +1 relative to content.number and re-signed with the shifted number",
    change: "increment outer number on every block and re-sign with shifted precommit message while keeping contentBytes unchanged",
    expected: { verdict: "invalid", reason: "ancestry-broken" },
    source: "outer block number must equal content.number; DACS-4 FV-6",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      for (let i = 0; i < blocks.length; i += 1) {
        const shiftedNumber = blocks[i]!.number + 1;
        if (i === 0) {
          blocks[i] = { ...blocks[i]!, number: shiftedNumber };
        } else {
          const round = blocks[i]!.round ?? 1;
          const signedMessage = precommitMessage(shiftedNumber, round, blocks[i]!.hash, baseline.signing.commitLock);
          const signatures: Record<string, string> = {};
          for (const v of baseline.validators) {
            signatures[v.identity] = signBlockMessage(v, signedMessage);
          }
          blocks[i] = { ...blocks[i]!, number: shiftedNumber, round, signedMessage, signatures };
        }
      }
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "malformed-row13-bad-signature-form",
    group: 27,
    kind: "walk",
    what: "Signature entry is not 128 hex characters",
    change: "set one signature on blocks[2] to 'not-hex'",
    expected: { verdict: "invalid", reason: "input-malformed" },
    source: "block signatures must be 128-hex strings",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const key = Object.keys(blocks[2]!.signatures!)[0]!;
      blocks[2]!.signatures![key] = "not-hex";
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "malformed-row13-too-many-signatures",
    group: 27,
    kind: "walk",
    what: "Block contains 257 signature entries",
    change: "add 253 extra synthetic signature entries to blocks[2]",
    expected: { verdict: "invalid", reason: "input-malformed" },
    source: "per-block signature entry limit is 256",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const sigs = { ...blocks[2]!.signatures! };
      for (let i = 0; i < 253; i += 1) {
        const key = `0x${sha256Hex(`extra-sig-${i}`)}`;
        sigs[key] = `${sha256Hex(`s-a-${i}`)}${sha256Hex(`s-b-${i}`)}`;
      }
      blocks[2]!.signatures = sigs;
      return { kind: "walk", baseline, mutatedBlocks: blocks, mutatedValidatorLists: structuredClone(baseline.validatorLists) };
    },
  },
  {
    name: "malformed-row15-too-many-lists",
    group: 27,
    kind: "walk",
    what: "18 validator lists supplied (above maxRosterTransitions + 1)",
    change: "append 17 extra validator lists",
    expected: { verdict: "invalid", reason: "input-too-large" },
    source: "validator list count (17) and row count (256) limits",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const lists: FixtureValidatorRow[][] = structuredClone(baseline.validatorLists);
      for (let i = 0; i < 17; i += 1) {
        lists.push([validatorRowOf(makeValidator())]);
      }
      return { kind: "walk", baseline, mutatedBlocks: structuredClone(baseline.blocks), mutatedValidatorLists: lists };
    },
  },
  {
    name: "malformed-row15-bad-validator-row",
    group: 27,
    kind: "walk",
    what: "Validator row is missing the validAt member",
    change: "delete validAt from validatorLists[0][0]",
    expected: { verdict: "invalid", reason: "input-malformed" },
    source: "validator row must hold the four expected fields (identity, stake, status, validAt)",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const lists = structuredClone(baseline.validatorLists) as unknown as Record<string, unknown>[][];
      delete lists[0]![0]!.validAt;
      return { kind: "walk", baseline, mutatedBlocks: structuredClone(baseline.blocks), mutatedValidatorLists: lists };
    },
  },
  {
    name: "malformed-row15-too-many-rows",
    group: 27,
    kind: "walk",
    what: "Validator list contains 257 rows",
    change: "append 253 rows to validatorLists[0]",
    expected: { verdict: "invalid", reason: "input-malformed" },
    source: "validator list count (17) and row count (256) limits",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const lists = structuredClone(baseline.validatorLists);
      for (let i = 0; i < 253; i += 1) {
        lists[0]!.push({ identity: `0x${sha256Hex(`extra-v-${i}`)}`, stake: "1000", status: "2", validAt: 0 });
      }
      return { kind: "walk", baseline, mutatedBlocks: structuredClone(baseline.blocks), mutatedValidatorLists: lists };
    },
  },
  {
    name: "malformed-row17-no-entry",
    group: 27,
    kind: "state",
    what: "raw.entries is empty",
    change: "raw.entries = []",
    expected: { verdict: "unknown", reason: "evidence-unavailable" },
    source: "raw entries must be non-empty",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      copy.raw.entries = [];
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "malformed-row17-too-many-entries",
    group: 27,
    kind: "state",
    what: "raw.entries contains 65 entries (above maxSelectedKeys = 64)",
    change: "repeat raw.entries[0] to 65 entries",
    expected: { verdict: "invalid", reason: "input-too-large" },
    source: "src/substrate/evidence/types.ts (EVIDENCE_HARD_LIMITS.maxSelectedKeys = 64)",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const first = (copy.raw.entries as unknown[])[0];
      copy.raw.entries = Array.from({ length: 65 }, () => structuredClone(first));
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  // Test 28
  {
    name: "second-walk-from-first-last-block",
    group: 28,
    kind: "state",
    what: "Second walk of six blocks starts at the last checked block of the first walk",
    change: null,
    expected: { verdict: "present", effects: BOTH_EFFECTS },
    source: "chained walk starts at previous walk last checked block; DACS-4 FV-6",
    build: () => {
      const validators = makeValidators(4);
      const owner = validators[0]!.identity;
      const full = buildSignedChain({ validators, owner, blockCount: 11 });
      const secondStart = full.blocks[5]!;
      const secondBlocks = full.blocks.slice(5);
      const copy = cloneStateCase(full);
      copy.raw.blocks = structuredClone(secondBlocks);
      const point = (copy.input.packet as Record<string, unknown>).point as Record<string, unknown>;
      const history = point.history as Record<string, unknown>[];
      point.history = history.slice(5);
      point.checkpoint = {
        height: history[5]!.height,
        hash: history[5]!.hash,
        validatorSetHash: history[5]!.validatorSetHash,
      };
      copy.trust.checkpoint = { height: secondStart.number, hash: secondStart.hash };
      (copy.input.clock as Record<string, unknown>).floorHeight = secondStart.number;
      (copy.input.clock as Record<string, unknown>).floorHash = secondStart.hash;
      return { kind: "state", baseline: full, mutated: asStateInput(copy) };
    },
  },
  {
    name: "second-walk-one-block-late",
    group: 28,
    kind: "state",
    what: "Second walk starts one block after the first walk's last checked block",
    change: "trust.checkpoint set to blocks[5] while second walk starts at blocks[6]",
    expected: { verdict: "invalid", reason: "ancestry-broken" },
    source: "chained walk must start at trusted checkpoint; DACS-4 FV-6",
    build: () => {
      const validators = makeValidators(4);
      const owner = validators[0]!.identity;
      const full = buildSignedChain({ validators, owner, blockCount: 11 });
      const firstLast = full.blocks[5]!;
      const lateStart = full.blocks[6]!;
      const copy = cloneStateCase(full);
      copy.raw.blocks = structuredClone(full.blocks.slice(6));
      const point = (copy.input.packet as Record<string, unknown>).point as Record<string, unknown>;
      const history = point.history as Record<string, unknown>[];
      point.history = history.slice(6);
      point.checkpoint = {
        height: history[6]!.height,
        hash: history[6]!.hash,
        validatorSetHash: history[6]!.validatorSetHash,
      };
      copy.trust.checkpoint = { height: firstLast.number, hash: firstLast.hash };
      (copy.input.clock as Record<string, unknown>).floorHeight = lateStart.number;
      (copy.input.clock as Record<string, unknown>).floorHash = lateStart.hash;
      return { kind: "state", baseline: full, mutated: asStateInput(copy) };
    },
  },
  // Test 29
  {
    name: "content-bytes-two-tx-hashes",
    group: 29,
    kind: "walk",
    what: "Block ordered_transactions holds two lowercase 64-hex hashes in order",
    change: null,
    expected: { verdict: "accepted" },
    source: "block fields and ordered_transactions are read strictly from contentBytes",
    build: () => {
      const baseline = buildSignedChain({
        blockCount: 6,
        transactionsFor: (index) => (index === 3 ? [FIXTURE_TX_A, FIXTURE_TX_B] : []),
      });
      return {
        kind: "walk",
        baseline,
        mutatedBlocks: structuredClone(baseline.blocks),
        mutatedValidatorLists: structuredClone(baseline.validatorLists),
        extraChecks: { expectedTransactions: [FIXTURE_TX_A, FIXTURE_TX_B] },
      };
    },
  },
  {
    name: "content-bytes-no-tx-list",
    group: 29,
    kind: "walk",
    what: "Block contentBytes omits ordered_transactions (checked block reports transactions: null)",
    change: "delete ordered_transactions from blocks[3].contentBytes, resign, and relink later blocks",
    expected: { verdict: "accepted" },
    source: "ordered_transactions must be an array of 64-hex hashes or null",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const parsed = JSON.parse(blocks[3]!.contentBytes) as Record<string, unknown>;
      delete parsed.ordered_transactions;
      blocks[3] = resignBlock(blocks[3]!, parsed, baseline.validators, baseline.signing);
      relinkAndResignAfter(blocks, 3, baseline.validators, baseline.signing);
      return {
        kind: "walk",
        baseline,
        mutatedBlocks: blocks,
        mutatedValidatorLists: structuredClone(baseline.validatorLists),
        extraChecks: { expectedTransactions: null },
      };
    },
  },
  {
    name: "content-bytes-non-hash-tx",
    group: 29,
    kind: "walk",
    what: "Block ordered_transactions contains a word that is not 64 hex digits (transactions: null)",
    change: "set ordered_transactions to ['not-a-hash'] on blocks[3], resign, and relink later blocks",
    expected: { verdict: "accepted" },
    source: "ordered_transactions must be an array of 64-hex hashes or null",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks = structuredClone(baseline.blocks);
      const parsed = JSON.parse(blocks[3]!.contentBytes) as Record<string, unknown>;
      parsed.ordered_transactions = ["not-a-hash"];
      blocks[3] = resignBlock(blocks[3]!, parsed, baseline.validators, baseline.signing);
      relinkAndResignAfter(blocks, 3, baseline.validators, baseline.signing);
      return {
        kind: "walk",
        baseline,
        mutatedBlocks: blocks,
        mutatedValidatorLists: structuredClone(baseline.validatorLists),
        extraChecks: { expectedTransactions: null },
      };
    },
  },
  {
    name: "content-bytes-ignores-outer-fields",
    group: 29,
    kind: "walk",
    what: "Outer block carries conflicting previousHash, transactions, timestamp, and validator_set_hash beside contentBytes",
    change: "attach conflicting outer fields on blocks[3] without changing contentBytes",
    expected: { verdict: "accepted" },
    source: "block fields and ordered_transactions are read strictly from contentBytes",
    build: () => {
      const baseline = buildSignedChain({ blockCount: 6 });
      const blocks: unknown[] = structuredClone(baseline.blocks);
      const target = blocks[3] as Record<string, unknown>;
      target.previousHash = "ff".repeat(32);
      target.transactions = [FIXTURE_TX_B];
      target.timestamp = 999;
      target.validator_set_hash = "dd".repeat(32);
      return {
        kind: "walk",
        baseline,
        mutatedBlocks: blocks,
        mutatedValidatorLists: structuredClone(baseline.validatorLists),
        extraChecks: { expectedUsesContentBytesOnly: true },
      };
    },
  },
  // Test 30
  {
    name: "metadata-hash-null",
    group: 30,
    kind: "state",
    what: "Record metadataHash equals sha256('null'), so metadataHash is omitted from derived facts",
    change: null,
    expected: { verdict: "present", effects: BOTH_EFFECTS },
    source: "metadataHash equal to sha256(null) is omitted from derived facts",
    build: () => {
      const baseline = buildSignedChain();
      return {
        kind: "state",
        baseline,
        mutated: asStateInput(cloneStateCase(baseline)),
        extraChecks: { expectMetadataHashOmitted: true },
      };
    },
  },
  {
    name: "metadata-hash-object",
    group: 30,
    kind: "state",
    what: "Record metadataHash commits a metadata object, so metadataHash is kept in derived facts",
    change: null,
    expected: { verdict: "present", effects: BOTH_EFFECTS },
    source: "metadataHash equal to sha256(null) is omitted from derived facts",
    build: () => {
      const owner = makeValidator().identity;
      const tree = makeTree(owner, [{ label: "meta-item", value: { ok: true }, metadata: { note: "x" } }]);
      const baseline = buildSignedChain({ owner, tree });
      return {
        kind: "state",
        baseline,
        mutated: asStateInput(cloneStateCase(baseline)),
        extraChecks: { expectMetadataHashOmitted: false },
      };
    },
  },
  // Tests 31-34 (start, catch-up, store)
  {
    name: "start-for-own-above-release",
    group: 31,
    kind: "start",
    what: "Own last checked block is above the release block",
    change: null,
    expected: { selectedStart: "own" },
    source: "start block selects the higher of own saved block and release block",
    build: () => {
      const genesisHash = sha256Hex("chain-a");
      return {
        kind: "start",
        chainGenesis: genesisHash,
        releaseBlocks: [{ genesisHash, height: 100, hash: sha256Hex("release-100") }],
        own: { height: 200, hash: sha256Hex("own-200") },
      };
    },
  },
  {
    name: "start-for-own-equal-release",
    group: 31,
    kind: "start",
    what: "Own last checked block equals the release block height",
    change: null,
    expected: { selectedStart: "release" },
    source: "start block selects the higher of own saved block and release block",
    build: () => {
      const genesisHash = sha256Hex("chain-a");
      return {
        kind: "start",
        chainGenesis: genesisHash,
        releaseBlocks: [{ genesisHash, height: 100, hash: sha256Hex("release-100") }],
        own: { height: 100, hash: sha256Hex("own-100") },
      };
    },
  },
  {
    name: "start-for-own-below-release",
    group: 31,
    kind: "start",
    what: "Own last checked block is below the release block",
    change: null,
    expected: { selectedStart: "release" },
    source: "start block selects the higher of own saved block and release block",
    build: () => {
      const genesisHash = sha256Hex("chain-a");
      return {
        kind: "start",
        chainGenesis: genesisHash,
        releaseBlocks: [{ genesisHash, height: 100, hash: sha256Hex("release-100") }],
        own: { height: 90, hash: sha256Hex("own-90") },
      };
    },
  },
  {
    name: "start-for-no-own",
    group: 31,
    kind: "start",
    what: "No own last checked block exists; release block covers this chain",
    change: null,
    expected: { selectedStart: "release" },
    source: "start block selects the higher of own saved block and release block",
    build: () => {
      const genesisHash = sha256Hex("chain-a");
      return {
        kind: "start",
        chainGenesis: genesisHash,
        releaseBlocks: [{ genesisHash, height: 100, hash: sha256Hex("release-100") }],
        own: null,
      };
    },
  },
  {
    name: "start-for-release-other-chain",
    group: 31,
    kind: "start",
    what: "Release block list names only another chain and own block is null",
    change: null,
    expected: { selectedStart: "null" },
    source: "start block selects the higher of own saved block and release block",
    build: () => ({
      kind: "start",
      chainGenesis: sha256Hex("chain-a"),
      releaseBlocks: [{ genesisHash: FIXTURE_OTHER_CHAIN_GENESIS, height: 100, hash: sha256Hex("release-other") }],
      own: null,
    }),
  },
  {
    name: "start-for-neither",
    group: 31,
    kind: "start",
    what: "Neither a release block nor an own block exists for this chain",
    change: null,
    expected: { selectedStart: "null" },
    source: "start block selects the higher of own saved block and release block",
    build: () => ({
      kind: "start",
      chainGenesis: sha256Hex("chain-a"),
      releaseBlocks: [],
      own: null,
    }),
  },
  {
    name: "catch-up-resume-after-second-save",
    group: 32,
    kind: "catch-up",
    what: "Three walks of six blocks stop after the second save and resume from the saved block",
    change: null,
    expected: { resumedAtHeight: "saved-second-walk" },
    source: "background catch-up saves after each walk and resumes from saved block",
    build: () => ({ kind: "catch-up", walkLength: 6, totalWalks: 3, stopAfterSaveCount: 2 }),
  },
  {
    name: "store-refuse-lower-height",
    group: 33,
    kind: "store",
    what: "Store refuses a save whose block height is below the saved height",
    change: "candidate height 199 < stored height 200",
    expected: { storeOutcome: "refused" },
    source: "saved start block height only increases",
    build: () => ({
      kind: "store",
      current: { height: 200, hash: sha256Hex("saved-200") },
      candidateSource: "lower-save",
      candidate: { height: 199, hash: sha256Hex("lower-199") },
    }),
  },
  {
    name: "untrusted-seller-document-block",
    group: 33,
    kind: "store",
    what: "Block named in a seller document never updates the saved start block",
    change: "external seller document names height 500",
    expected: { storeOutcome: "ignored" },
    source: "external messages never set the trusted start block",
    build: () => ({
      kind: "store",
      current: { height: 200, hash: sha256Hex("saved-200") },
      candidateSource: "seller-document",
      candidate: { height: 500, hash: sha256Hex("seller-500") },
    }),
  },
  {
    name: "untrusted-directory-answer-block",
    group: 33,
    kind: "store",
    what: "Block named in a Directory answer never updates the saved start block",
    change: "external Directory answer names height 500",
    expected: { storeOutcome: "ignored" },
    source: "external messages never set the trusted start block",
    build: () => ({
      kind: "store",
      current: { height: 200, hash: sha256Hex("saved-200") },
      candidateSource: "directory-answer",
      candidate: { height: 500, hash: sha256Hex("directory-500") },
    }),
  },
  {
    name: "untrusted-node-reply-block",
    group: 33,
    kind: "store",
    what: "Block named in a node reply never updates the saved start block",
    change: "external node reply names height 500",
    expected: { storeOutcome: "ignored" },
    source: "external messages never set the trusted start block",
    build: () => ({
      kind: "store",
      current: { height: 200, hash: sha256Hex("saved-200") },
      candidateSource: "node-reply",
      candidate: { height: 500, hash: sha256Hex("node-500") },
    }),
  },
  {
    name: "catch-up-purchase-max-40-walks",
    group: 34,
    kind: "catch-up",
    what: "Walks crossing height 720 stop before it without a verified wider pool; below 720 a purchase caller stops after 40 walks",
    change: "maxWalks = 40; 256-block walks crossing height 720 and 15-block walks staying below 720",
    expected: { catchUpStopped: "unknown", reason: "evidence-unavailable", maxWalks: 40 },
    source: "src/substrate/evidence/types.ts (EVIDENCE_HARD_LIMITS.maxHistoryWalks = 40); src/substrate/evidence/history.ts (WIDE_POOL_INTERVAL_BLOCKS = 720)",
    build: () => ({
      kind: "catch-up",
      walkLength: EVIDENCE_HARD_LIMITS.maxHistoryBlocks,
      totalWalks: 44,
      stopAfterSaveCount: null,
      maxWalks: EVIDENCE_HARD_LIMITS.maxHistoryWalks,
      distanceBlocks: 11_000,
    }),
  },
  // Review notes: validator-list transitions vs history, and duplicate member publicKey
  {
    name: "review-history-transition-wrong-height",
    group: "review",
    kind: "state",
    what: "Packet transitions claim a different atHeight than the intermediate history headers",
    change: "shift transitions[0].atHeight from 102 to 103 while raw and history rotate at 102 and 104",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet transitions must match validator_set_hash changes across history",
    build: () => {
      const listA = makeValidators(4);
      const listB = makeValidators(4);
      const listC = makeValidators(4);
      const baseline = buildSignedChain({
        validators: listA,
        blockCount: 6,
        listAt: (i) => (i < 2 ? listA : i < 4 ? listB : listC),
      });
      const copy = cloneStateCase(baseline);
      const transitions = ((copy.input.packet as Record<string, unknown>).validators as {
        transitions: Record<string, unknown>[];
      }).transitions;
      transitions[0]!.atHeight = FIXTURE_BASE_HEIGHT + 3;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "review-history-intermediate-transition-omitted",
    group: "review",
    kind: "state",
    what: "History rotates A -> B -> A while packet omits both transitions (pinnedRoster equals activeRoster)",
    change: "clear packet.validators.transitions while history rotates at blocks 102 and 104",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet transitions must match validator_set_hash changes across history",
    build: () => {
      const listA = makeValidators(4);
      const listB = makeValidators(4);
      const baseline = buildSignedChain({
        validators: listA,
        blockCount: 6,
        listAt: (i) => (i < 2 || i >= 4 ? listA : listB),
      });
      const copy = cloneStateCase(baseline);
      ((copy.input.packet as Record<string, unknown>).validators as Record<string, unknown>).transitions = [];
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "review-packet-duplicate-member-key",
    group: "review",
    kind: "state",
    what: "Packet rosters keep distinct member ids while copying member 0's publicKey onto member 1",
    change: "duplicate publicKey across two distinct ids in packet pinnedRoster and activeRoster",
    expected: { verdict: "invalid", reason: "evidence-contradictory" },
    source: "packet roster members must not duplicate public keys across distinct ids",
    build: () => {
      const baseline = buildSignedChain();
      const copy = cloneStateCase(baseline);
      const validators = (copy.input.packet as Record<string, unknown>).validators as {
        pinnedRoster: { members: Record<string, unknown>[] };
        activeRoster: { members: Record<string, unknown>[] };
      };
      const sharedKey = validators.pinnedRoster.members[0]!.publicKey;
      validators.pinnedRoster.members[1]!.publicKey = sharedKey;
      validators.activeRoster.members[1]!.publicKey = sharedKey;
      return { kind: "state", baseline, mutated: asStateInput(copy) };
    },
  },
  {
    name: "review-raw-duplicate-validator-key",
    group: "review",
    kind: "walk",
    what: "Raw validator list contains two rows with the same identity key",
    change: "append duplicate of validator 0 row to validator list and update validator_set_hash",
    expected: { verdict: "invalid", reason: "input-malformed" },
    source: "decision: duplicate identity rows in a raw validator list are refused as input-malformed",
    build: () => {
      const validators = makeValidators(4);
      const baseline = buildSignedChain({ validators, blockCount: 6 });
      const duplicateRows = [...baseline.validatorRows, structuredClone(baseline.validatorRows[0]!)];
      const dupHash = sha256Hex(fixtureJcs(duplicateRows));
      const blocks = structuredClone(baseline.blocks);
      for (let i = 0; i < blocks.length; i += 1) {
        const parsed = JSON.parse(blocks[i]!.contentBytes) as Record<string, unknown>;
        parsed.validator_set_hash = dupHash;
        if (i > 0) parsed.previousHash = blocks[i - 1]!.hash;
        if (i === 0) {
          const text = JSON.stringify(parsed);
          blocks[i] = { ...blocks[i]!, contentBytes: text, hash: sha256Hex(text) };
        } else {
          blocks[i] = resignBlock(blocks[i]!, parsed, validators, baseline.signing);
        }
      }
      return {
        kind: "walk",
        baseline,
        mutatedBlocks: blocks,
        mutatedValidatorLists: [duplicateRows],
        mutatedTrust: {
          ...structuredClone(baseline.trust),
          checkpoint: { height: blocks[0]!.number, hash: blocks[0]!.hash },
        },
        extraChecks: { duplicateIdentity: validators[0]!.identity },
      };
    },
  },
];

export const EVIDENCE_STATE_CASES: readonly EvidenceStateCase[] = [
  ...vectorCases,
  ...walkCases,
  ...stateCases,
];

export const OPEN_EVIDENCE_STATE_CASES: readonly EvidenceStateCase[] = EVIDENCE_STATE_CASES.filter(
  (row) => row.expected === null,
);
