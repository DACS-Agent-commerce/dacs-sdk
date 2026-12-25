import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { deepFreeze } from "../../src/internal/deepFreeze.js";
import { demosSignedMessage, rebuildDemosSignedTransaction, withSignedReferenceBlock } from "../../src/substrate/demosSignedContent.js";
import { demosTransactionContentMatches } from "../../src/substrate/demosWriteEvidence.js";
import { nodeSearchRow, nodeStorageAnswer, nodeTransactionAnswer, unprovedReferenceBlocks } from "../helpers/node-transaction-answer.mjs";

type Content = Record<string, unknown>;
const recorded = JSON.parse(readFileSync(new URL(
  "./fixtures/demos-node-replies/transactions/native-payment.json", import.meta.url,
), "utf8")) as { reads: { getTxByHash: { hash: string; content: Content; signature: unknown; attrs: Content }; getNetworkInfo: unknown }; listRowContent: string };
const answer = recorded.reads.getTxByHash;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

// The orders the wallets sign in: a native transfer, a seller's CREATE, a buyer's CREATE, a payment-evidence CREATE prepared with its reference
// block and without it, and an approved native transfer.
const SIGNED_ORDERS = [
  "type,from,to,amount,data,nonce,timestamp,transaction_fee,from_ed25519_address,gcr_edits,reference_block",
  "amount,chainIdentity,data,from,from_ed25519_address,network,nonce,timestamp,to,transaction_fee,type,gcr_edits,reference_block",
  "amount,chainIdentity,data,from,network,nonce,timestamp,to,transaction_fee,type,from_ed25519_address,gcr_edits,reference_block",
  "type,from,to,amount,data,nonce,timestamp,transaction_fee,network,chainIdentity,reference_block,from_ed25519_address,gcr_edits",
  "type,from,to,amount,data,nonce,timestamp,transaction_fee,network,chainIdentity,from_ed25519_address,gcr_edits,reference_block",
  "amount,data,from,nonce,timestamp,to,transaction_fee,type,from_ed25519_address,gcr_edits,reference_block",
];

/** A transaction signed by a new key with its members in `order` and `referenceBlock`. */
function signedInOrder(order: string, referenceBlock = 9) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const from = `0x${publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex")}`;
  const members: Content = { type: "storageProgram", from, to: "stor-1", amount: "0", data: ["storageProgram", { z: 1, a: 2 }], nonce: 3, timestamp: 4,
    transaction_fee: { network_fee: "5", rpc_fee: "0", additional_fee: "0", rpc_address: null }, network: "testnet", chainIdentity: "c".repeat(64),
    from_ed25519_address: from, gcr_edits: [{ type: "nonce", account: from, amount: 1, txhash: "" }], reference_block: referenceBlock };
  const content = Object.fromEntries(order.split(",").map((member) => [member, members[member]]));
  const hash = sha(JSON.stringify(content));
  return { hash, content, signature: { type: "ed25519", data: `0x${sign(null, Buffer.from(hash), privateKey).toString("hex")}` } };
}

/** The comparison content for the node's answer to `signed`, with the network binding of the signed content restored as the callers do. */
function compared(signed: { hash: string; content: Content; signature: unknown }, transaction: Content, signedMessage: () => string | null = () => signed.hash) {
  const { network, chainIdentity } = signed.content;
  return withSignedReferenceBlock({ hash: signed.hash, sender: signed.content.from as string, signedContent: signed.content,
    content: { ...(transaction.content as Content), ...(network === undefined ? {} : { network, chainIdentity }) }, transaction, signedMessage });
}

