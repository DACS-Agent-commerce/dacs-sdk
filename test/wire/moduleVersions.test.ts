import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import { capture } from "../../src/ingress/v1/bytes/capture.js";
import { createProfileGate } from "../../src/ingress/v1/profile/gate.js";
import * as policy from "../../src/ingress/v1/profile/policy.js";
import * as wire from "../../src/wire/index.js";
import { received, signedAgreement, tp1Listing, validReceipt, wireCommitment } from "./commitmentFixture.js";
import { buyerSide } from "./buyerFixture.js";
import { fixtureBinder } from "./authorityFixture.js";
import { readFixtureListingEligibility } from "./listingEligibilityFixture.js";
import { ENDPOINT, JOB, LISTING, LOCAL, NOW, P, PIN, header, nonce, party } from "./reservationFixture.js";

// These vectors exercise the private six-field build, including the update policy.
vi.mock("../../src/wire/revision.js", () => ({ phaseOneWire: true }));
const current = policy.PHASE1_POLICY.active;
const oldReason = "The other side uses profile TP-1. Needed here: profile " + current.revision + ".";
const older = { revision: "TP-1", id: current.id, base: current.base };
const unknown = "needs CORE 0.3, received an unknown version";
const mixed = "needs CORE 0.4, received 0.3";
const mismatch = "tp1_profile_mismatch";
const unrecognized = "tp1_profile_revision_unknown";
const bytes = (value: unknown) => Buffer.from(canonicalize(value));
const encode = (text: string) => Buffer.from(text).toString("base64url");
const signed = (payload: unknown, signer: ReturnType<typeof party>, domain: string) =>
  ({ payload, signature: signer.sign(Buffer.from(domain + canonicalize(payload))).toString("base64url") });
const error = (code: string, status: number, detail?: string) =>
  ({ code, status, message: detail ? code + ": " + detail : code });

function assertPrivateProfile(profile: wire.Tp1WireProfile): asserts profile is wire.Tp1WireProfile & policy.Profile {
  if (!profile.modules || profile.recordWrites !== policy.PHASE1_RECORD_WRITES) {
    throw new Error("The private profile fixture needs its module versions and recordWrites");
  }
}

async function purchase(paid = false) {
  const b = await buyerSide(), { x } = b, session = party(), profile = x.binding.profile;
  assertPrivateProfile(profile);
  const { listing, pin } = paid ? tp1Listing({ seller: x.seller,
    patch: { offering: { ...LISTING.offering, deliverable: { kind: "storage-program", accessModel: "public" } } } }) : { listing: LISTING, pin: PIN };
  const scope = { buyer: x.buyer.claim, seller: x.seller.claim, listingPin: pin, jobId: JOB };
  if (paid) {
    Object.assign(x, signedAgreement({ buyer: x.buyer, seller: x.seller, jobId: JOB, listingPin: pin, listing: { listing, pin } }));
    const commitment = wireCommitment({ seller: x.seller, buyer: scope.buyer, jobId: JOB, agreementHash: x.agreementHash,
      listingPin: pin, committedAt: NOW - 5000 });
    b.evidence = { commitment: received(commitment), agreement: received(x.agreement), signedListing: received(listing) };
  }
  const grant = { ...scope, version: "1", kind: "seller-session-delegation", sessionPublicKey: session.key,
    notBefore: NOW - 1000, expiresAt: NOW + 60_000, profile } as const;
  const delegation = await wire.signSellerSessionDelegation(grant, x.buyer, x.binding, LOCAL);
  const request = { ...x.request(P.state), listingPin: pin, agreementHash: x.agreementHash };
  const message = { ...signed(request, session, wire.DACS_SELLER_HTTP_DOMAINS.request), delegation };
  const document = (candidate: unknown) => bytes(signed({ format: "dacs-seller-discovery/v1", profile: candidate,
    seller: x.seller.claim, publicEndpoint: ENDPOINT, transport: ["dacs-seller-http/v1"], listings: [pin],
    capabilities: wire.TP1_CAPABILITIES, ready: true, issuedAt: NOW, expiresAt: NOW + 60_000 }, x.seller, wire.DACS_SELLER_HTTP_DOMAINS.discovery));
  const discovery = { now: NOW, local: LOCAL, listing: { seller: x.seller.claim, publicEndpoint: ENDPOINT, listingPin: PIN },
    readListingEligibility: readFixtureListingEligibility };
  const legacy = { ...older, chainIdentity: profile.chainIdentity, pinVersion: profile.pinVersion };
  return { ...b, listing, scope, session, grant, delegation, request, message, document, discovery, profile, legacy };
}
type Purchase = Awaited<ReturnType<typeof purchase>>;

