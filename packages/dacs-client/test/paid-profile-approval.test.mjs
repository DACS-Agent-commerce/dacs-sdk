import '../../../test/wire/privateProfile.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { privateModule } from '../../dacs-seller/test/helpers/private-module.mjs';
import { useNextProfile } from './helpers/next-profile.mjs';

const { PHASE1_POLICY } = await import('../../../dist/ingress/v1/profile/policy.js?original');
const pins = { chainIdentity: 'a'.repeat(64), pinVersion: 'TEST' };
const earlier = { ...PHASE1_POLICY.active, ...pins };
useNextProfile(earlier);
const { partyCheck } = await import('./helpers/two-sided-order.mjs');
const { PHASE1_POLICY: next } = await import('../../../dist/ingress/v1/profile/policy.js');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { observeTransferReadOnly } = await import('../src/devnet-demo/issued-readback.mjs');
const { scriptedDemosNode } = await import('../../dacs-seller/test/helpers/native-payment-node.mjs');
const { checkApproval } = await privateModule(new URL('../src/dacs/protocol-purchases.mjs', import.meta.url), ['checkApproval']);
const digest = (value) => sha256Hex(canonicalize(value));
const binding = { profile: { ...next.active, ...pins }, local: { connectionId: 'TEST' } };
const { buyer: fixtureBuyer } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const wallet = fixtureBuyer.address, payee = '0x' + 'cd'.repeat(32);
const node = scriptedDemosNode(Date.now, { buyer: { ...fixtureBuyer,
  signWallet: message => '0x' + fixtureBuyer.signBytes(Buffer.from(message)).toString('hex') } });
const txHash = node.pay({ from: wallet, to: payee, amountOs: '100' });
const sourceCapability = { readRpc: async (_, request) =>
  (await node.fetchImpl(node.rpcUrl, { method: 'POST', body: JSON.stringify(request) })).json() };

function report(proof, profile = earlier) {
  const buyer = claimForAddress(wallet), purchaseId = 'TEST-order';
  const terms = { protocol: { ...partyCheck, wireProfile: profile }, price: { amountOs: '100' }, buyer: { wallet }, seller: { payee } };
  const signedDelegation = { payload: { profile, buyer }, signature: 'TEST-signature' };
  const rev = digest(signedDelegation), deadlines = { originalDeadline: 20, currentDeadline: 20 };
  const approved = { approvedAmountOs: '100', approvedAt: 10 };
  const feeLimits = { maximum: '5' }, termsHash = digest(terms);
  const approvalSnapshot = { purchaseId, buyer, approved, ...deadlines, expiresAt: 20, signedRev: rev,
    bindingDigest: digest({ ...binding, profile }), valuesDigest: digest({ terms, termsHash, feeLimits }) };
  const requestId = 'TEST-begin';
  const protocol = { sessionBegin: { requestId, scope: { buyer, expiresAt: 20 }, approvalSnapshot },
    sellerRequests: { [sessionRequestKey(requestId)]: {} },
    transfer: { txHash, blockNumber: node.inclusion(txHash).blockNumber }, sessionDelegation: signedDelegation };
  const row = { id: purchaseId, status: 'settled_verified', terms, termsHash, state: { protocol } };
  const answer = { signedDelegation, rev, ...deadlines, ...approved, binding, buyer, purchaseId, terminal: false, withdrawn: false };
  return { row, protocol, answer, feeLimits, check: (payment = true) => checkApproval(row, answer, binding, 21, payment, undefined, false, feeLimits, proof) };
}

