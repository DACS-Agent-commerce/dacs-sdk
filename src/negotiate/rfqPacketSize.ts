import { types as nodeTypes } from "node:util";

import { DacsError } from "../errors.js";
import { NegotiationMessageError } from "./negotiationMessage.js";

const PACKET_BYTES = 64 * 1024;
const FIELD_BYTES = 16 * 1024;
const MAX_DEPTH = 32;
const MAX_MEMBERS = 1024;

function tooLarge(): never {
  throw new NegotiationMessageError("negotiation.message_too_large");
}

/** Bound the input tree before making a snapshot. Count each occurrence of a shared value. */
export function checkRfqPacketSize(packet: unknown): void {
  let remaining = PACKET_BYTES;
  function charge(bytes: number) {
    remaining -= bytes;
    if (remaining < 0) tooLarge();
  }

  function chargeString(value: string) {
    if (value.length > FIELD_BYTES) tooLarge();
    const bytes = Buffer.byteLength(value);
    if (bytes > FIELD_BYTES) tooLarge();
    charge(bytes + 2);
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code < 32) charge(5);
      else if (code === 34 || code === 92) charge(1);
    }
  }

  function visit(value: unknown, depth: number) {
    if (depth > MAX_DEPTH) tooLarge();
    if (typeof value === "string") return chargeString(value);
    // Reserve room for the longest JSON number, including its sign and exponent.
    if (value === null || typeof value !== "object") return charge(25);
    if (nodeTypes.isProxy(value) || nodeTypes.isBoxedPrimitive(value) || ArrayBuffer.isView(value)) {
      throw new DacsError("RFQ lifecycle packet is malformed");
    }
    const array = Array.isArray(value);
    if (array && value.length > MAX_MEMBERS) tooLarge();
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_MEMBERS + (array ? 1 : 0)) tooLarge();
    charge(2);
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string") throw new DacsError("RFQ lifecycle packet is malformed");
      chargeString(key);
      charge(2);
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field || !("value" in field)) throw new DacsError("RFQ lifecycle packet is malformed");
      visit(field.value, depth + 1);
    }
  }
  visit(packet, 0);
}
