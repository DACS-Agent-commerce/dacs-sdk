import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { contentHash, listingAddress, sha256Hex } from "@kynesyslabs/dacs";
import { TP1_APPROVED_IDENTITY_RECORD as approved } from "@kynesyslabs/dacs/wire";
import { QualificationRunError } from "../../scripts/qualification-mode-guard.mjs";
import { assertQualifiedNode } from "../../scripts/qualification-node-identity.mjs";
import { createNodePorts, createNodeRecordFixture, fixedClock } from "./fixtures/qualification-run-doubles.mjs";
import { deepFreeze } from "../../packages/dacs-client/src/util/deep-freeze.mjs";
import { OperationError } from "../../packages/dacs-client/src/client-errors.mjs";
import { driveCompletedPublicPurchase } from "../../packages/dacs-client/src/drive-completed-public-purchase.mjs";
import { installNoNetworkTrap } from "../../packages/dacs-seller/test/helpers/no-network-trap.mjs";
import { NOW, seller } from "../../packages/dacs-seller/test/helpers/protocol-fixture.mjs";
import { LISTING_ID, RPC_URL, completeConfig, publishedCreate, scriptedNode, signedListing } from "../../packages/dacs-seller/test/helpers/listing-publish-world.mjs";
import {
  LISTING_CODES, LISTING_ORIGIN_MAX_LENGTH, LISTING_READ_DEADLINE_MS, LISTING_RECEIPT_FUTURE_SKEW_MS,
  LISTING_RECEIPT_MAX_AGE_MS, LISTING_RECORD_MAX_BYTES, loadListingPorts, readVerifiedListing,
} from "../../scripts/qualification-listing.mjs";

const trap = installNoNetworkTrap();
test.after(() => {
  trap.restore();
  assert.deepEqual(trap.calls, []);
});
const config = completeConfig("sample");
const input = { listingId: LISTING_ID, publicOrigin: config.publicOrigin, pinnedIdentity: approved.chainIdentity };
const otherPin = input.pinnedIdentity.slice(0, -1) + (input.pinnedIdentity.endsWith("0") ? "1" : "0");
const env = { DACS_RELEASE_NODE_RPC_URL: RPC_URL, DACS_RELEASE_SELLER_CLAIM: seller.claim };
const logicalAddress = listingAddress(seller.claim, LISTING_ID, 2);
const hash = sha256Hex("published content");

function world() {
  const calls = [];
  const listing = { listingId: LISTING_ID, listingVersion: 2,
    seller: { identity: { presentedBy: seller.claim }, publicEndpoint: input.publicOrigin } };
  const history = { highest: { listing, logicalAddress } };
  const receipt = { contentHash: hash, observedAt: NOW, evidence: { blocks: [1, 2] } };
  const reader = {
    readPublishedListing({ signal, ...request }) {
      calls.push("read");
      assert.deepEqual(request, { logicalAddress, writer: seller.claim });
      assert.equal(signal.aborted, false);
      return { receipt };
    },
    close() { calls.push("close"); },
  };
  const ports = {
    env: { ...env },
    clock: { now() { calls.push("clock"); return NOW; } },
    fetchImpl() { calls.push("fetch"); assert.fail("unexpected fetch"); },
    seller: {
      approvedChainIdentity: approved.chainIdentity,
      addressForClaim(claim) {
        calls.push("claim");
        if (claim !== seller.claim) throw new Error("invalid claim");
        return seller.address;
      },
      createReader(options) {
        calls.push("create");
        assert.deepEqual(options, { endpoint: RPC_URL, fetchImpl: ports.fetchImpl });
        return reader;
      },
      openScanner(options) {
        calls.push("open");
        assert.deepEqual(options, { endpoint: RPC_URL });
        return scanOwnedListings;
      },
      scanHistory(options) {
        calls.push("scan");
        assert.deepEqual(options, { scanOwnedListings, owner: seller.address, claim: seller.claim, listingId: LISTING_ID });
        return history;
      },
      readback({ reader: boundReader, ...options }) {
        calls.push("readback");
        assert.deepEqual(options, { listing, logicalAddress, expectedReference: null, signedProjection: null });
        return boundReader.readPublishedListing({ logicalAddress, writer: seller.claim });
      },
    },
  };
  function scanOwnedListings() { assert.fail("the scan double needs no network"); }
  return { calls, listing, history, receipt, reader, ports, read: () => readVerifiedListing(input, ports) };
}

