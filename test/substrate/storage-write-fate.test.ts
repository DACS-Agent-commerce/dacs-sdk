import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as root from "../../src/index.js";
import * as substrate from "../../src/substrate/index.js";

const RECORDED_LEGACY_INFO = JSON.parse(
  readFileSync(new URL("../../packages/dacs-seller/test/fixtures/testnet-network-info.json", import.meta.url), "utf8"),
).response;

const HASH = "a1".repeat(32);
const OTHER = "b2".repeat(32);
const ADDRESS = `0x${"c".repeat(64)}`;
const CLOSING = 111;
const CLOSING_HASH = "e0".repeat(32);
const CLOSING_BLOCK = { number: CLOSING, hash: CLOSING_HASH };
const NONCE = 5;
const END = CLOSING + 16;
const PINS = { network: "demos-testnet", chainIdentity: "d".repeat(64) };
const CREATE = {
  storageAddress: `stor-${"1".repeat(40)}`,
  programName: "TEST-program",
  metadata: { logicalAddress: "TEST-address" },
};
const ROOM10_INFO = {
  forks: {
    osDenomination: { activated: true },
    signatureDomain: { activated: false },
    referenceBlockRoom10: { activated: true },
  },
};
const envelope = (result: number, response: unknown, extra: unknown = null) => ({
  result,
  response,
  require_reply: false,
  extra,
});

function scriptedNode(overrides: Record<string, unknown> = {}) {
  const state = {
    head: END,
    numbers: [NONCE - 1] as unknown[],
    listed: {} as Record<number, string[]>,
    blockHashes: { [CLOSING]: CLOSING_HASH } as Record<number, string>,
    networkInfos: [ROOM10_INFO] as unknown[],
    own: {
      status: envelope(200, { state: "unknown" }),
      body: envelope(400, "error"),
    },
    history: { status: "unknown" } as { status: "found"; hash: string } | { status: "unknown" },
    connections: ["TEST-1"],
    failedMatches: true,
    qualifiedBuild: undefined as ((signal: AbortSignal) => Promise<{ commit: string; connectionGeneration: unknown } | null | undefined>) | undefined,
    replies: {} as Record<string, (data: Record<string, unknown>) => unknown>,
    // What the caller proves of the other transaction; by default the content the node shows.
    proven: ((transaction) => transaction.content as Record<string, unknown>) as
      | ((transaction: Record<string, unknown>) => Record<string, unknown> | null)
      | undefined,
    other: {
      status: { state: "included", blockNumber: 104 },
      body: {
        hash: OTHER,
        status: "confirmed",
        blockNumber: 104,
        content: {
          type: "native",
          from: ADDRESS,
          from_ed25519_address: ADDRESS,
          to: ADDRESS,
          nonce: String(NONCE),
          data: [],
          gcr_edits: [{ type: "nonce", operation: "add", account: ADDRESS, amount: 1 }],
        },
      },
    },
    ...overrides,
  };
  const next = <T>(list: T[]): T => (list.length > 1 ? list.shift()! : list[0]!);
  const answers: Record<string, (data: Record<string, unknown>) => unknown> = {
    getNetworkInfo: () => envelope(200, next(state.networkInfos)),
    getLastBlockNumber: () => envelope(200, state.head),
    getAddressNonce: () => envelope(200, next(state.numbers)),
    getBlockByNumber: ({ blockNumber }) =>
      envelope(200, {
        number: blockNumber,
        status: "confirmed",
        hash: state.blockHashes[blockNumber as number] ?? "f0".repeat(32),
        content: { ordered_transactions: state.listed[blockNumber as number] ?? [] },
      }),
    getTransactionStatus: ({ hash }) =>
      hash === HASH ? state.own.status : envelope(200, state.other.status),
    getTxByHash: ({ hash }) =>
      hash === HASH ? state.own.body : envelope(200, state.other.body),
  };
  const asked: string[] = [];
  const call = async (message: string, data: Record<string, unknown>) => {
    asked.push(message);
    return state.replies[message]?.(data) ?? answers[message]!(data);
  };
  const { proven } = state;
  const provenFor: unknown[][] = [];
  return {
    asked,
    provenFor,
    other: state.other,
    reads: {
      call,
      connection: async () => next(state.connections),
      transactionAt: async () => state.history,
      failedMatches: () => state.failedMatches,
      ...(proven !== undefined
        ? {
            provenContent: async (transaction: Record<string, unknown>, hash: string, blockNumber: number) => {
              provenFor.push([transaction.hash, hash, blockNumber]);
              return proven(transaction);
            },
          }
        : {}),
      ...(state.qualifiedBuild !== undefined ? { qualifiedBuild: state.qualifiedBuild } : {}),
    },
  };
}

