import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { admitRawJson } from "../../../src/canonical/rawJson.js";
import { createDemosSource } from "../../../src/substrate/evidence/demosSource.js";
import { verifyFinalResult } from "../../../src/substrate/evidence/finalResult.js";
import { nodeJcs } from "../../../src/substrate/evidence/nodeJson.js";
import { confirmedResult } from "../../../src/substrate/evidence/receipt.js";
import { checkedBlocks } from "../../../src/substrate/evidence/state.js";
import type { CheckedBlock, RawBlock } from "../../../src/substrate/evidence/history.js";
import { storageLimits } from "../../../src/substrate/evidence/stored.js";

const FIXTURE_DIR = path.resolve(__dirname, "../fixtures/real-transaction-proof");
const NODES = ["node-1.json", "node-2.json", "node-3.json", "node-4.json"] as const;
const TX_HASH = "3ef8b3fb3cbb0e97aa6b22af8a080b992bdc398fc0c3dada746dfac07bbf373d";
const EXPECTED_VALIDATOR_SET_HASH = "b3826f14f083671ad822f127382f4d519c8a7925d73408d2d2e9e1b3241cc873";
const RULES = { shardSize: 4, commitLock: true } as const;
const PLACEHOLDER_GENESIS = "0".repeat(64);

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const flipLastHex = (hex: string): string => hex.slice(0, -1) + (hex.slice(-1) === "0" ? "1" : "0");

interface RawValidator {
  address: string;
  staked_amount: string;
  status: string;
  valid_at: number;
}

type Editable<T> = { -readonly [K in keyof T]: T[K] };

interface RealProofResponse {
  hash: string;
  blockNumber: number;
  leafIndex: number;
  treeSize: number;
  leaf: string;
  auditPath: string[];
  committedIn: number;
  inclusionBlock: Editable<RawBlock>;
  commitBlock: Editable<RawBlock> & { signatures: Record<string, string>; signedMessage: string };
  tx: { hash: string; contentBytes: string };
}

const rawFixture = JSON.parse(readFileSync(path.join(FIXTURE_DIR, "validators.json"), "utf8")) as {
  shardSize: number;
  validators: RawValidator[];
};

const unsortedValidators = rawFixture.validators.map((v) => ({
  identity: v.address,
  stake: v.staked_amount,
  status: v.status,
  validAt: v.valid_at,
}));
const sortedValidators = [...unsortedValidators].sort((a, b) => byCodeUnits(a.identity, b.identity));

function loadNodeBytes(name: (typeof NODES)[number]): Uint8Array {
  return new Uint8Array(readFileSync(path.join(FIXTURE_DIR, name)));
}

function trustFor(block: RawBlock) {
  return {
    chain: { genesisHash: PLACEHOLDER_GENESIS },
    signing: RULES,
    checkpoint: { height: block.number, hash: block.hash },
  };
}

function cloneResponse(resp: RealProofResponse): RealProofResponse {
  return JSON.parse(JSON.stringify(resp)) as RealProofResponse;
}