async function update(b: Purchase, keep = true) {
  const modules = { ...current.modules, CORE: "0.4" }, revision = "test-updated";
  const active = { ...current, modules, revision };
  const profile = { ...b.profile, revision, modules };
  const settings = { ...policy.PHASE1_POLICY, active, declared: [profile], kept: keep ? [b.profile] : [] };
  vi.resetModules();
  vi.doMock("../../src/ingress/v1/profile/policy.js", () => ({
    ...policy, PHASE1_MODULE_VERSIONS: modules, PHASE1_PROFILE_REVISION: revision, PHASE1_POLICY: settings,
    isKnownProfile: (value: unknown, own: policy.Profile) => policy.isKnownProfile(value, own, settings),
    versionReason: (value: unknown, own: policy.Profile) => policy.versionReason(value, own, settings),
  }));
  const next = await import("../../src/wire/index.js");
  const binding = await fixtureBinder(next)({ record: next.TP1_APPROVED_IDENTITY_RECORD, local: LOCAL });
  const context = { binding, local: LOCAL, purchaseProfile: b.profile };
  const verify = (document: Uint8Array) => next.verifyEndpointProof(document, { ...b.discovery, binding });
  return { next, binding, context, verify, settings, profile };
}
afterEach(() => {
  vi.doUnmock("@kynesyslabs/dacs/wire");
  vi.doUnmock("../../src/ingress/v1/profile/policy.js");
  vi.resetModules();
});

async function mixedAuthority() {
  const b = await purchase(), { next, profile } = await update(b);
  const { buyer, seller } = b.scope;
  const check = async (jobProfile: policy.Profile, buyerProfile = b.profile) => {
    const binding = await next.bindTp1Profile({ record: next.TP1_APPROVED_IDENTITY_RECORD, local: LOCAL,
      readAuthority: ({ local, sessionId, participants }) => ({
        local, sessionId, chainIdentity: profile.chainIdentity, provenance: "test",
        participants: participants.map((claim) => {
          const { modules, ...entry } = claim === buyer ? buyerProfile : profile;
          return { claim, profile: entry, modules };
        }),
      }) });
    return next.assertTp1Authority(binding, LOCAL, [buyer, seller], JOB, jobProfile);
  };
  return { check, currentProfile: profile, saved: b.profile };
}

function gateReason(b: Purchase, peer: unknown, expected: policy.Profile, settings = policy.PHASE1_POLICY) {
  const taken = capture(b.document(peer));
  if (!taken.ok) throw new Error(taken.error.code);
  const result = createProfileGate(settings).checkPeer(taken.value, expected);
  if (result.ok) throw new Error("expected profile refusal");
  return result.error.reason;
}