async function refused(promise, code, detail, cause) {
  let error;
  await assert.rejects(promise, failure => {
    assert.ok(failure instanceof QualificationRunError, failure.stack);
    assert.equal(failure.code, code);
    assert.equal(failure.detail, detail);
    if (cause !== undefined) assert.equal(failure.cause, cause);
    error = failure;
    return true;
  });
  return error;
}

function checkFrozen(value) {
  if (value === null || typeof value !== "object") return;
  assert.ok(Object.isFrozen(value));
  Object.values(value).forEach(checkFrozen);
}

test("the default loader loads every port with no network request", async () => {
  const ports = await loadListingPorts();
  assert.ok(Object.isFrozen(ports));
  const names = ["addressForClaim", "createReader", "openScanner", "readback", "scanHistory"];
  assert.deepEqual(Object.keys(ports).sort(), [...names, "approvedChainIdentity"].sort());
  for (const name of names) assert.equal(typeof ports[name], "function");
  assert.match(ports.approvedChainIdentity, /^[a-f0-9]{64}$/);
  assert.equal(ports.approvedChainIdentity, approved.chainIdentity);
  assert.deepEqual(trap.calls, []);
});

test("a verified Listing is returned as a frozen record with exactly the six keys", async () => {
  const { read, receipt, calls } = world();
  const result = await read();
  assert.deepEqual(result, { listingId: LISTING_ID, version: 2, seller: seller.claim, contentHash: hash, endpoint: input.publicOrigin,
    provenance: { source: "passive-listing-reader", logicalAddress, receipt } });
  assert.equal(Reflect.ownKeys(result).length, 6);
  checkFrozen(result);
  assert.deepEqual(calls, ["claim", "create", "open", "scan", "readback", "read", "clock", "close"]);
  assert.equal(new Set(LISTING_CODES).size, 12);
});

test("a repeat read reads again and returns an equal record without keeping anything", async () => {
  const { read, history, calls } = world();
  const first = await read(), highest = history.highest;
  history.highest = null;
  await refused(read(), "listing_not_found");
  history.highest = highest;
  const second = await read();
  assert.notEqual(first, second);
  assert.deepEqual(first, second);
  checkFrozen(first);
  checkFrozen(second);
  for (const step of ["create", "scan", "close"]) assert.equal(calls.filter(call => call === step).length, 3);
  assert.equal(calls.filter(call => call === "read").length, 2);
});

test("concurrent calls open and close independent readers", async () => {
  const left = world(), right = world();
  right.history.highest = null;
  const [result] = await Promise.all([left.read(), refused(right.read(), "listing_not_found")]);
  assert.equal(result.version, 2);
  for (const { calls } of [left, right]) {
    assert.deepEqual(calls.filter(call => ["create", "close"].includes(call)), ["create", "close"]);
  }
});

test("the record's provenance carries the reader's receipt unchanged", async () => {
  const { read, receipt } = world();
  const before = structuredClone(receipt);
  assert.deepEqual((await read()).provenance, { source: "passive-listing-reader", logicalAddress, receipt: before });
});

test("an unknown Listing id refuses and returns no record", async () => {
  const { history, read, calls } = world();
  history.highest = null;
  await refused(read(), "listing_not_found");
  assert.ok(!calls.includes("readback"));
});

test("a Listing from another seller than the release seller claim is refused", async () => {
  const { listing, read, calls } = world();
  listing.seller.identity.presentedBy = "another seller";
  await refused(read(), "listing_seller_mismatch");
  assert.ok(calls.includes("readback"));
});

