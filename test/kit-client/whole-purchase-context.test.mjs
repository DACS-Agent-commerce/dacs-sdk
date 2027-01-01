import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptContext } from './whole-purchase-context.mjs';

// The service catches vet_signature_required and returns the pending operation.
// Its saved requestId, not the caller, selects the command to resume.
function pendingOrder(id) {
  const auth = { operationId: id, token: 'handoff-' + id };
  const context = { requestId: 'request-' + id };
  const operation = { terms: { protocol: { partyCheck: 'two-sided' } },
    state: { protocol: { contextAcceptance: context } } };
  const calls = [];
  let signed = false;
  const open = () => ({
    async agreementContextAccept(input) {
      assert.deepEqual(input, auth);
      calls.push('context');
      if (signed) context.resolved = { order: id };
      return { operation: structuredClone(operation) };
    },
    async vetStep({ signature, ...input }) {
      assert.deepEqual(input, auth);
      if (signature) {
        assert.equal(signature, 'signed-' + id);
        signed = true;
      }
      calls.push(signature ? 'submit' : 'ask');
      return { operation: structuredClone(operation), message: signed ? null : id };
    },
  });
  return { auth, context, calls, open };
}

test('resume the pending context after signing, including a restart and the next order', async () => {
  for (const id of ['one', 'two']) {
    const { auth, open, context, calls } = pendingOrder(id);
    const sign = async message => 'signed-' + message;
    await acceptContext(open(), auth, sign);
    assert.deepEqual(context.resolved, { order: id });
    assert.deepEqual(calls, ['context', 'ask', 'submit', 'context']);
    await acceptContext(open(), auth, assert.fail);
    assert.deepEqual(calls.slice(4), ['context', 'ask']);
  }
});

test('a different requestId after signing must not resume or supply this order’s records', async () => {
  const { open, auth, context, calls } = pendingOrder('first');
  await assert.rejects(acceptContext(open(), auth, async () => {
    context.requestId = 'request-other';
    return 'signed-first';
  }), { code: 'ERR_ASSERTION' });
  assert.deepEqual(calls, ['context', 'ask', 'submit']);
});

test('reopen after saving the signature and resume without asking the wallet again', async () => {
  const { open, auth, context, calls } = pendingOrder('restart');
  const service = open();
  const submit = service.vetStep;
  service.vetStep = async input => {
    const result = await submit(input);
    if (input.signature) throw new Error('interrupted');
    return result;
  };
  await assert.rejects(acceptContext(service, auth, async () => 'signed-restart'), /interrupted/);
  assert.equal(context.resolved, undefined);
  await acceptContext(open(), auth, assert.fail);
  assert.deepEqual(context.resolved, { order: 'restart' });
  assert.deepEqual(calls, ['context', 'ask', 'submit', 'context', 'ask']);
});
