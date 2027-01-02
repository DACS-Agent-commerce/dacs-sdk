import { isNfc } from '../dacs/nfc.mjs';
import { activeRig, matchesRigProfile, networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { constants, open } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { types as nodeTypes } from 'node:util';
import { DACS_STANDARD_PIN, MAX_DOMAINS, admitRawJson, ageWords, canonicalize, deriveRfqPriceBand, isCanonicalBase64Url, readAgeSetting, validateRfqProposal } from '@kynesyslabs/dacs';
import { MODULE_NAMES, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION, capture, checkClaim } from '@kynesyslabs/dacs/ingress/v1';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_REFUSED_CHAIN_IDENTITIES,
  TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES, installedRelays, isPublicEndpoint, parseRelay, selectedNodeEndpoint } from '@kynesyslabs/dacs/wire';
import { SELLER_PROFILE } from '../dacs/session-admission.mjs';
import { normalizeDemAmount, rebuildListingDraft } from '../dacs/listing.mjs';
import { LISTING_WITHOUT_NONCE, listingDraftTerms } from '../dacs/listing.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES } from '../dacs/wallet-transactions.mjs';
import { purchasedReportSize } from '../devnet-demo/deliverable.mjs';
import { DEFAULT_SELLER_MAX_JOBS } from '../dacs/seller-capacity-defaults.mjs';
import { receiptFeeCeilingsConfig } from '../dacs/receipt-fee-ceilings.mjs';
import { sellerApprovalSettings, SELLER_POLICY_DEFAULTS } from '../devnet-demo/approval-settings.mjs';
import { SellerConfigError } from './config-error.mjs';

// The size limit of seller.json, the format string it carries and the names of the four files in the data directory:
// the seller key, the delegated sessions key, the config and the approval ledger both seller approvers share.
export const CONFIG_MAX_BYTES = 65_536;
const PROFILE_MAX_BYTES = 65_536;
const PACKAGED_PROFILE_URL = new URL('../../PROFILE.json', import.meta.url);
export const SELLER_CONFIG_FORMAT = 'dacs-seller-config/v1';
export const SELLER_KEY_FILE = 'seller-key.json';
export const SELLER_SESSION_KEY_FILE = 'seller-session-key.json';
export const SELLER_CONFIG_FILE = 'seller.json';
export const SELLER_APPROVAL_LEDGER_FILE = 'seller-approvals.jsonl';
const CONFIG_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// The fields whose null is a real choice: no Directory hint, and the seller policy default for approval.
const NULL_IS_A_CHOICE_FIELDS = new Set(['directoryOrigin', 'sellerApproval']);
const MAX_TAGS = 16, MAX_TAG_LENGTH = 32, MAX_SHORT_TEXT = 200, MAX_DESCRIPTION = 2000;
const MAX_PRICE_SIGNIFICANT_DIGITS = 15, MAX_PORT = 65535;
const APPROVAL_MODES = ['manual', 'policy'];
const FIXED_LISTING_KEYS = ['listingId', 'displayName', 'title', 'description', 'category', 'tags', 'priceDem', 'deadlineSecAfterCommit'];
const REQUIRED_LISTING_KEYS = FIXED_LISTING_KEYS.filter(key => key !== 'priceDem');
const LISTING_KEYS = [...FIXED_LISTING_KEYS, 'band'];
const BAND_INTEGERS = ['listing.band.maxTurns', 'listing.band.timeoutSec'];
const BAND_PERCENTAGES = ['listing.band.minPct', 'listing.band.maxPct'];
const CLOCK_ERRORS = {
  clockUncertaintyMs: 'two_sided_clock_bound_missing',
  maxFutureSkewMs: 'two_sided_future_skew_missing',
};
// Operator fields a config may leave out: `init` writes none of them.
const OPTIONAL_KEYS = ['networkProfile', 'profile', 'maxRecords', 'maxJobs', 'enrollmentAttestationKey', 'receiptFeeCeilings', 'rpcChainIdentity', 'delegatedSessions',
  ...(LISTING_WITHOUT_NONCE ? ['ownCredentials'] : []), 'credentialAges', 'commitOnSignature', 'negotiation', ...Object.keys(CLOCK_ERRORS)];
const CONFIG_KEYS = ['format', 'dataDirectory', 'keyPath', 'rpcUrl', 'publicOrigin', 'listener', 'directoryOrigin', 'listing', 'service', 'sellerApproval', ...OPTIONAL_KEYS];
const PROFILE_KEYS = ['id', 'revision', 'standardRevision', 'documentVersions', 'chainIdentity', 'policyDigest', 'enabled'];
const VISIBLE_ASCII_RE = /^[!-~]{1,160}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const REFUSED_CHAIN_IDENTITIES = new Set([...TP1_REFUSED_CHAIN_IDENTITIES, ...TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES]);
const TALK_CAPS = ['negotiation.maxOpenTalks', 'negotiation.maxOpenPerBuyer'];
const KNOWN_NUMERIC_FIELDS = new Set([
  ...TALK_CAPS,
  ...BAND_INTEGERS, ...BAND_PERCENTAGES,
  'listing.priceDem', 'listing.deadlineSecAfterCommit', 'listener.port',
  'service.expectedSizeBytes', 'sellerApproval.maxWritesPerHour', 'maxRecords', 'maxJobs',
]);
// An Ed25519 public key in canonical base64url: 32 bytes are 43 characters.
const ATTESTATION_KEY_LENGTH = 43, ATTESTATION_KEY_BYTES = 32;
const RECEIPT_FEE_CEILING_KEYS = ['payFeeCeilingOs', 'anchorFeeCeilingOs'];

