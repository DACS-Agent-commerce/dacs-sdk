import { readEntry } from '@kynesyslabs/dacs/wire';
import { partiesOf, same } from '../dacs/negotiation-authority.mjs';
import { createNegotiationGate } from '../dacs/negotiation-gate.mjs';
import { reading, write } from '../dacs/negotiation-inbox.mjs';
import { withBuyerLock } from '../dacs/negotiation-store.mjs';
import { addressForClaim } from '../dacs/read-only-address.mjs';

const refuse = code => ({ ok: false, code });
export const accountOf = claim => addressForClaim(claim).slice(2);

// The parties, relay and times come from the saved talk, never from the seller's answer.
function expected({ jobId, binding, timeoutMs, end }) {
  const key = role => ({ algorithm: 'ed25519', publicKey: accountOf(binding[role]) });
  return { jobId, listingRef: binding.authority.verifiedListing.pin, parties: partiesOf(binding),
    keys: { buyer: key('buyer'), seller: key('seller') }, relay: binding.relay, timeoutSec: timeoutMs / 1000, lastTalkTime: end };
}

// Saved once, before any relay connection. The same entry is accepted again, another one never.
export function createEntryCheck(host) {
  const gate = createNegotiationGate(host);
  return async function verifyEntry(jobId, input) {
    try {
      if (!(await gate.talkAllowed(jobId)).ok) return refuse('denied');
      return await withBuyerLock(host, jobId, async facts => {
        const { talk, lifecycle } = facts;
        if (lifecycle || talk.channelId || talk.paused || talk.stop || talk.terminalCause || facts.stopped !== false ||
            facts.limitsUnchanged !== true || facts.bothChecksPassed !== true || facts.sellerOnOwnList !== true) return refuse('denied');
        const now = reading(host, talk);
        const entry = readEntry(expected(talk), input, talk.entryAt ?? now);
        if (!entry || now > Math.min(entry.expiresAt, talk.signBy) || (talk.entry && !same(talk.entry, entry)) ||
            host.otherKeys(jobId).has(entry.entryKey)) return refuse('entry');
        if (!talk.entry) await write(host, talk, { ...talk, entry, entryAt: now, lastClock: now });
        return { ok: true, value: entry };
      });
    } catch { return refuse('store'); }
  };
}
