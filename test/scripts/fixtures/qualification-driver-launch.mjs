import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkDriverOutput, runDriverChild } from "../../../scripts/qualification-two-process.mjs";
import { runReleaseCommand } from "../../../scripts/release-command.mjs";
import { leaseFor } from "./qualification-installed-purchase-transport.mjs";

const launches = new WeakMap(), seconds = 55;

/** Starts a bounded installed child. Closes only the descriptor opened here. */
export async function launchDriver(options) {
  const { consumer, configPath, passphraseFile, input, approvalChannel, signalAfter, loader, rawInput } = options;
  const driverPath = join(consumer, "qualification-client-driver.mjs");
  const passphraseFd = typeof passphraseFile === "number" ? passphraseFile : openSync(passphraseFile, "r");
  let lease, preload;
  try {
    if (loader) {
      lease = leaseFor(loader, signalAfter);
      preload = join(consumer, "register.mjs");
      const hook = new URL("qualification-installed-driver-loader.mjs", import.meta.url);
      const registration = { ...loader, lease: lease.current.id, driver: pathToFileURL(driverPath).href };
      writeFileSync(preload, "import { install } from " + JSON.stringify(hook.href) + ";\ninstall(" + JSON.stringify(registration) + ");",
        { flag: "wx", mode: 0o600 });
    }
    const start = (command, args, settings) => {
      if (rawInput !== undefined) args[2] = rawInput;
      const child = spawn(command, [...(loader ? ["--import", preload] : []), ...args], settings);
      if (lease) lease.current.child = child;
      return child;
    };
    const result = await runDriverChild({ nodeBinary: process.execPath, driverPath, configPath, input, passphraseFd,
      approvalChannel, cwd: consumer, env: process.env, seconds, start });
    if (result.timedOut || result.signal || result.cause) throw Error(result.stderr || "fixture_child_failed", { cause: result.cause });
    const lines = result.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    const answer = { exitCode: result.exitCode, lines, stderr: result.stderr };
    launches.set(answer, options);
    return answer;
  } finally {
    if (typeof passphraseFile !== "number") closeSync(passphraseFd);
    if (preload) unlinkSync(preload);
    await lease?.end();
  }
}

/** Relaunches the same buyer on its retained store and original host channel. */
export function restartDriver(first, options) {
  const saved = launches.get(first);
  if (!saved) throw Error("fixture_launch_missing");
  for (const key of ["configPath", "passphraseFile", "approvalChannel"]) {
    if (options[key] !== saved[key]) throw Error("fixture_restart_mismatch");
  }
  return launchDriver(options);
}

/** Spawns a direct composition case with no preload and optional descriptor three. */
export async function runComposeBuyerCase({ consumer, configPath, passphraseFile, input, caseName }) {
  const fd = passphraseFile && openSync(passphraseFile, "r");
  try {
    const path = join(import.meta.dirname, "qualification-compose-buyer-child.mjs");
    const result = await runReleaseCommand(process.execPath, [path, configPath, JSON.stringify(input), caseName], {
      cwd: consumer, seconds, env: { NODE_NO_WARNINGS: "1" }, maxOutputBytes: 4096,
      start: (file, args, settings) => spawn(file, args, { ...settings, stdio: ["ignore", "pipe", "pipe", ...(fd ? [fd] : [])] }),
    });
    if (result.exitCode !== 0) throw Error(result.stderr || "composition_child_failed");
    return JSON.parse(result.stdout);
  } finally { if (fd) closeSync(fd); }
}

const stdout = lines => lines.map(line => JSON.stringify(line) + "\n").join("");
export async function checked(lines) {
  const { PAID_WRITE_FEE_CEILING_OS: ceilingOs } = await import("@kynesyslabs/dacs-client");
  return checkDriverOutput(stdout(lines), { ceilingOs });
}

export async function assertCompletedPurchase(result, world, total = "3000000000", options) {
  const { lines, exitCode, stderr } = result;
  assert.equal(exitCode, 0, stderr);
  const observed = await world.observe(options);
  const { jobId, agreementCreateTxHash, paymentTxHash } = observed;
  assert.ok(lines[0].operationId);
  assert.deepEqual(lines, [
    { event: "operation", operationId: lines[0].operationId },
    { event: "paid-write", kind: "agreement-create", hash: agreementCreateTxHash, feeTotalOs: total },
    { event: "paid-write", kind: "payment", hash: paymentTxHash, feeTotalOs: total },
    { outcome: "deliverable-verified", jobId, agreementCreateTxHash, paymentTxHash },
  ]);
  assert.equal(world.checkpoint().agreements, 1);
  assert.equal(world.checkpoint().payments, 1);
  assert.equal(world.checkpoint().appliedPayments, 1);
  return observed;
}

