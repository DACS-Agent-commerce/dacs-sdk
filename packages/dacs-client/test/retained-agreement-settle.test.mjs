import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementCreateWorldWithDomain as agreementCreateWorld } from './helpers/agreement-create-world.mjs';

const laneRow = ([key]) => key.startsWith('sr2/wallet/');

test('issued Agreement reads count pending source and wallet records independently', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await w.submit(id);
  const read = () => w.protocol.readIssued(w.row(id));
  const rows = await w.journal.entries(), [, lane] = rows.find(laneRow);
  assert.equal(lane.stage, 'broadcast-accepted');
  assert.equal(lane.anchorReceipt.transactionRef.value, lane.hash);
  assert.equal(await read(), null);
  for (const prefix of ['sr2/wallet/', 'devnet/native-transfer/']) {
    w.rows = (entries) => entries.map(([key, value]) => [key, key.startsWith(prefix) ? { ...value, stage: 'broadcast-started' } : value]);
    assert.deepEqual((await read()).records.map(({ hash }) => hash), [lane.hash]);
  }
});

test('accepted wallet rows with incomplete or inconsistent CREATE evidence stay indeterminate', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await w.submit(id);
  const [, lane] = (await w.journal.entries()).find(laneRow);
  const { signedTransaction, anchorReceipt } = lane;
  for (const change of [
    { hash: undefined, anchorReceipt: undefined },
    { hash: 'short', signedTransaction: { ...signedTransaction, hash: 'short' }, anchorReceipt: { transactionRef: { value: 'short' } } },
    { signedTransaction: { ...signedTransaction, hash: 'a'.repeat(64) } },
    { signedTransaction: { ...signedTransaction, content: { ...signedTransaction.content, nonce: lane.nonce + 1 } } },
    { anchorReceipt: { ...anchorReceipt, transactionRef: { value: 'b'.repeat(64) } } },
    { observation: undefined },
    { observation: 'indeterminate' },
  ]) {
    w.rows = (entries) => entries.map((entry) => laneRow(entry) ? [entry[0], { ...entry[1], ...change }] : entry);
    const read = await w.protocol.readIssued(w.row(id));
    assert.deepEqual(read?.records.map(({ status }) => status), ['indeterminate']);
  }
  w.rows = (entries) => [
    [entries.find(laneRow)[0], { ...lane, anchorReceipt: undefined }],
    [`devnet/native-transfer/${lane.hash}`, { ...lane, stage: 'broadcast-started' }],
  ];
  assert.deepEqual((await w.protocol.readIssued(w.row(id))).records.map(({ status }) => status), ['indeterminate']);
});

// Capture a real purchase and wallet at the selected boundary. The node keeps the included CREATE.
async function stoppedAt(t, step = 'confirm-started') {
  const w = agreementCreateWorld(t), id = w.purchase();
  let image;
  const keep = () => { image = w.image(); };
  w.at = (point) => { if (step === point) keep(); };
  w.afterLane = () => { if (step === 'wallet') keep(); };
  w.onPut = (key, value) => {
    if (step === 'adopted' && value.stage === 'verified') keep();
    if (step === 'verified' && value.stage === 'broadcast-accepted') keep();
    if (step === 'accepted-lane' && value.stage === 'observed' && key.startsWith('devnet/native-transfer/')) keep();
  };
  await w.submit(id);
  // The purchase adds the signed CREATE only when it asks the seller to commit, which a settlement never does.
  const { signedProjection, ...expected } = w.row(id).state.protocol.agreement;
  assert.ok(expected.anchorReceipt);
  assert.deepEqual(signedProjection, w.node.created[0]);
  assert.ok(image, step);
  Object.assign(w, { id, expected, at: undefined, afterLane: undefined, onPut: undefined, bridges: 0 });
  w.reopen(image);
  w.bridgeFor = () => { w.bridges++; throw new Error('TEST no wallet session'); };
  return w;
}

const effects = (w) => [w.bridges, w.sellerCalls, w.host.questions, w.wallet.requests, w.node.broadcasts];
const sourceRows = (rows) => rows.filter(([key]) => key.startsWith('devnet/native-'));

