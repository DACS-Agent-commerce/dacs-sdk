import { BASE_REQUIREMENT, canonicalize, identityBundleHash } from '@kynesyslabs/dacs';
import { capture } from '@kynesyslabs/dacs/ingress/v1';
import { assertTp1Authority, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { addressForClaim } from '../demos-claims.mjs';
import { DEM_RAIL } from '../listing.mjs';
import { readAdmissionCapability } from '../session-admission.mjs';
import { sellerPaymentFacts } from '../unpaid-reservation.mjs';

const same = (a, b) => canonicalize(a) === canonicalize(b);
const ok = value => ({ ok: true, value });
const refuse = code => ({ ok: false, code, reason: code === 'denied'
  ? 'The buyer is no longer allowed to continue this talk.' : 'The seller cannot check the buyer right now.' });
// An older reading answers nothing. The question that finds it old starts the next one.
const READING_MAX_AGE_MS = 60_000;

/**
 * The seller's facts after both checks, from its own saved records and the readers a fixed-price order uses. `refresh(jobId)`
 * reads both check records, the payment records and the Listing's revocation. `current(jobId)` is synchronous: it judges that
 * reading again at this moment and refuses an old or missing one. `read(jobId)` is the worker's last known row. The worker adds
 * the revision, the relay session and the settings, and decides what may be signed.
 */
export function createTalkCheckPorts({ talk, wire, read: rows, admissionRecord, records, facts, readCommandKey }) {
  const { checks, agent, listing, fees } = facts;
  const seller = wire.signer.claim, ledger = wire.store.challenges;
  const requirements = { sellerAboutBuyer: listing.buyerRequirement, buyerAboutSeller: BASE_REQUIREMENT };
  const readings = new Map(), running = new Map();
  const purchaseOf = (jobId, buyer) => ({ job: jobId, parties: { buyer, seller } });

  async function readBothChecks(jobId) {
    const at = wire.now(), loaded = await talk.load('seller', jobId), host = checks();
    const bound = ledger.jobBinding(jobId), challenge = bound && ledger.retained(bound.nonce);
    const kept = await host.readKept(jobId);
    if (loaded.status !== 'ok' || !challenge?.accepted || !kept?.presentation || !kept.seller) throw new Error('checks missing');
    const buyerBundle = JSON.parse(challenge.accepted.buyerBundleText), sellerBundle = kept.presentation.bundle, context = kept.seller;
    const asked = context.vetRequirements.find(item => same(item.vetRecordRef, context.input.seller.vetRecordRef))?.requirement;
    if (buyerBundle.presentedBy !== loaded.record.binding.buyer || buyerBundle.sessionNonce !== bound.nonce || !same(asked, BASE_REQUIREMENT)
        || [buyerBundle, sellerBundle].some(({ claims }) => claims.some(claim => claim.expiresAt !== undefined))) throw new Error('checks differ');
    // Throws unless the live connection is on the chain this seller is bound to.
    const connection = wire.local();
    await assertTp1Authority(wire.binding, connection, [], null);
    await agent.assertListingNotRevoked(jobId);
    const { evaluations } = host.expectedEvaluations(purchaseOf(jobId, buyerBundle.presentedBy), requirements);
    let sides;
    // The pair holds local reader functions, so it stays inside the one bounded call.
    await readAdmissionCapability({ async read(_, limits) {
      const pair = await host.readVetPair({ jobId, evaluations, context, buyerBundle, sellerBundle,
        buyerChallenge: { nonce: bound.nonce, until: challenge.expiresAt } }, limits);
      const { presented, deps, sessionRecipeRegistrySnapshotHash } = pair;
      const question = direction => ({ evaluation: evaluations[direction], requirement: requirements[direction],
        presented: presented[direction], sessionRecipeRegistrySnapshotHash });
      const buyerAboutSeller = await host.otherSide(pair.vetRows, pair.arrived, question('buyerAboutSeller'), deps, pair.receiptOf);
      const sellerAboutBuyer = await host.ownSide(pair.row, question('sellerAboutBuyer'), deps);
      limits.signal.throwIfAborted();
      for (const side of [buyerAboutSeller, sellerAboutBuyer]) {
        if (side.copies?.length !== 1 || side.copies[0].receipt?.state !== 'finalized') throw new Error('check not final');
      }
      sides = { buyerAboutSeller, sellerAboutBuyer };
      return true;
    } }, 'read', null);
    const { verifiedListing, buyer, seller: self, selectedRail, payoutBindings } = context.input;
    readings.set(jobId, { at, sides, bound, challenge, connection, payment: await agent.readPayment(jobId),
      parties: { verifiedListing, buyer, seller: self, selectedRail, payoutBindings },
      buyerBundleHash: identityBundleHash(buyerBundle), sellerBundleHash: identityBundleHash(sellerBundle) });
  }

  function refresh(jobId) {
    if (!running.has(jobId)) {
      running.set(jobId, readBothChecks(jobId).then(() => true, () => { readings.delete(jobId); return false; })
        .finally(() => running.delete(jobId)));
    }
    return running.get(jobId);
  }
  // A step of the talk starts with a reading that has at least half of its time left.
  async function renew(jobId) {
    const age = wire.now() - readings.get(jobId)?.at;
    return (age >= 0 && age < READING_MAX_AGE_MS / 2) || refresh(jobId);
  }

  function current(jobId, { explainDenial = false } = {}) {
    const row = rows(jobId), reading = readings.get(jobId), now = wire.now();
    if (!row || !reading || now < reading.at || now - reading.at > READING_MAX_AGE_MS) {
      void refresh(jobId);
      return refuse('unknown');
    }
    const host = checks(), context = admissionRecord(jobId), { bound, challenge, sides, payment, buyerBundleHash, sellerBundleHash } = reading;
    const { buyer, session } = row.binding, { local } = host, { accepted } = challenge;
    // Throws once the buyer is no longer on the seller's list or its credentials have ended.
    try { host.beforeSigning(jobId, buyerBundleHash); }
    catch (error) {
      // Signing callers get the same plain denial. The worker also records why the talk ended.
      if (explainDenial && error?.code === 'PROFILE-JOB-MISSING') {
        return { ok: false, code: 'denied', reason: 'The buyer check ended or could not be verified.', checkEnded: true };
      }
      return refuse(['buyer_access_closed', 'PROFILE-JOB-MISSING'].includes(error?.code) ? 'denied' : 'unknown');
    }
    const saved = host.readSavedRequest(jobId), peer = capture(saved.saved.bytes, { expectedHash: saved.saved.hash }).value;
    const decision = host.decidePair({ session: purchaseOf(jobId, buyer), requirements, sides, time: { now, uncertainty: 0 }, deadline: session.expiresAt });
    // A closed talk is followed by its own commitment request, which is open while it asks here. It is no other execution.
    const ownRequest = target => {
      const view = records.inspectWireOperation(target);
      return target.path === DACS_SELLER_HTTP_PATHS.commitments && view?.state === 'pending' ? { ...view, state: 'none' } : view;
    };
    const work = sellerPaymentFacts({ jobId, seller, ...records, ...(row.closedAt !== undefined && { inspectWireOperation: ownRequest }) });
    const aboutSeller = decision.mutual?.buyerAboutSeller;
    const stopped = wire.stopped() !== false;
    // The talk record takes its parties from the saved context, and only while that names these two check records.
    const { parties } = reading, named = decision.mutual && same(parties.buyer.vetRecordRef, decision.mutual.sellerAboutBuyer.receipt)
      && same(parties.seller.vetRecordRef, aboutSeller.receipt);
    return ok({
      // The check records carry no end of their own and are judged at every question, so the session's end is their deadline.
      binding: { ...row.binding, item: listing.offering.title, chain: local.profile.chainIdentity, payee: addressForClaim(seller),
        policyDigest: local.policyDigest, requestHash: saved.saved.hash, sellerBundleHash, buyerBundleHash,
        listingBytes: canonicalize(listing), checkDeadline: session.expiresAt, payFeeCeilingOs: fees.payFeeCeilingOs,
        versions: structuredClone(local.profile), rail: { ...DEM_RAIL } },
      decision, facts: { ...saved, payment }, local, peer, sessionAdmission: accepted.admission,
      settled: context?.state === 'settled' && context.contextOutcome === 'success',
      authenticated: ledger.acceptedForEntry({ jobId, nonce: bound.nonce, buyer, presentationHash: context?.presentationHash,
        challengeScopeHash: challenge.challengeScopeHash }),
      bundlesVerified: bound.buyerBundleHash === buyerBundleHash && accepted.buyerBundleHash === buyerBundleHash,
      listingVerified: same(agent.listingPin, row.binding.listingPin), requestVerified: Boolean(peer), revoked: false,
      // The seller cannot read the buyer's list. The buyer's own signed pass about this seller stands for it.
      sellerListed: aboutSeller?.state === 'recorded' && aboutSeller.record?.overallDecision === 'pass',
      otherExecution: work.attempt !== 'none' || work.payment !== 'none', commitment: work.commitment !== 'none',
      liveChain: same(wire.local(), reading.connection) ? wire.binding.profile.chainIdentity : null, kill: stopped, shutdown: stopped, purchaseStop: stopped, stop: row.stopped,
      ...(named && { authority: parties }),
    });
  }

  // The ends that the Agreement must fit into, from the saved session and its one live command key. Null while either is missing.
  function readEnds(jobId) {
    const row = rows(jobId), key = readCommandKey?.(jobId);
    return row && key ? { session: row.binding.session.expiresAt, delegation: key.delegationExpiresAt, command: key.expiresAt } : null;
  }

  return Object.freeze({ refresh, renew, current, readEnds, ownList: { read: () => checks().ownList.read() },
    readPayment: agent.readPayment, readSavedRequest: jobId => checks().readSavedRequest(jobId), profileGate: agent.profileGate });
}
