import assert from "node:assert/strict";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { contentHash } from "@kynesyslabs/dacs";
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from "../../../packages/dacs-seller/src/dacs/demos-sr2-adapter.mjs";
import { memoryJournal } from "../../../packages/dacs-seller/test/helpers/anchor-isolated-fixture.mjs";
import { observeCompletedPurchase } from "../../../packages/dacs-client/test/helpers/completed-purchase-observer.mjs";
import { onWindowDeployment } from "../../../packages/dacs-client/test/helpers/practice-deployment.mjs";
import { deriveWalletIdentity } from "../../../packages/dacs-seller/src/cli/node-identity.mjs";
import { fetchAsHost } from "../../../packages/dacs-seller/test/helpers/listener-host.mjs";
import { buyer, seller as writer } from "../../../packages/dacs-seller/test/helpers/protocol-fixture.mjs";
import { authorityReader, TEST_CONNECTION } from "../../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs";
import { summaryFor } from "../../../packages/dacs-seller/test/fixtures/listings.mjs";
import { createInstalledPurchaseNode } from "./qualification-installed-purchase-node.mjs";
import { openBridge } from "./qualification-installed-purchase-transport.mjs";

// Both load the seller host, so they come after the practice deployment is registered.
const { createCompletedSellerPorts, readSource } = await import("../../../packages/dacs-client/test/helpers/completed-purchase-seller.mjs");
const { startSellerHost } = await import("../../../packages/dacs-seller/src/host.mjs");

const write = (path, value) => writeFileSync(path, value, { flag: "wx", mode: 0o600 });
async function credentials(directory) {
  const passphrase = randomBytes(512).toString("hex"), entropy = randomBytes(32);
  const salt = randomBytes(32), iv = randomBytes(12), N = 2 ** 14, key = scryptSync(passphrase, salt, 32, { N });
  try {
    const phrase = entropyToMnemonic(entropy, wordlist);
    const { address, claim, privateKey } = await deriveWalletIdentity(phrase);
    privateKey.fill(0);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(phrase), cipher.final()]);
    const buyerKeystorePath = join(directory, "keystore"), passphraseFile = join(directory, "passphrase");
    write(passphraseFile, passphrase);
    write(buyerKeystorePath, JSON.stringify({ version: 1, kdf: "scrypt", kdfparams: { N, r: 8, p: 1, salt: salt.toString("base64") },
      cipher: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: encrypted.toString("base64") }));
    return { address, claim, buyerKeystorePath, passphraseFile };
  } finally { key.fill(0); entropy.fill(0); }
}

async function startSeller(node, dataDirectory, identity, after) {
  const pin = TP1_APPROVED_IDENTITY_RECORD;
  node.expected = { network: pin.network, endpoint: TEST_CONNECTION.endpoint, transportAuthority: TEST_CONNECTION.transportAuthority,
    pinVersion: pin.pinVersion, chainIdentity: node.chainIdentity };
  const binding = await bindTp1Profile({ record: pin, local: { ...TEST_CONNECTION }, readAuthority: authorityReader() });
  const encryptionKey = randomBytes(32);
  after(() => encryptionKey.fill(0));
  const saved = { address: buyer.address, claim: buyer.claim };
  // The host fixture takes its participant from the protocol fixture. Bind that public identity during setup.
  Object.assign(buyer, { address: identity.address, claim: identity.claim });
  after(() => Object.assign(buyer, saved));
  let advance = 0;
  node.expire = () => { advance += 1_800_001; };
  const now = () => node.now() + advance;
  const observeIdentity = async ({ signal }) => {
    const response = await node.fetch(node.expected.endpoint, { signal, body: JSON.stringify({ method: "nodeCall",
      params: [{ message: "getBlockByNumber", data: { blockNumber: 0 } }] }) });
    return (await response.json()).response.hash;
  };
  const { buildCapabilities, events, resources: fixture } = await createCompletedSellerPorts({ t: { after }, node, binding, observeIdentity, now });
  // A buyer has its own transport binding. Only the seller's writes have the seller's full binding.
  const sourceCapability = readSource({ node, now, journal: memoryJournal(), register: (_, close) => after(close) });
  const reader = createDemosSr2Adapter({ rpcUrl: node.expected.endpoint, sourceCapability, binding, observeIdentity,
    fetchImpl: node.fetch, now, journal: createInMemoryDemosSr2Journal(), ownWriter: writer.claim });
  async function createCapabilities(lease) {
    const ports = await buildCapabilities(lease);
    const source = ports.agreementAnchor.source;
    return { ...ports, agreementAnchor: { source, async readAgreement({ logicalAddress }) {
      const signedProjection = [...node.applied.values()].find(tx => tx.content.data[1]?.metadata?.logicalAddress === logicalAddress);
      if (!signedProjection) return { disposition: "absent" };
      const read = await reader.read(logicalAddress, { expectedWriter: identity.claim, expectedArtifactKind: "Agreement", signedProjection });
      if (read.status !== "present") return { disposition: read.status, cause: read.reason };
      return { disposition: "present", artifact: read.artifact,
        ref: { anchor: { kind: "storage-program", locator: logicalAddress }, contentHash: contentHash(read.artifact) },
        native: { source, evidenceMode: read.evidenceMode, nativeAddress: read.receipt.nativeAddress,
          txRef: { kind: "demos", txHash: signedProjection.hash, blockNumber: node.inclusion(signedProjection.hash).blockNumber } } };
    } } };
  }
  const host = await onWindowDeployment(startSellerHost, { dataDirectory,buildCapabilities: createCapabilities, delegatedSessions: { encryptionKey } });
  after(() => host.close());
  return { host, fixture, dataDirectory, events };
}

