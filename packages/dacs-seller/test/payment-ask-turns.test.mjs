// The turns in which paid orders ask the operator: who may ask, how long, and how long an order waits at most while the operator never
// answers. Every test sets the clock.
import assert from 'node:assert/strict';
import test from 'node:test';

const { askInTurn, createPaymentAskTurns, keptBytesAskWindow } = await import('../src/dacs/payment-ask-turns.mjs');
const { createPaymentEvidencePass } = await import('../src/dacs/payment-evidence-pass.mjs');
const { currentCreateOperation, runAheadOperation, runCreateOperation } = await import('../src/devnet-demo/create-operation.mjs');

const SECOND = 1_000, MINUTE = 60 * SECOND;
const KEEP_MS = 5 * MINUTE, WINDOW_MS = 3.5 * MINUTE;
const OPERATION = { operationId: null, operationClass: 'payment-evidence', currentAuthorization: () => true };
// The window an ask made here would get.
const askWindow = () => runAheadOperation(OPERATION, () => currentCreateOperation().askWindowMs());

/**
 * Payment claims on a clock the test sets (`clock.ms`). `claim(jobId, work, options)` runs one; `asking(jobId, options)` starts one that
 * asks at once and stays until `end()`, and resolves `{ window, end }`; `windowOf(jobId, options)` is the window of a claim that ends
 * right after its ask.
 */
function askTurns() {
  const clock = { ms: 0 }, runPaymentClaim = createPaymentAskTurns({ keepMs: KEEP_MS, monotonic: () => clock.ms });
  const claim = (jobId, work, { asks = true, windowMs = () => WINDOW_MS } = {}) => runPaymentClaim({ jobId, asks, windowMs }, work);
  const asking = (jobId, options) => new Promise((resolve) => {
    const done = claim(jobId, () => new Promise((end) => { resolve({ window: askWindow(), end: () => { end(); return done; } }); }), options);
  });
  return { clock, claim, asking, windowOf: (jobId, options) => claim(jobId, askWindow, options) };
}

test('one order at a time may ask, the one that has waited longest next, and an order that asked goes to the back', async () => {
  const { asking, windowOf } = askTurns();
  const a = await asking('A');
  assert.equal(a.window, WINDOW_MS);
  assert.deepEqual([await windowOf('B'), await windowOf('C')], [0, 0], 'A has the turn until its claim ends');
  await a.end();
  assert.deepEqual([await windowOf('A'), await windowOf('C')], [0, 0], 'B has waited longest');
  assert.equal(await windowOf('B'), WINDOW_MS);
  assert.deepEqual([await windowOf('B'), await windowOf('A'), await windowOf('C')], [0, 0, WINDOW_MS], 'C waited longer than A, and B asks again after both');
  assert.deepEqual([await windowOf('A'), await windowOf('B')], [WINDOW_MS, WINDOW_MS]);
});

test('an order keeps its place while it claims again in time, and loses it after five minutes without a claim', async () => {
  const { clock, asking, windowOf } = askTurns();
  const a = await asking('A');
  await windowOf('B');
  clock.ms = MINUTE;
  await windowOf('C');
  clock.ms = 4 * MINUTE;
  await windowOf('B');
  await a.end();
  clock.ms = 6 * MINUTE - 1;
  assert.equal(await windowOf('C'), 0, 'B claimed two minutes ago and is still first');
  clock.ms = 9 * MINUTE;
  assert.equal(await windowOf('C'), WINDOW_MS, 'B last claimed five minutes ago');
});

test('an order whose claim has no time left to ask leaves the queue and holds up no other order', async () => {
  const { asking, windowOf } = askTurns();
  const a = await asking('A');
  await windowOf('B');
  await a.end();
  const b = await asking('B', { windowMs: () => SECOND });
  assert.equal(await windowOf('C'), WINDOW_MS, 'B is first, but its window is too short for an ask, so it takes no turn');
  await b.end();
});

