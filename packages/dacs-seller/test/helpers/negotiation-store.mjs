import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentHash, durableRfqLifecycleBindingHash, openRfqSession } from '@kynesyslabs/dacs';

const { rules } = JSON.parse(readFileSync(new URL('../fixtures/negotiation/examples.json', import.meta.url)));
export const jobId = '01J8ME0SXKQ4T9V2RC5HJ6WX7E';
const buyer = 'did:demos:agent:' + 'a'.repeat(64);
const seller = 'did:demos:agent:' + 'b'.repeat(64);
const now = 1780000000000;

export function initial(id = jobId) {
  return { storeVersion: 1, revision: 0, role: 'seller', jobId: id, binding: { jobId: id, buyer, seller },
    reservation: { at: now }, settings: { answerMode: 'ask' }, settingsRevision: 'one', B: now + 2400000,
    lastClock: now, paused: false, stopped: false, signatureSlots: {} };
}

function signedOpening(role, signer, prior) {
  return { openVersion: '1', role, contextHash: '3'.repeat(64), lockKey: '4'.repeat(64), fresh: '5'.repeat(64), prior,
    signature: { signatureVersion: '1', algorithm: 'ed25519', signer, value: 'proof' } };
}

export const entry = { ...initial(), revision: 1, secrets: { entrySecret: 'entry-part', openingSecret: 'opening-part' } };
export const opened = { ...entry, revision: 2, entry: { buyerBox: 'in', sealedReply: 'out' },
  openings: { buyer: signedOpening('buyer', buyer, null), seller: signedOpening('seller', seller, '6'.repeat(64)) },
  secrets: { openingSecret: 'opening-part', talkKey: 'talk-part' } };
export const saved = { ...opened, revision: 3,
  signatureSlots: { agreement: { bytes: 'slot', domain: 'dacs-payee-bound-agreement:v1:', signer: seller,
    target: { generatedAt: now, agreementHash: 'final' }, approval: { generatedAt: now, agreementHash: 'final' }, signature: 'proof' } },
  agreementApproval: { generatedAt: now, agreementHash: 'final' },
  closedAt: now + 50, purchase: { jobId, operationId: jobId, agreementHash: 'final' },
  highestAuthentic: 5, highestProcessed: 4, highestReserved: 3, processedMessages: [{ sequence: 4, messageHash: 'ignored' }],
  staged: [{ bytes: 'box', observedAt: now, verifiedAt: now + 2 }], submissions: { packet: now + 1 },
  evidence: [{ kind: 'receipt', verified: 'proof' }] };

function party(ref) {
  return { identityBundle: { bundleVersion: '1', presentedBy: ref, presentedAt: now - 1, claims: [{ ref }],
    presentation: { kind: 'per-claim', signatures: [{ ref, signature: 'proof' }] } },
  vetRecordRef: { anchor: { kind: 'storage-program', locator: 'stor:vet-' + ref.slice(-4) }, contentHash: 'c'.repeat(64) } };
}

export async function lifecycleRecord() {
  const listing = {
    dacsVersion: '1', listingVersion: 3, listingId: 'private-quote', requiredCapabilities: ['SR-2', 'SR-4'],
    seller: { identity: party(seller).identityBundle, displayName: 'Shop', publicEndpoint: 'https://shop.example/dacs' },
    offering: { title: 'Quote', description: 'Quote', category: 'data.finance', tags: ['quote'],
      deliverable: { kind: 'attested-payload', payloadFormat: 'application/json', verificationMethod: { kind: 'self-signed' } } },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pipeline: [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
      { kind: 'commit-agreement' }, { kind: 'deliver-attested-payload' }],
    pricing: { kind: 'negotiable', bandCenter: { amount: rules.center, currency: 'DEM' }, minPct: rules.minPct, maxPct: rules.maxPct },
    terms: { deadlineSecAfterCommit: 21600 }, validity: { notBefore: now - 1000, notAfter: now + 9000000 },
    signature: { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 7).toString('base64url') },
  };
  const pin = { listingId: listing.listingId, version: 3, contentHash: contentHash(listing) };
  const authority = { verifiedListing: { disposition: 'verified', listing, pin }, buyer: party(buyer), seller: party(seller) };
  const nonces = { buyerNonce: '1'.repeat(64), sellerNonce: '2'.repeat(64) };
  const { decision, state: session } = await openRfqSession({ ...authority, ...nonces, jobId, startedAt: now }, () => 'pass');
  assert.equal(decision, 'pass');
  return { storeVersion: 2, revision: 0, role: 'seller', jobId, channelId: session.channelId, ...nonces,
    bindingHash: durableRfqLifecycleBindingHash('seller', session, authority), authority, session, transcript: [], numberGiven: 0,
    processedMessages: [], inboxPacketIds: [], outbox: [], createdAt: now, updatedAt: now };
}
