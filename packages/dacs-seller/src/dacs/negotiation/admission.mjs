import { canonicalize, compositeVerificationAddress, contentHash, isCanonicalJobId } from '@kynesyslabs/dacs';
import { classifyPurchase } from '@kynesyslabs/dacs/wire';
import { OS_INTEGER } from '../chain.mjs';
import { addressForClaim } from '../demos-claims.mjs';
import { DEM_RAIL } from '../listing.mjs';
import { checkPreCommitmentGate, isHex64, validateSavedRequest } from '../seller-saved-request.mjs';
import { sessionAdmissionProblem } from '../session-admission.mjs';
import { sellerWindow } from './clock.mjs';
import { hasLaterFacts, LATER_FACTS } from './talk-schema.mjs';

const same = (a, b) => canonicalize(a) === canonicalize(b);
const text = s => typeof s === 'string' && s.length > 0;
const time = n => Number.isSafeInteger(n) && n >= 0;

function pass(result, binding, subject, evaluator, bundleHash) {
  const { jobId, buyer, seller } = binding;
  const check = result?.for;
  const record = result?.record;
  const receipt = result?.receipt;
  return result?.state === 'recorded' && Boolean(check?.session) && check.session.job === jobId && same(check.session.parties, { buyer, seller })
    && check.subject === subject && check.evaluator === evaluator && Boolean(record?.signature) && check.requirement === record.requirementHash
    && record.overallDecision === 'pass' && record.jobId === jobId && record.evaluatedParty === subject
    && isHex64(bundleHash) && record.bundleHash === bundleHash && record.signature.signer === evaluator && text(record.signature.value)
    && Boolean(receipt?.anchor) && receipt.signer === evaluator && receipt.contentHash === contentHash(record)
    && receipt.anchor.kind === 'storage-program' && receipt.anchor.locator === compositeVerificationAddress(jobId, subject);
}

// The row as both checks complete it. Its later facts come from the live reading, which admissionFor then proves whole.
// A row that already holds them keeps its own, so a different reading is refused there.
export function withLaterFacts(row, live) {
  if (hasLaterFacts(row.binding)) return row;
  const later = LATER_FACTS.filter(name => Object.hasOwn(live?.binding ?? {}, name)).map(name => [name, live.binding[name]]);
  return { ...row, binding: { ...row.binding, ...structuredClone(Object.fromEntries(later)) } };
}

// The existing admission reader supplies authenticated context, bundle and revocation checks and the fresh
// directed pair decision. Pin both proofs separately from the immutable pre-Vet reservation.
export function admissionFor(host, row, live, now) {
  try {
    return checkAdmission(host, row, live, now);
  } catch { return null; }
}

function checkAdmission(host, row, live, now) {
  const { binding: b, decision, facts, local, peer, sessionAdmission } = live;
  const { jobId, buyer, seller, listingPin, session, role, versions } = b;
  if (!isCanonicalJobId(jobId) || jobId !== row.jobId || row.role !== 'seller' || role !== row.role
      || !same(row.binding, b) || !text(b.operationId) || b.account !== host.account
      || seller !== 'did:demos:agent:' + b.account || addressForClaim(buyer) !== b.wallet
      || b.payee !== addressForClaim(seller) || !same(b.rail, DEM_RAIL) || !text(b.chain) || !text(b.item)
      || !isHex64(b.contextScopeHash) || !text(session.id) || !time(session.expiresAt)
      || !time(row.lastClock) || !time(now) || now < row.lastClock || now >= session.expiresAt
      || !time(b.checkDeadline) || now >= b.checkDeadline || !text(b.payFeeCeilingOs)
      || !OS_INTEGER.test(b.payFeeCeilingOs) || b.chain !== versions.chainIdentity) return null;
  const listing = JSON.parse(b.listingBytes);
  const kind = classifyPurchase({ disposition: 'verified', listing, pin: listingPin });
  // This check also runs on replies and after close. The signature cutoff
  // limits opening a talk, not receiving an already admitted peer's turn.
  const opened = row.admission === undefined ? now : row.reservation.at;
  if (kind.kind !== 'rfq' || !time(row.B) || row.B !== sellerWindow({ now: opened, sessionEnd: session.expiresAt,
    listingEnd: listing.validity?.notAfter, timeoutSec: kind.timeoutSec, maxTurns: kind.maxTurns })?.B) return null;
  if (!time(listing.validity?.notBefore) || now < listing.validity.notBefore
      || (listing.validity.notAfter !== undefined && (!time(listing.validity.notAfter) || now > listing.validity.notAfter))
      || b.item !== listing.offering?.title || canonicalize(listing) !== b.listingBytes || listing.signature?.signer !== seller
      || live.listingVerified !== true || live.requestVerified !== true || live.settled !== true || live.authenticated !== true || live.bundlesVerified !== true || live.revoked !== false
      || live.otherExecution !== false || live.commitment !== false || live.sellerListed !== true
      || live.liveChain !== b.chain || sessionAdmissionProblem(sessionAdmission, b) !== null) return null;
  if (decision.refusal !== null || decision.job !== 'goes-on' || !decision.mutual || !same(decision.mutual, decision.pair)
      || !same(decision.mutual.sellerAboutBuyer.for.session, decision.mutual.buyerAboutSeller.for.session)
      || !pass(decision.mutual.sellerAboutBuyer, b, buyer, seller, b.buyerBundleHash)
      || !pass(decision.mutual.buyerAboutSeller, b, seller, buyer, b.sellerBundleHash)) return null;

  const { saved, jobSaved, payment, admission } = facts;
  const ownList = host.ownList.read();
  const isOwnIntent = row.purchase?.jobId === jobId && payment?.proof === null
    && payment.started !== null && typeof payment.started === 'object' && !Array.isArray(payment.started)
    && Object.keys(payment.started).length === 1 && payment.started.jobId === jobId && same(payment.started, { jobId });
  const unpaid = isOwnIntent ? { started: null, proof: null } : payment;
  if (!peer || admission.jobId !== jobId || admission.party !== buyer || admission.role !== 'buyer' || !time(admission.admittedAt)
      || jobSaved !== true || unpaid.started !== null || unpaid.proof !== null
      || validateSavedRequest(saved).hash !== b.requestHash || saved.policyDigest !== b.policyDigest
      || local.policyDigest !== b.policyDigest || !same(local.profile, versions)
      || !Array.isArray(ownList) || !ownList.some(entry => entry.party === buyer && same(entry.pin, admission.pin))) return null;
  const evidence = { admission, sessionAdmission, mutual: decision.mutual };
  if (row.admission !== undefined && !same(row.admission, evidence)) return null;
  const input = { jobId, buyer, seller, role, local, peer };
  const { profileGate } = host;
  const checked = row.admission === undefined
    ? checkPreCommitmentGate({ facts: { ...facts, payment: unpaid }, profileGate, input })
    : profileGate.verify({ ...input, saved, jobSaved, payment: unpaid, admission });
  const result = checked.session ?? checked.value;
  return checked.ok === true && result.scope === 'admit' && result.jobId === jobId
    && result.role === role && same(result.profile, versions) ? evidence : null;
}
