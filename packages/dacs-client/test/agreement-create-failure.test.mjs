import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementCreateWorldWithDomain as agreementCreateWorld } from './helpers/agreement-create-world.mjs';
import { BLOCK_SECONDS } from './helpers/agreement-create-node.mjs';

const { nativeWalletLaneKey, createEffectHistory } = await import('../src/wallet/effect-history.mjs');
const { keyCallLane, walletLaneKey, walletLane } = await import('../src/wallet/wallet-lane.mjs');
const { recordKeyCalls } = await import('../src/wallet/key-calls.mjs');
const { sha256Hex } = await import('@kynesyslabs/dacs');

const event = 'protocol_wallet_anchor_failed';
const blockHash = 'b'.repeat(64);

// Keep the failure in the block and transaction history, separate from the programs that exist.
async function failedOrder(t, { reviewed = true, used = true, open = false, w = agreementCreateWorld(t) } = {}) {
  const id = w.purchase(), { node } = w;
  node.reviewed = reviewed;
  w.wallet.outcome = 'lost';
  node.hidden = true;
  if (!used) w.wallet.referenceBlock = node.head;
  await w.submit(id);
  if (!open) await w.cancel(id);
  w.reopen();
  node.hidden = false;
  w.wallet.outcome = 'answers';
  const tx = node.created.shift(), { hash, content } = tx;
  const lane = nativeWalletLaneKey(w.source.pins, content.from), intent = 'devnet/native-transfer/' + hash;
  const anchor = walletLaneKey(walletLane({ ...w.source.pins, address: content.from }));
  const proof = { bodies: 0, blocks: 0, status: { state: 'failed', blockNumber: 7 }, used, rule: { activated: true, activationHeight: 0 } };
  if (!used) { node.nonce--; node.head = 18; }
  node.readSpend = ({ message, data }) => {
    if (message === 'getNetworkInfo') return { nodeVersion: reviewed ? { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false } : { version: '1.0.0-rc.33' }, forks: {
      l2psSettlement: { activated: true, activationHeight: 0 },
      referenceBlockRoom10: { activated: true }, nonceIntegrity: { activated: proof.used, activationHeight: 1 }, nonceEnforcement: proof.rule,
      osDenomination: { activationHeight: 0, activated: true, currentHeight: node.head },
      signatureDomain: { activationHeight: null, activated: false, currentHeight: node.head } } };
    if (message === 'getTransactionStatus' && data.hash === hash) return proof.status;
    if (message === 'getTxByHash' && data.hash === hash) {
      const body = { ...structuredClone(tx), status: 'failed', blockNumber: 7 };
      proof.bodies++;
      proof.changeBody?.(body, proof.bodies);
      return body;
    }
    if (message === 'getBlockByNumber' && data.blockNumber === 7) {
      const block = { number: 7, status: 'confirmed', hash: blockHash, validation_data: { chainIdentity: w.source.pins.chainIdentity }, content: {
        previousHash: '6'.padStart(64, '0'), timestamp: BLOCK_SECONDS, ordered_transactions: [hash, ...node.created.map(row => row.hash)] } };
      proof.blocks++;
      proof.changeBlock?.(block, proof.blocks);
      return block;
    }
  };
  return { w, id, proof, tx, lane, intent, anchor };
}

async function nextPurchase(w) {
  const next = w.purchase();
  await w.submit(next);
  const p = w.row(next).state.protocol;
  assert.equal(p.stage, 'agreement-anchored', p.attempts.at(-1)?.reason);
  assert.deepEqual([w.host.questions, w.wallet.requests, w.node.broadcasts], [2, 2, 2]);
  return next;
}

for (const owner of ['foreign', 'own', 'unreadable']) {
  test(`failed Agreement readback checks a listed ${owner} owner after the retained address and restart`, async t => {
    const { w, id, tx, intent } = await failedOrder(t);
    const other = structuredClone(tx);
    other.hash = 'e'.repeat(64);
    other.content.to = other.content.data[1].storageAddress = 'stor-' + 'e'.repeat(40);
    if (owner !== 'own') other.content.from = owner === 'foreign' ? w.seller.address : 'unreadable';
    w.node.created.push(other);
    w.reopen();
    const first = w.node.calls.length;
    await w.recheck(id);
    const reads = w.node.calls.slice(first);
    assert.ok(reads.indexOf('storage-program') >= 0);
    assert.ok(reads.indexOf('searchStoragePrograms') > reads.indexOf('storage-program'));
    assert.ok(reads.lastIndexOf('storage-program') > reads.indexOf('searchStoragePrograms'));
    await w.recheck(id);
    assert.equal(w.events(id, event).length, owner === 'foreign' ? 1 : 0);
    assert.equal((await w.journal.get(intent)).stage, owner === 'foreign' ? 'failed' : 'broadcast-started');
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
  });
}

test('a cancelled purchase records its failed CREATE once and the next purchase submits its own Agreement', async t => {
  const { w, id, tx, intent, lane, proof } = await failedOrder(t);
  await w.recheck(id);
  await w.recheck(id);
  const next = await nextPurchase(w);
  assert.equal((await w.planOf(next)).nonce, tx.content.nonce + 1);
  assert.equal(w.row(id).status, 'cancelled');
  assert.equal(w.row(id).state.protocol.walletAnchorReceipt, undefined);
  assert.equal(w.events(id, event).length, 1);
  assert.equal((await w.planOf(id)).stage, 'failed');
  assert.deepEqual((await w.journal.get(intent)).signedTransaction, tx);
  assert.equal((await w.journal.get(intent)).failure.usedByFailure, true);
  assert.notEqual((await w.journal.get(lane)).hash, tx.hash);
  assert.ok(proof.bodies >= 2 && proof.blocks >= 2);
});

test('a proven failed CREATE ends an open claim without a second approval or handoff', async t => {
  const { w, id } = await failedOrder(t, { open: true });
  assert.equal((await w.recheck(id)).status, 'agreement_rejected');
  await w.recheck(id);
  assert.equal(w.events(id, event).length, 1);
  assert.deepEqual([w.host.questions, w.wallet.requests, w.node.broadcasts], [1, 1, 1]);
});

