import { canonicalNodeEndpoint, TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { LISTING_ID } from "../packages/dacs-client/src/dacs/directory.mjs";
import { isRecord } from "../packages/dacs-client/src/dacs/chain.mjs";
import { deepFreeze } from "../packages/dacs-client/src/util/deep-freeze.mjs";
import { QualificationRunError } from "./qualification-mode-guard.mjs";

/** Total time allowed for history and authenticated readback. */
export const LISTING_READ_DEADLINE_MS = 30_000;
/** Maximum elapsed time since the receipt was observed. */
export const LISTING_RECEIPT_MAX_AGE_MS = 60_000;
/** Maximum clock skew for a receipt ahead of the local clock. */
export const LISTING_RECEIPT_FUTURE_SKEW_MS = 5_000;
/** Maximum UTF-8 size of the complete record, including provenance. */
export const LISTING_RECORD_MAX_BYTES = 12 * 1024;
/** Maximum length of the seller's canonical HTTPS origin. */
export const LISTING_ORIGIN_MAX_LENGTH = 256;
/** Refusals returned by readVerifiedListing. */
export const LISTING_CODES = Object.freeze([
  "listing_input_invalid", "listing_identity_mismatch", "listing_source_invalid", "listing_not_found",
  "listing_read_unavailable", "listing_read_unverified", "listing_read_stale", "listing_read_timeout",
  "listing_seller_mismatch", "listing_endpoint_mismatch", "listing_record_invalid", "listing_record_too_large",
]);

const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const unverified = new Set(["absent", "not-final", "mismatch", "listing-invalid", "reference-differs"]);
const refusal = (code, detail, cause) => new QualificationRunError(code, code.replaceAll("_", " "), { detail, cause });

/** Load the frozen, read-only seller ports without opening a connection. Import errors reject the call. */
export async function loadListingPorts() {
  // The reader loads the node wallet before the scanner loads the chain SDK.
  const { createPassiveListingReader } = await import("../packages/dacs-seller/src/devnet-demo/passive-listing-reader.mjs");
  const { createListingHistoryScanner, scanListingHistory } = await import("../packages/dacs-seller/src/cli/listing-history-scan.mjs");
  const { authenticatedListingReadback } = await import("../packages/dacs-seller/src/devnet-demo/listing.mjs");
  const { addressForClaim } = await import("../packages/dacs-seller/src/dacs/demos-claims.mjs");
  return Object.freeze({ createReader: createPassiveListingReader, openScanner: createListingHistoryScanner,
    scanHistory: scanListingHistory, readback: authenticatedListingReadback, addressForClaim,
    approvedChainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity });
}

function isOrigin(value) {
  if (typeof value !== "string" || value.length > LISTING_ORIGIN_MAX_LENGTH || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.origin === value;
}

function checkInput(input) {
  const keys = ["listingId", "publicOrigin", "pinnedIdentity"];
  if (!isRecord(input) || Reflect.ownKeys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key)))
    throw refusal("listing_input_invalid", "arguments");
  if (typeof input.listingId !== "string" || !LISTING_ID.test(input.listingId)) throw refusal("listing_input_invalid", "listingId");
  if (!isOrigin(input.publicOrigin)) throw refusal("listing_input_invalid", "publicOrigin");
  if (!isHash(input.pinnedIdentity)) throw refusal("listing_input_invalid", "pinnedIdentity");
}

function readSource(env, chainIdentity, seller) {
  const node = env.DACS_RELEASE_NODE_RPC_URL, claim = env.DACS_RELEASE_SELLER_CLAIM;
  if (!canonicalNodeEndpoint(node, { chainIdentity })) throw refusal("listing_source_invalid", "node");
  if (!claim || typeof claim !== "string" || claim !== claim.trim()) throw refusal("listing_source_invalid", "seller");
  try { return { node, claim, owner: seller.addressForClaim(claim) }; }
  catch (cause) { throw refusal("listing_source_invalid", "seller", cause); }
}

function verifiedRecord(input, claim, highest, receipt, clock) {
  const age = clock.now() - receipt.observedAt;
  if (!Number.isSafeInteger(receipt.observedAt) || age > LISTING_RECEIPT_MAX_AGE_MS || age < -LISTING_RECEIPT_FUTURE_SKEW_MS)
    throw refusal("listing_read_stale");
  const { listing, logicalAddress } = highest;
  const { listingId, listingVersion: version } = listing, { contentHash } = receipt;
  const seller = listing.seller.identity.presentedBy, endpoint = listing.seller.publicEndpoint;
  if (seller !== claim) throw refusal("listing_seller_mismatch");
  if (endpoint !== input.publicOrigin) throw refusal("listing_endpoint_mismatch");
  if (listingId !== input.listingId) throw refusal("listing_record_invalid", "listingId");
  if (!Number.isSafeInteger(version) || version < 1) throw refusal("listing_record_invalid", "version");
  if (!isHash(contentHash)) throw refusal("listing_record_invalid", "contentHash");
  const record = { listingId, version, seller, contentHash, endpoint,
    provenance: { source: "passive-listing-reader", logicalAddress, receipt } };
  if (Buffer.byteLength(JSON.stringify(record)) > LISTING_RECORD_MAX_BYTES) throw refusal("listing_record_too_large");
  return deepFreeze(record);
}

async function fromNode(stage, read) {
  try { return await read(); }
  catch (cause) {
    if (stage === "read" && cause?.code === "listing_publication_unconfirmed" && unverified.has(cause.detail))
      throw refusal("listing_read_unverified", cause.detail, cause);
    throw refusal("listing_read_unavailable", stage, cause);
  }
}

async function readLatest(input, seller, source, ports, signal) {
  const { node, claim, owner } = source;
  let reader;
  try { reader = seller.createReader({ endpoint: node, fetchImpl: ports.fetchImpl ?? globalThis.fetch }); }
  catch (cause) { throw refusal("listing_source_invalid", "node", cause); }
  let record;
  const close = () => {
    try { reader.close(); }
    catch (cause) { if (record) throw refusal("listing_read_unavailable", "close", cause); }
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    const { highest } = await fromNode("history", () => seller.scanHistory({
      scanOwnedListings: seller.openScanner({ endpoint: node }), owner, claim, listingId: input.listingId,
    }));
    // The scanner has no signal. A late scan cannot start a second read.
    signal.throwIfAborted();
    if (highest === null) throw refusal("listing_not_found");
    const boundReader = { readPublishedListing: read => reader.readPublishedListing({ ...read, signal }) };
    const { receipt } = await fromNode("read", () => seller.readback({ reader: boundReader,
      logicalAddress: highest.logicalAddress, listing: highest.listing, expectedReference: null, signedProjection: null }));
    signal.throwIfAborted();
    record = verifiedRecord(input, claim, highest, receipt, ports.clock ?? Date);
    return record;
  } finally {
    signal.removeEventListener("abort", close);
    if (!signal.aborted) close();
  }
}

/** Read the highest published Listing and return a frozen purchase record. Reject with QualificationRunError on refusal. */
export async function readVerifiedListing(input, ports = {}) {
  checkInput(input);
  const seller = ports.seller ?? await loadListingPorts();
  if (input.pinnedIdentity !== seller.approvedChainIdentity) throw refusal("listing_identity_mismatch");
  const source = readSource(ports.env ?? process.env, input.pinnedIdentity, seller);
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = refusal("listing_read_timeout");
      reject(error);
      controller.abort(error);
    }, LISTING_READ_DEADLINE_MS);
  });
  try { return await Promise.race([readLatest(input, seller, source, ports, controller.signal), deadline]); }
  finally { clearTimeout(timer); }
}
