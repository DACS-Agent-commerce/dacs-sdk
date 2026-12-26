// What the buyer reads, and what is saved, of a purchase that this program holds after its payment: a paid one is said to be paid and held,
// with the reason and not to pay again; of one that was only handed out it is said that the payment may have been sent.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';

const { committedPurchase, outcomeOf, paidReportLost, protocolOf, recheck, viewOf } = await import('./helpers/paid-access-world.mjs');
const { withOwnKeyObject } = await import('../../dacs-seller/test/helpers/agent-signing.mjs');
const { assertReceiptHeld } = await import('./helpers/paid-receipt-steps.mjs');

const held = (why) => `paid, delivery not confirmed yet; do not pay again (held: ${why})`;
const POINTED = held('the last check failed for the reason in lastAttempt; ask again later');
const lastCode = (b, p) => b.events(p.id).filter(({ type }) => type === 'protocol_native-evidence').at(-1).data.code;
const closed = (code) => () => ({ current: false, code });
const otherPair = (answer) => { const signedDelegation = { ...answer.signedDelegation, signature: 'different' }; return { ...answer, signedDelegation, rev: sha256Hex(canonicalize(signedDelegation)) }; };

// Each code of the approval check that needs no other time: what the approval reader answers, and the reason in plain words.
const APPROVALS = {
  approval_missing: [closed('approval_missing'), 'no approval of it is saved here'],
  approval_withdrawn: [closed('approval_withdrawn'), 'its approval was withdrawn'],
  approval_terminal: [closed('approval_terminal'), 'its approval is closed'],
  approval_unreadable: [() => null, 'its approval could not be read; ask again later'],
  approval_scope_changed: [(answer) => ({ ...answer, buyer: 'other' }), 'this program does not have the values of its approval, or they were not saved: buyer, amount, wallet journal, network, seller connection, fee limits'],
  approval_revision_changed: [otherPair, 'its saved approval is not the one the wallet signed'],
  approval_deadline_changed: [(answer) => ({ ...answer, currentDeadline: answer.currentDeadline + 1 }), 'the end of its approval is not the saved one'],
};

test('a paid purchase that its approval holds says that it is paid and held, why, and not to pay again', async (t) => {
  const { b, p, minute } = await paidReportLost(t, { approved: 8, paid: 9 }), { transfer } = protocolOf(b, p);
  // The code, the text saved with the last check and the text the buyer reads, also after a restart. `lookups` is what leaves: nothing but a lookup.
  const isHeld = async (code, why, label, lookups = 0) => {
    const sent = b.commandSends().length;
    await recheck(b, p);
    assert.deepEqual([lastCode(b, p), protocolOf(b, p).attempts.at(-1).reason, viewOf(b, p).next], [code, held(why), held(why)], label);
    b.restart();
    assert.deepEqual([viewOf(b, p).next, b.stored(p.id).status, b.commandSends().length - sent], [held(why), 'settled_verified', lookups], label);
  };
  for (const at of [10, 31]) {
    minute(at);
    for (const [code, [change, why]] of Object.entries(APPROVALS)) {
      b.control.change = (_method, _id, answer) => change(answer);
      await isHeld(code, why, `${code} at minute ${at}`);
    }
  }
  const [change, why] = APPROVALS.approval_withdrawn;
  b.control.change = change;
  b.seedProtocol(p.id, { transfer: { ...transfer, includedAt: b.now() } });
  await isHeld('approval_withdrawn', why, 'a payment whose block came after the end');
  b.control.change = null;
  b.seedProtocol(p.id, { transfer: null });
  await isHeld('session_key_expired', 'its approval or seller session has ended', 'no saved transfer after the end', 1);
  b.seedProtocol(p.id, { transfer });
  await recheck(b, p);
  assertReceiptHeld(b, p);
});

test('a paid purchase that is held before the seller is asked says so too, and the buyer is pointed to a reason that may hold words of the node', async (t) => {
  const { b, p } = await paidReportLost(t, { approved: 8, paid: 9 }), sent = b.commandSends().length, { sessionCommandCapability } = protocolOf(b, p), { script } = b.native.node;
  const isHeld = async (code, why, next) => {
    await recheck(b, p);
    const { reason } = protocolOf(b, p).attempts.at(-1), view = viewOf(b, p);
    assert.deepEqual([lastCode(b, p), reason, view.lastAttempt.reason, view.next, b.commandSends().length], [code, held(why), reason, next, sent]);
  };
  b.seedProtocol(p.id, { sessionCommandCapability: null });
  await isHeld('invalid_state', 'this purchase has no saved seller capability', POINTED);
  b.seedProtocol(p.id, { sessionCommandCapability });
  script.programRead = () => null;
  const commitment = 'the commitment of the seller does not read back from the chain as it was saved; ask again later';
  await isHeld('commitment_unverified', commitment, held(commitment));
  b.restart();
  await isHeld('agreement_unverified', 'fresh native Agreement/projection readback did not verify', POINTED);
  script.programRead = null;
  await recheck(b, p);
  assertReceiptHeld(b, p);
});

test('a paid purchase whose approval holds the buyer\'s own resume of a withheld payment is refused with the same text', async (t) => {
  const { b, p, minute } = await committedPurchase(t, { world: { sendControl: { capabilities: withOwnKeyObject } } });
  minute(3);
  await b.handOff(p);
  b.approval.script.push('refuse');
  await outcomeOf(() => p.call('reportWalletResult', { txHash: b.buyerPays(p) }));
  const { sellerSuspension } = protocolOf(b, p), sent = b.commandSends().length;
  b.control.change = closed('approval_withdrawn');
  await assert.rejects(p.call('protocolRecheck', { resumeSuspensionId: sellerSuspension.id }), { code: 'approval_withdrawn', message: held('its approval was withdrawn') });
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).sellerSuspension, b.commandSends().length], ['settled_verified', sellerSuspension, sent]);
});

test('a purchase whose payment was handed out and not verified says that it may have been sent when its network is not this program\'s', async (t) => {
  const { b, p, minute } = await committedPurchase(t), { script } = b.native.node, sent = b.commandSends().length;
  minute(3);
  await b.handOff(p);
  script.transferRead = () => { throw new Error('TEST the node does not answer'); };
  const txHash = b.buyerPays(p);
  await outcomeOf(() => p.call('reportWalletResult', { txHash }));
  const { status, terms } = b.stored(p.id), other = { ...terms, domain: { ...terms.domain, chainIdentity: 'f'.repeat(64) } };
  assert.equal(status, 'broadcast_reported');
  b.writeStore('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?', JSON.stringify(other), contentHash(other), p.id);
  await assert.rejects(p.call('prepareHandoff'), { code: 'network_identity_mismatch',
    message: 'these terms do not carry the exact source capability binding; this payment was already handed out and may have been sent: do not pay again' });
  assert.deepEqual([b.stored(p.id).status, b.commandSends().length], [status, sent]);
});
