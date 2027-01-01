import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { EvidenceReason } from "../../../../src/substrate/evidence/types.js";
import type { FixtureBlock, FixtureValidatorRow } from "./builder.js";

export type WalkExpected =
  | { readonly outcome: "accepted" }
  | { readonly outcome: "unknown" | "invalid" | "unsupported"; readonly reason: EvidenceReason };

export interface StoredVectorSpec {
  readonly name: string;
  readonly vectorName: string;
  readonly what: string;
  readonly nodeVerdict: "final" | "invalid" | "indeterminate";
  readonly expected: WalkExpected;
  readonly source: string;
}

export interface LoadedStoredVector {
  readonly anchorParent: FixtureBlock;
  readonly anchor: FixtureBlock;
  readonly validators: FixtureValidatorRow[];
  readonly shardSize: number;
  readonly commitLock: boolean;
  readonly hasCommittee: boolean;
  readonly siblingCount: number;
}

const VECTORS_PATH = resolve(
  import.meta.dirname,
  "../../../../packages/dacs-seller/test/vectors/revocation-proof-node.json",
);

interface RawVectorFile {
  readonly vectors: Record<string, {
    readonly reply: {
      readonly anchor: FixtureBlock;
      readonly anchorParent: FixtureBlock;
      readonly proofs: ReadonlyArray<{ readonly siblings: readonly unknown[] }>;
    };
    readonly pin: {
      readonly trusted: { readonly validators: FixtureValidatorRow[] };
      readonly rules: {
        readonly shardSize: number;
        readonly commitLock: boolean;
        readonly committee?: readonly string[];
      };
    };
  }>;
}

let cachedVectors: RawVectorFile | null = null;

export function loadStoredVector(vectorName: string): LoadedStoredVector {
  if (cachedVectors === null) {
    cachedVectors = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as RawVectorFile;
  }
  const vec = cachedVectors.vectors[vectorName];
  if (vec === undefined) throw new Error(`Missing stored vector: ${vectorName}`);
  return {
    anchorParent: structuredClone(vec.reply.anchorParent),
    anchor: structuredClone(vec.reply.anchor),
    validators: structuredClone(vec.pin.trusted.validators),
    shardSize: vec.pin.rules.shardSize,
    commitLock: vec.pin.rules.commitLock,
    hasCommittee: vec.pin.rules.committee !== undefined,
    siblingCount: vec.reply.proofs[0]?.siblings.length ?? 0,
  };
}

const ACCEPTED: WalkExpected = { outcome: "accepted" };
const PROOF_UNVERIFIED: WalkExpected = { outcome: "unknown", reason: "proof-unverified" };
const CONTRADICTORY: WalkExpected = { outcome: "invalid", reason: "evidence-contradictory" };
const TOO_LARGE: WalkExpected = { outcome: "invalid", reason: "input-too-large" };
const MALFORMED: WalkExpected = { outcome: "invalid", reason: "input-malformed" };

const VEC_FILE = "packages/dacs-seller/test/vectors/revocation-proof-node.json";
const ok = (vectorName: string, what: string, source = `${VEC_FILE}; DACS-4 FV-7`): StoredVectorSpec => ({
  name: `vector-${vectorName}`,
  vectorName,
  what,
  nodeVerdict: "final",
  expected: ACCEPTED,
  source,
});

const stop = (
  vectorName: string,
  what: string,
  nodeVerdict: "final" | "invalid" | "indeterminate",
  expected: WalkExpected,
  source: string,
): StoredVectorSpec => ({
  name: `vector-${vectorName}`,
  vectorName,
  what,
  nodeVerdict,
  expected,
  source,
});

