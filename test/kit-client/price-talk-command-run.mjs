// Runs one walk of the price-talk command in its own process. Each long walk has its own test file: together they take many minutes.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';

export async function walk(t, variant) {
  const child = fork(new URL('./price-talk-whole-purchase.mjs', import.meta.url), ['installed', variant], {
    execArgv: [...process.execArgv, '--experimental-transform-types'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let refusal;
  child.on('message', ({ passed, failed, screen, detail }) => {
    if (failed) refusal = failed;
    // Measurement only: what the step said when it stopped.
    else if (detail && variant === 'command-plain') t.diagnostic(detail);
    // Each text the person saw, in order.
    else if (passed ?? screen) t.diagnostic(screen ?? `passed ${passed}`);
  });
  const [exit] = await once(child, 'close');
  if (refusal) assert.fail(refusal);
  assert.equal(exit, 0);
}
