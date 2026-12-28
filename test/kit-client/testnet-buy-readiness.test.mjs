import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { startSellerProcess } from '../../scripts/testnet-buy/seller-process.mjs';

for (const [status, at] of [[200, 59_999], [200, 60_000], [200, 60_001], [503, 60_001], [null, 60_001]]) {
  const ready = at === 59_999;
  test(`/ready ${status ?? 'rejection'} at ${at} ms ${ready ? 'succeeds' : 'times out without a retry wait'}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'seller-deadline-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'seller.json'), JSON.stringify({ listener: { mode: 'proxy', host: '127.0.0.1' } }));
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = (signal) => child.emit('exit', null, signal);

    let now = 0;
    const delays = [];
    const clock = {
      now: () => now,
      setTimer(fire, ms) { delays.push(ms); return setTimeout(fire, ms); },
      clearTimer: clearTimeout,
    };
    const fetchImpl = async () => {
      // The fetch settles before the abort callback gets a turn, even when late.
      now = at;
      if (status === null) throw new Error('read failed');
      return { status };
    };
    const started = startSellerProcess({ sellerDataDir: dir, stateDir: dir, spawnImpl: () => child, clock, fetchImpl });
    now = 59_000;
    child.stdout.end('listening: http://127.0.0.1:41234\npublic origin: https://seller.example.invalid\n');

    if (ready) {
      const seller = await started;
      await seller.stop();
    } else {
      await assert.rejects(started, { code: 'seller_not_ready', signal: 'SIGTERM' });
    }
    assert.deepEqual(delays, [60_000, 1_000], 'only startup and the final attempt need timers');
  });
}
