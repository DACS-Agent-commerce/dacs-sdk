import { createDurableRfqLifecycleClient } from '@kynesyslabs/dacs/negotiate';
import { canonicalDemosAgentPublicKey } from '@kynesyslabs/dacs/identity';
import { same } from '../dacs/negotiation-authority.mjs';
import { buyerDirectAgreement } from './buyer-talk-agreement.mjs';
import { createEntryCheck } from './buyer-talk-entry.mjs';
import { createOfferSigner, verifyPrimary } from './buyer-talk-signer.mjs';
import { openRelay } from './buyer-talk-wire.mjs';

// JSON POST to the buyer's own node only. The relay check reads the network state through it.
const nodeReader = rpcUrl => async (body, signal) => {
  const answer = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal,
    redirect: 'error', credentials: 'omit', cache: 'no-store' });
  return { status: answer.status, contentLength: answer.headers.get('content-length'), body: answer.body };
};

// Adds the connection, the entry check and the signer to the buyer's saved talk. Without a
// node address or a key nothing connects and nothing is signed.
export function connectBuyerTalk(base, { db, accountId, buyer, stopped, rpcUrl, chainIdentity, sign, read = nodeReader(rpcUrl) }) {
  let others;
  // Facts for one lock. A result that the admission reader does not report counts as not passed.
  const withJobLock = (jobId, run) => base.withJobLock(jobId, async facts => {
    const { talk } = facts;
    if (!talk) return run(facts);
    const live = await base.readAdmission(jobId), value = live?.ok === true ? live.value : {};
    return run({ ...facts, now: base.clock.read(talk.lastClock), end: talk.end,
      peer: { algorithm: 'ed25519', publicKey: [...canonicalDemosAgentPublicKey(talk.binding.seller)] },
      limitsUnchanged: live?.ok === true && same(value.limits, talk.limits) && same(value.consent, talk.consent),
      bothChecksPassed: value.local === 'pass' && value.reverse === 'pass' && value.localSigned === true && value.reverseSigned === true,
      sellerOnOwnList: value.sellerListed === true });
  });
  // No talk key may serve two jobs.
  function otherKeys(jobId) {
    others ??= db.prepare('SELECT talk FROM buyer_talks WHERE job_id <> ?');
    return new Set(others.all(jobId).flatMap(row => {
      const { entry, opening, peerLockKey } = JSON.parse(row.talk);
      return [entry?.entryKey, opening?.lockKey, peerLockKey].filter(Boolean);
    }));
  }
  const host = { ...base, accountId, buyer, stopped, withJobLock, otherKeys, openRelay, verifyPrimary,
    relaySource: { rpcUrl, chainIdentity, read, accounts: new Map() }, createDurableRfqLifecycleClient,
    directAgreement: buyerDirectAgreement };
  host.mayBuyerSign = createOfferSigner({ store: base.store, buyer, sign, stopped });
  host.verifyEntry = createEntryCheck(host);
  return host;
}
