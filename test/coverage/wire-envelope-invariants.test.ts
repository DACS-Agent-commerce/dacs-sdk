// Offline invariants of the dacs-seller-http/v1 envelope. Every case calls the
// real wire exports and must keep passing on an unmodified main.
import { describe, expect, it } from "vitest";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import * as wire from "../../src/wire/index.js";
import { encodeHeader, NOW, wireWorld } from "../wire/conformanceFixture.js";
import { journalDirectory } from "../wire/requestJournalFixture.js";

const BODY = "{}";
const BODY_BYTES = Buffer.from(BODY);
const OTHER_JOB = "01J8ME0SXKQ4T9V2RC5HJ6WX7F";

const REQUEST_FIELDS = [
  "version", "kind", "method", "path", "bodyHash", "jobId", "buyer", "seller",
  "listingPin", "agreementHash", "nonce", "expiresAt", "profile",
] as const;

const STAGE_PATHS = new Set<string>([
  wire.DACS_SELLER_HTTP_PATHS.proposals,
  wire.DACS_SELLER_HTTP_PATHS.commitments,
  wire.DACS_SELLER_HTTP_PATHS.commitmentSignature,
]);

type World = Awaited<ReturnType<typeof wireWorld>>;
type OpenedRequest = wire.OpenedEnvelope<wire.WireRequestPayload>;

function freshJournal(): wire.WireRequestJournal {
  return wire.openWireRequestJournal(journalDirectory(), { clock: () => NOW });
}

function nonce(byte: number): string {
  return Buffer.alloc(16, byte).toString("base64url");
}

function categoryFor(status: number): "permanent" | "transient" | "counterparty" {
  if (status === 500) return "permanent";
  if (status === 503) return "transient";
  return "counterparty";
}

async function refuse(run: () => unknown, code: string, status: number, detail?: string): Promise<void> {
  await expect(Promise.resolve().then(run)).rejects.toMatchObject({
    name: "WireError",
    code,
    status,
    category: categoryFor(status),
    ...(detail === undefined ? {} : { detail }),
  });
}

function openSigned(x: World, payload: unknown, kind: "request" | "response" = "request") {
  const domain = kind === "response" ? wire.DACS_SELLER_HTTP_DOMAINS.response : wire.DACS_SELLER_HTTP_DOMAINS.request;
  const signer = kind === "response" ? x.seller : x.buyer;
  const options = kind === "response" ? { ...x.context, principal: x.seller.claim } : x.context;
  return wire.openWireEnvelope(encodeHeader(x.signed(payload, signer, domain)), kind, options);
}

function retainedFor(payload: wire.WireRequestPayload, allocated = false): wire.WireRetainedAgreement | wire.WireRetainedStage {
  const base = {
    jobId: payload.jobId,
    agreementHash: payload.agreementHash,
    buyer: payload.buyer,
    seller: payload.seller,
  };
  return STAGE_PATHS.has(payload.path) ? { ...base, allocated } : base;
}

function admission(x: World, payload: wire.WireRequestPayload, overrides: Record<string, unknown> = {}): wire.RequestCheck {
  return {
    seller: payload.seller,
    listingPin: payload.listingPin,
    method: "POST",
    path: payload.path,
    rawBody: BODY_BYTES,
    now: NOW,
    ready: true,
    binding: x.binding,
    local: x.local,
    purchaseProfile: x.binding.profile,
    ...("requestJournal" in overrides ? {} : { requestJournal: freshJournal() }),
    retained: retainedFor(payload),
    ...overrides,
  } as wire.RequestCheck;
}

async function openedRequest(x: World, path: string, patch: Partial<wire.WireRequestPayload> = {}): Promise<{ payload: wire.WireRequestPayload; opened: OpenedRequest }> {
  const payload: wire.WireRequestPayload = { ...x.request, path, bodyHash: sha256Hex(BODY), ...patch };
  const opened = await openSigned(x, payload) as OpenedRequest;
  return { payload, opened };
}

function preAgreement(
  x: World,
  payload: wire.WireRequestPayload,
  route: wire.PreAgreementCheck["route"],
  overrides: Record<string, unknown> = {},
): wire.PreAgreementCheck {
  return {
    seller: payload.seller,
    listingPin: payload.listingPin,
    method: "POST",
    path: payload.path,
    rawBody: BODY_BYTES,
    now: NOW,
    ready: true,
    binding: x.binding,
    local: x.local,
    purchaseProfile: x.binding.profile,
    route,
    retained: {
      jobId: payload.jobId,
      agreementHash: payload.agreementHash,
      buyer: payload.buyer,
      seller: payload.seller,
      ...(route === "context" ? { accepted: false } : {}),
    },
    ...(route === "context" && !("requestJournal" in overrides) ? { requestJournal: freshJournal() } : {}),
    ...overrides,
  } as wire.PreAgreementCheck;
}