for (const [name, change] of [
  ['an unreadable block', ({ proof }) => { proof.changeBlock = () => { throw new Error('unavailable'); }; }],
  ['a failure status without a block', ({ proof }) => { delete proof.status.blockNumber; }],
  ['a block missing the hash', ({ proof }) => { proof.changeBlock = block => { block.content.ordered_transactions = []; }; }],
  ['a changed second block', ({ proof }) => { proof.changeBlock = (block, n) => { if (n > 1) block.hash = 'c'.repeat(64); }; }],
  ['a changed second transaction', ({ proof }) => { proof.changeBody = (body, n) => { if (n > 1) body.content.timestamp++; }; }],
  ['a different transaction hash', ({ proof }) => { proof.changeBody = body => { body.hash = 'f'.repeat(64); }; }],
  ['an unproven use of the number', ({ proof }) => { proof.used = false; }],
  ['a node without the rule for hashes that stand in a block', ({ proof }) => { proof.rule = undefined; }],
  ['a node with that rule from a later block on', ({ proof }) => { proof.rule.activationHeight = 8; }],
  ['a status that only says included', ({ proof }) => { proof.status.state = 'included'; }],
  ['a program at the signed address', ({ w, tx }) => { w.node.created.push({ ...tx, hash: 'd'.repeat(64) }); }],
  ['an Agreement under the same name at another address', ({ w, tx }) => {
    w.node.created.push({ ...tx, hash: 'd'.repeat(64), content: { ...tx.content, to: 'stor-' + 'e'.repeat(40) } });
  }],
  ['another signed write at this number', async ({ w, tx, lane }) => {
    const other = w.signCreate(tx.content, { change: content => { content.timestamp++; } });
    const bytes = Buffer.from(JSON.stringify(other));
    await createEffectHistory({ journal: w.journal }).append({ lane, operationId: 'TEST-other', kind: 'create',
      paidWrite: true, debitOs: '0', pinVersion: w.source.pins.pinVersion, artifactHash: sha256Hex(bytes),
      passId: 'p1', state: 'signed', bytes: bytes.toString('base64') });
  }],
]) {
  test(name + ' holds the claimed Agreement and wallet', async t => {
    const request = await failedOrder(t), { w, id, lane, intent } = request;
    await change(request);
    await w.recheck(id);
    assert.deepEqual(w.events(id, event), []);
    for (const key of [lane, intent]) assert.equal((await w.journal.get(key)).stage, 'broadcast-started');
    const next = w.purchase();
    await w.submit(next);
    assert.match(w.row(next).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
  });
}

for (const missing of [[], ['contentJson'], ['contentJson', 'nonce'], ['contentJson', 'referenceBlock'], ['contentJson', 'nonce', 'referenceBlock']]) test(`an unused number needs the closing window and releases the matching key call for the next order${missing.length ? `, saved without ${missing.join(' and ')}` : ''}`, async t => {
  const { w, id, tx, intent } = await failedOrder(t, { used: false });
  const { from, to, nonce, reference_block: referenceBlock } = tx.content;
  const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: from, nativeAddress: to }));
  const [{ requestHash }] = w.events(id, 'protocol_wallet_anchor_claimed');
  const call = { stage: 'key-called', requestId: 'request', requestHash, hash: tx.hash, nonce, referenceBlock, contentJson: JSON.stringify(tx.content) };
  for (const name of missing) delete call[name];
  await w.journal.put(key, call);
  await w.recheck(id);
  assert.equal((await w.journal.get(intent)).closing.block.number, 18);
  w.reopen();
  w.node.head = 33;
  await w.recheck(id);
  assert.deepEqual(w.events(id, event), []);
  w.node.head = 34;
  await w.recheck(id);
  assert.equal((await w.journal.get(intent)).failure.usedByFailure, false);
  assert.equal((await w.journal.get(key)).closing.proof.numberUsedBy, null);
  const next = await nextPurchase(w);
  assert.equal((await w.planOf(next)).nonce, nonce);
});

const BUILD = '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a';
const FORKS = { l2psSettlement: 0, referenceBlockRoom10: true };

test('a failed CREATE that used its number keeps the node build of that reading', async t => {
  const { w, id, intent } = await failedOrder(t);
  await w.recheck(id);
  assert.deepEqual((await w.journal.get(intent)).closing, { build: BUILD, block: null, forks: FORKS });
  assert.equal(w.events(id, event).length, 1);
});

for (const [kept, settles] of [['no end', true], ['the same end', true], ['an end without a build', false], ['an end on another build', false]]) {
  test(`a failed CREATE at an unused number ${settles ? 'settles' : 'stays held'} when its key call has ${kept}`, async t => {
    const { provedCreateEnd } = await import('../src/wallet/create-end.mjs');
    const { w, id, tx, intent } = await failedOrder(t, { used: false });
    const { from, to, nonce, reference_block: referenceBlock } = tx.content;
    const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: from, nativeAddress: to }));
    const [{ requestHash }] = w.events(id, 'protocol_wallet_anchor_claimed');
    const call = { stage: 'key-called', requestId: 'request', requestHash, hash: tx.hash, nonce, referenceBlock, contentJson: JSON.stringify(tx.content) };
    await w.journal.put(key, call);
    await w.recheck(id);
    w.node.head = 33;
    await w.recheck(id);
    assert.deepEqual([(await w.journal.get(intent)).stage, await w.journal.get(key)], ['broadcast-started', call]);
    // The stop falls between the saved decision and the end of its key call.
    let image;
    w.onPut = (name, row) => { if (name === key && row.closing) image ??= w.image(); };
    w.node.head = 34;
    await w.recheck(id);
    w.onPut = undefined;
    assert.ok(image);
    w.reopen(image);
    const decided = await w.journal.get(intent), { block } = decided.closing, end = { build: BUILD, block, proof: { numberUsedBy: null, sameLogicalAddress: false }, forks: FORKS };
    assert.deepEqual([decided.stage, await w.journal.get(key)], ['failed', call]);
    const saved = { 'the same end': end, 'an end without a build': { block, proof: end.proof, forks: FORKS }, 'an end on another build': { ...end, build: '0.9.8' } }[kept];
    if (saved) await w.journal.put(key, { ...call, closing: saved });
    await w.recheck(id);
    const row = await w.journal.get(key);
    assert.deepEqual([row.closing, provedCreateEnd(row), w.events(id, event).length], [saved ?? end, settles, Number(settles)]);
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
  });
}

