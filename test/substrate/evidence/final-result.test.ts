import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createDemosSource, EVIDENCE_REQUEST_TIMEOUT_MS } from "../../../src/substrate/evidence/demosSource.js";
import { verifyFinalResult } from "../../../src/substrate/evidence/finalResult.js";
import { checkHistorySignatures, EvidenceStop, readHistory } from "../../../src/substrate/evidence/history.js";
import type { CheckedBlock, RawBlock } from "../../../src/substrate/evidence/history.js";
import { nodeJcs } from "../../../src/substrate/evidence/nodeJson.js";
import { storageLimits } from "../../../src/substrate/evidence/stored.js";

const sha256 = (...parts: Buffer[]): Buffer => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
};
const sha256Hex = (text: string): string => sha256(Buffer.from(text, "utf8")).toString("hex");

function leafText(txHash: string, status: "confirmed" | "failed", code: string | null = null): string {
  return JSON.stringify({ code, hash: txHash, status });
}

function rfc6962Root(leaves: readonly Buffer[]): Buffer {
  if (leaves.length === 0) return sha256();
  if (leaves.length === 1) return sha256(Buffer.from([0x00]), leaves[0]!);
  let k = 1;
  while (k * 2 < leaves.length) k *= 2;
  return sha256(Buffer.from([0x01]), rfc6962Root(leaves.slice(0, k)), rfc6962Root(leaves.slice(k)));
}

function rfc6962Path(index: number, leaves: readonly Buffer[]): string[] {
  if (leaves.length <= 1) return [];
  let k = 1;
  while (k * 2 < leaves.length) k *= 2;
  if (index < k) {
    return [...rfc6962Path(index, leaves.slice(0, k)), rfc6962Root(leaves.slice(k)).toString("hex")];
  }
  return [...rfc6962Path(index - k, leaves.slice(k)), rfc6962Root(leaves.slice(0, k)).toString("hex")];
}

function makeValidators(count: number) {
  return Array.from({ length: count }, (_, i) => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const der = publicKey.export({ format: "der", type: "spki" });
    const rawPub = der.subarray(der.length - 32).toString("hex");
    return { row: { identity: rawPub, stake: "100", status: "2", validAt: 0 }, rawPub, privateKey };
  });
}

const VALIDATORS = makeValidators(4);
const OTHER_VALIDATORS = makeValidators(4);
const LIST = VALIDATORS.map((v) => v.row);
const SET_HASH = sha256Hex(nodeJcs(LIST));
const RULES = { shardSize: 4, commitLock: true, widePoolFrom: null } as const;
const ZERO64 = "0".repeat(64);
const STORAGE_ROOT = "a".repeat(64);

function makeRawBlock(opts: {
  number: number;
  previousHash: string | null;
  transactions: readonly string[];
  resultsRoot?: string | null;
  omitResultsRoot?: boolean;
  badResultsRoot?: unknown;
  validatorSetHash?: string;
  omitValidatorSetHash?: boolean;
  signers?: typeof VALIDATORS;
  signerCount?: number;
  round?: number;
}): RawBlock {
  const content: Record<string, unknown> = {
    ordered_transactions: [...opts.transactions],
    previousHash: opts.previousHash,
    timestamp: 1_700_000_000 + opts.number,
    peerlist: VALIDATORS.map((v) => v.rawPub),
    native_tables_hashes: { native_storage_programs: STORAGE_ROOT },
    number: opts.number,
  };
  if (!opts.omitValidatorSetHash) content.validator_set_hash = opts.validatorSetHash ?? SET_HASH;
  if (opts.badResultsRoot !== undefined) content.parent_results_root = opts.badResultsRoot;
  else if (!opts.omitResultsRoot && opts.resultsRoot !== undefined) content.parent_results_root = opts.resultsRoot;

  const contentBytes = JSON.stringify(content);
  const hash = sha256Hex(contentBytes);
  const round = opts.round ?? 1;
  const signedMessage = `demos-precommit:${opts.number}:${round}:${hash}`;
  const signers = (opts.signers ?? VALIDATORS).slice(0, opts.signerCount ?? 3);
  const signatures: Record<string, string> = {};
  for (const signer of signers) {
    signatures[signer.rawPub] = sign(null, Buffer.from(signedMessage, "utf8"), signer.privateKey).toString("hex");
  }
  return { number: opts.number, hash, contentBytes, round, signedMessage, signatures };
}