test('payment evidence bytes that are already signed are asked about at once, and a new payment evidence CREATE waits for its turn', async () => {
  const { claim, asking, windowOf } = askTurns(), window = async () => currentCreateOperation().askWindowMs(), call = { authorize: () => true };
  const pass = createPaymentEvidencePass({ runCreate: () => assert.fail('TEST no pass opens'), adapter: { approveAhead: window, approveSendAhead: window } });
  const a = await asking('A');
  await windowOf('B');
  assert.equal(await claim('B', () => pass.approveSendAhead({}, call)), WINDOW_MS);
  await claim('B', () => assert.rejects(pass.approveAhead({}, call), { code: 'operator_closing', detail: 'approval_ask_expired' }));
  await a.end();
  assert.equal(await claim('B', () => pass.approveAhead({}, call)), WINDOW_MS);
});

test('an order\'s first claim asks nothing and takes no place in the queue', async () => {
  const { claim, asking, windowOf } = askTurns();
  const a = await asking('A'), first = { asks: false };
  assert.deepEqual([await windowOf('B', first), await claim('B', () => keptBytesAskWindow()(), first)], [0, 0]);
  await claim('B', () => assert.rejects(askInTurn(async () => { throw Object.assign(new Error('TEST busy'), { code: 'signer_lane_busy' }); }), { code: 'signer_lane_busy' }), first);
  await a.end();
  assert.equal(await windowOf('C'), WINDOW_MS);
});

test('an order known to need the operator is refused before its approval starts while it waits; one a policy may approve alone is not', async () => {
  const { claim, asking, windowOf } = askTurns();
  const a = await asking('A');
  assert.equal(await claim('B', () => askInTurn(async () => 'TEST approved by the policy')), 'TEST approved by the policy');
  await windowOf('B');
  let started = false;
  await claim('B', () => assert.rejects(askInTurn(async () => { started = true; }), { code: 'operator_closing', detail: 'approval_ask_expired' }));
  assert.equal(started, false);
  await a.end();
  await claim('B', () => askInTurn(async () => 'TEST approved'));
  assert.equal(await windowOf('C'), WINDOW_MS, 'an approved order waits no longer');
});

test('an order that finds the signer busy enters the queue', async () => {
  const { claim, windowOf } = askTurns(), busy = Object.assign(new Error('TEST busy'), { code: 'signer_lane_busy' });
  await claim('B', () => assert.rejects(askInTurn(async () => { throw busy; }), busy));
  assert.deepEqual([await windowOf('C'), await windowOf('B')], [0, WINDOW_MS]);
});

test('work that outlives its claim gets no ask, and a claim that throws gives its turn back', async () => {
  const { claim, windowOf } = askTurns();
  let end;
  const outlives = await claim('A', async () => {
    const kept = keptBytesAskWindow(), late = new Promise((resolve) => { end = resolve; }).then(() => [askWindow(), kept()]);
    return { late };
  });
  end();
  assert.deepEqual(await outlives.late, [0, 0]);
  await assert.rejects(claim('A', async () => { askWindow(); throw new Error('TEST claim failed'); }), /TEST claim failed/);
  assert.equal(await windowOf('B'), WINDOW_MS);
});

test('an ask that names its own window keeps it inside a payment claim, as every create pass does', async () => {
  const { claim } = askTurns(), own = { ...OPERATION, askWindowMs: () => 7 };
  const windowIn = (run) => claim('A', () => run(own, () => currentCreateOperation().askWindowMs()));
  assert.deepEqual([await windowIn(runCreateOperation), await windowIn(runAheadOperation)], [7, 7]);
});

// The seller's own time in a claim before its ask, and an attempt's lease with the part of it no ask may use.
const READ_MS = 2 * SECOND, LEASE_MS = 5 * MINUTE, MARGIN_MS = 1.5 * MINUTE;

/**
 * Runs `buyers` for `hours` of virtual time with an operator who never answers. Each buyer claims its orders in turn, `everyMs` after its
 * last claim ended. One signer serves all orders: a payment evidence ask holds it, and another one meets `signer_lane_busy`. Resolves
 * each order's asks as `{ from, to }`, and its longest wait for one.
 */
