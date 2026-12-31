// Start approval for the embedded wallet, off by default. Fixed purchases bind
// the draft and planned writes. A range binds only identity and delegation.
// Rebuild a range on reload from the retained unpriced view, Start record and
// original approval time. The private page clock gates each later action.

import { baseUnits } from '@kynesyslabs/dacs/canonical';
import { capture, MAX_INPUT_BYTES, signingBytes } from '@kynesyslabs/dacs/ingress/v1';
import { checkListing, CLOCK_SKEW_MS, DEM_RAIL, PAYMENT_SIGN_MIN_LEFT_MS, PURCHASE_PROFILE } from '../ingress/check.mjs';
import { OWN_NETWORK_NOTICE, PAGE_NETWORK, validatePageNetwork } from '../ingress/network.mjs';

export const INTENT_VERSION = 'dacs-chatgpt-plugin/start-intent/v1';
// Longest life of one approved intent; the server's own record expires too.
export const INTENT_MAX_TTL_MS = 10 * 60 * 1000;
const OS_PER_DEM = 1_000_000_000n;
// Per wallet write: storage fee, SDK gas and node fees together (the wallet fee
// policy bound of at most 4 DEM in fees per CREATE).
export const FEE_CEILING_PER_WRITE_OS = 4n * OS_PER_DEM;
const DAY_MS = 24 * 60 * 60 * 1000;
const PAYMENT_PHASE_INDEX = 2;

export const FIXTURE_PROFILE = 'dacs-chatgpt-plugin/fixed-price-pay-dem/v1';
export const OFFLINE_PROFILE = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';
export const DEVNET_SOURCE = 'devnet-agreement-transport/v1';
export const DEM_DELIVERY_CONTEXT = 'dacs-chatgpt-plugin/dem-delivery-context/v1';
const OPERATOR_CONTEXT = 'dacs-chatgpt-plugin/operator-agreement-context/v1';
const VET_NOT_PERFORMED = 'dacs-chatgpt-plugin/vet-not-performed/v1';
const PRESENTATION_SEPARATOR = 'dacs-bundle-presentation:v1:';
const AGREEMENT_SEPARATOR = 'dacs-payee-bound-agreement:v1:';
const FIXTURE_WRITE_PREFIX = 'dacs-chatgpt-plugin/fixture-sr2-write/v1:';
const SESSION_DELEGATION_PREFIX = 'dacs-chatgpt-plugin:seller-session-delegation:v1:';
export const DEVNET_CREATE_KIND = 'devnet-agreement-storage-create';
const BROKER_PURPOSE = 'offline-agreement-browser-session';
const BROKER_STATEMENT = 'Authenticate this linked wallet for one exact SIMULATED Agreement CREATE in this operation. This is not payment approval. The packaged wallet must separately show and approve the complete CREATE debit. No payment or completion is enabled.';
const BROKER_AUTHORIZATION = 'one immutable Agreement CREATE; no payment or completion';

const DID_PREFIX = 'did:demos:agent:';
const DID = /^did:demos:agent:[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const NETWORK = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const JOB = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const OS = /^[1-9][0-9]*$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/;
// Values the one dialog shows: one line each, no control, format or bidi
// characters, so server text cannot add or reorder lines.
const LISTING_ID = /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/; // the directory's Listing id
const ACCOUNT_ID = /^acct_[A-Za-z0-9_-]{1,64}$/;
const PURCHASE_ID = /^pur_[A-Za-z0-9_-]{1,64}$/;
// An absolute URI (urn: or https: in practice) in printable ASCII without
// spaces: the dialog wraps long values, and every line it shows has a space.
const SCHEMA_URL = /^[A-Za-z][A-Za-z0-9+.-]{0,31}:[\x21-\x7e]{1,256}$/;
const SUPPORTED_PIPELINE = ['negotiate-fixed-price', 'commit-payee-bound-agreement', 'pay-dem', 'deliver-storage-program'];
const DELEGATION_KEYS = ['version', 'kind', 'buyer', 'sessionPublicKey', 'seller', 'listingPin', 'jobId', 'notBefore', 'expiresAt'];
const DELEGATION_MAX_LIFETIME_MS = DAY_MS; // seller-session-delegation.mjs bound

// Signature steps and writes, by the purchase profile the terms fix.
export const STEPS = Object.freeze({
  identity: 'your identity presentation (proves this wallet is the buyer)',
  delegation: 'the app-session authorization for this seller, Listing and job',
  agreement: 'the DACS Agreement (job, Listing, price, payee and parties checked)',
  anchorAuthorization: 'the authorization to anchor that exact Agreement on the fixture substrate',
  brokerSession: 'the browser session for this one Agreement record',
  agreementCreate: 'one wallet write: the Agreement record (storage CREATE)',
});
// Each planned wallet write, by step, as the dialog names it.
export const WRITES = Object.freeze({
  agreementCreate: 'the Agreement record',
});

export class IntentMismatch extends Error {
  constructor(field, reason) {
    super(`Nothing was signed: ${reason}`);
    this.name = 'IntentMismatch';
    this.code = 'intent_mismatch';
    this.field = field;
  }
}
const refuse = (field, reason) => { throw new IntentMismatch(field, reason); };

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exactKeys = (v, keys) => plain(v) && JSON.stringify(Object.keys(v).sort()) === JSON.stringify([...keys].sort());
const safeInt = (v) => Number.isSafeInteger(v) && !Object.is(v, -0);
const didOf = (address) => `${DID_PREFIX}${address.slice(2)}`;
const addressOf = (did) => `0x${did.slice(DID_PREFIX.length)}`;

// CORE §B.2 CF-5 and the SDK's MAX_NESTING_DEPTH: a top-level container has
// depth 1; depth 128 is admitted and 129 is refused.
const MAX_NESTING_DEPTH = 128;

// DACS CF-1 / RFC 8785 canonical JSON, as the SDK's canonicalize: object
// member names sorted by UTF-16 code units and kept byte-exact, string values
// NFC-normalised, only safe-integer-range finite numbers, plain JSON only.
export function canonicalJson(value, depth = 0, seen = new Set()) {
  const bad = () => refuse('canonical', 'the server sent data that has no canonical form');
  const str = (s, normalize) => {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s)) bad();
    if (normalize) { try { assertCombiningMarkLimit(s); } catch { bad(); } }
    return JSON.stringify(normalize ? s.normalize('NFC') : s);
  };
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return str(value, true);
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) bad();
    return JSON.stringify(value);
  }
  if (typeof value !== 'object' || depth >= MAX_NESTING_DEPTH || seen.has(value)) bad();
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) bad();
  const keys = Reflect.ownKeys(value);
  if (keys.some((k) => typeof k !== 'string')) bad();
  seen.add(value);
  let out;
  if (array) {
    if (keys.length !== value.length + 1) bad();
    out = `[${Array.from({ length: value.length }, (_, i) => (Object.hasOwn(value, i) ? canonicalJson(value[i], depth + 1, seen) : bad())).join(',')}]`;
  } else {
    out = `{${keys.filter((k) => value[k] !== undefined).sort().map((k) => `${str(k, false)}:${canonicalJson(value[k], depth + 1, seen)}`).join(',')}}`;
  }
  seen.delete(value);
  return out;
}

const withoutKeys = (value, keys) => Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k)));
const deepFreeze = (value) => {
  if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
};
const copy = (value) => JSON.parse(canonicalJson(value));

export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// DACS-2 composite address segment encoding (SDK encodeAddressSegment).
const segment = (value) => value.replace(/[:?&=%]/g, (c) => ({ ':': '%3A', '?': '%3F', '&': '%26', '=': '%3D', '%': '%25' })[c]);
const compositeAddress = (jobId, party) => `dacs2:composite:${segment(jobId)}:${segment(party)}`;
// The fixed not-performed Vet reference (purchase-protocol.mjs vetNotPerformedRef).
async function vetPlaceholder(jobId, party) {
  return { anchor: { kind: 'storage-program', locator: compositeAddress(jobId, party) }, contentHash: await sha256Hex(canonicalJson({ marker: VET_NOT_PERFORMED, jobId, party })) };
}

function decimalToOs(amount) {
  if (typeof amount !== 'string' || !DECIMAL.test(amount)) return null;
  const [whole, fraction = ''] = amount.split('.');
  if (fraction.length > 9) return null;
  return BigInt(whole) * OS_PER_DEM + BigInt(fraction.padEnd(9, '0'));
}

