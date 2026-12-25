import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import type { IdentityBundle } from "../../src/artifacts/types.js";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import { rawPublicKey } from "../../src/crypto/ed25519Verify.js";
import * as claimReference from "../../src/identity/claimReference.js";
import {
  CHECK_OUTCOMES,
  CONTROL_PROVED,
  type Challenge,
} from "../../src/identity/presentationContract.js";
import {
  checkPresentation,
  presentationSignedBytes,
  type PresentationCheck,
} from "../../src/identity/presentationControl.js";

interface TestParty {
  readonly privateKey: KeyObject;
  readonly publicHex: string;
}

function makeParty(): TestParty {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey,
    publicHex: Buffer.from(rawPublicKey(pair.publicKey)).toString("hex"),
  };
}

const BUYER = makeParty();
const SELLER = makeParty();
const OTHER = makeParty();

const LEI = "lei:5493001KJTIIGC8Y1R12";
const WALLET = `cci-xm:evm:1:0x${"a1".repeat(20)}`;
const UNKNOWN = "x-example-id:7";
const NONCE = "c1".repeat(32);
const OTHER_NONCE = "c2".repeat(32);
const SEPARATOR = "dacs-bundle-presentation:v1:";
const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const PRESENTED_AT = 500_000;

function independentSignedBytes(
  unsigned: Record<string, unknown>,
  separator = SEPARATOR,
): Uint8Array {
  return Buffer.from(`${separator}${sha256Hex(canonicalize(unsigned))}`, "utf8");
}

function signBundle(
  unsigned: Record<string, unknown>,
  privateKey: KeyObject,
  separator = SEPARATOR,
): string {
  return sign(
    null,
    independentSignedBytes(unsigned, separator),
    privateKey,
  ).toString("base64url");
}

