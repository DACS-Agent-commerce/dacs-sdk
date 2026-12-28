import test from 'node:test';
import assert from 'node:assert/strict';
import { startLineChild, waitForChildProgress } from './disposition-world.mjs';

for (const [command, checkpoint] of [['complete', 'prepared'], ['complete', 'payment'], ['drive', 'identifiers']]) {
  test(`a terminal ${command} reply ends the wait for ${checkpoint}`, { timeout: 1000 }, async (t) => {
    const child = startLineChild(`console.log(JSON.stringify({ type: '${command}', outcome: { message: 'purchase stopped' } })); setInterval(() => {}, 1000);`, process.env);
    t.after(() => child.kill());
    const progress = checkpoint === 'payment' ? new Promise(() => {}) : child.waitFor(checkpoint);
    await assert.rejects(waitForChildProgress(child, command, 0, progress), /purchase stopped/);
  });
}

for (const checkpoint of ['prepared', 'payment']) {
  for (const [ending, entry] of [['failure', "console.log(JSON.stringify({ type: 'failed', error: { message: 'purchase failed' } }));"], ['exit', '']]) {
    test(`a child ${ending} ends the pending ${checkpoint} checkpoint`, { timeout: 1000 }, async (t) => {
      const child = startLineChild(entry, process.env);
      t.after(() => child.kill());
      const progress = checkpoint === 'payment' ? new Promise(() => {}) : child.waitFor(checkpoint);
      await assert.rejects(waitForChildProgress(child, 'complete', 0, progress), /TEST-child:complete:/);
    });
  }
}

test('a successful terminal reply also ends a pending payment checkpoint', { timeout: 1000 }, async (t) => {
  const child = startLineChild("console.log(JSON.stringify({ type: 'complete', outcome: { checkpoint: 'delivery-ready' } }));", process.env);
  t.after(() => child.kill());
  await assert.rejects(waitForChildProgress(child, 'complete', 0, new Promise(() => {})), /delivery-ready/);
});

test('a rejected command is observed while waiting for identifiers', async () => {
  const failure = new Error('purchase failed');
  await assert.rejects(waitForChildProgress(null, 'drive', 0, new Promise(() => {}), Promise.reject(failure)), (error) => error === failure);
});

test('a reached checkpoint is returned while the child command remains running', { timeout: 1000 }, async (t) => {
  const child = startLineChild("console.log(JSON.stringify({ type: 'prepared', operationId: 'TEST-operation' })); setInterval(() => {}, 1000);", process.env);
  t.after(() => child.kill());
  assert.deepEqual(await waitForChildProgress(child, 'complete', 0, child.waitFor('prepared')), { type: 'prepared', operationId: 'TEST-operation' });
});