export function formatDem(os) {
  const whole = os / OS_PER_DEM;
  const fraction = (os % OS_PER_DEM).toString().padStart(9, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

// Fixed Start cannot rebuild retained Vet records. Only a private range
// intent can use them, with no Agreement or wallet write approved at Start.
export function intentProfile(terms) {
  const p = terms?.protocol;
  if (!p || !JOB.test(p.jobId ?? '') || p.agreementContext !== undefined) return null;
  const delegation = Boolean(p.sellerTransport?.delegation);
  if (p.profile === FIXTURE_PROFILE && !p.transportBinding && terms.domain?.mode === 'simulated-fixture') {
    return { kind: 'fixture', delegation, steps: ['identity', ...(delegation ? ['delegation'] : []), 'agreement', 'anchorAuthorization'], writes: [] };
  }
  if (p.profile === OFFLINE_PROFILE && p.transportBinding?.source === DEVNET_SOURCE && terms.domain?.mode === 'public-chain-read') {
    return { kind: 'devnet', delegation, steps: ['identity', ...(delegation ? ['delegation'] : []), 'agreement', 'brokerSession', 'agreementCreate'], writes: ['agreementCreate'] };
  }
  return null;
}

// The pinned Listing, checked against the Listing hash in the terms, and the
// Agreement material derived from it exactly as the SDK's
// deriveFixedPriceAgreement does: deliverable, price, rail, deadline term,
// validity window and the seller identity hash.
async function listingTerms(input, t, seller, verify, privateDeal, ordinary) {
  const bad = (reason) => refuse('listing', `the pinned Listing ${reason}`);
  if (!plain(input)) bad('is missing from the purchase start');
  // An ordinary fixed purchase checks only the Listing hash, as in Phase 0. Any other one also needs the seller's signature.
  const checked = ordinary ? { ok: true, value: { value: input, hash: await sha256Hex(canonicalJson(withoutKeys(input, ['signature', 'signatures']))) } }
    : await checkListing(new TextEncoder().encode(canonicalJson(input)), verify);
  if (!checked.ok) refuse('listing', 'the seller’s signature on the Listing could not be confirmed in this browser');
  const { value: listing, hash } = checked.value;
  if (hash !== t.listing.contentHash) bad('does not match the Listing hash of this purchase');
  if (listing.listingId !== t.listing.listingId || listing.listingVersion !== t.listing.version) bad('is another Listing or version');
  const identity = listing.seller?.identity;
  if (!plain(identity) || identity.presentedBy !== seller) bad('belongs to another seller');
  let pricing;
  if (listing.pricing?.kind === 'negotiable') {
    const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: hash };
    let selection;
    try { selection = privateDeal?.classifyPurchase?.({ disposition: 'verified', listing, pin }); }
    catch { refuse('listing', 'This talk is unavailable.'); }
    if (selection?.kind !== 'rfq') refuse('listing', 'This talk is unavailable.');
    const { lower, upper } = selection.range;
    pricing = { range: { lower, upper, centre: listing.pricing.bandCenter.amount }, timeoutMs: selection.timeoutSec * 1000,
      operatorVet: t.protocol.agreementContext === OPERATOR_CONTEXT };
  } else {
    const pipeline = listing.pipeline;
    if (!Array.isArray(pipeline) || canonicalJson(pipeline.map((x) => x?.kind ?? null)) !== canonicalJson(SUPPORTED_PIPELINE) || pipeline[PAYMENT_PHASE_INDEX].parameters?.rail !== DEM_RAIL) bad('is not the fixed-price pay-dem pipeline');
    const price = listing.pricing?.price;
    if (listing.pricing?.kind !== 'fixed' || !exactKeys(price, ['amount', 'currency']) || price.currency !== 'DEM' || price.amount !== t.price?.amount) bad('price is not the purchase price');
    pricing = { price: { amount: price.amount, currency: 'DEM' } };
  }
  const rail = { railId: DEM_RAIL, railVersion: 1 };
  if (!Array.isArray(listing.acceptedRails) || !listing.acceptedRails.some((r) => plain(r) && canonicalJson(r) === canonicalJson(rail))) bad('does not accept the DEM rail');
  const deliverable = listing.offering?.deliverable;
  if (!plain(deliverable) || deliverable.kind !== 'storage-program') bad('deliverable is not a storage program');
  if (deliverable.schemaUrl !== undefined && (typeof deliverable.schemaUrl !== 'string' || !SCHEMA_URL.test(deliverable.schemaUrl))) bad('deliverable schema is malformed');
  const seconds = listing.terms?.deadlineSecAfterCommit;
  if (!safeInt(seconds) || seconds <= 0 || !safeInt(seconds * 1000) || listing.terms.acceptanceModel === 'auto-accept') bad('delivery deadline term is malformed');
  const validity = listing.validity;
  if (!plain(validity) || !safeInt(validity.notBefore) || (validity.notAfter !== undefined && !safeInt(validity.notAfter))) bad('validity window is malformed');
  return deepFreeze({
    deliverable: { deliverableType: deliverable.kind, hash: await sha256Hex(canonicalJson(deliverable)), ...(deliverable.schemaUrl === undefined ? {} : { schemaUrl: deliverable.schemaUrl }) },
    ...pricing,
    rail,
    deadlineAfterMs: seconds * 1000,
    validity: { notBefore: validity.notBefore, ...(validity.notAfter === undefined ? {} : { notAfter: validity.notAfter }) },
    sellerBundleHash: await sha256Hex(canonicalJson(withoutKeys(identity, ['presentation']))),
  });
}

function boundDelegation(payload, { buyer, seller, listing, job, now, expiresAt }) {
  const bad = (reason) => refuse('delegation', `the app-session authorization ${reason}`);
  if (!exactKeys(payload, DELEGATION_KEYS) || payload.version !== '1' || payload.kind !== 'seller-session-delegation') bad('is missing or has an unexpected shape');
  if (payload.buyer !== buyer || payload.seller !== seller || payload.jobId !== job || !exactKeys(payload.listingPin, ['listingId', 'version', 'contentHash'])
    || canonicalJson(payload.listingPin) !== canonicalJson(listing)) bad('is for another buyer, seller, Listing or job');
  const key = payload.sessionPublicKey;
  if (!HEX64.test(key ?? '') || `${DID_PREFIX}${key}` === buyer || `${DID_PREFIX}${key}` === seller) bad('names a malformed session key or a party key');
  if (!safeInt(payload.notBefore) || !safeInt(payload.expiresAt) || payload.notBefore < 0 || payload.expiresAt <= payload.notBefore
    || payload.expiresAt - payload.notBefore > DELEGATION_MAX_LIFETIME_MS || payload.notBefore > now + CLOCK_SKEW_MS || payload.expiresAt <= now) bad('has a validity window out of range');
  if (payload.expiresAt > expiresAt + DAY_MS) bad('outlives this purchase start by more than a day');
  return deepFreeze(copy(payload));
}

// The page supplies the connected wallet, local approval time and Listing verifier.
// Check the original terms digest, including the source of any retained Vet records.
export async function buildIntent({ view, start, wallet, now, verify, privateDeal }) {
  const t = view?.terms, rfq = start?.listing?.pricing?.kind === 'negotiable';
  // An ordinary fixed purchase keeps the Phase 0 rules. A two-sided purchase or a price talk is held to this page's own network.
  const strict = rfq || t?.protocol?.partyCheck !== undefined;
  if (strict && t?.profile !== PURCHASE_PROFILE) refuse('profile', 'this page does not know this kind of purchase');
  const binding = t?.protocol?.transportBinding;
  if (strict && !binding) refuse('network', 'this purchase names another network than this page accepts');
  const retained = rfq && privateDeal && [DEM_DELIVERY_CONTEXT, OPERATOR_CONTEXT].includes(t.protocol.agreementContext);
  const profile = intentProfile(retained ? { ...t, protocol: withoutKeys(t.protocol, ['agreementContext']) } : t);
  if (!profile) refuse('profile', 'this purchase profile is not covered by a Start approval');
  const address = String(wallet ?? '').toLowerCase();
  if (!ADDRESS.test(address) || t.buyer?.wallet !== address) refuse('wallet', 'the connected wallet is not the wallet bound to this purchase');
  if (typeof t.buyer.accountId !== 'string' || !ACCOUNT_ID.test(t.buyer.accountId)) refuse('account', 'the purchase names no well-formed account');
  const seller = t.seller?.claim;
  if (!DID.test(seller ?? '') || seller === didOf(address)) refuse('seller', 'the seller DID is malformed or is your own');
  if (t.seller.payee !== addressOf(seller)) refuse('seller', 'the payee is not the seller DID’s own address');
  const listing = t.listing;
  if (typeof listing?.listingId !== 'string' || !LISTING_ID.test(listing.listingId) || !safeInt(listing.version) || listing.version < 1 || !HEX64.test(listing.contentHash ?? '')) refuse('listing', 'the Listing reference is malformed');
  const amountOs = rfq ? null : decimalToOs(t.price?.amount);
  if (rfq) {
    if (!privateDeal || ['price', 'amountOs', 'agreementHash', 'deadline', 'generatedAt'].some(key => Object.hasOwn(t, key))
      || Object.hasOwn(start, 'agreement') || Object.hasOwn(start.wallet ?? {}, 'plannedNonce')) refuse('agreement', 'This talk is unavailable.');
    profile.steps = profile.steps.filter(step => step === 'identity' || step === 'delegation');
    profile.writes = [];
  } else if (amountOs === null || amountOs <= 0n || !OS.test(t.price.amountOs ?? '') || BigInt(t.price.amountOs) !== amountOs) refuse('price', 'the price is malformed');
  const pageNetwork = validatePageNetwork(PAGE_NETWORK);
  if (!pageNetwork) refuse('network', 'this page network record is invalid');
  const pinned = strict || pageNetwork.profileHash !== 'public', chained = pinned || profile.kind === 'devnet';
  const name = pinned ? pageNetwork.name : t.network, chainIdentity = pinned ? pageNetwork.chainIdentity : chained ? t.domain.chainIdentity : null;
  if (typeof name !== 'string' || !NETWORK.test(name) || t.network !== name || t.domain?.network !== name || (chained && (binding?.network !== name
    || !HEX64.test(chainIdentity ?? '') || t.domain.chainIdentity !== chainIdentity || binding.chainIdentity !== chainIdentity))) refuse('network', 'this purchase names another network than this page accepts');
  if (t.rail !== DEM_RAIL || t.domain.rail !== DEM_RAIL) refuse('network', 'the network or payment rail is malformed');
  if (!HEX64.test(view.termsHash ?? '') || typeof view.id !== 'string' || !PURCHASE_ID.test(view.id)) refuse('purchase', 'the purchase reference is malformed');
  // The terms hash every later server binding names (purchases.mjs contentHash(terms)).
  if (await sha256Hex(canonicalJson(t)) !== view.termsHash) refuse('terms', 'the purchase terms do not match their terms hash');
  const server = start?.intent;
  if (typeof server?.id !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(server.id)) refuse('purchase', 'the server issued no Start record');
  const material = await listingTerms(start?.listing, t, seller, verify, privateDeal, !strict);
  if (rfq !== Boolean(material.range)) refuse('listing', 'This talk is unavailable.');
  const generatedAt = start?.agreement?.generatedAt;
  if (!rfq && (!safeInt(generatedAt) || generatedAt > now + CLOCK_SKEW_MS || generatedAt < now - DAY_MS)) refuse('agreement', 'the approved Agreement generation time is out of range');
  if (!rfq && (generatedAt < material.validity.notBefore || (material.validity.notAfter !== undefined && generatedAt > material.validity.notAfter))) refuse('agreement', 'the approved Agreement generation time is outside the Listing validity window');
  const identity = await identityMessage({ buyer: didOf(address), purchase: view.id, job: t.protocol.jobId }, start?.identity?.bundle, { now });
  if (!rfq && generatedAt < identity.presentedAt) refuse('agreement', 'the Agreement generation time precedes its identity presentation');
  const agreement = rfq ? material : deepFreeze({ ...material, generatedAt, deadline: generatedAt + material.deadlineAfterMs });
  const plannedNonce = profile.writes.length ? start?.wallet?.plannedNonce : null;
  if (profile.writes.length && (!safeInt(plannedNonce) || plannedNonce < 1)) refuse('nonce', 'the server did not plan a nonce for the wallet write');
  const expiresAt = Math.min(Date.parse(server.expiresAt), Date.parse(view.expiresAt), now + INTENT_MAX_TTL_MS);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) refuse('expiry', 'the purchase or its Start record has already expired');
  const job = t.protocol.jobId;
  const pin = { listingId: listing.listingId, version: listing.version, contentHash: listing.contentHash };
  const delegation = profile.delegation ? boundDelegation(start?.delegation?.payload, { buyer: didOf(address), seller, listing: pin, job, now, expiresAt }) : null;
  const perWrite = profile.writes.length ? FEE_CEILING_PER_WRITE_OS : 0n;
  const intent = {
    version: INTENT_VERSION, record: server.id, purchase: view.id, account: t.buyer.accountId,
    wallet: address, buyer: didOf(address), termsHash: view.termsHash, profile: profile.kind, job,
    ...(t.protocol.partyCheck === undefined ? {} : { partyCheck: t.protocol.partyCheck }),
    listing: Object.freeze(pin),
    seller: Object.freeze({ did: seller, address: t.seller.payee }),
    ...(rfq ? {} : { price: Object.freeze({ amount: t.price.amount, amountOs: amountOs.toString(), asset: 'DEM' }) }),
    network: Object.freeze({ name: t.network, rail: DEM_RAIL, mode: t.domain.mode, chainIdentity }),
    agreement,
    identity: Object.freeze(identity),
    delegation,
    vet: Object.freeze({ mode: rfq ? 'retained' : 'placeholder' }),
    steps: Object.freeze([...profile.steps]),
    // Planned wallet writes, at back-to-back nonces in this order.
    writes: Object.freeze(profile.writes.map((step, i) => Object.freeze({ step, nonce: plannedNonce + i }))),
    fees: Object.freeze({ perWriteOs: perWrite.toString(), totalOs: (perWrite * BigInt(profile.writes.length)).toString() }),
    approvedAt: now,
    expiresAt,
  };
  if (rfq) return rangeIntent(intent, view, privateDeal);
  const draft = await derivedAgreement(intent, generatedAt, identity.bundleHash);
  const captured = capture(new TextEncoder().encode(canonicalJson(draft)));
  if (!captured.ok) refuse('agreement', 'the Agreement could not be read safely');
  return Object.freeze({ ...intent, draft: captured.value });
}

