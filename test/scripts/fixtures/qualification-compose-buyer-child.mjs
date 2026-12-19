import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mock } from "node:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs";
import { createInstalledPurchaseNode } from "./qualification-installed-purchase-node.mjs";

const [configPath, raw, caseName] = process.argv.slice(2);
const [site, mode] = caseName.split(":");
const path = join(process.cwd(), "qualification-client-driver.mjs");
const resolve = createRequire(path).resolve;
const node = createInstalledPurchaseNode({ feeForm: "strings" });
globalThis.fetch = node.fetch;
const { composeBuyer } = await import(pathToFileURL(path));
const walletPath = resolve("@kynesyslabs/dacs-client/node-wallet");
const { loadNodeDemos } = await import(join(dirname(walletPath), "node-demos-loading.mjs"));
const { passContext } = await import(walletPath);
const { deriveStorageAddress, PAID_WRITE_FEE_CEILING_OS: feeCeilingOs } = await import(resolve("@kynesyslabs/dacs-client"));
const { Demos } = await loadNodeDemos();
const { connectWallet } = Demos.prototype;
let instance, buyer, signatures = 0, questions = 0;
mock.method(Demos.prototype, "connectWallet", function (...args) { instance = this; return connectWallet.apply(this, args); });
const stopped = () => false;
const approval = async request => {
  if (request.method !== "sendTransaction") return true;
  questions++;
  assert.equal(request.content.feeCeilingOs, feeCeilingOs);
  return mode !== "decline";
};

function countSignatures() {
  const crypto = Object.getPrototypeOf(instance.crypto), proto = Object.getPrototypeOf(instance);
  const inner = crypto.sign, outer = proto.sign;
  let count = 0;
  mock.method(crypto, "sign", function (...args) { count++; return inner.apply(this, args); });
  mock.method(proto, "sign", async function (...args) {
    const before = count;
    try { return await outer.apply(this, args); } finally { signatures += count - before; }
  });
}

async function makeRequest(wallet, amount = "2500000000") {
  const from = wallet.getPublicAccount().address, to = "0x" + "2".repeat(64), nonce = 1;
  const content = { type: "native", from, to, amount, data: ["native", { nativeOperation: "send", args: [to, amount] }],
    nonce, timestamp: Date.now(), transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null } };
  const transaction = { content, signature: null, hash: "", status: "", blockNumber: null };
  if (site === "payment") return { method: "sendTransaction", params: [transaction] };
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seller = "did:demos:agent:" + Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("hex");
  const jobId = "01M5YKPJG0248H248H248H248H", logicalAddress = "dacs3:agreement:" + jobId, owner = "did:demos:agent:" + from.slice(2);
  const scope = { payeeBoundAgreementVersion: "1", derivedFromPattern: "fixed-price", jobId,
    parties: [{ role: "buyer", primaryClaim: owner }, { role: "seller", primaryClaim: seller }],
    terms: { price: { currency: "DEM", amount: "1" }, rail: { railId: "demos-native:DEM", railVersion: 1 },
      payoutBindings: [{ payeeAddress: "0x" + seller.split(":").at(-1), phaseIndex: 2, railId: "demos-native:DEM" }] } };
  const contentHash = sha256Hex(canonicalize(scope)), message = "dacs-payee-bound-agreement:v1:" + contentHash;
  const signed = await wallet.request({ method: "sign", params: [message] });
  assert.equal(signed.success, true);
  const artifact = { ...scope, signatures: [
    { party: owner, algorithm: "ed25519", value: Buffer.from(signed.data.signature, "hex").toString("base64url") },
    { party: seller, algorithm: "ed25519", value: sign(null, Buffer.from(message), privateKey).toString("base64url") }] };
  const envelopeHash = sha256Hex(canonicalize(artifact)), networkBinding = wallet.getWriteProfile().transportBinding;
  const programName = logicalAddress.replaceAll(":", "%3A"), storageAddress = deriveStorageAddress(from, programName, nonce, "");
  const operation = { operation: "CREATE_STORAGE_PROGRAM", programName, storageAddress, salt: "", encoding: "json", storageLocation: "onchain",
    acl: { mode: "public" }, data: artifact, metadata: { logicalAddress, contentHash, envelopeHash, artifactKind: "Agreement", networkBinding } };
  Object.assign(content, { type: "storageProgram", to: storageAddress, amount: 0, data: ["storageProgram", operation],
    network: networkBinding.network, chainIdentity: networkBinding.chainIdentity });
  return { method: "sendTransaction", params: [{ kind: "devnet-agreement-storage-create", profile: "devnet-agreement",
    network: networkBinding.network, owner, artifactKind: "Agreement", jobId, logicalAddress, contentHash, envelopeHash, transaction }] };
}

async function exercise({ session, owner, journal, walletForCall, walletFactoryForBridge, authorizeForCall, obtainPaidWritePermit }) {
  countSignatures();
  const options = { anchorJournal: journal };
  const bridge = mode === "no-pass" ? session.walletFactory(options) : walletFactoryForBridge(options);
  const direct = mode === "no-pass" ? session.wallet : walletForCall;
  const fromBridge = site === "agreement" || mode === "reverse", view = fromBridge ? bridge : direct;
  const request = await makeRequest(view);
  const authorize = () => fromBridge ? obtainPaidWritePermit(request, bridge) : authorizeForCall(request);
  signatures = questions = 0;
  if (mode === "wrong-order") {
    const fence = await owner.acquireConnectionFence();
    try {
      const pass = session.effectPass({ fence, context: passContext(), deadline: Date.now() + 10_000, refreshAuthority: async () => {},
        finalStop: stopped, synchronousChecks: [], feeCeilingOs });
      await session.runInEffectPass(pass, authorize);
      return "unexpected_permit";
    } finally { fence.release(); }
  }
  const paidApproval = await authorize();
  assert.ok(paidApproval);
  if (mode === "reuse") assert.ok((await view.request(request, { paidApproval })).success);
  const target = mode === "cross" ? bridge : mode === "reverse" ? direct : view;
  const answer = await target.request(mode === "changed" ? await makeRequest(view, "2500000001") : request, { paidApproval });
  if (answer.success) return "sent";
  for (let error = session.internalCauseOf(answer); error; error = error.cause) {
    if (error.code === "effect_pass_required") return error.code;
  }
  return answer.error?.code;
}

let code;
try {
  buyer = await composeBuyer({ configPath, input: JSON.parse(raw), approval, stopped });
  code = caseName === "open" ? "opened" : await exercise(buyer);
} catch (error) {
  code = error.code;
  if (!code || code === "ERR_ASSERTION") throw error;
} finally {
  await buyer?.close();
  mock.restoreAll();
}
console.log(JSON.stringify({ code, opened: !!buyer, questions, signatures, calls: node.calls.length,
  confirms: node.confirms.length, broadcasts: node.broadcasts.length }));
