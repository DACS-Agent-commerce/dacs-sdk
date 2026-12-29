// A paid order whose claim met the operator's stop: once KILL is removed, the buyer's next claim goes on and delivers, with one
// signature and one send per record. While KILL is there nothing is signed or sent, and what was sent is still read back.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { windowDeployment } from './helpers/asked-line-deployment.mjs';

const { approvedLines, resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { AFTER_LEASE_MS, brief, claimMoments } = await import('./helpers/claim-moments.mjs');
const { paymentEvidenceHostWorld } = await import('./helpers/payment-evidence-host-world.mjs');
const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
const { suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { deliverableAddress, deliveryEvidenceAddress, paymentEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { setKitOperationGuardForTest: setGuard } = await import('../src/kit-operation-guard.mjs');

const TEST = { timeout: 600_000 };
const isEffect = ({ event }) => ['sign', 'node:confirmTx', 'node:broadcastTx'].includes(event);
const suspended = async (directory) => (await suspensionState(directory)).filter((item) => item.state === 'suspended');

// A world with one measured order. `newJob()` names the next order, and `kill()` and `lift()` write and remove the KILL file.
async function stopWorld(t, options = {}) {
  const r = await resumeHostWorld(t, options), moments = claimMoments(r), directory = r.files.dataDirectory, file = join(directory, 'KILL');
  await moments.measure(resumeJob(1));
  let suffix = 1;
  return { r, moments, directory, kill: () => writeFileSync(file, ''), lift: () => rmSync(file), newJob: () => resumeJob(++suffix) };
}

// Runs `stop()` right before `moment` of a new order's claim, and resolves the order. The claim is refused and makes no effect after it.
async function stopAt({ r, moments, newJob }, moment, stop) {
  const jobId = newJob();
  // The final answer's text is the same for every claim of a delivered order; the answers before it differ from claim to claim.
  if (moment === 'answer') assert.equal((await r.pay(jobId)).body.delivery.status, 'delivered');
  let from = null;
  const hook = moments.before(moment, () => { from = moments.log().length; stop(); });
  const refused = await (moment === 'answer' ? r.payment(jobId) : r.pay(jobId));
  hook.end();
  assert.ok(hook.fired(), `the stop came before ${moment}`);
  assert.notEqual(refused.status, 200, `${moment}: the claim is refused: ${brief(refused)}`);
  assert.deepEqual(moments.log().slice(from).filter(isEffect), [], `${moment}: nothing is signed or sent after the stop`);
  return jobId;
}

// The order stopped before its send comes last: its signed CREATE holds the account's next nonce.
const STOPS = ['evidence', 'evidenceCreate', 'answer', 'evidenceSend'];

// The evidence send was marked before KILL reached the last gate. The window node
// reports a drop of the confirmed hash and a separate body search through its head.
function searchStoppedEvidence(r, jobId) {
  const address = paymentEvidenceAddress(jobId, 'demos-native:DEM', 2);
  const tx = r.withheldTransaction(jobId, address);
  assert.ok(tx);
  assert.deepEqual(r.broadcasts(jobId, address), []);
  return r.world.addReply(({ body }) => {
    const { message, data } = body?.params?.[0] ?? {};
    if (data?.hash !== tx.hash || r.node.applied.has(tx.hash)) return undefined;
    const checkedThroughBlock = r.node.head;
    if (message === 'getTransactionStatus') return Response.json({ result: 200, require_reply: false,
      response: { state: 'dropped' }, extra: null });
    if (message === 'getTxByHash') return Response.json({ result: 404, require_reply: false,
      response: null, extra: { reason: 'not_found', checkedThroughBlock } });
    return undefined;
  });
}
for (const [title, stops, restart] of [
  ['in the same process', STOPS, null],
  ['after one restart', STOPS, 'KILL removed'],
  ['after a restart under KILL', ['evidence', 'evidenceSend'], 'KILL present'],
  ['also when it came at the signatures inside the delivery evidence', ['auditCommitment', 'deliveryEvidence'], null],
]) {
  test(`a paid claim stopped by KILL delivers with one signature and one send per record once KILL is removed, ${title}`, TEST, async (t) => {
    const stoppedSend = stops.includes('evidenceSend');
    const w = await stopWorld(t, stoppedSend ? { deployment: windowDeployment(t) } : {}), jobs = [];
    for (const moment of stops) {
      if (jobs.length > 0) w.lift();
      jobs.push(await stopAt(w, moment, w.kill));
    }
    const address = stoppedSend && paymentEvidenceAddress(jobs.at(-1), 'demos-native:DEM', 2);
    const approvals = () => approvedLines(w.r, address).map(line => line.requestBytes);
    const original = stoppedSend && approvals();
    if (stoppedSend) assert.equal(original.length, 1, 'the operator approved the stopped CREATE once');
    if (restart === 'KILL present') await w.moments.restart();
    w.lift();
    if (restart === 'KILL removed') await w.moments.restart();
    if (stoppedSend) searchStoppedEvidence(w.r, jobs.at(-1));
    w.r.clock.advance(stoppedSend ? 600_000 : AFTER_LEASE_MS);
    // The order that holds the next nonce goes on first.
    for (const jobId of jobs.reverse()) w.moments.assertDelivered(jobId, await w.r.payment(jobId));
    if (stoppedSend) assert.deepEqual(approvals(), restart ? [...original, ...original] : original,
      'the live grant covers the send, and a restarted host asks again for exactly the same bytes');
    assert.deepEqual(await suspended(w.directory), [], 'no step of a paid order is suspended');
  });
}

test('a stopped paid claim whose evidence is unknown past its window delivers once after that CREATE is proven over', TEST, async t => {
  const w = await stopWorld(t, { deployment: windowDeployment(t) }), { r } = w;
  const jobId = await stopAt(w, 'evidenceSend', w.kill);
  const address = paymentEvidenceAddress(jobId, 'demos-native:DEM', 2);
  const original = r.withheldTransaction(jobId, address);
  assert.ok(original);
  const reference = original.content.reference_block, close = reference + 11, end = close + 16;
  const blocks = new Set(), searches = new Set();
  r.world.addReply(({ body }) => {
    const { message, data } = body?.params?.[0] ?? {};
    if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
    if (data?.hash !== original.hash || !['getTransactionStatus', 'getTxByHash'].includes(message)) return undefined;
    searches.add(message);
    const checkedThroughBlock = r.node.head;
    if (message === 'getTransactionStatus') return Response.json({ result: 404, require_reply: false,
      response: { state: 'unknown', checkedThroughBlock }, extra: { reason: 'not_found' } });
    return Response.json({ result: 404, require_reply: false,
      response: null, extra: { reason: 'not_found', checkedThroughBlock } });
  });
  w.lift();
  const report = head => {
    r.node.head = head;
    r.node.reportedHeight = head;
    r.clock.advance(600_000);
    return r.payment(jobId);
  };
  for (const head of [close, end - 1]) {
    const held = await report(head);
    assert.notEqual(held.body?.delivery?.status, 'delivered', brief(held));
    assert.deepEqual(r.confirms(jobId, address), [original]);
    assert.deepEqual(r.broadcasts(jobId, address), []);
    assert.deepEqual(r.broadcasts(jobId, deliverableAddress(jobId)), []);
  }
  searches.clear();
  const delivered = await report(end);
  assert.deepEqual([delivered.status, delivered.body?.status, delivered.body?.delivery?.status],
    [200, 'payment-evidenced', 'delivered'], brief(delivered));
  assert.deepEqual(searches, new Set(['getTransactionStatus', 'getTxByHash']));
  for (let height = reference; height <= end; height++) assert.ok(blocks.has(height), `searched block ${height}`);
  const sent = r.broadcasts(jobId, address);
  assert.equal(sent.length, 1);
  const [replacement] = sent;
  assert.notEqual(replacement.hash, original.hash);
  assert.equal(replacement.content.nonce, original.content.nonce);
  assert.deepEqual(r.confirms(jobId, address), [original, replacement]);
  for (const record of [deliverableAddress(jobId), deliveryEvidenceAddress(jobId)]) assert.equal(r.broadcasts(jobId, record).length, 1);
  const effects = r.effects();
  const again = await r.payment(jobId);
  assert.deepEqual(again.body?.delivery, delivered.body.delivery);
  assert.deepEqual(r.effects(), effects);
});

test('a delegated payment command stopped by KILL before the payment evidence signature signs and sends that evidence once after KILL is removed', TEST, async (t) => {
  let world = null, stops = 1;
  const kill = () => join(world.dataDirectory, 'KILL');
  world = await paymentEvidenceHostWorld(t, { afterPaymentObservation: () => { if (stops-- > 0) writeFileSync(kill(), ''); } });
  const [job] = world.jobs, txHash = job.pay();
  const refused = await job.claimOnWire(txHash, { delegated: true });
  assert.notEqual(refused.status, 200);
  assert.equal(world.counts(job.jobId).transactionSignatures, 0);
  rmSync(kill());
  const answer = await job.claimOnWire(txHash, { delegated: true });
  assert.deepEqual([answer.status, answer.body?.status], [200, 'payment-evidenced'], answer.code);
  const { transactionSignatures, broadcasts, resends, evidenceRows } = world.counts(job.jobId);
  assert.deepEqual({ transactionSignatures, broadcasts, resends, evidenceRows }, { transactionSignatures: 1, broadcasts: 1, resends: 0, evidenceRows: 1 });
});

test('while KILL is present every claim of a paid order is refused and nothing is signed or sent', TEST, async (t) => {
  const w = await stopWorld(t), jobId = await stopAt(w, 'evidence', w.kill), from = w.moments.log().length;
  for (let claims = 0; claims < 2; claims += 1) {
    w.r.clock.advance(AFTER_LEASE_MS);
    const refused = await w.r.payment(jobId);
    assert.deepEqual([refused.status, refused.body.error], [503, 'seller_stopped'], brief(refused));
  }
  assert.deepEqual(w.moments.log().slice(from).filter((entry) => isEffect(entry) || entry.event === 'agent-sign'), []);
});

test('a Deliverable sent before KILL is read back under KILL with nothing signed or sent, and the claim after KILL delivers from that CREATE', TEST, async (t) => {
  const w = await stopWorld(t), jobId = w.newJob(), address = deliverableAddress(jobId);
  let from = null;
  const remove = w.r.world.addReply((row) => {
    const call = row.body?.params?.[0];
    if (from === null && call?.extra === 'broadcastTx' && w.r.broadcasts(jobId, address).length > 0) { from = w.moments.log().length + 1; w.kill(); }
    return undefined;
  });
  const refused = await w.r.pay(jobId);
  remove();
  assert.notEqual(refused.status, 200, brief(refused));
  const [sent, ...others] = w.r.broadcasts(jobId, address), after = w.moments.log().slice(from);
  assert.deepEqual([others, after.filter(isEffect)], [[], []], 'nothing is signed or sent after the send');
  assert.ok(after.some(({ event }) => event === 'node:getTxByHash'), 'the sent CREATE is read back under KILL');
  w.lift();
  w.r.clock.advance(AFTER_LEASE_MS);
  w.moments.assertDelivered(jobId, await w.r.payment(jobId));
  assert.deepEqual(w.r.broadcasts(jobId, address), [sent]);
});

// Stops a new order right before `moment` by switching the guard off, switches it on again, and resolves the order and the kinds of the
// operations that this suspended.
async function guardOffAt(w, moment) {
  const before = (await suspended(w.directory)).map(({ operationId }) => operationId);
  const jobId = await stopAt(w, moment, () => setGuard('off'));
  setGuard('testnet-tp1');
  const added = (await suspended(w.directory)).filter(({ operationId }) => !before.includes(operationId));
  assert.ok(added.every(({ cause }) => cause === 'kit_operation_guard_off'), moment);
  return { jobId, kinds: [...new Set(added.map(({ operationId }) => operationId.replace(/[0-9a-f]{64}$/, '')))].sort() };
}
for (const [title, stops] of [
  ['a paid order\'s evidence signatures', ['evidence', 'deliveryEvidence']],
  ['the answer to a paid order\'s claim', ['answer']],
]) {
  test(`the operation guard switched off suspends ${title}, which stays suspended once the guard is on again`, TEST, async (t) => {
    t.after(() => setGuard('testnet-tp1'));
    const w = await stopWorld(t), jobs = [];
    for (const moment of stops) {
      const { jobId, kinds } = await guardOffAt(w, moment);
      jobs.push(jobId);
      assert.ok(kinds.includes(moment === 'answer' ? 'answer-' : 'signature-'), `${moment}: ${kinds}`);
    }
    const kept = (await suspended(w.directory)).map(({ operationId }) => operationId);
    w.r.clock.advance(AFTER_LEASE_MS);
    const from = w.moments.log().length;
    for (const jobId of jobs) assert.notEqual((await w.r.payment(jobId)).body?.delivery?.status, 'delivered', 'a suspended step stays refused');
    assert.deepEqual(w.moments.log().slice(from).filter(isEffect), []);
    const still = (await suspended(w.directory)).map(({ operationId }) => operationId);
    assert.deepEqual(kept.filter((id) => !still.includes(id)), [], 'what the guard suspended stays suspended');
  });
}

test('the operation guard switched off inside the pass of a paid order\'s audit commitment or payment evidence CREATE suspends that operation', TEST, async (t) => {
  t.after(() => setGuard('testnet-tp1'));
  const w = await stopWorld(t);
  assert.ok((await guardOffAt(w, 'auditCommitment')).kinds.includes('signature-'));
  assert.ok((await guardOffAt(w, 'evidenceCreate')).kinds.includes('payment-evidence-sign-'));
});

test('the operation guard switched off before a payment evidence CREATE refuses it before its pass, so it is not suspended', TEST, async (t) => {
  t.after(() => setGuard('testnet-tp1'));
  // The operator is asked for that CREATE before its pass.
  let address = null, asks = 0;
  const operator = async ({ request }) => {
    if (address !== null && JSON.stringify(request).includes(address)) { asks += 1; setGuard('off'); }
    return true;
  };
  const w = await stopWorld(t, { operator }), jobId = w.newJob();
  address = paymentEvidenceAddress(jobId, 'demos-native:DEM', 2);
  const refused = await w.r.pay(jobId);
  setGuard('testnet-tp1');
  assert.equal(asks, 1);
  assert.notEqual(refused.status, 200, brief(refused));
  assert.deepEqual(w.r.confirms(jobId, address), []);
  assert.deepEqual((await suspended(w.directory)).map(({ operationId }) => operationId).filter((id) => !id.startsWith('answer-')), []);
});

test('KILL at the signed answer to a commitment suspends that answer, and it stays refused once KILL is removed', TEST, async (t) => {
  const r = await resumeHostWorld(t), moments = claimMoments(r), jobId = resumeJob(1), kill = join(r.files.dataDirectory, 'KILL');
  await r.commit(jobId);
  await moments.measureAnswer('commitAnswer', () => r.commit(jobId));
  const hook = moments.before('commitAnswer', () => writeFileSync(kill, ''));
  assert.notEqual((await r.commit(jobId)).status, 200);
  assert.ok(hook.fired());
  hook.end();
  rmSync(kill);
  assert.deepEqual((await suspended(r.files.dataDirectory)).map(({ operationId }) => operationId.slice(0, 7)), ['answer-']);
  r.clock.advance(AFTER_LEASE_MS);
  assert.notEqual((await r.commit(jobId)).status, 200, 'the same answer stays refused');
});

test('KILL at the signed answer to a claim whose payment is rejected refuses it only while KILL is present', TEST, async (t) => {
  const world = await nativePaymentWorld(t), job = await world.purchase(), kill = join(world.dataDirectory, 'KILL');
  const { script } = world.node;
  const txHash = world.node.pay({ from: world.buyerKey.address, to: job.payout.payeeAddress, amountOs: '1' });
  const first = await job.claimOnWire(txHash);
  assert.deepEqual([first.status, first.body?.status], [200, 'rejected'], brief(first));
  // KILL appears as the claim reads the transfer: the answer is all it still has to sign.
  script.onRead = ({ hash }) => { if (hash === txHash) writeFileSync(kill, ''); };
  assert.notEqual((await job.claimOnWire(txHash)).status, 200);
  script.onRead = null;
  rmSync(kill);
  const again = await job.claimOnWire(txHash);
  assert.deepEqual([again.status, again.body], [200, first.body], brief(again));
  assert.deepEqual([world.counts.evidenceSignatures, world.counts.walletSignatures, world.counts.walletBroadcasts], [0, 0, 0], 'nothing is signed or sent for the unpaid order');
});
