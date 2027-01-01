import { readFileSync, writeSync } from "node:fs";
import assert from "node:assert/strict";
import "./privateProfile.mjs";
import { canonicalize } from "@kynesyslabs/dacs/canonical";
const api = await import("@kynesyslabs/dacs/wire");
const { createSellerEndpointProof } = await import("../../packages/dacs-seller/src/dacs/seller-endpoint-proof.mjs");
const { createDelegatedCommand } = await import("../../packages/dacs-seller/src/dacs/seller-delegated-command.mjs");
import { commandHost } from "./profileCommand.mjs";

const { database, stop, saved, document, headers, local, now } = JSON.parse(readFileSync(0, "utf8"));
const { modules, ...profile } = saved.profile;
const binding = await api.bindTp1Profile({ record: api.TP1_APPROVED_IDENTITY_RECORD, local,
  readAuthority: (scope) => ({ local, chainIdentity: profile.chainIdentity, provenance: "test",
    sessionId: scope.sessionId, participants: scope.participants.map((claim) => ({ claim, profile, modules })) }) });
const mark = (event) => writeSync(1, event + "\n");
const signature = (event, envelope) => (bytes) => {
  assert.deepEqual(Buffer.from(bytes), api.wireEnvelopeSigningBytes(envelope.payload));
  mark(event);
  return Buffer.from(envelope.signature, "base64url");
};
const decode = (header) => JSON.parse(Buffer.from(header, "base64url").toString());
saved.session.sign = signature("request", decode(headers["x-dacs-derived-request"]).envelope);
saved.x.seller.sign = signature("response", decode(headers[api.DACS_SELLER_HTTP_HEADER]));
for (const name of Object.keys(saved.evidence)) saved.evidence[name] = Buffer.from(saved.evidence[name], "base64");
const host = commandHost({ createSellerEndpointProof, createDelegatedCommand, api, binding, b: saved, database,
  listing: saved.listing, document: Buffer.from(document, "base64"), endpoint: saved.listing.seller.publicEndpoint, local, now,
  validReceipt: Object.assign(() => "valid", { chainIdentity: profile.chainIdentity }), unavailable: () => false,
  afterSave(state) { if (state === stop) process.kill(process.pid, "SIGKILL"); } });
const answer = await host.send({ body: Buffer.from(canonicalize(host.input(api.DACS_SELLER_HTTP_PATHS.payments).body)), beforeTransmit() {} });
assert.deepEqual(answer.headers, headers);
assert.equal(host.claims.length, 0);
host.close();
mark("replay");
