import { afterEach, expect, it, vi } from "vitest";
import { canonicalize } from "../../src/canonical/jcs.js";
import { assertCombiningMarkLimit, assertNewText, isNfc, normalizeNfc, tryNormalizeNfc } from "../../src/canonical/combining.js";
import { listingAddress } from "../../src/canonical/addressing.js";
import { contentHash, sha256Hex } from "../../src/canonical/hash.js";
import { ranges } from "../../src/canonical/combiningData.js";

// The build switch: off is an ordinary build, on is a two-sided one.
const build = vi.hoisted(() => ({ twoSided: false }));
vi.mock("../../src/wire/revision.js", () => ({ get phaseOneWire() { return build.twoSided; } }));
afterEach(() => { build.twoSided = false; });

const marks = (count: number) => "\u0300".repeat(count);

it("limits the marks of an identifier only in a two-sided build", () => {
  const name = "x" + marks(31);
  expect([normalizeNfc(name), tryNormalizeNfc(name), isNfc(name)]).toEqual([name, name, true]);
  expect(isNfc("e\u0301")).toBe(false);
  build.twoSided = true;
  expect(() => normalizeNfc(name)).toThrow(expect.objectContaining({ code: "canonical.combining_mark_limit" }));
  expect([tryNormalizeNfc(name), isNfc(name), isNfc("x" + marks(30))]).toEqual([null, false, true]);
});

const cases: [string, string, string][] = [
  ["simple", marks(30), marks(31)],
  ["mixed classes", "\u0315\u0300".repeat(15), "\u0315\u0300".repeat(15) + "\u0323"],
  ["double", "\u0344".repeat(15), "\u0344".repeat(16)],
  ...["\u0f73", "\u0f75", "\u0f81"].map((ch): [string, string, string] => [
    "Tibetan " + ch.codePointAt(0)!.toString(16), marks(14) + ch + marks(14), marks(14) + ch + marks(15),
  ]),
  ["precomposed", marks(30) + "é" + marks(29), marks(30) + "é" + marks(30)],
  ["supplementary", "\u{1d165}".repeat(30), "\u{1d165}".repeat(31)],
];

it.each(cases)("counts a run after decomposition for %s", (_, allowed, refused) => {
  assertCombiningMarkLimit(allowed);
  const text = "!" + refused;
  const spy = vi.spyOn(String.prototype, "normalize");
  try {
    expect(() => assertCombiningMarkLimit(text)).toThrow(expect.objectContaining({
      code: "canonical.combining_mark_limit",
      message: expect.stringMatching(/^more than 30 combining marks in a row at offset \d+$/),
    }));
    expect(spy.mock.instances).not.toContain(text);
  } finally {
    spy.mockRestore();
  }
});

it.each([
  ["newer", "1f600", 31],
  ["older", "378", 1],
] as const)("counts a character unknown on one side as one mark on a %s runtime", async (_, hex, count) => {
  const ch = String.fromCodePoint(parseInt(hex, 16));
  vi.resetModules();
  vi.doMock("../../src/canonical/combiningData.js", () => ({ ranges: [...ranges, [count, hex]] }));
  try {
    const { assertCombiningMarkLimit } = await import("../../src/canonical/combining.js");
    for (const prefix of ["", marks(29)]) {
      assertCombiningMarkLimit(prefix + ch.repeat(30 - prefix.length));
      expect(() => assertCombiningMarkLimit(prefix + ch.repeat(31 - prefix.length)))
        .toThrow(expect.objectContaining({ code: "canonical.combining_mark_limit", message: expect.stringContaining("more than 30") }));
    }
    assertCombiningMarkLimit(ch);
  } finally {
    vi.doUnmock("../../src/canonical/combiningData.js");
    vi.resetModules();
  }
});

it("keeps member names verbatim and reports lone surrogates first", () => {
  const name = marks(31);
  expect(canonicalize({ [name]: true })).toBe(JSON.stringify({ [name]: true }));
  expect(() => canonicalize(name + "\ud800")).toThrow(/lone high surrogate/);
});

