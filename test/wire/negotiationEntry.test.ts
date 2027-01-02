import "./private/revision.js";
import { readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import * as wire from "../../src/wire/index.js";
import { buyerSide } from "./buyerFixture.js";
import { journalDirectory, reservationsIn } from "./requestJournalFixture.js";
import { ENDPOINT, JOB, LISTING, LOCAL, NOW, P, PIN, header, nonce, party, world, type World } from "./reservationFixture.js";

// The negotiation entry route is only mounted in the private phase-one wire build.
vi.mock("../../src/wire/revision.js", () => ({ phaseOneWire: true }));
vi.mock("@kynesyslabs/dacs/wire", async () => import("../../src/wire/index.js"));
// The shared fixture Listing names no access model, so only the seller's support check of it is answered here.
vi.mock("../../packages/dacs-seller/src/dacs/listing.mjs", async original => ({ ...await original<object>(), purchaseSupport: () => ({ supported: true }) }));
const proofModule ="../../packages/dacs-seller/src/dacs/seller-endpoint-proof.mjs";
const { createSellerEndpointProof } = await import(proofModule) as { createSellerEndpointProof: (options: object) => { signEnvelope: (call: object) => Promise<{ header: string }> } };

const ENTRY = "/dacs/v1/negotiations/entry";
const BODY = canonicalize({ jobId: JOB });
const OTHER = "01K7FZ8Q9W3V5T2R1N0M8K6J4J";

async function fixture(supplied?: World) {
  const x = supplied ?? await world();
  const challenge = {
    source: "dacs-chatgpt-plugin/operator-agreement-context/v1", wallet: `0x${x.buyer.key}`, jobId: JOB,
    buyer: x.buyer.claim, seller: x.seller.claim, listingPin: PIN, rail: { railId: "demos-native:DEM", railVersion: 1 }, payee: `0x${x.seller.key}`,
  };
  const contextScopeHash = sha256Hex(canonicalize({ ...challenge, buyerBundleHash: sha256Hex("bundle") }));
  const retained = { ...x.retained, agreementHash: contextScopeHash, accepted: true };
  const check: wire.PreAgreementCheck = {
    ...x.context, seller: x.seller.claim, listingPin: PIN, route: "entry", method: "POST", path: ENTRY,
    rawBody: Buffer.from(BODY), now: NOW, retained, ready: true, requireDelegation: true,
  };
  const request = (raw = BODY) => ({ ...x.request(ENTRY, nonce(), raw), agreementHash: contextScopeHash });
  const opened = await x.delegated(request());
  const admit = (overrides: Partial<wire.PreAgreementCheck> = {}, envelope = opened) =>
    wire.admitPreAgreementRequest(envelope, { ...check, ...overrides });
  return { x, challenge, retained, check, request, opened, admit };
}

function journal() {
  const directory = journalDirectory();
  const reopen = (clock = () => NOW) => wire.openWireRequestJournal(directory, { clock, leaseMs: 1000 });
  return { directory, reopen };
}

describe("negotiation entry", () => {
  it("uses only the exact signed POST target as a pre-Agreement effect", () => {
    expect(P.entry).toBe(ENTRY);
    expect(wire.findDacsSellerHttpRoute("POST", ENTRY)).toEqual({
      path: ENTRY, method: "POST", auth: "signed", effect: "effect", option: "context-route",
    });
    expect(wire.isPreAgreementRoute(ENTRY)).toBe(true);
    expect(wire.isReadRoute(ENTRY)).toBe(false);
    expect(wire.findDacsSellerHttpRoute("GET", ENTRY)).toBeNull();
    for (const path of [ENTRY + "/", ENTRY + "?x", ENTRY.replace("entry", "%65ntry"), ENTRY.toUpperCase()]) {
      expect(wire.findDacsSellerHttpRoute("POST", path)).toBeNull();
      expect(wire.isPreAgreementRoute(path)).toBe(false);
    }
  });

  it("binds the signed path to the served route and excludes ordinary admission", async () => {
    const { x, check, request, opened, admit } = await fixture();
    await expect(admit({ route: "context" })).rejects.toMatchObject({ code: "wire_input_invalid" });
    await expect(admit({}, await x.delegated({ ...request(), path: P.context }))).rejects.toMatchObject({ code: "wire_input_invalid" });
    await expect(admit({ path: P.context })).rejects.toMatchObject({ code: "peer_request_mismatch" });
    for (const ordinary of [wire.checkWireRequest, wire.authorizeWireRequest]) {
      await expect(ordinary(opened, check)).rejects.toMatchObject({ code: "wire_route_requires_preagreement" });
    }
  });

  it.each(["bytes", "sign", "verify"])("excludes entry from explicit CREATE resume at %s", async (step) => {
    const { x, request } = await fixture();
    const payload = request();
    const { buyer, seller, listingPin, jobId, agreementHash, profile, expiresAt } = payload;
    const proof: wire.ExplicitCreateResumePayload = {
      version: "1", kind: "explicit-create-resume", buyer, seller, listingPin, jobId, agreementHash, profile, expiresAt,
      path: ENTRY, requestHash: wire.wireRequestHash(payload), nonce: nonce(), operationId: "op", lane: "lane", hash: sha256Hex("create"),
    };
    if (step === "bytes") {
      expect(() => wire.explicitCreateResumeSigningBytes(proof)).toThrow("explicit_resume_invalid");
    } else if (step === "sign") {
      await expect(wire.signExplicitCreateResume(proof, { signer: x.buyer, binding: x.binding, local: LOCAL, now: NOW }))
        .rejects.toMatchObject({ code: "explicit_resume_invalid", status: 500 });
    } else {
      const signature = x.buyer.sign(Buffer.from(wire.DACS_SELLER_HTTP_DOMAINS.explicitCreateResume + canonicalize(proof)));
      const scope = { binding: x.binding, local: LOCAL, request: payload, delegation: null, time: NOW, ledger: wire.createExplicitResumeLedger() };
      await expect(wire.verifyExplicitCreateResume(header({ payload: proof, signature: signature.toString("base64url") }), scope))
        .rejects.toMatchObject({ code: "explicit_resume_invalid", status: 401 });
    }
  });

  it("admits exactly the authenticated job in the bounded body", async () => {
    const { x, request, admit } = await fixture();
    await expect(admit({ rawBody: Buffer.alloc(65537) })).rejects.toMatchObject({ code: "bad_json" });
    await expect(admit({ rawBody: Buffer.from(BODY + " ") })).rejects.toMatchObject({ code: "peer_request_mismatch" });
    for (const body of [{}, { jobId: JOB, accepted: true }, { jobId: OTHER }, { jobId: [JOB] }]) {
      const raw = canonicalize(body);
      await expect(admit({ rawBody: Buffer.from(raw) }, await x.delegated(request(raw)))).rejects.toMatchObject({ code: "bad_request", status: 400 });
    }
  });

  it("admits only a JSON object with unique names before comparing the body hash", async () => {
    const { x, request, admit } = await fixture();
    for (const raw of ["[]", "null", '"x"']) {
      const rawBody = Buffer.from(raw);
      await expect(admit({ rawBody })).rejects.toMatchObject({ code: "bad_request", status: 400 });
      await expect(admit({ rawBody }, await x.delegated(request(raw)))).rejects.toMatchObject({ code: "bad_request", status: 400 });
    }
    const duplicate = `{"jobId":"${JOB}","jobId":"${JOB}"}`;
    await expect(admit({ rawBody: Buffer.from(duplicate) }, await x.delegated(request(duplicate))))
      .rejects.toMatchObject({ code: "bad_json", status: 400 });
  });

  it("checks the retained job, parties, pin and full context hash even with an Agreement on file", async () => {
    const { x, challenge, retained, admit } = await fixture();
    for (const agreementHash of [sha256Hex(canonicalize(challenge)), x.agreementHash]) {
      await expect(admit({ retained: { ...retained, agreementHash } })).rejects.toMatchObject({ code: "peer_agreement_mismatch" });
    }
    await expect(admit({ retained: { ...retained, jobId: OTHER } })).rejects.toMatchObject({ code: "peer_job_mismatch" });
    await expect(admit({ retained: { ...retained, buyer: retained.seller } })).rejects.toMatchObject({ code: "peer_agreement_party_mismatch" });
    await expect(admit({ retained: { ...retained, seller: retained.buyer } })).rejects.toMatchObject({ code: "peer_agreement_party_mismatch" });
    await expect(admit({ listingPin: { ...PIN, version: 2 } })).rejects.toMatchObject({ code: "peer_listing_mismatch" });
    const missing = { ...x.retained, agreementHash: retained.agreementHash };
    for (const record of [missing, { ...retained, accepted: 1 }, { ...retained, allocated: true }]) {
      await expect(admit({ retained: record as typeof retained })).rejects.toMatchObject({ code: "seller_retained_agreement_required" });
    }
    await expect(admit()).rejects.toMatchObject({ code: "seller_replay_guard_required" });
  });

  it("requires live session authority through request expiry before journal lookup", async () => {
    const { x, request, admit } = await fixture();
    const direct = await wire.openWireEnvelope(x.direct(request()), "request", x.context);
    await expect(admit({}, direct)).rejects.toMatchObject({ code: "peer_delegation_required" });
    const long = await x.delegated({ ...request(), expiresAt: NOW + 60_001 });
    for (const now of [NOW + 1, NOW + 60_000]) {
      await expect(admit({ now }, long)).rejects.toMatchObject({ code: "peer_delegation_expired", status: 408 });
    }
  });

  it("admits direct entry on a ready host when delegation is optional and acceptance is false", async () => {
    const { x, request, check, retained } = await fixture();
    const direct = await wire.openWireEnvelope(x.direct(request()), "request", x.context);
    const optional = { ...check, retained: { ...retained, accepted: false }, requestJournal: journal().reopen() };
    delete optional.requireDelegation;
    for (const options of [optional, { ...optional, requireDelegation: false }]) {
      await expect(wire.admitPreAgreementRequest(direct, options)).resolves.toMatchObject({
        route: "entry", delegationExpiresAt: null, reserve: expect.any(Function),
      });
    }
  });

  async function drainingEntry() {
    const buyer = await buyerSide();
    const { x, retained, admit } = await fixture(buyer.x);
    const signer = party();
    const delegation = await wire.signSellerSessionDelegation({
      version: "1", kind: "seller-session-delegation", buyer: x.buyer.claim, seller: x.seller.claim, sessionPublicKey: signer.key,
      jobId: JOB, listingPin: PIN, profile: x.binding.profile, notBefore: NOW, expiresAt: NOW + 60_000,
    }, x.buyer, x.binding, LOCAL);
    const input = {
      signer, delegation, binding: x.binding, local: LOCAL, endpointProof: await buyer.proofAt(false), publicEndpoint: ENDPOINT,
      path: ENTRY, jobId: JOB, text: BODY, seller: x.seller.claim, now: NOW,
      job: { listingPin: PIN, agreementHash: retained.agreementHash, profile: x.binding.profile },
    };
    return { x, retained, admit, buyer, input, scope: { bodyHash: sha256Hex(BODY), kind: "next-stage" } };
  }

  it("signs retained entry while draining only for the matching route and body", async () => {
    const { buyer, input, scope } = await drainingEntry();
    await expect(wire.signWireRequest(input)).rejects.toMatchObject({ code: "seller_not_ready", status: 503 });
    for (const continuation of [buyer.mint(P.context, scope), buyer.mint(ENTRY, { ...scope, bodyHash: sha256Hex("{}") })]) {
      await expect(wire.signWireRequest({ ...input, continuation })).rejects.toMatchObject({ code: "continuation_capability_invalid" });
    }
    await expect(wire.signWireRequest({ ...input, continuation: buyer.mint(ENTRY, scope) }))
      .resolves.toMatchObject({ payload: { path: ENTRY, bodyHash: scope.bodyHash, agreementHash: input.job.agreementHash } });
  });

  it("admits a signed continuation while draining only for retained acceptance", async () => {
    const { x, retained, admit, buyer, input, scope } = await drainingEntry();
    const signed = await wire.signWireRequest({ ...input, continuation: buyer.mint(ENTRY, scope) });
    const opened = await wire.openWireEnvelope(signed.header, "request", x.context);
    const requestJournal = journal().reopen();
    await expect(admit({ requestJournal, ready: false, retained: { ...retained, accepted: false } }, opened))
      .rejects.toMatchObject({ code: "seller_not_ready" });
    const accepted = await admit({ requestJournal, ready: false }, opened);
    expect(accepted).toMatchObject({ route: "entry", body: { jobId: JOB }, delegationExpiresAt: NOW + 60_000 });
    expect(await accepted.reserve!()).toMatchObject({ state: "new" });
  });

  it("signs and answers the entry of the order that holds the seller's only place", async () => {
    const { buyer, retained, admit, input } = await drainingEntry();
    const { x } = buyer, places = new Map([[JOB, x.binding.profile]]), ready = () => places.size < 1;
    const sellerWire = { signer: x.seller, binding: x.binding, local: () => LOCAL, now: () => NOW, ready, range: null, tuple: (jobId: string) => places.get(jobId) ?? null };
    const proof = createSellerEndpointProof({ wire: sellerWire, listing: LISTING, publicEndpoint: ENDPOINT, readDiscovery: () => buyer.documentAt(ready()), hostLease: {},
      handle: { signDelegatedRequest: ({ request }: { request: wire.WireRequestPayload }) => ({ signature: input.signer.sign(wire.wireEnvelopeSigningBytes(request)) }) } });
    const request = { ...x.request(ENTRY, nonce(), BODY), agreementHash: retained.agreementHash };
    const { header: signed } = await proof.signEnvelope({ request, delegation: input.delegation, session: { claim: input.signer.claim, generation: 0, scope: { jobId: JOB } }, retry: false });
    const requestJournal = journal().reopen();
    const admitted = await admit({ requestJournal, ready: ready() }, await wire.openWireEnvelope(signed, "request", x.context));
    const effect = await admitted.reserve!(), outcome = { status: 200, text: "{}" };
    expect(effect).toMatchObject({ state: "new" });
    wire.completeWireEffect(requestJournal, effect, outcome);
    expect(wire.inspectWireOperation(requestJournal, request)).toMatchObject({ state: "completed", outcome });
  });

  it("requires host readiness and rechecks time at reservation after retained acceptance", async () => {
    const { x, retained, request, admit } = await fixture();
    const { directory, reopen } = journal();
    const requestJournal = reopen();
    await expect(admit({ requestJournal, route: "context" })).rejects.toMatchObject({ code: "wire_input_invalid" });
    await expect(admit({ requestJournal, retained: { ...retained, agreementHash: x.agreementHash } })).rejects.toMatchObject({ code: "peer_agreement_mismatch" });
    await expect(admit({ requestJournal, rawBody: Buffer.from("{}") }, await x.delegated(request("{}")))).rejects.toMatchObject({ code: "bad_request" });
    await expect(admit({ requestJournal, ready: undefined })).rejects.toMatchObject({ code: "seller_readiness_required" });
    await expect(admit({ requestJournal, ready: false, retained: { ...retained, accepted: false } })).rejects.toMatchObject({ code: "seller_not_ready", status: 503 });
    const admitted = await admit({ requestJournal, ready: false });
    expect(admitted).toMatchObject({ route: "entry", body: { jobId: JOB }, delegationExpiresAt: NOW + 60_000 });
    expect(Object.isFrozen(admitted.body)).toBe(true);
    expect(readdirSync(directory)).toEqual([]);
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 30_001);
    try {
      await expect(admitted.reserve!()).rejects.toMatchObject({ code: "peer_expired" });
    } finally { clock.mockRestore(); }
    expect(readdirSync(directory)).toEqual([]);
  });

  it("refuses reservation at the shared request and delegation expiry without a journal write", async () => {
    const { x, request, admit } = await fixture();
    const { directory, reopen } = journal();
    const expiresAt = NOW + 60_000;
    const opened = await x.delegated({ ...request(), expiresAt });
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const accepted = await admit({ requestJournal: reopen(), now: NOW + 30_000 }, opened);
      expect(accepted.delegationExpiresAt).toBe(expiresAt);
      clock.mockReturnValue(30_000);
      await expect(accepted.reserve!()).rejects.toMatchObject({ code: "peer_expired", status: 408 });
    } finally { clock.mockRestore(); }
    expect(readdirSync(directory)).toEqual([]);
  });

  it("rechecks authority before reserving entry and writes nothing after withdrawal", async () => {
    let withdrawn = false;
    const failure = new Error("authority withdrawn");
    const x: World = await world({ readAuthority: scope => {
      if (withdrawn) throw failure;
      return {
        local: scope.local, chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
        provenance: "test-only-independent-authority/v1", sessionId: scope.sessionId,
        participants: scope.participants.map(claim => ({ claim, profile: x.binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })),
      };
    } });
    const { admit } = await fixture(x);
    const { directory, reopen } = journal();
    const accepted = await admit({ requestJournal: reopen() });
    withdrawn = true;
    await expect(accepted.reserve!()).rejects.toBe(failure);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("reserves once across a restart before the nonce write and recovers after the attempt write", async () => {
    const { x, request, opened, admit } = await fixture();
    const { directory, reopen } = journal();
    const operationId = wire.wireOperationId(opened.payload);
    await admit({ requestJournal: reopen() });
    const restarted = reopen();
    expect(wire.inspectWireOperation(restarted, opened.payload)).toEqual({ state: "none" });
    expect(await (await admit({ requestJournal: restarted })).reserve!()).toMatchObject({ state: "new", operationId, attempt: 0 });
    expect(reservationsIn(directory)).toEqual([expect.objectContaining({
      operationId, binding: wire.wireOperationBinding(opened.payload), requestHash: wire.wireRequestHash(opened.payload),
    })]);
    const recovered = reopen(() => NOW + 1001);
    expect(wire.inspectWireOperation(recovered, opened.payload)).toMatchObject({ state: "pending", attempt: 0 });
    const retry = await admit({ requestJournal: recovered, now: NOW + 1001 }, await x.delegated(request()));
    const effect = await retry.reserve!();
    expect(effect).toMatchObject({ state: "recover", operationId, attempt: 1 });
    const outcome = { status: 409, text: '{ "error": "changed" }\n' };
    wire.completeWireEffect(recovered, effect, outcome);
    const fresh = await admit({ requestJournal: reopen(() => NOW + 1002), now: NOW + 1002 }, await x.delegated(request()));
    expect(await fresh.reserve!()).toEqual({ state: "completed", operationId, outcome });
  });

  it("keeps the nonce spent across interruption between the nonce and attempt writes", async () => {
    const { x, request, opened, admit } = await fixture();
    const { directory, reopen } = journal();
    const interrupted = reopen(() => { throw new Error("interrupted"); });
    await expect((await admit({ requestJournal: interrupted })).reserve!()).rejects.toThrow("interrupted");
    const restarted = reopen();
    expect(reservationsIn(directory)).toHaveLength(1);
    expect(wire.inspectWireOperation(restarted, opened.payload)).toEqual({ state: "none" });
    await expect((await admit({ requestJournal: restarted })).reserve!()).rejects.toMatchObject({ code: "peer_request_replayed" });
    const fresh = await admit({ requestJournal: restarted }, await x.delegated(request()));
    expect(await fresh.reserve!()).toMatchObject({ state: "new", attempt: 0 });
  });
});
