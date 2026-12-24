// Starts, kills and restarts the processes of one fixture purchase, and owns everything they leave behind.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PAID_WRITE_FEE_CEILING_OS } from "@kynesyslabs/dacs-client";
import { runDriverChild } from "../../../scripts/qualification-two-process.mjs";
import { cleanChildEnvironment } from "../../../scripts/qualification-mode-guard.mjs";
import { packages } from "../../../scripts/release-checks.mjs";
import { runReleaseCommand } from "../../../scripts/release-command.mjs";
import { createLoopbackTestTlsMaterial } from "../../../packages/dacs-client/test/helpers/loopback-test-tls.mjs";
import { openScriptedApprovalChannel } from "../../../packages/dacs-client/test/helpers/scripted-approval-channel.mjs";
import { startFixtureNode } from "./fixture-node.mjs";
import { createWallet, prepareBuyer, prepareSeller, SELLER_ORIGIN } from "./parties.mjs";
import { answerSellerHolds } from "./seller-holds.mjs";

export const BARRIER_WAIT_MS = 30_000, KIT_START_WAIT_MS = 60_000, KILL_EXIT_WAIT_MS = 10_000, CHILD_SECONDS = 100;
const root = resolve(import.meta.dirname, "../../.."), driver = "qualification-client-driver.mjs", CONTROL_LIMIT = 4096;
const helper = name => new URL("../../../packages/dacs-seller/test/helpers/" + name, import.meta.url).href;
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code !== "ESRCH") throw error; return false; } };
let consumer;

/**
 * Packs the five packages and unpacks them once into an empty consumer. Their dependencies come from the locked workspace, so this
 * needs no registry.
 */
export function packedConsumer() {
  if (consumer) return consumer;
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "two-process-consumer-"))), modules = join(directory, "node_modules");
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  for (const { name, directory: source } of packages) {
    const [{ filename }] = JSON.parse(execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", directory],
      { cwd: join(root, source), maxBuffer: 8 << 20, stdio: ["ignore", "pipe", "pipe"] }));
    mkdirSync(join(modules, name), { recursive: true });
    execFileSync("tar", ["-xzf", join(directory, filename), "--strip-components=1", "-C", join(modules, name)]);
  }
  for (const prefix of ["", "@kynesyslabs"]) for (const name of readdirSync(join(root, "node_modules", prefix))) {
    if (!name.startsWith(".") && !existsSync(join(modules, prefix, name))) symlinkSync(join(root, "node_modules", prefix, name), join(modules, prefix, name));
  }
  copyFileSync(join(root, "scripts", driver), join(directory, driver));
  copyFileSync(new URL("kit-child.mjs", import.meta.url), join(directory, "kit-child.mjs"));
  return consumer = directory;
}

/** A consumer of its own whose installed files have `edits` applied, for a run that must fail without one protection. */
export function editedConsumer(directory, edits) {
  const copy = join(directory, "consumer"), scope = "node_modules/@kynesyslabs";
  mkdirSync(join(copy, "node_modules"), { recursive: true });
  for (const name of [driver, "kit-child.mjs"]) copyFileSync(join(packedConsumer(), name), join(copy, name));
  cpSync(join(packedConsumer(), scope), join(copy, scope), { recursive: true, verbatimSymlinks: true });
  for (const name of readdirSync(join(packedConsumer(), "node_modules"))) if (name !== "@kynesyslabs" && !existsSync(join(copy, "node_modules", name))) {
    symlinkSync(realpathSync(join(packedConsumer(), "node_modules", name)), join(copy, "node_modules", name));
  }
  for (const [file, from, to] of edits) {
    const path = join(copy, file), before = readFileSync(path, "utf8"), after = before.replace(from, to);
    assert.notEqual(after, before, file + " " + from);
    writeFileSync(path, after);
  }
  return copy;
}

/** The loopback listener both children report to. A barrier answers only after `release`. */
async function openControl(jobs) {
  const token = randomBytes(32).toString("hex"), barriers = new Map(), deliveries = [];
  const slot = name => barriers.get(name) ?? barriers.set(name, { reached: Promise.withResolvers(), released: Promise.withResolvers() }).get(name);
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) if ((text += chunk).length > CONTROL_LIMIT) return request.destroy();
    if (request.headers.authorization !== "Bearer " + token) return response.writeHead(403).end();
    const { name, value } = JSON.parse(text);
    if (name === "job") jobs.add(value);
    else if (name === "delivery") deliveries.push(value);
    else if (name === "barrier") {
      slot(value.name).reached.resolve(value.state);
      await slot(value.name).released.promise;
    } else return response.writeHead(400).end();
    response.end();
  });
  await new Promise((done, refuse) => server.once("error", refuse).listen(0, "127.0.0.1", done));
  return { address: { url: "http://127.0.0.1:" + server.address().port + "/", token }, port: server.address().port, deliveries,
    reached: name => slot(name).reached.promise, release: name => slot(name).released.resolve(),
    close: () => new Promise(done => { for (const { released } of barriers.values()) released.resolve(); server.close(done); server.closeAllConnections(); }) };
}

