// Delegated commitment and payment commands of a real delegated host started with `publishSignedCreates: true` carry the seller's own
// signed CREATEs, the payment's Deliverable and delivery evidence among them, in the answer the command stores and signs. A same-ID
// command sent again after a restart is answered from its stored row, byte for byte, with no lookup and no effect; a payment's only
// once the agent's claim, source and credit checks pass. The host runs through the paid
// delegated host world over the native payment world: a scripted node, no network and no sleeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';

const { proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
const READY_STATES = ['delivery-ready', 'delivered'];
// The kind each pointed address of a job names in its signed CREATE.
const KIND_OF = { commit: 'FinalityCommitmentRecord', deliverable: 'Deliverable', evidence: 'SettlementEvidence' };
const addressesOf = (jobId) => ({ commit: `dacs3:commit:${jobId}`, deliverable: `dacs4:deliverable:${jobId}`, evidence: `dacs4:evidence:${jobId}` });
// What a repeated command must leave as it was: the CREATEs at the job's three pointed addresses and every counted signature,
// transfer and Base call.
const effectsOf = (w, addresses) => ({ creates: Object.values(addresses).map((address) => w.createsAt(address)), buyerTransfers: w.counts.buyerTransfers,
  delegatedSignatures: w.counts.delegatedSignatures, responseSignatures: w.counts.responseSignatures, evidenceSignatures: w.counts.evidenceSignatures,
  journalRows: w.counts.journalRows, baseCalls: { ...w.counts.baseCalls } });
const sentAnswer = ({ status, text, derivedHeader, peerHeader }) => ({ status, text, derivedHeader, peerHeader });

// Asserts that each entry of `pointers`, a signed CREATE's signed text, names its own address and kind and carries a hash and a signature.
function assertOwnEntries(pointers, addresses, labels) {
  assert.deepEqual(Object.keys(pointers ?? {}), labels.map((label) => addresses[label]));
  for (const label of labels) {
    const { hash, signature, content } = JSON.parse(pointers[addresses[label]]), { metadata } = content.data[1];
    assert.deepEqual([metadata.logicalAddress, metadata.artifactKind], [addresses[label], KIND_OF[label]], label);
    assert.equal(typeof hash, 'string', label);
    assert.equal(typeof signature?.data, 'string', label);
  }
}

test('delegated commitment and payment commands carry the pointers, including the delivery evidence, and a same-ID command after a restart is answered byte for byte with no lookup or effect', async (t) => {
  const w = await paidDelegatedHostWorld(t, { publishSignedCreates: true });
  const s = await w.session(), addresses = addressesOf(s.jobId);
  const proposal = await w.command(s, { route: PROPOSALS, requestId: 'TEST-proposal', payload: await w.payload(s, PROPOSALS) });
  assert.equal(proposal.status, 200, proposal.text);

  const commitSent = { route: COMMITMENTS, requestId: 'TEST-commitment', payload: await w.payload(s, COMMITMENTS) };
  const committed = await w.command(s, commitSent);
  assert.equal(committed.status, 200, committed.text);
  assert.equal(committed.json.request.path, COMMITMENTS);
  assertOwnEntries(committed.json.result.answer.publicSignedCreates, addresses, ['commit']);
  await w.verifyPeer(committed.text, committed.peerHeader);

  const transfersBefore = w.counts.buyerTransfers;
  const txHash = w.paymentTransfer(s);
  assert.deepEqual([typeof txHash, w.counts.buyerTransfers - transfersBefore], ['string', 1]);
  const paySent = { route: PAYMENTS, requestId: 'TEST-payment', payload: await w.payload(s, PAYMENTS) };
  assert.equal(paySent.payload.txHash, txHash);
  const paid = await w.command(s, paySent);
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json.request.path, PAYMENTS);
  assert.ok(READY_STATES.includes(paid.json.result.answer.delivery.status), JSON.stringify(paid.json.result.answer.delivery));
  assertOwnEntries(paid.json.result.answer.publicSignedCreates, addresses, ['deliverable', 'evidence']);
  await w.verifyPeer(paid.text, paid.peerHeader);
  assert.deepEqual(Object.values(addresses).map((address) => w.createsAt(address)), [1, 1, 1], 'one CREATE at each pointed address');

  await w.restart();
  w.lookupWith(() => assert.fail('a command answered from its stored row looked up a signed CREATE'));
  const before = effectsOf(w, addresses);
  const recommitted = await w.command(s, commitSent);
  assert.deepEqual(sentAnswer(recommitted), sentAnswer(committed), 'the stored decorated commitment answer, byte for byte');
  const repaid = await w.command(s, paySent);
  assert.deepEqual(sentAnswer(repaid), sentAnswer(paid), 'the stored decorated payment answer, byte for byte');
  await w.verifyPeer(repaid.text, repaid.peerHeader);
  assert.deepEqual(effectsOf(w, addresses), before, 'no CREATE, transfer, signature or Base call');

  // A direct Base commitment or payment on the delegated host is refused unsigned, with no pointer.
  const fetch = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host });
  for (const { route, payload } of [commitSent, paySent]) {
    const response = await fetch(`${w.native.host().url}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalize(payload) });
    const text = await response.text();
    assert.deepEqual([response.status, JSON.parse(text).error], [403, 'seller_session_identity_required'], route);
    assert.doesNotMatch(text, /publicSignedCreates/, route);
  }
  assert.deepEqual(effectsOf(w, addresses), before);
});

/**
 * Records, in `calls`, the payment replay's checks on the agent of every host start: `['claim']` (retainsPaymentClaim),
 * `['revalidate', path]` and `['credit']`. Each runs the real method unless `behave` names a stand-in for it; `reset()` clears both.
 */
function paymentReplayChecks() {
  const calls = [], behave = { claim: null, revalidate: null, credit: null };
  const onAgent = (agent) => {
    const { retainsPaymentClaim, revalidateCompletedAnswer, assertSettlementCredit } = agent;
    agent.retainsPaymentClaim = (jobId, claim) => { calls.push(['claim']); return (behave.claim ?? retainsPaymentClaim)(jobId, claim); };
    agent.revalidateCompletedAnswer = async (input) => { calls.push(['revalidate', input.path]); return (behave.revalidate ?? revalidateCompletedAnswer)(input); };
    agent.assertSettlementCredit = (jobId) => { calls.push(['credit']); return (behave.credit ?? assertSettlementCredit)(jobId); };
  };
  const reset = () => { calls.length = 0; Object.assign(behave, { claim: null, revalidate: null, credit: null }); };
  return { calls, behave, onAgent, reset };
}

test('after a restart a completed payment command is answered again only once the claim, source and credit checks pass', async (t) => {
  const checks = paymentReplayChecks();
  const w = await paidDelegatedHostWorld(t, { publishSignedCreates: true, onAgent: checks.onAgent });
  const s = await w.session(), addresses = addressesOf(s.jobId);
  for (const [route, requestId] of [[PROPOSALS, 'TEST-proposal'], [COMMITMENTS, 'TEST-commitment']]) {
    const answer = await w.command(s, { route, requestId, payload: await w.payload(s, route) });
    assert.equal(answer.status, 200, answer.text);
  }
  w.paymentTransfer(s);
  const paySent = { route: PAYMENTS, requestId: 'TEST-payment', payload: await w.payload(s, PAYMENTS) };
  const paid = await w.command(s, paySent);
  assert.equal(paid.status, 200, paid.text);
  await w.restart();
  w.lookupWith(() => assert.fail('a command answered from its stored row looked up a signed CREATE'));
  const before = effectsOf(w, addresses);
  // Sends the payment command again and asserts that it is refused unsigned with `status` and `code` after exactly `calls`.
  const withheld = async (status, code, calls) => {
    const answer = await w.command(s, paySent);
    assert.deepEqual([answer.status, answer.json.error, answer.peerHeader, answer.derivedHeader], [status, code, null, null]);
    assert.deepEqual(checks.calls, calls);
    assert.deepEqual(effectsOf(w, addresses), before, 'no CREATE, transfer, signature or Base call');
  };

  await t.test('payment work retained for another claim refuses the stored answer with payment_already_recorded', async () => {
    checks.reset();
    checks.behave.claim = () => false;
    await withheld(409, 'payment_already_recorded', [['claim']]);
  });

  await t.test('retained sources that no longer authenticate withhold the stored answer with their refusal', async () => {
    checks.reset();
    checks.behave.revalidate = async () => { throw new SellerTransportError('seller_source_unavailable', 503); };
    await withheld(503, 'seller_source_unavailable', [['claim'], ['revalidate', PAYMENTS]]);
  });

  await t.test('a credit check that refuses withholds the stored answer with operation_uncertain', async () => {
    checks.reset();
    checks.behave.credit = () => { throw new Error('TEST no credit'); };
    await withheld(503, 'operation_uncertain', [['claim'], ['revalidate', PAYMENTS], ['credit']]);
  });

  await t.test('with every check passing the stored answer goes out byte for byte after the real claim, source and credit checks', async () => {
    checks.reset();
    const repaid = await w.command(s, paySent);
    assert.deepEqual(sentAnswer(repaid), sentAnswer(paid), 'the stored decorated payment answer, byte for byte');
    assert.deepEqual(checks.calls, [['claim'], ['revalidate', PAYMENTS], ['credit']]);
    assert.deepEqual(effectsOf(w, addresses), before, 'no CREATE, transfer, signature or Base call');
  });
});
