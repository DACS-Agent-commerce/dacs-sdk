import "../wire/private/revision.js";
import { createHash, sign } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";

import { canonicalizeDecimal } from "../../src/canonical/decimal.js";
import { sha256Hex } from "../../src/canonical/hash.js";
import { canonicalize } from "../../src/canonical/jcs.js";
import { privateKeyFromSeed, publicKeyFromSeed, rawPublicKey } from "../../src/crypto/ed25519.js";
import { readNegotiationEnvelope } from "../../src/negotiate/negotiationMessage.js";
import { DacsError } from "../../src/errors.js";
import {
  attachNegotiationSignature,
  buildNegotiationMessage,
  readNegotiationMessage,
  type NegotiationMember,
  type NegotiationReadResult,
  type NegotiationSignature,
  type UnsignedNegotiationMessage,
} from "../../src/negotiate/index.js";
import { messageCodes, refuse } from "../../src/negotiate/negotiationMessage.js";
import { turnCodes, refuseTurn } from "../../src/negotiate/negotiationRefusals.js";

type Json = Record<string, unknown>;
type Members = readonly [NegotiationMember, NegotiationMember];

// Test keys from fixed seeds. They sign nothing outside this file.
function party(role: string) {
  const seed = createHash("sha256").update("sheet-three/rules/" + role).digest();
  const publicKey = Uint8Array.from(rawPublicKey(publicKeyFromSeed(seed)));
  const claim = `did:demos:agent:${Buffer.from(publicKey).toString("hex")}`;
  const member: NegotiationMember = { claim, keyType: "ed25519", publicKey };
  return { claim, member, privateKey: privateKeyFromSeed(seed) };
}

const buyer = party("buyer");
const seller = party("seller");
const stranger = party("stranger");
const members: Members = [buyer.member, seller.member];

const CHANNEL = "2e28525465ea858a224b893dd6129f4ea0e2faf28a9056d835f251b0fbd223d4";
const OTHER_CHANNEL = "0".repeat(64);

const outer = (sequence: number, sender = buyer.claim): Json => ({
  canonicalChannelMessageVersion: "1",
  channelId: CHANNEL,
  sequence,
  sender,
  sentAt: 1798243201000,
});
const without = (fields: Json, name: string): Json =>
  Object.fromEntries(Object.entries(fields).filter(([key]) => key !== name));
const price = (amount: unknown, currency: unknown = "DEM"): Json => ({ rfqBodyVersion: "1", price: { amount, currency } });
const offer = (amount: unknown = "8"): Json => ({ ...outer(1), type: "offer", body: price(amount) });
const counter = (body: unknown = price("9")): Json =>
  ({ ...outer(2, seller.claim), sentAt: 1798243202000, type: "counter", body, refs: { repliesTo: 1 } });
const accept = (): Json =>
  ({ ...outer(3), sentAt: 1798243203000, type: "accept", body: { rfqBodyVersion: "1", acceptedSequence: 2 }, refs: { repliesTo: 2 } });
const reject = (reason: unknown = "price"): Json =>
  ({ ...outer(2), type: "reject", body: { rfqBodyVersion: "1", reason }, refs: { repliesTo: 1 } });
const abort = (reason: unknown = "withdrawn"): Json => ({ ...outer(2), type: "abort", body: { rfqBodyVersion: "1", reason } });

