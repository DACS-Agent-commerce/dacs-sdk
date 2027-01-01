import '../../../test/wire/privateProfile.mjs';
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
const { committedTwoSidedPurchase } = await import('./helpers/two-sided-paid-world.mjs');
const { effectsOf, placeOf, protocolOf } = await import('./helpers/paid-access-world.mjs');

const faults = ['unknown', 'amount', 'payee', 'payer', 'hash', 'block', 'unavailable', 'pending'];
function temporaryDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-update-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
async function run(directory, stop, ...args) {
  const child = fork(new URL('./helpers/unpaid-purchase.mjs', import.meta.url), [directory, ...args]);
  const exit = await once(child, 'exit');
  assert.deepEqual(exit, stop ? [null, 'SIGKILL'] : [0, null], stop ?? args[0] ?? 'delivered');
}

async function purchase(t, stops) {
  const directory = temporaryDirectory(t);
  const file = (name) => join(directory, name);
  const directories = { data: file('data'), wallet: file('wallet') };
  for (const dir of Object.values(directories)) mkdirSync(dir, { mode: 0o700 });
  // Keep the public rail definition and steward that the seller pinned for this purchase.
  let railAuthority;
  const paidHost = { nativeOptions: { directories }, capabilities(built) {
    railAuthority = built.railAuthority;
    return { ...built, maxStartsPerHour: 12 };
  } };
  const { b, p, side, minute } = await committedTwoSidedPurchase(t, { paidHost });
  const checks = side.retain();
  assert.ok(railAuthority);
  const delegation = protocolOf(b, p).sessionDelegation;
  assert.ok(delegation.signature);
  assert.equal(delegation.payload.profile.revision, 'TP-2');
  assert.deepEqual([b.approvalSignatures(), effectsOf(b, p).transfers, b.coordinates(p.id) ?? null], [0, 0, null]);
  assert.deepEqual(placeOf(b, p.jobId), { units: 'live', retired: 0, details: true });
  minute(2);
  await b.native.host().close();
  b.db.prepare('VACUUM INTO ?').run(file('buyer.sqlite'));
  writeFileSync(file('chain'), serialize({ ...b.native.retain(), checks, now: b.now(), wallet: side.journal.entriesSync() }));
  writeFileSync(file('events'), '');
  const order = { id: p.id, jobId: p.jobId, token: p.token };
  const events = () => readFileSync(file('events'), 'utf8').trim().split('\n').filter(Boolean);
  let previous;
  for (const stop of [...stops, null]) {
    const fault = faults.includes(stop) ? stop : null;
    writeFileSync(file('start'), serialize({ order, delegation, directories, railAuthority, stop, fault, held: faults.includes(previous) }));
    await run(directory, stop);
    if (stop) assert.equal(events().at(-1), stop);
    previous = stop;
  }
  const history = events();
  assert.deepEqual(history.filter(event => !stops.includes(event)),
    ['closed', 'released', 'started', 'approved', 'paid', 'answered', 'accepted']);
  assert.deepEqual(history.filter(event => stops.includes(event)), stops);
}

test('both parties update, close the unpaid two-sided order and deliver a new purchase once', (t) => purchase(t, []));
test('both parties restart the new purchase across handoff, transfer, fresh read, held report and delivery', (t) =>
  purchase(t, ['handoff', 'transfer', 'read', ...faults, 'delivered']));

test('an ordinary unpaid TP-1 order stays open when the buyer updates', async t => {
  const directory = temporaryDirectory(t);
  await run(directory, null, 'ordinary');
  await run(directory, null, 'ordinary-update');
});
