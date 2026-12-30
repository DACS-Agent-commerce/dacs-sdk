// `approvals` and `buyers` beside a running seller that has an open two-sided order: a live child holds the seller state lock.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const { canonicalize } = await import('@kynesyslabs/dacs');
const { PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { main } = await import('../src/cli/main.mjs');
const { runInit } = await import('../src/cli/init.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { channelWorld, jobOperation, privateDirectory, watched } = await import('./helpers/approval-channel-world.mjs');
const { JOBS, requestFor } = await import('./helpers/d5-policy-fixtures.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { holdSellerStateLock } = await import('./helpers/status-lock-holder.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

const BUYER = 'did:demos:agent:' + 'b'.repeat(64);
const sink = () => ({ text: '', write(chunk) { this.text += chunk; } });

async function world(t) {
  const dataDirectory = privateDirectory(t);
  await runInit({ dataDirectory, identity: identityDouble(), stdout: sink() });
  // The seller starts first and gets the order while it runs.
  const holder = await holdSellerStateLock(t, dataDirectory);
  mkdirSync(join(dataDirectory, 'transport'), { mode: 0o700 });
  const store = createSellerTransportStore({ path: join(dataDirectory, 'transport/transport.sqlite') });
  sellerStoreInternals(store).db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)')
    .run(JOBS[1], canonicalize({ ...FIXTURE_PROFILE, revision: PHASE1_PROFILE_REVISION }), Date.now());
  store.close();
  const command = async (...words) => {
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin'), stdout = sink(), stderr = sink();
    Object.defineProperty(process, 'stdin', { configurable: true, value: Object.assign(Readable.from(['yes\n']), { isTTY: true }) });
    try { return { status: await main([...words, '--data-dir', dataDirectory], { stdout, stderr }), out: stdout.text, err: stderr.text }; }
    finally { Object.defineProperty(process, 'stdin', stdin); }
  };
  return { dataDirectory, holder, command };
}

test('the operator approves and aborts while the seller runs with an open two-sided order', async (t) => {
  const w = await world(t), channel = await channelWorld(t, { dataDirectory: w.dataDirectory });
  channel.clock.wallMs = Date.now();
  const known = channel.pendingIds();
  watched(jobOperation(channel.channel.endSignal, {}).run(() => channel.composed('policy')(requestFor({ artifactKind: 'FinalityCommitmentRecord' }))));
  const approvalId = await channel.nextAsk(known);
  const approved = await w.command('approvals', 'approve', approvalId);
  assert.equal(approved.status, 0, approved.err);
  assert.equal(JSON.parse(approved.out).decision, 'approve');
  const aborted = await w.command('approvals', 'abort', JOBS[1]);
  assert.equal(aborted.status, 0, aborted.err);
});

test('the buyers list is read and changed while the seller runs with an open two-sided order', async (t) => {
  const w = await world(t);
  for (const [words, out] of [[['add', BUYER], /Type yes to add it/], [['list'], new RegExp(BUYER)], [['remove', BUYER], /^Removed/]]) {
    const ran = await w.command('buyers', ...words);
    assert.equal(ran.status, 0, ran.err);
    assert.match(ran.out, out);
  }
  // Without a running seller nothing has checked the open orders yet, so the command still does.
  await w.holder.stop();
  const stopped = await w.command('buyers', 'list');
  assert.equal(stopped.status, 1);
  assert.match(stopped.err, /previous version/);
});