export { SellerConfigError };
const fail = (field, cause, code = 'seller_config_invalid', canonical) => {
  throw new SellerConfigError(code, field, cause, canonical);
};
const requireValue = (valid, field) => { if (!valid) fail(field); };
const pathOf = (prefix, key) => prefix ? prefix + '.' + key : key;
// Whether a refusal names only known fields: in the two-sided build and in the groups that only two-sided orders have.
const knownFieldsOnly = field => LISTING_WITHOUT_NONCE || /^(negotiation|profile|credentialAges)\b/.test(field);
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function closed(value, keys, prefix, required = keys) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), prefix || '$');
  for (const key of Object.keys(value)) requireValue(keys.includes(key), knownFieldsOnly(prefix) ? prefix || '$' : pathOf(prefix, key));
  for (const key of required) requireValue(Object.hasOwn(value, key), pathOf(prefix, key));
}

/** Read the relay from a captured negotiation group without admitting the group itself. */
export function sellerRelay(negotiation) {
  if (negotiation === undefined) return null;
  requireValue(!nodeTypes.isProxy(negotiation) && isPlainObject(negotiation), 'negotiation');
  const relay = parseRelay(Object.getOwnPropertyDescriptor(negotiation, 'relay')?.value);
  requireValue(relay !== null, 'negotiation.relay');
  return relay;
}