export const STORED_VECTOR_SPECS: readonly StoredVectorSpec[] = [
  ok("membership-sibling", "Stored proof: valid membership with sibling"),
  ok("membership-deleted", "Stored proof: valid block signatures over deleted record", `${VEC_FILE}; deletion is checked after the storage proof`),
  ok("membership-acl", "Stored proof: valid membership with ACL metadata"),
  ok("nonmembership-empty", "Stored proof: valid block signatures over empty absence proof"),
  ok("nonmembership-other-leaf", "Stored proof: valid block signatures over other-leaf absence proof"),
  ok("head-matching", "Stored proof: valid signatures with matching head"),
  ok("head-stale", "Stored proof: valid signatures with stale head"),
  ok("nonce-competing", "Stored proof: valid signatures over competing nonces"),
  ok("commit-lock", "Stored proof: valid signatures under commit lock"),
  ok("bare-hash", "Stored proof: valid signatures without commit lock"),
  stop("bare-hash-wrong-message", "Stored proof: non-null signedMessage differs from bare hash", "invalid", CONTRADICTORY, `${VEC_FILE}; signedMessage must match rebuilt text; DACS-4 FV-7`),
  stop("pool-large-no-committee", "Stored proof: eligible pool exceeds shardSize without committee", "indeterminate", PROOF_UNVERIFIED, `${VEC_FILE}; eligible pool must fit shardSize; CORE 5.1 SR2-4`),
  stop("pool-large-valid-committee", "Stored proof: eligible pool exceeds shardSize with committee omitted by verifier", "final", PROOF_UNVERIFIED, `${VEC_FILE}; eligible pool must fit shardSize (committee is not accepted as proof); CORE 5.1 SR2-4`),
  ok("signer-inactive-control", "Stored proof: quorum met by active signers alongside inactive row"),
  stop("signer-inactive-excluded", "Stored proof: inactive signer excluded leaves fewer than quorum eligible signers", "invalid", PROOF_UNVERIFIED, `${VEC_FILE}; only active eligible signers count toward quorum; DACS-4 FV-7`),
  ok("signer-not-yet-valid-control", "Stored proof: quorum met by eligible signers alongside future validAt row"),
  stop("signer-not-yet-valid-excluded", "Stored proof: future validAt signer excluded leaves fewer than quorum eligible signers", "invalid", PROOF_UNVERIFIED, `${VEC_FILE}; signer validAt must be at or below block height; DACS-4 FV-7`),
  ok("signer-peerlist-control", "Stored proof: quorum met by peerlist-eligible signers"),
  stop("signer-peerlist-excluded", "Stored proof: off-peerlist signer excluded leaves fewer than quorum eligible signers", "invalid", PROOF_UNVERIFIED, `${VEC_FILE}; only peerlist-eligible signers count when peerlist meets quorum; DACS-4 FV-7`),
  ok("peerlist-fallback-control", "Stored proof: undersized peerlist falls back to all active validators"),
  ok("duplicate-signer-control", "Stored proof: quorum met by distinct signers"),
  stop("duplicate-signer-repeated", "Stored proof: duplicate signer spelled with and without 0x counted once", "invalid", PROOF_UNVERIFIED, `${VEC_FILE}; each eligible signer counts at most once; DACS-4 FV-7`),
  ok("committee-active-control", "Stored proof: quorum met by active committee members"),
  stop("committee-inactive-excluded", "Stored proof: inactive member excluded leaves fewer than quorum eligible signers", "invalid", PROOF_UNVERIFIED, `${VEC_FILE}; only active eligible signers count toward quorum; DACS-4 FV-7`),
  ok("staked-over-shard-trusted-parent", "Stored proof: eligible peerlist fits shardSize with trusted parent"),
  ok("validator-null-status-control", "Stored proof: null-status validator ignored while active signers reach quorum"),
  ok("anchor-65536-control", "Stored proof: anchor contentBytes at 65,536-byte limit"),
  stop("anchor-65537-over", "Stored proof: anchor contentBytes at 65,537 bytes", "final", TOO_LARGE, `${VEC_FILE}; per-block contentBytes limit is 65,536 bytes`),
  ok("parent-65536-control", "Stored proof: parent contentBytes at 65,536-byte limit"),
  stop("parent-65537-over", "Stored proof: parent contentBytes at 65,537 bytes", "final", TOO_LARGE, `${VEC_FILE}; per-block contentBytes limit is 65,536 bytes`),
  ok("signatures-256-control", "Stored proof: 256 signatures at limit"),
  stop("signatures-257-over", "Stored proof: 257 signatures over limit", "final", MALFORMED, `${VEC_FILE}; per-block signature entry limit is 256`),
  ok("validators-256-control", "Stored proof: 256 validators at limit"),
  stop("validators-257-over", "Stored proof: 257 validators over limit", "final", MALFORMED, `${VEC_FILE}; validator list row limit is 256`),
  ok("siblings-256-control", "Stored proof: 256 SMT siblings at limit"),
  ok("siblings-257-over", "Stored proof: 257 SMT siblings accepted by signature walk", `${VEC_FILE}; sibling limit applies to the storage proof check, not the block walk`),
];
