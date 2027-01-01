// The two orderings of alternate-payment-command-lanes.test.mjs that begin with the approved payment, on a two-sided order: its seller keeps
// the check, and the order carries the mark and the seller's admission before it is approved.
import { twoSidedHostSource as hostSource } from '../../dacs-seller/test/helpers/two-sided-own-run.mjs';
import { approved, digestOf, policy } from './helpers/approved-policy.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { ALT_HASH, PAYMENTS, altOf, decodeBody, paymentEntries, protocolOf, restartAfterKill, sentPayments, setupPaid, signedAlternateAnswer } = await import('./helpers/alternate-payment-lanes.mjs');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
const { REASK_GAP_MS } = await import('../src/dacs/delegated-commands.mjs');
approved.push(digestOf(policy));
const checked = { policy, agreementContext: AGREEMENT_CONTEXT_SOURCE, paidHost: { hostSource, nativeOptions: { vetMode: 'counterparty', policyDigest: digestOf(policy) } } };

test('approved payment answered then alternate hash asked across SIGKILL restart sends each hash with its own bytes', async (t) => {
  const { b, p, savedBuyer, jobId } = await setupPaid(t, checked);
  const sigsBefore = b.signatures();
  const firstHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash: firstHash });

  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs).length, 1);
  assert.equal(paymentEntries(protocolOf(b, p).alternateCommandHandoffs).length, 0);

  restartAfterKill(b, p, savedBuyer, [{ stage: 'answered', txHash: firstHash }], []);

  b.changeNext(PAYMENTS, signedAlternateAnswer(b, jobId, ALT_HASH));
  await b.internalProtocol.readAlternateDelivery(b.stored(p.id), b.coordinates(p.id), altOf(ALT_HASH));

  const primaryEntries = paymentEntries(protocolOf(b, p).delegatedCommandHandoffs);
  const altEntries = paymentEntries(protocolOf(b, p).alternateCommandHandoffs);
  assert.equal(primaryEntries.length, 1);
  assert.equal(decodeBody(primaryEntries[0][1]).body.payload.txHash, firstHash);
  assert.equal(altEntries.length, 1);
  assert.equal(decodeBody(altEntries[0][1]).body.payload.txHash, ALT_HASH);
  assert.deepEqual(sentPayments(b).map((body) => body.body.payload.txHash), [firstHash, ALT_HASH]);
  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(b.signatures(), sigsBefore);
});

test('approved payment pending then alternate hash asked across SIGKILL restart does not block either lane', async (t) => {
  const { b, p, savedBuyer, jobId } = await setupPaid(t, checked);
  const sigsBefore = b.signatures();
  b.gate(PAYMENTS, 'lose-request');
  const firstHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash: firstHash });

  const primaryBefore = paymentEntries(protocolOf(b, p).delegatedCommandHandoffs);
  assert.equal(primaryBefore.length, 1);
  assert.equal(primaryBefore[0][1].stage, 'pending');
  assert.equal(paymentEntries(protocolOf(b, p).alternateCommandHandoffs).length, 0);

  restartAfterKill(b, p, savedBuyer, [{ stage: 'pending', txHash: firstHash }], []);

  b.changeNext(PAYMENTS, signedAlternateAnswer(b, jobId, ALT_HASH));
  await b.internalProtocol.readAlternateDelivery(b.stored(p.id), b.coordinates(p.id), altOf(ALT_HASH));

  assert.equal(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs)[0][1].stage, 'pending');
  assert.equal(paymentEntries(protocolOf(b, p).alternateCommandHandoffs).length, 1);
  assert.equal(decodeBody(paymentEntries(protocolOf(b, p).alternateCommandHandoffs)[0][1]).body.payload.txHash, ALT_HASH);
  assert.deepEqual(sentPayments(b).map((body) => body.body.payload.txHash), [firstHash, ALT_HASH]);

  b.advanceBoth(REASK_GAP_MS); // The same report may go again only after this gap, as in Phase 0.
  await b.internalProtocol.recheck(b.stored(p.id), b.coordinates(p.id), {});
  assert.equal(paymentEntries(protocolOf(b, p).delegatedCommandHandoffs).some(([, e]) => e.stage === 'answered' && decodeBody(e).body.payload.txHash === firstHash), true);
  assert.equal(b.stored(p.id).status, 'settled_verified');
  assert.equal(b.signatures(), sigsBefore);
});
