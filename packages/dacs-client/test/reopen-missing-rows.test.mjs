import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeWorld, PINS } from './helpers/native-effect-world.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { openDatabase, createOperationStore } from './helpers/composed-purchase-store.mjs';
import { savePaymentApproval } from './helpers/payment-approval.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { nativeWalletLaneKey } from '../src/wallet/devnet-native-transport.mjs';
import { bindPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { signedGasAndFeesOs } from '../src/wallet/signed-write-fees.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { checkpoint } from './helpers/payment-proof-world.mjs';

async function signedPayment(t, view = journal => journal, agreement = true, { twoSided = true } = {}) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement });
  const journal = w.journal();
  const lane = nativeWalletLaneKey(PINS, w.address);
  const db = openDatabase(journal.path + '.purchases', { twoSided });
  t.after(() => db.close());
  const now = Date.now();
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now: () => now });
  const coordinates = createCoordinateStore({ db, now: () => now });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('local', 'local', 'local', new Date(now).toISOString());

  const tx = w.signedTransfer(1);
  const { from, to, amount, nonce } = tx.content;
  const terms = { network: 'testnet', buyer: { wallet: from }, seller: { payee: to }, price: { amountOs: String(amount) } };
  if (twoSided) terms.protocol = { partyCheck: 'two-sided' };
  const { operation } = ops.createIdempotent({
    accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'missing-rows',
    status: 'approved', terms, termsHash: twoSided ? contentHash(terms) : sha256Hex(JSON.stringify(terms)), expiresAt: new Date(now + 3600000).toISOString(),
  });
  savePaymentApproval(db, operation, now);
  const { payloadHash } = coordinates.save({
    operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from, nonceFence: nonce - 1,
    expectedNonce: nonce, target: to, amountOs: String(amount), payload: { content: tx.content },
  });
  ops.transition(operation.id, 'approved', 'payment_handoff', twoSided ? { data: {
    expectedNonce: nonce, nonceFence: nonce - 1, payloadHash, proofStart: checkpoint(100),
  } } : undefined);

  const grants = createReopenGrants();
  const transport = w.open({}, { journal: view(journal), reopenGrants: { consume: grants.consume } });
  if (agreement || twoSided) bindPaymentLane({}, transport, db);

  // Record only the signature in dispatch history; no dispatch-withheld record, no intent row, no lane row.
  const debitOs = String(signedGasAndFeesOs(tx.content.transaction_fee));
  const pass = { operationId: operation.id, lane, kind: 'native', paidWrite: true, debitOs, pinVersion: PINS.pinVersion };
  const bytes = Buffer.from(JSON.stringify(tx));
  await w.boundary.signPass(pass, async () => bytes);
  assert.equal(await journal.get(`devnet/native-transfer/${tx.hash}`), undefined);
  assert.equal(await journal.get(lane), undefined);

  const scope = { operationId: operation.id, lane, hash: tx.hash };
  const append = async records => {
    for (const record of records) {
      await w.history.append({ ...pass, artifactHash: sha256Hex(bytes), passId: 'p1', ...record });
    }
  };
  const reopen = (signRpc = w.signRpc) => transport.reopenWithheldBroadcast({ capability: grants.register(scope), signRpc });
  return { w, db, tx, grants, transport, scope, append, reopen };
}

test('reopen with missing intent and lane and only a signed history record must refuse', async t => {
  const { w, grants, transport, scope } = await signedPayment(t, undefined, true, { twoSided: true });
  const capability = grants.register(scope);

  await assert.rejects(
    transport.reopenWithheldBroadcast({ capability, signRpc: w.signRpc }),
    { code: 'outcome_unknown' },
  );
  assert.equal(w.node.confirms, 0);
  assert.deepEqual(w.node.broadcasts, []);
});