function absolutePath(value, field) {
  requireValue(typeof value === 'string' && isAbsolute(value) && normalize(value) === value && !value.endsWith('/') && !value.includes('\0'), field);
}
function httpsUrl(value, field) {
  requireValue(typeof value === 'string' && /^https:\/\/[^/\\]/.test(value) && !/[\\\s?#]/.test(value), field);
  let url;
  try { url = new URL(value); } catch (cause) { fail(field, cause); }
  requireValue(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash, field);
  return url;
}
// The node root `rpcUrl` names, with its closing `/` (`https://h` and `https://h/` are one root); http only under the approved chain
// identity. A refusal is rpc_url_not_canonical_root when the scheme is allowed but credentials, a path, a query or a fragment follow.
function nodeRoot(rpcUrl, chainIdentity) {
  const options = { chainIdentity };
  const root = typeof rpcUrl === 'string' ? selectedNodeEndpoint(rpcUrl, options) ?? selectedNodeEndpoint(`${rpcUrl}/`, options) : null;
  if (root !== null) return root;
  let protocol;
  try { ({ protocol } = new URL(rpcUrl)); } catch { protocol = null; }
  const schemeAllowed = typeof rpcUrl === 'string' && (protocol === 'https:' || (protocol === 'http:' && chainIdentity === networkIdentityRecord().chainIdentity));
  return fail('rpcUrl', undefined, schemeAllowed ? 'rpc_url_not_canonical_root' : 'seller_config_invalid');
}
function origin(value, field) {
  const rig = activeRig();
  if (rig) return requireValue((field === 'directoryOrigin' ? rig.directoryOrigins : rig.sellerOrigins).includes(value), field);
  const url = httpsUrl(value, field);
  if (!isPublicEndpoint(value) || value !== url.origin) fail(field, undefined, 'seller_config_invalid', url.origin);
}
function positiveInteger(value, field, maximum = Number.MAX_SAFE_INTEGER) {
  requireValue(Number.isSafeInteger(value) && value > 0 && value <= maximum, field);
}
// A fractional token can round to a safe integer during JSON decoding.
function wholeNumber(token) {
  const [coefficient, exponent = '0'] = token.split(/[eE]/);
  const [whole, fraction = ''] = coefficient.split('.');
  const places = fraction.length - Number(exponent);
  return places <= 0 || !/[1-9]/.test((whole + fraction).slice(-places));
}
function decimalParts(token) {
  const unsigned = token.startsWith('-') ? token.slice(1) : token;
  const [coefficient, exponent = '0'] = unsigned.split(/[eE]/);
  const [whole, fraction = ''] = coefficient.split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (digits === '') return { negative: false, digits: '', exponent: 0n };
  const trimmed = digits.replace(/0+$/, '');
  return {
    negative: token.startsWith('-'),
    digits: trimmed,
    exponent: BigInt(exponent) - BigInt(fraction.length) + BigInt(digits.length - trimmed.length),
  };
}
// A decimal percentage token must round-trip numerically through JSON so wire arithmetic matches the written decimal.
function exactPercentage(token, field) {
  const value = Number(token);
  const written = decimalParts(token);
  const kept = Number.isFinite(value) ? decimalParts(JSON.stringify(value)) : null;
  if (kept === null || written.negative !== kept.negative || written.digits !== kept.digits || written.exponent !== kept.exponent) {
    const error = new SellerConfigError('seller_config_invalid', field, new RangeError('percentage cannot be kept exactly'));
    error.hint = 'Use a percentage that keeps its exact decimal value.';
    error.message += ' ' + error.hint;
    throw error;
  }
}
function negotiationConfig(value) {
  closed(value, ['relay', 'maxOpenTalks', 'maxOpenPerBuyer', 'settings'], 'negotiation');
  positiveInteger(value.maxOpenTalks, 'negotiation.maxOpenTalks');
  positiveInteger(value.maxOpenPerBuyer, 'negotiation.maxOpenPerBuyer', value.maxOpenTalks);
  const { settings } = value;
  closed(settings, ['answerMode', 'lowestPrice', 'aimPrice'], 'negotiation.settings', ['answerMode']);
  requireValue(['rules', 'ask'].includes(settings.answerMode), 'negotiation.settings.answerMode');
  for (const key of ['lowestPrice', 'aimPrice']) {
    if (!Object.hasOwn(settings, key)) continue;
    const amount = settings[key];
    let valid = false;
    try { valid = normalizeDemAmount(amount).amount === amount && amount.split('.')[0].length <= 18; }
    catch { /* A decimal error may contain the private amount. */ }
    requireValue(valid, 'negotiation.settings.' + key);
  }
  const relay = parseRelay(value.relay);
  requireValue(relay !== null, 'negotiation.relay');
  return relay;
}
const PIN_KEYS = ['chainIdentity', 'chainId', 'relay'];
const sameRelay = (left, right) => left !== null && right !== null && Object.keys(right).every(key => left[key] === right[key]);
function checkInstalledPin(pin) {
  requireValue(pin !== null && typeof pin === 'object' && !Array.isArray(pin) && !nodeTypes.isProxy(pin), '$');
  requireValue(Reflect.ownKeys(pin).length === PIN_KEYS.length && PIN_KEYS.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(pin, key);
    return descriptor !== undefined && 'value' in descriptor;
  }), '$');
  const rig = activeRig();
  const expectedChainIdentity = rig?.chain.genesisHash ?? TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
  requireValue(typeof pin.chainIdentity === 'string' && HEX64_RE.test(pin.chainIdentity)
    && pin.chainIdentity === expectedChainIdentity, '$');
  requireValue(Number.isSafeInteger(pin.chainId) && pin.chainId >= 0 && !Object.is(pin.chainId, -0)
    && (!rig || pin.chainId === rig.signatureChainId), '$');
  const relay = parseRelay(pin.relay);
  requireValue(relay !== null, '$');
  return relay;
}
function checkNegotiation(value, installation = {}) {
  const { installedRelays: pins, sellerRelay } = installation;
  requireValue(Array.isArray(pins) && pins.length === 1 && typeof sellerRelay === 'function', '$');
  const pinned = checkInstalledPin(pins[0]);
  const relay = negotiationConfig(value);
  requireValue(sameRelay(relay, pinned), 'negotiation.relay');
  let approved;
  try { approved = parseRelay(sellerRelay(relay)); } catch { fail('negotiation.relay'); }
  requireValue(sameRelay(approved, pinned), 'negotiation.relay');
}
function price(value) {
  let result;
  try {
    if (typeof value === 'number') {
      value = String(value);
      const [coefficient, exponent] = value.split('e-');
      if (exponent !== undefined) value = '0.' + '0'.repeat(Number(exponent) - 1) + coefficient.replace('.', '');
    }
    result = normalizeDemAmount(value);
  } catch (cause) { fail('listing.priceDem', cause); }
  requireValue(BigInt(result.amountOs) <= BigInt(Number.MAX_SAFE_INTEGER), 'listing.priceDem');
  return result.amount;
}
// Only inspect grammar already checked by raw admission, including when its
// numeric profile refused. Keep exact price digits and attach numeric failures
// to their fields without parsing an inadmissible config into an object.
function checkRawValues(bytes, numericCause, listing) {
  const tokens = new TextDecoder().decode(bytes).match(/"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[:{},\[\]]/g);
  let index = 0;
  const text = token => {
    const decoded = JSON.parse(token);
    if (LISTING_WITHOUT_NONCE ? !isNfc(decoded) : decoded.normalize('NFC') !== decoded) fail('$', new TypeError('non-NFC JSON text'));
    return decoded;
  };
  function value(field) {
    const token = tokens[index++];
    if (token === '{' || token === '[') {
      const end = token === '{' ? '}' : ']'; let child = 0;
      while (tokens[index] !== end) {
        const key = token === '{' ? text(tokens[index++]) : String(child++);
        if (token === '{') index += 1; // colon
        value(pathOf(field, key));
        if (tokens[index] === ',') index += 1;
      }
      index += 1; return;
    }
    if (token.startsWith('"')) { text(token); return; }
    if (!/^-?\d/.test(token)) return;
    if (Object.hasOwn(CLOCK_ERRORS, field) && !wholeNumber(token)) fail(field, numericCause, CLOCK_ERRORS[field]);
    if (numericCause) assertNumberAdmitted(token, field, numericCause);
    if (TALK_CAPS.includes(field) || BAND_INTEGERS.includes(field)
        || (field === 'listing.deadlineSecAfterCommit' && Object.hasOwn(listing ?? {}, 'band'))) requireValue(wholeNumber(token), field);
    if (BAND_PERCENTAGES.includes(field)) exactPercentage(token, field);
    if (field === 'listing.priceDem') requireValue(significantDigits(token) <= MAX_PRICE_SIGNIFICANT_DIGITS, field);
  }
  value('');
}
// A number the profile refused fails at its own field, or at the document where only known fields are named.
function assertNumberAdmitted(token, field, numericCause) {
  try { admitRawJson(Buffer.from(token)); } catch {
    if (Object.hasOwn(CLOCK_ERRORS, field)) fail(field, numericCause, CLOCK_ERRORS[field]);
    fail(KNOWN_NUMERIC_FIELDS.has(field) || !knownFieldsOnly(field) ? field || '$' : '$', numericCause);
  }
}
const significantDigits = token => token.split(/[eE]/)[0].replace(/[-.]/g, '').replace(/^0+/, '').length;
function bandConfig(value) {
  const field = 'listing.band';
  try {
    const required = ['bandCenter', 'minPct', 'maxPct', 'maxTurns'];
    closed(value, [...required, 'timeoutSec', 'rfqInitiator'], field, required);
    const band = { timeoutSec: 600, rfqInitiator: 'buyer', ...value };
    const { bandCenter, minPct, maxPct, maxTurns, timeoutSec, rfqInitiator } = band;
    closed(bandCenter, ['amount', 'currency'], field);
    requireValue(bandCenter.currency === 'DEM' && rfqInitiator === 'buyer', field);
    requireValue(Number.isInteger(maxTurns) && maxTurns >= 2 && maxTurns <= 4, field);
    requireValue(Number.isInteger(timeoutSec) && timeoutSec >= 60 && timeoutSec <= 14_400, field);
    const pricing = { kind: 'negotiable', bandCenter, minPct, maxPct };
    const { minimum, maximum } = deriveRfqPriceBand(pricing);
    for (const { amount } of [bandCenter, minimum, maximum]) {
      requireValue(typeof amount === 'string' && /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/.test(amount), field);
    }
    for (const price of [minimum, maximum]) validateRfqProposal({ rfqProposalVersion: '1', price }, pricing);
    return band;
  } catch (cause) {
    if (cause instanceof SellerConfigError && cause.field === field) throw cause;
    fail(field, cause);
  }
}
function listingConfig(value) {
  const range = Object.hasOwn(value ?? {}, 'band');
  closed(value, LISTING_KEYS, 'listing', range ? REQUIRED_LISTING_KEYS : FIXED_LISTING_KEYS);
  requireValue(range !== Object.hasOwn(value, 'priceDem'), 'listing.band');
  for (const [key, maximum] of [['displayName', MAX_SHORT_TEXT], ['title', MAX_SHORT_TEXT], ['description', MAX_DESCRIPTION]]) {
    if (value[key] !== null) requireValue(typeof value[key] === 'string' && value[key].length <= maximum, 'listing.' + key);
  }
  if (value.listingId !== null) requireValue(typeof value.listingId === 'string' && /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/.test(value.listingId), 'listing.listingId');
  if (value.category !== null) requireValue(typeof value.category === 'string' && value.category.split('.').every(part => part.length > 0), 'listing.category');
  if (value.tags !== null) requireValue(Array.isArray(value.tags) && value.tags.length <= MAX_TAGS && value.tags.every(tag => typeof tag === 'string' && tag.length <= MAX_TAG_LENGTH), 'listing.tags');
  if (!range && value.priceDem !== null) price(value.priceDem);
  if (range || value.deadlineSecAfterCommit !== null) positiveInteger(value.deadlineSecAfterCommit, 'listing.deadlineSecAfterCommit',
    range ? Math.floor(Number.MAX_SAFE_INTEGER / 1000) : Number.MAX_SAFE_INTEGER);
  return range ? { ...value, band: bandConfig(value.band) } : value;
}
function listenerConfig(value) {
  requireValue(value !== null && typeof value === 'object' && ['proxy', 'tls'].includes(value.mode), 'listener.mode');
  closed(value, value.mode === 'proxy' ? ['mode', 'host', 'port'] : ['mode', 'host', 'port', 'certificatePath', 'privateKeyPath'], 'listener');
  if (value.host !== null) requireValue(typeof value.host === 'string' && value.host.length > 0 && !/[\s\0]/.test(value.host)
    && (value.mode === 'tls' || ['127.0.0.1', '::1'].includes(value.host)), 'listener.host');
  if (value.port !== null) positiveInteger(value.port, 'listener.port', MAX_PORT);
  if (value.mode === 'tls') for (const key of ['certificatePath', 'privateKeyPath']) if (value[key] !== null) absolutePath(value[key], 'listener.' + key);
}
function serviceConfig(value) {
  requireValue(value !== null && typeof value === 'object' && ['fixed-text', 'text-module'].includes(value.kind), 'service.kind');
  if (value.kind === 'text-module') {
    closed(value, ['kind', 'modulePath', 'expectedSizeBytes'], 'service', ['kind', 'modulePath']);
    if (value.modulePath !== null) absolutePath(value.modulePath, 'service.modulePath');
    if (Object.hasOwn(value, 'expectedSizeBytes')) positiveInteger(value.expectedSizeBytes, 'service.expectedSizeBytes', MAX_STORAGE_ARTIFACT_BYTES);
    return;
  }
  closed(value, ['kind', 'text'], 'service');
  if (value.text !== null) requireValue(typeof value.text === 'string' && value.text.length > 0 && Buffer.byteLength(value.text, 'utf8') <= MAX_STORAGE_ARTIFACT_BYTES
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(value.text), 'service.text');
}
function approvalConfig(value) {
  closed(value, value?.mode === 'manual' ? ['mode'] : ['mode', ...Object.keys(SELLER_POLICY_DEFAULTS)], 'sellerApproval', ['mode']);
  requireValue(APPROVAL_MODES.includes(value.mode), 'sellerApproval.mode');
  let settings;
  // The kit's settings check names the failing limit in its message; that name becomes the refused field.
  try { settings = sellerApprovalSettings(value); }
  catch (cause) { fail(cause.message.match(/sellerApproval(?:\.[A-Za-z]+)?/)?.[0] ?? 'sellerApproval', cause); }
  if (settings.mode === 'policy') requireValue(BigInt(settings.maxWriteTotalOs) <= BigInt(SELLER_POLICY_DEFAULTS.maxWriteTotalOs), 'sellerApproval.maxWriteTotalOs');
  return settings;
}
// The node's enrollment attestation key, as the verified enrollment reader requires its trusted node pin's key.
function attestationKey(value) {
  requireValue(typeof value === 'string' && value.length === ATTESTATION_KEY_LENGTH && isCanonicalBase64Url(value)
    && Buffer.from(value, 'base64url').length === ATTESTATION_KEY_BYTES, 'enrollmentAttestationKey');
}
// The host's own ceiling check (exact pair, canonical OS text, combined bound), and above zero. Returns its frozen copy.
function receiptFeeCeilings(value) {
  let ceilings;
  try { ceilings = receiptFeeCeilingsConfig(value); } catch (cause) { fail('receiptFeeCeilings', cause); }
  requireValue(ceilings !== null && RECEIPT_FEE_CEILING_KEYS.every((key) => ceilings[key] !== '0'), 'receiptFeeCeilings');
  return ceilings;
}
// The delegated sessions setting names only the session key file, a fixed file in the seller's data directory.
export function credentialAgeReport(config) {
  const ages = readAgeSetting(config.credentialAges);
  if (!ages.ok) fail('credentialAges', ages.error, 'credential_age_not_offered');
  const [first, ...rest] = ageWords(ages.value, false);
  const unset = config.credentialAges === undefined || !Object.hasOwn(config.credentialAges, 'all');
  return [first, ...(unset ? [`${ages.value.all} days is the default; seller.json sets no age for all checks.`] : []), ...rest].join('\n') + '\n';
}

function delegatedSessionsConfig(value, dataDirectory) {
  closed(value, ['encryptionKeyPath'], 'delegatedSessions');
  absolutePath(value.encryptionKeyPath, 'delegatedSessions.encryptionKeyPath');
  requireValue(value.encryptionKeyPath === join(dataDirectory, SELLER_SESSION_KEY_FILE), 'delegatedSessions.encryptionKeyPath');
}

function rigSelector(value) {
  closed(value, ['kind', 'file'], 'networkProfile');
  requireValue(value.kind === 'rig', 'networkProfile.kind');
  absolutePath(value.file, 'networkProfile.file');
  return value;
}

function profileConfig(value) {
  requireValue(isPlainObject(value) && Object.keys(value).every((key) => PROFILE_KEYS.includes(key)), 'profile');
  for (const [key, pattern] of [['id', VISIBLE_ASCII_RE], ['revision', VISIBLE_ASCII_RE], ['standardRevision', HEX40_RE]]) {
    if (Object.hasOwn(value, key)) requireValue(typeof value[key] === 'string' && pattern.test(value[key]), `profile.${key}`);
  }
  if (Object.hasOwn(value, 'documentVersions')) {
    const versions = value.documentVersions;
    const valid = isPlainObject(versions)
      && Object.keys(versions).length === MODULE_NAMES.length
      && MODULE_NAMES.every((name) => Object.hasOwn(versions, name) && typeof versions[name] === 'string' && VISIBLE_ASCII_RE.test(versions[name]));
    requireValue(valid, 'profile.documentVersions');
  }
  for (const key of ['chainIdentity', 'policyDigest']) {
    if (Object.hasOwn(value, key)) requireValue(typeof value[key] === 'string' && HEX64_RE.test(value[key]), `profile.${key}`);
  }
  if (Object.hasOwn(value, 'enabled')) requireValue(typeof value.enabled === 'boolean', 'profile.enabled');
  if (Object.hasOwn(value, 'id') && value.id !== TP1_PROFILE_ID) fail('profile.id', undefined, 'profile_id_mismatch');
  if (Object.hasOwn(value, 'revision') && value.revision !== PHASE1_PROFILE_REVISION) fail('profile.revision', undefined, 'profile_revision_mismatch');
  if (Object.hasOwn(value, 'standardRevision') && value.standardRevision !== DACS_STANDARD_PIN) fail('profile.standardRevision', undefined, 'profile_standard_revision_mismatch');
  if (Object.hasOwn(value, 'documentVersions') && MODULE_NAMES.some((name) => value.documentVersions[name] !== PHASE1_MODULE_VERSIONS[name])) {
    fail('profile.documentVersions', undefined, 'profile_versions_mismatch');
  }
  if (Object.hasOwn(value, 'chainIdentity') && (REFUSED_CHAIN_IDENTITIES.has(value.chainIdentity) || value.chainIdentity !== TP1_APPROVED_IDENTITY_RECORD.chainIdentity)) {
    fail('profile.chainIdentity', undefined, 'profile_chain_mismatch');
  }
  if (Object.hasOwn(value, 'enabled') && value.enabled === true) fail('profile.enabled', undefined, 'profile_candidate_not_enabled');
}

const profileFileRefusal = (code, cause) => Object.freeze({ code, cause, effect: 'none', next: 'operator', field: 'PROFILE.json' });

/**
 * Reads the packaged PROFILE.json (or `profilePath` in tests) bounded to 65,536 bytes without
 * following symlinks, parses it strictly and compares standardRevision and documentVersions
 * against the compiled active profile and SELLER_PROFILE. Returns null on match or a frozen
 * refusal `{ code, cause, effect: 'none', next, field: 'PROFILE.json' }` on mismatch or error.
 */
export async function verifyPackagedProfile(profilePath) {
  let handle, bytes;
  try {
    handle = await open(profilePath ?? PACKAGED_PROFILE_URL, CONFIG_READ_FLAGS);
    if (!(await handle.stat()).isFile()) return profileFileRefusal('profile_file_unavailable', 'unavailable');
    const buffer = Buffer.alloc(PROFILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    bytes = buffer.subarray(0, bytesRead);
  } catch {
    return profileFileRefusal('profile_file_unavailable', 'unavailable');
  } finally {
    await handle?.close();
  }
  const captured = capture(bytes, { maxBytes: PROFILE_MAX_BYTES });
  if (!captured.ok || !isPlainObject(captured.value.value)) return profileFileRefusal('profile_file_invalid', 'invalid');
  const parsed = captured.value.value;
  if (typeof parsed.standardRevision !== 'string'
    || parsed.standardRevision !== DACS_STANDARD_PIN
    || parsed.standardRevision !== TP1_BASE_REVISION
    || parsed.standardRevision !== SELLER_PROFILE.standardRevision) {
    return profileFileRefusal('profile_standard_revision_mismatch', 'conflict');
  }
  const versions = parsed.documentVersions;
  const matchesVersions = isPlainObject(versions)
    && Object.keys(versions).length === MODULE_NAMES.length
    && MODULE_NAMES.every((name) => Object.hasOwn(versions, name)
      && versions[name] === PHASE1_MODULE_VERSIONS[name]
      && versions[name] === TESTNET_PROFILE_TP1.tuple[name]
      && versions[name] === SELLER_PROFILE.documentVersions[name]);
  if (!matchesVersions) return profileFileRefusal('profile_versions_mismatch', 'conflict');
  return null;
}

/** `verifyPackagedProfile` for a command. An ordinary seller doesn't depend on the packaged file; a test names its own copy. */
export const commandProfileRefusal = async profilePath => profilePath === undefined && !LISTING_WITHOUT_NONCE ? null : verifyPackagedProfile(profilePath);

// Validate against the single installed pin (chainIdentity, chainId and relay); never echo the input.
function installedSellerRelay(relay) {
  requireValue(Array.isArray(installedRelays) && installedRelays.length === 1, '$');
  const pinned = checkInstalledPin(installedRelays[0]);
  requireValue(sameRelay(parseRelay(relay), pinned), 'negotiation.relay');
  return pinned;
}
const defaultInstallation = { installedRelays, sellerRelay: installedSellerRelay };

/** Parses bounded closed seller.json bytes, returning validated settings and capacity defaults; throws field refusals with causes. */
export function parseSellerConfig(bytes) {
  return parseSellerConfigForInstallation(bytes, defaultInstallation);
}

/** The installation supplies the relay list and its synchronous seller pin check. */
export function parseSellerConfigForInstallation(bytes, installation) {
  const config = parseSettings(bytes, installation);
  if (shortDeadline(config)) fail('listing.deadlineSecAfterCommit');
  return config;
}

const shortDeadline = ({ listing }) => listing?.deadlineSecAfterCommit != null && listing.deadlineSecAfterCommit < 61;

// The document's value. The two-sided build reads it through its shared capture, an ordinary one through the raw JSON admission.
function readSettings(bytes) {
  if (LISTING_WITHOUT_NONCE && !nodeTypes.isUint8Array(bytes)) fail('$', new TypeError('seller.json must be Uint8Array'));
  let refusal;
  if (LISTING_WITHOUT_NONCE) {
    const captured = capture(bytes, { maxBytes: CONFIG_MAX_BYTES });
    if (captured.ok) return captured.value.value;
    refusal = captured.error;
  } else {
    try { return admitRawJson(bytes, { maxBytes: CONFIG_MAX_BYTES }); } catch (cause) { refusal = cause; }
  }
  if (refusal.code?.startsWith('NUMBER-')) checkRawValues(bytes, refusal);
  return fail('$', refusal);
}
function parseSettings(bytes, installation = defaultInstallation) {
  if (nodeTypes.isUint8Array(bytes)) bytes = Buffer.copyBytesFrom(bytes, 0, CONFIG_MAX_BYTES + 1);
  const config = readSettings(bytes);
  checkRawValues(bytes, undefined, config?.listing);
  closed(config, CONFIG_KEYS, '', CONFIG_KEYS.filter(key => !OPTIONAL_KEYS.includes(key)));
  for (const field of Object.keys(CLOCK_ERRORS)) if (Object.hasOwn(config, field)) clockSetting(config, field);
  if (Object.hasOwn(config, 'negotiation')) checkNegotiation(config.negotiation, installation);
  requireValue(config.format === SELLER_CONFIG_FORMAT, 'format');
  absolutePath(config.dataDirectory, 'dataDirectory');
  absolutePath(config.keyPath, 'keyPath');
  requireValue(config.keyPath === join(config.dataDirectory, SELLER_KEY_FILE), 'keyPath');
  if (Object.hasOwn(config, 'delegatedSessions')) delegatedSessionsConfig(config.delegatedSessions, config.dataDirectory);
  let hasRpcChainIdentity = Object.hasOwn(config, 'rpcChainIdentity');
  let rpcChainIdentity = config.rpcChainIdentity;
  let hasEnrollmentAttestationKey = Object.hasOwn(config, 'enrollmentAttestationKey');
  let enrollmentAttestationKey = config.enrollmentAttestationKey;
  if (Object.hasOwn(config, 'networkProfile')) {
    const { file } = rigSelector(config.networkProfile);
    const rig = activeRig();
    requireValue(rig && matchesRigProfile(file), 'networkProfile');
    if (!hasRpcChainIdentity) { rpcChainIdentity = rig.chain.genesisHash; hasRpcChainIdentity = true; }
    if (!hasEnrollmentAttestationKey) { enrollmentAttestationKey = rig.enrollmentAttestationKey; hasEnrollmentAttestationKey = true; }
    requireValue(enrollmentAttestationKey === rig.enrollmentAttestationKey, 'enrollmentAttestationKey');
  } else requireValue(!activeRig(), 'networkProfile');
  if (Object.hasOwn(config, 'commitOnSignature')) {
    requireValue(typeof config.commitOnSignature === 'boolean' && (!config.commitOnSignature || activeRig()), 'commitOnSignature');
  }
  // An https root; an http root only when seller.json pins the approved testnet chain identity, whose public nodes serve plain http.
  // The root is judged first, so an http root under another pin is refused as the rpcUrl.
  const rpcUrl = config.rpcUrl !== null ? nodeRoot(config.rpcUrl, rpcChainIdentity) : null;
  if (hasRpcChainIdentity) requireValue(rpcChainIdentity === networkIdentityRecord().chainIdentity, 'rpcChainIdentity');
  for (const key of ['publicOrigin', 'directoryOrigin']) if (config[key] !== null) origin(config[key], key);
  if (config.listener !== null) listenerConfig(config.listener);
  const listing = config.listing === null ? null : listingConfig(config.listing);
  if (listing?.band) requireValue(Object.hasOwn(config, 'negotiation'), 'listing.band');
  if (config.service !== null) serviceConfig(config.service);
  const { service } = config;
  if (listing?.listingId != null && listing.title !== null && service !== null) {
    if (service.kind === 'fixed-text' && service.text !== null) expectedReportSize({ listing, service }, 1);
    else if (service.kind === 'text-module' && Object.hasOwn(service, 'expectedSizeBytes')) expectedReportSize({ listing, service }, 1);
  }
  const sellerApproval = config.sellerApproval === null ? null : approvalConfig(config.sellerApproval);
  if (hasEnrollmentAttestationKey) attestationKey(enrollmentAttestationKey);
  if (Object.hasOwn(config, 'receiptFeeCeilings')) receiptFeeCeilings(config.receiptFeeCeilings);
  const capacity = {};
  for (const key of ['maxRecords', 'maxJobs']) {
    capacity[key] = config[key] === undefined ? DEFAULT_SELLER_MAX_JOBS : config[key];
    positiveInteger(capacity[key], key);
  }
  if (Object.hasOwn(config, 'profile')) profileConfig(config.profile);
  if (Object.hasOwn(config, 'ownCredentials')) {
    const refs = config.ownCredentials;
    requireValue(Array.isArray(refs) && refs.length <= 8 && new Set(refs).size === refs.length &&
      refs.every(ref => checkClaim(ref).ok) && refs.filter(ref => ref.startsWith('domain:')).length <= MAX_DOMAINS, 'ownCredentials');
  }
  credentialAgeReport(config);
  return {
    ...structuredClone({ ...config, listing }),
    rpcUrl,
    ...(hasRpcChainIdentity ? { rpcChainIdentity } : {}),
    ...(hasEnrollmentAttestationKey ? { enrollmentAttestationKey } : {}),
    sellerApproval,
    ...capacity,
  };
}

/** Checks a config against canonical --data-dir before stores or locks open; throws seller_config_directory_mismatch naming the field. */
export function assertConfigBindsDirectory(config, dataDirectory) {
  for (const [field, expected] of [['dataDirectory', dataDirectory], ['keyPath', join(dataDirectory, SELLER_KEY_FILE)]]) {
    if (config[field] !== expected) fail(field, undefined, 'seller_config_directory_mismatch');
  }
}

// Reads at most CONFIG_MAX_BYTES + 1 bytes of the regular file at `path`, never following a link (ELOOP) and never blocking on a
// FIFO; parseSellerConfig refuses an oversized result. Throws seller_config_invalid (field `$`) for a non-file and
// seller_data_directory_unavailable with the filesystem error as its cause.
async function readConfigBytes(path) {
  let handle;
  try {
    handle = await open(path, CONFIG_READ_FLAGS);
    if (!(await handle.stat()).isFile()) fail('$');
    const buffer = Buffer.alloc(CONFIG_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } catch (cause) {
    if (cause instanceof SellerConfigError) throw cause;
    throw Object.assign(new Error('seller_data_directory_unavailable', { cause }), { code: 'seller_data_directory_unavailable' });
  } finally { await handle?.close(); }
}

/**
 * Reads `<dataDirectory>/seller.json` bounded, parses it and checks that it names `dataDirectory`, creating nothing. Operator
 * fields may still be unset: completeness is the caller's check. Resolves the parsed config. Rejects seller_config_invalid
 * (field `$` for an oversized file or anything but a regular file), seller_config_directory_mismatch naming `dataDirectory` or
 * `keyPath`, and seller_data_directory_unavailable with the filesystem error as `cause` (ENOENT before init, ELOOP for a link).
 */
export async function readBoundSellerConfig(dataDirectory, profilePath) {
  const profileRefusal = await commandProfileRefusal(profilePath);
  if (profileRefusal !== null) throw new SellerConfigError(profileRefusal.code, profileRefusal.field);
  const config = parseSettings(await readConfigBytes(join(dataDirectory, SELLER_CONFIG_FILE)));
  assertConfigBindsDirectory(config, dataDirectory);
  // A published Listing keeps its exact terms for existing orders. Only a matching final stage permits this read.
  if (shortDeadline(config)) {
    const { listingId, deadlineSecAfterCommit } = config.listing;
    const { readListingPublication } = await import('./listing-publication-record.mjs');
    const stages = listingId === null ? [] : await readListingPublication(dataDirectory, listingId);
    if (!stages.some(row => row.stage === 5 && row.listing.listingId === listingId && row.listing.terms.deadlineSecAfterCommit === deadlineSecAfterCommit)) fail('listing.deadlineSecAfterCommit');
  }
  return config;
}

function clockSetting(config, field) {
  const value = Object.getOwnPropertyDescriptor(config, field)?.value;
  if (!Number.isSafeInteger(value) || value < 0) fail(field, undefined, CLOCK_ERRORS[field]);
  return value;
}

// Only a two-sided start requires the pair. Snapshot the operator's own values before taking the lease.
export function sellerClockBounds(config) {
  return { clockUncertaintyMs: clockSetting(config, 'clockUncertaintyMs'), maxFutureSkewMs: clockSetting(config, 'maxFutureSkewMs') };
}

/**
 * The verified enrollment reader's trusted node pin from a parsed config: frozen `{ chainIdentity, publicKey }`, the approved
 * TP-1 chain identity and the operator's hand-reviewed `enrollmentAttestationKey`. There is no default key.
 * Throws seller_config_incomplete{enrollmentAttestationKey} when the field is absent.
 */
export function sellerEnrollmentTrustPin(config) {
  if (!Object.hasOwn(config, 'enrollmentAttestationKey')) fail('enrollmentAttestationKey', undefined, 'seller_config_incomplete');
  return Object.freeze({ chainIdentity: networkIdentityRecord().chainIdentity, publicKey: config.enrollmentAttestationKey });
}

/**
 * The host's receipt fee ceilings from a parsed config: the frozen exact `{ payFeeCeilingOs, anchorFeeCeilingOs }`. There is no
 * default. Throws seller_config_incomplete naming each absent `receiptFeeCeilings.<member>`, comma-separated, and
 * seller_config_invalid{receiptFeeCeilings} for a pair the parser would refuse.
 */
export function sellerReceiptFeeCeilings(config) {
  const absent = RECEIPT_FEE_CEILING_KEYS.filter((key) => !Object.hasOwn(config.receiptFeeCeilings ?? {}, key));
  if (absent.length > 0) fail(absent.map((key) => `receiptFeeCeilings.${key}`).join(','), undefined, 'seller_config_incomplete');
  return receiptFeeCeilings(config.receiptFeeCeilings);
}

// The paths of the null fields in a parsed config, except those where null is a real choice.
function unsetFields(value, prefix) {
  if (prefix === 'credentialAges') return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const field = pathOf(prefix, key);
    if (child === null) return NULL_IS_A_CHOICE_FIELDS.has(field) ? [] : [field];
    return typeof child === 'object' && !Array.isArray(child) ? unsetFields(child, field) : [];
  });
}

/**
 * Checks that a parsed config has every operator field set. Throws seller_config_incomplete whose `field` lists
 * each unset path, comma-separated. A null `directoryOrigin` is the choice to skip the Directory hint, and a null
 * `sellerApproval` the choice of the seller policy defaults; neither is an unset field.
 */
export function assertSellerConfigComplete(config) {
  const unset = unsetFields(config, '');
  if (unset.length > 0) fail(unset.join(','), undefined, 'seller_config_incomplete');
  if (Object.hasOwn(config, 'negotiation')) negotiationConfig(config.negotiation);
}

/**
 * The approval setting of a parsed config: for a null `sellerApproval` the frozen seller policy defaults
 * (sellerApprovalSettings(undefined)), otherwise the parser's validated setting unchanged.
 */
export function sellerApprovalFromConfig(config) {
  return config.sellerApproval === null ? sellerApprovalSettings(undefined) : config.sellerApproval;
}

// Validates and returns the expected report size for `version`: exact canonical size for fixed-text, or the validated
// resolved or declared size for text-module (undefined when neither is available synchronously).
function expectedReportSize({ listing, service }, version, resolvedSize) {
  if (resolvedSize !== undefined) {
    positiveInteger(resolvedSize, 'service.expectedSizeBytes', MAX_STORAGE_ARTIFACT_BYTES);
    requireValue(resolvedSize >= purchasedReportSize(listing, version, 'x'), 'service.expectedSizeBytes');
    return resolvedSize;
  }
  if (service.kind === 'text-module') {
    if (!Object.hasOwn(service, 'expectedSizeBytes')) return undefined;
    positiveInteger(service.expectedSizeBytes, 'service.expectedSizeBytes', MAX_STORAGE_ARTIFACT_BYTES);
    requireValue(service.expectedSizeBytes >= purchasedReportSize(listing, version, 'x'), 'service.expectedSizeBytes');
    return service.expectedSizeBytes;
  }
  const size = purchasedReportSize(listing, version, service.text);
  requireValue(size <= MAX_STORAGE_ARTIFACT_BYTES, 'service.text');
  return size;
}

function representedPrice({ pricing, pipeline }) {
  if (pricing.kind !== 'negotiable') return { priceDem: price(pricing.price.amount) };
  const { bandCenter, minPct, maxPct } = pricing;
  const { maxTurns, timeoutSec, rfqInitiator } = pipeline[0].parameters;
  return { band: { bandCenter, minPct, maxPct, maxTurns, timeoutSec, rfqInitiator } };
}

/** Returns canonical-comparable Listing terms from a complete config and seller claim; throws on an invalid price or size. */
export function listingTermsFromConfig(config, seller, version = 1, resolvedSize) {
  const expectedSizeBytes = expectedReportSize(config, version, resolvedSize);
  const { publicOrigin: publicEndpoint } = config;
  const listing = {};
  for (const key of Object.keys(config.listing)) {
    if (LISTING_KEYS.includes(key)) listing[key] = config.listing[key];
  }
  let pricing;
  if (Object.hasOwn(listing, 'band')) {
    positiveInteger(listing.deadlineSecAfterCommit, 'listing.deadlineSecAfterCommit', Math.floor(Number.MAX_SAFE_INTEGER / 1000));
    try { pricing = representedPrice(listingDraftTerms({ ...listing, publicEndpoint, identityBundle: { presentedBy: seller } })); }
    catch (cause) { fail('listing.band', cause); }
  } else pricing = { priceDem: price(listing.priceDem) };
  return { seller, ...listing, publicEndpoint, ...pricing,
    ...(expectedSizeBytes === undefined ? {} : { expectedSizeBytes }) };
}

/** Returns represented terms, ignoring version/times/signatures; throws listing_terms_unrecognized for non-produced Listing bytes. */
export function listingTermsFromListing(listing) {
  let terms, matchesRebuiltDraft;
  try {
    const { expectedSizeBytes } = listing.offering.deliverable;
    terms = { seller: listing.seller.identity.presentedBy, listingId: listing.listingId, publicEndpoint: listing.seller.publicEndpoint,
      displayName: listing.seller.displayName, title: listing.offering.title, description: listing.offering.description,
      category: listing.offering.category, tags: listing.offering.tags, ...representedPrice(listing),
      deadlineSecAfterCommit: listing.terms.deadlineSecAfterCommit,
      ...(expectedSizeBytes === undefined ? {} : { expectedSizeBytes }) };
    const rebuilt = rebuildListingDraft({ ...terms, identityBundle: listing.seller.identity, listingVersion: listing.listingVersion,
      notBefore: listing.validity.notBefore, notAfter: listing.validity.notAfter });
    const unsigned = { ...listing }; delete unsigned.signature;
    matchesRebuiltDraft = canonicalize(rebuilt) === canonicalize(unsigned);
  } catch (cause) { fail('$', cause, 'listing_terms_unrecognized'); }
  if (!matchesRebuiltDraft) fail('$', undefined, 'listing_terms_unrecognized');
  return terms;
}

/** Compares operator terms first, so a changed title is reported at its source even if it changes the report size. */
export function differingListingTerms(fromListing, fromConfig) {
  const keys = new Set([...Object.keys(fromListing), ...Object.keys(fromConfig)]);
  const differing = [...keys].filter(term => term !== 'expectedSizeBytes' && (!Object.hasOwn(fromListing, term)
    || !Object.hasOwn(fromConfig, term) || canonicalize(fromListing[term]) !== canonicalize(fromConfig[term])));
  if (differing.length === 0 && fromListing.expectedSizeBytes !== fromConfig.expectedSizeBytes) return ['expectedSizeBytes'];
  return differing;
}