function makeChain(opts: {
  txHashes: readonly string[];
  statuses?: readonly ("confirmed" | "failed")[];
  omitRoot?: boolean;
  signers?: typeof VALIDATORS;
  signerCount?: number;
}) {
  const leafTexts = opts.txHashes.map((h, i) => leafText(h, opts.statuses?.[i] ?? "confirmed"));
  const leaves = leafTexts.map((t) => Buffer.from(t, "utf8"));
  const rootHex = rfc6962Root(leaves).toString("hex");
  const blockN = makeRawBlock({ number: 10, previousHash: ZERO64, transactions: opts.txHashes, resultsRoot: ZERO64 });
  const blockN1 = makeRawBlock({
    number: 11,
    previousHash: blockN.hash,
    transactions: [],
    ...(opts.omitRoot ? { omitResultsRoot: true } : { resultsRoot: rootHex }),
    signers: opts.signers,
    signerCount: opts.signerCount,
  });
  return { blockN, blockN1, leafTexts, leaves, rootHex };
}

const txId = (n: number): string => n.toString(16).padStart(64, "0");

async function withServer(
  handler: (body: Record<string, unknown>, count: number) => { status: number; payload: unknown },
  fn: (url: string, calls: () => Record<string, unknown>[]) => Promise<void>,
) {
  const received: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      received.push(body);
      const reply = handler(body, received.length);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, () => received);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

function makeGoodAnswer(
  chain: ReturnType<typeof makeChain>,
  index: number,
  leafOverride?: unknown,
  pathOverride?: unknown,
) {
  const txHash = (JSON.parse(chain.leafTexts[index]!) as { hash: string }).hash;
  return {
    hash: txHash,
    blockNumber: chain.blockN.number,
    leafIndex: index,
    treeSize: chain.leaves.length,
    leaf: leafOverride ?? chain.leafTexts[index],
    auditPath: pathOverride ?? rfc6962Path(index, chain.leaves),
    committedIn: chain.blockN1.number,
    inclusionBlock: { number: chain.blockN.number, hash: chain.blockN.hash, contentBytes: chain.blockN.contentBytes },
    commitBlock: { number: chain.blockN1.number, hash: chain.blockN1.hash, contentBytes: chain.blockN1.contentBytes },
    tx: { hash: txHash, blockNumber: chain.blockN.number },
  };
}