function unsignedBundle(options: {
  readonly presentedBy: string;
  readonly claims?: readonly string[];
  readonly sessionNonce?: string | undefined;
  readonly presentedAt?: number;
  readonly includeNonce?: boolean;
  readonly extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const claims = options.claims ?? [options.presentedBy];
  const base: Record<string, unknown> = {
    bundleVersion: "1",
    presentedBy: options.presentedBy,
    presentedAt: options.presentedAt ?? PRESENTED_AT,
    claims: claims.map((ref) => ({ ref })),
    ...(options.extra ?? {}),
  };
  if (options.includeNonce !== false) {
    base.sessionNonce = options.sessionNonce ?? NONCE;
  }
  return base;
}

function buildBundle(options: {
  readonly presentedBy: string;
  readonly claims?: readonly string[];
  readonly sessionNonce?: string | undefined;
  readonly presentedAt?: number;
  readonly includeNonce?: boolean;
  readonly extra?: Record<string, unknown>;
  readonly signatures: readonly { readonly ref: string; readonly signer: TestParty }[];
  readonly separator?: string;
}): Record<string, unknown> {
  const unsigned = unsignedBundle(options);
  return {
    ...unsigned,
    presentation: {
      kind: "per-claim",
      signatures: options.signatures.map((entry) => ({
        ref: entry.ref,
        signature: signBundle(unsigned, entry.signer.privateKey, options.separator),
      })),
    },
  };
}

function expectRefused(result: PresentationCheck, expected: string): void {
  expect(result).toEqual({ ok: false, refusal: expected });
}

function makeSpellingVariants(hex: string): readonly { readonly name: string; readonly value: string }[] {
  const firstLetterIndex = hex.search(/[a-f]/);
  const capitalized =
    hex.slice(0, firstLetterIndex) +
    hex[firstLetterIndex]!.toUpperCase() +
    hex.slice(firstLetterIndex + 1);
  return [
    { name: "63 characters", value: hex.slice(1) },
    { name: "66 characters", value: `${hex}00` },
    { name: "a capital letter", value: capitalized },
    { name: "a letter that is not hex", value: `g${hex.slice(1)}` },
    { name: "0x in front", value: `0x${hex}` },
  ];
}

const DIRECTIONS = [
  { label: "buyer about seller", subjectParty: SELLER, evaluatorParty: BUYER },
  { label: "seller about buyer", subjectParty: BUYER, evaluatorParty: SELLER },
] as const;

for (const direction of DIRECTIONS) {
  const { label, subjectParty, evaluatorParty } = direction;
  const mine = `did:demos:agent:${subjectParty.publicHex}`;
  const peer = `did:demos:agent:${evaluatorParty.publicHex}`;
  const myKey = `key:${subjectParty.publicHex}`;
  const otherKey = `key:${OTHER.publicHex}`;

  const challengeFor = (subject = mine, nonce = NONCE): Challenge => ({
    for: {
      session: {
        job: "job-example",
        parties: {
          buyer: `did:demos:agent:${BUYER.publicHex}`,
          seller: `did:demos:agent:${SELLER.publicHex}`,
        },
      },
      evaluator: peer,
      subject,
      requirement: sha256Hex("{}"),
    },
    nonce,
    until: 1,
  });

  const goodBundle = (extra?: Record<string, unknown>) =>
    buildBundle({
      presentedBy: mine,
      extra,
      signatures: [{ ref: mine, signer: subjectParty }],
    });

  describe(`who controls it (${label})`, () => {
    it(`the key written in an agent claim signs, and control is proved (${label})`, () => {
      expect(checkPresentation(goodBundle(), challengeFor())).toEqual({
        ok: true,
        claims: [{ ref: mine, standing: "control proved" }],
      });
    });

    it(`the key written in a key claim signs, and control is proved (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: myKey,
        signatures: [{ ref: myKey, signer: subjectParty }],
      });
      expect(checkPresentation(bundle, challengeFor(myKey))).toEqual({
        ok: true,
        claims: [{ ref: myKey, standing: "control proved" }],
      });
    });

    it(`a good signature by another listed key does not prove control (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, otherKey],
        signatures: [{ ref: otherKey, signer: OTHER }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "not-controlled");
    });

    it(`a presented key claim that did not sign is not controlled (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: myKey,
        claims: [myKey, otherKey],
        signatures: [{ ref: otherKey, signer: OTHER }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(myKey)), "not-controlled");
    });

    it(`another key's signature under the presenter's claim is wrong (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        signatures: [{ ref: mine, signer: OTHER }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-wrong");
    });

    it(`a presenter without a key is refused, whoever else signed (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: LEI,
        claims: [LEI, otherKey],
        signatures: [{ ref: otherKey, signer: OTHER }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(LEI)), "not-controlled");
    });

    it(`a presenter without a key is refused, also with a signature under its name (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: LEI,
        signatures: [{ ref: LEI, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(LEI)), "not-controlled");
    });

    it(`a presenter of an unknown kind is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: UNKNOWN,
        claims: [UNKNOWN, otherKey],
        signatures: [{ ref: otherKey, signer: OTHER }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(UNKNOWN)), "not-controlled");
    });

    it(`a presentation without a signature is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        signatures: [],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "malformed");
    });

    it(`the same key as a key claim does not lend control to the agent claim (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, myKey],
        signatures: [{ ref: myKey, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "not-controlled");
    });

    it(`the same key as an agent claim does not lend control to the key claim (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: myKey,
        claims: [myKey, mine],
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(myKey)), "not-controlled");
    });
  });

  describe(`malformed and useless keys (${label})`, () => {
    for (const variant of makeSpellingVariants(subjectParty.publicHex)) {
      const badRef = `did:demos:agent:${variant.value}`;

      it(`a presented key written with ${variant.name} is refused (${label})`, () => {
        const bundle = buildBundle({
          presentedBy: badRef,
          signatures: [{ ref: badRef, signer: subjectParty }],
        });
        expectRefused(checkPresentation(bundle, challengeFor(badRef)), "malformed");
      });

      it(`a key written with ${variant.name} is refused beside a good presenter (${label})`, () => {
        const bundle = buildBundle({
          presentedBy: mine,
          claims: [mine, badRef],
          signatures: [{ ref: mine, signer: subjectParty }],
        });
        expectRefused(checkPresentation(bundle, challengeFor()), "claim-unreadable");
      });
    }

    it(`a presented key that is no point on the curve is refused, not thrown (${label})`, () => {
      const nonCurveRef = `did:demos:agent:02${"00".repeat(31)}`;
      const bundle = buildBundle({
        presentedBy: nonCurveRef,
        signatures: [{ ref: nonCurveRef, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(nonCurveRef)), "signature-wrong");
    });

    it(`a presented key that accepts forged signatures is refused (${label})`, () => {
      const weakHex = `01${"00".repeat(31)}`;
      const weakRef = `did:demos:agent:${weakHex}`;
      const forgedSignature = Buffer.concat([
        Buffer.from(weakHex, "hex"),
        Buffer.alloc(32, 0),
      ]).toString("base64url");
      const unsigned = unsignedBundle({ presentedBy: weakRef });
      const bundle = {
        ...unsigned,
        presentation: {
          kind: "per-claim",
          signatures: [{ ref: weakRef, signature: forgedSignature }],
        },
      };
      expectRefused(checkPresentation(bundle, challengeFor(weakRef)), "signature-wrong");
    });
  });

  describe(`the challenge it answers (${label})`, () => {
    it(`an answer to another nonce is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        sessionNonce: OTHER_NONCE,
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "other-nonce");
    });

    it(`an answer without a nonce is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        includeNonce: false,
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "other-nonce");
    });

    it(`an answer and a challenge both missing a nonce are refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        includeNonce: false,
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(
        checkPresentation(bundle, {
          nonce: undefined as unknown as string,
          for: { subject: mine },
        }),
        "other-nonce",
      );
    });

    it(`an answer and a challenge both with an empty nonce are refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        sessionNonce: "",
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(mine, "")), "other-nonce");
    });

    it(`an answer with a nonce when the challenge has none is refused (${label})`, () => {
      expectRefused(
        checkPresentation(goodBundle(), {
          nonce: undefined as unknown as string,
          for: { subject: mine },
        }),
        "other-nonce",
      );
    });

    it(`an answer with a nonce in capitals against small letters is refused (${label})`, () => {
      const upper = NONCE.toUpperCase();
      expect(upper).not.toBe(NONCE);
      const bundle = buildBundle({
        presentedBy: mine,
        sessionNonce: upper,
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(mine, NONCE)), "other-nonce");
      expectRefused(checkPresentation(goodBundle(), challengeFor(mine, upper)), "other-nonce");
    });

    it(`a good bundle of the evaluator itself is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: peer,
        signatures: [{ ref: peer, signer: evaluatorParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "wrong-presenter");
    });

    it(`the same key presented as another kind of claim is another presenter (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: myKey,
        signatures: [{ ref: myKey, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(mine)), "wrong-presenter");
    });

    it(`a presenter written with an extra parameter is the same presenter (${label})`, () => {
      const withParameter = `${mine}?jurisdiction=GB`;
      const bundle = buildBundle({
        presentedBy: withParameter,
        claims: [withParameter],
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expect(checkPresentation(bundle, challengeFor(mine))).toEqual({
        ok: true,
        claims: [{ ref: withParameter, standing: CONTROL_PROVED }],
      });
    });

    it(`only the nonce and subject of the challenge are needed (${label})`, () => {
      const narrowedChallenge = { nonce: NONCE, for: { subject: mine } };
      expect(checkPresentation(goodBundle(), narrowedChallenge)).toEqual({
        ok: true,
        claims: [{ ref: mine, standing: CONTROL_PROVED }],
      });
    });
  });

  describe(`kinds of presentation (${label})`, () => {
    it(`a presentation of kind siwd is refused as not read (${label})`, () => {
      const bundle = {
        ...unsignedBundle({ presentedBy: mine }),
        presentation: { kind: "siwd", message: "m", signature: "s", address: "a" },
      };
      expectRefused(
        checkPresentation(bundle, challengeFor()),
        CHECK_OUTCOMES.unsupported.refusal!,
      );
      expectRefused(checkPresentation(bundle, challengeFor()), "unsupported-kind");
    });

    it(`a presentation of kind session-key is refused as not read (${label})`, () => {
      const bundle = {
        ...unsignedBundle({ presentedBy: mine }),
        presentation: { kind: "session-key", key: "k", signature: "s" },
      };
      expectRefused(
        checkPresentation(bundle, challengeFor()),
        CHECK_OUTCOMES.unsupported.refusal!,
      );
      expectRefused(checkPresentation(bundle, challengeFor()), "unsupported-kind");
    });

    it(`a presentation of kind sr1-root is refused as not read (${label})`, () => {
      const bundle = {
        ...unsignedBundle({ presentedBy: mine }),
        presentation: { kind: "sr1-root", rootClaim: mine, aggregateSignature: "s" },
      };
      expectRefused(
        checkPresentation(bundle, challengeFor()),
        CHECK_OUTCOMES.unsupported.refusal!,
      );
      expectRefused(checkPresentation(bundle, challengeFor()), "unsupported-kind");
    });

    it(`a kind of presentation nobody knows is refused (${label})`, () => {
      const bundle = {
        ...unsignedBundle({ presentedBy: mine }),
        presentation: { kind: "x-new" },
      };
      expectRefused(checkPresentation(bundle, challengeFor()), "malformed");
    });
  });

  describe(`an answer for each claim (${label})`, () => {
    it(`each claim gets its own answer, in the bundle's order (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [LEI, mine, UNKNOWN, otherKey, WALLET],
        signatures: [
          { ref: mine, signer: subjectParty },
          { ref: otherKey, signer: OTHER },
        ],
      });
      expect(checkPresentation(bundle, challengeFor())).toEqual({
        ok: true,
        claims: [
          { ref: LEI, standing: "present" },
          { ref: mine, standing: CONTROL_PROVED },
          { ref: UNKNOWN, standing: "unverified" },
          { ref: otherKey, standing: CONTROL_PROVED },
          { ref: WALLET, standing: "present" },
        ],
      });
    });

    it(`a claim of an unknown kind is kept as unverified (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, UNKNOWN],
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expect(checkPresentation(bundle, challengeFor())).toEqual({
        ok: true,
        claims: [
          { ref: mine, standing: CONTROL_PROVED },
          { ref: UNKNOWN, standing: "unverified" },
        ],
      });
    });

    it(`a claim of an unknown kind does not spoil a good presentation (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, UNKNOWN],
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expect(checkPresentation(bundle, challengeFor()).ok).toBe(true);
    });

    it(`another key that did not sign is only present (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, otherKey],
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expect(checkPresentation(bundle, challengeFor())).toEqual({
        ok: true,
        claims: [
          { ref: mine, standing: CONTROL_PROVED },
          { ref: otherKey, standing: "present" },
        ],
      });
    });

    it(`a signature under a claim without a key counts for nothing (${label})`, () => {
      const unsigned = unsignedBundle({ presentedBy: mine, claims: [mine, WALLET] });
      const bundle = {
        ...unsigned,
        presentation: {
          kind: "per-claim",
          signatures: [
            { ref: mine, signature: signBundle(unsigned, subjectParty.privateKey) },
            { ref: WALLET, signature: Buffer.alloc(65, 0xab).toString("base64url") },
          ],
        },
      };
      expect(checkPresentation(bundle, challengeFor())).toEqual({
        ok: true,
        claims: [
          { ref: mine, standing: CONTROL_PROVED },
          { ref: WALLET, standing: "present" },
        ],
      });
    });

    it(`a hex signature with 0x under a claim without a key is refused (${label})`, () => {
      const unsigned = unsignedBundle({ presentedBy: mine, claims: [mine, WALLET] });
      const bundle = {
        ...unsigned,
        presentation: {
          kind: "per-claim",
          signatures: [
            { ref: mine, signature: signBundle(unsigned, subjectParty.privateKey) },
            { ref: WALLET, signature: `0x${"ab".repeat(65)}` },
          ],
        },
      };
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-malformed");
    });

    it(`a hex signature without 0x under a claim without a key is refused (${label})`, () => {
      const unsigned = unsignedBundle({ presentedBy: mine, claims: [mine, WALLET] });
      const bundle = {
        ...unsigned,
        presentation: {
          kind: "per-claim",
          signatures: [
            { ref: mine, signature: signBundle(unsigned, subjectParty.privateKey) },
            { ref: WALLET, signature: "ab".repeat(64) },
          ],
        },
      };
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-malformed");
    });

    it(`one good and one bad signature is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, otherKey],
        signatures: [
          { ref: mine, signer: subjectParty },
          { ref: otherKey, signer: subjectParty },
        ],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-wrong");
    });

    it(`a signature under a name that is not listed is refused (${label})`, () => {
      const signedByOther = buildBundle({
        presentedBy: mine,
        claims: [mine],
        signatures: [
          { ref: mine, signer: subjectParty },
          { ref: otherKey, signer: OTHER },
        ],
      });
      expectRefused(checkPresentation(signedByOther, challengeFor()), "signature-not-listed");

      const signedBySubject = buildBundle({
        presentedBy: mine,
        claims: [mine],
        signatures: [
          { ref: mine, signer: subjectParty },
          { ref: otherKey, signer: subjectParty },
        ],
      });
      expectRefused(checkPresentation(signedBySubject, challengeFor()), "signature-not-listed");
    });

    it(`an outsider with a good signature beside the presenter's good one is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine],
        signatures: [
          { ref: otherKey, signer: OTHER },
          { ref: mine, signer: subjectParty },
        ],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-not-listed");
    });

    it(`an outsider with a malformed signature is refused (${label})`, () => {
      const unsigned = unsignedBundle({ presentedBy: mine, claims: [mine] });
      const bundle = {
        ...unsigned,
        presentation: {
          kind: "per-claim",
          signatures: [
            { ref: mine, signature: signBundle(unsigned, subjectParty.privateKey) },
            { ref: otherKey, signature: `${signBundle(unsigned, OTHER.privateKey)}==` },
          ],
        },
      };
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-not-listed");
    });

    it(`an outsider of a kind without a key is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine],
        signatures: [
          { ref: mine, signer: subjectParty },
          { ref: WALLET, signer: OTHER },
        ],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-not-listed");
    });

    it(`a signature naming a listed claim with other parameters is accepted (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine],
        signatures: [{ ref: `${mine}?jurisdiction=GB`, signer: subjectParty }],
      });
      expect(checkPresentation(bundle, challengeFor())).toEqual({
        ok: true,
        claims: [{ ref: mine, standing: CONTROL_PROVED }],
      });
    });
  });

  describe(`how a signature is written (${label})`, () => {
    const withSignature = (signature: string, presentedAt = PRESENTED_AT) => ({
      ...unsignedBundle({ presentedBy: mine, presentedAt }),
      presentation: {
        kind: "per-claim",
        signatures: [{ ref: mine, signature }],
      },
    });

    function goodSignatureWithUrlChars(): {
      readonly presentedAt: number;
      readonly signature: string;
    } {
      for (let offset = 0; offset < 200; offset += 1) {
        const presentedAt = PRESENTED_AT + offset;
        const unsigned = unsignedBundle({ presentedBy: mine, presentedAt });
        const signature = signBundle(unsigned, subjectParty.privateKey);
        if (signature.includes("-") || signature.includes("_")) {
          expect(checkPresentation(withSignature(signature, presentedAt), challengeFor()).ok).toBe(true);
          return { presentedAt, signature };
        }
      }
      throw new Error("could not find a base64url signature containing - or _");
    }

    const baseSignature = () =>
      signBundle(unsignedBundle({ presentedBy: mine }), subjectParty.privateKey);

    it(`a signature with padding is refused (${label})`, () => {
      expectRefused(
        checkPresentation(withSignature(`${baseSignature()}==`), challengeFor()),
        "signature-malformed",
      );
    });

    it(`a signature with a space in it is refused (${label})`, () => {
      const signature = baseSignature();
      const spaced = `${signature.slice(0, 10)} ${signature.slice(10)}`;
      expectRefused(
        checkPresentation(withSignature(spaced), challengeFor()),
        "signature-malformed",
      );
    });

    it(`a signature in the other base64 alphabet is refused (${label})`, () => {
      const { presentedAt, signature } = goodSignatureWithUrlChars();
      const standard = signature.replaceAll("-", "+").replaceAll("_", "/");
      expect(standard).not.toBe(signature);
      expectRefused(
        checkPresentation(withSignature(standard, presentedAt), challengeFor()),
        "signature-malformed",
      );
    });

    it(`a signature with a changed unused bit is refused (${label})`, () => {
      const signature = baseSignature();
      const lastIndex = BASE64URL_ALPHABET.indexOf(signature.at(-1)!);
      expect(lastIndex).toBeGreaterThanOrEqual(0);
      expect(lastIndex).toBeLessThan(BASE64URL_ALPHABET.length - 1);
      const changed = `${signature.slice(0, -1)}${BASE64URL_ALPHABET[lastIndex + 1]!}`;
      expectRefused(
        checkPresentation(withSignature(changed), challengeFor()),
        "signature-malformed",
      );
    });

    it(`a signature in hex with 0x in front is refused (${label})`, () => {
      expectRefused(
        checkPresentation(withSignature(`0x${"ab".repeat(64)}`), challengeFor()),
        "signature-malformed",
      );
      expectRefused(
        checkPresentation(withSignature(`0x${"ab".repeat(64)}00`), challengeFor()),
        "signature-malformed",
      );
    });

    it(`an empty signature is refused (${label})`, () => {
      expectRefused(
        checkPresentation(withSignature(""), challengeFor()),
        "signature-malformed",
      );
    });

    it(`a signature in hex is refused (${label})`, () => {
      expectRefused(
        checkPresentation(withSignature("ab".repeat(64)), challengeFor()),
        "signature-malformed",
      );
    });

    it(`a signature one byte short is refused (${label})`, () => {
      const shortSignature = Buffer.from(baseSignature(), "base64url")
        .subarray(0, 63)
        .toString("base64url");
      expectRefused(
        checkPresentation(withSignature(shortSignature), challengeFor()),
        "signature-wrong",
      );
    });
  });

  describe(`what the signature covers, and readable bundles (${label})`, () => {
    it(`a bundle changed after signing is refused (${label})`, () => {
      const bundle = goodBundle();
      expectRefused(
        checkPresentation({ ...bundle, presentedAt: PRESENTED_AT + 1 }, challengeFor()),
        "signature-wrong",
      );
    });

    it(`a bundle signed for another purpose is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        separator: "dacs-listing:v1:",
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-wrong");
    });

    it(`an unknown member is covered by the signature (${label})`, () => {
      const bundle = goodBundle({ note: "kept" });
      expect(checkPresentation(bundle, challengeFor())).toEqual({
        ok: true,
        claims: [{ ref: mine, standing: CONTROL_PROVED }],
      });
    });

    it(`an unknown member with no canonical form is refused, not thrown (${label})`, () => {
      const bundle = { ...goodBundle(), note: "\ud800" };
      expectRefused(checkPresentation(bundle, challengeFor()), "malformed");
    });

    it(`a claim that cannot be read is refused beside a good presenter (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, "lei:short"],
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "claim-unreadable");
    });

    it(`a signature under a name that cannot be read is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        signatures: [
          { ref: mine, signer: subjectParty },
          { ref: "lei:short", signer: subjectParty },
        ],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "claim-unreadable");
    });

    it(`a presenter that is listed twice is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, `${mine}?jurisdiction=GB`],
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "presenter-listed-twice");
    });

    it(`a presenter that is not listed is refused (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [LEI],
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "malformed");
    });

    it(`text instead of a bundle is refused (${label})`, () => {
      expectRefused(checkPresentation("text", challengeFor()), "malformed");
    });
  });

  describe(`two faults at once (${label})`, () => {
    it(`with no claims and a kind that is not read, the first is named (${label})`, () => {
      const bundle = {
        ...unsignedBundle({ presentedBy: mine, claims: [] }),
        presentation: { kind: "siwd", message: "m", signature: "s", address: "a" },
      };
      expectRefused(checkPresentation(bundle, challengeFor()), "malformed");
    });

    it(`with a kind that is not read and another nonce, the first is named (${label})`, () => {
      const bundle = {
        ...unsignedBundle({ presentedBy: mine, sessionNonce: OTHER_NONCE }),
        presentation: { kind: "siwd", message: "m", signature: "s", address: "a" },
      };
      expectRefused(checkPresentation(bundle, challengeFor()), "unsupported-kind");
    });

    it(`with another nonce and another presenter, the first is named (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: peer,
        sessionNonce: OTHER_NONCE,
        signatures: [{ ref: peer, signer: evaluatorParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(mine)), "other-nonce");
    });

    it(`with another presenter and an unreadable claim, the first is named (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: peer,
        claims: [peer, "lei:short"],
        signatures: [{ ref: peer, signer: evaluatorParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(mine)), "wrong-presenter");
    });

    it(`with an unreadable claim and a presenter listed twice, the first is named (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, `${mine}?jurisdiction=GB`, "lei:short"],
        signatures: [{ ref: mine, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "claim-unreadable");
    });

    it(`with an unreadable signature name and an unlisted signature name, the first is named (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine],
        signatures: [
          { ref: mine, signer: subjectParty },
          { ref: otherKey, signer: OTHER },
          { ref: "lei:short", signer: subjectParty },
        ],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "claim-unreadable");
    });

    it(`with an unlisted signature name and a presenter listed twice, the first is named (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: mine,
        claims: [mine, `${mine}?jurisdiction=GB`],
        signatures: [
          { ref: mine, signer: subjectParty },
          { ref: otherKey, signer: OTHER },
        ],
      });
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-not-listed");
    });

    it(`with a presenter listed twice and a padded signature, the first is named (${label})`, () => {
      const unsigned = unsignedBundle({
        presentedBy: mine,
        claims: [mine, `${mine}?jurisdiction=GB`],
      });
      const bundle = {
        ...unsigned,
        presentation: {
          kind: "per-claim",
          signatures: [
            { ref: mine, signature: `${signBundle(unsigned, subjectParty.privateKey)}==` },
          ],
        },
      };
      expectRefused(checkPresentation(bundle, challengeFor()), "presenter-listed-twice");
    });

    it(`with a padded signature and a wrong one, the first is named (${label})`, () => {
      const unsigned = unsignedBundle({ presentedBy: mine, claims: [mine, otherKey] });
      const bundle = {
        ...unsigned,
        presentation: {
          kind: "per-claim",
          signatures: [
            { ref: mine, signature: signBundle(unsigned, OTHER.privateKey) },
            { ref: otherKey, signature: `${signBundle(unsigned, OTHER.privateKey)}==` },
          ],
        },
      };
      expectRefused(checkPresentation(bundle, challengeFor()), "signature-malformed");
    });

    it(`with a wrong signature and a presenter without control, the first is named (${label})`, () => {
      const bundle = buildBundle({
        presentedBy: LEI,
        claims: [LEI, otherKey],
        signatures: [{ ref: otherKey, signer: subjectParty }],
      });
      expectRefused(checkPresentation(bundle, challengeFor(LEI)), "signature-wrong");
    });
  });
}

