import { createCipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";

import { canonicalize } from "../../src/canonical/jcs.js";
import { readInner, seal, unseal, type IncomingBox, type TalkLock } from "../../src/wire/talkBox.js";
import { stepText } from "../fixtures/talkWire/steps.mjs";
import { buyer, message, seller } from "../support/negotiationTalk.js";

type Step = { role: "buyer" | "seller"; label: string; inner: string; frame: string };
type Example = { name: string; entry: string; context: object; channelId: string; steps: Step[] };
const samples: { rules: Example; purchase: Example } = JSON.parse(stepText);
const raw = (text: string) => Buffer.from(text, "base64url");
const unpack = (text: string) => JSON.parse(raw(text).toString());
const bytes = (value: unknown) => Buffer.from(canonicalize(value));
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const member = (claim: string) => ({ claim, keyType: "ed25519" as const, publicKey: Buffer.from(claim.slice(-64), "hex") });
const other = (role: Step["role"]) => role === "buyer" ? "seller" : "buyer";
const change = (text: string) => (text[0] === "a" ? "b" : "a") + text.slice(1);

async function fixture(example: Example) {
  const { steps, name, channelId } = example;
  const entry = unpack(example.entry);
  const contextHash = hash(bytes(example.context));
  const buyerNonce = hash(raw(steps[0]!.inner));
  const buyerKey: string = unpack(steps[0]!.inner).lockKey;
  const sellerKey: string = unpack(steps[1]!.inner).lockKey;
  async function fixed(label: string) {
    const prefix = [48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 110, 4, 34, 4, 32];
    const seed = Buffer.from(hash("sheet-three/" + name + "/lock/" + label), "hex");
    return crypto.subtle.importKey("pkcs8", Uint8Array.from([...prefix, ...seed]), "X25519", false, ["deriveBits"]);
  }
  const keys = { buyer: await fixed("buyer"), seller: await fixed("seller"), entry: await fixed("entry") };
  function lock(role: Step["role"], label: string): TalkLock {
    const common = {
      buyer: member(entry.buyer), seller: member(entry.seller), role, buyerKey, contextHash,
      entryKey: entry.entryKey, privateKey: keys[label === "init" && role === "seller" ? "entry" : role],
      otherJobKeys: new Set<string>(),
    };
    if (label === "init") return { ...common, stage: "init" };
    if (label === "reply") return { ...common, stage: "reply", sellerKey, buyerNonce };
    return { ...common, stage: "data", sellerKey, channelId };
  }
  return (label: string) => {
    const step = steps.find(row => row.label === label)!;
    const send = lock(step.role, label);
    const receive = lock(other(step.role), label);
    const { encrypted, messageHash, to } = unpack(step.frame).payload;
    const box: IncomingBox = { from: send[step.role].claim.slice(-64), encrypted, messageHash };
    return { send, receive, box, to, inner: raw(step.inner) };
  };
}

const rules = await fixture(samples.rules);
const purchase = await fixture(samples.purchase);
const offer = rules("offer");

// The same talk between the two test signers, so a test can sign other contents.
const signers = { buyer, seller };
function signedPair(label: string) {
  const { send, receive } = rules(label);
  const pair = { buyer: member(buyer.claim), seller: member(seller.claim) };
  return { send: { ...send, ...pair }, receive: { ...receive, ...pair } };
}
const { send, receive } = signedPair("offer");

function signed(role: Step["role"], domain: string, body: object, fields: object = {}) {
  const value = Buffer.from(signers[role].sign(Buffer.from(domain + hash(bytes(body))))).toString("base64url");
  const signature = { signatureVersion: "1", algorithm: "ed25519", signer: signers[role].claim, value, ...fields };
  return bytes({ ...body, signature });
}

// Independent encryption lets a test change authenticated plaintext, including bytes outside the JSON.
async function wrap(lock: TalkLock, padded: Buffer, reversed = false): Promise<IncomingBox> {
  const { stage, contextHash, buyerKey, entryKey } = lock;
  const role = lock.role;
  const from = lock[role].claim.slice(-64);
  const to = lock[other(role)].claim.slice(-64);
  const sellerKey = stage === "init" ? entryKey : lock.sellerKey;
  const salt = stage === "init" ? contextHash : stage === "reply" ? lock.buyerNonce : lock.channelId;
  const ephemeralKey = role === "buyer" ? buyerKey : sellerKey;
  const remote = role === "buyer" ? sellerKey : buyerKey;
  const peer = await crypto.subtle.importKey("raw", Buffer.from(remote, "hex"), "X25519", false, []);
  const secret = await crypto.subtle.deriveBits({ name: "X25519", public: peer }, lock.privateKey, 256);
  const info = { lockVersion: "1", contextHash, stage, from, to };
  const keyInfo = reversed ? { ...info, from: to, to: from } : info;
  const key = hkdfSync("sha256", Buffer.from(secret), Buffer.from(salt, "hex"), bytes(keyInfo), 32);
  const iv = randomBytes(12);
  const nonce = iv.toString("base64url");
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), iv);
  cipher.setAAD(bytes({ ...info, salt, ephemeralKey, nonce }));
  const combined = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const ciphertext = combined.toString("base64url");
  return { from, encrypted: { ciphertext, nonce, ephemeralKey }, messageHash: hash(combined) };
}

