// The bundle request, the countersignature and the buyer's copy of a paid job, asked again after the first request expired without an
// answer: the same command ID stays refused as expired, a new one gets the seller's own answer, and no ask signs or writes a second time.
// This seller finalizes no bundle, so its own answer is a refusal; a repeat must give that same refusal and nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';

const { proposals, commitments, payments, bundleRequest, bundleCountersignature, bundleBuyerCopy } = DACS_SELLER_HTTP_PATHS;
const PAST_REQUEST_MS = 30_001;
const METHODS = Object.freeze({ [bundleRequest]: 'bundleRequest', [bundleCountersignature]: 'countersign', [bundleBuyerCopy]: 'confirmBuyerCopy' });

test('a bundle request, a countersignature and a buyer\'s copy whose first request expired are answered under a new one, and nothing is written twice', async (t) => {
  const w = await paidDelegatedHostWorld(t), s = await w.session();
  for (const route of [proposals, commitments, payments]) {
    if (route === payments) w.paymentTransfer(s);
    const answer = await w.command(s, { route, requestId: `TEST-${route.split('/').pop()}`, payload: await w.payload(s, route) });
    assert.equal(answer.status, 200, answer.text);
  }
  const writes = () => ({ applied: w.native.node.applied.length, wallet: { ...w.native.counts, responseSignatures: 0, rpcSignatures: 0 } }), before = writes();
  const answerOf = ({ status, json }) => ({ status, ...(json.result?.answer ?? json) });
  for (const [route, method] of Object.entries(METHODS)) {
    const payload = await w.payload(s, route), ask = (name) => w.command(s, { route, requestId: `TEST-${method}-${name}`, payload });
    // The seller's answer to the first request never reaches the buyer, and the request runs out.
    const lost = await ask('first');
    w.advance(PAST_REQUEST_MS);
    // The first request again brings nothing the buyer can use: it is refused as expired, or it repeats an answer whose signature ran out.
    const again = await ask('first'), repeated = lost.status < 500;
    if (repeated) assert.deepEqual([again.text, again.peerHeader], [lost.text, lost.peerHeader], `${method}: the first request again`);
    else assert.deepEqual([again.status, answerOf(again).error], [408, 'peer_expired'], `${method}: the first request again`);
    if (repeated) await assert.rejects(w.verifyPeer(again.text, again.peerHeader), { name: 'WireError' });
    for (const name of ['second', 'third']) {
      const answer = await ask(name);
      assert.deepEqual(answerOf(answer), answerOf(lost), `${method}: the ${name} request gets the seller's own answer`);
      await w.verifyPeer(answer.text, answer.peerHeader);
    }
    t.diagnostic(`${method}: ${JSON.stringify(answerOf(lost))}, the first request again ${again.status}`);
    assert.deepEqual(writes(), before, `${method}: nothing was signed for the chain, sent or written`);
  }
});