const start = { state: 'dispatch-started' };
const withheld = { state: 'dispatch-withheld', cause: { code: 'writes_stopped' } };
const confirm = { state: 'confirm-started' };
const ack = (transaction, valid = true, result = 200) => ({
  state: 'confirm-acknowledged', gasOperation: null,
  confirmation: { result, response: { data: { valid, gas_operation: null, transaction } }, require_reply: false, extra: null },
});
const onPass = (passId, ...records) => records.map(record => ({ ...record, passId }));
const signed = tx => ({ state: 'signed', bytes: Buffer.from(JSON.stringify(tx)).toString('base64') });

async function staysHeld({ w, transport, scope, reopen }, status = 'unavailable') {
  const before = await w.journalEntries();
  const signRpc = () => assert.fail('unexpected RPC signature');
  if (status === 'pin_version_retired') {
    await assert.rejects(transport.reopenEligibility(scope), { code: status });
  } else {
    assert.equal((await transport.reopenEligibility(scope)).status, status);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(reopen(signRpc), status === 'pin_version_retired'
      ? { code: status } : { code: 'outcome_unknown', eligibility: status });
  }
  assert.equal(w.node.confirms, 0);
  assert.deepEqual(w.node.broadcasts, []);
  assert.deepEqual(await w.journalEntries(), before);
}

for (const [name, records, status] of [
  ['signature alone', () => []],
  ['missing dispatch start', () => [withheld]],
  ['unanswered dispatch', () => [start], 'earlier-possible'],
  ['reversed dispatch', () => [withheld, start]],
  ['foreign withheld pass', () => [start, { ...withheld, passId: 'p2' }]],
  ['dispatch pair without its own signed record', () => onPass('p2', start, withheld)],
  ['foreign dispatch operation', () => [start, { ...withheld, operationId: 'other' }], 'earlier-possible'],
  ['foreign dispatch artifact', () => [start, { ...withheld, artifactHash: 'a'.repeat(64) }]],
  ['foreign dispatch lane', () => [start, { ...withheld, lane: 'other' }], 'earlier-possible'],
  ['foreign pin', () => [start, { ...withheld, pinVersion: 'retired' }], 'pin_version_retired'],
  ['foreign payment kind', () => [{ ...start, kind: 'create' }, withheld]],
  ['foreign debit', () => [start, { ...withheld, debitOs: '1' }]],
  ['unpaid pass', () => [start, { ...withheld, paidWrite: false }]],
  ['missing confirm start', tx => [ack(tx)]],
  ['unanswered confirm', () => [confirm]],
  ['reversed confirmation', tx => [ack(tx), confirm]],
  ['withheld confirmation', () => [confirm, { state: 'confirm-withheld' }]],
  ['unknown confirmation', () => [confirm, { state: 'confirm-unknown' }]],
  ['foreign confirmation pass', tx => [confirm, { ...ack(tx), passId: 'p2' }]],
  ['confirmation pair without its own signed record', tx => onPass('p2', confirm, ack(tx))],
  ['foreign confirmation operation', tx => [confirm, { ...ack(tx), operationId: 'other' }]],
  ['foreign confirmation metadata', tx => [confirm, { ...ack(tx), approvalRef: 'other' }]],
  ['foreign confirmation artifact', tx => [confirm, { ...ack(tx), artifactHash: 'b'.repeat(64) }]],
  ['missing answer', () => [confirm, { state: 'confirm-acknowledged' }]],
  ['negative answer', tx => [confirm, ack(tx, false)]],
  ['unsuccessful result', tx => [confirm, ack(tx, true, 500)]],
  ['no transaction', () => [confirm, { state: 'confirm-acknowledged', confirmation: { result: 200, response: { data: { valid: true } } } }]],
  ['changed bytes under the same hash', tx => [confirm, ack({ ...tx, status: 'changed' })]],
  ['withheld pair cannot cover a bad answer', tx => [confirm, ack({ ...tx, signature: null }), start, withheld]],
  ['confirmation cannot cover an open dispatch', tx => [confirm, ack(tx), start], 'earlier-possible'],
  ['missing earlier pass', tx => [start, withheld, ...onPass('p3', signed(tx), confirm, ack(tx))]],
  ['changed signed copy', tx => [confirm, ack(tx), ...onPass('p2', signed({ ...tx, status: 'changed' }), start, withheld)]],
  ['unreadable signed copy', tx => [confirm, ack(tx), ...onPass('p2', { state: 'signed', bytes: '!' }, start, withheld)]],
  ['unpaired earlier dispatch', tx => [start, ...onPass('p2', signed(tx), start, withheld)], 'earlier-possible'],
  ['earlier possible send', tx => [start, { state: 'dispatch-unknown' }, ...onPass('p2', signed(tx), confirm, ack(tx))], 'earlier-possible'],
  ['earlier accepted send', tx => [start, { state: 'dispatch-acknowledged' }, ...onPass('p2', signed(tx), start, withheld)], 'earlier-possible'],
  ['another operation on these bytes', tx => [confirm, ack(tx), { ...start, operationId: 'other', passId: 'p2' }]],
]) {
  test('missing payment rows of a two-sided order stay held with ' + name, async t => {
    const payment = await signedPayment(t);
    await payment.append(records(payment.tx));
    await staysHeld(payment, status);
  });
}

