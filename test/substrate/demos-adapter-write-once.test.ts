import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as realDelay } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { TransactionPostNotSentError } from "../../src/rails/demosClient.js";
import {
  AnchorWaitError,
  DemosAdapter,
  createInMemoryDemosWriteJournal,
  type DemosWriteJournal,
  type DemosWriteJournalRecord,
} from "../../src/substrate/index.js";
import { createTestEd25519Signer } from "../helpers/ed25519-test-signer.js";
import { fundDemosWallet } from "../helpers/funded-demos-wallet.js";
import { nodeBroadcastAnswer } from "../helpers/node-transaction-answer.mjs";

const SIGNER = createTestEd25519Signer();
const WALLET = SIGNER.address;
const BROADCAST = "execute:broadcastTx";
const ACCEPTED = { completion: "accepted", timeoutMs: 1_500, pollMs: 5 } as const;
const WRITE_ONCE = { timeoutMs: 500, pollMs: 5 } as const;
const servers: Server[] = [];

/**
 * 521 is answered with a `cf-ray` header, as a server that read the whole post may.
 * 400 is the node's own RPC result, sent in a complete HTTP answer.
 */
type Failure = 400 | 502 | 521 | "reset";

interface NodePost {
  key: string;
  body: string;
}

/**
 * A Demos node on loopback. Each POST is keyed by its RPC method and the
 * `execute` extra or `nodeCall` message; the first answers for a key follow
 * `failures`, later ones succeed. With `downAfter`, the node stops listening
 * as it answers the first post of that key, so the next connection is
 * refused, until `reopen()`. Every answer closes its connection, so no later
 * post can ride an open one.
 */
async function startNode(
  failures: Record<string, Failure[]>,
  { downAfter }: { downAfter?: string } = {},
) {
  const posts: NodePost[] = [];
  let stopped: Promise<void> | undefined;
  const server: Server = createServer((req, res) => {
    res.setHeader("Connection", "close");
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST") {
        res.writeHead(200).end("ok");
        return;
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const request = JSON.parse(body) as {
        method: string;
        params: Array<{ message: string; data: any; extra: string }>;
      };
      const content = request.params[0]!;
      const key = request.method === "execute"
        ? `execute:${content.extra}`
        : `${request.method}:${content.message}`;
      const index = posts.filter((post) => post.key === key).length;
      posts.push({ key, body });
      if (key === downAfter && index === 0) {
        stopped = new Promise((resolve) => server.close(() => resolve()));
      }
      const failure = failures[key]?.[index];
      if (failure === "reset") {
        req.socket.destroy();
        return;
      }
      if (failure === 502) {
        res.writeHead(502).end();
        return;
      }
      if (failure === 521) {
        res.writeHead(521, { "cf-ray": "test-ray" }).end();
        return;
      }
      if (failure === 400) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: 400, response: { message: "not taken" }, require_reply: false, extra: null }));
        return;
      }
      // The proof reader checks the build before the height. The head is still at the signed block.
      if (key === "nodeCall:getNetworkInfo" || key === "nodeCall:getLastBlockNumber") {
        const response = key === "nodeCall:getNetworkInfo"
          ? {
              nodeVersion: { version: "1.0.0-rc.33" },
              forks: { l2psSettlement: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true } },
            }
          : 42;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: 200, response, require_reply: false, extra: null }));
        return;
      }
      const reply = key === "execute:confirmTx"
        ? {
            result: 200,
            response: {
              data: { valid: true, transaction: { hash: content.data.hash } },
            },
          }
        : key === "execute:broadcastTx"
          ? nodeBroadcastAnswer(content.data.response.data.transaction.hash)
          : key === "nodeCall:getTransactionStatus"
          ? { result: 200, response: { state: "included", blockNumber: 42 } }
          : key === "nodeCall:getChainIdentity"
            ? {
                result: 200,
                response: {
                  chainId: null,
                  genesisHash: "test-chain",
                  genesisDataHash: "test-data",
                },
              }
            : key === "nodeCall:getBlockByNumber"
              ? { result: 200, response: { hash: "test-chain", number: 0 } }
              : { result: 200, response: {} };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  servers.push(server);
  return {
    url: `http://127.0.0.1:${port}`,
    posts,
    count: (key: string) => posts.filter((post) => post.key === key).length,
    async reopen() {
      await stopped;
      await new Promise<void>((resolve) =>
        server.listen(port, "127.0.0.1", resolve));
    },
  };
}

