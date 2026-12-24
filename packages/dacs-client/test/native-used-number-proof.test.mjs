// When a retained write is finished because another transaction used its account number: what the node must show, in which order it is
// asked, and what a later read of the finished write answers. The real transport and durable journal run against a scripted TEST node.
// No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { JOB_IDS } from './helpers/native-create-world.mjs';

const NUMBER = 1, BLOCK = 7, LATE_BLOCK = 9;
const OTHER = 'e1'.repeat(32), PAYMENT = 'd4'.repeat(32), STRANGER = `0x${'5'.repeat(64)}`;
const envelope = (result, response, extra) => ({ result, response, require_reply: false, extra });
const unknown = () => envelope(200, { state: 'unknown' }, '');
const notFound = (checkedThroughBlock) => envelope(404, null, { reason: 'not_found', checkedThroughBlock });
const block = (number, hashes) => ({ number, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: hashes } });

// What the node shows of the used number: the other transaction (`status`, `body`, `block`), the account `number`, and the retained
// write's own `ownStatus` and `ownBody` replies. The node answers from it until it is changed; `requests` lists what it was asked.
function usedNumber(c) {
  const { address } = c.world.wallet, requests = [];
  const node = { address, requests, number: NUMBER, status: { state: 'included', blockNumber: BLOCK }, block: block(BLOCK, [OTHER]), late: null, identity: null, asked: () => {},
    body: { hash: OTHER, status: 'confirmed', blockNumber: BLOCK, content: { type: 'native', from: address, from_ed25519_address: address, to: STRANGER, amount: 1, nonce: String(NUMBER),
      data: ['native', { nativeOperation: 'send', args: [STRANGER, 1] }], gcr_edits: [{ type: 'nonce', operation: 'add', account: address, amount: 1, txhash: OTHER, isRollback: false }] } },
    ownStatus: unknown(), ownBody: notFound(BLOCK + 2) };
  const answers = {
    getTransactionStatus: ({ hash }) => (hash === OTHER ? ['status other', envelope(200, node.status, '')] : ['status own', node.ownStatus]),
    getTxByHash: ({ hash }) => (hash === OTHER ? ['body other', envelope(200, node.body, null)] : ['body own', node.ownBody]),
    getAddressNonce: () => ['number', envelope(200, node.number, null)],
    getBlockByNumber: ({ blockNumber }) => (blockNumber === BLOCK ? ['block', envelope(200, node.block, null)] : blockNumber === LATE_BLOCK ? ['late block', envelope(200, node.late, null)] : ['identity', node.identity ?? undefined]),
  };
  c.answer = (message, call) => {
    if (!Object.hasOwn(answers, message)) return undefined;
    const [name] = answers[message](call.data);
    if (requests.at(-1) !== name || name !== 'identity') requests.push(name);
    node.asked(name);
    return structuredClone(answers[message](call.data)[1]);
  };
  return node;
}
const prove = (c, tx, consumedByHash = OTHER) => c.world.capability.binding({ phase: 'readback', address: c.world.wallet.address, hash: tx.hash, consumedByHash });
const rowsOf = async (c, tx) => [await c.journal.get(`devnet/native-transfer/${tx.hash}`), await c.journal.get(c.world.laneKey)];
const released = (tx) => ({ disposition: 'failed', hash: tx.hash, nonce: NUMBER, noResend: true, resolved: true, consumedByHash: OTHER });
const finishedBy = { supersededByHash: OTHER, blockNumber: BLOCK };

// A seller's own CREATE that the node took and forgot, and a node that shows another transaction at its number.
async function lostCreate(t) {
  const c = await boundedCreateWorld(t), { tx } = await c.send(JOB_IDS[0], NUMBER);
  return { c, tx, node: usedNumber(c) };
}
async function assertReleased(c, tx, message) {
  assert.deepEqual(await prove(c, tx), released(tx), message);
  for (const row of await rowsOf(c, tx)) assert.deepEqual([row.stage, row.failure, row.signedTransaction.hash], ['failed', finishedBy, tx.hash], message);
}

