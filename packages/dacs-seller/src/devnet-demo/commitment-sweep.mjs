import { isDeepStrictEqual } from 'node:util';

// The journal orders keys by first insertion. Resume at the next position,
// even when the last proof used the whole turn. Only node work spends a read.
const TURN_MS = 30_000, ORDERS = 16;
const FIRST_RETRY_MS = 120_000, MAX_RETRY_MS = 900_000;

export function commitmentSweep(journal, visit, ended, retryNow = () => performance.now()) {
  const retries = new Map();
  // The row on which an order's end was last confirmed. The host reads `ended` during a pass too, so a decision
  // changes only when its own row did, when the wallet's records contradict it or can't be read (`contradicted`), or when a
  // full look no longer confirms it.
  const confirmed = new Map();
  let next = 0, reviewNext = 0, running;

  async function run(startup, stop) {
    const limit = performance.now() + TURN_MS;
    // At startup reviews have the whole turn. Later none starts after half of it, and open orders get the rest.
    const reviewLimit = startup ? limit : limit - TURN_MS / 2;
    const deadline = new AbortController();
    const signal = stop ? AbortSignal.any([stop, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), TURN_MS);
    const check = () => {
      const remaining = limit - performance.now();
      if (remaining <= 0) deadline.abort();
      signal.throwIfAborted();
      return remaining;
    };
    const withdraw = (key, jobId) => { confirmed.delete(key); ended?.delete(jobId); };
    const delayed = (key, retry, review = false) => {
      const delay = Math.min(MAX_RETRY_MS, retry ? 2 * retry.delay : FIRST_RETRY_MS);
      retries.set(key, { delay, after: retryNow() + delay, review });
    };
    // Visit one order. A look that finishes without confirming its end withdraws it, a failed one changes nothing.
    const look = async (key, row, turn) => {
      const { jobId, agreementHash } = row.input.artifact ?? {};
      let ends = false;
      await visit(key, row, { signal, turnDeadline: deadline.signal, check, ...turn, end(current, contradicted) {
        check();
        ends = true;
        confirmed.set(key, { row: structuredClone(current), contradicted });
        ended?.set(jobId, agreementHash);
      } });
      if (!ends) withdraw(key, jobId);
      return ends;
    };
    try {
      let rows;
      try { rows = await journal.entries(); }
      catch (error) {
        // Without the seller's own records the rows that these decisions stand on can't be compared either.
        for (const [key, { row, contradicted }] of confirmed) if (contradicted) withdraw(key, row.input.artifact.jobId);
        throw error;
      }
      // Reconcile the entire snapshot before any lock wait. An expired row is
      // its own proof, so replacing it also withdraws the restored decision.
      const pending = [], reviews = [], jobs = new Set(), keys = new Set();
      for (let position = 0; position < rows.length; position++) {
        if (position % 128 === 0) check();
        const [key, row] = rows[position];
        if (!key.startsWith('demo/artifact/') || row?.input?.artifactKind !== 'FinalityCommitmentRecord') continue;
        const { jobId, agreementHash } = row.input.artifact ?? {};
        jobs.add(jobId);
        keys.add(key);
        const resolved = row.stage !== 'verified' && row.commitmentClose?.resolved;
        if (row.stage === 'expired' || (resolved && (row.commitmentClose.observed || !row.commitmentClose.neverRuns))) {
          retries.delete(key);
          confirmed.delete(key);
          if (row.stage === 'expired' && row.commitmentClose?.proven && !row.commitmentClose.resolved) {
            if (jobId !== undefined) ended?.set(jobId, agreementHash);
          } else withdraw(key, jobId);
          continue;
        }
        // The delay of earlier node reads does not hold back the first review of a resolved row.
        if (resolved && retries.get(key)?.review === false) retries.delete(key);
        // A signed transaction has evidence in the transport journal too.
        // Keep its decision visible during review, including a busy lock.
        const kept = confirmed.get(key);
        if (row.stage === 'verified' || !kept || !isDeepStrictEqual(kept.row, row) || kept.contradicted?.()) withdraw(key, jobId);
        else if (!kept.contradicted) continue;
        // Review a pending number-use decision at startup so the first node read can save a fresh close.
        if (resolved || confirmed.has(key) || (row.stage !== 'verified' && row.commitmentClose?.numberUsedBy)) {
          reviews.push({ position, key, row });
        } else if (row.stage === 'verified' && row.unpaidClose?.digest) {
          // Revalidate the saved deadline block through the bounded reader, including on reopen.
          retries.delete(key);
          pending.push({ position, key, row });
        } else if (!startup) {
          // Interrupted retirement needs another node read in a timed pass.
          pending.push({ position, key, row });
        }
      }
      for (const jobId of ended?.keys() ?? []) if (!jobs.has(jobId)) ended.delete(jobId);
      for (const key of confirmed.keys()) if (!keys.has(key)) confirmed.delete(key);

      const first = Math.max(0, reviews.findIndex(item => item.position >= reviewNext));
      for (let i = 0; i < reviews.length && performance.now() < reviewLimit; i++) {
        check();
        const { position, key, row } = reviews[(first + i) % reviews.length];
        reviewNext = position + 1;
        const retry = retries.get(key);
        if (retry?.after > retryNow()) continue;
        let ends = false;
        try { ends = await look(key, row); }
        catch { /* A busy lock or an unreadable record is looked at again later. */ }
        if (ends) retries.delete(key);
        else if (row.stage !== 'verified' && row.commitmentClose?.resolved && !confirmed.has(key) && !signal.aborted) delayed(key, retry, true);
      }
      // Publish restored decisions in journal order, independent of the review cursor.
      for (const jobId of jobs) {
        if (!ended?.has(jobId)) continue;
        const hash = ended.get(jobId);
        ended.delete(jobId);
        ended.set(jobId, hash);
      }
      let orders = 0;
      // A returned order may still need local filing. Give open orders the first
      // use of the deadline and the entire read allowance.
      const filings = [];
      let filing = false;
      const start = Math.max(0, pending.findIndex(item => item.position >= next));
      for (let i = 0; i < pending.length && orders < ORDERS; i++) {
        check();
        const index = (start + i) % pending.length;
        const { position, key, row } = pending[index];
        next = position + 1;
        const retry = retries.get(key);
        const waiting = retry?.after > retryNow();
        if (waiting && (row.stage === 'verified' || !row.commitmentClose)) continue;

        let asked = false, progressed = false, failed = false;
        const charge = () => {
          check();
          asked = true;
          if (!filing) orders++;
        };
        const read = async (work, onTimeout) => {
          charge();
          // A reader may ignore cancellation. Late callbacks still have to
          // pass check() under their save lock before changing any state.
          let abort;
          const interrupted = new Promise((_, reject) => { abort = () => reject(signal.reason); });
          signal.addEventListener('abort', abort, { once: true });
          try { return await Promise.race([interrupted, work()]); }
          catch (error) {
            if (deadline.signal.aborted && signal.reason === deadline.signal.reason) await onTimeout?.();
            throw error;
          }
          finally { signal.removeEventListener('abort', abort); }
        };
        try {
          await look(key, row, { charge, read: waiting ? undefined : read, progress() { progressed = true; },
            // Give the first locked read its own turn without cancelling an existing retry delay.
            handoff() { if (!retry) asked = false; },
            afterOrders(work) { filings.push(work); } });
        } catch { failed = !signal.aborted; /* A busy lock or incomplete proof leaves this order held. */ }
        if (progressed) retries.delete(key);
        else if (!waiting && (asked || failed)) delayed(key, retry);
      }
      filing = true;
      for (const file of filings) {
        check();
        try { await file(); } catch { /* Leave the full history in place. */ }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally { clearTimeout(timer); }
  }

  return (startup, stop) => running ??= run(startup, stop).finally(() => { running = undefined; });
}
