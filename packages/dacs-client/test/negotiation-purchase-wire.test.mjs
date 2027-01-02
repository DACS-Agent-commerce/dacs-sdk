import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { contentHash } = await import('@kynesyslabs/dacs');
const { feeLimits, generatedAt, jobId, projection } = await import('./helpers/rfq-buyer.mjs');
const { chain, prepared: plainPrepared, sellerAnswer } = await import('./helpers/negotiation-purchase.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();
const prepared = (t, options) => plainPrepared(t, { ...options, talk });
const { negotiatedPurchase } = await import('../src/dacs/rfq-purchase.mjs');
const { commandExpectation, delegatedCommandBody, pendingHandoffEntry } = await import('../src/dacs/delegated-commands.mjs');

const double = registerHooks({ resolve(specifier, parent, next) {
  if (!parent.parentURL.endsWith('/commitment.js?public')) return next(specifier, parent);
  const method = { './profile.js': 'assertTp1Binding', './validate.js': 'verifyEd25519' }[specifier];
  if (!method) return next(specifier, parent);
  const source = 'export * from ' + JSON.stringify(next(specifier, parent).url) + '; export const ' + method + ' = () => true;';
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
} });
const { projectedCommitmentReceiptTime } = await import('../../../dist/wire/commitment.js?public').finally(() => double.deregister());

test('The public verifier admits the saved wire artifacts and authenticates a fresh receipt before a payment report', async t => {
  const w = prepared(t);
  const base = w.read();
  base.state.protocol.sessionCommandCapability.token = 'cap';
  w.replace(base);
  assert.equal((await w.project(projection)).ok, true);
  const row = w.read(), p = row.state.protocol;
  const answer = sellerAnswer(row), { record } = answer.commitment;
  record.finalityCommitmentVersion = '1';
  record.signature.value = Buffer.alloc(64, 3).toString('base64url');
  Object.assign(answer.receipt, { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-final',
    contentHash: contentHash(record), nonce: '1', observedAt: generatedAt + 2000, evidence: { kind: 'demos-finality-proof', value: 'proof' } });
  Object.assign(answer.receipt.blockRef, { height: '1', id: 'block' });
  answer.commitment.anchorReceipt = structuredClone(answer.receipt);
  let verdict = 'valid', reads = 0, sends = 0, body;
  const host = {
    feeLimits, now: () => generatedAt + 3000, authorized: () => true, talkAllowed: () => true, running: () => true,
    holder: { withOperation: () => false }, withOperation: (_, run) => run({ holder: { get: () => row } }),
    binding: { profile: { chainIdentity: chain } }, projectedCommitmentReceiptTime,
    reader: Object.assign((anchored, expected) => {
      reads++;
      assert.deepEqual(expected, { chainIdentity: chain, substrate: 'demos' });
      assert.deepEqual(anchored.record, record);
      return verdict;
    }, { chainIdentity: chain }),
    admitCommand(_, path, payload, { patch }) {
      body = delegatedCommandBody(p, 'id', path, payload);
      Object.assign(p, patch(body.requestId));
      p.delegatedCommandHandoffs = { id: pendingHandoffEntry(p, body) };
    },
    reconcile: () => false,
    async runCommand(_, id, timeout, allowed) {
      await allowed();
      const { request } = commandExpectation(p, body);
      assert.equal(request.path, '/dacs/v1/commitments');
      assert.deepEqual(body.body.payload, { jobId });
      sends++;
      Object.assign(p.delegatedCommandHandoffs[id], { stage: 'answered', answer: { request, result: { answer } } });
    },
    verifyAnswer: (_, { request }, entry) => {
      assert.deepEqual(request, entry.answer.request);
      assert.deepEqual(entry.answer.result.answer, answer);
      return true;
    },
    save(_, patch, status) { row.status = status; Object.assign(p, patch); return true; },
  };
  const flow = negotiatedPurchase(host);
  const result = await flow.commit(w.operation);
  assert.equal(result.ok, true, result.code);
  assert.equal(p.commitment.committedAt, answer.receipt.blockRef.timestamp);
  assert.equal(reads, 1);
  verdict = 'indeterminate';
  assert.equal((await flow.recheck(w.operation)).ok, false);
  assert.equal(reads, 2);
  assert.equal(sends, 1);
});
