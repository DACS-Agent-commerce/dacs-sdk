import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { EVIDENCE_HARD_LIMITS, STATE_COMMIT_OFFSET_BLOCKS } from "../../src/substrate/evidence/types.js";
import type {
  FixtureBlock,
  FixtureStorageEntry,
  FixtureValidatorRow,
  MutableChain,
} from "./fixtures/evidence-state/builder.js";
import {
  absenceProofHash,
  FIXTURE_ACTIVE_STATUS,
  fixtureCanonicalJson,
  fixtureJcs,
} from "./fixtures/evidence-state/builder.js";
import type { BuiltCase, EvidenceStateCase } from "./fixtures/evidence-state/cases.js";
import {
  EVIDENCE_STATE_CASES,
  OPEN_EVIDENCE_STATE_CASES,
} from "./fixtures/evidence-state/cases.js";
import { STORED_VECTOR_SPECS } from "./fixtures/evidence-state/vectorCases.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^(?:0x)?[0-9a-f]{128}$/;
const SMT_ZERO = Buffer.alloc(32);
const SMT_VALUE_TAG = Buffer.of(0x00);
const SMT_INNER_TAG = Buffer.of(0x01);
const SMT_LEAF_TAG = Buffer.of(0x02);

function sha256Buf(...parts: Buffer[]): Buffer {
  return createHash("sha256").update(Buffer.concat(parts)).digest();
}

function smtBitAt(key: Buffer, depth: number): number {
  return (key[depth >> 3]! >> (7 - (depth & 7))) & 1;
}

function verifySmtEntryWithCrypto(entry: FixtureStorageEntry, expectedRoot: string): boolean {
  const key = sha256Buf(Buffer.from(entry.storageAddress, "utf8"));
  const siblings = entry.siblings.map((sibling) => Buffer.from(sibling, "hex"));
  let hash: Buffer;
  if (entry.record === null) {
    if (entry.terminal.kind === "empty") {
      hash = SMT_ZERO;
    } else {
      const termKey = Buffer.from(entry.terminal.key, "hex");
      const termValue = Buffer.from(entry.terminal.valueHash, "hex");
      if (termKey.equals(key)) return false;
      for (let d = 0; d < siblings.length; d += 1) {
        if (smtBitAt(termKey, d) !== smtBitAt(key, d)) return false;
      }
      hash = sha256Buf(SMT_LEAF_TAG, termKey, termValue);
    }
  } else {
    const valHash = sha256Buf(SMT_VALUE_TAG, Buffer.from(fixtureCanonicalJson(entry.record), "utf8"));
    if (entry.terminal.kind !== "leaf") return false;
    if (!Buffer.from(entry.terminal.key, "hex").equals(key)) return false;
    if (!Buffer.from(entry.terminal.valueHash, "hex").equals(valHash)) return false;
    hash = sha256Buf(SMT_LEAF_TAG, key, valHash);
  }
  for (let depth = siblings.length - 1; depth >= 0; depth -= 1) {
    hash = smtBitAt(key, depth)
      ? sha256Buf(SMT_INNER_TAG, siblings[depth]!, hash)
      : sha256Buf(SMT_INNER_TAG, hash, siblings[depth]!);
  }
  return hash.toString("hex") === expectedRoot;
}

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function normalizeIdentity(identity: string): string {
  return identity.startsWith("0x") ? identity.slice(2).toLowerCase() : identity.toLowerCase();
}

function verifyEd25519(identity: string, message: string, signatureHex: string): boolean {
  const rawPub = Buffer.from(normalizeIdentity(identity), "hex");
  const rawSig = Buffer.from(signatureHex.startsWith("0x") ? signatureHex.slice(2) : signatureHex, "hex");
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]),
    format: "der",
    type: "spki",
  });
  return verify(null, Buffer.from(message, "utf8"), key, rawSig);
}

function activeIdentitiesAt(rows: readonly FixtureValidatorRow[], height: number): Set<string> {
  return new Set(
    rows
      .filter((row) => row.status === FIXTURE_ACTIVE_STATUS && row.validAt !== null && row.validAt <= height)
      .map((row) => normalizeIdentity(row.identity)),
  );
}

