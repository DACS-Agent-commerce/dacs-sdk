import { expect, it } from "vitest";
import { createDemosSource, EVIDENCE_HARD_LIMITS, readStoredWrite, startFor, storageLimits } from "../../../src/substrate/evidence/index.js";
import type { EvidenceReason, StorageReader } from "../../../src/substrate/evidence/index.js";
import type { SavedStart } from "../../../src/substrate/evidence/start.js";
import { buildSignedChain, FIXTURE_TX_A, FIXTURE_TX_B, makeTree } from "../fixtures/evidence-state/builder.js";

// Two purchases on one signed chain. The simulated installation persists only blocks
// received through onReached, never a transaction height or a node's choice of start.
function scenario(execution: number, tip: number, first = 100) {
  const owner = "0x" + "12".repeat(32), writer = "did:demos:agent:" + owner.slice(2);
  const records = [FIXTURE_TX_A, FIXTURE_TX_B].map((hash, i) => ({
    label: "vet" + i, logicalAddress: "dacs2:composite:01ARZ3NDEKTSV4RRFFQ69G5FA" + i + ":subject",
    value: { overallDecision: "pass", signature: { signer: writer, value: "test" } },
    createdByTx: hash, lastModifiedByTx: hash,
  }));
  const tree = makeTree(owner, records);
  const { trust, raw, input, validatorRows } = buildSignedChain({
    owner, tree, widePoolFrom: null, validatorCount: 1, shardSize: 1, startHeight: first, blockCount: tip - first + 1,
    transactionsFor: (_, h) => h === execution ? [FIXTURE_TX_A] : h === execution + 1 ? [FIXTURE_TX_B] : [],
  });
  const froms: number[] = [], reasons: EvidenceReason[] = [];
  const node = { span: Infinity, most: 256, bad: -1, pad: 0, padPerBlock: 0, statePad: 0, firstPad: 0 };
  function open(saved: SavedStart[] = []) {
    const source = createDemosSource({
      node: "https://offline.invalid", limits: storageLimits(0),
      async fetchImpl(url, init) {
        if (init?.method === "GET") {
          const { storageAddress, value } = tree.items.find(item => String(url).endsWith(item.storageAddress))!;
          return Response.json({ success: true, storageAddress, data: value });
        }
        const { message, data } = JSON.parse(String(init?.body)).params[0];
        const reply = (response: unknown, pad = 0) => new Response(JSON.stringify({ result: 200, response }) + " ".repeat(pad));
        if (message === "getStorageProof") return reply({ proofs: [tree.entries[data.storageAddresses[0]]], asOfBlock: raw.asOfBlock }, node.statePad);
        if (message === "getValidatorSet") return reply({ blockNumber: data.blockNumber, validators: validatorRows }, node.pad);
        if (message !== "getBlockSegment") throw new Error(message);
        const { from } = data, to = Math.min(data.to, from + node.span - 1);
        froms.push(from);
        if (to - from + 1 > node.most) return new Response("x".repeat(1_048_577));
        const headers = raw.blocks.slice(from - first, to - first + 1)
          .map(b => b.number === node.bad ? { ...b, signatures: {} } : b);
        return reply({ from, to, head: tip, headers }, headers.length * node.padPerBlock + (from === first ? node.firstPad : 0));
      },
    });
    function read(i = 0, startAt?: StorageReader["startAt"]) {
      const { logicalAddress, value: record, createdByTx: hash } = records[i]!;
      const { storageAddress, record: { programName } } = tree.items[i]!;
      const blockNumber = execution + i;
      const row = { hash, blockNumber, status: "confirmed", content: { from: owner, nonce: 3 + i, type: "storageProgram",
        data: ["storageProgram", { operation: "CREATE_STORAGE_PROGRAM", storageAddress, programName, data: record }] } };
      const reader: StorageReader = {
        source, start: trust, clock: () => input.clock!, maxFutureSkewMs: 0, finalResultFrom: "not-active",
        async readTransaction() { return { row, status: { state: "included", blockNumber } }; },
        startAt: startAt ?? (height => {
          const prior = saved.slice().reverse().find(block => block.height < height);
          return prior ? startFor(trust.chain, trust.signing, prior) : trust;
        }),
        onReached(block) { saved.push(block); },
        onUnknown(reason) { reasons.push(reason); },
      };
      return readStoredWrite({ ...reader, expected: { writer, logicalAddress, record, transactionHash: hash, nativeAddress: storageAddress } });
    }
    return { read, saved };
  }
  return { open, node, froms, reasons, trust };
}