const duration = (ms) => (ms % DAY_MS === 0 ? `${ms / DAY_MS} day(s)` : ms % 3_600_000 === 0 ? `${ms / 3_600_000} hour(s)` : ms % 60_000 === 0 ? `${ms / 60_000} minute(s)` : `${ms / 1000} second(s)`);

// The operator RPC authorizations covered by a fixed Agreement CREATE.
export const OPERATOR_AUTH_SIGNATURES = Object.freeze({ source: 2, confirmTx: 1, broadcastTx: 1 });
export const OPERATOR_AUTH_TOTAL = Object.values(OPERATOR_AUTH_SIGNATURES).reduce((a, b) => a + b, 0);
export const operatorAuthLine = (wallet) => `   With the Agreement record the wallet also makes ${OPERATOR_AUTH_TOTAL} operator RPC auth signatures: ${OPERATOR_AUTH_SIGNATURES.source} for the source bind and signature requests, ${OPERATOR_AUTH_SIGNATURES.confirmTx} when the node validates the record (confirmTx) and ${OPERATOR_AUTH_SIGNATURES.broadcastTx} when it broadcasts it (broadcastTx). Each signs only SHA-256 of "ed25519:${wallet}:<current time>": no transaction, no funds moved. If this start is replaced, locked or expires before the record is issued, the wallet stops: no more of these signatures and no new operator or node request, except freeing the source lease. A request already sent, including the SDK's automatic retries of it, cannot be recalled; its answer is discarded.`;

// The one dialog: plain words, every value the later checks hold to.
export function describeIntent(intent) {
  const pageNetwork = validatePageNetwork(PAGE_NETWORK);
  if (!pageNetwork) refuse('network', 'this page network record is invalid');
  const ownLine = pageNetwork.profileHash !== 'public' ? [OWN_NETWORK_NOTICE] : [];
  if (intent.agreement.range) {
    const { range, deliverable } = intent.agreement, { listing, delegation } = intent;
    const iso = at => new Date(at).toISOString();
    return [...ownLine, `Start a price talk for purchase ${intent.purchase}, job ${intent.job}.`,
      `Listing ${listing.listingId}, version ${listing.version}, hash ${listing.contentHash}`,
      `Seller ${intent.seller.did}, payee ${intent.seller.address}`,
      `Deliverable ${deliverable.deliverableType}${deliverable.schemaUrl ? ' (' + deliverable.schemaUrl + ')' : ''}, hash ${deliverable.hash}`,
      `Centre ${range.centre} DEM. Price range ${range.lower} to ${range.upper} DEM inclusive. The buyer makes the first offer.`,
      `Last offer time ${iso(intent.offerEnd)}. Talk ends ${iso(intent.talkEnd)}. Session ends ${iso(intent.sessionEnd)}.`,
      `Network ${pageNetwork.name}, ${DEM_RAIL}, chain ${pageNetwork.chainIdentity}`,
      `Wallet ${intent.wallet}, account ${intent.account}. Terms hash ${intent.termsHash}`,
      ...(delegation ? [`App session key ${delegation.sessionPublicKey}, from ${iso(delegation.notBefore)} until ${iso(delegation.expiresAt)}`] : []),
      'This approval lets your wallet sign each of these once, in order.',
      ...intent.steps.map((step, i) => `${i + 1}. ${STEPS[step]}`),
      `Valid until ${iso(intent.expiresAt)}. No price is agreed. Nothing is paid. This approval covers no fees or wallet writes.`].join('\n');
  }
  const { listingRef, parties: [buyer, seller], generatedAt, terms, jobId } = intent.draft.value;
  const { price, deliverable, deadline, payoutBindings } = terms;
  const d = intent.delegation, { network, partyCheck } = intent, twoSided = partyCheck !== undefined;
  const supplied = ['the purchase number', 'account', 'job'];
  if (d) supplied.push('the app’s session key');
  if (intent.writes.length) supplied.push('the planned wallet write number');
  const last = supplied.pop();
  const lines = [
    ...ownLine,
    `Start this purchase with one approval (purchase ${intent.purchase}).`,
    '',
    `Listing: ${listingRef.listingId}, version ${listingRef.version}${twoSided ? ' (signed by the seller below; this does not show who the seller is)' : ''}`,
    `Listing hash: ${listingRef.contentHash}`,
    `Seller: ${payoutBindings[0].payeeAddress}`,
    `Seller DID: ${seller.primaryClaim}`,
    `Price: ${price.amount} ${price.currency} (${baseUnits(price.amount, 9)} OS), paid later in a separate approval`,
    `Deliverable: ${deliverable.deliverableType}${deliverable.schemaUrl === undefined ? '' : ` (schema ${deliverable.schemaUrl})`}, hash ${deliverable.hash}`,
    `Agreement generated at: ${new Date(generatedAt).toISOString()}`,
    `Delivery deadline: ${new Date(deadline).toISOString()} (${duration(deadline - generatedAt)} after generation, from the Listing)`,
    `Buyer identity: hash ${buyer.bundleHash}, presented ${new Date(intent.identity.presentedAt).toISOString()}`,
    `Seller identity: hash ${seller.bundleHash}`,
    twoSided ? `Network: ${pageNetwork.name} · ${DEM_RAIL} · chain ${pageNetwork.chainIdentity} (fixed in this page; the current state of the chain is not checked here)`
      : `Network: ${network.name} · ${network.rail}${network.chainIdentity ? ` · chain ${network.chainIdentity} (explicit independently supplied source pin; single node, finality not established)` : ' (SIMULATED fixture chain)'}`,
    `Your wallet: ${intent.wallet}`,
    `Account: ${intent.account}`,
    `Job: ${jobId}`,
    `Terms hash: ${intent.termsHash}`,
    ...(d ? [`App session key: ${d.sessionPublicKey}, for this seller, Listing and job only, from ${new Date(d.notBefore).toISOString()} until ${new Date(d.expiresAt).toISOString()}`] : []),
    ...(twoSided ? [`The site supplies ${supplied.join(', ')} and ${last}. This page cannot independently confirm these details or whether the Listing is still offered.`,
    'This page cannot check the seller’s credentials or whether the seller is on your list for this version. Before you pay, confirm that both checks passed.'] : []),
    '',
    `This approval lets the wallet sign, in order and once each:`,
    ...intent.steps.map((step, i) => `${i + 1}. ${STEPS[step]}`),
    ...(intent.steps.includes('agreementCreate') ? [operatorAuthLine(intent.wallet)] : []),
    '',
    intent.writes.length
      ? `Wallet writes covered: ${intent.writes.length} (${intent.writes.map((w) => `${WRITES[w.step]}, nonce ${w.nonce}`).join('; ')}). Fee ceiling: ${formatDem(BigInt(intent.fees.perWriteOs))} DEM per write, ${formatDem(BigInt(intent.fees.totalOs))} DEM in total.`
      : 'Wallet writes covered: none (no network fee from this wallet).',
    'Vet records: not performed in this profile; only the fixed placeholder references are accepted.',
    `Valid until ${new Date(intent.expiresAt).toISOString()}, for this purchase, account and wallet only.`,
    '',
    `${intent.steps.includes('agreementCreate') ? 'Before each purchase signature the wallet checks the exact bytes against these values; it builds the operator RPC auth messages itself.' : 'Before each signature the wallet checks the exact bytes against these values.'} Anything different stops with nothing signed, and you are told why. Sending funds is not included: it needs its own approval.`,
  ];
  return lines.join('\n');
}