test('active readback finishes a retained Agreement from the wallet lane alone', async (t) => {
  const w = await stoppedAt(t, 'wallet'), { id } = w;
  await w.cancel(id);
  w.bridgeFor = undefined;
  const before = effects(w);
  await w.recheck(id);
  const { walletAnchorReceipt } = w.row(id).state.protocol;
  assert.equal(walletAnchorReceipt?.transactionRef.value, w.node.created[0].hash);
  assert.deepEqual(sourceRows(await w.journal.entries()), []);
  assert.deepEqual(effects(w), before);
});

const request = (w) => ({ accountId: w.accountId, operationId: w.id });
async function settle(w, extra = {}) {
  const before = effects(w);
  try { return await w.service.settleRetainedAgreement({ ...request(w), ...extra }); }
  finally { assert.deepEqual(effects(w), before); }
}
async function saved(w) {
  return [w.row(w.id), w.coordinates.get(w.id), w.ops.history(w.id), await w.journal.entries()];
}
async function repeat(w) {
  w.reopen();
  const before = await saved(w), reads = w.node.calls.length;
  assert.deepEqual(await settle(w), { operation: w.row(w.id), verification: { outcome: 'verified' } });
  assert.equal(w.node.calls.length, reads);
  assert.deepEqual(await saved(w), before);
}
async function checkAnchor(w) {
  const { operation, verification } = await settle(w);
  assert.deepEqual(verification, { outcome: 'verified' });
  assert.deepEqual(operation, w.row(w.id));
  const { agreement, stage, commitment } = operation.state.protocol;
  assert.deepEqual([operation.status, stage, commitment], ['agreement_pending', 'agreement-anchored', undefined]);
  assert.deepEqual(agreement, { ...w.expected, anchorReceipt: agreement.anchorReceipt, signedProjection: w.node.created[0] });
  const plan = await w.planOf(w.id), rows = await w.journal.entries(), [, lane] = rows.find(laneRow);
  assert.equal(plan.stage, 'verified');
  assert.deepEqual(plan.authorizedTransaction, w.node.created[0]);
  assert.equal(plan.transactionHash, w.node.created[0].hash);
  assert.deepEqual([lane.stage, lane.hash, lane.nonce], ['broadcast-accepted', plan.transactionHash, plan.nonce]);
  assert.deepEqual(lane.signedTransaction, plan.authorizedTransaction);
  assert.equal(agreement.anchorReceipt.transactionRef.value, lane.hash);
  assert.deepEqual(lane.anchorReceipt, agreement.anchorReceipt);
  assert.ok(sourceRows(rows).every(([, value]) => value.stage === 'observed'));
  await repeat(w);
}

for (const step of ['confirm-started', 'wallet', 'lane-record', 'broadcast', 'adopted', 'verified', 'accepted-lane', 'accepted']) {
  test(`an included Agreement survives a stop at ${step} and two restarts`, async (t) => {
    const w = await stoppedAt(t, step);
    await checkAnchor(w);
    assert.equal(sourceRows(await w.journal.entries()).length, ['wallet', 'confirm-started'].includes(step) ? 0 : 2);
    if (['wallet', 'confirm-started'].includes(step)) {
      // The purchase goes on from the settled Agreement: its next check asks the seller with the same signed CREATE.
      w.bridgeFor = undefined;
      const calls = w.sellerCalls;
      await w.recheck(w.id);
      const { agreement } = w.row(w.id).state.protocol;
      assert.deepEqual(agreement, { ...w.expected, anchorReceipt: agreement.anchorReceipt, signedProjection: w.node.created[0] });
      assert.equal(w.sellerCalls, calls + 1);
      assert.equal(w.node.created.length, 1);
    }
    if (step === 'confirm-started') {
      assert.deepEqual(await w.reachGuard(w.id), { offered: 'offered', guard: 'broadcast-accepted', issued: true });
    }
  });
}

