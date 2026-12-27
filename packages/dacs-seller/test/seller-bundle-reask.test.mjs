// The bundle request, the countersignature and the buyer's copy of a paid job, asked again after the first request expired without an
// answer: the same command ID stays refused as expired, a new one gets the seller's own answer, and no ask signs or writes a second time.
// This seller finalizes no bundle, so its own answer is a refusal, which decides nothing and is not signed: the buyer asks again, and a
// repeat must meet that same refusal and nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { commandOf } from './helpers/delegated-command-world.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { assertUndecided } from './helpers/undecided-answer.mjs';

const { proposals, commitments, payments, bundleRequest, bundleCountersignature, bundleBuyerCopy } = DACS_SELLER_HTTP_PATHS;
const PAST_REQUEST_MS = 30_001;
// Each route's seller method, the seller's own answer, and whether the seller's ledger of requests keeps an entry for each request.
const METHODS = Object.freeze({ [bundleRequest]: ['bundleRequest', [422, 'not_delivered'], true], [bundleCountersignature]: ['countersign', [503, 'bundle_finalization_unavailable'], true],
  [bundleBuyerCopy]: ['confirmBuyerCopy', [422, 'no_seller_copy'], false] });

test('a bundle request, a countersignature and a buyer\'s copy whose first request expired meet the same undecided answer, which is not signed, under a new one, and nothing is written twice', async (t) => {
  const w = await paidDelegatedHostWorld(t), s = await w.session();
  for (const route of [proposals, commitments, payments]) {
    if (route === payments) w.paymentTransfer(s);
    const answer = await w.command(s, { route, requestId: `TEST-${route.split('/').pop()}`, payload: await w.payload(s, route) });
    assert.equal(answer.status, 200, answer.text);
  }
  const writes = () => ({ applied: w.native.node.applied.length, wallet: { ...w.native.counts, responseSignatures: 0, rpcSignatures: 0 } }), before = writes();
  for (const [route, [method, own, admitted]] of Object.entries(METHODS)) {
    const payload = await w.payload(s, route);
    // Sends the request `name` and asserts that the seller's answer `base` to it is undecided and not signed. Resolves with that answer.
    const ask = async (name, base, first) => {
      const sent = { route, requestId: `TEST-${method}-${name}`, payload }, order = w.order(s.jobId), answer = await w.command(s, sent);
      return assertUndecided(w, { body: commandOf(s, { ...sent, scope: { agreementHash: s.agreementHash } }), answer, base, before: order, first }, `${method}: the ${name} request`);
    };
    const lost = await ask('first', own, admitted);
    w.advance(PAST_REQUEST_MS);
    // The first request again brings nothing the buyer can use: it is refused as expired.
    await ask('first', [408, 'peer_expired'], false);
    for (const name of ['second', 'third']) await ask(name, [lost.status, lost.answer], admitted && 'recover');
    t.diagnostic(`${method}: ${JSON.stringify({ status: lost.status, ...lost.answer })}`);
    assert.deepEqual(writes(), before, `${method}: nothing was signed for the chain, sent or written`);
  }
});
