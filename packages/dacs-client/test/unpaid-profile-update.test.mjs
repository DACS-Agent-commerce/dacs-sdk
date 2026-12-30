import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { serialize } from 'node:v8';
import { useTP2 } from './helpers/next-profile.mjs';

useTP2();
const { committedPurchase, effectsOf, protocolOf } = await import('./helpers/paid-access-world.mjs');

const faults = ['unknown', 'amount', 'payee', 'payer', 'hash', 'block', 'unavailable', 'pending'];
async function purchase(t, stops) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-update-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = (name) => join(directory, name);
  const directories = { data: file('data'), wallet: file('wallet') };
  for (const dir of Object.values(directories)) mkdirSync(dir, { mode: 0o700 });
  // Keep the public rail definition and steward that the seller pinned for this purchase.
  let railAuthority;
  const paidHost = { nativeOptions: { directories }, capabilities(built) {
    railAuthority = built.railAuthority;
    return { ...built, maxStartsPerHour: 12 };
  } };
  const { b, p, minute } = await committedPurchase(t, { world: { paidHost } });
  assert.ok(railAuthority);
  const delegation = protocolOf(b, p).sessionDelegation;
  assert.ok(delegation.signature);
  assert.equal(delegation.payload.profile.revision, 'TP-2');
  assert.equal(effectsOf(b, p).transfers, 0);
  minute(2);
  await b.native.host().close();
  b.db.prepare('VACUUM INTO ?').run(file('buyer.sqlite'));
  writeFileSync(file('chain'), serialize(b.native.retain()));
  writeFileSync(file('events'), '');
  const order = { id: p.id, jobId: p.jobId, token: p.token };
  const events = () => readFileSync(file('events'), 'utf8').trim().split('\n').filter(Boolean);
  let previous;
  for (const stop of [...stops, null]) {
    const fault = faults.includes(stop) ? stop : null;
    writeFileSync(file('start'), serialize({ order, delegation, directories, railAuthority, now: b.now(), stop, fault, held: faults.includes(previous) }));
    const child = fork(new URL('./helpers/unpaid-purchase.mjs', import.meta.url), [directory]);
    const exit = await once(child, 'exit');
    assert.deepEqual(exit, stop ? [null, 'SIGKILL'] : [0, null], stop ?? 'delivered');
    if (stop) assert.equal(events().at(-1), stop);
    previous = stop;
  }
  assert.deepEqual(events().filter((event) => ['started', 'approved', 'paid', 'answered', 'accepted'].includes(event)),
    ['started', 'approved', 'paid', 'answered', 'accepted']);
}

test('both updated parties complete a signed unpaid purchase beside a new purchase', (t) => purchase(t, []));
test('both parties restart across handoff, transfer, fresh read, held report and delivery', (t) =>
  purchase(t, ['handoff', 'transfer', 'read', ...faults, 'delivered']));
