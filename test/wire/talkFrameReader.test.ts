import { expect, it } from "vitest";
import { historyPage, readBox, readFrame, isRegistered, sendNotice } from "../../src/wire/talkFrameReader.js";
import { stepText } from "../fixtures/talkWire/steps.mjs";

const { rules } = JSON.parse(stepText);
const frame = (encoded: string) => readFrame(Buffer.from(encoded, "base64url").toString())!;
const push = frame(rules.offline);
const history = frame(rules.history);
const row = (history.payload.messages as Record<string, string>[])[0]!;
const { from, to, l2psUid, messageHash } = row;
const page = (messages: unknown[], hasMore: unknown = false, before?: { id: string; timestamp: number }) =>
  historyPage({ messages, hasMore }, to!, from!, l2psUid!, before);

it("All pages admits bounded text frames with unique fields and sixteen levels", () => {
  const raw = JSON.stringify(push);
  const padded = raw.padEnd(1_048_576);
  expect(readFrame(padded)).toEqual(push);
  for (const bad of [padded + " ", padded.slice(0, -1) + "é", raw + "x", Buffer.from(raw), '{"type":"x",' + raw.slice(1),
    JSON.stringify({ ...push, more: true }), JSON.stringify({ ...push, timestamp: -1 }), JSON.stringify({ ...push, requestId: "x" }),
    JSON.stringify({ ...push, payload: { ...push.payload, offline: 1 } }), raw.replace("message", "\ud800")]) {
    expect(readFrame(bad)).toBeNull();
  }
  const nested = (n: number) => JSON.stringify({ type: "presence", timestamp: 1, payload: { x: JSON.parse("[".repeat(n) + "]".repeat(n)) } });
  expect(readFrame(nested(14))).toBeTruthy();
  expect(readFrame(nested(15))).toBeNull();
});

it("All pages checks optional identifiers, timestamps and nested JSON before accepting a frame", () => {
  const notice = { type: "presence", timestamp: 1, payload: {} };
  expect(readFrame(JSON.stringify({ ...notice, requestId: "a" }))).toMatchObject({ requestId: "a" });
  for (const requestId of ["", "a\0", 123, null]) {
    expect(readFrame(JSON.stringify({ ...notice, requestId }))).toBeNull();
  }
  for (const timestamp of [1.5, Number.MAX_SAFE_INTEGER + 1, null]) {
    expect(readFrame(JSON.stringify({ ...notice, timestamp }))).toBeNull();
  }
  for (const payload of ['{"a":{"x":1,"\\u0078":2}}', '{"a":"\\ud800"}']) {
    expect(readFrame(JSON.stringify(notice).replace("{}", payload))).toBeNull();
  }
});

it("All pages binds raw ciphertext labels and filters by pair, direction and subnet", () => {
  const box = readBox(push.payload)!;
  expect(box.messageHash).toBe(messageHash);
  const { encrypted } = box;
  for (const bad of [{ nonce: "x" }, { ephemeralKey: "x" }, { extra: 0 }, { ciphertext: "aa" },
    { ciphertext: encrypted.ciphertext.slice(0, -1) + "!" }]) {
    expect(readBox({ ...box, encrypted: { ...encrypted, ...bad } })).toBeNull();
  }
  const other = "01".repeat(32);
  const rows = [{ from: to, to: from }, { from: other }, { to: other }, { l2psUid: "other" },
    { messageHash: other }, { encrypted: {} }, {}].map((extra, i) => ({ ...row, ...extra, timestamp: 10 - i }));
  expect(page(rows)?.boxes).toEqual([box]);
});

it("All pages permits only the initial newest tie to exceed the limit", () => {
  const rows = Array.from({ length: 33 }, (_, i) => ({ ...row, timestamp: 2, id: String(99 - i) }));
  const next = { timestamp: 2, id: "67" };
  expect(page(rows, true)).toMatchObject({ next, boxes: expect.any(Array) });
  expect(page(rows)?.boxes).toHaveLength(33);
  expect(page([...rows.slice(0, 32), { ...row, timestamp: 1 }])).toBeNull();
  expect(page(rows, false, { id: "a", timestamp: 3 })).toBeNull();
  expect(page(rows.slice(1), false, { id: "99", timestamp: 2 })?.boxes).toHaveLength(32);
});

it("All pages requires a descending cursor through a nonempty continuation", () => {
  const before = { id: "b", timestamp: 2 };
  const last: Record<string, unknown> = { ...row, id: "a", timestamp: 2 };
  for (const extra of [{ id: "" }, { id: "a\0" }, { timestamp: 0 }, { timestamp: 1.5 },
    { timestamp: Number.MAX_SAFE_INTEGER + 1 }, { id: "b" }, { id: "c" }, { timestamp: 3 }, { extra: true }]) {
    expect(page([{ ...last, ...extra }], false, before)).toBeNull();
  }
  expect(page([last, last])).toBeNull();
  expect(page([], true)).toBeNull();
  expect(page([], false, before)).toBeNull();
  // The node sends every stored column of a row, also the transaction and the delivery state.
  const { l2psTxHash, status, ...older } = last;
  expect([l2psTxHash, status]).toEqual([null, "sent"]);
  expect(page([older])).toBeNull();
  expect(page([last], 0)).toBeNull();
  expect(page([])).toEqual({ boxes: [], next: undefined });
  expect(page([last], false, before)?.boxes).toHaveLength(1);
});

it("Foreign peer requires the registered account and subnet and matches send notices", () => {
  const reply = frame(rules.connections.seller.registered);
  expect(isRegistered(reply, to!, l2psUid!)).toBe(true);
  // The node names the other keys that are online. Our own account is never among them.
  expect(isRegistered({ ...reply, payload: { ...reply.payload, onlinePeers: [from] } }, to!, l2psUid!)).toBe(true);
  for (const change of [{ publicKey: from }, { l2psUid: "other" }, { success: 1 }, { extra: true }, { onlinePeers: from }]) {
    expect(isRegistered({ ...reply, payload: { ...reply.payload, ...change } }, to!, l2psUid!)).toBe(false);
  }
  const sent = frame(rules.steps[0].answer);
  expect(sendNotice(sent, messageHash!)).toBe(true);
  expect(sendNotice(sent, from!)).toBe(false);
  const notice = (type: string, payload: object) => sendNotice({ ...sent, type, payload: { messageHash, ...payload } }, messageHash!);
  for (const l2psStatus of ["submitted", "failed"]) expect(notice("message_sent", { l2psStatus })).toBe(true);
  expect(notice("message_sent", { l2psStatus: "submitted", duplicate: true })).toBe(true);
  expect(notice("message_queued", { status: "queued", duplicate: true })).toBe(true);
  for (const [type, payload] of [["message_sent", {}], ["message_sent", { status: "queued" }], ["message_sent", { l2psStatus: "other" }],
    ["message_queued", { status: "sent" }], ["message_queued", { status: "queued", to }], ["message", { status: "queued" }]] as const) {
    expect(notice(type, payload)).toBe(false);
  }
});