// An ordinary order follows its dispatch history alone, as in Phase 0: a possible send is never repeated.
for (const [name, records, status] of [
  ['missing dispatch start', () => [withheld]],
  ['unanswered dispatch', () => [start], 'earlier-possible'],
  ['reversed dispatch', () => [withheld, start]],
  ['foreign withheld pass', () => [start, { ...withheld, passId: 'p2' }]],
  ['foreign pin', () => [start, { ...withheld, pinVersion: 'retired' }], 'pin_version_retired'],
  ['open dispatch after a confirmation', tx => [confirm, ack(tx), start], 'earlier-possible'],
  ['earlier accepted send', tx => [start, { state: 'dispatch-acknowledged' }, ...onPass('p2', signed(tx), start, withheld)], 'earlier-possible'],
]) {
  test('missing payment rows of an ordinary order stay held with ' + name, async t => {
    const payment = await signedPayment(t, undefined, true, { twoSided: false });
    await payment.append(records(payment.tx));
    await staysHeld(payment, status);
  });
}

test('an unreadable journal cannot prove the pair', async t => {
  let unreadable = false;
  const payment = await signedPayment(t, journal => ({
    ...journal, entries: () => { if (unreadable) throw new Error('test read failed'); return journal.entries(); },
  }));
  await payment.append([start, withheld]);
  unreadable = true;
  await staysHeld(payment);
});

for (const [name, records, confirms] of [
  ['signature alone', () => [], 1],
  ['withheld dispatch alone', () => [start, withheld], 1],
  ['retained confirmation alone', tx => [confirm, ack(tx)], 0],
  ['both on one pass', tx => [confirm, ack(tx), start, withheld], 0],
  ['each on its own signed pass', tx => [confirm, ack(tx), ...onPass('p2', signed(tx), start, withheld)], 0],
]) {
  test('missing payment rows of an ordinary order reopen exactly once with ' + name, async t => {
    const { w, tx, transport, scope, append, reopen } = await signedPayment(t, undefined, true, { twoSided: false });
    await append(records(tx));
    assert.equal((await transport.reopenEligibility(scope)).status, 'never-transmitted');
    assert.equal((await reopen()).result, 200);
    await assert.rejects(reopen(), { code: 'outcome_unknown' });
    assert.equal(w.node.confirms, confirms);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    assert.deepEqual(w.node.applied.get(tx.hash), tx);
  });
}