describe("history.resultsRoot", () => {
  it("keeps a lowercase 64-hex parent_results_root and null when absent", () => {
    const root = "b".repeat(64);
    const n = makeRawBlock({ number: 10, previousHash: ZERO64, transactions: [], omitResultsRoot: true });
    const n1 = makeRawBlock({ number: 11, previousHash: n.hash, transactions: [], resultsRoot: root });
    const history = readHistory([n, n1], [LIST]);
    expect(history.blocks[0]!.resultsRoot).toBeNull();
    expect(history.blocks[1]!.resultsRoot).toBe(root);
  });

  it("rejects any non-hex64 parent_results_root as input-malformed", () => {
    const badValues: unknown[] = [null, "", "abc", "B".repeat(64), "b".repeat(63), "b".repeat(65), 123, {}, [], true];
    for (const bad of badValues) {
      const n = makeRawBlock({ number: 10, previousHash: ZERO64, transactions: [], omitResultsRoot: true });
      const n1 = makeRawBlock({ number: 11, previousHash: n.hash, transactions: [], badResultsRoot: bad });
      let caught: unknown;
      try {
        readHistory([n, n1], [LIST]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EvidenceStop);
      expect((caught as EvidenceStop).verdict).toBe("invalid");
      expect((caught as EvidenceStop).reason).toBe("input-malformed");
    }
  });
});

describe("demosSource result question over HTTP", () => {
  const tx = "a".repeat(63) + "1";

  it("sends one getTransactionProof nodeCall and returns the exact reply bytes", async () => {
    const chain = makeChain({ txHashes: [tx] });
    const response = makeGoodAnswer(chain, 0);
    await withServer(
      () => ({ status: 200, payload: { result: 200, response } }),
      async (url, calls) => {
        const source = createDemosSource({ node: url, limits: storageLimits(0) });
        const reading = await source.fetch({ ask: "result", hash: tx });
        expect(reading.complete).toBe(true);
        expect(calls()).toEqual([{ method: "nodeCall", params: [{ message: "getTransactionProof", data: { hash: tx } }] }]);
        if (!reading.complete) throw new Error("expected complete");
        expect(reading.replies).toHaveLength(1);
        const decoded = JSON.parse(Buffer.from(reading.replies[0]!.bytes).toString("utf8")) as { response: unknown };
        expect(decoded.response).toEqual(response);
      },
    );
  });

  it("refuses malformed tx hash before sending any request", async () => {
    const fetchImpl = vi.fn(async (): Promise<Response> => {
      throw new Error("should not fetch");
    });
    const source = createDemosSource({ node: "http://127.0.0.1:9", limits: storageLimits(0), fetchImpl });
    for (const bad of ["", "abc", tx.toUpperCase(), tx + "0"]) {
      const reading = await source.fetch({ ask: "result", hash: bad });
      expect(reading.complete).toBe(false);
      if (reading.complete) throw new Error("expected refusal");
      expect(reading.decision.verdict).toBe("invalid");
      expect(reading.decision.reason).toBe("input-malformed");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps 409 not_yet_committed, 404 no_result_commitment and 500 to unknown without retrying", async () => {
    const cases = [
      { status: 409, payload: { result: 409, response: { error: "not_yet_committed" } } },
      { status: 404, payload: { result: 404, response: { error: "no_result_commitment" } } },
      { status: 500, payload: { error: "internal" } },
      { status: 200, payload: { result: 409, response: { error: "not_yet_committed" } } },
    ];
    for (const entry of cases) {
      await withServer(
        () => entry,
        async (url, calls) => {
          const source = createDemosSource({ node: url, limits: storageLimits(0) });
          const reading = await source.fetch({ ask: "result", hash: tx });
          expect(calls()).toHaveLength(1);
          expect(reading.complete).toBe(false);
          if (reading.complete) throw new Error("expected incomplete");
          expect(reading.decision.verdict).toBe("unknown");
          expect(reading.decision.reason).toBe("evidence-unavailable");
          expect(reading.decision.effects).toContain("reobserve-readonly");
        },
      );
    }
  });

  it("returns unknown on timeout without retrying", async () => {
    const requestedTimeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      requestedTimeouts.push(ms);
      return realTimeout(ms === EVIDENCE_REQUEST_TIMEOUT_MS ? 50 : 500);
    });
    const received: number[] = [];
    const server = createServer((_req, _res) => { received.push(1); /* hold open */ });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const source = createDemosSource({ node: `http://127.0.0.1:${port}`, limits: storageLimits(0) });
      const reading = await source.fetch({ ask: "result", hash: tx });
      expect(received).toHaveLength(1);
      expect(requestedTimeouts).toContain(EVIDENCE_REQUEST_TIMEOUT_MS);
      expect(reading.complete).toBe(false);
      if (reading.complete) throw new Error("expected timeout");
      expect(reading.decision.verdict).toBe("unknown");
      expect(reading.decision.reason).toBe("evidence-unavailable");
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("returns contradictory when a 200 reply names another hash", async () => {
    await withServer(
      () => ({ status: 200, payload: { result: 200, response: { hash: txId(99) } } }),
      async (url, calls) => {
        const source = createDemosSource({ node: url, limits: storageLimits(0) });
        const reading = await source.fetch({ ask: "result", hash: tx });
        expect(calls()).toHaveLength(1);
        expect(reading.complete).toBe(false);
        if (reading.complete) throw new Error("expected contradiction");
        expect(reading.decision.verdict).toBe("invalid");
        expect(reading.decision.reason).toBe("evidence-contradictory");
      },
    );
  });

  it("enforces the packet byte limit without retrying", async () => {
    await withServer(
      () => ({ status: 200, payload: { result: 200, response: { hash: tx, pad: "x".repeat(4096) } } }),
      async (url, calls) => {
        const limits = { ...storageLimits(0), maxPacketBytes: 512 };
        const source = createDemosSource({ node: url, limits });
        const reading = await source.fetch({ ask: "result", hash: tx });
        expect(calls()).toHaveLength(1);
        expect(reading.complete).toBe(false);
        if (reading.complete) throw new Error("expected too large");
        expect(reading.decision.verdict).toBe("invalid");
        expect(reading.decision.reason).toBe("input-too-large");
      },
    );
  });
});

describe("verifyFinalResult", () => {
  it.each([1, 2, 3, 7])("verifies every index in a block with %i transaction(s) against an independent RFC 6962 tree", async (size) => {
    const txHashes = Array.from({ length: size }, (_, i) => txId(i + 1));
    const chain = makeChain({ txHashes });
    const history = readHistory([chain.blockN, chain.blockN1], [LIST]);
    await checkHistorySignatures(history, RULES);
    const [inc, com] = history.blocks as [CheckedBlock, CheckedBlock];

    for (let index = 0; index < size; index += 1) {
      const txHash = txHashes[index]!;
      const answerStr = makeGoodAnswer(chain, index);
      expect(verifyFinalResult({ txHash, inclusionBlock: inc, commitBlock: com, answer: answerStr }))
        .toEqual({ status: "confirmed" });

      const answerObj = makeGoodAnswer(chain, index, { code: null, hash: txHash, status: "confirmed" });
      expect(verifyFinalResult({ txHash, inclusionBlock: inc, commitBlock: com, answer: answerObj }))
        .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
    }
  });

  it("refuses even a matching object in place of the committedIn height", async () => {
    const txHash = txId(1);
    const chain = makeChain({ txHashes: [txHash] });
    const history = readHistory([chain.blockN, chain.blockN1], [LIST]);
    await checkHistorySignatures(history, RULES);
    const [inc, com] = history.blocks as [CheckedBlock, CheckedBlock];
    const answer = { ...makeGoodAnswer(chain, 0), committedIn: { number: com.number, hash: com.hash } };
    expect(verifyFinalResult({ txHash, inclusionBlock: inc, commitBlock: com, answer }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
  });

  it("requires the node proof fields even when the path alone would verify", async () => {
    const txHash = txId(1);
    const chain = makeChain({ txHashes: [txHash] });
    const history = readHistory([chain.blockN, chain.blockN1], [LIST]);
    await checkHistorySignatures(history, RULES);
    const [inc, com] = history.blocks as [CheckedBlock, CheckedBlock];
    for (const field of ["hash", "blockNumber", "leafIndex", "treeSize", "committedIn", "leaf", "auditPath"]) {
      const answer: Record<string, unknown> = makeGoodAnswer(chain, 0);
      delete answer[field];
      expect(verifyFinalResult({ txHash, inclusionBlock: inc, commitBlock: com, answer }), field)
        .toEqual({ status: "not-proven", reason: "proof-unverified" });
    }
  });

  it("rejects failed leaf with a valid path as contradictory", async () => {
    const txHashes = [txId(1), txId(2)];
    const chain = makeChain({ txHashes, statuses: ["failed", "confirmed"] });
    const history = readHistory([chain.blockN, chain.blockN1], [LIST]);
    await checkHistorySignatures(history, RULES);
    const [inc, com] = history.blocks as [CheckedBlock, CheckedBlock];

    expect(verifyFinalResult({ txHash: txHashes[0]!, inclusionBlock: inc, commitBlock: com, answer: makeGoodAnswer(chain, 0) }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
    // Swapping the failed leaf to confirmed without changing the signed root must also fail.
    const swapped = makeGoodAnswer(chain, 0, leafText(txHashes[0]!, "confirmed"));
    expect(verifyFinalResult({ txHash: txHashes[0]!, inclusionBlock: inc, commitBlock: com, answer: swapped }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
  });

  it("rejects right leaf of another tx, wrong index, short path, long path and swapped leaf", async () => {
    const txHashes = [txId(1), txId(2), txId(3)];
    const chain = makeChain({ txHashes });
    const history = readHistory([chain.blockN, chain.blockN1], [LIST]);
    await checkHistorySignatures(history, RULES);
    const [inc, com] = history.blocks as [CheckedBlock, CheckedBlock];
    const target = txHashes[1]!;
    const goodPath = rfc6962Path(1, chain.leaves);

    // Right leaf of another tx.
    expect(verifyFinalResult({ txHash: target, inclusionBlock: inc, commitBlock: com, answer: { ...makeGoodAnswer(chain, 0), hash: target } }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
    // Wrong index stated.
    expect(verifyFinalResult({ txHash: target, inclusionBlock: inc, commitBlock: com, answer: { ...makeGoodAnswer(chain, 1), leafIndex: 0 } }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
    // Forged index field with another index's valid path.
    expect(verifyFinalResult({ txHash: target, inclusionBlock: inc, commitBlock: com, answer: { ...makeGoodAnswer(chain, 1), auditPath: rfc6962Path(2, chain.leaves) } }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
    // Short path.
    expect(verifyFinalResult({ txHash: target, inclusionBlock: inc, commitBlock: com, answer: { ...makeGoodAnswer(chain, 1), auditPath: goodPath.slice(0, -1) } }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
    // Long path.
    expect(verifyFinalResult({ txHash: target, inclusionBlock: inc, commitBlock: com, answer: { ...makeGoodAnswer(chain, 1), auditPath: [...goodPath, ZERO64] } }))
      .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
    // Swapped leaf content (wrong hash / non-null code / extra field / non-JCS spacing).
    for (const badLeaf of [
      leafText(txHashes[2]!, "confirmed"),
      JSON.stringify({ code: "TX_EXISTS", hash: target, status: "confirmed" }),
      `{"code": null,"hash":"${target}","status":"confirmed"}`,
      { code: null, hash: target, status: "confirmed", extra: 1 },
    ]) {
      expect(verifyFinalResult({ txHash: target, inclusionBlock: inc, commitBlock: com, answer: makeGoodAnswer(chain, 1, badLeaf) }))
        .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
    }
    // Wrong treeSize, blockNumber, committedIn, block hash, contentBytes, tx.
    for (const patch of [
      { treeSize: 2 },
      { blockNumber: 9 },
      { committedIn: 12 },
      { committedIn: { number: 11, hash: ZERO64 } },
      { inclusionBlock: { number: 10, hash: ZERO64 } },
      { commitBlock: { number: 11, hash: chain.blockN1.hash, contentBytes: "{}" } },
      { tx: { hash: txHashes[0]!, blockNumber: 10 } },
    ]) {
      expect(verifyFinalResult({ txHash: target, inclusionBlock: inc, commitBlock: com, answer: { ...makeGoodAnswer(chain, 1), ...patch } }))
        .toEqual({ status: "not-proven", reason: "evidence-contradictory" });
    }
  });

  it("refuses missing root, missing validator set hash, wrong signer set and below quorum", async () => {
    const tx = txId(1);
    // N+1 has no parent_results_root.
    const noRoot = makeChain({ txHashes: [tx], omitRoot: true });
    const hNoRoot = readHistory([noRoot.blockN, noRoot.blockN1], [LIST]);
    await checkHistorySignatures(hNoRoot, RULES);
    expect(verifyFinalResult({
      txHash: tx,
      inclusionBlock: hNoRoot.blocks[0]!,
      commitBlock: hNoRoot.blocks[1]!,
      answer: makeGoodAnswer(noRoot, 0),
    })).toEqual({ status: "not-proven", reason: "proof-unverified" });

    // N has no validator_set_hash (first active block case).
    const nNoSet = makeRawBlock({ number: 10, previousHash: ZERO64, transactions: [tx], omitValidatorSetHash: true });
    const n1WithRoot = makeRawBlock({ number: 11, previousHash: nNoSet.hash, transactions: [], resultsRoot: noRoot.rootHex });
    expect(() => readHistory([nNoSet, n1WithRoot], [LIST])).toThrowError(EvidenceStop);
    const [incGood, comGood] = hNoRoot.blocks as [CheckedBlock, CheckedBlock];
    expect(verifyFinalResult({
      txHash: tx,
      inclusionBlock: { ...incGood, validatorSetHash: "" },
      commitBlock: { ...comGood, resultsRoot: noRoot.rootHex },
      answer: makeGoodAnswer(noRoot, 0),
    })).toEqual({ status: "not-proven", reason: "proof-unverified" });

    // N+1 signed by wrong set.
    const wrongSet = makeChain({ txHashes: [tx], signers: OTHER_VALIDATORS });
    const hWrong = readHistory([wrongSet.blockN, wrongSet.blockN1], [LIST]);
    await expect(checkHistorySignatures(hWrong, RULES)).rejects.toMatchObject({ reason: "proof-unverified" });

    // N+1 below quorum (2 of 4; quorum is 3).
    const lowQuorum = makeChain({ txHashes: [tx], signerCount: 2 });
    const hLow = readHistory([lowQuorum.blockN, lowQuorum.blockN1], [LIST]);
    await expect(checkHistorySignatures(hLow, RULES)).rejects.toMatchObject({ reason: "proof-unverified" });
  });

  it("refuses duplicate tx listing, broken ancestry, sparse/non-hex auditPath and stays repeatable across restarts", async () => {
    const tx = txId(1);
    const dupChain = makeChain({ txHashes: [tx, tx] });
    const hDup = readHistory([dupChain.blockN, dupChain.blockN1], [LIST]);
    expect(verifyFinalResult({
      txHash: tx,
      inclusionBlock: hDup.blocks[0]!,
      commitBlock: hDup.blocks[1]!,
      answer: makeGoodAnswer(dupChain, 0),
    })).toEqual({ status: "not-proven", reason: "evidence-contradictory" });

    const good = makeChain({ txHashes: [tx, txId(2)] });
    const hGood = readHistory([good.blockN, good.blockN1], [LIST]);
    const [inc, com] = hGood.blocks as [CheckedBlock, CheckedBlock];
    expect(verifyFinalResult({
      txHash: tx,
      inclusionBlock: inc,
      commitBlock: { ...com, previousHash: ZERO64 },
      answer: makeGoodAnswer(good, 0),
    })).toEqual({ status: "not-proven", reason: "ancestry-broken" });

    const sparse: string[] = [];
    sparse.length = 1;
    expect(verifyFinalResult({
      txHash: tx,
      inclusionBlock: inc,
      commitBlock: com,
      answer: { ...makeGoodAnswer(good, 0), auditPath: sparse },
    })).toEqual({ status: "not-proven", reason: "input-malformed" });

    // Same read twice / simulated restart: fresh reader asks HTTP again and gets identical result with no write.
    const response = makeGoodAnswer(good, 0);
    await withServer(
      () => ({ status: 200, payload: { result: 200, response } }),
      async (url, calls) => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const freshSource = createDemosSource({ node: url, limits: storageLimits(0) });
          const reading = await freshSource.fetch({ ask: "result", hash: tx });
          expect(reading.complete).toBe(true);
          if (!reading.complete) throw new Error("expected complete");
          const decoded = JSON.parse(Buffer.from(reading.replies[0]!.bytes).toString("utf8")) as { response: unknown };
          expect(verifyFinalResult({ txHash: tx, inclusionBlock: inc, commitBlock: com, answer: decoded.response }))
            .toEqual({ status: "confirmed" });
        }
        expect(calls()).toHaveLength(2);
      },
    );
  });
});