function router(seller, node, origins) {
  const forward = fetchAsHost();
  return async (call, active) => {
    const { origin, pathname } = new URL(call.url), { method, headers } = call;
    const body = call.body === undefined ? undefined : Buffer.from(call.body, "base64").toString();
    if (pathname === "/fixture-event" && origin === origins.directory && method === "POST") {
      const { name, value } = JSON.parse(body);
      if (name === "signal") active.release?.();
      else if (name === "held") node.railHeld = value;
      else if (name === "fees") node.feeReadback = true;
      else if (name === "signature") seller.events.signatures.push(value);
      else if (name === "service") seller.events.calls.push(value);
      else throw Error("fixture_event_invalid");
      return Response.json({});
    }
    if (active.cut) throw Error("fixture_connection_ended");
    if (origin === origins.directory) {
      if (method !== "GET") throw Error("fixture_directory_invalid");
      if (pathname === "/api/dacs/listings") return Response.json({ listings: [node.summary] });
      if (pathname === "/api/dacs/listings/" + node.summary.listingId + "/" + node.summary.version) return Response.json(node.listing);
      throw Error("fixture_directory_invalid");
    }
    const counts = node.checkpoint();
    if ((active.signalAfter === "prepare" && origin === origins.rpc && node.listingReads === 0 && pathname.includes("storage-program")) ||
        (origin === origins.seller && method === "POST" && (["delivery", "report"].includes(active.signalAfter) && counts.appliedPayments ||
          active.signalAfter === "agreement" && counts.agreements))) {
      active.cut = true;
      await new Promise(resolve => {
        active.release = resolve;
        active.child.kill(active.signalAfter === "prepare" ? "SIGINT" : "SIGTERM");
      });
      throw Error("fixture_connection_ended");
    }
    if (origin === origins.rpc) {
      // The payment is first visible to the buyer's recheck, after the wallet's report.
      const query = body && JSON.parse(body).params[0];
      if (active.signalAfter === "delivery" && seller.events.calls.at(-1) === "reportWalletResult" &&
          query?.message === "getTransactionStatus" && node.applied.get(query.data.hash)?.content.type === "native") {
        return Response.json({ result: 200, response: { state: "unknown" }, require_reply: false, extra: null });
      }
      return node.fetch(call.url, { method, headers, body }, true);
    }
    if (origin !== origins.seller || !["GET", "POST"].includes(method)) throw Error("fixture_seller_invalid");
    node.beforeResume?.();
    delete node.beforeResume;
    if (node.refuseContinuation) { node.expire(); seller.host.sessions.sweep(); }
    const response = await forward(seller.host.url + pathname, { method, headers, body, signal: AbortSignal.timeout(15_000) });
    if (node.refuseContinuation && !response.ok) node.refusedStatus = response.status;
    if (pathname.endsWith("/bootstrap")) seller.events.challenge = (await response.clone().json()).sessionNonce;
    return response;
  };
}

