import { contentHash } from '@kynesyslabs/dacs';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { installedRelays, parseRelay } from '@kynesyslabs/dacs/wire';
import { mutualAgreementInput, sellerIdentityMatches } from '../dacs/two-sided-vet.mjs';

const same = (a, b) => canonicalize(a) === canonicalize(b);
const FACTS = ['session', 'admission', 'versions', 'chain', 'relay', 'buyerReceipt', 'sellerReceipt', 'buyerRecord', 'sellerRecord',
  'localCheckEnd', 'reverseCheckEnd', 'approvalEnd', 'delegationEnd', 'commandKeyEnd'];
const AUTHORITY = ['buyer', 'seller', 'selectedRail', 'payoutBindings'];
const has = (value, names, how) => names[how](name => Object.hasOwn(value, name) && value[name] != null);

/** What consent saved, without any fact that only the session and the checks can supply. */
export function beforeChecks({ authority, ...binding }) {
  return { ...Object.fromEntries(Object.entries(binding).filter(([name]) => !FACTS.includes(name))),
    authority: { verifiedListing: authority.verifiedListing } };
}

/** True once the later facts are saved, false before. Throws for a part of them, which no step writes. */
export function checksSaved({ authority, ...binding }) {
  const any = has(binding, FACTS, 'some') || has(authority, AUTHORITY, 'some');
  if (any && !(has(binding, FACTS, 'every') && has(authority, AUTHORITY, 'every'))) throw new Error('Incomplete talk checks');
  return any;
}

/** Joins the later facts to the consent. Throws when they are incomplete or name a consent field. */
export function withChecks(binding, { authority, ...facts }) {
  if (Object.keys(facts).some(name => !FACTS.includes(name)) || Object.keys(authority).some(name => !AUTHORITY.includes(name))) {
    throw new Error('Unknown talk checks');
  }
  const next = { ...beforeChecks(binding), ...facts, authority: { verifiedListing: binding.authority.verifiedListing, ...authority } };
  if (!checksSaved(next)) throw new Error('Missing talk checks');
  return JSON.parse(canonicalize(next));
}

/**
 * The hash of the terms the buyer approved, or null. Adoption adds the price, the Agreement hash and the deadline to a row and
 * hashes it anew. Such a row counts only when the saved purchase pointer names exactly this row, job and Agreement. The
 * session check compares the rest of it with the original approval.
 */
export function approvedTermsHash({ id, terms, termsHash }, pointer) {
  const { agreementHash } = terms, approved = { ...terms };
  for (const added of ['price', 'agreementHash', 'deadline']) delete approved[added];
  if (pointer && (pointer.operationId !== id || pointer.jobId !== terms.protocol.jobId)) return null;
  if (!Object.hasOwn(terms, 'price')) return termsHash;
  return pointer && agreementHash && pointer.agreementHash === agreementHash ? contentHash(approved) : null;
}

/**
 * The later facts and the current verdicts of one purchase, or null when its saved records disagree. The caller runs this only inside
 * the two-sided check's own transaction: `mutual` holds both proved records, and that check has just confirmed that both passed, that
 * the seller is still admitted and that nothing was paid.
 */
export function readChecks({ db, row, mutual, profile, buyer }) {
  const { terms: t, state: { protocol: p } } = row, seller = t.seller.claim, { jobId } = t.protocol;
  const { resolved } = p.contextAcceptance, input = mutualAgreementInput(resolved.input, mutual);
  const { sellerAboutBuyer: reverse, buyerAboutSeller: local } = mutual;
  const signed = (side, by, about) => side.record.signature.signer === by && side.record.evaluatedParty === about
    && side.record.jobId === jobId && contentHash(side.record) === side.receipt.contentHash;
  const pin = installedRelays.length === 1 && installedRelays[0], relay = pin && pin.chainIdentity === profile.chainIdentity && parseRelay(pin.relay);
  const verdicts = {
    listingVerified: input.verifiedListing.disposition === 'verified' && same(input.verifiedListing.listing, p.listing)
      && contentHash(p.listing) === input.verifiedListing.pin.contentHash,
    sessionAuthenticated: same(input.buyer.identityBundle, p.buyerBundle) && sellerIdentityMatches(db, row, input.seller.identityBundle),
    versionsAccepted: same(t.protocol.wireProfile, profile) && Number.isSafeInteger(p.versionAdmission.admittedAt),
    // The buyer cannot read the seller's list. The seller checks it before it signs this record and accepts this job's context.
    buyerListed: resolved.disposition === 'present' && signed(reverse, seller, buyer),
    sellerListed: p.versionAdmission.party === seller && p.versionAdmission.role === 'seller',
    localSigned: signed(local, buyer, seller), reverseSigned: signed(reverse, seller, buyer),
    local: local.record.overallDecision, reverse: reverse.record.overallDecision,
    unpaid: row.status === 'agreement_pending' && !p.transfer && !p.sellerReceipt,
    // Only the adopted row has an Agreement, and only the one its terms name.
    soleExecution: ![p.commitment, p.plan, p.planned, p.anchorWrite].some(Boolean)
      && (t.agreementHash ? p.agreement?.hash === t.agreementHash : !p.agreement),
  };
  if (!relay || Object.values(verdicts).some(value => value !== true && value !== 'pass')) return null;
  const delegation = p.sessionDelegation.payload, ends = { approvalEnd: Date.parse(row.expiresAt),
    delegationEnd: delegation.expiresAt, commandKeyEnd: p.sessionCommandCapability.expiresAt };
  // Every read judges both records again. They hold no end of their own, so the shortest end of the session bounds them.
  const checkEnd = Math.min(...Object.values(ends));
  return { verdicts, facts: { ...ends, localCheckEnd: checkEnd, reverseCheckEnd: checkEnd, relay, versions: t.protocol.wireProfile,
    admission: p.versionAdmission, chain: profile.chainIdentity, session: { id: contentHash(delegation), expiresAt: delegation.expiresAt },
    buyerReceipt: reverse.receipt, buyerRecord: reverse.record, sellerReceipt: local.receipt, sellerRecord: local.record,
    authority: { buyer: input.buyer, seller: input.seller, selectedRail: input.selectedRail, payoutBindings: input.payoutBindings } } };
}
