// Offline, synthetic inputs only. Two talks between the signers of examples.json, as ordered raw frames.
// Wire bytes are base64url so JSON never reformats a frame.
import {
  createCipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, sign,
} from "node:crypto";

const now = 1_798_243_200_000;
const digest = value => createHash("sha256").update(value).digest();
const hex = value => value.toString("hex");
const encode = value => Buffer.from(value).toString("base64url");
const sorted = (_, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v;
const bytes = value => Buffer.from(JSON.stringify(value, sorted));
const hash = value => hex(digest(bytes(value)));
const withHash = (value, field) => ({ ...value, [field]: hash(value) });
const price = amount => ({ amount, currency: "DEM" });
const other = role => role === "buyer" ? "seller" : "buyer";
const roles = ["buyer", "seller"];

function pair(seed, kind) {
  const prefix = Buffer.from([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, kind, 4, 34, 4, 32]);
  const privateKey = createPrivateKey({ key: Buffer.concat([prefix, seed]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  const account = hex(publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  return { privateKey, publicKey, account, claim: "did:demos:agent:" + account };
}

function example(name, centre, minPct, maxPct, offer, counter, top, payOs) {
  const fixed = label => digest("sheet-three/" + name + "/" + label);
  const people = Object.fromEntries([...roles, "outsider", "node"].map(role => [role, pair(fixed(role), 112)]));
  const locks = Object.fromEntries([...roles, "entry"].map(role => [role, pair(fixed("lock/" + role), 110)]));
  const { buyer, seller, node } = people;
  const relay = { origin: "wss://talk.example.invalid", nodeKey: node.account, l2psUid: "dacs-p2-testnet" };
  const jobId = "01KD9Q0V3M000000000000000" + (name === "rules" ? "1" : "2");
  const listing = {
    listingId: "example-" + name, version: 1, deadlineSecAfterCommit: 21600,
    pricing: { kind: "negotiable", bandCenter: price(centre), minPct, maxPct },
    deliverable: { kind: "attested-payload", payloadFormat: "application/json", verificationMethod: { kind: "self-signed" } },
  };
  const listingRef = { listingId: listing.listingId, version: 1, contentHash: hash(listing) };
  const parties = roles.map(role => ({
    role, primaryClaim: people[role].claim, bundleHash: hex(fixed("bundle/" + role)),
    vetRecordRef: { anchor: { kind: "storage-program", locator: "stor:vet-" + role }, contentHash: hex(fixed("vet/" + role)) },
  }));
  function signed(role, domain, body) {
    const value = encode(sign(null, Buffer.from(domain + hash(body)), people[role].privateKey));
    return { ...body, signature: { signatureVersion: "1", signer: people[role].claim, algorithm: "ed25519", value } };
  }
  const binding = { jobId, listingRef, buyer: buyer.claim, seller: seller.claim };
  const entry = signed("seller", "dacs-x-rfq-entry:v1:", {
    entryVersion: "1", ...binding, ...relay, entryKey: locks.entry.account, expiresAt: now + 300_000,
  });
  const context = { contextVersion: "1", entryHash: hash(entry), parties };
  const contextHash = hash(context);
  const open = (role, prior) => signed(role, "dacs-x-rfq-open:v1:", {
    openVersion: "1", contextHash, role, fresh: hex(fixed("fresh/" + role)), lockKey: locks[role].account, prior,
  });
  const init = open("buyer", null);
  const buyerNonce = hash(init);
  const reply = open("seller", buyerNonce);
  const seed = { channelSeedVersion: "1", ...binding, buyerNonce, sellerNonce: hash(reply) };
  const channelId = hex(digest("dacs-x-channel-id:v1:" + hash(seed)));
  const steps = [];
  let sentAt = now;
  function send(label, role, inner, payload) {
    const stage = ["init", "reply"].includes(label) ? label : "data";
    const salt = { init: contextHash, reply: buyerNonce, data: channelId }[stage];
    const to = people[other(role)].account;
    const info = { lockVersion: "1", contextHash, stage, from: people[role].account, to };
    const ephemeralKey = locks[role].account;
    const shared = diffieHellman({
      privateKey: locks[role].privateKey, publicKey: locks[stage === "init" ? "entry" : other(role)].publicKey,
    });
    const key = hkdfSync("sha256", shared, Buffer.from(salt, "hex"), bytes(info), 32);
    const iv = fixed("nonce/" + label).subarray(0, 12);
    const nonce = encode(iv);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(bytes({ ...info, salt, ephemeralKey, nonce }));
    const message = bytes(inner);
    if (message.length > 16380) throw new RangeError("inner length");
    const padded = Buffer.alloc(16384);
    padded.writeUInt32BE(message.length);
    message.copy(padded, 4);
    const combined = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
    const encrypted = { ciphertext: encode(combined), nonce, ephemeralKey };
    sentAt = inner.sentAt ?? inner.agreement?.generatedAt ?? sentAt;
    const frame = {
      type: "send", timestamp: sentAt, requestId: label,
      payload: { to, encrypted, messageHash: hex(digest(combined)) },
    };
    const packet = payload && withHash({
      packetVersion: "1", jobId, channelId, sender: people[role].claim, recipient: people[other(role)].claim, ...payload,
    }, "packetId");
    const sent = { type: label === "init" ? "message_queued" : "message_sent",
      timestamp: frame.timestamp, requestId: label, payload: { messageHash: frame.payload.messageHash,
        ...(label === "init" ? { status: "queued" } : { l2psStatus: "submitted" }) } };
    steps.push({ label, role, inner: encode(message), frame: encode(bytes(frame)), answer: encode(bytes(sent)), packet });
  }
  send("init", "buyer", init);
  send("reply", "seller", reply);
  function turn(label, role, sequence, delta, type, body, repliesTo) {
    const fields = {
      canonicalChannelMessageVersion: "1", channelId, sequence, sender: people[role].claim, sentAt: now + delta, type,
      body: { rfqBodyVersion: "1", ...body }, ...(repliesTo ? { refs: { repliesTo } } : {}),
    };
    const message = signed(role, "dacs-canonical-channel-message:v1:", fields);
    send(label, role, message, { kind: "turn", message: encode(bytes(message)) });
    const messageHash = hash(fields);
    send(label + "-receipt", other(role), signed(other(role), "dacs-channel-receipt:v1:", {
      channelReceiptVersion: "1", channelId, sequence, messageHash, receiver: people[other(role)].claim,
    }));
    return messageHash;
  }
  turn("offer", "buyer", 1, 1000, "offer", { price: price(offer) });
  turn("counter", "seller", 2, 2000, "counter", { price: price(counter) }, 1);
  const lastMessageHash = turn("accept", "buyer", 3, 3000, "accept", { acceptedSequence: 2 }, 2);

  const generatedAt = now + 4000;
  const railId = "demos-native:DEM";
  const draft = {
    payeeBoundAgreementVersion: "1", jobId, listingRef, parties, derivedFromPattern: "rfq", generatedAt,
    derivedFromChannel: { subnet: channelId, lastMessageHash },
    terms: {
      price: price(counter), rail: { railId, railVersion: 1 }, deadline: generatedAt + listing.deadlineSecAfterCommit * 1000,
      payoutBindings: [{ railId, phaseIndex: 2, payeeAddress: "0x" + seller.account }],
      deliverable: { deliverableType: listing.deliverable.kind, hash: hash(listing.deliverable) },
    },
  };
  const agreementHash = hash(draft);
  const separator = "dacs-payee-bound-agreement:v1:";
  const signedBytes = Buffer.from(separator + agreementHash);
  const requiredSigners = roles.map(role => ({ role, party: people[role].claim }));
  const plan = withHash({ planVersion: "1", draft, agreementHash, separator, signedBytes: [...signedBytes], requiredSigners }, "planHash");
  const signatures = [];
  for (const { role, party } of requiredSigners) {
    const signature = { party, algorithm: "ed25519", value: encode(sign(null, signedBytes, people[role].privateKey)) };
    signatures.push(signature);
    const part = withHash({ contributionVersion: "1", planHash: plan.planHash, role, party, signature }, "contributionHash");
    const kind = role === "buyer" ? "propose" : "complete";
    send(kind, role, { directVersion: "1", channelId, kind, agreement: { ...draft, signatures } }, role === "buyer"
      ? { kind: "agreement-proposal", plan, buyerContribution: part }
      : { kind: "agreement-contribution", sellerContribution: part });
  }
  turn("reject", "seller", 4, 2000, "reject", { reason: "price" }, 1);
  turn("withdraw", "buyer", 101, 2100, "abort", { reason: "withdrawn" });
  turn("bad", "buyer", 7, 1000, "offer", { price: price(name === "rules" ? "12" : "3") });
  turn("invalid", "seller", 107, 2000, "abort", { reason: "invalid-message" });

  const connections = {};
  for (const role of [...roles, "outsider"]) {
    const challenge = hex(fixed("challenge/" + role + "/0").subarray(0, 16));
    const session = hex(fixed("session/" + role + "/0"));
    const prefix = "l2ps-im:v2:";
    const proof = (owner, type, suffix) => hex(sign(null,
      Buffer.from(prefix + type + ":0x" + node.account + ":" + session + ":" + suffix), owner.privateKey));
    const hello = { type: "hello", timestamp: now, payload: {
      nodeKey: "0x" + node.account, session, proofDomain: "l2ps-im:v2", signature: { type: "ed25519", data: proof(node, "hello", challenge) },
    } };
    const publicKey = people[role].account;
    const peerKey = people[other(role)].account;
    const { l2psUid } = relay;
    const register = { type: "register", requestId: "r", timestamp: now, payload: {
      publicKey, l2psUid, proof: proof(people[role], "register", [l2psUid, publicKey, now].join(":")),
    } };
    const history = { type: "history", requestId: "h", timestamp: now + 1, payload: {
      peerKey, limit: 32, proof: proof(people[role], "history", [l2psUid, peerKey, now + 1].join(":")),
    } };
    const registered = { type: "registered", timestamp: now, requestId: "r", payload: { success: true, publicKey, l2psUid, onlinePeers: [] } };
    connections[role] = { challenge, hello: encode(bytes(hello)), register: encode(bytes(register)),
      registered: encode(bytes(registered)), history: encode(bytes(history)) };
  }
  const { to, encrypted, messageHash } = JSON.parse(Buffer.from(steps[0].frame, "base64url")).payload;
  const push = { from: buyer.account, encrypted, messageHash };
  const offline = { type: "message", timestamp: now, payload: { ...push, offline: true } };
  const row = { ...push, to, timestamp: now, id: "m000001", l2psUid: relay.l2psUid, l2psTxHash: null, status: "sent" };
  const history = { type: "history_response", requestId: "h", timestamp: now + 1,
    payload: { messages: [row], hasMore: false } };
  return { name, now, listing, top, payOs, entry: encode(bytes(entry)), context, channelId, connections,
    offline: encode(bytes(offline)), history: encode(bytes(history)), steps };
}

const examples = {
  rules: example("rules", "10", 30, 10, "8", "9", "9.5", null),
  purchase: example("purchase", "2.5", 20, 10, "2.1", "2.3", "2.4", "2300000000"),
};
// Keep each encrypted example on a separate line.
const rows = Object.entries(examples).map(([name, { steps, ...fields }]) => {
  const header = JSON.stringify(fields, null, 2).slice(0, -2);
  return JSON.stringify(name) + ": " + header + ',\n  "steps": [\n' +
    steps.map(step => "    " + JSON.stringify(step)).join(",\n") + "\n  ]\n}";
});
export const stepText = "{\n" + rows.join(",\n") + "\n}\n";