/** Starts a seller and empty fixture ledger. Rejects invalid setup and closes partial resources on failure. */
export async function startInstalledPurchaseWorld(options) {
  const { directory, feeForm = "strings" } = options ?? {};
  if (!directory || !isAbsolute(directory) || !["strings", "numbers"].includes(feeForm) ||
      Object.keys(options).some(name => !["directory", "feeForm"].includes(name)) || readdirSync(directory).length) throw Error("fixture_setup_invalid");
  const closers = [], after = close => closers.push(close);
  let closing, fresh = true;
  async function drain() {
    let failure;
    for (const close of closers.reverse()) {
      try { await close(); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  }
  const close = () => closing ??= drain();
  after(() => rmSync(directory, { recursive: true, force: true }));
  try {
    const node = createInstalledPurchaseNode({ feeForm });
    after(node.close);
    const identity = await credentials(directory);
    const { buyerKeystorePath, address: buyerAddress, passphraseFile } = identity;
    const durableStoreDir = join(directory, "store"), dataDirectory = join(directory, "seller");
    for (const path of [durableStoreDir, dataDirectory]) mkdirSync(path, { mode: 0o700 });
    const seller = await startSeller(node, dataDirectory, identity, after);
    node.writer = writer.address;
    node.listing = seller.fixture.listing;
    node.summary = Object.freeze({ ...summaryFor(node.listing, "stor-" + randomBytes(20).toString("hex")),
      catalogObservedAt: Date.now(), transactionReadiness: { disposition: "unassessed", reason: "independent verification required" } });
    const { listingId, version, contentHash, anchor } = node.summary;
    const sellerOrigin = node.listing.seller.publicEndpoint, buyerPublicOrigin = "https://buyer.test";
    const listing = { listingId, version, contentHash, seller: writer.claim, endpoint: sellerOrigin, provenance: { anchor } };
    const input = { sellerOrigin, buyerPublicOrigin, pinnedIdentity: node.chainIdentity, listing };
    const configPath = join(directory, "config"), chainRpcOrigin = new URL(node.expected.endpoint).origin;
    const directoryOrigin = "https://directory.example.invalid";
    write(configPath, JSON.stringify({ buyerKeystorePath, buyerAddress, buyerPassphraseFd: "3", durableStoreDir, chainRpcOrigin,
      directoryOrigin, publicOrigin: buyerPublicOrigin, listingId, trustedNode: node.trustedNode, buyerMandateCapOs: "100000000000" }));
    const checkpoint = () => {
      if (fresh && (node.applied.size || node.broadcasts.length || seller.events.challenge || readdirSync(durableStoreDir).length)) {
        throw Error("fixture_not_fresh");
      }
      return node.checkpoint();
    };
    const origins = { seller: sellerOrigin, rpc: chainRpcOrigin, directory: directoryOrigin };
    const loader = await openBridge({ origins, route: router(seller, node, origins), node, after,
      fresh() { checkpoint(); fresh = false; } });
    const observe = (options) => {
      const transactions = [...node.applied.values()];
      const agreements = transactions.filter(tx => tx.content.data?.[1]?.metadata?.artifactKind === "Agreement");
      assert.equal(agreements.length, 1);
      const agreement = agreements[0].content;
      const payments = transactions.filter(tx => tx.content.type === "native");
      assert.equal(payments.length, 1);
      const payment = payments[0].content;
      assert.equal(agreement.from, buyerAddress);
      assert.equal(payment.from, buyerAddress);
      assert.equal(payment.to, writer.address);
      const jobId = agreement.data[1].data.jobId;
      return observeCompletedPurchase({ seller, node, jobId }, options);
    };
    return Object.freeze({ seller, node, input, configPath, passphraseFile, loader, checkpoint, observe, close });
  } catch (error) { await close(); throw error; }
}