for (const status of ['cancelled', 'expired', 'agreement_rejected', 'terms_changed']) {
  test(`a ${status} purchase keeps only the Agreement receipt and the wallet can start its next purchase`, async (t) => {
    const w = await stoppedAt(t);
    if (status === 'cancelled') await w.cancel(w.id);
    else w.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, w.id);
    const { operation, verification } = await settle(w), p = operation.state.protocol;
    assert.deepEqual([operation.status, p.stage, p.agreement, verification.outcome], [status, 'agreement-signing', undefined, 'verified']);
    assert.equal(p.walletAnchorReceipt.transactionRef.value, w.node.created[0].hash);
    await repeat(w);
    assert.equal(w.events(w.id, 'protocol_wallet_anchor_read_back').length, 1);
    w.bridgeFor = undefined;
    const next = w.purchase();
    await w.submit(next);
    assert.equal(w.row(next).state.protocol.stage, 'agreement-anchored');
    assert.equal(w.node.broadcasts, 2);
  });
}

test('a withdrawn pending purchase saves only the Agreement receipt across restarts', async (t) => {
  const w = await stoppedAt(t);
  w.db.prepare("UPDATE operations SET withdrawn_at = '' WHERE id = ?").run(w.id);
  w.reopen();
  const { operation, verification } = await settle(w), p = operation.state.protocol;
  assert.deepEqual([operation.status, p.stage, p.agreement, verification.outcome], ['agreement_pending', 'agreement-signing', undefined, 'verified']);
  assert.equal(p.walletAnchorReceipt.transactionRef.value, w.node.created[0].hash);
  await repeat(w);
  assert.equal(w.events(w.id, 'protocol_wallet_anchor_read_back').length, 1);
});

test('withdrawal during the anchor read requires a fresh settlement', async (t) => {
  const w = await stoppedAt(t), before = await saved(w);
  w.onLock = (key) => {
    if (key.startsWith('plugin/agreement/')) w.db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(new Date().toISOString(), w.id);
  };
  await assert.rejects(settle(w), { code: 'native_payment_lane_unverified' });
  assert.deepEqual((await saved(w)).slice(1), before.slice(1));
  w.onLock = undefined;
  assert.equal((await settle(w)).operation.state.protocol.walletAnchorReceipt.transactionRef.value, w.node.created[0].hash);
});

test('two simultaneous calls save one Agreement', async (t) => {
  const w = await stoppedAt(t, 'broadcast');
  const results = await Promise.all([settle(w), settle(w)]);
  assert.deepEqual(results.map((result) => result.verification.outcome), ['verified', 'verified']);
  assert.deepEqual(results[0].operation, results[1].operation);
  assert.equal(w.events(w.id, 'protocol_agreement').filter(({ outcome }) => outcome === 'anchored').length, 1);
  await repeat(w);
});

test('the owner, request, stop and hold are checked even for a saved receipt', async (t) => {
  const w = await stoppedAt(t);
  await checkAnchor(w);
  const before = await saved(w), reads = w.node.calls.length;
  await assert.rejects(settle(w, { accountId: 'other' }), { code: 'not_found' });
  await assert.rejects(settle(w, { txHash: w.node.created[0].hash }), /passive_request_invalid/);
  w.stop.on = true;
  await assert.rejects(settle(w), { code: 'writes_stopped' });
  w.stop.on = false;
  w.setAdmission('held');
  await assert.rejects(settle(w), { code: 'profile_not_admitted' });
  assert.deepEqual(await saved(w), before);
  assert.equal(w.node.calls.length, reads);
});

test('the exact included CREATE and an unchanged purchase are required before any save', async (t) => {
  const w = await stoppedAt(t);
  const before = await saved(w);
  for (const change of [{ hidden: true }, { listed: false }, { status: 'failed' }, { before: () => { throw new Error('TEST offline'); } }]) {
    const restore = { ...w.node };
    Object.assign(w.node, change);
    assert.equal((await settle(w)).verification.outcome, 'chain_unavailable');
    Object.assign(w.node, restore);
    assert.deepEqual(await saved(w), before);
  }
  assert.equal((await settle(w, { signal: AbortSignal.abort() })).verification.outcome, 'chain_unavailable');
  assert.deepEqual(await saved(w), before);
  w.onLock = (key) => { if (key.startsWith('plugin/agreement/')) w.passWindow(w.id); };
  await assert.rejects(settle(w), { code: 'native_payment_lane_unverified' });
  assert.deepEqual((await saved(w)).slice(1), before.slice(1));
  assert.equal(w.row(w.id).state.protocol.agreement, undefined);
});

