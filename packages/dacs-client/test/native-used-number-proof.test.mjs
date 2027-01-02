// When a retained write is finished while another transaction holds its account number: what the node must show of the write itself, in which
// order it is asked, and what a later read of the finished write answers. The real transport and durable journal run against a scripted
// TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { JOB_IDS, NOW } from './helpers/native-create-world.mjs';
import { assertHeld, assertReleased, block, BLOCK, envelope, keepSentPayment, LAST_RUN, LATE_BLOCK, notFound, NUMBER, OVER, prove, PROVEN, REFERENCE, released, rowsOf, sentCreate, servedOrder, STRANGER, usedNumber } from './helpers/used-number-node.mjs';

// A seller's own CREATE that the node took and forgot, and a node that shows another transaction at its number.
async function lostCreate(t) {
  const c = await boundedCreateWorld(t), tx = await sentCreate(c);
  return { c, tx, node: usedNumber(c, { named: true }) };
}

// Each change of the other transaction's content is signed again, with its true hash. A content that no wallet signs is signed in the
// order the node returns it, and `naming` lets the node return the network and chain identity the content names.
const edits = (node, change) => { node.content.gcr_edits = node.content.gcr_edits.flatMap(edit => edit.type === 'nonce' ? change(edit) : [edit]); };
const naming = (node, names) => { node.content = { ...servedOrder(node.content), ...names }; node.serve = (answer) => ({ ...answer, content: { ...answer.content, ...names } }); };
const storageWrite = (node, operation, to = node.content.to) => { Object.assign(node.content, { type: 'storageProgram', to, data: ['storageProgram', ...operation] }); };
// What the node may show of the other transaction and of the account number. None of it ends the write.
const OTHERS = {
  'the other transaction is confirmed': () => {},
  'the other transaction is pending': (node) => { node.status = { state: 'pending' }; },
  'the other transaction is included with a failed body': (node) => { node.body.status = 'failed'; },
  'the other body names another block': (node) => { node.body.blockNumber = BLOCK + 1; },
  'the other body has another hash': (node) => { node.body.hash = 'f'.repeat(64); },
  'another sender': (node) => { Object.assign(node.content, { from: STRANGER, from_ed25519_address: STRANGER }); },
  'another signing key of the account': (node) => { node.content.from = STRANGER; },
  'another number': (node) => { node.content.nonce = NUMBER + 1; },
  'another network': (node) => naming(node, { network: 'TEST-other-network' }),
  'another chain': (node) => naming(node, { chainIdentity: 'f'.repeat(64) }),
  'no edits at all': (node) => { delete node.content.gcr_edits; node.content = servedOrder(node.content); },
  'no number edit': (node) => edits(node, () => [{ type: 'balance', operation: 'remove', account: node.address, amount: 1 }]),
  'two number edits': (node) => edits(node, (edit) => [edit, edit]),
  'a number edit for another account': (node) => edits(node, (edit) => [{ ...edit, account: STRANGER }]),
  'a number edit that removes': (node) => edits(node, (edit) => [{ ...edit, operation: 'remove' }]),
  'a number edit that is a rollback': (node) => edits(node, (edit) => [{ ...edit, isRollback: true }]),
  'a number edit of two steps': (node) => edits(node, (edit) => [{ ...edit, amount: 2 }]),
  'a CREATE for the same logical address': (node, op) => storageWrite(node, [{ ...op, programName: 'TEST-other-name' }]),
  'a CREATE under the same program name': (node, op) => storageWrite(node, [{ programName: op.programName }]),
  'a storage write whose operation cannot be read': (node) => storageWrite(node, []),
  'a storage write that names no program': (node) => storageWrite(node, [{ operation: 'WRITE_STORAGE' }]),
  'a storage write to the same program address': (node, op) => storageWrite(node, [{ ...op, programName: 'TEST-other', metadata: { logicalAddress: 'TEST-other' } }], op.storageAddress),
  'an account number below the write': (node) => { node.number = NUMBER - 1; },
  'an account number that cannot be read': (node) => { node.number = null; },
};
// The missing parts of the write's own proof, asked for once every block of it is confirmed. A read the node refuses is refused here too.
const MISSING = {
  'a block of the window that is not confirmed': [(node) => { node.block = { ...block(BLOCK, [node.hash]), status: 'derived' }; }],
  'a block of the window that lists the write': [(node, tx) => { node.block = block(BLOCK, [node.hash, tx.hash]); }],
  'the last block is not confirmed yet': [(node) => { node.head = PROVEN - 1; }],
  'a pending write': [(node) => { node.ownStatus = envelope(200, { state: 'pending' }, ''); }],
  'a dropped write with a stale body lookup': [(node) => { node.ownStatus = envelope(200, { state: 'dropped' }, ''); node.ownBody = notFound(PROVEN - 1); }],
  'an included write': [(node) => { node.ownStatus = envelope(200, { state: 'included', blockNumber: BLOCK }, ''); node.ownBody = envelope(200, null, null); }, 'readback_unverified'],
  'a write recorded as failed': [(node) => { node.ownStatus = envelope(200, { state: 'failed' }, ''); }, 'upstream_unavailable'],
  'a status with one more member': [(node) => { node.ownStatus = envelope(200, { state: 'unknown', code: 1 }, ''); }, 'upstream_unavailable'],
  'a status error': [(node) => { node.ownStatus = envelope(503, 'TEST-unavailable', null); }, 'upstream_unavailable'],
  'a body of the write': [(node) => { node.ownBody = envelope(200, { hash: 'TEST' }, null); }],
  'a body searched one block short': [(node) => { node.ownBody = notFound(PROVEN - 1); }],
  'a body answer that names no block': [(node) => { node.ownBody = envelope(404, null, { reason: 'not_found' }); }],
  'a 400 with one more member': [(node) => { node.ownBody = envelope(400, 'error', { reason: 'not_found' }); }],
  'a body error': [(node) => { node.ownBody = envelope(503, null, null); }],
};

