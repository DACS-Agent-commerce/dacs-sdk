import { sha256Hex } from "../canonical/hash.js";
import { admitRawJson, DEFAULT_RAW_JSON_MAX_BYTES } from "../canonical/rawJson.js";
import { hasKeys, isHash, isRecord, isUint, type JsonRecord } from "./validate.js";

export interface Box {
  encrypted: { nonce: string; ciphertext: string; ephemeralKey: string };
  messageHash: string;
}

export interface Cursor { timestamp: number; id: string }
export interface Frame { type: string; payload: JsonRecord; requestId?: string; timestamp: number }

function withinDepth(value: unknown, limit: number): boolean {
  return !value || typeof value !== "object" ||
    (limit > 0 && Object.values(value).every(child => withinDepth(child, limit - 1)));
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && !id.includes("\0");
}

export function readFrame(data: unknown): Frame | null {
  if (typeof data !== "string" || data.length > DEFAULT_RAW_JSON_MAX_BYTES || /[\ud800-\udfff]/u.test(data)) return null;
  try {
    const value = admitRawJson(new TextEncoder().encode(data));
    if (!isRecord(value) || !withinDepth(value, 16)) return null;
    const { type, payload, timestamp, requestId } = value;
    const fields = ["type", "payload", "timestamp"];
    if (validId(requestId)) fields.push("requestId");
    if (!hasKeys(value, fields) || typeof type !== "string" || !isRecord(payload) || !isUint(timestamp)) return null;
    if (type === "message" && (requestId !== undefined || !isHash(payload.from) ||
        !hasKeys(payload, ["from", "encrypted", "messageHash", ...(typeof payload.offline === "boolean" ? ["offline"] : [])]))) return null;
    return { type, payload, timestamp, ...(validId(requestId) ? { requestId } : {}) };
  } catch {
    return null;
  }
}

export function readBox(value: JsonRecord): Box | null {
  const { encrypted, messageHash } = value;
  if (!hasKeys(encrypted, ["ciphertext", "nonce", "ephemeralKey"]) || !isHash(messageHash)) return null;
  const { ciphertext, nonce, ephemeralKey } = encrypted;
  if (!isHash(ephemeralKey) || typeof nonce !== "string" || !/^[\w-]{16}$/.test(nonce) ||
      typeof ciphertext !== "string" || ciphertext.length !== 21867) return null;
  const bytes = Buffer.from(ciphertext, "base64url");
  if (bytes.toString("base64url") !== ciphertext || sha256Hex(bytes) !== messageHash) return null;
  return { encrypted: { ciphertext, nonce, ephemeralKey }, messageHash };
}

export function historyPage(payload: JsonRecord, account: string, peer: string, subnet: string, before?: Cursor) {
  const { messages, hasMore } = payload;
  if (!hasKeys(payload, ["messages", "hasMore"]) || typeof hasMore !== "boolean" || !Array.isArray(messages) ||
      (!messages.length && (before || hasMore)) || (before && messages.length > 32)) return null;
  const boxes: Box[] = [];
  let last = before;
  for (const row of messages) {
    if (!hasKeys(row, ["from", "to", "l2psUid", "id", "timestamp", "encrypted", "messageHash", "l2psTxHash", "status"])) return null;
    const { id, timestamp, to, from, l2psUid } = row;
    if (!isHash(to) || !isHash(from) || typeof l2psUid !== "string" || !validId(id) || !isUint(timestamp) || !timestamp ||
        (last && (timestamp > last.timestamp || (timestamp === last.timestamp && id >= last.id))) ||
        (messages.length > 32 && timestamp !== messages[0].timestamp)) return null;
    last = { id, timestamp };
    if (from === peer && to === account && l2psUid === subnet) {
      const box = readBox(row);
      if (box) boxes.push(box);
    }
  }
  return { boxes, next: hasMore ? last : undefined };
}

export function isRegistered(frame: Frame, account: string, subnet: string): boolean {
  const p = frame.payload;
  return frame.type === "registered" && hasKeys(p, ["success", "publicKey", "l2psUid", "onlinePeers"]) &&
    Array.isArray(p.onlinePeers) && p.success === true && p.publicKey === account && p.l2psUid === subnet;
}

export function sendNotice(frame: Frame, label: string): boolean {
  const p = frame.payload, sent = frame.type === "message_sent";
  return (sent || frame.type === "message_queued") &&
    hasKeys(p, ["messageHash", sent ? "l2psStatus" : "status", ...(typeof p.duplicate === "boolean" ? ["duplicate"] : [])]) &&
    (sent ? p.l2psStatus === "submitted" || p.l2psStatus === "failed" : p.status === "queued") && p.messageHash === label;
}