describe("malformed JSON and types", () => {
  it("admits only a JSON object, and request and response budgets stay distinct", async () => {
    const objectBytes = Buffer.from('{"b":1,"a":"e\\u0301"}');
    const requestBody = wire.admitWireRequestBody(objectBytes);
    const responseBody = wire.admitWireResponseBody(objectBytes);
    expect(requestBody).toEqual({ b: 1, a: "e\u0301" });
    expect(responseBody).toEqual(requestBody);
    expect(requestBody).not.toBe(responseBody);
    expect(Object.isFrozen(requestBody)).toBe(true);
    expect(canonicalize(requestBody)).toBe(canonicalize({ a: "é", b: 1 }));
    expect(canonicalize(wire.admitWireRequestBody(Buffer.from(' { "z" : 1, "a" : 2 } ')))).toBe(canonicalize({ a: 2, z: 1 }));

    for (const raw of ["[]", '"x"', "1", "true", "null"]) {
      await refuse(() => wire.admitWireRequestBody(Buffer.from(raw)), "bad_request", 400);
      await refuse(() => wire.admitWireResponseBody(Buffer.from(raw)), "response_json_rejected", 502, "NOT-AN-OBJECT");
    }
    await refuse(() => wire.admitWireRequestBody(Buffer.from("{")), "bad_json", 400, "INVALID-JSON");
    await refuse(() => wire.admitWireRequestBody(Buffer.from('{"a":1,"a":2}')), "bad_json", 400, "DUPLICATE-MEMBER");
    await refuse(() => wire.admitWireRequestBody(Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d])), "bad_json", 400, "BOM");
    await refuse(() => wire.admitWireRequestBody(Buffer.from([0xff, 0xfe])), "bad_json", 400, "INVALID-UTF8");
    await refuse(() => wire.admitWireResponseBody(Buffer.from("{")), "response_json_rejected", 502, "INVALID-JSON");

    const overRequest = Buffer.from('{"k":1}'.padEnd(wire.DACS_SELLER_HTTP_LIMITS.maxRequestBodyBytes + 1, " "));
    await refuse(() => wire.admitWireRequestBody(overRequest), "bad_json", 400, "BYTE-LIMIT-EXCEEDED");
    expect(wire.admitWireResponseBody(overRequest)).toEqual({ k: 1 });
  });

  it("refuses a header that is not canonical base64url of one JSON object", async () => {
    const x = await wireWorld();
    for (const header of ["", "+", "/", "=", "abc+", 1, null, { payload: x.request }, undefined]) {
      await refuse(() => wire.openWireEnvelope(header, "request", x.context), "peer_envelope_invalid", 401);
    }
    await refuse(
      () => wire.openWireEnvelope(Buffer.from("[]").toString("base64url"), "request", x.context),
      "peer_envelope_invalid",
      401,
    );
    await refuse(
      () => wire.openWireEnvelope(Buffer.from("{").toString("base64url"), "request", x.context),
      "wire_json_rejected",
      401,
      "INVALID-JSON",
    );
    await refuse(
      () => wire.openWireEnvelope(Buffer.from("{}").toString("base64url"), "request", x.context),
      "peer_envelope_invalid",
      401,
    );

    const header = encodeHeader(x.signed(x.request));
    const canonical = Buffer.from(header, "base64url").toString("utf8");
    const duplicated = Buffer.from(`{"signature":"x",${canonical.slice(1)}`).toString("base64url");
    await refuse(() => wire.openWireEnvelope(duplicated, "request", x.context), "wire_json_rejected", 401, "DUPLICATE-MEMBER");

    const decoded = JSON.parse(canonical) as { payload: wire.WireRequestPayload; signature: string };
    await refuse(
      () => wire.openWireEnvelope(encodeHeader({ signature: decoded.signature }), "request", x.context),
      "peer_envelope_invalid",
      401,
    );
    await refuse(
      () => wire.openWireEnvelope(encodeHeader({ payload: 1, signature: decoded.signature }), "request", x.context),
      "peer_envelope_invalid",
      401,
    );
    await refuse(
      () => wire.openWireEnvelope(encodeHeader({ ...decoded, extra: true }), "request", x.context),
      "peer_envelope_invalid",
      401,
    );
  });

  it("the payload predicate rejects non-objects, proxies, and the wrong kind without throwing", async () => {
    const x = await wireWorld();
    let traps = 0;
    const trap = () => { traps += 1; throw new Error("trap"); };
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const value of [null, undefined, 0, "request", [], x.request.buyer, new Proxy({}, { get: trap, ownKeys: trap }), proxy]) {
      expect(wire.isWirePayload(value, "request")).toBe(false);
    }
    expect(traps).toBe(0);
    expect(wire.isWirePayload(x.request, "request")).toBe(true);
    expect(wire.isWirePayload(x.request, "response")).toBe(false);
    expect(wire.isWirePayload(x.request, null)).toBe(false);
  });
});

