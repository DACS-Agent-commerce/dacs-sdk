import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";

const [path, input] = process.argv.slice(2);
const config = JSON.parse(readFileSync(path));
const { trace, totals = ["3000000000", "3000000000"] } = config;
appendFileSync(trace, input + "\n");
const launch = readFileSync(trace, "utf8").trim().split("\n").length;
const scenario = launch === 1 ? config.scenario : config.readback;
const emit = value => console.log(JSON.stringify(value));
const agreementCreateTxHash = "agreement-hash", paymentTxHash = scenario === "other-hash" ? "other" : "payment-hash";
const jobId = scenario === "other-job" ? "another" : "job";
const agreement = { event: "paid-write", kind: "agreement-create", hash: agreementCreateTxHash, feeTotalOs: totals[0] };
const payment = { event: "paid-write", kind: "payment", hash: paymentTxHash, feeTotalOs: totals[1] };

async function approvals() {
  const client = await import("@kynesyslabs/dacs-client");
  const stopped = () => false, step = client.openChildApprovalStep({ fd: 4, stopped });
  const { approval } = step, feeCeilingOs = client.PAID_WRITE_FEE_CEILING_OS;
  let db;
  try {
    let ops;
    if (isBuiltin("node:sqlite")) {
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(":memory:");
      db.exec(client.PURCHASE_STATE_SCHEMA);
      ops = client.createPurchaseOperations({ db, store: client.createSqlitePurchaseStore(),
        handoffSecret: randomBytes(32).toString("hex"), handoffTtlMs: 1000, now: () => 0 });
    } else {
      // Node 20 has no SQLite. Approval prepares purchase queries but must never read a purchase.
      const unexpectedRead = () => assert.fail("unexpected purchase read during approval");
      db = { prepare: () => ({ get: unexpectedRead }) };
      ops = { get: unexpectedRead };
    }
    const host = client.createBuyerHostInputs({ db, ops, selection: { listingId: config.listingId },
      publicOrigin: config.publicOrigin, stopped, approval, feeCeilingOs, enrollment: { entriesFor: () => [] } });
    const authorize = client.createPaidSendAuthorizer({ approval, stopped });
    const pending = new Map(), counts = { previews: 0, permits: 0, sends: 0 };
    const wallet = {
      preparePaidWrite(content, options) {
        assert.equal(options.feeCeilingOs, feeCeilingOs);
        const prepared = {};
        pending.set(prepared, content);
        counts.previews++;
        return { prepared, content };
      },
      authorizePaidWrite(prepared, content) {
        assert.deepEqual(pending.get(prepared), content);
        assert.ok(pending.delete(prepared));
        appendFileSync(trace + ".permits", "issued\n");
        return Object.freeze({ number: ++counts.permits });
      },
      request() { counts.sends++; },
    };
    async function ask(request) {
      if ("message" in request || request.method === "sign") return host.approve(request);
      try { return (await authorize(wallet, request, { feeCeilingOs })).number; }
      catch (error) { return error.code; }
    }
    const requests = JSON.parse(readFileSync(config.requests)), outcomes = [];
    if (config.concurrent) outcomes.push(...await Promise.all(requests.map(ask)));
    else for (const request of requests) outcomes.push(await ask(request));
    writeFileSync(trace + ".answers", JSON.stringify({ outcomes, counts, bytes: requests.map(client.canonicalize) }));
    return counts.permits === 2 && outcomes.every(value => value === true || typeof value === "number");
  } finally { step.close(); db?.close?.(); }
}

if (scenario?.startsWith("approval-") && !await approvals()) process.exitCode = 1;
else if (scenario === "hang") setInterval(() => {}, 60000);
else if (scenario === "crash") { emit(agreement); process.exitCode = 1; }
else if (scenario !== "no-lines") {
  if (scenario === "exit-seller") {
    const { pid, child } = JSON.parse(readFileSync(config.listener));
    process.kill(pid, 0);
    process.kill(child, 0);
    process.kill(pid, "SIGKILL");
    const alive = target => { try { process.kill(target, 0); return true; } catch (error) { return error.code !== "ESRCH"; } };
    while (alive(pid) || alive(child) || alive(-pid)) await new Promise(resolve => setImmediate(resolve));
  }
  if (scenario === "wrong-hash") payment.hash = "wrong";
  if (scenario === "missing") delete payment.feeTotalOs;
  if (scenario === "fee-null" || scenario === "null") payment.feeTotalOs = null;
  if (scenario === "over") payment.feeTotalOs = "18000000001";
  if (scenario === "duplicate-fee-line") emit(payment);
  if (scenario === "unknown-kind") emit({ ...payment, kind: "other" });
  if (!["no-fee-lines", "one-fee-line", "duplicate-fee-line"].includes(scenario)) emit(agreement);
  if (scenario !== "no-fee-lines") emit(payment);
  if (scenario === "no-terminal") emit({ event: "stopped", operationId: "operation" });
  else emit({ outcome: "deliverable-verified", jobId, agreementCreateTxHash, paymentTxHash });
  if (scenario === "late-failure") process.exitCode = 1;
}
