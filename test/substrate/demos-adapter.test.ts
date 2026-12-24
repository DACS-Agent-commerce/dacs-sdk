import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StorageProgram } from "@kynesyslabs/demosdk/storage";
import { Identities } from "@kynesyslabs/demosdk/abstraction";
import type { Demos } from "@kynesyslabs/demosdk/websdk";

// DemosAdapter lives on the substrate subpath, not the top-level barrel (the
// barrel stays demosdk-free for plain-Node-ESM consumers — #1/F1).
import {
  DemosAdapter,
  DemosSdkUnavailableError,
  createInMemoryDemosWriteJournal,
  isMissingDemosdkError,
  type DemosAdapterConfig,
  type DemosRawClient,
} from "../../src/substrate/index.js";
import { normalizeDemosdkLoadError } from "../../src/substrate/demosSdkLoaders.js";
import {
  STORAGE_SEARCH_MAX_RESPONSE_BYTES,
  STORAGE_SEARCH_PAGE_SIZE,
  STORAGE_SEARCH_TIMEOUT_MS,
} from "../../src/substrate/DemosAdapter.js";
import {
  ed25519Verify,
  privateKeyFromSeed,
  publicKeyFromSeed,
  rawPublicKey,
} from "../../src/crypto/index.js";
import { DEMOS_CCI_RESPONSE_LIMITS } from "../../src/identity/index.js";
import { createTestEd25519Signer } from "../helpers/ed25519-test-signer.js";
import { fundDemosWallet } from "../helpers/funded-demos-wallet.js";
import { nodeBroadcastAnswer } from "../helpers/node-transaction-answer.mjs";

const RPC = "https://node2.demos.sh";
// The wallet whose stand-ins sign their transactions for real, over the bare hash the approved network asks for.
const SIGNER = createTestEd25519Signer();
const searchReply = (response: unknown) =>
  new Response(JSON.stringify({ result: 200, response }));
const makeAdapter = (
  writeJournal = createInMemoryDemosWriteJournal(),
) => {
  const adapter = new DemosAdapter({ rpc: RPC, chainIdentity: "test-chain", writeJournal });
  vi.spyOn(adapter, "getChainIdentityDetails").mockResolvedValue({
    chainId: null, genesisHash: "test-chain", genesisDataHash: null, source: "genesis-read",
  });
  return adapter;
};