function pad(inner: Buffer, length = inner.length, size = 16384) {
  const result = Buffer.alloc(size);
  result.writeUInt32BE(length);
  inner.copy(result, 4);
  return result;
}

it("matches every frozen box and gives the recipient the exact signed bytes", async () => {
  for (const [sample, load] of [[samples.rules, rules], [samples.purchase, purchase]] as const) {
    for (const { label } of sample.steps) {
      const { send, receive, box, inner, to } = load(label);
      const { encrypted, messageHash } = box;
      const draw = vi.spyOn(crypto, "getRandomValues").mockImplementationOnce(array => {
        if (!(array instanceof Uint8Array) || array.length !== 12) throw new Error("nonce size");
        array.set(raw(encrypted.nonce));
        return array;
      });
      try {
        expect(await seal(send, inner), label).toEqual({ encrypted, messageHash, to });
        expect(draw).toHaveBeenCalledOnce();
      } finally {
        draw.mockRestore();
      }
      const result = await unseal(receive, box);
      const kind = send.stage !== "data" ? "opening" : label.endsWith("-receipt") ? "receipt" :
        label === "propose" || label === "complete" ? label : "turn";
      expect(result?.kind, label).toBe(kind);
      expect(Buffer.from(result!.bytes).equals(inner)).toBe(true);
    }
  }
});

it("uses fresh nonces and refuses missing authority before drawing one", async () => {
  const { send, inner } = offer;
  const draw = vi.spyOn(crypto, "getRandomValues");
  try {
    expect(await seal({ ...send, buyer: { ...send.buyer, publicKey: null } }, inner)).toBeNull();
    expect(await seal({ ...send, otherJobKeys: undefined! }, inner)).toBeNull();
    expect(draw).not.toHaveBeenCalled();
    const first = await seal(send, inner);
    const second = await seal(send, inner);
    expect(draw).toHaveBeenCalledTimes(2);
    expect(first!.encrypted.nonce).not.toBe(second!.encrypted.nonce);
    expect(first!.messageHash).not.toBe(second!.messageHash);
    expect(raw(first!.encrypted.ciphertext)).toHaveLength(16400);
    expect(first!.encrypted.ciphertext).toHaveLength(21867);
  } finally {
    draw.mockRestore();
  }
});

it("requires the recipient pair and distinct reserved public keys at each stage", async () => {
  for (const label of ["init", "reply", "offer", "counter"]) {
    const { send, receive, box, inner } = rules(label);
    const stranger = purchase(label).receive;
    expect(await unseal({ ...receive, privateKey: stranger.privateKey }, box)).toBeNull();
    const third = { ...receive, privateKey: stranger.privateKey };
    if (third.stage === "init") third.entryKey = stranger.entryKey;
    else if (third.role === "buyer") third.buyerKey = stranger.buyerKey;
    else if (stranger.stage !== "init") third.sellerKey = stranger.sellerKey;
    expect(await unseal(third, box)).toBeNull();
    expect(await unseal(send, box)).toBeNull();
    for (const key of [send.buyerKey, send.entryKey, ...(send.stage === "init" ? [] : [send.sellerKey])]) {
      const reserved = new Set([key]);
      expect(await unseal({ ...receive, otherJobKeys: reserved }, box)).toBeNull();
      expect(await seal({ ...send, otherJobKeys: reserved }, inner)).toBeNull();
    }
    expect(await unseal({ ...receive, entryKey: receive.buyerKey }, box)).toBeNull();
    if (receive.stage !== "init") {
      expect(await unseal({ ...receive, sellerKey: receive.buyerKey }, box)).toBeNull();
      expect(await unseal({ ...receive, entryKey: receive.sellerKey }, box)).toBeNull();
    }
  }
  const { send, inner } = rules("init");
  for (const entryKey of ["short", "00".repeat(32), "01" + "00".repeat(31), "ff".repeat(32), send.entryKey.toUpperCase()]) {
    expect(await seal({ ...send, entryKey }, inner)).toBeNull();
  }
  expect(await seal({ ...offer.send, privateKey: purchase("offer").send.privateKey }, offer.inner)).toBeNull();
});

