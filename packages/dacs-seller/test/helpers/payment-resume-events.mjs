import { mock } from 'node:test';
import DatabaseSync from 'better-sqlite3';

// The journal checks elapsed time as well as a timer. Let the wallet promise settle on its own events.
export async function withWalletClockPaused(work) {
  const start = performance.now(), clock = mock.method(performance, 'now', () => start);
  try {
    mock.timers.enable({ apis: ['setTimeout'] });
    return await work();
  } finally {
    mock.timers.reset();
    clock.mock.restore();
  }
}

// Stop when the journal actually encounters the writer held by this approval.
export function stopOnWriterWait(writer, stop) {
  writer.exec('BEGIN IMMEDIATE');
  const exec = DatabaseSync.prototype.exec;
  const wait = mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    try { return exec.call(this, sql); }
    catch (error) {
      if (sql === 'BEGIN IMMEDIATE' && error.code === 'SQLITE_BUSY') stop.abort();
      throw error;
    }
  });
  return { approval: { release: async () => { wait.mock.restore(); writer.exec('ROLLBACK'); } } };
}