for (const stop of ['lane', 'anchor', 'plan', 'purchase']) {
  test('a stop before saving the ' + stop + ' finishes the failed CREATE once on recheck', async t => {
    const { w, id, lane, intent, anchor } = await failedOrder(t);
    const plan = 'sr2/adapter/' + (await w.planOf(id)).planId;
    let releases = 0, image;
    w.onPut = key => {
      if (key === intent) releases++;
      if (key === ({ lane, anchor, plan })[stop] && releases && !image) image = w.image();
    };
    if (stop === 'purchase') w.rows = rows => {
      if (!image && rows.some(([key, row]) => key === plan && row.stage === 'failed')) image = w.image();
      return rows;
    };
    await w.recheck(id);
    assert.ok(image);
    w.reopen(image);
    await w.recheck(id);
    await w.recheck(id);
    assert.equal(releases, 1);
    assert.equal(w.events(id, event).length, 1);
    await nextPurchase(w);
  });
}

function otherCall(w) {
  return walletLaneKey(keyCallLane({ ...w.source.pins, address: w.buyer.address, nativeAddress: 'stor-' + 'a'.repeat(40) }));
}

test('a legacy call holds the next CREATE and not the end of another CREATE that fails', async t => {
  const { w, id } = await failedOrder(t);
  const old = { stage: 'key-called', hash: '1'.repeat(64), requestHash: '2'.repeat(64), requestId: 'old', referenceBlock: 3 };
  await w.journal.put(otherCall(w), old);
  await w.recheck(id);
  assert.equal((await w.planOf(id)).stage, 'failed');
  assert.deepEqual(await w.journal.get(otherCall(w)), old);
  const next = w.purchase();
  await w.submit(next);
  assert.match(w.row(next).state.protocol.attempts.at(-1).reason, /create-handoff-blocked/);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
});

test('an unnumbered call at another destination holds a failed CREATE whose number would be reusable', async t => {
  const { w, id, intent } = await failedOrder(t, { used: false });
  await w.recheck(id);
  const old = { stage: 'key-called', hash: '1'.repeat(64), requestHash: '2'.repeat(64), requestId: 'old', referenceBlock: 3 };
  await w.journal.put(otherCall(w), old);
  w.node.head = 34;
  await w.recheck(id);
  assert.deepEqual(w.events(id, event), []);
  assert.equal((await w.journal.get(intent)).stage, 'broadcast-started');
  assert.deepEqual(await w.journal.get(otherCall(w)), old);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
});

async function vacantNumber(t) {
  const first = await failedOrder(t, { used: false });
  const { w, id } = first;
  await w.recheck(id);
  w.node.head = 34;
  await w.recheck(id);
  assert.equal((await w.planOf(id)).stage, 'failed');
  w.reopen();
  return first;
}

async function submitOnce(w, nonce) {
  const { requests } = w.wallet, { broadcasts } = w.node, { questions } = w.host;
  const id = w.purchase();
  await w.submit(id);
  assert.equal(w.row(id).state.protocol.stage, 'agreement-anchored', w.row(id).state.protocol.attempts.at(-1)?.reason);
  assert.equal((await w.planOf(id)).nonce, nonce);
  assert.deepEqual([w.host.questions - questions, w.wallet.requests - requests, w.node.broadcasts - broadcasts], [1, 1, 1]);
  return id;
}

test('two failed CREATEs can end at the same number before the next purchase signs once', async t => {
  const { w, tx } = await vacantNumber(t);
  const second = await failedOrder(t, { w });
  assert.equal(second.tx.content.nonce, tx.content.nonce);
  await w.recheck(second.id);
  assert.equal((await w.planOf(second.id)).stage, 'failed');
  await submitOnce(w, tx.content.nonce + 1);
});

test('a refusal before signing leaves the proven unused number for the next purchase', async t => {
  const { w, tx } = await vacantNumber(t);
  const id = w.purchase();
  w.host.permit = {};
  recordKeyCalls(w.host.permit, { called: new Set(), closed: new Set() });
  w.wallet.outcome = 'refuses';
  await w.submit(id);
  assert.equal((await w.planOf(id)).stage, 'denied-unsigned');
  assert.equal(w.node.broadcasts, 1);
  delete w.host.permit;
  w.wallet.outcome = 'answers';
  await submitOnce(w, tx.content.nonce);
});

test('the passive reader finds the executed CREATE at a reused number after a lost answer', async t => {
  const { w, tx } = await vacantNumber(t);
  const id = w.purchase();
  w.node.hidden = true;
  w.wallet.outcome = 'lost';
  await w.submit(id);
  w.node.hidden = false;
  w.wallet.outcome = 'answers';
  assert.deepEqual(await w.protocol.readClaimedCreate(w.row(id)), { txHash: w.node.created[0].hash, nonce: tx.content.nonce });
  await w.recheck(id);
  assert.equal(w.node.broadcasts, 2);
  await submitOnce(w, tx.content.nonce + 1);
});

function otherKeyRow(tx) {
  const content = { ...tx.content, to: 'stor-' + 'a'.repeat(40), reference_block: 3 };
  const contentJson = JSON.stringify(content);
  return { stage: 'key-called', requestId: 'earlier', requestHash: '2'.repeat(64), nonce: content.nonce,
    contentJson, hash: sha256Hex(contentJson), referenceBlock: 3,
    closing: { build: BUILD, block: { number: 18, hash: 'c'.repeat(64) }, proof: { numberUsedBy: null, sameLogicalAddress: false }, forks: FORKS } };
}

test('a retired key call leaves its number available for failure proof and the next purchase', async t => {
  const { w, id, tx } = await failedOrder(t);
  const call = otherKeyRow(tx);
  await w.journal.put(otherCall(w), call);
  await w.recheck(id);
  assert.equal((await w.planOf(id)).stage, 'failed');
  assert.deepEqual(await w.journal.get(otherCall(w)), call);
  await nextPurchase(w);
});