it("binds direction, salt, header, nonce, tag and raw label independently", async () => {
  for (const label of ["init", "reply", "offer"]) {
    const { receive, box } = rules(label);
    const { encrypted, messageHash, from } = box;
    const { ciphertext, nonce, ephemeralKey } = encrypted;
    const open = (fields: object) => unseal(receive, { ...box, ...fields });
    expect(await open({ from: change(from) })).toBeNull();
    expect(await open({ messageHash: change(messageHash) })).toBeNull();
    expect(await open({ messageHash: hash(ciphertext) })).toBeNull();
    expect(await open({ encrypted: { ...encrypted, nonce: change(nonce) } })).toBeNull();
    expect(await open({ encrypted: { ...encrypted, ephemeralKey: change(ephemeralKey) } })).toBeNull();
    const changed = raw(ciphertext);
    changed[changed.length - 1] = changed.at(-1)! ^ 1;
    expect(await open({ encrypted: { ...encrypted, ciphertext: changed.toString("base64url") },
      messageHash: hash(changed) })).toBeNull();
    expect(await unseal({ ...receive, contextHash: change(receive.contextHash) }, box)).toBeNull();
    if (receive.stage === "reply") expect(await unseal({ ...receive, buyerNonce: change(receive.buyerNonce) }, box)).toBeNull();
    if (receive.stage === "data") expect(await unseal({ ...receive, channelId: change(receive.channelId) }, box)).toBeNull();
    const otherClaim = purchase(label).receive[receive.role].claim;
    expect(await unseal({ ...receive, [receive.role]: member(otherClaim) }, box)).toBeNull();
  }
});

it("accepts only closed headers, exact sizes and canonical unpadded encodings", async () => {
  const { send, receive, box, inner } = offer;
  const { ciphertext, nonce } = box.encrypted;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const alias = ciphertext.slice(0, -1) + alphabet[alphabet.indexOf(ciphertext.at(-1)!) + 1];
  expect(raw(alias).equals(raw(ciphertext))).toBe(true);
  for (const fields of [
    { ciphertext: alias }, { ciphertext: ciphertext + "=" }, { ciphertext: ciphertext.slice(1) },
    { nonce: nonce + "=" }, { nonce: nonce.slice(1) }, { nonce: nonce + "a" },
    { ephemeralKey: send.buyerKey.toUpperCase() }, { extra: 1 },
  ]) {
    expect(await unseal(receive, { ...box, encrypted: { ...box.encrypted, ...fields } })).toBeNull();
  }
  expect(await unseal(receive, { ...box, extra: 1 })).toBeNull();
  for (const size of [16383, 16385]) {
    const changed = await wrap(send, pad(inner, inner.length, size));
    expect(raw(changed.encrypted.ciphertext)).toHaveLength(size + 16);
    expect(await unseal(receive, changed)).toBeNull();
  }
});

it("checks the big-endian byte length and every padding byte after authentication", async () => {
  const { send, receive, inner } = offer;
  const open = async (padded: Buffer) => unseal(receive, await wrap(send, padded));
  expect((await open(pad(inner)))?.kind).toBe("turn");
  for (const offset of [inner.length + 4, 16383]) {
    const bad = pad(inner);
    bad[offset] = 1;
    expect(await open(bad)).toBeNull();
  }
  for (const length of [0, inner.length - 1, inner.length + 1, 16381, 0xffffffff]) {
    expect(await open(pad(inner, length))).toBeNull();
  }
});

it("requires canonical JSON, unique fields, safe integers and valid UTF-8 under a valid tag", async () => {
  const { send, receive, inner } = offer;
  const text = inner.toString();
  const value = JSON.parse(text);
  const duplicate = text.replace('"sequence":1', '"sequence":1,"sequence":1');
  expect(JSON.parse(duplicate)).toEqual(value);
  for (const invalid of [
    Buffer.from(duplicate), Buffer.from(" " + text), Buffer.from(text + "\n"), Buffer.from(text + "{}"),
    Buffer.from(text.replace('"sequence":1', '"sequence":9007199254740992')),
    Buffer.from(text.replace('"sequence":1', '"sequence":1.0')),
    Buffer.concat([Buffer.from([239, 187, 191]), inner]),
    Buffer.concat([Buffer.from('{"x":"'), Buffer.from([255]), Buffer.from('"}')]),
  ]) {
    expect(await unseal(receive, await wrap(send, pad(invalid)))).toBeNull();
  }
});

it("refuses every other spelling of the same signed JSON and any root but an object", async () => {
  const open = async (text: string) => unseal(receive, await wrap(send, pad(Buffer.from(text))));
  const text = turn(["\u00e9 a/b", 0]).toString();
  expect((await open(text))?.kind).toBe("turn");
  for (const [from, to] of [
    ["\u00e9", "e\u0301"], ["a/b", "a\\/b"], ["a/b", "\\u0061/b"], ["a/b", "\\ud800"], [",0]", ",-0]"],
  ] as const) {
    expect(text).toContain(from);
    expect(await open(text.replace(from, to))).toBeNull();
  }
  expect(await open(JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).reverse())))).toBeNull();
  for (const root of ["[]", "null", "1", '"x"', `[${text}]`]) expect(await open(root)).toBeNull();
});

