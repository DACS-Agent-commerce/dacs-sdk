import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';

const { holdsLane } = await import('../src/dacs/sr2-plan.mjs');
const { keyCallLane, walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
const CLAIM = 'protocol_wallet_anchor_claimed', RELEASE = 'protocol_wallet_anchor_not_issued';

// The host saves the request inside the claim transaction. Its page fetches that exact request once.
// Stopping the handoff write leaves the host with the same claim but the journal still prepared.
async function fetched(t, { stop = 'handoff', end = 'close' } = {}) {
  const host = { reads: [], change: answer => answer };
  const w = agreementCreateWorld(t, {
    onAgreementCreateClaimed({ operationId, requestHash, request }) {
      w.db.prepare('INSERT INTO requests VALUES (?, ?, ?, NULL)').run(operationId, requestHash, JSON.stringify(request));
    },
    readAgreementDelivery({ operationId }) {
      host.reads.push(inTransaction(w.db));
      const row = w.db.prepare('SELECT delivery FROM requests WHERE id = ?').get(operationId);
      return host.change({ complete: true, operationId, delivery: JSON.parse(row.delivery) });
    },
  });
  w.db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY, hash TEXT, body TEXT, delivery TEXT)');
  const id = w.purchase();
  w.at = point => { if (point === stop) throw new Error('TEST stop at ' + point); };
  if (stop === 'prepared') w.onPut = (_, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST stop before handoff'); };
  await w.submit(id);
  w.at = w.onPut = undefined;
  const { hash: requestHash, body } = w.db.prepare('SELECT hash, body FROM requests WHERE id = ?').get(id);
  const [claim] = w.events(id, CLAIM), plan = await w.planOf(id), request = JSON.parse(body).params[0];
  assert.equal(claim.requestHash, requestHash);
  assert.equal(plan.stage, stop === 'prepared' ? 'prepared' : 'handoff-issued');
  assert.equal(w.node.broadcasts, 0);
  const { accountId, termsHash, terms } = w.row(id), { network, chainIdentity } = w.source.pins;
  const mark = { deliveryId: 'page-' + id, accountId, operationId: id, termsHash, wallet: terms.buyer.wallet,
    jobId: terms.protocol.jobId, network, chainIdentity, ...claim, state: 'claimed' };
  const delivery = { state: 'retired', requestHash, signer: 'closed-unused', mark };
  const save = w.db.prepare('UPDATE requests SET delivery = ? WHERE id = ?');
  save.run(JSON.stringify({ state: 'claimed', requestHash }), id);
  if (end === 'close') await w.cancel(id);
  if (end === 'decline') w.ops.transition(id, 'agreement_pending', 'agreement_rejected');
  if (end === 'expiry') {
    w.passWindow(id);
    w.ops.transition(id, 'agreement_pending', 'expired', { data: { reason: 'approval window elapsed' } });
  }
  save.run(JSON.stringify(delivery), id);
  const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress }));
  const held = async (label, error) => {
    const before = await w.planOf(id), purchase = w.row(id), call = await w.journal.get(key);
    const requests = w.wallet.requests, broadcasts = w.node.broadcasts;
    await assert.rejects(w.retire(id), error, label);
    assert.deepEqual(await w.planOf(id), before, label);
    assert.deepEqual(w.row(id), purchase, label);
    assert.deepEqual(await w.journal.get(key), call, label);
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [requests, broadcasts], label);
    assert.deepEqual(w.events(id, RELEASE), [], label);
    assert.equal(await holdsLane(before, plan.writer, w.journal, w.source), true, label);
  };
  return { w, id, claim, key, host, mark, held, plan, signed: () => w.signCreate(request.transaction.content) };
}

async function nextPurchase(w, next = w.purchase()) {
  const requests = w.wallet.requests, broadcasts = w.node.broadcasts;
  await w.submit(next);
  assert.equal(w.row(next).state.protocol.stage, 'agreement-anchored', JSON.stringify(w.row(next).state.protocol.attempts));
  assert.equal(w.events(next, CLAIM).length, 1);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [requests + 1, broadcasts + 1]);
  assert.equal((await w.planOf(next)).stage, 'verified');
  return next;
}