test('an incomplete end in either journal keeps the next failed CREATE held until the proof is complete', async t => {
  const { w, intent, tx } = await vacantNumber(t);
  const second = await failedOrder(t, { w });
  const saved = await w.journal.get(intent), call = otherKeyRow(tx);
  const checkHeld = async () => {
    await w.recheck(second.id);
    assert.deepEqual(w.events(second.id, event), []);
    assert.equal((await w.planOf(second.id)).stage, 'authorization-issued');
  };
  await w.journal.put(intent, { ...saved, closing: { block: null } });
  await checkHeld();
  await w.journal.put(intent, saved);
  await w.journal.put(otherCall(w), { ...call, closing: { block: call.closing.block } });
  await checkHeld();
  await w.journal.put(otherCall(w), call);
  await w.recheck(second.id);
  assert.equal((await w.planOf(second.id)).stage, 'failed');
  await submitOnce(w, tx.content.nonce + 1);
});

test('a failed stage without the closing proof holds the native number until the exact decision is restored', async t => {
  const { w, lane, intent, tx } = await vacantNumber(t);
  const proof = await w.journal.get(intent), address = tx.content.from;
  const pending = async () => (await w.source.binding({ phase: 'bind', address })).pending;
  const partial = { ...proof, closing: { block: null } };
  for (const key of [lane, intent]) await w.journal.put(key, partial);
  assert.deepEqual(await pending(), { hash: tx.hash, nonce: tx.content.nonce, stage: 'failed' });
  for (const key of [lane, intent]) await w.journal.put(key, proof);
  assert.equal(await pending(), null);
});

test('the purchase saves the failed block, seller payment outcome and next step in one rejected attempt', async t => {
  const { w, id } = await failedOrder(t, { open: true });
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs?wallet-flow');
  const before = w.row(id).state.protocol.attempts.length;
  await w.recheck(id);
  w.reopen();
  const saved = w.row(id), { next, lastAttempt } = protocolView(saved);
  assert.equal(saved.status, 'agreement_rejected');
  assert.equal(lastAttempt.outcome, 'rejected');
  assert.equal(lastAttempt.step, 'agreement');
  for (const text of [next, lastAttempt.reason]) {
    assert.match(text, /Agreement CREATE failed in block 7/);
    assert.match(text, /nothing was paid to the seller/i);
    assert.match(text, /prepare a new purchase/i);
  }
  await w.recheck(id);
  assert.equal(w.row(id).state.protocol.attempts.length, before + 1);
  assert.deepEqual(protocolView(w.row(id)).lastAttempt, lastAttempt);
  assert.equal(w.events(id, event).length, 1);
});

for (const used of [true, false]) {
  test('a saved failure finishes its anchor and plan beside a newer payment at ' + (used ? 'the next number' : 'the same number'), async t => {
    const { w, id, tx, intent, lane, anchor } = await failedOrder(t, { used, open: true });
    if (!used) {
      await w.recheck(id);
      w.node.head = 34;
    }
    let image;
    w.onPut = key => { if (!image && key === anchor) image = w.image(); };
    await w.recheck(id);
    assert.ok(image);
    w.reopen(image);
    const saved = await w.journal.get(intent);
    assert.equal(saved.stage, 'failed');
    assert.equal((await w.journal.get(lane)).stage, 'failed');
    assert.equal((await w.planOf(id)).stage, 'authorization-issued');
    const { from, nonce } = tx.content;
    const content = { type: 'native', from, to: '0x' + '3'.repeat(64), nonce: nonce + Number(used) };
    const hash = sha256Hex(JSON.stringify(content)), payment = 'devnet/native-transfer/' + hash;
    const newer = { stage: 'broadcast-started', hash, nonce: content.nonce, networkBinding: saved.networkBinding, signedTransaction: { content, hash } };
    for (const key of [lane, payment]) await w.journal.put(key, newer);
    const writes = [];
    w.onPut = key => writes.push(key);
    await w.recheck(id);
    await w.recheck(id);
    assert.equal(w.row(id).status, 'agreement_rejected');
    assert.deepEqual((await w.journal.get(anchor)).failure, saved.failure);
    assert.equal((await w.planOf(id)).stage, 'failed');
    assert.deepEqual(await w.journal.get(intent), saved);
    assert.equal(w.events(id, event).length, 1);
    for (const key of [lane, payment]) {
      assert.deepEqual(await w.journal.get(key), newer);
      assert.equal(writes.includes(key), false);
    }
    assert.deepEqual([w.host.questions, w.wallet.requests, w.node.broadcasts], [1, 1, 1]);
  });
}

test('the unused number stays held when the final block check changes under its number lock', async t => {
  const { w, id, proof, tx, intent } = await failedOrder(t, { used: false });
  await w.recheck(id);
  const mark = await w.journal.get(intent);
  assert.equal(mark.closing.block.number, 18);
  const { network, chainIdentity, from, nonce } = tx.content;
  const numberKey = JSON.stringify([network, chainIdentity, from, nonce]);
  const lock = w.journal.withWalletLock;
  let held = false, checks = 0, savedUnderLock = false;
  w.journal.withWalletLock = (key, work) => lock(key, key !== numberKey ? work : async () => {
    held = true;
    try { return await work(); } finally { held = false; }
  });
  w.onPut = (key, row) => { if (key === intent && row.stage === 'failed') savedUnderLock = held; };
  // First observation, closing window proof, then the check immediately before saving.
  proof.changeBlock = block => { if (held && ++checks === 3) block.hash = 'c'.repeat(64); };
  w.node.head = 34;
  await w.recheck(id);
  assert.equal(checks, 3);
  assert.deepEqual(await w.journal.get(intent), mark);
  assert.deepEqual(w.events(id, event), []);
  await w.recheck(id);
  assert.equal(savedUnderLock, true);
  assert.equal((await w.planOf(id)).stage, 'failed');
  const next = await nextPurchase(w);
  assert.deepEqual(await w.reachGuard(next), { offered: 'offered', guard: 'broadcast-accepted', issued: true });
});

