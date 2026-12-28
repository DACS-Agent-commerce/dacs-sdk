import assert from 'node:assert/strict';
import { test } from 'node:test';
import { purchaseNext } from '../src/purchases.mjs';
import { protocolStageHelp, protocolView, STAGE_HELP } from '../src/dacs/protocol-purchases.mjs';
import { NATIVE_AGREEMENT_PAYMENT } from '../src/dacs/native-agreement-payment-consumer.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
for (const sourceBound of [true,false]) for (const stage of ['agreement-signing','agreement-anchored','seller-committed','payment-observed','native-payment-evidence-held']) test(`native ${stage} help, source binding ${sourceBound}`,()=>{
  const op={terms:{protocol:{profile:'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',nativePayment:NATIVE_AGREEMENT_PAYMENT,sellerAgreementProjection:'public-signed-create',nativePaymentEvidence:NATIVE_PAYMENT_EVIDENCE,...(sourceBound?{transportBinding:{source:'devnet-agreement-transport/v1'}}:{})}},state:{protocol:{stage,...(stage==='native-payment-evidence-held'?{nativeEvidence:{status:'held'}}:{})}}};
  const help=protocolStageHelp(op);
  assert.equal(typeof help,'string');assert.doesNotMatch(help,/simulat|fixture/i);
  assert.match(help,/source.pin|source-pinned/i);
});

for (const sourceBound of [true,false]) test(`a claimed Agreement CREATE is described as only read back, and the way to free the wallet is named, source binding ${sourceBound}`,()=>{
  const helpFor=protocol=>protocolStageHelp({status:'agreement_pending',terms:{protocol:{profile:'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',nativePayment:NATIVE_AGREEMENT_PAYMENT,...(sourceBound?{transportBinding:{source:'devnet-agreement-transport/v1'}}:{})}},state:{protocol:{stage:'agreement-signing',...protocol}}});
  const claimed=helpFor({walletAnchorClaimed:true});
  assert.doesNotMatch(claimed,/^Sign |approve its exact/);
  assert.match(claimed,/only read back/);assert.match(claimed,/cancel this purchase and then re-check it/);assert.match(claimed,/frees your wallet once the CREATE is found on the chain/);
  assert.match(claimed,/source-pinned/);assert.match(claimed,/Nothing is paid/);
  for(const protocol of [{},{walletAnchorClaimed:undefined}])assert.match(helpFor(protocol),/^Sign .* approve its exact/);
  assert.notEqual(helpFor({walletAnchorClaimed:true,stage:'agreement-anchored'}),claimed);
});

test('Agreement CREATE guidance distinguishes readback, retirement and a recorded unsent request', () => {
  const operation = (status, changes = {}) => ({ status, terms: { protocol: {} },
    state: { protocol: { stage: 'agreement-signing', walletAnchorClaimed: true, walletAnchor: {}, ...changes } } });
  for (const help of [protocolStageHelp, purchaseNext]) {
    assert.match(help(operation('agreement_pending')), /never signed.*retireUnsentAgreementPlan/);
    for (const status of ['cancelled', 'expired', 'agreement_rejected']) {
      const ended = help(operation(status));
      assert.match(ended, /ended.*re-check.*never signed.*retireUnsentAgreementPlan/);
      assert.doesNotMatch(ended, /cancel this purchase|^Sign /i);
      const unsent = help(operation(status, { walletAnchor: null }));
      assert.match(unsent, /CREATE request is closed.*retireUnsentAgreementPlan/);
      assert.doesNotMatch(unsent, /not signed|never signed/);
      assert.doesNotMatch(unsent, /cancel this purchase|found on the chain|^Sign /i);
      assert.match(help(operation(status, { walletAnchorReceipt: {} })), /was read back/);
    }
    assert.doesNotMatch(help(operation('expired', { walletAnchorClaimed: false })), /^Sign /);
  }
});

test('an ended purchase with a CREATE claim gives conditional wallet release advice', () => {
  for (const [status, stage] of [['cancelled', 'agreement-signing'], ['agreement_rejected', 'agreement-rejected']]) {
    const operation = { status, terms: { protocol: {} }, state: { protocol: { stage, walletAnchorClaimed: true, walletAnchor: {} } } };
    for (const help of [protocolStageHelp, purchaseNext]) {
      assert.match(help(operation), /If the wallet is still held, it is freed only when those checks succeed\.$/);
    }
  }
});

