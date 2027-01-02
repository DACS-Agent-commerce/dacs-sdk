import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalize, compositeVerificationAddress, contentHash, DACS_STANDARD_PIN, identityBundleHash, sha256Hex,
} from '@kynesyslabs/dacs';
import { PHASE1_RECORD_WRITES } from '../../../../dist/ingress/v1/profile/policy.js';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import {
  createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan, deriveRfqAgreement, rfqLifecyclePacketId,
} from '@kynesyslabs/dacs/negotiate';
import { addressForClaim } from '../../src/dacs/demos-claims.mjs';
import { DEM_RAIL } from '../../src/dacs/listing.mjs';
import { createSellerAuthority } from '../../src/dacs/negotiation/authority.mjs';
import { createTalkReservations } from '../../src/dacs/negotiation/reservations.mjs';
import { createTalkStore } from '../../src/dacs/negotiation/store.mjs';
import { LATER_FACTS } from '../../src/dacs/negotiation/talk-schema.mjs';
import { SELLER_PROFILE } from '../../src/dacs/session-admission.mjs';
import { initial, jobId, lifecycleRecord } from './negotiation-store.mjs';

export const start = initial().lastClock;
export const { buyer, seller } = initial().binding;
export const hash = value => sha256Hex(canonicalize(value));
const ok = value => ({ ok: true, value });
const signature = Buffer.alloc(64, 3);
const account = addressForClaim(seller).slice(2);
const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
const versions = { ...pin, recordWrites: PHASE1_RECORD_WRITES, id: 'dacs-testnet-tp1', chainIdentity: hash('chain'), pinVersion: 'one' };
const local = { profile: versions, policyDigest: hash('policy') };
const saved = { bytes: Buffer.from('signed request'), hash: sha256Hex('signed request'), policyDigest: local.policyDigest };
const session = { job: jobId, parties: { buyer, seller } };

function pass(subject, evaluator, bundleHash) {
  const requirement = hash('check');
  const record = { recordVersion: '1', jobId, evaluatedParty: subject, bundleHash, requirementHash: requirement,
    freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: start,
    signature: { algorithm: 'ed25519', signer: evaluator, value: signature.toString('base64url') } };
  const receipt = { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, subject) },
    contentHash: contentHash(record), signer: evaluator };
  return { for: { session, subject, evaluator, requirement }, state: 'recorded', record, checked: 'nothing', receipt };
}

async function fresh(profile) {
  const life = structuredClone(await lifecycleRecord());
  const { authority } = life;
  const { listing, pin: listingPin } = authority.verifiedListing;
  listing.offering.deliverable = { kind: 'storage-program', accessModel: 'public' };
  listing.seller.publicEndpoint = 'https://shop.example';
  listing.acceptedRails = [DEM_RAIL];
  listing.pipeline.splice(1, 2, { kind: 'commit-payee-bound-agreement' },
    { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } }, { kind: 'deliver-storage-program' });
  listingPin.contentHash = contentHash(listing);
  const buyerBundleHash = identityBundleHash(authority.buyer.identityBundle);
  const sellerBundleHash = identityBundleHash(authority.seller.identityBundle);
  const mutual = { sellerAboutBuyer: pass(buyer, seller, buyerBundleHash), buyerAboutSeller: pass(seller, buyer, sellerBundleHash) };
  const payee = addressForClaim(seller);
  authority.selectedRail = DEM_RAIL;
  authority.payoutBindings = [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: payee }];
  authority.buyer.vetRecordRef = mutual.sellerAboutBuyer.receipt;
  authority.seller.vetRecordRef = mutual.buyerAboutSeller.receipt;
  Object.assign(life.session, { listingPin, buyer: { primaryClaim: buyer, bundleHash: buyerBundleHash, vetRecordRef: authority.buyer.vetRecordRef },
    seller: { primaryClaim: seller, bundleHash: sellerBundleHash, vetRecordRef: authority.seller.vetRecordRef } });
  const binding = { jobId, role: 'seller', buyer, seller, account, operationId: 'local', item: listing.offering.title,
    buyerBundleHash, sellerBundleHash, listingPin, listingBytes: canonicalize(listing), contextScopeHash: hash('context'),
    wallet: addressForClaim(buyer), session: { id: 'both', expiresAt: start + 7_200_000 }, checkDeadline: start + 7_100_000,
    versions, policyDigest: local.policyDigest, requestHash: saved.hash, chain: versions.chainIdentity,
    rail: DEM_RAIL, payee, payFeeCeilingOs: '100' };
  const admission = { jobId, party: buyer, role: 'buyer', pin, admittedAt: start };
  const facts = { jobSaved: true, saved, admission, payment: { started: null, proof: null } };
  const participants = [{ role: 'seller', claim: seller, ...SELLER_PROFILE }, { role: 'buyer', claim: buyer, ...SELLER_PROFILE }];
  binding.versions = profile;
  const live = { binding, facts, local: { ...local, profile }, peer: { bytes: saved.bytes }, settled: true, authenticated: true,
    bundlesVerified: true, listingVerified: true, requestVerified: true,
    sessionAdmission: { jobId, buyer, buyerBundleHash, listingPin, disposition: 'admitted', participants },
    liveChain: binding.chain, decision: { job: 'goes-on', mutual, pair: mutual, refusal: null }, revoked: false,
    settingsRevision: 'one', settings: initial().settings, sellerListed: true, otherExecution: false, commitment: false,
    kill: false, shutdown: false, stop: false, purchaseStop: false };
  return { live: structuredClone(live), life };
}