it("reads retained content hashes and address segments verbatim", () => {
  const name = marks(31);
  const bytes = JSON.stringify({ [name]: name });
  expect(canonicalize({ [name]: name })).toBe(bytes);
  expect(contentHash({ [name]: name })).toBe(sha256Hex(bytes));
  expect(listingAddress("seller", name, 1)).toBe(`dacs1:seller:${name}:v1`);
});

it("checks bounded runs in keys and values without normalization", () => {
  const text = marks(131072);
  const spy = vi.spyOn(String.prototype, "normalize");
  try {
    assertNewText({ [marks(30)]: [marks(30)] });
    for (const value of [{ [text]: 0 }, { nested: [text] }]) {
      expect(() => assertNewText(value)).toThrow(/at offset 30$/);
    }
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it("checks only primitive strings when the host cannot identify proxies", () => {
  const trap = vi.fn();
  const proxy = new Proxy({}, { get: trap, ownKeys: trap });
  vi.stubGlobal("process", undefined);
  try {
    assertNewText(marks(30));
    expect(() => assertNewText(marks(31))).toThrow(/at offset 30$/);
    for (const value of [proxy, { nested: proxy }, new Proxy(() => {}, {})]) {
      expect(() => assertNewText(value)).toThrow(TypeError);
    }
    expect(() => assertCombiningMarkLimit(proxy as string)).toThrow(TypeError);
    expect(trap).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("matches the runtime's NFD for every code point", () => {
  const counts = new Int8Array(0x110000);
  for (const [count, group] of ranges) {
    for (const item of group.split(" ")) {
      const [a, b = a] = item.split("-").map((hex) => Number.parseInt(hex, 16));
      counts.fill(count, a!, b! + 1);
    }
  }
  for (let cp = 0; cp < counts.length; cp++) {
    const ch = String.fromCodePoint(cp);
    let trailing = 0;
    let starter = false;
    for (const part of ch.normalize("NFD")) {
      const high = "\u0345" + part;
      const low = part + "\u0334";
      if (high.normalize("NFD") !== high || low.normalize("NFD") !== low) trailing++;
      else { starter = true; trailing = 0; }
    }
    const expected = starter ? trailing : -trailing;
    if (counts[cp] !== 31 && !/\p{Cn}/u.test(ch) && counts[cp] !== expected) throw new Error("NFD mismatch at U+" + cp.toString(16));
  }
});

it("allows publishListingCore to finish a draft with more than thirty marks while Agent.publishListing refuses before normalization", async () => {
  const { publishListingCore } = await import("../../src/agent/publishListingCore.js");
  const { listingDraftClaimReferencesArePublishable } = await import("../../src/agent/listingClaimReferences.js");
  const { ed25519Sign, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey } = await import("../../src/crypto/index.js");
  const seed = Uint8Array.from(Buffer.alloc(32, 9));
  const priv = privateKeyFromSeed(seed);
  const owner = Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString("hex");
  const seller = `did:demos:agent:${owner}`;
  const sign = (bytes: Uint8Array) => ed25519Sign(bytes, priv);
  const overTitle = marks(31);
  const draft = {
    dacsVersion: "1" as const,
    listingVersion: 1,
    listingId: "item",
    seller: {
      identity: {
        bundleVersion: "1" as const,
        presentedBy: seller,
        presentedAt: 1_780_000_000_000,
        claims: [{ ref: seller }],
        presentation: {
          kind: "per-claim" as const,
          signatures: [{ ref: seller, signature: "identity-presentation" }],
        },
      },
      displayName: "Seller",
      publicEndpoint: "https://seller.example/dacs",
    },
    offering: {
      title: overTitle,
      description: "Desc",
      category: "data.finance",
      tags: ["item"],
      deliverable: { kind: "storage-program" as const },
    },
    buyerRequirement: { requirementVersion: "1" as const, required: [] },
    pipeline: [
      { kind: "negotiate-fixed-price" as const },
      { kind: "commit-agreement" as const },
      { kind: "pay-x402" as const, parameters: { rail: "x402:default" } },
      { kind: "deliver-storage-program" as const },
    ],
    pricing: { kind: "fixed" as const, price: { amount: "1", currency: "USDC" } },
    acceptedRails: [{ railId: "x402:default" }],
    terms: { deadlineSecAfterCommit: 3_600 },
    validity: { notBefore: 1_780_000_000_000 },
  };
  expect(() => listingDraftClaimReferencesArePublishable(draft)).not.toThrow();
  const baseDeps = {
    sign,
    loadRailResolution: (input: typeof draft) => ({
      trustPhase: "PA-1",
      trustPolicyAcceptsPA1: true,
      payPhases: input.pipeline
        .filter((phase) => phase.kind.startsWith("pay-"))
        .map((phase) => ({ kind: phase.kind, rail: (phase as { parameters?: { rail?: string } }).parameters?.rail })),
      acceptedRails: input.acceptedRails,
      registry: { state: "not-used", entries: [], definitions: [] },
      inCodeDefinitions: [{
        railId: "x402:default",
        railVersion: 1,
        phaseHandler: "pay-x402",
        governanceAnchoring: "in-code",
        signatureValid: true,
      }],
    }),
    writeArtifact: async () => ({ address: "stor-1", txRef: "tx-1" }),
  };
  // publishListingCore leaves the combining-mark check to callers so retained signatures can finish.
  await expect(publishListingCore(draft, {
    ...baseDeps,
    scanOwnAnchorsByNamePrefix: async () => ({ status: "ok", anchors: [] }),
  } as never)).resolves.toMatchObject({ ref: "stor-1" });

  // Agent.publishListing checks a new draft before its first normalization.
  const { buildAgent } = await import("../../src/agent/Agent.js");
  const { createInMemoryBindingStore } = await import("../../src/discovery/index.js");
  const bindings = createInMemoryBindingStore();
  const agent = buildAgent({
    sign,
    getAddress: () => owner,
    scanOwnAnchorsByNamePrefix: async () => ({ status: "ok", anchors: [] }),
    anchorWriteOnce: async () => ({ address: "stor-1", txRef: "tx-1" }),
  } as never, {
    demosRpc: "mem",
    wallet: "connected-signer",
    bindings: { index: bindings, publisher: bindings },
    loadListingRailResolution: baseDeps.loadRailResolution,
  } as never);
  const spy = vi.spyOn(String.prototype, "normalize");
  try {
    await expect(agent.publishListing(draft)).rejects.toMatchObject({ code: "canonical.combining_mark_limit" });
    expect(spy.mock.instances).not.toContain(overTitle);
  } finally {
    spy.mockRestore();
  }
});

it("checks the combining-mark limit before normalizing a received wire profile", async () => {
  const wire = await import("../../src/wire/index.js");
  const local = { endpoint: "https://unverified.example/", transportAuthority: "test", connectionId: "generation-1" };
  const binding = await wire.bindTp1Profile({
    record: wire.TP1_APPROVED_IDENTITY_RECORD,
    local,
    readAuthority: (scope: { local: typeof local; sessionId: string | null }) => ({
      local: { ...local },
      chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      provenance: "independent-test-attestation/generation-1",
      sessionId: scope.sessionId,
      participants: [],
    }),
  });
  const over = marks(31);
  const spy = vi.spyOn(String.prototype, "normalize");
  try {
    await expect(wire.assertPeerProfile({ id: over, revision: over, base: "0".repeat(40), chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: "1" }, binding))
      .rejects.toMatchObject({ code: "tp1_profile_mismatch", status: 409, cause: { code: "canonical.combining_mark_limit" } });
    expect(spy.mock.instances).not.toContain(over);
  } finally {
    spy.mockRestore();
  }
});

it("checks the combining-mark limit before normalizing a request header delegation", async () => {
  const wire = await import("../../src/wire/index.js");
  const local = { endpoint: "https://unverified.example/", transportAuthority: "test", connectionId: "generation-1" };
  const binding = await wire.bindTp1Profile({
    record: wire.TP1_APPROVED_IDENTITY_RECORD,
    local,
    readAuthority: (scope: { local: typeof local; sessionId: string | null }) => ({
      local: { ...local },
      chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      provenance: "independent-test-attestation/generation-1",
      sessionId: scope.sessionId,
      participants: [],
    }),
  });
  const over = marks(31);
  const raw = Buffer.from(JSON.stringify({ payload: { note: over }, signature: "sig" }), "utf8");
  const spy = vi.spyOn(String.prototype, "normalize");
  try {
    await expect(wire.verifySellerSessionDelegation(raw, {
      binding,
      local,
      seller: "did:demos:agent:" + "a".repeat(64),
      listingPin: { listingId: "item", version: 1, contentHash: "0".repeat(64) },
      jobId: "0".repeat(26),
      allowExpired: true,
    })).rejects.toMatchObject({ code: "peer_delegation_invalid", status: 401, cause: { code: "canonical.combining_mark_limit" } });
    expect(spy.mock.instances).not.toContain(over);
  } finally {
    spy.mockRestore();
  }
});

it("canonicalizes long retained runs with bounded normalization calls", () => {
  const values = [
    "e" + "\u0315\u0300\u0323".repeat(128),
    "\u0344".repeat(40) + "\u1100\u1161\u11a8" + marks(31),
    "Å" + "\u0301\u0345\u0334".repeat(32) + "\u034f" + "\u0f73".repeat(31),
    "A\u030A\u0301" + marks(32) + "a\u0327\u0301",
  ];
  const expected = values.map(value => JSON.stringify(value.normalize("NFC")));
  const spy = vi.spyOn(String.prototype, "normalize");
  try {
    expect(values.map(canonicalize)).toEqual(expected);
    expect(spy.mock.instances.some(value => String(value).length > 8)).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

it("waits for owner history matching the complete Listing before repeating a version", async () => {
  const { assertNewListingText } = await import("../../src/agent/newListingText.js");
  const draft = { listingId: "item", listingVersion: 1, seller: { identity: { presentedBy: "seller" } },
    offering: { title: "Test" + marks(31) } };
  const limit = { code: "canonical.combining_mark_limit" };
  const check = (value: Record<string, unknown> | null) => assertNewListingText(draft as never,
    async programName => ({ status: "ok", anchors: value ? [{ programName, address: "stored", value }] : [] }));
  const spy = vi.spyOn(String.prototype, "normalize");
  try {
    await expect(check(null)).rejects.toMatchObject(limit);
    await expect(check({ ...draft, offering: { title: "Other" + marks(31) } })).rejects.toMatchObject(limit);
    expect(spy.mock.instances).not.toContain(draft.offering.title);
    await expect(check({ ...draft, signature: "stored" })).resolves.toBeUndefined();
    await expect(assertNewListingText(draft as never, async () => ({ status: "indeterminate", reason: "unavailable" })))
      .rejects.toMatchObject({ cause: limit });
  } finally {
    spy.mockRestore();
  }
});

it.each([
  ["Phase 1 refuses", true],
  ["TP-1 reads as in Phase 0", false],
])("%s a 256 KiB string promptly in a wire response below its byte limit", async (_rule, twoSided) => {
  build.twoSided = twoSided;
  const { DacsError } = await import("../../src/errors.js");
  const { admitWireResponseBody, DACS_SELLER_HTTP_LIMITS } = await import("../../src/wire/index.js");
  const text = marks(131072);
  expect(Buffer.byteLength(text)).toBe(256 * 1024);
  const bytes = Buffer.from(JSON.stringify({ note: text }));
  expect(bytes.length).toBeLessThan(DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes);
  const spy = vi.spyOn(String.prototype, "normalize");
  try {
    const read = vi.fn(() => admitWireResponseBody(bytes));
    const start = performance.now();
    if (twoSided) expect(read).toThrow(DacsError);
    else expect(read()).toEqual({ note: text });
    expect(performance.now() - start).toBeLessThan(800);
    if (twoSided) {
      expect(read.mock.results[0]?.value).toMatchObject({
        code: "response_json_rejected", status: 502, cause: { code: "canonical.combining_mark_limit" },
      });
    }
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});
