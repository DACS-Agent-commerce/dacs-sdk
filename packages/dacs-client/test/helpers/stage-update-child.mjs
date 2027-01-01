import '../../../../test/wire/privateProfile.mjs';
// Separate process runner for profile-update-stages.test.mjs.
// mode: 'both' | 'seller' | 'buyer'
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { useNextProfile } from './next-profile.mjs';

const [directory] = process.argv.slice(2);
const file = (name) => join(directory, name);
const cfg = deserialize(readFileSync(file('start')));
const { mode, stage, revision = 'TEST-next', core = '0.4', earlier, railAuthority, sourceBinding, now, order, checks, directories, sellerDataDirectory = directories.data, txHash, sellerUrl, expectedReadbacks = 1, killAtEnd = false } = cfg;
const retained = deserialize(readFileSync(file('chain')));

useNextProfile(earlier, revision, core);
await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
// The seller of the two-sided order keeps the signed checks of the earlier process.
const { runClocks, twoSidedBuyerWorld, twoSidedSeller } = await import('./two-sided-paid-world.mjs');
const side = twoSidedSeller({ retained: checks });
const { FIXTURE_PROFILE } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
assert.equal(FIXTURE_PROFILE.revision, revision);

const sync = (node, state) => node.restore({ ...state, applied: state.applied.slice(node.applied.length) });
const cleanups = [], t = { mock, after: (fn) => cleanups.push(fn) };
const die = (msg) => {
  if (msg) process.send(msg);
  process.kill(process.pid, 'SIGKILL');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};

async function waitForEvidence(agent, jobId) {
  for (let i = 0; i < 400; i++) {
    const s = agent.durableSessionOf(jobId);
    if (s?.nativeEvidenceWork?.nativeReceipt && (!s.nativeEvidenceWork.deliveryEvidenceRequired || s.deliveryEvidenceWork?.receipt)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function runSeller() {
  const { paidDelegatedHostWorld } = await import('../../../dacs-seller/test/helpers/delegated-host.mjs');
  const paidHost = side.host({ sourceBinding, vettedContext: 'seller', deadlineSecAfterCommit: 3600,
    capabilities: (built) => ({ ...built, railAuthority }),
    nativeOptions: { directories, retained } });
  const host = await paidDelegatedHostWorld(t, paidHost);
  runClocks(t, host.native, now);
  if (stage === 'reported') await waitForEvidence(host.agent(), order.jobId);
  process.on('message', (message) => {
    if (message === 'read') return process.send(host.native.node.retain());
    if (message === 'kill') {
      writeFileSync(file('chain'), serialize(host.native.retain()));
      die('killing');
    }
  });
  process.send(host.native.host().url);
  await new Promise((resolve) => process.once('message', (m) => { if (m === 'close') resolve(); }));
  writeFileSync(file('chain'), serialize(host.native.retain()));
  host.agent().assertSettlementCredit(order.jobId);
}

async function runBuyerOrBoth() {
  const { effectsOf, protocolOf, PAYMENTS, recheck } = await import('./paid-access-world.mjs');
  const { workEnded } = await import('../../../dacs-seller/test/helpers/payment-expiry-world.mjs');
  const paidHost = { deadlineSecAfterCommit: 3600, nativeOptions: { directories, retained },
    capabilities: (built) => ({ ...built, railAuthority }) };
  const b = await twoSidedBuyerWorld(t, side, { paidHost, savedBuyer: file('buyer.sqlite') });
  runClocks(t, b.native, now);
  if (mode === 'buyer') {
    await b.native.host().close();
    b.native.host = () => ({ url: sellerUrl });
    const askRead = () => new Promise((resolve) => {
      process.once('message', (state) => { sync(b.native.node, state); resolve(); });
      process.send({ read: true });
    });
    const syncAfter = (answer) => { b.changeNext(PAYMENTS, syncAfter); return askRead().then(() => answer); };
    b.changeNext(PAYMENTS, syncAfter);
  }
  const p = { ...order, call: (method, args = {}) => b.service[method]({ operationId: order.id, token: order.token, ...args }) };
  const state = () => protocolOf(b, p);
  const advancePending = async () => {
    const pending = state().deliveredPending;
    if (!pending) return;
    await workEnded({ native: { dataDirectory: sellerDataDirectory, listing: b.native.listing }, s: { jobId: p.jobId } });
    b.advanceBoth(Math.max(0, pending.retryAt - b.now()));
  };
  assert.equal(b.admission.binding.profile.revision, revision);
  const done = (result) => {
    b.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    writeFileSync(file('chain'), serialize(b.native.retain()));
    if (killAtEnd) die(result);
    process.send(result);
  };

  if (stage === 'reported') {
    if (mode === 'both') {
      await waitForEvidence(b.host.agent(), p.jobId);
      // The attempt of the earlier seller stays open until the buyer asks the restarted one.
      await recheck(b, p);
    }
    for (let turn = 0; turn < 10 && state().stage !== 'delivered'; turn++) { await advancePending(); await recheck(b, p); }
    assert.equal(state().stage, 'delivered', state().attempts.at(-1)?.reason);
    assert.equal(state().paymentEvidence.txHash, txHash);
    assert.equal(state().delivery.status, 'delivered');
    if (mode === 'both') {
      assert.deepEqual(effectsOf(b, p), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 1, deliverable: 1, deliveryEvidence: 1 });
      b.host.agent().assertSettlementCredit(p.jobId);
    }
    done({ delivered: true });
    return;
  }

  if (stage === 'delivered') {
    await recheck(b, p);
    await recheck(b, p);
    assert.equal(state().delivery.status, 'delivered');
    assert.equal(b.events(p.id).filter(({ type }) => type === 'protocol_delivery').length, 1);
    assert.equal(b.events(p.id).filter(({ type }) => type === 'protocol_delivery_readback').length, expectedReadbacks);
    if (mode === 'both') {
      assert.deepEqual(effectsOf(b, p), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 1, deliverable: 1, deliveryEvidence: 1 });
      b.host.agent().assertSettlementCredit(p.jobId);
    }
    done({ readbacks: expectedReadbacks, deliveryEvents: 1 });
  }
}

try {
  if (mode === 'seller') await runSeller();
  else await runBuyerOrBoth();
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
  if (process.connected) process.disconnect();
}
