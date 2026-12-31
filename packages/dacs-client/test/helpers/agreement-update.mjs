import '../../../../test/wire/privateProfile.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { sourceText, useNextProfile, useTP2 } from './next-profile.mjs';

const [directory, step, change] = process.argv.slice(2);
// The world fixes Date.now at its opening. A saved holder is judged by the computer's own time.
const realNow = Date.now.bind(Date);
const file = (name) => join(directory, name);
const prior = ['takeover', 'resume'].includes(step) ? deserialize(readFileSync(file('start'))) : null;
if (prior) useNextProfile(change === 'profile removed' ? null : prior.delegation.payload.profile);
else useTP2();

// Stop after the transaction, before the next seller command.
if (step !== 'resume') registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/protocol-purchases.mjs')) return loaded;
  const line = prior ? 'if (sameProgress(row, saved)) holder.set(saved);'
    : step === 'signed' ? 'return continueWalletAgreement(current,' : 'return usesSellerSr2Commitment(anchored)';
  return { ...loaded, source: sourceText(loaded.source).replace(line, 'globalThis.stopAgreement(); ' + line) };
} });

await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
const { plannedPaidPurchase } = await import('./paid-receipt-steps.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { registerWalletBinding, journalHolders } = await import('../../src/wallet/journal-identity.mjs');
const { TEST_CONNECTION } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { contentHash } = await import('@kynesyslabs/dacs');
const { isKnownProfile, DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const cleanups = [], t = { mock, after: (fn) => cleanups.push(fn) };
const path = file('buyer/journal.sqlite');
const journal = openDurableWalletJournal({ path, mode: prior ? 'open' : 'create' });
t.after(() => journal.close());
const directories = { data: file('data'), wallet: file('wallet') };
let railAuthority = prior?.railAuthority;
const paidHost = { deadlineSecAfterCommit: 3600, nativeOptions: { directories, retained: prior?.chain ?? null },
  capabilities(built) { railAuthority ??= built.railAuthority; return { ...built, railAuthority }; } };
const answers = prior?.answers ?? new Map();
const agreementStore = { answers, journal, connection: { ...TEST_CONNECTION, connectionId: 'TEST-' + (change === 'journal changed' && prior ? 'signed' : step) } };
const opened = delegatedBuyerWorld(t, { paid: true, sessionLifetimeMs: 30 * 60_000, agreementStore,
  savedBuyer: file('purchase.sqlite'), createBuyer: !prior, paidHost });
// A seller that no longer knows the profile of an open order does not start, so nothing of the order goes on.
if (change === 'profile removed' && prior) {
  await assert.rejects(opened, { code: 'previous_purchase_open' });
  for (const cleanup of cleanups.reverse()) await cleanup();
  process.exit(0);
}
const b = await opened;
registerWalletBinding(b.admission.binding, journal, b.native.buyerKey.claim);
const count = (kind) => b.native.node.applied.filter(({ artifactKind }) => artifactKind === kind).length;

function stop(order) {
  writeFileSync(file('start'), serialize({ ...order, answers, chain: b.native.retain(), now: b.now() }));
  process.kill(process.pid, 'SIGKILL');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

async function begin() {
  // The order starts at the computer's time, by which the next process reads the same order and its saved holder.
  b.advanceBoth(Math.ceil(realNow() / 1000) * 1000 + 60_000 - b.now());
  const { p, signature } = await plannedPaidPurchase(b);
  globalThis.stopAgreement = () => {
    const { state: { protocol }, status } = b.stored(p.id);
    const delegation = protocol.sessionDelegation;
    assert.equal(status, 'agreement_pending');
    assert.equal(delegation.payload.profile.revision, 'TP-2');
    assert.equal(protocol.signatures.agreement, signature.agreementSignature);
    assert.ok(protocol.sessionBegin.approvalSnapshot.recoveryDigest);
    assert.equal(count('Agreement'), step === 'anchored' ? 1 : 0);
    assert.equal(count('FinalityCommitmentRecord'), 0);
    stop({ order: { id: p.id, jobId: p.jobId, token: p.token }, delegation, signatures: protocol.signatures, railAuthority });
  };
  await p.call('agreementSubmit', signature);
  assert.fail('the Agreement must reach its saved step: ' + b.stored(p.id).state.protocol.attempts.at(-1)?.reason);
}

async function resume() {
  const { order, signatures, delegation } = prior, { id, token } = order;
  const row = () => b.stored(id), protocol = () => row().state.protocol;
  const { sessionBegin } = protocol(), saved = sessionBegin.approvalSnapshot;
  const { holderState } = journalHolders.get(journal);
  b.native.setClock(change === 'approval at its end' ? Math.min(saved.currentDeadline, saved.originalDeadline, saved.expiresAt) : Math.max(prior.now, realNow()) + 1000);
  mock.method(Date, 'now', () => b.now());
  assert.equal(holderState(saved.holder), 'ended');
  assert.equal(b.admission.binding.profile.revision, 'TEST-next');
  assert.equal(isKnownProfile(delegation.payload.profile, b.admission.binding.profile), true);
  if (change === 'changed amount') {
    const { terms } = row();
    terms.price.amountOs = String(BigInt(terms.price.amountOs) + 1n);
    b.writeStore('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?', JSON.stringify(terms), contentHash(terms), id);
  }
  const setHolder = (holder) => b.seedProtocol(id, { sessionBegin: { ...sessionBegin, approvalSnapshot: { ...saved, holder } } });
  const unprovenHolder = { ...saved.holder, acquiredAt: new Date(Date.now() + 3_600_000).toISOString() };
  if (change === 'another holder') {
    const other = openDurableWalletJournal({ path, mode: 'open' });
    t.after(() => other.close());
    setHolder(journalHolders.get(other).holder);
    assert.equal(holderState(protocol().sessionBegin.approvalSnapshot.holder), 'refused');
  }
  if (change === 'signature cleared') b.seedProtocol(id, { signatures: { ...signatures, agreement: '' }, sessionBegin: { ...sessionBegin, approvalSnapshot: { ...saved, holder: unprovenHolder } } });
  if (change === 'revision changed') b.seedProtocol(id, { sessionBegin: { ...sessionBegin, approvalSnapshot: { ...saved, signedRev: 'a'.repeat(64), holder: unprovenHolder } } });
  if (change === 'journal changed') b.seedProtocol(id, { sessionBegin: { ...sessionBegin, approvalSnapshot: { ...saved, recoveryDigest: 'b'.repeat(64), holder: unprovenHolder } } });
  if (change === 'renewal') setHolder(unprovenHolder);
  const before = protocol().sessionBegin.approvalSnapshot, expectedSignatures = protocol().signatures;
  const request = { operationId: id, token };
  const recheck = () => b.service.protocolRecheck(request);
  if (change === 'renewal') {
    assert.equal(holderState(before.holder), 'unproven');
    const challenge = await b.service.issueApprovalChallenge({ ...request, address: b.address });
    assert.ok(challenge.challengeId);
    const renewed = await b.service.approve({ ...request, challengeId: challenge.challengeId, signature: b.native.buyerKey.signWallet(challenge.message) });
    assert.equal(renewed.payload, null);
    assert.equal(row().status, 'agreement_pending');
    assert.equal(protocol().sessionBegin.approvalSnapshot.holder.instance, journal.instance);
    assert.equal(b.events(id).filter(({ type }) => type === 'protocol_seller_approval_renewed').length, 1);
    assert.equal(b.events(id).filter(({ type }) => type === 'protocol_seller_approval_saved').length, 0);
    assert.equal(count('Agreement'), 0);
    assert.equal(count('FinalityCommitmentRecord'), 0);
  } else if (change === 'kept') {
    if (step === 'resume' && answers.size === 0) {
      const { connectSeller } = await import('./agreement-seller.mjs');
      const { terms } = row();
      const sourceBinding = { network: terms.network, chainIdentity: terms.domain.chainIdentity, transportBinding: terms.protocol.transportBinding };
      await connectSeller(t, b, { sourceBinding, now: b.now(), railAuthority, directories, chain: prior.chain }, DACS_SELLER_HTTP_PATHS.commitments);
    }
    globalThis.stopAgreement = () => {
      assert.equal(protocol().sessionBegin.approvalSnapshot.holder.instance, journal.instance);
      assert.equal(b.commandSends().length, 0);
      assert.equal(b.signatures(), 0);
      stop(prior);
    };
    for (let turn = 0; turn < 3 && row().status === 'agreement_pending'; turn++) await recheck();
    assert.deepEqual([row().status, protocol().stage], ['awaiting_approval', 'seller-committed'], protocol().attempts.at(-1)?.reason);
    assert.equal(protocol().sessionBegin.approvalSnapshot.holder.instance, journal.instance);
    await recheck();
    assert.equal(b.events(id).filter(({ type }) => type === 'protocol_seller_approval_saved').length, 2);
    assert.equal(count('Agreement'), 1);
    assert.equal(count('FinalityCommitmentRecord'), 1);
  } else {
    if (change === 'signature cleared' || change === 'revision changed' || change === 'journal changed') {
      await assert.rejects(() => b.service.issueApprovalChallenge({ ...request, address: b.address }),
        (error) => ['approval_scope_changed', 'approval_revision_changed', 'invalid_state'].includes(error?.code));
    } else {
      await recheck().catch((error) => assert.ok(['approval_scope_changed', 'session_key_expired', 'approval_deadline_changed'].includes(error.code), error.code));
    }
    assert.equal(row().status, 'agreement_pending');
    assert.deepEqual(protocol().sessionBegin.approvalSnapshot, before);
    assert.equal(b.commandSends().length, 0);
    assert.equal(count('Agreement'), 0);
    assert.equal(count('FinalityCommitmentRecord'), 0);
    if (change === 'another holder') {
      const challenge = () => b.service.issueApprovalChallenge({ ...request, address: b.address });
      await assert.rejects(challenge, { code: 'invalid_state' });
      setHolder(unprovenHolder);
      assert.equal(holderState(protocol().sessionBegin.approvalSnapshot.holder), 'unproven');
      assert.ok((await challenge()).challengeId);
      assert.equal(row().status, 'agreement_pending');
    }
  }
  assert.deepEqual(protocol().signatures, expectedSignatures);
  assert.deepEqual(protocol().sessionDelegation, delegation);
  assert.deepEqual([b.signatures(), b.approvalSignatures(), b.host.counts.buyerTransfers], [0, 0, 0]);
}

try { await (prior ? resume() : begin()); }
finally { for (const cleanup of cleanups.reverse()) await cleanup(); }