it("verifies the inner signatures, signer and stage before returning bytes", async () => {
  for (const label of ["init", "reply", "offer", "offer-receipt", "propose", "complete"]) {
    const { send, receive, inner } = rules(label);
    const value = JSON.parse(inner.toString());
    const marked = label === "complete" ? "malformed-complete" : null;
    const changed = async (fields: object, kind: string | null = null) => {
      const altered = bytes({ ...value, ...fields });
      expect(await seal(send, altered)).toBeNull();
      const opened = await unseal(receive, await wrap(send, pad(altered)));
      expect(opened && opened.kind).toBe(kind);
    };
    if (value.signature) {
      await changed({ signature: { ...value.signature, value: change(value.signature.value) } });
      await changed({ signature: { ...value.signature, signer: receive[receive.role].claim } });
      await changed({ signature: { ...value.signature, algorithm: "other" } });
      await changed({ signature: { ...value.signature, extra: true } });
    } else {
      const { signatures } = value.agreement;
      await changed({ kind: "turn" });
      await changed({ channelId: change(value.channelId) }, marked);
      for (const other of [[], [...signatures, signatures[0]], signatures.map((sig: object) => ({ ...sig, extra: 1 }))]) {
        await changed({ agreement: { ...value.agreement, signatures: other } }, marked);
      }
    }
    await changed({ extra: 1 }, marked);
    if (send.stage !== "data") {
      const data = rules(send.role === "buyer" ? "offer" : "counter");
      const receipt = rules(send.role === "buyer" ? "counter-receipt" : "offer-receipt");
      expect(await unseal(data.receive, await wrap(data.send, pad(inner)))).toBeNull();
      expect(await unseal(receive, await wrap(send, pad(data.inner)))).toBeNull();
      expect(await unseal(receive, await wrap(send, pad(receipt.inner)))).toBeNull();
    }
  }
});

it("returns the exact bytes of an Agreement that doesn't match and never seals one", async () => {
  for (const label of ["propose", "complete"]) {
    const { send, receive, inner } = rules(label);
    const value = JSON.parse(inner.toString());
    const { signatures, ...draft } = value.agreement;
    const deliverable = { ...draft.terms.deliverable, schemaUrl: "https://example.invalid/other" };
    const altered = [{ ...draft, terms: { ...draft.terms, deliverable }, signatures }];
    for (const index of signatures.keys()) {
      for (const fields of [{ value: change(signatures[index].value) }, { party: buyer.claim }, { algorithm: "other" }]) {
        const other = signatures.map((sig: object, i: number) => i === index ? { ...sig, ...fields } : sig);
        altered.push({ ...draft, signatures: other });
      }
    }
    if (label === "complete") altered.push({ ...draft, signatures: [...signatures].reverse() });
    for (const agreement of altered) {
      const content = bytes({ ...value, agreement });
      expect(await seal(send, content)).toBeNull();
      const opened = await unseal(receive, await wrap(send, pad(content)));
      expect(opened?.kind).toBe(label);
      expect(Buffer.from(opened!.bytes).equals(content)).toBe(true);
    }
  }
});

it("returns a complete that the seller signed over a draft other than the buyer's", async () => {
  const proposed = JSON.parse(propose("one").toString());
  const { signatures, ...draft } = JSON.parse(propose("two").toString()).agreement;
  const value = Buffer.from(seller.sign(Buffer.from("dacs-payee-bound-agreement:v1:" + hash(bytes(draft)))));
  const added = { party: seller.claim, algorithm: "ed25519", value: value.toString("base64url") };
  const pair = signedPair("complete");
  const matching = bytes({ ...proposed, kind: "complete", agreement: { ...draft, signatures: [...signatures, added] } });
  const content = bytes({ ...proposed, kind: "complete",
    agreement: { ...draft, signatures: [...proposed.agreement.signatures, added] } });
  expect(await seal(pair.send, matching)).not.toBeNull();
  expect(await seal(pair.send, content)).toBeNull();
  const opened = await unseal(pair.receive, await wrap(pair.send, pad(content)));
  expect(opened?.kind).toBe("complete");
  expect(Buffer.from(opened!.bytes).equals(content)).toBe(true);
});

const completed = rules("complete");
const complete = JSON.parse(completed.inner.toString());
const [buyerSig, sellerSig] = complete.agreement.signatures;
const signedBy = (...signatures: object[]) => ({ agreement: { ...complete.agreement, signatures } });
const altered = (fields: object) => bytes({ ...complete, ...fields });
const malformed: [string, Buffer][] = [
  ["another channel id", altered({ channelId: change(complete.channelId) })],
  ["one signature", altered(signedBy(buyerSig))],
  ["three signatures", altered(signedBy(buyerSig, sellerSig, sellerSig))],
  ["an extra field", altered({ extra: 1 })],
  ["an extra field in a signature", altered(signedBy(buyerSig, { ...sellerSig, extra: 1 }))],
  ["no Agreement object", altered({ agreement: null })],
  ["no channel id", bytes({ directVersion: "1", kind: "complete", agreement: complete.agreement })],
  ["no agreement", bytes({ directVersion: "1", kind: "complete", channelId: complete.channelId })],
  ["signatures that aren't a list", altered({ agreement: { ...complete.agreement, signatures: {} } })],
  ["a signature that isn't an object", altered({ agreement: { ...complete.agreement, signatures: [buyerSig, "x"] } })],
];
const receiveComplete = async (inner: Buffer) => unseal(completed.receive, await wrap(completed.send, pad(inner)));