test("a Listing whose public endpoint differs from the public origin is refused", async () => {
  for (const endpoint of ["https://different.example", input.publicOrigin + "/path", input.publicOrigin + "/"]) {
    const { listing, read, calls } = world();
    listing.seller.publicEndpoint = endpoint;
    await refused(read(), "listing_endpoint_mismatch");
    assert.ok(calls.includes("readback"));
  }
});

test("a pin other than the approved chain identity refuses before any node read", async () => {
  const { ports, calls } = world();
  await refused(readVerifiedListing({ ...input, pinnedIdentity: otherPin }, ports), "listing_identity_mismatch");
  assert.deepEqual(calls, []);
});

const unconfirmed = detail => Object.assign(new Error("unconfirmed"), { code: "listing_publication_unconfirmed", detail });

test("a read the readback does not authenticate is refused with its cause", async () => {
  for (const detail of ["absent", "not-final", "mismatch", "listing-invalid", "reference-differs"]) {
    const { ports, read } = world(), cause = unconfirmed(detail);
    ports.seller.readback = () => { throw cause; };
    await refused(read(), "listing_read_unverified", detail, cause);
  }
});

test("a node that cannot be read is refused as unavailable and keeps its cause", async t => {
  for (const [step, cause] of [
    ["scanHistory", Object.assign(new Error("scan"), { code: "listing_publication_unresolved", detail: "history-unavailable" })],
    ["readback", unconfirmed("read-failed")], ["readback", unconfirmed("unknown")], ["readback", new Error("unexpected")],
  ]) {
    const { ports, read } = world();
    ports.seller[step] = () => { throw cause; };
    await refused(read(), "listing_read_unavailable", step === "scanHistory" ? "history" : "read", cause);
  }
  const { DEMOS_SR2_REPLY_BYTES } = await import("../../packages/dacs-seller/src/dacs/demos-sr2-adapter.mjs");
  const node = publishedHistory(t);
  await node.read();
  node.readerCalls.length = 0;
  node.padTransaction = DEMOS_SR2_REPLY_BYTES + 1;
  let error = await refused(node.read(), "listing_read_unavailable", "read");
  while (error.cause) error = error.cause;
  assert.match(error.message, /response exceeds byte limit/);
  const calls = node.readerCalls, tx = calls.indexOf("getTxByHash");
  assert.ok(tx > 0 && calls.slice(0, tx).includes("getBlockByNumber"));
  assert.equal(calls.filter(call => call === "getTxByHash").length, 1);
  assert.ok(!calls.slice(tx + 1).some(call => call.startsWith("GET /storage-program/")));
});

test("a receipt older than the age limit or later than the skew limit is refused", async () => {
  assert.equal(LISTING_RECEIPT_MAX_AGE_MS, 60_000);
  assert.equal(LISTING_RECEIPT_FUTURE_SKEW_MS, 5_000);
  for (const age of [60_000, -5_000, 60_001, -5_001, 0.5, NaN]) {
    const { receipt, read } = world();
    receipt.observedAt -= age;
    if ([60_000, -5_000].includes(age)) assert.equal((await read()).version, 2);
    else await refused(read(), "listing_read_stale");
  }
});

test("a record over the size limit is refused and a record at the limit is returned whole", async () => {
  assert.equal(LISTING_RECORD_MAX_BYTES, 12_288);
  for (const extra of [0, 1]) {
    const { receipt, read } = world();
    receipt.padding = "é";
    const baseline = await read();
    const padded = world();
    padded.receipt.padding = "é" + " ".repeat(LISTING_RECORD_MAX_BYTES - Buffer.byteLength(JSON.stringify(baseline)) + extra);
    if (extra) await refused(padded.read(), "listing_record_too_large");
    else {
      const result = await padded.read(), json = JSON.stringify(result);
      assert.equal(Buffer.byteLength(json), LISTING_RECORD_MAX_BYTES);
      assert.deepEqual(JSON.parse(json), result);
    }
  }
});

