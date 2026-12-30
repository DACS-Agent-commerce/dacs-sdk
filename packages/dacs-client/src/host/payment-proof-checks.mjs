import { ONE_NODE, validStart } from '../dacs/payment-inclusion.mjs';

const unknown = () => ({ state: 'not-checked', verdict: 'unknown', reason: 'evidence-unavailable' });

// The hourly reader and payment reader share this limit, including the repeated checkpoint.
export async function readBlockSegment(nodeSource, from, count, signal) {
  while (count >= 2) {
    signal?.throwIfAborted();
    const reply = await nodeSource.fetch({ ask: 'blocks', from, count }, { signal });
    if (reply.complete === true) return reply;
    if (reply.decision?.reason !== 'input-too-large' || reply.decision.verdict !== 'unknown' || count === 2) break;
    count = Math.max(2, Math.floor(count / 2));
  }
  throw new Error('evidence-unavailable');
}

export function paymentProofChecks({ chain, signing, nodeSource, readCheckedBlock, readWalk }, { startFor, trustFrom, provePayment }) {
  return {
    proofStart() {
      try {
        const row = readCheckedBlock();
        const saved = validStart(row, chain) ? row : null;
        const { checkpoint } = startFor(chain, signing, saved);
        if (saved && checkpoint?.height === saved.height && checkpoint.hash === saved.hash) return saved;
        return validStart(checkpoint, chain) ? checkpoint : null;
      } catch { return null; }
    },
    async provePayment({ txHash, blockNumber, proofStart, reached, onReached, signal }) {
      try {
        const progress = validStart(reached, chain) && reached.height < blockNumber ? reached : null;
        let start;
        if (proofStart === ONE_NODE) {
          // A legacy handoff has no saved checkpoint. Only a pinned release can start its result walk.
          start = startFor(chain, signing, null);
          if (start.checkpoint && progress && progress.height > start.checkpoint.height) {
            start = trustFrom(chain, signing, progress, null, blockNumber);
          }
        } else {
          if (!validStart(proofStart, chain)) return { ...unknown(), reason: 'proof-unverified' };
          start = trustFrom(chain, signing, proofStart, progress, blockNumber);
        }
        if (!start.checkpoint) return { ...unknown(), reason: 'proof-unverified' };
        const read = (from, count) => readWalk(nodeSource, from, count, signal);
        return await provePayment({ txHash, blockNumber, start, read, onReached, signal });
      } catch {
        signal?.throwIfAborted();
        return unknown();
      }
    },
  };
}
