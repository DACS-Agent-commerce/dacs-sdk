// A payment the buyer's side cancelled is refused at every step that could still pay it: the signature lease, the node's
// confirmation, the request before the broadcast and the broadcast itself, also after a restart and for a copy signed again
// with the same terms. The real wallet, transport and durable journal run in this process against a scripted TEST node.
// No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { LANE_PREFIX, nativeWorld } from './helpers/native-effect-world.mjs';
import { spiedWorld } from './helpers/node-wallet-signing-spy.mjs';

// Loaded after the admission hook, which the worlds above install.
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');

const PAYEE = '0x' + 'ab'.repeat(32), PAYEE_UPPER = '0x' + 'AB'.repeat(32), OTHER_WALLET = '0x' + 'cd'.repeat(32);
const AMOUNT_OS = '2500000000', OTHER_AMOUNT_OS = '1500000000';
const LEASE_OVER_MS = 31000;
const REFUSED = { code: 'payment_cancelled' };

/** The Agreement transport over a scripted node; `w.skewMs` moves the transport's clock. */
async function openWorld(t) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.skewMs = 0;
  w.options = { now: () => Date.now() + w.skewMs };
  w.open({}, w.options);
  return w;
}

/** A payment at the wallet's next nonce, signed with the wallet's key. */
async function payment(w, { to = PAYEE, amountOs = AMOUNT_OS, timestamp = Date.now() } = {}) {
  const { content } = buildNativeTransferPayload({ from: w.address, to, amountOs, nonce: 1, timestamp, encoding: 'os-string' });
  const signed = w.signedTransfer(1, amountOs), { transaction_fee, gcr_edits } = signed.content;
  gcr_edits[1].account = to;
  Object.assign(content, { from_ed25519_address: w.address, transaction_fee, gcr_edits });
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return { ...signed, content, hash, signature: { type: 'ed25519', data: await w.signRpc(hash) } };
}

// What the wallet may sign after `original` was prepared: the same payment, or a copy with the same terms.
const COPIES = {
  'the prepared payment': (w, original) => original,
  'a copy signed for another time': (w, original) => payment(w, { timestamp: original.content.timestamp - 1000 }),
  'a copy with the payee in upper case': (w, original) => payment(w, { to: PAYEE_UPPER, timestamp: original.content.timestamp }),
};

/** The transfer a wallet names with its lease request, as the wallet provider builds it. */
const nameOf = async ({ content }) => ({ nonce: content.nonce, to: content.to, amountOs: content.amount, payloadDigest: await nativePayloadDigest(content) });
const lease = async (w, named) => w.signature(await w.bind(), w.address, named ? await nameOf(named) : undefined);
const cancel = (w, { content }, extra = {}) => w.transport().cancelNativeTransfer({ address: w.address, operationId: 'TEST-purchase', payload: { content }, unissued: async () => true, ...extra });
const refusalOf = async (w, { content }) => (await w.transport().nativeTransferRefused(w.address, { content }))?.refusal?.gate ?? null;
const sent = w => ({ confirms: w.node.confirms, broadcasts: w.node.broadcasts });
// The rows that hold the wallet's lane for a transfer that may have been sent.
const issuedRows = async w => (await w.journalEntries()).filter(([key]) => key.startsWith(LANE_PREFIX) || key.startsWith('devnet/native-transfer/'));

async function pay(w, tx) {
  const { leaseId } = await lease(w, tx), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(leaseId, tx.hash);
  return w.broadcast(confirmation);
}

/** The wallet is not blocked: another payment, at the same nonce, goes out once and is the only one sent. */
async function assertOnlyAnotherPaymentIsSent(w) {
  const other = await payment(w, { amountOs: OTHER_AMOUNT_OS });
  assert.equal((await pay(w, other)).result, 200);
  assert.deepEqual(w.node.broadcasts, [other.hash]);
}

test('a payment cancelled while the buyer is still asked to approve it is refused before anything is signed', async t => {
  let cancelling = true;
  const answers = [];
  const w = await spiedWorld(t, { sessionOptions: { approve: async () => {
    if (cancelling) answers.push(await w.session.transport.cancelNativeTransfer({ address: w.session.wallet.getPublicAccount().address, operationId: 'TEST-purchase', payload: w.request.params[0], unissued: async () => true }));
    return true;
  } } });
  const refused = await w.send();
  assert.deepEqual(answers, [{ cancelled: true, claimed: null }]);
  assert.deepEqual([w.signsInsideSign, w.node.confirms.length, w.node.broadcasts.length], [0, 0, 0], 'nothing was signed, confirmed or sent');
  assert.deepEqual([refused.success, refused.error?.code], [false, 'payment_cancelled']);
  assert.equal(await w.lane(), undefined, 'no transfer holds the lane');
  cancelling = false;
  const { from, timestamp } = w.request.params[0].content;
  const other = await w.session.wallet.request({ method: 'sendTransaction', params: [buildNativeTransferPayload({ from, to: PAYEE, amountOs: OTHER_AMOUNT_OS, nonce: 1, timestamp, encoding: 'os-string' })] });
  assert.equal(other.success, true, JSON.stringify(other));
  assert.deepEqual([w.signsInsideSign, w.node.broadcasts.map(tx => tx.content.amount)], [1, [OTHER_AMOUNT_OS]]);
});