describe("known values", () => {
  const KNOWN_NONCE = "9a1656beaffae15a5a4e72e4d01d045f";
  const AGENT_BUNDLE: IdentityBundle = {
    bundleVersion: "1",
    presentedBy:
      "did:demos:agent:560f21e07e08771480ba7ad1d193b0080a35e6a171cb4589e462c238bc10c1c2",
    presentedAt: 1893456000000,
    sessionNonce: KNOWN_NONCE,
    claims: [
      {
        ref: "did:demos:agent:560f21e07e08771480ba7ad1d193b0080a35e6a171cb4589e462c238bc10c1c2",
      },
    ],
    presentation: {
      kind: "per-claim",
      signatures: [
        {
          ref: "did:demos:agent:560f21e07e08771480ba7ad1d193b0080a35e6a171cb4589e462c238bc10c1c2",
          signature:
            "xyipB-5qu-B44r0Gumf9rLlIgKwUStNnEdJKbc6HA0JuPxAQJ8WZtqZutu05Wwrmf4wTDzUhEOEUp8owbxk5DQ",
        },
      ],
    },
  };
  const OTHER_KEY_BUNDLE: IdentityBundle = {
    bundleVersion: "1",
    presentedBy:
      "key:005c8afa6d879094d03bd1277567936aa58778cd78d9d81d28a2eaa2457a1f18",
    presentedAt: 1893456000000,
    sessionNonce: KNOWN_NONCE,
    claims: [
      {
        ref: "key:005c8afa6d879094d03bd1277567936aa58778cd78d9d81d28a2eaa2457a1f18",
      },
      {
        ref: "key:560f21e07e08771480ba7ad1d193b0080a35e6a171cb4589e462c238bc10c1c2",
      },
    ],
    presentation: {
      kind: "per-claim",
      signatures: [
        {
          ref: "key:560f21e07e08771480ba7ad1d193b0080a35e6a171cb4589e462c238bc10c1c2",
          signature:
            "o3g8hig_r5CnPiehbW0uousy07HgdQNv4VAAAx5Z4BDl5h-d6zqDAb6mKwF7ibQ91cWUlo-178xxbIBtbMOMAA",
        },
      ],
    },
  };
  const LEI_BUNDLE: IdentityBundle = {
    bundleVersion: "1",
    presentedBy: "lei:5493001KJTIIGC8Y1R12",
    presentedAt: 1893456000000,
    sessionNonce: KNOWN_NONCE,
    claims: [
      { ref: "lei:5493001KJTIIGC8Y1R12" },
      {
        ref: "key:560f21e07e08771480ba7ad1d193b0080a35e6a171cb4589e462c238bc10c1c2",
      },
    ],
    presentation: {
      kind: "per-claim",
      signatures: [
        {
          ref: "key:560f21e07e08771480ba7ad1d193b0080a35e6a171cb4589e462c238bc10c1c2",
          signature:
            "jmmlTJr9p9Tkc-q6sdGzILt0BPt_xxCvZL7FMMJ51S5Lx8t3S4XC0IcuMAsh0fHb0BdaX04ttBHe3IuFenLTDg",
        },
      ],
    },
  };

  it("a known bundle signed by its agent claim still proves control", () => {
    expect(
      checkPresentation(AGENT_BUNDLE, {
        nonce: KNOWN_NONCE,
        for: { subject: AGENT_BUNDLE.presentedBy },
      }),
    ).toEqual({
      ok: true,
      claims: [{ ref: AGENT_BUNDLE.presentedBy, standing: CONTROL_PROVED }],
    });
  });

  it("a known bundle presented under somebody else's key is refused", () => {
    expectRefused(
      checkPresentation(OTHER_KEY_BUNDLE, {
        nonce: KNOWN_NONCE,
        for: { subject: OTHER_KEY_BUNDLE.presentedBy },
      }),
      "not-controlled",
    );
  });

  it("a known bundle presented under a company number is refused", () => {
    expectRefused(
      checkPresentation(LEI_BUNDLE, {
        nonce: KNOWN_NONCE,
        for: { subject: LEI_BUNDLE.presentedBy },
      }),
      "not-controlled",
    );
  });

  const AGENT_UNSIGNED: Omit<IdentityBundle, "presentation"> = {
    bundleVersion: AGENT_BUNDLE.bundleVersion,
    presentedBy: AGENT_BUNDLE.presentedBy,
    presentedAt: AGENT_BUNDLE.presentedAt,
    sessionNonce: AGENT_BUNDLE.sessionNonce,
    claims: AGENT_BUNDLE.claims,
  };

  it("the bytes to sign are known", () => {
    expect(Buffer.from(presentationSignedBytes(AGENT_UNSIGNED)).toString("utf8")).toBe(
      "dacs-bundle-presentation:v1:aa73b1d3bb032cc3820476549705a4bd75ba1df734b1851beb1134ed9635684e",
    );
  });

  it("the bytes to sign stay the same once the signature is added", () => {
    expect(Buffer.from(presentationSignedBytes(AGENT_BUNDLE))).toEqual(
      Buffer.from(presentationSignedBytes(AGENT_UNSIGNED)),
    );
  });
});