const edits = (node, change) => { node.body.content.gcr_edits = change(node.body.content.gcr_edits[0]); };
const REFUSED = {
  'the other transaction is pending': (node) => { node.status = { state: 'pending' }; },
  'the other transaction is included with a failed body': (node) => { node.body.status = 'failed'; },
  'the other body names another block': (node) => { node.body.blockNumber = BLOCK + 1; },
  'the other body has another hash': (node) => { node.body.hash = 'f'.repeat(64); },
  'another sender': (node) => { Object.assign(node.body.content, { from: STRANGER, from_ed25519_address: STRANGER }); },
  'another signing key of the account': (node) => { node.body.content.from = STRANGER; },
  'another number': (node) => { node.body.content.nonce = String(NUMBER + 1); },
  'another network': (node) => { node.body.content.network = 'TEST-other-network'; },
  'another chain': (node) => { node.body.content.chainIdentity = 'f'.repeat(64); },
  'no edits at all': (node) => { delete node.body.content.gcr_edits; },
  'no number edit': (node) => edits(node, () => [{ type: 'balance', operation: 'remove', account: node.address, amount: 1 }]),
  'two number edits': (node) => edits(node, (edit) => [edit, edit]),
  'a number edit for another account': (node) => edits(node, (edit) => [{ ...edit, account: STRANGER }]),
  'a number edit that removes': (node) => edits(node, (edit) => [{ ...edit, operation: 'remove' }]),
  'a number edit that is a rollback': (node) => edits(node, (edit) => [{ ...edit, isRollback: true }]),
  'a number edit of two steps': (node) => edits(node, (edit) => [{ ...edit, amount: 2 }]),
  'a CREATE for the same logical address': (node, op) => { Object.assign(node.body.content, { type: 'storageProgram', data: ['storageProgram', { ...op, programName: 'TEST-other-name' }] }); },
  'a CREATE under the same program name': (node, op) => { Object.assign(node.body.content, { type: 'storageProgram', data: ['storageProgram', { programName: op.programName }] }); },
  'a storage write whose operation cannot be read': (node) => { Object.assign(node.body.content, { type: 'storageProgram', data: ['storageProgram'] }); },
  'a storage write that names no program': (node) => { Object.assign(node.body.content, { type: 'storageProgram', data: ['storageProgram', { operation: 'WRITE_STORAGE' }] }); },
  'a storage write to the same program address': (node, op) => { Object.assign(node.body.content, { type: 'storageProgram', to: op.storageAddress, data: ['storageProgram', { ...op, programName: 'TEST-other', metadata: { logicalAddress: 'TEST-other' } }] }); },
  'a block that is not confirmed': (node) => { node.block.status = 'derived'; },
  'a block that does not list it': (node) => { node.block = block(BLOCK, []); },
  'an account number below the write': (node) => { node.number = NUMBER - 1; },
  'a pending write': (node) => { node.ownStatus = envelope(200, { state: 'pending' }, ''); },
  'a dropped write': (node) => { node.ownStatus = envelope(200, { state: 'dropped' }, ''); },
  'an included write': (node) => { node.ownStatus = envelope(200, { state: 'included', blockNumber: BLOCK }, ''); },
  'a write recorded as failed': (node) => { node.ownStatus = envelope(200, { state: 'failed' }, ''); },
  'a status with one more member': (node) => { node.ownStatus = envelope(200, { state: 'unknown', code: 1 }, ''); },
  'a status error': (node) => { node.ownStatus = envelope(503, 'TEST-unavailable', null); },
  'a body of the write': (node) => { node.ownBody = envelope(200, { hash: 'TEST' }, null); },
  'a body searched one block short': (node) => { node.ownBody = notFound(BLOCK + 1); },
  'a body answer that names no block': (node) => { node.ownBody = envelope(404, null, { reason: 'not_found' }); },
  'a 400 with one more member': (node) => { node.ownBody = envelope(400, 'error', { reason: 'not_found' }); },
  'a body error': (node) => { node.ownBody = envelope(503, null, null); },
};

test('each missing part of the proof holds the write', async (t) => {
  const { c, tx } = await lostCreate(t), op = tx.content.data[1], before = await rowsOf(c, tx);
  for (const [name, change] of Object.entries(REFUSED)) {
    change(usedNumber(c), op);
    await assert.rejects(prove(c, tx), { code: 'readback_unverified' }, name);
    assert.deepEqual(await rowsOf(c, tx), before, `${name}: the rows are unchanged`);
  }
  // The connection, then the chain behind it, changes after the last read of the write.
  const { getContext } = c.owner;
  usedNumber(c).asked = (name) => { if (name === 'body own') c.owner.getContext = async () => ({ ...await getContext(), connectionId: 'TEST-other-connection' }); };
  await assert.rejects(prove(c, tx), { code: 'readback_unverified' }, 'another connection');
  c.owner.getContext = getContext;
  const moved = usedNumber(c);
  moved.asked = (name) => { if (name === 'body own') moved.identity = envelope(200, { number: 0, status: 'confirmed', hash: 'f'.repeat(64) }, ''); };
  await assert.rejects(prove(c, tx), { code: 'identity_mismatch' }, 'another chain behind the same connection');
  assert.deepEqual(await rowsOf(c, tx), before);
  await assert.rejects(prove(c, tx, tx.hash), { code: 'invalid_params' }, 'the write itself');
  usedNumber(c);
  await assertReleased(c, tx, 'the same write with nothing missing');
});

test('both forms of a body that is not found, and an account in another case, are accepted', async (t) => {
  for (const [name, change] of Object.entries({
    'the exact 400': (node) => { node.ownBody = envelope(400, 'error', null); },
    'the account in upper case': (node) => edits(node, (edit) => [{ ...edit, account: `0x${node.address.slice(2).toUpperCase()}` }]),
    'another CREATE of the wallet': (node, op) => { Object.assign(node.body.content, { type: 'storageProgram', data: ['storageProgram', { ...op, programName: 'TEST-other', metadata: { logicalAddress: 'TEST-other' } }] }); },
  })) {
    const { c, tx, node } = await lostCreate(t);
    change(node, tx.content.data[1]);
    await assertReleased(c, tx, name);
  }
});