describe("real getTransactionProof answers from four private network nodes", () => {
  it("computes the exact validator_set_hash of blocks 519 and 520 when sorted by identity", () => {
    expect(rawFixture.shardSize).toBe(4);
    expect(sha256Hex(nodeJcs(unsortedValidators))).not.toBe(EXPECTED_VALIDATOR_SET_HASH);
    expect(sha256Hex(nodeJcs(sortedValidators))).toBe(EXPECTED_VALIDATOR_SET_HASH);
  });

  for (const name of NODES) {
    it(`accepts exact bytes from ${name}`, async () => {
      const bytes = loadNodeBytes(name);
      const admitted = admitRawJson(bytes) as { result: number; response: RealProofResponse };
      expect(admitted.result).toBe(200);

      const source = createDemosSource({
        node: "http://node.invalid",
        limits: storageLimits(60_000),
        fetchImpl: async () => new Response(bytes as BodyInit, { status: 200, headers: { "content-type": "application/json" } }),
      });
      const reading = await source.fetch({ ask: "result", hash: TX_HASH });
      expect(reading.complete).toBe(true);

      const answer = admitted.response;
      const blocks = await checkedBlocks(
        { blocks: [answer.inclusionBlock, answer.commitBlock], validatorLists: [sortedValidators] },
        trustFor(answer.inclusionBlock),
      );
      expect(Array.isArray(blocks)).toBe(true);
      const checked = blocks as readonly CheckedBlock[];
      expect(checked.map((b) => b.number)).toEqual([519, 520]);

      expect(verifyFinalResult({
        txHash: TX_HASH,
        inclusionBlock: checked[0]!,
        commitBlock: checked[1]!,
        answer,
      })).toEqual({ status: "confirmed" });

      expect(confirmedResult(checked, TX_HASH, 519, answer)).toBe(true);
    });
  }

  it("refuses unmapped or unsorted validator lists and single-block history", async () => {
    const answer = (admitRawJson(loadNodeBytes("node-1.json")) as { response: RealProofResponse }).response;
    const trust = trustFor(answer.inclusionBlock);

    expect(await checkedBlocks(
      { blocks: [answer.inclusionBlock, answer.commitBlock], validatorLists: [rawFixture.validators] },
      trust,
    )).toEqual({ verdict: "invalid", reason: "input-malformed" });

    expect(await checkedBlocks(
      { blocks: [answer.inclusionBlock, answer.commitBlock], validatorLists: [unsortedValidators] },
      trust,
    )).toEqual({ verdict: "unknown", reason: "validator-list-changed" });

    expect(await checkedBlocks(
      { blocks: [answer.commitBlock], validatorLists: [sortedValidators] },
      trustFor(answer.commitBlock),
    )).toEqual({ verdict: "unknown", reason: "evidence-unavailable" });
  });

  it("refuses mutated leaf, block text, signatures below quorum, wrong tx, non-validator quorum, and wrong height", async () => {
    const baseBytes = loadNodeBytes("node-1.json");
    const base = (admitRawJson(baseBytes) as { response: RealProofResponse }).response;
    const baseBlocks = await checkedBlocks(
      { blocks: [base.inclusionBlock, base.commitBlock], validatorLists: [sortedValidators] },
      trustFor(base.inclusionBlock),
    ) as readonly CheckedBlock[];

    // Leaf mutations
    const badLeafStatus = cloneResponse(base);
    badLeafStatus.leaf = badLeafStatus.leaf.replace("confirmed", "confirmee");
    expect(verifyFinalResult({ txHash: TX_HASH, inclusionBlock: baseBlocks[0]!, commitBlock: baseBlocks[1]!, answer: badLeafStatus }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });

    const badLeafHash = cloneResponse(base);
    badLeafHash.leaf = badLeafHash.leaf.replace(TX_HASH, flipLastHex(TX_HASH));
    expect(verifyFinalResult({ txHash: TX_HASH, inclusionBlock: baseBlocks[0]!, commitBlock: baseBlocks[1]!, answer: badLeafHash }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });

    // Inclusion and commit block text mutations
    const badInc = cloneResponse(base);
    badInc.inclusionBlock.contentBytes = badInc.inclusionBlock.contentBytes.replace("1798654187", "1798654188");
    expect(await checkedBlocks(
      { blocks: [badInc.inclusionBlock, badInc.commitBlock], validatorLists: [sortedValidators] },
      trustFor(badInc.inclusionBlock),
    )).toEqual({ verdict: "invalid", reason: "evidence-contradictory" });
    expect(verifyFinalResult({ txHash: TX_HASH, inclusionBlock: baseBlocks[0]!, commitBlock: baseBlocks[1]!, answer: badInc }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });

    const badCom = cloneResponse(base);
    badCom.commitBlock.contentBytes = badCom.commitBlock.contentBytes.replace("1798654197", "1798654198");
    expect(await checkedBlocks(
      { blocks: [badCom.inclusionBlock, badCom.commitBlock], validatorLists: [sortedValidators] },
      trustFor(badCom.inclusionBlock),
    )).toEqual({ verdict: "invalid", reason: "evidence-contradictory" });
    expect(verifyFinalResult({ txHash: TX_HASH, inclusionBlock: baseBlocks[0]!, commitBlock: baseBlocks[1]!, answer: badCom }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });

    // Signature mutations: 1 of 4 flipped still has 3 valid signatures (= quorum 3); 2 of 4 or 1 of 3 refuse
    const sigKeys = Object.keys(base.commitBlock.signatures);
    const badOneOfFour = cloneResponse(base);
    badOneOfFour.commitBlock.signatures[sigKeys[0]!] = flipLastHex(badOneOfFour.commitBlock.signatures[sigKeys[0]!]!);
    expect(Array.isArray(await checkedBlocks(
      { blocks: [badOneOfFour.inclusionBlock, badOneOfFour.commitBlock], validatorLists: [sortedValidators] },
      trustFor(badOneOfFour.inclusionBlock),
    ))).toBe(true);

    const badTwoOfFour = cloneResponse(base);
    badTwoOfFour.commitBlock.signatures[sigKeys[0]!] = flipLastHex(badTwoOfFour.commitBlock.signatures[sigKeys[0]!]!);
    badTwoOfFour.commitBlock.signatures[sigKeys[1]!] = flipLastHex(badTwoOfFour.commitBlock.signatures[sigKeys[1]!]!);
    expect(await checkedBlocks(
      { blocks: [badTwoOfFour.inclusionBlock, badTwoOfFour.commitBlock], validatorLists: [sortedValidators] },
      trustFor(badTwoOfFour.inclusionBlock),
    )).toEqual({ verdict: "invalid", reason: "evidence-contradictory" });

    const badOneOfThree = cloneResponse(base);
    delete badOneOfThree.commitBlock.signatures[sigKeys[3]!];
    badOneOfThree.commitBlock.signatures[sigKeys[0]!] = flipLastHex(badOneOfThree.commitBlock.signatures[sigKeys[0]!]!);
    expect(await checkedBlocks(
      { blocks: [badOneOfThree.inclusionBlock, badOneOfThree.commitBlock], validatorLists: [sortedValidators] },
      trustFor(badOneOfThree.inclusionBlock),
    )).toEqual({ verdict: "invalid", reason: "evidence-contradictory" });

    // Another transaction hash
    const otherTx = flipLastHex(TX_HASH);
    expect(verifyFinalResult({ txHash: otherTx, inclusionBlock: baseBlocks[0]!, commitBlock: baseBlocks[1]!, answer: base }))
      .toEqual({ status: "not-proven", reason: "proof-unverified" });

    const badAnswerHash = cloneResponse(base);
    badAnswerHash.hash = otherTx;
    expect(verifyFinalResult({ txHash: TX_HASH, inclusionBlock: baseBlocks[0]!, commitBlock: baseBlocks[1]!, answer: badAnswerHash }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });

    const badTxField = cloneResponse(base);
    badTxField.tx.hash = otherTx;
    expect(verifyFinalResult({ txHash: TX_HASH, inclusionBlock: baseBlocks[0]!, commitBlock: baseBlocks[1]!, answer: badTxField }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });

    const source = createDemosSource({
      node: "http://node.invalid",
      limits: storageLimits(60_000),
      fetchImpl: async () => new Response(baseBytes as BodyInit, { status: 200, headers: { "content-type": "application/json" } }),
    });
    const wrongRead = await source.fetch({ ask: "result", hash: otherTx });
    expect(wrongRead.complete).toBe(false);
    if (!wrongRead.complete) {
      expect(wrongRead.decision.verdict).toBe("invalid");
      expect(wrongRead.decision.reason).toBe("evidence-contradictory");
    }

    // Two signatures only
    const twoSigs = cloneResponse(base);
    twoSigs.commitBlock.signatures = {
      [sigKeys[0]!]: base.commitBlock.signatures[sigKeys[0]!]!,
      [sigKeys[1]!]: base.commitBlock.signatures[sigKeys[1]!]!,
    };
    expect(await checkedBlocks(
      { blocks: [twoSigs.inclusionBlock, twoSigs.commitBlock], validatorLists: [sortedValidators] },
      trustFor(twoSigs.inclusionBlock),
    )).toEqual({ verdict: "unknown", reason: "proof-unverified" });

    // Non-validator signer
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const der = publicKey.export({ format: "der", type: "spki" });
    const roguePub = `0x${der.subarray(der.length - 32).toString("hex")}`;
    const rogueSig = `0x${sign(null, Buffer.from(base.commitBlock.signedMessage, "utf8"), privateKey).toString("hex")}`;

    const rogueOnly = cloneResponse(base);
    rogueOnly.commitBlock.signatures = { [roguePub]: rogueSig };
    expect(await checkedBlocks(
      { blocks: [rogueOnly.inclusionBlock, rogueOnly.commitBlock], validatorLists: [sortedValidators] },
      trustFor(rogueOnly.inclusionBlock),
    )).toEqual({ verdict: "unknown", reason: "proof-unverified" });

    const twoPlusRogue = cloneResponse(base);
    twoPlusRogue.commitBlock.signatures = {
      [sigKeys[0]!]: base.commitBlock.signatures[sigKeys[0]!]!,
      [sigKeys[1]!]: base.commitBlock.signatures[sigKeys[1]!]!,
      [roguePub]: rogueSig,
    };
    expect(await checkedBlocks(
      { blocks: [twoPlusRogue.inclusionBlock, twoPlusRogue.commitBlock], validatorLists: [sortedValidators] },
      trustFor(twoPlusRogue.inclusionBlock),
    )).toEqual({ verdict: "unknown", reason: "proof-unverified" });

    // Answer of another height
    const badBlockNum = cloneResponse(base);
    badBlockNum.blockNumber = 518;
    expect(verifyFinalResult({ txHash: TX_HASH, inclusionBlock: baseBlocks[0]!, commitBlock: baseBlocks[1]!, answer: badBlockNum }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });

    const badCommittedIn = cloneResponse(base);
    badCommittedIn.committedIn = 521;
    expect(verifyFinalResult({ txHash: TX_HASH, inclusionBlock: baseBlocks[0]!, commitBlock: baseBlocks[1]!, answer: badCommittedIn }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });

    expect(confirmedResult(baseBlocks, TX_HASH, 518, base)).toBe(false);
    expect(confirmedResult(baseBlocks, TX_HASH, 520, base)).toBe(false);
  });
});
