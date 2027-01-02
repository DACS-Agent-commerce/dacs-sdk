import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { nodeInclusionForms } from "../helpers/node-transaction-answer.mjs";

// Load the receipt evaluator and its proof builder together.
const receiptModule = "../../src/substrate/evidence/receipt.ts";
const builderModule = "./fixtures/evidence-state/builder.ts";
const hasReceipts = existsSync(new URL(receiptModule, import.meta.url));

it.skipIf(!hasReceipts)("keeps an uncommitted write unresolved and checks its reported block", async () => {
  // Use the fixture profile just as in evidence-receipt.test.ts.
  vi.doMock("../../src/substrate/evidence/types.js", async original => ({
    ...await original<Record<string, unknown>>(),
    PHASE1_PROFILE_REVISION: "fixture-profile-v1",
  }));
  const { buildSignedChain, FIXTURE_TX_A: hash } = await import(builderModule);
  const { expectedPeerWrite, whatWriteDid } = await import(receiptModule);
  const block = 104;
  const chain = buildSignedChain({
    startHeight: 100, blockCount: 6,
    transactionsFor: (_index: number, height: number) => height === block ? [hash] : [],
  });
  const { owner, input, raw, trust, genesisHash, chainId } = chain;
  const { logicalAddress, value } = chain.tree.items[0];
  const row = { hash, blockNumber: block, status: "confirmed", content: { from: owner, nonce: 3 } };
  const write = expectedPeerWrite(
    { writer: owner, logicalAddress, record: value }, input.packet.value.cells[0], row,
    { chain: { genesisHash, chainId }, kind: "vet-receipt" },
  );
  expect(write).not.toBeNull();
  const read = (status: unknown, finalResultFrom: number | "not-active") =>
    whatWriteDid(write, { status, row, finalResultFrom }, { input, raw, trust });

  const { committed, pending } = nodeInclusionForms(block);
  expect(await read(committed, "not-active")).toEqual({ did: "stored", block });
  // Without a committed result nothing is said about the write yet, whichever block the answer names.
  expect.soft(await read(pending, "not-active")).toEqual({
    did: "unknown", reason: "receipt-not-final",
  });
  expect.soft(await read(nodeInclusionForms(block - 1).pending, block + 1)).toEqual({
    did: "unknown", reason: "receipt-not-final",
  });
  // Once committed, an answer that names another block contradicts the proof.
  expect.soft(await read(nodeInclusionForms(block - 1).committed, block + 1)).toEqual({
    did: "unknown", reason: "evidence-contradictory",
  });
});