/** Rejects when `promise` takes longer than a barrier may, or when the child that should reach it ends first. */
async function within(promise, name, child, wait = BARRIER_WAIT_MS) {
  const ended = child.finished.then(result => { throw Object.assign(Error("child_ended_before:" + name + " " + describe(result)), { result }); });
  ended.catch(() => {});
  const timer = new AbortController();
  try {
    return await Promise.race([promise, ended, sleep(wait, null, { signal: timer.signal, ref: false }).then(() => { throw Error("barrier_timeout:" + name); })]);
  } finally { timer.abort(); }
}
const describe = ({ exitCode, signal, stdout, stderr }) => JSON.stringify({ exitCode, signal, stdout: stdout.slice(-1500), stderr: stderr.slice(-3000) });

// A preload given to this process, such as a host's own file ownership shim, also applies to its children.
function ownPreloads() {
  return process.execArgv.flatMap((flag, index, all) => ["--require", "-r"].includes(flag) ? [flag, all[index + 1]] : flag.startsWith("--require=") ? [flag] : []);
}

/**
 * Runs `work` with a node, a seller directory with a published Listing and a buyer. `edits` changes the installed files, `answer`
 * and `decideHold` replace the buyer's and the seller's operator, and `fees` sets the node's fees. Everything started or written
 * here is gone when this returns or throws.
 */