function assertValidChainWithNodeCrypto(chain: MutableChain): void {
  const { blocks, validatorLists, signing } = chain;
  expect(blocks.length).toBeGreaterThanOrEqual(STATE_COMMIT_OFFSET_BLOCKS + 1);
  expect(blocks.length).toBeLessThanOrEqual(EVIDENCE_HARD_LIMITS.maxHistoryBlocks);

  const listsByHash = new Map<string, FixtureValidatorRow[]>();
  for (const list of validatorLists) {
    listsByHash.set(sha256(fixtureJcs(list)), list);
  }

  let totalBytes = 0;
  let prevHash: string | null = null;
  let prevNumber: number | null = null;
  let prevListHash: string | null = null;
  let prevPeerlist: string[] = [];
  const quorum = Math.floor((signing.shardSize * 2) / 3) + 1;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const bytes = Buffer.byteLength(block.contentBytes, "utf8");
    expect(bytes).toBeLessThanOrEqual(65_536);
    totalBytes += bytes;
    expect(sha256(block.contentBytes)).toBe(block.hash);

    const parsed = JSON.parse(block.contentBytes) as {
      number: number;
      previousHash: string;
      timestamp: number;
      native_tables_hashes: { native_storage_programs: string };
      peerlist: string[];
      validator_set_hash: string;
    };
    expect(parsed.number).toBe(block.number);
    expect(typeof parsed.timestamp).toBe("number");
    expect(HEX64.test(parsed.native_tables_hashes.native_storage_programs)).toBe(true);
    expect(listsByHash.has(parsed.validator_set_hash)).toBe(true);

    if (i > 0) {
      expect(block.number).toBe(prevNumber! + 1);
      expect(parsed.previousHash).toBe(prevHash);

      const signingRows = listsByHash.get(prevListHash!)!;
      const active = activeIdentitiesAt(signingRows, block.number);
      const listed = prevPeerlist
        .map(normalizeIdentity)
        .filter((id) => active.has(id));
      const uniqueListed = [...new Set(listed)];
      const pool = uniqueListed.length > 0 && (uniqueListed.length >= quorum || uniqueListed.length === active.size)
        ? uniqueListed
        : [...active];
      expect(pool.length).toBeLessThanOrEqual(signing.shardSize);
      const eligible = new Set(pool);

      const expectedMsg = signing.commitLock
        ? `demos-precommit:${block.number}:${block.round}:${block.hash}`
        : block.hash;
      expect(block.signedMessage).toBe(expectedMsg);
      if (signing.commitLock) {
        expect(Number.isSafeInteger(block.round) && (block.round as number) > 0).toBe(true);
      }

      const seen = new Set<string>();
      for (const [signer, sig] of Object.entries(block.signatures ?? {})) {
        expect(HEX128.test(sig)).toBe(true);
        const norm = normalizeIdentity(signer);
        if (!eligible.has(norm) || seen.has(norm)) continue;
        expect(verifyEd25519(signer, expectedMsg, sig)).toBe(true);
        seen.add(norm);
      }
      expect(seen.size).toBeGreaterThanOrEqual(quorum);
    }

    prevHash = block.hash;
    prevNumber = block.number;
    prevListHash = parsed.validator_set_hash;
    prevPeerlist = parsed.peerlist;
  }

  expect(totalBytes).toBeLessThanOrEqual(EVIDENCE_HARD_LIMITS.maxInputBytes);

  const stateIndex = blocks.length - 1 - STATE_COMMIT_OFFSET_BLOCKS;
  const anchorParsed = JSON.parse(blocks[blocks.length - 1]!.contentBytes) as {
    native_tables_hashes: { native_storage_programs: string };
  };
  const root = anchorParsed.native_tables_hashes.native_storage_programs;
  expect(chain.raw.asOfBlock).toBe(blocks[stateIndex]!.number);
  expect(chain.raw.entries.length).toBeGreaterThan(0);
  for (const entry of chain.raw.entries) {
    expect(verifySmtEntryWithCrypto(entry, root)).toBe(true);
  }
}

function arrayDepth(value: unknown): number {
  let depth = 0;
  let current = value;
  while (Array.isArray(current)) {
    depth += 1;
    current = current[0];
  }
  return depth;
}

function countValidEligibleSigs(
  block: FixtureBlock,
  rows: readonly FixtureValidatorRow[],
  commitLock: boolean,
): { valid: number; invalid: number; totalEntries: number } {
  const active = activeIdentitiesAt(rows, block.number);
  const expectedMsg = commitLock
    ? `demos-precommit:${block.number}:${block.round}:${block.hash}`
    : block.hash;
  const entries = Object.entries(block.signatures ?? {});
  const seen = new Set<string>();
  let valid = 0;
  let invalid = 0;
  for (const [signer, sig] of entries) {
    const norm = normalizeIdentity(signer);
    if (!active.has(norm) || seen.has(norm)) continue;
    seen.add(norm);
    if (HEX128.test(sig) && verifyEd25519(signer, expectedMsg, sig)) valid += 1;
    else invalid += 1;
  }
  return { valid, invalid, totalEntries: entries.length };
}