describe("module versions in the signed profile", () => {
  it("checks discovery before signing and names both revisions", async () => {
    const b = await purchase();
    await expect(b.verify(b.document(b.legacy))).rejects.toMatchObject(error(unrecognized, 502, oldReason));
    expect(gateReason(b, b.legacy, b.profile)).toBe(oldReason);
    expect(b.signatures.count).toBe(0);
    await b.verify(b.document(b.profile));
  });

  it("names both revisions on the seller's delegation and request checks", async () => {
    const b = await purchase(), profile = b.legacy;
    const delegation = signed({ ...b.grant, profile }, b.x.buyer, wire.DACS_SELLER_HTTP_DOMAINS.delegation);
    const request = signed({ ...b.request, profile }, b.x.buyer, wire.DACS_SELLER_HTTP_DOMAINS.request);
    const refusal = error(unrecognized, 409, oldReason);
    await expect(wire.verifySellerSessionDelegation(bytes(delegation), { ...b.x.context, ...b.scope, time: NOW })).rejects.toMatchObject(refusal);
    await expect(wire.openWireEnvelope(header(request), "request", b.x.context)).rejects.toMatchObject(refusal);
    expect(gateReason(b, profile, b.profile)).toBe(oldReason);
  });

  it("names only known versions and agrees with the profile gate", async () => {
    const b = await purchase(), u = await update(b);
    await expect(u.verify(b.document(b.profile))).rejects.toMatchObject(error(mismatch, 502, mixed));
    expect(gateReason(b, b.profile, u.profile, u.settings)).toBe(mixed);
    const invented = { ...b.profile, revision: "private" };
    for (const [peer, reason] of [[u.profile, unknown], [{ ...invented, modules: { ...current.modules, CORE: "9.87" } }, unknown],
      [invented, undefined]] as const) {
      await expect(b.verify(b.document(peer))).rejects.toMatchObject(error(unrecognized, 502, reason));
      expect(gateReason(b, peer, b.profile)).toBe(reason);
    }
  });

  it("requires the six module names and their exact versions without repeating input", async () => {
    const b = await purchase(), { modules, ...rest } = b.profile, { CORE, ...missing } = modules;
    const reason = "needs CORE 0.3, DACS-1 0.7, DACS-2 0.6, DACS-3 0.5, DACS-4 0.8, DACS-5 0.5; received no such list";
    for (const value of [{ ...modules, extra: CORE }, missing, { ...modules, CORE: "private" }, [], "private", null, undefined]) {
      await expect(b.verify(b.document(value === undefined ? rest : { ...rest, modules: value }))).rejects.toMatchObject(error(mismatch, 502, reason));
    }
    await expect(b.verify(b.document({ ...rest, modules: { ...modules, CORE: "0.30" } }))).rejects.toMatchObject(error(mismatch, 502, unknown));
  });

  it("checks exact module bytes independently in discovery, delegation and both request profiles", async () => {
    const b = await purchase(), { x } = b;
    const read = (text: string) => wire.openWireEnvelope(encode(text), "request", x.context);
    const grant = (text: string) => wire.verifySellerSessionDelegation(Buffer.from(text), { ...x.context, ...b.scope, time: NOW });
    const discovery = (text: string) => b.verify(Buffer.from(text));
    const exact = canonicalize(current.modules);
    const reversed = JSON.stringify(Object.fromEntries(Object.entries(current.modules).reverse()));
    const inputs = [
      [discovery, b.document(b.profile).toString(), "discovery_json_rejected", 502, 0],
      [grant, canonicalize(b.delegation), "peer_delegation_invalid", 401, 0],
      [read, canonicalize(b.message), "wire_json_rejected", 401, 0],
      [read, canonicalize(b.message), "wire_json_rejected", 401, 1],
    ] as const;
    for (const [verify, text, code, status, index] of inputs) {
      await verify(text);
      await verify(" \n" + text.replaceAll('"profile":', '"pro\\u0066ile" : '));
      for (const [other, detail] of [[exact.replace("{", '{"CORE":"0.3",'), "DUPLICATE-MEMBER"],
        [reversed, "MODULES-NOT-EXACT"], [exact.replace("CORE", "C\\u004fRE"), "MODULES-NOT-EXACT"],
        [" " + exact, "MODULES-NOT-EXACT"]] as const) {
        const at = index ? text.lastIndexOf(exact) : text.indexOf(exact);
        const changed = text.slice(0, at) + other + text.slice(at + exact.length);
        expect(JSON.parse(changed)).toEqual(JSON.parse(text));
        await expect(verify(changed)).rejects.toMatchObject({ code, status, detail });
      }
    }
  });

  it("continues a saved request, delegation, answer and resume under one profile after restart", async () => {
    const b = await purchase(), saved = canonicalize(b.message), u = await update(b);
    const { next, binding, context } = u;
    const opened = await next.openWireEnvelope(encode(saved), "request", context);
    expect(opened.payload.profile).toEqual(b.profile);
    await next.authorizeWireRequest(opened, { ...b.x.check(P.state), artifacts: [b.x.artifact], ...context });
    const delegation = opened.delegation!;
    const proof = await u.verify(b.document(u.profile));
    const sent = await next.signWireRequest({ ...context, signer: b.session, seller: b.x.seller.claim, delegation, path: P.state,
      jobId: JOB, job: { listingPin: PIN, agreementHash: b.x.agreementHash, profile: opened.payload.profile }, text: "{}",
      now: NOW, nonce: nonce(), endpointProof: proof, publicEndpoint: ENDPOINT });
    expect((await wire.openWireEnvelope(sent.header, "request", b.x.context)).payload.profile).toEqual(b.profile);
    const answer = await next.signWireResponse(sent.payload, 200, "{}", { ...context, signer: b.x.seller, now: NOW });
    await wire.verifyWireResponse(sent.payload, { ...b.x.context, header: answer, status: 200, body: Buffer.from("{}"), now: NOW });
    const request = b.x.request(P.commitments);
    const payload = { ...b.scope, version: "1", kind: "explicit-create-resume", path: request.path, agreementHash: request.agreementHash,
      requestHash: wire.wireRequestHash(request), nonce: nonce(), expiresAt: NOW + 30_000, profile: b.profile,
      operationId: "test-operation", lane: "test-lane", hash: "e".repeat(64) } as const;
    const resume = await next.signExplicitCreateResume(payload, { binding, local: LOCAL, signer: b.x.buyer, now: NOW });
    for (const [api, own] of [[next, binding], [wire, b.x.binding]] as const) {
      expect(await api.verifyExplicitCreateResume(resume, { binding: own, local: LOCAL, time: NOW, request, delegation: null,
        ledger: api.createExplicitResumeLedger() })).toEqual(payload);
    }
    await expect(next.openWireEnvelope(b.x.direct({ ...b.request, profile: u.profile }), "request", context)).rejects.toMatchObject({ code: mismatch });
  });

  it("signs nothing for a purchase outside the known profiles", async () => {
    const b = await purchase(), { next, context, profile } = await update(b, false);
    const sign = vi.fn(b.x.seller.sign);
    for (const [purchaseProfile, detail] of [[b.profile, "needs CORE 0.4, received an unknown version"],
      [{ ...profile, revision: "undeclared" }, undefined]] as const) {
      await expect(next.signWireResponse(b.request, 200, "{}", { ...context, purchaseProfile, signer: { claim: b.x.seller.claim, sign }, now: NOW }))
        .rejects.toMatchObject(error("tp1_purchase_profile_mismatch", 500, detail));
    }
    expect(sign).not.toHaveBeenCalled();
  });

  it("requires both participant entries to match the current profile for a new job", async () => {
    const { check, currentProfile } = await mixedAuthority();
    await expect(check(currentProfile)).rejects.toMatchObject({ code: "tp1_participant_profile_mismatch" });
  });

  it("accepts different known participant profiles for a saved job and refuses unknown entries", async () => {
    const { check, saved } = await mixedAuthority();
    await expect(check(saved)).resolves.toBeUndefined();
    await expect(check(saved, { ...saved, revision: "test-unknown" })).rejects.toMatchObject({ code: "tp1_participant_profile_mismatch" });
  });

  it("requires the current profile before admitting a request without a saved purchase", async () => {
    const b = await purchase(), { next, context, profile, settings } = await update(b);
    const fresh = { ...context, purchaseProfile: null };
    const opened = await next.openWireEnvelope(header(b.message), "request", fresh);
    const refusal = error(mismatch, 409, mixed);
    await expect(next.verifySellerSessionDelegation(bytes(b.delegation), { ...fresh, ...b.scope, time: NOW })).rejects.toMatchObject(refusal);
    await expect(next.authorizeWireRequest(opened, { ...b.x.check(P.state), artifacts: [b.x.artifact], ...fresh })).rejects.toMatchObject(refusal);
    const peer = capture(bytes(signed({ ...b.request, profile }, b.x.buyer, wire.DACS_SELLER_HTTP_DOMAINS.request)));
    if (!peer.ok) throw new Error(peer.error.code);
    const { buyer, seller } = b.scope, { base, revision, modules } = b.profile;
    const decision = createProfileGate(settings).verify({ role: "seller", buyer, seller, jobId: JOB, jobSaved: false, saved: null,
      local: { profile, policyDigest: "a".repeat(64) }, payment: { started: null, proof: null }, peer: peer.value,
      admission: { jobId: JOB, role: "buyer", party: buyer, admittedAt: NOW, pin: { base, revision, modules } } });
    expect(decision).toMatchObject({ ok: false, error: { code: "ADMISSION-OTHER-VERSION" } });
    expect(b.signatures.count).toBe(0);
  });

  it("stops a mixed purchase at discovery before delegation, agreement and payment", async () => {
    const b = await purchase(), u = await update(b);
    const delegate = vi.fn(b.x.buyer.sign), approve = vi.fn(), handout = vi.fn(), transfer = vi.fn();
    const steps = [delegate, approve, handout, transfer];
    const start = async (verify: typeof u.verify, profile: unknown) => {
      const proof = await verify(b.document(profile));
      await wire.signSellerSessionDelegation(b.grant, { claim: b.scope.buyer, sign: delegate }, b.x.binding, LOCAL);
      await b.signRequest(P.proposals, proof);
      approve();
      handout();
      transfer();
    };
    for (const [verify, profile] of [[b.verify, b.legacy], [b.verify, u.profile], [u.verify, b.profile]] as const) {
      await expect(start(verify, profile)).rejects.toMatchObject({ status: 502 });
      expect(b.signatures.count).toBe(0);
      for (const step of steps) expect(step).not.toHaveBeenCalled();
    }
    await start(b.verify, b.profile);
    expect(b.signatures.count).toBe(1);
    for (const step of steps) expect(step).toHaveBeenCalledOnce();
  });
});