/** The last journal stage of each write, in the order the writes started. */
function finalStages(puts: DemosWriteJournalRecord[]): string[] {
  const stages = new Map<string, string>();
  for (const record of puts) stages.set(record.writeId, record.stage);
  return [...stages.values()];
}

/** The transport error code under a broadcast that never reached the node. */
function unsentCause(error: AnchorWaitError): unknown {
  const answer = error.cause as { response?: unknown };
  expect(answer.response).toBeInstanceOf(TransactionPostNotSentError);
  const sent = (answer.response as Error).cause as { cause?: { code?: unknown } };
  return sent.cause?.code;
}

/**
 * An adapter whose transaction confirm and broadcast reach the node through
 * demosdk's own transport. Signing and the inclusion reads are stubbed; the
 * node never reports the transaction, so a lost broadcast stays unknown.
 */
async function makeAdapter(rpc: string, write?: { hash: string; referenceBlock: number }) {
  const hash = write?.hash ?? "tx-write-once";
  const journal = createInMemoryDemosWriteJournal();
  const puts: DemosWriteJournalRecord[] = [];
  const writeJournal: DemosWriteJournal = {
    async acquire(input) {
      const lease = await journal.acquire(input);
      const put = lease.put.bind(lease);
      lease.put = async (record) => {
        puts.push(structuredClone(record));
        await put(record);
      };
      return lease;
    },
  };
  const adapter = new DemosAdapter({
    rpc,
    chainIdentity: "test-chain",
    writeJournal,
  });
  await adapter.connect();
  const raw = adapter.raw as any;
  raw.crypto = {
    ed25519KeyPair: { publicKey: new Uint8Array(32) },
    sign: vi.fn(async () => ({ signature: new Uint8Array(64) })),
  };
  raw.getAddress = vi.fn(() => WALLET);
  raw.getAddressNonce = vi.fn(async () => 0);
  vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({
    status: "absent",
  });
  raw.storagePrograms.sign = vi.fn(
    async (payload: Record<string, unknown>, options?: { nonce?: number }) => ({
      hash,
      content: {
        type: "storageProgram",
        from: WALLET,
        to: payload.storageAddress,
        nonce: options?.nonce,
        ...(write && { reference_block: write.referenceBlock }),
        data: ["storageProgram", payload],
      },
      signature: SIGNER.signHash(hash),
    }),
  );
  raw.nodeCall = vi.fn(async () => ({ state: "pending" }));
  raw.getTxByHash = vi.fn(async () => null);
  fundDemosWallet(raw);
  return { adapter, puts };
}

async function anchorError(adapter: DemosAdapter, name: string) {
  const error = await adapter
    .anchorAndWait(name, { value: 1 }, {
      completion: "included",
      timeoutMs: 1_500,
      pollMs: 5,
    })
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AnchorWaitError);
  return error as AnchorWaitError;
}

async function acceptedError(adapter: DemosAdapter, name: string) {
  const error = await adapter
    .anchorAndWait(name, { value: 1 }, ACCEPTED)
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AnchorWaitError);
  return error as AnchorWaitError;
}

async function writeOnceError(adapter: DemosAdapter, name: string) {
  const error = await adapter
    .anchorWriteOnce(name, { value: 1 }, WRITE_ONCE)
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AnchorWaitError);
  return error as AnchorWaitError;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map((server) =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })),
  );
});