export const event = (w, name) => {
  const rows = w.trace().filter(row => row.name === name);
  assert.equal(rows.length, 1, name);
  return rows[0];
};

export function refusal(result, code, exit = 1) {
  assert.equal(result.exitCode, exit, result.stderr);
  assert.equal(result.lines.at(-1)?.code, code, result.stderr);
  assert.ok(result.stderr.includes(code));
  assert.ok(!result.lines.some(line => line.outcome === "deliverable-verified"));
}

/** The highest whole-DEM fee per write at which both writes and the Agreement storage reserve stay within the 18 DEM ceiling. */
export const HIGHEST_FEE_DEM = 7;

/** Runs both purchase factories at the quoted fee per write and checks the wallet preview and confirmed charges. */
export async function assertFeeCeiling(world, feeDem) {
  const { CREATE_STORAGE_RESERVE_OS: reserveOs } = await import("@kynesyslabs/dacs-client");
  const purchaseOs = fee => 2n * BigInt(fee) * 1_000_000_000n + BigInt(reserveOs);
  assert.ok(purchaseOs(HIGHEST_FEE_DEM) <= 18_000_000_000n && purchaseOs(HIGHEST_FEE_DEM + 1) > 18_000_000_000n);
  // The node quotes the network fee on top of one DEM of gas, with no RPC or additional fee, throughout the purchase.
  const quote = { networkFee: feeDem - 1, rpcFee: 0, additionalFee: 0 };
  world.node.fees = quote;
  const result = await world.run();
  for (const name of ["createProtocolPurchases", "createPurchaseService"]) assert.equal(event(world, name).feeCeilingOs, "18000000000");
  assert.deepEqual(world.node.feeQuotes.purchase, quote);
  if (feeDem > HIGHEST_FEE_DEM) {
    assert.equal(result.exitCode, 1);
    assert.equal(event(world, "fee-refused").code, "write-fee-cap");
    return;
  }
  await assertCompletedPurchase(result, world, "7000000000");
  assert.deepEqual(world.node.feeQuotes.readback, quote);
  const [create, payment] = world.asked().filter(request => request.method === "sendTransaction");
  // The CREATE's debit is its fee and one DEM of Agreement storage.
  assert.equal(create.content.debit.totalOs, "8000000000");
  // The native wallet preview includes gas and the network and RPC fees, without storage.
  assert.equal(BigInt(payment.content.debit.totalOs) - BigInt(payment.content.amountOs), 7_000_000_000n);
  await assertCheckedPurchase(result.lines);
}

export async function assertCheckedPurchase(lines) {
  const passed = await checked(lines);
  assert.equal(passed.outcome, "passed");
  assert.equal(passed.jobId, lines[3].jobId);
  assert.deepEqual(passed.paidWrites.map(write => write.hash), lines.slice(1, 3).map(write => write.hash));
  for (const index of [1, 2]) {
    await assert.rejects(checked(lines.filter((_, i) => i !== index)));
    const over = lines.with(index, { ...lines[index], feeTotalOs: "18000000001" });
    await assert.rejects(checked(over), { code: "fee_total_over_ceiling" });
  }
  await assert.rejects(checked([lines[0], { ...lines[1], hash: lines[2].hash }, ...lines.slice(2)]));
  await assert.rejects(checked([...lines.slice(0, 3), { outcome: lines[3].outcome, jobId: passed.jobId }]));
}

/** Probe the loader in a separate process so its fetch and module hooks stay local. */
export function assertEnrollmentIdentity() {
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { install } from "./qualification-installed-driver-loader.mjs";
    install({});
    const original = Object.freeze({ close() {} });
    const open = globalThis.purchaseFixture.wrap("openBuyerEnrollment", async () => original);
    assert.equal(await open({}), original);
  `], { cwd: import.meta.dirname, timeout: 10000 });
}
