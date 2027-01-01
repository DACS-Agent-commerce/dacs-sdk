import { DatabaseSync } from "node:sqlite";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";

export function commandHost({ createSellerEndpointProof, createDelegatedCommand, api, b, binding, document, listing,
  endpoint, local, now, validReceipt, unavailable, database = ":memory:", afterSave = () => {} }) {
  const { scope, session, x, delegation } = b;
  const db = new DatabaseSync(database);
  const claims = [], signatures = [];
  const held = { ...scope, agreementHash: x.agreementHash, contextScopeHash: "a".repeat(64) };
  const lease = { assertCurrent() {} };
  const state = { status: "live", claim: session.claim, scope: held, generation: 1, expiresAt: delegation.payload.expiresAt };
  const handle = {
    signDelegatedRequest({ request }) {
      signatures.push(request);
      return { signature: session.sign(api.wireEnvelopeSigningBytes(request)) };
    },
    registerSchema: (_, sql) => db.exec(sql),
    transaction(fn) {
      db.exec("BEGIN");
      const result = fn({ assertLease() {}, db, readSession: () => state });
      db.exec("COMMIT");
      if (database !== ":memory:") afterSave(db.prepare("SELECT state FROM delegated_command_requests").get()?.state);
      return result;
    },
  };
  const wire = { binding, ready: () => true, local: () => local, signer: x.seller, now: () => now,
    readCommitmentReceipt: validReceipt, continuationFor: () => b.evidence };
  const endpointProof = createSellerEndpointProof({ wire, listing, publicEndpoint: endpoint, handle, hostLease: lease,
    readDiscovery: async () => {
      if (unavailable()) throw new Error("discovery unavailable");
      return document;
    } });
  const { command } = createDelegatedCommand({
    handle, hostLease: lease, listing, endpointProof, now: wire.now, sessions: { state: () => state },
    capabilities: { requireDelegatedCapability: () => ({ jobId: scope.jobId, scope: { ...held, endpoint }, generation: 1 }) },
    sessionStore: { delegatedDigest: sha256Hex },
    rows: { payments: { path: api.DACS_SELLER_HTTP_PATHS.payments, rebuild: ({ payload }) => ({ agreementHash: x.agreementHash, wireBody: payload }) } },
  });
  const context = { binding, local, purchaseProfile: b.profile };
  const send = async ({ body: rawBody, beforeTransmit }) => {
    beforeTransmit();
    const body = JSON.parse(rawBody.toString());
    const answer = await command({ body, rawBody, wire, agent: {
      retainsPaymentWork: () => true, retainsPaymentClaim: (_, claim) => claim.txHash === "b".repeat(64),
      revalidateCompletedAnswer() {}, assertSettlementCredit() {},
      transportAgreementOf: () => x.agreement, withPaymentResume: (_, run) => run(),
    },
    async dispatchSellerCommand({ request, path }) {
      const opened = await api.openWireEnvelope(Buffer.from(canonicalize(request)).toString("base64url"), "request", context);
      if (path === api.DACS_SELLER_HTTP_PATHS.payments) claims.push(opened.payload);
      return { openedRequest: opened.payload, status: 200, text: canonicalize({ path }) };
    },
    signCommandAnswer: ({ openedRequest, status, text }) =>
      api.signWireResponse(openedRequest, status, text, { ...context, signer: x.seller, now }),
    });
    return { status: answer.status, headers: { [api.DACS_SELLER_HTTP_HEADER]: answer.peerHeader,
      "x-dacs-derived-request": answer.derivedHeader }, body: Buffer.from(answer.text) };
  };
  const input = (route) => {
    const requestId = "test-" + route.split("/").at(-1);
    const outer = { requestId, capability: "test", delegation, scope: { ...held, route, expiresAt: state.expiresAt },
      body: { jobId: scope.jobId, route, payload: route === api.DACS_SELLER_HTTP_PATHS.payments ? { txHash: "b".repeat(64) } : {} } };
    const bodyHash = sha256Hex(canonicalize(outer));
    return { body: { ...outer, bodyHash }, expected: { delegation, request: { ...held, method: "POST", path: route,
      route, requestId, bodyHash, wireBodyHash: null, generation: 1, nonce: null, expiresAt: null } } };
  };
  return { send, input, claims, signatures, close: () => db.close() };
}
