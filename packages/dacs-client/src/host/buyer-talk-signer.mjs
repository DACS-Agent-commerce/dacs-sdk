import { ed25519Verify, publicKeyFromRaw } from '@kynesyslabs/dacs';
import { baseUnits } from '@kynesyslabs/dacs/canonical';
import { canonicalDemosAgentPublicKey } from '@kynesyslabs/dacs/identity';
import { buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveRfqAgreement } from '@kynesyslabs/dacs/negotiate';
import { classifyPurchase } from '@kynesyslabs/dacs/wire';
import { same } from '../dacs/negotiation-authority.mjs';

const refused = { ok: false, code: 'denied' };
const priced = ['offer', 'counter', 'accept'];
const turns = [...priced, 'reject', 'abort'];
const kinds = [...turns, 'register', 'history', 'opening', 'receipt', 'agreement'];
const os = amount => BigInt(baseUnits(amount, 9));

/** True once either side's stop or an earlier end is saved in the talk. */
export const halted = talk => Boolean(talk.buyerStopped || talk.stop || talk.heldAbort || talk.heldPeerAbort || talk.abortDraft || talk.ended);

export function verifyPrimary(key, bytes, value) {
  try {
    const raw = Buffer.from(value, 'base64url');
    return ed25519Verify(Buffer.from(bytes), raw, publicKeyFromRaw(Buffer.from(key))) ? 'valid' : 'invalid';
  } catch { return 'indeterminate'; }
}

// One Agreement per talk: the one reserved slot, the saved approval of this exact hash, and the accepted price at or
// below the ceiling, which is the lower of the buyer's top price and the Listing's own upper end.
function agreement({ talk, lifecycle: life }, slot, text) {
  const { plan, limits, terminalCause, closedAt, purchase } = talk;
  if (life?.agreementSigning !== 'reserved' || life.agreement || life.draft || life.failure || life.session.status !== 'accepted' ||
      talk.paused !== false || halted(talk) || terminalCause || closedAt != null || purchase || !same(slot.id, ['agreement']) ||
      talk.slots.filter(item => item.kind === 'agreement').length !== 1) return false;
  const { agreementHash, signedBytes, draft: { terms: { price } } } = createFixedPriceAgreementSigningPlan(
    deriveRfqAgreement({ ...life.authority, session: life.session, generatedAt: plan.generatedAt }));
  const target = { agreementHash, generatedAt: plan.generatedAt }, choice = classifyPurchase(talk.binding.authority.verifiedListing);
  return plan.agreementHash === agreementHash && same(slot.approval, target) && same(talk.agreementApproval, target) &&
    (limits.answerMode === 'rules' || (limits.answerMode === 'ask' && plan.approvedAgreementHash === agreementHash)) &&
    Buffer.from(signedBytes).toString('utf8') === text && price.currency === 'DEM' && limits.currency === 'DEM' &&
    choice.kind === 'rfq' && os(price.amount) <= os(limits.topPrice) && os(price.amount) <= os(choice.range.upper);
}

// The gate checks the current authority and saves the slot first. This last step before the
// key reads the saved talk again and ties the exact bytes to a price within the approved limit.
function permitted({ talk, lifecycle }, buyer, revision, kind, bytes, approval) {
  const text = Buffer.from(bytes).toString('utf8');
  const open = talk.slots?.filter(slot => slot.kind === kind && slot.signature === undefined && slot.bytes === text) ?? [];
  if (talk.revision !== revision.talk || (lifecycle?.revision ?? null) !== revision.lifecycle || open.length !== 1 ||
      open[0].signer !== buyer || !same(open[0].approval, approval)) return false;
  if (kind === 'agreement') {
    // A saved state from which no Agreement can be built is a refusal too.
    try { return agreement({ talk, lifecycle }, open[0], text); } catch { return false; }
  }
  if (!turns.includes(kind)) return true;
  const draft = lifecycle?.draft;
  if (draft?.type !== kind || !same(open[0].id, ['turn', draft.sequence]) ||
      Buffer.from(buildNegotiationMessage(draft).signedBytes).toString('utf8') !== text) return false;
  if (!priced.includes(kind)) return true;
  const price = kind === 'accept' ? lifecycle.session.standingProposal?.price : draft.body.price;
  return price?.currency === 'DEM' && talk.limits.currency === 'DEM' && os(price.amount) <= os(talk.limits.topPrice);
}

export function createOfferSigner({ store, buyer, sign, stopped }) {
  return async function mayBuyerSign(jobId, revision, kind, bytes, approval) {
    if (typeof sign !== 'function' || !kinds.includes(kind) || (kind === 'agreement' && typeof stopped !== 'function')) return refused;
    const [talk, lifecycle] = await Promise.all([store.talk.load('buyer', jobId), store.lifecycle.load('buyer', jobId)]);
    if (talk.status !== 'ok' || !['ok', 'missing'].includes(lifecycle.status) ||
        !permitted({ talk: talk.record, lifecycle: lifecycle.record }, buyer, revision, kind, bytes, approval) ||
        (kind === 'agreement' && stopped() !== false)) return refused;
    const raw = Uint8Array.from(await sign(Uint8Array.from(bytes)));
    const valid = raw.length === 64 &&
      verifyPrimary(canonicalDemosAgentPublicKey(buyer), bytes, Buffer.from(raw).toString('base64url')) === 'valid';
    return valid ? { ok: true, value: raw } : refused;
  };
}