test('the final failed block must come from the same connection', async t => {
  const { w, id, proof, intent } = await failedOrder(t);
  proof.changeBlock = (_block, n) => { if (n === 2) w.connectionId = 'TEST-second-connection'; };
  await w.recheck(id);
  assert.equal(proof.blocks, 2);
  assert.equal((await w.journal.get(intent)).stage, 'broadcast-started');
  assert.deepEqual(w.events(id, event), []);
  delete w.connectionId;
  await w.recheck(id);
  assert.equal((await w.planOf(id)).stage, 'failed');
});

test('a later account number changes nothing: the claim is held until its own failure is proven, and the buyer can see why', async t => {
  const { w, id, intent, proof } = await failedOrder(t, { open: true });
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs?wallet-flow');
  w.node.nonce++;
  proof.rule.activated = false;
  await w.recheck(id);
  const { next } = protocolView(w.row(id));
  assert.match(next, /failure is proven/);
  assert.match(next, /never applies a hash of a confirmed block again.*wallet stays held/);
  assert.equal((await w.journal.get(intent)).stage, 'broadcast-started');
  assert.deepEqual(w.events(id, event), []);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
  proof.rule.activated = true;
  await w.recheck(id);
  assert.equal((await w.journal.get(intent)).failure.usedByFailure, true);
  assert.equal(w.events(id, event).length, 1);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
});

test('ordinary readback checks the saved failed block again without changing the decision', async t => {
  const { w, id, tx, intent, proof } = await failedOrder(t);
  await w.recheck(id);
  const saved = await w.journal.get(intent), before = proof.blocks;
  const read = () => w.source.binding({ phase: 'readback', address: tx.content.from, hash: tx.hash });
  assert.equal((await read()).disposition, 'failed');
  assert.equal(proof.blocks, before + 1);
  proof.changeBlock = block => { block.hash = 'c'.repeat(64); };
  assert.equal((await read()).disposition, 'pending');
  assert.deepEqual(await w.journal.get(intent), saved);
  assert.equal(w.events(id, event).length, 1);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
});

test('the failure proof checks status before the body, the address before saving and competing intents without history', async t => {
  const { w, id, proof, tx } = await failedOrder(t);
  delete proof.status.blockNumber;
  await w.recheck(id);
  assert.equal(proof.bodies, 0);
  assert.deepEqual(w.events(id, event), []);
  proof.status.blockNumber = 7;
  const other = w.signCreate(tx.content, { change: content => { content.timestamp++; } });
  const key = 'devnet/native-transfer/' + other.hash;
  const record = { hash: other.hash, nonce: other.content.nonce, signedTransaction: other, stage: 'broadcast-started' };
  w.rows = rows => [...rows, [key, record]];
  await w.recheck(id);
  assert.equal(proof.bodies, 0);
  assert.deepEqual(w.events(id, event), []);
  w.rows = undefined;
  const differentName = structuredClone(tx);
  differentName.hash = 'd'.repeat(64);
  differentName.content.data[1].programName = 'another-program';
  proof.changeBlock = () => { w.node.created.push(differentName); };
  await w.recheck(id);
  assert.equal(proof.blocks, 1);
  assert.deepEqual(w.events(id, event), []);
  w.node.created.length = 0;
  proof.changeBlock = undefined;
  await w.recheck(id);
  assert.equal((await w.planOf(id)).stage, 'failed');
});

const { inTransaction } = await import('./helpers/sqlite-engine-floor.mjs');
const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('../src/wallet/storage-write-fate.mjs');
const signedHold = { code: 'agreement_handoff_issued' };
const proofWindow = EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;

async function unansweredCreate(t) {
  const host = { state: 'own-wallet', reads: [] };
  const w = agreementCreateWorld(t, { readAgreementDelivery({ accountId, operationId }) {
    host.reads.push([accountId, operationId, inTransaction(w.db)]);
    return { operationId, complete: true, delivery: { state: host.state, requestHash: host.requestHash } };
  } });
  const stopped = await failedOrder(t, { used: false, w });
  const { id, tx } = stopped, { from, to, nonce, reference_block: referenceBlock } = tx.content;
  w.node.readSpend = undefined;
  w.node.searched = true;
  w.node.head = referenceBlock;
  const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: from, nativeAddress: to }));
  const [{ requestHash }] = w.events(id, 'protocol_wallet_anchor_claimed');
  host.requestHash = requestHash;
  await w.journal.put(key, { stage: 'key-called', requestId: 'request', requestHash, hash: tx.hash, nonce, referenceBlock,
    contentJson: JSON.stringify(tx.content) });
  const plan = await w.planOf(id);
  const events = () => w.events(id, 'protocol_wallet_anchor_not_issued');
  return { ...stopped, host, plan, events };
}

test('own-wallet holds an unanswered signed CREATE through the full closing window and reuses the unused number once', async t => {
  const { w, id, plan, host, intent, anchor, events } = await unansweredCreate(t);
  await assert.rejects(w.retire(id), signedHold);
  assert.equal((await w.journal.get(intent)).closing, undefined);
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  await assert.rejects(w.retire(id), signedHold);
  assert.equal((await w.journal.get(intent)).closing.block.number, w.node.head);
  w.reopen();
  w.node.head += proofWindow - 1;
  await assert.rejects(w.retire(id), signedHold);
  assert.deepEqual([await w.planOf(id), events(), w.wallet.requests, w.node.broadcasts], [plan, [], 1, 1]);
  w.node.head++;
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.equal((await w.planOf(id)).retirement.proof.neverExecuted, true);
  assert.equal(await w.journal.get(anchor), null);
  assert.deepEqual(events().map(e => e.reason), ['key-call-ended']);
  assert.ok(host.reads.length > 0);
  assert.deepEqual(host.reads, Array(host.reads.length).fill([w.accountId, id, true]));
  const next = await nextPurchase(w);
  assert.equal((await w.planOf(next)).nonce, plan.nonce);
});

test('own-wallet directs an included signed CREATE to settlement and keeps the plan', async t => {
  const { w, id, tx, plan, events } = await unansweredCreate(t);
  w.node.created.push(tx);
  w.node.nonce = plan.nonce;
  await assert.rejects(w.retire(id), { ...signedHold, message: /settleRetainedAgreement/ });
  assert.deepEqual([await w.planOf(id), events(), w.wallet.requests, w.node.broadcasts], [plan, [], 1, 1]);
});

