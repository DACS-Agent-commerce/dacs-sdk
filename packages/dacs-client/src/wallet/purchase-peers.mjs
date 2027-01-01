import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { PAYMENT_OPEN } from '../dacs/seller-session-lifecycle.mjs';
import { OperationError } from '../client-errors.mjs';
import { boundJournalId } from './journal-identity.mjs';
import { claimForAddress } from '../signatures.mjs';

// From handoff the transfer may have left the wallet. A verified settlement keeps the same seller for delivery.
const KEEP_SELLER = new Set([...PAYMENT_OPEN, 'settled_verified']);

function savedBuyerClaim(row) {
  try { return claimForAddress(row.terms.buyer?.wallet); } catch { return undefined; }
}

/** The peer of this wallet's saved purchase for the job, or null when the row identifies none: `claims` holds the seller its saved Listing
 * names, `useOwnProfile` says whether the row's status keeps that seller without an enrollment. */
export function purchasePeers(row, jobId, own) {
  if (row?.terms?.protocol?.jobId !== jobId || savedBuyerClaim(row) !== own) return null;
  const useOwnProfile = KEEP_SELLER.has(row.status);
  const seller = row.state?.protocol?.listing?.seller?.identity?.presentedBy;
  if (!useOwnProfile && row.terms.protocol.partyCheck === 'two-sided') {
    if (!['agreement_pending', 'awaiting_approval', 'approved'].includes(row.status)
      || typeof seller !== 'string' || row.terms.seller?.claim !== seller) return null;
    const { sellerProfile, versionAdmission } = row.state.protocol;
    if (!sellerProfile || !versionAdmission) return null;
    const { base, revision, modules } = sellerProfile;
    const expected = { jobId, role: 'seller', party: seller, pin: { base, revision, modules } };
    const { admittedAt } = versionAdmission;
    if (Number.isSafeInteger(admittedAt) && admittedAt >= 0) expected.admittedAt = admittedAt;
    try {
      if (canonicalize(expected) !== canonicalize(versionAdmission)) return null;
    } catch { return null; }
    return { claims: [seller], sellerProfile };
  }
  return typeof seller === 'string' ? { claims: [seller], useOwnProfile } : null;
}

// One reader per live handle, with each account's own seller-list check.
// It holds where to read, never which orders exist: those are read from the store at each session message.
const sessionOrders = new WeakMap();
const BEGIN = 'dacs-session-begin:v1:';
const DELEGATION = 'dacs-seller-http:v1:delegation:';
const PRESENTATION = 'dacs-bundle-presentation:v1:';
export const SESSION_CHECK_UNAVAILABLE = 'session_check_unavailable';

// A handle can close after its replacement joins, or without any replacement.
function dropClosed(joined) {
  for (const db of joined.keys()) if (db.isOpen === false) joined.delete(db);
}

/** Each service reads its saved two-sided orders synchronously and checks one at the key. */
export function joinSessionOrders(binding, listOwner, orders) {
  if (!binding || orders.db?.isOpen === false) return;
  if (!sessionOrders.has(binding)) sessionOrders.set(binding, new Map());
  const joined = sessionOrders.get(binding), handle = orders.db ?? orders;
  dropClosed(joined);
  const checks = joined.get(handle)?.checks ?? new Map();
  if (listOwner == null) checks.clear();
  else checks.set(listOwner, orders.check);
  joined.set(handle, { orders, checks, path: orders.db?.location?.() });
}

// A refusal of the check keeps its own reason. Any other failure means that the order or its payment records could not be read.
function readable(work) {
  try { return work(); }
  catch (cause) {
    if (cause instanceof OperationError) throw cause;
    throw new OperationError(SESSION_CHECK_UNAVAILABLE, 'The saved purchase could not be checked, so nothing was signed. Try again.', undefined, { cause });
  }
}