for (const end of ['decline', 'close', 'expiry']) for (const restart of [false, true]) {
  test(end + ' with an unused signer releases the wallet' + (restart ? ' across a restart' : ' on the next purchase'), async t => {
    const { w, id, key, mark, host, claim } = await fetched(t, { end });
    const approved = () => w.row(id).state.protocol.sessionBegin.approvalSnapshot.approved;
    const before = approved(), status = w.row(id).status;
    assert.equal(before.approvedAmountOs, w.row(id).terms.price.amountOs);
    if (restart) {
      w.reopen();
      assert.deepEqual(await w.retire(id), { retired: true });
      w.reopen();
    }
    const next = await nextPurchase(w), plan = await w.planOf(id);
    assert.equal(plan.stage, 'denied-unsigned');
    assert.deepEqual(plan.retirement.mark, mark);
    assert.deepEqual(await w.journal.get(key), { stage: 'key-closed', requestHash: claim.requestHash });
    assert.equal(await holdsLane(plan, plan.writer, w.journal, w.source), false);
    assert.deepEqual(w.events(id, RELEASE).map(e => [e.reason, e.hostDeliveryId]), [['handoff-never-signed', mark.deliveryId]]);
    assert.deepEqual(host.reads, [true, true]);
    assert.deepEqual([w.row(id).status, approved()], [status, before]);
    assert.deepEqual(await w.reachGuard(next), { offered: 'offered', guard: 'broadcast-accepted', issued: true });
  });
}

test('the same proof retires a fetched request whose handoff write was interrupted', async t => {
  const { w, id, mark } = await fetched(t, { stop: 'prepared' });
  w.reopen();
  await nextPurchase(w);
  const plan = await w.planOf(id);
  assert.equal(plan.stage, 'denied-unsigned');
  assert.deepEqual(plan.retirement.mark, mark);
  assert.deepEqual(await w.retire(id), { retired: true });
});

test('each field of the claim and delivery must agree and the answer must be exact and synchronous', async t => {
  const { w, id, host, mark, held, signed } = await fetched(t);
  const wrong = { code: 'agreement_delivery_unproven' };
  const change = async (label, edit) => {
    host.change = answer => { edit(answer, answer.delivery, answer.delivery.mark); return answer; };
    await held(label, wrong);
  };
  for (const name of Object.keys(mark)) {
    await change('missing ' + name, (_, d, m) => { delete m[name]; });
    await change('different ' + name, (_, d, m) => {
      m[name] = name === 'deliveryId' ? '' : name === 'nonce' ? m[name] + 1 : m[name] + 'x';
    });
  }
  await change('extra mark data', (_, d, m) => { m.unexpected = 1; });
  await change('nonenumerable member', (_, d, m) => Object.defineProperty(m, 'wallet', { enumerable: false }));
  await change('accessor', (_, d, m) => Object.defineProperty(m, 'wallet', { get: () => mark.wallet }));
  await change('incomplete', r => { r.complete = false; });
  await change('different operation', r => { r.operationId += 'x'; });
  await change('extra envelope data', r => { r.extra = true; });
  await change('extra delivery data', (_, d) => { d.extra = true; });
  await change('different request', (_, d) => { d.requestHash += 'x'; });
  await change('still claimed', (_, d) => { d.state = 'claimed'; });
  await change('missing mark', (_, d) => { delete d.mark; });
  await change('missing signer', (_, d) => { delete d.signer; });
  await change('signed result', (_, d) => { d.signer = { signedTransaction: signed(), closingBlock: { number: 7, hash: 'a'.repeat(64) } }; });
  host.change = () => null;
  await held('missing record', wrong);
  host.change = () => { throw new Error('TEST delivery unreadable'); };
  await held('unreadable record', wrong);
  host.change = answer => Promise.resolve(answer);
  await held('Promise', wrong);
  host.change = answer => { const { state, requestHash } = answer.delivery; return { ...answer, delivery: { state, requestHash } }; };
  await held('two-field retirement', { code: 'agreement_handoff_issued' });
  host.change = answer => answer;
  assert.deepEqual(await w.retire(id), { retired: true });
});