test("a mismatched id, invalid version or malformed receipt hash names the invalid member", async () => {
  for (const [key, value] of [["listingId", "other"], ...["2", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(n => ["version", n]),
    ["contentHash", hash.toUpperCase()], ["contentHash", hash.slice(1)], ["contentHash", null]]) {
    const { listing, receipt, read } = world();
    if (key === "contentHash") receipt.contentHash = value;
    else if (key === "version") listing.listingVersion = value;
    else listing.listingId = value;
    await refused(read(), "listing_record_invalid", key);
  }
});

function heldAnswer() {
  let release;
  const answer = new Promise(resolve => { release = resolve; });
  return { answer, release };
}

test("a scan still running at the deadline is refused at once, closes the reader and a late scan starts no read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal(LISTING_READ_DEADLINE_MS, 30_000);
  const { ports, read, calls, history } = world(), scan = heldAnswer();
  ports.seller.scanHistory = () => { calls.push("scan"); return scan.answer; };
  const pending = refused(read(), "listing_read_timeout");
  await nextTurn();
  assert.equal(calls.at(-1), "scan");
  t.mock.timers.tick(30_000);
  await pending;
  assert.equal(calls.at(-1), "close");
  scan.release(history);
  await nextTurn();
  assert.deepEqual(calls, ["claim", "create", "open", "scan", "close"]);
});

test("a reader read still running at the deadline is aborted, refused and a late answer builds no record", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { reader, read, calls, receipt } = world(), held = heldAnswer();
  let signal;
  reader.readPublishedListing = options => {
    signal = options.signal;
    calls.push("read");
    return held.answer;
  };
  const pending = refused(read(), "listing_read_timeout");
  await nextTurn();
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(30_000);
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal(calls.at(-1), "close");
  held.release({ receipt });
  await nextTurn();
  assert.deepEqual(calls, ["claim", "create", "open", "scan", "readback", "read", "close"]);
});

test("the reader is closed after a success, after each refusal and when its construction fails", async () => {
  for (const [step, code, detail] of [
    ["success"], ["scanHistory", "listing_read_unavailable", "history"], ["readback", "listing_read_unverified", "absent"],
    ["createReader", "listing_source_invalid", "node"], ["close", "listing_read_unavailable", "close"],
  ]) {
    const { ports, reader, read, calls } = world(), cause = unconfirmed("absent");
    if (step === "close") reader.close = () => { calls.push("close"); throw cause; };
    else if (step !== "success") ports.seller[step] = () => { throw cause; };
    if (code) await refused(read(), code, detail, cause);
    else await read();
    assert.equal(calls.filter(call => call === "close").length, step === "createReader" ? 0 : 1);
  }
  const { ports, calls } = world();
  await refused(readVerifiedListing({ ...input, pinnedIdentity: otherPin }, ports), "listing_identity_mismatch");
  assert.deepEqual(calls, []);
});

test("malformed arguments refuse before any port is used", async () => {
  assert.equal(LISTING_ORIGIN_MAX_LENGTH, 256);
  const { ports, calls } = world();
  for (const invalid of [null, 1, {}, { listingId: LISTING_ID, publicOrigin: input.publicOrigin }, { ...input, extra: true },
    { ...input, [Symbol("extra")]: 1 }]) {
    await refused(readVerifiedListing(invalid, ports), "listing_input_invalid", "arguments");
  }
  const origin = "https://" + "a".repeat(248);
  for (const [key, values] of Object.entries({
    listingId: ["", "a".repeat(129), ".", "..", "a b", "a/b", "a:b", "a%b", "é", 2],
    publicOrigin: ["http://seller.example", "https://seller.example/path", "https://seller.example/", "https://seller.example:443",
      "https://seller.example?x", "https://seller.example#f", "not a URL", origin + "a"],
    pinnedIdentity: [input.pinnedIdentity.toUpperCase(), input.pinnedIdentity.slice(1)],
  })) {
    for (const value of values) await refused(readVerifiedListing({ ...input, [key]: value }, ports), "listing_input_invalid", key);
  }
  for (const listingId of ["a".repeat(128), "a", "a.b~c-_1"]) {
    await refused(readVerifiedListing({ listingId, publicOrigin: origin, pinnedIdentity: otherPin }, ports), "listing_identity_mismatch");
  }
  assert.deepEqual(calls, []);
});