it.each(malformed)("marks a received complete with %s and returns only its exact bytes", async (_, inner) => {
  const opened = await receiveComplete(inner);
  expect(opened).toEqual({ kind: "malformed-complete", bytes: new Uint8Array(inner) });
});

it.each(malformed)("never seals a complete with %s", async (_, inner) => {
  expect(await seal(completed.send, inner)).toBeNull();
});

it("returns a valid and a mismatching complete under the plain kind with their value", async () => {
  for (const inner of [completed.inner, altered(signedBy(sellerSig, buyerSig))]) {
    const value = JSON.parse(inner.toString());
    expect(await receiveComplete(inner)).toEqual({ kind: "complete", bytes: new Uint8Array(inner), value });
  }
});

it("returns nothing for the buyer's own malformed complete coming back", async () => {
  const { from, encrypted: { ephemeralKey } } = completed.box;
  for (const [name, inner] of malformed) {
    const own = await wrap(completed.receive, pad(inner));
    const relabelled = { ...own, from, encrypted: { ...own.encrypted, ephemeralKey } };
    for (const box of [own, { ...own, from }, relabelled]) {
      expect(await unseal(completed.receive, box), name).toBeNull();
    }
  }
});

it("returns nothing for a malformed complete under the right key pair with the wrong direction", async () => {
  for (const [name, inner] of malformed) {
    const box = await wrap(completed.send, pad(inner), true);
    expect(box.from).toBe(completed.box.from);
    expect(box.encrypted.ephemeralKey).toBe(completed.box.encrypted.ephemeralKey);
    expect(await unseal(completed.receive, box), name).toBeNull();
  }
});

it("marks a malformed complete only for the buyer", async () => {
  for (const [name, inner] of malformed) {
    expect(await unseal(completed.send, await wrap(completed.receive, pad(inner))), name).toBeNull();
  }
});

it("marks a malformed complete only under the data key", async () => {
  const reply = rules("reply");
  for (const [name, inner] of malformed) {
    expect(await unseal(reply.receive, await wrap(reply.send, pad(inner))), name).toBeNull();
  }
});

it("returns nothing for a malformed message of another kind or with a kind that can't be read", async () => {
  const { directVersion, channelId, agreement } = complete;
  for (const inner of [
    altered({ extra: 1, kind: "propose" }), altered({ extra: 1, kind: "completed" }), altered({ extra: 1, kind: ["complete"] }),
    bytes({ directVersion, channelId, agreement, extra: 1 }),
  ]) {
    expect(await receiveComplete(inner), inner.toString()).toBeNull();
  }
});

it("returns nothing for a malformed complete that isn't canonical text", async () => {
  const text = altered({ extra: 1 }).toString();
  const kind = '"kind":"complete"';
  expect(text).toContain(kind);
  for (const other of [
    " " + text, text + "\n", `[${text}]`, text.replace(kind, kind + "," + kind),
    JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).reverse())),
  ]) {
    expect(await receiveComplete(Buffer.from(other)), other).toBeNull();
  }
});

it("reads the kind of a malformed complete through sixteen nested containers", async () => {
  const nested = (depth: number) => {
    let extra: unknown = 1;
    for (let i = 1; i < depth; i++) extra = [extra];
    return altered({ extra });
  };
  expect((await receiveComplete(nested(16)))?.kind).toBe("malformed-complete");
  expect(await receiveComplete(nested(17))).toBeNull();
});

it("returns nothing for a turn with a wrong signature and an extra kind field", async () => {
  const inner = bytes({ ...JSON.parse(turn("x").toString()), kind: "complete" });
  expect(await receiveComplete(inner)).toBeNull();
});

it.each([["a receipt", "offer-receipt"], ["an opening", "reply"]])("returns nothing for %s with an extra kind field", async (_, label) => {
  const inner = bytes({ ...JSON.parse(rules(label).inner.toString()), kind: "complete" });
  expect(await receiveComplete(inner)).toBeNull();
});

it("returns nothing for a complete without the envelope version at its top level", async () => {
  const { directVersion, ...rest } = complete;
  for (const inner of [bytes(rest), bytes({ kind: "complete" }), bytes({ ...rest, agreement: { ...rest.agreement, directVersion } })]) {
    expect(await receiveComplete(inner), inner.toString()).toBeNull();
  }
});

