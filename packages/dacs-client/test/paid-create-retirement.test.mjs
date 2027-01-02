import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ownWalletCall } from '../src/dacs/own-wallet-delivery.mjs';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { releasedAgreementPlan } from '../src/dacs/released-agreement-plan.mjs';
import { planRequestHash } from '../src/dacs/agreement-create-delivery.mjs';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { retireKeyCall, withOpenCreate } from '../src/wallet/key-calls.mjs';
import { approvedWrite, pins } from './helpers/paid-create-nonce.mjs';

import { blockHash } from './helpers/used-number-node.mjs';
import { end, first, fixture, held } from './helpers/retire-key-call.mjs';
import { RC35_COMMIT, RC35_VERSION } from '../../../test/helpers/rc35-node-answer.mjs';

// The build that a closing block saved on the reviewed node names.
const RC35_BUILD = `${RC35_VERSION}@${RC35_COMMIT}`;

function open(t) {
  const directory = mkdtempSync(join(tmpdir(), 'create-retirement-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const journal = openDurableWalletJournal({ path: join(directory, 'wallet.sqlite'), mode: 'create' });
  t.after(() => journal.close());
  return journal;
}

async function start(t) {
  const journal = open(t);
  assert.equal((await approvedWrite(journal, { name: 'first' })).calls, 1);
  return fixture(journal);
}

test('retirement marks before reading and waits for the full storage proof without issuing a write', async t => {
  const { journal, node, key, retire } = await start(t);
  await assert.rejects(retire(), held(/closing block is saved/));
  assert.deepEqual(node.reads, ['getNetworkInfo', 'getLastBlockNumber', 'getBlockByNumber', 'getNetworkInfo']);
  node.head = end - 1;
  await assert.rejects(retire(), held(/once block/));
  assert.equal((await approvedWrite(journal)).calls, 0);
  node.head = end;
  const proof = await retire();
  assert.deepEqual(proof, { numberUsedBy: null, sameLogicalAddress: false });
  assert.deepEqual(node.reads.filter(message => message === 'getAddressNonce'), ['getAddressNonce'], 'the account number is read once');
  assert.deepEqual((await journal.get(key)).closing.proof, proof);
  assert.deepEqual(await retire(), proof);
  assert.equal((await journal.entries()).length, 1);
  assert.equal((await approvedWrite(journal, { name: 'first' })).calls, 0);
  assert.equal((await approvedWrite(journal)).calls, 1);
});

test('missing content, an independent signer, retained bytes and a future reference block hold', async t => {
  const { journal, node, key, row, request, retire } = await start(t);
  const older = { ...row };
  delete older.contentJson;
  await journal.put(key, older);
  await assert.rejects(retire(), held(/lacks the exact signing content/));
  await journal.put(key, { ...row, contentJson: '{}' });
  await assert.rejects(retire(), held(/reference block is missing/));
  await journal.put(key, row);
  request.matches = () => false;
  await assert.rejects(retire(), held(/does not bind/));
  request.matches = () => true;
  node.signed = true;
  await assert.rejects(retire(), held(/signed bytes/));
  assert.deepEqual(node.reads, []);
  node.signed = false;
  node.head = 0;
  await assert.rejects(retire(), held(new RegExp(`${row.hash} can be closed once block ${first} is confirmed`)));
  assert.deepEqual((await journal.get(key)).closing, {});
  assert.equal((await approvedWrite(journal)).calls, 0);
  node.head = end;
  await assert.rejects(retire(), held(/closing block is saved/));
  assert.equal((await journal.get(key)).closing.block.number, end);
  assert.deepEqual(node.reads, ['getNetworkInfo', 'getLastBlockNumber', 'getBlockByNumber', 'getNetworkInfo', 'getNetworkInfo', 'getLastBlockNumber', 'getBlockByNumber', 'getNetworkInfo']);
  assert.equal((await approvedWrite(journal)).calls, 0);
  node.head += end - first;
  assert.deepEqual(await retire(), { numberUsedBy: null, sameLogicalAddress: false });
});

test('a saved closing block below the last one that can run the request is no end: a later one is saved, and the call is held through its window', async t => {
  for (const number of [0, first - 1]) {
    const { journal, node, key, row, retire } = await start(t);
    await journal.put(key, { ...row, closing: { build: RC35_BUILD, block: { number, hash: 'a'.repeat(64) } } });
    node.head = end;
    await assert.rejects(retire(), held(/closing block is saved/));
    assert.deepEqual(await journal.get(key), { ...row, closing: { build: RC35_BUILD, block: { number: end, hash: 'a'.repeat(64) } } });
    await assert.rejects(retire(), held(/once block/));
    assert.equal((await approvedWrite(journal)).calls, 0);
    node.head += end - first;
    assert.deepEqual(await retire(), { numberUsedBy: null, sameLogicalAddress: false });
  }
});

test('an unavailable closing block, unknown node version or interrupted proof keeps the mark', async t => {
  const { journal, node, key, retire } = await start(t);
  node.fail = 'getBlockByNumber';
  await assert.rejects(retire(), held(/read failed/));
  assert.deepEqual((await journal.get(key)).closing, {});
  node.fail = null;
  await assert.rejects(retire(), held(/closing block is saved/));
  node.head = end;
  node.version = 'unknown';
  await assert.rejects(retire(), held(/node version/));
  node.version = '1.0.0-rc.35';
  node.fail = 'getBlockByNumber';
  await assert.rejects(retire(), held(/read failed/));
  assert.equal((await approvedWrite(journal)).calls, 0);
});

// spawnSync suspends this writer while another Node process opens the same SQLite file,
// records the mark and block, proves non-execution and exits. Neither process uses a key.
for (const at of ['afterSave', 'afterKey', 'beforeSend']) {
  test(`a second process closes the CREATE while its writer waits at ${at}`, async t => {
    const journal = open(t);
    const helper = fileURLToPath(new URL('./helpers/retire-key-call.mjs', import.meta.url));
    const pause = () => {
      const child = spawnSync(process.execPath, [...process.execArgv, helper, journal.path], { encoding: 'utf8' });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
    };
    let saved = 0, sent = 0;
    const { calls, answer, content } = await approvedWrite(journal, { scoped: at === 'afterKey', [at]: pause,
      ...(at === 'beforeSend' ? {} : { save() { saved++; } }), send() { sent++; } });
    assert.equal(answer.error.code, 'paid_approval_used', answer.error.message);
    assert.deepEqual([calls, saved, sent], [at === 'afterSave' ? 0 : 1, 0, 0]);
    const [[, row]] = await journal.entries();
    assert.equal(row.closing.proof.numberUsedBy, null);
    const repeat = () => withOpenCreate(journal, pins, { content, hash: row.hash }, () => { sent++; });
    await assert.rejects(repeat(), { code: 'paid_approval_used' });
    assert.equal(sent, 0);
    assert.equal((await approvedWrite(journal, { name: 'fresh' })).calls, 1);
  });
}

test('a changed connection or signed copy at the final check keeps the number held', async t => {
  const { journal, node, key, source, request, retire } = await start(t);
  await assert.rejects(retire(), held(/closing block is saved/));
  const marked = await journal.get(key);
  node.head = end;
  const observe = source.observeBinding;
  // The connection is read twice before the proof starts, and once more at the final check.
  for (const [before, message] of [[1, /connection changed before the proof/], [2, /connection changed during the proof/]]) {
    let checks = 0;
    source.observeBinding = async () => ({ ...await observe(), connectionId: ++checks <= before ? 'first' : 'second' });
    await assert.rejects(retire(), held(message));
    assert.deepEqual(await journal.get(key), marked);
  }
  source.observeBinding = observe;
  let copies = 0;
  await assert.rejects(retireKeyCall(journal, source, key, request, async hash => {
    assert.equal(hash, marked.hash);
    return ++copies === 2;
  }), held(/now holds signed bytes/));
  assert.equal(copies, 2);
  assert.deepEqual(await journal.get(key), marked);
  assert.equal((await approvedWrite(journal)).calls, 0);
});

test('a route check that refuses, or another connection during the reads, saves no closing block and no proof', async t => {
  const { journal, node, key, row, source, retire } = await start(t);
  const { checkRoute } = source, original = node.connectionId;
  const refusedAt = async (last, saved) => {
    let checks = 0;
    source.checkRoute = async () => {
      if (++checks === last) throw new Error('The proof connection changed');
      return checkRoute();
    };
    await assert.rejects(retire(), held(/read failed/));
    assert.equal(checks, last);
    source.checkRoute = checkRoute;
    assert.deepEqual(await journal.get(key), saved);
    assert.equal((await approvedWrite(journal)).calls, 0);
  };
  const replacedAt = async (message, reason, saved) => {
    const { readRpc } = source;
    source.readRpc = async (path, body) => {
      if (body.params[0].message === message) node.connectionId = original + '-replaced';
      return readRpc(path, body);
    };
    await assert.rejects(retire(), held(reason));
    assert.notEqual(await source.checkRoute(), original);
    source.readRpc = readRpc;
    node.connectionId = original;
    assert.deepEqual(await journal.get(key), saved);
    assert.equal((await approvedWrite(journal)).calls, 0);
  };
  // Before the mark is read, before the mark is saved, and before the closing block is saved.
  for (const at of [1, 2]) await refusedAt(at, row);
  await refusedAt(3, { ...row, closing: {} });
  await replacedAt('getBlockByNumber', /connection changed/, { ...row, closing: {} });
  await assert.rejects(retire(), held(/closing block is saved/));
  const marked = await journal.get(key);
  node.head = end;
  // Before the proof, and after it, when only its save is left.
  for (const at of [1, 2]) await refusedAt(at, marked);
  await replacedAt('getTransactionStatus', /connection changed during the proof/, marked);
  assert.deepEqual(await retire(), { numberUsedBy: null, sameLogicalAddress: false });
});

test('a used number keeps the call held whatever is shown of the transaction that used it, and the call ends by its own blocks', async t => {
  const { journal, node, key, source, request, row, retire } = await start(t);
  await assert.rejects(retire(), held(/closing block is saved/));
  node.nonce = 1;
  const from = request.from;
  const content = { type: 'native', from, from_ed25519_address: from, to: '0x' + '3'.repeat(64), nonce: 1,
    gcr_edits: [{ type: 'nonce', account: from, operation: 'add', amount: 1 }] };
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  const body = { hash, content, status: 'confirmed', blockNumber: 8 };
  const kept = { hash, signedTransaction: { hash, content }, networkBinding: pins };
  const status = { state: 'included', blockNumber: 8, checkedThroughBlock: 9, resultCommittedInBlock: 9 };
  const parent = { number: 8, hash: blockHash(8), status: 'confirmed', content: { number: 8, previousHash: blockHash(7), ordered_transactions: [hash] } };
  const anchor = { number: 9, hash: blockHash(9), status: 'confirmed',
    content: { number: 9, previousHash: parent.hash, ordered_transactions: [], native_tables_hashes: { native_storage_programs: '0'.repeat(64) } } };
  const entry = { storageAddress: request.to, record: null, terminal: { kind: 'empty' }, siblings: [] };
  const proof = { asOfBlock: 8, anchor, anchorParent: parent, proofs: [entry] };
  const good = { hash, status, body, parent, anchor, proof, kept };
  // Bind the new content everywhere, including the wallet's retained copy and the block listing.
  const spend = changed => {
    const hash = createHash('sha256').update(JSON.stringify(changed)).digest('hex');
    return { hash, body: { ...body, hash, content: changed }, kept: { ...kept, hash, signedTransaction: { hash, content: changed } },
      parent: { ...parent, content: { ...parent.content, ordered_transactions: [hash] } } };
  };
  // Compute a matching root even for a terminal that cannot be on this address's branch.
  const leaf = flip => {
    const digest = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();
    const key = digest(Buffer.from(request.to)), other = Buffer.from(key), sibling = Buffer.alloc(32, 1), value = Buffer.alloc(32, 2);
    other[0] ^= flip;
    const terminal = { kind: 'leaf', key: other.toString('hex'), valueHash: value.toString('hex') };
    const child = digest(Buffer.of(2), other, value);
    const root = digest(Buffer.of(1), ...(key[0] & 128 ? [sibling, child] : [child, sibling]));
    const linked = { ...anchor, content: { ...anchor.content, native_tables_hashes: { native_storage_programs: root.toString('hex') } } };
    return { anchor: linked, proof: { ...proof, anchor: linked, proofs: [{ ...entry, terminal, siblings: [sibling.toString('hex')] }] } };
  };
  const asked = [];
  let shown = good;
  const original = source.readRpc;
  source.journal = { get: async key => key === 'devnet/native-transfer/' + shown.hash ? shown.kept : undefined };
  source.chainReader = () => ({ findTransferAtNonce: async () => { asked.push('findTransferAtNonce'); return { status: 'found', hash: shown.hash }; } });
  source.readRpc = async (path, body) => {
    const { message, data } = body.params[0];
    if (message === 'getNetworkInfo') {
      const info = await original(path, body);
      Object.assign(info.response.forks, { osDenomination: { activated: true }, signatureDomain: { activated: false } });
      return info;
    }
    if (message === 'getTransactionHistory') return { result: 200, response: [shown.body], require_reply: false, extra: null };
    // The other transaction and its two blocks; the node knows nothing of the request itself.
    const other = message === 'getStorageProof' || (data.hash !== undefined && data.hash !== row.hash);
    if (other) asked.push(message);
    const value = other ? { getTransactionStatus: shown.status, getTxByHash: shown.body, getStorageProof: shown.proof }[message]
      : message === 'getBlockByNumber' ? { 8: shown.parent, 9: shown.anchor }[data.blockNumber] : undefined;
    return value === undefined ? original(path, body) : { result: 200, response: value, require_reply: false, extra: null };
  };
  const other = spend({ ...content, from: '0x' + '4'.repeat(64) });
  const alternate = { ...other.body, signature: { type: 'other', data: '00'.repeat(64) } };
  const saved = { ...kept, hash: other.hash, signedTransaction: { ...kept.signedTransaction, hash: other.hash } };
  node.head = end - 1;
  for (const change of [
    {},
    { ...other, kept: saved, body: { ...alternate, ed25519_signature: '00'.repeat(64) } },
    { ...other, kept: saved, body: alternate },
    { kept: undefined, body: { ...body, signature: { type: 'ed25519', data: '00'.repeat(64) } } },
    spend({ ...content, to: request.to }),
    spend({ ...content, type: 'storageProgram', data: request.data }),
    { anchor: { ...anchor, content: { ...anchor.content, number: 10 } } },
    { proof: { ...proof, anchorParent: { ...parent, number: 7 } } },
    { proof: { ...proof, anchor: { ...anchor, number: 10 } } },
    { parent: { ...parent, content: { ...parent.content, number: 7 } } },
    { parent: { ...parent, content: { ordered_transactions: [hash] } } },
    { status: { ...status, resultCommittedInBlock: 10, checkedThroughBlock: 10 } },
    { anchor: { ...anchor, content: { ...anchor.content, previousHash: '7'.repeat(64) } } },
    { proof: { ...proof, anchorParent: { ...parent, hash: '7'.repeat(64) } } },
    { proof: { ...proof, anchor: { ...anchor, hash: '7'.repeat(64) } } },
    leaf(0), leaf(1), leaf(128),
    { hash: row.hash }, { status: { state: 'included', blockNumber: 8 } },
    { status: { ...status, resultCommittedInBlock: null } }, { body: { ...body, status: 'failed' } },
    { body: { ...body, content: { ...content, nonce: 2 } } }, { kept: { ...kept, networkBinding: {} } },
    { parent: { ...parent, content: { ...parent.content, ordered_transactions: [] } } }, { proof: { ...proof, asOfBlock: 7 } },
    { proof: { ...proof, proofs: [{ ...entry, record: {} }] } }, { proof: { ...proof, proofs: [{ ...entry, storageAddress: 'another' }] } },
    { proof: { ...proof, proofs: [{ ...entry, siblings: ['b'.repeat(64)] }] } },
  ]) {
    shown = { ...good, ...change };
    await assert.rejects(retire(), held(new RegExp(`${row.hash} stays held: .*once block ${end} is confirmed`)));
  }
  assert.equal((await approvedWrite(journal)).calls, 0);
  node.head = end;
  shown = { ...good, parent: { ...parent, content: { ...parent.content, previousHash: blockHash(6) } } };
  await assert.rejects(retire(), held(/block 8 does not follow its predecessor/));
  assert.equal((await approvedWrite(journal)).calls, 0);
  shown = good;
  let reads = 0;
  await assert.rejects(retireKeyCall(journal, source, key, request, async () => ++reads === 2), held(/now holds signed bytes/));
  assert.deepEqual(await retire(), { numberUsedBy: null, sameLogicalAddress: false });
  // Two proofs reached the history: the one whose delivery check stopped it, and the one that ended the call.
  assert.deepEqual([asked, node.reads.includes('getAddressNonce')],
    [['getTransactionStatus', 'getTxByHash', 'getTransactionStatus', 'getTxByHash'], true], 'the account number is read, and the status and body of the other transaction once per proof');
  assert.equal((await approvedWrite(journal)).calls, 1);
});

test('retirement waits for the current unknown status to cover the last block of the proof', async t => {
  const { journal, node, key, retire } = await start(t);
  node.currentStatus = true;
  await assert.rejects(retire(), held(/closing block is saved/));
  node.head = end;
  node.through = end - 1;
  await assert.rejects(retire(), { code: 'agreement_handoff_issued' });
  assert.equal((await journal.get(key)).closing.proof, undefined);
  node.through = end;
  assert.deepEqual(await retire(), { numberUsedBy: null, sameLogicalAddress: false });
});

// Start from the durable call so these checks also cover calls made in another session.
async function savedCall(t) {
  const journal = open(t);
  const contentJson = JSON.stringify({ ...pins, type: 'storageProgram', from: '0x' + '1'.repeat(64),
    to: 'stor-' + '2'.repeat(40), nonce: 1, reference_block: 1 });
  await journal.put('test/create', { stage: 'key-called', requestId: 'request', requestHash: 'b'.repeat(64),
    contentJson, hash: createHash('sha256').update(contentJson).digest('hex'), nonce: 1, referenceBlock: 1 });
  return fixture(journal);
}

for (const state of ['missing', 'different', 'unchanged']) {
  test(`retirement reads a closing build that is ${state} at proof time`, async t => {
    const { journal, node, key, retire } = await savedCall(t);
    node.currentStatus = true;
    await assert.rejects(retire(), held(/closing block is saved/));
    const saved = await journal.get(key);
    if (state === 'missing') delete saved.closing.build;
    if (state === 'different') saved.closing.build = '0.9.8';
    await journal.put(key, saved);
    node.head = end;
    if (state === 'unchanged') {
      assert.deepEqual(await retire(), { numberUsedBy: null, sameLogicalAddress: false });
      assert.equal((await journal.get(key)).closing.build, RC35_BUILD);
    } else {
      await assert.rejects(retire(), { code: 'agreement_handoff_issued' });
      assert.deepEqual(await journal.get(key), saved);
      saved.closing.proof = { numberUsedBy: null, sameLogicalAddress: false };
      await journal.put(key, saved);
      await assert.rejects(retire(), { code: 'agreement_handoff_issued' });
    }
  });
}

for (const state of ['unlisted', 'without a window', 'changed around the block', 'unreadable']) {
  test(`retirement keeps the closing mark when the build is ${state}`, async t => {
    const { journal, node, key, source, retire } = await savedCall(t);
    const read = source.readRpc;
    if (state === 'unlisted') node.version = 'unlisted';
    if (state === 'without a window') node.version = '0.9.8';
    if (state === 'unreadable') node.fail = 'getNetworkInfo';
    source.readRpc = async (path, body) => {
      const result = await read(path, body);
      if (state === 'changed around the block' && body.params[0].message === 'getBlockByNumber') node.version = '0.9.8';
      return result;
    };
    await assert.rejects(retire(), { code: 'agreement_handoff_issued' });
    assert.deepEqual((await journal.get(key)).closing, {});
    if (state === 'without a window') {
      node.version = '1.0.0-rc.35';
      node.head = end;
      await assert.rejects(retire(), held(/closing block is saved/));
      assert.equal((await journal.get(key)).closing.block.number, end);
    }
  });
}

test('own wallet delivery checks the closing fields saved before and after the proof', () => {
  const block = { number: 123, hash: 'a'.repeat(64) }, build = '1.0.0-rc.33';
  const proof = { numberUsedBy: null, sameLogicalAddress: false };
  const saved = closing => ownWalletCall({ requestId: 'test', contentJson: '{}', closing }, ['requestId']);
  for (const closing of [{ build, block }, { build, block, proof }]) assert.equal(saved(closing), true);
  for (const closing of [{}, { block }, { block, proof }, { build: '0.9.8', block }, { build, block, proof, extra: true }]) {
    assert.equal(saved(closing), false);
  }
});

test('Agreement release checks the plan itself for a recorded end', async () => {
  const owner = '0x' + 'a'.repeat(64), writer = 'did:demos:agent:' + owner.slice(2), scope = 'test', nonce = 1;
  const artifact = { artifactType: 'Agreement', jobId: 'test' };
  const make = logicalAddress => {
    const programName = logicalAddress, nativeAddress = deriveStorageAddress(owner, programName, nonce);
    const planId = sha256Hex(canonicalize([scope, writer, logicalAddress]));
    const content = { type: 'storageProgram', from: owner, from_ed25519_address: owner, to: nativeAddress, nonce,
      network: pins.network, chainIdentity: pins.chainIdentity, amount: 0, timestamp: 100, gcr_edits: [{}, {}, {}, {}],
      data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', programName, metadata: { logicalAddress } }] };
    return { owner, writer, scope, nonce, logicalAddress, nativeAddress, planId, programName, handoffMark: 1,
      payload: { content, hash: '', signature: null }, artifact, artifactKind: 'Agreement',
      hash: contentHash(artifact), envelopeHash: sha256Hex(canonicalize(artifact)) };
  };
  const other = make('other'), transactionHash = sha256Hex(JSON.stringify(other.payload.content));
  Object.assign(other, { stage: 'verified', transactionHash, authorizationMessage: transactionHash });
  const journal = { entries: async () => [['sr2/adapter/' + other.planId, other]], get: async () => undefined };
  const plan = make('own');
  Object.assign(plan, { stage: 'never-included', retirement: { reason: 'nonce-passed', observedAccountNonce: nonce } });
  assert.equal(await releasedAgreementPlan(plan, journal, { pins }), false);
  plan.stage = 'denied-unsigned';
  plan.retirement = { reason: 'purchase-ended-before-signature' };
  plan.closing = { requestHash: planRequestHash(pins.network, plan), block: { number: 100, hash: 'b'.repeat(64) },
    proof: { numberUsedBy: null, sameLogicalAddress: false } };
  assert.equal(await releasedAgreementPlan(plan, journal, { pins }), false);
});

test('retirement explains a saved key call closing block without a node build', async t => {
  const { journal, node, key, retire } = await savedCall(t);
  await assert.rejects(retire(), held(/closing block is saved/));
  const saved = await journal.get(key);
  delete saved.closing.build;
  await journal.put(key, saved);
  node.head = end;
  node.reads.length = 0;
  await assert.rejects(retire(), held(/saved closing record has no node build.*kept.*nothing is sent/i));
  assert.deepEqual(await journal.get(key), saved);
  assert.deepEqual(node.reads, []);
});

test('a key call still holds its number on rc.33', async t => {
  const { node, journal, retire } = await start(t);
  node.version = '1.0.0-rc.33';
  await assert.rejects(retire(), held(/closing block is saved/));
  node.head = end;
  await assert.rejects(retire(), held(/rc.35/));
  assert.equal((await approvedWrite(journal)).calls, 0);
});