test("a missing or malformed node address or seller claim refuses before any read", async () => {
  for (const [key, values] of Object.entries({
    DACS_RELEASE_NODE_RPC_URL: [" " + RPC_URL, "http://rpc.example/path", "http://u:p@rpc.example/", "http://rpc.example/?x",
      "https://rpc.example", "https://RPC.example/", RPC_URL + "#fragment"],
    DACS_RELEASE_SELLER_CLAIM: [" " + seller.claim, "unrecognized-claim"],
  })) {
    for (const value of [undefined, "", 42, ...values]) {
      const { ports, read, calls } = world();
      ports.env[key] = value;
      const error = await refused(read(), "listing_source_invalid", key.endsWith("URL") ? "node" : "seller");
      if (value === "unrecognized-claim") assert.equal(error.cause.message, "invalid claim");
      if (value) assert.ok(!error.message.includes(value));
      assert.ok(calls.every(call => call === "claim"));
    }
  }
});

// Prefix search returns both addresses. Each program needs its own native body.
function publishedHistory(t, endpoint = RPC_URL, pinnedIdentity = approved.chainIdentity) {
  const v1 = publishedCreate(signedListing(config).listing);
  const v2 = publishedCreate(signedListing(config, { version: 2 }).listing);
  function historyNode(latest) {
    const node = scriptedNode(latest);
    node.scanRows = [...v1.rows, ...latest.rows];
    node.answer = message => message === `GET /storage-program/${v1.native.storageAddress}` ? Response.json(v1.native) : undefined;
    return node;
  }
  const reader = historyNode(v2), urls = [], readerCalls = [];
  let scanner = reader;
  t.mock.method(globalThis, "fetch", (url, init) => {
    urls.push(String(url));
    return scanner.fetch(url, init);
  });
  async function fetchImpl(url, init) {
    urls.push(String(url));
    const message = init.body === undefined ? "GET " + new URL(url).pathname : JSON.parse(init.body).params[0].message;
    readerCalls.push(message);
    const response = await reader.fetch(url, init);
    if (message !== "getTxByHash" || !fixture.padTransaction) return response;
    const body = await response.text();
    const padded = body + " ".repeat(fixture.padTransaction - Buffer.byteLength(body));
    return new Response(padded, { headers: { "content-type": "application/json" } });
  }
  const fixture = {
    v1, v2, urls, readerCalls, calls: reader.calls,
    read: (root = endpoint) => readVerifiedListing({ ...input, pinnedIdentity },
      { env: { ...env, DACS_RELEASE_NODE_RPC_URL: root }, fetchImpl }),
    changeScan() {
      const altered = signedListing(config, { version: 2, listing: { title: "Another signed title" } });
      scanner = historyNode(publishedCreate(altered.listing));
    },
  };
  return fixture;
}

async function checkHistory(node, endpoint) {
  const result = await node.read();
  const expected = contentHash(node.v2.native.data);
  assert.equal(result.version, 2);
  assert.equal(result.seller, seller.claim);
  assert.equal(result.listingId, LISTING_ID);
  assert.equal(result.endpoint, input.publicOrigin);
  assert.equal(result.contentHash, expected);
  assert.equal(result.provenance.logicalAddress, node.v2.logicalAddress);
  assert.equal(result.provenance.receipt.contentHash, expected);
  for (const version of [node.v1, node.v2]) assert.ok(node.calls.includes("GET /storage-program/" + version.native.storageAddress));
  for (const url of node.urls) assert.ok(url.startsWith(endpoint), url);
  checkFrozen(result);
}

test("a published Listing on a scripted node is read and returned with its receipt", async t => {
  await checkHistory(publishedHistory(t), RPC_URL);
});

test("a scanned Listing that differs from the Listing the node confirms is refused", async t => {
  const node = publishedHistory(t);
  await checkHistory(node, RPC_URL);
  node.changeScan();
  await refused(node.read(), "listing_read_unverified", "mismatch");
});