it("returns nothing for a complete with another envelope version", async () => {
  for (const directVersion of ["2", "", 1, null, ["1"]]) {
    expect(await receiveComplete(altered({ directVersion })), JSON.stringify(directVersion)).toBeNull();
  }
});

it.each([
  ["a turn", "canonicalChannelMessageVersion"], ["an opening", "openVersion"], ["a receipt", "channelReceiptVersion"],
])("returns nothing for a complete that also carries the version field of %s", async (_, field) => {
  for (const version of ["1", "2", null]) {
    expect(await receiveComplete(altered({ [field]: version })), JSON.stringify(version)).toBeNull();
  }
});

it.each([["kind", "complete"], ["directVersion", "1"]])("doesn't take an inherited %s for a complete's own", async (field, value) => {
  const rest = { ...complete, extra: 1 };
  delete rest[field];
  const box = await wrap(completed.send, pad(bytes(rest)));
  Object.defineProperty(Object.prototype, field, { value, writable: true, configurable: true });
  try {
    expect(await unseal(completed.receive, box)).toBeNull();
  } finally {
    Reflect.deleteProperty(Object.prototype, field);
  }
});

it("keeps a malformed complete that has no signature at all", async () => {
  const unsignedAgreement = { ...complete.agreement };
  delete unsignedAgreement.signatures;
  const inner = bytes({ ...complete, agreement: unsignedAgreement });
  expect(await receiveComplete(inner)).toEqual({ kind: "malformed-complete", bytes: new Uint8Array(inner) });
});

it("returns nothing for a complete with canonicalChannelMessageVersion 1 above 4096 bytes", async () => {
  const base = altered({ canonicalChannelMessageVersion: "1", extra: "" });
  const inner = altered({ canonicalChannelMessageVersion: "1", extra: "x".repeat(4097 - base.length) });
  expect(inner.length).toBe(4097);
  expect(await receiveComplete(inner)).toBeNull();
});

it.each([
  "canonicalChannelMessageVersion", "openVersion", "channelReceiptVersion",
])("doesn't drop a malformed complete for an inherited %s", async (field) => {
  const inner = altered({ extra: 1 });
  const box = await wrap(completed.send, pad(inner));
  Object.defineProperty(Object.prototype, field, { value: "1", writable: true, configurable: true });
  try {
    expect(await unseal(completed.receive, box)).toEqual({ kind: "malformed-complete", bytes: new Uint8Array(inner) });
  } finally {
    Reflect.deleteProperty(Object.prototype, field);
  }
});

it("opens a peer stop with a malformed reference only under its original signature", async () => {
  const data = message(samples.rules.channelId, buyer, "abort", 101, { reason: "withdrawn", refs: { repliesTo: "2" } });
  const stop = JSON.parse(Buffer.from(data).toString());
  const inner = bytes(stop);
  expect(await unseal(receive, await wrap(send, pad(inner)))).toMatchObject({ kind: "turn", bytes: new Uint8Array(inner) });
  stop.refs.repliesTo = "3";
  expect(await unseal(receive, await wrap(send, pad(bytes(stop))))).toBeNull();
  expect(await seal(send, inner)).toBeNull();
});

it("returns a validly signed turn as a turn when it also carries the fields of a complete", async () => {
  const pair = signedPair("counter");
  const data = message(samples.rules.channelId, seller, "counter", 2,
    { amount: "9", repliesTo: 1, kind: "complete", directVersion: "1" });
  const inner = bytes(JSON.parse(Buffer.from(data).toString()));
  const opened = await unseal(pair.receive, await wrap(pair.send, pad(inner)));
  expect(opened?.kind).toBe("turn");
  expect(Buffer.from(opened!.bytes).equals(inner)).toBe(true);
});

it("returns nothing for a malformed complete with text or a number that can't be read exactly", async () => {
  const inner = altered({ extra: ["\u00e9", 1] });
  const text = inner.toString();
  const invalid = Buffer.from(inner);
  invalid[inner.indexOf("\u00e9")] = 255;
  expect((await receiveComplete(inner))?.kind).toBe("malformed-complete");
  for (const other of [
    Buffer.from(text.replace("\u00e9", "e\u0301")), Buffer.from(text.replace(",1]", ",1.0]")),
    Buffer.from(text.replace(",1]", ",9007199254740992]")), invalid,
  ]) {
    expect(other.equals(inner)).toBe(false);
    expect(await receiveComplete(other), other.toString()).toBeNull();
  }
});

it("returns nothing for a malformed complete under a reserved key, another context or another channel", async () => {
  const { receive } = completed;
  if (receive.stage !== "data") throw new Error("stage");
  const locks: [string, TalkLock][] = [
    ["reserved key", { ...receive, otherJobKeys: new Set([receive.sellerKey]) }],
    ["context", { ...receive, contextHash: change(receive.contextHash) }],
    ["channel", { ...receive, channelId: change(receive.channelId) }],
  ];
  for (const [name, inner] of malformed) {
    const box = await wrap(completed.send, pad(inner));
    for (const [part, lock] of locks) expect(await unseal(lock, box), `${part}: ${name}`).toBeNull();
  }
});

