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
const { mode, stage, keepEarlier = true, revision = 'TEST-next', core = '0.4', earlier, railAuthority, sourceBinding, now, order, directories, sellerDataDirectory = directories.data, presentationSignature, txHash, sellerUrl, expectedReadbacks = 1, killAtEnd = false } = cfg;
const retained = mode === 'setup-pre-proposal' ? null : deserialize(readFileSync(file('chain')));

if (mode === 'setup-pre-proposal') {
  const { useTP2 } = await import('./next-profile.mjs');
  useTP2();
} else {
  useNextProfile(keepEarlier ? earlier : null, revision, core);
}
await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { FIXTURE_PROFILE } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
assert.equal(FIXTURE_PROFILE.revision, mode === 'setup-pre-proposal' ? 'TP-2' : revision);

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
  const paidHost = { sourceBinding, vettedContext: 'seller', deadlineSecAfterCommit: 3600,
    capabilities: (built) => ({ ...built, railAuthority }),
    nativeOptions: { directories, retained } };
  const host = await paidDelegatedHostWorld(t, paidHost);
  host.native.setClock(now);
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
  const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
  const { APPROVAL_MS, effectsOf, ONE_OF_EACH, protocolOf, PAYMENTS, recheck } = await import('./paid-access-world.mjs');
  const { workEnded } = await import('../../../dacs-seller/test/helpers/payment-expiry-world.mjs');
  const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
  const { registerWalletBinding } = await import('../../src/wallet/journal-identity.mjs');
  const { TEST_CONNECTION } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
  const paidHost = { deadlineSecAfterCommit: 3600, nativeOptions: { directories, retained },
    capabilities: (built) => ({ ...built, railAuthority }) };
  let agreementStore;
  if (stage === 'pre-proposal') {
    const journal = openDurableWalletJournal({ path: file('buyer/journal.sqlite'), mode: 'open' });
    t.after(() => journal.close());
    agreementStore = { answers: cfg.answers ?? new Map(), journal, connection: { ...TEST_CONNECTION, connectionId: 'TEST-pre-proposal-next' } };
  }
  const b = await delegatedBuyerWorld(t, { paid: true, paidHost, agreementStore, sessionLifetimeMs: APPROVAL_MS, savedBuyer: file('buyer.sqlite') });
  if (agreementStore) registerWalletBinding(b.admission.binding, agreementStore.journal, b.native.buyerKey.claim);
  b.native.setClock(now);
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
  const row = () => b.stored(p.id);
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

  if (stage === 'pre-proposal') {
    if (!keepEarlier) {
      const beforeStatus = row().status;
      await assert.rejects(() => p.call('agreementPlan', { signature: presentationSignature }),
        (error) => ['tp1_purchase_profile_mismatch', 'seller_unavailable', 'seller_refused'].includes(error?.code)
          || /not active or kept|tp1_purchase_profile_mismatch|profile/.test(String(error?.message)));
      assert.equal(row().status, beforeStatus);
      assert.equal(b.native.node.applied.filter(({ artifactKind }) => artifactKind === 'Agreement').length, 0);
      assert.equal(b.host.counts.buyerTransfers, 0);
      done({ refused: true, status: row().status });
      return;
    }
    const { request } = await p.call('agreementPlan', { signature: presentationSignature });
    await p.call('agreementSubmit', { agreementSignature: b.walletSign(request.agreementMessage) });
    for (let turn = 0; turn < 10 && row().status === 'agreement_pending'; turn++) await p.call('protocolRecheck');
    assert.deepEqual([row().status, state().stage], ['awaiting_approval', 'seller-committed'], JSON.stringify(state().attempts.slice(-3)));
    await b.handOff(p);
    const paidHash = b.buyerPays(p);
    await p.call('reportWalletResult', { txHash: paidHash });
    for (let turn = 0; turn < 10 && state().stage !== 'delivered'; turn++) { await advancePending(); await recheck(b, p); }
    assert.equal(state().stage, 'delivered', state().attempts.at(-1)?.reason);
    assert.deepEqual(state().sessionDelegation.payload.profile, earlier);
    assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
    assert.equal(b.native.node.applied.filter(({ artifactKind }) => artifactKind === 'Agreement').length, 1);
    assert.equal(b.events(p.id).filter(({ type }) => type === 'protocol_delivery').length, 1);
    b.host.agent().assertSettlementCredit(p.jobId);
    done({ delivered: true, txHash: paidHash });
    return;
  }

  if (stage === 'reported') {
    if (mode === 'both') await waitForEvidence(b.host.agent(), p.jobId);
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

async function runSetupPreProposal() {
  const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
  const { APPROVAL_MS } = await import('./paid-access-world.mjs');
  const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');
  const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
  const { registerWalletBinding } = await import('../../src/wallet/journal-identity.mjs');
  const { TEST_CONNECTION } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
  let railAuthority;
  const paidHost = { deadlineSecAfterCommit: 3600, nativeOptions: { directories },
    capabilities(built) { railAuthority = built.railAuthority; return built; } };
  const journal = openDurableWalletJournal({ path: file('buyer/journal.sqlite'), mode: 'create' });
  t.after(() => journal.close());
  const answers = new Map();
  const agreementStore = { answers, journal, connection: { ...TEST_CONNECTION, connectionId: 'TEST-pre-proposal' } };
  const b = await delegatedBuyerWorld(t, { paid: true, paidHost, agreementStore, sessionLifetimeMs: APPROVAL_MS });
  registerWalletBinding(b.admission.binding, journal, b.native.buyerKey.claim);
  const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: b.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: b.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
  const presentationSignature = b.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementContextAccept');
  const { terms } = b.stored(p.id), earlier = terms.protocol.wireProfile;
  assert.equal(earlier.revision, 'TP-2');
  const sourceBinding = { network: terms.network, chainIdentity: terms.domain.chainIdentity, transportBinding: terms.protocol.transportBinding };
  b.db.prepare('VACUUM INTO ?').run(file('buyer.sqlite'));
  writeFileSync(file('chain'), serialize(b.native.retain()));
  die({ earlier, railAuthority, sourceBinding, presentationSignature, answers, order: { id: p.id, jobId: p.jobId, token: p.token }, now: b.now() });
}

try {
  if (mode === 'setup-pre-proposal') await runSetupPreProposal();
  else if (mode === 'seller') await runSeller();
  else await runBuyerOrBoth();
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
  if (process.connected) process.disconnect();
}
