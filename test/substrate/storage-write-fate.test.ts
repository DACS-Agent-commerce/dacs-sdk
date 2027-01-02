import { endpoint, signedProfile as profile } from "../helpers/operator-route.js";
import { activeRig } from "../../src/wire/rig.js";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import * as root from "../../src/index.js";
import { checkStorageWriteFate } from "../../src/substrate/storageWriteFate.js";
import * as substrate from "../../src/substrate/index.js";

const RECORDED_LEGACY_INFO = JSON.parse(
  readFileSync(new URL("../../packages/dacs-seller/test/fixtures/testnet-network-info.json", import.meta.url), "utf8"),
).response;

const HASH = "a1".repeat(32);
const OTHER = "b2".repeat(32);
const ADDRESS = `0x${"c".repeat(64)}`;
const REFERENCE = 98;
const CLOSING = 111;
const CLOSING_HASH = "e0".repeat(32);
const hashOf = (number: number) => number === CLOSING ? CLOSING_HASH : number.toString(16).padStart(64, "0");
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
  nodeVersion: { version: "1.0.0-rc.35", commit: "6efbaae1d337adc89009955b59585dc25bee568a", dirty: false },
  forks: {
    osDenomination: { activated: true },
    signatureDomain: { activated: false },
    l2psSettlement: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true },
    nonceEnforcement: { activated: true, activationHeight: 0 },
  },
};
const NEVER = { numberUsedBy: null, sameLogicalAddress: false };
const envelope = (result: number, response: unknown, extra: unknown = null) => ({
  result,
  response,
  require_reply: false,
  extra,
});

const absentStatus = (checkedThroughBlock: number) =>
  envelope(404, { state: "unknown", checkedThroughBlock }, { reason: "not_found" });
const absentBody = (checkedThroughBlock: number) => envelope(404, null, { reason: "not_found", checkedThroughBlock });

function scriptedNode(overrides: Record<string, unknown> = {}) {
  const state = {
    head: END,
    numbers: [NONCE - 1] as unknown[],
    listed: {} as Record<number, string[]>,
    blockHashes: { [CLOSING]: CLOSING_HASH } as Record<number, string>,
    networkInfos: [ROOM10_INFO] as unknown[],
    own: undefined as { status: unknown; body: unknown } | undefined,
    connections: [overrides.qualifiedBuild ? "TEST-1" : {}],
    failedMatches: true,
    qualifiedBuild: undefined as ((signal: AbortSignal) => Promise<{ commit: string; connectionGeneration: unknown } | null | undefined>) | undefined,
    replies: {} as Record<string, (data: Record<string, unknown>) => unknown>,
    ...overrides,
  };
  const next = <T>(list: T[]): T => (list.length > 1 ? list.shift()! : list[0]!);
  const blockHash = (number: number) => state.blockHashes[number] ?? hashOf(number);
  const answers: Record<string, (data: Record<string, unknown>) => unknown> = {
    getNetworkInfo: () => envelope(200, next(state.networkInfos)),
    getLastBlockNumber: () => envelope(200, state.head),
    getAddressNonce: () => envelope(200, next(state.numbers)),
    getTransactionHistory: () => envelope(503, null),
    getBlockByNumber: ({ blockNumber }) =>
      envelope(200, {
        number: blockNumber,
        status: "confirmed",
        hash: blockHash(Number(blockNumber)),
        content: { previousHash: blockHash(Number(blockNumber) - 1), ordered_transactions: state.listed[blockNumber as number] ?? [] },
      }),
    getTransactionStatus: () => state.own ? state.own.status : absentStatus(state.head),
    getTxByHash: () => state.own ? state.own.body : absentBody(state.head),
  };
  const asked: string[] = [];
  const blocksRead: unknown[] = [];
  const call = async (message: string, data: Record<string, unknown>) => {
    asked.push(message);
    if (message === "getBlockByNumber") blocksRead.push(data.blockNumber);
    return state.replies[message]?.(data) ?? answers[message]!(data);
  };
  return {
    asked,
    blocksRead,
    reads: {
      call,
      connection: async () => next(state.connections),
      failedMatches: () => state.failedMatches,
      ...(state.qualifiedBuild !== undefined ? { qualifiedBuild: state.qualifiedBuild } : {}),
    },
  };
}

