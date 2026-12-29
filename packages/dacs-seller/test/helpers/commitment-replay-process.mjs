import assert from 'node:assert/strict';
import { commitmentStore } from './commitment-command-store.mjs';

const host = commitmentStore(process.argv[2]);
try {
  if (process.argv[3] === 'replay') await host.askReplay();
  host.controls.dispatch = host.finish;
  const answer = await host.ask('next');
  assert.equal(answer.status, 200);
  assert.deepEqual(host.calls, process.argv[3] === 'replay' ? ['first', 'next'] : ['next']);
  assert.equal(host.envelopes.length, 1);
} finally {
  host.db.close();
}
