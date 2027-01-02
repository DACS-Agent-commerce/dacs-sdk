import { canonicalize, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { isTp1WireProfile } from '@kynesyslabs/dacs/wire';
import { pinValid } from '../seller-transport-auth.mjs';

export const SECRET_NAMES = Object.freeze(['entrySecret', 'openingSecret', 'talkKey']);
const FORBIDDEN_KEYS = new Set([...SECRET_NAMES, 'secretRef', 'secrets']);
const UNPAID_ENDS = Object.freeze([
  'denied', 'rejected', 'stopped', 'aborted', 'timeout', 'late', 'max-turns', 'channel-failure',
]);
const TURN_TYPES = Object.freeze(['offer', 'counter', 'accept', 'reject', 'abort']);

const nonempty = (value) => typeof value === 'string' && value.length > 0;
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const bool = (value) => typeof value === 'boolean';
const hex64 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nullable = (check) => (value) => value === null || check(value);
const oneOf = (values) => (value) => values.includes(value);
const either = (...checks) => (value) => checks.some((check) => check(value));
const list = (check) => (value) => Array.isArray(value) && value.every(check);
const map = (check) => (value) => object(value) && Object.values(value).every(check);

function noSecretKeys(value, depth = 0) {
  if (depth > 32) return false;
  if (Array.isArray(value)) return value.every((item) => noSecretKeys(item, depth + 1));
  if (!object(value)) return true;
  return Object.entries(value).every(([name, item]) => !FORBIDDEN_KEYS.has(name) && noSecretKeys(item, depth + 1));
}

const cleanObject = (value) => object(value) && noSecretKeys(value);

/** Closed object validator: requires every key in `required`, rejects any key outside `required` + `optional`. */
function fields(required, optional = {}) {
  const checks = { ...required, ...optional };
  return (value) => object(value)
    && Object.keys(required).every((name) => Object.hasOwn(value, name))
    && Object.entries(value).every(([name, item]) => Object.hasOwn(checks, name) && checks[name](item));
}

export function validSecrets(material) {
  return object(material)
    && Object.entries(material).every(([name, value]) => SECRET_NAMES.includes(name) && nonempty(value));
}

const entryUnsigned = fields({
  entryVersion: (v) => v === '1',
  jobId: isCanonicalJobId,
  buyer: nonempty,
  seller: nonempty,
  listingRef: pinValid,
  origin: nonempty,
  nodeKey: hex64,
  l2psUid: nonempty,
  entryKey: hex64,
  expiresAt: natural,
});

const openingSignature = fields({
  signatureVersion: (v) => v === '1',
  algorithm: (v) => v === 'ed25519',
  signer: nonempty,
  value: nonempty,
});

const openingData = fields({
  openVersion: (v) => v === '1',
  role: oneOf(['buyer', 'seller']),
  contextHash: hex64,
  lockKey: hex64,
  fresh: hex64,
  prior: nullable(hex64),
}, { signature: either(nonempty, openingSignature) });

const openingValue = either(nonempty, openingData, fields({ unsigned: openingData }));

const proofTarget = fields({
  action: oneOf(['register', 'history']),
  nodeKey: hex64,
  session: hex64,
  l2psUid: nonempty,
  subject: hex64,
  timestamp: natural,
});

const turnTarget = fields({
  canonicalChannelMessageVersion: (v) => v === '1',
  channelId: nonempty,
  sequence: positive,
  sender: nonempty,
  type: oneOf(TURN_TYPES),
  sentAt: natural,
  body: cleanObject,
}, { refs: cleanObject });

const agreementApproval = fields({ generatedAt: natural, agreementHash: nonempty });

const receiptTarget = fields({
  channelReceiptVersion: (v) => v === '1',
  channelId: nonempty,
  sequence: positive,
  messageHash: hex64,
  receiver: nonempty,
});

const turnApproval = fields({
  action: oneOf(TURN_TYPES),
  sequence: positive,
}, {
  price: fields({ amount: nonempty, currency: nonempty }),
  reason: nonempty,
});

const receiptApproval = fields({ channelId: nonempty, sequence: positive, messageHash: hex64 });

const entrySlot = fields({
  bytes: nonempty,
  domain: nonempty,
  signer: nonempty,
  target: entryUnsigned,
  approval: fields({ entryHash: hex64 }),
}, { signature: nonempty });

const openingSlot = fields({
  bytes: nonempty,
  domain: nonempty,
  signer: nonempty,
  target: openingData,
  approval: cleanObject,
}, { signature: nonempty });

const proofSlot = fields({
  bytes: nonempty,
  domain: nonempty,
  signer: nonempty,
  target: proofTarget,
  approval: cleanObject,
}, { signature: nonempty });

const turnSlot = fields({
  bytes: nonempty,
  domain: nonempty,
  signer: nonempty,
  target: turnTarget,
  approval: turnApproval,
}, { signature: nonempty });

const agreementSlot = fields({
  bytes: nonempty,
  domain: nonempty,
  signer: nonempty,
  target: agreementApproval,
  approval: agreementApproval,
}, { signature: nonempty });

const receiptSlot = fields({
  bytes: nonempty,
  domain: nonempty,
  signer: nonempty,
  target: receiptTarget,
  approval: receiptApproval,
}, { signature: nonempty });

function validSignatureSlots(slots) {
  if (!object(slots)) return false;
  return Object.entries(slots).every(([name, value]) => {
    if (name === 'entry') return entrySlot(value);
    if (name === 'opening:seller') return openingSlot(value);
    if (name === 'agreement') return agreementSlot(value);
    if (name.startsWith('turn:')) return turnSlot(value);
    if (name.startsWith('receipt:')) return receiptSlot(value);
    if (name.startsWith('proof:')) return proofSlot(value);
    return false;
  });
}

// A place is reserved before the checks. These facts are known only after them and join its binding once, together.
export const LATER_FACTS = Object.freeze(['item', 'chain', 'payee', 'policyDigest', 'requestHash', 'sellerBundleHash',
  'buyerBundleHash', 'listingBytes', 'checkDeadline', 'payFeeCeilingOs', 'versions', 'rail']);
export const hasLaterFacts = binding => LATER_FACTS.some(name => Object.hasOwn(binding, name));

// The same binding, or a reserved one that has since gained the later facts. Every reserved value stays as it was.
export function bindingAdvances(before, after) {
  if (canonicalize(before) === canonicalize(after)) return true;
  if (hasLaterFacts(before) || !LATER_FACTS.every(name => Object.hasOwn(after, name))) return false;
  const reserved = Object.fromEntries(Object.entries(after).filter(([name]) => !LATER_FACTS.includes(name)));
  return canonicalize(before) === canonicalize(reserved);
}

// Older talk records predate the wire profile’s recordWrites field.
const legacyVersions = fields({
  id: nonempty,
  revision: nonempty,
  base: nonempty,
  modules: cleanObject,
  chainIdentity: hex64,
  pinVersion: nonempty,
});

const bindingShape = fields({
  jobId: isCanonicalJobId,
  buyer: nonempty,
  seller: nonempty,
}, {
  operationId: nonempty,
  account: nonempty,
  wallet: nonempty,
  role: (v) => v === 'seller',
  item: nonempty,
  chain: nonempty,
  payee: nonempty,
  policyDigest: nonempty,
  requestHash: nonempty,
  contextScopeHash: hex64,
  sellerBundleHash: hex64,
  buyerBundleHash: hex64,
  listingBytes: nonempty,
  checkDeadline: natural,
  payFeeCeilingOs: nonempty,
  listingPin: pinValid,
  session: fields({ id: nonempty, expiresAt: natural }),
  versions: value => legacyVersions(value)
    || (object(value) && Object.hasOwn(value, 'recordWrites') && isTp1WireProfile(value)),
  rail: fields({ railId: nonempty, railVersion: positive }),
  scope: cleanObject,
});

const reviewAction = fields({
  action: oneOf(['offer', 'counter', 'accept', 'decline']),
}, {
  amount: nonempty,
  reason: nonempty,
});

const reviewObject = fields({
  sequence: natural,
  hash: nullable(nonempty),
  decisionId: nonempty,
  revision: natural,
  settingsRevision: nonempty,
  lifecycleRevision: nullable(natural),
  expiresAt: natural,
}, {
  turnsLeft: natural,
  code: nonempty,
  question: nonempty,
  input: cleanObject,
  requiresPerson: bool,
  approved: bool,
  refused: nonempty,
  packetId: nonempty,
  approval: agreementApproval,
  suggestion: cleanObject,
  suggestionRefused: nonempty,
  source: nullable(oneOf(['rules', 'person', 'suggestion'])),
  answer: nullable(reviewAction),
});

const consumedEntry = fields({
  action: cleanObject,
  result: cleanObject,
});

const proposalFields = fields({
  kind: value => value === 'propose', label: hex64, bytes: nonempty, arrivedAt: natural,
}, { packetId: nonempty, verdict: oneOf(['agreement', 'late', 'invalid']) });
// The worker stores text as received and binary input as unpadded base64url.
export function savedProposal(item) {
  if (!proposalFields(item)) return false;
  const raw = Buffer.from(item.bytes, 'base64url');
  return sha256Hex(item.bytes) === item.label || (raw.toString('base64url') === item.bytes && sha256Hex(raw) === item.label);
}
export const needsDecision = item => !savedProposal(item) || item.verdict === undefined;

const stagedEntry = either(
  fields({
    bytes: nonempty,
    observedAt: natural,
  }, {
    verifiedAt: natural,
    packetId: nonempty,
    label: nonempty,
    verdict: nonempty,
  }),
  (value) => value?.kind === 'propose' ? savedProposal(value) : cleanObject(value) && nonempty(value.kind),
);

const evidenceItem = (value) => cleanObject(value) && nonempty(value.kind);

const contradictionItem = fields({
  code: oneOf(['number_conflict', 'order_conflict']),
  proofs: list(cleanObject),
});

const commitmentRequestShape = fields({
  agreementHash: hex64,
  sessionId: nonempty,
  generation: positive,
  contextScopeHash: hex64,
  admittedAt: natural,
}, {
  scope: cleanObject,
});

const commitmentIntentShape = fields({
  jobId: isCanonicalJobId,
  logicalAddress: nonempty,
  agreementHash: hex64,
  createdAt: natural,
  signingStarted: bool,
  publishAsked: bool,
}, {
  finalized: cleanObject,
});

export const TALK_REQUIRED_FIELDS = Object.freeze({
  storeVersion: (v) => v === 1,
  revision: natural,
  role: (v) => v === 'seller',
  jobId: isCanonicalJobId,
  binding: bindingShape,
  reservation: fields({ at: natural }),
  settingsRevision: nonempty,
  B: natural,
  lastClock: natural,
  settings: fields({ answerMode: oneOf(['ask', 'rules']) }, { lowestPrice: nonempty, aimPrice: nonempty }),
  paused: (v) => v === false,
  stopped: bool,
  signatureSlots: validSignatureSlots,
});

export const TALK_OPTIONAL_FIELDS = Object.freeze({
  secrets: (v) => validSecrets(v) && Object.keys(v).length > 0,
  entry: fields({}, {
    buyerBox: nonempty,
    sealedReply: nonempty,
    identity: nonempty,
    bindingIdentity: nonempty,
    requestExpiresAt: natural,
    issuedAt: natural,
    unsigned: entryUnsigned,
  }),
  openings: fields({}, { buyer: openingValue, seller: openingValue }),
  admission: fields({
    admission: fields({
      jobId: isCanonicalJobId,
      party: nonempty,
      role: (v) => v === 'buyer',
      pin: cleanObject,
      admittedAt: natural,
    }),
    sessionAdmission: cleanObject,
    mutual: fields({ sellerAboutBuyer: cleanObject, buyerAboutSeller: cleanObject }),
  }),
  channelId: nonempty,
  buyerNonce: hex64,
  sellerNonce: hex64,
  peerOpening: fields({ key: hex64, algorithm: nonempty }),
  agreementApproval,
  closedAt: natural,
  terminalCause: oneOf(UNPAID_ENDS),
  purchase: fields({ jobId: isCanonicalJobId, operationId: isCanonicalJobId, agreementHash: nonempty }),
  placeReleased: bool,
  boundHash: hex64,
  boundGeneration: positive,
  completeBox: nonempty,
  commitmentRequest: commitmentRequestShape,
  commitmentIntent: commitmentIntentShape,
  highestAuthentic: natural,
  highestProcessed: natural,
  highestReserved: natural,
  reservedNumbers: list(positive),
  preStopDeadline: natural,
  processedMessages: list(fields({
    sequence: natural,
    messageHash: nonempty,
  }, {
    disposition: oneOf(['applied', 'ignored', 'malformed-abort']),
    eligibleReceipt: bool,
  })),
  staged: list(stagedEntry),
  submissions: map(nullable(natural)),
  arrivals: map(natural),
  proposalId: nonempty,
  first: map(fields({ verdict: nonempty, verifiedAt: nullable(natural) }, {
    sequence: positive, repliesTo: nullable(natural),
    end: fields({ until: natural, cause: oneOf(['timeout', 'late', 'channel-failure']) }),
  })),
  proofs: map(cleanObject),
  evidence: list(evidenceItem),
  contradictions: list(contradictionItem),
  heldAbort: cleanObject,
  outboxExhausted: bool,
  reviewTarget: nullable(reviewObject),
  answerReview: reviewObject,
  suggestedHash: nullable(nonempty),
  reconsider: nullable(nonempty),
  consumed: list(consumedEntry),
});

/** Closed validator for the backed-up talk v1 record (plus transient `secrets` before splitting). */
export const validTalkShape = fields(TALK_REQUIRED_FIELDS, TALK_OPTIONAL_FIELDS);
// Old stores accepted proposals without a matching digest. Keep them as evidence only, never for decoding.
const legacyProposal = fields({ kind: value => value === 'propose', bytes: nonempty, arrivedAt: natural },
  { packetId: nonempty, label: nonempty, verdict: oneOf(['agreement', 'late', 'invalid']) });
export const savedTalkShape = fields(TALK_REQUIRED_FIELDS, { ...TALK_OPTIONAL_FIELDS, staged: list(either(stagedEntry, legacyProposal)) });

export const TALK_MONOTONIC_FIELDS = Object.freeze([
  'lastClock', 'highestAuthentic', 'highestProcessed', 'highestReserved',
]);

export const TALK_RETAINED_FIELDS = Object.freeze([
  'binding', 'reservation', 'B', 'signatureSlots', 'agreementApproval', 'closedAt', 'purchase', 'terminalCause',
  'entry', 'openings', 'processedMessages', 'staged', 'evidence', 'consumed',
  'admission', 'channelId', 'buyerNonce', 'sellerNonce', 'peerOpening',
  'arrivals', 'submissions', 'first', 'proofs', 'contradictions', 'heldAbort',
  'boundHash', 'boundGeneration', 'completeBox', 'commitmentRequest', 'preStopDeadline', 'reservedNumbers',
]);

export function hasOpeningValue(value) {
  return openingValue(value);
}

/** A draft or a bare reference is a valid saved opening, but only a complete opening with its signature counts as signed. */
export function hasSignedOpening(value) {
  return openingData(value) && value.signature !== undefined;
}

export function submissionsAdvance(before, after) {
  return object(after) && Object.entries(before).every(([id, value]) =>
    Object.hasOwn(after, id) && (value === null ? after[id] === null || natural(after[id]) : after[id] === value));
}

export function intentAdvances(before, after) {
  if (before === undefined) return true;
  if (!object(after)) return false;
  for (const name of ['jobId', 'logicalAddress', 'agreementHash', 'createdAt']) {
    if (before[name] !== after[name]) return false;
  }
  if (before.signingStarted && !after.signingStarted) return false;
  if (before.publishAsked && !after.publishAsked) return false;
  if (before.finalized !== undefined && !object(after.finalized)) return false;
  return true;
}