export async function proposalFor(life, generatedAt) {
  const { channelId, session: state } = life;
  const lastMessageHash = hash('accept');
  const price = { amount: state.pricing.bandCenter.amount, currency: 'DEM' };
  Object.assign(state, { status: 'accepted', turnCount: 2, lastSequence: 3, lastMessageHash,
    expectedSender: buyer, awaitingSince: generatedAt, agreed: { ...price, sequence: 3, messageHash: lastMessageHash },
    standingProposal: { rfqProposalVersion: '1', price, proposer: seller, sequence: 2 } });
  const draft = deriveRfqAgreement({ ...life.authority, session: state, generatedAt });
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'buyer',
    { party: buyer, algorithm: 'ed25519', sign: () => signature });
  const packet = { packetVersion: '1', kind: 'agreement-proposal', jobId, channelId, sender: buyer, recipient: seller,
    plan, buyerContribution };
  life.agreementProposal = { arrivedAt: generatedAt + 1, packet: { ...packet, packetId: rfqLifecyclePacketId(packet) } };
  return plan;
}

// What a place holds before the checks: the binding without the facts that are known only after them.
export const reservedPart = binding =>
  Object.fromEntries(Object.entries(binding).filter(([name]) => !LATER_FACTS.includes(name)));

export async function world(t, admit = true, pinVersion, reservedOnly = false) {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-authorization-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  t.mock.getter(performance, 'timeOrigin', () => start);
  t.mock.method(performance, 'now', () => 0);
  const profile = pinVersion === undefined ? versions : { ...versions, pinVersion };
  const { live, life } = await fresh(profile);
  const w = { live, life, dataDirectory, at: start, events: [], enabled: 0, listed: true, active: null };
  const now = () => w.at;
  const used = new WeakSet();
  const profileGate = {
    verify({ jobId: id, role, peer, admission }) {
      if (!peer || admission?.party !== buyer) return { ok: false, error: { code: 'denied' } };
      return ok({ scope: 'admit', jobId: id, role, profile });
    },
    enable(value) {
      assert.equal(used.has(value), false);
      used.add(value);
      w.enabled++;
      return ok(value);
    },
  };
  w.revision = () => ({ talk: w.row.revision, lifecycle: w.active?.revision ?? null });
  w.restart = async () => {
    const { talk, lifecycle } = await createTalkStore({ dataDirectory });
    w.row = (await talk.load('seller', jobId)).record;
    const write = talk.compareAndSwap;
    talk.compareAndSwap = async (...args) => {
      const next = args[3];
      const label = !w.row.admission ? 'admit' : Object.entries(next.signatureSlots)
        .some(([name, slot]) => slot.signature && !w.row.signatureSlots[name]?.signature) ? 'attach' : 'reserve';
      if (w.cut === 'before ' + label) throw new Error('cut');
      const result = await write(...args);
      if (result.status === 'written') {
        w.row = structuredClone(next);
        w.events.push(label);
        await w.afterWrite?.(label);
        if (w.cut === 'after ' + label) throw new Error('cut');
      }
      return result;
    };
    w.talk = talk;
    w.save = async patch => {
      const next = { ...w.row, ...patch, revision: w.row.revision + 1 };
      assert.equal((await talk.compareAndSwap('seller', jobId, w.row.revision, next)).status, 'written');
    };
    w.host = {
      account, talk, now, pinVersion: profile.pinVersion, profileGate, read: () => w.row,
      lifecycle: { load: (...args) => w.active ? { status: 'ok', record: structuredClone(w.active) } : lifecycle.load(...args) },
      readPayment: () => live.facts.payment, readSavedRequest: () => live.facts,
      ownList: { read: () => w.listed ? [{ party: buyer, pin, addedAt: start }] : [] },
      current: () => ok({ ...live, revision: w.revision() }),
      authorize: () => ok({ through: w.until ?? w.row.B, approval: w.approved }),
      effectBoundary: { async signPass(op, inner) {
        w.events.push('pass');
        await w.beforeKey?.();
        if (w.cut === 'before key') throw new Error('cut');
        const bytes = inner();
        await w.afterKey?.();
        if (w.cut === 'after key') throw new Error('cut');
        return { bytes };
      } },
      effectSigner: { sign(bytes) { w.events.push(Buffer.from(bytes).toString()); return signature; } },
    };
    w.gate = createSellerAuthority(w.host);
  };
  await w.restart();
  const places = createTalkReservations(() => null, { now, listing: JSON.parse(live.binding.listingBytes), talk: w.talk, settings: live.settings, settingsRevision: 'one',
    maxOpenTalks: 2, maxOpenPerBuyer: 1, readBinding: () => ok(reservedOnly ? reservedPart(live.binding) : live.binding),
    inspect: () => null, cleanup() {} });
  const { listingPin, contextScopeHash } = live.binding;
  assert.equal(await places.reserveTalk({ buyer, seller, jobId, listingPin, contextScopeHash, continuation: false }), true);
  await w.restart();
  w.allowed = () => w.gate.talkAllowed(jobId);
  w.admit = () => w.gate.admit(jobId);
  w.sign = (revision = w.revision(), bytes = w.bytes, approval = w.approved) =>
    w.gate.maySellerSign(jobId, revision, w.kind, bytes, approval);
  w.entry = async () => {
    const unsigned = { entryVersion: '1', jobId, buyer, seller, listingRef: listingPin, origin: 'wss://shop.example',
      nodeKey: hash('node'), l2psUid: 'dacs-p2-testnet', entryKey: hash('entry'), expiresAt: start + 300_000 };
    await w.save({ entry: { unsigned } });
    w.kind = 'entry';
    w.bytes = Buffer.from('dacs-x-rfq-entry:v1:' + hash(unsigned));
    w.approved = { entryHash: hash(unsigned) };
    w.events.length = 0;
  };
  if (admit) assert.deepEqual(await w.admit(), ok(true));
  return w;
}
