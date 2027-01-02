import { execFileSync } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import type { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import type { NegotiationMember, RfqLifecyclePacket, FixedPriceAgreementSigningPlan } from "../../src/negotiate/index.js";
import { createRelayStandIn } from "../support/talkRelay.js";

type Role = "buyer" | "seller";
type Relay = ReturnType<typeof createRelayStandIn>;
type Host = ReturnType<Relay["host"]>;
type Socket = ReturnType<Host["socket"]>;
type Example = typeof import("../fixtures/talkWire/examples.json").rules;
type Label = keyof Example["locks"];
const turns = ["offer", "counter", "accept", "reject", "abort", "decline", "bad", "invalid"] as const;

const path = (ext: string) => fileURLToPath(new URL("../fixtures/talkWire/examples." + ext, import.meta.url));
const frozen = readFileSync(path("json"), "utf8");
const examples: typeof import("../fixtures/talkWire/examples.json") = JSON.parse(frozen);
const { rules, purchase } = examples;
const wire = (value: unknown) => JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const last = (relay: Relay) => relay.frames().at(-1)!.raw;
const frame = (relay: Relay) => JSON.parse(last(relay));
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function connect(relay: Relay, role: Host["role"], join = true) {
  const host = relay.host(role);
  const socket = host.socket();
  relay.advance(0);
  const timestamp = host.now();
  const proof = host.proof("register", socket.session, host.account, timestamp);
  const register = JSON.stringify({ type: "register", requestId: "r", timestamp,
    payload: { publicKey: host.account, l2psUid: host.config.relay.l2psUid, proof } });
  if (join) socket.send(register);
  return { host, socket, register };
}

function history(host: Host, socket: Socket, peerKey: string, timestamp: number, cursor?: { timestamp: number; id: string }) {
  const proof = host.proof("history", socket.session, peerKey, timestamp);
  return JSON.stringify({ type: "history", requestId: "h", timestamp, payload: {
    peerKey, limit: 32, proof, ...(cursor && { before: cursor.timestamp, beforeId: cursor.id }),
  } });
}

// Only offer and complete include full ciphertext. Rebuild the other sends before loading the SDK.
function seal(sample: Example, label: Label, role: Role, value: object, timestamp: number) {
  const { aad, messageHash } = sample.locks[label];
  const { nonce, ephemeralKey, to } = aad;
  const stage = label === "buyerOpen" ? "init" : label === "sellerOpen" ? "reply" : "data";
  const direction: keyof Example["keys"] = stage === "data" ? `data-${role}` : stage === "init" ? "init-buyer" : "reply-seller";
  const material = sample.keys[direction];
  const content = Buffer.from(wire(value));
  const padded = Buffer.alloc(16384);
  padded.writeUInt32BE(content.length);
  content.copy(padded, 4);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(material.key, "hex"), Buffer.from(nonce, "base64url"));
  cipher.setAAD(Buffer.from(wire(aad)));
  const combined = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const encrypted = { ciphertext: combined.toString("base64url"), nonce, ephemeralKey };
  const payload = { to, encrypted, messageHash };
  const requestId = stage !== "data" ? stage : label === "offer" ? sample.frames.send.requestId : label;
  const send = { type: "send", timestamp, payload, requestId };
  return { label, role, stage, value, material, padded, combined, send };
}

function boxes(sample: Example) {
  const result = new Map<Label, ReturnType<typeof seal>>();
  const now = sample.frames.hello.timestamp;
  function add(label: Label, role: Role, value: object, time: number) {
    result.set(label, seal(sample, label, role, value, time));
  }
  add("buyerOpen", "buyer", sample.buyerOpen, now);
  add("sellerOpen", "seller", sample.sellerOpen, now);
  for (const [index, label] of turns.entries()) {
    const turn = sample.turns[label];
    const role = turn.sender === sample.entry.buyer ? "buyer" : "seller";
    add(label, role, turn, turn.sentAt);
    add(`${label}Receipt`, role === "buyer" ? "seller" : "buyer", sample.received[index]!, turn.sentAt);
  }
  add("propose", "buyer", sample.propose, sample.propose.agreement.generatedAt);
  add("complete", "seller", sample.complete, sample.complete.agreement.generatedAt);
  return result;
}

const pairs = [rules, purchase].map(sample => ({ sample, steps: boxes(sample) }));
const first = wire(pairs[0]!.steps.get("buyerOpen")!.send);
const reply = wire(pairs[0]!.steps.get("sellerOpen")!.send);

