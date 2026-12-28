import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const supported = Number(process.versions.node.split(".")[0]) >= 22;

if (supported) test("a payment in the commitment second never predates the seller commitment on either reader", async t => {
  const { createInstalledPurchaseNode } = await import("./fixtures/qualification-installed-purchase-node.mjs");
  const node = createInstalledPurchaseNode({ feeForm: "strings" });
  t.after(node.close);
  let now = 2_100_000_000_123;
  t.mock.method(Date, "now", () => now);
  async function blockTime(blockNumber, buyer) {
    const body = JSON.stringify({ method: "nodeCall", params: [{ message: "getBlockByNumber", data: { blockNumber } }] });
    const answer = await node.fetch("https://rpc.invalid/", { body }, buyer);
    return (await answer.json()).response.content.timestamp;
  }
  function apply(hash, type, nonce) {
    node.receive(JSON.stringify({ hash, content: { from: "writer", type, nonce } }));
    return node.inclusion(hash).blockNumber;
  }
  const commitment = apply("commitment", "storageProgram", 1), committedAt = node.now();
  const first = await blockTime(commitment, false);
  now++;
  const payment = apply("payment", "native", 2), paidAt = node.now();
  const included = await blockTime(payment, true);
  assert.ok(included * 1000 >= committedAt);
  assert.equal(first * 1000, committedAt);
  assert.equal(included * 1000, paidAt);
  now += 5000;
  assert.equal(node.now(), paidAt + 5000);
  assert.equal(await blockTime(payment, false), included);
  assert.equal(await blockTime(commitment, true), first);
});

if (supported) test("the fixture seller takes an immediate write lock and commits or rolls back on disk", async t => {
  const { default: SellerDatabase } = await import("./fixtures/qualification-installed-sqlite.mjs");
  const directory = mkdtempSync(join(tmpdir(), "seller-transactions-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "store.sqlite");
  const db = new SellerDatabase(file);
  const other = new SellerDatabase(file, { fileMustExist: true });
  try {
    db.exec("CREATE TABLE writes (id INTEGER PRIMARY KEY)");
    const write = db.transaction(() => {
      assert.equal(db.inTransaction, true);
      assert.throws(() => other.exec("BEGIN IMMEDIATE"), /locked/);
      db.exec("INSERT INTO writes DEFAULT VALUES");
      return 1;
    });
    assert.equal(write.immediate(), 1);
    assert.throws(() => db.transaction(() => {
      db.exec("DELETE FROM writes");
      throw new Error("cancel");
    }).immediate(), /cancel/);
    assert.equal(db.inTransaction, false);
  } finally { other.close(); db.close(); }
  const reopened = new SellerDatabase(file, { readonly: true, fileMustExist: true });
  try {
    assert.equal(reopened.prepare("SELECT count(*) AS count FROM writes").get().count, 1);
    assert.throws(() => reopened.exec("DELETE FROM writes"), /readonly/);
  } finally { reopened.close(); }
});