test('a payment cancelled while its signature lease is being acquired gets no lease', async t => {
  const w = await openWorld(t), tx = await payment(w), binding = await w.bind(), name = await nameOf(tx);
  // The lease request takes the wallet's connection only after its first look at the cancellations; it is held there.
  const acquiring = new Promise(resolve => { w.fence.onAcquire = () => { w.fence.onAcquire = null; resolve(w.gate.hold()); }; });
  const requested = w.signature(binding, w.address, name).then(() => 'granted', error => error.code);
  const held = await acquiring;
  assert.deepEqual(await cancel(w, tx), { cancelled: true, claimed: null });
  held.release();
  assert.equal(await requested, 'payment_cancelled');
  assert.equal(w.fence.acquired, w.fence.released, 'the connection is free again');
  await assert.rejects(w.confirm(tx), { code: 'network_binding_required' });
  assert.deepEqual(sent(w), { confirms: 0, broadcasts: [] });
  await assertOnlyAnotherPaymentIsSent(w);
});

for (const [what, copy, restarts] of [
  ['the prepared payment', COPIES['the prepared payment'], false],
  ['the prepared payment after a restart', COPIES['the prepared payment'], true],
  ...Object.entries(COPIES).slice(1).map(([name, make]) => [name, make, false]),
]) {
  for (const named of [true, false]) {
    test(`a cancelled payment is refused ${named ? 'at its lease' : 'before the node is asked to confirm it'} when the wallet signs ${what} and ${named ? 'names it' : 'names no transfer'}`, async t => {
      const w = await openWorld(t), original = await payment(w), tx = await copy(w, original);
      assert.deepEqual(await cancel(w, original), { cancelled: true, claimed: null });
      if (restarts) await w.restart({}, w.options);
      if (named) await assert.rejects(lease(w, tx), REFUSED);
      else {
        const { leaseId } = await lease(w);
        await assert.rejects(w.confirm(tx), REFUSED);
        await assert.rejects(w.prepareBroadcast(leaseId, tx.hash), { code: 'native_confirmation_required' });
        await w.release(leaseId);
      }
      assert.equal(await refusalOf(w, tx), named ? 'signature' : 'confirmTx');
      assert.deepEqual(sent(w), { confirms: 0, broadcasts: [] });
      assert.deepEqual(await issuedRows(w), []);
      await assertOnlyAnotherPaymentIsSent(w);
    });
  }
}

for (const [what, copy] of Object.entries(COPIES)) {
  for (const gate of ['pre-broadcast', 'broadcast']) {
    test(`after ${what} was confirmed, a cancellation kept ${gate === 'broadcast' ? 'just before the broadcast' : 'before the wallet asks to broadcast'} stops it, then and after a restart`, async t => {
      const w = await openWorld(t), original = await payment(w), tx = await copy(w, original);
      const { leaseId } = await lease(w, tx), confirmation = await w.confirm(tx);
      if (gate === 'broadcast') await w.prepareBroadcast(leaseId, tx.hash);
      assert.deepEqual(await cancel(w, original), { cancelled: false, claimed: 'signature-lease' }, 'a confirmed payment is not reported cancelled while its lease runs');
      // Covers a clock that steps back: it runs ahead of the lease while the cancellation is kept, then is set right.
      w.skewMs = LEASE_OVER_MS;
      assert.deepEqual(await cancel(w, original), { cancelled: true, claimed: null });
      w.skewMs = 0;
      if (gate === 'pre-broadcast') await assert.rejects(w.prepareBroadcast(leaseId, tx.hash), REFUSED);
      await assert.rejects(w.broadcast(confirmation), gate === 'broadcast' ? REFUSED : { code: 'native_confirmation_required' });
      assert.equal(await refusalOf(w, tx), gate);
      assert.deepEqual(await issuedRows(w), [], 'no transfer was claimed for sending');
      await w.release(leaseId);
      for (const restart of [false, true]) {
        if (restart) await w.restart({}, w.options);
        await assert.rejects(lease(w, tx), REFUSED);
        const unnamed = await lease(w);
        await assert.rejects(w.confirm(tx), REFUSED);
        await w.release(unnamed.leaseId);
      }
      assert.deepEqual(sent(w), { confirms: 1, broadcasts: [] });
      await assertOnlyAnotherPaymentIsSent(w);
    });
  }
}

const withContent = (tx, change) => ({ content: { ...structuredClone(tx.content), ...change } });
for (const [what, bad, extra = {}] of [
  ['a payload from another wallet', tx => withContent(tx, { from: OTHER_WALLET, from_ed25519_address: OTHER_WALLET })],
  ['a storage write', tx => withContent(tx, { type: 'storageProgram' })],
  ['an amount of 1.5', tx => withContent(tx, { amount: 1.5, data: ['native', { nativeOperation: 'send', args: [PAYEE, 1.5] }] })],
  ['a payload with no time', tx => withContent(tx, { timestamp: undefined })],
  ['a payload with time 0', tx => withContent(tx, { timestamp: 0 })],
  ['no purchase', tx => tx, { operationId: '' }],
  ['another payer', tx => tx, { address: OTHER_WALLET }],
]) {
  test(`a cancellation that names ${what} is refused and nothing is recorded`, async t => {
    const w = await openWorld(t), tx = await payment(w), before = await w.journalEntries();
    let asked = 0;
    const unissued = async () => { asked += 1; return true; };
    await assert.rejects(cancel(w, bad(tx), { unissued, ...extra }), { code: 'invalid_params' });
    assert.equal(asked, 0);
    assert.deepEqual(await w.journalEntries(), before);
    assert.equal((await pay(w, tx)).result, 200, 'the payment itself is not cancelled');
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
  });
}