const EXAMPLES = [
  {
    name: "offer",
    fields: offer(),
    author: buyer,
    messageHash: "32d2a9a4015b6e68e1127bb21acef2ff1f886618b6cc4975866dbf8b5e22edef",
    text: "dacs-canonical-channel-message:v1:32d2a9a4015b6e68e1127bb21acef2ff1f886618b6cc4975866dbf8b5e22edef",
    value: "PAiUjGZlKiOv1zcGI6jpRxCCWF_l7F4rSD0rzc3Y8W4Uw66rdxVuQYC1iXj9X0S75DKY2i0sK8lFsGwaWbeZCA",
    summary: { type: "offer", amount: "8", currency: "DEM" },
  },
  {
    name: "counter",
    fields: counter(),
    author: seller,
    messageHash: "41242784ecd76548dac95c6ce97613a7a0b43730128380460c5901c5c1835289",
    text: "dacs-canonical-channel-message:v1:41242784ecd76548dac95c6ce97613a7a0b43730128380460c5901c5c1835289",
    value: "XNY9fXUk8A7TTmi7xyrnJp-960ONRrZEn1KmBv7jHjsdAMBjhAwK5wbXBfplr_H7gZwrXrFJ3xyVVtGvYBJkCg",
    summary: { type: "counter", amount: "9", currency: "DEM", repliesTo: 1 },
  },
  {
    name: "accept",
    fields: accept(),
    author: buyer,
    messageHash: "f2c6e5ac2b7c06d3b2367a732075e70b611b774c1949575544996ace03a44975",
    text: "dacs-canonical-channel-message:v1:f2c6e5ac2b7c06d3b2367a732075e70b611b774c1949575544996ace03a44975",
    value: "YC5SfzafAV36xmmH0mNgVYMIGNt_b1PpIDkwjoOy5b_sY89ynhB0x60uHj3MftRIY0KelwlSgphK90e87YFRBQ",
    summary: { type: "accept", acceptedSequence: 2, repliesTo: 2 },
  },
  {
    name: "reject",
    fields: { ...reject(), ...outer(4, seller.claim), sentAt: 1798243202000 } as Json,
    author: seller,
    messageHash: "fa434ee7f47f334f8f38277a09969d8c0ec23192c0cdc0d7dd916e24e7398271",
    text: "dacs-canonical-channel-message:v1:fa434ee7f47f334f8f38277a09969d8c0ec23192c0cdc0d7dd916e24e7398271",
    value: "S9PMl8T3XAsT_xYw0GtudjklDXWqtldQQSBY5dYQbc9HEUGmf69gXWplBhBoiJis0kvTzP7pNKHTfOEyZxjFAg",
    summary: { type: "reject", reason: "price", repliesTo: 1 },
  },
  {
    name: "abort",
    fields: { ...abort(), sequence: 101, sentAt: 1798243202100 } as Json,
    author: buyer,
    messageHash: "e9db0b945b0396eee7c055af4e5867a7161764fb0e38ab235737cee8895faa00",
    text: "dacs-canonical-channel-message:v1:e9db0b945b0396eee7c055af4e5867a7161764fb0e38ab235737cee8895faa00",
    value: "VwY-NDP9cIHlu31z0ZBTgdoYhYTvBL8sHfsqCyZbG6xVcENPbUYjoxdl7zmcdskcbZJfQuXeW0u9wjpTYU1tBQ",
    summary: { type: "abort", reason: "withdrawn" },
  },
] as const;

// These fixtures contain only ordinary JSON objects and safe integers.
function signingInput(fields: Json) {
  const json = JSON.stringify(fields, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value);
  const digest = createHash("sha256").update(json).digest("hex");
  return { digest, bytes: Buffer.from("dacs-canonical-channel-message:v1:" + digest) };
}

/** Signs over exactly `fields`, with `sender` as signer. Not taken from the code under test. */
function signed(fields: Json, author = fields.sender === seller.claim ? seller : buyer, envelope: Json = {}): Json {
  const { bytes } = signingInput(fields);
  const value = sign(null, bytes, author.privateKey).toString("base64url");
  return {
    ...fields,
    signature: { signatureVersion: "1", signer: fields.sender, algorithm: "ed25519", value, ...envelope },
  };
}

const encode = (message: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(message));
const read = (message: unknown, known: Members = members, channelId = CHANNEL): NegotiationReadResult =>
  readNegotiationMessage(encode(message), channelId, known);
const codeOf = (result: NegotiationReadResult): string =>
  result.decision === "pass" ? "accepted" : result.code.replace("negotiation.", "");
const outcome = (message: unknown, known?: Members, channelId?: string): string =>
  codeOf(read(message, known, channelId));
const withoutKey: Members = [{ ...buyer.member, publicKey: null }, seller.member];

const unsignedFields = (fields: Json) => fields as unknown as UnsignedNegotiationMessage;
const signatureOf = (message: Json) => message.signature as NegotiationSignature;

