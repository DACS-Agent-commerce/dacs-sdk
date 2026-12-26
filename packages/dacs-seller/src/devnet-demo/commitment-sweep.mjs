// The journal orders keys by first insertion. Resume at the next position,
// even when the last proof used the whole turn. Only node work spends a read.
const TURN_MS = 30_000, ORDERS = 16;
const FIRST_RETRY_MS = 120_000, MAX_RETRY_MS = 900_000;

export function commitmentSweep(journal, visit, ended, retryNow = () => performance.now()) {
  const retries = new Map();
  let next = 0, running;

  async function run(startup, stop) {
    const limit = performance.now() + TURN_MS;
    const deadline = new AbortController();
    const signal = stop ? AbortSignal.any([stop, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), TURN_MS);
    const check = () => {
      const remaining = limit - performance.now();
      if (remaining <= 0) deadline.abort();
      signal.throwIfAborted();
      return remaining;
    };
    try {
      ended?.clear();
      const rows = await journal.entries();
      // Restore local decisions before the first potentially slow read.
      const pending = [];
      for (let position = 0; position < rows.length; position++) {
        if (position % 128 === 0) check();
        const [key, row] = rows[position];
        if (!key.startsWith('demo/artifact/') || row?.input?.artifactKind !== 'FinalityCommitmentRecord') continue;
        const resolved = row.stage !== 'verified' && row.commitmentClose?.resolved;
        if (row.stage === 'expired' || (resolved && (row.commitmentClose.observed || !(row.commitmentClose.neverRuns || row.commitmentClose.numberUsedBy)))) {
          retries.delete(key);
          if (row.stage === 'expired' && row.commitmentClose?.proven && !row.commitmentClose.resolved) {
            const artifact = row.input.artifact;
            if (artifact) ended.set(artifact.jobId, artifact.agreementHash);
          }
          continue;
        }
        if (row.stage === 'verified' ? row.unpaidClose?.digest : row.commitmentClose?.proven || resolved) {
          retries.delete(key);
          if (!startup || row.stage === 'verified' || resolved) {
            check();
            try { await visit(key, row, { signal, check }); }
            catch { /* Restore only complete, authenticated decisions. */ }
          }
        } else if (!startup) pending.push({ position, key, row });
      }
      let orders = 0;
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
        const read = async (work, onTimeout) => {
          check();
          asked = true;
          orders++;
          // A reader may ignore cancellation. Late callbacks still have to
          // pass check() under their save lock before changing any state.
          let abort;
          const interrupted = new Promise((_, reject) => { abort = () => reject(signal.reason); });
          signal.addEventListener('abort', abort, { once: true });
          try { return await Promise.race([interrupted, work()]); }
          catch (error) {
            if (deadline.signal.aborted) onTimeout?.();
            throw error;
          }
          finally { signal.removeEventListener('abort', abort); }
        };
        try {
          await visit(key, row, { signal, check, read: waiting ? undefined : read, progress() { progressed = true; } });
        } catch { failed = !signal.aborted; /* A busy lock or incomplete proof leaves this order held. */ }
        if (progressed) retries.delete(key);
        else if (!waiting && (asked || failed)) {
          const delay = Math.min(MAX_RETRY_MS, retry ? 2 * retry.delay : FIRST_RETRY_MS);
          retries.set(key, { delay, after: retryNow() + delay });
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally { clearTimeout(timer); }
  }

  return (startup, stop) => running ??= run(startup, stop).finally(() => { running = undefined; });
}
