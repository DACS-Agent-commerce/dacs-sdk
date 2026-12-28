import { activeRig } from '../util/network-selection.mjs';

// The bounded read queue of the Node wallet session's authority capability.

// Runs at most `limit` reads at once. The rest wait in order, and a waiter leaves with the signal's reason when its signal aborts.
export function createReadQueue(limit) {
  let running = 0;
  const waiting = [];
  const release = () => { const next = waiting.shift(); if (next) next(); else running -= 1; };
  return async function runQueued(read, signal) {
    signal.throwIfAborted();
    if (running < limit) running += 1;
    else {
      await new Promise((resolve, reject) => {
        const turn = () => { signal.removeEventListener('abort', leave); resolve(); };
        const leave = () => { waiting.splice(waiting.indexOf(turn), 1); reject(signal.reason); };
        waiting.push(turn);
        signal.addEventListener('abort', leave, { once: true });
      });
    }
    try { return await read(); } finally { release(); }
  };
}

// Recovery uses the connection fence alone. A writable journal can take over the exact
// source-read lock abandoned on another boot. All wallet locks remain held.
export function withSourceReadLock(journal, bindingId, acquire, work) {
  if (activeRig()?.readOnly === true) return work();
  const key = 'devnet/source-read/' + bindingId;
  const left = journal.inspectLocks?.().find(lock => lock.key === key && lock.holder === 'other-boot');
  if (left) {
    try { journal.releaseAbandonedLock({ key, instance: left.instance, fence: left.fence }); }
    catch (error) { if (error?.code !== 'journal-lock-mismatch') throw error; }
  }
  return acquire(key, work);
}
