import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS as base, DACS_SELLER_SESSION_PATHS as sessions } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { REASK_GAP_MS } = await import('../src/dacs/delegated-commands.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, effectsOf, ONE_OF_EACH, paymentHeaders, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
const { fetchAsHost } = await import('../../dacs-seller/test/helpers/listener-host.mjs');
const { workEnded } = await import('../../dacs-seller/test/helpers/payment-expiry-world.mjs');
const { openCodes } = await import('../../dacs-seller/test/helpers/request-place-rows.mjs');
const { listingPin } = await import('../../dacs-seller/src/dacs/purchase-protocol.mjs');
const { answerOf, askToEnd, assertLateDelivery, committedPurchase, outcomeOf, paidReportLost, paymentEnded, PAYMENTS, recheck, recheckForReceipt, savedReport } = await import('./helpers/paid-access-world.mjs');

async function purchaseUnderLoad(t, restart) {
  const w = await delegatedBuyerWorld(t, { paid: true });
  const get = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host });
  let checks = 0;
  const fill = async () => {
    const url = w.native.host().url + '/health';
    for (let n = 0; n <= 120; n++) {
      const reply = await get(url);
      if (reply.status === 429) {
        checks++;
        w.beforeConnect(fill);
        return;
      }
      assert.equal(reply.status, 200);
    }
    assert.fail('the shared allowance must be finite');
  };
  // The first step of a purchase is a general request. From its answer on, others use up the general allowance before each step.
  w.changeNext(sessions.begin, async (answer) => { w.beforeConnect(fill); return answer; });
  let identityRestarted = false;
  if (restart) w.changeNext(sessions.identity, async (answer) => {
    await w.host.restart();
    identityRestarted = true;
    return answer;
  });
  const p = await approvedPaidPurchase(w);
  if (restart) w.gate(base.payments, 'lose-answer');
  await p.call('reportWalletResult', { txHash: w.buyerPays(p) });
  if (restart) {
    assert.ok(identityRestarted);
    await w.host.restart();
    await p.call('protocolRecheck');
    assert.ok(w.commandSends(base.payments).length >= 2);
  }
  // The buyer holds the delivery first and asks for the payment evidence again at the time it saved.
  const { stage, deliveredPending } = protocolOf(w, p);
  if (stage === 'delivered-evidence-pending') {
    await workEnded({ native: w.native, s: { jobId: p.jobId } });
    w.advanceBoth(Math.max(0, deliveredPending.retryAt - w.now()));
    await p.call('protocolRecheck');
  }
  assertReceiptHeld(w, p);
  const routes = [...Object.values(sessions).filter((path) => ![sessions.begin, sessions.commands].includes(path)), ...new Set(w.commandSends().map(({ route }) => route))];
  const answers = routes.flatMap((route) => w.relayed(route));
  assert.equal(checks, answers.length);
  for (const { route, host } of answers) assert.equal(host.status, 200, route);
}

test('a purchase reaches delivery while public requests exhaust the shared allowance', (t) => purchaseUnderLoad(t, false));
test('the seller recognizes an open purchase after restarting at identity and payment', (t) => purchaseUnderLoad(t, true));

test('a buyer reports a payment after expiry and reads its one delivery while others fill the shared places', async (t) => {
  const { b, p, minute } = await paidReportLost(t, { approved: 8, paid: 9 });
  minute(11);
  const get = fetchAsHost({ authority: new URL(b.native.listing.seller.publicEndpoint).host });
  const health = () => get(b.native.host().url + '/health');
  let status;
  for (let i = 0; i <= 120 && status !== 429; i++) {
    ({ status } = await health());
    assert.ok(status === 200 || status === 429);
  }
  assert.equal(status, 429);
  // The first answer carries the delivery. The same report is asked again until the seller has its payment evidence too.
  let late = await askToEnd(b, savedReport(b));
  for (let asks = 0; asks < 100 && answerOf(late)?.deliveredEvidencePending !== undefined; asks++) {
    assert.equal(answerOf(late).deliveredEvidencePending.delivery.status, 'delivery-ready');
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    late = await askToEnd(b, savedReport(b));
  }
  assertLateDelivery(late);

  await withFullPlaces(t, b, p, async () => {
    const before = paymentHeaders(b).length;
    await recheck(b, p);
    // A late report is answered and not stored as a command. The lookup finds none, and the same bytes go out once more.
    assert.deepEqual(paymentHeaders(b).slice(before).map((headers) => headers['x-dacs-replay-only']), ['1', undefined]);
    assert.deepEqual(b.relayed(PAYMENTS).map(({ host }) => host.status), [503, 200]);
    assert.equal(savedReport(b, 1), savedReport(b, 2));
    assertReceiptHeld(b, p);
    assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
  });
});

