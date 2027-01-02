// Checks negotiatedPurchase.commit against a real seller-minted range capability
// (produced by sellerCapabilityStore.mintCapability, not a hand-built copy).
import assert from 'node:assert/strict';
import test from 'node:test';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { generatedAt, feeLimits, projection, snapshot } = await import('./helpers/rfq-buyer.mjs');
const { approvalDigest } = await import('../src/dacs/rfq-approval.mjs');
const { chain, prepared: plainPrepared, sellerAnswer } = await import('./helpers/negotiation-purchase.mjs');
const { commandExpectation, delegatedCommandBody, pendingHandoffEntry } = await import('../src/dacs/delegated-commands.mjs');
const { negotiatedPurchase } = await import('../src/dacs/rfq-purchase.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();
const prepared = (t, options) => plainPrepared(t, { ...options, talk });

function makeHost(row, p) {
  const answer = sellerAnswer(row);
  let body;
  return {
    feeLimits,
    now: () => generatedAt + 3000,
    authorized: () => true,
    talkAllowed: () => true,
    running: () => true,
    holder: { withOperation: () => false },
    withOperation: (_, run) => run({ holder: { get: () => row } }),
    binding: { profile: { chainIdentity: chain } },
    reader: Object.assign(() => 'valid', { chainIdentity: chain }),
    projectedCommitmentReceiptTime: () => answer.receipt.blockRef.timestamp,
    admitCommand(_, path, payload, { patch }) {
      body = delegatedCommandBody(p, 'req-1', path, payload);
      Object.assign(p, patch(body.requestId));
      p.delegatedCommandHandoffs = { [body.requestId]: pendingHandoffEntry(p, body) };
    },
    reconcile: () => false,
    async runCommand(_, id, _timeout, allowed) {
      await allowed();
      const { request } = commandExpectation(p, body);
      Object.assign(p.delegatedCommandHandoffs[id], { stage: 'answered', answer: { request, result: { answer } } });
    },
    verifyAnswer: (_, { request }, entry) => request.path === entry.answer.request.path,
    save(_, patch, status) {
      row.status = status;
      Object.assign(p, patch);
      return true;
    },
  };
}

async function adoptedRow(t) {
  const w = prepared(t);
  assert.equal((await w.project(projection)).ok, true);
  return { w, row: w.read() };
}

test('Seller-minted two-sided range capability is accepted, including when sessionBegin.scope carries route', async t => {
  const { w, row } = await adoptedRow(t);
  const p = row.state.protocol;
  assert.deepEqual(Object.keys(p.sessionCommandCapability.scope).sort(), [
    'agreementHash', 'allowedRoutes', 'buyer', 'contextScopeHash', 'delegationHash',
    'expiresAt', 'generation', 'identityPresentationHash', 'jobId', 'listingPin', 'seller',
  ]);
  assert.equal(p.sessionCommandCapability.scope.allowedRoutes.includes(DACS_SELLER_HTTP_PATHS.entry), true);
  assert.equal(p.sessionCommandCapability.scope.allowedRoutes.includes(DACS_SELLER_HTTP_PATHS.proposals), false);
  assert.equal(p.sessionCommandCapability.scope.allowedRoutes.includes(DACS_SELLER_HTTP_PATHS.commitmentSignature), false);

  // Real protocol-purchases.mjs stores route: DACS_SELLER_SESSION_PATHS.begin on sessionBegin.scope.
  p.sessionBegin.scope.route = DACS_SELLER_SESSION_PATHS.begin;
  const result = await negotiatedPurchase(makeHost(row, p)).commit(w.operation);
  assert.equal(result.ok, true, result.code);
});

test('delegationHash matches when seller hashed the hex form of the same 64-byte signature', async t => {
  const { w, row } = await adoptedRow(t);
  const p = row.state.protocol;
  const hexSig = '0x' + Buffer.from(p.sessionDelegation.signature, 'base64url').toString('hex');
  p.sessionDelegation.signature = hexSig;
  snapshot(row).signedRev = approvalDigest(p.sessionDelegation);
  const result = await negotiatedPurchase(makeHost(row, p)).commit(w.operation);
  assert.equal(result.ok, true, result.code);
});

test('Capability scope rejects unknown fields, missing fields, mismatched shared fields, bad routes, and bad hashes', async t => {
  const cases = {
    'extra field': p => { p.sessionCommandCapability.scope.extra = true; },
    'begin route echoed on capability scope': p => { p.sessionCommandCapability.scope.route = DACS_SELLER_SESSION_PATHS.begin; },
    'legacy scope without seller-added fields': p => {
      delete p.sessionCommandCapability.scope.allowedRoutes;
      delete p.sessionCommandCapability.scope.delegationHash;
      delete p.sessionCommandCapability.scope.identityPresentationHash;
    },
    'missing allowedRoutes': p => { delete p.sessionCommandCapability.scope.allowedRoutes; },
    'missing delegationHash': p => { delete p.sessionCommandCapability.scope.delegationHash; },
    'missing identityPresentationHash': p => { delete p.sessionCommandCapability.scope.identityPresentationHash; },
    'allowedRoutes adds proposals': p => { p.sessionCommandCapability.scope.allowedRoutes.push(DACS_SELLER_HTTP_PATHS.proposals); },
    'allowedRoutes adds commitmentSignature': p => { p.sessionCommandCapability.scope.allowedRoutes.push(DACS_SELLER_HTTP_PATHS.commitmentSignature); },
    'allowedRoutes drops context': p => { p.sessionCommandCapability.scope.allowedRoutes.pop(); },
    'allowedRoutes duplicates entry': p => { p.sessionCommandCapability.scope.allowedRoutes[1] = p.sessionCommandCapability.scope.allowedRoutes[0]; },
    'allowedRoutes reordered': p => { p.sessionCommandCapability.scope.allowedRoutes.reverse(); },
    'allowedRoutes not an array': p => { p.sessionCommandCapability.scope.allowedRoutes = {}; },
    'wrong delegationHash': p => { p.sessionCommandCapability.scope.delegationHash = '0'.repeat(64); },
    'changed delegation payload': p => { p.sessionDelegation.payload.extra = 1; },
    'changed delegation signature': p => { p.sessionDelegation.signature = Buffer.alloc(64, 9).toString('base64url'); },
    'extra field on sessionDelegation': p => { p.sessionDelegation.identityRefusal = { status: 409 }; },
    'invalid delegation signature encoding': p => { p.sessionDelegation.signature = 'fixture'; },
    'wrong identityPresentationHash': p => { p.sessionCommandCapability.scope.identityPresentationHash = '1'.repeat(64); },
    'changed buyerBundle': p => { p.buyerBundle.presentedAt += 1; },
    'missing buyerBundle': p => { delete p.buyerBundle; },
    'changed shared contextScopeHash': p => { p.sessionCommandCapability.scope.contextScopeHash = '2'.repeat(64); },
    'changed shared agreementHash': p => { p.sessionCommandCapability.scope.agreementHash = '3'.repeat(64); },
    'changed shared generation': p => { p.sessionCommandCapability.scope.generation += 1; },
    'unknown field on begin scope': p => { p.sessionBegin.scope.extra = true; },
    'missing shared field on begin scope': p => { delete p.sessionBegin.scope.agreementHash; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const { w, row } = await adoptedRow(t);
    const p = row.state.protocol;
    mutate(p);
    const result = await negotiatedPurchase(makeHost(row, p)).commit(w.operation);
    assert.deepEqual(result, { ok: false, code: 'changed' }, name);
  }
});
