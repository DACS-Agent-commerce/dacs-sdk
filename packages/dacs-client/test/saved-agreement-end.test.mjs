// The end of an Agreement CREATE that failed in a block, and of a key call whose bytes never ran, is proven completely once, with two fork
// facts of the node, and then stays proven. The purchase service, wallet bridge and transport are the real ones. The node is a stand-in of
// the clean rc.35 build. No network, chain or funds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agreementCreateWorldWithDomain as openWorld } from './helpers/agreement-create-world.mjs';
import { BLOCK_SECONDS } from './helpers/agreement-create-node.mjs';
import { approvedWrite } from './helpers/paid-create-nonce.mjs';
import { end, fixture, held } from './helpers/retire-key-call.mjs';

const { nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
const { endedWrite } = await import('../src/wallet/create-end.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('../src/wallet/storage-write-fate.mjs');
const { ownWalletCall } = await import('../src/dacs/own-wallet-delivery.mjs');

const active = { activated: true, activationHeight: 0 }, off = { activated: false, activationHeight: null };
const FACTS = { l2psSettlement: 0, referenceBlockRoom10: true };
const CLEAN = { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false };
const LATER = [CLEAN, { version: '1.0.0-rc.99', commit: 'f'.repeat(40), dirty: false }, { version: 'TEST-unknown' }];
const MISSING = { missing: undefined, 'not active': off, 'active only after the signed height': { activated: true, activationHeight: 1_000 } };

// One CREATE that the node took and lists as failed in the next block. The purchase is cancelled and waits for its end.
async function failedCreate(t, { used }) {
  const w = openWorld(t), { node } = w, asked = [], fetch = node.fetch;
  const info = { nodeVersion: CLEAN, forks: { l2psSettlement: active, l2psGate: active, referenceBlockRoom10: active, nonceEnforcement: active,
    nonceIntegrity: used ? active : off, osDenomination: active, signatureDomain: off } };
  node.fetch = (url, options = {}) => {
    asked.push(options.body ? JSON.parse(options.body).params[0] : { message: 'storage-program', data: { url: String(url) } });
    return fetch(url, options);
  };
  w.reopen();
  node.searched = true;
  node.hidden = true;
  const id = w.purchase(), head = node.head, at = head + 1;
  w.wallet.referenceBlock = head;
  w.wallet.outcome = 'lost';
  await w.submit(id);
  await w.cancel(id);
  const tx = node.created.shift(), { hash, content } = tx;
  Object.assign(node, { hidden: false, head: head + 2, nonce: node.nonce - Number(!used) });
  Object.assign(w.wallet, { outcome: 'answers', referenceBlock: undefined });
  node.readSpend = ({ message, data }) => {
    if (message === 'getNetworkInfo') return { ...info, forks: { ...info.forks } };
    if (message === 'getTransactionHistory') return [{ ...tx, status: 'failed', blockNumber: at }];
    if (message === 'getTransactionStatus' && data.hash === hash) return { state: 'failed', blockNumber: at };
    if (message === 'getTxByHash' && data.hash === hash) return { ...structuredClone(tx), status: 'failed', blockNumber: at };
    if (message === 'getBlockByNumber' && data.blockNumber === at) return { number: at, status: 'confirmed', hash: node.blockHash(at),
      validation_data: { chainIdentity: w.source.pins.chainIdentity },
      content: { previousHash: node.blockHash(at - 1), timestamp: BLOCK_SECONDS, ordered_transactions: [hash] } };
  };
  const intent = 'devnet/native-transfer/' + hash, lane = nativeWalletLaneKey(w.source.pins, content.from);
  return { w, id, tx, info, intent, lane, asked,
    text: async () => JSON.stringify([await w.journal.get(intent), await w.journal.get(lane), await w.planOf(id)]),
    // A failure that left its number unused also needs its own closing window.
    async settle() {
      await w.recheck(id);
      if (used) return;
      node.head += EXECUTION_WINDOW_BLOCKS;
      await w.recheck(id);
      node.head += EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
      await w.recheck(id);
    },
    about: () => asked.filter(({ message, data }) => data?.hash === hash || data?.url?.endsWith(content.to)
      || (message === 'getBlockByNumber' && data.blockNumber >= at && data.blockNumber < node.head)) };
}

for (const used of [true, false]) {
  const name = `a failed Agreement (number used: ${used})`;
  for (const [label, settlement] of Object.entries(MISSING)) {
    test(`case a: no end of ${name} is saved while l2psGate is active and l2psSettlement is ${label}`, async t => {
      const { w, id, info, intent, lane, settle } = await failedCreate(t, { used });
      if (settlement) info.forks.l2psSettlement = settlement;
      else delete info.forks.l2psSettlement;
      await settle();
      for (const key of [intent, lane]) {
        const row = await w.journal.get(key);
        assert.deepEqual([row.stage, row.closing?.block ?? null, row.failure], ['broadcast-started', null, undefined]);
      }
      assert.equal((await w.planOf(id)).stage, 'authorization-issued');
      const next = w.purchase();
      await w.submit(next).catch(() => {});
      assert.notEqual(w.row(next).state.protocol.stage, 'agreement-anchored');
      assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
    });
  }

  test(`case b and c: the saved end of ${name} names both facts, and the next purchase asks nothing about it, also on an unknown version`, async t => {
    const { w, id, tx, info, intent, lane, settle, asked, about, text } = await failedCreate(t, { used });
    await settle();
    for (const key of [intent, lane]) {
      const row = await w.journal.get(key);
      assert.deepEqual([row.stage, row.failure.usedByFailure, row.closing.forks], ['failed', used, FACTS]);
    }
    assert.equal((await w.planOf(id)).stage, 'failed');
    const saved = await text();
    for (const nodeVersion of LATER) {
      info.nodeVersion = nodeVersion;
      w.reopen();
      asked.length = 0;
      assert.equal(await endedWrite(w.source, tx), true, nodeVersion.version);
      assert.deepEqual(asked, []);
      assert.equal(await text(), saved);
    }
    info.nodeVersion = CLEAN;
    asked.length = 0;
    const next = w.purchase();
    await w.submit(next);
    assert.equal(w.row(next).state.protocol.stage, 'agreement-anchored', w.row(next).state.protocol.attempts.at(-1)?.reason);
    assert.equal((await w.planOf(next)).nonce, tx.content.nonce + Number(used));
    assert.deepEqual(about(), []);
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [2, 2]);
  });

  test(`case d: an end of ${name} that was saved without the facts is held and frees nothing`, async t => {
    const { w, id, tx, intent, lane, settle, text } = await failedCreate(t, { used });
    await settle();
    for (const key of [intent, lane]) {
      const row = structuredClone(await w.journal.get(key));
      delete row.closing.forks;
      await w.journal.put(key, row);
    }
    w.reopen();
    const saved = await text();
    assert.equal(await endedWrite(w.source, tx), false);
    await w.recheck(id);
    const next = w.purchase();
    await w.submit(next).catch(() => {});
    assert.notEqual(w.row(next).state.protocol.stage, 'agreement-anchored');
    assert.equal(await text(), saved);
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
  });
}

// The key was called for a CREATE, the program stopped, and no signed bytes were kept.
async function calledKey(t) {
  const directory = mkdtempSync(join(tmpdir(), 'saved-key-call-end-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const journal = openDurableWalletJournal({ path: join(directory, 'wallet.sqlite'), mode: 'create' });
  t.after(() => journal.close());
  assert.equal((await approvedWrite(journal, { name: 'first' })).calls, 1);
  const call = await fixture(journal);
  const settle = async () => {
    await assert.rejects(call.retire(), held(/closing block is saved/));
    call.node.head = end;
    return call.retire();
  };
  // Another write of the same wallet at the same number. `asked` names what its own checks ask the node.
  const next = async () => {
    const asked = [], { calls } = await approvedWrite(journal, { onRead: ({ message }) => asked.push(message) });
    return { calls, about: asked.filter(message => !['getLastBlockNumber', 'getAddressNonce', 'getNetworkParameters', 'getNetworkInfo'].includes(message)) };
  };
  return { ...call, settle, next };
}
const PROOF = { numberUsedBy: null, sameLogicalAddress: false };

for (const [label, settlement] of Object.entries(MISSING)) {
  test(`case a: no end of a called key is saved while l2psGate is active and l2psSettlement is ${label}`, async t => {
    const { journal, node, key, retire, next } = await calledKey(t);
    node.forks = { l2psGate: active, referenceBlockRoom10: active, ...(settlement && { l2psSettlement: settlement }) };
    for (const head of [node.head, end, 2 * end]) {
      node.head = head;
      await assert.rejects(retire(), held(/both fork facts/));
      assert.deepEqual((await journal.get(key)).closing, {});
    }
    assert.equal((await next()).calls, 0);
  });
}

test('case a: a fork fact that goes missing between the closing block and the proof leaves the called key held', async t => {
  const { journal, node, key, retire, next } = await calledKey(t);
  await assert.rejects(retire(), held(/closing block is saved/));
  const marked = await journal.get(key);
  node.head = end;
  node.forks = { l2psGate: active, referenceBlockRoom10: active };
  await assert.rejects(retire(), held(/both fork facts/));
  assert.deepEqual(await journal.get(key), marked);
  assert.equal((await next()).calls, 0);
});

test('case b and c: the saved end of a called key names both facts, and the next write asks nothing about it, also on an unknown version', async t => {
  const { journal, node, key, settle, retire, next } = await calledKey(t);
  assert.deepEqual(await settle(), PROOF);
  const saved = await journal.get(key);
  assert.deepEqual(saved.closing.forks, FACTS);
  assert.equal(ownWalletCall(saved, ['stage', 'requestId', 'requestHash', 'nonce', 'hash', 'referenceBlock']), true, 'the wallet still reads its own row');
  for (const { version } of LATER) {
    node.version = version;
    node.reads.length = 0;
    assert.deepEqual(await retire(), PROOF, version);
    assert.deepEqual(node.reads, []);
    assert.deepEqual(await journal.get(key), saved);
  }
  assert.deepEqual(await next(), { calls: 1, about: [] });
});

test('case d: an end of a called key that was saved without the facts is held and frees nothing', async t => {
  const { journal, key, settle, retire, next } = await calledKey(t);
  await settle();
  const row = structuredClone(await journal.get(key));
  delete row.closing.forks;
  await journal.put(key, row);
  await assert.rejects(retire(), held(/both fork facts/));
  assert.deepEqual(await journal.get(key), row);
  assert.equal((await next()).calls, 0);
  assert.deepEqual(await journal.get(key), row);
});
