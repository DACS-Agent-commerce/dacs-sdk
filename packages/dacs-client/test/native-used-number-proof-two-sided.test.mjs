import { unknown } from './helpers/used-number-node.mjs';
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
  return { c, tx, node: usedNumber(c) };
}

// Each change of the other transaction's content is signed again, with its true hash. A content that no wallet signs is signed in the
// order the node returns it, and `naming` lets the node return the network and chain identity the content names.
const edits = (node, change) => { node.content.gcr_edits = change(node.content.gcr_edits[0]); };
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

// The transfer of the wallet's own payment at the number, as a prior run left it.
async function retainedPayment(t) {
  const c = await boundedCreateWorld(t), { address } = c.world.wallet;
  const tx = signedTransaction({ ...nativePaymentContent({ from: address, to: STRANGER, amount: '2', nonce: NUMBER, timestamp: NOW }), reference_block: REFERENCE }, c.world.wallet.signHex);
  await keepSentPayment(c, tx);
  return { c, tx, node: usedNumber(c) };
}


const REFUSED = {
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
  'a block that is not confirmed': (node) => { node.block = { ...block(BLOCK, [node.hash]), status: 'derived' }; },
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
    const node = usedNumber(c);
    change(node, op);
    await assert.rejects(prove(c, tx, node.hash), { code: 'readback_unverified' }, name);
    assert.deepEqual(await rowsOf(c, tx), before, `${name}: the rows are unchanged`);
  }
  // The connection, then the chain behind it, changes after the last read of the write.
  const { getContext } = c.owner;
  const reconnected = usedNumber(c);
  reconnected.asked = (name) => { if (name === 'body own') c.owner.getContext = async () => ({ ...await getContext(), connectionId: 'TEST-other-connection' }); };
  await assert.rejects(prove(c, tx, reconnected.hash), { code: 'readback_unverified' }, 'another connection');
  c.owner.getContext = getContext;
  const moved = usedNumber(c);
  moved.asked = (name) => { if (name === 'body own') moved.identity = envelope(200, { number: 0, status: 'confirmed', hash: 'f'.repeat(64) }, ''); };
  await assert.rejects(prove(c, tx, moved.hash), { code: 'identity_mismatch' }, 'another chain behind the same connection');
  assert.deepEqual(await rowsOf(c, tx), before);
  await assert.rejects(prove(c, tx, tx.hash), { code: 'invalid_params' }, 'the write itself');
  await assertReleased(c, tx, usedNumber(c).hash, 'the same write with nothing missing');
});

test('both forms of a body that is not found, and an account in another case, are accepted', async (t) => {
  for (const [name, change] of Object.entries({
    'the exact 400': (node) => { node.ownBody = envelope(400, 'error', null); },
    'the account in upper case': (node) => edits(node, (edit) => [{ ...edit, account: `0x${node.address.slice(2).toUpperCase()}` }]),
    'another CREATE of the wallet': (node, op) => storageWrite(node, [{ ...op, programName: 'TEST-other', metadata: { logicalAddress: 'TEST-other' } }]),
  })) {
    const { c, tx, node } = await lostCreate(t);
    change(node, tx.content.data[1]);
    await assertReleased(c, tx, node.hash, name);
  }
});

test('the lost write is read last', async (t) => {
  const { c, tx, node } = await lostCreate(t);
  // The write shows up in the pool once the number has been read.
  node.asked = (name) => { if (name === 'number') node.ownStatus = envelope(200, { state: 'pending' }, ''); };
  await assert.rejects(prove(c, tx, node.hash), { code: 'readback_unverified' });
  const again = usedNumber(c);
  await assertReleased(c, tx, again.hash);
  assert.deepEqual(again.requests, ['identity', 'status other', 'body other', 'block', 'network', 'number', 'status own', 'body own', 'identity']);
});
test('a different transaction leaves a payment held for every signing key', async (t) => {
  const { c, tx, node } = await retainedPayment(t), before = await rowsOf(c, tx);
  // An ordinary payer's proof reads neither the number edit, the account number nor the retained payment itself.
  Object.assign(node, { number: 0, ownStatus: envelope(200, { state: 'pending' }, '') });
  delete node.content.gcr_edits;
  node.content = servedOrder(node.content);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(prove(c, tx, node.hash), { code: 'readback_unverified' });
    assert.deepEqual([await rowsOf(c, tx), node.requests], [before, []]);
  }

  const storage = await retainedPayment(t);
  storageWrite(storage.node, [{}]);
  await assert.rejects(prove(storage.c, storage.tx, storage.node.hash), { code: 'readback_unverified' }, 'a storage transaction');

  const alternate = await retainedPayment(t), kept = await rowsOf(alternate.c, alternate.tx);
  for (const change of [(other) => { other.number = 0; }, (other) => { other.ownStatus = envelope(200, { state: 'pending' }, ''); }, () => {}]) {
    const other = usedNumber(alternate.c);
    other.content.from = STRANGER;
    change(other);
    await assert.rejects(prove(alternate.c, alternate.tx, other.hash), { code: 'readback_unverified' });
    assert.deepEqual([await rowsOf(alternate.c, alternate.tx), other.requests], [kept, []]);
  }
});
