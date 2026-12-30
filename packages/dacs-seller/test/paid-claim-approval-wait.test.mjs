// Paid orders whose operator does not answer in time, over the shipped host and the real approval channel. An order's first claim asks
// nothing; each later claim asks until about 90 seconds before its attempt's lease ends. Its request has expired by then, so no answer is
// signed for it. That spends none of the 16 attempts, no order keeps another one from its ask, and an order approved in the end is signed
// once and sent once.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { windowDeployment } from './helpers/asked-line-deployment.mjs';
const { DACS_SELLER_HTTP_PATHS: PATHS, inspectWireOperation, openWireRequestJournal } = await import('@kynesyslabs/dacs/wire');
const { AFTER_LEASE_MS, brief, claimMoments } = await import('./helpers/claim-moments.mjs');
const { jsonResponse, T0 } = await import('./helpers/seller-node-wallet-world.mjs');
const { resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { withOwnKeyObject } = await import('./helpers/agent-signing.mjs');
// After the host world, which puts the client's purchase admission under the test's control before the kit loads it.
const { privateDirectory, watched } = await import('./helpers/approval-channel-world.mjs');
const { openApprovalChannel } = await import('../src/cli/approval-channel.mjs');
const { approvalIdOfName, approvalPaths, decisionRecord } = await import('../src/cli/approval-files.mjs');
const { publishFileExclusive } = await import('../src/devnet-demo/durable-file.mjs');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');

const TEST = { timeout: 1_200_000 };
const ATTEMPT_LIMIT = 16;
const LEASE_MS = 300_000;
const STEP_MS = 10_000;
// The start of the logical address of each record a paid order's claim writes, in the order it writes them.
const RECORDS = [['payment evidence', (jobId) => `dacs4:payment:${jobId}:`], ['Deliverable', deliverableAddress], ['delivery evidence', deliveryEvidenceAddress]];
const EVIDENCE = RECORDS[0][1];

// The run that delivers an order renews its one-minute lease with a timer of this length, which real time drives. Here it follows the
// test's clock `now`: `renew()` runs each such timer that is due and resolves once the run has set its next one. The timer functions are
// replaced by hand, because a mock of the test runner keeps every call and a claim makes very many.
const RENEW_EVERY_MS = 20_000;
// Waits until `check()` answers truthy and resolves that answer. File work takes as long as the disk needs while the test's clock stands
// still, so only the end of the test ends the wait early.
async function reached(t, check, what) {
  for (;;) {
    const answer = check();
    if (answer) return answer;
    if (t.signal.aborted) throw new Error(`TEST ${what} was not reached before the test ended`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
function leaseRenewals(t, now) {
  const timers = new Map(), { setTimeout: start, clearTimeout: stop } = globalThis;
  globalThis.setTimeout = (run, ms, ...args) => {
    const handle = start(run, ms, ...args);
    if (ms === RENEW_EVERY_MS) timers.set(handle, { run, due: now() + ms });
    return handle;
  };
  globalThis.clearTimeout = (handle) => { timers.delete(handle); stop(handle); };
  t.after(() => Object.assign(globalThis, { setTimeout: start, clearTimeout: stop }));
  return async () => {
    for (const [handle, { run }] of [...timers].filter(([, timer]) => timer.due <= now())) {
      clearTimeout(handle);
      const others = timers.size;
      run();
      await reached(t, () => timers.size > others, 'the renewed lease');
    }
  };
}

/**
 * The resume world with the operator's approval channel. `decide(address)` says how the operator answers the ask for the CREATE at
 * `address` as it opens: 'approve' (the default), 'decline', or null for no answer. While an unanswered ask is open, `wait()` runs before
 * each poll of the channel; by default it moves the clock on. `asks(address)` is the time of each ask that opened for an address starting
 * with `address`. `claim(jobId, options)` is the buyer's next claim, past the lease. `operation(jobId)` is the order's payment operation
 * as the wire journal reports it, and `spent(jobId)` how many of its attempts the order used up. `restart()` closes the channel, restarts
 * the host and opens a new channel. `options` are the resume world's own.
 */
async function approvalWorld(t, options = {}) {
  const directory = privateDirectory(t), paths = approvalPaths(directory), lifecycle = new AbortController(), opened = [];
  const now = () => w.r?.clock.now() ?? T0, renew = leaseRenewals(t, now);
  const w = { r: null, moments: null, decide: () => 'approve', wait: async () => { w.r.clock.advance(STEP_MS); await renew(); } };
  let channel, poll;
  const openChannel = async () => {
    channel = await openApprovalChannel({ dataDirectory: directory, signal: lifecycle.signal, clock: { wall: now, monotonic: now },
      timer: { every: (ms, run) => { poll = run; return () => {}; } } });
  };
  // An ask that ends before it is published needs no decision.
  const publishDecision = async (asked, approvalHash, decision) => {
    const pending = () => readdirSync(paths.pending).filter(approvalIdOfName).map((name) => JSON.parse(readFileSync(join(paths.pending, name), 'utf8')));
    const { approvalId } = await reached(t, () => (asked.settled ? {} : pending().find((ask) => ask.approvalHash === approvalHash)), 'the published ask');
    if (approvalId !== undefined) await publishFileExclusive(join(paths.decisions, `${approvalId}.json`), JSON.stringify(decisionRecord({ approvalId, approvalHash, decision, decidedAt: now() })));
  };
  const operator = async (record) => {
    const address = record.request.content.logicalAddress, asked = watched(channel.authorize(record));
    await new Promise((resolve) => setImmediate(resolve));
    if (!asked.settled) {
      opened.push({ address, at: now() });
      const decision = w.decide(address);
      if (decision !== null) await publishDecision(asked, record.approvalHash, decision);
      while (!asked.settled) { if (decision === null) await w.wait(); await poll(); }
    }
    await asked.done;
    if (asked.error) throw asked.error;
    return asked.value;
  };
  await openChannel();
  t.after(() => lifecycle.abort());
  const r = await resumeHostWorld(t, { operator, ...options }), moments = claimMoments(r);
  const operation = (jobId) => inspectWireOperation(openWireRequestJournal(join(r.files.dataDirectory, 'wire-journal'), { leaseMs: LEASE_MS, clock: now }),
    { seller: r.world.signer.claim, jobId, path: PATHS.payments });
  return Object.assign(w, { r, moments, operator,
    asks: (address) => opened.filter((ask) => ask.address.startsWith(address)).map(({ at }) => at),
    claim: (jobId, options) => { r.clock.advance(AFTER_LEASE_MS); return r.payment(jobId, options); },
    operation, spent: (jobId) => operation(jobId).superseded,
    restart: async () => { await channel.close(); await moments.restart(); await openChannel(); } });
}
// A new paid order after its first claim, whose CREATEs at `unanswered` the operator does not answer.
async function unansweredOrder(w, suffix, unanswered = EVIDENCE) {
  const jobId = resumeJob(suffix);
  w.decide = (address) => (address.startsWith(unanswered(jobId)) ? null : 'approve');
  await w.r.pay(jobId);
  return jobId;
}

test('an order\'s first claim answers `held` without asking the operator, and the next claim asks at once', TEST, async (t) => {
  const w = await approvalWorld(t), jobId = resumeJob(1);
  w.decide = (address) => (address.startsWith(EVIDENCE(jobId)) ? null : 'approve');
  const first = await w.r.pay(jobId);
  assert.deepEqual([first.status, first.body.status, w.asks(EVIDENCE(jobId))], [200, 'held', []], brief(first));
  w.decide = () => 'approve';
  w.moments.assertDelivered(jobId, await w.r.payment(jobId));
});

for (const [index, [record, addressOf]] of RECORDS.entries()) {
  test(`a paid order whose ${record} ask stays unanswered in more claims than there are attempts, with one restart, is delivered once after it is approved`, TEST, async (t) => {
    const w = await approvalWorld(t), jobId = await unansweredOrder(w, 10 + index, addressOf);
    for (let claims = 1; claims <= ATTEMPT_LIMIT + 1; claims += 1) {
      if (claims === ATTEMPT_LIMIT / 2) await w.restart();
      const held = await w.claim(jobId);
      assert.deepEqual([held.status, held.body.error, w.asks(addressOf(jobId)).length, w.spent(jobId)], [408, 'peer_expired', claims, 0], `claim ${claims}: ${brief(held)}`);
    }
    w.decide = () => 'approve';
    w.moments.assertDelivered(jobId, await w.claim(jobId));
  });
}

test('two paid orders, neither answered: the one that claims every minute is asked within ten minutes while the other one claims again at once', TEST, async (t) => {
  const w = await approvalWorld(t), { clock, payment } = w.r, CLAIM_EVERY_MS = 60_000, BOUND_MS = 606_000;
  const eager = await unansweredOrder(w, 20), patient = await unansweredOrder(w, 21);
  w.decide = () => null;
  clock.advance(AFTER_LEASE_MS);
  const asked = () => w.asks(EVIDENCE(patient)).filter((at) => at >= start).at(0);
  let start = clock.now(), due = start, claiming = false;
  const patientClaims = async () => {
    if (claiming || clock.now() < due) return;
    claiming = true;
    due = clock.now() + CLAIM_EVERY_MS;
    await payment(patient);
    claiming = false;
  };
  w.wait = async () => { clock.advance(STEP_MS); await patientClaims(); };
  while (asked() === undefined && clock.now() - start <= BOUND_MS) {
    await payment(eager);
    clock.advance(STEP_MS);
    await patientClaims();
  }
  assert.ok(w.asks(EVIDENCE(eager)).some((at) => at >= start), 'the eager order was asked too');
  assert.ok(asked() - start <= BOUND_MS, `the patient order's ask opened after ${(asked() - start) / 1000} s`);
});

test('an explicit resume whose ask stays unanswered more often than there are attempts sends nothing, and the same signed CREATE is sent once after it is approved', TEST, async (t) => {
  const w = await approvalWorld(t, { keyed: withOwnKeyObject, deployment: windowDeployment(t) }), { r } = w, jobId = resumeJob(30), address = deliverableAddress(jobId);
  await r.pay(jobId, { withhold: address });
  const withheld = await r.withholding(jobId, () => w.claim(jobId), address);
  assert.equal(withheld.body.cause, 'explicit_resume_required', brief(withheld));
  const scope = await r.scope(jobId, address), kept = r.withheldTransaction(jobId, address);
  // The host reserves the next confirmation interval before asking, even if the operator never answers.
  let interval = 600_000;
  const resume = () => {
    r.clock.advance(interval - AFTER_LEASE_MS);
    interval = Math.min(interval * 2, 86_400_000);
    return w.claim(jobId, { resume: { ...scope }, address });
  };
  const before = w.asks(address).length;
  // The withheld claim left its attempt open, as every withheld CREATE does; that one is spent, and no other.
  const WITHHELD = 1;
  w.decide = () => null;
  for (let resumes = 1; resumes <= ATTEMPT_LIMIT + 1; resumes += 1) {
    const refused = await resume();
    assert.deepEqual([refused.status, refused.body.error, w.asks(address).length - before, r.broadcasts(jobId, address), w.spent(jobId)], [408, 'peer_expired', resumes, [], WITHHELD], `resume ${resumes}: ${brief(refused)}`);
  }
  w.decide = () => 'approve';
  const sent = await resume();
  assert.equal(sent.status, 200, brief(sent));
  assert.deepEqual([r.broadcasts(jobId, address), (await r.signatures(jobId, address)).resumed], [[kept], 1], 'the kept CREATE, signed once, is sent once');
});

test('a withheld Deliverable blocks another paid order on the same wallet only until the explicit resume', TEST, async (t) => {
  const w = await approvalWorld(t, { deployment: windowDeployment(t) }), { r } = w, other = await unansweredOrder(w, 35), jobId = resumeJob(36), address = deliverableAddress(jobId);
  await r.pay(jobId, { withhold: address });
  await r.withholding(jobId, () => w.claim(jobId), address);
  const scope = await r.scope(jobId, address), kept = r.withheldTransaction(jobId, address), before = w.asks(address).length;
  r.clock.advance(600_000 - AFTER_LEASE_MS);
  const busy = await w.claim(other);
  assert.deepEqual([busy.status, busy.body.status, busy.body.anchorError?.code], [200, 'held', 'signer_lane_busy'], brief(busy));
  assert.deepEqual([w.asks(EVIDENCE(other)), r.broadcasts(jobId, address)], [[], []]);
  await r.payment(jobId, { resume: { ...scope }, address });
  assert.deepEqual([w.asks(address).length - before, r.broadcasts(jobId, address)], [1, [kept]]);
  const held = await w.claim(other);
  assert.deepEqual([held.status, held.body.error, w.asks(EVIDENCE(other)).length], [408, 'peer_expired', 1], brief(held));
  w.decide = () => 'approve';
  w.moments.assertDelivered(jobId, await w.claim(jobId));
  w.moments.assertDelivered(other, await w.claim(other));
});

test('an explicit resume is asked at once while another paid order\'s ask is open', TEST, async (t) => {
  // Use independent wallet lanes on the same operator channel so the first
  // order can actually open an ask while the second holds signed bytes.
  const deployment = windowDeployment(t), w = await approvalWorld(t, { deployment }), other = await unansweredOrder(w, 35);
  const r = await resumeHostWorld(t, { deployment, operator: w.operator }), jobId = resumeJob(36), address = deliverableAddress(jobId);
  claimMoments(r); // Give writes after the lease their own confirmed blocks on this node too.
  await r.pay(jobId, { withhold: address });
  w.r.clock.advance(AFTER_LEASE_MS);
  r.clock.advance(AFTER_LEASE_MS);
  await r.withholding(jobId, () => r.payment(jobId), address);
  const scope = await r.scope(jobId, address), before = w.asks(address).length, wait = w.wait;
  const kept = r.withheldTransaction(jobId, address);
  let asked = null;
  w.wait = async () => {
    w.wait = wait;
    await r.payment(jobId, { resume: { ...scope }, address });
    asked = w.asks(address).length - before;
    await wait();
  };
  r.clock.advance(600_000);
  w.r.clock.advance(600_000 - AFTER_LEASE_MS);
  const held = await w.claim(other);
  assert.deepEqual([held.status, held.body.error, asked], [408, 'peer_expired', 1], brief(held));
  assert.deepEqual([r.broadcasts(jobId, address), (await r.signatures(jobId, address)).resumed], [[kept], 1]);
});

test('a clean close while a paid order\'s ask is open spends at most one attempt, and the first claim after the restart asks again', TEST, async (t) => {
  const w = await approvalWorld(t), jobId = await unansweredOrder(w, 40), before = w.asks(EVIDENCE(jobId)).length;
  let restarted = null;
  w.wait = () => { restarted ??= w.restart(); };
  await w.claim(jobId).catch(() => {});
  await restarted;
  assert.equal(w.asks(EVIDENCE(jobId)).length, before + 1, 'the close ended the open ask');
  w.decide = () => 'approve';
  const delivered = await w.claim(jobId);
  assert.equal(w.asks(EVIDENCE(jobId)).length, before + 2);
  w.moments.assertDelivered(jobId, delivered);
});

test('a declined payment evidence CREATE leaves a paid order `held`, and the next claim asks again', TEST, async (t) => {
  const w = await approvalWorld(t), jobId = await unansweredOrder(w, 50), before = w.asks(EVIDENCE(jobId)).length;
  w.decide = () => 'decline';
  const declined = await w.claim(jobId);
  assert.deepEqual([declined.status, declined.body.status, w.asks(EVIDENCE(jobId)).length], [200, 'held', before + 1], brief(declined));
  w.decide = () => 'approve';
  w.moments.assertDelivered(jobId, await w.claim(jobId));
});

test('a paid order whose claims really fail as often as there are attempts ends in seller_effect_unresolved', TEST, async (t) => {
  const w = await approvalWorld(t), jobId = resumeJob(60);
  for (let claims = 1; claims <= ATTEMPT_LIMIT; claims += 1) {
    const from = w.moments.log().length, attempt = claims - 1;
    // The node fails only once this claim holds its own attempt: a read of the claim before may end after that claim's answer.
    const claimed = () => w.moments.log().slice(from).some(({ event }) => event.startsWith('pay:')) && w.operation(jobId).attempt === attempt;
    const restore = w.r.world.addReply(() => (claimed() ? jsonResponse({ result: 500, response: 'TEST the node does not answer', require_reply: false, extra: null }) : undefined));
    const failed = await (claims === 1 ? w.r.pay(jobId) : w.claim(jobId)), { state, attempt: latest } = w.operation(jobId);
    restore();
    assert.deepEqual([failed.status, state, latest], [503, 'pending', attempt], `claim ${claims}: ${brief(failed)}`);
  }
  const last = await w.claim(jobId);
  assert.deepEqual([last.status, last.body.error, w.spent(jobId)], [500, 'seller_effect_unresolved', ATTEMPT_LIMIT], brief(last));
});