for (const part of ['mark', 'block', 'proof']) {
  for (const side of ['intent', 'lane']) {
    test(`own-wallet checks delivery before the ${side} ${part} save across restart`, async t => {
      const stopped = await unansweredCreate(t), { w, id, plan, host, events } = stopped;
      w.node.head += EXECUTION_WINDOW_BLOCKS;
      if (part === 'proof') {
        await assert.rejects(w.retire(id), signedHold);
        w.node.head += proofWindow;
      }
      const target = stopped[side], before = await w.journal.get(target);
      let hit = false;
      w.onPut = (key, value) => {
        if (key !== target || !value?.closing) return;
        const saving = value.failure?.nonceFence !== undefined ? 'proof' : value.closing.block ? 'block' : 'mark';
        if (saving === part) { hit = true; throw new Error('TEST stop'); }
      };
      await assert.rejects(w.retire(id));
      assert.equal(hit, true);
      w.onPut = undefined;
      w.reopen();
      host.state = 'issued';
      const rows = await w.journal.entries();
      await assert.rejects(w.retire(id), signedHold);
      assert.deepEqual(await w.journal.entries(), rows);
      assert.deepEqual([await w.planOf(id), events()], [plan, []]);
      if (part !== 'block') assert.deepEqual(await w.journal.get(target), before);
      host.state = 'own-wallet';
      if (part !== 'proof') {
        await assert.rejects(w.retire(id), signedHold);
        w.node.head += proofWindow;
      }
      assert.deepEqual(await w.retire(id), { retired: true });
      assert.deepEqual([events().length, w.wallet.requests, w.node.broadcasts], [1, 1, 1]);
    });
  }
}

test('own-wallet rechecks delivery between closing saves and in the purchase transaction', async t => {
  const { w, id, plan, host, intent, lane, anchor, events } = await unansweredCreate(t);
  w.node.head += EXECUTION_WINDOW_BLOCKS;
  const changeAfter = target => { w.onPut = key => { if (key === target) host.state = 'claimed'; }; };
  changeAfter(lane);
  await assert.rejects(w.retire(id), signedHold);
  assert.deepEqual((await w.journal.get(intent)).closing, { block: null });
  host.state = 'own-wallet';
  w.onPut = undefined;
  await assert.rejects(w.retire(id), signedHold);
  w.node.head += proofWindow;
  changeAfter(intent);
  await assert.rejects(w.retire(id), signedHold);
  assert.equal((await w.journal.get(intent)).stage, 'failed');
  assert.equal((await w.journal.get(lane)).stage, 'broadcast-started');
  host.state = 'own-wallet';
  changeAfter(lane);
  await assert.rejects(w.retire(id), signedHold);
  assert.equal((await w.journal.get(lane)).stage, 'failed');
  assert.ok(await w.journal.get(anchor));
  assert.deepEqual([events(), await w.planOf(id)], [[], plan]);
  w.reopen();
  host.state = 'own-wallet';
  for (const target of [anchor, 'sr2/adapter/' + plan.planId]) {
    let hit = false;
    w.onPut = key => { if (key === target) { hit = true; throw new Error('TEST stop'); } };
    await assert.rejects(w.retire(id));
    assert.deepEqual([hit, events().length, await w.planOf(id)], [true, 1, plan]);
    w.reopen();
    w.onPut = undefined;
    host.state = 'fetched';
    await assert.rejects(w.retire(id), signedHold);
    assert.deepEqual(await w.planOf(id), plan);
    host.state = 'own-wallet';
  }
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.equal(events().length, 1);
});