test('a closure cannot retire a purchase that is still open', async t => {
  const { held } = await fetched(t, { end: 'open' });
  await held('open', { code: 'invalid_state' });
});

test('the signed dispatch history alone contradicts the host', async t => {
  const { held } = await fetched(t, { stop: 'signed' });
  await held('history', { code: 'agreement_signed_record_present' });
});

for (const [where, code] of [
  ['wallet', 'agreement_signed_record_present'],
  ['native intent', 'agreement_signed_record_present'],
  ['authorization', 'agreement_handoff_issued'],
  ['payload', 'agreement_delivery_unproven'],
  ['transaction hash', 'agreement_signed_record_present'],
]) {
  test('a signed copy in the ' + where + ' keeps the plan held', async t => {
    const { w, plan, signed, held } = await fetched(t), tx = signed();
    const record = { hash: tx.hash, nonce: plan.nonce, signedTransaction: tx, stage: 'broadcast-started' };
    if (where === 'wallet') await w.journal.put(walletLaneKey(walletLane({ ...w.source.pins, address: plan.owner })), record);
    else if (where === 'native intent') await w.journal.put('devnet/native-transfer/' + tx.hash, record);
    else {
      const field = where === 'payload' ? { payload: tx } : where === 'authorization' ? { authorizedTransaction: tx } : { transactionHash: tx.hash };
      await w.journal.put('sr2/adapter/' + plan.planId, { ...plan, ...field });
    }
    await held(where, { code });
  });
}

for (const stage of ['key-called', 'unknown']) {
  test('a local ' + stage + ' key row holds against a host closure', async t => {
    const { w, key, claim, held } = await fetched(t);
    const row = { stage, requestHash: claim.requestHash, requestId: 'local', hash: 'd'.repeat(64), nonce: claim.nonce, referenceBlock: 5 };
    await w.journal.put(key, row);
    await held(stage, { code: stage === 'key-called' ? 'agreement_handoff_issued' : 'agreement_handoff_unproven' });
    assert.deepEqual(await w.journal.get(key), row);
  });
}

test('another open plan on this wallet prevents retirement', async t => {
  const { w, plan, held } = await fetched(t), planId = 'c'.repeat(64);
  await w.journal.put('sr2/adapter/' + planId, { ...plan, planId, stage: 'prepared', logicalAddress: plan.logicalAddress + '-other' });
  await held('other plan', { code: 'agreement_lane_held' });
});

for (const state of ['occupied', 'unclear', 'failed']) {
  test('an ' + state + ' address read holds the wallet and the next submission asks again', async t => {
    const { w, id, claim, signed, plan, key } = await fetched(t, { end: 'expiry' });
    const { fetch } = w.node, reads = [];
    let blocked = true;
    w.node.fetch = async (url, options) => {
      if (new URL(url).pathname === '/storage-program/' + claim.nativeAddress) {
        reads.push(inTransaction(w.db));
        if (blocked && state === 'failed') throw new Error('TEST address unavailable');
        if (blocked && state === 'unclear') return Response.json({ success: false });
      }
      return fetch(url, options);
    };
    w.node.indexed = false;
    if (state === 'occupied') w.node.created.push(signed());
    w.reopen();
    const next = w.purchase();
    await w.submit(next);
    assert.deepEqual(reads, [false]);
    assert.deepEqual(await w.planOf(id), plan);
    assert.equal(await w.journal.get(key), undefined);
    assert.deepEqual(w.events(id, RELEASE), []);
    assert.deepEqual(w.events(id, 'protocol_wallet_anchor_release_refused'), []);
    assert.deepEqual(w.events(next, CLAIM), []);
    blocked = false;
    w.node.created.length = 0;
    w.node.indexed = true;
    await nextPurchase(w, next);
    assert.deepEqual(reads, [false, false]);
  });
}

