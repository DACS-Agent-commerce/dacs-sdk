import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

const ADDRESS = `0x${"c".repeat(64)}`;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function makeStorageTx({ nonce, referenceBlock, label = "a" }: { nonce: number; referenceBlock: number; label?: string }) {
  const logicalAddress = `dacs4:test:${label}`;
  const storageAddress = `stor-${digest(`${label}:${nonce}`).slice(0, 40)}`;
  const content = {
    type: "storageProgram",
    from: ADDRESS,
    from_ed25519_address: ADDRESS,
    to: storageAddress,
    amount: "0",
    nonce,
    timestamp: 1_793_102_400_000 + nonce,
    reference_block: referenceBlock,
    data: [
      "storageProgram",
      {
        operation: "CREATE_STORAGE_PROGRAM",
        programName: `TEST-${label}`,
        storageAddress,
        data: { label },
        metadata: { logicalAddress },
      },
    ],
    gcr_edits: [{ type: "nonce", operation: "add", account: ADDRESS, amount: 1, isRollback: false }],
  };
  return {
    hash: digest(JSON.stringify(content)),
    content,
    signature: { type: "ed25519", data: `0x${"1".repeat(128)}` },
  };
}

async function loadHelper() {
  try {
    return await import("../helpers/reference-block-node.mjs");
  } catch {
    return null;
  }
}