describe("claim parse count", () => {
  it("parses each claim and each signature at most once for a bundle around 256 KB", () => {
    const claimCount = 5_120;
    const signatureCount = 5_120;
    const claims = Array.from({ length: claimCount }, (_, i) => `x:c${i}`);
    const lastClaim = claims[claims.length - 1]!;
    const bundle = {
      ...unsignedBundle({ presentedBy: claims[0]!, claims }),
      presentation: {
        kind: "per-claim",
        signatures: Array.from({ length: signatureCount }, () => ({
          ref: lastClaim,
          signature: "A",
        })),
      },
    };
    const byteLength = Buffer.byteLength(JSON.stringify(bundle), "utf8");
    expect(byteLength).toBeGreaterThanOrEqual(240_000);
    expect(byteLength).toBeLessThanOrEqual(280_000);

    const spy = vi.spyOn(claimReference, "parseCanonicalClaimReference");
    try {
      const result = checkPresentation(bundle, {
        nonce: NONCE,
        for: { subject: claims[0]! },
      });
      expectRefused(result, "signature-malformed");
      expect(spy.mock.calls.length).toBeLessThanOrEqual(claimCount + signatureCount);
      const counts = new Map<unknown, number>();
      for (const [arg] of spy.mock.calls) {
        counts.set(arg, (counts.get(arg) ?? 0) + 1);
      }
      for (const count of counts.values()) {
        expect(count).toBe(1);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("parses each claim and each signature at most once when verifying signed claims", () => {
    const mine = `did:demos:agent:${SELLER.publicHex}`;
    const otherKey = `key:${OTHER.publicHex}`;
    const bundle = buildBundle({
      presentedBy: mine,
      claims: [mine, otherKey, LEI, UNKNOWN],
      signatures: [
        { ref: mine, signer: SELLER },
        { ref: otherKey, signer: OTHER },
      ],
    });
    const spy = vi.spyOn(claimReference, "parseCanonicalClaimReference");
    try {
      expect(
        checkPresentation(bundle, { nonce: NONCE, for: { subject: mine } }).ok,
      ).toBe(true);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(4 + 2);
      const counts = new Map<unknown, number>();
      for (const [arg] of spy.mock.calls) {
        counts.set(arg, (counts.get(arg) ?? 0) + 1);
      }
      for (const count of counts.values()) {
        expect(count).toBe(1);
      }
    } finally {
      spy.mockRestore();
    }
  });
});
