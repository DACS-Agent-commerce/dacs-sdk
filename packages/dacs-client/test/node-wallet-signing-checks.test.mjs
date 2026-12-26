import assert from 'node:assert/strict';
import test from 'node:test';
import { agreementRequest, T0 } from './helpers/tp1-node-fixture.mjs';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';
import { walletLane, walletLaneKey } from '../src/wallet/wallet-lane.mjs';

const feeCeilingOs = '50000000000';
const later = T0 + 60000;
const iso = ms => new Date(ms).toISOString();

async function exercise(t, create, change, code) {
  let stopped = false, checks = 0, purchase;
  const purchases = { findByJobId: id => id === purchase?.terms.protocol.jobId ? purchase : null };
  const w = await keystoreWorld(t, keystoreDir(t).file(), { purchases, stopped: () => stopped });
  const counts = await buildCountingSigns(t, w);
  const wallet = w.session.wallet, agreement = await agreementRequest(w, { complete: true });
  const { jobId, transaction, network } = agreement.params[0];
  const address = wallet.getPublicAccount().address, hash = 'a'.repeat(64);
  const protocol = {
    sessionBegin: { scope: { expiresAt: later }, approvalSnapshot: { originalDeadline: later, currentDeadline: later, expiresAt: later } },
    sessionDelegation: { payload: { expiresAt: later } }, sessionCommandCapability: { expiresAt: later },
  };
  if (!create) {
    const lane = walletLane({ network, chainIdentity: transaction.content.chainIdentity, address });
    await w.journal.put(walletLaneKey(lane), { lane, stage: 'broadcast-accepted', hash, nonce: 1, signedTransaction: { ...transaction, hash } });
    protocol.agreement = { terms: { deadline: later }, artifact: transaction.content.data[1].data, anchorReceipt: { transactionRef: { value: hash } } };
    protocol.nativePaymentLaneIssued = true;
  }
  purchase = { status: create ? 'agreement_pending' : 'payment_handoff', expiresAt: iso(later),
    terms: { buyer: { wallet: address }, approvalExpiresAt: iso(later), protocol: { jobId, sellerTransport: { delegation: true } } }, state: { protocol } };
  const request = create ? agreement : w.request();
  const preview = await wallet.preparePaidWrite(request, { feeCeilingOs });
  const paidApproval = await wallet.authorizePaidWrite(preview.prepared, preview.content);
  const before = counts.inSign, nonce = w.node.nonce;
  const check = ({ phase }) => {
    if (phase !== 'sign' || ++checks !== (create ? 2 : 1)) return;
    change({ purchase, protocol, forget: () => { purchase = null; }, stop: () => { stopped = true; }, clock: w.clock });
  };
  const answer = await inPlainPass(w, () => wallet.request(request, { paidApproval }), feeCeilingOs, [check]);
  assert.equal(checks, create ? 2 : 1);
  assert.equal(answer.error?.code, code);
  assert.equal(counts.inSign, before);
  assert.equal(w.node.nonce, nonce);
  assert.deepEqual(w.effects(), []);
}

for (const create of [false, true]) {
  const write = create ? 'Agreement after the key journal write' : 'payment';
  test(write + ' checks the session stop at the key', t =>
    exercise(t, create, ({ stop }) => stop(), 'writes_stopped'));
  test(write + ' checks the current payment deadline at the key', t =>
    exercise(t, create, ({ purchase }) => { purchase.expiresAt = iso(T0); }, 'payment_window_elapsed'));
  test(write + ' checks the seller delegation at the key', t =>
    exercise(t, create, ({ protocol, clock }) => { protocol.sessionDelegation.payload.expiresAt = T0 + 1; clock.advance(1); }, 'session_key_expired'));
}

test('the Agreement needs an active seller command key at signing', t =>
  exercise(t, true, ({ protocol }) => { protocol.sessionCommandCapability.expiresAt = T0; }, 'session_key_expired'));

test('payment needs a readable approval time at signing', t =>
  exercise(t, false, ({ purchase }) => { purchase.expiresAt = 'invalid'; }, 'approval_unreadable'));

test('payment needs the retained Agreement of its purchase', t =>
  exercise(t, false, ({ protocol }) => { protocol.agreement.anchorReceipt.transactionRef.value = 'b'.repeat(64); }, 'approval_scope_changed'));

test('the Agreement needs the same purchase after the key journal write', t =>
  exercise(t, true, ({ forget }) => forget(), 'approval_unreadable'));

test('payment checks the deadline saved with the seller session', t =>
  exercise(t, false, ({ protocol }) => { protocol.sessionBegin.approvalSnapshot.currentDeadline = T0; }, 'payment_window_elapsed'));

test('payment checks the deadline in the Agreement', t =>
  exercise(t, false, ({ protocol }) => { protocol.agreement.terms.deadline = T0; }, 'payment_window_elapsed'));
