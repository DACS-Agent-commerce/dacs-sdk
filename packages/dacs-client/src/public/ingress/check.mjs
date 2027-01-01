import { baseUnits, canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { capture, checkAmount, MAX_INPUT_BYTES, refusal, signingBytes } from '@kynesyslabs/dacs/ingress/v1';
import { deepFreeze } from '../../util/deep-freeze.mjs';
import { OWN_NETWORK_NOTICE, PAGE_NETWORK, validatePageNetwork } from './network.mjs';

export { PAGE_NETWORK };
export const PURCHASE_PROFILE = 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1';
export const DEM_RAIL = 'demos-native:DEM';
// How far a server timestamp may lie ahead of this browser's clock.
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** Minimum time left before the earliest payment deadline to issue or sign a first payment. The page and the wallet's guard share it. */
export const PAYMENT_SIGN_MIN_LEFT_MS = 2 * 60 * 1000;
const MAX_PROMPT_LIFETIME_MS = 15 * 60 * 1000;
const STATEMENT = 'Approve exactly this DEM testnet purchase. Your wallet will ask separately before any transaction is sent.';
const LINE_SOURCES = Object.freeze({
  origin: 'page', purpose: 'page', address: 'page', account: 'host', amount: 'seller', 'amount-os': 'seller',
  commitment: 'host', 'dacs-agreement': 'host', 'dacs-commitment': 'host', 'dacs-commitment-signer': 'seller',
  'dacs-job': 'host', listing: 'seller', 'listing-hash': 'seller', network: 'page', 'network-identity': 'page',
  operation: 'host', payee: 'seller', rail: 'page', seller: 'seller', 'terms-hash': 'host', nonce: 'host',
  'issued-at': 'page', 'expires-at': 'page',
});
const WITH_JOB = Object.keys(LINE_SOURCES);
const WITHOUT_JOB = WITH_JOB.filter(name => !name.startsWith('dacs-'));
const SENTENCES = Object.freeze({
  'PROMPT-UNREADABLE': 'the approval text is not plain readable text.',
  'PROMPT-FORM': 'the approval text is not in the form this page knows.',
  'PROMPT-ORIGIN': 'the approval text was made for another website or another purpose.',
  'PROMPT-WALLET': 'the approval text names another wallet than yours.',
  'PROMPT-NETWORK': 'the approval text names another network or payment rail than this page accepts.',
  'PROMPT-TIME': 'this page cannot confirm that the approval is valid now. Check the time or ask for a new approval.',
  'LISTING-SIGNATURE': 'the seller’s signature on the Listing could not be confirmed in this browser.',
  'PROMPT-LISTING': 'the signed Listing is invalid for this approval or does not match the approval text.',
  'PROMPT-TERMS': 'the approval text does not match the purchase terms this site sent.',
  'PROMPT-PROFILE': 'this page does not know this kind of purchase.',
});

function refuse(code, field) {
  const sentence = SENTENCES[code] ?? 'the data this site sent could not be read safely.';
  return deepFreeze({ ...refusal(code), ...(field ? { field } : {}), words: `This text was not signed: ${sentence}` });
}

const member = (obj, key) => obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined;
const textOf = value => typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
const field = (obj, key) => textOf(member(obj, key));
const label = (id, version) => id !== undefined && version !== undefined ? `${id}@v${version}` : undefined;
const listingError = (name = 'listing') => refuse('PROMPT-LISTING', name);

export async function checkListing(bytes, verify) {
  const captured = capture(bytes);
  if (!captured.ok) return refuse(captured.error.code, 'listing');
  const signed = signingBytes(captured.value, 'dacs-listing:v1:', 'Listing');
  if (!signed.ok) return refuse(signed.error.code, 'listing');
  const { value } = captured.value;
  const seller = member(member(member(value, 'seller'), 'identity'), 'presentedBy');
  const sig = member(value, 'signature');
  const signature = member(sig, 'value');
  const invalid = () => refuse('LISTING-SIGNATURE', 'listing');
  if (typeof seller !== 'string' || !/^did:demos:agent:[0-9a-f]{64}$/.test(seller)
    || member(sig, 'signer') !== seller || member(sig, 'algorithm') !== 'ed25519'
    || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(signature)
    || typeof verify !== 'function') return invalid();
  const hex = seller.slice('did:demos:agent:'.length);
  try {
    const key = Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));
    const raw = atob(signature.replaceAll('-', '+').replaceAll('_', '/'));
    const proof = Uint8Array.from(raw, c => c.charCodeAt(0));
    if (await verify(key, proof, signed.value.bytes) !== true) return invalid();
  } catch { return invalid(); }
  return deepFreeze({ ok: true, value: { value, hash: signed.value.recordHash, seller, payee: `0x${hex}` } });
}