function replay() {
  const checks: [unknown, unknown][] = [];
  const proofs: [string, string, string][] = [];
  const check = (actual: unknown, expected: unknown) => checks.push([actual, expected]);
  for (const { sample, steps } of pairs) {
    const { frames, entry } = sample;
    const opening = ["buyerOpen", "sellerOpen"] as const;
    const offer = [...opening, "offer", "offerReceipt"] as const;
    const proposal = [...offer, "counter", "counterReceipt", "accept", "acceptReceipt", "propose"] as const;
    const branches: Label[][] = [
      [...proposal, "complete"], [...proposal, "decline", "declineReceipt"],
      [...offer, "reject", "rejectReceipt"], [...offer, "abort", "abortReceipt"],
      [...opening, "bad", "badReceipt", "invalid", "invalidReceipt"],
    ];
    for (const branch of branches) {
      const relay = createRelayStandIn(sample);
      const sockets = { buyer: relay.host("buyer").socket(), seller: relay.host("seller").socket() };
      const third = relay.host("outsider").socket();
      relay.advance(0);
      const hellos = relay.frames();
      check(hellos[0]!.raw, wire(frames.hello));
      for (const [index, socket] of [sockets.buyer, sockets.seller, third].entries()) {
        const { signature } = JSON.parse(hellos[index]!.raw).payload;
        const challenge = new URL(socket.url).searchParams.get("hello");
        const nodeKey = "0x" + entry.nodeKey;
        check(hellos[index]!.raw, wire({ type: "hello", timestamp: frames.hello.timestamp,
          payload: { nodeKey, session: socket.session, proofDomain: "l2ps-im:v2", signature: { type: "ed25519", data: signature.data } } }));
        proofs.push([entry.nodeKey, ["l2ps-im:v2", "hello", nodeKey, socket.session, challenge].join(":"), signature.data]);
      }
      const joined: string[] = [];
      function register(role: Host["role"], socket: Socket) {
        const host = relay.host(role);
        const timestamp = host.now();
        const { account: publicKey } = host;
        const { l2psUid } = entry;
        const proof = host.proof("register", socket.session, publicKey, timestamp);
        proofs.push([publicKey, ["l2ps-im:v2", "register", "0x" + entry.nodeKey, socket.session, l2psUid, publicKey, timestamp].join(":"), proof]);
        const request = { type: "register", requestId: "r1", timestamp, payload: { publicKey, l2psUid, proof } };
        const onlinePeers = [...joined];
        joined.push(publicKey);
        if (role === "buyer") check(request, frames.register);
        const index = relay.frames().length;
        socket.send(wire(role === "buyer" ? frames.register : request));
        check(relay.frames()[index + 1]!.raw, wire({ type: "registered", timestamp, requestId: "r1",
          payload: { success: true, publicKey, l2psUid, onlinePeers } }));
      }
      register("outsider", third);
      register("buyer", sockets.buyer);
      for (const label of branch) {
        const { role, send } = steps.get(label)!;
        const { timestamp, payload: { messageHash, encrypted }, requestId } = send;
        check(messageHash, digest(Buffer.from(encrypted.ciphertext, "base64url")));
        relay.advance(timestamp - relay.host(role).now());
        if (label === "offer") check(send, frames.send);
        sockets[role].send(wire(label === "offer" ? frames.send : send));
        const offline = label === "buyerOpen";
        check(last(relay), wire({ type: offline ? "message_queued" : "message_sent", timestamp, requestId,
          payload: { messageHash, ...(offline ? { status: "queued" } : { l2psStatus: "submitted" }) } }));
        if (offline) register("seller", sockets.seller);
        const push = relay.frames().at(offline ? -1 : -2)!;
        check(push.role, role === "buyer" ? "seller" : "buyer");
        check(push.raw, wire({ type: "message", timestamp, payload: {
          from: sockets[role].account, encrypted, messageHash, offline,
        } }));
      }
    }
    const relay = createRelayStandIn(sample);
    const { socket } = connect(relay, "buyer");
    relay.advance(frames.send.timestamp - frames.hello.timestamp);
    socket.send(wire(frames.send));
    const recipient = connect(relay, "seller");
    relay.advance(frames.history.timestamp - frames.send.timestamp);
    socket.send(wire(frames.history));
    const { to, encrypted, messageHash } = frames.send.payload;
    const row = { from: socket.account, to, encrypted, messageHash, id: "m000001",
      timestamp: frames.send.timestamp, l2psUid: entry.l2psUid, l2psTxHash: digest(Buffer.from("tx/m000001")), status: "sent" };
    const response = { type: "history_response", timestamp: frames.history.timestamp,
      payload: { messages: [row], hasMore: false } };
    check(last(relay), wire({ ...response, requestId: frames.history.requestId }));
    recipient.socket.send(history(recipient.host, recipient.socket, socket.account, frames.history.timestamp));
    check(last(relay), wire({ ...response, requestId: "h" }));
    const third = connect(relay, "outsider");
    third.socket.send(history(third.host, third.socket, socket.account, third.host.now() + 1));
    check(frame(relay).payload, { messages: [], hasMore: false });
  }
  return { checks, proofs };
}

const exchanges = replay();
it("replays both pairs and alternative endings from the raw frames", async () => {
  for (const [actual, expected] of exchanges.checks) expect(actual).toEqual(expected);
  for (const [account, text, proof] of exchanges.proofs) await verifies(account, text, hex(proof));
});

