import { canonicalize, contentHash, identityBundleHash } from '@kynesyslabs/dacs';
import { signatureOf } from './connection.mjs';

const same = (left, right) => canonicalize(left ?? null) === canonicalize(right ?? null);

// The parties and Listing of the talk record are the ones the admission of this talk saved.
function admitted({ binding, admission }, { verifiedListing, buyer, seller, selectedRail, payoutBindings }) {
  const { sellerAboutBuyer, buyerAboutSeller } = admission.mutual;
  return canonicalize(verifiedListing.listing) === binding.listingBytes && same(verifiedListing.pin, binding.listingPin)
    && contentHash(verifiedListing.listing) === binding.listingPin.contentHash
    && identityBundleHash(buyer.identityBundle) === binding.buyerBundleHash && same(buyer.vetRecordRef, sellerAboutBuyer.receipt)
    && identityBundleHash(seller.identityBundle) === binding.sellerBundleHash && same(seller.vetRecordRef, buyerAboutSeller.receipt)
    && same(selectedRail, binding.rail) && payoutBindings?.length === 1 && payoutBindings[0].payeeAddress === binding.payee;
}

/**
 * The seller's saved talk in the form `directAgreement` resolves, or null when a part is missing or names another purchase.
 * Only for a talk with its purchase saved: its Agreement was signed while the session, the delegation and the command all
 * ended with the session, so that saved end stands for the three. It reads the two records and changes nothing.
 */
export function agreementView(row, record) {
  const { jobId, binding, purchase, entry, openings, signatureSlots: { entry: entrySlot, agreement: slot }, agreementApproval } = row;
  if (!purchase || !row.admission || !entry?.unsigned || !entrySlot?.signature || !openings?.buyer || !openings.seller
      || !slot?.signature || !record?.authority || !same(entrySlot.target, entry.unsigned) || !admitted(row, record.authority)) return null;
  const { storeVersion, revision, B, lastClock, paused, stopped, terminalCause, closedAt, settings } = row, end = binding.session.expiresAt;
  const signature = value => signatureOf(binding.seller, Buffer.from(value, 'base64url'));
  return structuredClone({ storeVersion, revision, B, lastClock, paused, stopped, closedAt, settings, purchase, openings, agreementApproval,
    ...(terminalCause !== undefined && { terminalCause }), operationId: jobId, ends: { session: end, delegation: end, command: end },
    binding: { role: 'seller', jobId, authority: record.authority }, entry: { ...entry.unsigned, signature: signature(entrySlot.signature) },
    signatureSlots: { agreement: { ...slot.target, signature: { party: binding.seller, algorithm: 'ed25519', value: slot.signature } } } });
}

/** `directAgreement` over the seller's own store: the same call, with every talk it loads in that form. */
export const overSavedTalk = directAgreement => (host, ...rest) => directAgreement({ ...host, talk: { ...host.talk, async load(role, jobId) {
  const read = await host.talk.load(role, jobId);
  if (read.status !== 'ok') return read;
  const { record: life } = await host.lifecycle.load(role, jobId), record = agreementView(read.record, life);
  return record ? { status: 'ok', record } : { status: 'corrupt' };
} } }, ...rest);
