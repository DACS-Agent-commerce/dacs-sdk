import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { exampleHash, UNSUPPORTED_CAUSE } from "../result-rows.mjs";

export const hash = bytes => createHash("sha256").update(bytes).digest("hex");
export const encode = value => Buffer.from(value?.rawUtf8Text ?? JSON.stringify(value));
export const accepted = (canonicalSha256 = null) => ({ outcome: "accepted", cause: null, canonicalSha256 });
export const answer = value => accepted(exampleHash(value));
export const refused = cause => ({ outcome: "refused", cause, canonicalSha256: null });
export const notAsked = () => ({ outcome: "not asked", cause: null, canonicalSha256: null });
export const unsupported = () => ({ outcome: "unsupported", cause: UNSUPPORTED_CAUSE, canonicalSha256: null });

export function signingRecord(input) {
  if (input.fixture) {
    const url = new URL("../../../packages/dacs-client/test/fixtures/" + input.fixture + ".json", import.meta.url);
    return JSON.parse(readFileSync(url, "utf8")).storageProgram.data;
  }
  return input.rawUtf8Text !== undefined ? input : "value" in input ? input.value : input.record;
}

export function raw(input) {
  switch (input.nonBytesKind) {
    case "string": return input.value;
    case "uint16array": return new Uint16Array([123, 125]);
    case "proxy-uint8array": return new Proxy(new Uint8Array([123, 125]), {});
    case "borrowed-prototype": return Object.create(Uint8Array.prototype);
    case undefined: return input.rawHex === undefined ? Buffer.from(input.rawUtf8Text) : Buffer.from(input.rawHex, "hex");
    default: throw new Error("unknown non-byte input");
  }
}