test('the marked answer must stay the same while the address is read', async t => {
  const { w, host, held } = await fetched(t);
  w.node.before = name => {
    if (name === 'storage-program') host.change = answer => {
      answer.delivery.mark.deliveryId += '-other';
      return answer;
    };
  };
  await held('changed delivery', { code: 'agreement_delivery_unproven' });
  assert.deepEqual(host.reads, [true, true]);
});

test('a signed copy appearing during the address read prevents the save', async t => {
  const { w, held, signed } = await fetched(t), tx = signed();
  w.node.before = async name => {
    if (name === 'storage-program') await w.journal.put('devnet/native-transfer/' + tx.hash, { hash: tx.hash, signedTransaction: tx });
  };
  await held('late copy', { code: 'agreement_signed_record_present' });
});

for (const stage of ['key-closed', 'denied-unsigned']) {
  test('an interrupted ' + stage + ' save needs the same delivery after restart', async t => {
    const { w, id, mark, host } = await fetched(t);
    w.onPut = (_, row) => { if (row.stage === stage) throw new Error('TEST stop saving ' + stage); };
    await assert.rejects(w.retire(id), /TEST stop saving/);
    w.onPut = undefined;
    assert.equal(w.events(id, RELEASE)[0].hostDeliveryId, mark.deliveryId);
    w.reopen();
    host.change = answer => { answer.delivery.mark.deliveryId += '-other'; return answer; };
    await assert.rejects(w.retire(id), { code: 'agreement_anchor_unproven' });
    assert.equal((await w.planOf(id)).stage, 'handoff-issued');
    host.change = answer => answer;
    await nextPurchase(w);
    assert.equal(w.events(id, RELEASE).length, 1);
    assert.equal((await w.planOf(id)).stage, 'denied-unsigned');
  });
}

test('the shared lane reader requires the saved mark, its binding and the closed key row', async t => {
  const { w, id, mark, key, claim } = await fetched(t);
  assert.deepEqual(await w.retire(id), { retired: true });
  w.reopen();
  const plan = await w.planOf(id), proof = plan.retirement;
  const held = retirement => holdsLane({ ...plan, retirement }, plan.writer, w.journal, w.source);
  assert.equal(await held(proof), false);
  assert.equal(await held({ reason: proof.reason }), true);
  assert.equal(await held({ ...proof, markHash: '0'.repeat(64) }), true);
  for (const name of Object.keys(mark)) {
    assert.equal(await held({ ...proof, mark: { ...mark, [name]: null } }), true, name);
  }
  await w.journal.put(key, { stage: 'key-closed', requestHash: '0'.repeat(64) });
  assert.equal(await held(proof), true);
  await w.journal.put(key, { stage: 'key-closed', requestHash: claim.requestHash });
  assert.equal(await held(proof), false);
});

test('a late original CREATE is authenticated once without reclaiming a later purchase or paying', async t => {
  const { w, id, signed, claim } = await fetched(t);
  assert.deepEqual(await w.retire(id), { retired: true });
  w.reopen();
  const tx = signed();
  w.node.take(tx);
  const next = await nextPurchase(w), later = await w.planOf(next);
  const lane = walletLaneKey(walletLane({ ...w.source.pins, address: later.owner }));
  const record = await w.journal.get(lane), spent = [w.wallet.requests, w.node.broadcasts, w.sellerCalls];
  assert.deepEqual(await w.protocol.readClaimedCreate(w.row(id)), { txHash: tx.hash, nonce: claim.nonce });
  await w.recheck(id);
  w.reopen();
  await w.recheck(id);
  const row = w.row(id);
  assert.equal(row.status, 'cancelled');
  assert.equal(row.state.protocol.walletAnchorReceipt.transactionRef.value, tx.hash);
  assert.equal(row.state.protocol.agreement, undefined);
  assert.equal(w.events(id, 'protocol_wallet_anchor_read_back').length, 1);
  assert.equal(w.events(id, CLAIM).length, 1);
  assert.deepEqual(await w.journal.get(lane), record);
  assert.deepEqual(await w.planOf(next), later);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts, w.sellerCalls], spent);
});