test('a purchase ended before CREATE intent points to a new purchase', () => {
  for (const status of ['cancelled', 'expired']) {
    const protocol = { stage: 'agreement-signing' };
    const operation = { status, terms: { protocol: {} }, state: { protocol } };
    for (const help of [protocolStageHelp, purchaseNext]) {
      assert.equal(help(operation), 'This purchase has ended. Nothing was paid. Prepare a new purchase if you still want it.');
    }
    protocol.walletAnchor = {};
    assert.match(purchaseNext(operation), /retireUnsentAgreementPlan/);
  }
});

test('read-back CREATE guidance distinguishes the seller payment from wallet charges', () => {
  for (const saved of [{ walletAnchorReceipt: {} }, { agreement: {} }]) {
    const operation = { status: 'agreement_rejected', terms: { protocol: {} },
      state: { protocol: { stage: 'agreement-rejected', walletAnchorClaimed: true, ...saved } } };
    for (const help of [protocolStageHelp, purchaseNext]) {
      assert.match(help(operation), /Nothing was paid to the seller\. The Agreement CREATE was read back\./);
    }
  }
});

test('a suspended pending Agreement shows how to resume even with retained payment evidence', () => {
  const protocol = { stage: 'agreement-signing', paymentEvidence: { retained: true } };
  const operation = { status: 'agreement_pending', terms: { protocol: {} }, state: { protocol } };
  assert.match(purchaseNext(operation), /may have been sent.*do not pay again/);
  protocol.sellerSuspension = { id: 'TEST-stop', cause: 'seller_stopped' };
  assert.equal(purchaseNext(operation), STAGE_HELP.suspended);
  assert.equal(protocolView(operation).next, STAGE_HELP.suspended);
  assert.match(STAGE_HELP.suspended, /protocolRecheck.*resumeSuspensionId.*do not pay again/i);
  assert.match(purchaseNext({ ...operation, status: 'cancelled' }), /may have been sent.*do not pay again/);
});

test('an ended Agreement shows its saved failure or payment handoff before retirement advice', () => {
  const operation = { status: 'expired', terms: { protocol: {} }, state: { protocol: {
    stage: 'agreement-signing', sessionBegin: { scope: {} }, walletAnchorClaimed: true, walletAnchorFailure: { blockNumber: 7 },
  } } };
  for (const help of [protocolStageHelp, purchaseNext]) {
    const protocol = operation.state.protocol;
    assert.match(help(operation), /CREATE failed in block 7/);
    protocol.nativePaymentLaneIssued = true;
    assert.match(help(operation), /may have been sent.*do not pay again/);
    assert.doesNotMatch(help(operation), /nothing was paid|never signed|not signed/i);
    delete protocol.nativePaymentLaneIssued;
  }
});

test('completed stage help describes source observations',()=>{
 assert.doesNotMatch(STAGE_HELP.completed,/fixture|simulated/i);assert.match(STAGE_HELP.completed,/source-pinned/);
});
for(const sourceBound of [false,true])test(`native result limits describe source transport, binding ${sourceBound}`,()=>{
 const op={status:'settled_verified',terms:{protocol:{profile:'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',nativePayment:NATIVE_AGREEMENT_PAYMENT,sellerAgreementProjection:'public-signed-create',nativePaymentEvidence:NATIVE_PAYMENT_EVIDENCE,...(sourceBound?{transportBinding:{source:'devnet-agreement-transport/v1'}}:{})}},state:{protocol:{stage:'payment-evidenced'}}};
 const view=protocolView(op);
 assert.doesNotMatch(view.limits.payment,/fixture|simulated/i);if(!sourceBound)assert.match(view.limits.payment,/source/);
 assert.doesNotMatch(view.limits.substrate,/fixture|simulated/i);
 assert.doesNotMatch(view.limits.wallet,/fixture|simulated/i);
});

test('ended purchases use the saved Agreement outcome and payment handoff in both views', () => {
  for (const [status, stage] of [['terms_changed', 'agreement-signing'], ['cancelled', 'agreement-rejected'], ['expired', 'agreement-rejected']]) {
    const protocol = { stage, walletAnchorClaimed: true, walletAnchor: null };
    const operation = { status, terms: { protocol: {} }, state: { protocol } };
    for (const [saved, text] of [[{}, /CREATE request is closed/], [{ walletAnchorReceipt: {} }, /was read back/],
      [{ nativePaymentLaneIssued: true }, /may have been sent.*do not pay again/]]) {
      Object.assign(protocol, saved);
      assert.match(purchaseNext(operation), text);
      assert.equal(purchaseNext(operation), protocolStageHelp(operation));
    }
  }
});