describe("DemosAdapter transaction posts", () => {
  it.each<Failure>([502, "reset"])(
    "sends a broadcast once when the node answers %s, then leaves the outcome unknown",
    async (failure) => {
      const node = await startNode({ "execute:broadcastTx": [failure] });
      const { adapter, puts } = await makeAdapter(node.url);

      const error = await anchorError(adapter, `broadcast-${failure}`);

      expect(node.count("execute:confirmTx")).toBe(1);
      expect(node.count("execute:broadcastTx")).toBe(1);
      expect(error).toMatchObject({
        code: "timeout",
        receipt: { state: "broadcast-unknown", txRef: "tx-write-once" },
      });
      expect(puts.map((record) => record.stage)).toEqual(
        expect.arrayContaining(["signed", "broadcast-intent"]),
      );
      expect(puts.find((record) => record.stage === "signed")).toMatchObject({
        txRef: "tx-write-once",
        signedTransaction: expect.any(String),
      });
      expect(finalStages(puts)).toEqual(["broadcast-intent"]);
    },
  );

  it.each<Failure>([502, "reset"])(
    "sends a confirmation once when the node answers %s and does not broadcast",
    async (failure) => {
      const node = await startNode({ "execute:confirmTx": [failure] });
      const { adapter, puts } = await makeAdapter(node.url);

      const error = await anchorError(adapter, `confirm-${failure}`);

      expect(node.count("execute:confirmTx")).toBe(1);
      expect(node.count("execute:broadcastTx")).toBe(0);
      expect(error).toMatchObject({
        code: "prepare-failed",
        receipt: { state: "broadcast-unknown", txRef: "tx-write-once" },
      });
      // The node was given the signed write, so its entry holds the wallet.
      expect(puts.map((record) => record.stage)).toEqual(["signed"]);
    },
  );

  it.each<Failure>([502, "reset"])(
    "still retries a status read when the node answers %s",
    async (failure) => {
      const node = await startNode({
        "nodeCall:getTransactionStatus": [failure],
      });
      const adapter = new DemosAdapter({
        rpc: node.url,
        chainIdentity: "test-chain",
        writeJournal: createInMemoryDemosWriteJournal(),
      });
      await adapter.connect();

      await expect(
        (adapter.raw as any).nodeCall("getTransactionStatus", {
          hash: "tx-write-once",
        }),
      ).resolves.toEqual({ state: "included", blockNumber: 42 });
      expect(node.count("nodeCall:getTransactionStatus")).toBe(2);
    },
  );
});

