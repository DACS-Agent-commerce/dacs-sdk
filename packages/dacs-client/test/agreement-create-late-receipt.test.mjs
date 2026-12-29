import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';

const { holdsLane } = await import('../src/dacs/sr2-plan.mjs');
const { walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
const CLAIM = 'protocol_wallet_anchor_claimed', RELEASE = 'protocol_wallet_anchor_not_issued';
const READ = 'protocol_wallet_anchor_read_back', REFUSED = 'protocol_wallet_anchor_release_refused';

async function issued(t, end = 'cancelled') {
  const host = { reads: 0, answer: record => record };
  const w = agreementCreateWorld(t, {
    onAgreementCreateClaimed({ operationId, request }) {
      w.db.prepare('INSERT INTO requests VALUES (?, ?)').run(operationId, JSON.stringify(request));
    },
    readAgreementDelivery({ operationId }) {
      host.reads++;
      return host.answer({ complete: true, operationId, delivery: structuredClone(host.delivery) });
    },
  });
  w.db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY, body TEXT)');
  const id = w.purchase();
  w.at = point => { if (point === 'handoff') throw new Error('TEST stop after handoff'); };
  await w.submit(id);
  w.at = undefined;
  const [claim] = w.events(id, CLAIM), { accountId, termsHash, terms } = w.row(id), { network, chainIdentity } = w.source.pins;
  const request = JSON.parse(w.db.prepare('SELECT body FROM requests WHERE id = ?').get(id).body).params[0];
  const mark = { deliveryId: 'page-' + id, accountId, operationId: id, termsHash, wallet: terms.buyer.wallet,
    jobId: terms.protocol.jobId, network, chainIdentity, ...claim, state: 'claimed' };
  host.delivery = { state: 'claimed', requestHash: claim.requestHash };
  if (end === 'cancelled') await w.cancel(id);
  else {
    w.passWindow(id);
    w.ops.transition(id, 'agreement_pending', 'expired', { data: { reason: 'approval window elapsed' } });
  }
  host.delivery = { state: 'retired', requestHash: claim.requestHash, signer: 'closed-unused', mark };
  assert.equal((await w.planOf(id)).stage, 'handoff-issued');
  assert.equal(w.node.broadcasts, 0);
  return { w, id, claim, host, mark, tx: w.signCreate(request.transaction.content) };
}

async function stopRelease(w, id, stage) {
  w.onPut = (_, row) => { if (row.stage === stage) throw new Error('TEST stop before ' + stage); };
  await assert.rejects(w.retire(id), /TEST stop before/);
  w.onPut = undefined;
  w.reopen();
  assert.equal(w.events(id, RELEASE).length, 1);
  assert.equal((await w.planOf(id)).stage, 'handoff-issued');
}

const activity = w => [w.wallet.requests, w.node.broadcasts, w.sellerCalls];
const approval = (w, id) => w.row(id).state.protocol.sessionBegin.approvalSnapshot.approved;
const lane = (w, plan) => walletLaneKey(walletLane({ ...w.source.pins, address: plan.owner }));

async function verified({ w, id, claim, mark, tx }, before, counts) {
  const row = w.row(id), plan = await w.planOf(id);
  assert.equal(row.status, 'cancelled');
  assert.equal(row.state.protocol.agreement, undefined);
  assert.deepEqual(approval(w, id), before);
  assert.equal(row.state.protocol.walletAnchorReceipt.transactionRef.value, tx.hash);
  assert.equal(plan.stage, 'verified');
  assert.equal(plan.transactionHash, tx.hash);
  assert.deepEqual(plan.authorizedTransaction, tx);
  assert.equal(await holdsLane(plan, plan.writer, w.journal, w.source), false);
  assert.deepEqual(w.events(id, CLAIM), [claim]);
  assert.deepEqual(w.events(id, RELEASE).map(e => e.hostDeliveryId), [mark.deliveryId]);
  assert.deepEqual(w.events(id, READ).map(e => e.transactionHash), [tx.hash]);
  assert.deepEqual(activity(w), counts);
}

async function guard(w, next) {
  assert.deepEqual(await w.reachGuard(next), { offered: 'offered', guard: 'broadcast-accepted', issued: true });
}

