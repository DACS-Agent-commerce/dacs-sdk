import { expect, it } from "vitest";
import { createDemosSource, readStoredWrite, startFor, storageLimits } from "../../../src/substrate/evidence/index.js";
import type { EvidenceReason, RenewedWays } from "../../../src/substrate/evidence/index.js";
import type { SavedStart } from "../../../src/substrate/evidence/start.js";
import { writeGone } from "../../../src/substrate/evidence/stored.js";
import { buildSignedChain, FIXTURE_TX_A, FIXTURE_TX_B, makeTree } from "../fixtures/evidence-state/builder.js";

const FIRST = 100, EXECUTION = 110;

// One signed chain whose newest block can be moved. Only the block numbers count here, never the running time of the test.
function world({ blocks = 780, changedBy = FIXTURE_TX_A, listedAgain = -1, removed = false } = {}) {
  const owner = "0x" + "12".repeat(32), writer = "did:demos:agent:" + owner.slice(2);
  const logicalAddress = "dacs2:composite:01ARZ3NDEKTSV4RRFFQ69G5FA0:subject";
  const record = { overallDecision: "pass", signature: { signer: writer, value: "test" } };
  const all = makeTree(owner, [{ label: "vet", logicalAddress, value: record, createdByTx: FIXTURE_TX_A, lastModifiedByTx: changedBy }]);
  const tree = removed ? makeTree(owner, [{ label: "other", logicalAddress: logicalAddress + ":other", value: { other: true } }]) : all;
  const { trust, raw, validatorRows } = buildSignedChain({
    owner, tree, widePoolFrom: null, validatorCount: 1, shardSize: 1, startHeight: FIRST, blockCount: blocks,
    transactionsFor: (_, h) => (h === EXECUTION || h === listedAgain ? [FIXTURE_TX_A] : h === EXECUTION + 1 ? [FIXTURE_TX_B] : []),
  });
  const node = { tip: 0, bad: -1, stopAt: -1, ask: (() => {}) as (height: number) => void };
  const froms: number[] = [], reasons: EvidenceReason[] = [], anchors: number[][] = [], saved: SavedStart[] = [];
  const item = all.items[0]!, entry = removed ? tree.absenceEntryFor(logicalAddress, item.storageAddress) : tree.entries[item.storageAddress];
  const source = createDemosSource({
    node: "https://offline.invalid", limits: storageLimits(0),
    async fetchImpl(_url, init) {
      if (init?.method === "GET") return removed ? new Response("{}", { status: 404 }) : Response.json({ success: true, storageAddress: item.storageAddress, data: item.value });
      const { message, data } = JSON.parse(String(init?.body)).params[0];
      const reply = (response: unknown) => Response.json({ result: 200, response });
      if (message === "getStorageProof") return reply({ proofs: [entry], asOfBlock: node.tip - 1 });
      if (message === "getValidatorSet") return reply({ blockNumber: data.blockNumber, validators: validatorRows });
      if (message !== "getBlockSegment") throw new Error(message);
      const to = Math.min(data.to, node.tip);
      expect(to - data.from).toBeLessThan(256);
      froms.push(data.from);
      node.ask(data.from);
      const headers = raw.blocks.slice(data.from - FIRST, to - FIRST + 1).map(b => b.number === node.bad ? { ...b, signatures: {} } : b);
      return reply({ from: data.from, to, head: node.tip, headers });
    },
  });
  const row = { hash: FIXTURE_TX_A, blockNumber: EXECUTION, status: "confirmed", content: { from: owner, nonce: 3, type: "storageProgram",
    data: ["storageProgram", { operation: "CREATE_STORAGE_PROGRAM", storageAddress: item.storageAddress, programName: item.record.programName, data: record }] } };
  function reader(distance: number) {
    node.tip = EXECUTION + distance;
    const state = JSON.parse(raw.blocks[node.tip - 1 - FIRST]!.contentBytes);
    return {
      source, start: trust, clock: () => ({ evaluatedAtMs: state.timestamp * 1000, clockUncertaintyMs: 0 }),
      maxFutureSkewMs: 0, finalResultFrom: "not-active" as const,
      async readTransaction() { return { row, status: { state: "included", blockNumber: EXECUTION } }; },
      startAt(height: number) {
        const prior = saved.slice().reverse().find(block => block.height <= height);
        return prior ? startFor(trust.chain, trust.signing, prior) : trust;
      },
      onReached(block: SavedStart) { saved.push(block); }, onUnknown(reason: EvidenceReason) { reasons.push(reason); },
      onAnchor(anchor: number, execution: number) { anchors.push([anchor, execution]); },
      expected: { writer, logicalAddress, record, transactionHash: FIXTURE_TX_A, nativeAddress: item.storageAddress },
    };
  }
  const read = (distance: number, renewed?: RenewedWays, signal?: AbortSignal) =>
    readStoredWrite({ ...reader(distance), ...(renewed && { renewed }), ...(signal && { signal }) });
  const gone = (distance: number) => writeGone({ ...reader(distance), renewed: new Map() });
  const block = raw.blocks[EXECUTION - FIRST]!;
  const stored = { state: "stored", reason: "verified", block: { height: EXECUTION, hash: block.hash, timestampMs: JSON.parse(block.contentBytes).timestamp * 1000 } };
  return { read, gone, node, froms, reasons, anchors, saved, stored };
}