const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const tag = Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag).get;
const byteLength = Object.getOwnPropertyDescriptor(typedArray, 'byteLength').get;

function readable(input) {
  try {
    if (tag.call(input) !== 'Uint8Array' || byteLength.call(input) > MAX_INPUT_BYTES) return null;
    const bytes = new Uint8Array(input);
    for (const b of bytes) if (b !== 10 && (b < 32 || b > 126)) return null;
    return new TextDecoder().decode(bytes);
  } catch { return null; }
}

function isoTime(text) {
  const ms = Date.parse(text);
  return Number.isFinite(ms) && new Date(ms).toISOString() === text ? ms : NaN;
}

function clock(own) {
  try { return own.now(); } catch { return NaN; }
}

function commitment(line, chainIdentity) {
  return sha256Hex(canonicalize({
    domain: 'dacs-chatgpt-plugin/fixed-price-dem-purchase-commitment/v1',
    operation: line.operation, termsHash: line['terms-hash'], listing: line.listing, listingHash: line['listing-hash'],
    payer: line.address, payee: line.payee, amountOs: line['amount-os'], network: line.network, rail: line.rail,
    domainMode: 'public-chain-read', chainIdentity,
  }));
}

function checkTerms(bytes, line, hasJob, pageNetwork) {
  const captured = capture(bytes);
  if (!captured.ok) return refuse(captured.error.code, 'terms');
  if (captured.value.canonicalHash !== line['terms-hash']) return refuse('PROMPT-TERMS', 'terms-hash');
  const t = captured.value.value;
  const buyer = member(t, 'buyer'), price = member(t, 'price'), listing = member(t, 'listing'), seller = member(t, 'seller');
  const amount = field(price, 'amount'), chain = field(member(t, 'domain'), 'chainIdentity');
  const fields = {
    address: field(buyer, 'wallet'), account: field(buyer, 'accountId'),
    amount: amount === undefined ? undefined : `${amount} DEM`, 'amount-os': field(price, 'amountOs'),
    ...(hasJob ? { 'dacs-job': field(member(t, 'protocol'), 'jobId') } : {}),
    listing: label(field(listing, 'listingId'), field(listing, 'version')), 'listing-hash': field(listing, 'contentHash'),
    network: field(t, 'network'), 'network-identity': chain === undefined ? undefined : `genesis ${chain}`,
    payee: field(seller, 'payee'), rail: field(t, 'rail'), seller: field(seller, 'claim'),
  };
  for (const [name, value] of Object.entries(fields)) if (line[name] !== value) return refuse('PROMPT-TERMS', name);
  if (line.commitment !== commitment(line, pageNetwork.chainIdentity)) return refuse('PROMPT-TERMS', 'commitment');
  if (member(t, 'profile') !== PURCHASE_PROFILE) return refuse('PROMPT-PROFILE', 'profile');
}

function checkSeller({ value, hash, seller, payee }, line, hasJob, now) {
  const pricing = member(value, 'pricing'), price = member(pricing, 'price');
  const amount = checkAmount(member(price, 'amount'), 9);
  if (member(pricing, 'kind') !== 'fixed' || member(price, 'currency') !== 'DEM' || !amount.ok) return listingError();
  if (!hasJob) {
    const period = member(value, 'validity');
    const start = member(period, 'notBefore'), end = member(period, 'notAfter');
    if (!Number.isSafeInteger(start) || (end !== undefined && !Number.isSafeInteger(end))
      || now < start || (end !== undefined && now > end)) return listingError();
  }
  if (line.amount !== `${amount.value} DEM`) return listingError('amount');
  if (line['amount-os'] !== baseUnits(amount.value, 9)) return listingError('amount-os');
  if (hasJob && line['dacs-commitment-signer'] !== seller) return listingError('dacs-commitment-signer');
  if (line.listing !== label(field(value, 'listingId'), field(value, 'listingVersion'))) return listingError();
  if (line['listing-hash'] !== hash) return listingError('listing-hash');
  if (line.payee !== payee) return listingError('payee');
  if (line.seller !== seller) return listingError('seller');
}

