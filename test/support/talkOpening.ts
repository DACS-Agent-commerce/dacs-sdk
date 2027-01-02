import { sha256Hex } from "../../src/canonical/hash.js";
import type { Binding, Entry } from "../../src/wire/talkEntry.js";
import { stepText } from "../fixtures/talkWire/steps.mjs";

type Example = {
  now: number; entry: string; channelId: string;
  context: { entryHash: string; parties: Binding["parties"] };
  connections: { buyer: { challenge: string; hello: string } };
  steps: { inner: string; frame: string }[];
};
export const { rules, purchase } = JSON.parse(stepText) as Record<"rules" | "purchase", Example>;
export const raw = (text: string) => Buffer.from(text, "base64url");
export const entry = JSON.parse(raw(rules.entry).toString()) as Entry;
const { jobId, listingRef, buyer, seller, origin, nodeKey, l2psUid } = entry;
const primary = (claim: string) => ({ algorithm: "ed25519" as const, publicKey: claim.slice(-64) });
export const binding: Binding = {
  jobId, listingRef, parties: rules.context.parties, keys: { buyer: primary(buyer), seller: primary(seller) },
  relay: { origin, nodeKey, l2psUid }, timeoutSec: 300, lastTalkTime: entry.expiresAt + 60_000,
};

const seed = (role: string) => sha256Hex("sheet-three/rules/" + role);
const { challenge, hello } = rules.connections.buyer;
/** The same signers, entry and first connection for the relay stand-in. */
export const relayExample = {
  entry, seeds: { buyer: seed("buyer"), seller: seed("seller"), node: seed("node") },
  frames: { url: origin + "/?hello=" + challenge, hello: JSON.parse(raw(hello).toString()) },
};