export async function identityMessage(intent, bundle, { now }) {
  if (!exactKeys(bundle, ['bundleVersion', 'presentedBy', 'presentedAt', 'sessionNonce', 'claims']) || bundle.bundleVersion !== '1') refuse('identity', 'the identity bundle has an unexpected shape');
  if (bundle.presentedBy !== intent.buyer || JSON.stringify(bundle.claims) !== JSON.stringify([{ ref: intent.buyer }])) refuse('parties', 'the identity bundle presents a different party than this wallet');
  if (!safeInt(bundle.presentedAt) || bundle.presentedAt > now + CLOCK_SKEW_MS || bundle.presentedAt < now - DAY_MS) refuse('identity', 'the identity presentation time is out of range');
  const nonce = await sha256Hex(`dacs-chatgpt-plugin:${intent.purchase}:${intent.job}:${intent.buyer}:${bundle.presentedAt}`);
  if (bundle.sessionNonce !== nonce) refuse('job', 'the identity bundle is bound to a different purchase or job');
  const bundleHash = await sha256Hex(canonicalJson(bundle));
  if (intent.identity && bundleHash !== intent.identity.bundleHash) refuse('identity', 'the identity presentation differs from the one approved at Start');
  return { message: `${PRESENTATION_SEPARATOR}${bundleHash}`, bundleHash, presentedAt: bundle.presentedAt };
}

export function delegationMessage(intent, payload, { now, check }) {
  if (typeof check !== 'function') refuse('delegation', 'no delegation checker is available');
  if (!intent.delegation) refuse('delegation', 'this purchase start shows no app-session authorization');
  let message;
  try { message = `${SESSION_DELEGATION_PREFIX}${canonicalJson(payload)}`; } catch { refuse('delegation', 'the delegation has no canonical form'); }
  if (message !== `${SESSION_DELEGATION_PREFIX}${canonicalJson(intent.delegation)}`) refuse('delegation', 'the delegation differs from the one you approved (session key, validity window, seller, Listing or job)');
  const terms = { buyer: { wallet: intent.wallet }, seller: { claim: intent.seller.did }, listing: { ...intent.listing }, protocol: { jobId: intent.job } };
  try { check({ payload, message }, terms, { now }); } catch (error) { refuse('delegation', String(error?.message ?? 'the delegation differs from this purchase')); }
  return { message };
}

const AGREEMENT_KEYS = ['payeeBoundAgreementVersion', 'jobId', 'listingRef', 'parties', 'derivedFromPattern', 'generatedAt', 'terms'];
const TERMS_KEYS = ['deliverable', 'price', 'rail', 'deadline', 'payoutBindings'];
const PARTY_KEYS = ['role', 'bundleHash', 'primaryClaim', 'vetRecordRef'];

const localDeals = new WeakMap();
const matches = (left, right) => canonicalJson(left) === canonicalJson(right);
const refusalCodes = new Set(['invalid', 'listing', 'transcript', 'runtime', 'size', 'denied', 'limits', 'budget', 'busy', 'missing', 'store',
  'changed', 'proof', 'agreement', 'commitment', 'payment', 'unknown', 'offline', 'paused', 'stopped', 'expired', 'late']);
const held = (code, fallback = 'changed') => ({ ok: false, code: refusalCodes.has(code) ? code : fallback });

async function retainedVet(intent, party) {
  const ref = party.vetRecordRef;
  if (!exactKeys(ref, ['anchor', 'contentHash', 'signer']) || !exactKeys(ref.anchor, ['kind', 'locator'])
    || ref.anchor.kind !== 'storage-program' || ref.anchor.locator !== compositeAddress(intent.job, party.primaryClaim)
    || typeof ref.contentHash !== 'string' || !HEX64.test(ref.contentHash) || typeof ref.signer !== 'string' || !DID.test(ref.signer)
    || (intent.agreement.operatorVet ? ref.signer === party.primaryClaim : ref.signer !== intent.seller.did)) return false;
  return ref.contentHash !== (await vetPlaceholder(intent.job, party.primaryClaim)).contentHash;
}

async function checkedProjection(intent, draft) {
  const { range, deadlineAfterMs, validity, deliverable, rail, sellerBundleHash } = intent.agreement;
  if (!exactKeys(draft?.terms, TERMS_KEYS) || !Array.isArray(draft.parties) || draft.parties.length !== 2
    || !draft.parties.every(party => exactKeys(party, PARTY_KEYS))) refuse('agreement', 'Check the saved job.');
  const { generatedAt, terms: { price, deadline }, parties: [buyer, seller] } = draft;
  const payee = intent.seller.address;
  const os = decimalToOs(price?.amount);
  if (!exactKeys(draft, [...AGREEMENT_KEYS, 'derivedFromChannel']) || draft.derivedFromPattern !== 'rfq' || draft.payeeBoundAgreementVersion !== '1'
    || !exactKeys(draft.derivedFromChannel, ['subnet', 'lastMessageHash']) || typeof draft.derivedFromChannel.subnet !== 'string'
    || !draft.derivedFromChannel.subnet || typeof draft.derivedFromChannel.lastMessageHash !== 'string' || !HEX64.test(draft.derivedFromChannel.lastMessageHash)
    || draft.jobId !== intent.job || !matches(draft.listingRef, intent.listing)
    || buyer.role !== 'buyer' || buyer.primaryClaim !== intent.buyer || buyer.bundleHash !== intent.identity.bundleHash
    || seller.role !== 'seller' || seller.primaryClaim !== intent.seller.did || seller.bundleHash !== sellerBundleHash
    || !await retainedVet(intent, buyer) || !await retainedVet(intent, seller)
    || !safeInt(generatedAt) || generatedAt < Math.max(intent.preparedAt, intent.identity.presentedAt, validity.notBefore)
    || generatedAt > intent.offerEnd || generatedAt > validity.notAfter || !safeInt(deadline) || deadline !== generatedAt + deadlineAfterMs || deadline <= intent.sessionEnd
    || !exactKeys(price, ['amount', 'currency']) || price.currency !== 'DEM' || !os || os > BigInt(Number.MAX_SAFE_INTEGER)
    || os < decimalToOs(range.lower) || os > decimalToOs(range.upper)
    || !matches(draft.terms, { deliverable, rail, price, deadline, payoutBindings: [{ railId: DEM_RAIL, phaseIndex: PAYMENT_PHASE_INDEX, payeeAddress: payee }] })) {
    refuse('agreement', 'Check the saved job.');
  }
  const agreementHash = await sha256Hex(canonicalJson(draft));
  return deepFreeze({ jobId: intent.job, agreementHash, price: { amount: price.amount, currency: 'DEM' }, payee, deadline });
}