test('a busy, equal-nonce or changed wallet record is left untouched', async (t) => {
  const w = await stoppedAt(t, 'wallet'), [key, record] = (await w.journal.entries()).find(laneRow);
  const different = { ...record, hash: 'b'.repeat(64) };
  for (const wrong of [different, { ...different, stage: 'broadcast-accepted' }, { ...record, signedTransaction: { ...record.signedTransaction, other: true } }]) {
    await w.journal.put(key, wrong);
    const before = await saved(w);
    assert.equal((await settle(w)).verification.outcome, 'chain_unavailable');
    assert.deepEqual(await saved(w), before);
  }
});

test('settling a saved receipt fills only the missing wallet lane under its lock', async (t) => {
  const w = await stoppedAt(t);
  await checkAnchor(w);
  const [key, record] = (await w.journal.entries()).find(laneRow);
  const { lane, ...savedRecord } = record;
  assert.equal(lane, JSON.stringify(['testnet', w.source.pins.chainIdentity, w.buyer.address]));
  await w.journal.put(key, savedRecord);
  w.reopen();
  const writes = [], locks = [], reads = w.node.calls.length;
  w.onLock = name => locks.push(name);
  w.onPut = (name, value) => writes.push([name, value]);
  assert.equal((await settle(w)).verification.outcome, 'verified');
  assert.ok(locks.includes(key));
  assert.deepEqual(writes, [[key, record]]);
  assert.equal(w.node.calls.length, reads);
  await repeat(w);
  assert.equal(writes.length, 1);
});

for (const savedReceipt of [false, true]) {
  test(`settlement requires the same lane and signed CREATE with a ${savedReceipt ? 'saved' : 'pending'} receipt`, async (t) => {
    const w = await stoppedAt(t, 'wallet');
    if (savedReceipt) await checkAnchor(w);
    const [key, record] = (await w.journal.entries()).find(laneRow);
    const partial = { ...record };
    delete partial.lane;
    for (const change of [{ lane: 'another lane' }, { lane: null }, { nonce: record.nonce + 1 },
      { hash: 'b'.repeat(64) }, { signedTransaction: { ...record.signedTransaction, other: true } }]) {
      await w.journal.put(key, { ...partial, ...change });
      const before = await saved(w);
      assert.equal((await settle(w)).verification.outcome, 'chain_unavailable');
      assert.deepEqual(await saved(w), before);
    }
  });
}

test('a lower accepted nonce can be replaced by the included CREATE', async (t) => {
  const w = await stoppedAt(t, 'wallet'), [key, lane] = (await w.journal.entries()).find(laneRow);
  await w.journal.put(key, { ...lane, stage: 'broadcast-accepted', nonce: lane.nonce - 1, hash: 'd'.repeat(64) });
  await checkAnchor(w);
});

test('a verified plan leaves the newer wallet lane and source alone', async (t) => {
  const w = await stoppedAt(t, 'accepted'), [key, lane] = (await w.journal.entries()).find(laneRow);
  await w.journal.put(key, { ...lane, stage: 'broadcast-started', nonce: lane.nonce + 1, hash: 'd'.repeat(64) });
  const rows = await w.journal.entries();
  const { get } = w.source.journal, sourceReads = [];
  w.source.journal.get = async (name) => {
    if (name.startsWith('devnet/native-')) sourceReads.push(name);
    return get(name);
  };
  assert.equal((await settle(w)).verification.outcome, 'verified');
  // Only the row of this CREATE's own hash is read, to see that it has no proven end. The newer lane is not.
  assert.deepEqual(sourceReads, Array(2).fill('devnet/native-transfer/' + w.node.created[0].hash));
  assert.deepEqual(await w.journal.entries(), rows);
  await repeat(w);
});

