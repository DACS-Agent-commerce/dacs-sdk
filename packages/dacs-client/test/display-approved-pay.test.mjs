import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { payHost } from './helpers/display-pay.mjs';

for (const workers of ['connections', 'processes']) {
  test('one public Pay from the real display across two ' + workers + ', a wallet drop and restart', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'display-pay-')), file = join(dir, 'orders.sqlite');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = payHost(t, file), input = first.input();
    const id = input.operationId;
    assert.equal(first.show(id).review.hash, input.hash);
    let answers;
    if (workers === 'connections') {
      const other = payHost(t, file, id);
      answers = await Promise.all([first.send(input), other.send(input)]);
    } else {
      const children = [1, 2].map(() => fork(new URL('./helpers/display-pay.mjs', import.meta.url),
        [file, JSON.stringify(input)], { execArgv: [] }));
      let ready = 0;
      try {
        answers = await Promise.all(children.map(child => new Promise((resolve, reject) => {
          let answer;
          child.on('message', msg => {
            if (msg !== 'ready') answer = msg;
            else if (++ready === children.length) for (const worker of children) worker.send('go');
          });
          child.on('error', reject);
          child.on('exit', code => code === 0 && answer ? resolve(answer) : reject(new Error('worker exit ' + code)));
        })));
      } finally { for (const child of children) if (child.exitCode === null) child.kill(); }
    }
    const replay = { code: 'challenge_replayed', calls: [] };
    assert.deepEqual(answers.sort((a, b) => a.code.localeCompare(b.code)), [replay,
      { code: 'done', calls: [['sign', 'test approval'], ['permit', '3800000000', 'payment_handoff', 2],
        ['sendTransaction', true, true, true, 2]] }]);
    assert.equal(first.get(id).status, 'payment_uncertain');
    const again = payHost(t, file, id);
    assert.deepEqual(await again.send(input), replay);
    assert.equal(again.prompt(id), null);
    assert.equal(again.ops.history(id).filter(e => e.type === 'approval_step_claimed').length, 1);
    assert.equal(again.show(id).payment.state, 'possible');
    assert.equal(again.prompt(again.seed('next')).step, 'Start');
  });
}