describe("withSignedReferenceBlock", () => {
  const signedContent = JSON.parse(recorded.listRowContent) as Content & { gcr_edits: Content[] };
  for (const edit of signedContent.gcr_edits) edit.txhash = "";
  const payment = { hash: answer.hash, content: signedContent as Content, signature: answer.signature };

  it("adds the reference block a recorded payment signed, and changes nothing it is given", async () => {
    const transaction = deepFreeze(structuredClone(answer));
    const content = await compared(payment, transaction);
    expect(content).toEqual({ ...answer.content, reference_block: answer.attrs.reference_block });
    expect(demosTransactionContentMatches(payment.content, content as Content, payment.hash)).toBe(true);
  });

  it.each(SIGNED_ORDERS)("rebuilds a transaction signed in the order %s", async (order) => {
    const signed = signedInOrder(order);
    expect(await compared(signed, nodeTransactionAnswer(signed))).toHaveProperty("reference_block", 9);
  });

  it.each([
    ["an approved native transfer", SIGNED_ORDERS[5]!],
    ["a payment-evidence CREATE prepared without its reference block", SIGNED_ORDERS[4]!],
  ])("reads the reference block of %s only with the caller's signed copy", async (_name, order) => {
    const signed = signedInOrder(order), { from, network, chainIdentity } = signed.content, transaction = nodeTransactionAnswer(signed);
    const unordered = { from, reference_block: 9, ...(network === undefined ? {} : { network, chainIdentity }) };
    expect(await compared({ ...signed, content: unordered }, transaction)).not.toHaveProperty("reference_block");
    expect(await compared(signed, transaction)).toHaveProperty("reference_block", 9);
  });

  it("needs the caller's signed content, the served order or a known order to rebuild one signed in any other order", async () => {
    const [native, seller] = SIGNED_ORDERS.map((order) => order.split(","));
    const served = signedInOrder([...Object.keys(answer.content), "reference_block"].join()), servedAnswer = nodeTransactionAnswer(served);
    expect(await compared({ ...served, content: { from: served.content.from, reference_block: 9 } }, servedAnswer)).toHaveProperty("reference_block", 9);
    for (const order of [[...native!].reverse(), [...native!].sort(), [...seller!].sort(), ["reference_block", ...native!.slice(0, -1)], [...seller!.slice(0, -2), "reference_block", "gcr_edits"]]) {
      const signed = signedInOrder(order.join()), { from, network, chainIdentity } = signed.content;
      expect(await compared(signed, nodeTransactionAnswer(signed))).toHaveProperty("reference_block", 9);
      // The caller's copy without the signed order: only the network binding, the sender and the reference block.
      const unordered = { from, reference_block: 9, ...(network === undefined ? {} : { network, chainIdentity }) };
      expect(await compared({ ...signed, content: unordered }, nodeTransactionAnswer(signed))).not.toHaveProperty("reference_block");
    }
  });

  it.each(SIGNED_ORDERS)("takes only the member order from the caller's signed content, signed in the order %s", async (order) => {
    const signed = signedInOrder(order), transaction = deepFreeze(nodeTransactionAnswer(signed));
    const matches = async (change: Content) => {
      const own = { ...signed.content, ...change }, content = await compared({ ...signed, content: own }, transaction);
      return content !== null && demosTransactionContentMatches(own, content as Content, signed.hash);
    };
    expect(await matches({})).toBe(true);
    const { transaction_fee: fee, gcr_edits: [edit] } = signed.content as { transaction_fee: Content; gcr_edits: Content[] };
    for (const change of [{ type: "native" }, { to: "stor-2" }, { amount: "1" }, { nonce: 5 }, { timestamp: 5 }, { reference_block: 8 }, { data: ["storageProgram", { z: 1, a: 3 }] },
      { transaction_fee: { ...fee, network_fee: "6" } }, { gcr_edits: [{ ...edit, amount: 2 }] }, { from: `0x${"0".repeat(64)}` }, { from_ed25519_address: `0x${"0".repeat(64)}` },
      ...(Object.hasOwn(signed.content, "network") ? [{ network: "other" }, { chainIdentity: "d".repeat(64) }] : [])]) {
      expect(await matches(change), JSON.stringify(change)).toBe(false);
    }
    // Every value of the result is the answer's own, whatever the caller's copy says.
    const { network, chainIdentity } = signed.content, binding = network === undefined ? {} : { network, chainIdentity };
    expect(await compared({ ...signed, content: { ...signed.content, amount: "1", nonce: 5 } }, transaction)).toEqual({ ...transaction.content, ...binding, reference_block: 9 });
  });

  it.each(Object.entries(unprovedReferenceBlocks(answer, answer.attrs.reference_block as number)))("does not match the signed content with %s", async (_name, change) => {
    const signedMessage = vi.fn(() => payment.hash);
    const content = await compared(payment, { ...answer, ...change }, signedMessage);
    expect(content === null || !demosTransactionContentMatches(payment.content, content as Content, payment.hash)).toBe(true);
    expect(signedMessage).not.toHaveBeenCalled();
  });

  it("refuses any value in attrs other than the one the content already holds", async () => {
    const value = answer.attrs.reference_block as number, content = { ...answer.content, reference_block: value };
    const signedMessage = vi.fn(() => payment.hash);
    for (const beside of [value + 1, String(value), "text", -value, false, {}]) {
      expect(await compared(payment, { ...answer, content, attrs: { reference_block: beside } }, signedMessage), String(beside)).toBeNull();
    }
    for (const attrs of [{ reference_block: value }, { reference_block: null }, {}, null, undefined]) {
      expect(await compared(payment, { ...answer, content, attrs }, signedMessage)).toEqual(content);
    }
    expect(signedMessage).not.toHaveBeenCalled();
  });

  it("does not add a value that is not a safe integer, even one the signed content holds", async () => {
    for (const value of [2 ** 53, 9.5, -9]) {
      const signed = signedInOrder(SIGNED_ORDERS[0]!, value);
      expect(await compared(signed, nodeTransactionAnswer(signed))).not.toHaveProperty("reference_block");
    }
  });

  it("does not add a value the caller's signed content does not hold", async () => {
    const signed = signedInOrder(SIGNED_ORDERS[0]!), transaction = nodeTransactionAnswer(signed);
    for (const [reference_block, added] of [[9, true], [8, false], ["9", false]] as const) {
      const content = await withSignedReferenceBlock({ hash: signed.hash, sender: signed.content.from as string, signedContent: { ...signed.content, reference_block },
        content: transaction.content, transaction, signedMessage: () => signed.hash });
      expect(Object.hasOwn(content as Content, "reference_block")).toBe(added);
    }
  });

  it("needs the sender's signature over the message the caller names", async () => {
    const other = signedInOrder(SIGNED_ORDERS[0]!);
    for (const [signature, message] of [
      [other.signature, payment.hash], [undefined, payment.hash], [answer.signature, null], [answer.signature, `demos-tx:v1:1:${payment.hash}`],
      [{ type: "ed25519", data: "0x" }, payment.hash], [{ ...(answer.signature as Content), type: "falcon" }, payment.hash],
    ] as const) {
      expect(await compared(payment, { ...answer, signature }, () => message)).not.toHaveProperty("reference_block");
    }
  });

  it("returns the answer's content as it is when the signed content has no reference block, whatever attrs holds", async () => {
    const signedMessage = vi.fn(() => payment.hash);
    for (const attrs of [answer.attrs, { reference_block: "text" }, null, undefined]) {
      const transaction = { ...answer, attrs };
      const content = await withSignedReferenceBlock({ hash: payment.hash, sender: payment.content.from as string, signedContent: answer.content,
        content: transaction.content, transaction, signedMessage });
      expect(content).toBe(transaction.content);
    }
    expect(signedMessage).not.toHaveBeenCalled();
  });
});