it("resumes after 40 short signed walks, then proves a repeat and the next purchase", async () => {
  expect(EVIDENCE_HARD_LIMITS).toMatchObject({ maxHistoryBlocks: 256, maxHistoryWalks: 40 });
  const execution = 100 + 10_201, first = execution - 41;
  const s = scenario(execution, execution + 5, first), w = s.open();
  s.node.span = 2;
  expect(await w.read()).toEqual({ state: "unknown", reason: "evidence-unavailable", next: "read-again" });
  expect(s.froms).toHaveLength(40);
  expect(s.reasons).toEqual(["evidence-unavailable"]);
  expect(w.saved.map(b => b.height)).toEqual(Array.from({ length: 40 }, (_, i) => first + i + 1));

  s.node.span = Infinity;
  const restarted = s.open(JSON.parse(JSON.stringify(w.saved)));
  for (const i of [0, 0, 1]) {
    expect(await restarted.read(i)).toMatchObject({ state: "stored", block: { height: execution + i } });
    expect(s.froms.at(-1)).toBe(execution - 1);
  }
  expect(s.reasons).toHaveLength(1);
});

it("keeps only proven progress across a damaged segment and resumes below each execution", async () => {
  const s = scenario(110, 115), w = s.open();
  s.node.span = 5;
  s.node.bad = 107;
  for (let i = 0; i < 2; i++) expect(await w.read()).toMatchObject({ state: "unknown" });
  expect(w.saved.map(b => b.height)).toEqual([104]);
  expect(s.reasons).toHaveLength(2);
  s.node.bad = -1;
  s.node.span = Infinity;
  const restarted = s.open(JSON.parse(JSON.stringify(w.saved)));
  const reads = await Promise.all([restarted.read(1), restarted.read()]);
  expect(reads.map(answer => answer.state)).toEqual(["stored", "stored"]);
  expect(s.froms.slice(-2)).toEqual([104, 104]);
});

it("cuts a segment that is too large only together with its validator lists", async () => {
  const s = scenario(700, 740), w = s.open();
  Object.assign(s.node, { padPerBlock: 5_000, pad: 450_000 });
  expect(await w.read()).toMatchObject({ state: "stored" });
  expect(w.saved.length).toBeGreaterThan(0);
  expect(s.reasons).toEqual([]);
}, 30_000);

it("a cut segment that lists the record without its state block does not end the walk there", async () => {
  const s = scenario(140, 220), w = s.open();
  s.node.most = 85;
  expect(await w.read()).toMatchObject({ state: "stored" });
  expect(w.saved.map(b => b.height)).toEqual([139]);
  expect(s.froms).toEqual([100, 100, 100, 139]);
});

it("reserves state bytes only for the walk reaching the anchor", async () => {
  const s = scenario(356, 358), w = s.open();
  // Even the shortest prefix at 100 exceeds the space left by the state replies.
  Object.assign(s.node, { statePad: 900_000, firstPad: 160_000 });
  expect(await w.read()).toMatchObject({ state: "stored", block: { height: 356 } });
  expect(w.saved.map(b => b.height)).toEqual([355]);

  const restarted = s.open(JSON.parse(JSON.stringify(w.saved)));
  s.node.pad = 160_000; // Now the final validator list and state cannot fit together.
  for (let i = 0; i < 2; i++) {
    expect(await restarted.read()).toEqual({ state: "unknown", reason: "input-too-large", next: "read-again" });
  }
  expect(restarted.saved).toEqual(w.saved);
  s.node.pad = 0;
  for (const i of [0, 0, 1]) {
    expect(await restarted.read(i)).toMatchObject({ state: "stored", block: { height: 356 + i } });
  }
}, 30_000);

it("rejects an unrelated or malformed startAt before saving any progress", async () => {
  const s = scenario(106, 108), w = s.open();
  s.node.span = 5; // A valid first segment would advance to 104.
  const { chain, signing, checkpoint } = s.trust;
  for (const candidate of [
    { ...s.trust, signing: { ...signing, widePoolFrom: 1_000 } },
    { ...s.trust, signing: { ...signing, commitLock: false } },
    { ...s.trust, signing: { ...signing, shardSize: 2 } },
    { ...s.trust, chain: { ...chain, chainId: "other" } },
    { ...s.trust, chain: { ...chain, genesisHash: FIXTURE_TX_B } },
    { ...s.trust, checkpoint: { ...checkpoint, height: -1 } },
    { ...s.trust, checkpoint: { ...checkpoint, height: 100.5 } },
    { ...s.trust, checkpoint: { ...checkpoint, height: 107 } },
    { ...s.trust, checkpoint: { ...checkpoint, hash: "broken" } },
    { ...s.trust, checkpoint: null }, { ...s.trust, chain: undefined },
    { ...s.trust, signing: undefined }, null, undefined,
  ]) {
    for (let i = 0; i < 2; i++) {
      const answer = await w.read(0, () => candidate as StorageReader["start"]);
      expect(w.saved.map(b => b.height)).toEqual([]);
      expect(answer).toMatchObject({ state: "unknown", next: "new-check" });
    }
  }
  expect(s.froms).toEqual([]);
  expect(await w.read()).toMatchObject({ state: "stored", block: { height: 106 } });
  expect(w.saved.map(b => b.height)).toEqual([104]);
  const restarted = s.open(JSON.parse(JSON.stringify(w.saved)));
  for (const i of [0, 0, 1]) {
    expect(await restarted.read(i)).toMatchObject({ state: "stored", block: { height: 106 + i } });
  }
});
