import { contentHash, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { baseUnits, canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { expectParticipant, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { signedCreateBytes } from '../dacs/buyer-chain-readback.mjs';
import { createTalkClock } from '../dacs/negotiation-clock.mjs';
import { createBuyerJournal, createTalkStore, withBuyerLock } from '../dacs/negotiation-store.mjs';
import { startLimits } from '../dacs/negotiation-buyer-rules.mjs';
import { os } from '../dacs/rfq-funds.mjs';
import { consentTimes, rangeSelection, talkTimes } from '../dacs/rfq-window.mjs';
import { addressForClaim } from '../dacs/read-only-address.mjs';
import { buyerPolicyDigest } from '../dacs/two-sided-vet.mjs';
import { claimForAddress } from '../signatures.mjs';
import { signedContentOf } from '../wallet/used-number-proof.mjs';
import { createOwnListStore } from './own-list-store.mjs';
import { approvedTermsHash, beforeChecks, checksSaved, readChecks, withChecks } from './buyer-talk-checks.mjs';
import { connectBuyerTalk } from './buyer-talk-connection.mjs';
import { connectTalkPurchase } from './buyer-talk-purchase.mjs';
import { openBuyerTalkStore } from './buyer-talk-store.mjs';

const same = (a, b) => canonicalize(a) === canonicalize(b);
const denied = { ok: false, code: 'denied' };
const HASH = /^[0-9a-f]{64}$/;

// Called only by the enabled purchase service. Consent is a local portal
// decision. It does not establish a session or either party's check results.
export function openBuyerTalk(options) {
  const { db, ops, chain, accountId, buyer, profile, stopped, checks, buyerMandateCapOs: capOs,
    receiptFeeCeilings: { payFeeCeilingOs, anchorFeeCeilingOs } } = options;
  const { base, revision, modules } = profile;
  const own = createOwnListStore({ db, accountId });
  const wallet = addressForClaim(buyer);
  const time = { wallMs: Date.now, monotonicMs: () => Math.floor(performance.now()) };
  const clock = createTalkClock(time);
  const find = db.prepare(`SELECT id FROM operations WHERE account_id = ? AND job_id = ?
    AND kind = 'purchase' AND status = 'agreement_pending' AND withdrawn_at IS NULL`);

  // `starting` keeps the last start time. A saved talk goes on until its end, and the row named by its purchase pointer until
  // the end of the session. That row has its price by then, so it is compared with the terms that were approved.
  function local(jobId, { operationId, consent, limits, purchase }, floor, starting = false) {
    const id = find.get(accountId, jobId)?.id;
    if (!id || id !== operationId || stopped() !== false) return null;
    const row = ops.get(accountId, id), { terms: t, state: { protocol: p } } = row;
    const seller = t.seller.claim, { listingId, version, contentHash: digest } = t.listing;
    const pin = { listingId, version, contentHash: digest }, listing = p.listing;
    if (row.id !== id || row.accountId !== accountId || t.buyer.wallet !== wallet || buyer === seller ||
        t.protocol.jobId !== jobId || t.protocol.partyCheck !== 'two-sided' ||
        t.protocol.substrate !== 'source-pinned-native-rfq' || !t.protocol.policyDigest ||
        buyerPolicyDigest(profile) !== t.protocol.policyDigest || contentHash(listing) !== digest ||
        listing.seller.identity.presentedBy !== seller || listing.offering.title !== limits.item) return null;
    const choice = rangeSelection(listing, pin), now = clock.read(floor), termsHash = approvedTermsHash(row, purchase);
    if (!termsHash || choice.initiator !== 'buyer' || consent?.initiator !== choice.initiator || consent.oneAgreement !== true ||
        !startLimits(limits, choice.range, { now: purchase ? Date.parse(t.preparedAt) : now, seller, jobId, listing: pin })) return null;
    const saved = p.versionAdmission, list = own.read(accountId), versions = { base, revision, modules };
    const ask = { jobId, role: 'seller', party: seller };
    const checked = Object.hasOwn(saved, 'admittedAt') ? stillAdmitted(saved, list, versions, ask)
      : expectParticipant(list, versions, ask);
    if (!checked.ok || !same(checked.value, saved)) return null;
    const { talkEnd, expiresAt: sessionEnd } = (starting ? consentTimes : talkTimes)(row, limits.until, now);
    if (!purchase && now > talkEnd) return null;
    const binding = { accountId, operationId, jobId, buyer, seller, role: 'buyer', item: limits.item,
      authority: { verifiedListing: { disposition: 'verified', listing, pin } },
      requestHash: row.requestHash, termsHash, policyDigest: t.protocol.policyDigest,
      sessionEnd, capOs, payFeeCeilingOs, anchorFeeCeilingOs };
    return { consent, limits, binding };
  }

  function checkStart(talk) {
    const actual = !talk.purchase && local(talk.jobId, talk, talk.lastClock, true);
    return actual && same(actual.binding, talk.binding) &&
      BigInt(baseUnits(talk.limits.topPrice, 9)) + os(payFeeCeilingOs) <= os(capOs);
  }

  const account = { ...time, accountId, ...openBuyerTalkStore({ ...options, checkStart }) };
  const store = createTalkStore(account);
  // Talks with a refused step because a check could not be proven anew from the network. The talk service reads it once.
  const unproven = new Map();
  function refused(jobId, error) {
    if (['recheck', 'withdrawn'].includes(error?.code)) unproven.set(jobId, error.code);
    return denied;
  }
  // The purchase's own check step proves both records again. `use` runs inside its transaction.
  async function withBothChecks(jobId, use) {
    const row = ops.get(accountId, find.get(accountId, jobId)?.id);
    await checks.session(row);
    return checks.step(row, mutual => use(readChecks({ db, row, mutual, profile, buyer })));
  }
  async function readAdmission(jobId, start) {
    try {
      const prior = store.talk.load('buyer', jobId).record;
      const request = start ? structuredClone(start) : prior;
      if (!request || (prior && (!same(prior.limits, request.limits) || !same(prior.consent, request.consent)))) return denied;
      const floor = prior?.lastClock ?? 0;
      // Only the saved talk can hold the purchase pointer. A start never brings one.
      if (start && Object.hasOwn(request, 'purchase')) return denied;
      const read = () => local(jobId, request, floor, Boolean(start)), before = read();
      if (!before || (prior && !same(beforeChecks(prior.binding), before.binding))) return denied;
      const checked = prior && checksSaved(prior.binding) ? await withBothChecks(jobId, found => found) : undefined;
      const binding = checked ? withChecks(before.binding, checked.facts) : before.binding;
      if (checked === null || (request.purchase && !checked) || (prior && !same(prior.binding, binding))) return denied;
      const balance = await chain.getAddressBalance(wallet);
      if (typeof balance !== 'bigint' || balance < 0n || !same(before, read())) return denied;
      return { ok: true, value: { ...before, binding, availableOs: String(balance),
        ...checked && { ...checked.verdicts, consented: request.consent.oneAgreement === true && same(request.consent, before.consent) } } };
    } catch (error) { return refused(jobId, error); }
  }
  // Called once both checks passed. A repeat, also after a restart, proves both again and accepts only the saved facts.
  async function saveChecks(jobId) {
    try {
      return await withBuyerLock({ accountId, store, withJobLock: account.withJobLock }, jobId, async ({ talk, stopped: ended }) => {
        const before = talk && ended === false && local(jobId, talk, talk.lastClock);
        if (!before || !same(beforeChecks(talk.binding), before.binding)) return denied;
        const saved = await withBothChecks(jobId, found => found && account.saveChecks(jobId, found.facts));
        return ['written', 'existing'].includes(saved?.status) ? { ok: true, value: saved.record } : { ok: false, code: 'changed' };
      });
    } catch (error) { return refused(jobId, error); }
  }
  // The node returns a transaction in another form than the seller signed it. The signed content is rebuilt here, and only
  // the content that has the transaction's own hash is passed on.
  async function readCommitmentCreate(jobId, { logicalAddress, transactionHash } = {}) {
    const pins = options.commands?.sourceCapability?.pins;
    if (!pins) return null;
    if (typeof transactionHash !== 'string' || !HASH.test(transactionHash) || typeof chain?.getTransaction !== 'function') return null;
    if (logicalAddress !== finalityCommitmentAddress(jobId)) return null;
    try {
      const tx = await chain.getTransaction(transactionHash);
      if (tx?.hash !== transactionHash) return null;
      const content = sha256Hex(JSON.stringify(tx.content)) === transactionHash ? tx.content : signedContentOf(transactionHash, tx, pins);
      return content ? signedCreateBytes({ ...tx, content }) ?? null : null;
    } catch { return null; }
  }
  const { rpcUrl, sign, read } = options;
  const host = connectBuyerTalk({ store, clock, readAdmission, saveChecks, journal: createBuyerJournal(account),
    withJobLock: account.withJobLock, withCapacityLock: account.withCapacityLock },
  { db, accountId, buyer, stopped, rpcUrl, sign, read, chainIdentity: profile.chainIdentity });
  host.readCommitmentCreate = readCommitmentCreate;
  host.pendingTalks = () => account.pendingTalks().map(item => ops.get(accountId, item.operation_id));
  host.withSavedJob = account.withJobLock;
  host.savedJob = account.savedJob;
  host.takeRecheck = jobId => { const code = unproven.get(jobId); unproven.delete(jobId); return code; };
  host.purchase = connectTalkPurchase(host, options.commands);
  // Without the wallet and the owner's remaining limits there is no payment part, and the payment steps refuse.
  if (options.payment && host.purchase) host.payment = { ...options.payment, ...host.purchase.payment };
  return host;
}

// The price talk of one buyer host, from its local `priceTalk` settings. Nothing opens here. The purchase service
// calls openStore, and only while its own switch for price talks is on. Without `sign` the talk signs nothing.
// `wallet` is the Node wallet's own parts, or { kind: 'page' } when the wallet of the web page pays.
export function composeBuyerTalk({ priceTalk, db, ops, store, accountId, chain, paymentChain = chain, currentProfile: profile }) {
  const { rfqPaymentScreen, host, sign, read, stopped, buyerAddress, rpcUrl, receiptFeeCeilings, buyerMandateCapOs, wallet, spend } = priceTalk;
  const payment = wallet && typeof spend === 'function' ? { wallet, spend } : undefined;
  if (typeof stopped !== 'function' || typeof rpcUrl !== 'string') throw new TypeError('Incomplete price talk settings');
  const buyer = claimForAddress(buyerAddress);
  return { rfqPaymentScreen, buyerTalk: { ...host, accountId, buyer,
    openStore: ({ checks, commands }) => openBuyerTalk({ checks, commands, db, ops, store, chain: paymentChain, stopped, accountId, buyer, profile,
      receiptFeeCeilings, buyerMandateCapOs, rpcUrl, sign, read, payment }) } };
}
