import { mock } from 'node:test';
import { once } from 'node:events';
import { sent, world } from './rfq-payment-world.mjs';
import { lane, PAGE } from './rfq-page-wallet.mjs';

const [file, path, jobId, cut] = process.argv.slice(2);
const cleanup = [];
const f = await world({ mock, after: run => cleanup.push(run) }, { file, path, jobId });
const w = await f.open(PAGE);
const approve = once(process, 'message');
process.send('open');
await approve;
const proof = await w.approved();
const { quote, holdOs } = w.saved();
const go = once(process, 'message');
process.send({ id: f.operationId, challenge: proof.challengeId, approval: proof.approvalHash, target: quote, holdOs });
await go;
const result = await w.step('pay', proof);
if (result.value?.stage === 'handed') {
  if (cut === 'kill') {
    // At the next purchase transaction after the wallet committed, stop before the guard can answer.
    const exec = w.db.exec.bind(w.db);
    w.db.exec = sql => {
      if (sql === 'BEGIN IMMEDIATE' && w.composed.journal.entriesSync().some(([key, row]) =>
        key.startsWith('devnet/payment-key/') && row.operationId === f.operationId)) process.kill(process.pid, 'SIGKILL');
      return exec(sql);
    };
  }
  await lane(f, w);
  process.send({ winner: true, sent: sent(f) });
} else {
  process.send({ refused: result, status: w.read().status, coords: w.coords(), holdOs: w.saved().holdOs,
    asked: f.s.asked.length, sent: sent(f) });
}
for (const run of cleanup.reverse()) await run();
process.disconnect();
