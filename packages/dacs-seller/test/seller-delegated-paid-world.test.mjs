// The paid delegated host world does what the paid delegated tests rely on: each member is shown through the installed
// `POST /dacs/v1/sessions/commands` route of a real delegated host over the native payment world, not through a local stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { commandOf, commandRows } from './helpers/delegated-command-world.mjs';
import { transportPath, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { BEGIN_PATH } from './helpers/delegated-session-routes-world.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { assertUndecided } from './helpers/undecided-answer.mjs';

const { state: STATE, contextChallenge: CHALLENGE, context: CONTEXT, proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
// Resolves when a POST to `url` reaches a listening host, and rejects when nothing listens there.
const reach = (url) => fetchAsHost()(`${url}${BEGIN_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const rowsOf = (w) => commandRows({ path: transportPath(w.native.dataDirectory) });
// What signing or dispatching any request would move.
const effects = (w) => ({ delegatedSignatures: w.counts.delegatedSignatures, responseSignatures: w.counts.responseSignatures, baseCalls: { ...w.counts.baseCalls } });
// Sends the world's body of `route` for session `s` (`{}` for a context route) and requires a 200.
const step = async (w, s, route) => {
  const payload = [CHALLENGE, CONTEXT].includes(route) ? {} : await w.payload(s, route);
  const answer = await w.command(s, { route, requestId: `TEST-${route.split('/').pop()}-${s.jobId}`, payload });
  assert.equal(answer.status, 200, `${route}: ${answer.text}`);
  return answer;
};
// A session whose proposal and commitment were answered 200, and whose buyer made the transfer.
const paidReady = async (w) => {
  const s = await w.session();
  await step(w, s, PROPOSALS);
  await step(w, s, COMMITMENTS);
  w.paymentTransfer(s);
  return s;
};
// What a repeated payment must leave as it was.
const paymentEffects = (w, s) => ({ ...effects(w), proofReads: w.counts.proofReads, buyerTransfers: w.counts.buyerTransfers, journalRows: w.counts.journalRows,
  rows: rowsOf(w), creates: [`dacs4:deliverable:${s.jobId}`, `dacs4:evidence:${s.jobId}`].map((address) => w.createsAt(address)) });

test('a paid world session runs on the native host, Listing and buyer, and its job ID is accepted after a restart', async (t) => {
  const w = await paidDelegatedHostWorld(t);
  const { listing, buyerKey } = w.native;
  const s = await w.session();
  assert.deepEqual([s.scope.jobId, s.scope.listingPin, s.scope.seller, s.scope.buyer], [s.jobId, listingPin(listing), listing.seller.identity.presentedBy, buyerKey.claim]);
  const sessionRows = withDatabase(transportPath(w.native.dataDirectory), (db) => db.prepare('SELECT requestId, jobId, buyer FROM seller_delegated_answers ORDER BY requestId').all());
  assert.deepEqual(sessionRows, ['TEST-begin-1', 'TEST-bootstrap-1', 'TEST-identity-1'].map((requestId) => ({ requestId, jobId: s.jobId, buyer: buyerKey.claim })));

  const challenges = w.counts.contextChallenges;
  await step(w, s, CHALLENGE);
  assert.equal(w.counts.contextChallenges - challenges, 1, 'the context challenge reached the Base challenge once');
  await step(w, s, CONTEXT);
  const [signatures, attempts] = [w.counts.delegatedSignatures, w.counts.journalRows];
  const proposal = await step(w, s, PROPOSALS);
  assert.deepEqual([w.counts.delegatedSignatures - signatures, w.counts.journalRows - attempts], [1, 1], 'the proposal signed one request and journaled one attempt');
  const { request } = JSON.parse(proposal.text);
  assert.deepEqual([request.jobId, request.listingPin, request.seller, request.buyer], [s.jobId, listingPin(listing), listing.seller.identity.presentedBy, buyerKey.claim]);
  await w.verifyPeer(proposal.text, proposal.peerHeader);
  assert.equal(w.counts.discoveryReady, true);

  const firstUrl = w.native.host().url;
  await w.restart();
  assert.notEqual(w.native.host().url, firstUrl);
  await assert.rejects(reach(firstUrl), 'nothing listens at the first host\'s URL');
  for (const route of [COMMITMENTS, PAYMENTS]) {
    if (route === PAYMENTS) w.paymentTransfer(s);
    assert.equal(JSON.parse((await step(w, s, route)).text).request.jobId, s.jobId);
  }
});

test('the paid world builds accepted proposal, commitment and payment bodies in order without dispatching or signing', async (t) => {
  const w = await paidDelegatedHostWorld(t);
  const s = await w.session();
  await assert.rejects(w.payload(s, STATE), /^Error: TEST/, 'a route outside the six');
  await assert.rejects(w.payload(s, COMMITMENTS), /^Error: TEST/, 'a commitment before the proposal bound an Agreement');
  await assert.rejects(w.payload(s, PAYMENTS), /^Error: TEST/, 'a payment before the transfer');
  assert.equal(w.native.agreementOf(s.jobId), undefined);
  for (const route of [PROPOSALS, COMMITMENTS, PAYMENTS]) {
    if (route === PAYMENTS) w.paymentTransfer(s);
    const before = effects(w);
    const body = await w.payload(s, route);
    assert.deepEqual(effects(w), before, `building the ${route} body dispatched or signed nothing`);
    if (route === PAYMENTS) assert.equal(body.txHash, s.txHash);
    const answer = await w.command(s, { route, requestId: `TEST-${route.split('/').pop()}`, payload: body });
    assert.equal(answer.status, 200, `${route}: ${answer.text}`);
    if (route === PROPOSALS) {
      const agreement = w.native.agreementOf(s.jobId), { request } = JSON.parse(answer.text);
      assert.deepEqual([contentHash(agreement), s.agreementHash], [request.agreementHash, request.agreementHash], 'the finalized Agreement is the bound one');
    }
    if (route === COMMITMENTS) assert.equal(JSON.parse(answer.text).result.answer.status, 'committed');
  }
});

test('a proposal whose Agreement the world does not keep leaves the commitment refused agreement_not_anchored, an undecided answer that is not signed, with no commitment record', async (t) => {
  const w = await paidDelegatedHostWorld(t, { storeAgreement: false });
  const s = await w.session();
  await step(w, s, PROPOSALS);
  assert.equal(w.native.agreementOf(s.jobId), undefined);
  const sent = { route: COMMITMENTS, requestId: 'TEST-commitment', payload: await w.payload(s, COMMITMENTS) }, before = w.order(s.jobId);
  await assertUndecided(w, { body: commandOf(s, { ...sent, scope: { agreementHash: s.agreementHash } }), answer: await w.command(s, sent), base: [422, 'agreement_not_anchored'], before, first: true }, 'the commitment');
  assert.equal(w.createsAt(`dacs3:commit:${s.jobId}`), 0);
});

test('the buyer\'s payment transfer is made once per session, also across a restart, and the payment names it', async (t) => {
  const w = await paidDelegatedHostWorld(t);
  const s = await w.session();
  await step(w, s, PROPOSALS);
  await step(w, s, COMMITMENTS);
  const before = w.counts.buyerTransfers;
  const txHash = w.paymentTransfer(s);
  assert.equal(w.counts.buyerTransfers - before, 1);
  assert.equal(w.paymentTransfer(s), txHash);
  await w.restart();
  assert.deepEqual([w.paymentTransfer(s), w.counts.buyerTransfers - before], [txHash, 1]);
  assert.equal((await w.payload(s, PAYMENTS)).txHash, txHash);
  await step(w, s, PAYMENTS);
  assert.equal(w.counts.buyerTransfers - before, 1, 'the payment made no transfer of its own');
});

test('a paid delegated payment delivers once, and its retry after a restart gets the stored answer again with no further effect', async (t) => {
  const w = await paidDelegatedHostWorld(t);
  const s = await paidReady(w);
  const body = await w.payload(s, PAYMENTS);
  const paid = await w.command(s, { route: PAYMENTS, requestId: 'TEST-payment', payload: body });
  assert.equal(paid.status, 200, paid.text);
  // The native world's seller signs delivery evidence, so a paid purchase ends delivered.
  assert.equal(JSON.parse(paid.text).result.answer.delivery.status, 'delivered');
  assert.ok(paid.derivedHeader !== null && paid.peerHeader !== null);
  await w.verifyPeer(paid.text, paid.peerHeader);
  const { railId, phaseIndex } = w.native.agreementOf(s.jobId).terms.payoutBindings[0];
  assert.equal(w.createsAt(paymentEvidenceAddress(s.jobId, railId, phaseIndex)), 1);
  const after = paymentEffects(w, s);
  assert.deepEqual(after.creates, [1, 1]);
  await w.restart();
  const retried = await w.command(s, { route: PAYMENTS, requestId: 'TEST-payment', payload: body });
  assert.deepEqual([retried.status, retried.text, retried.derivedHeader, retried.peerHeader], [paid.status, paid.text, paid.derivedHeader, paid.peerHeader]);
  assert.deepEqual(paymentEffects(w, s), after);
});

test('a host start that fails after the host started closes that host, and the next restart starts over the same directory', async (t) => {
  const w = await paidDelegatedHostWorld(t);
  const s = await w.session();
  const failing = w.failNextStart();
  await assert.rejects(w.restart(), /TEST the host start failed after it started/);
  const half = await failing.host;
  await assert.rejects(reach(half.url), 'the half-started host no longer listens');
  await w.restart();
  const answer = await w.command(s, { route: CHALLENGE, requestId: 'TEST-challenge-after-restart', payload: {} });
  assert.equal(answer.status, 200, answer.text);
});