test("the read sends only node read requests and nothing to the seller or a directory", async t => {
  const node = publishedHistory(t);
  await node.read();
  assert.ok(node.urls.length > 0);
  assert.equal(node.calls.length, node.urls.length);
  for (const url of node.urls) assert.equal(new URL(url).origin, new URL(RPC_URL).origin);
  const allowed = ["getChainIdentity", "getBlockByNumber", "getNetworkInfo", "searchStoragePrograms", "getTransactionHistory", "getTxByHash",
    "getTransactionStatus", ...[node.v1, node.v2].map(version => "GET /storage-program/" + version.native.storageAddress)];
  for (const message of node.calls) assert.ok(allowed.includes(message), message);
});

test("a record with one changed field is refused by the driver's start check and the unchanged record is not", async () => {
  const record = await world().read(), snapshot = structuredClone(record);
  const calls = [], reached = new Error("prepare reached");
  const unexpected = name => () => { calls.push(name); assert.fail(name); };
  const methods = ["portalOperation", "portalEvidence", "agreementIdentity", "agreementDelegation", "agreementPlan", "agreementSubmit",
    "issueApprovalChallenge", "approve", "prepareHandoff", "nativePaymentLane", "reportWalletResult", "protocolRecheck", "verifyDeal",
    "agreementBeginRequest", "agreementBeginAccept", "agreementIdentityAccept", "agreementContextAccept"];
  const purchaseService = Object.fromEntries(methods.map(name => [name, unexpected(name)]));
  purchaseService.prepare = async options => { calls.push(["prepare", options]); throw reached; };
  const drive = listing => driveCompletedPublicPurchase({
    listing, sellerOrigin: record.endpoint, purchaseService, accountId: "account-1",
    protocolPurchases: { agreementContextCapabilityAvailable: true, observeReportedPayment: unexpected("observe") },
    wallet: { request: unexpected("request"), getPublicAccount() { calls.push("account"); return { address: seller.address }; } },
    chain: { network: approved.network, pinnedIdentity: approved.chainIdentity },
    handoffTokenFor: unexpected("handoff"), authorizePaidSend: unexpected("authorize"),
  });
  await assert.rejects(drive(record), error => error === reached);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], "account");
  const [name, prepared] = calls[1];
  assert.equal(name, "prepare");
  assert.equal(prepared.listingId, record.listingId);
  assert.equal(prepared.seller, record.seller);
  assert.ok(Number.isSafeInteger(prepared.version) && Object.is(prepared.version, record.version));
  checkFrozen(record);
  assert.deepEqual(record, snapshot);
  for (const change of [{ contentHash: "bad" }, { endpoint: "https://other.example" }, { extra: true }, null,
    ...[String(record.version), 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(version => ({ version }))]) {
    calls.length = 0;
    const copy = Object.assign(structuredClone(record), change);
    if (change === null) delete copy.provenance;
    await assert.rejects(drive(deepFreeze(copy)), error => error instanceof OperationError && error.code === "listing_unverified");
    assert.deepEqual(calls, ["account"]);
  }
});

test("a qualified HTTP testnet node reaches a real Listing read", async t => {
  const endpoint = "http://rpc.example.invalid/";
  const { ports, events } = createNodePorts();
  const { reviewedEntry } = await assertQualifiedNode({ ...createNodeRecordFixture(), clock: fixedClock(100),
    env: { ...env, DACS_RELEASE_NODE_RPC_URL: endpoint } }, ports);
  assert.equal(events.find(event => event.name === "openDoctorNode").args[0].rpcUrl, endpoint);
  const node = publishedHistory(t, endpoint, reviewedEntry.chainIdentity);
  await refused(node.read(endpoint + "path"), "listing_source_invalid", "node");
  assert.deepEqual(node.urls, []);
  await checkHistory(node, endpoint);
  node.urls.length = 0;
  assert.equal((await node.read(RPC_URL)).version, 2);
  for (const url of node.urls) assert.ok(url.startsWith(RPC_URL));
});
