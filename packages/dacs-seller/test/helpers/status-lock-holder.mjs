// Unshipped test helper: a live process that holds the seller state lock of a data directory, as a running start does.
import { fork } from 'node:child_process';
import { once } from 'node:events';

const CHILD = new URL('./status-lock-holder-child.mjs', import.meta.url);

/**
 * Forks a child that takes the seller state lock on `dataDirectory`. Resolves, once the lock file is published, a frozen
 * `{ pid, leaseId, stop(), kill() }`: `stop()` asks the child to release the lock and resolves its `{ code, signal }` after it
 * exits (the lock file is then gone); `kill()` sends SIGKILL and resolves after the exit (the lock file stays, its lease freed).
 * Rejects with the child's outcome when it did not take the lock, or when it exits first. A child still running after `t` is killed.
 */
export async function holdSellerStateLock(t, dataDirectory) {
  const child = fork(CHILD, [dataDirectory], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const exited = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const report = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(() => ({ outcome: 'exited' }))]);
  if (report.outcome !== 'taken') throw new Error(`the lock holder did not take the lock: ${report.outcome}`);
  return Object.freeze({ pid: report.pid, leaseId: report.leaseId,
    stop: () => { child.send('release'); return exited; },
    kill: () => { child.kill('SIGKILL'); return exited; } });
}