function assertSingleMutation(row: EvidenceStateCase, built: BuiltCase): void {
  switch (built.kind) {
    case "vector": {
      const { anchorParent, anchor, validators } = built.data;
      expect(HEX64.test(anchorParent.hash)).toBe(true);
      expect(HEX64.test(anchor.hash)).toBe(true);
      expect(validators.length).toBeGreaterThan(0);
      expect(sha256(anchorParent.contentBytes)).toBe(anchorParent.hash);
      expect(sha256(anchor.contentBytes)).toBe(anchor.hash);
      const parsed = JSON.parse(anchor.contentBytes) as { number: number; previousHash: string };
      expect(parsed.number).toBe(anchor.number);
      expect(parsed.previousHash).toBe(anchorParent.hash);
      expect(anchor.number).toBe(anchorParent.number + 1);
      return;
    }
    case "recorded": {
      expect(built.blocks.length).toBeGreaterThanOrEqual(STATE_COMMIT_OFFSET_BLOCKS + 1);
      expect(built.blocks[0]).toEqual(built.block);
      const nextParsed = JSON.parse(built.blocks[1]!.contentBytes) as { previousHash: string };
      expect(nextParsed.previousHash).toBe(built.block.hash);
      const parsed = JSON.parse(built.block.contentBytes) as Record<string, unknown>;
      expect("number" in parsed).toBe(false);
      expect("validator_set_hash" in parsed).toBe(false);
      const tables = parsed.native_tables_hashes as Record<string, unknown> | undefined;
      expect(tables !== undefined && "native_storage_programs" in tables).toBe(false);
      return;
    }
    case "walk": {
      assertValidChainWithNodeCrypto(built.baseline);
      const blocks = built.mutatedBlocks as FixtureBlock[];
      const lists = built.mutatedValidatorLists as FixtureValidatorRow[][];
      if (blocks[0] !== undefined && blocks[0].hash !== built.baseline.blocks[0]!.hash) {
        expect(built.mutatedTrust?.checkpoint).toEqual({
          height: blocks[0].number,
          hash: blocks[0].hash,
        });
      }
      if (row.change === null) {
        if (row.name === "walk-max-1mib-bytes") {
          const total = blocks.reduce((sum, b) => sum + Buffer.byteLength(b.contentBytes, "utf8"), 0);
          expect(total).toBe(EVIDENCE_HARD_LIMITS.maxInputBytes);
        }
        if (row.name === "walk-max-256-blocks") {
          expect(blocks.length).toBe(EVIDENCE_HARD_LIMITS.maxHistoryBlocks);
        }
        if (row.name === "sig-empty-trusted-first") {
          expect(Object.keys(blocks[0]!.signatures ?? {})).toHaveLength(0);
        }
        if (row.name === "list-change-both-lists") {
          expect(lists.length).toBe(2);
        }
        if (row.name === "content-bytes-two-tx-hashes") {
          const parsed = JSON.parse(blocks[3]!.contentBytes) as { ordered_transactions: string[] };
          expect(parsed.ordered_transactions).toEqual(built.extraChecks!.expectedTransactions);
        }
        return;
      }

      if (row.name === "sig-empty-middle") expect(Object.keys(blocks[3]!.signatures!)).toHaveLength(0);
      else if (row.name === "sig-empty-last") expect(Object.keys(blocks[5]!.signatures!)).toHaveLength(0);
      else if (row.name === "sig-member-missing") expect("signatures" in blocks[3]!).toBe(false);
      else if (row.name === "sig-signed-message-null") expect(blocks[3]!.signedMessage).toBeNull();
      else if (row.name === "sig-round-null-commit-lock") expect(blocks[3]!.round).toBeNull();
      else if (row.name === "sig-round-non-positive-commit-lock") {
        expect(blocks[3]!.round).toBe(0);
        expect(blocks[3]!.signedMessage).toBe(`demos-precommit:${blocks[3]!.number}:0:${blocks[3]!.hash}`);
        expect(countValidEligibleSigs(blocks[3]!, lists[0]!, true)).toEqual({ valid: 4, invalid: 0, totalEntries: 4 });
      }
      else if (row.name === "quorum-two-good-of-four") {
        expect(countValidEligibleSigs(blocks[3]!, lists[0]!, true)).toEqual({ valid: 2, invalid: 0, totalEntries: 2 });
      } else if (row.name === "quorum-two-good-one-forged") {
        expect(countValidEligibleSigs(blocks[3]!, lists[0]!, true)).toEqual({ valid: 2, invalid: 1, totalEntries: 3 });
      } else if (row.name === "quorum-duplicate-signer-plus-one") {
        expect(countValidEligibleSigs(blocks[3]!, lists[0]!, true)).toEqual({ valid: 2, invalid: 0, totalEntries: 3 });
      } else if (row.name === "quorum-three-good-of-four") {
        expect(countValidEligibleSigs(blocks[3]!, lists[0]!, true)).toEqual({ valid: 3, invalid: 0, totalEntries: 3 });
      } else if (row.name.startsWith("signer-")) {
        expect(countValidEligibleSigs(blocks[3]!, lists[0]!, true)).toEqual({ valid: 2, invalid: 0, totalEntries: 3 });
      } else if (row.name === "sig-from-next-block") {
        expect(blocks[3]!.signatures).toEqual(blocks[4]!.signatures);
        expect(countValidEligibleSigs(blocks[3]!, lists[0]!, true).valid).toBe(0);
      } else if (row.name === "ancestry-missing-block") {
        expect(blocks.length).toBe(built.baseline.blocks.length - 1);
      } else if (row.name === "ancestry-other-chain") {
        const parsed = JSON.parse(blocks[1]!.contentBytes) as { previousHash: string };
        expect(parsed.previousHash).not.toBe(blocks[0]!.hash);
      } else if (row.name === "ancestry-height-gap-linked-hash") {
        const parsed = JSON.parse(blocks[3]!.contentBytes) as { previousHash: string; number: number };
        expect(parsed.previousHash).toBe(blocks[2]!.hash);
        expect(parsed.number).toBe(blocks[2]!.number + 2);
        expect(blocks[3]!.number).toBe(blocks[2]!.number + 2);
        expect(countValidEligibleSigs(blocks[3]!, lists[0]!, true)).toEqual({ valid: 4, invalid: 0, totalEntries: 4 });
      } else if (row.name === "content-number-all-shifted") {
        for (let i = 0; i < blocks.length; i += 1) {
          const parsed = JSON.parse(blocks[i]!.contentBytes) as { number: number };
          expect(blocks[i]!.number).toBe(parsed.number + 1);
          expect(sha256(blocks[i]!.contentBytes)).toBe(blocks[i]!.hash);
        }
      } else if (row.name === "block-tampered-timestamp" || row.name === "block-lone-surrogate") {
        expect(sha256(blocks[3]!.contentBytes)).not.toBe(blocks[3]!.hash);
        if (row.name === "block-lone-surrogate") {
          expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(blocks[3]!.contentBytes)).toBe(true);
        }
      } else if (row.name === "list-change-missing-new-list") {
        expect(lists.length).toBe(1);
        expect(built.baseline.validatorLists.length).toBe(2);
      } else if (row.name === "list-change-signers-one-block-early") {
        expect(countValidEligibleSigs(blocks[2]!, lists[0]!, true).valid).toBe(0);
        expect(countValidEligibleSigs(blocks[2]!, lists[1]!, true).valid).toBe(4);
      } else if (row.name === "pool-six-validators-shard-four") {
        expect(lists[0]!.length).toBe(6);
        expect(built.mutatedSigning!.shardSize).toBe(4);
      } else if (row.name === "walk-over-257-blocks") {
        expect(blocks.length).toBe(EVIDENCE_HARD_LIMITS.maxHistoryBlocks + 1);
      } else if (row.name === "walk-over-1mib-bytes") {
        const total = blocks.reduce((sum, b) => sum + Buffer.byteLength(b.contentBytes, "utf8"), 0);
        expect(total).toBe(EVIDENCE_HARD_LIMITS.maxInputBytes + 1);
        expect(sha256(blocks[17]!.contentBytes)).toBe(blocks[17]!.hash);
      } else if (row.name === "malformed-row5-too-few-blocks") {
        expect(blocks.length).toBe(1);
      } else if (row.name === "malformed-row6-block-form") {
        expect(typeof blocks[2]!.contentBytes).not.toBe("string");
      } else if (row.name === "malformed-row7-block-over-65536") {
        expect(Buffer.byteLength(blocks[2]!.contentBytes, "utf8")).toBe(65_537);
        expect(sha256(blocks[2]!.contentBytes)).toBe(blocks[2]!.hash);
      } else if (row.name === "malformed-row9-content-not-object") {
        expect(sha256(blocks[2]!.contentBytes)).toBe(blocks[2]!.hash);
        expect(Array.isArray(JSON.parse(blocks[2]!.contentBytes))).toBe(true);
      } else if (row.name === "malformed-row11-content-number-mismatch") {
        expect(sha256(blocks[2]!.contentBytes)).toBe(blocks[2]!.hash);
        const parsed = JSON.parse(blocks[2]!.contentBytes) as { number: number };
        expect(parsed.number).toBe(built.baseline.blocks[2]!.number);
        expect(parsed.number).not.toBe(blocks[2]!.number);
        const next = JSON.parse(blocks[3]!.contentBytes) as { previousHash: string };
        expect(next.previousHash).toBe(blocks[2]!.hash);
      } else if (row.name === "malformed-row13-bad-signature-form") {
        const values = Object.values(blocks[2]!.signatures!);
        expect(values.some((s) => !HEX128.test(s))).toBe(true);
      } else if (row.name === "malformed-row13-too-many-signatures") {
        expect(Object.keys(blocks[2]!.signatures!).length).toBe(257);
      } else if (row.name === "malformed-row15-too-many-lists") {
        expect(lists.length).toBe(18);
      } else if (row.name === "malformed-row15-bad-validator-row") {
        expect("validAt" in lists[0]![0]!).toBe(false);
      } else if (row.name === "malformed-row15-too-many-rows") {
        expect(lists[0]!.length).toBe(257);
      } else if (row.name === "content-bytes-no-tx-list") {
        const parsed = JSON.parse(blocks[3]!.contentBytes) as Record<string, unknown>;
        expect("ordered_transactions" in parsed).toBe(false);
        expect(sha256(blocks[3]!.contentBytes)).toBe(blocks[3]!.hash);
        for (let i = 4; i < blocks.length; i += 1) {
          const next = JSON.parse(blocks[i]!.contentBytes) as { previousHash: string };
          expect(next.previousHash).toBe(blocks[i - 1]!.hash);
          expect(sha256(blocks[i]!.contentBytes)).toBe(blocks[i]!.hash);
        }
      } else if (row.name === "content-bytes-non-hash-tx") {
        const parsed = JSON.parse(blocks[3]!.contentBytes) as { ordered_transactions: string[] };
        expect(parsed.ordered_transactions).toEqual(["not-a-hash"]);
        expect(sha256(blocks[3]!.contentBytes)).toBe(blocks[3]!.hash);
        for (let i = 4; i < blocks.length; i += 1) {
          const next = JSON.parse(blocks[i]!.contentBytes) as { previousHash: string };
          expect(next.previousHash).toBe(blocks[i - 1]!.hash);
          expect(sha256(blocks[i]!.contentBytes)).toBe(blocks[i]!.hash);
        }
      } else if (row.name === "content-bytes-ignores-outer-fields") {
        const outer = blocks[3] as unknown as Record<string, unknown>;
        expect(outer.timestamp).toBe(999);
        expect(sha256(blocks[3]!.contentBytes)).toBe(blocks[3]!.hash);
      } else if (row.name === "review-raw-duplicate-validator-key") {
        const dupId = built.extraChecks!.duplicateIdentity as string;
        const occurrences = lists[0]!.filter((r) => r.identity === dupId).length;
        expect(occurrences).toBe(2);
        expect(row.expected).toEqual({ verdict: "invalid", reason: "input-malformed" });
        assertValidChainWithNodeCrypto({ ...built.baseline, blocks, validatorLists: lists });
      } else {
        throw new Error(`Unhandled walk mutation: ${row.name}`);
      }
      return;
    }
    case "state": {
      assertValidChainWithNodeCrypto(built.baseline);
      const { input, raw, trust } = built.mutated;
      if (built.skipDeepCompare === true) {
        if (built.extraChecks?.target === "validator-row-stake") {
          expect(arrayDepth(raw.validatorLists[0]![0]!.stake)).toBe(100_000);
        } else {
          const rec = raw.entries[0]!.record as unknown as Record<string, unknown>;
          expect(arrayDepth(rec.extra)).toBe(100_000);
        }
        return;
      }
      if (row.change === null) {
        if (row.name === "metadata-hash-null") {
          expect(raw.entries[0]!.record!.metadataHash).toBe(sha256("null"));
        } else if (row.name === "metadata-hash-object") {
          expect(raw.entries[0]!.record!.metadataHash).not.toBe(sha256("null"));
        } else if (row.name === "state-absent-record") {
          expect(raw.entries[0]!.record).toBeNull();
        }
        return;
      }

      if (row.name === "account-identity-unsupported") {
        expect(input.expect.kind).toBe("account-identity");
        expect(input.expect.logicalAddress).toBe(input.expect.expectedOwner);
        expect(input.expect.selectedKeys).toEqual([input.expect.expectedOwner]);
        expect(input.packet.value.status).toBe("present");
        if (input.packet.value.status === "present") {
          expect(input.packet.value.cells[0]!.programName).toBe("");
        }
      } else if (row.name === "start-no-checkpoint") expect(trust.checkpoint).toBeNull();
      else if (row.name === "start-other-chain") expect(trust.chain.genesisHash).not.toBe(input.expect.chain.genesisHash);
      else if (row.name === "start-walk-late-floor-first") {
        expect(raw.blocks[0]!.number).toBe(trust.checkpoint!.height + 1);
        expect(input.clock!.floorHeight).toBe(raw.blocks[0]!.number);
      } else if (row.name === "start-walk-late-floor-trusted") {
        expect(raw.blocks[0]!.number).toBe(trust.checkpoint!.height + 1);
        expect(input.clock!.floorHeight).toBe(trust.checkpoint!.height);
      } else if (row.name === "start-floor-differs-from-checkpoint") {
        expect(raw.blocks[0]!.number).toBe(trust.checkpoint!.height);
        expect(raw.blocks[0]!.hash).toBe(trust.checkpoint!.hash);
        expect(input.clock!.floorHeight).not.toBe(trust.checkpoint!.height);
        expect(input.clock!.floorHeight).toBe(raw.blocks[1]!.number);
        expect(input.clock!.floorHash).toBe(raw.blocks[1]!.hash);
      } else if (row.name === "start-state-block-below-as-of") {
        expect(raw.asOfBlock).toBe(built.baseline.stateBlockNumber + 1);
      } else if (row.name === "state-entry-other-tree") {
        expect(raw.entries[0]!.siblings).not.toEqual(built.baseline.raw.entries[0]!.siblings);
        const anchorParsed = JSON.parse(raw.blocks[raw.blocks.length - 1]!.contentBytes) as {
          native_tables_hashes: { native_storage_programs: string };
        };
        expect(verifySmtEntryWithCrypto(raw.entries[0]!, anchorParsed.native_tables_hashes.native_storage_programs)).toBe(false);
      } else if (row.name === "state-entry-other-address") {
        expect(raw.entries[0]!.storageAddress).not.toBe(input.expect.selectedKeys[0]);
      } else if (row.name === "packet-owner-other-spelling") {
        expect(input.packet.value.status).toBe("present");
        if (input.packet.value.status === "present") {
          expect(input.packet.value.cells[0]!.owner).toBe(built.baseline.owner.slice(2));
        }
      } else if (row.name === "packet-owner-changed-with-expect") {
        expect(input.expect.expectedOwner).not.toBe(built.baseline.owner);
      } else if (row.name === "packet-value-hash-changed") {
        expect(input.expect.requireInlineValue).toBe(false);
        if (input.packet.value.status === "present") {
          expect(input.packet.value.cells[0]!.valueHash).not.toBe(raw.entries[0]!.record!.dataHash);
        }
      } else if (row.name === "packet-latest-tx-changed") {
        if (input.packet.value.status === "present") {
          expect(input.packet.value.cells[0]!.latestMutationTx).not.toBe(raw.entries[0]!.record!.lastModifiedByTx);
        }
      } else if (row.name === "packet-quorum-changed") {
        expect(input.packet.validators!.pinnedRoster.quorumWeight).toBe(1);
        expect(input.packet.validators!.activeRoster.quorumWeight).toBe(1);
      } else if (row.name === "packet-from-other-reply") {
        expect(input.packet.point!.checkpoint).toEqual(built.baseline.input.packet.point!.checkpoint);
        expect(input.packet.point!.anchorBlock.hash).not.toBe(raw.blocks[raw.blocks.length - 1]!.hash);
      } else if (row.name === "value-different-bytes" || row.name === "value-composed-normalization") {
        if (input.packet.value.status === "present") {
          const hash = createHash("sha256").update(input.packet.value.cells[0]!.valueBytes!).digest("hex");
          expect(hash).not.toBe(input.packet.value.cells[0]!.valueHash);
        }
      } else if (row.name === "age-exactly-at-limit") {
        expect(input.clock!.evaluatedAtMs - input.packet.point!.stateBlock.timestampMs).toBe(input.limits.freshness.maxAgeMs);
      } else if (row.name === "age-past-limit-newer-packet-time") {
        const rawState = JSON.parse(raw.blocks[raw.blocks.length - 2]!.contentBytes) as { timestamp: number };
        expect(input.packet.point!.stateBlock.timestampMs).toBeGreaterThan(rawState.timestamp * 1000);
      } else if (row.name === "age-block-time-in-ms") {
        const rawState = JSON.parse(raw.blocks[raw.blocks.length - 2]!.contentBytes) as { timestamp: number };
        expect(rawState.timestamp).toBeGreaterThan(1_000_000_000_000);
      } else if (row.name === "absence-record-removed-from-leaf") {
        expect(raw.entries[0]!.record).toBeNull();
        expect(raw.entries[0]!.terminal.kind).toBe("leaf");
        expect(input.packet.value.status).toBe("absent");
        if (input.packet.value.status === "absent") {
          expect(input.packet.value.proofs[0]!.proofHash).toBe(
            absenceProofHash(
              input.packet.point!.stateBlock.stateRoot,
              raw.entries[0]!.storageAddress,
              raw.entries[0]!.siblings,
              raw.entries[0]!.terminal,
            ),
          );
        }
      } else if (row.name === "absence-entry-other-tree") {
        const anchorParsed = JSON.parse(raw.blocks[raw.blocks.length - 1]!.contentBytes) as {
          native_tables_hashes: { native_storage_programs: string };
        };
        const root = anchorParsed.native_tables_hashes.native_storage_programs;
        expect(raw.entries[0]!.record).toBeNull();
        expect(raw.entries[0]!.terminal).toEqual({ kind: "empty" });
        expect(verifySmtEntryWithCrypto(raw.entries[0]!, root)).toBe(false);
        expect(input.packet.value.status).toBe("absent");
      } else if (row.name === "record-is-deleted-true") {
        expect(raw.entries[0]!.record!.isDeleted).toBe(true);
        const anchorParsed = JSON.parse(raw.blocks[raw.blocks.length - 1]!.contentBytes) as {
          native_tables_hashes: { native_storage_programs: string };
        };
        expect(verifySmtEntryWithCrypto(raw.entries[0]!, anchorParsed.native_tables_hashes.native_storage_programs)).toBe(true);
      } else if (row.name === "record-is-deleted-missing") {
        expect("isDeleted" in raw.entries[0]!.record!).toBe(false);
        const anchorParsed = JSON.parse(raw.blocks[raw.blocks.length - 1]!.contentBytes) as {
          native_tables_hashes: { native_storage_programs: string };
        };
        expect(verifySmtEntryWithCrypto(raw.entries[0]!, anchorParsed.native_tables_hashes.native_storage_programs)).toBe(true);
      } else if (row.name === "record-encoding-binary") {
        expect(raw.entries[0]!.record!.encoding).toBe("binary");
        const anchorParsed = JSON.parse(raw.blocks[raw.blocks.length - 1]!.contentBytes) as {
          native_tables_hashes: { native_storage_programs: string };
        };
        expect(verifySmtEntryWithCrypto(raw.entries[0]!, anchorParsed.native_tables_hashes.native_storage_programs)).toBe(true);
      } else if (row.name === "entries-mixed-present-and-absent") {
        expect(raw.entries.some((e) => e.record !== null)).toBe(true);
        expect(raw.entries.some((e) => e.record === null)).toBe(true);
        expect(input.expect.selectedKeys).toHaveLength(2);
        expect(input.expect.nativeAddress).toBeUndefined();
        expect(input.packet.value.status).toBe("present");
        if (input.packet.value.status === "present") {
          expect(input.packet.value.cells.map((c) => c.key)).toEqual(input.expect.selectedKeys);
        }
      } else if (row.name === "malformed-row17-no-entry") {
        expect(raw.entries).toHaveLength(0);
      } else if (row.name === "malformed-row17-too-many-entries") {
        expect(raw.entries).toHaveLength(65);
      } else if (row.name === "second-walk-one-block-late") {
        expect(raw.blocks[0]!.number).toBe(trust.checkpoint!.height + 1);
      } else if (row.name === "review-history-transition-wrong-height") {
        const transitions = input.packet.validators!.transitions;
        expect(transitions.length).toBe(2);
        const headers = input.packet.point!.history;
        expect(headers[2]!.validatorSetHash).toBe(transitions[0]!.toSetHash);
        expect(transitions[0]!.atHeight).not.toBe(headers[2]!.height);
      } else if (row.name === "review-history-intermediate-transition-omitted") {
        const headers = input.packet.point!.history;
        expect(input.packet.validators!.pinnedRoster.setHash).toBe(input.packet.validators!.activeRoster.setHash);
        expect(input.packet.validators!.transitions).toHaveLength(0);
        expect(headers[2]!.validatorSetHash).not.toBe(headers[0]!.validatorSetHash);
      } else if (row.name === "review-packet-duplicate-member-key") {
        const members = input.packet.validators!.activeRoster.members;
        expect(new Set(members.map((m) => m.id)).size).toBe(members.length);
        expect(new Set(members.map((m) => m.publicKey)).size).toBeLessThan(members.length);
      } else {
        throw new Error(`Unhandled state mutation: ${row.name}`);
      }
      return;
    }
    case "machine":
      assertValidChainWithNodeCrypto(built.baseline);
      expect(["subtle-missing", "import-key-not-supported"]).toContain(built.fault);
      return;
    case "write-capacity":
      if (row.name === "write-capacity-cycle") {
        expect(() => JSON.stringify(built.tx)).toThrow(TypeError);
      } else if (row.name === "write-capacity-no-limit") {
        expect(built.maxEncodedWriteBytes).toBeUndefined();
      } else {
        const len = Buffer.byteLength(JSON.stringify(built.tx), "utf8");
        expect(built.maxEncodedWriteBytes).toBe(row.name === "write-capacity-at-limit" ? len : len - 1);
      }
      return;
    case "start":
      expect(HEX64.test(built.chainGenesis)).toBe(true);
      return;
    case "catch-up":
      expect(built.walkLength).toBeGreaterThanOrEqual(2);
      expect(built.totalWalks).toBeGreaterThanOrEqual(1);
      if (built.maxWalks !== undefined) expect(built.maxWalks).toBe(40);
      return;
    case "store":
      if (built.candidateSource === "lower-save") {
        expect(built.candidate.height).toBeLessThan(built.current.height);
      } else {
        expect(built.candidate.height).toBeGreaterThan(built.current.height);
      }
      return;
  }
}