describe("missing and extra required fields", () => {
  it("a request is exactly its field set, and only a missing profile is named as one", async () => {
    const x = await wireWorld();
    expect(wire.isWirePayload(x.request, "request")).toBe(true);
    for (const field of REQUEST_FIELDS) {
      const payload: Record<string, unknown> = { ...x.request };
      delete payload[field];
      expect(wire.isWirePayload(payload, "request"), field).toBe(false);
      const profile = field === "profile";
      await refuse(
        () => openSigned(x, payload),
        profile ? "tp1_profile_missing" : "peer_envelope_invalid",
        profile ? 409 : 401,
      );
    }
    const extra = { ...x.request, unexpected: true };
    expect(wire.isWirePayload(extra, "request")).toBe(false);
    await refuse(() => openSigned(x, extra), "peer_envelope_invalid", 401);

    const signed = JSON.parse(Buffer.from(encodeHeader(x.signed(x.request)), "base64url").toString("utf8")) as {
      payload: wire.WireRequestPayload;
      signature: string;
    };
    const { profile, ...profileless } = signed.payload;
    await refuse(
      () => wire.openWireEnvelope(encodeHeader({ ...signed, payload: profileless }), "request", x.context),
      "tp1_profile_missing",
      409,
    );
    const { nonce, ...withoutNonce } = signed.payload;
    await refuse(
      () => wire.openWireEnvelope(encodeHeader({ ...signed, payload: withoutNonce }), "request", x.context),
      "peer_envelope_invalid",
      401,
    );
    await refuse(
      () => wire.openWireEnvelope(encodeHeader({ ...signed, payload: { ...signed.payload, unexpected: 1 } }), "request", x.context),
      "peer_envelope_invalid",
      401,
    );
    expect(profile).toEqual(x.binding.profile);
    expect(nonce).toBe(x.request.nonce);
  });

  it("refuses path spellings, methods, parties, nonces, and clocks that are not the signed route", async () => {
    const x = await wireWorld();
    const path = x.request.path;
    const spelled = [
      `${path}/`,
      path.toUpperCase(),
      path.replace("/dacs/", "/dacs//"),
      `${path}?ready=true`,
      wire.DACS_SELLER_DISCOVERY_PATH,
    ];
    for (const candidate of spelled) {
      expect(wire.findDacsSellerHttpRoute("POST", candidate)).toBeNull();
      expect(wire.isWirePayload({ ...x.request, path: candidate }, "request")).toBe(false);
      await refuse(() => openSigned(x, { ...x.request, path: candidate }), "peer_envelope_invalid", 401);
    }
    expect(wire.findDacsSellerHttpRoute("GET", path)).toBeNull();
    expect(wire.findDacsSellerHttpRoute("POST", path)?.path).toBe(path);

    const malformed = [
      { ...x.request, version: "2" },
      { ...x.request, kind: "response" },
      { ...x.request, method: "post" },
      { ...x.request, method: "GET" },
      { ...x.request, seller: x.request.buyer },
      { ...x.request, buyer: "did:demos:agent:" + "A".repeat(64) },
      { ...x.request, bodyHash: "g".repeat(64) },
      { ...x.request, agreementHash: "a".repeat(63) },
      { ...x.request, jobId: x.request.jobId.toLowerCase() },
      { ...x.request, nonce: "a".repeat(21) },
      { ...x.request, nonce: `${x.request.nonce}=` },
      { ...x.request, expiresAt: 1.5 },
      { ...x.request, expiresAt: "1" },
      { ...x.request, listingPin: { ...x.request.listingPin, version: 0 } },
    ];
    for (const payload of malformed) {
      expect(wire.isWirePayload(payload, "request")).toBe(false);
      await refuse(() => openSigned(x, payload), "peer_envelope_invalid", 401);
    }

    const negativeZero = { ...x.request, expiresAt: -0 };
    expect(Object.is(negativeZero.expiresAt, -0)).toBe(true);
    expect(wire.isWirePayload(negativeZero, "request")).toBe(false);
    const collapsed = await openSigned(x, negativeZero);
    expect(collapsed.payload.expiresAt).toBe(0);
    expect(Object.is(collapsed.payload.expiresAt, 0)).toBe(true);
    expect(wire.isWirePayload(collapsed.payload, "request")).toBe(true);
  });

  it("a response adds exactly requestHash and an integer status from 200 to 599", async () => {
    const x = await wireWorld();
    const requestHash = wire.wireRequestHash(x.request);
    const response = { ...x.request, kind: "response" as const, requestHash, status: 200 };
    expect(wire.isWirePayload(response, "response")).toBe(true);
    expect(wire.isWirePayload(response, "request")).toBe(false);
    const opened = await openSigned(x, response, "response");
    expect(opened.payload).toEqual(response);

    const { status, ...noStatus } = response;
    const { profile, ...noProfile } = response;
    const { requestHash: _hash, ...noHash } = response;
    expect(wire.isWirePayload(noStatus, "response")).toBe(false);
    expect(wire.isWirePayload(noProfile, "response")).toBe(false);
    expect(wire.isWirePayload(noHash, "response")).toBe(false);
    await refuse(() => openSigned(x, noStatus, "response"), "peer_envelope_invalid", 401);
    await refuse(() => openSigned(x, noProfile, "response"), "tp1_profile_missing", 409);
    await refuse(() => openSigned(x, { ...response, unexpected: true }, "response"), "peer_envelope_invalid", 401);
    for (const badStatus of [199, 600, 200.5, -0]) {
      const payload = { ...response, status: badStatus };
      expect(wire.isWirePayload(payload, "response")).toBe(false);
      await refuse(() => openSigned(x, payload, "response"), "peer_envelope_invalid", 401);
    }
    await refuse(() => wire.wireRequestHash(response as unknown as wire.WireRequestPayload), "peer_envelope_invalid", 500);
    expect(status).toBe(200);
  });
});