async function claimsOverTime(buyers, hours) {
  const clock = { ms: 0 }, timers = [], endMs = hours * 60 * MINUTE;
  const sleep = (ms) => new Promise((resolve) => { timers.push({ at: clock.ms + ms, resolve }); });
  const runPaymentClaim = createPaymentAskTurns({ keepMs: KEEP_MS, monotonic: () => clock.ms });
  const orders = new Map(buyers.flatMap(({ jobIds }) => jobIds).map((jobId) => [jobId, { asks: [], waitsSince: null, longestWait: 0 }]));
  let signer = null;
  const unanswered = async (order) => {
    if (signer !== null) throw Object.assign(new Error('TEST busy'), { code: 'signer_lane_busy' });
    signer = order;
    try {
      const window = askWindow();
      if (window <= SECOND) return;
      order.longestWait = Math.max(order.longestWait, clock.ms - order.waitsSince);
      const ask = { from: clock.ms, to: null };
      order.asks.push(ask);
      await sleep(window - SECOND);
      ask.to = order.waitsSince = clock.ms;
    } finally { signer = null; }
  };
  for (const { jobIds, everyMs, startsAt } of buyers) {
    (async () => {
      await sleep(startsAt);
      for (let turn = 0; clock.ms < endMs; turn += 1) {
        const jobId = jobIds[turn % jobIds.length], order = orders.get(jobId), leaseUntil = clock.ms + LEASE_MS;
        order.waitsSince ??= clock.ms;
        await runPaymentClaim({ jobId, asks: true, windowMs: () => leaseUntil - MARGIN_MS - clock.ms }, async () => { await sleep(READ_MS); await askInTurn(() => unanswered(order)); }).catch(() => {});
        await sleep(everyMs);
      }
    })();
  }
  while (timers.length > 0) {
    timers.sort((one, other) => one.at - other.at);
    const { at, resolve } = timers.shift();
    clock.ms = at;
    resolve();
    await new Promise((settled) => { setImmediate(settled); });
  }
  // The wait still open at the end counts too.
  for (const order of orders.values()) order.longestWait = Math.max(order.longestWait, endMs - order.waitsSince);
  return orders;
}

for (const [title, buyers] of [
  ['one buyer alternates two orders at once and another claims every minute', [{ jobIds: ['A1', 'A2'], everyMs: SECOND }, { jobIds: ['C'], everyMs: MINUTE }]],
  ['one of two orders is claimed again at once', [{ jobIds: ['A'], everyMs: SECOND }, { jobIds: ['B'], everyMs: MINUTE }]],
  ['three orders are claimed every minute', ['A', 'B', 'C'].map((jobId) => ({ jobIds: [jobId], everyMs: MINUTE }))],
  ['two orders are claimed every 90 seconds', ['A', 'B'].map((jobId) => ({ jobIds: [jobId], everyMs: 1.5 * MINUTE }))],
]) {
  test(`with an operator who never answers every order asks within its bound: ${title}`, async () => {
    const orders = await claimsOverTime(buyers.map((buyer, at) => ({ ...buyer, startsAt: at * SECOND })), 6);
    // The bound: for each other order the time its place is kept and one attempt, and the order's own claim interval once per order and
    // once more. A buyer of two orders comes back to one of them only after claiming the other.
    for (const { jobIds, everyMs } of buyers) for (const jobId of jobIds) {
      const { asks, longestWait } = orders.get(jobId), bound = (orders.size - 1) * (KEEP_MS + LEASE_MS) + (orders.size + 1) * jobIds.length * (everyMs + READ_MS);
      assert.ok(asks.length > 0 && longestWait <= bound, `${jobId}: ${asks.length} asks, longest wait ${longestWait / MINUTE} min of ${bound / MINUTE}`);
    }
    const all = [...orders.values()].flatMap(({ asks }) => asks).sort((one, other) => one.from - other.from);
    assert.ok(all.every(({ from }, at) => at === 0 || from >= all[at - 1].to), 'no two asks are open at once');
  });
}
