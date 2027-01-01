// The wait for a two-sided order's payment record that was sent and is not read back yet. It only reads: the caller's readback decides, by
// its own unchanged rules, whether the record is there. Nothing is signed or sent, and the payment keeps its wire attempt meanwhile.
import { setTimeout as delay } from 'node:timers/promises';

// One look for each block at first, then slower. All looks together end before the payment's lease of 300 s does; after them the order
// waits for that lease, as it does without this wait.
const BLOCK_MS = 10_000, BLOCK_LOOKS = 6, SLOW_MS = 30_000, SLOW_LOOKS = 4;
/** The pause before each look, in milliseconds. */
export const RECORD_LOOKS = Object.freeze([...Array(BLOCK_LOOKS).fill(BLOCK_MS), ...Array(SLOW_LOOKS).fill(SLOW_MS)]);

// Resolves false when the host began to close during the pause.
async function pause(ms, signal) {
  try { await delay(ms, undefined, { signal }); return true; } catch (error) { if (signal?.aborted) return false; throw error; }
}

const unread = (read) => read.disposition === 'absent' || read.disposition === 'indeterminate';

/**
 * Looks for the record again until `readBack()` answers present or rejected, the looks are used up, the host begins to close (`signal`) or
 * `held()` no longer answers true: the job lock, the lease and the settlement claim of this payment. One look runs at a time. Resolves
 * with the last readback; a throw of `readBack` reaches the caller. `sleep(ms, signal)` answers whether the wait may go on.
 */
export async function watchPaymentRecord({ first, readBack, held, signal, sleep = pause }) {
  const mayLook = () => { try { return !signal?.aborted && held() === true; } catch { return false; } };
  let read = first;
  for (const ms of RECORD_LOOKS) {
    if (!unread(read) || !mayLook() || !await sleep(ms, signal) || !mayLook()) return read;
    read = await readBack();
  }
  return read;
}