const seller = await update(await purchase());
vi.doMock("@kynesyslabs/dacs/wire", () => seller.next);
const { createSellerEndpointProof } = await import("../../packages/dacs-seller/src/dacs/seller-endpoint-proof.mjs" as string);
const { createDelegatedCommand } = await import("../../packages/dacs-seller/src/dacs/seller-delegated-command.mjs" as string);
const { commandHost } = await import("./profileCommand.mjs" as string);

async function commandClient(api: typeof wire) {
  vi.resetModules();
  vi.doMock("@kynesyslabs/dacs/wire", () => api);
  const { createSellerSessionCommandClient } = await import("../../packages/dacs-client/src/dacs/seller-session-command-client.mjs" as string);
  return createSellerSessionCommandClient;
}
const clients = { original: await commandClient(wire), updated: await commandClient(seller.next) };
vi.doUnmock("@kynesyslabs/dacs/wire");
vi.doUnmock("../../src/ingress/v1/profile/policy.js");
vi.resetModules();

async function paidExchange(updatedBuyer: boolean, readDocument: () => Promise<Uint8Array>, outage = false) {
  const b = await purchase(true), saved = bytes(b.message), u = seller;
  const gate = createProfileGate(u.settings), policyDigest = "d".repeat(64);
  const session = gate.verify({ role: "buyer", jobId: JOB, buyer: b.scope.buyer, seller: b.scope.seller,
    local: { profile: u.profile, policyDigest }, jobSaved: true, saved: { bytes: saved, hash: sha256Hex(saved), policyDigest },
    payment: { started: { jobId: JOB }, proof: { jobId: JOB, txHash: "b".repeat(64) } }, admission: undefined });
  expect(session).toMatchObject({ ok: true, value: { scope: "finish-paid", profile: b.profile } });
  if (!session.ok) throw new Error(session.error.code);
  expect(gate.allow(session.value, "sign-request").ok).toBe(true);
  expect(gate.enable(session.value).ok).toBe(false);

  const host = commandHost({ createSellerEndpointProof, createDelegatedCommand, api: u.next, binding: u.binding, b,
    listing: b.listing, document: b.document(u.profile), endpoint: ENDPOINT, local: LOCAL, now: NOW, validReceipt,
    unavailable: () => outage });
  const paths: string[] = [];
  try {
    const createSellerSessionCommandClient = updatedBuyer ? clients.updated : clients.original;
    const connector = { send(call: { path: string }) {
      paths.push(call.path);
      if (call.path !== wire.DACS_SELLER_SESSION_PATHS.commands) return readDocument();
      return host.send(call);
    } };
    // The buyer passes the saved terms.protocol.partyCheck to the command client.
    const client = createSellerSessionCommandClient({ endpoint: ENDPOINT, seller: b.scope.seller, connector, partyCheck: "two-sided",
      admission: { binding: updatedBuyer ? u.binding : b.x.binding, currentLocal: () => LOCAL },
      assertNotStopped() {}, now: () => NOW, requestRecords: { start: (_: string, value: unknown) =>
        ({ text: canonicalize(value), check() {}, finish() {} }) } });
    const retry = outage;
    for (const route of [P.payments, P.state, P.bundleBuyerCopy]) {
      const input = JSON.parse(canonicalize(host.input(route)));
      if (outage) {
        await expect(client.command(input)).rejects.toMatchObject({ code: "seller_endpoint_proof_unavailable", status: 503 });
        expect(host.signatures).toHaveLength(0);
        outage = false;
      }
      const result = await client.command(input);
      expect(JSON.parse(Buffer.from(result.bodyBytes).toString()).result.answer).toEqual({ path: route });
      result.finish();
    }
    expect(paths).toEqual(Array(retry ? 4 : 3).fill(wire.DACS_SELLER_SESSION_PATHS.commands));
    expect(host.claims).toHaveLength(1);
    expect(host.signatures.map((p: wire.WireRequestPayload) => p.profile)).toEqual([b.profile, b.profile, b.profile]);
  } finally { host.close(); }
}

