import { expect, it } from "vitest";
import { catchUp, checkedBlocks, createDemosSource, readStoredWrite, startFor, storageLimits } from "../../../src/substrate/evidence/index.js";
import type { SavedStart } from "../../../src/substrate/evidence/start.js";
import { buildSignedChain, FIXTURE_TX_A, FIXTURE_TX_B, makeTree, makeValidator } from "../fixtures/evidence-state/builder.js";

it("counts a signature only after the validator becomes active, including blocks one and two", async () => {
  for (const height of [1, 2, 101]) {
    const cutoff = Math.max(0, height - 2);
    for (const validAt of new Set([cutoff, height - 1, height])) {
      const validator = makeValidator({ validAt });
      const { raw, trust } = buildSignedChain({
        startHeight: height - 1, blockCount: 2, shardSize: 1, validators: [validator],
      });
      const result = await checkedBlocks(raw, trust);
      if (validAt === cutoff) expect(result).toHaveLength(2);
      else expect(result).toEqual({ verdict: "unknown", reason: "proof-unverified" });
    }
  }
});

it("stops a purchase forty full walks into an 11,000 block gap and resumes from checked progress", async () => {
  const first = 100, tip = first + 11_000;
  const owner = "0x" + "12".repeat(32), writer = "did:demos:agent:" + owner.slice(2);
  const records = [FIXTURE_TX_A, FIXTURE_TX_B].map((hash, i) => ({
    label: "vet" + i, logicalAddress: "dacs2:composite:01ARZ3NDEKTSV4RRFFQ69G5FA" + i + ":subject",
    value: { overallDecision: "pass", signature: { signer: writer, value: "test" } },
    createdByTx: hash, lastModifiedByTx: hash,
  }));
  const tree = makeTree(owner, records);
  const { trust, raw, input, validatorRows } = buildSignedChain({
    owner, tree, startHeight: first, blockCount: tip - first + 1,
    widePoolFrom: null, validatorCount: 1, shardSize: 1,
    transactionsFor: (_, h) => h === tip - 2 ? [FIXTURE_TX_A] : h === tip - 1 ? [FIXTURE_TX_B] : [],
  });
  const limits: { done: number; all: number }[] = [];
  const requests: number[][] = [], saved: SavedStart[] = [], unexpected: string[] = [];
  const source = createDemosSource({
    node: "https://offline.invalid", limits: storageLimits(0),
    async fetchImpl(url, init) {
      if (init?.method === "GET") {
        const { storageAddress, value } = tree.items.find(item => String(url).endsWith(item.storageAddress))!;
        return Response.json({ success: true, storageAddress, data: value });
      }
      const { message, data } = JSON.parse(String(init?.body)).params[0];
      const reply = (response: unknown) => Response.json({ result: 200, response });
      if (message === "getStorageProof") return reply({ proofs: [tree.entries[data.storageAddresses[0]]], asOfBlock: raw.asOfBlock });
      if (message === "getValidatorSet") return reply({ blockNumber: data.blockNumber, validators: validatorRows });
      if (message !== "getBlockSegment") {
        unexpected.push(message);
        throw new Error(message);
      }
      const { from, to } = data;
      if (to > from) requests.push([from, to]);
      return reply({ from, to, head: tip, headers: raw.blocks.slice(from - first, to - first + 1) });
    },
  });
  function read(i: number, start = trust) {
    const { logicalAddress, value: record, createdByTx: hash } = records[i]!;
    const { storageAddress, record: { programName } } = tree.items[i]!;
    const blockNumber = tip - 2 + i;
    const row = { hash, blockNumber, status: "confirmed", content: { from: owner, nonce: 3 + i, type: "storageProgram",
      data: ["storageProgram", { operation: "CREATE_STORAGE_PROGRAM", storageAddress, programName, data: record }] } };
    return readStoredWrite({
      source, start, clock: () => input.clock!, maxFutureSkewMs: 0, finalResultFrom: "not-active",
      async readTransaction() { return { row, status: { state: "included", blockNumber } }; },
      onReached: block => saved.push(block),
      onHistoryLimit: progress => limits.push(progress),
      expected: { writer, logicalAddress, record, transactionHash: hash, nativeAddress: storageAddress },
    });
  }
  expect(await read(0)).toEqual({ state: "unknown", reason: "evidence-unavailable", next: "read-again" });
  expect(requests).toEqual(Array.from({ length: 40 }, (_, i) => [first + i * 255, first + (i + 1) * 255]));
  expect(saved).toHaveLength(40);
  const restart = startFor(trust.chain, trust.signing, JSON.parse(JSON.stringify(saved.at(-1))));
  expect(restart.checkpoint?.height).toBe(first + 10_200);
  const background: number[] = [];
  const result = await catchUp({
    start: restart,
    async read(from, count) {
      const blocks = raw.blocks.slice(from - first, from - first + count);
      return { blocks, validatorLists: [validatorRows], reachedTip: blocks.at(-1)!.number === tip };
    },
    async save(block) { background.push(block.height); },
  });
  expect(result.reachedTip).toBe(true);
  expect(background).toEqual([10_555, 10_810, 11_065, tip]);
  // The purchase still starts below its write even after the host has passed it.
  for (const i of [0, 0, 1]) expect(await read(i, restart)).toMatchObject({ state: "stored", block: { height: tip - 2 + i } });
  expect(unexpected).toEqual([]);
  expect(limits).toEqual([{ done: 10_200, all: 11_000 }]);
}, 60_000);
