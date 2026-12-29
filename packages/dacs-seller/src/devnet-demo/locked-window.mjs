import { randomUUID } from 'node:crypto';

// Take one timeout under the publication lock before the first chain read.
// A crash or any non-timeout failure then costs a full fresh scan. This row
// contains no top-level transaction hash, approval, disposition or send right.
export async function takeWindow(journal, role, hash, close, reference, deadline, turnDeadline, onAdvance) {
  if (!journal?.put || !journal.get) return;
  const keyFor = name => 'dacs/locked-window/v1/' + name + '/' + hash;
  const key = keyFor(role);
  const row = await journal.get(key);
  const other = await journal.get(keyFor(role === 'approval' ? 'commitment' : 'approval'));
  const previous = row?.consumed === true ? undefined : row;
  // The roles have different windows, but neither can forget that this hash
  // was listed. Only a veto crosses that boundary, never a resumable height.
  const recorded = entry => entry?.witness ?? (entry?.prefix?.listed ? entry : undefined);
  let witness = recorded(row) ?? recorded(other);
  const token = randomUUID();
  let current = row, finished;
  async function replace(value) {
    const next = { ...value, token, ...(witness && { witness }) };
    // Compare the entire claim (including the random token) in the write transaction.
    await journal.compareAndPut(key, current, next);
    current = next;
  }
  await replace({ consumed: true });
  const agrees = point => point?.number === witness?.prefix?.listed?.number && point?.hash === witness?.prefix?.listed?.hash;
  if (recorded(other) && !agrees(recorded(other).prefix?.listed)) throw new Error('conflicting saved listings');
  return {
    previous, close, context: JSON.stringify([role, reference, close?.build, close?.version]),
    witness,
    async remember(listed) {
      if (witness && !agrees(listed)) throw new Error('the listing changed');
      if (witness) return;
      witness = { prefix: { listed } };
      await replace({ consumed: true });
    },
    isTimeout(error) {
      // A refusal or caller cancellation racing the deadline is not a timeout.
      const cause = error?.kind === 'unavailable' && (error.status === undefined || error.status === 200) ? error.cause : error;
      return (deadline.aborted && cause === deadline.reason) ||
        (turnDeadline?.aborted && cause === turnDeadline.reason);
    },
    async save(value) {
      await replace(value);
      if (onAdvance && value.prefix.last.number > (this.previous?.prefix?.last?.number ?? reference)) onAdvance();
    },
    // A finished scan keeps its own rules for saving: only a deadline does, and never beside another failure.
    completed(scan) { finished = scan; },
    async interrupted(errors) { await finished?.interrupted(errors); },
  };
}