test('whatever the node shows at its number, each missing part of its own proof holds the write', async (t) => {
  const { c, tx } = await lostCreate(t), op = tx.content.data[1];
  for (const [name, change] of Object.entries(OTHERS)) {
    const node = usedNumber(c, { named: true });
    change(node, op);
    await assertHeld(c, tx, node.hash, name);
  }
  // The closing block is saved once the last block that can run the write is confirmed.
  const closed = usedNumber(c, { named: true });
  closed.head = LAST_RUN;
  assert.equal((await prove(c, tx, closed.hash)).disposition, 'pending');
  const before = await rowsOf(c, tx), complete = () => Object.assign(usedNumber(c, { named: true }), { head: PROVEN });
  for (const row of before) assert.deepEqual([row.stage, row.closing.block.number], ['broadcast-accepted', LAST_RUN]);
  for (const [name, [change, code]] of Object.entries(MISSING)) {
    const node = complete();
    change(node, tx);
    if (code) await assert.rejects(prove(c, tx, node.hash), { code }, name);
    else assert.equal((await prove(c, tx, node.hash)).disposition, 'pending', name);
    assert.deepEqual(await rowsOf(c, tx), before, `${name}: the rows are unchanged`);
  }
  // The connection, then the chain behind it, changes after the last read of the write.
  const { getContext } = c.owner, reconnected = complete();
  reconnected.asked = (name) => { if (name === 'body own') c.owner.getContext = async () => ({ ...await getContext(), connectionId: 'TEST-other-connection' }); };
  await assertHeld(c, tx, reconnected.hash, 'another connection');
  c.owner.getContext = getContext;
  const moved = complete();
  moved.asked = (name) => { if (name === 'body own') moved.identity = envelope(200, { number: 0, status: 'confirmed', hash: 'f'.repeat(64) }, ''); };
  await assertHeld(c, tx, moved.hash, 'another chain behind the same connection');
  await assert.rejects(prove(c, tx, tx.hash), { code: 'invalid_params' }, 'the write itself');
  const node = complete();
  assert.deepEqual(await prove(c, tx, node.hash), released(tx), 'the same write with nothing missing');
  for (const row of await rowsOf(c, tx)) assert.deepEqual([row.stage, row.failure], ['failed', OVER]);
});