for (const stage of ['key-closed', 'denied-unsigned']) {
  test('the original CREATE appears after a stop before ' + stage, async t => {
    const world = await issued(t), { w, id, tx, claim } = world, before = approval(w, id);
    await stopRelease(w, id, stage);
    w.node.take(tx);
    const counts = activity(w);
    w.node.listed = false;
    await w.recheck(id);
    assert.deepEqual(w.events(id, READ), []);
    const held = await w.planOf(id);
    assert.equal(held.stage, 'handoff-issued');
    assert.equal(await holdsLane(held, held.writer, w.journal, w.source), true);
    w.reopen();
    w.node.listed = true;
    assert.deepEqual(await w.protocol.readClaimedCreate(w.row(id)), { txHash: tx.hash, nonce: claim.nonce });
    assert.equal((await w.planOf(id)).stage, 'handoff-issued');
    await w.recheck(id);
    w.reopen();
    await w.recheck(id);
    await verified(world, before, counts);
    const record = await w.journal.get(lane(w, await w.planOf(id)));
    assert.deepEqual([record.stage, record.hash], ['broadcast-accepted', tx.hash]);
    const next = w.purchase();
    await w.submit(next);
    await guard(w, next);
  });
}

test('an issued request without the release event still needs its original wallet evidence', async t => {
  const { w, id, tx } = await issued(t);
  w.node.take(tx);
  const plan = await w.planOf(id), counts = activity(w);
  assert.equal(await w.protocol.readClaimedCreate(w.row(id)), null);
  await w.recheck(id);
  w.reopen();
  assert.deepEqual(await w.planOf(id), plan);
  assert.deepEqual(w.events(id, READ), []);
  assert.equal(await holdsLane(plan, plan.writer, w.journal, w.source), true);
  assert.deepEqual(activity(w), counts);
});

test('retained settlement of an interrupted release can restart at each wallet write', async t => {
  const world = await issued(t), { w, id, tx } = world, before = approval(w, id);
  await stopRelease(w, id, 'denied-unsigned');
  w.node.take(tx);
  const counts = activity(w), settle = () => w.service.settleRetainedAgreement({ accountId: w.accountId, operationId: id });
  for (const stage of ['broadcast-started', 'verified', 'broadcast-accepted']) {
    let hit = false;
    w.onPut = (_, row) => {
      if (row.stage === stage) {
        hit = true;
        throw new Error('TEST stop before ' + stage);
      }
    };
    assert.equal((await settle()).verification.outcome, 'chain_unavailable');
    assert.equal(hit, true, stage);
    w.onPut = undefined;
    w.reopen();
    assert.deepEqual(w.events(id, READ), []);
  }
  assert.equal((await settle()).verification.outcome, 'verified');
  w.reopen();
  await verified(world, before, counts);
});

async function saveCopy(w, tx) {
  await w.journal.put('devnet/native-transfer/' + tx.hash, {
    hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, stage: 'broadcast-started',
  });
}

async function lateWithNext(t) {
  const world = await issued(t), { w, id, tx } = world;
  const before = approval(w, id);
  await w.retire(id);
  w.reopen();
  w.node.take(tx);
  const next = w.purchase();
  await w.submit(next);
  const later = await w.planOf(next), key = lane(w, later), record = await w.journal.get(key);
  assert.equal(later.stage, 'verified');
  return { ...world, next, before, counts: activity(w), async unchanged() {
    assert.deepEqual(await w.planOf(next), later);
    assert.deepEqual(await w.journal.get(key), record);
  } };
}

for (const when of ['before', 'after']) {
  test('a signed copy ' + when + ' the late receipt does not strand a later payment guard', async t => {
    const world = await lateWithNext(t), { w, id, tx, next, before, counts } = world;
    if (when === 'before') {
      await saveCopy(w, tx);
      w.reopen();
      w.node.listed = false;
      await w.recheck(id);
      const denied = await w.planOf(id);
      assert.equal(denied.stage, 'denied-unsigned');
      assert.equal(await holdsLane(denied, denied.writer, w.journal, w.source), true);
      assert.deepEqual(w.events(id, READ), []);
      w.node.listed = true;
    }
    await w.recheck(id);
    w.reopen();
    if (when === 'after') await saveCopy(w, tx);
    await w.recheck(id);
    w.reopen();
    await verified(world, before, counts);
    const saved = await w.planOf(id);
    assert.deepEqual(saved.anchorReceipt, w.row(id).state.protocol.walletAnchorReceipt);
    assert.equal(saved.retirement, undefined);
    await world.unchanged();
    await guard(w, next);
  });
}

