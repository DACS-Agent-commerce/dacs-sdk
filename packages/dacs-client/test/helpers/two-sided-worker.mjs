await import('../../../../test/wire/privateProfile.mjs');
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
const { world, interruptRead } = await import('./two-sided-service.mjs');

async function run({ path, id, action, cut, order, port, answer }) {
  const w = world(null, path, { reopen: true });
  w.request = w.requestFor(id);
  const exec = w.db.exec.bind(w.db);
  const marker = path + '.waiting';
  let locked = false, waiting = false;
  const isWrite = () => !new Error().stack.includes('withPaymentTime');
  function waitFor(file) {
    const until = Date.now() + 10000;
    const signal = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(file) && Date.now() < until) Atomics.wait(signal, 0, 0, 2);
    if (!existsSync(file)) throw new Error('writer absent');
  }
  w.db.exec = sql => {
    if (!cut && action === 'cancel' && !waiting && sql === 'BEGIN IMMEDIATE' && isWrite()) {
      waiting = true;
      process.send('ready');
      waitFor(path + '.cancel');
    }
    if (sql === 'BEGIN IMMEDIATE' && order === 'second' && isWrite()) writeFileSync(marker, '');
    const result = exec(sql);
    if (sql === 'BEGIN IMMEDIATE' && order === 'first' && isWrite() && !locked) {
      locked = true;
      process.send('locked');
      waitFor(marker);
    }
    if (sql === 'COMMIT' && cut === 'refusal' && w.ops.history(id).at(-1)?.type === 'handoff_refused') process.kill(process.pid, 'SIGKILL');
    if (sql === 'COMMIT' && cut && (cut === 'challenge' ? w.db.prepare('SELECT id FROM challenges').get() : w.get().status === cut)) process.kill(process.pid, 'SIGKILL');
    return result;
  };
  async function ready() {
    process.send('ready');
    await once(process, 'message');
  }
  try {
    if (action === 'refuse') {
      interruptRead(w, port, answer);
      const result = await w.handout();
      w.finish?.();
      return [result.refused, result.refusal, result.payload, result.operation.status];
    }
    if (action === 'read') {
      const status = w.status(), page = w.portal();
      return { status: status.operation.status, next: page.next, held: page.held, calls: w.calls.length };
    }
    if (action === 'expire') {
      w.time += 1800000;
      w.service.portalOperation(id, w.request.token);
    }
    if (action === 'challenge') return await w.issue();
    if (action === 'approve') return await w.service.approve({ ...w.request, challengeId: 'challenge-1', signature: 'test' });
    if (action === 'cancel') {
      w.cancelled = Boolean(cut);
      return { cancelled: (await w.cancel()).cancelled };
    }
    if (action === 'end') w.admission = 'ended';
    // A handout reads the Listing twice. It waits at the second read, the last one before its transaction.
    let listingReads = 0;
    if (!cut && action !== 'repeat') w.verify = () => ++listingReads === 2 ? ready() : undefined;
    const result = await w.handout();
    return { payload: Boolean(result.payload), refused: result.refused, calls: w.calls.length };
  } catch (error) {
    if (error.code === 'invalid_state') return { error: error.code };
    throw error;
  } finally { w.db.close(); }
}

while (process.connected) {
  const [input] = await once(process, 'message');
  process.send(await run(input));
}