function rangeIntent(start, view, local) {
  const preparedAt = Date.parse(view.terms.preparedAt), sessionEnd = Date.parse(view.expiresAt);
  const talkEnd = sessionEnd - 1800000, offerEnd = talkEnd - start.agreement.timeoutMs - 30000;
  const latest = Math.min(Date.parse(view.terms.approvalExpiresAt), preparedAt + 7200000, preparedAt + start.agreement.deadlineAfterMs, start.agreement.validity.notAfter ?? Infinity);
  if (![sessionEnd, preparedAt, offerEnd, latest].every(safeInt) || sessionEnd > latest || offerEnd < Math.max(preparedAt, start.approvedAt)
    || (start.delegation && start.delegation.expiresAt !== sessionEnd)) refuse('deadline', 'Too little time was left to finish the purchase.');
  const intent = Object.freeze({ ...start, preparedAt, sessionEnd, talkEnd, offerEnd, project, checkPayment });
  localDeals.set(intent, local);
  return intent;

  async function resolve(hash, purpose) {
    if (typeof hash !== 'string' || !HEX64.test(hash)) return held();
    const result = await local.resolve(intent.job, hash, purpose);
    if (result?.ok !== true) return held(result?.code);
    if (result.value.agreementHash !== hash || (purpose === 'adopt' && result.value.live !== true)) return held();
    const agreement = copy(result.value.agreement);
    const { signatures, ...draft } = agreement;
    const session = result.value.rfqSession;
    if (!Array.isArray(signatures) || signatures.length !== 2 || signatures[0].party !== intent.buyer || signatures[1].party !== intent.seller.did
      || !signatures.every(sig => exactKeys(sig, ['party', 'algorithm', 'value']) && typeof sig.algorithm === 'string' && sig.algorithm
        && typeof sig.value === 'string' && sig.value)) return held('agreement');
    if (draft.derivedFromChannel?.subnet !== session?.channelId || draft.derivedFromChannel?.lastMessageHash !== session?.lastMessageHash) return held('agreement');
    const projection = await checkedProjection(intent, draft);
    return projection.agreementHash === hash ? { projection, agreement } : held();
  }
  async function project(hash) {
    try {
      const deal = await resolve(hash, 'adopt');
      if (!deal.projection) return deal;
      const now = local.clock();
      if (!safeInt(now) || now > talkEnd) return held('late');
      try {
        const result = await local.project(deal.projection);
        return result?.ok === true ? { ok: true, value: deal.projection } : held(result?.code, 'unknown');
      } catch (error) { return held(error?.code === 'offline' ? 'offline' : 'unknown'); }
    } catch { return held(); }
  }
  async function checkPayment(adopted) {
    try {
      const { id, termsHash, terms, sellerReceipt } = copy(adopted);
      const { agreementHash, price, deadline, ...original } = terms;
      const deal = await resolve(agreementHash, 'pay'), projection = deal.projection;
      if (!projection) return deal;
      if (id !== intent.purchase || terms.seller.payee !== projection.payee || deadline !== projection.deadline
        || !matches(price, { ...projection.price, amountOs: decimalToOs(projection.price.amount).toString() })
        || await sha256Hex(canonicalJson(original)) !== intent.termsHash || await sha256Hex(canonicalJson(terms)) !== termsHash) return held();
      const verified = await local.verifyCommitment(deal.agreement, agreementHash);
      if (verified?.ok !== true) return held(verified?.code, 'commitment');
      if (!exactKeys(sellerReceipt, ['agreementHash', 'reservedMaximumOs']) || sellerReceipt.agreementHash !== agreementHash
        || !matches(verified.value, sellerReceipt) || typeof sellerReceipt.reservedMaximumOs !== 'string'
        || sellerReceipt.reservedMaximumOs.length > 78 || !OS.test(sellerReceipt.reservedMaximumOs)) return held('commitment');
      if (BigInt(sellerReceipt.reservedMaximumOs) < BigInt(price.amountOs)) return held('budget');
      const now = local.clock();
      // The host keeps its longer limit for starting a payment. One already handed over can be signed up to this time.
      if (!safeInt(now) || now > sessionEnd - PAYMENT_SIGN_MIN_LEFT_MS) return { ok: false, code: 'late' };
      return { ok: true, value: projection };
    } catch { return held(); }
  }
}

// Only fixed drafts take their generation time from the server.
async function derivedAgreement(intent, generatedAt, bundleHash) {
  if (intent.agreement.range) {
    const plan = await localDeals.get(intent)?.plan(intent.job);
    if (plan?.ok !== true) refuse('agreement', 'Check the saved job.');
    return plan.value;
  }
  const a = intent.agreement;
  return {
    payeeBoundAgreementVersion: '1',
    jobId: intent.job,
    listingRef: { ...intent.listing },
    parties: [
      { role: 'buyer', bundleHash, primaryClaim: intent.buyer, vetRecordRef: await vetPlaceholder(intent.job, intent.buyer) },
      { role: 'seller', bundleHash: a.sellerBundleHash, primaryClaim: intent.seller.did, vetRecordRef: await vetPlaceholder(intent.job, intent.seller.did) },
    ],
    derivedFromPattern: 'fixed-price',
    generatedAt,
    terms: {
      deliverable: { ...a.deliverable },
      price: { ...a.price },
      rail: { ...a.rail },
      deadline: generatedAt + a.deadlineAfterMs,
      payoutBindings: [{ railId: DEM_RAIL, phaseIndex: PAYMENT_PHASE_INDEX, payeeAddress: intent.seller.address }],
    },
  };
}

// Compare the entire local draft before returning its signing message.
export async function agreementMessage(intent, draft, { bundleHash, presentedAt, now }) {
  if (intent.agreement.range) {
    try {
      if (!safeInt(now) || now < intent.preparedAt || now > intent.offerEnd || now + intent.agreement.deadlineAfterMs <= intent.sessionEnd) throw new Error();
      const local = copy(await derivedAgreement(intent));
      if (canonicalJson(local) !== canonicalJson(draft) || local.generatedAt > now || bundleHash !== intent.identity.bundleHash) throw new Error();
      const { agreementHash } = await checkedProjection(intent, local);
      const at = localDeals.get(intent).clock();
      if (!safeInt(at) || at < now || at > intent.offerEnd || at - local.generatedAt > 600000) throw new Error();
      return { message: AGREEMENT_SEPARATOR + agreementHash, agreementHash };
    } catch { refuse('agreement', 'Check the saved job.'); }
  }
  if (!exactKeys(draft, AGREEMENT_KEYS) || draft.payeeBoundAgreementVersion !== '1' || draft.derivedFromPattern !== 'fixed-price') refuse('agreement', 'the Agreement draft has an unexpected shape');
  if (draft.jobId !== intent.job) refuse('job', `the Agreement is for job ${draft.jobId}, not ${intent.job}`);
  const ref = draft.listingRef;
  if (!exactKeys(ref, ['listingId', 'version', 'contentHash'])) refuse('listing', 'the Agreement Listing reference is malformed');
  if (ref.listingId !== intent.listing.listingId) refuse('listing', `the Agreement names Listing ${ref.listingId}, not ${intent.listing.listingId}`);
  if (ref.version !== intent.listing.version) refuse('version', `the Agreement names Listing version ${ref.version}, not ${intent.listing.version}`);
  if (ref.contentHash !== intent.listing.contentHash) refuse('hash', 'the Agreement names a different Listing hash');
  const t = draft.terms;
  if (!exactKeys(t, TERMS_KEYS)) refuse('agreement', 'the Agreement terms have an unexpected shape');
  if (!exactKeys(t.price, ['amount', 'currency']) || t.price.currency !== 'DEM' || decimalToOs(t.price.amount)?.toString() !== intent.price.amountOs) refuse('price', `the Agreement price is ${t.price?.amount} ${t.price?.currency}, not ${intent.price.amount} DEM`);
  if (!exactKeys(t.rail, ['railId', 'railVersion']) || t.rail.railId !== DEM_RAIL || t.rail.railVersion !== 1) refuse('network', 'the Agreement uses a different payment rail');
  const payout = t.payoutBindings;
  if (!Array.isArray(payout) || payout.length !== 1 || !exactKeys(payout[0], ['payeeAddress', 'phaseIndex', 'railId'])) refuse('agreement', 'the Agreement payout binding is malformed');
  if (payout[0].payeeAddress !== intent.seller.address) refuse('seller', `the Agreement pays ${payout[0].payeeAddress}, not the seller ${intent.seller.address}`);
  if (canonicalJson(t.deliverable) !== canonicalJson(intent.agreement.deliverable)) refuse('deliverable', 'the Agreement names a different deliverable than the pinned Listing');
  const validity = intent.agreement.validity;
  if (!safeInt(draft.generatedAt) || !safeInt(presentedAt) || draft.generatedAt < presentedAt || draft.generatedAt > now + CLOCK_SKEW_MS) refuse('agreement', 'the Agreement generation time is out of range');
  if (draft.generatedAt !== intent.agreement.generatedAt) refuse('agreement', 'the Agreement generation time differs from the one approved at Start');
  if (draft.generatedAt < validity.notBefore || (validity.notAfter !== undefined && draft.generatedAt > validity.notAfter)) refuse('agreement', 'the Agreement is generated outside the Listing’s validity window');
  if (t.deadline !== draft.generatedAt + intent.agreement.deadlineAfterMs) refuse('deadline', 'the Agreement deadline is not the Listing’s delivery deadline term');
  const parties = draft.parties;
  if (!Array.isArray(parties) || parties.length !== 2 || !parties.every((p) => exactKeys(p, PARTY_KEYS))
    || parties[0].role !== 'buyer' || parties[1].role !== 'seller') refuse('parties', 'the Agreement does not name exactly one buyer and one seller');
  const [buyer, seller] = parties;
  if (buyer.primaryClaim !== intent.buyer) refuse('parties', 'the Agreement names a different buyer than this wallet');
  if (seller.primaryClaim !== intent.seller.did) refuse('seller', `the Agreement names seller ${seller.primaryClaim}, not ${intent.seller.did}`);
  if (buyer.bundleHash !== bundleHash) refuse('parties', 'the Agreement binds a different buyer identity presentation');
  if (seller.bundleHash !== intent.agreement.sellerBundleHash) refuse('parties', 'the Agreement binds a different seller identity than the pinned Listing’s');
  const expected = intent.draft.value;
  for (const [i, role] of [[0, 'buyer'], [1, 'seller']]) {
    if (canonicalJson(parties[i].vetRecordRef ?? null) !== canonicalJson(expected.parties[i].vetRecordRef)) refuse('vet', `the ${role} vet record reference is not the fixed not-performed placeholder`);
  }
  const bytes = new TextEncoder().encode(canonicalJson(draft));
  const approved = intent.draft.canonical();
  if (bytes.length !== approved.length || bytes.some((b, i) => b !== approved[i])) refuse('agreement', 'the Agreement differs from the one the wallet derived from the approved start and the pinned Listing');
  const signed = signingBytes(intent.draft, AGREEMENT_SEPARATOR, 'PayeeBoundAgreementDocument');
  if (!signed.ok) refuse('agreement', 'the Agreement could not be read safely');
  return { message: new TextDecoder().decode(signed.value.bytes), agreementHash: signed.value.recordHash };
}