describe("stage transition and readiness", () => {
  it("stage routes require a boolean ready flag, and allocated is host state", async () => {
    const x = await wireWorld();
    const { payload, opened } = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.proposals);
    await refuse(
      () => wire.checkWireRequest(opened, admission(x, payload, { ready: undefined, requestJournal: { directory: "/absent" } })),
      "seller_replay_guard_required",
      500,
    );
    await refuse(
      () => wire.checkWireRequest(opened, admission(x, payload, { ready: undefined })),
      "seller_readiness_required",
      500,
    );
    await refuse(
      () => wire.checkWireRequest(opened, admission(x, payload, { ready: "true" })),
      "seller_readiness_required",
      500,
    );
    await refuse(
      () => wire.checkWireRequest(opened, admission(x, payload, { ready: false })),
      "seller_not_ready",
      503,
    );

    const lyingBody = Buffer.from('{"allocated":true,"accepted":true}');
    const lying = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.proposals, { bodyHash: sha256Hex(lyingBody) });
    await refuse(
      () => wire.checkWireRequest(lying.opened, admission(x, lying.payload, { ready: false, rawBody: lyingBody })),
      "seller_not_ready",
      503,
    );

    const drained = await wire.checkWireRequest(opened, admission(x, payload, {
      ready: false,
      retained: retainedFor(payload, true),
    }));
    expect(drained).toMatchObject({ body: {}, readbackOnly: false });
    expect(drained.reserve).toEqual(expect.any(Function));

    const live = await wire.checkWireRequest(opened, admission(x, payload, { ready: true, retained: retainedFor(payload, false) }));
    expect(live.reserve).toEqual(expect.any(Function));
    expect(await live.reserve!()).toMatchObject({ state: "new", attempt: 0, operationId: wire.wireOperationId(payload) });

    await refuse(
      () => wire.checkWireRequest(opened, admission(x, payload, { retained: { ...retainedFor(payload, false), accepted: true } })),
      "seller_retained_agreement_required",
      500,
    );
    await refuse(
      () => wire.checkWireRequest(opened, admission(x, payload, {
        retained: { jobId: payload.jobId, agreementHash: payload.agreementHash, buyer: payload.buyer, seller: payload.seller },
      })),
      "seller_retained_agreement_required",
      500,
    );
  });

  it("read routes ignore readiness and the journal; committed routes still require commitment evidence", async () => {
    const x = await wireWorld();
    const state = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.state);
    const { ready, requestJournal, ...bare } = admission(x, state.payload, { requestJournal: { directory: "/absent" }, ready: false });
    const read = await wire.checkWireRequest(state.opened, bare);
    expect(read).toEqual({ body: {}, readbackOnly: false, reserve: null });
    expect(ready).toBe(false);
    expect(requestJournal).toEqual({ directory: "/absent" });

    const copy = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.bundleBuyerCopy);
    const admitted = admission(x, copy.payload, { requestJournal: undefined, ready: undefined });
    const { requestJournal: _journal, ready: _ready, ...withoutEvidence } = admitted;
    await refuse(() => wire.checkWireRequest(copy.opened, withoutEvidence), "seller_commitment_required", 500);
    await refuse(
      () => wire.checkWireRequest(copy.opened, { ...withoutEvidence, commitment: null }),
      "peer_agreement_uncommitted",
      409,
    );

    const payment = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.payments);
    await refuse(
      () => wire.checkWireRequest(payment.opened, admission(x, payment.payload, { ready: false })),
      "seller_commitment_required",
      500,
    );
    await refuse(
      () => wire.checkWireRequest(payment.opened, admission(x, payment.payload, { commitment: null, ready: true })),
      "peer_agreement_uncommitted",
      409,
    );
  });

  it("pre-Agreement routes keep their own readiness rule and never enter checkWireRequest", async () => {
    const x = await wireWorld();
    const context = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.context, { expiresAt: NOW });
    await refuse(
      () => wire.checkWireRequest(context.opened, admission(x, context.payload, { retained: {}, now: NOW + 999_999 })),
      "wire_route_requires_preagreement",
      500,
    );

    const challenge = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.contextChallenge);
    await refuse(
      () => wire.admitPreAgreementRequest(challenge.opened, preAgreement(x, challenge.payload, "context")),
      "wire_input_invalid",
      500,
    );
    await refuse(
      () => wire.admitPreAgreementRequest(challenge.opened, preAgreement(x, challenge.payload, "contextChallenge", { ready: false })),
      "seller_not_ready",
      503,
    );
    await refuse(
      () => wire.admitPreAgreementRequest(challenge.opened, preAgreement(x, challenge.payload, "contextChallenge", {
        retained: { ...retainedFor(challenge.payload), accepted: false },
      })),
      "seller_retained_agreement_required",
      500,
    );
    const admittedChallenge = await wire.admitPreAgreementRequest(
      challenge.opened,
      preAgreement(x, challenge.payload, "contextChallenge", { ready: true }),
    );
    expect(admittedChallenge).toEqual({ route: "contextChallenge", body: {}, delegationExpiresAt: null });

    const fresh = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.context);
    await refuse(
      () => wire.admitPreAgreementRequest(fresh.opened, preAgreement(x, fresh.payload, "context", { ready: undefined })),
      "seller_readiness_required",
      500,
    );
    await refuse(
      () => wire.admitPreAgreementRequest(fresh.opened, preAgreement(x, fresh.payload, "context", { ready: false })),
      "seller_not_ready",
      503,
    );
    const journal = freshJournal();
    const continued = preAgreement(x, fresh.payload, "context", {
      ready: false,
      requestJournal: journal,
      retained: { ...retainedFor(fresh.payload), accepted: true },
    });
    const admitted = await wire.admitPreAgreementRequest(fresh.opened, continued);
    expect(admitted.route).toBe("context");
    expect(admitted.delegationExpiresAt).toBeNull();
    expect(await admitted.reserve!()).toMatchObject({ state: "new", attempt: 0, operationId: wire.wireOperationId(fresh.payload) });
    const again = await wire.admitPreAgreementRequest(fresh.opened, continued);
    await refuse(() => again.reserve!(), "peer_request_replayed", 409);
    expect(wire.listWireNonceKeys(journal)).toHaveLength(1);
  });

  it("audience, expiry, body, listing, and retained agreement are checked in that order", async () => {
    const x = await wireWorld();
    const { payload, opened } = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.state, { expiresAt: NOW });
    await refuse(
      () => wire.checkWireRequest(opened, admission(x, payload, { seller: x.session.claim, now: NOW + 1, rawBody: Buffer.from("{") })),
      "peer_audience_wrong",
      401,
    );
    await refuse(
      () => wire.checkWireRequest(opened, admission(x, payload, { rawBody: Buffer.from("{"), requestJournal: undefined })),
      "peer_expired",
      408,
    );

    const live = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.proposals);
    await refuse(
      () => wire.checkWireRequest(live.opened, admission(x, live.payload, { rawBody: Buffer.from("{") })),
      "bad_json",
      400,
      "INVALID-JSON",
    );
    await refuse(
      () => wire.checkWireRequest(live.opened, admission(x, live.payload, { rawBody: Buffer.from('{"a":1}') })),
      "peer_request_mismatch",
      401,
    );
    await refuse(
      () => wire.checkWireRequest(live.opened, admission(x, live.payload, { method: "GET" })),
      "peer_request_mismatch",
      401,
    );
    await refuse(
      () => wire.checkWireRequest(live.opened, admission(x, live.payload, { path: wire.DACS_SELLER_HTTP_PATHS.commitments })),
      "peer_request_mismatch",
      401,
    );
    await refuse(
      () => wire.checkWireRequest(live.opened, admission(x, live.payload, { listingPin: { ...live.payload.listingPin, version: 2 } })),
      "peer_listing_mismatch",
      409,
    );
    await refuse(
      () => wire.checkWireRequest(live.opened, admission(x, live.payload, { retained: { ...retainedFor(live.payload, true), jobId: OTHER_JOB } })),
      "peer_job_mismatch",
      409,
    );
    await refuse(
      () => wire.checkWireRequest(live.opened, admission(x, live.payload, {
        retained: { ...retainedFor(live.payload, true), agreementHash: "b".repeat(64) },
      })),
      "peer_agreement_mismatch",
      409,
    );
    await refuse(
      () => wire.checkWireRequest(live.opened, admission(x, live.payload, {
        retained: { ...retainedFor(live.payload, true), buyer: x.session.claim },
      })),
      "peer_agreement_party_mismatch",
      409,
    );
    await refuse(
      () => wire.checkWireRequest({ payload: live.payload, delegation: null, authenticationHash: "a".repeat(64) } as OpenedRequest, admission(x, live.payload)),
      "peer_request_unverified",
      500,
    );
  });
});

