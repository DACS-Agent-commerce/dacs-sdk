// Held cases for early replacement of a job CREATE in job-create-continuation.mjs (`transportEnd`)
// and for the approval-way writer (`never-signed-line.mjs`).
import assert from 'node:assert/strict';
import test from 'node:test';
// Loaded before the wallet: it engages the fixture deployment of a node of the listed build.
import { lostDeployment } from './helpers/lost-write-release-world.mjs';
import { jobRecords, publish, roomWorld } from './helpers/wallet-journal-room-world.mjs';
import { JOBS, T0 } from './helpers/open-sign-line-world.mjs';
import { jsonResponse, ok, replayNode, replyTo, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { losingNode, spendNumber } from './helpers/lost-write-node.mjs';
import { REFERENCE_BLOCK, askedLineSeller } from './helpers/asked-line-world.mjs';
import { privateModule } from './helpers/private-module.mjs';

const lost = () => { throw new Error('TEST no confirmation answer'); };
const limited = { timeout: 300_000 };
const gap = 600_000;
const CLOSES_AT = REFERENCE_BLOCK + 11;
const OVER_AT = CLOSES_AT + 16;

const openRoom = (t, { node = replayNode(), options = {}, ...rest } = {}) =>
  roomWorld(t, { ...rest, node, options: { ...lostDeployment(t, node), ...options } });

function transportEndFixture() {
  const hash = 'a'.repeat(64);
  const otherHash = 'b'.repeat(64);
  const nonce = 3;
  const projection = { hash, content: { nonce, reference_block: 10 } };
  const retained = { transaction: { content: { nonce, reference_block: 10 } }, supersedes: undefined };
  const validProof = {
    disposition: 'failed',
    resolved: true,
    hash,
    nonce,
    neverExecuted: true,
    noResend: true,
  };
  return { hash, otherHash, nonce, projection, retained, validProof };
}

test('transportEnd holds for another hash, incomplete failed answers, and missing unused entry', async () => {
  const { transportEnd } = await privateModule(
    new URL('../src/devnet-demo/job-create-continuation.mjs', import.meta.url),
    ['transportEnd'],
  );
  const { hash, otherHash, nonce, projection, retained, validProof } = transportEndFixture();
  const makeAnchor = (proof, unusedSet) => ({
    observeSource: async (seenHash, seenProjection) => {
      assert.equal(seenHash, hash);
      assert.equal(seenProjection, projection);
      return proof;
    },
    snapshot: async () => ({ unused: unusedSet }),
    accountNonce: async () => nonce,
  });

  const cases = [
    ['proof for another hash', { ...validProof, hash: otherHash }, new Set([hash])],
    ['node only says failed', { disposition: 'failed' }, new Set([hash])],
    ['failed without resolved: true', { ...validProof, resolved: false }, new Set([hash])],
    ['failed without neverExecuted: true', { ...validProof, neverExecuted: false }, new Set([hash])],
    ['failed without noResend: true', { ...validProof, noResend: false }, new Set([hash])],
    ['failed with consumedByHash', { ...validProof, consumedByHash: otherHash }, new Set([hash])],
    ['hash missing from snapshot.unused', validProof, new Set()],
  ];

  for (const [label, proof, unusedSet] of cases) {
    const result = await transportEnd(makeAnchor(proof, unusedSet), retained, projection);
    assert.equal(result.released, undefined, `${label} must not release`);
    assert.equal(result.answer.status, 'indeterminate', `${label} must stay indeterminate`);
    assert.equal(result.answer.noResend, true, `${label} must set noResend`);
    assert.match(result.answer.reason, new RegExp(hash));
  }

  const okResult = await transportEnd(makeAnchor(validProof, new Set([hash])), retained, projection);
  assert.equal(okResult.released?.hash, hash);
});

test('a retained Deliverable stays held via transportEnd while one block in its execution window is unread', limited, async (t) => {
  let at = T0;
  let decisions = 0;
  const signatures = await spyTransactionSignatures(t.mock);
  const node = replayNode();
  node.room10 = true;
  const world = await openRoom(t, {
    node,
    manualOperator: () => { decisions++; return true; },
    options: { clock: { now: () => at } },
  });
  await world.finalize();
  const { delivery } = await jobRecords(world.signer, JOBS[0], { report: 'Fixture report' });
  replyTo(node, 'confirmTx', lost);
  assert.equal((await publish(world, delivery)).status, 'indeterminate');
  const [signed] = node.confirms;
  node.head = 12;
  node.reply = null;
  spendNumber(node, signed.content.from);
  losingNode(world, { next: 'lands', unsent: signed.hash });

  // Advance clock past first gap so closing block 12 is saved.
  at += gap;
  assert.equal((await publish(world, delivery)).status, 'indeterminate');
  node.head = 28;

  // Leave block 15 unread (null) and then throwing: must stay held both times.
  for (const [step, mode] of [['null', () => jsonResponse(ok(null))], ['throw', () => { throw new Error('TEST unread block'); }]]) {
    const baseReply = node.reply;
    node.reply = (row) => {
      const call = row.body?.params?.[0];
      if (call?.message === 'getBlockByNumber' && call.data?.blockNumber === 15) return mode();
      return baseReply?.(row);
    };
    at += gap * 2 ** (step === 'null' ? 1 : 2);
    const held = await publish(world, delivery);
    assert.equal(held.status, 'indeterminate', `unread block (${step}) must keep Deliverable held`);
    assert.equal(held.noResend, true);
    assert.deepEqual([decisions, signatures.length, node.confirms, node.broadcasts], [1, 1, [signed], []]);
    node.reply = baseReply;
  }

  // Once every block is readable, the replacement completes.
  at += gap * 2 ** 3;
  for (let i = 0; i < 2; i++) assert.equal((await publish(world, delivery)).status, 'present');
  assert.deepEqual([decisions, signatures.length, node.broadcasts.length], [2, 2, 1]);
});

test('a retained Deliverable stays held via transportEnd when the node only says failed', limited, async (t) => {
  let at = T0;
  let decisions = 0;
  const signatures = await spyTransactionSignatures(t.mock);
  const node = replayNode();
  node.room10 = true;
  const world = await openRoom(t, {
    node,
    manualOperator: () => { decisions++; return true; },
    options: { clock: { now: () => at } },
  });
  await world.finalize();
  const { delivery } = await jobRecords(world.signer, JOBS[0], { report: 'Fixture report' });
  replyTo(node, 'confirmTx', lost);
  assert.equal((await publish(world, delivery)).status, 'indeterminate');
  const [signed] = node.confirms;
  node.head = 12;
  node.reply = null;
  spendNumber(node, signed.content.from);
  losingNode(world, { next: 'lands', unsent: signed.hash });

  at += gap;
  assert.equal((await publish(world, delivery)).status, 'indeterminate');
  node.head = 28;

  const baseReply = node.reply;
  // First: bare `failed` without blockNumber is refused with readback_unverified and nothing is signed/sent.
  node.reply = (row) => {
    const call = row.body?.params?.[0];
    if (call?.data?.hash === signed.hash && call.message === 'getTransactionStatus') {
      return jsonResponse(ok({ state: 'failed' }));
    }
    if (call?.data?.hash === signed.hash && call.message === 'getTxByHash') {
      return jsonResponse(ok({ ...signed, status: 'failed' }));
    }
    return baseReply?.(row);
  };
  at += gap * 2;
  await assert.rejects(() => publish(world, delivery), { code: 'readback_unverified' });
  assert.deepEqual([decisions, signatures.length, node.confirms, node.broadcasts], [1, 1, [signed], []]);

  // Second: `failed` with a blockNumber whose block does not list the tx stays indeterminate and nothing is signed/sent.
  node.reply = (row) => {
    const call = row.body?.params?.[0];
    if (call?.data?.hash === signed.hash && call.message === 'getTransactionStatus') {
      return jsonResponse(ok({ state: 'failed', blockNumber: 5 }));
    }
    if (call?.data?.hash === signed.hash && call.message === 'getTxByHash') {
      return jsonResponse(ok({ ...signed, status: 'failed', blockNumber: 5 }));
    }
    return baseReply?.(row);
  };
  at += gap * 2 ** 2;
  const held = await publish(world, delivery);
  assert.equal(held.status, 'indeterminate');
  assert.equal(held.noResend, true);
  assert.deepEqual([decisions, signatures.length, node.confirms, node.broadcasts], [1, 1, [signed], []]);
});

test('an asked approval line stays held when the node only says failed without a full window proof', async (t) => {
  const seller = await askedLineSeller(t, { searched: true });
  const own = seller.ownWrite();
  seller.saveSigned(own, 'TEST-operation-delivery', ['confirm-started', 'confirm-unknown']);
  // Save closing block first, then advance past window.
  seller.chain.head = CLOSES_AT;
  assert.deepEqual(await seller.reconcile(), { released: [], held: ['wallet-asked'] });
  seller.chain.head = OVER_AT;
  // Node only says failed (no blockNumber, no confirmed failure proof in block).
  seller.chain.answer = (message, data) => {
    if (data?.hash === own.hash && message === 'getTransactionStatus') return { state: 'failed' };
    if (data?.hash === own.hash && message === 'getTxByHash') return { ...own, status: 'failed' };
    return undefined;
  };
  const result = await seller.reconcile();
  assert.equal(result.released.length, 0, 'node only saying failed must not release the approval line');
  assert.equal((await seller.line()).outcome, null);
});