test('the anchor and closed readback check the owner before the program contents', async (t) => {
  const w = await stoppedAt(t, 'wallet'), sent = w.node.created[0];
  await w.cancel(w.id);
  w.bridgeFor = undefined;
  const image = w.image(), before = effects(w);
  const program = (index, patch) => {
    const { content } = sent, to = `stor-${index.toString(16).padStart(40, '0')}`;
    return { ...sent, content: { ...content, from: w.seller.address, to, data: [content.data[0], { ...content.data[1], storageAddress: to, ...patch }] } };
  };
  for (const [label, foreign] of [
    ['null metadata', [program(1, { metadata: null })]],
    ['string data', [program(1, { data: 'other' })]],
    ['no data', [program(1, { data: undefined })]],
    ['eight full pages', Array.from({ length: 400 }, (_, i) => program(i + 1, {}))],
    ['own null metadata', []],
  ]) {
    w.reopen(image);
    const copy = w.image();
    w.reopen(copy);
    let offset = 0;
    const own = structuredClone(sent);
    if (!foreign.length) own.content.data[1].metadata = null;
    w.node.before = (name) => {
      if (name === 'searchStoragePrograms') {
        w.node.created = foreign.slice(offset, offset + 50);
        offset = (offset + 50) % 400;
      } else w.node.created = name === 'storage-program' ? [own, ...foreign] : [sent];
    };
    const start = w.node.calls.length;
    const seen = await w.service.verifyDealPassive({ ...request(w), stage: 'anchor' });
    assert.equal(seen.status, foreign.length ? 'verified' : 'unavailable', label);
    assert.equal(w.node.calls.slice(start).filter(name => name === 'searchStoragePrograms').length, 0, label);
    const active = w.node.calls.length;
    await w.recheck(w.id);
    assert.equal(w.row(w.id).state.protocol.walletAnchorReceipt?.transactionRef.value, foreign.length ? sent.hash : undefined, label);
    assert.equal(w.node.calls.slice(active).filter(name => name === 'searchStoragePrograms').length, 0, label);
  }
  assert.deepEqual(effects(w), before);
});

test('a failed independent adapter read leaves the journal unchanged', async (t) => {
  const w = await stoppedAt(t), before = await saved(w);
  let observations = 0;
  w.node.before = (name) => {
    if (name === 'getTxByHash' && ++observations === 2) throw new Error('TEST second observation unavailable');
  };
  assert.equal((await settle(w)).verification.outcome, 'chain_unavailable');
  assert.equal(observations, 2);
  assert.deepEqual(await saved(w), before);
});

test('an abort or host stop while reading the anchor saves no progress', async (t) => {
  const w = await stoppedAt(t), before = await saved(w), controller = new AbortController();
  w.node.before = () => controller.abort();
  assert.equal((await settle(w, { signal: controller.signal })).verification.outcome, 'chain_unavailable');
  assert.deepEqual(await saved(w), before);
  w.node.before = () => { w.stop.on = true; };
  await assert.rejects(settle(w), { code: 'writes_stopped' });
  assert.deepEqual(await saved(w), before);
  w.node.before = undefined;
  w.stop.on = false;
  await checkAnchor(w);
});

test('a restart at each Agreement settlement boundary can finish from the retained facts', async (t) => {
  const w = await stoppedAt(t), images = new Map(), { id } = w;
  const keep = (step) => { if (!images.has(step)) images.set(step, w.image()); };
  w.node.before = () => keep('owner');
  w.onLock = (key) => {
    if (key.startsWith('plugin/native-payment/')) keep('proof');
    if (key.startsWith('sr2/wallet/')) keep('wallet lock');
  };
  w.onPut = (key, value) => {
    if (key.startsWith('sr2/adapter/')) keep(value.stage === 'verified' ? 'adoption' : 'lane');
    if (value.stage === 'broadcast-accepted') keep('verification');
  };
  w.db.exec("CREATE TEMP TRIGGER stop_save BEFORE UPDATE ON operations BEGIN SELECT RAISE(ABORT, 'TEST save stopped'); END");
  await assert.rejects(settle(w), /TEST save stopped/);
  keep('accepted');
  assert.equal(w.row(id).state.protocol.agreement, undefined);
  Object.assign(w, { onPut: undefined, onLock: undefined });
  w.node.before = undefined;
  assert.deepEqual([...images.keys()], ['owner', 'proof', 'wallet lock', 'lane', 'adoption', 'verification', 'accepted']);
  for (const image of images.values()) {
    w.reopen(image);
    await checkAnchor(w);
  }
});