describe("DemosAdapter", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      result: 400, response: "Unknown message: getChainIdentity",
    }))));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("requires an rpc url", () => {
    // @ts-expect-error — exercising the runtime guard
    expect(() => new DemosAdapter({})).toThrow(/rpc/);
  });

  it("rejects an invalid confirmed-fee ceiling", () => {
    expect(() => new DemosAdapter({
      rpc: RPC,
      maximumFeeOs: -1n,
    })).toThrow(/maximumFeeOs/);
  });

  it("rejects proxy and accessor-backed secret carriers", () => {
    expect(() => new DemosAdapter(new Proxy({ rpc: RPC }, {})))
      .toThrow(/stable data/);
    const accessor = { rpc: RPC } as DemosAdapterConfig;
    Object.defineProperty(accessor, "secret", {
      enumerable: true,
      get: () => "wallet-secret-sentinel-never-expose",
    });
    expect(() => new DemosAdapter(accessor)).toThrow(/secret.*stable data/);
  });

  it("constructs without initializing demosdk and exposes raw after initialize()", async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    const adapter = makeAdapter();
    expect(() => adapter.raw).toThrow(/not initialized/);
    expect(fetchMock).not.toHaveBeenCalled();

    await adapter.initialize();
    const raw = adapter.raw;
    expect(raw).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();

    await adapter.initialize();
    expect(adapter.raw).toBe(raw);

    vi.spyOn(raw, "connect").mockResolvedValue(undefined as never);
    await adapter.connect();
    expect(adapter.raw).toBe(raw);
  });

  it("coalesces concurrent initialize() and connect() calls without double initialization", async () => {
    const adapter = new DemosAdapter({
      rpc: RPC,
      secret: "wallet-secret-sentinel-never-expose",
      chainIdentity: "test-chain",
    });
    await Promise.all([adapter.initialize(), adapter.initialize()]);
    const raw = adapter.raw;
    const connectSpy = vi.spyOn(raw, "connect").mockResolvedValue(undefined as never);
    const walletSpy = vi.spyOn(raw, "connectWallet").mockResolvedValue(undefined as never);
    await Promise.all([adapter.connect(), adapter.connect()]);
    expect(connectSpy).toHaveBeenCalledOnce();
    expect(walletSpy).toHaveBeenCalledOnce();
    expect(adapter.raw).toBe(raw);
  });

  it("does not retain its config carrier or wallet secret in reflectable fields", async () => {
    const secret = "wallet-secret-sentinel-never-expose";
    const config = {
      rpc: RPC,
      secret,
      chainIdentity: "test-chain",
      writeJournal: createInMemoryDemosWriteJournal(),
    };
    const adapter = new DemosAdapter(config);
    await adapter.initialize();
    const raw = adapter.raw;
    vi.spyOn(raw, "connect").mockResolvedValue(undefined as never);
    const connectWallet = vi.spyOn(raw, "connectWallet")
      .mockResolvedValue(undefined as never);

    const reflectedBefore = Reflect.ownKeys(adapter).flatMap((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(adapter, key);
      return descriptor && "value" in descriptor ? [descriptor.value] : [];
    });
    expect(reflectedBefore).not.toContain(config);
    expect(reflectedBefore).not.toContain(secret);

    await adapter.connect();
    expect(connectWallet).toHaveBeenCalledOnce();
    expect(connectWallet).toHaveBeenCalledWith(secret);
    expect(Reflect.ownKeys(adapter)).not.toContain("demos");
    expect(Reflect.ownKeys(adapter)).not.toContain("pendingWalletSecret");
  });

  it("fails closed after wallet initialization fails and the secret is discarded", async () => {
    const adapter = new DemosAdapter({
      rpc: RPC,
      secret: "wallet-secret-sentinel-never-expose",
    });
    await adapter.initialize();
    const raw = adapter.raw;
    vi.spyOn(raw, "connect").mockResolvedValue(undefined as never);
    const connectWallet = vi.spyOn(raw, "connectWallet")
      .mockRejectedValueOnce(new Error("wallet initialization failed"));

    await expect(adapter.connect()).rejects.toThrow(/wallet initialization failed/);
    await expect(adapter.connect()).rejects.toThrow(/previously failed/);
    expect(connectWallet).toHaveBeenCalledOnce();
  });

  describe("chain identity pin", () => {
    const genesisHash = "a".repeat(64);
    const nodeIdentity = { chainId: "demos-test", genesisHash, genesisDataHash: "b".repeat(64) };

    async function identityAdapter(
      response: unknown = nodeIdentity,
      expectedIdentity?: DemosAdapterConfig["expectedIdentity"],
      servedHash = genesisHash,
      status = 200,
      chainIdentity?: string,
    ) {
      const writeJournal = createInMemoryDemosWriteJournal();
      const adapter = new DemosAdapter({ rpc: RPC, writeJournal, expectedIdentity, chainIdentity });
      await adapter.initialize();
      Object.assign(adapter, { connected: true });
      vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
      vi.spyOn(adapter.raw, "getBlockByNumber").mockResolvedValue({ number: 0, hash: servedHash } as never);
      const fetch = vi.fn(async (_url: unknown, options: RequestInit) => {
        const call = JSON.parse(String(options.body)).params[0];
        return call.message === "getChainIdentity"
          ? new Response(JSON.stringify(response), { status })
          : searchReply({ number: 0, hash: servedHash });
      });
      vi.stubGlobal("fetch", fetch);
      return { adapter, fetch, writeJournal };
    }

    it("resolves node identity without changing the journal key", async () => {
      const { adapter, fetch, writeJournal } = await identityAdapter({ result: 200, response: nodeIdentity }, nodeIdentity);
      await expect(adapter.getChainIdentityDetails()).resolves.toEqual({ ...nodeIdentity, source: "node-call" });
      await expect(adapter.getChainIdentity()).resolves.toBe(genesisHash);
      expect(JSON.parse(String(fetch.mock.calls[0]?.[1].body))).toEqual({
        method: "nodeCall", params: [{ message: "getChainIdentity", data: {} }],
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      const acquire = vi.spyOn(writeJournal, "acquire").mockRejectedValueOnce(new Error("journal unavailable"));
      await expect(adapter.anchorWriteOnce("listing-v1", { serviceId: "svc" })).rejects.toThrow("journal unavailable");
      expect(acquire).toHaveBeenCalledWith({ chainIdentity: genesisHash, wallet: "0xwriter" });
    });

    it.each([
      { genesisHash: "c".repeat(64) },
      { genesisHash, chainId: "another-chain" },
      { genesisHash, chainId: null },
    ])("refuses mismatched configured identity before effects: %j", async (expected) => {
      const { adapter, writeJournal } = await identityAdapter({ result: 200, response: nodeIdentity }, expected);
      const acquire = vi.spyOn(writeJournal, "acquire");
      const sign = vi.spyOn(adapter.raw.storagePrograms, "sign");
      const crypto = vi.spyOn((adapter.raw as unknown as Demos).crypto, "getIdentity");
      const broadcast = vi.spyOn(adapter.raw.tx, "broadcast");
      await expect(adapter.getChainIdentity()).rejects.toMatchObject({ code: "chain_identity_mismatch", category: "permanent" });
      await expect(adapter.sign(new Uint8Array([1]))).rejects.toMatchObject({ code: "chain_identity_mismatch" });
      await expect(adapter.anchorWriteOnce("listing-v1", { serviceId: "svc" })).rejects.toMatchObject({ code: "chain_identity_mismatch" });
      expect(acquire).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
      expect(crypto).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it("checks the existing chainIdentity setting against the node", async () => {
      const { adapter } = await identityAdapter({ result: 200, response: nodeIdentity }, undefined, genesisHash, 200, "wrong-genesis");
      await expect(adapter.getChainIdentity()).rejects.toMatchObject({ code: "chain_identity_mismatch" });
    });

    it("refuses a node identity inconsistent with its genesis", async () => {
      const { adapter } = await identityAdapter({ result: 200, response: nodeIdentity }, undefined, "c".repeat(64));
      await expect(adapter.getChainIdentity()).rejects.toMatchObject({ code: "chain_identity_mismatch" });
    });

    it("accepts a node whose genesis declares no chain id", async () => {
      const { adapter } = await identityAdapter({ result: 200, response: { ...nodeIdentity, chainId: null } }, { genesisHash, chainId: null });
      await expect(adapter.getChainIdentityDetails()).resolves.toMatchObject({ chainId: null, source: "node-call" });
    });

    it.each([0, 5])("accepts a non-negative safe integer chain id (%i) and keeps JSON types distinct", async (chainId) => {
      const { adapter } = await identityAdapter({ result: 200, response: { ...nodeIdentity, chainId } }, { genesisHash, chainId });
      await expect(adapter.getChainIdentityDetails()).resolves.toMatchObject({ chainId, source: "node-call" });
      const { adapter: textPin } = await identityAdapter(
        { result: 200, response: { ...nodeIdentity, chainId } },
        { genesisHash, chainId: String(chainId) },
      );
      await expect(textPin.getChainIdentityDetails()).rejects.toMatchObject({ code: "chain_identity_mismatch" });
      const { adapter: numPin } = await identityAdapter(
        { result: 200, response: { ...nodeIdentity, chainId: String(chainId) } },
        { genesisHash, chainId },
      );
      await expect(numPin.getChainIdentityDetails()).rejects.toMatchObject({ code: "chain_identity_mismatch" });
    });

    it.each([
      [200, { result: 400, response: "Unknown message: getChainIdentity" }],
      [200, { result: 404, response: "not found" }],
      [404, "not found"],
    ])("falls back only for an unsupported identity call: %s %j", async (status, response) => {
      const { adapter } = await identityAdapter(response, { genesisHash }, genesisHash, status);
      await expect(adapter.getChainIdentityDetails()).resolves.toEqual({
        chainId: null, genesisHash, genesisDataHash: null, source: "genesis-read",
      });
      await expect(adapter.getChainIdentity()).resolves.toBe(genesisHash);
    });

    it("accepts an identity reply with an extra key", async () => {
      const { adapter } = await identityAdapter({ result: 200, response: { ...nodeIdentity, unexpected: true } }, nodeIdentity);
      await expect(adapter.getChainIdentityDetails()).resolves.toEqual({ ...nodeIdentity, source: "node-call" });
    });

    it.each([{ genesisHash, chainId: "demos-test" }, { genesisHash, chainId: null }])(
      "refuses a pinned chain id when the node cannot report one: %j", async (expected) => {
        const { adapter } = await identityAdapter("not found", expected, genesisHash, 404);
        await expect(adapter.getChainIdentity()).rejects.toMatchObject({ code: "chain_identity_unavailable" });
        await expect(adapter.sign(new Uint8Array([1]))).rejects.toMatchObject({ code: "chain_identity_unavailable" });
      });

    it("refuses a wrong genesis during fallback", async () => {
      const { adapter } = await identityAdapter({ result: 404, response: "not found" }, { genesisHash: "c".repeat(64) });
      await expect(adapter.getChainIdentity()).rejects.toMatchObject({ code: "chain_identity_mismatch" });
    });

    it.each([
      [200, { result: 503, response: "not ready", extra: { reason: "state_not_ready" } }],
      [503, { result: 503, response: "Unknown message", extra: { reason: "state_not_ready" } }],
      [200, { result: 500, response: "lookup_failed" }],
      [500, { result: 400, response: "Unknown message" }],
    ])("preserves unavailable identity reads without fallback: %s %j", async (status, response) => {
      const { adapter, fetch } = await identityAdapter(response, undefined, genesisHash, status);
      await expect(adapter.getChainIdentity()).rejects.toMatchObject({ category: "transient" });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("retries readiness failures without caching a fallback", async () => {
      const { adapter, fetch } = await identityAdapter({ result: 200, response: nodeIdentity });
      fetch.mockResolvedValueOnce(searchReply(undefined));
      fetch.mockResolvedValueOnce(new Response(JSON.stringify({ result: 503, extra: { reason: "state_not_ready" } })));
      await expect(adapter.getChainIdentity()).rejects.toMatchObject({ code: "chain_identity_invalid" });
      await expect(adapter.getChainIdentity()).rejects.toMatchObject({ code: "state_not_ready", category: "transient" });
      await expect(adapter.getChainIdentity()).resolves.toBe(genesisHash);
    });

    it.each(["", " "])("takes the blank text chain id %j from a node, as before", async (chainId) => {
      const { adapter } = await identityAdapter({ result: 200, response: { ...nodeIdentity, chainId } });
      await expect(adapter.getChainIdentity()).resolves.toBe(genesisHash);
    });

    it.each([
      null, [], {}, { ...nodeIdentity, genesisHash: undefined },
      { ...nodeIdentity, genesisHash: 5 }, { ...nodeIdentity, genesisHash: " " },
      { ...nodeIdentity, chainId: -1 }, { ...nodeIdentity, chainId: 1.5 },
      { ...nodeIdentity, chainId: Number.MAX_SAFE_INTEGER + 1 },
      { ...nodeIdentity, chainId: true },
      { ...nodeIdentity, chainId: undefined },
      { ...nodeIdentity, genesisDataHash: [] }, { ...nodeIdentity, genesisDataHash: undefined },
    ])("refuses malformed identity replies: %j", async (response) => {
      const { adapter, fetch } = await identityAdapter({ result: 200, response });
      await expect(adapter.getChainIdentity()).rejects.toMatchObject({ code: "chain_identity_invalid" });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("does not fall back after a transport failure", async () => {
      const { adapter, fetch } = await identityAdapter();
      fetch.mockRejectedValueOnce(new Error("connection reset"));
      await expect(adapter.getChainIdentity()).rejects.toMatchObject({ category: "transient", cause: { message: "connection reset" } });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("bounds identity response bytes", async () => {
      const { adapter, fetch } = await identityAdapter();
      fetch.mockResolvedValueOnce(new Response("x".repeat(64 * 1024 + 1)));
      await expect(adapter.getChainIdentity()).rejects.toThrow(/maxResponseBytes/);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("times out an identity read", async () => {
      vi.useFakeTimers();
      try {
        const { adapter, fetch } = await identityAdapter();
        fetch.mockImplementationOnce(() => new Promise(() => {}));
        const rejected = expect(adapter.getChainIdentity()).rejects.toMatchObject({ category: "transient" });
        await vi.advanceTimersByTimeAsync(15_000);
        await rejected;
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
    });
  });

  it("uses the directly queryable genesis block as the journal chain identity", async () => {
    const adapter = new DemosAdapter({
      rpc: RPC,
      writeJournal: createInMemoryDemosWriteJournal(),
    });
    const fetch = vi.fn(async (_url: unknown, options: RequestInit) => {
      const call = JSON.parse(String(options.body)).params[0];
      return call.message === "getChainIdentity"
        ? new Response(JSON.stringify({ result: 400, response: "Unknown message" }))
        : searchReply({ number: 0, hash: "GENESIS-HASH", status: "confirmed" });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(adapter.getChainIdentity()).resolves.toBe("genesis-hash");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1].body)).params[0])
      .toEqual({ message: "getBlockByNumber", data: { blockNumber: 0 } });
  });

  it.each([200, 400])("derives the genesis identity from confirmed block one when block zero is not queryable: %s", async (result) => {
    const adapter = new DemosAdapter({ rpc: RPC });
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: 400, response: "Unknown message" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result, response: "error" })))
      .mockResolvedValueOnce(searchReply({
        number: 1, hash: "BLOCK-ONE", status: "confirmed",
        content: { previousHash: "GENESIS-PREDECESSOR" },
      }));
    vi.stubGlobal("fetch", fetch);
    await expect(adapter.getChainIdentity()).resolves.toBe("genesis-predecessor");
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1].body)).params[0].data).toEqual({ blockNumber: 0 });
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1].body)).params[0].data).toEqual({ blockNumber: 1 });
  });

  it("rejects an unauthenticated block-one genesis fallback", async () => {
    const adapter = new DemosAdapter({ rpc: RPC });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: 400, response: "Unknown message" })))
      .mockResolvedValueOnce(searchReply("error"))
      .mockResolvedValueOnce(searchReply({
        number: 1, hash: "BLOCK-ONE", status: "pending",
        content: { previousHash: "GENESIS-PREDECESSOR" },
      })));
    await expect(adapter.getChainIdentity()).rejects.toThrow(/no valid chain identity/);
  });

  it("refuses a write before preparation when no durable journal is configured", async () => {
    const adapter = new DemosAdapter({ rpc: RPC, chainIdentity: "test-chain" });
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
    const lookup = vi.spyOn(adapter, "resolveAnchorByName");
    const sign = vi.spyOn(adapter.raw.storagePrograms, "sign");
    const broadcast = vi.spyOn(adapter.raw.tx, "broadcast");

    await expect(
      adapter.anchorWriteOnce("listing-v1", { serviceId: "svc" }),
    ).rejects.toThrow(/durable writeJournal/);
    expect(lookup).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it("getAddress throws before connect", () => {
    const adapter = makeAdapter();
    expect(() => adapter.getAddress()).toThrow(/not connected/);
  });

  it("signs arbitrary binary bytes without demosdk UTF-8 coercion", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    const seed = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const publicKey = rawPublicKey(publicKeyFromSeed(seed));
    const privateKey = Buffer.concat([Buffer.from(seed), Buffer.from(publicKey)]);
    const crypto = (adapter.raw as unknown as {
      crypto: {
        getIdentity(algorithm: string): Promise<unknown>;
        sign(algorithm: string, bytes: Uint8Array): Promise<unknown>;
      };
    }).crypto;
    vi.spyOn(crypto, "getIdentity").mockResolvedValue({ privateKey, publicKey });
    const sdkSign = vi.spyOn(crypto, "sign");
    const bytes = Uint8Array.from([0xff, 0x00, 0x80, 0x61, 0xc3, 0x28]);

    const signature = await adapter.sign(bytes);

    expect(signature).toHaveLength(64);
    expect(ed25519Verify(bytes, signature, privateKeyFromSeed(seed))).toBe(true);
    expect(sdkSign).not.toHaveBeenCalled();
  });

  it("fails closed when the Demos private and public signing keys disagree", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    const seed = new Uint8Array(32).fill(7);
    const publicKey = rawPublicKey(publicKeyFromSeed(new Uint8Array(32).fill(8)));
    const crypto = (adapter.raw as unknown as {
      crypto: { getIdentity(algorithm: string): Promise<unknown> };
    }).crypto;
    vi.spyOn(crypto, "getIdentity").mockResolvedValue({
      privateKey: Buffer.concat([Buffer.from(seed), Buffer.from(publicKey)]),
      publicKey,
    });

    await expect(adapter.sign(new Uint8Array([1, 2, 3]))).rejects.toThrow(
      /does not match its public key/,
    );
  });

  it("substrate ops require a connection", async () => {
    const adapter = makeAdapter();
    await expect(adapter.anchor("dacs:test", { a: 1 })).rejects.toThrow(
      /not connected/,
    );
    await expect(
      adapter.anchorWriteOnce("dacs:test:immutable", { a: 1 }),
    ).rejects.toThrow(/not connected/);
    await expect(
      adapter.scanOwnAnchorsByNamePrefix("dacs:test:v"),
    ).rejects.toThrow(/not connected/);
    expect(() =>
      adapter.createAnchorHistoryPageFetcher("0xowner"),
    ).toThrow(/not connected/);
    await expect(adapter.sign(new Uint8Array())).rejects.toThrow(
      /not connected/,
    );
    await expect(
      adapter.proxyFetch({ url: "https://example.com" }),
    ).rejects.toThrow(/not connected/);
    await expect(adapter.resolveIdentity("ref")).rejects.toThrow(
      /not connected/,
    );
    await expect(
      adapter.findSubjectsByClaim("cci-web2:twitter:alice"),
    ).rejects.toThrow(/not connected/);
  });

  it("keeps Bearer credentials out of DAHR anchored request headers", async () => {
    const statusCredential = ["rk", "test", "StatusCredential456"].join("_");
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
    const status = vi.spyOn(adapter.raw, "nodeCall").mockResolvedValue({
      state: "included",
      blockNumber: 7,
    } as never);
    const transaction = vi.spyOn(adapter.raw, "getTxByHash").mockResolvedValue({
      hash: "0xdahr",
      status: "confirmed",
      blockNumber: 7,
    } as never);
    const block = vi.spyOn(adapter.raw, "getBlockByNumber").mockResolvedValue({
      number: 7,
      status: "confirmed",
      content: { ordered_transactions: ["0xdahr"] },
      validation_data: { signature: "bft" },
    } as never);
    const startProxy = vi.fn(async () => ({
      data: "ok",
      status: 200,
      responseHash: "a".repeat(64),
      txHash: "0xdahr",
      timestamp: 1,
    }));
    const stopProxy = vi.fn(async () => undefined);
    vi.spyOn((adapter.raw as never as { web2: { createDahr(): Promise<unknown> } }).web2,
      "createDahr").mockResolvedValue({ startProxy, stopProxy });

    await adapter.proxyFetch({
      url: "https://api.stripe.com/v1/payment_intents/pi_test",
      headers: { Authorization: `Bearer ${statusCredential}`, Accept: "json" },
    });

    expect(startProxy).toHaveBeenCalledWith({
      url: "https://api.stripe.com/v1/payment_intents/pi_test",
      method: "GET",
      options: {
        headers: { Accept: "json" },
        authorization: statusCredential,
      },
    });
    expect(status).toHaveBeenCalledWith("getTransactionStatus", { hash: "0xdahr" });
    expect(transaction).toHaveBeenCalledWith("0xdahr");
    expect(block).toHaveBeenCalledWith(7);
    expect(stopProxy).toHaveBeenCalledOnce();
  });

  it("rejects a DAHR response whose anchor transaction failed", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
    vi.spyOn(adapter.raw, "nodeCall").mockResolvedValue({
      state: "failed",
      blockNumber: 8,
    } as never);
    vi.spyOn(adapter.raw, "getTxByHash").mockResolvedValue({
      hash: "0xdahr-failed",
      status: "failed",
      blockNumber: 8,
    } as never);
    const stopProxy = vi.fn(async () => undefined);
    vi.spyOn((adapter.raw as never as { web2: { createDahr(): Promise<unknown> } }).web2,
      "createDahr").mockResolvedValue({
        startProxy: async () => ({
          data: "error",
          status: 502,
          responseHash: "b".repeat(64),
          txHash: "0xdahr-failed",
          timestamp: 2,
        }),
        stopProxy,
      });

    await expect(
      adapter.proxyFetch({ url: "https://example.com/status" }),
    ).rejects.toThrow(/DAHR anchor transaction 0xdahr-failed failed on chain/);
    expect(stopProxy).toHaveBeenCalledOnce();
  });

  it("resolves a primary Demos agent DID from its self-certifying key", async () => {
    const adapter = makeAdapter();
    Object.assign(adapter, { connected: true });
    const registryLookup = vi.spyOn(Identities.prototype, "getIdentities");
    const publicKey = "ab".repeat(32);
    const ref = `did:demos:agent:${publicKey}`;

    await expect(adapter.resolveIdentity(ref)).resolves.toEqual({
      ref,
      boundTo: ref,
      raw: {
        profile: "demos-primary-self-certifying:v1",
        publicKey,
      },
    });
    expect(registryLookup).not.toHaveBeenCalled();
  });

  it("retains GCR resolution for identities that are not self-certifying", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    const raw = { result: 200, response: { web2: {} } };
    const registryLookup = vi.spyOn(Identities.prototype, "getIdentities")
      .mockResolvedValue(raw as never);

    await expect(adapter.resolveIdentity("legacy-demos-address")).resolves.toEqual({
      ref: "legacy-demos-address",
      boundTo: "legacy-demos-address",
      raw,
    });
    expect(registryLookup).toHaveBeenCalledWith(
      adapter.raw,
      "getIdentities",
      "legacy-demos-address",
    );
  });

  it("bounds decoded GCR responses at the Demos adapter boundary", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(Identities.prototype, "getIdentities").mockResolvedValue({
      response: {
        web2: {
          github: new Array(
            DEMOS_CCI_RESPONSE_LIMITS.maxArrayLength + 1,
          ).fill("alice"),
        },
      },
    } as never);

    await expect(adapter.resolveIdentity("subject")).rejects.toThrow(
      /maxArrayLength/,
    );
  });

  it("reverse-resolves canonical CCI web2 and chain/subchain wallet refs", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    const web2 = vi.spyOn(Identities.prototype, "getDemosIdsByWeb2Identity")
      .mockResolvedValue([{ pubkey: "subject-a" }, {}, { pubkey: "subject-b" }] as never);
    const wallet = vi.spyOn(Identities.prototype, "getDemosIdsByWeb3Identity")
      .mockResolvedValue([{ pubkey: "subject-c" }] as never);

    await expect(
      adapter.findSubjectsByClaim("cci-web2:twitter:alice"),
    ).resolves.toEqual(["subject-a", "subject-b"]);
    expect(web2).toHaveBeenCalledWith(adapter.raw, "twitter", "alice");

    await expect(
      adapter.findSubjectsByClaim(
        `cci-xm:evm:base-sepolia:0x${"11".repeat(20)}`,
      ),
    ).resolves.toEqual(["subject-c"]);
    expect(wallet).toHaveBeenCalledWith(
      adapter.raw,
      "evm.base-sepolia",
      `0x${"11".repeat(20)}`,
    );
  });

  it("fails closed when the current Demos SDK lacks a reverse resolver", async () => {
    const adapter = makeAdapter();
    Object.assign(adapter, { connected: true });

    await expect(
      adapter.findSubjectsByClaim("domain:alice.example"),
    ).rejects.toThrow(/domain reverse lookup is not exposed/);
    await expect(
      adapter.findSubjectsByClaim(`cci-nomis:0x${"11".repeat(20)}`),
    ).rejects.toThrow(/not a reverse-resolvable/);
  });

  it("refuses a domain claim before calling the web2 reverse lookup (#339)", async () => {
    const adapter = makeAdapter();
    Object.assign(adapter, { connected: true });
    const web2 = vi.spyOn(Identities.prototype, "getDemosIdsByWeb2Identity");

    await expect(
      adapter.findSubjectsByClaim("domain:alice.example"),
    ).rejects.toThrow(/domain reverse lookup is not exposed/);
    expect(web2).not.toHaveBeenCalled();
  });

  it("accepts network and address info shapes without an index signature (#339)", async () => {
    // demosdk's own methods: concrete under the locked 4.0.17 and under
    // 4.0.18, which CI also typechecks against.
    const real: Pick<DemosRawClient, "getNetworkInfo" | "getAddressInfo"> =
      {} as Pick<Demos, "getNetworkInfo" | "getAddressInfo">;
    void real;
    // Subsets of 4.0.18's interfaces (AddressInfo omits assignedTxs and
    // identities), with no index signature like the originals.
    interface StubForkStatus {
      activationHeight: number | null;
      activated: boolean;
      currentHeight: number;
    }
    interface StubNetworkInfo {
      forks: { osDenomination: StubForkStatus; signatureDomain?: StubForkStatus };
      chainId?: number | null;
    }
    interface StubAddressInfo {
      pubkey: string;
      nonce: number;
      balance: bigint;
    }
    const network: StubNetworkInfo = {
      forks: {
        osDenomination: { activationHeight: 10, activated: true, currentHeight: 12 },
      },
      chainId: null,
    };
    const account: StubAddressInfo = { pubkey: "ab".repeat(32), nonce: 3, balance: 7n };
    const getNetworkInfo: DemosRawClient["getNetworkInfo"] =
      async (): Promise<StubNetworkInfo | null> => network;
    const getAddressInfo: DemosRawClient["getAddressInfo"] =
      async (): Promise<StubAddressInfo | null> => account;

    await expect(getNetworkInfo()).resolves.toBe(network);
    await expect(getAddressInfo(account.pubkey)).resolves.toBe(account);
  });

  it("anchorWriteOnce returns only an exact existing envelope", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
    vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({
      status: "present",
      address: "stor-existing",
    });
    vi.spyOn(adapter, "readAnchor").mockResolvedValue({
      serviceId: "svc",
      description: "original",
      signature: "old-signature",
    });

    await expect(
      adapter.anchorWriteOnce("listing-v1", {
        serviceId: "svc",
        description: "original",
        signature: "old-signature",
      }),
    ).resolves.toEqual({ address: "stor-existing" });
    await expect(
      adapter.anchorWriteOnce("listing-v1", {
        serviceId: "svc",
        description: "original",
        signature: "retry-signature",
      }),
    ).rejects.toThrow(/different exact content/);
    await expect(
      adapter.anchorWriteOnce("listing-v1", {
        serviceId: "svc",
        description: "changed",
        signature: "new-signature",
      }),
    ).rejects.toThrow(/different exact content/);
  });

  it("anchorWriteOnce fails closed on indeterminate owner-bound lookup", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
    vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({
      status: "indeterminate",
      reason: "candidate unreadable",
    });
    const read = vi.spyOn(adapter, "readAnchor");

    await expect(
      adapter.anchorWriteOnce("listing-v1", { serviceId: "svc" }),
    ).rejects.toThrow(/indeterminate/);
    expect(read).not.toHaveBeenCalled();
  });

  it("anchorWriteOnce compares requested descriptive metadata on retry", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
    vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({
      status: "present",
      address: "stor-existing",
    });
    const readMetadata = vi.spyOn(
      adapter.raw.storagePrograms,
      "read",
    ).mockResolvedValue({
      success: true,
      data: { serviceId: "svc" },
      metadata: { logicalAddress: "dacs1:seller:svc:v1", source: "catalog" },
    } as never);

    await expect(
      adapter.anchorWriteOnce(
        "listing-v1",
        { serviceId: "svc" },
        {
          metadata: {
            source: "catalog",
            logicalAddress: "dacs1:seller:svc:v1",
          },
        },
      ),
    ).resolves.toEqual({ address: "stor-existing" });

    await expect(
      adapter.anchorWriteOnce(
        "listing-v1",
        { serviceId: "svc" },
        { metadata: { logicalAddress: "dacs1:seller:svc:v2" } },
      ),
    ).rejects.toThrow(/different descriptive metadata/);

    readMetadata.mockResolvedValueOnce({
      success: true,
      data: { serviceId: "svc" },
      metadata: null,
    } as never);
    await expect(
      adapter.anchorWriteOnce(
        "listing-v1",
        { serviceId: "svc" },
        { metadata: { logicalAddress: "dacs1:seller:svc:v1" } },
      ),
    ).rejects.toThrow(/different descriptive metadata/);

    readMetadata.mockResolvedValueOnce({
      success: true,
      data: { serviceId: "svc" },
      metadata: [],
    } as never);
    await expect(
      adapter.anchorWriteOnce(
        "listing-v1",
        { serviceId: "svc" },
        { metadata: { logicalAddress: "dacs1:seller:svc:v1" } },
      ),
    ).rejects.toThrow(/malformed metadata/);
  });

  it("anchorWriteOnce rejects array metadata at the runtime boundary", async () => {
    const adapter = makeAdapter();
    Object.assign(adapter, { connected: true });
    await expect(
      adapter.anchorWriteOnce(
        "listing-v1",
        { serviceId: "svc" },
        { metadata: [] as unknown as Record<string, unknown> },
      ),
    ).rejects.toThrow(/metadata must be a JSON object/);
  });

  it("serializes concurrent immutable publication through the full adapter seam", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
    const resolve = vi.spyOn(adapter, "resolveAnchorByName").mockResolvedValue({
      status: "present",
      address: "stor-existing",
    });

    let releaseFirstRead!: () => void;
    const firstReadBlocked = new Promise<Record<string, unknown>>(
      (resolveRead) => {
        releaseFirstRead = () =>
          resolveRead({ serviceId: "svc", signature: "old-signature" });
      },
    );
    vi.spyOn(adapter, "readAnchor")
      .mockReturnValueOnce(firstReadBlocked)
      .mockResolvedValue({ serviceId: "svc", signature: "old-signature" });

    const first = adapter.anchorWriteOnce("listing-v1", {
      serviceId: "svc",
      signature: "old-signature",
    });
    const second = adapter.anchorWriteOnce("listing-v1", {
      serviceId: "svc",
      signature: "old-signature",
    });

    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    releaseFirstRead();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { address: "stor-existing" },
      { address: "stor-existing" },
    ]);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("creates only, then waits for authenticated canonical native readback", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    const owner = SIGNER.address;
    const name = "listing-v1";
    const value = { serviceId: "svc", signature: "sig" };
    const address = StorageProgram.deriveStorageAddress(owner, name, 1, "");

    vi.spyOn(adapter.raw, "getAddress").mockReturnValue(owner);
    vi.spyOn(
      adapter as unknown as { nextAnchorNonce(): Promise<number> },
      "nextAnchorNonce",
    ).mockResolvedValue(1);
    vi.spyOn(adapter, "resolveAnchorByName")
      .mockResolvedValueOnce({ status: "absent" })
      .mockResolvedValueOnce({ status: "present", address });
    vi.spyOn(adapter.raw, "getAddressNonce").mockResolvedValue(1);
    vi.spyOn(adapter.raw, "nodeCall").mockResolvedValue({
      state: "included",
      blockNumber: 42,
    } as never);
    fundDemosWallet(adapter.raw);
    vi.spyOn(adapter.raw, "getTxByHash").mockResolvedValue({
      status: "confirmed",
      hash: "tx-create",
      blockNumber: 42,
    } as never);
    vi.spyOn(adapter.raw, "getBlockByNumber").mockResolvedValue({
      number: 42,
      hash: "block-42",
      status: "confirmed",
      content: { timestamp: 120, ordered_transactions: ["tx-create"] },
      validation_data: { signatures: ["validator-test-signature"] },
    } as never);
    vi.spyOn(adapter.raw.storagePrograms, "read").mockResolvedValue({
      success: true,
      storageAddress: address,
      owner,
      programName: name,
      data: value,
      metadata: { logicalAddress: "dacs1:seller:svc:v1" },
    } as never);
    const sign = vi.spyOn(adapter.raw.storagePrograms, "sign").mockImplementation(
      async (payload: unknown) => {
        const write = payload as Record<string, unknown>;
        return {
          hash: "tx-create",
          content: {
            type: "storageProgram",
            from: owner,
            to: write.storageAddress,
            nonce: 1,
            data: ["storageProgram", write],
          },
          signature: SIGNER.signHash("tx-create"),
        } as never;
      },
    );
    vi.spyOn(adapter.raw.tx, "confirm").mockImplementation(
      async (payload: unknown) => payload as never,
    );
    vi.spyOn(adapter.raw, "broadcastAndWait").mockResolvedValue({
      broadcast: nodeBroadcastAnswer("tx-create"),
      status: { state: "included", blockNumber: 42 },
    } as never);
    const progress: Array<{ state: string; timings: { elapsedMs: number } }> = [];

    await expect(
      adapter.anchorWriteOnce(name, value, {
        timeoutMs: 20,
        pollMs: 0,
        metadata: { logicalAddress: "dacs1:seller:svc:v1" },
        onProgress: (receipt) => progress.push({
          state: receipt.state,
          timings: { elapsedMs: receipt.timings.elapsedMs },
        }),
      }),
    ).resolves.toMatchObject({
      address,
      txRef: "tx-create",
      demosEvidence: {
        transactionRef: "tx-create",
        blockHash: "block-42",
        blockTimestamp: 120_000,
        nativeAddress: address,
      },
    });
    expect(sign).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { logicalAddress: "dacs1:seller:svc:v1" },
      }),
      { nonce: 1 },
    );
    expect(progress.at(-1)).toMatchObject({
      state: "read-visible",
      timings: { elapsedMs: expect.any(Number) },
    });
  });

  it("serializes two adapter instances sharing a wallet and rejects different content", async () => {
    const sharedJournal = createInMemoryDemosWriteJournal();
    const adapters = [
      makeAdapter(sharedJournal),
      makeAdapter(sharedJournal),
    ];
    const owner = SIGNER.address;
    const name = "listing-v1";
    const address = StorageProgram.deriveStorageAddress(owner, name, 1, "");
    let winner: Record<string, unknown> | null = null;

    const resolveByName = async () =>
      winner
        ? { status: "present" as const, address }
        : { status: "absent" as const };
    const broadcast = async (validity: unknown) => {
      const candidate = (
        validity as {
          content: { data: [string, { data: Record<string, unknown> }] };
        }
      ).content.data[1].data;
      if (!winner) {
        winner = candidate;
        return nodeBroadcastAnswer("tx-winner");
      }
      throw new Error("nonce already consumed by concurrent publisher");
    };

    for (const adapter of adapters) {
      await adapter.initialize();
      Object.assign(adapter, { connected: true });
      vi.spyOn(adapter.raw, "getAddress").mockReturnValue(owner);
      vi.spyOn(
        adapter as unknown as { nextAnchorNonce(): Promise<number> },
        "nextAnchorNonce",
      ).mockResolvedValue(1);
      vi.spyOn(adapter, "resolveAnchorByName").mockImplementation(
        resolveByName,
      );
      vi.spyOn(adapter, "readAnchor").mockImplementation(async () => winner);
      vi.spyOn(adapter.raw.storagePrograms, "read").mockImplementation(
        async () => ({
          success: true,
          storageAddress: address,
          owner,
          programName: name,
          data: winner,
        }) as never,
      );
      vi.spyOn(adapter.raw, "getAddressNonce").mockResolvedValue(1);
      vi.spyOn(adapter.raw, "nodeCall").mockResolvedValue({
        state: "included",
        blockNumber: 42,
      } as never);
      fundDemosWallet(adapter.raw);
      vi.spyOn(adapter.raw, "getTxByHash").mockResolvedValue({
        status: "confirmed",
        hash: "tx-winner",
        blockNumber: 42,
      } as never);
      vi.spyOn(adapter.raw, "getBlockByNumber").mockResolvedValue({
        number: 42,
        hash: "block-42",
        status: "confirmed",
        content: { timestamp: 120, ordered_transactions: ["tx-winner"] },
        validation_data: { signatures: ["validator-test-signature"] },
      } as never);
      vi.spyOn(adapter.raw.storagePrograms, "sign").mockImplementation(
        async (payload: unknown) => {
          const write = payload as Record<string, unknown>;
          return {
            hash: "tx-winner",
            content: {
              type: "storageProgram",
              from: owner,
              to: write.storageAddress,
              nonce: 1,
              data: ["storageProgram", write],
            },
            signature: SIGNER.signHash("tx-winner"),
          } as never;
        },
      );
      vi.spyOn(adapter.raw.tx, "confirm").mockImplementation(
        async (payload: unknown) => payload as never,
      );
      vi.spyOn(adapter.raw.tx, "broadcast").mockImplementation(
        broadcast as never,
      );
    }

    const results = await Promise.allSettled([
      adapters[0]!.anchorWriteOnce(
        name,
        { serviceId: "svc", description: "first", signature: "sig-a" },
        { timeoutMs: 50, pollMs: 0 },
      ),
      adapters[1]!.anchorWriteOnce(
        name,
        { serviceId: "svc", description: "second", signature: "sig-b" },
        { timeoutMs: 50, pollMs: 0 },
      ),
    ]);

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({
        message: expect.stringMatching(/different exact content/),
      }),
    });
    expect(
      adapters.reduce(
        (count, adapter) =>
          count + vi.mocked(adapter.raw.tx.broadcast).mock.calls.length,
        0,
      ),
    ).toBe(1);
  });

  it("preserves lookup failure as indeterminate instead of false absence", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("RPC connection reset")),
    );

    await expect(
      adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v"),
    ).resolves.toEqual({
      status: "indeterminate",
      reason: expect.stringMatching(/RPC connection reset/),
    });
    await expect(
      adapter.resolveAnchorByName("listing-v1", "0xWriter"),
    ).resolves.toEqual({
      status: "indeterminate",
      reason: expect.stringMatching(/RPC connection reset/),
    });
  });

  describe("name-index lookup read-back name", () => {
    const INDEXED = "dacs3%3Acommit%3A01M5Y3MEF9CHTJS67KDBTMB140";
    const lookupAdapter = async (
      rows: Array<{ address: string; owner: string; readName?: string }>,
    ) => {
      const adapter = makeAdapter();
      await adapter.initialize();
      Object.assign(adapter, { connected: true });
      vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(async () => searchReply(
          rows.map((row) => ({
            storageAddress: row.address,
            programName: INDEXED,
          })),
        )),
      );
      vi.spyOn(adapter.raw.storagePrograms, "read").mockImplementation(
        async (address: string) => {
          const row = rows.find((item) => item.address === address)!;
          return {
            success: true,
            owner: row.owner,
            ...(row.readName === undefined ? {} : { programName: row.readName }),
            data: { value: 1 },
          } as never;
        },
      );
      return adapter;
    };
    const NAME = "dacs3:commit:01M5Y3MEF9CHTJS67KDBTMB140";

    it("resolves an owned row whose read-back name matches", async () => {
      const adapter = await lookupAdapter([
        { address: "stor-mine", owner: "0xWriter", readName: INDEXED },
      ]);
      await expect(adapter.resolveAnchorByName(NAME, "0xWriter")).resolves
        .toEqual({ status: "present", address: "stor-mine" });
    });

    it("is indeterminate when an owned row reads back under another name", async () => {
      const adapter = await lookupAdapter([
        {
          address: "stor-other",
          owner: "0xWriter",
          readName: "dacs4%3Apayment%3Aother",
        },
      ]);
      await expect(adapter.resolveAnchorByName(NAME, "0xWriter")).resolves
        .toEqual({
          status: "indeterminate",
          reason: expect.stringMatching(/read back a different program name/),
        });
    });

    it("is indeterminate when an owned row reads back without a program name", async () => {
      const adapter = await lookupAdapter([
        { address: "stor-mine", owner: "0xWriter" },
      ]);
      await expect(adapter.resolveAnchorByName(NAME, "0xWriter")).resolves
        .toEqual({
          status: "indeterminate",
          reason: expect.stringMatching(/read back a different program name/),
        });
    });

    it("is indeterminate when a foreign row reads back under another name", async () => {
      const adapter = await lookupAdapter([
        { address: "stor-mine", owner: "0xWriter", readName: INDEXED },
        {
          address: "stor-foreign",
          owner: "0xOther",
          readName: "dacs4%3Apayment%3Aother",
        },
      ]);
      await expect(adapter.resolveAnchorByName(NAME, "0xWriter")).resolves
        .toEqual({
          status: "indeterminate",
          reason: expect.stringMatching(/read back a different program name/),
        });
    });

    it("is absent when only foreign rows read back under the indexed name", async () => {
      const adapter = await lookupAdapter([
        { address: "stor-a", owner: "0xOther", readName: INDEXED },
        { address: "stor-b", owner: "0xThird", readName: INDEXED },
      ]);
      await expect(adapter.resolveAnchorByName(NAME, "0xWriter")).resolves
        .toEqual({ status: "absent" });
    });

    it("does not sign or broadcast a mutable write to a program read back under another name", async () => {
      const adapter = await lookupAdapter([
        {
          address: "stor-other",
          owner: "0xWriter",
          readName: "dacs4%3Apayment%3Aother",
        },
      ]);
      const sign = vi.spyOn(adapter.raw.storagePrograms, "sign");
      const broadcast = vi.spyOn(adapter.raw.tx, "broadcast");

      await expect(adapter.anchorAndWait(NAME, { value: 1 }, {
        completion: "included",
        timeoutMs: 1_000,
        pollMs: 1,
      })).rejects.toMatchObject({ code: "read-failed" });
      expect(sign).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });
  });

  it("scans the exact prefix and returns only readable anchors owned by this writer", async () => {
    const adapter = makeAdapter();
    await adapter.initialize();
    Object.assign(adapter, { connected: true });
    vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => searchReply([
        {
          storageAddress: "stor-mine",
          programName: "listing-prefix-v1",
        },
        {
          storageAddress: "stor-other",
          programName: "listing-prefix-v1",
        },
        {
          storageAddress: "stor-substring",
          programName: "not-listing-prefix-v1",
        },
      ])),
    );
    vi.spyOn(adapter.raw.storagePrograms, "read").mockImplementation(
      async (address: string) =>
        ({
          success: true,
          owner: address === "stor-mine" ? "0xWriter" : "0xOther",
          programName:
            address === "stor-substring"
              ? "not-listing-prefix-v1"
              : "listing-prefix-v1",
          data: { listingVersion: 1 },
        }) as never,
    );

    await expect(
      adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v"),
    ).resolves.toEqual({
      status: "ok",
      anchors: [
        {
          address: "stor-mine",
          programName: "listing-prefix-v1",
          value: { listingVersion: 1 },
        },
      ],
    });
  });

  describe("storage-program search reply bounds", () => {
    const connectedAdapter = async () => {
      const adapter = makeAdapter();
      await adapter.initialize();
      Object.assign(adapter, { connected: true });
      vi.spyOn(adapter.raw, "getAddress").mockReturnValue("0xWriter");
      return adapter;
    };

    it("stops reading a search reply that streams past the byte limit", async () => {
      const adapter = await connectedAdapter();
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async () =>
        new Response(JSON.stringify({
          result: 200,
          response: [],
          padding: "a".repeat(STORAGE_SEARCH_MAX_RESPONSE_BYTES),
        }))));

      await expect(adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v"))
        .resolves.toEqual({
          status: "indeterminate",
          reason: expect.stringMatching(/exceeds maxResponseBytes/),
        });
    });

    it("rejects a search reply whose declared length exceeds the byte limit", async () => {
      const adapter = await connectedAdapter();
      const cancel = vi.fn();
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async () =>
        new Response(new ReadableStream({ cancel }), {
          headers: {
            "content-length": String(STORAGE_SEARCH_MAX_RESPONSE_BYTES + 1),
          },
        })));

      await expect(adapter.resolveAnchorByName("listing-v1", "0xWriter"))
        .resolves.toEqual({
          status: "indeterminate",
          reason: expect.stringMatching(/exceeds maxResponseBytes/),
        });
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("fails a search that exceeds its deadline with a timeout error", async () => {
      const adapter = await connectedAdapter();
      vi.useFakeTimers();
      try {
        vi.stubGlobal("fetch", vi.fn().mockImplementation(
          () => new Promise<Response>(() => undefined),
        ));
        const scan = adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v");
        await vi.advanceTimersByTimeAsync(STORAGE_SEARCH_TIMEOUT_MS);

        await expect(scan).resolves.toEqual({
          status: "indeterminate",
          reason: expect.stringMatching(/timed out/),
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("refuses a search page larger than the requested page size", async () => {
      const adapter = await connectedAdapter();
      const oversizedPage = Array.from(
        { length: STORAGE_SEARCH_PAGE_SIZE + 1 },
        (_, index) => ({
          storageAddress: `stor-${index}`,
          programName: "listing-prefix-v1",
        }),
      );
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async () =>
        searchReply(oversizedPage)));

      await expect(adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v"))
        .resolves.toEqual({
          status: "indeterminate",
          reason: expect.stringMatching(/more items than requested/),
        });
    });
  });

  describe("keyless scan for an explicit owner", () => {
    const OWNER = "ab".repeat(32);
    const OPTIONS = { expectedOwner: `0x${OWNER}`, maxCandidates: 3 };
    const candidate = (index: number) => ({
      storageAddress: `stor-${index}`,
      programName: `listing-prefix-v${index}`,
    });
    const program = (address: string, owner = OWNER.toUpperCase()) =>
      new Response(JSON.stringify({
        success: true,
        owner,
        programName: `listing-prefix-v${address.slice("stor-".length)}`,
        data: { listingVersion: 1 },
      }));
    // A node answering the search with `page` and each GET through `read`; it records every request.
    const node = (
      page: unknown[],
      read: (address: string) => Promise<Response> = async (address) => program(address),
    ) => {
      const requests: { url: string; init: RequestInit }[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
        requests.push({ url, init });
        return init.method === "POST"
          ? searchReply(page)
          : read(decodeURIComponent(url.slice(`${RPC}/storage-program/`.length)));
      }));
      return requests;
    };

    it("scans without a connection or wallet and keeps only candidates of the given owner, whatever their 0x and hex case", async () => {
      const adapter = new DemosAdapter({ rpc: RPC });
      expect(() => adapter.raw).toThrow(/not initialized/);
      const requests = node([candidate(1), candidate(2)], async (address) =>
        program(address, address === "stor-1" ? OWNER.toUpperCase() : "cd".repeat(32)));

      await expect(adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v", OPTIONS))
        .resolves.toEqual({
          status: "ok",
          anchors: [{ address: "stor-1", programName: "listing-prefix-v1", value: { listingVersion: 1 } }],
        });
      expect(() => adapter.raw).toThrow(/not initialized/);
      const search = JSON.parse(String(requests[0]!.init.body)).params[0].data;
      expect(search).toEqual({ query: "listing-prefix-v", options: { exactMatch: false, limit: 4, offset: 0 } });
      expect(requests.map(({ url, init }) => `${init.method} ${url}`)).toEqual([
        `POST ${RPC}`, `GET ${RPC}/storage-program/stor-1`, `GET ${RPC}/storage-program/stor-2`,
      ]);
    });

    it("is indeterminate when the search page holds one candidate more than the bound, before any candidate is read", async () => {
      const adapter = new DemosAdapter({ rpc: RPC });
      const requests = node([1, 2, 3, 4].map(candidate));

      await expect(adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v", OPTIONS))
        .resolves.toEqual({ status: "indeterminate", reason: expect.stringMatching(/more than 3 candidates/) });
      expect(requests).toHaveLength(1);
    });

    it("is indeterminate when a candidate read answers after its deadline", async () => {
      const adapter = new DemosAdapter({ rpc: RPC });
      vi.useFakeTimers();
      try {
        node([candidate(1)], () => new Promise<Response>(() => undefined));
        const scan = adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v", OPTIONS);
        await vi.advanceTimersByTimeAsync(STORAGE_SEARCH_TIMEOUT_MS);

        await expect(scan).resolves.toEqual({ status: "indeterminate", reason: expect.stringMatching(/storage-program read timed out/) });
      } finally {
        vi.useRealTimers();
      }
    });

    it("is indeterminate when a candidate read is larger than the byte limit", async () => {
      const adapter = new DemosAdapter({ rpc: RPC });
      node([candidate(1)], async () => new Response(JSON.stringify({
        success: true, owner: OWNER, programName: "listing-prefix-v1", data: { padding: "a".repeat(STORAGE_SEARCH_MAX_RESPONSE_BYTES) },
      })));

      await expect(adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v", OPTIONS))
        .resolves.toEqual({ status: "indeterminate", reason: expect.stringMatching(/exceeds maxResponseBytes/) });
    });

    it("refuses redirects on the search and every candidate read, so a redirected read is indeterminate", async () => {
      const adapter = new DemosAdapter({ rpc: RPC });
      // A node whose candidate read redirects: fetch follows it unless the request refuses redirects.
      const requests = node([candidate(1)], async () => {
        if (requests.at(-1)!.init.redirect === "error") throw new TypeError("fetch failed: redirect");
        return program("stor-1");
      });

      await expect(adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v", OPTIONS))
        .resolves.toEqual({ status: "indeterminate", reason: expect.stringMatching(/redirect/) });
      expect(requests.map(({ init }) => init.redirect)).toEqual(["error", "error"]);
    });

    it("is indeterminate for an unreadable candidate or an owned candidate without object data", async () => {
      const adapter = new DemosAdapter({ rpc: RPC });
      node([candidate(1)], async () => new Response("{}", { status: 404 }));
      await expect(adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v", OPTIONS))
        .resolves.toEqual({ status: "indeterminate", reason: expect.stringMatching(/HTTP 404/) });

      node([candidate(1)], async () => new Response(JSON.stringify({ success: true, owner: OWNER, programName: "listing-prefix-v1", data: [] })));
      await expect(adapter.scanOwnAnchorsByNamePrefix("listing-prefix-v", OPTIONS))
        .resolves.toEqual({ status: "indeterminate", reason: expect.stringMatching(/malformed metadata\/data/) });
    });
  });

  describe("isMissingDemosdkError", () => {
    it("matches missing @kynesyslabs/demosdk targets and propagates nested/transitive errors untouched", () => {
      const missingPkg = Object.assign(
        new Error("Cannot find package '@kynesyslabs/demosdk' imported from /app/dist/substrate/DemosAdapter.js"),
        { code: "ERR_MODULE_NOT_FOUND" },
      );
      const missingSubpath = Object.assign(
        new Error("Cannot find module '@kynesyslabs/demosdk/websdk'\nRequire stack:\n- /app/dist/substrate/DemosAdapter.js"),
        { code: "MODULE_NOT_FOUND" },
      );
      const unexported = Object.assign(
        new Error("Package subpath './websdk' is not defined by \"exports\" in /app/node_modules/@kynesyslabs/demosdk/package.json imported from /app/a.js"),
        { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
      );
      const transitiveMissing = Object.assign(
        new Error("Cannot find package 'some-other-pkg' imported from /app/node_modules/@kynesyslabs/demosdk/build/websdk/index.js"),
        { code: "ERR_MODULE_NOT_FOUND" },
      );
      const transitiveCjs = Object.assign(
        new Error("Cannot find module 'some-other-pkg'\nRequire stack:\n- /app/node_modules/@kynesyslabs/demosdk/build/websdk/index.js"),
        { code: "MODULE_NOT_FOUND" },
      );
      const transitiveUnexported = Object.assign(
        new Error("Package subpath './x' is not defined by \"exports\" in /app/node_modules/other-pkg/package.json imported from /app/node_modules/@kynesyslabs/demosdk/index.js"),
        { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
      );
      const nestedUnexported = Object.assign(
        new Error("Package subpath './x' is not defined by \"exports\" in /app/node_modules/@kynesyslabs/demosdk/node_modules/other-pkg/package.json imported from /app/node_modules/@kynesyslabs/demosdk/index.js"),
        { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
      );
      const nestedMissing = Object.assign(
        new Error("Cannot find module '/app/node_modules/@kynesyslabs/demosdk/node_modules/other-pkg/index.js' imported from /app/node_modules/@kynesyslabs/demosdk/index.js"),
        { code: "ERR_MODULE_NOT_FOUND" },
      );
      const siblingPkg = Object.assign(
        new Error("Cannot find package '@kynesyslabs/demosdk-extra' imported from /app/dist/a.js"),
        { code: "ERR_MODULE_NOT_FOUND" },
      );

      expect(isMissingDemosdkError(missingPkg)).toBe(true);
      expect(isMissingDemosdkError(missingSubpath)).toBe(true);
      expect(isMissingDemosdkError(unexported)).toBe(true);
      expect(isMissingDemosdkError(transitiveMissing)).toBe(false);
      expect(isMissingDemosdkError(transitiveCjs)).toBe(false);
      expect(isMissingDemosdkError(transitiveUnexported)).toBe(false);
      expect(isMissingDemosdkError(nestedUnexported)).toBe(false);
      expect(isMissingDemosdkError(nestedMissing)).toBe(false);
      expect(isMissingDemosdkError(siblingPkg)).toBe(false);

      const wrapped = normalizeDemosdkLoadError("@kynesyslabs/demosdk/websdk", missingPkg);
      expect(wrapped).toBeInstanceOf(DemosSdkUnavailableError);
      expect((wrapped as Error).cause).toBe(missingPkg);

      expect(normalizeDemosdkLoadError("@kynesyslabs/demosdk/websdk", nestedUnexported)).toBe(nestedUnexported);
      expect(normalizeDemosdkLoadError("@kynesyslabs/demosdk/websdk", transitiveMissing)).toBe(transitiveMissing);
    });
  });
});