function thrown(action: () => unknown): DacsError {
  try {
    action();
  } catch (error) {
    if (error instanceof DacsError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

afterEach(() => { vi.restoreAllMocks(); });

describe("building a negotiation message", () => {
  test.each(EXAMPLES)("$name has its fixed hash, signed bytes and summary", ({ fields, author, messageHash, text, value, summary }) => {
    const { digest, bytes } = signingInput(fields);
    expect(digest).toBe(messageHash);
    expect(bytes.toString("utf8")).toBe(text);
    expect(sign(null, bytes, author.privateKey).toString("base64url")).toBe(value);
    const draft = buildNegotiationMessage(unsignedFields(fields));
    expect(draft.messageHash).toBe(messageHash);
    expect(Buffer.from(draft.signedBytes)).toEqual(bytes);
    expect(draft.message).toEqual(fields);
    expect(draft.summary).toEqual(summary);
    expect(buildNegotiationMessage(unsignedFields({ ...fields, sentAt: (fields.sentAt as number) + 1 })).messageHash)
      .not.toBe(messageHash);
  });

  test("the draft is a frozen copy, so a later change of the input does not reach it", () => {
    const fields = structuredClone(offer());
    const draft = buildNegotiationMessage(unsignedFields(fields));
    (fields.body as { price: Json }).price.amount = "80";
    expect(draft.message.body).toEqual(price("8"));
    expect(Object.isFrozen(draft.message.body)).toBe(true);
    expect(sha256Hex(canonicalize(draft.message))).toBe(draft.messageHash);
  });

  test("a refusal and a stop carry a reason and no price", () => {
    expect(buildNegotiationMessage(unsignedFields(reject())).summary)
      .toEqual({ type: "reject", reason: "price", repliesTo: 1 });
    expect(buildNegotiationMessage(unsignedFields(abort())).summary).toEqual({ type: "abort", reason: "withdrawn" });
  });

  test.each<[string, unknown, string]>([
    ["no version field", without(offer(), "canonicalChannelMessageVersion"), "shape"],
    ["an unknown outer field", { ...offer(), note: "x" }, "shape"],
    ["a signature field", { ...offer(), signature: {} }, "shape"],
    ["refs null", { ...offer(), refs: null }, "shape"],
    ["a reply to itself", { ...counter(), refs: { repliesTo: 2 } }, "shape"],
    ["a substrate address as sender", { ...offer(), sender: `demos:0x${"a".repeat(64)}` }, "shape"],
    ["a value outside JSON", { ...offer(), sentAt: 1n }, "shape"],
    ["no message at all", undefined, "shape"],
    ["a sealed-bid type", { ...offer(), type: "sealed-envelope-commit" }, "type"],
    ["an amount that is not minimal", offer("8.0"), "body"],
    ["an offer that answers a message", { ...offer(), sequence: 2, refs: { repliesTo: 1 } }, "body"],
  ])("refuses %s", (_name, fields, reason) => {
    expect(thrown(() => buildNegotiationMessage(fields as UnsignedNegotiationMessage)).code)
      .toBe(`negotiation.message_${reason}`);
  });

  test("allows a stop that answers a message", () => {
    const draft = buildNegotiationMessage(unsignedFields({ ...abort(), refs: { repliesTo: 1 } }));
    expect(draft.message.refs).toEqual({ repliesTo: 1 });
    expect(draft.summary).toEqual({ type: "abort", reason: "withdrawn", repliesTo: 1 });
  });
});

describe("five closed RFQ bodies", () => {
  test.each(EXAMPLES)("$name requires its version and exact fields", ({ fields }) => {
    const body = fields.body as Json;
    const required = Object.keys(body).find((key) => key !== "rfqBodyVersion")!;
    for (const invalid of [without(body, "rfqBodyVersion"), { ...body, rfqBodyVersion: 1 },
      { ...body, rfqBodyVersion: "2" }, without(body, required), { ...body, text: "note" }]) {
      const bad = { ...fields, body: invalid };
      expect(outcome(signed(bad))).toBe("message_body");
      expect(thrown(() => buildNegotiationMessage(unsignedFields(bad))).code).toBe("negotiation.message_body");
    }
  });

  test("raw admission precedes checks on unsafe numbers", () => {
    const unsafe = Number.MAX_SAFE_INTEGER + 1;
    for (const fields of [{ ...accept(), body: { rfqBodyVersion: "1", acceptedSequence: unsafe } },
      { ...counter(), refs: { repliesTo: unsafe } }]) {
      expect(outcome(signed(fields))).toBe("message_not_json");
      expect(thrown(() => buildNegotiationMessage(unsignedFields(fields))).code).toBe("negotiation.message_shape");
    }
  });

  test("acceptance carries one positive safe sequence consistent with the reply when built locally", () => {
    for (const acceptedSequence of [0, -1, 1.5, "2", null]) {
      const fields = { ...accept(), body: { rfqBodyVersion: "1", acceptedSequence } };
      expect(outcome(signed(fields))).toBe("message_body");
      expect(thrown(() => buildNegotiationMessage(unsignedFields(fields))).code).toBe("negotiation.message_body");
    }
    const mismatched = { ...accept(), body: { rfqBodyVersion: "1", acceptedSequence: 1 } };
    expect(outcome(signed(mismatched))).toBe("accepted");
    expect(thrown(() => buildNegotiationMessage(unsignedFields(mismatched))).code).toBe("negotiation.message_body");
    for (const body of [price("9"), { ...price("9"), acceptedSequence: 2 }]) {
      expect(outcome(signed({ ...accept(), body }))).toBe("message_body");
    }
  });

  test.each(["price-not-accepted", "item-unavailable", "not-now", "other", "stopped", "technical-problem"])(
    "neither reason list includes %s", (reason) => {
      for (const fields of [reject(reason), abort(reason)]) {
        expect(outcome(signed(fields))).toBe("message_body");
        expect(thrown(() => buildNegotiationMessage(unsignedFields(fields))).code).toBe("negotiation.message_body");
      }
    },
  );
});

describe("authentication and RFQ checks", () => {
  test.each<[string, Json, string]>([
    ["unknown type", { ...offer(), type: "unknown" }, "type"],
    ["unknown type with a self reply", { ...offer(), type: "unknown", refs: { repliesTo: 1 } }, "type"],
    ["malformed body", { ...offer(), body: null }, "body"],
    ["self reply", { ...counter(), refs: { repliesTo: 2 } }, "shape"],
  ])("an authenticated %s passes only the envelope check", (_name, fields, code) => {
    const original = { ...fields, extension: { n: 1 } };
    const packet = signed(original);
    const bytes = encode(packet);
    const envelope = readNegotiationEnvelope(bytes, CHANNEL, members);
    bytes.fill(0);
    expect(envelope).toEqual({ decision: "pass", unsigned: original, signature: packet.signature,
      messageHash: signingInput(original).digest });
    if (envelope.decision !== "pass") throw new Error(envelope.code);
    expect(Object.isFrozen(envelope) && Object.isFrozen(envelope.unsigned.extension)).toBe(true);
    expect(outcome(packet)).toBe("message_" + code);
    const changed = { ...packet, extension: { n: 2 } };
    expect(readNegotiationEnvelope(encode(changed), CHANNEL, members)).toMatchObject({ code: "negotiation.message_signature" });
    expect(outcome(changed)).toBe("message_signature");
  });

  test.each(EXAMPLES)("$name distinguishes signed empty refs from absent refs", ({ fields, author }) => {
    const absent = without(fields, "refs");
    const empty = { ...absent, refs: {} };
    for (const input of [absent, empty]) {
      const packet = signed(input);
      const envelope = readNegotiationEnvelope(encode(packet), CHANNEL, members);
      expect(envelope).toMatchObject({ decision: "pass", messageHash: signingInput(input).digest });
      if (envelope.decision === "pass") expect(envelope.unsigned).toEqual(input);
      const result = read(packet);
      if (result.decision !== "pass") throw new Error(result.code);
      expect(result.message).toEqual({ ...absent, signature: packet.signature });
      expect(result.summary).not.toHaveProperty("repliesTo");
      const code = input === empty ? "shape" : fields.refs ? "body" : null;
      if (code) {
        expect(thrown(() => buildNegotiationMessage(unsignedFields(input))).code).toBe("negotiation.message_" + code);
        expect(thrown(() => attachNegotiationSignature(unsignedFields(input), signatureOf(packet), author.member)).code)
          .toBe("negotiation.message_" + code);
      }
    }
    expect(outcome({ ...signed(absent), refs: {} })).toBe("message_signature");
    expect(readNegotiationEnvelope(encode(signed({ ...fields, refs: null })), CHANNEL, members))
      .toMatchObject({ code: "negotiation.message_shape" });
  });
});

describe("attaching a signature", () => {
  test.each(EXAMPLES)("$name gives bytes that read back", ({ fields, author, messageHash, value }) => {
    const signature = { signatureVersion: "1", signer: author.claim, algorithm: "ed25519", value } as const;
    const bytes = attachNegotiationSignature(unsignedFields(fields), signature, author.member);
    expect(Buffer.from(bytes).toString("utf8")).toBe(canonicalize({ ...fields, signature }));
    expect(readNegotiationMessage(bytes, CHANNEL, members)).toMatchObject({ decision: "pass", messageHash });
  });

  test.each<[string, NegotiationSignature, NegotiationMember, string]>([
    ["of another message", signatureOf(signed(offer("9"))), buyer.member, "signature"],
    ["of another party", signatureOf(signed(offer(), seller)), buyer.member, "signature"],
    ["that names another signer", signatureOf(signed(offer(), buyer, { signer: seller.claim })), buyer.member, "not_member"],
    ["for another author", signatureOf(signed(offer())), seller.member, "not_member"],
    ["of another key type", signatureOf(signed(offer(), buyer, { algorithm: "ecdsa-secp256k1" })), buyer.member, "algorithm"],
    ["with padding", signatureOf(signed(offer(), buyer, { value: `${EXAMPLES[0].value}==` })), buyer.member, "shape"],
    ["with a value outside JSON", { ...signatureOf(signed(offer())), value: 1n as unknown as string }, buyer.member, "shape"],
    ["when the key can't be read", signatureOf(signed(offer())), { ...buyer.member, publicKey: null }, "key_unavailable"],
  ])("refuses a signature %s", (_name, signature, author, reason) => {
    expect(thrown(() => attachNegotiationSignature(unsignedFields(offer()), signature, author)).code)
      .toBe(`negotiation.message_${reason}`);
  });
});

describe("reading a negotiation message", () => {
  test.each(EXAMPLES)("$name is accepted", ({ fields, author, messageHash, value, summary }) => {
    const signature = { signatureVersion: "1", signer: author.claim, algorithm: "ed25519", value };
    const bytes = encode({ ...fields, signature });
    const result = readNegotiationMessage(bytes, CHANNEL, members);
    expect(result).toEqual({ decision: "pass", message: { ...fields, signature }, messageHash, summary });
    expect(readNegotiationMessage(bytes, CHANNEL, members)).toEqual(result);
  });

  test("a changed amount breaks the signature", () => {
    expect(outcome({ ...signed(offer()), body: price("8.1") })).toBe("message_signature");
    expect(outcome(signed(offer()))).toBe("accepted");
  });

  test("the key is the one of the named member", () => {
    expect(outcome(signed(offer(), seller))).toBe("message_signature");
    expect(outcome(signed(offer(), seller, { signer: seller.claim }))).toBe("message_not_member");
  });

  test("a third account is no member, whatever it signs", () => {
    expect(outcome(signed({ ...offer(), sender: stranger.claim }, stranger))).toBe("message_not_member");
  });

  test("a party that is listed twice is not accepted, also when the second entry has a parameter", () => {
    expect(outcome(signed(offer()), [buyer.member, buyer.member])).toBe("message_not_member");
    expect(outcome(signed(offer()), [buyer.member, { ...buyer.member, claim: `${buyer.claim}?role=buyer` }]))
      .toBe("message_not_member");
  });

  test("a message without the version field is the old form", () => {
    const message = { ...without(offer(), "canonicalChannelMessageVersion"), signature: "ab".repeat(64) };
    expect(outcome(message)).toBe("message_old_form");
    expect(outcome({ ...message, canonicalChannelMessageVersion: "1" })).toBe("message_shape");
  });

  test.each([1, null, "2", "1.0"])("version %j is not known", (version) => {
    expect(outcome(signed({ ...offer(), canonicalChannelMessageVersion: version }))).toBe("message_version");
  });

  test.each(["note", "signatures", "__proto__"])("an unknown outer field %s counts in the hash and is not passed on", (name) => {
    // Built as text, so that a field with a special name stays an ordinary field.
    const fields = JSON.parse(JSON.stringify(offer()).replace("{", `{"${name}":"secret-words",`)) as Json;
    const message = signed(fields);
    const result = read(message);
    expect(result).toMatchObject({ decision: "pass", messageHash: sha256Hex(canonicalize(fields)) });
    expect(JSON.stringify(result)).not.toContain("secret-words");
    expect(JSON.stringify(result)).not.toContain(`"${name}"`);
    expect(outcome({ ...offer(), signature: message.signature })).toBe("message_signature");
  });

  test.each<[string, Json]>([
    ["body", { ...price("8"), note: "x" }],
    ["body, for a metered price", { ...price("8"), meteredQuantity: "2" }],
    ["price", { rfqBodyVersion: "1", price: { amount: "8", currency: "DEM", unit: "call" } }],
  ])("an unknown field in the %s is refused", (_name, body) => {
    expect(outcome(signed({ ...offer(), body }))).toBe("message_body");
    expect(outcome(signed({ ...offer(), body: price("8") }))).toBe("accepted");
  });

  test("an unknown field inside the signature is refused", () => {
    expect(outcome(signed(offer(), buyer, { note: "x" }))).toBe("message_shape");
    expect(outcome(signed(offer(), buyer, {}))).toBe("accepted");
  });

  test.each(["9.0", "09", "+9", "9e0", "0", "-1", "9.1234567891", "", "9.", ".5", "0.0", "1".repeat(19), "9\n", 9, null])(
    "amount %j is refused",
    (amount) => {
      expect(outcome(signed(offer(amount)))).toBe("message_body");
    },
  );

  test.each(["9", "9.5", "0.000000001", `${"9".repeat(18)}.${"9".repeat(9)}`])("amount %s is accepted", (amount) => {
    expect(outcome(signed(offer(amount)))).toBe("accepted");
    expect(canonicalizeDecimal(amount)).toBe(amount);
  });

  test.each(["USDC", "dem", ""])("currency %j is refused", (currency) => {
    expect(outcome(signed({ ...offer(), body: price("8", currency) }))).toBe("message_body");
  });

  test("refs fits the type of the message", () => {
    expect(outcome(signed({ ...offer(), refs: null }))).toBe("message_shape");
    expect(outcome(signed({ ...offer(), sequence: 2, refs: { repliesTo: 1 } }))).toBe("message_body");
    expect(outcome(signed(without(counter(), "refs")))).toBe("accepted");
    expect(outcome(signed(counter()))).toBe("accepted");
  });

  test.each([{ repliesTo: 0 }, { repliesTo: 1.5 }, { repliesTo: "1" }, { repliesTo: null }, { repliesTo: 1, note: "x" }, []])(
    "refs %j is malformed",
    (refs) => {
      expect(outcome(signed({ ...counter(), refs }))).toBe("message_shape");
    },
  );

  test("a message answers an earlier one", () => {
    expect(outcome(signed({ ...counter(), refs: { repliesTo: 2 } }))).toBe("message_shape");
    expect(outcome(signed({ ...counter(), refs: { repliesTo: 1 } }))).toBe("accepted");
  });

  test("a stop preserves a supplied reply in the message and summary", () => {
    expect(outcome(signed(abort()))).toBe("accepted");
    const result = read(signed({ ...abort(), refs: { repliesTo: 1 } }));
    expect(result).toMatchObject({ decision: "pass", summary: { type: "abort", reason: "withdrawn" } });
    expect(result).toMatchObject({ message: { refs: { repliesTo: 1 } }, summary: { repliesTo: 1 } });
    expect(outcome(signed({ ...abort(), refs: { repliesTo: 2 } }))).toBe("message_shape");
  });

  test("a field name that occurs twice is refused", () => {
    // Signed for 80, which is what a reader sees that keeps the last of the two.
    const text = JSON.stringify(signed(offer("80")));
    const twice = text.replace('"amount":"80"', '"amount":"8","amount":"80"');
    expect(twice).not.toBe(text);
    expect(codeOf(readNegotiationMessage(new TextEncoder().encode(twice), CHANNEL, members))).toBe("message_not_json");
    expect(codeOf(readNegotiationMessage(new TextEncoder().encode(text), CHANNEL, members))).toBe("accepted");
  });

  test("4,096 bytes are read and 4,097 bytes are not even decoded", () => {
    const filled = (length: number): Uint8Array => {
      const bare = encode(signed({ ...offer(), note: "" })).length;
      return encode(signed({ ...offer(), note: "x".repeat(length - bare) }));
    };
    const largest = filled(4096);
    const tooLarge = filled(4097);
    expect([largest.length, tooLarge.length]).toEqual([4096, 4097]);
    expect(codeOf(readNegotiationMessage(largest, CHANNEL, members))).toBe("accepted");
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    expect(codeOf(readNegotiationMessage(tooLarge, CHANNEL, members))).toBe("message_too_large");
    expect(decode).not.toHaveBeenCalled();
  });

  test.each<[string, (value: string) => string]>([
    ["padding", (value) => `${value}==`],
    ["the standard alphabet", (value) => `+${value.slice(1)}`],
    ["hex", (value) => Buffer.from(value, "base64url").toString("hex")],
    ["63 bytes", (value) => Buffer.from(value, "base64url").subarray(1).toString("base64url")],
    ["unused bits set", (value) => `${value.slice(0, -1)}B`],
    ["nothing", () => ""],
  ])("a signature value with %s is malformed", (_name, change) => {
    const message = signed(offer());
    const signature = signatureOf(message);
    expect(outcome({ ...message, signature: { ...signature, value: change(signature.value) } })).toBe("message_shape");
    expect(outcome({ ...message, signature: { ...signature } })).toBe("accepted");
  });

  test.each<[string, Partial<NegotiationMember>]>([
    ["no key", { publicKey: null }],
    ["no key and no key type", { publicKey: null, keyType: null }],
    ["no key type", { keyType: null }],
    ["absent fields", { publicKey: undefined, keyType: undefined } as unknown as Partial<NegotiationMember>],
    ["a key of the wrong length", { publicKey: new Uint8Array(31) }],
  ])("a member with %s gives no verdict on the sender", (_name, known) => {
    for (const message of [signed(offer()), signed(offer(), seller)]) {
      expect(read(message, [{ ...buyer.member, ...known }, seller.member]))
        .toMatchObject({ decision: "indeterminate", code: "negotiation.message_key_unavailable" });
    }
  });

  test("a key type that this SDK can't verify gives no verdict", () => {
    const message = signed(offer(), buyer, { algorithm: "ecdsa-secp256k1" });
    expect(outcome(message, [{ ...buyer.member, keyType: "ecdsa-secp256k1" }, seller.member]))
      .toBe("message_key_unavailable");
  });

  test("a wrong key gives a verdict", () => {
    expect(read(signed(offer()), [{ ...buyer.member, publicKey: stranger.member.publicKey }, seller.member]))
      .toMatchObject({ decision: "fail", code: "negotiation.message_signature" });
  });

  test.each(["price", "quantity", "listing-terms", "unspecified"])("a refusal may say %s", (reason) => {
    expect(read(signed(reject(reason)))).toMatchObject({ decision: "pass", summary: { type: "reject", reason, repliesTo: 1 } });
  });

  test.each(["withdrawn", "timeout", "channel-failure", "invalid-message", "unspecified"])("a stop may say %s", (reason) => {
    expect(read(signed(abort(reason)))).toMatchObject({ decision: "pass", summary: { type: "abort", reason } });
  });

  test("a reason belongs to its own type and is never free text", () => {
    expect(outcome(signed(reject("withdrawn")))).toBe("message_body");
    expect(outcome(signed(abort("price")))).toBe("message_body");
    const result = read(signed(reject("pay me elsewhere")));
    expect(codeOf(result)).toBe("message_body");
    expect(JSON.stringify(result)).not.toContain("elsewhere");
    expect(thrown(() => buildNegotiationMessage(unsignedFields(reject("pay me elsewhere")))).stack).not.toContain("elsewhere");
  });

  test("sender and signer use the agent claim, not a substrate address", () => {
    const address = `demos:0x${buyer.claim.slice(-64)}`;
    expect(outcome(signed({ ...offer(), sender: address }))).toBe("message_shape");
    expect(outcome(signed(offer(), buyer, { signer: address }))).toBe("message_shape");
    expect(outcome(signed({ ...offer(), sender: buyer.claim }))).toBe("accepted");
  });

  test("a body with rfqBodyVersion and a proposal is refused", () => {
    const proposal = { listingRef: "listing", price: { amount: "9", currency: "DEM" } };
    expect(outcome(signed(counter({ rfqBodyVersion: "1", proposal })))).toBe("message_body");
    expect(outcome(signed(counter(price("9"))))).toBe("accepted");
  });

  test.each<[string, Json]>([
    ["channelId", { channelId: CHANNEL.toUpperCase() }],
    ["sequence", { sequence: 0 }],
    ["sequence, as text", { sequence: "1" }],
    ["sentAt", { sentAt: -1 }],
    ["sentAt, with a fraction", { sentAt: 1.5 }],
    ["type", { type: 1 }],
    ["body, absent", { body: undefined }],
  ])("a malformed %s is refused", (_name, change) => {
    expect(outcome(signed({ ...offer(), ...change }))).toBe("message_shape");
  });

  test.each<[string, Json]>([
    ["version", { signatureVersion: "2" }],
    ["algorithm", { algorithm: "rsa" }],
    ["signer", { signer: buyer.claim.toUpperCase() }],
    ["value", { value: undefined }],
  ])("a malformed signature %s is refused", (_name, envelope) => {
    expect(outcome(signed(offer(), buyer, envelope))).toBe("message_shape");
  });

  test.each(["[]", "5", "null", '"text"'])("JSON that is no object, %s, is refused as malformed", (text) => {
    expect(codeOf(readNegotiationMessage(new TextEncoder().encode(text), CHANNEL, members))).toBe("message_shape");
  });
});

// Each message breaks the check named first and the one named second.
const NEIGHBOURS: ReadonlyArray<readonly [string, string, () => NegotiationReadResult]> = [
  ["too_large", "not_json", () => readNegotiationMessage(new Uint8Array(4097).fill(0xff), CHANNEL, members)],
  ["not_json", "old_form", () => readNegotiationMessage(new TextEncoder().encode('{"a":1,"a":2}'), CHANNEL, members)],
  ["old_form", "version", () => read(signed(without(offer(), "canonicalChannelMessageVersion")))],
  ["version", "shape", () => read({ ...offer(), canonicalChannelMessageVersion: "2", sequence: 0 })],
  ["shape", "other_talk", () => read(signed({ ...offer(), sequence: 0 }), members, OTHER_CHANNEL)],
  ["other_talk", "not_member", () =>
    read(signed({ ...offer(), sender: stranger.claim }, stranger), members, OTHER_CHANNEL)],
  ["not_member", "algorithm", () =>
    read(signed(offer(), buyer, { signer: seller.claim, algorithm: "ecdsa-secp256k1" }))],
  ["algorithm", "key_unavailable", () =>
    read(signed(offer(), buyer, { algorithm: "ecdsa-secp256k1" }), withoutKey)],
  ["key_unavailable", "signature", () => read(signed(offer(), seller), withoutKey)],
  ["signature", "type", () => read(signed({ ...offer(), type: "sealed-envelope-commit" }, seller))],
  ["type", "body", () => read(signed({ ...offer("9.0"), type: "sealed-envelope-commit" }))],
];

describe("the order of the checks", () => {
  test.each(NEIGHBOURS)("message_%s wins over message_%s", (first, _second, run) => {
    expect(codeOf(run())).toBe(`message_${first}`);
  });
});

describe("what the user reads", () => {
  test("only refusals confined to an open turn can rule out a purchase", () => {
    const refusals = [...messageCodes.map(refuse), ...turnCodes.map(refuseTurn)];
    const claims = refusals.filter(({ sentence }) => /bought|paid/i.test(sentence));
    expect(claims.map(({ code }) => code).sort()).toEqual([
      "negotiation.price_mismatch", "negotiation.price_range", "negotiation.turn_last", "negotiation.turn_type",
    ]);
  });

  test.each<[string, string, string, () => NegotiationReadResult]>([
    ["too_large", "error", "The other side sent a message that is too long. It was ignored.", NEIGHBOURS[0]![2]],
    ["not_json", "error", "The other side sent a message this app can't read. It was ignored.", NEIGHBOURS[1]![2]],
    ["old_form", "error", "The other side uses an older message form that is no longer accepted.", NEIGHBOURS[2]![2]],
    ["version", "error", "The other side uses a message version this app doesn't know.", NEIGHBOURS[3]![2]],
    ["shape", "error", "The other side sent a message this app can't read. It was ignored.", NEIGHBOURS[4]![2]],
    ["other_talk", "fail", "A message from another negotiation arrived here. It was ignored.", NEIGHBOURS[5]![2]],
    ["not_member", "fail", "A message came from someone who isn't part of this negotiation. It was ignored.", NEIGHBOURS[6]![2]],
    ["algorithm", "fail", "The signature on a message is not right. It was ignored.", NEIGHBOURS[7]![2]],
    ["key_unavailable", "indeterminate", "The sender's key couldn't be checked now, so the message wasn't accepted.", NEIGHBOURS[8]![2]],
    ["signature", "fail", "The signature on a message is not right. It was ignored.", NEIGHBOURS[9]![2]],
    ["type", "error", "The other side sent a kind of message this app doesn't support.", NEIGHBOURS[10]![2]],
    ["body", "error", "The other side sent an offer or answer with contents this app doesn't accept.", () => read(signed(offer("9.0")))],
  ])("message_%s is %s with its own sentence", (code, decision, sentence, run) => {
    expect(run()).toEqual({ decision, code: `negotiation.message_${code}`, sentence });
  });
});