for (const stage of ['lease', 'broadcast']) {
  test('the locked ' + stage + ' refuses proof lost after the entry check', async t => {
    let locked = false, signatures = 0, hidden = 0;
    const payment = await signedPayment(t, journal => ({
      ...journal,
      withOwnedOrAcquiredLane: (key, work) => journal.withOwnedOrAcquiredLane(key, async owner => {
        if (key !== payment.scope.lane) return work(owner);
        locked = true;
        try { return await work(owner); } finally { locked = false; }
      }),
      async entries() {
        const entries = await journal.entries();
        if (!locked || (stage === 'broadcast' && signatures < 2)) return entries;
        hidden++;
        return entries.filter(([, record]) => record.state !== 'dispatch-withheld');
      },
    }));
    const { w, tx, scope, transport, append, reopen } = payment;
    await append([confirm, ack(tx), start, withheld]);
    await retainPair(payment);
    assert.equal((await transport.reopenEligibility(scope)).status, 'never-transmitted');
    await assert.rejects(reopen(message => { signatures++; return w.signRpc(message); }),
      { code: 'outcome_unknown', eligibility: 'earlier-possible' });
    assert.ok(hidden > 0);
    assert.equal(signatures, stage === 'lease' ? 0 : 2);
    assert.equal(w.node.confirms, 0);
    assert.deepEqual(w.node.broadcasts, []);
  });
}

for (const twoSided of [false, true]) {
  test('a dispatch that starts during a reopen stops its send (two-sided ' + twoSided + ')', async t => {
    const payment = await signedPayment(t, undefined, true, { twoSided });
    const { w, tx, append, reopen } = payment;
    await append([confirm, ack(tx)]);
    if (twoSided) await retainPair(payment);
    let signatures = 0;
    await assert.rejects(reopen(async message => {
      if (++signatures === 2) await append(onPass('p9', start));
      return w.signRpc(message);
    }), { code: 'outcome_unknown', eligibility: 'earlier-possible' });
    assert.equal(signatures, 2);
    assert.deepEqual(w.node.broadcasts, []);
  });
}

for (const stage of ['observed', 'failed']) {
  test(`reopen proof needs this payment's rows after another ${stage} write`, async t => {
    const payment = await signedPayment(t);
    const { w, scope } = payment;
    const earlier = w.signedTransfer(2);
    await w.plant(scope.lane, { stage, hash: earlier.hash, signedTransaction: earlier });
    await staysHeld(payment);
  });
}

test('reopen proof treats a null journal miss like absent rows', async t => {
  const payment = await signedPayment(t, journal => ({
    ...journal, get: async key => (await journal.get(key)) ?? null,
  }), true, { twoSided: true });
  await staysHeld(payment);
});

for (const [name, records] of [
  ['withheld dispatch', () => [start, withheld]],
  ['acknowledgment', tx => [confirm, ack(tx)]],
  ['both on one pass', tx => [confirm, ack(tx), start, withheld]],
  ['two passes', tx => [confirm, ack(tx), ...onPass('p2', signed(tx), start, withheld)]],
]) {
  test('reopen proof still needs both wallet rows after ' + name, async t => {
    const payment = await signedPayment(t, undefined, true, { twoSided: true });
    await payment.append(records(payment.tx));
    await staysHeld(payment);
    await retainPair(payment);
    assert.equal((await payment.reopen()).result, 200);
    await assert.rejects(payment.reopen(), { code: 'outcome_unknown' });
    assert.deepEqual(payment.w.node.broadcasts, [payment.tx.hash]);
  });
}

async function retainPair({ w, tx, scope }) {
  const row = { stage: 'broadcast-started', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, networkBinding: await w.bind() };
  await w.plant(scope.lane, row);
  await w.plant(`devnet/native-transfer/${tx.hash}`, row);
}