describe("evidence state case table and fixture builder", () => {
  it("contains unique, complete rows covering every stored vector and expected group", () => {
    const names = new Set<string>();
    for (const row of EVIDENCE_STATE_CASES) {
      expect(row.name.length).toBeGreaterThan(0);
      expect(names.has(row.name)).toBe(false);
      names.add(row.name);
      expect(row.what.length).toBeGreaterThan(0);
      expect(row.source.length).toBeGreaterThan(0);
      expect(/tests row|refusal row|refusal table|review note|unsupported-cases|exact types|rules:/i.test(row.source)).toBe(false);
      if (row.expected === null) {
        expect(row.openNote && row.openNote.length > 0).toBe(true);
      }
    }

    const vectorFile = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../packages/dacs-seller/test/vectors/revocation-proof-node.json"), "utf8"),
    ) as { vectors: Record<string, unknown> };
    const storedNames = Object.keys(vectorFile.vectors).sort();
    const tableVectorNames = STORED_VECTOR_SPECS.map((s) => s.vectorName).sort();
    expect(tableVectorNames).toEqual(storedNames);
    expect(OPEN_EVIDENCE_STATE_CASES.map((c) => c.name)).toEqual([]);

    const groups = new Set(EVIDENCE_STATE_CASES.map((c) => c.group));
    for (let n = 2; n <= 34; n += 1) {
      expect(groups.has(n)).toBe(true);
    }
    expect(groups.has("review")).toBe(true);
    expect(EVIDENCE_STATE_CASES.filter((c) => c.group === "review")).toHaveLength(4);
  });

  it("builds valid baselines and isolates each row's single change", () => {
    for (const row of EVIDENCE_STATE_CASES) {
      assertSingleMutation(row, row.build());
    }
  });
});