it("answers a repeated malformed complete the same way and keeps no state", async () => {
  const inner = malformed[0]![1];
  const box = await wrap(completed.send, pad(inner));
  const saved = structuredClone(box);
  const first = await unseal(completed.receive, box);
  expect(first?.kind).toBe("malformed-complete");
  first!.bytes.fill(0);
  for (const again of [box, await wrap(completed.send, pad(inner))]) {
    expect(await unseal(completed.receive, again)).toEqual({ kind: "malformed-complete", bytes: new Uint8Array(inner) });
  }
  expect(box).toEqual(saved);
  expect((await unseal(completed.receive, completed.box))?.kind).toBe("complete");
});

it("bounds a malformed complete at 16380 bytes", async () => {
  for (const size of [16379, 16380, 16381]) {
    const inner = altered({ extra: "x".repeat(size - altered({ extra: "" }).length) });
    expect(inner).toHaveLength(size);
    const opened = await receiveComplete(inner);
    expect(opened).toEqual(size > 16380 ? null : { kind: "malformed-complete", bytes: new Uint8Array(inner) });
  }
});

it("keeps each member's turns and Agreement objects to that member's own boxes", async () => {
  for (const [own, foreign] of [["counter", "offer"], ["complete", "propose"], ["propose", "complete"]] as const) {
    const { send, receive } = rules(own);
    const { inner } = rules(foreign);
    expect(await seal(send, inner)).toBeNull();
    expect(await unseal(receive, await wrap(send, pad(inner)))).toBeNull();
  }
  const elsewhere = bytes(JSON.parse(Buffer.from(
    message(change(samples.rules.channelId), buyer, "offer", 1, { amount: "8" })).toString()));
  expect(await seal(send, elsewhere)).toBeNull();
  expect(await unseal(receive, await wrap(send, pad(elsewhere)))).toBeNull();
});

it("binds a signed receipt to its channel, receiver, number and hash", async () => {
  const pair = signedPair("offer-receipt");
  const { signature, ...body } = JSON.parse(rules("offer-receipt").inner.toString());
  expect(signature.signatureVersion).toBe("1");
  const receipt = (patch: object, fields?: object) =>
    signed("seller", "dacs-channel-receipt:v1:", { ...body, receiver: seller.claim, ...patch }, fields);
  const open = async (inner: Buffer) => unseal(pair.receive, await wrap(pair.send, pad(inner)));
  expect((await open(receipt({})))?.kind).toBe("receipt");
  expect(await seal(pair.send, receipt({}))).not.toBeNull();
  expect(await seal({ ...pair.send, buyer: pair.send.seller }, receipt({}))).toBeNull();
  for (const inner of [
    receipt({ receiver: buyer.claim }), receipt({ channelId: change(body.channelId) }), receipt({ sequence: 0 }),
    receipt({ sequence: -1 }), receipt({ sequence: 1.5 }), receipt({ messageHash: "abc" }),
    receipt({ messageHash: body.messageHash.toUpperCase() }), receipt({ channelReceiptVersion: "2" }),
    receipt({}, { signatureVersion: "2" }), receipt({}, { signer: buyer.claim }),
  ]) {
    expect(await open(inner)).toBeNull();
    expect(await seal(pair.send, inner)).toBeNull();
  }
});

function turn(extension: unknown) {
  const data = message(samples.rules.channelId, buyer, "offer", 1, { amount: "8", extension });
  return bytes(JSON.parse(Buffer.from(data).toString()));
}

function propose(extra: string) {
  const value = JSON.parse(rules("propose").inner.toString());
  const draft = value.agreement;
  delete draft.signatures;
  draft.parties[0].primaryClaim = buyer.claim;
  draft.terms.deliverable.schemaUrl = "https://example.invalid/" + extra;
  const signed = buyer.sign(Buffer.from("dacs-payee-bound-agreement:v1:" + hash(bytes(draft))));
  const sig = { party: buyer.claim, algorithm: "ed25519", value: Buffer.from(signed).toString("base64url") };
  return bytes({ ...value, agreement: { ...draft, signatures: [sig] } });
}

it("binds a signed opening to the expected context, prior, role and header key", async () => {
  for (const label of ["init", "reply"]) {
    const { send: lock, receive: recipient } = signedPair(label);
    const opening = JSON.parse(rules(label).inner.toString());
    delete opening.signature;
    const check = async (patch: object, fields?: object) => unseal(recipient, await wrap(lock,
      pad(signed(lock.role, "dacs-x-rfq-open:v1:", { ...opening, ...patch }, fields))));
    expect((await check({}))?.kind).toBe("opening");
    for (const fields of [
      { contextHash: change(lock.contextHash) }, { prior: lock.contextHash }, { role: other(lock.role) },
      { lockKey: lock.entryKey }, { fresh: "abc" }, { openVersion: "2" }, { extra: true },
    ]) expect(await check(fields)).toBeNull();
    expect(await check({}, { signatureVersion: "2" })).toBeNull();
    if (label === "reply") expect(await check({ prior: null })).toBeNull();
  }
});