describe("shared storage-write fate proof module", () => {
  it("exports the proof, rules table, and node-reply helpers from the substrate subpath only", () => {
    const names = [
      "EXECUTION_WINDOW_BLOCKS",
      "SAFETY_MARGIN_BLOCKS",
      "FATE_UNPROVEN",
      "QUALIFIED_LEGACY_ROOM1_COMMIT",
      "REFERENCE_BLOCK_WINDOW_RULES",
      "StorageWriteFateError",
      "rpcEnvelope",
      "storageWriteAccountNonce",
      "storageWriteAbsentThrough",
      "includedInBlock",
      "writesSameLogicalAddress",
      "usedAccountNumber",
      "proveNeverExecuted",
    ] as const;
    const rootMod = root as Record<string, unknown>;
    const subMod = substrate as Record<string, unknown>;
    for (const name of names) {
      expect(subMod[name], `substrate.${name}`).toBeDefined();
      expect(rootMod[name], `root.${name}`).toBeUndefined();
    }
    expect(subMod.EXECUTION_WINDOW_BLOCKS).toBe(11);
    expect(subMod.SAFETY_MARGIN_BLOCKS).toBe(5);
    expect(subMod.FATE_UNPROVEN).toBe("storage_write_fate_unproven");
    expect(substrate.REFERENCE_BLOCK_WINDOW_RULES.map((rule) => rule.room)).toEqual([10, 1]);
  });

  it("proves window expiry at closingBlock + 16 on the same chain and refuses earlier heads, mismatched closing hashes, unknown forks, or build drift", async () => {
    const prove = (node: ReturnType<typeof scriptedNode>, closingBlock: typeof CLOSING_BLOCK | null = CLOSING_BLOCK) =>
      substrate.proveNeverExecuted({
        hash: HASH,
        nonce: NONCE,
        create: CREATE,
        closingBlock,
        address: ADDRESS,
        pins: PINS,
        reads: node.reads,
        signal: new AbortController().signal,
      });

    await expect(prove(scriptedNode())).resolves.toEqual({
      numberUsedBy: null,
      sameLogicalAddress: false,
    });
    await expect(prove(scriptedNode({ head: CLOSING + 7 }))).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    await expect(prove(scriptedNode({ head: END - 1 }))).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    await expect(prove(scriptedNode(), null)).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    await expect(prove(scriptedNode({ blockHashes: { [CLOSING]: "11".repeat(32) } }))).rejects.toMatchObject({
      code: substrate.FATE_UNPROVEN,
    });
    await expect(
      prove(scriptedNode({ replies: { getBlockByNumber: ({ blockNumber }: Record<string, unknown>) => (blockNumber === CLOSING ? envelope(200, null) : undefined) } })),
    ).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    await expect(
      prove(scriptedNode({ networkInfos: [{ forks: { osDenomination: { activated: true } } }] })),
    ).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    for (const activated of [true, false]) {
      await expect(
        prove(scriptedNode({ networkInfos: [{ forks: { ...ROOM10_INFO.forks, referenceBlockRoom20: { activated } } }] })),
      ).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }
    await expect(
      prove(scriptedNode({ networkInfos: [ROOM10_INFO, { forks: { osDenomination: { activated: true } } }] })),
    ).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });

    // Legacy e6af8f4 build: accepted only with qualified deployment evidence for the same connection at both start and end.
    const validEvidence = async () => ({ commit: substrate.QUALIFIED_LEGACY_ROOM1_COMMIT, connectionGeneration: "TEST-1" });
    await expect(
      prove(scriptedNode({ networkInfos: [RECORDED_LEGACY_INFO], qualifiedBuild: validEvidence })),
    ).resolves.toEqual({ numberUsedBy: null, sameLogicalAddress: false });

    // Missing evidence (even though nodeVersion.commit names e6af8f4), wrong commit, wrong connection, gone on second read, or extra referenceBlockRoom* fork: held.
    let secondGoneCalls = 0;
    const goneSecond = async () => (++secondGoneCalls === 1 ? { commit: substrate.QUALIFIED_LEGACY_ROOM1_COMMIT, connectionGeneration: "TEST-1" } : null);
    for (const bad of [
      { networkInfos: [RECORDED_LEGACY_INFO] },
      { networkInfos: [RECORDED_LEGACY_INFO], qualifiedBuild: async () => ({ commit: "0".repeat(40), connectionGeneration: "TEST-1" }) },
      { networkInfos: [RECORDED_LEGACY_INFO], qualifiedBuild: async () => ({ commit: substrate.QUALIFIED_LEGACY_ROOM1_COMMIT, connectionGeneration: "TEST-other" }) },
      { networkInfos: [RECORDED_LEGACY_INFO], qualifiedBuild: goneSecond },
      { networkInfos: [{ ...RECORDED_LEGACY_INFO, forks: { ...RECORDED_LEGACY_INFO.forks, referenceBlockRoom20: { activated: false } } }], qualifiedBuild: validEvidence },
      { networkInfos: [{ ...RECORDED_LEGACY_INFO, forks: { ...RECORDED_LEGACY_INFO.forks, referenceBlockRoom20: { activated: true } } }], qualifiedBuild: validEvidence },
    ]) {
      await expect(prove(scriptedNode(bad))).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }
  });

  it("keeps the write held when the node's head after the last reads is lower than the one it reported before, or cannot be read", async () => {
    for (const [after, proven] of [[END, true], [END + 1, true], [END - 1, false], [CLOSING, false], [null, false], ["127", false]] as const) {
      let reads = 0;
      const node = scriptedNode({ replies: { getLastBlockNumber: () => envelope(200, ++reads === 1 ? END : after) } });
      const proof = substrate.proveNeverExecuted({
        hash: HASH,
        nonce: NONCE,
        create: CREATE,
        closingBlock: CLOSING_BLOCK,
        address: ADDRESS,
        pins: PINS,
        reads: node.reads,
        signal: new AbortController().signal,
      });
      if (proven) await expect(proof).resolves.toEqual({ numberUsedBy: null, sameLogicalAddress: false });
      else {
        await expect(proof).rejects.toMatchObject({
          code: substrate.FATE_UNPROVEN,
          cause: { message: `the node is behind block ${END}, which it reported before; its last answer is ${String(after)}` },
        });
      }
      // The write, then its number, then the head: a node that is behind at either is still behind at the head.
      expect(node.asked.slice(-(proven ? 5 : 4))).toEqual([
        "getTransactionStatus",
        "getTxByHash",
        "getAddressNonce",
        "getLastBlockNumber",
        ...(proven ? ["getNetworkInfo"] : []),
      ]);
    }
  });

  it("keeps the write held when a block of the window is answered with another block's number", async () => {
    const shown = (number: number) => envelope(200, { number, status: "confirmed", hash: "f0".repeat(32), content: { ordered_transactions: [] } });
    for (const asked of [CLOSING + 1, CLOSING + 11, END]) {
      for (const answered of [asked - 1, asked + 1]) {
        const node = scriptedNode({
          replies: { getBlockByNumber: ({ blockNumber }: Record<string, unknown>) => (blockNumber === asked ? shown(answered) : undefined) },
        });
        await expect(
          substrate.proveNeverExecuted({
            hash: HASH,
            nonce: NONCE,
            create: CREATE,
            closingBlock: CLOSING_BLOCK,
            address: ADDRESS,
            pins: PINS,
            reads: node.reads,
            signal: new AbortController().signal,
          }),
        ).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN, cause: { message: `block ${asked} cannot be read` } });
      }
    }
  });

  it("keeps the write held when the node's build at the end is another known one than at the start", async () => {
    for (const networkInfos of [[RECORDED_LEGACY_INFO, ROOM10_INFO], [ROOM10_INFO, RECORDED_LEGACY_INFO]]) {
      const node = scriptedNode({
        networkInfos,
        qualifiedBuild: async () => ({ commit: substrate.QUALIFIED_LEGACY_ROOM1_COMMIT, connectionGeneration: "TEST-1" }),
      });
      await expect(
        substrate.proveNeverExecuted({
          hash: HASH,
          nonce: NONCE,
          create: CREATE,
          closingBlock: CLOSING_BLOCK,
          address: ADDRESS,
          pins: PINS,
          reads: node.reads,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN, cause: { message: "the node build changed during the proof" } });
    }
  });

  it("proves a used account number without reading getNetworkInfo or requiring a closing block", async () => {
    const node = scriptedNode({
      head: 1,
      numbers: [NONCE],
      history: { status: "found", hash: OTHER },
      listed: { 104: [OTHER] },
      networkInfos: [{ forks: {} }],
      own: {
        status: envelope(200, { state: "unknown" }),
        body: envelope(404, null, { reason: "not_found", checkedThroughBlock: 104 }),
      },
    });
    await expect(
      substrate.proveNeverExecuted({
        hash: HASH,
        nonce: NONCE,
        create: CREATE,
        closingBlock: null,
        address: ADDRESS,
        pins: PINS,
        reads: node.reads,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      numberUsedBy: OTHER,
      sameLogicalAddress: false,
    });
    expect(node.asked).not.toContain("getNetworkInfo");
  });

  it("takes the content of the transaction that used the number only as the caller proved it", async () => {
    const { other } = scriptedNode();
    const { content } = other.body;
    const used = (proven: unknown, shown: Record<string, unknown> = {}) =>
      scriptedNode({
        numbers: [NONCE],
        history: { status: "found", hash: OTHER },
        listed: { 104: [OTHER] },
        other: { ...other, body: { ...other.body, content: { ...content, ...shown } } },
        proven,
      });
    const prove = (node: ReturnType<typeof scriptedNode>) =>
      substrate.proveNeverExecuted({
        hash: HASH,
        nonce: NONCE,
        create: CREATE,
        closingBlock: null,
        address: ADDRESS,
        pins: PINS,
        reads: node.reads,
        signal: new AbortController().signal,
      });

    // The answer alone would show the number used; without the caller's proof of its content it proves nothing.
    for (const unproved of [undefined, () => null]) {
      await expect(prove(used(unproved))).rejects.toMatchObject({
        code: substrate.FATE_UNPROVEN,
        cause: { message: "the content of the other transaction is not proven" },
      });
    }
    for (const proven of [{ nonce: String(NONCE + 1) }, { from: `0x${"9".repeat(64)}` }, { gcr_edits: [] }]) {
      await expect(prove(used(() => ({ ...content, ...proven })))).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }

    // What the transaction is for is read from the proven content, not from the answer.
    const node = used(() => ({ ...content, type: "storageProgram", to: CREATE.storageAddress, data: ["storageProgram", { programName: "TEST-other" }] }));
    await expect(prove(node)).resolves.toEqual({ numberUsedBy: OTHER, sameLogicalAddress: true });
    expect(node.provenFor).toEqual([[OTHER, OTHER, 104]]);
    await expect(prove(used(() => content, { nonce: "77", type: "storageProgram", data: [] }))).resolves.toEqual({
      numberUsedBy: OTHER,
      sameLogicalAddress: false,
    });
  });

  it("proves, for a write whose signed bytes are not known, only an unused account number over the whole window, and refuses a used one", async () => {
    const prove = (node: ReturnType<typeof scriptedNode>, closingBlock: typeof CLOSING_BLOCK | null = CLOSING_BLOCK) =>
      substrate.proveNeverExecuted({
        hash: null,
        nonce: NONCE,
        create: CREATE,
        closingBlock,
        address: ADDRESS,
        pins: PINS,
        reads: node.reads,
        signal: new AbortController().signal,
      });

    const over = scriptedNode();
    await expect(prove(over)).resolves.toEqual({ numberUsedBy: null, sameLogicalAddress: false });
    expect(over.asked).not.toContain("getTransactionStatus");
    expect(over.asked).not.toContain("getTxByHash");
    expect(over.asked.filter((message) => message === "getBlockByNumber")).toHaveLength(17);
    expect(over.asked.slice(-3)).toEqual(["getAddressNonce", "getLastBlockNumber", "getNetworkInfo"]);

    const missing: Record<string, Record<string, unknown>> = {
      "the window is not over": { head: END - 1 },
      "the closing block has another hash": { blockHashes: { [CLOSING]: "11".repeat(32) } },
      "the last block of the window cannot be read": {
        replies: { getBlockByNumber: ({ blockNumber }: Record<string, unknown>) => (blockNumber === END ? envelope(200, null) : undefined) },
      },
      "the number is used during the proof": { numbers: [NONCE - 1, NONCE] },
      "the number cannot be read again": { numbers: [NONCE - 1, null] },
      "the node build is unknown": { networkInfos: [{ forks: { osDenomination: { activated: true } } }] },
      "the node build changes": { networkInfos: [ROOM10_INFO, { forks: {} }] },
      "the connection changes": { connections: ["TEST-1", "TEST-2"] },
      "the number is used by a found transaction": {
        numbers: [NONCE],
        history: { status: "found", hash: OTHER },
        listed: { 104: [OTHER] },
      },
      "the number is used and the history names nothing": { numbers: [NONCE] },
    };
    for (const [part, overrides] of Object.entries(missing)) {
      await expect(prove(scriptedNode(overrides)), part).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }
    await expect(prove(scriptedNode(), null)).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
  });

  it("validates RPC envelopes, nonces, and searched-through absence via the shared reply helpers", () => {
    expect(substrate.rpcEnvelope(envelope(200, 1, null), 200, null)).toBe(true);
    expect(substrate.rpcEnvelope(envelope(200, 1, ""), 200, null)).toBe(false);
    expect(substrate.storageWriteAccountNonce(0)).toBe(0);
    expect(substrate.storageWriteAccountNonce("42")).toBe(42);
    expect(substrate.storageWriteAccountNonce("01")).toBe(null);
    expect(
      substrate.storageWriteAbsentThrough(
        envelope(200, { state: "unknown" }, ""),
        envelope(404, null, { reason: "not_found", checkedThroughBlock: 116 }),
        116,
      ),
    ).toBe(true);
    expect(
      substrate.storageWriteAbsentThrough(
        envelope(200, { state: "unknown" }, ""),
        envelope(404, null, { reason: "not_found", checkedThroughBlock: 115 }),
        116,
      ),
    ).toBe(false);
  });
});
