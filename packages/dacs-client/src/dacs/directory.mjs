// Community DACS Directory client. Results are discovery hints only; nothing
// here is treated as chain authority.
//
// Discovery wire contract: https://github.com/DACS-Agent-commerce/Community/tree/
// 074f040e2165fb581000fb60c53c65530d6e29d6/reference-implementations/dacs-directory
// app/api/dacs/listings/route.ts and src/catalog/types.ts. Bounded-origin
// transport is local policy, with no historical demo authority claim.
//
// A row is read as the Directory's row contract defines it: the required
// top-level row members are present, `status` is `active` or `revoked`, a
// `revocation` object is present exactly when the row is revoked,
// `transactionReadiness` is `{disposition: "unassessed", reason}` and
// `catalogObservedAt` is an integer. A row that does not match is refused,
// never repaired, and no legacy field is read in its place. For a two-sided buyer a
// row or a page that names a source of trust is refused too: only the buyer's own
// settings name one. No reader ever passes such a name on.
import { isDeepStrictEqual } from 'node:util';
import { encodeAddressSegment } from '@kynesyslabs/dacs/canonical';
import * as listing from '@kynesyslabs/dacs/listing/read-only';
import { fetchBoundedJson, OutboundError } from '../util/http.mjs';
import { SIMULATION_HEADER, isRecord } from './chain.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const LOCATOR = /^stor-[0-9a-f]{40}$/;
/** A Listing id the Directory accepts: 1 to 128 URL-safe characters, not only dots. */
export const LISTING_ID = /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/;
/** A canonical seller claim: did:demos:agent: and 64 lowercase hex. */
export const CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
const CURSOR = /^\d{1,9}$/;

const MIN_PAGE_LIMIT = 1;
const MAX_PAGE_LIMIT = 50;
// A lookup reads at most this many pages of MAX_PAGE_LIMIT rows. With a cursor
// still present after the last one, the scan did not reach the end of the list.
const MAX_SCAN_PAGES = 5;
const MAX_MEMBER_NAME = 64;
// What a refusal says in place of such a name, so that it never repeats the Directory's text.
const AUTHORITY_MEMBER = 'authority-member';
// For a two-sided buyer a price is an amount of at most this many characters. A longer one is left out, because a shortened
// price is a different price, and the list says so in its place. Any other list keeps the first 64 characters, as in Phase 0.
const MAX_PRICE_LENGTH = 78;
const PRICE_LEFT_OUT = `not shown: the price is longer than ${MAX_PRICE_LENGTH} characters`;
const REVOCATION_MEMBERS = ['sellerPrimaryClaim', 'listingId', 'listingVersion', 'listingContentHash', 'logicalAddress', 'markerAnchor', 'markerContentHash'];
const MARKER_ANCHOR_MEMBERS = ['kind', 'locator'];

/** Codes (on an `invalid` OutboundError) for a Directory answer that breaks the row or list contract. */
export const DIRECTORY_CONTRACT_CODES = Object.freeze([
  'directory_row_ambiguous',
  'directory_row_malformed',
  'directory_scan_incomplete',
  'directory_scan_unconfirmed',
  'directory_cursor_invalid',
  'directory_page_oversized',
]);

function contractError(code, message, member) {
  const error = new OutboundError('invalid', message);
  error.code = code;
  if (member !== undefined) error.member = member;
  return error;
}

