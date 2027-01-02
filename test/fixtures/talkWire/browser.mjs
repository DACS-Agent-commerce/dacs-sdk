// Redirect stdout to an HTML file and open it locally to run the same checks in a browser.
import { readFileSync } from "node:fs";

async function compare(examples) {
  const subtle = globalThis.crypto.subtle;
  const utf8 = text => new TextEncoder().encode(text);
  const bytes = value => utf8(JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
  const encode = data => btoa(String.fromCharCode(...data)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const decode = text => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
  const hex = data => Array.from(data, b => b.toString(16).padStart(2, "0")).join("");
  const raw = text => Uint8Array.from(text.match(/../g), b => parseInt(b, 16));
  const digest = async data => new Uint8Array(await subtle.digest("SHA-256", data));
  const hash = async value => hex(await digest(bytes(value)));
  let frames = 0;
  for (const name of ["rules", "purchase"]) {
    const sample = examples[name];
    const { seeds, entry, context, channelId, buyerOpen, sellerOpen, turns, received, locks, frames: relay } = sample;
    const { jobId, listingRef, buyer, seller, l2psUid, nodeKey } = entry;
    const check = (actual, expected, label) => {
      if (encode(bytes(actual)) !== encode(bytes(expected))) throw new Error(name + " " + label);
    };
    async function pair(label, algorithm) {
      const signing = algorithm === "Ed25519";
      const prefix = [48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, signing ? 112 : 110, 4, 34, 4, 32];
      const key = await subtle.importKey("pkcs8", Uint8Array.from([...prefix, ...raw(seeds[label])]),
        algorithm, true, [signing ? "sign" : "deriveBits"]);
      const { x } = await subtle.exportKey("jwk", key);
      return { key, account: hex(decode(x)) };
    }
    const people = {};
    for (const role of ["buyer", "seller", "node"]) people[role] = await pair(role, "Ed25519");
    const fresh = {
      buyer: await pair("buyer-fresh", "X25519"), seller: await pair("seller-fresh", "X25519"),
      entry: await pair("seller-entry", "X25519"),
    };
    const sign = async (role, text) => new Uint8Array(await subtle.sign("Ed25519", people[role].key, utf8(text)));
    const other = role => role === "buyer" ? "seller" : "buyer";
    async function signed(label, role, domain, object) {
      const { signature, ...body } = object;
      const digest = await hash(body);
      const text = domain + digest;
      check({ digest, text }, sample.trace[label], label + " trace");
      check({ algorithm: "ed25519", signatureVersion: "1", signer: entry[role], value: encode(await sign(role, text)) },
        signature, label + " signature");
      return digest;
    }
    check(people.node.account, nodeKey, "node");
    for (const role of ["buyer", "seller"]) check("did:demos:agent:" + people[role].account, entry[role], role);
    check(fresh.entry.account, entry.entryKey, "entry lock");
    await signed("entry", "seller", "dacs-x-rfq-entry:v1:", entry);
    check(await hash(entry), context.entryHash, "entry hash");
    const contextHash = await hash(context);
    check(contextHash, sample.contextHash, "context");
    const buyerNonce = await hash(buyerOpen);
    const sellerNonce = await hash(sellerOpen);
    const seed = { channelSeedVersion: "1", jobId, listingRef, buyer, seller, buyerNonce, sellerNonce };
    check(seed, sample.seed, "seed");
    const seedHash = await hash(seed);
    check(seedHash, sample.seedHash, "seed hash");
    check(hex(await digest(utf8("dacs-x-channel-id:v1:" + seedHash))), channelId, "channel");

    async function seal(label, role, stage, value) {
      const recipient = other(role);
      const from = people[role].account;
      const to = people[recipient].account;
      const info = { lockVersion: "1", contextHash, stage, from, to };
      const salt = stage === "init" ? contextHash : stage === "reply" ? buyerNonce : channelId;
      const target = fresh[stage === "init" ? "entry" : recipient];
      const peer = await subtle.importKey("raw", raw(target.account), "X25519", false, []);
      const shared = await subtle.deriveBits({ name: "X25519", public: peer }, fresh[role].key, 256);
      check(hex(new Uint8Array(shared)), stage === "init" ? sample.entrySecret : sample.shared, label + " shared");
      const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
      const key = await subtle.deriveKey({ name: "HKDF", info: bytes(info), salt: raw(salt), hash: "SHA-256" },
        base, { name: "AES-GCM", length: 256 }, true, ["encrypt"]);
      const derived = hex(new Uint8Array(await subtle.exportKey("raw", key)));
      check({ salt, info, key: derived }, sample.keys[stage + "-" + role], label + " derivation");
      const content = bytes(value);
      const padded = new Uint8Array(16384);
      new DataView(padded.buffer).setUint32(0, content.length);
      padded.set(content, 4);
      const nonce = locks[label].aad.nonce;
      const ephemeralKey = fresh[role].account;
      const aad = { ...info, salt, ephemeralKey, nonce };
      const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: decode(nonce), additionalData: bytes(aad) }, key, padded));
      const encrypted = { ciphertext: encode(sealed), nonce, ephemeralKey };
      const messageHash = hex(await digest(sealed));
      check({ aad, bytes: content.length, zeroBytes: padded.length - 4 - content.length, lengthHex: hex(padded.slice(0, 4)),
        paddedHash: hex(await digest(padded)), messageHash, ...(["offer", "complete"].includes(label) && { encrypted }) },
      locks[label], label + " box");
      return { encrypted, messageHash };
    }

    for (const [role, opening, prior, stage] of [["buyer", buyerOpen, null, "init"], ["seller", sellerOpen, buyerNonce, "reply"]]) {
      const label = role + "Open";
      check({ openVersion: "1", contextHash, role, fresh: opening.fresh, lockKey: fresh[role].account, prior,
        signature: opening.signature }, opening, label);
      await signed(label, role, "dacs-x-rfq-open:v1:", opening);
      await seal(label, role, stage, opening);
    }
    async function packet(index, role, detail) {
      const body = { packetVersion: "1", jobId, channelId, sender: entry[role], recipient: entry[other(role)], ...detail };
      check({ ...body, packetId: await hash(body) }, sample.packets[index], "packet " + index);
    }
    let offer;
    for (const [index, [label, turn]] of Object.entries(turns).entries()) {
      const role = turn.sender === buyer ? "buyer" : "seller";
      const messageHash = await signed(label, role, "dacs-canonical-channel-message:v1:", turn);
      const box = await seal(label, role, "data", turn);
      if (label === "offer") offer = box;
      if (index < 3) await packet(index, role, { kind: "turn", message: encode(bytes(turn)) });
      const receipt = received[index];
      check({ channelReceiptVersion: "1", channelId, sequence: turn.sequence, messageHash,
        receiver: entry[other(role)], signature: receipt.signature }, receipt, label + " receipt");
      await signed(label + "Receipt", other(role), "dacs-channel-receipt:v1:", receipt);
      await seal(label + "Receipt", other(role), "data", receipt);
    }
    const { draft } = sample.plan;
    const agreementHash = await hash(draft);
    const separator = "dacs-payee-bound-agreement:v1:";
    const text = separator + agreementHash;
    check({ digest: agreementHash, text }, sample.trace.agreement, "agreement");
    const requiredSigners = ["buyer", "seller"].map(role => ({ role, party: entry[role] }));
    const plan = { planVersion: "1", draft, agreementHash, separator, signedBytes: [...utf8(text)], requiredSigners };
    const planHash = await hash(plan);
    check({ ...plan, planHash }, sample.plan, "plan");
    const signatures = [];
    for (const [role, kind, index] of [["buyer", "propose", 3], ["seller", "complete", 4]]) {
      const party = entry[role];
      const signature = { party, algorithm: "ed25519", value: encode(await sign(role, text)) };
      signatures.push(signature);
      const part = { contributionVersion: "1", planHash, role, party, signature };
      const contribution = { ...part, contributionHash: await hash(part) };
      check(contribution, sample[role + "Contribution"], role + " contribution");
      await packet(index, role, role === "buyer" ? { kind: "agreement-proposal", plan: sample.plan, buyerContribution: contribution }
        : { kind: "agreement-contribution", sellerContribution: contribution });
      const value = { directVersion: "1", channelId, kind, agreement: { ...draft, signatures } };
      check(value, sample[kind], kind);
      await seal(kind, role, "data", value);
    }

    function frame(label, type, payload, timestamp, requestId) {
      check({ type, payload, timestamp, requestId }, relay[label], label);
      frames++;
    }
    const now = relay.hello.timestamp;
    const { session } = relay.hello.payload;
    const challenge = new URL(relay.url).searchParams.get("hello");
    const publicKey = people.buyer.account;
    const peerKey = people.seller.account;
    async function proof(role, type, ...args) {
      const text = ["l2ps-im:v2", type, "0x" + nodeKey, session, ...args].join(":");
      check(text, relay[type + "Text"], type + " proof");
      return hex(await sign(role, text));
    }
    const signature = { type: "ed25519", data: await proof("node", "hello", challenge) };
    frame("hello", "hello", { nodeKey: "0x" + nodeKey, session, proofDomain: "l2ps-im:v2", signature }, now);
    frame("register", "register", { publicKey, l2psUid, proof: await proof("buyer", "register", l2psUid, publicKey, now) }, now, "r1");
    frame("registered", "registered", { success: true, publicKey, l2psUid, onlinePeers: [peerKey] }, now, "r1");
    const { encrypted, messageHash } = offer;
    frame("send", "send", { to: peerKey, encrypted, messageHash }, now + 1000, "r2");
    frame("sent", "message_sent", { messageHash, l2psStatus: "submitted" }, now + 1010, "r2");
    frame("queued", "message_queued", { messageHash, status: "queued" }, now + 1010, "r2");
    frame("push", "message", { from: publicKey, encrypted, messageHash, offline: false }, now + 1010);
    frame("history", "history", { peerKey, limit: 32, proof: await proof("buyer", "history", l2psUid, peerKey, now + 6000) },
      now + 6000, "r3");
    const row = { id: "row-1", from: publicKey, to: peerKey, messageHash, encrypted, l2psUid, l2psTxHash: null,
      timestamp: now + 1005, status: "delivered" };
    frame("page", "history_response", { messages: [row], hasMore: false }, now + 6010, "r3");
    frame("error", "error", { code: "RATE_LIMITED", message: "test", retryAfterMs: 2000 }, now + 6010, "r3");
  }
  return frames;
}

const examples = JSON.parse(readFileSync(new URL("./examples.json", import.meta.url), "utf8"));
const count = await compare(examples);
const data = JSON.stringify(examples).replaceAll("<", "\\u003c");
process.stdout.write(`<!doctype html>
<meta charset="utf-8">
<title>Talk frame comparison</title>
<output>Checking ${count} frames…</output>
<script type="module">
const output = document.querySelector("output");
try {
  const count = await (${compare.toString()})(${data});
  if (count !== ${count}) throw new Error("frame count");
  output.textContent = "Passed " + count + " frame comparisons.";
} catch (error) {
  output.textContent = "Failed " + error.message;
  throw error;
}
</script>
`);