export async function checkPrompt(parts, own) {
  const pageNetwork = validatePageNetwork(PAGE_NETWORK);
  if (!pageNetwork) return refuse('PROMPT-NETWORK', 'network-identity');
  const text = readable(parts?.message);
  if (text === null) return refuse('PROMPT-UNREADABLE');
  const raw = text.split('\n', WITH_JOB.length + 5);
  const hasJob = raw.length === WITH_JOB.length + 4;
  const names = hasJob ? WITH_JOB : WITHOUT_JOB;
  if (raw.length !== names.length + 4 || raw[1] !== '' || raw[2] !== STATEMENT || raw[3] !== '') return refuse('PROMPT-FORM');
  const lines = [];
  const line = Object.create(null);
  for (const [i, name] of names.entries()) {
    const match = /^([a-z-]+): (.+)$/.exec(raw[i + 4]);
    if (match?.[1] !== name) return refuse('PROMPT-FORM');
    line[name] = match[2];
    lines.push({ name, value: match[2], from: LINE_SOURCES[name] });
  }
  let host;
  try { host = new URL(own.origin).host; } catch { return refuse('PROMPT-ORIGIN', 'requester'); }
  if (raw[0] !== `${host} requests a DACS wallet signature`
    && raw[0] !== `${own.origin} requests a DACS wallet signature`) return refuse('PROMPT-ORIGIN', 'requester');
  if (line.origin !== own.origin) return refuse('PROMPT-ORIGIN', 'origin');
  if (line.purpose !== own.purpose) return refuse('PROMPT-ORIGIN', 'purpose');
  if (line.address !== own.wallet) return refuse('PROMPT-WALLET', 'address');
  if (line.network !== pageNetwork.name) return refuse('PROMPT-NETWORK', 'network');
  if (line['network-identity'] !== `genesis ${pageNetwork.chainIdentity}`) return refuse('PROMPT-NETWORK', 'network-identity');
  if (line.rail !== DEM_RAIL) return refuse('PROMPT-NETWORK', 'rail');
  const now = clock(own), issued = isoTime(line['issued-at']), expiresAt = isoTime(line['expires-at']);
  if (!Number.isFinite(now) || !(issued <= now + CLOCK_SKEW_MS)) return refuse('PROMPT-TIME', 'issued-at');
  if (!(expiresAt > now) || !(expiresAt > issued) || expiresAt - issued > MAX_PROMPT_LIFETIME_MS) return refuse('PROMPT-TIME', 'expires-at');
  const listed = await checkListing(parts.listing, own.verify);
  if (!listed.ok) return listed;
  const mismatch = checkSeller(listed.value, line, hasJob, now) ?? checkTerms(parts.terms, line, hasJob, pageNetwork);
  if (mismatch) return mismatch;
  const value = { text, hash: sha256Hex(text), lines, listing: listed.value.value, expiresAt };
  return deepFreeze({ ok: true, value: pageNetwork.profileHash === 'public' ? value : { ...value, notice: OWN_NETWORK_NOTICE } });
}

// The page's own.now must count elapsed time while the dialog is open,
// even if the browser's wall clock moves back.
export function approvePrompt(parts, own, show) {
  return async request => {
    if (request?.method !== 'sign') return false;
    const { message } = request;
    if (typeof message !== 'string' || message.length > MAX_INPUT_BYTES) {
      await show(refuse('PROMPT-UNREADABLE'));
      return false;
    }
    const started = clock(own);
    const checked = await checkPrompt({
      message: new TextEncoder().encode(message), terms: parts?.terms, listing: parts?.listing,
    }, { ...own, now: () => started });
    const decision = await show(checked);
    if (!checked.ok || decision !== true) return false;
    const after = clock(own);
    if (!Number.isFinite(after) || !(checked.value.expiresAt > Math.max(started, after))) {
      await show(refuse('PROMPT-TIME', 'expires-at'));
      return false;
    }
    return true;
  };
}