describe("rebuildDemosSignedTransaction", () => {
  const NETWORK = "testnet", CHAIN = "c".repeat(64);
  type Answer = { hash: string; content: Content | null; signature: unknown; attrs?: unknown; blockNumber?: unknown };
  type Storage = Content & { metadata: { networkBinding?: { network: string; chainIdentity: string } } };
  const listing = (file: string) => (JSON.parse(readFileSync(new URL(
    `./fixtures/demos-node-replies/transactions/${file}`, import.meta.url,
  ), "utf8")) as { reads: { getTxByHash: Answer; storageProgram: Storage; searchStoragePrograms: unknown } }).reads;
  const rebuild = (transaction: Answer, hash = transaction.hash) => rebuildDemosSignedTransaction({ hash, transaction, network: NETWORK, chainIdentity: CHAIN });
  const without = (order: string) => order.split(",").filter((member) => member !== "reference_block").join();

  it("rebuilds a recorded Listing signed with sorted members, a network and a chain identity, and no reference block", () => {
    const { getTxByHash: transaction, storageProgram } = listing("kit-listing.json"), { network, chainIdentity } = storageProgram.metadata.networkBinding!;
    const signed = rebuildDemosSignedTransaction({ hash: transaction.hash, transaction: deepFreeze(structuredClone(transaction)), network, chainIdentity });
    expect(sha(JSON.stringify(signed!.content))).toBe(transaction.hash);
    expect(Object.keys(signed!.content).join()).toBe(without(SIGNED_ORDERS[1]!));
    expect(signed).toMatchObject({ hash: transaction.hash, signature: transaction.signature, content: { network, chainIdentity } });
    // Nothing but the hash tells which network was signed.
    expect(rebuildDemosSignedTransaction({ hash: transaction.hash, transaction, network, chainIdentity: CHAIN })).toBeNull();
  });

  it("gives scripted nodes the recorded answers' own form", () => {
    const { getTxByHash: transaction, storageProgram, searchStoragePrograms: rows } = listing("kit-listing.json"), { network, chainIdentity } = storageProgram.metadata.networkBinding!;
    const signed = rebuildDemosSignedTransaction({ hash: transaction.hash, transaction, network, chainIdentity })!;
    const { attrs, blockNumber } = transaction;
    expect(nodeTransactionAnswer(signed, { attrs, blockNumber })).toEqual(transaction);
    const { createdAt, updatedAt } = storageProgram;
    expect(nodeStorageAnswer(signed, { createdAt, updatedAt })).toEqual(storageProgram);
    expect([nodeSearchRow(storageProgram)]).toEqual(rows);
  });

  it("rebuilds a recorded Listing signed without a network or a chain identity", () => {
    const { getTxByHash: transaction } = listing("plain-listing.json");
    expect(Object.keys(rebuild(transaction)!.content).join()).toBe(without(SIGNED_ORDERS[0]!));
  });

  it("rebuilds a recorded payment signed with the reference block its answer has in attrs", () => {
    expect(rebuild(answer)!.content).toHaveProperty("reference_block", answer.attrs.reference_block);
  });

  it.each([...SIGNED_ORDERS.slice(0, 4), SIGNED_ORDERS[5]!, without(SIGNED_ORDERS[0]!), without(SIGNED_ORDERS[1]!)])("rebuilds the exact bytes signed in the order %s", (order) => {
    const signed = signedInOrder(order), attrs = { reference_block: 9 };
    expect(JSON.stringify(rebuild(nodeTransactionAnswer(signed, { attrs })))).toBe(JSON.stringify(signed));
  });

  it("rebuilds nothing signed in any other order", () => {
    const [native, seller, buyer, evidence, evidenceWithoutBlock, approved] = SIGNED_ORDERS.map((order) => order.split(","));
    for (const order of [evidenceWithoutBlock!.join(), without(buyer!.join()), without(evidence!.join()), without(approved!.join()), [...native!].reverse().join(), [...seller!].sort().join(), ["gcr_edits", ...native!.filter((member) => member !== "gcr_edits")].join()]) {
      expect(rebuild(nodeTransactionAnswer(signedInOrder(order), { attrs: { reference_block: 9 } }))).toBeNull();
    }
  });

  it("rebuilds nothing from an answer that differs from the signed content in one member", () => {
    const signed = signedInOrder(SIGNED_ORDERS[1]!), served = nodeTransactionAnswer(signed), { content } = served;
    const { "the signed value in the content and another in attrs": bothValues, ...changes } = unprovedReferenceBlocks(served, 9);
    for (const [name, change] of Object.entries({ ...changes,
      "another type": { content: { ...content, type: "native" } }, "another target": { content: { ...content, to: "stor-2" } },
      "another sender": { content: { ...content, from: `0x${"0".repeat(64)}` } }, "another key": { content: { ...content, from_ed25519_address: `0x${"0".repeat(64)}` } },
      "other data": { content: { ...content, data: ["storageProgram", { z: 1, a: 3 }] } }, "only a network": { content: { ...content, network: NETWORK } },
      "another member": { content: { ...content, extra: 1 } }, "no content": { content: null },
      "the hash of another transaction in an edit": { content: { ...content, gcr_edits: [{ ...(content.gcr_edits as Content[])[0], txhash: "a".repeat(64) }] } },
    })) expect(rebuild({ ...served, ...change }), name).toBeNull();
    // Both values are present, so the hash decides; a comparison of this answer still refuses it.
    expect(rebuild({ ...served, ...bothValues })).toHaveProperty("content.reference_block", 9);
    expect(rebuild(served, "a".repeat(64))).toBeNull();
    for (const value of [-1, 1.5]) expect(rebuild(nodeTransactionAnswer(signedInOrder(SIGNED_ORDERS[1]!, value)))).toBeNull();
    for (const transaction of [null, "text", []]) expect(rebuildDemosSignedTransaction({ hash: signed.hash, transaction, network: NETWORK, chainIdentity: CHAIN })).toBeNull();
  });
});

describe("demosSignedMessage", () => {
  const info = (signatureDomain: unknown, chainId: unknown = 1) => ({ chainId, forks: { signatureDomain } });
  it.each([
    ["the hash while the domain is inactive", recorded.reads.getNetworkInfo, 7, "ab"],
    ["the hash before the activation height", info({ activated: true, activationHeight: 8 }), 7, "ab"],
    ["the domain form from the activation height on", info({ activated: true, activationHeight: 7 }), 7, "demos-tx:v1:1:ab"],
    ["nothing without a height of the transaction", info({ activated: true, activationHeight: 7 }), undefined, null],
    ["nothing without an activation height", info({ activated: true, activationHeight: null }), 7, null],
    ["nothing without a chain id", info({ activated: true, activationHeight: 7 }, "1"), 7, null],
    ["nothing when the domain is not reported", info(undefined), 7, null],
    ["nothing for no answer", null, 7, null],
  ])("gives %s", (_name, networkInfo, blockNumber, expected) => {
    expect(demosSignedMessage(networkInfo, "ab", blockNumber)).toBe(expected);
  });
});