test('a cleared null anchor or lane row is skipped in matchingCalls while other unreadable rows hold', async t => {
  const { releaseFailedAgreement } = await import('../src/wallet/failed-agreement-create.mjs');
  const { logicalToStorageProgramName } = await import('@kynesyslabs/dacs');
  const { nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
  const { keyCallLane, walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
  const { w, tx, plan, pins, row, requestHash } = await (() => {
    const base = {
      wallet: { address: '0x' + '1'.repeat(64) },
      pins: { network: 'testnet', chainIdentity: 'f'.repeat(64), pinVersion: 'v1', endpoint: 'https://rpc.invalid/' },
    };
    const logicalAddress = 'dacs3:agreement:01M5YKPJG0248H248H248H248H';
    const programName = logicalToStorageProgramName(logicalAddress);
    const nativeAddress = 'stor-' + '1'.repeat(40);
    const content = {
      type: 'storageProgram', from: base.wallet.address, to: nativeAddress, nonce: 7, reference_block: 10,
      network: base.pins.network, chainIdentity: base.pins.chainIdentity,
      data: [0, { storageAddress: nativeAddress, programName, data: { jobId: '01M5YKPJG0248H248H248H248H' },
        metadata: { artifactKind: 'Agreement', logicalAddress, networkBinding: base.pins } }],
    };
    const contentJson = JSON.stringify(content), hash = sha256Hex(contentJson);
    const signedTx = { hash, content, signature: { type: 'ed25519', data: '0'.repeat(128) } };
    const makeStore = () => {
      const m = new Map();
      return { m, get: async k => m.get(k), put: async (k, v) => m.set(k, v), entries: async () => [...m.entries()], withWalletLock: async (_k, fn) => fn() };
    };
    const wj = makeStore(), tj = makeStore();
    return {
      w: { wj, tj }, tx: signedTx, pins: base.pins, requestHash: '1'.repeat(64),
      plan: { owner: base.wallet.address, logicalAddress, programName, nativeAddress, nonce: 7, authorizedTransaction: signedTx },
      row: { stage: 'broadcast-started', hash, nonce: 7, signedTransaction: signedTx, networkBinding: base.pins, contentJson },
    };
  })();
  const from = plan.owner;
  const anchor = walletLane({ ...pins, address: from });
  const scopedAnchor = walletLaneKey(anchor);
  const lane = nativeWalletLaneKey(pins, from);
  const key = walletLaneKey(keyCallLane({ ...pins, address: from, nativeAddress: plan.nativeAddress }));
  const run = async () => {
    let reached = false;
    await releaseFailedAgreement({ plan, journal: w.wj, requestHash }, {
      journal: w.tj, pins, row, latest: row, binding: { ...pins, connectionId: 'c1' },
      context: async () => ({ connectionId: 'c1' }), recover: async () => ({ connectionId: 'c1' }),
      node: async () => { reached = true; throw new Error('stop'); },
      readStatus: async () => { reached = true; throw new Error('stop'); },
      failedInBlock: () => false, verifiedInclusion: () => false, failedStorageWrite: async () => ({}),
      closeUnrun: async () => null, saveIntent: async () => {}, saveLane: async () => {},
      fetchImpl: async () => new Response('{}', { status: 404 }), timeoutMs: 1000,
    }).catch(e => { if (e.message !== 'stop') throw e; });
    return reached;
  };
  await w.tj.put('devnet/native-transfer/' + tx.hash, row);
  await w.tj.put(lane, row);
  await w.wj.put(key, { stage: 'key-called', requestHash, requestId: 'r1', hash: tx.hash, nonce: 7, referenceBlock: 10, contentJson: row.contentJson });
  await w.wj.put(scopedAnchor, null);
  assert.equal(await run(), true, 'vacated null anchor row is skipped');
  await w.wj.put(anchor, null);
  assert.equal(await run(), true, 'unscoped null anchor row is skipped');
  for (const [badKey, badVal] of [
    [scopedAnchor, {}], [scopedAnchor, undefined], [scopedAnchor, { signedTransaction: null }],
    ['devnet/native-transfer/' + '0'.repeat(64), null],
  ]) {
    await w.wj.put(badKey, badVal);
    await assert.rejects(run(), /unproven/, `${badKey}:${String(badVal)}`);
    w.wj.m.delete(badKey);
    await w.wj.put(scopedAnchor, null);
  }
  assert.ok(t);
});

test('endedCall and createNonceRefusal accept a key-called row without contentJson only when the failed intent proves it', async () => {
  const { endedCall, provedCreateEnd } = await import('../src/wallet/create-end.mjs');
  const { createNonceRefusal } = await import('../src/wallet/key-calls.mjs');
  const pins = { network: 'testnet', chainIdentity: 'ci-1', pinVersion: 'v1' };
  const from = '0x' + 'a'.repeat(64), to = 'stor-' + '1'.repeat(40), nonce = 7;
  const content = {
    type: 'storageProgram', from, to, nonce, reference_block: 10,
    network: pins.network, chainIdentity: pins.chainIdentity,
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName: 'p',
      metadata: { artifactKind: 'Agreement', logicalAddress: 'dacs3:agreement:j1' } }],
  };
  const contentJson = JSON.stringify(content), hash = sha256Hex(contentJson);
  const signedTransaction = { hash, content, signature: { type: 'ed25519', data: '0'.repeat(128) } };
  const intent = {
    stage: 'failed', hash, nonce, networkBinding: pins, signedTransaction,
    failure: { blockNumber: 12, blockHash, nonceFence: nonce - 1, usedByFailure: true },
    closing: { block: null, forks: FORKS },
  };
  assert.equal(provedCreateEnd(intent, pins), true);
  const legacy = { stage: 'key-called', requestId: 'r1', requestHash: 'c'.repeat(64), hash, nonce, referenceBlock: 10 };
  assert.equal(endedCall(legacy, intent, pins), true);
  assert.equal(endedCall({ ...legacy, contentJson }, intent, pins), true);
  for (const bad of [
    { ...legacy, contentJson: null },
    { ...legacy, contentJson: undefined },
    { ...legacy, contentJson: '{}' },
    { ...legacy, hash: 'd'.repeat(64) },
    { ...legacy, nonce: nonce + 1 },
  ]) assert.equal(endedCall(bad, intent, pins), false);
  assert.equal(endedCall(legacy, null, pins), false);
  assert.equal(endedCall(legacy, { ...intent, networkBinding: { ...pins, pinVersion: 'v2' } }, pins), false);

  const key = walletLaneKey(keyCallLane({ ...pins, address: from, nativeAddress: to }));
  const makeStore = entries => ({ entries: async () => entries, get: async k => entries.find(([ek]) => ek === k)?.[1] });
  const intents = makeStore([['devnet/native-transfer/' + hash, intent]]);
  const next = { from, nonce, to: 'stor-' + '2'.repeat(40) };
  assert.equal(await createNonceRefusal(makeStore([[key, legacy]]), intents, pins, next), undefined);
  assert.equal((await createNonceRefusal(makeStore([[key, { ...legacy, contentJson: null }]]), intents, pins, next))?.code, 'create_number_held');
  assert.equal((await createNonceRefusal(makeStore([[key, legacy]]), makeStore([]), pins, next))?.code, 'create_number_held');
});

test('the absence check stays on the connection that confirmed the failed CREATE', async t => {
  const { releaseFailedAgreement } = await import('../src/wallet/failed-agreement-create.mjs');
  const { w, id, tx, intent, proof } = await failedOrder(t);
  const plan = { ...await w.planOf(id), authorizedTransaction: tx };
  const row = await w.journal.get(intent), { journal, node } = w, { pins } = w.source;
  const binding = { ...pins, connectionId: 'original' };
  const reads = [];
  let listed = false;
  await assert.rejects(releaseFailedAgreement({ plan, journal }, {
    journal, pins, row, latest: row, binding, recover: async () => binding,
    context: async () => listed ? { ...binding, connectionId: 'changed' } : binding,
    readStatus: async () => proof.status, failedInBlock: () => true,
    failedStorageWrite: async (_hash, _row, _binding, _status, _body, _kept, observe) => {
      observe({ hash: blockHash });
      return { disposition: 'failed' };
    },
    node: async (message, data) => {
      reads.push(message);
      if (message === 'searchStoragePrograms') { listed = true; return []; }
      return node.readSpend({ message, data });
    },
    checkRoute: async () => binding.connectionId,
    fetchImpl: node.fetch, timeoutMs: 1000, saveIntent: () => assert.fail('intent save'), saveLane: () => assert.fail('lane save'),
  }), /unproven/);
  assert.deepEqual(reads, ['getTxByHash', 'getNetworkInfo', 'searchStoragePrograms']);
  assert.deepEqual(await journal.get(intent), row);
});

