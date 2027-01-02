import type { webcrypto } from "node:crypto";

import { isCanonicalBase64Url } from "../artifacts/signaturePredicates.js";
import { sha256Hex } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import { admitRawJson, copyRawBytes } from "../canonical/rawJson.js";
import { signedBytes } from "../crypto/signedBytes.js";
import { bytesToHex, hexBytes } from "../internal/hexBytes.js";
import { readIncomingTurn, readNegotiationEnvelope, type NegotiationMember } from "../negotiate/negotiationMessage.js";
import { hasKeys, isClaim, isHash, isRecord, isUint, verifyEd25519, type JsonRecord } from "./validate.js";

type Role = "buyer" | "seller";
type Kind = "opening" | "turn" | "receipt" | "propose" | "complete";
type Content = { bytes: Uint8Array; value: JsonRecord };
type Inner = Content & { kind: Kind };
type MalformedComplete = { kind: "malformed-complete"; bytes: Uint8Array };
type Encrypted = { ciphertext: string; nonce: string; ephemeralKey: string };
export type IncomingBox = { from: string; encrypted: Encrypted; messageHash: string };

// Under the account lock the caller supplies the other jobs' reservations and both members, each with the
// algorithm and key authenticated at this channel's opening, never those of a later read.
export type TalkLock = {
  role: Role;
  buyer: NegotiationMember;
  seller: NegotiationMember;
  contextHash: string;
  entryKey: string;
  buyerKey: string;
  otherJobKeys: ReadonlySet<string>;
  privateKey: webcrypto.CryptoKey;
} & (
  | { stage: "init" }
  | { stage: "reply"; sellerKey: string; buyerNonce: string }
  | { stage: "data"; sellerKey: string; channelId: string }
);

const paddedSize = 16384;
const maxBytes = paddedSize - 4;
const encode = (value: unknown) => new TextEncoder().encode(canonicalize(value));
const opposite = (role: Role) => role === "buyer" ? "seller" : "buyer";

function withinDepth(value: unknown, remaining = 16): boolean {
  if (value === null || typeof value !== "object") return true;
  return remaining > 0 && Object.values(value).every(child => withinDepth(child, remaining - 1));
}

function classify(v: JsonRecord, length: number): Kind | null {
  if (Object.hasOwn(v, "canonicalChannelMessageVersion")) {
    return v.canonicalChannelMessageVersion === "1" && length <= 4096 ? "turn" : null;
  }
  if (v.openVersion === "1" &&
      hasKeys(v, ["openVersion", "contextHash", "role", "fresh", "lockKey", "prior", "signature"]) &&
      isHash(v.fresh)) return "opening";
  if (v.channelReceiptVersion === "1" &&
      hasKeys(v, ["channelReceiptVersion", "channelId", "sequence", "messageHash", "receiver", "signature"]) &&
      isUint(v.sequence) && v.sequence > 0 && isHash(v.messageHash)) return "receipt";
  if (v.directVersion === "1" && hasKeys(v, ["directVersion", "channelId", "kind", "agreement"]) &&
      (v.kind === "propose" || v.kind === "complete")) return v.kind;
  return null;
}

function readContent(input: Uint8Array): Content | null {
  try {
    const bytes = copyRawBytes(input, { maxBytes });
    const value = admitRawJson(bytes, { maxBytes });
    if (!isRecord(value) || !withinDepth(value) || canonicalize(value) !== new TextDecoder().decode(bytes)) return null;
    return { bytes, value };
  } catch {
    return null;
  }
}

function named(content: Content | null): Inner | null {
  const kind = content && classify(content.value, content.bytes.length);
  return kind && { ...content, kind };
}

/** Decode the original bytes. Authentication also needs the direction and the admitted pair. */
export function readInner(input: Uint8Array): Inner | null {
  return named(readContent(input));
}

function signatureValid(member: NegotiationMember, signature: JsonRecord, domain: string, unsigned: JsonRecord) {
  const { value, algorithm } = signature;
  return algorithm === "ed25519" && member.keyType === algorithm && member.publicKey?.length === 32 &&
    typeof value === "string" && value.length === 86 && isCanonicalBase64Url(value) &&
    verifyEd25519(signedBytes(domain, sha256Hex(canonicalize(unsigned))), Buffer.from(value, "base64url"),
      bytesToHex(member.publicKey));
}