it("proves a record inside the reach as before, with and without the memory", async () => {
  const w = world({ blocks: 300 });
  for (const renewed of [undefined, new Map()]) {
    expect(await w.read(255, renewed)).toMatchObject(w.stored);
    expect(renewed?.size ?? 0).toBe(0);
  }
  expect(w.anchors).toEqual([[EXECUTION + 255, EXECUTION], [EXECUTION + 255, EXECUTION]]);
});

it("refuses a record one block outside the reach without the memory and proves it anew with it", async () => {
  const w = world({ blocks: 300 });
  expect(await w.read(256)).toEqual({ state: "unknown", reason: "history-too-long", next: "new-check" });
  expect(w.froms).toEqual([]);
  expect(await w.read(256, new Map())).toMatchObject(w.stored);
  expect(w.froms.length).toBeGreaterThan(1);
});

// With one block every 10 seconds these are 30, 45 and 120 minutes.
it("proves a record again after 180, 270 and 720 blocks, and goes on from the blocks it already checked", async () => {
  const w = world(), renewed: RenewedWays = new Map();
  for (const distance of [180, 270, 720]) expect(await w.read(distance, renewed)).toMatchObject(w.stored);
  w.froms.length = 0;
  expect(await w.read(750, renewed)).toMatchObject(w.stored);
  expect(Math.min(...w.froms)).toBeGreaterThan(EXECUTION);
  // An older answer of a node gets the whole way again.
  expect(await w.read(300, renewed)).toMatchObject(w.stored);
  expect(w.saved.every(block => block.height < EXECUTION)).toBe(true);
});

it("a stop in the middle proves nothing, and a restart proves the record anew", async () => {
  const w = world(), stop = new AbortController();
  w.node.ask = from => { if (from > EXECUTION + 256) stop.abort(); };
  expect(await w.read(660, new Map(), stop.signal)).toMatchObject({ state: "unknown" });
  w.node.ask = () => {};
  expect(await w.read(660, new Map())).toMatchObject(w.stored);
});

it("an old record that was changed, listed twice or has an unsigned block on its way is not proven anew", async () => {
  expect(await world({ blocks: 420, changedBy: FIXTURE_TX_B }).read(300, new Map())).toMatchObject({ state: "unknown" });
  expect(await world({ blocks: 420, listedAgain: EXECUTION + 280 }).read(300, new Map())).toMatchObject({ state: "unknown" });
  const w = world({ blocks: 420 }), renewed: RenewedWays = new Map();
  w.node.bad = EXECUTION + 200;
  expect(await w.read(300, renewed)).toMatchObject({ state: "unknown" });
  expect(renewed.size).toBe(0);
  w.node.bad = -1;
  expect(await w.read(300, renewed)).toMatchObject(w.stored);
});

it("tells a record that was replaced or removed for good from one that cannot be proven now", async () => {
  for (const change of [{ changedBy: FIXTURE_TX_B }, { removed: true }]) {
    const w = world({ blocks: 420, ...change });
    for (const distance of [40, 300]) {
      expect(await w.read(distance, new Map())).toMatchObject({ state: "unknown" });
      expect(await w.gone(distance)).toBe(true);
    }
    // Every doubt is no: the state is not newer than the write, or a block on the way is not signed.
    expect(await w.gone(1)).toBe(false);
    w.node.bad = EXECUTION + 200;
    expect(await w.gone(300)).toBe(false);
  }
  const w = world({ blocks: 420 });
  for (const distance of [40, 300]) expect(await w.gone(distance)).toBe(false);
});
