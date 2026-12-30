import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { world } from './restart-world.mjs';

const check = "We couldn't confirm the earlier program stopped. Check this purchase before starting another.";
const stopped = 'Stopped after restart. Nothing was paid. A new start may cost the small storage fee again.';
const program = fileURLToPath(new URL('./restart-program.mjs', import.meta.url));
function store(t) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'state.sqlite');
}
function open(t, path, options) {
  const current = world(path, options);
  t.after(current.close);
  return current;
}
function start(t, path, step, format = 'separate-start/v1') {
  const child = fork(program, [path, step, format ?? ''], { execArgv: [] });
  const done = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await done; });
  const next = async () => {
    const [message] = await Promise.race([once(child, 'message'), done.then(([code]) => { throw new Error('program exited ' + code); })]);
    return message;
  };
  return { next, async ask(action) { const result = next(); child.send(action); return result; },
    async kill(request) { child.send(request); assert.deepEqual(await done, [null, 'SIGKILL']); }, done };
}
function view(current, request, action, text) {
  for (const result of [current.status(request), current.service.portalEvidence(request.operationId, request.token)]) {
    assert.equal(result.stoppedAfterRestart, action);
    assert.equal(result.next, text);
    if (result.protocol) assert.equal(result.protocol.next, text);
    assert.ok(!result.approvalUrl && !result.actionable);
  }
}
function seeded(t, step, options = {}, format) {
  const path = store(t), first = world(path, { instance: 'first' });
  const request = first.seed(step, format);
  first.close();
  return { path, request, second: open(t, path, options) };
}

export { check, stopped, store, open, start, view, seeded };