test('a dropped seller CREATE with a current body miss ends only after its complete window, even at a used number', async t => {
  const { c, tx, node } = await lostCreate(t);
  node.ownStatus = envelope(200, { state: 'dropped' }, '');
  await assertReleased(c, tx, node, 'a dropped write');
});

test('an absent body needs a searched height to end the write, whatever the other transaction is', async (t) => {
  for (const [name, change] of Object.entries({
    'the exact 400': (node) => { node.ownBody = envelope(400, 'error', null); },
    'the account in upper case': (node) => edits(node, (edit) => [{ ...edit, account: `0x${node.address.slice(2).toUpperCase()}` }]),
    'another CREATE of the wallet': (node, op) => storageWrite(node, [{ ...op, programName: 'TEST-other', metadata: { logicalAddress: 'TEST-other' } }]),
  })) {
    const { c, tx, node } = await lostCreate(t);
    change(node, tx.content.data[1]);
    if (name === 'the exact 400') {
      node.head = LAST_RUN;
      assert.equal((await prove(c, tx, node.hash)).disposition, 'pending');
      node.head = PROVEN;
      await assertHeld(c, tx, node.hash, 'the legacy body has no searched height');
      assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
      node.ownBody = notFound(PROVEN);
      assert.deepEqual(await prove(c, tx, node.hash), released(tx));
      for (const row of await rowsOf(c, tx)) assert.deepEqual([row.stage, row.failure], ['failed', OVER]);
    } else await assertReleased(c, tx, node, name);
  }
});

test('every block of the lost write is read, then the write itself, then the last block, the build and the chain again', async (t) => {
  const { c, tx, node } = await lostCreate(t);
  node.head = LAST_RUN;
  assert.equal((await prove(c, tx, node.hash)).disposition, 'pending');
  node.head = PROVEN;
  // The write shows up in the pool once its last block has been read.
  node.asked = (name) => { if (name === `block ${PROVEN}`) node.ownStatus = envelope(200, { state: 'pending' }, ''); };
  assert.equal((await prove(c, tx, node.hash)).disposition, 'pending');
  const again = Object.assign(usedNumber(c, { named: true }), { head: PROVEN });
  assert.deepEqual(await prove(c, tx, again.hash), released(tx));
  const blocks = Array.from({ length: PROVEN - REFERENCE + 1 }, (_, index) => `block ${REFERENCE + index}`);
  const from = again.requests.indexOf(blocks[0]);
  assert.deepEqual(again.requests.slice(from), [...blocks, 'status own', 'body own', 'head', 'history', 'number', 'status other', 'body other', `block ${BLOCK}`, 'network', 'identity']);
  assert.deepEqual(again.requests.filter(name => ['status other', 'body other', 'number'].includes(name)), ['number', 'status other', 'body other']);
});

