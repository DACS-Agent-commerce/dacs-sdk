import assert from 'node:assert/strict';
import { canonicalize, contentHash } from '@kynesyslabs/dacs/canonical';
import {
  buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveRfqAgreement,
  durableRfqLifecycleBindingHash, openRfqSession,
} from '@kynesyslabs/dacs/negotiate';

export const now = 1_798_243_200_000;
export const buyer = 'did:demos:agent:' + 'b'.repeat(64);
export const seller = 'did:demos:agent:' + 'a'.repeat(64);
export const signature = 'A'.repeat(86);
const jobId = '01KD9Q0V3M0000000000000001';
const identity = ref => ({
  bundleVersion: '1', presentedBy: ref, presentedAt: now - 1000, claims: [{ ref }],
  presentation: { kind: 'per-claim', signatures: [{ ref, signature: 'identity-proof' }] },
});
const party = ref => ({
  identityBundle: identity(ref),
  vetRecordRef: { anchor: { kind: 'storage-program', locator: 'stor:vet-' + ref.slice(-8) }, contentHash: 'c'.repeat(64) },
});
const price = amount => ({ amount, currency: 'DEM' });
const rail = { railId: 'x402:base-sepolia', railVersion: 1, parameters: { network: 'eip155:84532' } };
const listing = {
  dacsVersion: '1', listingVersion: 3, listingId: 'example-item', requiredCapabilities: ['SR-2', 'SR-4'],
  seller: { identity: identity(seller), displayName: 'Test seller', publicEndpoint: 'https://seller.example/dacs' },
  offering: {
    title: 'Example item', description: 'One item', category: 'data.finance', tags: ['rfq'],
    deliverable: { kind: 'attested-payload', payloadFormat: 'application/json', verificationMethod: { kind: 'self-signed' } },
  },
  buyerRequirement: { requirementVersion: '1', required: [] },
  pipeline: [
    { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 900 } },
    { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-x402', parameters: { rail: rail.railId } },
    { kind: 'deliver-attested-payload' },
  ],
  pricing: { kind: 'negotiable', bandCenter: price('10'), minPct: 30, maxPct: 10 },
  acceptedRails: [rail], terms: { deadlineSecAfterCommit: 600 },
  validity: { notBefore: now - 10000, notAfter: now + 100000000 },
  signature: { algorithm: 'ed25519', signer: seller, value: signature },
};
const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
const authority = {
  verifiedListing: { disposition: 'verified', listing, pin }, buyer: party(buyer), seller: party(seller),
  selectedRail: rail, payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: '0xseller' }],
};
const buyerNonce = '1'.repeat(64);
const sellerNonce = '2'.repeat(64);
const opened = await openRfqSession({
  jobId, buyerNonce, sellerNonce, startedAt: now, verifiedListing: authority.verifiedListing,
  buyer: authority.buyer, seller: authority.seller,
}, () => 'pass');
assert.equal(opened.decision, 'pass', opened.reason);
const session = opened.state;
const blank = {
  storeVersion: 2, revision: 0, role: 'buyer', jobId, channelId: session.channelId, buyerNonce, sellerNonce,
  bindingHash: durableRfqLifecycleBindingHash('buyer', session, authority), authority, session,
  rules: 'hosted', // saved by every opening that has a talk host
  transcript: [], processedMessages: [], numberGiven: 0, inboxPacketIds: [], outbox: [], createdAt: now, updatedAt: now,
};
export const limits = {
  answerMode: 'rules', firstOffer: '8', topPrice: '9.5', until: now + 600000,
  listing: pin, seller, item: listing.offering.title, currency: 'DEM', jobId,
};

export function fixture() {
  const view = {
    talk: structuredClone(blank), saved: null, unlocked: true, listing: { ...pin }, seller,
    fundsCheckedFor: limits.topPrice, stopped: false, unclearMessage: false,
    bothChecksPassed: true, sellerOnOwnList: true,
  };
  const events = [];
  const store = {
    read: () => view,
    replace(previous, next) {
      if (canonicalize(view.saved) !== canonicalize(previous)) return false;
      view.saved = next;
      return true;
    },
  };
  const host = {
    buyer, store, nowMs: () => now,
    sign(bytes) { events.push([...bytes]); return signature; },
    pay() { assert.fail('payment requires the person'); },
  };
  const { talk } = view;
  function draft(type, value, sender = buyer) {
    const { lastSequence } = talk.session;
    const target = type === 'accept' && typeof value === 'number' ? value : lastSequence;
    const fields = type === 'accept' ? { acceptedSequence: target }
      : ['reject', 'abort'].includes(type) ? { reason: value } : { price: price(value) };
    const message = {
      canonicalChannelMessageVersion: '1', channelId: talk.channelId, sender, type, sentAt: now,
      sequence: Math.max(talk.numberGiven, lastSequence) + (type === 'abort' ? 100 : 1),
      body: { rfqBodyVersion: '1', ...fields },
      ...(['offer', 'abort'].includes(type) ? {} : { refs: { repliesTo: target } }),
    };
    if (sender === buyer) {
      talk.numberGiven = message.sequence;
      talk.draft = structuredClone(message);
    }
    return message;
  }

  // Model the authenticated store with synthetic messages and no signing key.
  function receive(type, value, sender) {
    const message = draft(type, value, sender);
    const { sequence, body } = message;
    const { messageHash } = buildNegotiationMessage(message);
    const signed = { ...message, signature: { signer: sender, algorithm: 'ed25519', signatureVersion: '1', value: signature } };
    talk.transcript.push({ sequence, messageHash, message: Buffer.from(canonicalize(signed)).toString('base64url') });
    delete talk.draft;
    const state = talk.session;
    if (type !== 'accept') state.turnCount++;
    state.lastSequence = sequence;
    state.lastMessageHash = messageHash;
    if (type === 'accept') {
      state.status = 'accepted';
      state.agreed = { ...state.standingProposal.price, sequence, messageHash };
      view.fundsCheckedFor = value;
    } else {
      state.standingProposal = { rfqProposalVersion: '1', price: body.price, sequence, proposer: sender };
      state.expectedSender = sender === buyer ? seller : buyer;
    }
  }
  function counter(amount = '9.5') {
    receive('offer', '8', buyer);
    receive('counter', amount, seller);
  }
  function accepted(amount = '9.5') {
    counter(amount);
    receive('accept', amount, buyer);
  }
  function plan() {
    return createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...talk.authority, session: talk.session, generatedAt: now }));
  }
  return { view, talk, host, store, events, draft, receive, counter, accepted, plan };
}