test(`reopen proof is checked again when both rows disappear at grant`, async t => {
  let hidden = false;
  const payment = await signedPayment(t, journal => ({
    ...journal,
    withOwnedOrAcquiredLane: (key, work) => journal.withOwnedOrAcquiredLane(key, owner => {
      if (key === payment.scope.lane) hidden = true;
      return work(owner);
    }),
    get: key => hidden && [payment.scope.lane, `devnet/native-transfer/${payment.tx.hash}`].includes(key)
      ? undefined : journal.get(key),
  }));
  await payment.append([confirm, ack(payment.tx)]);
  await retainPair(payment);
  assert.equal((await payment.transport.reopenEligibility(payment.scope)).status, 'never-transmitted');
  let signatures = 0;
  await assert.rejects(payment.reopen(message => { signatures++; return payment.w.signRpc(message); }), { code: 'outcome_unknown' });
  assert.ok(hidden);
  assert.equal(signatures, 0);
  assert.equal(payment.w.node.confirms, 0);
  assert.deepEqual(payment.w.node.broadcasts, []);
});

for (const retained of [false, true]) {
  for (const acknowledged of [false, true]) {
    test(`reopen proof covers another artifact for the same payment (rows ${retained}, acknowledged ${acknowledged})`, async t => {
      const payment = await signedPayment(t);
      const { tx } = payment;
      const other = { ...tx, extra: true };
      const artifactHash = sha256Hex(JSON.stringify(other));
      const records = [signed(other), start];
      if (acknowledged) records.push({ state: 'dispatch-acknowledged' });
      await payment.append([confirm, ack(tx), ...records.map(record => ({ ...record, operationId: 'other', artifactHash }))]);
      if (retained) await retainPair(payment);
      await staysHeld(payment);
    });
  }
}

for (const retained of [false, true]) {
  for (const view of ['absent', 'wrong fee', 'different from answer']) {
    test(`reopen proof checks the confirmation fee view before RPC signing (rows ${retained}, ${view})`, async t => {
      const payment = await signedPayment(t);
      const answer = ack(payment.tx);
      const badGas = { fees: { network_fee: '1' } };
      if (view === 'absent') delete answer.gasOperation;
      if (view !== 'absent') answer.confirmation.response.data.gas_operation = badGas;
      if (view === 'wrong fee') answer.gasOperation = badGas;
      await payment.append([confirm, answer]);
      if (retained) await retainPair(payment);
      await staysHeld(payment);
    });
  }
}

for (const [label, raw, artifactHashOverride] of [
  ['json-null', 'null'],
  ['json-empty-object', '{}'],
  ['json-number', '123'],
  ['json-array', '[]'],
  ['wrong-artifact-hash', null, 'a'.repeat(64)],
  ['wrong-content-hash', null, 'bad-content-hash'],
]) {
  test(`reopen proof refuses malformed non-throwing foreign signed record (${label})`, async t => {
    const payment = await signedPayment(t);
    const { tx } = payment;
    await payment.append([confirm, ack(tx)]);
    await retainPair(payment);
    const other = label === 'wrong-content-hash'
      ? { ...payment.w.signedTransfer(2), hash: 'b'.repeat(64) }
      : payment.w.signedTransfer(2);
    const bytes = raw !== null ? Buffer.from(raw).toString('base64') : Buffer.from(JSON.stringify(other)).toString('base64');
    const artifactHash = artifactHashOverride && artifactHashOverride !== 'bad-content-hash'
      ? artifactHashOverride
      : sha256Hex(Buffer.from(bytes, 'base64'));
    await payment.w.history.append({
      operationId: 'other', lane: payment.scope.lane, kind: 'native', paidWrite: true,
      debitOs: '1000', pinVersion: PINS.pinVersion, artifactHash, passId: 'p1', state: 'signed', bytes,
    });
    await staysHeld(payment);
    const reopened = await payment.w.restart(undefined, { reopenGrants: { consume: payment.grants.consume } });
    bindPaymentLane({}, reopened, payment.db);
    assert.equal((await reopened.reopenEligibility(payment.scope)).status, 'unavailable');
  });
}