describe("replay and expiry", () => {
  it("the receiver window is (now, now + maxLifetimeMs], and a bad window is the host's fault", async () => {
    const x = await wireWorld();
    const cases: Array<[number, number | undefined, string, number]> = [
      [NOW, undefined, "peer_expired", 408],
      [NOW - 1, undefined, "peer_expired", 408],
      [NOW + 60_001, undefined, "peer_expired", 408],
      [NOW + 60_000, undefined, "ok", 200],
      [NOW + 30_000, 29_999, "peer_expired", 408],
      [NOW + 30_000, 30_000, "ok", 200],
      [NOW + 1, 60_001, "seller_configuration_invalid", 500],
      [NOW + 1, 0, "seller_configuration_invalid", 500],
      [NOW + 1, -0, "seller_configuration_invalid", 500],
      [NOW + 1, 1.5, "seller_configuration_invalid", 500],
    ];
    for (const [expiresAt, maxLifetimeMs, code, status] of cases) {
      const { payload, opened } = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.state, { expiresAt });
      const check = admission(x, payload, {
        requestJournal: undefined,
        ...(maxLifetimeMs === undefined ? {} : { maxLifetimeMs }),
      });
      const { requestJournal, ...readCheck } = check;
      if (code === "ok") {
        expect(await wire.checkWireRequest(opened, readCheck)).toEqual({ body: {}, readbackOnly: false, reserve: null });
      } else {
        await refuse(() => wire.checkWireRequest(opened, readCheck), code, status);
      }
      expect(requestJournal).toBeUndefined();
    }
    const fractional = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.state);
    await refuse(
      () => wire.checkWireRequest(fractional.opened, admission(x, fractional.payload, { now: 1.5, requestJournal: undefined })),
      "peer_expired",
      408,
    );
  });

  it("one operation replays its nonce, stays pending under a live lease, and refuses another binding", async () => {
    const x = await wireWorld();
    const path = wire.DACS_SELLER_HTTP_PATHS.proposals;
    const journal = freshJournal();
    const first = await openedRequest(x, path);
    const check = admission(x, first.payload, { requestJournal: journal, retained: retainedFor(first.payload, false) });
    const effect = await (await wire.checkWireRequest(first.opened, check)).reserve!();
    expect(effect).toMatchObject({ state: "new", attempt: 0, operationId: wire.wireOperationId(first.payload) });
    expect(wire.inspectWireOperation(journal, first.payload)).toMatchObject({
      state: "pending",
      binding: wire.wireOperationBinding(first.payload),
      attempt: 0,
      requestHash: wire.wireRequestHash(first.payload),
    });
    const key = sha256Hex(canonicalize({
      buyer: first.payload.buyer,
      seller: first.payload.seller,
      profile: first.payload.profile,
      nonce: first.payload.nonce,
    }));
    expect(wire.listWireNonceKeys(journal).map((record) => record.key)).toEqual([key]);

    const replay = await wire.checkWireRequest(first.opened, check);
    await refuse(() => replay.reserve!(), "peer_request_replayed", 409);

    const second = await openedRequest(x, path, { nonce: nonce(9) });
    await refuse(
      async () => (await wire.checkWireRequest(second.opened, admission(x, second.payload, { requestJournal: journal }))).reserve!(),
      "seller_effect_pending",
      503,
    );

    const otherBinding = await openedRequest(x, path, { nonce: nonce(8), agreementHash: "b".repeat(64) });
    await refuse(
      async () => (await wire.checkWireRequest(otherBinding.opened, admission(x, otherBinding.payload, {
        requestJournal: journal,
        retained: retainedFor(otherBinding.payload, true),
      }))).reserve!(),
      "peer_operation_mismatch",
      409,
    );

    const otherRoute = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.commitments, { nonce: nonce(7) });
    const separate = await (await wire.checkWireRequest(otherRoute.opened, admission(x, otherRoute.payload, { requestJournal: journal }))).reserve!();
    expect(separate).toMatchObject({ state: "new", attempt: 0 });
    expect(separate.operationId).not.toBe(effect.operationId);

    expect(effect.state).toBe("new");
    wire.completeWireEffect(journal, effect, { status: 200, text: "{}" });
    const third = await openedRequest(x, path, { nonce: nonce(6) });
    expect(await (await wire.checkWireRequest(third.opened, admission(x, third.payload, { requestJournal: journal }))).reserve!()).toEqual({
      state: "completed",
      operationId: effect.operationId,
      outcome: { status: 200, text: "{}" },
    });
    expect(wire.inspectWireOperation(journal, first.payload)).toMatchObject({
      state: "completed",
      outcome: { status: 200, text: "{}" },
    });
    await refuse(() => wire.listWireNonceKeys(journal, 0), "seller_replay_guard_invalid", 500, "STORE-ENUMERATION-INCOMPLETE");
    await refuse(() => wire.listWireNonceKeys(journal, -0), "wire_input_invalid", 500);
    await refuse(() => wire.inspectWireOperation({ directory: journal.directory }, first.payload), "seller_replay_guard_required", 500);
    await refuse(
      () => wire.completeWireEffect(journal, { state: "new", operationId: effect.operationId, attempt: 0, leaseUntil: NOW + 1000 }, null),
      "wire_input_invalid",
      500,
      "EFFECT-NOT-ISSUED",
    );
  });

  it("authorize rechecks authority and expiry without consuming the nonce", async () => {
    const x = await wireWorld();
    const journal = freshJournal();
    const { payload, opened } = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.commitments);
    const check = admission(x, payload, { requestJournal: journal });
    expect(await wire.authorizeWireRequest(opened, check)).toEqual({ body: {}, readbackOnly: false });
    expect(await wire.authorizeWireRequest(opened, check)).toEqual({ body: {}, readbackOnly: false });
    expect(wire.listWireNonceKeys(journal)).toEqual([]);
    expect(wire.inspectWireOperation(journal, payload)).toEqual({ state: "none" });
    const reserved = await (await wire.checkWireRequest(opened, check)).reserve!();
    expect(reserved).toMatchObject({ state: "new", attempt: 0, operationId: wire.wireOperationId(payload) });
    expect(wire.listWireNonceKeys(journal)).toHaveLength(1);

    const expired = await openedRequest(x, wire.DACS_SELLER_HTTP_PATHS.commitments, { nonce: nonce(4), expiresAt: NOW });
    await refuse(
      () => wire.authorizeWireRequest(expired.opened, admission(x, expired.payload, { requestJournal: journal })),
      "peer_expired",
      408,
    );
    expect(wire.listWireNonceKeys(journal)).toHaveLength(1);
  });
});

