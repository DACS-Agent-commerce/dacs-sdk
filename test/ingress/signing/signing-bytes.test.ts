import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isCanonicalBase64Url, isComponentSignatureAlgorithm } from "../../../src/artifacts/signaturePredicates.js";
import { ed25519Sign, publicKeyFromRaw } from "../../../src/crypto/ed25519.js";
import { ed25519Verify } from "../../../src/crypto/ed25519Verify.js";
import { SIGNATURE_DOMAIN_SEPARATORS } from "../../../src/crypto/signedBytes.js";
import { capture, type Captured } from "../../../src/ingress/v1/bytes/capture.js";
import type { Result } from "../../../src/ingress/v1/contract/types.js";
import { SIGNING_PAIRS, signingBytes, type SigningInput } from "../../../src/ingress/v1/signing/signing-bytes.js";

// @ts-expect-error stand-in.mjs is a plain Node ESM test helper without a separate declaration file
import * as rawStandIn from "../cases/v1/stand-in.mjs";

interface Example {
  readonly id: string;
  readonly input: {
    readonly domain: string;
    readonly recordType: string;
    readonly record?: unknown;
    readonly value?: unknown;
    readonly rawUtf8Text?: string;
    readonly fixture?: string;
    readonly publicKeyHex?: string;
    readonly bundle?: unknown;
    readonly algorithm?: string;
    readonly signature?: string;
  };
  readonly expected: "accepted" | "refused";
  readonly word: string | null;
  readonly cause?: string;
  readonly next?: string;
  readonly want?: {
    readonly recordHash?: string;
    readonly bundleHash?: string;
    readonly signedBytesHex?: string;
    readonly signature?: string;
    readonly byteLength?: number;
    readonly charLength?: number;
  };
}
const { actors, examples } = rawStandIn as {
  actors(): Readonly<Record<string, { readonly publicKeyHex: string }>>;
  examples(rule: string): readonly Example[];
};

// Written out by hand, not read from the table under test.
const PAIRS: readonly (readonly [recordType: string, domain: string])[] = [
  ["Listing", "dacs-listing:v1:"],
  ["RevocationMarker", "dacs-revocation:v1:"],
  ["IdentityBundle", "dacs-bundle-presentation:v1:"],
  ["CompositeVerificationRecord", "dacs-composite:v1:"],
  ["RailDefinition", "dacs-rail:v1:"],
  ["PayeeBoundAgreementDocument", "dacs-payee-bound-agreement:v1:"],
  ["FinalityCommitmentRecord", "dacs-finality-commitment:v1:"],
  ["SettlementEvidence", "dacs-evidence:v1:"],
  ["VerifyResult", "dacs-verifyresult:v1:"],
  ["RecipeDescriptor", "dacs-recipe:v1:"],
];
const LISTING = "dacs-listing:v1:";
const COMPOSITE = "dacs-composite:v1:";
const PRESENTATION = "dacs-bundle-presentation:v1:";

const nodeHash = (text: string): string => createHash("sha256").update(text).digest("hex");
const refused = (code: string) => ({ ok: false, error: { code, cause: "invalid", effect: "none", next: "stop" } });
const NOT_LISTED = refused("SIGNING-PAIR-NOT-LISTED");
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function take(text: string): Captured {
  const result = capture(new TextEncoder().encode(text));
  if (!result.ok) throw new Error(`refused: ${result.error.code}`);
  return result.value;
}
const ask = (text: string, domain: string, recordType: string): Result<SigningInput> => signingBytes(take(text), domain, recordType);
function given(result: Result<SigningInput>): SigningInput {
  if (!result.ok) throw new Error(`refused: ${result.error.code}`);
  return result.value;
}

const recorded = (name: string): { listing: Record<string, unknown>; bundle: Record<string, unknown> } => {
  const url = new URL(`../../../packages/dacs-client/test/fixtures/${name}.json`, import.meta.url);
  const answer = JSON.parse(readFileSync(url, "utf8")) as { storageProgram: { data: Record<string, unknown> } };
  const listing = answer.storageProgram.data;
  return { listing, bundle: (listing.seller as { identity: Record<string, unknown> }).identity };
};
/** The public key written as 64 hex characters at the end of a claim. */
const keyOf = (claim: string): KeyObject => publicKeyFromRaw(Buffer.from(claim.slice(-64), "hex"));