function str(value, max = 2000) {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function shownPrice(value) {
  return typeof value === 'string' && value.length > MAX_PRICE_LENGTH ? PRICE_LEFT_OUT : str(value);
}

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

// The names of settings for a source of trust, compared without case, `-` and `_`.
const plainName = (name) => name.replace(/[-_]/g, '').toLowerCase();
const AUTHORITY_NAMES = new Set([
  'trustedNode', 'trustedBlock', 'trustRoot', 'trustRoots', 'trustSource',
].map(plainName));

// Whether a member of `value`, at any depth, has such a name. Only member names count, never text.
// The client and the seller package each hold this list and function; test/fixtures/directory-authority-names.json tests both.
function namesAuthority(value) {
  const open = [value];
  while (open.length > 0) {
    const next = open.pop();
    if (next === null || typeof next !== 'object') continue;
    for (const [name, member] of Object.entries(next)) {
      if (AUTHORITY_NAMES.has(plainName(name))) return true;
      open.push(member);
    }
  }
  return false;
}

/**
 * Epoch milliseconds from a Directory observation time. This is the reader's
 * policy, stricter than the schema's `integer`: only a non-negative safe
 * integer is accepted, and a date string is not. Returns undefined otherwise.
 */
export function normalizeCatalogObservedAt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const extraMember = (record, allowed) => Object.keys(record).find((name) => !allowed.includes(name));

// The first member of a revoked row's `revocation` that breaks the contract,
// or null. It must have exactly its seven members, and name this row's
// Listing: claim, id, version, content hash and the dacs1-revoked address.
function revocationProblem(revocation, row) {
  if (!isRecord(revocation)) return 'revocation';
  const extra = extraMember(revocation, REVOCATION_MEMBERS);
  if (extra !== undefined) return `revocation.${extra.slice(0, MAX_MEMBER_NAME)}`;
  const expected = {
    sellerPrimaryClaim: row.seller.primaryClaim,
    listingId: row.listingId,
    listingVersion: row.version,
    listingContentHash: row.contentHash,
    logicalAddress: `dacs1-revoked:${encodeAddressSegment(row.seller.primaryClaim)}:${row.listingId}:v${row.version}`,
  };
  const wrong = Object.keys(expected).find((name) => revocation[name] !== expected[name]);
  if (wrong !== undefined) return `revocation.${wrong}`;
  if (!isRecord(revocation.markerAnchor)) return 'revocation.markerAnchor';
  const anchorExtra = extraMember(revocation.markerAnchor, MARKER_ANCHOR_MEMBERS);
  if (anchorExtra !== undefined) return `revocation.markerAnchor.${anchorExtra.slice(0, MAX_MEMBER_NAME)}`;
  if (listing.isRevocationBinding(revocation)) return null;
  return HEX64.test(revocation.markerContentHash) ? 'revocation.markerAnchor' : 'revocation.markerContentHash';
}

const readinessIsUnassessed = (readiness) => isRecord(readiness)
  && Object.keys(readiness).length === 2
  && readiness.disposition === 'unassessed'
  && typeof readiness.reason === 'string'
  && readiness.reason.length > 0;

// The member of `raw` that breaks the row contract, or null.
function rowProblem(raw, twoSided) {
  if (twoSided && namesAuthority(raw)) return AUTHORITY_MEMBER;
  if (!matches(LISTING_ID, raw.listingId)) return 'listingId';
  if (!Number.isSafeInteger(raw.version) || raw.version < 1) return 'version';
  if (!matches(HEX64, raw.contentHash)) return 'contentHash';
  if (raw.anchor?.kind !== 'storage-program' || !matches(LOCATOR, raw.anchor.locator)) return 'anchor';
  if (!matches(CLAIM, raw.seller?.primaryClaim)) return 'seller.primaryClaim';
  if (!isRecord(raw.offering)) return 'offering';
  if (!isRecord(raw.pricing)) return 'pricing';
  if (raw.status !== 'active' && raw.status !== 'revoked') return 'status';
  // Presence decides for an active row: `revocation: null` is still a violation.
  if (raw.status === 'active' && Object.hasOwn(raw, 'revocation')) return 'revocation';
  if (raw.status === 'revoked') {
    const problem = revocationProblem(raw.revocation, raw);
    if (problem !== null) return problem;
  }
  if (!readinessIsUnassessed(raw.transactionReadiness)) return 'transactionReadiness';
  if (normalizeCatalogObservedAt(raw.catalogObservedAt) === undefined) return 'catalogObservedAt';
  return null;
}

/**
 * Whitelist projection: only these fields ever reach the model, with lengths
 * capped, so a hostile directory cannot inject arbitrary payloads. With
 * `twoSided`, a price over its limit is replaced by a note that it is not shown. Returns
 * exactly one of `{summary}` or `{problem}`, where `problem` names the member
 * of the row that breaks the contract.
 */
function projectSummary(raw, twoSided) {
  if (!isRecord(raw)) return { problem: 'row' };
  const problem = rowProblem(raw, twoSided);
  if (problem !== null) return { problem };
  const { offering, pricing } = raw;
  return { summary: {
    listingId: raw.listingId,
    version: raw.version,
    contentHash: raw.contentHash,
    anchor: { kind: 'storage-program', locator: raw.anchor.locator },
    seller: { primaryClaim: raw.seller.primaryClaim, displayName: str(raw.seller.displayName, 200) },
    title: str(offering.title, 200) ?? '',
    description: str(offering.description, 2000),
    category: str(offering.category, 64),
    tags: Array.isArray(offering.tags) ? offering.tags.filter((t) => typeof t === 'string').slice(0, 16).map((t) => t.slice(0, 32)) : [],
    rails: Array.isArray(offering.rails) ? offering.rails.filter((t) => typeof t === 'string').slice(0, 8) : [],
    pricingHint: {
      kind: str(pricing.kind, 32),
      priceHint: twoSided ? shownPrice(pricing.priceHint) : str(pricing.priceHint, 64),
      currency: str(pricing.currency, 16),
      unit: str(pricing.unit, 32),
    },
    publicEndpoint: str(raw.publicEndpoint, 512),
    artifactProfile: str(raw.artifactProfile, 64),
    status: raw.status,
    ...(raw.status === 'revoked' ? { revocation: { ...raw.revocation, markerAnchor: { ...raw.revocation.markerAnchor } } } : {}),
    catalogObservedAt: raw.catalogObservedAt,
  } };
}

// The one integer limit a page request sends: an integer, held to 1 to 50.
function pageLimit(limit) {
  if (!Number.isSafeInteger(limit)) throw new OutboundError('invalid', 'directory page limit must be an integer');
  return Math.min(Math.max(limit, MIN_PAGE_LIMIT), MAX_PAGE_LIMIT);
}

// A page's continuation cursor: absent means the end of the list; a present one must be well formed.
function pageCursor(body) {
  if (body.cursor === undefined) return undefined;
  if (!matches(CURSOR, body.cursor)) throw contractError('directory_cursor_invalid', 'directory page cursor is malformed');
  return body.cursor;
}

// The summary of a row a lookup matched, or a directory_row_malformed error naming the broken member.
function summaryOf(raw, twoSided) {
  const { summary, problem } = projectSummary(raw, twoSided);
  if (!summary) throw contractError('directory_row_malformed', `directory row is malformed at ${problem}`, problem);
  return summary;
}

const sameCoordinates = (raw, { listingId, version, seller }) =>
  isRecord(raw) && raw.listingId === listingId && raw.version === version && raw.seller?.primaryClaim === seller;

/**
 * A Directory client for `origin`. `maxBytes` bounds a listings page and
 * `detailMaxBytes` a Listing detail, both after decompression; `timeoutMs`
 * bounds each request. `twoSided: true` adds the row and price rules of a
 * two-sided buyer; without it the client reads as in Phase 0. One client can
 * serve both kinds of order: findSummary also takes `twoSided` for one lookup.
 */
export function createDirectoryClient({ origin, timeoutMs = 8000, maxBytes = 1_000_000, detailMaxBytes = 64 * 1024, fetchImpl = globalThis.fetch, twoSided = false }) {
  let simulated = false;
  // The generic TP-1 client receives its origin from the caller. A rig client is
  // confined to the same selected profile at construction and at each read.
  const rig = listing.selectedDirectoryPolicy();
  if (rig && !rig.directoryOrigins.includes(origin)) throw new OutboundError('invalid', 'directory origin not in rig profile');
  const observingFetch = async (input, init) => {
    if (listing.selectedDirectoryPolicy()?.hash !== rig?.hash) throw new OutboundError('invalid', 'directory profile changed');
    const response = await fetchImpl(input, init);
    if (response.headers.get(SIMULATION_HEADER)) simulated = true;
    return response;
  };
  const get = (path, max = maxBytes) =>
    fetchBoundedJson(`${origin}${path}`, { fetchImpl: observingFetch, timeoutMs, maxBytes: max, expectedOrigin: origin });

  // One bounded page: its raw rows (never more than the limit sent), its
  // continuation cursor and its total.
  async function readPage({ query, category, primaryClaim, limit, cursor }, strict = twoSided) {
    const sent = pageLimit(limit);
    const params = new URLSearchParams({ profile: 'dacs-v0.1', limit: String(sent) });
    if (query) params.set('q', query.slice(0, 200));
    if (category) params.set('category', category.slice(0, 64));
    if (primaryClaim) params.set('primaryClaim', primaryClaim);
    if (cursor) params.set('cursor', String(cursor).slice(0, 32));
    const body = await get(`/api/dacs/listings?${params}`);
    if (!body || !Array.isArray(body.listings)) throw new OutboundError('invalid', 'directory listings response is malformed');
    if (strict && namesAuthority({ ...body, listings: null })) throw Object.assign(new OutboundError('invalid', 'directory listings response is malformed'), { member: AUTHORITY_MEMBER });
    if (body.listings.length > sent) throw contractError('directory_page_oversized', `directory page holds ${body.listings.length} rows, more than the ${sent} requested`);
    return { rows: body.listings, cursor: pageCursor(body), total: Number.isSafeInteger(body.total) ? body.total : undefined };
  }

  /**
   * One page of listing summaries. Only rows that match the contract are
   * listed; every other row adds one to `rejected`. Throws OutboundError for an
   * unavailable, oversized or malformed answer, or a malformed cursor.
   */
  async function search({ query, category, primaryClaim, limit = 20, cursor } = {}) {
    const page = await readPage({ query, category, primaryClaim, limit, cursor });
    const listings = [];
    let rejected = 0;
    for (const raw of page.rows) {
      const { summary } = projectSummary(raw, twoSided);
      if (summary) listings.push(summary);
      else rejected += 1;
    }
    return { listings, rejected, cursor: page.cursor, total: page.total };
  }

  /**
   * The summary (anchor locator, catalog status) for one exact listing, or null
   * when a complete scan finds none. The scan reads at most five pages of 50
   * rows. It answers only at a valid end of the list (a page with no cursor)
   * within those pages, because the Directory has no exact-coordinates query
   * and a conflicting row could sit past the fifth page. Two identical valid active
   * rows give one summary. The verifier checks the shared observation time.
   * Throws OutboundError with a DIRECTORY_CONTRACT_CODES code for conflicting
   * rows, a third match, a malformed row, a repeated or malformed cursor, an
   * oversized page, a cursor still present after the fifth page with a match
   * found (directory_scan_unconfirmed), or with no match found
   * (directory_scan_incomplete).
   */
  async function findSummary(coordinates) {
    const strict = twoSided || coordinates.twoSided === true;
    const cursors = new Set();
    let match = null, repeated = false;
    let cursor;
    for (let pages = 0; pages < MAX_SCAN_PAGES; pages += 1) {
      const page = await readPage({ primaryClaim: coordinates.seller, limit: MAX_PAGE_LIMIT, cursor }, strict);
      for (const raw of page.rows.filter((row) => sameCoordinates(row, coordinates))) {
        if (!match) { match = raw; continue; }
        if (repeated || raw.status !== 'active' || rowProblem(raw, strict) || !isDeepStrictEqual(match, raw)) {
          throw contractError('directory_row_ambiguous', 'more than one directory row matches the listing coordinates');
        }
        repeated = true;
      }
      if (page.cursor === undefined) return match && summaryOf(match, strict);
      if (cursors.has(page.cursor)) throw contractError('directory_cursor_invalid', 'directory page cursor repeats an earlier cursor');
      cursors.add(page.cursor);
      cursor = page.cursor;
    }
    if (match) throw contractError('directory_scan_unconfirmed', `a matching directory row was found but the seller's rows after page ${MAX_SCAN_PAGES} were not read, so further matches cannot be ruled out`);
    throw contractError('directory_scan_incomplete', `directory scan has more pages after ${MAX_SCAN_PAGES}`);
  }

  async function getListingDetail({ listingId, version, seller }) {
    if (!LISTING_ID.test(listingId) || !Number.isSafeInteger(version) || !CLAIM.test(seller)) {
      throw new OutboundError('invalid', 'listing coordinates are malformed');
    }
    const params = new URLSearchParams({ seller });
    const body = await get(`/api/dacs/listings/${encodeURIComponent(listingId)}/${version}?${params}`, detailMaxBytes);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new OutboundError('invalid', 'directory listing detail is malformed');
    return body;
  }

  return {
    origin,
    get evidenceMode() {
      return simulated ? 'simulated-fixture' : 'public-directory-read';
    },
    search,
    findSummary,
    getListingDetail,
  };
}