test('a paid report keeps the signed profile and all the other approval checks', async () => {
  assert.equal(binding.profile.revision, 'TEST-next');
  const held = { code: 'approval_scope_changed' };
  const seen = await observeTransferReadOnly({ sourceCapability, hash: txHash });
  assert.equal(seen.status, 'included');
  assert.throws(report().check, held);
  assert.throws(report(digest('another payment')).check, held);
  for (const profile of [{ ...earlier, revision: 'TP-1' }, { ...earlier, pinVersion: 'other' }, { ...earlier, revision: 'unknown' }]) {
    assert.throws(report(seen.txHash, profile).check, held);
  }
  for (const change of [
    ({ row }) => { row.terms.protocol.wireProfile = binding.profile; },
    ({ feeLimits }) => { feeLimits.maximum = '6'; },
    ({ protocol }) => { protocol.sessionBegin.approvalSnapshot.bindingDigest = digest({ ...binding, profile: earlier, local: {} }); },
    ({ answer }) => { answer.binding = { ...binding }; },
  ]) {
    const example = report(seen.txHash);
    change(example);
    assert.throws(example.check, held);
  }
  const unpaid = report(seen.txHash);
  delete unpaid.protocol.transfer;
  assert.throws(unpaid.check, { code: 'session_key_expired' });
  assert.throws(() => report(seen.txHash).check(false), { code: 'session_key_expired' });
  assert.equal(report(seen.txHash).check(), null);
});

// Exercise the actual guard with a controlled final read. No signer, network or wallet is needed.
const { readGuard } = await privateModule(new URL('../src/dacs/protocol-purchases.mjs', import.meta.url), [], source => `
  import { paymentLaneRequest } from './purchase-issuance.mjs';
  import { isRange } from './rfq-window.mjs';
  const PAYER_HELD = Symbol('payer locks held');
  export function readGuard({ operation, ops, nativePayment, requireApprovedValues, save, payLeft }) {
    const assertPurchaseOpen = () => {}, assertBuyerAccess = () => {}, usesNativeAgreementPayment = () => true;
    const requireRangeCheck = () => {};
    const coordinates = { get: () => ({ payload: {} }) }, sourceCapability = null, chain = {}, feeCeilingOs = 5n;
    const assertWriteWithinFeeCeiling = async () => 1n, assertWithinFeeCeiling = () => {}, retainedCreateChargeOs = () => 0n;
    const assertSellerReceiptReservation = () => {}, paidOrders = { check() {} }, now = () => 100;
    const requireTimeToPay = () => {}, approvalEnd = () => 5000, PAYMENT_SIGN_MIN_LEFT_MS = 1;
    class OperationError extends Error { constructor(code, message) { super(message); this.code = code; } }
    const protocol = {
      ${source.slice(source.indexOf('    readNativePaymentLane: '), source.indexOf('    readRetainedNativePaymentLane: '))}
    };
    return protocol.readNativePaymentLane(operation, 'lane', payLeft);
  }
`);

function guard(change) {
  const operation = { id: 'buy', accountId: 'buyer', status: 'payment_handoff', terms: { buyer: {}, protocol: { partyCheck: 'two-sided' } },
    state: { protocol: { agreement: { terms: { deadline: 5000 } } } } };
  const state = { row: operation, left: 100, checks: 0, writes: 0, starts: 0 };
  const proceed = (_, run) => run();
  state.read = () => readGuard({ operation, ops: { get: () => state.row }, payLeft: () => state.left,
    nativePayment: { withWorkflow: proceed, withPaymentLane: proceed, readLane: async () => ({ hash: 'create', nonce: 1 }),
      paymentTime: async () => () => state.starts++, armPayment: async () => { change(state); return {}; } },
    async requireApprovedValues(row) {
      await Promise.resolve();
      state.checks++;
      if (row.withdrawn) throw Object.assign(new Error('withdrawn'), { code: 'approval_scope_changed' });
    },
    save: () => state.writes++ });
  return state;
}

test('the guard waits for verification of the approval fetched after arming', async () => {
  const w = guard(state => { state.row = { ...state.row, withdrawn: true }; });
  await assert.rejects(w.read(), { code: 'approval_scope_changed' });
  assert.deepEqual([w.checks, w.writes, w.starts], [2, 0, 0]);
});

test('a signing budget exhausted while arming leaves the guard unissued despite a later Agreement deadline', async () => {
  for (const left of [0, -1, 0.5, undefined]) {
    const w = guard(state => { state.left = left; });
    await assert.rejects(w.read(), { code: 'pay_time_over' });
    assert.deepEqual([w.writes, w.starts], [0, 0]);
  }
  const last = guard(state => { state.left = 1; });
  assert.equal((await last.read()).nonce, 1);
  assert.deepEqual([last.checks, last.writes, last.starts], [2, 1, 1]);
});
