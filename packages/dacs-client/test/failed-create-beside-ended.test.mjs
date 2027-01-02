// Two Agreement CREATEs of one wallet at the same account number. The first was signed, never ran and ended by its closing window.
// The second failed in a later block. Its release goes through the purchase service, the wallet bridge and the real transport;
// the node is a stand-in of the clean rc.35 build that reports the forks as the new network does, active from block 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BARE_HASH_DOMAIN } from '../src/dacs/transaction-signature-domain.mjs';
import { agreementCreateWorldWithDomain as openWorld } from './helpers/agreement-create-world.mjs';
import { BLOCK_SECONDS } from './helpers/agreement-create-node.mjs';

const { sha256Hex } = await import('@kynesyslabs/dacs');
const { agreementRequestHash } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('../src/wallet/storage-write-fate.mjs');
const { keyCallLane, walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');

const FAILED = 'protocol_wallet_anchor_failed', active = { activated: true, activationHeight: 0 };
const WINDOW = EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;

// The node keeps the failed CREATE in its block, its history and its status, and says of the first one that it knows nothing.
function cleanNode(w, { used }) {
  const chain = { failed: null, block: null, answer: undefined };
  w.node.searched = true;
  w.node.readSpend = (request) => {
    const { message, data } = request, other = chain.answer?.(request);
    if (other !== undefined) return other;
    const { failed, block } = chain;
    if (message === 'getNetworkInfo') return {
      nodeVersion: { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false },
      forks: { l2psSettlement: active, referenceBlockRoom10: active, nonceEnforcement: active,
        nonceIntegrity: used ? active : { activated: false, activationHeight: null },
        osDenomination: { ...active, currentHeight: w.node.head }, signatureDomain: { activationHeight: null, activated: false, currentHeight: w.node.head } } };
    if (message === 'getTransactionHistory') return failed ? [{ ...failed, status: 'failed', blockNumber: block }] : [];
    if (!failed) return undefined;
    if (message === 'getTransactionStatus' && data.hash === failed.hash) return { state: 'failed', blockNumber: block };
    if (message === 'getTxByHash' && data.hash === failed.hash) return { ...structuredClone(failed), status: 'failed', blockNumber: block };
    if (message === 'getBlockByNumber' && data.blockNumber === block) return { number: block, status: 'confirmed', hash: w.node.blockHash(block),
      validation_data: { chainIdentity: w.source.pins.chainIdentity },
      content: { previousHash: w.node.blockHash(block - 1), timestamp: BLOCK_SECONDS, ordered_transactions: [failed.hash] } };
  };
  return chain;
}

// The key was called and the signed bytes were kept, then the program stopped before any send. The full window ends this CREATE.
async function endedCreate(w) {
  const id = w.purchase(), { pins } = w.source;
  let signed;
  w.at = async (point, request) => {
    if (point !== 'handoff') return;
    const [approved] = request.params;
    signed = w.signCreate(approved.transaction.content, { change: content => { content.reference_block = w.node.head; } });
    const { hash, content } = signed, bytes = Buffer.from(JSON.stringify(signed));
    const lane = nativeWalletLaneKey(pins, content.from), anchor = walletLaneKey(walletLane({ ...pins, address: content.from }));
    const call = walletLaneKey(keyCallLane({ ...pins, address: content.from, nativeAddress: content.to }));
    await w.journal.put(call, { stage: 'key-called', requestId: 'TEST-request', requestHash: agreementRequestHash(approved), nonce: content.nonce,
      hash, referenceBlock: content.reference_block, contentJson: JSON.stringify(content) });
    await createEffectHistory({ journal: w.journal }).append({ lane, operationId: 'TEST-' + hash, kind: 'create', paidWrite: true, debitOs: '0',
      pinVersion: pins.pinVersion, artifactHash: sha256Hex(bytes), passId: 'p1', state: 'signed', bytes: bytes.toString('base64') });
    const row = { stage: 'broadcast-started', hash, nonce: content.nonce, signedTransaction: signed, networkBinding: await w.source.observeBinding() };
    await w.journal.put(anchor, { ...row, signatureDomain: BARE_HASH_DOMAIN });
    for (const key of [lane, 'devnet/native-transfer/' + hash]) await w.journal.put(key, row);
    throw new Error('TEST stop after signing');
  };
  await w.submit(id).catch(() => {});
  w.at = undefined;
  assert.ok(signed);
  await w.cancel(id);
  w.reopen();
  w.node.head += EXECUTION_WINDOW_BLOCKS + 2;
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
  w.node.head += WINDOW;
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.equal((await w.planOf(id)).stage, 'never-included');
  return { id, signed };
}

// The node takes the second CREATE and lists it as failed in its next block.
async function failedCreate(w, chain, { used }) {
  const id = w.purchase(), head = w.node.head;
  w.node.hidden = true;
  w.wallet.referenceBlock = head;
  w.wallet.outcome = 'lost';
  await w.submit(id);
  await w.cancel(id);
  w.node.hidden = false;
  w.wallet.outcome = 'answers';
  w.wallet.referenceBlock = undefined;
  const tx = w.node.created.shift();
  assert.ok(tx, w.row(id).state.protocol.attempts.at(-1)?.reason);
  Object.assign(chain, { failed: tx, block: head + 1 });
  if (!used) w.node.nonce--;
  w.node.head = head + 2;
  return { id, tx, intent: 'devnet/native-transfer/' + tx.hash };
}

for (const used of [true, false]) {
  const kind = used ? 'that used the number' : 'that left the number unused';
  const open = async t => {
    const w = openWorld(t), chain = cleanNode(w, { used }), first = await endedCreate(w), second = await failedCreate(w, chain, { used });
    assert.equal(second.tx.content.nonce, first.signed.content.nonce);
    let ends = 0;
    w.onPut = (key, row) => { if (key === second.intent && row.stage === 'failed') ends++; };
    // A failure that left the number unused needs its own closing window first.
    const settle = async () => {
      await w.recheck(second.id);
      if (!used) {
        w.node.head += EXECUTION_WINDOW_BLOCKS;
        await w.recheck(second.id);
        w.node.head += WINDOW;
        await w.recheck(second.id);
      }
    };
    const state = async () => [(await w.journal.get(second.intent)).stage, (await w.planOf(second.id)).stage, w.events(second.id, FAILED).length, ends,
      w.wallet.requests, w.node.broadcasts];
    return { w, chain, first, second, settle, state };
  };
  const freed = ['failed', 'failed', 1, 1, 2, 1];

  test(`a failed CREATE ${kind} is released once beside an earlier ended CREATE, also after a restart`, async t => {
    const { w, first, second, settle, state } = await open(t);
    w.reopen();
    await settle();
    assert.deepEqual(await state(), freed);
    w.reopen();
    await w.recheck(second.id);
    assert.deepEqual(await state(), freed);
    const next = w.purchase();
    await w.submit(next);
    assert.equal(w.row(next).state.protocol.stage, 'agreement-anchored', w.row(next).state.protocol.attempts.at(-1)?.reason);
    assert.equal((await w.planOf(next)).nonce, first.signed.content.nonce + Number(used));
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [3, 2]);
  });

  test(`a failed CREATE ${kind} is released once beside an earlier ended CREATE while the answers about that saved end are unclear`, async t => {
    const { w, chain, first, second, settle, state } = await open(t), { hash, content } = first.signed;
    // The end was proven and saved with both fork facts. An answer that is only unclear does not contradict it.
    assert.deepEqual((await w.journal.get('devnet/native-transfer/' + hash)).closing.forks, { l2psSettlement: 0, referenceBlockRoom10: true });
    chain.answer = ({ message, data }) => (message === 'getTransactionStatus' && data.hash === hash ? { state: 'unknown' }
      : message === 'getBlockByNumber' && data.blockNumber === content.reference_block + 3 ? {} : undefined);
    w.reopen();
    await settle();
    assert.deepEqual(await state(), freed);
    await w.recheck(second.id);
    assert.deepEqual(await state(), freed);
  });
}