export async function withHarness({ edits = [], answer = () => true, decideHold, fees } = {}, work) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "two-process-"))), jobs = new Set(), children = [], closers = [];
  const own = close => { closers.push(close); };
  own(() => rmSync(directory, { recursive: true, force: true }));
  let failure, outcome;
  try {
    const cwd = edits.length ? editedConsumer(directory, edits) : packedConsumer(), tls = createLoopbackTestTlsMaterial(), caFile = join(directory, "node-ca.pem");
    writeFileSync(caFile, tls.cert, { mode: 0o600 });
    const wallets = { buyer: await createWallet(), seller: await createWallet() }, parties = { buyer: wallets.buyer.address, seller: wallets.seller.address };
    const node = await startFixtureNode({ directory, tls, parties });
    own(node.stop);
    if (fees) await node.setFees(fees);
    const control = await openControl(jobs);
    own(control.close);
    const dataDirectory = join(directory, "seller"), sellerRoot = realpathSync(join(cwd, "node_modules/@kynesyslabs/dacs-seller"));
    const seller = await prepareSeller({ dataDirectory, wallet: wallets.seller, rpcUrl: node.launch.endpoint, enrollmentAttestationKey: node.trustedNode.publicKey });
    await node.seed(seller);
    const buyer = prepareBuyer({ directory, wallet: wallets.buyer, node, ...seller });
    const { channel, asked } = await openScriptedApprovalChannel({ answer });
    own(() => channel.close());
    const passphraseFd = openSync(buyer.passphraseFile, "r");
    own(() => closeSync(passphraseFd));
    const holds = answerSellerHolds({ dataDirectory, jobs, decide: decideHold });
    own(async () => { await holds.close(); if (holds.errors.length) throw holds.errors[0]; });
    const env = { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, NODE_NO_WARNINGS: "1", NODE_EXTRA_CA_CERTS: caFile };
    const kitConfig = join(directory, "kit.json");
    writeFileSync(kitConfig, JSON.stringify({ dataDirectory, seller: seller.config, launch: node.launch, railAuthority: seller.railAuthority,
      seamUrl: helper("fixture-deployment-seam.mjs"), sessionKey: randomBytes(32).toString("hex") }), { mode: 0o600, flag: "wx" });
    let kit, launches = 0;

    function preload(name, options, lines = []) {
      const path = join(directory, name + "-" + ++launches + ".mjs"), signerFile = path + ".signer";
      writeFileSync(path, ["import { install } from " + JSON.stringify(new URL("fixture-loader.mjs", import.meta.url).href) + ";", ...lines,
        "install(" + JSON.stringify({ ...options, control: control.address, signerFile }) + ");"].join("\n"), { mode: 0o600, flag: "wx" });
      return { path, signerFile };
    }
    /** Wraps one started process. `kill` ends its whole group and waits until it is gone. */
    function track(name, signerFile, begin) {
      const listening = Promise.withResolvers(), child = { name, output: "", listening: listening.promise };
      const start = path => (file, args, settings) => {
        const started = spawn(file, [...ownPreloads(), "--import", pathToFileURL(path).href, ...args], settings);
        child.pid = started.pid;
        started.stdout.on("data", chunk => { if (/^kit-listening .+\n/m.test(child.output += chunk)) listening.resolve(); });
        return started;
      };
      child.finished = begin(start);
      child.finished.catch(() => {});
      const end = async signal => {
        if (child.pid && alive(child.pid)) process.kill(signal === "SIGKILL" ? -child.pid : child.pid, signal);
        const late = await Promise.race([child.finished.then(() => false), sleep(KILL_EXIT_WAIT_MS * (signal === "SIGKILL" ? 1 : 3), true, { ref: false })]);
        if (late && signal !== "SIGKILL") return end("SIGKILL");
        if (late) throw Error("child_did_not_exit:" + name);
        return child.finished;
      };
      /** The wallet's own signature count: null when the counter never reported. */
      child.signer = () => {
        if (!existsSync(signerFile)) return null;
        const lines = readFileSync(signerFile, "utf8").trim().split("\n");
        return lines[0] !== "ready" ? null : { loads: lines.filter(line => line === "load").length, signatures: lines.filter(line => line.startsWith("sign")).length };
      };
      children.push(Object.assign(child, { kill: () => end("SIGKILL"), stop: () => end("SIGTERM"), reach: barrier => within(control.reached(barrier), barrier, child) }));
      return child;
    }
    const h = {
      node, parties, jobs, control, dataDirectory, buyerStore: buyer.durableStoreDir, input: buyer.input, buyerConfig: buyer.configPath, kitConfig, directory, describe, asked,
      sellerAsked: holds.asked, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, history: async () => node.history(),
      /** Starts the seller and waits until it listens. With `listen: false` it returns at once. */
      async startKit({ holdDelivery = false, listen = true, guard = "testnet-tp1", seam = true } = {}) {
        const guardUrl = pathToFileURL(join(sellerRoot, "src/kit-operation-guard.mjs")).href;
        const { path, signerFile } = preload("kit", { holdDelivery }, [
          "import { engageFixtureDeploymentSeam } from " + JSON.stringify(helper("fixture-deployment-seam.mjs")) + ";",
          "import { registerKitGuardFixture } from " + JSON.stringify(helper("kit-guard-fixture-register.mjs")) + ";",
          ...seam ? ["engageFixtureDeploymentSeam({ kit: " + JSON.stringify(sellerRoot) + " });"] : [],
          "registerKitGuardFixture([" + JSON.stringify(guardUrl) + "], { initial: " + JSON.stringify(guard) + " });"]);
        const child = track("kit", signerFile, start => runReleaseCommand(process.execPath, [join(cwd, "kit-child.mjs"), kitConfig],
          { cwd, env: cleanChildEnvironment(env), seconds: CHILD_SECONDS, start: start(path) }));
        if (!listen) return child;
        await within(child.listening, "kit-listening", child, KIT_START_WAIT_MS);
        child.report = JSON.parse(/^kit-listening (.+)$/m.exec(child.output)[1]);
        assert.equal(child.report.publicOrigin, SELLER_ORIGIN);
        assert.deepEqual(child.report.listingPin, { listingId: buyer.input.listing.listingId, version: buyer.input.listing.version, contentHash: buyer.input.listing.contentHash });
        return kit = child;
      },
      /** Starts the installed driver on the buyer's one store, passphrase descriptor and approval channel. */
      startClient({ holdDelivery = false, pauseAt, input = buyer.input } = {}) {
        const { path, signerFile } = preload("client", { sellerOrigin: SELLER_ORIGIN, kitUrl: kit?.report.url, holdDelivery, pauseAt });
        return track("client", signerFile, start => runDriverChild({ nodeBinary: process.execPath, driverPath: join(cwd, driver), configPath: buyer.configPath, input,
          passphraseFd, approvalChannel: channel, cwd, env, seconds: CHILD_SECONDS, start: start(path) }));
      },
      runClient: options => h.startClient(options).finished,
      /** Reads the published Listing with the release tools' reader. `changes` replaces members of its input. */
      async readListing(changes = {}) {
        const { listingId, endpoint } = buyer.input.listing, input = { listingId, publicOrigin: endpoint, pinnedIdentity: buyer.input.pinnedIdentity, ...changes };
        const reader = fileURLToPath(new URL("listing-child.mjs", import.meta.url));
        const result = await runReleaseCommand(process.execPath, [...ownPreloads(), reader, JSON.stringify(input)], { cwd: root, seconds: CHILD_SECONDS,
          env: { ...env, DACS_RELEASE_NODE_RPC_URL: node.launch.endpoint, DACS_RELEASE_SELLER_CLAIM: wallets.seller.claim } });
        assert.equal(result.exitCode, 0, describe(result));
        return JSON.parse(result.stdout);
      },
    };
    outcome = await work(h);
    assert.deepEqual((await node.state()).refusals, [], "the node refused a read");
  } catch (error) { failure = error; }
  const errors = [];
  for (const child of children.reverse()) await child.kill().catch(error => errors.push(error));
  for (const close of closers.reverse()) try { await close(); } catch (error) { errors.push(error); }
  if (children.some(child => child.pid && alive(child.pid)) || existsSync(directory)) errors.push(Error("teardown_incomplete"));
  if (failure) throw failure;
  if (errors.length) throw Object.assign(new AggregateError(errors, "teardown_failed: " + errors[0].message), { code: "teardown_failed" });
  return outcome;
}

export const digestOf = bytes => createHash("sha256").update(bytes).digest("hex");
