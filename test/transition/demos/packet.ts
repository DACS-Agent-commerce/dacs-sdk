import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isCanonicalBase64Url } from "../../../src/artifacts/signaturePredicates.js";
import { isRecord } from "../../../src/internal/isRecord.js";
import { array, hash, object, oneOf, refine, string } from "../../../src/internal/schema.js";

/** Identifies one block by height and hash. */
export type BlockProof = { height: number; hash: string };

/** Transaction fields reported by the evidence source. */
export type ObservedTx = {
  tx: string;
  event: string;
  outcome: "final" | "failed";
  orderedAt: number;
  index: number;
  committedAt: number;
  content: string;
  proof: string;
  policy: string;
};

/** In-memory evidence with the earlier block first. */
export type Packet = {
  query: string;
  payload: { data: string; selector: string; observed: ObservedTx };
  proofs: [BlockProof, BlockProof];
  origin: string;
};

type Binding = {
  queryDigest: string;
  tx: string;
  event: string;
  outcome: ObservedTx["outcome"];
  contentDigest: string;
  selector: string;
  orderedAt: number;
  index: number;
  committedAt: number;
  blockM: BlockProof;
  blockMPlus1: BlockProof;
  policyId: string;
  fixtureOrigin: string;
};

type VerifierResult = Binding & {
  status: "valid-final" | "valid-failed" | "unverified";
  packetDigest: string;
};

/** Independent transaction expectations with an optional synthetic result. */
export type Expect = Binding & { verification?: VerifierResult };

const identifier = string({ pattern: /^[A-Za-z0-9._:/-]+$/ });
const natural = refine((value): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0));
const bytes = refine(isCanonicalBase64Url);
const digest = hash();
const outcome = oneOf(["final", "failed"]);
const block = object({ height: natural, hash: digest });

// The schema reader rebuilds each object in declaration order before hashing.
const observed = object({
  tx: digest,
  event: identifier,
  outcome,
  orderedAt: natural,
  index: natural,
  committedAt: natural,
  content: bytes,
  proof: digest,
  policy: identifier,
});
const evidence = object({
  query: identifier,
  payload: object({ data: bytes, selector: identifier, observed }),
  proofs: array(block),
  origin: identifier,
});

const binding = {
  queryDigest: digest,
  tx: digest,
  event: identifier,
  outcome,
  contentDigest: digest,
  selector: identifier,
  orderedAt: natural,
  index: natural,
  committedAt: natural,
  blockM: block,
  blockMPlus1: block,
  policyId: identifier,
  fixtureOrigin: identifier,
};
const withResult = object({
  ...binding,
  verification: object({ status: string(), packetDigest: digest, ...binding }),
});

function sha(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function evidenceOnly(packet: Packet) {
  return Object.fromEntries(Reflect.ownKeys(packet)
    .filter(key => key !== "verification" && key !== "verified")
    .map(key => [key, Reflect.get(packet, key)]));
}

/**
 * Qualify a synthetic result against its packet and independent expectations.
 * Invalid or unverified inputs return unproved. This checks no signatures or finality.
 */
export function classify(packet: Packet, expect: Expect): "proved-final" | "proved-failed" | "unproved" {
  if (!isRecord(packet)) return "unproved";
  const source = evidence.read(evidenceOnly(packet), "packet");
  const trusted = withResult.read(expect, "expect");
  if (!source.ok || !trusted.ok) return "unproved";

  const { query, payload, proofs, origin } = source.value;
  const [first, second] = proofs;
  if (proofs.length !== 2 || !first || !second) return "unproved";

  const { verification, ...expected } = trusted.value;
  const { status, packetDigest, ...result } = verification;
  if (!isDeepStrictEqual(result, expected)) return "unproved";
  if (packetDigest !== sha(JSON.stringify(source.value))) return "unproved";

  const tx = payload.observed;
  if (
    tx.proof !== sha(JSON.stringify(proofs)) ||
    !isDeepStrictEqual(first, expected.blockM) ||
    !isDeepStrictEqual(second, expected.blockMPlus1) ||
    first.height >= second.height ||
    sha(query) !== expected.queryDigest ||
    sha(Buffer.from(tx.content, "base64url")) !== expected.contentDigest ||
    payload.selector !== expected.selector ||
    tx.tx !== expected.tx ||
    tx.event !== expected.event ||
    tx.outcome !== expected.outcome ||
    tx.orderedAt !== expected.orderedAt ||
    tx.index !== expected.index ||
    tx.committedAt !== expected.committedAt ||
    tx.policy !== expected.policyId ||
    origin !== expected.fixtureOrigin
  ) return "unproved";

  if (status === "valid-final" && expected.outcome === "final") return "proved-final";
  if (status === "valid-failed" && expected.outcome === "failed") return "proved-failed";
  return "unproved";
}
