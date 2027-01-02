import assert from 'node:assert/strict';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { durableRfqLifecycleBindingHash, openRfqSession } from '@kynesyslabs/dacs/negotiate';
import { talkWindow } from '../../src/dacs/negotiation-clock.mjs';
import { addressForClaim } from '../../src/dacs/read-only-address.mjs';
import { buyer, fixture, limits, now, seller } from './negotiation-limits.mjs';

export const { jobId } = limits;
export const hash = value => sha256Hex(canonicalize(value));
export const account = { accountId: 'local', buyer };
const railId = 'demos-native:DEM';
const rail = { railId, railVersion: 1 };

export async function savedJob(seconds = 21_600, maxTurns = 4, { timeoutSec = 300, until = limits.until } = {}) {
  const life = fixture().talk;
  const { authority, buyerNonce, sellerNonce } = life;
  const { verifiedListing } = authority;
  const { listing, pin } = verifiedListing;
  listing.seller.publicEndpoint = 'https://seller.example';
  listing.offering.deliverable = { kind: 'storage-program', accessModel: 'public' };
  listing.pipeline[0].parameters = { maxTurns, timeoutSec };
  listing.pipeline[2] = { kind: 'pay-dem', parameters: { rail: railId } };
  listing.pipeline[3] = { kind: 'deliver-storage-program' };
  listing.acceptedRails = [rail];
  listing.terms.deadlineSecAfterCommit = seconds;
  pin.contentHash = contentHash(listing);
  authority.selectedRail = rail;
  authority.payoutBindings = [{ railId, phaseIndex: 2, payeeAddress: addressForClaim(seller) }];
  const opened = await openRfqSession({
    jobId, buyerNonce, sellerNonce, startedAt: now, verifiedListing, buyer: authority.buyer, seller: authority.seller,
  }, () => 'pass');
  assert.equal(opened.decision, 'pass', opened.reason);
  life.session = structuredClone(opened.state);
  life.channelId = life.session.channelId;
  life.bindingHash = durableRfqLifecycleBindingHash('buyer', life.session, authority);

  const terms = { preparedAt: now, deadlineSecAfterCommit: seconds, timeoutSec, listingEnd: listing.validity.notAfter };
  const window = talkWindow(terms, until);
  const { sessionEnd } = window;
  const binding = {
    ...account, seller, role: 'buyer', jobId, operationId: 'order', item: limits.item, authority: structuredClone(authority),
    buyerReceipt: 'first', sellerReceipt: 'second', requestHash: hash('request'), policyDigest: hash('policy'),
    admission: 'both', versions: ['1'], chain: 'test', session: 'local', localCheckEnd: now + 800_000,
    reverseCheckEnd: now + 800_000, sessionEnd, approvalEnd: sessionEnd, delegationEnd: sessionEnd, commandKeyEnd: sessionEnd,
    anchorFeeCeilingOs: '0', payFeeCeilingOs: '2', capOs: '9500000002',
    relay: { origin: 'wss://relay.example', nodeKey: hash('relay'), l2psUid: 'dacs-p2-testnet' },
  };
  const talk = {
    storeVersion: 1, role: 'buyer', accountId: account.accountId, jobId, operationId: 'order', revision: 1, paused: false,
    consent: { oneAgreement: true, initiator: 'buyer' }, terms, limits: { ...limits, until, listing: structuredClone(pin) }, binding,
    ...window, lastClock: now, channelId: life.channelId, openedAt: now, boxes: {}, submissions: [],
  };
  const live = structuredClone({
    binding, limits: talk.limits, consent: talk.consent, availableOs: '9500000002', listingVerified: true,
    sessionAuthenticated: true, versionsAccepted: true, buyerListed: true, sellerListed: true, localSigned: true,
    reverseSigned: true, local: 'pass', reverse: 'pass', unpaid: true, soleExecution: true, consented: true,
  });
  const facts = {
    talk, lifecycle: life, limitsUnchanged: true, bothChecksPassed: true, sellerOnOwnList: true,
    stopped: false, unclearMessage: false, end: now + 300_000,
  };
  return { facts, live };
}

export function localHost(saved) {
  const events = [];
  const host = {
    ...account, events, now, clock: { read: last => Math.max(last, host.now) },
    withJobLock: async (id, action) => {
      assert.equal(id, jobId);
      return action(structuredClone(saved.facts));
    },
    readAdmission: async id => {
      assert.equal(id, jobId);
      events.push('read');
      return { ok: true, value: structuredClone(saved.live) };
    },
    store: { talk: {
      async compareAndSwap(role, id, revision, next) {
        const { talk } = saved.facts;
        assert.equal(id, jobId);
        assert.equal(role, 'buyer');
        if (revision !== talk.revision) return { status: 'stale' };
        assert.equal(next.revision, revision + 1);
        const write = next.slots.at(-1).signature ? 'signature' : 'reservation';
        events.push(write);
        if (host.crash === 'before ' + write) throw new Error('interrupted');
        saved.facts.talk = structuredClone(next);
        if (host.crash === 'after ' + write) throw new Error('interrupted');
        return { status: 'written', record: next };
      },
    } },
    async mayBuyerSign(id, revision, kind, bytes, approval) {
      events.push('key');
      const { talk } = saved.facts;
      assert.equal(id, jobId);
      assert.deepEqual(revision, current(saved));
      const slot = talk.slots.at(-1);
      assert.equal(slot.kind, kind);
      assert.deepEqual(approval, slot.approval);
      assert.equal(new TextDecoder().decode(bytes), slot.bytes);
      if (kind === 'agreement') assert.deepEqual(talk.agreementApproval, approval);
      if (host.crash === 'at key') throw new Error('interrupted');
      return { ok: true, value: new Uint8Array(64) };
    },
    async verifyPrimary() { return 'valid'; },
  };
  return host;
}

export function current({ facts: { talk, lifecycle } }) {
  return { talk: talk.revision, lifecycle: lifecycle?.revision ?? null };
}