describe("canonical round-trip determinism", () => {
  it("signing bytes and request hashes follow the canonical payload, not object order or later mutation", async () => {
    const x = await wireWorld();
    const payload: wire.WireRequestPayload = { ...x.request, listingPin: { ...x.request.listingPin } };
    const hash = wire.wireRequestHash(payload);
    const bytes = wire.wireEnvelopeSigningBytes(payload);
    const requestDomain = wire.DACS_SELLER_HTTP_DOMAINS.request;
    expect(bytes.subarray(0, requestDomain.length).toString("utf8")).toBe(requestDomain);
    expect(bytes.subarray(requestDomain.length).toString("utf8")).toBe(canonicalize(payload));
    expect(hash).toBe(sha256Hex(canonicalize(payload)));

    const reordered: wire.WireRequestPayload = {
      profile: payload.profile,
      expiresAt: payload.expiresAt,
      nonce: payload.nonce,
      agreementHash: payload.agreementHash,
      listingPin: {
        contentHash: payload.listingPin.contentHash,
        version: payload.listingPin.version,
        listingId: payload.listingPin.listingId,
      },
      seller: payload.seller,
      buyer: payload.buyer,
      jobId: payload.jobId,
      bodyHash: payload.bodyHash,
      path: payload.path,
      method: payload.method,
      kind: payload.kind,
      version: payload.version,
    };
    expect(wire.wireRequestHash(reordered)).toBe(hash);
    expect(Buffer.compare(wire.wireEnvelopeSigningBytes(reordered), bytes)).toBe(0);

    payload.listingPin.version = 2;
    expect(wire.wireRequestHash(x.request)).toBe(hash);
    expect(Buffer.compare(wire.wireEnvelopeSigningBytes(x.request), bytes)).toBe(0);
    expect(wire.wireRequestHash(payload)).not.toBe(hash);

    expect(wire.wireOperationId(x.request)).toBe(sha256Hex(canonicalize({
      seller: x.request.seller,
      jobId: x.request.jobId,
      path: x.request.path,
    })));
    const incidental: wire.WireRequestPayload = {
      ...x.request,
      nonce: nonce(3),
      agreementHash: "b".repeat(64),
      buyer: x.session.claim,
      bodyHash: "c".repeat(64),
    };
    expect(wire.wireOperationId(incidental)).toBe(wire.wireOperationId(x.request));
    expect(wire.wireOperationId({ ...x.request, path: wire.DACS_SELLER_HTTP_PATHS.payments })).not.toBe(wire.wireOperationId(x.request));
    expect(wire.wireOperationBinding(x.request)).toBe(sha256Hex(canonicalize({
      profile: x.request.profile,
      buyer: x.request.buyer,
      agreementHash: x.request.agreementHash,
    })));
    expect(wire.wireOperationBinding({ ...x.request, agreementHash: "b".repeat(64) })).not.toBe(wire.wireOperationBinding(x.request));
    expect(wire.wireOperationBinding({ ...x.request, buyer: x.session.claim })).not.toBe(wire.wireOperationBinding(x.request));
  });

  it("sign, reorder, and DID spelling all open onto one payload and one authentication hash", async () => {
    const x = await wireWorld();
    const context: wire.EnvelopeSigningContext = {
      signer: x.buyer,
      binding: x.binding,
      local: x.local,
      purchaseProfile: x.binding.profile,
      endpointProof: x.proof,
      publicEndpoint: x.input.publicEndpoint as string,
      now: NOW,
    };
    const header = await wire.signWireEnvelope(x.request, context);
    const opened = await wire.openWireEnvelope(header, "request", x.context);
    expect(opened.payload).toEqual(x.request);
    expect(opened.delegation).toBeNull();
    expect(Object.isFrozen(opened)).toBe(true);
    expect(Object.isFrozen(opened.payload)).toBe(true);
    expect(opened.authenticationHash).toBe(sha256Hex(header));
    expect(await wire.signWireEnvelope(opened.payload, context)).toBe(header);

    const decoded = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as {
      payload: wire.WireRequestPayload;
      signature: string;
    };
    const reshuffled = Buffer.from(JSON.stringify({ signature: decoded.signature, payload: decoded.payload })).toString("base64url");
    expect(reshuffled).not.toBe(header);
    const reopened = await wire.openWireEnvelope(reshuffled, "request", x.context);
    expect(reopened.payload).toEqual(opened.payload);
    expect(reopened.authenticationHash).toBe(opened.authenticationHash);

    const spelled = {
      signature: decoded.signature,
      payload: {
        ...decoded.payload,
        buyer: decoded.payload.buyer.replace(/^did:/, "DID:"),
        seller: decoded.payload.seller.replace(/^did:/, "Did:"),
      },
    };
    const spelledHeader = Buffer.from(JSON.stringify(spelled)).toString("base64url");
    const canonicalized = await wire.openWireEnvelope(spelledHeader, "request", x.context);
    expect(canonicalized.payload.buyer).toBe(x.request.buyer);
    expect(canonicalized.payload.seller).toBe(x.request.seller);
    expect(canonicalized.payload).toEqual(x.request);
    expect(canonicalized.authenticationHash).toBe(opened.authenticationHash);

    const responsePayload: wire.WireResponsePayload = {
      ...x.request,
      kind: "response",
      requestHash: wire.wireRequestHash(x.request),
      status: 204,
    };
    const responseDomain = wire.DACS_SELLER_HTTP_DOMAINS.response;
    const responseBytes = wire.wireEnvelopeSigningBytes(responsePayload);
    expect(responseBytes.subarray(0, responseDomain.length).toString("utf8")).toBe(responseDomain);
    expect(responseBytes.subarray(responseDomain.length).toString("utf8")).toBe(canonicalize(responsePayload));
    const responseHeader = await wire.signWireEnvelope(responsePayload, {
      signer: x.seller,
      binding: x.binding,
      local: x.local,
      purchaseProfile: x.binding.profile,
    });
    const response = await wire.openWireEnvelope(responseHeader, "response", { ...x.context, principal: x.seller.claim });
    expect(response.payload).toEqual(responsePayload);
    expect(response.authenticationHash).toBe(sha256Hex(responseHeader));
    expect(await wire.signWireEnvelope(response.payload, {
      signer: x.seller,
      binding: x.binding,
      local: x.local,
      purchaseProfile: x.binding.profile,
    })).toBe(responseHeader);
    await refuse(() => wire.openWireEnvelope(responseHeader, "request", x.context), "peer_envelope_invalid", 401);
    await refuse(() => wire.openWireEnvelope(header, "response", { ...x.context, principal: x.seller.claim }), "peer_envelope_invalid", 401);
  });
});