test('reopen proof refuses non-canonical base64 foreign signed record', async t => {
  const payment = await signedPayment(t);
  const { tx } = payment;
  await payment.append([confirm, ack(tx)]);
  await retainPair(payment);
  const other = payment.w.signedTransfer(2);
  const pretty = ` ${JSON.stringify(other)} `;
  const bytes = Buffer.from(pretty).toString('base64');
  const artifactHash = sha256Hex(JSON.stringify(other));
  await payment.w.history.append({
    operationId: 'other', lane: payment.scope.lane, kind: 'native', paidWrite: true,
    debitOs: '1000', pinVersion: PINS.pinVersion, artifactHash, passId: 'p1', state: 'signed', bytes,
  });
  await staysHeld(payment);
});

for (const state of ['dispatch-started', 'dispatch-acknowledged']) {
  test(`reopen proof refuses orphan foreign ${state} record without signed record`, async t => {
    const payment = await signedPayment(t);
    const { tx } = payment;
    await payment.append([confirm, ack(tx)]);
    await retainPair(payment);
    const artifactHash = sha256Hex(JSON.stringify(payment.w.signedTransfer(2)));
    await payment.w.history.append({
      operationId: 'other', lane: payment.scope.lane, kind: 'native', paidWrite: true,
      debitOs: '1000', pinVersion: PINS.pinVersion, artifactHash, passId: 'p1', state,
    });
    await staysHeld(payment);
    const reopened = await payment.w.restart(undefined, { reopenGrants: { consume: payment.grants.consume } });
    bindPaymentLane({}, reopened, payment.db);
    assert.equal((await reopened.reopenEligibility(payment.scope)).status, 'unavailable');
  });
}

test('reopen proof refuses foreign dispatch record appearing before its signed record', async t => {
  const payment = await signedPayment(t);
  const { tx } = payment;
  await payment.append([confirm, ack(tx)]);
  await retainPair(payment);
  const other = payment.w.signedTransfer(2);
  const artifactHash = sha256Hex(JSON.stringify(other));
  await payment.w.history.append({
    operationId: 'other', lane: payment.scope.lane, kind: 'native', paidWrite: true,
    debitOs: '1000', pinVersion: PINS.pinVersion, artifactHash, passId: 'p1', state: 'dispatch-acknowledged',
  });
  await payment.w.history.append({
    operationId: 'other', lane: payment.scope.lane, kind: 'native', paidWrite: true,
    debitOs: '1000', pinVersion: PINS.pinVersion, artifactHash, passId: 'p1', state: 'signed',
    bytes: Buffer.from(JSON.stringify(other)).toString('base64'),
  });
  await staysHeld(payment);
});

test('reopen proof allows valid unrelated foreign signed and acknowledged records on the same lane', async t => {
  const payment = await signedPayment(t);
  const { tx } = payment;
  await payment.append([confirm, ack(tx)]);
  await retainPair(payment);
  const other = payment.w.signedTransfer(2);
  const otherBytes = Buffer.from(JSON.stringify(other)).toString('base64');
  const otherHash = sha256Hex(JSON.stringify(other));
  await payment.w.history.append({
    operationId: 'other', lane: payment.scope.lane, kind: 'native', paidWrite: true,
    debitOs: '1000', pinVersion: PINS.pinVersion, artifactHash: otherHash, passId: 'p1', state: 'signed', bytes: otherBytes,
  });
  await payment.w.history.append({
    operationId: 'other', lane: payment.scope.lane, kind: 'native', paidWrite: true,
    debitOs: '1000', pinVersion: PINS.pinVersion, artifactHash: otherHash, passId: 'p1', state: 'dispatch-acknowledged',
  });
  assert.equal((await payment.transport.reopenEligibility(payment.scope)).status, 'never-transmitted');
  const reopened = await payment.w.restart(undefined, { reopenGrants: { consume: payment.grants.consume } });
  bindPaymentLane({}, reopened, payment.db);
  assert.equal((await reopened.reopenEligibility(payment.scope)).status, 'never-transmitted');
});
