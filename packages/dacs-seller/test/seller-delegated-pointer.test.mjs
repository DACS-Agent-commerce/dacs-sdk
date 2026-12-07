// Delegated commitment and payment commands of a real delegated host started with `publishSignedCreates: true` carry the seller's own
// signed CREATEs, the payment's Deliverable and delivery evidence among them, in the answer the command stores and signs. A same-ID
// command sent again after a restart is answered from its stored row with no lookup and no effect. The host runs through the paid
// delegated host world over the native payment world: a scripted node, no network and no sleeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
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

test('delegated commitment and payment commands carry the pointers, including the delivery evidence, and a same-ID command after a restart makes no lookup or effect', async (t) => {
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
  // A completed payment is never answered again: its retry is withheld unsigned, with nothing looked up, signed or paid.
  const repaid = await w.command(s, paySent);
  assert.deepEqual([repaid.status, repaid.json.error, repaid.peerHeader, repaid.derivedHeader], [503, 'operation_uncertain', null, null]);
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