it("lets only the buyer open first and only the seller reply", async () => {
  for (const label of ["init", "reply"]) {
    // The usual recipient's lock with its own keys, used as the sender.
    const { send: recipient, receive: lock } = signedPair(label);
    const lockKey = lock.role === "buyer" ? lock.buyerKey : lock.entryKey;
    const opening = JSON.parse(rules(label).inner.toString());
    delete opening.signature;
    const reversed = signed(lock.role, "dacs-x-rfq-open:v1:", { ...opening, role: lock.role, lockKey });
    expect(await seal(lock, reversed)).toBeNull();
    expect(await unseal(recipient, await wrap(lock, pad(reversed)))).toBeNull();
  }
});

it("refuses a member whose key isn't the one its claim names", async () => {
  for (const role of ["buyer", "seller"] as const) {
    const wrong = { ...offer.send[role], publicKey: offer.send[other(role)].publicKey };
    expect(await seal({ ...offer.send, [role]: wrong }, offer.inner)).toBeNull();
    expect(await unseal({ ...offer.receive, [role]: wrong }, offer.box)).toBeNull();
  }
});

it("refuses a zero shared secret, whether Web Crypto reports it or returns it", async () => {
  const { send, inner } = rules("init");
  expect(await seal({ ...send, entryKey: "ec" + "ff".repeat(30) + "7f" }, inner)).toBeNull();
  const real = crypto.subtle.deriveBits.bind(crypto.subtle);
  const derive = vi.spyOn(crypto.subtle, "deriveBits");
  try {
    derive.mockImplementationOnce(real).mockResolvedValueOnce(new ArrayBuffer(32));
    expect(await seal(send, inner)).toBeNull();
    expect(derive).toHaveBeenCalledTimes(2);
    derive.mockImplementationOnce(real).mockRejectedValueOnce(new Error("test"));
    await expect(seal(send, inner)).rejects.toThrow("test");
  } finally {
    derive.mockRestore();
  }
});

it("leaves a Web Crypto fault to the caller instead of refusing the input", async () => {
  const { send, receive, box, inner } = offer;
  const steps = { seal: () => seal(send, inner), unseal: () => unseal(receive, box) };
  for (const [name, run] of [
    ["importKey", steps.seal], ["deriveBits", steps.seal], ["deriveKey", steps.seal], ["encrypt", steps.seal],
    ["importKey", steps.unseal], ["deriveBits", steps.unseal], ["deriveKey", steps.unseal], ["decrypt", steps.unseal],
  ] as const) {
    const fault = vi.spyOn(crypto.subtle, name).mockRejectedValueOnce(new DOMException("test", "NotSupportedError"));
    try {
      await expect(run(), name).rejects.toThrow("test");
    } finally {
      fault.mockRestore();
    }
    expect(await run()).not.toBeNull();
  }
});

it("bounds signed turns at 4096 bytes and all content at 16380 bytes", async () => {
  for (const [limit, make] of [[4096, turn], [16380, propose]] as const) {
    for (const size of [limit - 1, limit, limit + 1]) {
      const inner = make("x".repeat(size - make("").length));
      expect(inner).toHaveLength(size);
      const sealed = await seal(send, inner);
      if (size > limit) {
        expect(readInner(inner)).toBeNull();
        expect(sealed).toBeNull();
        if (size <= 16380) expect(await unseal(receive, await wrap(send, pad(inner)))).toBeNull();
      } else {
        expect(raw(sealed!.encrypted.ciphertext)).toHaveLength(16400);
        const opened = await unseal(receive, await wrap(send, pad(inner)));
        expect(Buffer.from(opened!.bytes).equals(inner)).toBe(true);
      }
    }
  }
});

it("counts sixteen nested containers in valid signed JSON including arrays", async () => {
  for (const depth of [16, 17]) {
    let extra: unknown = '€"[[[{{{';
    for (let i = 1; i < depth; i++) extra = i % 2 ? [extra] : { child: extra };
    const inner = turn(extra);
    expect(inner.length).toBeLessThan(4096);
    expect(bytes(JSON.parse(inner.toString())).equals(inner)).toBe(true);
    const opened = await unseal(receive, await wrap(send, pad(inner)));
    if (depth === 16) {
      expect(opened?.kind).toBe("turn");
      expect(await seal(send, inner)).not.toBeNull();
    } else {
      expect(opened).toBeNull();
      expect(await seal(send, inner)).toBeNull();
    }
  }
});