// Fixture SR-2 write authorization (fixture-anchors.mjs anchorWriteMessage).
export function anchorAuthorizationMessage(intent, agreementHash) {
  if (intent.profile !== 'fixture' || !HEX64.test(agreementHash ?? '')) refuse('agreement', 'no checked Agreement to authorize');
  return { message: `${FIXTURE_WRITE_PREFIX}dacs3:agreement:${intent.job}:${agreementHash}` };
}

// Browser Agreement session challenge (challenges.mjs renderChallengeMessage
// with the devnet broker's scope). Re-rendered from the intent; only the
// server's nonce and times are taken from the message, after format checks.
export function brokerChallengeMessage(intent, message, { origin, agreementHash, now }) {
  if (intent.agreement?.range) refuse('broker', 'This action is blocked.');
  if (typeof message !== 'string' || typeof origin !== 'string' || !HEX64.test(agreementHash ?? '')) refuse('broker', 'the browser session challenge is malformed');
  const field = (name) => new RegExp(`^${name}: (.+)$`, 'm').exec(message)?.[1];
  const nonce = field('nonce'), issuedAt = field('issued-at'), expiresAt = field('expires-at');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce ?? '') || !Number.isFinite(Date.parse(issuedAt)) || !Number.isFinite(Date.parse(expiresAt))
    || new Date(Date.parse(issuedAt)).toISOString() !== issuedAt || new Date(Date.parse(expiresAt)).toISOString() !== expiresAt) refuse('broker', 'the browser session challenge is malformed');
  if (Date.parse(expiresAt) <= now || Date.parse(issuedAt) > now + CLOCK_SKEW_MS) refuse('expiry', 'the browser session challenge is expired or from the future');
  const binding = { account: intent.account, 'agreement-hash': agreementHash, authorization: BROKER_AUTHORIZATION, job: intent.job, network: intent.network.name, operation: intent.purchase, 'terms-hash': intent.termsHash, wallet: intent.wallet };
  const expected = [
    `${new URL(origin).host} requests a DACS wallet signature`, '', BROKER_STATEMENT, '',
    `origin: ${origin}`, `purpose: ${BROKER_PURPOSE}`, `address: ${intent.wallet}`,
    ...Object.keys(binding).sort().map((k) => `${k}: ${binding[k]}`),
    `nonce: ${nonce}`, `issued-at: ${issuedAt}`, `expires-at: ${expiresAt}`,
  ].join('\n');
  if (expected !== message) refuse('broker', 'the browser session challenge differs from this purchase, account, wallet or Agreement');
  return { message };
}

// The wallet's own Agreement CREATE approval request (sdk-provider.mjs
// storageProgramAnchor), checked before the session signs it.
export async function checkAgreementCreate(intent, content, { agreementHash, spentOs }) {
  const write = intent.writes.find((w) => w.step === 'agreementCreate');
  if (!write || !plain(content)) refuse('write', 'this intent covers no such wallet write');
  if (content.kind !== DEVNET_CREATE_KIND || content.artifactKind !== 'Agreement') refuse('write', 'the wallet write is not the Agreement record CREATE');
  if (content.jobId !== intent.job || content.logicalAddress !== `dacs3:agreement:${intent.job}`) refuse('job', 'the Agreement CREATE is for a different job');
  if (content.owner !== intent.buyer || content.wallet !== intent.wallet) refuse('parties', 'the Agreement CREATE is owned by a different wallet');
  if (content.contentHash !== agreementHash) refuse('agreement', 'the Agreement CREATE carries a different Agreement than the one checked');
  const stored = content.exactStorageBytes;
  if (typeof stored !== 'string' || stored.length > MAX_INPUT_BYTES) refuse('agreement', 'the Agreement CREATE bytes are not an Agreement');
  const captured = capture(new TextEncoder().encode(stored));
  if (!captured.ok) refuse('agreement', 'the Agreement CREATE bytes could not be read safely');
  const signed = signingBytes(captured.value, AGREEMENT_SEPARATOR, 'PayeeBoundAgreementDocument');
  if (!signed.ok || signed.value.recordHash !== agreementHash) refuse('agreement', 'the stored Agreement differs from the one checked');
  if (content.network !== intent.network.name || content.chainIdentity !== intent.network.chainIdentity) refuse('network', `the Agreement CREATE targets ${content.network} (${content.chainIdentity}), not ${intent.network.name}`);
  if (content.nonce !== write.nonce) refuse('nonce', `the Agreement CREATE uses nonce ${content.nonce}, not the planned ${write.nonce}`);
  const total = typeof content.debit?.totalOs === 'string' && /^(0|[1-9][0-9]*)$/.test(content.debit.totalOs) ? BigInt(content.debit.totalOs) : null;
  if (total === null) refuse('fee', 'the Agreement CREATE shows no exact debit');
  if (total > BigInt(intent.fees.perWriteOs)) refuse('fee', `the Agreement CREATE costs ${formatDem(total)} DEM, above the ${formatDem(BigInt(intent.fees.perWriteOs))} DEM ceiling per write`);
  if (spentOs + total > BigInt(intent.fees.totalOs)) refuse('fee', 'the wallet writes would exceed the approved total fee ceiling');
  return { totalOs: total };
}