type ScriptedNode = ReturnType<typeof scriptedNode>;
type Asked = Partial<Parameters<typeof substrate.proveNeverExecuted>[0]>;

/** The proof of the write with its signed reference block. */
const proveOwn = (node: ScriptedNode, change: Asked = {}) =>
  substrate.proveNeverExecuted({
    hash: HASH,
    nonce: NONCE,
    signedReference: REFERENCE,
    closingBlock: CLOSING_BLOCK,
    address: ADDRESS,
    pins: PINS,
    reads: node.reads,
    signal: new AbortController().signal,
    ...change,
  });
const through = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
const failedAt = (blockNumber: number, state = "failed") => ({
  own: { status: envelope(200, { state, blockNumber }), body: envelope(200, { hash: HASH, status: "failed", blockNumber }) },
  listed: { [blockNumber]: [HASH] },
});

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
      prove(scriptedNode({ networkInfos: [{ ...ROOM10_INFO, forks: { osDenomination: { activated: true } } }] })),
    ).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    for (const activated of [true, false]) {
      await expect(
        prove(scriptedNode({ networkInfos: [{ ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, referenceBlockRoom20: { activated } } }] })),
      ).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }
    await expect(
      prove(scriptedNode({ networkInfos: [ROOM10_INFO, { ...ROOM10_INFO, forks: { osDenomination: { activated: true } } }] })),
    ).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });

    // Legacy e6af8f4 build: nothing is proven for the write, also with qualified deployment evidence, and the refusal names the build and the write.
    const validEvidence = async () => ({ commit: substrate.QUALIFIED_LEGACY_ROOM1_COMMIT, connectionGeneration: "TEST-1" });
    const legacy = {
      code: substrate.FATE_UNPROVEN,
      cause: { message: `the node build ${substrate.QUALIFIED_LEGACY_ROOM1_COMMIT} has no last block for a signed write, so ${HASH} stays held there` },
    };
    await expect(prove(scriptedNode({ networkInfos: [RECORDED_LEGACY_INFO], qualifiedBuild: validEvidence }))).rejects.toMatchObject(legacy);
    await expect(proveOwn(scriptedNode({ networkInfos: [RECORDED_LEGACY_INFO], qualifiedBuild: validEvidence }))).rejects.toMatchObject(legacy);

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

  for (const [path, change] of [
    ["signed reference", {}],
    ["unused number", { signedReference: undefined, create: CREATE }],
  ] as const) {
    it(`requires both absence reads through the opening head for the ${path}`, async () => {
      const head = END + 3;
      for (const own of [
        { status: absentStatus(head - 1), body: absentBody(head) },
        { status: absentStatus(head), body: absentBody(head - 1) },
        { status: envelope(200, { state: "unknown" }), body: absentBody(head) },
        { status: absentStatus(head), body: envelope(400, "error") },
      ]) {
        await expect(proveOwn(scriptedNode({ head, own }), change)).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
      }
      await expect(proveOwn(scriptedNode({ head }), change)).resolves.toEqual(NEVER);
    });

    it(`holds a late execution between observations of the same build for the ${path}`, async () => {
      // The closing block was saved on rc.33. A build without a window listed
      // the write later, then rc.33 returned with both indexes still at END.
      const late = END + 1;
      const node = scriptedNode({
        head: late + 1, listed: { [late]: [HASH] }, networkInfos: [ROOM10_INFO, ROOM10_INFO],
        own: { status: absentStatus(END), body: absentBody(END) },
      });
      await expect(proveOwn(node, change)).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
      expect(node.blocksRead).toContain(END);
      expect(node.blocksRead).not.toContain(late);
    });
  }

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
      expect(node.asked.slice(-(proven ? 6 : 4))).toEqual([
        "getTransactionStatus",
        "getTxByHash",
        "getAddressNonce",
        "getLastBlockNumber",
        ...(proven ? ["getNetworkInfo", "getTransactionHistory"] : []),
      ]);
    }
  });

  it("keeps the write held when a block of the window is answered with another block's number", async () => {
    const shown = (number: number) => envelope(200, { number, status: "confirmed", hash: hashOf(number),
      content: { previousHash: hashOf(number - 1), ordered_transactions: [] } });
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
          hash: null,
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

  it("keeps a write without its reference block held while its account number is used", async () => {
    for (const closingBlock of [null, CLOSING_BLOCK]) {
      const node = scriptedNode({ numbers: [NONCE] });
      await expect(proveOwn(node, { signedReference: undefined, closingBlock })).rejects.toMatchObject({
        code: substrate.FATE_UNPROVEN,
        cause: { message: "the account number is used, which does not show that the write can never run" },
      });
      expect(node.asked).toEqual(["getAddressNonce"]);
    }
  });

  it("proves a write with its reference block from every block up to the end, and asks for the account number once", async () => {
    // The proof asks for the number once, to find a contradiction. Where the number is used, the node shows the other transaction in block 104.
    const other = { hash: OTHER, status: "confirmed", blockNumber: 104, content: { type: "native", from: ADDRESS, from_ed25519_address: ADDRESS,
      nonce: NONCE, gcr_edits: [{ type: "nonce", operation: "add", account: ADDRESS, amount: 1 }] } };
    const usedByOther = { listed: { 104: [OTHER] }, replies: {
      getTransactionHistory: () => envelope(200, [other]),
      getTransactionStatus: ({ hash }: Record<string, unknown>) => hash === OTHER ? envelope(200, { state: "included", blockNumber: 104 }) : undefined,
      getTxByHash: ({ hash }: Record<string, unknown>) => hash === OTHER ? envelope(200, other) : undefined,
    } };
    for (const numbers of [[NONCE - 1], [NONCE], [null]]) {
      const used = numbers[0] === NONCE;
      const node = scriptedNode({ numbers, ...(used ? usedByOther : {}) });
      // An account number that cannot be read keeps the write held, after the same reads.
      if (numbers[0] === null) {
        await expect(proveOwn(node)).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN, cause: { message: "the account number cannot be read" } });
      } else await expect(proveOwn(node), String(numbers[0])).resolves.toEqual(NEVER);
      expect(node.blocksRead).toEqual([...through(REFERENCE, END), ...(used ? [104] : [])]);
      expect(node.asked.filter((message) => message === "getAddressNonce")).toHaveLength(1);
      await expect(proveOwn(scriptedNode({ numbers, head: END - 1 }))).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
      await expect(proveOwn(scriptedNode({ numbers }), { closingBlock: null })).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }
    const early = scriptedNode();
    await expect(proveOwn(early, { signedReference: 20 })).resolves.toEqual(NEVER);
    expect(early.blocksRead).toEqual(through(20, END));
  });

  it("checks each transaction hash before using a block as proof of absence", async () => {
    const prove = (entries: unknown[]) => proveOwn(scriptedNode({ listed: { [REFERENCE + 1]: entries } }));
    for (const value of [null, 7, { hash: HASH }, "", HASH.slice(1), HASH + "0", "z".repeat(64)]) {
      await expect(prove(["d".repeat(64), value])).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }
    for (const value of [HASH.toUpperCase(), "0x" + HASH, "0X" + HASH.toUpperCase()]) {
      await expect(prove([value])).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }
    await expect(prove(["0x" + "B".repeat(64)])).resolves.toEqual(NEVER);
  });

  it("keeps a write with its reference block held while any part of its own proof is missing", async () => {
    const missing: Record<string, [Record<string, unknown>, Asked?]> = {
      "its hash is unknown": [{}, { hash: null }],
      "it names no reference block": [{}, { signedReference: null }],
      "the closing block is below the last block that can run it": [{}, { signedReference: CLOSING - 10 }],
      "the closing block is below the last block a confirmation allows": [{}, { referenceBlock: CLOSING - 10 }],
      "a block before the closing block lists it": [{ listed: { [REFERENCE + 1]: [HASH] } }],
      "a block after the closing block lists it": [{ listed: { [END]: [HASH] } }],
      "a block before the closing block cannot be read": [
        { replies: { getBlockByNumber: ({ blockNumber }: Record<string, unknown>) => (blockNumber === REFERENCE + 3 ? envelope(200, null) : undefined) } },
      ],
      "the node knows it": [{ own: { status: envelope(200, { state: "pending" }), body: envelope(400, "error") } }],
      "the node did not search to the end": [
        { own: { status: envelope(200, { state: "unknown" }), body: envelope(404, null, { reason: "not_found", checkedThroughBlock: END - 1 }) } },
      ],
      "the node build is unknown": [{ networkInfos: [{ ...ROOM10_INFO, forks: {} }] }],
      "the node build changes": [{ networkInfos: [ROOM10_INFO, { ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, referenceBlockRoom10: { activated: false } } }] }],
      "the connection changes": [{ connections: ["TEST-1", "TEST-2"] }],
    };
    for (const [part, [overrides, change]] of Object.entries(missing)) {
      await expect(proveOwn(scriptedNode(overrides), change), part).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }
  });

  it("requires a known node version throughout the proof of a recorded failure", async () => {
    for (const version of [undefined, "0.9.8", "1.0.0-rc.34"]) {
      const info = { ...ROOM10_INFO, nodeVersion: { version } };
      for (const networkInfos of [[info], [info, ROOM10_INFO], [ROOM10_INFO, info]]) {
        const node = scriptedNode({ ...failedAt(CLOSING), networkInfos });
        await expect(proveOwn(node)).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
      }
    }
  });

  it("proves a write over on the clean rc.35 build as on rc.33, and on no other rc.35 build", async () => {
    const build = { commit: "6efbaae1d337adc89009955b59585dc25bee568a", dirty: false };
    const unused = (node: ScriptedNode) => proveOwn(node, { hash: null, signedReference: undefined, create: CREATE });
    const infoOf = (fields: Record<string, unknown>) => ({ ...ROOM10_INFO, nodeVersion: { version: "1.0.0-rc.35", ...fields } });
    for (const [overrides, prove] of [[{}, proveOwn], [failedAt(REFERENCE + 2), proveOwn], [{}, unused]] as const) {
      await expect(prove(scriptedNode(overrides))).resolves.toEqual(NEVER);
      await expect(prove(scriptedNode({ ...overrides, networkInfos: [infoOf(build)] }))).resolves.toEqual(NEVER);
      for (const fields of [{ ...build, commit: "0".repeat(40) }, { ...build, dirty: true }, { dirty: false }]) {
        for (const networkInfos of [[infoOf(fields)], [infoOf(build), infoOf(fields)]]) {
          await expect(prove(scriptedNode({ ...overrides, networkInfos }))).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
        }
      }
    }
  });

  it("checks the listing again against the scanned window and its closing block", async () => {
    const height = REFERENCE + 2;
    const stable = scriptedNode(failedAt(height));
    await expect(proveOwn(stable)).resolves.toEqual(NEVER);
    expect(stable.blocksRead.filter(number => number === height)).toHaveLength(2);
    for (const change of ["listed later", "missing later", "different block", "different closing"]) {
      const later = change === "different closing";
      let reads = 0;
      const node = scriptedNode({
        ...failedAt(later ? END + 4 : height),
        replies: {
          getBlockByNumber: ({ blockNumber }: Record<string, unknown>) => {
            if (blockNumber !== (later ? CLOSING : height)) return undefined;
            const first = ++reads === 1;
            const listed = !later && (first ? change !== "listed later" : change !== "missing later");
            return envelope(200, {
              number: blockNumber, status: "confirmed",
              hash: !first && (later || change === "different block") ? OTHER : hashOf(Number(blockNumber)),
              content: { previousHash: hashOf(Number(blockNumber) - 1), ordered_transactions: listed ? [HASH] : [] },
            });
          },
        },
      });
      await expect(proveOwn(node), change).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    }
  });

  it("proves a write over that failed in a block only by its status, body and block, where the node never applies a listed hash again", async () => {
    for (const blockNumber of [REFERENCE + 2, CLOSING + 3, END + 4]) {
      await expect(proveOwn(scriptedNode(failedAt(blockNumber)))).resolves.toEqual(NEVER);
      const held: Record<string, Record<string, unknown>> = {
        "its status says included": failedAt(blockNumber, "included"),
        "the record is of other bytes": { ...failedAt(blockNumber), failedMatches: false },
        "its block does not list it": { ...failedAt(blockNumber), listed: {} },
        "another block lists it": { ...failedAt(blockNumber), listed: { [blockNumber]: [HASH], [CLOSING + 1]: [HASH] } },
      };
      for (const [name, nonceEnforcement] of Object.entries({
        "the rule is not reported": undefined,
        "the rule is off": { activated: false, activationHeight: 0 },
        "the rule starts later": { activated: true, activationHeight: blockNumber + 1 },
      })) {
        held[name] = { ...failedAt(blockNumber), networkInfos: [{ ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, nonceEnforcement } }] };
      }
      for (const [part, overrides] of Object.entries(held)) {
        await expect(proveOwn(scriptedNode(overrides)), part).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
      }
    }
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
      "the node build is unknown": { networkInfos: [{ ...ROOM10_INFO, forks: { osDenomination: { activated: true } } }] },
      "the node build changes": { networkInfos: [ROOM10_INFO, { ...ROOM10_INFO, forks: {} }] },
      "the connection changes": { connections: ["TEST-1", "TEST-2"] },
      "the number is used by another transaction": { numbers: [NONCE], listed: { 104: [OTHER] } },
      "the number is used and no block shows by whom": { numbers: [NONCE] },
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

describe("confirmed window inputs", () => {
  const height = REFERENCE + 3;
  const previousHash = hashOf(height - 1);
  const windowBlock = (content: Record<string, unknown>, labels = {}) => envelope(200, {
    number: height, status: "confirmed", hash: hashOf(height), ...labels,
    content: { ordered_transactions: [], ...content },
  });

  for (const path of ["journal", "scan"]) {
    const readWindow = (reply: unknown) => {
      const node = scriptedNode({
        replies: { getBlockByNumber: ({ blockNumber }: Record<string, unknown>) => blockNumber === height ? reply : undefined },
      });
      return checkStorageWriteFate({
        hash: HASH, nonce: NONCE, signedReference: REFERENCE, closingBlock: CLOSING_BLOCK, address: ADDRESS,
        pins: PINS, reads: node.reads, signal: new AbortController().signal,
      }, path === "journal" ? { resume: () => undefined, save: async () => {} } : undefined);
    };

    it(`normalizes a private copy of each ${path} block's transactions`, async () => {
      for (const hash of [OTHER, HASH]) {
        const entries = Object.freeze(["0X" + hash.toUpperCase()]);
        const content = Object.freeze({ previousHash, ordered_transactions: entries });
        const reply = envelope(200, { number: height, status: "confirmed", hash: hashOf(height), content });
        if (hash === OTHER) await expect(readWindow(reply)).resolves.toEqual(NEVER);
        else await expect(readWindow(reply)).rejects.toMatchObject({
          code: substrate.FATE_UNPROVEN, cause: { message: expect.stringContaining(`block ${height} lists ${HASH}`) },
        });
        expect(content.ordered_transactions).toBe(entries);
      }
    });

    for (const [name, content] of Object.entries({
      missing: {}, null: { previousHash: null }, malformed: { previousHash: "123" }, different: { previousHash: OTHER },
    })) {
      it(`holds the ${path} window for a ${name} parent link`, async () => {
        await expect(readWindow(windowBlock(content))).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
      });
    }
    for (const [place, reply] of Object.entries({
      block: windowBlock({ previousHash }, { network: "other" }),
      content: windowBlock({ previousHash, chainIdentity: OTHER }),
    })) {
      it(`holds the ${path} window for another chain on the ${place}`, async () => {
        await expect(readWindow(reply)).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
      });
    }
    it(`accepts matching labels on the ${path} block and content`, async () => {
      await expect(readWindow(windowBlock({ previousHash, ...PINS }, PINS))).resolves.toEqual(NEVER);
    });
  }

  for (const [name, nodeVersion] of Object.entries({
    missing: {}, numeric: { version: 33 }, unknown: { version: "1.0.0-rc.34" }, contradictory: { version: "0.9.8" },
  })) {
    it(`holds the window when the node version is ${name}`, async () => {
      const info = { ...ROOM10_INFO, nodeVersion };
      await expect(proveOwn(scriptedNode({ networkInfos: [info] }))).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
    });
  }

  for (const activated of [true, false]) {
    it(`accepts the listed room fork with activated ${activated}`, async () => {
      const info = { ...ROOM10_INFO, forks: { ...ROOM10_INFO.forks, referenceBlockRoom10: { activated } } };
      await expect(proveOwn(scriptedNode({ networkInfos: [info] }))).resolves.toEqual(NEVER);
    });
  }

  const qualified = (version: string) => {
    const node = scriptedNode({
      networkInfos: [{ nodeVersion: { version }, forks: {} }],
      qualifiedBuild: async () => ({ commit: substrate.QUALIFIED_LEGACY_ROOM1_COMMIT, connectionGeneration: "TEST-1" }),
    });
    return proveOwn(node, { signedReference: undefined, hash: null });
  };
  it("holds an asked write without a saved hash on the qualified legacy build", async () => {
    await expect(qualified("0.9.8")).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
  });
  it("holds the unsigned window when the version requires a room fork", async () => {
    await expect(qualified("1.0.0-rc.33")).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
  });
});

it("holds when an overlong history page names the write beyond the requested limit", async () => {
  const page = [...Array(10).fill({}), { hash: HASH }];
  const node = scriptedNode({ replies: { getTransactionHistory: () => envelope(200, page) } });
  await expect(proveOwn(node)).rejects.toMatchObject({
    code: substrate.FATE_UNPROVEN, cause: { message: expect.stringContaining("its history names " + HASH) },
  });
});

for (const cache of ["memory", "journal"]) {
  for (const corrected of [true, false]) {
    it(`rereads an empty listing contradicted by history (${cache}, corrected=${corrected})`, async () => {
      let row: unknown;
      const options: Asked = cache === "journal" ? {
        progressJournal: {
          async get() { return row; },
          async put(_key, value) { row = value; },
        },
      } : {};
      const source = {
        connections: [{}],
        replies: { getTransactionHistory: () => envelope(200, [{ hash: HASH, status: "failed" }]) },
      };
      const held = { code: substrate.FATE_UNPROVEN, cause: { message: expect.stringContaining("its history names " + HASH) } };
      const first = scriptedNode(source);
      await expect(proveOwn(first, options)).rejects.toMatchObject(held);
      if (cache === "journal") expect(row).toEqual({});

      const retry = scriptedNode({ ...source, ...(corrected ? failedAt(REFERENCE + 2) : {}) });
      if (corrected) {
        await expect(proveOwn(retry, options)).resolves.toEqual(NEVER);
      } else {
        await expect(proveOwn(retry, options)).rejects.toMatchObject(held);
        if (cache === "journal") expect(row).toEqual({});
      }
      expect(retry.blocksRead.slice(0, END - REFERENCE + 1)).toEqual(through(REFERENCE, END));
      expect([...first.asked, ...retry.asked].every(message => message.startsWith("get"))).toBe(true);
    });
  }
}

it("checks a contradictory history again with a new prover after restart", async () => {
  const node = scriptedNode({ replies: { getTransactionHistory: () => envelope(200, [{ hash: HASH }]) } });
  const held = { code: substrate.FATE_UNPROVEN, cause: { message: expect.stringContaining("its history names " + HASH) } };
  await expect(proveOwn(node)).rejects.toMatchObject(held);
  vi.resetModules();
  const restarted = await import("../../src/substrate/storageWriteFate.js");
  node.blocksRead.length = 0;
  await expect(restarted.proveNeverExecuted({
    hash: HASH, nonce: NONCE, signedReference: REFERENCE, closingBlock: CLOSING_BLOCK,
    address: ADDRESS, pins: PINS, reads: node.reads, signal: new AbortController().signal,
  })).rejects.toMatchObject(held);
  expect(node.blocksRead).toEqual(through(REFERENCE, END));
  expect(node.asked.filter(message => message === "getTransactionHistory")).toHaveLength(2);
  expect(node.asked).not.toContain("getAddressNonce");
});

describe("signed deployment for a purchase or a storage record", () => {
  const newOwner = () => Object.freeze({ endpoint, connectionId: crypto.randomUUID() });
  const chainIdentity = PINS.chainIdentity;
  const facts = async () => {
    const { commit, dirty } = activeRig()!.deployment.payload;
    return { ...ROOM10_INFO, nodeVersion: { ...ROOM10_INFO.nodeVersion, commit, dirty } };
  };
  const refusal = { code: substrate.FATE_UNPROVEN };

  for (const kind of ["purchase", "record"]) {
    it(`admits the ordinary ${kind} route and reads every block on its closing proof`, () => signedProfile(chainIdentity, async () => {
      const local = newOwner();
      const owner = substrate.bindProofRoute(() => local, chainIdentity, facts);
      const node = scriptedNode({ connections: [local.connectionId], networkInfos: [await facts()] });
      expect(await owner.checkRoute({ chainIdentity })).toBe(local.connectionId);
      const proof = await proveOwn(node, {
        fresh: true, buyerPayment: kind === "purchase", sellerWrite: kind === "record",
        reads: { ...node.reads, endpoint, checkRoute: info => owner.checkRoute({ chainIdentity }, info) },
      });
      expect(proof).toEqual(NEVER);
      expect(node.blocksRead).toEqual(through(REFERENCE, END));
      expect(await owner.checkRoute({ chainIdentity })).toBe(local.connectionId);
    }));
  }

  it("needs no operator input or additional node read without a profile", async () => {
    const local = newOwner();
    const network = vi.fn(async () => ROOM10_INFO);
    const owner = substrate.bindProofRoute(() => local, chainIdentity, network);
    expect(await owner.checkRoute({ chainIdentity })).toBe(local.connectionId);
    expect(network).not.toHaveBeenCalled();
    const node = scriptedNode();
    expect(await proveOwn(node)).toEqual(NEVER);
    expect(node.blocksRead).toEqual(through(REFERENCE, END));
  });

  it("rejects a dirty, contradictory or incomplete node build before key use", () =>
    signedProfile(chainIdentity, async () => {
      for (const patch of [{ dirty: true }, { commit: "a".repeat(40) }, { version: null }, { commitShort: "" }]) {
        const local = newOwner();
        const owner = substrate.bindProofRoute(() => local, chainIdentity, async () =>
          ({ ...ROOM10_INFO, nodeVersion: { ...(await facts()).nodeVersion, ...patch } }));
        await expect(owner.checkRoute({ chainIdentity })).rejects.toThrow();
      }
    }));

  it("admits the version block of the node image under a profile that names the same clean build", () => {
    // Printed by the node program in its image; getNetworkInfo returns this object unchanged as nodeVersion.
    const nodeVersion = { name: "demos-node-software", version: "1.0.0-rc.35", commit: "6efbaae1d337adc89009955b59585dc25bee568a",
      commitShort: "6efbaae", commitMessage: null, branch: null, dirty: false, builtAt: null };
    return signedProfile(chainIdentity, async rig => {
      const fork = { activationHeight: 0, activated: true, currentHeight: 646 };
      const info = { forks: { osDenomination: fork, signatureDomain: fork, web2ProofBinding: fork, referenceBlockRoom10: fork },
        forkScheduleDigest: "ab".repeat(32), chainId: rig.chain.chainId, nodeVersion };
      const local = { ...newOwner(), chainIdentity };
      expect(substrate.qualifiedWindowBuild(info, local)).toMatch(/^[0-9a-f]{64}$/);
      expect(await substrate.bindProofRoute(() => local, chainIdentity, async () => info).checkRoute({ chainIdentity }))
        .toBe(local.connectionId);
      for (const patch of [{ commit: undefined }, { commit: null }, { commit: "6efbaae" }, { commit: "a".repeat(40) },
        { dirty: undefined }, { dirty: null }, { dirty: "false" }, { dirty: true }, { version: "1.0.0-rc.33" }, { commitShort: "6efbaaf" }]) {
        expect(() => substrate.qualifiedWindowBuild({ ...info, nodeVersion: { ...nodeVersion, ...patch } }, local)).toThrow();
      }
    }, undefined, { commit: nodeVersion.commit, reportedVersion: nodeVersion.version });
  });

  it("rejects a replaced connection with identical answers even just before the save", () =>
    signedProfile(chainIdentity, async () => {
      const local = newOwner();
      let live = local;
      const owner = substrate.bindProofRoute(() => live, chainIdentity, facts);
      await owner.checkRoute({ chainIdentity });
      const node = scriptedNode({ connections: [local.connectionId], networkInfos: [await facts()] });
      await proveOwn(node, { buyerPayment: true, reads: { ...node.reads, endpoint } });
      live = { ...local };
      await expect(owner.checkRoute({ chainIdentity })).rejects.toThrow();
      live = local;
      await expect(owner.checkRoute({ chainIdentity })).rejects.toThrow();
    }));

  it("rejects a different signed profile for the same endpoint and chain", async () => {
    let owner!: ReturnType<typeof substrate.bindProofRoute>;
    await signedProfile(chainIdentity, async () => {
      const local = newOwner();
      owner = substrate.bindProofRoute(() => local, chainIdentity, facts);
      await owner.checkRoute({ chainIdentity });
    });
    await signedProfile(chainIdentity, async () => {
      await expect(owner.checkRoute({ chainIdentity })).rejects.toThrow();
    });
  });

  it("rejects an answer change between the block scan and closing observations", () =>
    signedProfile(chainIdentity, async () => {
      const info = await facts();
      const node = scriptedNode({ connections: [newOwner().connectionId], networkInfos: [info] });
      await expect(proveOwn(node, { reads: { ...node.reads, endpoint,
        call: async (message, data) => message === "getNetworkInfo" && node.blocksRead.length
          ? envelope(200, { ...info, nodeVersion: { ...info.nodeVersion, dirty: true } })
          : node.reads.call(message, data),
      } })).rejects.toMatchObject(refusal);
      expect(node.blocksRead.length).toBeGreaterThan(0);
    }));
});

it("keeps the identical window held on rc.33", async () => {
  const node = scriptedNode({ networkInfos: [{ ...ROOM10_INFO, nodeVersion: { version: "1.0.0-rc.33" } }] });
  await expect(proveOwn(node)).rejects.toMatchObject({ code: substrate.FATE_UNPROVEN });
});

function signedProfile(...[genesis, run, select, build]: Parameters<typeof profile>) {
  return profile(genesis, run, select, build ?? { reportedVersion: "1.0.0-rc.35", commit: "6efbaae1d337adc89009955b59585dc25bee568a" });
}