describe("rule-enforcing reference-block test node", () => {
  it("exports createReferenceBlockNode and enforces ROOM 10 and ROOM 1 at confirm, broadcast and block creation", async () => {
    const helper = await loadHelper();
    expect(helper, "test/helpers/reference-block-node.mjs must exist").not.toBeNull();
    const { createReferenceBlockNode } = helper!;

    for (const [room10, room] of [[true, 10], [false, 1]] as const) {
      const node = createReferenceBlockNode({ head: 100, room10, address: ADDRESS });
      const info = await node.handle({ method: "nodeCall", params: [{ message: "getNetworkInfo", data: {} }] });
      expect(info.response.forks.referenceBlockRoom10).toEqual({ activated: room10 });

      // Confirm succeeds at head = ref + room, refuses at head = ref + room + 1.
      const atBoundary = makeStorageTx({ nonce: 1, referenceBlock: 100, label: `ok-${room}` });
      node.head = 100 + room;
      const okConfirm = await node.handle({ method: "execute", params: [{ extra: "confirmTx", data: atBoundary }] });
      expect(okConfirm.response.data.valid).toBe(true);

      node.head = 100 + room + 1;
      const refusedConfirm = await node.handle({ method: "execute", params: [{ extra: "confirmTx", data: atBoundary }] });
      expect(refusedConfirm.response.data.valid).toBe(false);
      expect(refusedConfirm.response.data.transaction).toBeNull();

      // Broadcast of an earlier valid confirmation is still refused once head moved past ref + room.
      const refusedBroadcast = await node.handle({ method: "execute", params: [{ extra: "broadcastTx", data: okConfirm }] });
      expect(refusedBroadcast.result).toBe(400);
      expect(node.number).toBe(0);
      expect(node.programs(`dacs4:test:ok-${room}`)).toEqual([]);

      // Making a block executes an in-ROOM write at ref + room (forged block = ref + room + 1).
      const execNode = createReferenceBlockNode({ head: 100, room10, address: ADDRESS });
      execNode.onBroadcast = () => "dropped";
      const inWindowTx = makeStorageTx({ nonce: 1, referenceBlock: 100, label: `exec-${room}` });
      const confirmed = await execNode.handle({ method: "execute", params: [{ extra: "confirmTx", data: inWindowTx }] });
      expect(confirmed.response.data.valid).toBe(true);
      await execNode.handle({ method: "execute", params: [{ extra: "broadcastTx", data: confirmed }] });
      execNode.head = 100 + room;
      const forged = execNode.makeBlock([inWindowTx.hash]);
      expect(forged.executed).toEqual([inWindowTx.hash]);
      expect(forged.blockNumber).toBe(100 + room + 1);
      expect(execNode.number).toBe(1);
      expect(execNode.programs(`dacs4:test:exec-${room}`)).toEqual([inWindowTx.hash]);
    }
  });

  it("supports both expired variants (listed as failed within 5 x ROOM, or dropped) without applying anything", async () => {
    const helper = await loadHelper();
    expect(helper).not.toBeNull();
    const { createReferenceBlockNode } = helper!;

    // Variant 1: listed as failed within 5 * ROOM blocks, and dropped past 5 * ROOM.
    const failNode = createReferenceBlockNode({ head: 100, room10: true, expiredMode: "fail", address: ADDRESS });
    failNode.onBroadcast = () => "dropped";
    const tx1 = makeStorageTx({ nonce: 1, referenceBlock: 100, label: "fail-variant" });
    const conf1 = await failNode.handle({ method: "execute", params: [{ extra: "confirmTx", data: tx1 }] });
    await failNode.handle({ method: "execute", params: [{ extra: "broadcastTx", data: conf1 }] });
    failNode.head = 111; // 111 - 100 = 11 > 10 (out of ROOM), <= 50 (within 5 * ROOM)
    const listedFail = failNode.makeBlock([tx1.hash]);
    expect(listedFail.executed).toEqual([]);
    expect(listedFail.failed).toEqual([tx1.hash]);
    expect(failNode.number).toBe(0);
    expect(failNode.programs("dacs4:test:fail-variant")).toEqual([]);
    const txReply = await failNode.handle({ method: "nodeCall", params: [{ message: "getTxByHash", data: { hash: tx1.hash } }] });
    expect(txReply.result).toBe(200);
    expect(txReply.response.status).toBe("failed");
    const blockReply = await failNode.handle({ method: "nodeCall", params: [{ message: "getBlockByNumber", data: { blockNumber: 112 } }] });
    expect(blockReply.response.content.ordered_transactions).toContain(tx1.hash);

    // Beyond 5 * ROOM (head - ref > 50): cannot even be listed as failed; dropped.
    const pastListing = createReferenceBlockNode({ head: 100, room10: true, expiredMode: "fail", address: ADDRESS });
    pastListing.onBroadcast = () => "dropped";
    const txPast = makeStorageTx({ nonce: 1, referenceBlock: 100, label: "past-5x" });
    const confPast = await pastListing.handle({ method: "execute", params: [{ extra: "confirmTx", data: txPast }] });
    await pastListing.handle({ method: "execute", params: [{ extra: "broadcastTx", data: confPast }] });
    pastListing.head = 151; // 151 - 100 = 51 > 50
    const droppedPast = pastListing.makeBlock([txPast.hash]);
    expect(droppedPast.executed).toEqual([]);
    expect(droppedPast.failed).toEqual([]);
    expect(droppedPast.dropped).toEqual([txPast.hash]);

    // Variant 2: dropped on expiry.
    const dropNode = createReferenceBlockNode({ head: 100, room10: true, expiredMode: "drop", address: ADDRESS });
    dropNode.onBroadcast = () => "dropped";
    const tx2 = makeStorageTx({ nonce: 1, referenceBlock: 100, label: "drop-variant" });
    const conf2 = await dropNode.handle({ method: "execute", params: [{ extra: "confirmTx", data: tx2 }] });
    await dropNode.handle({ method: "execute", params: [{ extra: "broadcastTx", data: conf2 }] });
    dropNode.head = 111;
    const dropped = dropNode.makeBlock([tx2.hash]);
    expect(dropped.executed).toEqual([]);
    expect(dropped.failed).toEqual([]);
    expect(dropped.dropped).toEqual([tx2.hash]);
    expect(dropNode.number).toBe(0);
    const absentReply = await dropNode.handle({ method: "nodeCall", params: [{ message: "getTxByHash", data: { hash: tx2.hash } }] });
    expect(absentReply.result).toBe(400);
  });

  it("executes at most one transaction per account number, within a block and across blocks", async () => {
    const helper = await loadHelper();
    expect(helper).not.toBeNull();
    const { createReferenceBlockNode } = helper!;

    const node = createReferenceBlockNode({ head: 100, room10: true, address: ADDRESS });
    node.onBroadcast = () => "dropped";
    const first = makeStorageTx({ nonce: 1, referenceBlock: 100, label: "same-nonce-1" });
    const second = makeStorageTx({ nonce: 1, referenceBlock: 100, label: "same-nonce-2" });
    const c1 = await node.handle({ method: "execute", params: [{ extra: "confirmTx", data: first }] });
    const c2 = await node.handle({ method: "execute", params: [{ extra: "confirmTx", data: second }] });
    await node.handle({ method: "execute", params: [{ extra: "broadcastTx", data: c1 }] });
    await node.handle({ method: "execute", params: [{ extra: "broadcastTx", data: c2 }] });

    const block1 = node.makeBlock([first.hash, second.hash]);
    expect(block1.executed).toEqual([first.hash]);
    expect(block1.refused).toContain(second.hash);
    expect(node.number).toBe(1);

    // Trying to execute the second one in a subsequent block is also refused.
    const block2 = node.makeBlock([second.hash]);
    expect(block2.executed).toEqual([]);
    expect(block2.refused).toContain(second.hash);
    expect(node.number).toBe(1);
    expect(node.programs("dacs4:test:same-nonce-1")).toEqual([first.hash]);
    expect(node.programs("dacs4:test:same-nonce-2")).toEqual([]);
  });

  it("enforces the old rule (head reference at each confirmation, room 1, recorded network info, 5x failed window) and lets bytes reconfirmed 10 blocks later land", async () => {
    const helper = await loadHelper();
    expect(helper).not.toBeNull();
    const { createReferenceBlockNode } = helper!;

    const node = createReferenceBlockNode({ head: 100, rule: "old", address: ADDRESS });
    expect(node.room()).toBe(1);
    const info = await node.handle({ method: "nodeCall", params: [{ message: "getNetworkInfo", data: {} }] });
    expect(info.response.forks.referenceBlockRoom10).toBeUndefined();
    expect(info.response.nodeVersion.version).toBe("0.9.8");
    expect(info.response.nodeVersion.commit).toBe("e6af8f4023fa4e77f482503dae97f1ca00834bf9");

    // Signed at block 100, confirmed at 100, dropped; then reconfirmed and sent again 10 blocks later (at 110) -> lands in 111!
    const tx = makeStorageTx({ nonce: 1, referenceBlock: 100, label: "old-reconfirm" });
    node.onBroadcast = () => "dropped";
    const c1 = await node.handle({ method: "execute", params: [{ extra: "confirmTx", data: tx }] });
    expect(c1.response.data.valid).toBe(true);
    expect(c1.response.data.reference_block).toBe(100);
    await node.handle({ method: "execute", params: [{ extra: "broadcastTx", data: c1 }] });

    node.head = 110;
    const c2 = await node.handle({ method: "execute", params: [{ extra: "confirmTx", data: tx }] });
    expect(c2.response.data.valid).toBe(true);
    expect(c2.response.data.reference_block).toBe(110);
    node.onBroadcast = () => {};
    const b2 = await node.handle({ method: "execute", params: [{ extra: "broadcastTx", data: c2 }] });
    expect(b2.result).toBe(200);
    expect(node.number).toBe(1);
    expect(node.programs("dacs4:test:old-reconfirm")).toEqual([tx.hash]);

    // Room 1 keeps an expired record for 5 * 1 = 5 blocks and lists it as failed, then drops beyond 5.
    const failOld = createReferenceBlockNode({ head: 100, rule: "old", expiredMode: "fail", address: ADDRESS });
    failOld.onBroadcast = () => "dropped";
    const txFail = makeStorageTx({ nonce: 1, referenceBlock: 100, label: "old-fail" });
    const cf = await failOld.handle({ method: "execute", params: [{ extra: "confirmTx", data: txFail }] });
    await failOld.handle({ method: "execute", params: [{ extra: "broadcastTx", data: cf }] });
    failOld.head = 105; // 105 - 100 = 5 <= 5 * 1
    expect(failOld.makeBlock([txFail.hash]).failed).toEqual([txFail.hash]);
  });

  it("gives content without a signed reference_block a fresh window on each confirmation under the new rule, and answers both 400 and 404 not-found forms", async () => {
    const helper = await loadHelper();
    expect(helper).not.toBeNull();
    const { createReferenceBlockNode } = helper!;

    const node = createReferenceBlockNode({ head: 100, rule: "new", room10: true, notFoundMode: "404", address: ADDRESS });
    const withRef = makeStorageTx({ nonce: 1, referenceBlock: 100, label: "no-ref" });
    const contentNoRef = Object.fromEntries(Object.entries(withRef.content).filter(([name]) => name !== "reference_block"));
    const txNoRef = {
      hash: digest(JSON.stringify(contentNoRef)),
      content: contentNoRef,
      signature: withRef.signature,
    };

    // Not-found 404 form carries checkedThroughBlock = head.
    const nfStatus = await node.handle({ method: "nodeCall", params: [{ message: "getTransactionStatus", data: { hash: txNoRef.hash } }] });
    const nfBody = await node.handle({ method: "nodeCall", params: [{ message: "getTxByHash", data: { hash: txNoRef.hash } }] });
    expect(nfStatus).toEqual({ result: 404, response: { state: "unknown", checkedThroughBlock: 100 }, require_reply: false, extra: { reason: "not_found" } });
    expect(nfBody).toEqual({ result: 404, response: null, require_reply: false, extra: { reason: "not_found", checkedThroughBlock: 100 } });

    // Confirmed at 100, dropped; then reconfirmed at 115 (past 100 + 10) -> gets fresh window at 115 and lands!
    node.onBroadcast = () => "dropped";
    const c1 = await node.handle({ method: "execute", params: [{ extra: "confirmTx", data: txNoRef }] });
    expect(c1.response.data.valid).toBe(true);
    expect(c1.response.data.reference_block).toBe(100);
    await node.handle({ method: "execute", params: [{ extra: "broadcastTx", data: c1 }] });

    node.head = 115;
    const c2 = await node.handle({ method: "execute", params: [{ extra: "confirmTx", data: txNoRef }] });
    expect(c2.response.data.valid).toBe(true);
    expect(c2.response.data.reference_block).toBe(115);
    node.onBroadcast = () => {};
    await node.handle({ method: "execute", params: [{ extra: "broadcastTx", data: c2 }] });
    expect(node.number).toBe(1);
    expect(node.programs("dacs4:test:no-ref")).toEqual([txNoRef.hash]);
  });
});
