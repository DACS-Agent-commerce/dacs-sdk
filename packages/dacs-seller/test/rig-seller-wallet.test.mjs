// The seller's Node wallet made under a network profile: every member that asks, signs or sends refuses once that profile has ended or
// another one, or none, is selected. An own-network node on this machine, no other network, no funds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sellerWalletWorld, settlingApproval } from './helpers/seller-node-wallet-world.mjs';
const { ownNetwork } = await import('../../dacs-client/test/helpers/own-network.mjs');
const guard = await import('../src/kit-operation-guard.mjs');

const SEND = { method: 'sendTransaction', params: [{}] };
// Each member that asks, signs or sends, called with input no wallet accepts.
const effects = wallet => {
  const view = wallet.walletFactory();
  return {
    request: () => view.request(SEND, { authorize: 'TEST-no-function' }),
    approveAhead: () => view.approveAhead(SEND), approveRecorded: () => view.approveRecorded({}), releaseRecordedUnsent: () => view.releaseRecordedUnsent({}),
    ...Object.fromEntries(['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast'].map(member => [`paymentEvidenceAdapter.${member}`, () => wallet.paymentEvidenceAdapter[member]({})])),
    ...Object.fromEntries(['register', 'registerListingSignedHeld', 'reopen'].map(member => [`withheldReopen.${member}`, () => wallet.withheldReopen[member]({})])),
  };
};
// A seller wallet of `own`, and its effect members with the kit's operation guard off, so a call the profile guard lets through is
// refused by the next check with another code.
async function profileWallet(t) {
  const own = await ownNetwork(t), approve = settlingApproval();
  const w = await own.run(() => sellerWalletWorld(t, { own, options: { approve } }));
  const members = own.run(() => effects(w.wallet));
  guard.setKitOperationGuardForTest('off');
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  for (const [name, call] of Object.entries(members)) {
    await assert.rejects(own.run(async () => call()), name === 'request' ? TypeError : { code: 'kit_operation_guard_off' }, `${name} under its own profile`);
  }
  const untouched = () => {
    assert.deepEqual([approve.accepted, approve.settled], [[], []], 'nobody was asked');
    assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], [0, 0], 'nothing was sent');
  };
  return { own, w, members, untouched };
}

test("under another profile, or under none, every effect member of the seller's wallet refuses before any other check", async t => {
  const { own, w, members, untouched } = await profileWallet(t), other = await ownNetwork(t), view = own.run(() => w.wallet.walletFactory());
  const message = () => view.request({ method: 'sign', params: ['TEST-message'] }, { authorize: 'TEST-no-function' });
  for (const [name, call] of Object.entries({ ...members, message })) {
    await assert.rejects(other.run(async () => call()), { code: 'network_profile_mismatch' }, name);
    await assert.rejects(async () => call(), { code: 'network_profile_mismatch' }, name);
  }
  untouched();
});

test("after its profile ended, every effect member of the seller's wallet refuses before any other check", async t => {
  const { own, members, untouched } = await profileWallet(t);
  await own.close();
  for (const [name, call] of Object.entries(members)) await assert.rejects(own.run(async () => call()), { code: 'rig_profile_invalid' }, name);
  untouched();
});