test('a history naming the closed CREATE keeps both rows held across reopening the wallet', async t => {
  const { c, tx, node } = await lostCreate(t), other = node.hash;
  const unknownThrough = checkedThroughBlock => envelope(404, { state: 'unknown', checkedThroughBlock }, { reason: 'not_found' });
  node.head = LAST_RUN;
  node.ownStatus = unknownThrough(node.head);
  assert.equal((await prove(c, tx, other)).disposition, 'pending');
  const before = await rowsOf(c, tx), signed = await c.records(tx);
  assert.ok(signed.some(record => record.state === 'signed'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  node.head = PROVEN;
  node.ownStatus = unknownThrough(node.head);
  node.history = envelope(200, [{ hash: tx.hash }], null);
  for (const restart of [false, true]) {
    if (restart) await c.restart();
    const sign = t.mock.method(c.world.wallet, 'signHex');
    node.requests.length = 0;
    await assertHeld(c, tx, other, 'the history still names the write');
    assert.deepEqual(node.requests.filter(name => ['history', 'number'].includes(name)), ['history']);
    assert.deepEqual(await rowsOf(c, tx), before);
    assert.deepEqual(await c.records(tx), signed);
    assert.equal(sign.mock.callCount(), 0);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  }
  node.history = undefined; // as the node answers by default: only the other transaction
  assert.deepEqual(await prove(c, tx, other), released(tx));
  for (const row of await rowsOf(c, tx)) assert.deepEqual([row.stage, row.failure], ['failed', OVER]);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('a released write stays released only while the node shows nothing or a failed record', async (t) => {
  const { c, tx, node } = await lostCreate(t), { readback } = c.world, [, lane] = await rowsOf(c, tx);
  await assertReleased(c, tx, node, 'nothing missing');
  const rows = await rowsOf(c, tx);
  node.head = LATE_BLOCK;
  const absent = () => {
    node.late = null;
    node.ownBody = null;
    node.ownStatus = undefined;
  };
  const failedRecord = () => { node.late = block(LATE_BLOCK, [tx.hash]); node.ownStatus = envelope(200, { state: 'included', blockNumber: LATE_BLOCK }, '');
    node.ownBody = envelope(200, { hash: tx.hash, status: 'failed', blockNumber: LATE_BLOCK, content: structuredClone(tx.content), signature: tx.signature }, null); };
  for (const read of [() => readback(tx.hash), () => prove(c, tx, node.hash), () => prove(c, tx, 'f'.repeat(64))]) {
    absent();
    assert.deepEqual(await read(), released(tx), 'nothing is known of it');
    failedRecord();
    assert.deepEqual(await read(), released(tx), 'it is listed as failed');
    for (const answer of [{ state: 'pending' }, { state: 'dropped' }]) {
      node.ownStatus = envelope(200, answer, '');
      assert.equal((await read()).disposition, 'pending', JSON.stringify(answer));
    }
    node.ownStatus = envelope(200, { state: 'unknown', code: 1 }, '');
    await assert.rejects(read(), { code: 'upstream_unavailable' }, 'an answer that is not exactly the unknown one says nothing');
    failedRecord();
    node.ownBody.response.status = 'confirmed';
    c.storageProgram = { success: false };
    await assert.rejects(read(), { code: 'readback_unverified' }, 'it is confirmed');
    c.storageProgram = null;
    assert.deepEqual(await rowsOf(c, tx), rows, 'the rows never change back');
  }
  // The process died between the two rows: the next read finishes the lane row, and only while the write reads released.
  node.ownStatus = envelope(200, { state: 'pending' }, '');
  await c.journal.put(c.world.laneKey, lane);
  c.restart();
  await c.world.readback(tx.hash);
  assert.deepEqual((await rowsOf(c, tx))[1], lane);
  absent();
  assert.deepEqual(await c.world.readback(tx.hash), released(tx));
  const { connectionId } = await c.owner.getContext();
  for (const row of rows) assert.notEqual(connectionId, row.networkBinding.connectionId);
  assert.deepEqual(await rowsOf(c, tx), rows.map(row => ({ ...row, networkBinding: { ...row.networkBinding, connectionId } })));
});

test('payment evidence and other storage kinds are not released', async (t) => {
  const kinds = {
    'payment evidence': [(op) => { op.metadata.artifactKind = 'SettlementEvidence'; op.data = { phase: 'pay-dem' }; }],
    'another storage kind': [(op) => { op.metadata.artifactBinding.authority = 'TEST-another-authority'; }],
    'an own CREATE without a mark': [() => {}, null],
    'an own CREATE with a broken mark': [() => {}, { count: 0 }],
  };
  for (const [name, [change, tries]] of Object.entries(kinds)) {
    const c = await boundedCreateWorld(t), tx = await c.world.makeCreate(JOB_IDS[0], NUMBER);
    change(tx.content.data[1]);
    await c.world.retain(tx, 'broadcast-accepted', tries === undefined ? {} : { tries });
    const node = usedNumber(c, { named: true }), before = await rowsOf(c, tx);
    await assert.rejects(prove(c, tx, node.hash), { code: 'invalid_params' }, name);
    assert.deepEqual([await rowsOf(c, tx), node.requests], [before, []], `${name}: nothing is read or changed`);
  }
});

// The transfer of the wallet's own payment at the number, as a prior run left it.
async function retainedPayment(t) {
  const c = await boundedCreateWorld(t), { address } = c.world.wallet;
  const tx = signedTransaction({ ...nativePaymentContent({ from: address, to: STRANGER, amount: '2', nonce: NUMBER, timestamp: NOW }), reference_block: REFERENCE }, c.world.wallet.signHex);
  await keepSentPayment(c, tx);
  return { c, tx, node: usedNumber(c, { named: true }) };
}
test('a dropped buyer payment ends only with a searched 404 and the full signed window', async t => {
  const { c, tx, node } = await retainedPayment(t);
  node.head = LAST_RUN;
  assert.equal((await prove(c, tx, node.hash)).disposition, 'pending');
  node.head = PROVEN;
  node.ownStatus = envelope(200, { state: 'dropped' }, '');
  node.ownBody = notFound(PROVEN - 1);
  await assertHeld(c, tx, node.hash, 'dropped buyer payment without a current body search');
  node.ownBody = notFound(PROVEN);
  assert.deepEqual(await prove(c, tx, node.hash), released(tx));
  node.ownStatus = undefined;
  assert.deepEqual(await prove(c, tx, node.hash), released(tx));
});

test('a drop cannot close a payment with a body, a malformed reply, or no known execution window', async t => {
  const { c, tx, node } = await retainedPayment(t);
  node.head = PROVEN;
  node.ownStatus = envelope(200, { state: 'dropped' }, null);
  const network = node.network;
  for (const version of ['0.9.8', 'TEST-unknown']) {
    node.network = envelope(200, { ...network.response, nodeVersion: { version } }, null);
    await assertHeld(c, tx, node.hash, version);
  }
  node.network = network;
  for (const body of [envelope(200, tx, null), envelope(400, 'error', null), notFound(PROVEN - 1)]) {
    node.ownBody = body;
    await assertHeld(c, tx, node.hash, 'no current searched 404');
  }
  node.ownBody = notFound(PROVEN);
  node.ownStatus = envelope(200, { state: 'dropped', extra: true }, null);
  await assertHeld(c, tx, node.hash, 'extra status field');
});

test('a payment changing during the dropped proof stays on both rows through the final locked check', async t => {
  for (const change of ['pending', 'body', 'build', 'connection', 'listed']) {
    const { c, tx, node } = await retainedPayment(t);
    node.ownStatus = envelope(200, { state: 'dropped' }, null);
    node.head = LAST_RUN;
    assert.equal((await prove(c, tx, node.hash)).disposition, 'pending');
    for (const row of await rowsOf(c, tx)) assert.equal(row.closing.block.number, LAST_RUN);
    node.head = PROVEN;
    if (change === 'listed') node.block = block(BLOCK, [node.hash, tx.hash]);
    const { getContext } = c.owner, { withWalletLock } = c.transportJournal;
    let locked = false, checked = false;
    c.transportJournal.withWalletLock = (key, work) => withWalletLock(key, async (...args) => {
      if (key !== c.world.laneKey) return work(...args);
      locked = true;
      try { return await work(...args); } finally { locked = false; }
    });
    node.asked = name => {
      if (name === 'status own' && node.requests.includes('history')) checked = locked;
      if (name !== 'history') return;
      if (change === 'pending') node.ownStatus = envelope(200, { state: 'pending' }, '');
      if (change === 'body') node.ownBody = envelope(200, tx, null);
      if (change === 'build') node.network = envelope(200, { ...node.network.response, nodeVersion: { version: '0.9.8' } }, null);
      if (change === 'connection') c.owner.getContext = async () => ({ ...await getContext(), connectionId: 'TEST-other-connection' });
    };
    await assertHeld(c, tx, node.hash, change);
    if (change !== 'listed') assert.ok(node.requests.includes('history'), change);
    if (change === 'pending') assert.ok(checked, 'the last status is read with the payment lane locked');
  }
});

test('the payment proof reads the payment itself, its blocks, the account number and the other transaction that used it', async (t) => {
  const { c, tx, node } = await retainedPayment(t);
  Object.assign(node, { number: 0 });
  delete node.content.gcr_edits;
  node.content = servedOrder(node.content);
  await assertReleased(c, tx, node, 'a payment without a number edit');
  node.requests.length = 0;
  assert.deepEqual([await prove(c, tx, node.hash), node.requests], [released(tx), ['identity', 'status own']], 'the kept proof is answered from the row');

  const storage = await retainedPayment(t);
  storageWrite(storage.node, [{}]);
  await assertReleased(storage.c, storage.tx, storage.node, 'a storage transaction');

  const alternate = await retainedPayment(t);
  for (const change of [(other) => { other.number = 0; }, (other) => { other.ownStatus = envelope(200, { state: 'pending' }, ''); }]) {
    const other = usedNumber(alternate.c, { named: true });
    other.content.from = STRANGER;
    change(other);
    await assertHeld(alternate.c, alternate.tx, other.hash, 'another signing key');
  }
  const other = usedNumber(alternate.c, { named: true });
  other.content.from = STRANGER;
  // Another sender with the wallet's own key leaves open who used the number, also once the payment's last block has passed.
  const sign = t.mock.method(alternate.c.world.wallet, 'signHex');
  await assertHeld(alternate.c, alternate.tx, other.hash, 'another signing key of the account');
  for (const head of [LAST_RUN, PROVEN - 1, PROVEN, PROVEN + 50]) {
    other.head = head;
    assert.equal((await prove(alternate.c, alternate.tx, other.hash)).disposition, 'pending', `another signing key of the account: block ${head}`);
    for (const row of await rowsOf(alternate.c, alternate.tx)) assert.deepEqual([row.stage, row.failure, row.signedTransaction.hash], ['broadcast-accepted', undefined, alternate.tx.hash]);
  }
  assert.equal(sign.mock.callCount(), 0);
  assert.deepEqual(alternate.c.calls, { confirmTx: 0, broadcastTx: 0 });
});

test('unknown status must cover the write’s own proof before release', async (t) => {
  const { c, tx, node } = await lostCreate(t), before = await rowsOf(c, tx), calls = { ...c.calls };
  const status = (checkedThroughBlock) => envelope(404, { state: 'unknown', checkedThroughBlock }, { reason: 'not_found' });
  node.ownStatus = status(BLOCK + 1);
  assert.equal((await prove(c, tx, node.hash)).disposition, 'pending');
  assert.deepEqual(await rowsOf(c, tx), before);
  node.ownStatus = status(BLOCK + 2);
  await assertHeld(c, tx, node.hash);
  for (const head of [LAST_RUN, PROVEN - 1, PROVEN]) {
    node.head = head;
    assert.equal((await prove(c, tx, node.hash)).disposition, 'pending');
  }
  node.ownStatus = status(PROVEN - 1);
  await assertHeld(c, tx, node.hash);
  node.ownStatus = status(PROVEN);
  assert.deepEqual(await prove(c, tx, node.hash), released(tx));
  for (const row of await rowsOf(c, tx)) assert.deepEqual([row.stage, row.failure, row.signedTransaction.hash], ['failed', OVER, tx.hash]);
  assert.deepEqual(node.requests.filter(name => ['status other', 'body other', 'number'].includes(name)), ['number', 'status other', 'body other']);
  assert.deepEqual(c.calls, calls);
});

test('a payment with an observed lane and a completed intent waits for readback', async t => {
  const { c, tx, node } = await retainedPayment(t);
  const [, original] = await rowsOf(c, tx);
  await assertReleased(c, tx, node, 'the payment has its own end');
  const observed = { ...original, stage: 'observed' };
  await c.journal.put(c.world.laneKey, observed);
  assert.equal((await prove(c, tx, node.hash)).disposition, 'pending');
  assert.deepEqual(await c.journal.get(c.world.laneKey), observed);
});
