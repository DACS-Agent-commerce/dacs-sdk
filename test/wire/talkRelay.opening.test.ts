import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { canonicalize } from "../../src/canonical/jcs.js";
import { sha256Hex } from "../../src/canonical/hash.js";
import { seal, unseal, type IncomingBox, type TalkLock } from "../../src/wire/talkBox.js";
import type { Role } from "../../src/wire/talkEntry.js";
import { buyer as buyerSigner, seller as sellerSigner } from "../support/negotiationTalk.js";

// Boxes under freshly generated keys, from the first opening to the data of the channel.
const signers = { buyer: buyerSigner, seller: sellerSigner };
const member = (role: Role) => ({
  claim: signers[role].claim, keyType: "ed25519" as const, publicKey: Buffer.from(signers[role].claim.slice(-64), "hex"),
});
const bytes = (value: unknown) => Buffer.from(canonicalize(value));

function signed(role: Role, domain: string, body: object) {
  const value = Buffer.from(signers[role].sign(Buffer.from(domain + sha256Hex(canonicalize(body))))).toString("base64url");
  return bytes({ ...body, signature: { signatureVersion: "1", signer: signers[role].claim, algorithm: "ed25519", value } });
}

async function drawKey() {
  const pair = await crypto.subtle.generateKey("X25519", true, ["deriveBits"]) as CryptoKeyPair;
  return { key: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex"), privateKey: pair.privateKey };
}

async function sent(lock: TalkLock, inner: Buffer): Promise<IncomingBox> {
  const box = await seal(lock, inner);
  if (!box) throw new Error("expected a box");
  return { from: lock[lock.role].claim.slice(-64), encrypted: box.encrypted, messageHash: box.messageHash };
}

async function talk(name: string) {
  const contextHash = sha256Hex(name);
  const [entry, buyer, seller] = [await drawKey(), await drawKey(), await drawKey()];
  const common = {
    contextHash, entryKey: entry.key, buyerKey: buyer.key, buyer: member("buyer"), seller: member("seller"), otherJobKeys: new Set<string>(),
  };
  const opening = (role: Role, lockKey: string, prior: string | null) => signed(role, "dacs-x-rfq-open:v1:", {
    openVersion: "1", contextHash, role, fresh: randomBytes(32).toString("hex"), lockKey, prior,
  });
  const init = {
    buyer: { ...common, role: "buyer" as const, stage: "init" as const, privateKey: buyer.privateKey },
    seller: { ...common, role: "seller" as const, stage: "init" as const, privateKey: entry.privateKey },
  };
  const first = opening("buyer", buyer.key, null);
  const buyerNonce = sha256Hex(first);
  const second = { ...common, stage: "reply" as const, sellerKey: seller.key, buyerNonce };
  const reply = {
    buyer: { ...second, role: "buyer" as const, privateKey: buyer.privateKey }, seller: { ...second, role: "seller" as const, privateKey: seller.privateKey },
  };
  const answer = opening("seller", seller.key, buyerNonce);
  const channelId = sha256Hex(name + buyerNonce + sha256Hex(answer));
  const third = { ...common, stage: "data" as const, sellerKey: seller.key, channelId };
  const data = {
    buyer: { ...third, role: "buyer" as const, privateKey: buyer.privateKey }, seller: { ...third, role: "seller" as const, privateKey: seller.privateKey },
  };
  const receipt = () => signed("seller", "dacs-channel-receipt:v1:", {
    channelReceiptVersion: "1", channelId, sequence: 1, messageHash: "a".repeat(64), receiver: sellerSigner.claim,
  });
  return { init, reply, data, first, answer, receipt, entryKey: entry.key };
}

/** Encrypts without the checks of `seal`, as a broken or hostile seller would. */
async function sealRaw(lock: Extract<TalkLock, { stage: "data" }>, inner: Buffer): Promise<IncomingBox> {
  const from = lock[lock.role].claim.slice(-64);
  const to = lock[lock.role === "buyer" ? "seller" : "buyer"].claim.slice(-64);
  const ephemeralKey = lock.role === "buyer" ? lock.buyerKey : lock.sellerKey;
  const remote = lock.role === "buyer" ? lock.sellerKey : lock.buyerKey;
  const peerKey = await crypto.subtle.importKey("raw", Buffer.from(remote, "hex"), "X25519", false, []);
  const secret = await crypto.subtle.deriveBits({ name: "X25519", public: peerKey }, lock.privateKey, 256);
  const info = { lockVersion: "1", contextHash: lock.contextHash, stage: "data", from, to };
  const key = hkdfSync("sha256", Buffer.from(secret), Buffer.from(lock.channelId, "hex"), bytes(info), 32);
  const iv = randomBytes(12);
  const nonce = iv.toString("base64url");
  const padded = Buffer.alloc(16384);
  padded.writeUInt32BE(inner.length);
  inner.copy(padded, 4);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), iv);
  cipher.setAAD(bytes({ ...info, salt: lock.channelId, ephemeralKey, nonce }));
  const combined = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  return { from, encrypted: { ciphertext: combined.toString("base64url"), nonce, ephemeralKey }, messageHash: sha256Hex(combined) };
}

it("runs a full exchange with real keys, seals closed 2-field boxes and seals data", async () => {
  const t = await talk("one");
  const sealed = await seal(t.init.buyer, t.first);
  expect(Object.keys(sealed!).sort()).toEqual(["encrypted", "messageHash", "to"]);
  expect(await unseal(t.init.seller, await sent(t.init.buyer, t.first))).toMatchObject({ kind: "opening" });
  expect(await unseal(t.reply.buyer, await sent(t.reply.seller, t.answer))).toMatchObject({ kind: "opening" });
  expect(await unseal(t.data.buyer, await sent(t.data.seller, t.receipt()))).toMatchObject({ kind: "receipt" });
});

it("refuses swapped member keys and boxes of another talk or data stage", async () => {
  const [t, other] = [await talk("one"), await talk("two")];
  const init = await sent(t.init.buyer, t.first);
  // Box of another talk is rejected by real unseal.
  expect(await unseal(t.init.seller, await sent(other.init.buyer, other.first))).toBeNull();
  // Real unseal independently rejects a member key that does not match its claim.
  expect(await unseal({ ...t.init.seller, buyer: { ...member("buyer"), publicKey: member("seller").publicKey } }, init)).toBeNull();
  expect(await unseal(t.init.seller, init)).toMatchObject({ kind: "opening" });
  // Another talk's reply is refused by the buyer.
  expect(await unseal(t.reply.buyer, await sent(other.reply.seller, other.answer))).toBeNull();
  // A malformed complete from the seller opens as malformed-complete only at data stage, never as an opening.
  const badBytes = bytes({ directVersion: "1", kind: "complete", agreement: { extra: true } });
  const badComplete = await sealRaw(t.data.seller, badBytes);
  expect(await unseal(t.data.buyer, badComplete)).toEqual({ kind: "malformed-complete", bytes: new Uint8Array(badBytes) });
  expect(await unseal(t.reply.buyer, badComplete)).toBeNull();
});

it("opens an early box only after the exchange", async () => {
  const t = await talk("one");
  const early = await sent(t.data.seller, t.receipt());
  expect(await unseal(t.reply.buyer, early)).toBeNull();
  expect(await unseal(t.data.buyer, early)).toMatchObject({ kind: "receipt" });
});
