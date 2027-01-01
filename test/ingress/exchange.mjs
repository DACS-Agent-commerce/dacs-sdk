// CI copies this child into each installation. Only the two public messages cross between them.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

globalThis.fetch = () => assert.fail("unexpected network call");
const wire = await import("@kynesyslabs/dacs/wire");
const { canonicalize } = await import("@kynesyslabs/dacs/canonical");
const local = { endpoint: "https://rpc.peer.invalid/", transportAuthority: "test", connectionId: "exchange" };
const record = wire.TP1_APPROVED_IDENTITY_RECORD;
const binding = await wire.bindTp1Profile({
  record, local,
  readAuthority: scope => ({
    ...scope, provenance: "test", chainIdentity: record.chainIdentity,
    participants: scope.participants.map(claim => ({ claim, profile: binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })),
  }),
});
const { profile } = binding;
const now = Date.UTC(2026, 9, 18);
const publicEndpoint = "https://seller.peer.invalid";
const listingPin = { listingId: "peer", version: 1, contentHash: "c".repeat(64) };

function actor() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return {
    claim: "did:demos:agent:" + raw.toString("hex"),
    sign: bytes => sign(null, bytes, privateKey).toString("base64url"),
  };
}

async function make() {
  const buyer = actor();
  const seller = actor();
  const discovery = await wire.signDiscoveryDocument({
    format: "dacs-seller-discovery/v1", profile, seller: seller.claim, publicEndpoint,
    transport: ["dacs-seller-http/v1"], listings: [listingPin], capabilities: wire.TP1_CAPABILITIES,
    ready: true, issuedAt: now, expiresAt: now + 120_000,
  }, seller, binding, local);
  const payload = {
    version: "1", kind: "request", method: "POST", path: wire.DACS_SELLER_HTTP_PATHS.commitments,
    bodyHash: createHash("sha256").update("{}").digest("hex"), jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    buyer: buyer.claim, seller: seller.claim, listingPin, agreementHash: "a".repeat(64),
    nonce: Buffer.alloc(16).toString("base64url"), expiresAt: now + 30_000, profile,
  };
  const signature = buyer.sign(wire.wireEnvelopeSigningBytes(payload));
  const request = Buffer.from(canonicalize({ payload, signature }));
  await openRequest(request);
  writeFileSync("discovery.json", discovery);
  writeFileSync("request.json", request);
}

function openRequest(bytes) {
  return wire.openWireEnvelope(bytes.toString("base64url"), "request", { binding, local, purchaseProfile: null });
}

async function read(which, peer) {
  assert.equal(profile.revision === "TP-1", which === "base");
  const code = "tp1_profile_revision_unknown";
  const message = which === "base" ? code :
    code + ": The other side uses profile TP-1. Needed here: profile " + profile.revision + ".";
  const discovery = readFileSync(join(peer, "discovery.json"));
  const request = readFileSync(join(peer, "request.json"));
  const { seller } = JSON.parse(discovery).payload;
  const calls = { agreement: 0, send: 0, persist: 0, payment: 0 };
  const proof = wire.verifyEndpointProof(discovery, {
    binding, local, now, listing: { seller, publicEndpoint, listingPin },
    readListingEligibility: () => assert.fail("unexpected listing read"),
  });
  await assert.rejects(proof.then(() => { calls.send++; }), { code, message, status: 502 });
  await assert.rejects(openRequest(request).then(() => {
    calls.persist++;
    calls.agreement++;
    calls.payment++;
  }), { code, message, status: 409 });
  assert.deepEqual(calls, { agreement: 0, send: 0, persist: 0, payment: 0 });
}

if (process.argv[2] === "make") await make();
else await read(process.argv[2], process.argv[3]);