// Begin generated combining guard
// Unicode 17.0. Generated by scripts/combining-marks.mjs.
const ranges = [
  [1, "c0-c5 c7-cf d1-d6 d9-dd e0-e5 e7-ef f1-f6 f9-fd ff-10f 112-125 128-130 134-137 139-13e 143-148"],
  [1, "14c-151 154-165 168-17e 1a0-1a1 1af-1b0 1cd-1d4 1e2-1e3 1e6-1eb 1ee-1f0 1f4-1f5 1f8-1f9 1fc-21b"],
  [1, "21e-21f 226-229 22e-22f 232-233 385-386 388-38a 38c 38e-38f 3aa-3af 3ca-3ce 3d3-3d4 400-401 403"],
  [1, "407 40c-40e 419 439 450-451 453 457 45c-45e 476-477 4c1-4c2 4d0-4d3 4d6-4d7 4da-4df 4e2-4e7"],
  [1, "4ea-4f5 4f8-4f9 622-626 6c0 6c2 6d3 929 931 934 958-95f 9dc-9dd 9df a33 a36 a59-a5b a5e b5c-b5d"],
  [1, "c48 dda ddd f76 f78 1e00-1e07 1e0a-1e13 1e18-1e1b 1e1e-1e2d 1e30-1e37 1e3a-1e4b 1e54-1e5b"],
  [1, "1e5e-1e63 1e6a-1e77 1e7c-1e99 1e9b 1ea0-1ea3 1eb8-1ebd 1ec8-1ecf 1ee4-1ee7 1ef2-1ef9 1f00-1f01"],
  [1, "1f08-1f09 1f10-1f11 1f18-1f19 1f20-1f21 1f28-1f29 1f30-1f31 1f38-1f39 1f40-1f41 1f48-1f49"],
  [1, "1f50-1f51 1f59 1f60-1f61 1f68-1f69 1f70-1f7d 1fb0-1fb1 1fb3 1fb6 1fb8-1fbc 1fc1 1fc3 1fc6"],
  [1, "1fc8-1fd1 1fd6 1fd8-1fdb 1fdd-1fe1 1fe4-1fe6 1fe8-1fee 1ff3 1ff6 1ff8-1ffc 212b 219a-219b 21ae"],
  [1, "21cd-21cf 2204 2209 220c 2224 2226 2241 2244 2247 2249 2260 2262 226d-2271 2274-2275 2278-2279"],
  [1, "2280-2281 2284-2285 2288-2289 22ac-22af 22e0-22e3 22ea-22ed 2adc 304c 304e 3050 3052 3054 3056"],
  [1, "3058 305a 305c 305e 3060 3062 3065 3067 3069 3070-3071 3073-3074 3076-3077 3079-307a 307c-307d"],
  [1, "3094 309e 30ac 30ae 30b0 30b2 30b4 30b6 30b8 30ba 30bc 30be 30c0 30c2 30c5 30c7 30c9 30d0-30d1"],
  [1, "30d3-30d4 30d6-30d7 30d9-30da 30dc-30dd 30f4 30f7-30fa 30fe fb1d fb1f fb2a-fb2b fb2e-fb36"],
  [1, "fb38-fb3c fb3e fb40-fb41 fb43-fb44 fb46-fb4e 105c9 105e4 1109a 1109c 110ab 1d15e-1d15f"],
  [1, "1d1bb-1d1bc"],
  [2, "1d5-1dc 1de-1e1 1ec-1ed 1fa-1fb 22a-22d 230-231 390 3b0 1e08-1e09 1e14-1e17 1e1c-1e1d 1e2e-1e2f"],
  [2, "1e38-1e39 1e4c-1e53 1e5c-1e5d 1e64-1e69 1e78-1e7b 1ea4-1eb7 1ebe-1ec7 1ed0-1ee3 1ee8-1ef1"],
  [2, "1f02-1f07 1f0a-1f0f 1f12-1f15 1f1a-1f1d 1f22-1f27 1f2a-1f2f 1f32-1f37 1f3a-1f3f 1f42-1f45"],
  [2, "1f4a-1f4d 1f52-1f57 1f5b 1f5d 1f5f 1f62-1f67 1f6a-1f6f 1f80-1f81 1f88-1f89 1f90-1f91 1f98-1f99"],
  [2, "1fa0-1fa1 1fa8-1fa9 1fb2 1fb4 1fb7 1fc2 1fc4 1fc7 1fd2-1fd3 1fd7 1fe2-1fe3 1fe7 1ff2 1ff4 1ff7"],
  [2, "fb2c-fb2d 1d160-1d164 1d1bd-1d1c0"],
  [-1, "300-343 345-34e 350-36f 483-487 591-5bd 5bf 5c1-5c2 5c4-5c5 5c7 610-61a 64b-65f 670 6d6-6dc"],
  [-1, "6df-6e4 6e7-6e8 6ea-6ed 711 730-74a 7eb-7f3 7fd 816-819 81b-823 825-827 829-82d 859-85b 897-89f"],
  [-1, "8ca-8e1 8e3-8ff 93c 94d 951-954 9bc 9cd 9fe a3c a4d abc acd b3c b4d bcd c3c c4d c55-c56 cbc ccd"],
  [-1, "d3b-d3c d4d dca e38-e3a e48-e4b eb8-eba ec8-ecb f18-f19 f35 f37 f39 f71-f72 f74 f7a-f7d f80"],
  [-1, "f82-f84 f86-f87 fc6 1037 1039-103a 108d 135d-135f 1714-1715 1734 17d2 17dd 18a9 1939-193b"],
  [-1, "1a17-1a18 1a60 1a75-1a7c 1a7f 1ab0-1abd 1abf-1add 1ae0-1aeb 1b34 1b44 1b6b-1b73 1baa-1bab 1be6"],
  [-1, "1bf2-1bf3 1c37 1cd0-1cd2 1cd4-1ce0 1ce2-1ce8 1ced 1cf4 1cf8-1cf9 1dc0-1dff 20d0-20dc 20e1"],
  [-1, "20e5-20f0 2cef-2cf1 2d7f 2de0-2dff 302a-302f 3099-309a a66f a674-a67d a69e-a69f a6f0-a6f1 a806"],
  [-1, "a82c a8c4 a8e0-a8f1 a92b-a92d a953 a9b3 a9c0 aab0 aab2-aab4 aab7-aab8 aabe-aabf aac1 aaf6 abed"],
  [-1, "fb1e fe20-fe2f 101fd 102e0 10376-1037a 10a0d 10a0f 10a38-10a3a 10a3f 10ae5-10ae6 10d24-10d27"],
  [-1, "10d69-10d6d 10eab-10eac 10efa-10efb 10efd-10eff 10f46-10f50 10f82-10f85 11046 11070 1107f"],
  [-1, "110b9-110ba 11100-11102 11133-11134 11173 111c0 111ca 11235-11236 112e9-112ea 1133b-1133c 1134d"],
  [-1, "11366-1136c 11370-11374 113ce-113d0 11442 11446 1145e 114c2-114c3 115bf-115c0 1163f 116b6-116b7"],
  [-1, "1172b 11839-1183a 1193d-1193e 11943 119e0 11a34 11a47 11a99 11c3f 11d42 11d44-11d45 11d97"],
  [-1, "11f41-11f42 1612f 16af0-16af4 16b30-16b36 16ff0-16ff1 1bc9e 1d165-1d169 1d16d-1d172 1d17b-1d182"],
  [-1, "1d185-1d18b 1d1aa-1d1ad 1d242-1d244 1e000-1e006 1e008-1e018 1e01b-1e021 1e023-1e024 1e026-1e02a"],
  [-1, "1e08f 1e130-1e136 1e2ae 1e2ec-1e2ef 1e4ec-1e4ef 1e5ee-1e5ef 1e6e3 1e6e6 1e6ee-1e6ef 1e6f5"],
  [-1, "1e8d0-1e8d6 1e944-1e94a"],
  [-2, "344 f73 f75 f81"],
  [31, "378-379 380-383 38b 38d 3a2 530 557-558 58b-58c 590 5c8-5cf 5eb-5ee 5f5-5ff 70e 74b-74c 7b2-7bf"],
  [31, "7fb-7fc 82e-82f 83f 85c-85d 85f 86b-86f 892-896 984 98d-98e 991-992 9a9 9b1 9b3-9b5 9ba-9bb"],
  [31, "9c5-9c6 9c9-9ca 9cf-9d6 9d8-9db 9de 9e4-9e5 9ff-a00 a04 a0b-a0e a11-a12 a29 a31 a34 a37 a3a-a3b"],
  [31, "a3d a43-a46 a49-a4a a4e-a50 a52-a58 a5d a5f-a65 a77-a80 a84 a8e a92 aa9 ab1 ab4 aba-abb ac6 aca"],
  [31, "ace-acf ad1-adf ae4-ae5 af2-af8 b00 b04 b0d-b0e b11-b12 b29 b31 b34 b3a-b3b b45-b46 b49-b4a"],
  [31, "b4e-b54 b58-b5b b5e b64-b65 b78-b81 b84 b8b-b8d b91 b96-b98 b9b b9d ba0-ba2 ba5-ba7 bab-bad"],
  [31, "bba-bbd bc3-bc5 bc9 bce-bcf bd1-bd6 bd8-be5 bfb-bff c0d c11 c29 c3a-c3b c45 c49 c4e-c54 c57 c5b"],
  [31, "c5e-c5f c64-c65 c70-c76 c8d c91 ca9 cb4 cba-cbb cc5 cc9 cce-cd4 cd7-cdb cdf ce4-ce5 cf0 cf4-cff"],
  [31, "d0d d11 d45 d49 d50-d53 d64-d65 d80 d84 d97-d99 db2 dbc dbe-dbf dc7-dc9 dcb-dce dd5 dd7 de0-de5"],
  [31, "df0-df1 df5-e00 e3b-e3e e5c-e80 e83 e85 e8b ea4 ea6 ebe-ebf ec5 ec7 ecf eda-edb ee0-eff f48"],
  [31, "f6d-f70 f98 fbd fcd fdb-fff 10c6 10c8-10cc 10ce-10cf 1249 124e-124f 1257 1259 125e-125f 1289"],
  [31, "128e-128f 12b1 12b6-12b7 12bf 12c1 12c6-12c7 12d7 1311 1316-1317 135b-135c 137d-137f 139a-139f"],
  [31, "13f6-13f7 13fe-13ff 169d-169f 16f9-16ff 1716-171e 1737-173f 1754-175f 176d 1771 1774-177f"],
  [31, "17de-17df 17ea-17ef 17fa-17ff 181a-181f 1879-187f 18ab-18af 18f6-18ff 191f 192c-192f 193c-193f"],
  [31, "1941-1943 196e-196f 1975-197f 19ac-19af 19ca-19cf 19db-19dd 1a1c-1a1d 1a5f 1a7d-1a7e 1a8a-1a8f"],
  [31, "1a9a-1a9f 1aae-1aaf 1ade-1adf 1aec-1aff 1b4d 1bf4-1bfb 1c38-1c3a 1c4a-1c4c 1c8b-1c8f 1cbb-1cbc"],
  [31, "1cc8-1ccf 1cfb-1cff 1f16-1f17 1f1e-1f1f 1f46-1f47 1f4e-1f4f 1f58 1f5a 1f5c 1f5e 1f7e-1f7f 1fb5"],
  [31, "1fc5 1fd4-1fd5 1fdc 1ff0-1ff1 1ff5 1fff 2065 2072-2073 208f 209d-209f 20c2-20cf 20f1-20ff"],
  [31, "218c-218f 242a-243f 244b-245f 2b74-2b75 2cf4-2cf8 2d26 2d28-2d2c 2d2e-2d2f 2d68-2d6e 2d71-2d7e"],
  [31, "2d97-2d9f 2da7 2daf 2db7 2dbf 2dc7 2dcf 2dd7 2ddf 2e5e-2e7f 2e9a 2ef4-2eff 2fd6-2fef 3040"],
  [31, "3097-3098 3100-3104 3130 318f 31e6-31ee 321f a48d-a48f a4c7-a4cf a62c-a63f a6f8-a6ff a7dd-a7f0"],
  [31, "a82d-a82f a83a-a83f a878-a87f a8c6-a8cd a8da-a8df a954-a95e a97d-a97f a9ce a9da-a9dd a9ff"],
  [31, "aa37-aa3f aa4e-aa4f aa5a-aa5b aac3-aada aaf7-ab00 ab07-ab08 ab0f-ab10 ab17-ab1f ab27 ab2f"],
  [31, "ab6c-ab6f abee-abef abfa-abff d7a4-d7af d7c7-d7ca d7fc-d7ff fa6e-fa6f fada-faff fb07-fb12"],
  [31, "fb18-fb1c fb37 fb3d fb3f fb42 fb45 fdd0-fdef fe1a-fe1f fe53 fe67 fe6c-fe6f fe75 fefd-fefe ff00"],
  [31, "ffbf-ffc1 ffc8-ffc9 ffd0-ffd1 ffd8-ffd9 ffdd-ffdf ffe7 ffef-fff8 fffe-ffff 1000c 10027 1003b"],
  [31, "1003e 1004e-1004f 1005e-1007f 100fb-100ff 10103-10106 10134-10136 1018f 1019d-1019f 101a1-101cf"],
  [31, "101fe-1027f 1029d-1029f 102d1-102df 102fc-102ff 10324-1032c 1034b-1034f 1037b-1037f 1039e"],
  [31, "103c4-103c7 103d6-103ff 1049e-1049f 104aa-104af 104d4-104d7 104fc-104ff 10528-1052f 10564-1056e"],
  [31, "1057b 1058b 10593 10596 105a2 105b2 105ba 105bd-105bf 105f4-105ff 10737-1073f 10756-1075f"],
  [31, "10768-1077f 10786 107b1 107bb-107ff 10806-10807 10809 10836 10839-1083b 1083d-1083e 10856"],
  [31, "1089f-108a6 108b0-108df 108f3 108f6-108fa 1091c-1091e 1093a-1093e 1095a-1097f 109b8-109bb"],
  [31, "109d0-109d1 10a04 10a07-10a0b 10a14 10a18 10a36-10a37 10a3b-10a3e 10a49-10a4f 10a59-10a5f"],
  [31, "10aa0-10abf 10ae7-10aea 10af7-10aff 10b36-10b38 10b56-10b57 10b73-10b77 10b92-10b98 10b9d-10ba8"],
  [31, "10bb0-10bff 10c49-10c7f 10cb3-10cbf 10cf3-10cf9 10d28-10d2f 10d3a-10d3f 10d66-10d68 10d86-10d8d"],
  [31, "10d90-10e5f 10e7f 10eaa 10eae-10eaf 10eb2-10ec1 10ec8-10ecf 10ed9-10ef9 10f28-10f2f 10f5a-10f6f"],
  [31, "10f8a-10faf 10fcc-10fdf 10ff7-10fff 1104e-11051 11076-1107e 110c3-110cc 110ce-110cf 110e9-110ef"],
  [31, "110fa-110ff 11135 11148-1114f 11177-1117f 111e0 111f5-111ff 11212 11242-1127f 11287 11289 1128e"],
  [31, "1129e 112aa-112af 112eb-112ef 112fa-112ff 11304 1130d-1130e 11311-11312 11329 11331 11334 1133a"],
  [31, "11345-11346 11349-1134a 1134e-1134f 11351-11356 11358-1135c 11364-11365 1136d-1136f 11375-1137f"],
  [31, "1138a 1138c-1138d 1138f 113b6 113c1 113c3-113c4 113c6 113cb 113d6 113d9-113e0 113e3-113ff 1145c"],
  [31, "11462-1147f 114c8-114cf 114da-1157f 115b6-115b7 115de-115ff 11645-1164f 1165a-1165f 1166d-1167f"],
  [31, "116ba-116bf 116ca-116cf 116e4-116ff 1171b-1171c 1172c-1172f 11747-117ff 1183c-1189f 118f3-118fe"],
  [31, "11907-11908 1190a-1190b 11914 11917 11936 11939-1193a 11947-1194f 1195a-1199f 119a8-119a9"],
  [31, "119d8-119d9 119e5-119ff 11a48-11a4f 11aa3-11aaf 11af9-11aff 11b0a-11b5f 11b68-11bbf 11be2-11bef"],
  [31, "11bfa-11bff 11c09 11c37 11c46-11c4f 11c6d-11c6f 11c90-11c91 11ca8 11cb7-11cff 11d07 11d0a"],
  [31, "11d37-11d39 11d3b 11d3e 11d48-11d4f 11d5a-11d5f 11d66 11d69 11d8f 11d92 11d99-11d9f 11daa-11daf"],
  [31, "11ddc-11ddf 11dea-11edf 11ef9-11eff 11f11 11f3b-11f3d 11f5b-11faf 11fb1-11fbf 11ff2-11ffe"],
  [31, "1239a-123ff 1246f 12475-1247f 12544-12f8f 12ff3-12fff 13456-1345f 143fb-143ff 14647-160ff"],
  [31, "1613a-167ff 16a39-16a3f 16a5f 16a6a-16a6d 16abf 16aca-16acf 16aee-16aef 16af6-16aff 16b46-16b4f"],
  [31, "16b5a 16b62 16b78-16b7c 16b90-16d3f 16d7a-16e3f 16e9b-16e9f 16eb9-16eba 16ed4-16eff 16f4b-16f4e"],
  [31, "16f88-16f8e 16fa0-16fdf 16fe5-16fef 16ff7-16fff 18cd6-18cfe 18d1f-18d7f 18df3-1afef 1aff4 1affc"],
  [31, "1afff 1b123-1b131 1b133-1b14f 1b153-1b154 1b156-1b163 1b168-1b16f 1b2fc-1bbff 1bc6b-1bc6f"],
  [31, "1bc7d-1bc7f 1bc89-1bc8f 1bc9a-1bc9b 1bca4-1cbff 1ccfd-1ccff 1ceb4-1ceb9 1ced1-1cedf 1cef1-1ceff"],
  [31, "1cf2e-1cf2f 1cf47-1cf4f 1cfc4-1cfff 1d0f6-1d0ff 1d127-1d128 1d1eb-1d1ff 1d246-1d2bf 1d2d4-1d2df"],
  [31, "1d2f4-1d2ff 1d357-1d35f 1d379-1d3ff 1d455 1d49d 1d4a0-1d4a1 1d4a3-1d4a4 1d4a7-1d4a8 1d4ad 1d4ba"],
  [31, "1d4bc 1d4c4 1d506 1d50b-1d50c 1d515 1d51d 1d53a 1d53f 1d545 1d547-1d549 1d551 1d6a6-1d6a7"],
  [31, "1d7cc-1d7cd 1da8c-1da9a 1daa0 1dab0-1deff 1df1f-1df24 1df2b-1dfff 1e007 1e019-1e01a 1e022 1e025"],
  [31, "1e02b-1e02f 1e06e-1e08e 1e090-1e0ff 1e12d-1e12f 1e13e-1e13f 1e14a-1e14d 1e150-1e28f 1e2af-1e2bf"],
  [31, "1e2fa-1e2fe 1e300-1e4cf 1e4fa-1e5cf 1e5fb-1e5fe 1e600-1e6bf 1e6df 1e6f6-1e6fd 1e700-1e7df 1e7e7"],
  [31, "1e7ec 1e7ef 1e7ff 1e8c5-1e8c6 1e8d7-1e8ff 1e94c-1e94f 1e95a-1e95d 1e960-1ec70 1ecb5-1ed00"],
  [31, "1ed3e-1edff 1ee04 1ee20 1ee23 1ee25-1ee26 1ee28 1ee33 1ee38 1ee3a 1ee3c-1ee41 1ee43-1ee46 1ee48"],
  [31, "1ee4a 1ee4c 1ee50 1ee53 1ee55-1ee56 1ee58 1ee5a 1ee5c 1ee5e 1ee60 1ee63 1ee65-1ee66 1ee6b 1ee73"],
  [31, "1ee78 1ee7d 1ee7f 1ee8a 1ee9c-1eea0 1eea4 1eeaa 1eebc-1eeef 1eef2-1efff 1f02c-1f02f 1f094-1f09f"],
  [31, "1f0af-1f0b0 1f0c0 1f0d0 1f0f6-1f0ff 1f1ae-1f1e5 1f203-1f20f 1f23c-1f23f 1f249-1f24f 1f252-1f25f"],
  [31, "1f266-1f2ff 1f6d9-1f6db 1f6ed-1f6ef 1f6fd-1f6ff 1f7da-1f7df 1f7ec-1f7ef 1f7f1-1f7ff 1f80c-1f80f"],
  [31, "1f848-1f84f 1f85a-1f85f 1f888-1f88f 1f8ae-1f8af 1f8bc-1f8bf 1f8c2-1f8cf 1f8d9-1f8ff 1fa58-1fa5f"],
  [31, "1fa6e-1fa6f 1fa7d-1fa7f 1fa8b-1fa8d 1fac7 1fac9-1facc 1fadd-1fade 1faeb-1faee 1faf9-1faff 1fb93"],
  [31, "1fbfb-1ffff 2a6e0-2a6ff 2b81e-2b81f 2ceae-2ceaf 2ebe1-2ebef 2ee5e-2f7ff 2fa1e-2ffff 3134b-3134f"],
  [31, "3347a-e0000 e0002-e001f e0080-e00ff e01f0-effff ffffe-fffff 10fffe-10ffff"],
  [3, "1f82-1f87 1f8a-1f8f 1f92-1f97 1f9a-1f9f 1fa2-1fa7 1faa-1faf"],
];

// Local guard against slow input. Negative counts extend the run, positive
// counts start a new one with the trailing non-starters of a decomposition.
const contributions = new Int8Array(0x110000);
for (const [count, group] of ranges) {
    for (const range of group.split(" ")) {
        const [start, end = start] = range.split("-").map((hex) => parseInt(hex, 16));
        // A code point unknown to the table or runtime extends the run by one.
        contributions.fill(count === 31 ? -1 : count, start, end + 1);
        if (count === 31)
            continue;
        for (let point = start; point <= end; point++) {
            if (/\p{Cn}/u.test(String.fromCodePoint(point)))
                contributions[point] = -1;
        }
    }
}
function assertCombiningMarkLimit(text) {
    let run = 0;
    for (let i = 0; i < text.length; i++) {
        const point = text.codePointAt(i);
        const count = contributions[point];
        run = count < 0 ? run - count : count;
        if (run > 30) {
            throw new Error("canonical form: more than 30 combining marks in a row at offset " + i, { code: "canonical.unicode_invalid" });
        }
        if (point > 0xffff)
            i++;
    }
}

// End generated combining guard