test('a failed CREATE is not released when the route check answers with another connection', async t => {
  const { releaseFailedAgreement } = await import('../src/wallet/failed-agreement-create.mjs');
  const { w, id, tx, intent, proof } = await failedOrder(t);
  const plan = { ...await w.planOf(id), authorizedTransaction: tx };
  const row = await w.journal.get(intent), { journal, node } = w, { pins } = w.source;
  const binding = { ...pins, connectionId: 'original' };
  for (const lostAt of [1, 2]) {
    let checks = 0;
    await assert.rejects(releaseFailedAgreement({ plan, journal }, {
      journal, pins, row, latest: row, binding, recover: async () => binding, context: async () => binding,
      readStatus: async () => proof.status, failedInBlock: () => true,
      failedStorageWrite: async (_hash, _row, _binding, _status, _body, _kept, observe) => {
        observe({ hash: blockHash });
        return { disposition: 'failed' };
      },
      node: async (message, data) => message === 'searchStoragePrograms' ? [] : node.readSpend({ message, data }),
      checkRoute: async () => {
        if (++checks === lostAt) throw new Error('The proof connection changed');
        return binding.connectionId;
      },
      fetchImpl: node.fetch, timeoutMs: 1000, saveIntent: () => assert.fail('intent save'), saveLane: () => assert.fail('lane save'),
    }), /proof connection changed/);
    assert.equal(checks, lostAt);
    assert.deepEqual(await journal.get(intent), row);
  }
});

// Keep the same name answer across the initial plan, a failed block and a restart.
function persistentNamesakes(t, count) {
  const w = agreementCreateWorld(t), fetch = w.node.fetch;
  const rows = Array.from({ length: count }, (_, n) => 'stor-' + n.toString(16).padStart(40, '0'));
  const seen = { pages: [], searches: [], gets: 0, programs: [] };
  const page = response => Response.json({ result: 200, response, require_reply: false, extra: null });
  w.node.fetch = async (url, options) => {
    const call = options.body && JSON.parse(options.body).params[0];
    if (call?.message === 'searchStoragePrograms') {
      const { query, options: { offset, limit } } = call.data;
      seen.searches.push(offset);
      return page(rows.slice(offset, offset + limit).map(storageAddress => ({ storageAddress, programName: query })));
    }
    if (call?.message === 'getStorageProgramsByOwner') {
      const { offset, limit } = call.data;
      seen.pages.push(offset);
      return page(seen.programs.slice(offset, offset + limit));
    }
    if (!call && rows.includes(new URL(url).pathname.split('/').at(-1))) {
      seen.gets++;
      if (seen.lost) throw new Error('connection lost');
      return Response.json({}, { status: 500 });
    }
    return fetch(url, options);
  };
  w.reopen();
  return { w, seen };
}

for (const count of [1, 400]) test('the complete lookup also closes a failed CREATE past ' + count + ' namesakes', async t => {
  const { w, seen } = persistentNamesakes(t, count);
  const { id, intent, lane, tx } = await failedOrder(t, { w });
  assert.ok(seen.pages.length);
  seen.pages.length = seen.searches.length = seen.gets = 0;
  let image;
  w.onPut = (key, row) => { if (key === lane && row.stage === 'failed' && !image) image = w.image(); };
  await w.recheck(id);
  assert.equal((await w.journal.get(intent)).stage, 'failed');
  assert.ok(image);
  assert.ok(seen.pages.length);
  assert.equal(seen.gets > 0, count === 1);
  if (count === 400) assert.deepEqual(seen.searches.slice(-8), [0, 50, 100, 150, 200, 250, 300, 350]);

  w.reopen(image);
  seen.programs = [{ storageAddress: tx.content.to, programName: 'other' }];
  await w.recheck(id);
  assert.equal(w.events(id, event).length, 0);
  seen.programs = [];
  await w.recheck(id);
  await w.recheck(id);
  assert.equal(w.events(id, event).length, 1);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
});

for (const [when, change] of [['after the first page', 1], ['before the second page', 2]]) {
  test('a connection change ' + when + ' holds the failed CREATE even if the original connection returns', async t => {
    const { w, seen } = persistentNamesakes(t, 1);
    const { id, intent, lane } = await failedOrder(t, { w });
    const held = await w.journal.get(lane);
    seen.pages.length = 0;
    seen.programs = Array.from({ length: 51 }, (_, n) => ({ storageAddress: 'stor-' + (n + 1).toString(16).padStart(40, '0'), programName: 'other' }));
    // The world uses its original connection except for one context read between pages.
    let checks = 0;
    Object.defineProperty(w, 'connectionId', { get() {
      return seen.pages.length === 1 && ++checks === change ? 'TEST-second-connection' : undefined;
    } });
    await w.recheck(id);
    assert.ok(checks >= change);
    assert.deepEqual(seen.pages, [0]);
    assert.equal((await w.journal.get(intent)).stage, 'broadcast-started');
    assert.deepEqual(await w.journal.get(lane), held);
    assert.deepEqual(w.events(id, event), []);
    await w.recheck(id);
    assert.equal((await w.journal.get(intent)).stage, 'failed');
    assert.equal(w.events(id, event).length, 1);
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
  });
}

test('a lost GET cannot close a failed CREATE through an empty owner list', async t => {
  const { w, seen } = persistentNamesakes(t, 1);
  const { id, intent } = await failedOrder(t, { w });
  seen.pages.length = 0;
  seen.lost = true;
  await w.recheck(id);
  assert.deepEqual(seen.pages, []);
  assert.equal((await w.journal.get(intent)).stage, 'broadcast-started');
  assert.equal(w.events(id, event).length, 0);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
});

test('an unused Agreement number on rc.33 stays held at the full head', async t => {
  const { w, id, intent } = await failedOrder(t, { reviewed: false, used: false });
  await w.recheck(id);
  w.node.head = 34;
  await w.recheck(id);
  assert.equal((await w.journal.get(intent)).failure, undefined);
  assert.deepEqual(w.events(id, event), []);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
});
