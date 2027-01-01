import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from './helpers/completed-purchase-world.mjs';

const { driveCompletedPublicPurchase: drive } = await import('../src/index.mjs');

// The third wallet request is the identity prompt: begin proof, delegation, identity.
function decliningIdentity(w, answer) {
  let asked = 0;
  return { ...w.inputs, wallet: { ...w.inputs.wallet, async request(request, options) {
    if (request.method === 'sign' && ++asked === 3) return answer();
    return w.inputs.wallet.request(request, options);
  } } };
}

const unanswered = {
  'declined': async w => {
    await assert.rejects(drive(decliningIdentity(w, () => ({ success: false, error: 'declined' }))), { code: 'bad_signature' });
  },
  'wallet closed': async w => {
    await assert.rejects(drive(decliningIdentity(w, () => { throw new Error('TEST wallet closed'); })), /TEST wallet closed/);
  },
  'stopped before the prompt': async w => {
    w.pause('agreementDelegation');
    await assert.rejects(drive(w.inputs), { code: 'interrupted' });
  },
};

for (const [name, leaveOpen] of Object.entries(unanswered)) {
  test(`an ordinary purchase asks again for an unanswered identity signature and pays once: ${name}`, async t => {
    const w = await openWorld(t);
    await leaveOpen(w);
    const saved = w.snapshot();
    assert.ok(saved.protocol.identity && saved.protocol.challenge);
    assert.equal(saved.protocol.buyerBundle, undefined);
    assert.equal(w.events.signatures.length, 2);
    await w.reopen();
    const result = await drive(w.inputs);
    w.checkResume(saved);
    assert.equal(result.jobId, w.operation().terms.protocol.jobId);
    assert.equal(w.operation().status, 'settled_verified');
    assert.equal(w.events.signatures.length, 5);
    assert.equal(w.counts().payments, 1);
  });
}

test('a two-sided order still refuses an unanswered identity signature and asks nobody', async t => {
  const w = await openWorld(t);
  await unanswered.declined(w);
  await w.reopen();
  // Only the driver's view of the order is two-sided; the refusal comes before any other service step.
  const service = w.inputs.purchaseService;
  const asTwoSided = operation => {
    const view = structuredClone(operation);
    view.terms.protocol.partyCheck = 'two-sided';
    return view;
  };
  const purchaseService = { ...service,
    prepare: async (...args) => {
      const answer = await service.prepare(...args);
      return { ...answer, operation: asTwoSided(answer.operation) };
    },
    portalOperation: async (...args) => asTwoSided(await service.portalOperation(...args)) };
  const before = w.counts(), sent = w.events.sent.length, calls = w.events.calls.length;
  await assert.rejects(drive({ ...w.inputs, purchaseService }), { code: 'identity_signature_unknown' });
  assert.deepEqual(w.counts(), before);
  assert.equal(w.events.sent.length, sent);
  assert.deepEqual(w.events.calls.slice(calls), ['prepare', 'portalOperation']);
});

// Exercise only the next public driver step. No wallet signature or seller connection is needed.
function resumed(paired, status, protocol) {
  const accountId = 'TEST-owner', address = '0x' + 'a'.repeat(64), sellerOrigin = 'https://seller.example.invalid';
  const listing = { listingId: 'TEST', version: 1, contentHash: 'b'.repeat(64), seller: 'TEST-seller',
    endpoint: sellerOrigin, provenance: { test: true } };
  const chain = { network: 'testnet', pinnedIdentity: 'c'.repeat(64) };
  const operation = { id: 'TEST-order', accountId, status, state: { protocol },
    terms: { listing, network: chain.network, domain: { chainIdentity: chain.pinnedIdentity }, buyer: { wallet: address },
      seller: { claim: listing.seller }, protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
        agreementContext: 'dacs-chatgpt-plugin/operator-agreement-context/v1', ...(paired ? { partyCheck: 'two-sided' } : {}) } } };
  const unexpected = () => assert.fail('unexpected purchase step');
  const purchaseService = { prepare: async () => ({ operation }), portalOperation: async () => operation,
    portalEvidence: unexpected, agreementBeginRequest: unexpected, agreementBeginAccept: unexpected,
    agreementIdentity: unexpected, agreementDelegation: unexpected, agreementIdentityAccept: unexpected,
    agreementContextAccept: unexpected, agreementPlan: unexpected, agreementSubmit: unexpected,
    issueApprovalChallenge: unexpected, approve: unexpected, prepareHandoff: unexpected, nativePaymentLane: unexpected,
    reportWalletResult: unexpected, protocolRecheck: unexpected, verifyDeal: unexpected };
  const inputs = { accountId, chain, sellerOrigin, listing, purchaseService, handoffTokenFor: () => 'TEST',
    wallet: { getPublicAccount: () => ({ address }), request: unexpected }, authorizePaidSend: unexpected,
    protocolPurchases: { observeReportedPayment: unexpected, agreementContextCapabilityAvailable: true } };
  return { inputs, operation, purchaseService };
}