function authentic(lock: TalkLock, sender: Role, ephemeralKey: string, inner: Inner): boolean {
  const { kind, value, bytes } = inner;
  const member = lock[sender];
  if (lock.stage === "data") {
    if (value.channelId !== lock.channelId) return false;
    if (kind === "turn") {
      const readTurn = sender === lock.role ? readNegotiationEnvelope : readIncomingTurn;
      return value.sender === member.claim &&
        readTurn(bytes, lock.channelId, [lock.buyer, lock.seller]).decision === "pass";
    }
    if (kind === "propose" || kind === "complete") {
      if (kind !== (sender === "buyer" ? "propose" : "complete") || !isRecord(value.agreement)) return false;
      const { signatures, ...draft } = value.agreement;
      const parties = kind === "propose" ? [lock.buyer] : [lock.buyer, lock.seller];
      return Array.isArray(signatures) && signatures.length === parties.length && parties.every((party, index) => {
        const sig: unknown = signatures[index];
        if (!hasKeys(sig, ["party", "algorithm", "value"])) return false;
        // The Agreement decoder checks received parties and signatures, so the caller can keep a mismatch as evidence.
        return sender !== lock.role || (sig.party === party.claim &&
          signatureValid(party, sig, "dacs-payee-bound-agreement:v1:", draft));
      });
    }
    if (kind !== "receipt" || value.receiver !== member.claim) return false;
  } else if (kind !== "opening" || value.contextHash !== lock.contextHash || value.role !== sender ||
      value.lockKey !== ephemeralKey || value.prior !== (lock.stage === "init" ? null : lock.buyerNonce)) return false;

  const { signature, ...unsigned } = value;
  const domain = kind === "opening" ? "dacs-x-rfq-open:v1:" : "dacs-channel-receipt:v1:";
  return hasKeys(signature, ["signatureVersion", "signer", "algorithm", "value"]) &&
    signature.signatureVersion === "1" && signature.signer === member.claim &&
    signatureValid(member, signature, domain, unsigned);
}

function publicPoint(key: unknown): key is string {
  if (!isHash(key)) return false;
  const u = BigInt("0x" + bytesToHex(hexBytes(key).reverse()));
  return u > 1n && u < (1n << 255n) - 19n;
}

function admitted(member: NegotiationMember): NegotiationMember | null {
  const { claim, keyType, publicKey } = member;
  if (!isClaim(claim) || keyType !== "ed25519" || publicKey?.length !== 32) return null;
  const copy = copyRawBytes(publicKey, { maxBytes: 32 });
  return bytesToHex(copy) === claim.slice(-64) ? { claim, keyType, publicKey: copy } : null;
}

function direction(input: TalkLock, sending: boolean) {
  const buyer = admitted(input.buyer);
  const seller = admitted(input.seller);
  if (!buyer || !seller || buyer.claim === seller.claim) return null;
  const lock = { ...input, buyer, seller };
  const { role, stage, contextHash, buyerKey, entryKey, otherJobKeys, privateKey } = lock;
  if ((role !== "buyer" && role !== "seller") || !isHash(contextHash)) return null;
  const sender = sending ? role : opposite(role);
  if ((stage === "init" && sender !== "buyer") || (stage === "reply" && sender !== "seller")) return null;
  const salt = stage === "init" ? contextHash : stage === "reply" ? lock.buyerNonce :
    stage === "data" ? lock.channelId : null;
  if (!isHash(salt)) return null;
  const keys = stage === "init" ? [buyerKey, entryKey] : [buyerKey, entryKey, lock.sellerKey];
  if (new Set(keys).size !== keys.length || keys.some(k => !publicPoint(k) || otherJobKeys.has(k))) return null;
  const sellerKey = stage === "init" ? entryKey : lock.sellerKey;
  const ephemeralKey = sender === "buyer" ? buyerKey : sellerKey;
  const local = role === "buyer" ? buyerKey : sellerKey;
  const remote = role === "buyer" ? sellerKey : buyerKey;
  const from = lock[sender].claim.slice(-64);
  const to = lock[opposite(sender)].claim.slice(-64);
  const info = { lockVersion: "1", contextHash, stage, from, to };
  return { lock, sender, salt, ephemeralKey, local, remote, privateKey, info };
}

type Direction = NonNullable<ReturnType<typeof direction>>;

/** A check that throws refuses its input. */
function attempt<T>(check: () => T): T | null {
  try {
    return check();
  } catch {
    return null;
  }
}

/** Web Crypto reports a zero secret and a wrong tag as OperationError. Any other fault goes to the caller. */
function refused(error: unknown): null {
  if (error instanceof DOMException && error.name === "OperationError") return null;
  throw error;
}

async function derive({ local, remote, privateKey, salt, info }: Direction) {
  const { subtle } = crypto;
  async function shared(point: Uint8Array<ArrayBuffer>) {
    const peer = await subtle.importKey("raw", point, "X25519", false, []);
    return subtle.deriveBits({ name: "X25519", public: peer }, privateKey, 256);
  }
  // Check the local public pin even when the private key is non-extractable.
  const base = new Uint8Array(32);
  base[0] = 9;
  if (bytesToHex(new Uint8Array(await shared(base))) !== local) return null;
  const secret = await shared(hexBytes(remote).slice()).catch(refused);
  if (!secret || !new Uint8Array(secret).some(Boolean)) return null;
  const material = await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: hexBytes(salt).slice(), info: encode(info) },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

