import test from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapOutcomeOf, heldContextMembers, refusalAnswer } from '../src/dacs/bootstrap-outcome.mjs';
import { cutText } from '../src/util/text.mjs';

test('ordinary context refusals keep the seller code and bounded text, two-sided ones filter them', () => {
  const cause = 'seller response '.repeat(24);
  const error = { answerClass: 'definite', code: 'seller_2', status: 422, message: 'refused', cause };
  const ordinary = refusalAnswer(error);
  assert.equal(ordinary.cause, cutText(cause, 240));
  assert.deepEqual(heldContextMembers(error), { code: error.code, status: 422, cause: ordinary.cause });
  assert.equal(bootstrapOutcomeOf(ordinary).code, error.code);
  assert.equal(Object.hasOwn(refusalAnswer(error, true), 'cause'), false);
  assert.deepEqual(heldContextMembers(error, true), { code: 'seller_refusal_invalid', status: 422, cause: 'seller_refusal_invalid' });
});

import { agreementChallengeScope, contextWireScope, resolveAgreementContext,
  captureAuthenticatedAgreementContextAnswer } from '../src/dacs/agreement-context-consumer.mjs';

test('fixed context scope keeps the original ordinary fields and the two-sided shape checks', () => {
  const operation = { terms: { buyer: {}, protocol: {}, seller: {}, listing: {}, price: null } };
  const input = { operation, buyer: 'buyer', generatedAt: 1.5 };
  const scope = agreementChallengeScope(input);
  assert.equal(scope.generatedAt, 1.5);
  assert.equal(scope.price, null);
  const local = { ...scope, account: 'account', operation: 'order', buyerBundleHash: 'TEST', extra: true };
  assert.deepEqual(contextWireScope(local), { ...scope, buyerBundleHash: 'TEST' });
  assert.throws(() => contextWireScope(local, 'fixed', true), TypeError);
  operation.terms.protocol.partyCheck = 'two-sided';
  assert.throws(() => agreementChallengeScope(input), TypeError);
});

test('ordinary scope construction propagates errors while a two-sided failure is held', async () => {
  const wallet = '0x' + 'a'.repeat(64);
  const operation = { terms: { buyer: { wallet }, protocol: {}, seller: {} } };
  const context = { operation, buyerBundle: { presentedBy: 'did:demos:agent:' + wallet.slice(2) } };
  const provider = { resolve: () => assert.fail('invalid scope reached provider') };
  await assert.rejects(resolveAgreementContext(provider, context), TypeError);
  assert.throws(() => captureAuthenticatedAgreementContextAnswer({}, context), TypeError);
  operation.terms.protocol.partyCheck = 'two-sided';
  const held = { disposition: 'rejected', reason: 'CONTEXT_SCOPE_MISMATCH: invalid purchase terms' };
  assert.deepEqual(await resolveAgreementContext(provider, context), held);
  assert.deepEqual(captureAuthenticatedAgreementContextAnswer({}, context), held);
});