test('the lost write is read last', async (t) => {
  const { c, tx, node } = await lostCreate(t);
  // The write shows up in the pool once the number has been read.
  node.asked = (name) => { if (name === 'number') node.ownStatus = envelope(200, { state: 'pending' }, ''); };
  await assert.rejects(prove(c, tx), { code: 'readback_unverified' });
  const again = usedNumber(c);
  await assertReleased(c, tx);
  assert.deepEqual(again.requests, ['identity', 'status other', 'body other', 'block', 'number', 'status own', 'body own', 'identity']);
});

test('a released write stays released only while the node shows nothing or a failed record', async (t) => {
  const { c, tx, node } = await lostCreate(t), { readback } = c.world, [, lane] = await rowsOf(c, tx);
  await assertReleased(c, tx);
  const rows = await rowsOf(c, tx);
  const failedRecord = () => { node.late = block(LATE_BLOCK, [tx.hash]); node.ownStatus = envelope(200, { state: 'included', blockNumber: LATE_BLOCK }, '');
    node.ownBody = envelope(200, { hash: tx.hash, status: 'failed', blockNumber: LATE_BLOCK, content: structuredClone(tx.content), signature: tx.signature }, null); };
  for (const read of [() => readback(tx.hash), () => prove(c, tx)]) {
    node.ownStatus = unknown();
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
    await assert.rejects(read(), { code: 'readback_unverified' }, 'it is confirmed');
    assert.deepEqual(await rowsOf(c, tx), rows, 'the rows never change back');
  }
  await assert.rejects(prove(c, tx, 'f'.repeat(64)), { code: 'readback_unverified' }, 'another transaction than the kept one');
  // The process died between the two rows: the next read finishes the lane row, and only while the write reads released.
  node.ownStatus = envelope(200, { state: 'pending' }, '');
  await c.journal.put(c.world.laneKey, lane);
  c.restart();
  await c.world.readback(tx.hash);
  assert.deepEqual((await rowsOf(c, tx))[1], lane);
  node.ownStatus = unknown();
  assert.deepEqual(await c.world.readback(tx.hash), released(tx));
  assert.deepEqual(await rowsOf(c, tx), rows);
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
    const node = usedNumber(c), before = await rowsOf(c, tx);
    await assert.rejects(prove(c, tx), { code: 'invalid_params' }, name);
    assert.deepEqual([await rowsOf(c, tx), node.requests], [before, []], `${name}: nothing is read or changed`);
  }
});

// The transfer of the wallet's own payment at the number, as a prior run left it.
async function retainedPayment(t) {
  const c = await boundedCreateWorld(t), { address } = c.world.wallet;
  const tx = { hash: PAYMENT, content: { type: 'native', from: address, from_ed25519_address: address, to: STRANGER, amount: 2, nonce: NUMBER, data: ['native', { nativeOperation: 'send', args: [STRANGER, 2] }] },
    signature: { type: 'ed25519', data: `0x${'1'.repeat(128)}` } };
  await c.world.retain(tx, 'broadcast-accepted', { tries: null });
  return { c, tx, node: usedNumber(c) };
}
test('the payment proof reads the same requests in the same order as before', async (t) => {
  const ORDINARY = ['identity', 'status other', 'body other', 'block'];
  const { c, tx, node } = await retainedPayment(t), before = await rowsOf(c, tx);
  // An ordinary payer's proof reads neither the number edit, the account number nor the retained payment itself.
  Object.assign(node, { number: 0, ownStatus: envelope(200, { state: 'pending' }, '') });
  delete node.body.content.gcr_edits;
  assert.deepEqual(await prove(c, tx), released(tx));
  assert.deepEqual(node.requests, ORDINARY);
  for (const [index, row] of (await rowsOf(c, tx)).entries()) assert.deepEqual(row, { ...before[index], stage: 'failed', failure: finishedBy });
  assert.deepEqual([await prove(c, tx), node.requests.length], [released(tx), ORDINARY.length], 'the kept proof is answered from the row');

  const storage = await retainedPayment(t);
  Object.assign(storage.node.body.content, { type: 'storageProgram', data: ['storageProgram', {}] });
  await assert.rejects(prove(storage.c, storage.tx), { code: 'readback_unverified' }, 'a storage transaction');

  const alternate = await retainedPayment(t), kept = await rowsOf(alternate.c, alternate.tx);
  for (const change of [(other) => { other.number = 0; }, (other) => { other.ownStatus = envelope(200, { state: 'pending' }, ''); }, () => {}]) {
    const other = usedNumber(alternate.c);
    other.body.content.from = STRANGER;
    change(other);
    if (other.number === NUMBER && other.ownStatus.response.state === 'unknown') {
      assert.deepEqual(await prove(alternate.c, alternate.tx), released(alternate.tx));
      assert.deepEqual(other.requests, [...ORDINARY, 'number', 'status own']);
    } else {
      await assert.rejects(prove(alternate.c, alternate.tx), { code: 'readback_unverified' });
      assert.deepEqual(await rowsOf(alternate.c, alternate.tx), kept);
    }
  }
});
