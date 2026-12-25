// What each child refuses before it writes anything, when one input of an otherwise good run is changed.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { renameSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { railSteward } from "../../../packages/dacs-seller/test/helpers/rail-authority-fixture.mjs";
import { connector } from "./fixture-loader.mjs";
import { SELLER_ORIGIN } from "./parties.mjs";
import { decideHold, sellerLedger } from "./seller-holds.mjs";

/** Nothing was asked, signed or sent. */
export async function assertUntouched(h, child) {
  const { transmissions } = await h.node.state(), signer = child.signer();
  assert.deepEqual({ signatures: signer?.signatures, transmissions, asked: h.asked() }, { signatures: 0, transmissions: 0, asked: [] });
}

/** Starts the seller with one change and returns its refusal line. */
export async function refusedKit(h, options) {
  const child = await h.startKit({ ...options, listen: false });
  const result = await Promise.race([child.finished, child.listening.then(() => { throw Error("kit_started"); })]), line = /^kit-refused (.+)$/m.exec(result.stderr);
  assert.ok(result.exitCode === 1 && line, h.describe(result));
  await assertUntouched(h, child);
  return JSON.parse(line[1]);
}

/** Every changed start is refused, and the unchanged seller then starts from the same directory. */
export async function assertStartRefusals(h) {
  const { seller, seamUrl } = h.kitInput;
  const stages = join(h.dataDirectory, "listing"), kept = stages + "-kept";
  const changes = {
    "guard off": { guard: "off" }, "no seam": { seam: false }, "another copy of the seam": { config: { seamUrl: seamUrl + "?copy" } }, "node not trusted": { trust: false },
    "other rail": { config: { railAuthority: { ...h.kitInput.railAuthority, stewardPublicKey: railSteward(randomBytes(32).toString("hex")).stewardPublicKey } } },
    "other price": { config: { seller: { ...seller, listing: { ...seller.listing, priceDem: "26" } } } },
    "other origin": { config: { seller: { ...seller, publicOrigin: "https://other.example.invalid" } } },
  };
  const found = {};
  for (const [name, options] of Object.entries(changes)) {
    const { code, entry, causes } = await refusedKit(h, options);
    found[name] = [code, entry ?? causes.at(-1)].filter(Boolean).join(" ");
  }
  renameSync(stages, kept);
  found["no published Listing"] = (await refusedKit(h, {})).code;
  renameSync(kept, stages);
  assert.deepEqual(found, {
    "guard off": "kit_operation_guard_off createSellerCapabilityFactory", "no seam": "fixture_seam_not_engaged", "another copy of the seam": "fixture_seam_not_engaged",
    "node not trusted": "listing_publication_unconfirmed DEPTH_ZERO_SELF_SIGNED_CERT",
    "other rail": "seller_capability_unavailable railAuthority.rail is not a RailDefinition signed by the steward (signature-invalid)",
    "other price": "seller_config_listing_mismatch", "other origin": "seller_config_listing_mismatch", "no published Listing": "seller_listing_unpublished" });
  await h.startKit();
}

/** The buyer's connector reports the job a request names before it opens the request, and sends nothing when that report fails. */
export async function assertConnectorReports() {
  class ConnectorError extends Error {}
  const events = [], server = createServer((request, response) => { events.push("request"); response.end("{}"); });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  let refuseReport = false;
  const control = async (name, value) => { events.push(name + ":" + value); if (refuseReport) throw Error("control refused"); };
  const { send } = connector({ sellerOrigin: SELLER_ORIGIN, kitUrl: "http://127.0.0.1:" + server.address().port, control }, ConnectorError);
  const call = async (path, body, origin = SELLER_ORIGIN) => {
    events.length = 0;
    await send({ origin, path, method: "POST", headers: {}, body: JSON.stringify(body), deadlineMs: 5000, maxResponseBytes: 1000, maxResponseHeaderBytes: 8000 });
    return [...events];
  };
  const context = "/dacs/v1/agreements/context", other = "/dacs/v1/payments", jobId = "J", scope = { jobId };
  try {
    for (const [path, body] of [[context + "/challenge", { scope }], [context, { scope, buyerIdentityBundle: {} }], [other, { transportIdentity: { jobId } }], [other, { jobId }],
      ["/dacs/v1/sessions/commands", { scope }]]) assert.deepEqual(await call(path, body), ["job:J", "request"], path);
    // A job outside its route's own place is not reported.
    for (const [path, body] of [[context, { jobId }], [other, { scope }], [other, {}]]) assert.deepEqual(await call(path, body), ["request"], path);
    await assert.rejects(call(other, { jobId }, "https://other.example.invalid"), ConnectorError);
    refuseReport = true;
    await assert.rejects(call(other, { jobId }), ConnectorError);
    assert.deepEqual(events, ["job:J"]);
  } finally { await new Promise(done => server.close(done)); }
}

/** The seller's operator says yes to one hold of a reported job, on its own bytes and for its own reason. */
export function assertHoldDecisions() {
  const ask = { attemptId: "a", jobId: "J", artifactKind: "FinalityCommitmentRecord", approvalHash: "h" };
  const hold = { decision: "rejected", approvalMode: "policy", attemptId: "a", policyReason: "cancellation-unknown", approvalHash: "h" };
  const decide = ({ asked = {}, held = {}, jobs = ["J"], ledger = [{ ...hold, ...held }], answered = [] }) => decideHold({ ...ask, ...asked }, { jobs: new Set(jobs), ledger, answered: new Set(answered) });
  assert.equal(decide({}), "approve");
  for (const change of [{ held: { policyReason: "write-fee-cap" } }, { held: { policyReason: "seller-record-missing" } }, { held: { approvalHash: "x" } }, { asked: { approvalHash: "x" } },
    { asked: { artifactKind: "SettlementEvidence" } }, { asked: { jobId: "K" } }, { jobs: [] }, { ledger: [] }, { answered: ["a"] }]) assert.equal(decide(change), "decline", JSON.stringify(change));
}

/** Runs the buyer against a seller whose first write cannot pass. No transaction may be signed or reach the node. Returns the seller's signature count and what both said. */
export async function firstWriteRefused(h, options) {
  const kit = await h.startKit(options), result = await h.runClient(), { transmissions } = await h.node.state();
  assert.notEqual(result.exitCode, 0, h.describe(result));
  assert.deepEqual({ transmissions, history: await h.history() }, { transmissions: 0, history: [] });
  const ended = await kit.stop();
  assert.deepEqual(h.signed(), [["kit", 0], ["client", 0]], "a transaction was signed");
  const row = sellerLedger(h.dataDirectory).at(-1);
  assert.ok(row, "the seller kept no hold: " + h.describe(result));
  return { signatures: kit.signer().signatures, answers: h.sellerAsked().map(ask => ask.decision), outcome: row.reason,
    writerCause: /"writerCause":"([a-z]+)"/.exec(ended.stdout + ended.stderr)?.[1] };
}