test('the source intent and lane are checked under the native wallet lock', async (t) => {
  const w = await stoppedAt(t, 'wallet');
  const { get } = w.source.journal, reads = [];
  w.source.journal.get = async (key) => {
    if (key.startsWith('devnet/native-')) {
      const locks = w.journal.inspectLocks();
      reads.push([key, locks.find(lock => lock.key.startsWith('devnet/native-wallet/') && lock.holder === 'this-process')?.key]);
    }
    return get(key);
  };
  assert.equal((await settle(w)).verification.outcome, 'verified');
  const own = `devnet/native-transfer/${w.node.created[0].hash}`, [intent, lane] = reads.filter(([, lock]) => lock !== undefined);
  // Without the lock only the row of this CREATE's own hash is read.
  assert.deepEqual([...new Set(reads.filter(([, lock]) => lock === undefined).map(([key]) => key))], [own]);
  assert.equal(intent[0], own);
  assert.ok(lane[0].startsWith('devnet/native-wallet/'));
  assert.deepEqual([intent[1], lane[1]], [lane[0], lane[0]]);
  assert.deepEqual(sourceRows(await w.journal.entries()), []);
});

test('an unreadable source lane keeps the wallet and purchase unchanged', async (t) => {
  const w = await stoppedAt(t, 'wallet'), before = await saved(w);
  const { get } = w.source.journal;
  w.source.journal.get = async (key) => {
    if (key.startsWith('devnet/native-wallet/')) throw new Error('TEST source lane unavailable');
    return get(key);
  };
  assert.equal((await settle(w)).verification.outcome, 'chain_unavailable');
  assert.deepEqual(await saved(w), before);
});

test('an interrupted source observation finishes on the next settlement', async (t) => {
  const w = await stoppedAt(t, 'broadcast');
  let savedIntent = false;
  w.onPut = (key, row) => {
    if (row.stage === 'observed' && key.startsWith('devnet/native-wallet/')) {
      savedIntent = true;
      throw new Error('TEST source stopped');
    }
  };
  assert.equal((await settle(w)).verification.outcome, 'chain_unavailable');
  assert.equal(savedIntent, true);
  assert.equal(w.row(w.id).state.protocol.agreement, undefined);
  w.onPut = undefined;
  w.reopen();
  await checkAnchor(w);
});

test('a missing claim or signed history proves nothing', async (t) => {
  const w = await stoppedAt(t, 'handoff');
  const before = await saved(w);
  assert.equal((await settle(w)).verification.outcome, 'chain_unavailable');
  assert.deepEqual(await saved(w), before);
  const id = w.purchase(), fresh = w.row(id);
  assert.deepEqual(await settle(w, { operationId: id }), { operation: fresh, verification: { outcome: 'chain_unavailable' } });
});

test('the service deadline bounds the anchor proof', async (t) => {
  const w = await stoppedAt(t), before = await saved(w), calls = effects(w);
  const { createPurchaseService } = await import('../src/purchases.mjs');
  const chain = { ...w.options.chain, networkIdentity: () => new Promise(() => {}) };
  const service = createPurchaseService({ ...w.options, chain, chainReadTimeoutMs: 100 });
  assert.equal((await service.settleRetainedAgreement(request(w))).verification.outcome, 'chain_unavailable');
  assert.deepEqual(await saved(w), before);
  assert.deepEqual(effects(w), calls);
});

test('the retained source must agree before the wallet records are saved', async (t) => {
  const w = await stoppedAt(t, 'broadcast');
  let statuses = 0;
  const before = await saved(w);
  w.node.before = (name) => {
    if (name === 'getTransactionStatus' && ++statuses === 3) throw new Error('TEST source read unavailable');
  };
  assert.equal((await settle(w)).verification.outcome, 'chain_unavailable');
  assert.equal(statuses, 3);
  assert.deepEqual(await saved(w), before);
});

test('an abort under the saved Agreement wallet lock reaches the caller and leaves the lane untouched', async (t) => {
  const w = await stoppedAt(t);
  await checkAnchor(w);
  const [key, record] = (await w.journal.entries()).find(laneRow);
  const { lane, ...withoutLane } = record;
  assert.ok(lane);
  await w.journal.put(key, withoutLane);
  w.reopen();
  const controller = new AbortController(), reason = new Error('settlement aborted'), before = await saved(w);
  w.onLock = name => { if (name === key) controller.abort(reason); };
  await assert.rejects(settle(w, { signal: controller.signal }), error => error === reason);
  assert.deepEqual(await saved(w), before);
});