for (const path of ['recheck', 'settle']) {
  test(path + ' repairs a late receipt after stops at both stores', async t => {
    const world = await lateWithNext(t), { w, id, tx, next, before, counts } = world;
    await saveCopy(w, tx);
    const read = () => path === 'recheck' ? w.recheck(id) : w.service.settleRetainedAgreement({ accountId: w.accountId, operationId: id });
    w.db.exec(`CREATE TRIGGER stop_receipt BEFORE UPDATE ON operations
      WHEN NEW.id = '${id}' AND json_extract(NEW.state, '$.protocol.walletAnchorReceipt') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'TEST-stop-before-receipt'); END`);
    await read().catch(error => assert.match(error.message, /TEST-stop-before-receipt/));
    w.reopen();
    assert.deepEqual(w.events(id, READ), []);
    assert.equal((await w.planOf(id)).stage, 'denied-unsigned');
    w.db.exec('DROP TRIGGER stop_receipt');
    let stopped = false, committed;
    w.onPut = (_, row) => {
      if (row.stage === 'verified') {
        committed = w.row(id).state.protocol.walletAnchorReceipt?.transactionRef.value;
        stopped = true;
        throw new Error('TEST stop before verified');
      }
    };
    await read().catch(error => assert.match(error.message, /TEST stop before verified/));
    w.onPut = undefined;
    w.reopen();
    assert.equal(stopped, true);
    assert.equal(committed, tx.hash);
    assert.equal(w.row(id).state.protocol.walletAnchorReceipt.transactionRef.value, tx.hash);
    const denied = await w.planOf(id);
    assert.equal(denied.stage, 'denied-unsigned');
    assert.equal(await holdsLane(denied, denied.writer, w.journal, w.source), true);
    await read();
    w.reopen();
    await verified(world, before, counts);
    await world.unchanged();
    await guard(w, next);
  });
}

for (const early of ['claimed', 'unreadable', 'changed']) for (const legacy of [false, true]) {
  test((legacy ? 'saved' : 'new') + ' ' + early + ' host refusal permits one check per submission', async t => {
    const { w, id, claim, host, mark } = await issued(t, 'expired'), next = w.purchase(), before = approval(w, id);
    const code = early === 'claimed' ? 'agreement_handoff_issued' : 'agreement_delivery_unproven';
    const data = { planId: claim.planId, code };
    if (legacy) w.ops.transition(id, 'expired', 'expired', { event: REFUSED, data });
    const once = early === 'changed' ? 2 : 1;
    host.answer = record => {
      if (early === 'claimed') return { ...record, delivery: { state: early, requestHash: claim.requestHash } };
      if (early === 'unreadable') throw new Error('TEST host unavailable');
      if (host.reads % 2 === 0) record.delivery.mark.deliveryId += '-different';
      return record;
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      w.reopen();
      await w.submit(next);
      assert.equal(host.reads, attempt * once);
      assert.deepEqual(w.events(id, REFUSED), legacy ? [data] : []);
      assert.deepEqual(w.events(id, RELEASE), []);
      assert.equal((await w.planOf(id)).stage, 'handoff-issued');
      assert.deepEqual(w.events(next, CLAIM), []);
      assert.equal(w.node.broadcasts, 0);
    }
    w.reopen();
    host.answer = record => record;
    await w.submit(next);
    w.reopen();
    assert.equal(host.reads, once * 2 + 2);
    assert.deepEqual(w.events(id, REFUSED), legacy ? [data] : []);
    assert.deepEqual(w.events(id, RELEASE).map(e => e.hostDeliveryId), [mark.deliveryId]);
    assert.deepEqual((await w.planOf(id)).retirement.mark, mark);
    assert.deepEqual([w.row(id).status, approval(w, id)], ['expired', before]);
    assert.equal(w.events(next, CLAIM).length, 1);
    assert.equal(w.node.broadcasts, 1);
    await guard(w, next);
  });
}
