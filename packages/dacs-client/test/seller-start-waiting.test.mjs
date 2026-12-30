import test from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { composedWorld, walletSign } from './helpers/composed-recovery-world.mjs';
import { startHttpsSeller } from './helpers/seller-https-rig.mjs';

const waiting = { code: 'seller_start_waiting', httpStatus: 202 };
const bootstrap = DACS_SELLER_SESSION_PATHS.bootstrap;

async function waitingWorld(t, { fundAfter, elapsed = 10_000 }) {
  const waits = [];
  let balance = '0';
  const world = await composedWorld(t, { commitOnSignature: false, testBalance: () => balance });
  const purchase = await world.purchase('TEST-waiting');
  const begin = await world.protocol().sessionBeginRequest(purchase.get(), world.buyer.address);
  await world.protocol().sessionBeginAccept(purchase.get(), walletSign(begin.message));
  const { delegation } = await world.protocol().identityRequest(purchase.get(), world.buyer.address);
  const signature = walletSign(delegation.message);
  const fund = () => { balance = purchase.get().state.protocol.sessionBegin.challengeScope.price.amountOs; };
  const real = timers.setTimeout;
  const timer = t.mock.method(timers, 'setTimeout', async (ms, ...rest) => {
    if (ms !== 10_000) return real(ms, ...rest);
    waits.push(ms);
    world.advance(elapsed);
    if (waits.length === fundAfter) fund();
  });
  syncBuiltinESMExports();
  t.after(() => { timer.mock.restore(); syncBuiltinESMExports(); });
  return { world, purchase, waits, fund, ask: () => world.protocol().agreementDelegation(purchase.get(), signature),
    retry: () => world.protocol().agreementDelegation(purchase.get()), requests: () => world.sent(bootstrap) };
}

test('the buyer waits twice and sends the saved bootstrap bytes when the wallet holds the price', async (t) => {
  const w = await waitingWorld(t, { fundAfter: 2 });
  const answer = await w.ask();
  assert.ok(answer.message);
  assert.deepEqual(w.waits, [10_000, 10_000]);
  assert.deepEqual(w.requests().map((entry) => entry.status), [429, 429, 200]);
  assert.equal(new Set(w.requests().map((entry) => entry.body)).size, 1);
  assert.equal(w.world.counts.buyerTransferSignatures, 0);
});

test('after five waits the signed request remains pending and resumes without another signature', async (t) => {
  const w = await waitingWorld(t, {});
  await assert.rejects(w.ask(), { ...waiting, message: /Nothing was paid.*only signed its request to start/ });
  assert.equal(w.waits.length, 5);
  assert.equal(w.requests().length, 6);
  assert.equal(w.purchase.get().status, 'agreement_pending');
  w.world.restart();
  w.fund();
  assert.ok((await w.retry()).message);
  assert.deepEqual(w.requests().map((entry) => entry.status), [429, 429, 429, 429, 429, 429, 200]);
  assert.equal(new Set(w.requests().map((entry) => entry.body)).size, 1);
  assert.equal(w.world.counts.buyerTransferSignatures, 0);
});

test('the eight minute deadline ends the unpaid start before another request', async (t) => {
  const w = await waitingWorld(t, { elapsed: 480_000, fundAfter: 1 });
  await assert.rejects(w.ask(), { code: 'context_generated_at' });
  assert.equal(w.purchase.get().status, 'agreement_rejected');
  w.world.restart();
  await assert.rejects(w.retry(), { code: 'context_generated_at' });
  assert.equal(w.requests().length, 1);
  assert.equal(w.world.counts.buyerTransferSignatures, 0);
});

test('a long public wait defers the first wallet message until the seller can start', async (t) => {
  let ms = 1_140_000;
  const rig = await startHttpsSeller(t, (_req, res) => res.end(JSON.stringify({ nextStartFreeInMs: ms })));
  const world = await composedWorld(t, { commitOnSignature: false, statusConnector: (request) => rig.connector.send({ ...request, origin: rig.origin }) });
  const purchase = await world.purchase('TEST-hint');
  const before = purchase.get(), begin = () => world.protocol().sessionBeginRequest(purchase.get(), world.buyer.address);
  await assert.rejects(begin(), { ...waiting, message: 'This seller is busy. Its next free start is in about 19 minutes. Nothing was signed and nothing was paid.' });
  assert.deepEqual(purchase.get(), before);
  assert.equal(purchase.get().state.protocol.sessionBegin, undefined);
  assert.equal(world.sent(DACS_SELLER_SESSION_PATHS.begin).length, 0);
  ms = 0;
  const answer = await begin();
  assert.ok(answer.message);
  ms = 1_140_000;
  assert.equal((await begin()).message, answer.message);
  assert.deepEqual(rig.seen.requests.map(({ method, path }) => [method, path]), [['GET', '/status'], ['GET', '/status']]);
});

test('an unreadable hint or a wait of exactly eight minutes leaves the first wallet message available', async (t) => {
  let body;
  const world = await composedWorld(t, { commitOnSignature: false, statusConnector: () => ({ status: 200, body }) });
  for (const [i, text] of ['{', '{"nextStartFreeInMs":480000}'].entries()) {
    body = new TextEncoder().encode(text);
    const purchase = await world.purchase(`TEST-unreadable-${i}`);
    assert.ok((await world.protocol().sessionBeginRequest(purchase.get(), world.buyer.address)).message);
  }
});