test('driver parity for a saved identity and expired challenge without a presentation', async () => {
  for (const paired of [false, true]) {
    const protocol = { sessionBegin: { claim: 'TEST', scope: {}, body: { scope: {} } },
      sessionDelegation: { signature: 'TEST' }, challenge: { sessionNonce: 'TEST', expiresAt: 1 }, identity: { message: 'saved' } };
    const { inputs } = resumed(paired, 'agreement_pending', protocol);
    const asked = [];
    inputs.wallet.request = ({ params }) => { asked.push(...params); return { success: false }; };
    await assert.rejects(drive(inputs), { code: paired ? 'identity_signature_unknown' : 'bad_signature' });
    assert.deepEqual(asked, paired ? [] : ['saved']);
    delete protocol.identity.message;
    await assert.rejects(drive(inputs), { code: paired ? 'identity_signature_unknown' : 'bad_signature' });
    assert.deepEqual(asked, paired ? [] : ['saved']);
  }
});

test('driver parity for a saved seller refusal with a numbered code and no status', async () => {
  const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
  for (const paired of [false, true]) {
    const expiresAt = 2_000_000_000_000, scope = { jobId: 'TEST', buyer: 'buyer', seller: 'seller', expiresAt };
    const protocol = { stage: 'agreement-anchored', sessionCommandCapability: { expiresAt },
      sessionBegin: { scope, approvalSnapshot: { purchaseId: 'TEST', buyer: scope.buyer, bindingDigest: 'a'.repeat(64),
        currentDeadline: expiresAt, originalDeadline: expiresAt, expiresAt, signedRev: null, approved: null } },
      planned: { draft: { parties: ['buyer', 'seller'].map(role => ({ role, vetRecordRef: { role } })) } },
      delegatedCommandHandoffs: { one: { ...scope, route: DACS_SELLER_HTTP_PATHS.commitments, refusal: { error: 'failed_2' } } } };
    const { inputs, operation, purchaseService } = resumed(paired, 'agreement_pending', protocol);
    operation.expiresAt = operation.terms.approvalExpiresAt = new Date(expiresAt).toISOString();
    const last = { at: new Date(expiresAt - 900_000).toISOString(), step: 'commitment' };
    purchaseService.protocolRecheck = () => {
      purchaseService.portalOperation = () => ({ ...operation, state: { protocol: { ...protocol, attempts: [last] } } });
    };
    await assert.rejects(drive(inputs), error => {
      assert.equal(error.code, 'commitment_required');
      assert.match(error.message, paired ? /answered with unknown status, which is final/ : /answered undefined failed_2, which is final/);
      if (paired) assert.equal(error.cause.code, 'seller_refusal_invalid');
      else assert.equal(error.cause, last);
      return true;
    });
  }
});

test('driver parity for pending delivery on a reported or verified payment', async () => {
  for (const paired of [false, true]) for (const status of ['broadcast_reported', 'settled_verified']) {
    const { inputs, operation, purchaseService } = resumed(paired, status, { stage: 'delivered-evidence-pending' });
    const calls = [];
    purchaseService.protocolRecheck = () => { calls.push('recheck'); return { operation }; };
    purchaseService.verifyDeal = () => { calls.push('verify'); return { operation }; };
    const reported = status === 'broadcast_reported';
    await assert.rejects(drive(inputs), { code: paired ? 'deliverable_unverified' : reported ? 'payment_unresolved' : 'payment_unverified' });
    assert.deepEqual(calls, paired ? [] : [reported ? 'recheck' : 'verify']);
  }
});