describe("DemosAdapter broadcasts that never reached the node", () => {
  it("holds an accepted-mode write after confirmation while the broadcast connection is refused", async () => {
    const node = await startNode({}, { downAfter: "execute:confirmTx" });
    const { adapter, puts } = await makeAdapter(node.url);

    const refused = await acceptedError(adapter, "refused");

    expect(refused).toMatchObject({
      code: "broadcast-failed",
      receipt: { state: "broadcast-unknown", txRef: "tx-write-once" },
    });
    expect(refused.message).toMatch(/was not broadcast after confirmation/);
    expect(unsentCause(refused)).toBe("ECONNREFUSED");
    expect(node.count(BROADCAST)).toBe(0);
    expect(finalStages(puts)).toEqual(["broadcast-intent"]);

    await node.reopen();
    adapter.raw.nodeCall = async (message) => message === "getTransactionStatus" ? { state: "unknown" } : 0;
    const next = await acceptedError(adapter, "after-refused");

    expect(next).toMatchObject({
      code: "demos-write-unresolved", receipt: { state: "broadcast-unknown", txRef: "tx-write-once" },
    });
    expect(node.count("execute:confirmTx")).toBe(1);
    expect(node.count(BROADCAST)).toBe(0);
    expect(finalStages(puts)).toEqual(["broadcast-intent"]);
    // Only the confirmed write has a reserved nonce.
    expect(new Set(puts.map((record) => record.nonce))).toEqual(new Set([1]));
  });

  it("holds an included-mode write after confirmation while the broadcast connection is refused", async () => {
    const node = await startNode({}, { downAfter: "execute:confirmTx" });
    const { adapter, puts } = await makeAdapter(node.url);

    const refused = await anchorError(adapter, "refused-included");

    expect(refused).toMatchObject({
      code: "broadcast-failed",
      receipt: { state: "broadcast-unknown" },
    });
    expect(refused.message).toMatch(/was not broadcast after confirmation/);
    expect(unsentCause(refused)).toBe("ECONNREFUSED");
    expect(finalStages(puts)).toEqual(["broadcast-intent"]);

    await node.reopen();
    adapter.raw.nodeCall = async (message) => message === "getTransactionStatus" ? { state: "unknown" } : 0;
    const next = await anchorError(adapter, "after-refused-included");

    expect(next).toMatchObject({
      code: "demos-write-unresolved", receipt: { state: "broadcast-unknown", txRef: "tx-write-once" },
    });
    expect(node.count("execute:confirmTx")).toBe(1);
    expect(node.count(BROADCAST)).toBe(0);
    expect(finalStages(puts)).toEqual(["broadcast-intent"]);
  });

  it("holds a write-once record after confirmation while the broadcast connection is refused", async () => {
    const node = await startNode({}, { downAfter: "execute:confirmTx" });
    const { adapter, puts } = await makeAdapter(node.url);

    const refused = await writeOnceError(adapter, "refused-once");

    expect(refused).toMatchObject({ code: "broadcast-failed" });
    expect(finalStages(puts)).toEqual(["broadcast-intent"]);

    await node.reopen();
    adapter.raw.nodeCall = async (message) => message === "getTransactionStatus" ? { state: "unknown" } : 0;
    expect(await writeOnceError(adapter, "after-refused-once")).toMatchObject({
      code: "demos-write-unresolved", receipt: { state: "broadcast-unknown", txRef: "tx-write-once" },
    });

    expect(node.count("execute:confirmTx")).toBe(1);
    expect(node.count(BROADCAST)).toBe(0);
    expect(finalStages(puts)).toEqual(["broadcast-intent"]);
  });

  it.each([
    ["accepted-mode", acceptedError],
    ["included-mode", anchorError],
    ["write-once", writeOnceError],
  ] as const)(
    "holds a confirmed %s write when the node answers 400 to its broadcast and does not know its hash",
    async (_mode, write) => {
      const node = await startNode({ [BROADCAST]: [400] });
      const hash = "ab".repeat(32);
      const { adapter, puts } = await makeAdapter(node.url, { hash, referenceBlock: 42 });
      const { nodeCall } = adapter.raw;
      adapter.raw.nodeCall = async (message, args) =>
        message === "getTransactionStatus" ? { state: "unknown" } : nodeCall(message, args);

      // The first writer keeps its lease and repeats the proof reads on a timer. The clock follows real time until its first
      // check is over and then stands still, so only the next write can ask for another check.
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      const first = write(adapter, "answered-400");
      let ended = false;
      void first.finally(() => { ended = true; });
      while (!ended || !adapter["heldBroadcastError"]) {
        await realDelay(1);
        await vi.advanceTimersByTimeAsync(ended ? 0 : 1);
      }
      expect(await first).toMatchObject({
        code: "broadcast-failed", receipt: { txRef: hash },
      });
      expect(finalStages(puts)).toEqual(["broadcast-intent"]);

      // The next write reads the first one back and waits for its proof before it signs.
      const reads = () => [node.count("nodeCall:getNetworkInfo"), node.count("nodeCall:getLastBlockNumber")];
      const [buildReads, proofReads] = reads() as [number, number];
      expect(await write(adapter, "after-answered-400")).toMatchObject({
        code: "demos-write-unresolved", receipt: { state: "broadcast-unknown", txRef: hash },
      });
      expect(reads()).toEqual([buildReads + 1, proofReads + 1]);
      await realDelay(50);
      expect(reads()).toEqual([buildReads + 1, proofReads + 1]);
      expect(adapter.raw.storagePrograms.sign).toHaveBeenCalledTimes(1);
      expect(node.count("execute:confirmTx")).toBe(1);
      expect(node.count(BROADCAST)).toBe(1);
      expect(finalStages(puts)).toEqual(["broadcast-intent"]);
      expect(puts.some((record) => record.failureProof !== undefined)).toBe(false);
    },
  );

  it.each<Failure>([502, 521, "reset"])(
    "keeps an accepted-mode write unresolved when the node answers %s to its broadcast",
    async (failure) => {
      const node = await startNode({ [BROADCAST]: [failure] });
      const { adapter, puts } = await makeAdapter(node.url);

      const error = await acceptedError(adapter, `accepted-${failure}`);

      expect(node.count(BROADCAST)).toBe(1);
      expect(error).toMatchObject({
        code: "broadcast-failed",
        receipt: { state: "broadcast-unknown" },
      });
      expect(finalStages(puts)).toEqual(["broadcast-intent"]);
    },
  );

  it.each<Failure>([502, 521, "reset"])(
    "keeps a write-once write unresolved when the node answers %s to its broadcast",
    async (failure) => {
      const node = await startNode({ [BROADCAST]: [failure] });
      const { adapter, puts } = await makeAdapter(node.url);

      await writeOnceError(adapter, `once-${failure}`);

      expect(node.count(BROADCAST)).toBe(1);
      expect(finalStages(puts)).toEqual(["broadcast-intent"]);
    },
  );
});