// A canonical proof names one job. Any other text can name a job twice or be cut off, so it is never a proof:
// it is searched for a saved job only to refuse it.
function sessionProof(json) {
  let proof;
  try { proof = JSON.parse(json); } catch { return {}; }
  try {
    if (typeof proof?.jobId === 'string' && canonicalize(proof) === json) return { proof };
  } catch { /* not a proof */ }
  // JSON.parse keeps only the last duplicate. Read every top-level jobId from the validated JSON.
  const names = [];
  let depth = 0;
  for (const [token, key, value] of json.matchAll(/("(?:[^"\\]|\\.)*")\s*(?::\s*("(?:[^"\\]|\\.)*"))?|[{}[\]]/g)) {
    if (!key) depth += '{['.includes(token) ? 1 : -1;
    else if (depth === 1 && value && JSON.parse(key) === 'jobId') names.push(JSON.parse(value));
  }
  // Without a top-level text job ID, use the same wallet check as undecodable input.
  return names.length ? { names } : {};
}

export function sessionSignatureCheck(buyer, message) {
  const joined = buyer && sessionOrders.get(buyer.binding);
  if (!joined) return;
  if (typeof message !== 'string') message = Buffer.from(message).toString('utf8');
  const domain = [BEGIN, DELEGATION, PRESENTATION].find(prefix => message.startsWith(prefix));
  if (!domain) return;
  const { proof, names } = domain === PRESENTATION ? {} : sessionProof(message.slice(domain.length));
  const find = orders => domain === PRESENTATION ? orders.presented(message) : proof ? orders.byJob(proof.jobId)
    : names ? names.flatMap(orders.byJob) : orders.open().filter(op => {
      const claim = savedBuyerClaim(op);
      return !claim || boundJournalId(buyer.binding, buyer.journal, claim);
    });
  const found = new Map();
  readable(() => {
    dropClosed(joined);
    for (const { orders, checks, path } of joined.values()) for (const op of find(orders)) {
      if (KEEP_SELLER.has(op.status)) continue;
      const store = path || orders.db || orders, prior = found.get(op.id);
      if (prior && prior.store !== store) throw new Error('Ambiguous purchase store.');
      const check = checks.get(op.accountId) ?? prior?.check;
      found.set(op.id, { op, store, check });
    }
  });
  if (!found.size) return;
  const [{ op: { id, accountId, termsHash, terms: { protocol: { jobId } } }, check }] = found.values();
  return bytes => {
    if (!check || found.size > 1 || (domain !== PRESENTATION && !proof) || !Buffer.from(bytes).equals(Buffer.from(message))) throw new Error('Purchase session message mismatch.');
    readable(() => check({ jobId, id, accountId, termsHash }, buyer.pins, (op, buyerClaim) => {
      const { sessionBegin, delegationMessage, identity, sessionDelegation } = op.state.protocol;
      if (domain === PRESENTATION) return identity?.message === message;
      const { listing, protocol, seller, approvalExpiresAt } = op.terms, begin = domain === BEGIN;
      if (proof.jobId !== protocol.jobId || proof.buyer !== buyerClaim || proof.seller !== seller.claim) return false;
      // Once the message or its payload is saved, only those bytes are signed.
      const saved = begin ? sessionBegin?.buyerProofMessage : delegationMessage;
      if (saved !== undefined && saved !== message) return false;
      const payload = begin ? sessionBegin?.proofPayload : sessionDelegation?.payload;
      if (payload && domain + canonicalize(payload) !== message) return false;
      if (listing) {
        const { listingId, version, contentHash } = listing;
        if (!proof.listingPin || canonicalize(proof.listingPin) !== canonicalize({ listingId, version, contentHash })) return false;
      }
      if ((!begin || proof.profile !== undefined) && (!proof.profile || canonicalize(proof.profile) !== canonicalize(protocol.wireProfile))) return false;
      if (!begin && sessionBegin?.claim && sessionBegin.claim !== 'did:demos:agent:' + proof.sessionPublicKey) return false;
      const expiry = sessionBegin?.scope?.expiresAt;
      return Number.isSafeInteger(proof.expiresAt) && proof.expiresAt >= 0 && proof.expiresAt <= Date.parse(op.expiresAt)
        && (approvalExpiresAt == null || proof.expiresAt <= Date.parse(approvalExpiresAt))
        && (expiry === undefined || proof.expiresAt === expiry);
    }));
  };
}