it.each([
  ["rules channel", rules.channelId, "2e285254"],
  ["purchase channel", purchase.channelId, "d6f3411a"],
  ["rules send label", rules.frames.send.payload.messageHash, "c38ab219"],
])("pins the %s prefix", (_, value, prefix) => {
  expect(value.slice(0, 8)).toBe(prefix);
});

it("regenerates every frozen byte twice offline", () => {
  for (let i = 0; i < 2; i++) {
    const generated = execFileSync(process.execPath, [path("mjs")], {
      maxBuffer: 2 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
    expect(digest(generated)).toBe(digest(Buffer.from(frozen)));
    expect(generated.toString()).toBe(frozen);
  }
});

it("reconstructs all 20 frozen frames for the offline browser comparison", () => {
  const script = fileURLToPath(new URL("../fixtures/talkWire/browser.mjs", import.meta.url));
  const page = execFileSync(process.execPath, [script], { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
  expect(page.includes("<output>Checking 20 frames…</output>")).toBe(true);
});

const utf8 = (text: string) => new TextEncoder().encode(text);
const hex = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));
const sha = async (data: Uint8Array<ArrayBuffer>) => Buffer.from(await crypto.subtle.digest("SHA-256", data)).toString("hex");
async function verifies(account: string, text: string, proof: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey("raw", hex(account), "Ed25519", false, ["verify"]);
  expect(await crypto.subtle.verify("Ed25519", key, proof, utf8(text))).toBe(true);
}

const { canonicalize } = await import("../../src/canonical/jcs.js");
const { negotiationChannelId } = await import("../../src/negotiate/negotiationId.js");
const { readNegotiationMessage } = await import("../../src/negotiate/negotiationMessage.js");
const { deriveRfqPriceBand } = await import("../../src/negotiate/rfq.js");
const { rfqLifecyclePacketId } = await import("../../src/negotiate/durableRfqLifecycle.js");
const { createFixedPriceAgreementSigningPlan, isFixedPriceAgreementSignatureContribution } =
  await import("../../src/negotiate/fixedPriceExchange.js");

const j = (value: unknown) => utf8(canonicalize(value));
const hash = (value: unknown) => sha(j(value));

async function checkBoxes({ sample, steps }: typeof pairs[number]) {
  const { entry, context, channelId, buyerOpen, sellerOpen, frames, prices, seeds } = sample;
  const contextHash = await hash(context);
  const buyerNonce = await hash(buyerOpen);
  const sellerNonce = await hash(sellerOpen);
  const seed = { jobId: entry.jobId, listingRef: entry.listingRef, buyer: entry.buyer, seller: entry.seller, buyerNonce, sellerNonce };
  expect(context.entryHash).toBe(await hash(entry));
  expect(sample.seed).toEqual({ ...seed, channelSeedVersion: "1" });
  expect(sample.seedHash).toBe(await hash(sample.seed));
  expect(negotiationChannelId(seed)).toBe(channelId);
  expect(await sha(utf8("dacs-x-channel-id:v1:" + sample.seedHash))).toBe(channelId);
  expect(buyerOpen).toMatchObject({ role: "buyer", prior: null, contextHash });
  expect(sellerOpen).toMatchObject({ role: "seller", prior: buyerNonce, contextHash });
  const { pricing } = sample.rfqSession;
  expect(pricing.kind).toBe("negotiable");
  const band = deriveRfqPriceBand({ ...pricing, kind: "negotiable" });
  const amounts = [pricing.bandCenter.amount, band.minimum.amount, band.maximum.amount,
    sample.turns.offer.body.price.amount, sample.turns.counter.body.price.amount, prices.top, prices.amountOs];
  expect(amounts).toEqual([prices.middle, prices.lower, prices.upper, prices.first, prices.agreed, prices.top, prices.amountOs]);
  expect(amounts).toEqual(sample === rules ? ["10", "7", "11", "8", "9", "9.5", "9000000000"]
    : ["2.5", "2", "2.8", "2.1", "2.3", "2.4", "2300000000"]);
  expect([...steps.keys()].sort()).toEqual(Object.keys(sample.locks).sort());
  expect(steps.size).toBe(20);
  const account = (role: Role) => entry[role].slice(-64);
  const member = (claim: string): NegotiationMember => ({ claim, keyType: "ed25519", publicKey: hex(claim.slice(-64)) });
  const members: [NegotiationMember, NegotiationMember] = [member(entry.buyer), member(entry.seller)];
  expect(context.parties.map(p => p.primaryClaim)).toEqual([entry.buyer, entry.seller]);
  async function signed(label: keyof Example["trace"], value: { signature: { value: string } }, role: Role, domain: string) {
    const { signature, ...unsigned } = value;
    const digest = await hash(unsigned);
    expect(signature).toMatchObject({ signatureVersion: "1", algorithm: "ed25519", signer: entry[role] });
    expect(sample.trace[label]).toEqual({ digest, text: domain + digest });
    await verifies(account(role), domain + digest, Uint8Array.from(Buffer.from(signature.value, "base64url")));
    return digest;
  }
  await signed("entry", entry, "seller", "dacs-x-rfq-entry:v1:");
  await signed("buyerOpen", buyerOpen, "buyer", "dacs-x-rfq-open:v1:");
  await signed("sellerOpen", sellerOpen, "seller", "dacs-x-rfq-open:v1:");
  const keys = new Map<string, webcrypto.CryptoKey>();
  for (const [label, input, expected] of [["entry", seeds["seller-entry"], entry.entryKey],
    ["buyer", seeds["buyer-fresh"], buyerOpen.lockKey], ["seller", seeds["seller-fresh"], sellerOpen.lockKey]] as const) {
    const prefix = [48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 110, 4, 34, 4, 32];
    const bytes = Uint8Array.from([...prefix, ...hex(input)]);
    const key = await crypto.subtle.importKey("pkcs8", bytes, "X25519", true, ["deriveBits"]);
    expect((await crypto.subtle.exportKey("jwk", key)).x).toBe(Buffer.from(expected, "hex").toString("base64url"));
    keys.set(label, key);
  }
  const { nodeKey, session, signature } = frames.hello.payload;
  expect(nodeKey).toBe("0x" + entry.nodeKey);
  const challenge = new URL(frames.url).searchParams.get("hello");
  expect(frames.helloText).toBe(["l2ps-im:v2", "hello", nodeKey, session, challenge].join(":"));
  await verifies(entry.nodeKey, frames.helloText, hex(signature.data));
  expect(frames.register.payload.publicKey).toBe(account("buyer"));
  expect(frames.history.payload.peerKey).toBe(account("seller"));
  for (const [request, subject, text] of [[frames.register, account("buyer"), frames.registerText],
    [frames.history, account("seller"), frames.historyText]] as const) {
    expect(text).toBe(["l2ps-im:v2", request.type, nodeKey, session, entry.l2psUid, subject, request.timestamp].join(":"));
    await verifies(account("buyer"), text, hex(request.payload.proof));
  }

  const nonces = new Set<string>();
  for (const { role, stage, value, label, material, send, padded, combined } of steps.values()) {
    const recipient = role === "buyer" ? "seller" : "buyer";
    const info = { lockVersion: "1", contextHash, stage, from: account(role), to: account(recipient) };
    const salt = stage === "init" ? contextHash : stage === "reply" ? buyerNonce : channelId;
    const { encrypted, messageHash, to } = send.payload;
    const { nonce, ephemeralKey } = encrypted;
    expect(to).toBe(info.to);
    expect(ephemeralKey).toBe(role === "buyer" ? buyerOpen.lockKey : sellerOpen.lockKey);
    const sender = await crypto.subtle.importKey("raw", hex(ephemeralKey), "X25519", false, []);
    const shared = await crypto.subtle.deriveBits({ name: "X25519", public: sender },
      keys.get(stage === "init" ? "entry" : recipient)!, 256);
    expect(Buffer.from(shared).toString("hex")).toBe(stage === "init" ? sample.entrySecret : sample.shared);
    const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    const aes = await crypto.subtle.deriveKey({ name: "HKDF", salt: hex(salt), info: j(info), hash: "SHA-256" },
      base, { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    expect(material).toEqual({ salt, info, key: Buffer.from(await crypto.subtle.exportKey("raw", aes)).toString("hex") });
    const iv = Uint8Array.from(Buffer.from(nonce, "base64url"));
    expect(iv).toHaveLength(12);
    expect(nonces.has(nonce)).toBe(false);
    nonces.add(nonce);
    const aad = { ...info, salt, ephemeralKey, nonce };
    const algorithm = { name: "AES-GCM", iv, additionalData: j(aad), tagLength: 128 };
    const content = j(value);
    expect(padded.subarray(4, 4 + content.length).equals(content)).toBe(true);
    expect(sample.locks[label]).toEqual({ aad, bytes: content.length, zeroBytes: 16380 - content.length,
      lengthHex: padded.subarray(0, 4).toString("hex"), paddedHash: digest(padded), messageHash: digest(combined),
      ...(["offer", "complete"].includes(label) && { encrypted }) });
    expect(combined).toHaveLength(16400);
    expect(await sha(combined)).toBe(messageHash);
    expect(Buffer.from(await crypto.subtle.encrypt(algorithm, aes, padded)).equals(combined)).toBe(true);
    expect(Buffer.from(await crypto.subtle.decrypt(algorithm, aes, combined)).equals(padded)).toBe(true);
  }

  expect(sample.received).toHaveLength(turns.length);
  for (const [index, label] of turns.entries()) {
    const turn = sample.turns[label];
    const role = steps.get(label)!.role;
    const recipient = role === "buyer" ? "seller" : "buyer";
    const messageHash = await signed(label, turn, role, "dacs-canonical-channel-message:v1:");
    expect(readNegotiationMessage(j(turn), channelId, members)).toMatchObject({ decision: "pass", messageHash });
    const receipt = sample.received[index]!;
    expect(receipt).toMatchObject({ channelReceiptVersion: "1", channelId, sequence: turn.sequence, messageHash, receiver: entry[recipient] });
    await signed(`${label}Receipt`, receipt, recipient, "dacs-channel-receipt:v1:");
  }
  expect(sample.turns.bad).toMatchObject({ type: "offer", sequence: 7 });
  expect(sample.turns.invalid).toMatchObject({ type: "abort", sequence: 107, body: { reason: "invalid-message" } });
  const { wrongMessage } = sample.wrong;
  expect(wrongMessage.message).toBe(Buffer.from(j(sample.turns.bad)).toString("base64url"));
  const badPacket = { packetVersion: "1", kind: "turn", jobId: entry.jobId,
    channelId, sender: entry.buyer, recipient: entry.seller, message: wrongMessage.message } as const;
  expect(wrongMessage.packetId).toBe(rfqLifecyclePacketId(badPacket));

  const { signatures, ...draft } = sample.complete.agreement;
  expect(draft).toMatchObject({ jobId: entry.jobId, listingRef: entry.listingRef, parties: context.parties,
    derivedFromChannel: { subnet: channelId, lastMessageHash: sample.trace.accept.digest }, terms: {
      price: sample.turns.counter.body.price, deadline: draft.generatedAt + 3_600_000,
      payoutBindings: [{ railId: "demos-native:DEM", phaseIndex: 2, payeeAddress: "0x" + account("seller") }],
    } });
  const plan = createFixedPriceAgreementSigningPlan(draft as FixedPriceAgreementSigningPlan["draft"]);
  expect(plan).toEqual(sample.plan);
  expect(sample.propose.agreement).toEqual({ ...draft, signatures: [sample.buyerContribution.signature] });
  expect(signatures).toEqual([sample.buyerContribution.signature, sample.sellerContribution.signature]);
  const packets = sample.packets as RfqLifecyclePacket[];
  expect(packets.map(p => p.kind)).toEqual(["turn", "turn", "turn", "agreement-proposal", "agreement-contribution"]);
  for (const [index, packet] of packets.entries()) {
    const { packetId, ...body } = packet;
    expect(packetId).toBe(rfqLifecyclePacketId(body));
    expect(packetId).toBe(await hash(body));
    const role = index === 1 || index === 4 ? "seller" : "buyer";
    const recipient = role === "buyer" ? "seller" : "buyer";
    expect(packet).toMatchObject({ packetVersion: "1", jobId: entry.jobId, channelId, sender: entry[role], recipient: entry[recipient] });
    if (packet.kind === "turn") {
      expect(packet.message).toBe(Buffer.from(j(sample.turns[turns[index]!])).toString("base64url"));
      continue;
    }
    if (packet.kind === "agreement-proposal") expect(packet.plan).toEqual(plan);
    const part = packet.kind === "agreement-proposal" ? packet.buyerContribution : packet.sellerContribution;
    expect(isFixedPriceAgreementSignatureContribution(part)).toBe(true);
    expect(part).toEqual(role === "buyer" ? sample.buyerContribution : sample.sellerContribution);
    expect(part).toMatchObject({ role, party: entry[role], planHash: plan.planHash });
    await verifies(account(role), "dacs-payee-bound-agreement:v1:" + await hash(draft),
      Uint8Array.from(Buffer.from(part.signature.value, "base64url")));
  }
}

it("matches Web Crypto and SDK bytes for both channels, every box, proof and packet", async () => {
  for (const pair of pairs) await checkBoxes(pair);
});

it("binds fresh proofs to the account, request, peer, session and relay pins", () => {
  for (const field of ["origin", "nodeKey", "l2psUid"]) {
    const changed = { ...rules.entry, [field]: "other" };
    expect(() => createRelayStandIn({ ...rules, entry: changed })).toThrow("pin");
  }
  const relay = createRelayStandIn(examples);
  const { host, socket, register } = connect(relay, "buyer", false);
  const peer = relay.host("seller").account;
  expect(() => host.socket("wss://other.invalid/?hello=" + "12".repeat(16))).toThrow("URL");
  socket.send(first);
  expect(frame(relay).type).toBe("error");
  for (const change of [{ publicKey: peer }, { l2psUid: "other" }, { proof: "" }, { proof: "0".repeat(128) }]) {
    const req = JSON.parse(register);
    Object.assign(req.payload, change);
    socket.send(JSON.stringify(req));
    expect(frame(relay).type).toBe("error");
  }
  socket.send(register);
  expect(frame(relay).type).toBe("registered");
  socket.send(register);
  expect(frame(relay).type).toBe("error");
  const read = history(host, socket, peer, host.now() + 1);
  const wrong = JSON.parse(read);
  wrong.payload.peerKey = relay.host("outsider").account;
  socket.send(JSON.stringify(wrong));
  expect(frame(relay).type).toBe("error");
  socket.send(read);
  expect(frame(relay).type).toBe("history_response");
  socket.send(read);
  expect(frame(relay).type).toBe("error");
  socket.send(history(host, socket, peer, host.now() + 300_001));
  expect(frame(relay).type).toBe("error");
  relay.advance(1);
  const next = connect(relay, "buyer", false);
  expect(next.socket.session).toBe(socket.session);
  next.socket.send(register);
  expect(frame(relay).type).toBe("error");
  next.socket.send(next.register);
  expect(frame(relay).type).toBe("registered");
});

it("accepts increasing history proofs within five minutes including both endpoints", () => {
  const relay = createRelayStandIn(rules);
  const { host, socket, register } = connect(relay, "buyer", false);
  const peer = relay.host("seller").account;
  const request = JSON.parse(register);
  request.timestamp -= 300_000;
  request.payload.proof = host.proof("register", socket.session, host.account, request.timestamp);
  socket.send(JSON.stringify(request));
  expect(frame(relay).type).toBe("registered");
  socket.send(history(host, socket, peer, request.timestamp));
  expect(frame(relay).type).toBe("error");
  relay.advance(2);
  for (const skew of [-300_001, -300_000, 300_000, 300_001]) {
    socket.send(history(host, socket, peer, host.now() + skew));
    expect(frame(relay).type).toBe(Math.abs(skew) === 300_000 ? "history_response" : "error");
  }
});

it("requires a positive safe time and a nonempty NUL-free id together for continuation", () => {
  const relay = createRelayStandIn(rules);
  const { host, socket } = connect(relay, "buyer");
  const peer = relay.host("seller").account;
  const before = host.now();
  const beforeId = "m1";
  for (const cursor of [{ before }, { beforeId }, { before: 0, beforeId }, { before: -1, beforeId },
    { before: 1.5, beforeId }, { before: Number.MAX_SAFE_INTEGER + 1, beforeId },
    { before, beforeId: 1 }, { before, beforeId: "" }, { before, beforeId: "a\0b" }]) {
    relay.advance(1);
    const request = JSON.parse(history(host, socket, peer, host.now()));
    Object.assign(request.payload, cursor);
    socket.send(JSON.stringify(request));
    expect(frame(relay).type).toBe("error");
  }
});

function numbered(n: number) {
  const request = JSON.parse(first);
  const bytes = Buffer.alloc(16_400, n);
  request.payload.encrypted.ciphertext = bytes.toString("base64url");
  request.payload.messageHash = digest(bytes);
  request.requestId = String(n);
  return JSON.stringify(request);
}

it("stores only closed sends to another account with canonical fixed-size box bytes", () => {
  const relay = createRelayStandIn(rules);
  const { host, socket } = connect(relay, "buyer");
  const { payload } = JSON.parse(first);
  const { encrypted } = payload;
  const box = (fields: object) => ({ ...payload, encrypted: { ...encrypted, ...fields } });
  const ciphertext = encrypted.ciphertext;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const alias = ciphertext.slice(0, -1) + alphabet[alphabet.indexOf(ciphertext.at(-1)) + 1];
  expect(Buffer.from(alias, "base64url").equals(Buffer.from(ciphertext, "base64url"))).toBe(true);
  const invalid = [
    { ...payload, to: host.account }, { ...payload, extra: true }, box({ extra: true }),
    box({ nonce: encrypted.nonce + "=" }), box({ nonce: "AA" }), box({ ciphertext: ciphertext + "=" }),
    box({ ciphertext: alias }), { ...payload, messageHash: digest(Buffer.from(ciphertext)) },
  ];
  for (const length of [16_399, 16_401]) {
    const bytes = Buffer.alloc(length);
    invalid.push({ ...box({ ciphertext: bytes.toString("base64url") }), messageHash: digest(bytes) });
  }
  for (const changed of invalid) {
    socket.send(JSON.stringify({ ...JSON.parse(first), payload: changed }));
    expect(frame(relay).type).toBe("error");
  }
  socket.send(history(host, socket, payload.to, host.now() + 1));
  expect(frame(relay).payload.messages).toEqual([]);
  socket.send(first);
  expect(frame(relay).type).toBe("message_queued");
});

it("fits complete leading ties within one MiB and pages larger ties without losing rows", () => {
  const relay = createRelayStandIn(rules);
  const { host, socket } = connect(relay, "buyer");
  const peer = relay.host("seller").account;
  const limit = 1024 * 1024;
  function page(offset: number, cursor?: { timestamp: number; id: string }, suffix = "") {
    const request = JSON.parse(history(host, socket, peer, host.now() + offset, cursor));
    request.requestId += suffix;
    socket.send(JSON.stringify(request));
    const response = last(relay);
    expect(Buffer.byteLength(response)).toBeLessThanOrEqual(limit);
    const result = JSON.parse(response);
    expect(result.type).toBe("history_response");
    return result.payload;
  }
  for (let i = 1; i <= 46; i++) socket.send(numbered(i));
  expect(page(1).messages).toHaveLength(46);
  const remaining = limit - Buffer.byteLength(last(relay));
  const suffix = "é".repeat(Math.floor(remaining / 2)) + "a".repeat(remaining % 2);
  expect(page(2, undefined, suffix).messages).toHaveLength(46);
  expect(Buffer.byteLength(last(relay))).toBe(limit);
  expect(page(3, undefined, suffix + "a").hasMore).toBe(true);
  socket.send(numbered(47));
  const top = page(4);
  expect(top.hasMore).toBe(true);
  expect(top.messages).toHaveLength(32);
  const end = page(5, top.messages.at(-1));
  expect(end.hasMore).toBe(false);
  expect([...top.messages, ...end.messages].map(row => row.id))
    .toEqual(Array.from({ length: 47 }, (_, i) => "m" + String(47 - i).padStart(6, "0")));
});

it("pages both directions by descending time and id and drains each offline box once", () => {
  const relay = createRelayStandIn(rules);
  const buyer = connect(relay, "buyer");
  for (let i = 1; i <= 34; i++) buyer.socket.send(numbered(i));
  buyer.socket.send(numbered(1));
  expect(frame(relay).payload.duplicate).toBe(true);
  relay.advance(1);
  const seller = connect(relay, "seller");
  const messages = () => relay.frames().filter(f => f.direction === "in" && JSON.parse(f.raw).type === "message");
  expect(messages()).toHaveLength(34);
  expect(messages().every(f => JSON.parse(f.raw).payload.offline === true)).toBe(true);
  seller.socket.send(reply);
  for (let i = 35; i <= 66; i++) buyer.socket.send(numbered(i));
  expect(messages()).toHaveLength(67);
  const page = (t: number, cursor?: { timestamp: number; id: string }) => {
    seller.socket.send(history(seller.host, seller.socket, buyer.host.account, seller.host.now() + t, cursor));
    return frame(relay).payload;
  };
  const top = page(1);
  expect(top.messages).toHaveLength(33);
  expect(top.hasMore).toBe(true);
  const middle = page(2, top.messages.at(-1));
  expect(middle.messages).toHaveLength(32);
  expect(middle.hasMore).toBe(true);
  const end = page(3, middle.messages.at(-1));
  expect(end.hasMore).toBe(false);
  const ids = [...top.messages, ...middle.messages, ...end.messages].map(r => r.id);
  expect(ids).toEqual(Array.from({ length: 67 }, (_, i) => "m" + String(67 - i).padStart(6, "0")));
  seller.socket.close();
  connect(relay, "seller");
  expect(messages()).toHaveLength(67);
});

it("reorders consecutive sends and pushes independently on one socket", () => {
  const relay = createRelayStandIn(rules);
  const buyer = connect(relay, "buyer");
  const seller = connect(relay, "seller");
  const seen: string[] = [];
  seller.socket.addEventListener("message", event => {
    const incoming = JSON.parse((event as MessageEvent).data);
    if (incoming.type === "message") seen.push(incoming.payload.messageHash);
  });
  relay.script({ type: "send", effect: "reorder" }, { type: "send", effect: "reorder" });
  buyer.socket.send(numbered(1));
  buyer.socket.send(numbered(2));
  seller.socket.send(reply);
  expect(seen).toEqual([]);
  buyer.socket.send(numbered(3));
  const label = (n: number) => JSON.parse(numbered(n)).payload.messageHash;
  expect(seen).toEqual([3, 1, 2].map(label));
  relay.script({ type: "message", effect: "reorder" }, { type: "message", effect: "reorder" },
    { type: "history_response", effect: "drop" });
  buyer.socket.send(numbered(4));
  buyer.socket.send(numbered(5));
  seller.socket.send(history(seller.host, seller.socket, buyer.host.account, seller.host.now() + 1));
  expect(seen).toHaveLength(3);
  buyer.socket.send(numbered(6));
  expect(seen).toEqual([3, 1, 2, 6, 4, 5].map(label));
});

it("schedules sends only at safe clock readings and can corrupt the response type", () => {
  const relay = createRelayStandIn(rules);
  const { host, socket } = connect(relay, "buyer");
  for (const ms of [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER]) {
    relay.script({ type: "send", effect: "delay", ms });
    expect(() => socket.send(first)).toThrow("elapsed time");
  }
  relay.script({ type: "send", effect: "delay", ms: 5 }, { type: "message_queued", effect: "corrupt" });
  socket.send(first);
  relay.advance(4);
  expect(frame(relay).type).toBe("send");
  relay.advance(1);
  expect(frame(relay)).toMatchObject({ type: "invalid", timestamp: host.now(), requestId: "init" });
});

async function readRpc({ config }: Host, message: string) {
  const body = JSON.stringify({ method: "nodeCall", params: [{ type: "nodeCall", message,
    sender: null, receiver: null, timestamp: null, data: {}, extra: "" }] });
  const result = await config.read(body, new AbortController().signal);
  return new Response(result.body).json();
}

it("scripts a blocked gate for one read", async () => {
  const relay = createRelayStandIn(rules);
  const buyer = relay.host("buyer");
  relay.script({ type: "getNetworkInfo", effect: "blocked" });
  for (const activated of [true, false]) {
    expect(await readRpc(buyer, "getNetworkInfo")).toMatchObject({ response: { forks: { l2psGate: { activated } } } });
  }
});

it("scripts lost frames, delayed and reordered pushes, corruption, rate errors and idle closure", async () => {
  const relay = createRelayStandIn(rules);
  const buyer = connect(relay, "buyer");
  const seller = connect(relay, "seller");
  const seen: string[] = [];
  seller.socket.addEventListener("message", event => {
    seen.push(JSON.parse((event as MessageEvent).data).payload.messageHash);
  });
  const label = (n: number) => JSON.parse(numbered(n)).payload.messageHash;
  relay.script({ type: "send", effect: "drop" }, { type: "message_sent", effect: "drop" });
  buyer.socket.send(numbered(1));
  expect(seen).toHaveLength(0);
  buyer.socket.send(numbered(1));
  expect(frame(relay).type).toBe("message");
  buyer.socket.send(numbered(1));
  expect(frame(relay).payload.duplicate).toBe(true);
  relay.script({ type: "message", effect: "reorder" }, { type: "message", effect: "duplicate" },
    { type: "message", effect: "delay", ms: 10 }, { type: "message", effect: "corrupt", change: f => { f.payload.messageHash = "changed"; } },
    { type: "message", effect: "drop" });
  for (let i = 2; i <= 6; i++) buyer.socket.send(numbered(i));
  relay.advance(9);
  expect(seen).toEqual([label(1), label(3), label(3), label(2), "changed"]);
  relay.advance(1);
  expect(seen.at(-1)).toBe(label(4));
  seller.socket.send(history(seller.host, seller.socket, buyer.host.account, seller.host.now()));
  expect(frame(relay).payload.messages.map((m: { messageHash: string }) => m.messageHash)).toEqual([6, 5, 4, 3, 2, 1].map(label));
  const copy = relay.frames();
  copy.at(-1)!.raw = "edited";
  expect(frame(relay).type).toBe("history_response");
  relay.script({ type: "send", effect: "rate", ms: 1200 }, { type: "send", effect: "disconnect" });
  buyer.socket.send(numbered(7));
  expect(frame(relay).payload.retryAfterMs).toBe(1200);
  buyer.socket.send(numbered(7));
  expect(buyer.socket.readyState).toBe(3);
  relay.advance(119_999);
  expect(seller.socket.readyState).toBe(1);
  relay.advance(1);
  expect(seller.socket.readyState).toBe(3);
});

it("keeps accepted boxes across socket loss on either side of storage", () => {
  for (const effect of ["crash-before", "crash-after"] as const) {
    const relay = createRelayStandIn(rules);
    const buyer = connect(relay, "buyer");
    const seller = connect(relay, "seller");
    relay.script({ type: "send", effect });
    buyer.socket.send(first);
    expect(buyer.socket.readyState).toBe(3);
    relay.restart("buyer");
    relay.advance(1);
    const second = connect(relay, "buyer");
    const read = (offset: number) => {
      seller.socket.send(history(seller.host, seller.socket, buyer.host.account, seller.host.now() + offset));
      return frame(relay).payload.messages;
    };
    expect(read(1)).toHaveLength(effect === "crash-before" ? 0 : 1);
    second.socket.send(first);
    expect(frame(relay).payload.duplicate === true).toBe(effect === "crash-after");
    expect(read(2)).toHaveLength(1);
    expect(read(3)[0].encrypted).toEqual(JSON.parse(first).payload.encrypted);
  }
});

it("restarts each role at the saved revision before, between and after record writes", () => {
  for (const role of ["buyer", "seller"] as const) {
    for (const name of ["lifecycle", "talk"] as const) {
      for (const op of ["create", "compareAndSwap"]) {
        for (const effect of ["crash-before", "crash-after"] as const) {
          const relay = createRelayStandIn(rules);
          const { host, socket } = connect(relay, role);
          const store = host.stores[name];
          const row = { role, jobId: "job", revision: 1 };
          const next = { ...row, revision: 2 };
          const swap = () => store.compareAndSwap(role, row.jobId, 1, next);
          if (op === "compareAndSwap") {
            expect(store.create(row).status).toBe("created");
            expect(store.create(row).status).toBe("existing");
            expect(store.create(next).status).toBe("conflict");
          }
          relay.script({ role, type: name + "." + op, effect });
          expect(op === "create" ? () => store.create(row) : swap).toThrow("interrupted");
          expect(socket.readyState).toBe(3);
          const saved = relay.restart(role).stores[name];
          const revision = (op === "create" ? 0 : 1) + (effect === "crash-after" ? 1 : 0);
          const read = () => saved.load(role, row.jobId);
          expect(read()).toEqual(revision ? { status: "ok", record: { ...row, revision } } : { status: "missing" });
          if (!revision) saved.create(row);
          const written = saved.compareAndSwap(role, row.jobId, 1, next);
          expect(written.status).toBe(revision === 2 ? "stale" : "written");
          next.revision++;
          expect(read()).toMatchObject({ status: "ok", record: { revision: 2 } });
        }
      }
    }
  }
});
