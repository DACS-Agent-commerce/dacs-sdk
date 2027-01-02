import { hasKeys, isHash, ownedFields } from "./fields.js";

export interface Relay {
  readonly origin: string;
  readonly nodeKey: string;
  readonly l2psUid: "dacs-p2-testnet";
}

export const fields = Object.freeze(["origin", "nodeKey", "l2psUid"] as const);

export function parseRelay(value: unknown): Relay | null {
  try {
    if (!hasKeys(value, fields)) return null;
    const { origin, nodeKey, l2psUid } = ownedFields(value, fields);
    if (typeof origin !== "string" || !isHash(nodeKey) || l2psUid !== "dacs-p2-testnet") return null;
    const match = /^wss:\/\/([a-z0-9.-]{1,253})(?::([1-9][0-9]{0,4}))?$/.exec(origin);
    if (!match || new URL(origin).origin !== origin) return null;
    const host = match[1]!;
    if (/^[0-9.]+$/.test(host) ||
        !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return Object.freeze({ origin, nodeKey, l2psUid });
  } catch {
    return null;
  }
}