it("sends a saved payment claim only to the command path across buyer and seller updates", async () => {
  for (const updated of [false, true]) await paidExchange(updated, async () => { throw new Error("unexpected discovery"); });
});

it("reads state and fetches paid results independently of public discovery and retries an unavailable seller proof", async () => {
  const b = await purchase(), u = await update(b);
  for (const read of [async () => { throw new Error("404"); }, async () => b.document(u.profile),
    async () => Buffer.from("{"), async () => { throw new Error("timeout"); }]) {
    const discovery = vi.fn(read);
    await paidExchange(true, discovery, true);
    expect(discovery).not.toHaveBeenCalled();
    await expect(discovery().then(b.verify).then((proof) => b.signRequest(P.proposals, proof))).rejects.toThrow();
    expect(b.signatures.count).toBe(0);
  }
});

describe.sequential("payment command restart", () => {
  let dir: string;
  let fixture: Record<string, unknown>;
  beforeAll(async () => {
    const b = await purchase(true), { x, listing, scope, profile, delegation } = b;
    const host = commandHost({ createSellerEndpointProof, createDelegatedCommand, api: seller.next, binding: seller.binding, b,
      listing, document: b.document(seller.profile), endpoint: ENDPOINT, local: LOCAL, now: NOW, validReceipt, unavailable: () => false });
    dir = mkdtempSync(join(tmpdir(), "profile-command-"));
    try {
      const { headers } = await host.send({ body: bytes(host.input(P.payments).body), beforeTransmit() {} });
      const saved = { listing, scope, profile, delegation, session: { claim: b.session.claim },
        x: { seller: { claim: x.seller.claim }, agreementHash: x.agreementHash },
        evidence: Object.fromEntries(Object.entries(b.evidence).map(([name, value]) => [name, (value as Buffer).toString("base64")])) };
      fixture = { database: join(dir, "commands.db"), saved, headers, document: b.document(profile).toString("base64"), local: LOCAL, now: NOW };
    } finally { host.close(); }
  });
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it.each([["prepared", ""], ["pending", "request"], ["completed", "response"], ["replay", "replay"]])(
    "continues through %s with only the expected operation", (stop, event) => {
      const input = JSON.stringify({ ...fixture, stop });
      const child = spawnSync(process.execPath, [
        "--import", new URL("./privateProfile.mjs", import.meta.url).href,
        fileURLToPath(new URL("./profileRestart.mjs", import.meta.url)),
      ], { input, encoding: "utf8" });
      expect(child.signal ?? child.status, child.stderr).toBe(stop === "replay" ? 0 : "SIGKILL");
      expect(child.stdout.trim()).toBe(event);
    });
});