/** The existing check of one signature: its algorithm, its spelling, then the signature itself. */
function verifies(bytes: Uint8Array, algorithm: string, value: string, key: KeyObject): boolean {
  return isComponentSignatureAlgorithm(algorithm) && isCanonicalBase64Url(value) &&
    ed25519Verify(bytes, Buffer.from(value, "base64url"), key);
}

describe("signing bytes", () => {
  it("signs every listed record type under its own domain", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const record = '{"z":1,"signature":{"value":"x"},"signatures":[1],"presentation":{"p":1},"a":"e\\u0301"}';
    const scope = '{"a":"é","presentation":{"p":1},"z":1}';
    const bundleScope = '{"a":"é","signature":{"value":"x"},"signatures":[1],"z":1}';
    for (const [recordType, domain] of PAIRS) {
      const result = ask(record, domain, recordType);
      const input = given(result);
      const recordHash = nodeHash(recordType === "IdentityBundle" ? bundleScope : scope);
      expect(input.pair, recordType).toStrictEqual({ recordType, domain });
      expect(input.recordHash, recordType).toBe(recordHash);
      expect(textOf(input.bytes), recordType).toBe(domain + recordHash);
      expect(ed25519Verify(input.bytes, ed25519Sign(input.bytes, privateKey), publicKey), recordType).toBe(true);
      for (const part of [result, input, input.pair]) expect(Object.isFrozen(part)).toBe(true);
      expect(Object.isFrozen(input.bytes)).toBe(false);
      expect(given(ask(record, domain, recordType)).bytes).not.toBe(input.bytes);
    }
    expect(SIGNING_PAIRS).toHaveLength(10);
    for (const part of [SIGNING_PAIRS, ...SIGNING_PAIRS]) expect(Object.isFrozen(part)).toBe(true);
  });

  it("refuses every other registered domain for a listed record type", () => {
    const captured = take('{"a":1}');
    let count = 0;
    for (const [recordType, own] of PAIRS) {
      for (const domain of SIGNATURE_DOMAIN_SEPARATORS) {
        if (domain === own) continue;
        expect(signingBytes(captured, domain, recordType), `${recordType} ${domain}`).toStrictEqual(NOT_LISTED);
        count += 1;
      }
    }
    expect(count).toBe(290);
  });

  it("refuses a record type that is not listed, also with its own domain", () => {
    const captured = take('{"a":1}');
    for (const [recordType, domain] of [
      ["AgreementDocument", "dacs-agreement:v1:"],
      ["AttestationBundle", "dacs-bundle:v1:"],
      ["FaultAttestationBundle", "dacs-fault-bundle:v1:"],
      ["EvidenceBoundFaultAttestationBundle", "dacs-evidence-bound-fault-bundle:v1:"],
      ["RatingRecord", "dacs-rating:v1:"],
      ["BundleBinding", "dacs-bundle-binding:v1:"],
      ["ChannelMessage", "dacs-channelmsg:v1:"],
      ["CommitmentRecord", "dacs-commitment:v1:"],
      ["SealedBid", "dacs-sealed-bid:v1:"],
      ["SessionReference", "dacs-sb3:v1:"],
      ["Request", "dacs-seller-http:v1:request:"],
      ["SessionBegin", "dacs-session-begin:v1:"],
      ["Listing", "dacs-x-other:v1:"],
      ["OtherRecord", "dacs-verifyresult:v1:"],
      ["Listing", ""],
      ["Listing", "dacs-listing:v1"],
      ["Listing", "Dacs-Listing:v1:"],
      ["Listing", "DACS-LISTING:V1:"],
      ["Listing", " dacs-listing:v1:"],
      ["Listing", "dacs-listing:v1:x"],
      [["Listing"] as never, LISTING],
      ["listing", LISTING],
      ["constructor", LISTING],
      ["__proto__", LISTING],
      ["", LISTING],
      [undefined as never, LISTING],
      ["Recipe", "dacs-recipe:v1:"],
    ] as const) {
      expect(signingBytes(captured, domain, recordType), `${recordType} ${domain}`).toStrictEqual(NOT_LISTED);
    }
  });

  it("keeps members it does not know in the signed bytes", () => {
    const records = ['{"a":1}', '{"a":1,"laterMember":{"x":[true]}}', '{"__proto__":{"b":1},"a":1}'];
    const hashes = records.map((record) => given(ask(record, COMPOSITE, "CompositeVerificationRecord")).recordHash);
    expect(hashes).toEqual(records.map(nodeHash));
    expect(new Set(hashes).size).toBe(3);
  });

  it("leaves only the presentation out of an identity bundle", () => {
    const [alone, presented, signed] = [
      '{"bundleVersion":"1"}',
      '{"bundleVersion":"1","presentation":{"kind":"per-claim"}}',
      '{"bundleVersion":"1","signature":"x"}',
    ].map((bundle) => textOf(given(ask(bundle, PRESENTATION, "IdentityBundle")).bytes));
    expect(presented).toBe(alone);
    expect(signed).not.toBe(alone);
  });

  it("refuses a value that is not an object or cannot be hashed", () => {
    for (const value of ["[]", "5", "null", '"x"', '{"n":-0}']) {
      expect(ask(value, LISTING, "Listing"), value).toStrictEqual(refused("SIGNING-RECORD-INVALID"));
    }
    expect(ask("[]", PRESENTATION, "IdentityBundle")).toStrictEqual(refused("SIGNING-RECORD-INVALID"));
    const bundles = ['{"bundleVersion":"1","n":-0}', '{"bundleVersion":"1","n":0}'];
    const [negative, zero] = bundles.map((bundle) => textOf(given(ask(bundle, PRESENTATION, "IdentityBundle")).bytes));
    expect(negative).toBe(zero);
  });

  it("reads the value of a record once", () => {
    for (const [recordType, domain] of [["Listing", LISTING], ["IdentityBundle", PRESENTATION]] as const) {
      const first = take('{"a":1}');
      const answers = [first.value, take('{"a":2}').value];
      const changing = { get value() { return answers.shift(); } } as unknown as Captured;
      expect(signingBytes(changing, domain, recordType), recordType).toStrictEqual(signingBytes(first, domain, recordType));
      expect(answers, recordType).toHaveLength(1);
    }
  });

  it("a signature for one record type does not verify for another", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const listing = given(ask('{"a":1}', LISTING, "Listing")).bytes;
    const composite = given(ask('{"a":1}', COMPOSITE, "CompositeVerificationRecord")).bytes;
    const signature = ed25519Sign(listing, privateKey);
    expect(ed25519Verify(listing, signature, publicKey)).toBe(true);
    expect(ed25519Verify(composite, signature, publicKey)).toBe(false);
  });

  it("signatures on recorded Listings and identity bundles still verify", () => {
    let verified = 0;
    for (const name of ["live-directory-market-report", "live-directory-rfq"]) {
      const { listing, bundle } = recorded(name);
      const signature = listing.signature as { algorithm: string; signer: string; value: string };
      const listingBytes = given(ask(JSON.stringify(listing), LISTING, "Listing")).bytes;
      expect(verifies(listingBytes, signature.algorithm, signature.value, keyOf(signature.signer)), name).toBe(true);
      const presentedBy = bundle.presentedBy as string;
      const { signatures } = bundle.presentation as { signatures: { ref: string; signature: string }[] };
      const own = signatures.find((entry) => entry.ref === presentedBy)!;
      const bundleBytes = given(ask(JSON.stringify(bundle), PRESENTATION, "IdentityBundle")).bytes;
      expect(verifies(bundleBytes, "ed25519", own.signature, keyOf(presentedBy)), name).toBe(true);
      verified += 2;
    }
    expect(verified).toBe(4);
  });

  it("a refusal repeats no part of the request", () => {
    const marker = "f00dfeed".repeat(8);
    for (const result of [ask(`["${marker}"]`, LISTING, "Listing"), ask("{}", marker, marker)]) {
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("f00d");
    }
  });

  it("loads nothing from Node", () => {
    const outside: string[] = [];
    const visit = (url: URL, seen: Set<string>): Set<string> => {
      if (seen.has(url.href)) return seen;
      seen.add(url.href);
      const code = readFileSync(url, "utf8").replace(/\/\*[^]*?\*\/|(?<=^|\s)\/\/.*$/gm, "");
      expect(code, url.href).not.toMatch(/\bBuffer\b|\brequire\(|\bimport\(/);
      for (const [, typeOnly, names, spec] of code.matchAll(/^(?:import|export)\s+(type\s)?([^"';]*?from\s+)?["']([^"']+)["']/gm)) {
        // The compiler drops an import of types only, also when each name is marked on its own.
        const named = /\{([^}]*)\}/.exec(names ?? "")?.[1];
        if (typeOnly || named?.split(",").every((name) => /^\s*(?:type\s|$)/.test(name))) continue;
        if (spec!.startsWith(".")) visit(new URL(spec!.replace(/\.js$/, ".ts"), url), seen);
        else outside.push(`${url.href}: ${spec!}`);
      }
      return seen;
    };
    const source = (file: string) => new URL(`../../../src/ingress/v1/${file}`, import.meta.url);
    const signing = visit(source("signing/signing-bytes.ts"), new Set());
    const together = new Set<string>();
    for (const file of ["signing/signing-bytes.ts", "signing/record-signing-bytes.ts", "bytes/capture.ts", "bytes/values.ts"]) {
      visit(source(file), together);
    }
    for (const file of ["canonical/combining.ts", "canonical/combiningData.ts", "canonical/retainedNfc.ts", "wire/revision.ts"]) {
      const url = new URL("../../../src/" + file, import.meta.url).href;
      expect(signing.delete(url)).toBe(true);
      expect(together.delete(url)).toBe(true);
    }
    expect(signing.size).toBe(21);
    expect(together.size).toBe(25);
    expect(outside).toEqual([]);
  });
});

/** Accepted by the Standard and in the shared set; their pair is not in the table, so signingBytes refuses them. */
const OFF_IN_PHASE_1 = [
  "sign.hash-tag/signature-separator",
  "sign.pair/agreement",
  "sign.pair/amendment",
  "sign.pair/auto-accept-commitment",
  "sign.pair/bundle",
  "sign.pair/bundle-binding",
  "sign.pair/channelmsg",
  "sign.pair/commitment",
  "sign.pair/entitlement",
  "sign.pair/evidence-bound-fault-bundle",
  "sign.pair/evidence-bound-fault-bundle-pointer",
  "sign.pair/fault-bundle",
  "sign.pair/fault-bundle-pointer",
  "sign.pair/identity-bound-agreement",
  "sign.pair/identity-bound-payee-agreement",
  "sign.pair/payload-attestation",
  "sign.pair/prior-payment-disposition",
  "sign.pair/rating",
  "sign.pair/transcript",
  "sign.two-part/auto-accept-instance",
  "sign.two-part/session-binding",
];

describe("shared signing examples", () => {
  const PAIR_RULES = ["sign.cross-domain", "sign.hash-tag", "sign.pair", "sign.record-invalid", "sign.two-part", "sign.unknown-pair"];
  const rows = PAIR_RULES.flatMap((rule) => examples(rule));
  const accepted = rows.filter((row) => row.expected === "accepted");
  const sellerKey = publicKeyFromRaw(Buffer.from(actors()["actor-seller"]!.publicKeyHex, "hex"));
  const answer = ({ input }: Example): Result<SigningInput> => input.fixture === undefined
    ? ask(
      input.rawUtf8Text ?? JSON.stringify("record" in input ? input.record : "value" in input ? input.value : input),
      input.domain,
      input.recordType,
    )
    : ask(JSON.stringify(recorded(input.fixture).listing), LISTING, "Listing");

  it("the accepted examples whose pair is on give the recorded hash, bytes and signature", () => {
    const on = accepted.filter((row) => !OFF_IN_PHASE_1.includes(row.id));
    for (const row of on) {
      const { recordHash, bytes } = given(answer(row));
      expect(recordHash, row.id).toBe(row.want!.recordHash);
      expect(Buffer.from(bytes).toString("hex"), row.id).toBe(row.want!.signedBytesHex);
      if (row.input.fixture === undefined) {
        expect(verifies(bytes, "ed25519", row.want!.signature!, sellerKey), row.id).toBe(true);
      } else {
        const { signature } = recorded(row.input.fixture).listing as { signature: { algorithm: string; value: string } };
        expect(verifies(bytes, signature.algorithm, signature.value, keyOf(row.input.publicKeyHex!)), row.id).toBe(true);
      }
    }
    expect(on).toHaveLength(15);
  });

  it("the accepted examples that are refused for their pair are exactly the ones that are off in Phase 1", () => {
    const off = accepted.filter((row) => !answer(row).ok);
    expect(off.map((row) => row.id).sort()).toEqual(OFF_IN_PHASE_1);
    for (const row of off) expect(answer(row), row.id).toStrictEqual(NOT_LISTED);
    const onDomains = new Set(PAIRS.map(([, domain]) => domain));
    const offDomains = SIGNATURE_DOMAIN_SEPARATORS.filter((domain) => !onDomains.has(domain));
    expect(offDomains).toHaveLength(20);
    expect([...new Set(off.map((row) => row.input.domain))].sort()).toEqual([...offDomains].sort());
  });

  for (const name of OFF_IN_PHASE_1) it.skip(`${name}: off in Phase 1`, () => {});

  it("the refused examples are refused with the recorded word", () => {
    const wrong = rows.filter((row) => row.expected === "refused");
    for (const { id, word, cause, next, ...row } of wrong) {
      expect(answer({ id, word, ...row }), id).toStrictEqual({ ok: false, error: { code: word, cause, effect: "none", next } });
    }
    expect(wrong).toHaveLength(15);
  });

  it("the signature values of the examples have the recorded spelling and length", () => {
    const values = examples("sign.value");
    for (const { id, expected, input, want } of values) {
      const spelled = isComponentSignatureAlgorithm(input.algorithm!) && isCanonicalBase64Url(input.signature);
      const length = Buffer.from(input.signature!, "base64url").length;
      if (input.algorithm === "ed25519") {
        expect(spelled && length === 64, id).toBe(expected === "accepted");
      } else {
        // No function here limits the length of these algorithms; only the recorded measures are compared.
        expect(spelled, id).toBe(true);
      }
      if (want) expect({ byteLength: length, charLength: input.signature!.length }, id).toStrictEqual(want);
    }
    expect(values).toHaveLength(11);
  });

  it("the presentation examples verify or fail over the bytes of their bundle", () => {
    const notVerified = [
      "changed-after-signing", "hex-signature-no-0x", "hex-signature-with-0x", "off-curve-public-key",
      "presenter-listed-twice-signatures", "signed-by-another-key", "small-order-public-key", "wrong-separator",
    ].map((name) => `vet.presentation/${name}`);
    const unread: string[] = [];
    const noSignatures: string[] = [];
    const failed: string[] = [];
    const presentations = examples("vet.presentation");
    for (const { id, input, word, want } of presentations) {
      const captured = capture(new TextEncoder().encode(input.rawUtf8Text ?? JSON.stringify(input.bundle)));
      if (!captured.ok) {
        expect(captured.error.code, id).toBe(word);
        unread.push(id);
        continue;
      }
      const { recordHash, bytes } = given(signingBytes(captured.value, PRESENTATION, "IdentityBundle"));
      if (want?.bundleHash) expect(recordHash, id).toBe(want.bundleHash);
      const { presentation } = captured.value.value as {
        presentation: { kind: string; signatures?: { ref: string; signature: string }[]; aggregateSignature?: string };
      };
      if (!Array.isArray(presentation.signatures)) {
        expect(presentation.kind, id).toBe("sr1-root");
        expect(typeof presentation.aggregateSignature, id).toBe("string");
        noSignatures.push(id);
        continue;
      }
      const all = presentation.signatures.every(({ ref, signature }) => {
        try {
          return verifies(bytes, "ed25519", signature, keyOf(ref));
        } catch {
          return false;
        }
      });
      if (!all) failed.push(id);
    }
    expect(unread).toEqual(["magnitude", "surrogate"].map((end) => `vet.presentation/member-without-canonical-form-${end}`));
    expect(noSignatures).toEqual(["vet.presentation/unsupported-kind"]);
    expect(failed).toEqual(notVerified);
    // 23 earlier rows + vet.presentation/claim-unreadable
    expect(presentations).toHaveLength(24);
  });
});