test('one lookup returns the stored payment under load after the buyer lost its answer', async (t) => {
  const { b, p, minute } = await committedPurchase(t);
  minute(3);
  await b.handOff(p);
  b.gate(PAYMENTS, 'lose-answer');
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  await paymentEnded(b, p);
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
  assert.equal(protocolOf(b, p).delivery ?? null, null);
  const stored = savedReport(b);
  minute(31);
  await withFullPlaces(t, b, p, async () => {
    const before = paymentHeaders(b).length, replies = b.relayed(PAYMENTS).length;
    await recheck(b, p);
    assert.deepEqual(paymentHeaders(b).slice(before).map(headers => headers['x-dacs-replay-only']), ['1']);
    assert.deepEqual(b.relayed(PAYMENTS).slice(replies).map(({ host }) => host.status), [200]);
    assert.equal(savedReport(b), stored);
    assertReceiptHeld(b, p);
    assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
  });
});

test('two delegated orders at the job limit refuse a third and keep the first payment open', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9, world: { paidHost: {
    capabilities: built => ({ ...built, maxJobs: 2, maxStartsPerHour: 12 }),
  } } });
  const { b, p } = w;
  const other = await w.purchaseAgain({ earlier: p });
  assert.notEqual(other.jobId, p.jobId);
  // A capacity refusal of a delegated command is not signed, as in Phase 0, and an unsigned answer names no reason. The buyer cannot accept it.
  assert.equal(await outcomeOf(w.purchaseAgain), 'seller_command_answer_invalid');
  const { host } = b.relayed(b.commandSends().at(-1).route).at(-1);
  assert.deepEqual([host.status, JSON.parse(host.body.toString('utf8')).error], [503, 'operation_uncertain']);
  assert.equal(protocolOf(b, other).stage, 'seller-committed');
  // The lost report has no stored answer. The first lookup is too early to resend it.
  const report = savedReport(b);
  await recheck(b, p);
  const { stage, paymentProgress } = protocolOf(b, p);
  assert.deepEqual([stage, paymentProgress?.lookup, paymentProgress?.pause], ['payment-observed', true, REASK_GAP_MS]);
  assert.deepEqual(paymentHeaders(b).map(h => h['x-dacs-replay-only']), [undefined, '1']);
  b.advanceBoth(REASK_GAP_MS);
  await recheckForReceipt(b, p);
  assert.equal(savedReport(b), report);
  assertReceiptHeld(b, p);
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
});

async function withFullPlaces(t, b, p, check) {
  const get = fetchAsHost({ authority: new URL(b.native.listing.seller.publicEndpoint).host });
  const health = () => get(b.native.host().url + '/health');
  const seams = globalThis[Symbol.for('TEST-host-seams')];
  const optionsOf = seams.testHandlerOptions, routesOf = seams.testRouteOptions;
  const shared = Promise.withResolvers(), full = Promise.withResolvers(), resume = Promise.withResolvers();
  let active = 0, routes;
  t.mock.method(seams, 'testRouteOptions', (options) => { routes = routesOf(options); return routes; });
  t.mock.method(seams, 'testHandlerOptions', (...args) => {
    const options = optionsOf(...args), { publicRoutes, delegatedCommands } = options;
    const command = async request => {
      if (active < 17) {
        if (++active === 17) full.resolve();
        await resume.promise;
      }
      return delegatedCommands.command(request);
    };
    return { ...options, delegatedCommands: { ...delegatedCommands, command }, publicRoutes: { ...publicRoutes, answer: async (path) => {
      if (path === '/health' && active < 8) {
        if (++active === 8) shared.resolve();
        await resume.promise;
      }
      return publicRoutes.answer(path);
    } } };
  });
  await b.host.restart();
  const open = openCodes(routes, 3, listingPin(b.native.listing));
  // Ordinary hosts reserve places for commands. The reply route requires a two-sided host.
  const command = ({ jobId, capability }) => b.post(sessions.commands, JSON.stringify({
    capability, scope: { jobId }, body: { jobId, payload: {} }, delegation: { payload: { jobId } },
  }));
  const requests = Array.from({ length: 8 }, health);
  const waitFor = (gate) => Promise.race([gate.promise, ...requests.map(async (request) => assert.fail('early response ' + (await request).status))]);
  try {
    await waitFor(shared);
    for (const code of open) requests.push(command(code), command(code), command(code));
    await waitFor(full);
    assert.equal((await health()).status, 429);
    assert.equal((await command(open[0])).status, 429);
    assert.equal((await command({ jobId: p.jobId, capability: 'x'.repeat(43) })).status, 429);
    await check();
  } finally {
    resume.resolve();
    await Promise.all(requests);
  }
}