function algorithm({ info, salt, ephemeralKey }: Direction, nonce: string) {
  const additionalData = encode({ ...info, salt, ephemeralKey, nonce });
  return { name: "AES-GCM", tagLength: 128, iv: Buffer.from(nonce, "base64url"), additionalData };
}

function checkedBox(input: unknown, peer: string) {
  if (!hasKeys(input, ["from", "encrypted", "messageHash"]) || !isHash(peer) || input.from !== peer) return null;
  const { encrypted, messageHash } = input;
  if (!hasKeys(encrypted, ["ciphertext", "nonce", "ephemeralKey"]) || !isHash(messageHash)) return null;
  const { ciphertext, nonce, ephemeralKey } = encrypted;
  if (typeof ciphertext !== "string" || ciphertext.length !== 21867 || !isCanonicalBase64Url(ciphertext) ||
      typeof nonce !== "string" || nonce.length !== 16 || !isCanonicalBase64Url(nonce) ||
      !publicPoint(ephemeralKey)) return null;
  const combined = Buffer.from(ciphertext, "base64url");
  if (sha256Hex(combined) !== messageHash) return null;
  return { box: { from: peer, encrypted: { ciphertext, nonce, ephemeralKey }, messageHash }, combined };
}

/** Null means that the input is refused. A Web Crypto fault rejects, because it proves nothing about the input. */
export async function seal(lock: TalkLock, input: Uint8Array) {
  const path = attempt(() => direction(lock, true));
  const inner = readInner(input);
  if (!path || !inner || !attempt(() => authentic(path.lock, path.sender, path.ephemeralKey, inner))) return null;
  const key = await derive(path);
  if (!key) return null;
  const padded = new Uint8Array(paddedSize);
  new DataView(padded.buffer).setUint32(0, inner.bytes.length);
  padded.set(inner.bytes, 4);
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url");
  const combined = new Uint8Array(await crypto.subtle.encrypt(algorithm(path, nonce), key, padded));
  const encrypted = { ciphertext: Buffer.from(combined).toString("base64url"), nonce, ephemeralKey: path.ephemeralKey };
  return { to: path.info.to, encrypted, messageHash: sha256Hex(combined) };
}

function malformedComplete({ role, stage }: TalkLock, { bytes, value }: Content): MalformedComplete | null {
  // Only a holder of one of the two talk keys can derive the data key, and its `info` names the sender before the
  // recipient. The buyer seals only as sender, so what opens here as sent to the buyer comes from the seller's side.
  if (role !== "buyer" || stage !== "data") return null;
  // The object itself must name this envelope's version and kind, and no version of a turn, an opening or a receipt.
  const own = (field: string) => Object.hasOwn(value, field);
  if (!own("kind") || value.kind !== "complete" || !own("directVersion") || value.directVersion !== "1" ||
      own("canonicalChannelMessageVersion") || own("openVersion") || own("channelReceiptVersion")) return null;
  return { kind: "malformed-complete", bytes };
}

/**
 * Null and a rejection mean the same as for `seal`. Openings, turns and receipts come back with a verified signature.
 * A `propose` or `complete` comes back with its parties and Agreement signatures unchecked: run the Agreement
 * decoder before any use.
 *
 * The buyer gets a seller's badly formed `complete` as `malformed-complete`, with its exact bytes only. It counts as a
 * `complete` if its own `kind` is "complete", its own `directVersion` is "1" and it has no version field of a turn, an
 * opening or a receipt; otherwise the result is null. It is never an Agreement. This function keeps no state, so the
 * caller handles it like a mismatch:
 * - After an accepted valid `complete`, a malformed one or a repeat changes nothing.
 * - Otherwise save the bytes once as evidence, at most 16380 bytes, before the talk ends unpaid. A restart gives the same result.
 * - That end signs, sends and frees nothing by itself. The normal steps do that.
 */
export async function unseal(lock: TalkLock, input: unknown): Promise<Inner | MalformedComplete | null> {
  const path = attempt(() => direction(lock, false));
  if (!path) return null;
  const checked = checkedBox(input, path.info.from);
  if (!checked || checked.box.encrypted.ephemeralKey !== path.ephemeralKey) return null;
  const key = await derive(path);
  if (!key) return null;
  const algorithmParams = algorithm(path, checked.box.encrypted.nonce);
  const padded = await crypto.subtle.decrypt(algorithmParams, key, checked.combined).catch(refused);
  if (!padded) return null;
  const length = new DataView(padded).getUint32(0);
  if (length > maxBytes || new Uint8Array(padded, length + 4).some(Boolean)) return null;
  const content = readContent(new Uint8Array(padded, 4, length));
  const inner = named(content);
  if (inner && attempt(() => authentic(path.lock, path.sender, path.ephemeralKey, inner))) return inner;
  return content && malformedComplete(path.lock, content);
}
