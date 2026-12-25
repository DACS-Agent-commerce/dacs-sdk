// The offline node both processes of a fixture purchase use. It runs in its own process, so its ledger and history outlive a killed
// buyer or seller. It answers in the public node's own reply shapes over loopback HTTPS and refuses every read it does not know.
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { createServer } from "node:https";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "@kynesyslabs/dacs";
import { effectOf } from "./effect-history.mjs";
import { nodeHistoryPage, nodeSearchRow, nodeStorageAnswer, nodeTransactionAnswer } from "../../helpers/node-transaction-answer.mjs";
import { storageShape, transactionShape } from "./reply-shape.mjs";

const root = resolve(import.meta.dirname, "../../.."), entry = fileURLToPath(import.meta.url);
const FIRST_BLOCK = 3, REQUEST_LIMIT = 2 << 20, EXIT_WAIT_MS = 10_000, START_WAIT_MS = 30_000, KEEP_OPEN_MS = 900_000, HISTORY = "history.jsonl";
const recorded = path => JSON.parse(readFileSync(join(root, "conformance", path), "utf8")).body;

/** Starts the node process. The returned commands reject if the node refuses one or has stopped. */
export async function startFixtureNode({ directory, tls, parties }) {
  const child = fork(entry, [], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const pending = new Map(), held = new Map(), exited = new Promise(done => child.once("exit", done));
  let next = 0, stderr = "", alive = true;
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
  const slot = key => held.get(key) ?? held.set(key, Promise.withResolvers()).get(key);
  child.on("message", ({ id, value, error, event, key }) => {
    if (event === "held") return slot(key).resolve(value);
    const call = pending.get(id);
    pending.delete(id);
    return error ? call.reject(Error(error)) : call.resolve(value);
  });
  exited.then(() => {
    alive = false;
    for (const { reject } of [...pending.values(), ...held.values()]) reject(Error("fixture_node_stopped " + stderr));
  });
  const send = (name, value, signal = AbortSignal.timeout(START_WAIT_MS)) => {
    if (!alive) return Promise.reject(Error("fixture_node_stopped " + stderr));
    const call = Promise.withResolvers(), id = ++next;
    pending.set(id, call);
    signal.addEventListener("abort", () => call.reject(Error("fixture_node_timeout:" + name)), { once: true });
    child.send({ id, name, value });
    return call.promise;
  };
  const stop = async () => {
    if (!alive) return;
    child.kill("SIGTERM");
    if (await Promise.race([exited.then(() => false), sleep(EXIT_WAIT_MS, true, { ref: false })])) child.kill("SIGKILL");
    await exited;
  };
  try {
    const launch = await send("start", { directory, tls, parties });
    return { ...launch, pid: child.pid, stop,
      seed: value => send("seed", value), setFees: value => send("fees", value), hold: key => send("hold", key), release: key => send("release", key),
      setReadback: (key, mode) => send("readback", { key, mode }), setFlipped: value => send("flip", value), setCreatingFields: value => send("creatingFields", value), setSignatureDomain: value => send("signatureDomain", value), state: () => send("state"),
      held: key => { const { promise } = slot(key); promise.catch(() => {}); return promise; },
      history: () => existsSync(join(directory, HISTORY)) ? readFileSync(join(directory, HISTORY), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [] };
  } catch (error) { await stop(); throw error; }
}

async function openLedger({ directory, tls, parties }) {
  const { sharedPurchaseNode } = await import("../../kit-client/shared-purchase-node.mjs");
  const signing = await import("../../../packages/dacs-seller/test/helpers/enrollment-signing.mjs");
  const ledger = sharedPurchaseNode({ clock: { now: () => Date.now() } }), key = signing.testOnlyNodeKey(randomBytes(32).toString("hex"));
  const claims = Object.values(parties).map(address => "did:demos:agent:" + address.slice(2));
  const observations = "tp1-node-observations/", identity = new Map([[0, recorded(observations + "block0-2026-10-20.json")],
    ["0", recorded(observations + "genesis-string-zero-2026-10-20.json")], [1, recorded(observations + "block1-2026-10-20.json")],
    [2, recorded("tp1-node-observations-2026-11-08/block2-2026-11-08.json")]]);
  const second = JSON.parse(identity.get(2)), chainIdentity = JSON.parse(identity.get("0")).response.hash;
  const network = JSON.parse(recorded(observations + "network-2026-10-20.json"));
  // The client signs only for a node version of its own table whose fork state fits. The recorded answer is a 0.9.8 node's, and this node does
  // what the table says of that version: it takes a signed block height unchecked and never reports a transaction as failed.
  if (network.response.nodeVersion.version !== "0.9.8" || Object.hasOwn(network.response.forks, "referenceBlockRoom10")) throw Error("fixture_node_version_changed");
  const missing = { transaction: recorded(observations + "missing-tx.json"), status: recorded(observations + "missing-status.json") };
  const closed = new Map(), holds = new Map(), unreadable = new Set(), refusals = [], reads = {};
  const state = { fees: { networkFee: 1, rpcFee: 0, additionalFee: 0 }, flipped: false, creatingFields: false, signatureDomain: true, transmissions: 0, listing: null, launch: null };
  const shapes = { storage: new Set(), transaction: new Set() };
  const applied = () => [...ledger.applied.values()], heightOf = hash => [...ledger.applied.keys()].indexOf(hash) + FIRST_BLOCK;
  const tip = () => ledger.applied.size + FIRST_BLOCK - 1;
  const blockHash = height => height === FIRST_BLOCK - 1 ? second.response.hash : sha256Hex("fixture block " + height + " " + [...ledger.applied.keys()][height - FIRST_BLOCK]);
  const ok = response => ({ result: 200, response, require_reply: false, extra: null });
  const transactionAnswer = tx => nodeTransactionAnswer(tx, { blockNumber: heightOf(tx.hash) });
  const programsOf = keep => applied().filter(({ content }) => content.type === "storageProgram" && keep(content));
  const isEffect = (tx, name) => ledger.applied.has(tx.hash) && heightOf(tx.hash) > FIRST_BLOCK && effectOf(tx, parties).key === name;

  function record(transaction) {
    const fd = openSync(join(directory, HISTORY), "a", 0o600);
    try { writeSync(fd, JSON.stringify({ height: heightOf(transaction.hash), transaction }) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  }
  // A block closes at the first whole second after its transaction was signed, and never before the block below it.
  async function close(transaction) {
    const at = Math.ceil(transaction.content.timestamp / 1000);
    closed.set(transaction.hash, Math.max(at, ...closed.values()));
    await sleep(Math.max(0, at * 1000 - Date.now()));
  }
  function block(height) {
    const answer = structuredClone(second), hash = [...ledger.applied.keys()][height - FIRST_BLOCK];
    Object.assign(answer.response, { id: height + 1, number: height, hash: blockHash(height) });
    Object.assign(answer.response.content, { ordered_transactions: [hash], previousHash: blockHash(height - 1), timestamp: closed.get(hash) });
    return answer;
  }
  // With the flip, every read that names the chain gives an identity whose last digit differs.
  function identityBlock(number) {
    const body = identity.get(number);
    return state.flipped ? body.replaceAll(chainIdentity, chainIdentity.slice(0, -1) + (chainIdentity.endsWith("0") ? "1" : "0")) : body;
  }
  const forward = async body => (await ledger.fetch(ledger.endpoint, { method: "POST", body: JSON.stringify(body) })).json();
  const answers = {
    getChainIdentity: () => ({ status: 404, body: "" }),
    getBlockByNumber({ blockNumber: height }) {
      if (identity.has(height)) return { body: identityBlock(height) };
      if (!Number.isSafeInteger(height) || height < FIRST_BLOCK || height > tip()) throw Error("fixture_node_height_unknown:" + height);
      return block(height);
    },
    getLastBlockNumber: () => ok(tip()),
    getTxByHash({ hash }) {
      const tx = ledger.applied.get(hash);
      if (!tx) return { body: missing.transaction };
      if ([...unreadable].some(name => isEffect(tx, name))) return { status: 503, body: "" };
      const answer = transactionAnswer(tx);
      shapes.transaction.add(JSON.stringify(transactionShape(answer)));
      return ok(answer);
    },
    getTransactionStatus: ({ hash }) => ledger.applied.has(hash)
      ? { result: 200, response: { state: "included", blockNumber: heightOf(hash) }, extra: "", require_reply: false } : { body: missing.status },
    searchStoragePrograms({ query, options: { exactMatch, limit, offset } }) {
      const rows = programsOf(() => true).map(tx => nodeSearchRow(nodeStorageAnswer(tx))).filter(({ programName }) => exactMatch ? programName === query : programName.startsWith(query));
      return { result: 200, response: rows.slice(offset, offset + limit), extra: "", require_reply: false };
    },
    getTransactionHistory: ({ address, ...page }) => ok(nodeHistoryPage(programsOf(({ from }) => from === address).reverse().map(transactionAnswer), page)),
    getNetworkParameters: () => ok(state.fees),
    getNetworkInfo() {
      if (state.signatureDomain) return network;
      const forks = { ...network.response.forks };
      delete forks.signatureDomain;
      return { ...network, response: { ...network.response, forks } };
    },
    getParticipantEnrollmentProof({ sellerClaim, participantClaim, listingPin, nonce }) {
      const entries = claims.includes(participantClaim) ? [signing.entryFor(participantClaim)] : [];
      return ok(signing.signResponse(signing.unsignedResponse({ request: { sellerClaim, participantClaim, listingPin, nonce },
        observedBlock: { height: FIRST_BLOCK, blockHash: blockHash(FIRST_BLOCK) } }, entries), key));
    },
  };
  for (const name of ["getAddressNonce", "getAddressInfo"]) answers[name] = (_, body) => forward(body);

  async function broadcast(body, transaction) {
    state.transmissions++;
    const answer = await forward(body);
    if (answer.result !== 200) return answer;
    await close(transaction);
    record(transaction);
    const { key: name } = effectOf(transaction, parties), hold = holds.get(name);
    holds.delete(name);
    if (hold) {
      process.send({ event: "held", key: name, value: { hash: transaction.hash } });
      await hold.promise;
    }
    return answer;
  }
  function get(path) {
    if (path === "/fixture/deployment-evidence") return state.launch;
    const { listing, summary } = state.listing ?? {};
    if (path === "/api/dacs/listings" && listing) return { listings: [summary] };
    if (listing && path === "/api/dacs/listings/" + summary.listingId + "/" + summary.version) return listing;
    const [, address] = path.split("/storage-program/"), [tx] = address ? programsOf(({ to }) => to === address) : [];
    if (tx) {
      const stored = nodeStorageAnswer(tx, state.creatingFields ? { createdByTx: tx.hash, interactionTxs: [tx.hash] } : {});
      shapes.storage.add(storageShape(stored));
      return stored;
    }
    if (address) return { status: 404, body: "{}" };
    throw Error("fixture_node_unsupported_method:" + path);
  }
  async function answer(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) if ((size += chunk.length) > REQUEST_LIMIT) throw Error("fixture_request_oversized"); else chunks.push(chunk);
    if (request.method === "GET") return get(new URL(request.url, "https://node").pathname);
    const body = JSON.parse(Buffer.concat(chunks)), [call] = body.params, name = call.message || call.extra;
    reads[name] = (reads[name] ?? 0) + 1;
    if (body.method === "nodeCall" && Object.hasOwn(answers, name)) return answers[name](call.data ?? {}, body);
    if (call.extra === "broadcastTx") return broadcast(body, call.data.response.data.transaction);
    if (call.extra !== "confirmTx") throw Error("fixture_node_unsupported_method:" + name);
    const confirmed = await forward(body);
    if (confirmed.response?.data) confirmed.response.data.reference_block = tip();
    return confirmed;
  }
  const server = createServer(tls, (request, response) => {
    answer(request).catch(error => {
      refusals.push(error.message);
      return { status: 500, body: JSON.stringify({ error: error.message }) };
    }).then(value => {
      const { status = 200, body } = typeof value.body === "string" ? value : { body: JSON.stringify(value) };
      response.writeHead(status, { "content-type": "application/json" }).end(body);
    });
  });
  // Connections stay open between reads. The wait is longer than any case, so the node never closes one that a child is about to use.
  server.keepAliveTimeout = KEEP_OPEN_MS;
  await new Promise((done, refuse) => server.once("error", refuse).listen(0, "127.0.0.1", done));
  const endpoint = "https://127.0.0.1:" + server.address().port + "/";
  const { X509Certificate } = await import("node:crypto");
  state.launch = { authority: "fixture", chainIdentity, endpoint, nodePublicKey: Buffer.from(key.publicKey, "base64url").toString("hex"),
    runId: randomBytes(16).toString("hex"), tlsCertificateSha256: new X509Certificate(tls.cert).fingerprint256.replaceAll(":", "").toLowerCase() };
  return { launch: { launch: state.launch, trustedNode: signing.trustedNodeFor(key) }, commands: {
    /** Applies the seller's signed Listing as block three, before either process starts. It is setup and not part of the history. */
    seed({ transaction, listing, summary }) {
      if (ledger.applied.size) throw Error("fixture_node_seeded");
      closed.set(transaction.hash, Math.ceil(transaction.content.timestamp / 1000));
      ledger.applied.set(transaction.hash, transaction);
      state.listing = { listing, summary };
    },
    fees: value => { state.fees = value; },
    hold: name => { holds.set(name, Promise.withResolvers()); state["hold:" + name] = holds.get(name); },
    release: name => state["hold:" + name]?.resolve(),
    readback: ({ key: name, mode }) => { unreadable[mode === "inconclusive" ? "add" : "delete"](name); },
    flip: value => { state.flipped = value; },
    creatingFields: value => { state.creatingFields = value; },
    signatureDomain: value => { state.signatureDomain = value; },
    state: () => ({ transmissions: state.transmissions, refusals, reads, shapes: { storage: [...shapes.storage], transaction: [...shapes.transaction].map(shape => JSON.parse(shape)) } }),
  } };
}

if (process.argv[1] === entry) {
  let commands = { async start(options) {
    const opened = await openLedger(options);
    commands = opened.commands;
    return opened.launch;
  } };
  process.on("message", async ({ id, name, value }) => {
    try { process.send({ id, value: await commands[name](value) }); }
    catch (error) { process.send({ id, error: error.stack }); }
  });
  process.once("SIGTERM", () => process.exit(0));
  process.once("disconnect", () => process.exit(0));
}
