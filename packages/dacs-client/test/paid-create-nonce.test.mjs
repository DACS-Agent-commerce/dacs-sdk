import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openDurableWalletJournal, walletLane, walletLaneKey } from '../src/wallet/durable-journal.mjs';
import { keyCallLane } from '../src/wallet/wallet-lane.mjs';
import { duringPaidRequest, nonceLock, withOpenCreate } from '../src/wallet/key-calls.mjs';
import { approvedWrite, buyer, pins } from './helpers/paid-create-nonce.mjs';

function open(t) {
  const directory = mkdtempSync(join(tmpdir(), 'paid-create-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const journal = openDurableWalletJournal({ path: join(directory, 'wallet.sqlite'), mode: 'create' });
  t.after(() => journal.close());
  return journal;
}

function otherProgram(journal, action) {
  const helper = fileURLToPath(new URL('./helpers/paid-create-nonce.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [...process.execArgv, helper, journal.path, action], { encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.status, action === 'stop' ? 23 : 0, child.stderr);
}

function refused({ calls, answer }) {
  assert.equal(calls, 0, 'a second CREATE reached the key for the same wallet and nonce');
  assert.deepEqual(answer, { success: false, data: null, error: { code: 'create_number_held',
    message: 'An earlier CREATE holds this wallet number. Check its status or use retireUnsentAgreementPlan on the ended purchase before approving another write.' } });
}

const lane = walletLane({ ...pins, address: buyer });
const key = to => keyCallLane({ ...pins, address: buyer, nativeAddress: to });

test('the journal retains the exact finalized CREATE with its reference block before the key', async t => {
  const journal = open(t);
  let atKey;
  const { calls, content } = await approvedWrite(journal, { onKey() { atKey = journal.entries(); } });
  assert.equal(calls, 1);
  const [[name, row]] = await atKey;
  assert.equal(name, key(content.to));
  assert.equal(row.contentJson, JSON.stringify(content));
  assert.equal(row.referenceBlock, JSON.parse(row.contentJson).reference_block);
  assert.equal(row.hash, createHash('sha256').update(row.contentJson).digest('hex'));
});

test('a key call holds its wallet nonce after the signing process exits before saving signed bytes', async t => {
  const journal = open(t);
  otherProgram(journal, 'stop');
  const rows = await journal.entries();
  assert.deepEqual(rows.map(([, row]) => [row.stage, row.nonce]), [['key-called', 1]]);
  assert.equal(await journal.get(lane), undefined);
  refused(await approvedWrite(journal, { now: 86_400_000 }));
  assert.deepEqual(await journal.entries(), rows);
});

test('a request already entered rechecks the key calls of another program before using its permit', async t => {
  const journal = open(t);
  const attempt = await approvedWrite(journal, { beforeLock: async () => {
    assert.equal((await journal.entries())[0][1].stage, 'request-taken');
    otherProgram(journal, 'return');
    assert.equal(await journal.get(walletLaneKey(lane)), undefined);
    assert.ok((await journal.entries()).some(([name, row]) => name.startsWith('sr2/wallet/') && row.stage === 'key-called'));
  } });
  refused(attempt);
});

test('a wallet view checks direct CREATE rows and requires matching inclusion before reusing a nonce', async t => {
  const journal = open(t);
  const { calls, content } = await approvedWrite(journal, { name: 'first' });
  assert.equal(calls, 1);
  const { hash, nonce } = await journal.get(key(content.to));
  const intent = 'devnet/native-transfer/' + hash;
  const receipt = { ...pins, hash, nonce, payer: buyer, payee: content.to, blockNumber: 12 };
  const observed = { stage: 'observed', hash, nonce, receipt, signedTransaction: { hash, content } };
  await journal.put(intent, { ...observed, stage: 'broadcast-accepted' });
  refused(await approvedWrite(journal, { scoped: true, name: 'pending' }));
  await journal.put(intent, { ...observed, receipt: { ...receipt, hash: '0'.repeat(64) } });
  refused(await approvedWrite(journal, { scoped: true, name: 'mismatch' }));
  await journal.put(intent, { ...observed, receipt: { ...receipt, blockNumber: null } });
  refused(await approvedWrite(journal, { scoped: true, name: 'unproven' }));
  await journal.put(intent, observed);
  assert.equal((await approvedWrite(journal, { scoped: true, name: 'pending' })).calls, 1);
});

for (const used of [false, true]) {
  test(used ? 'a CREATE closed by an older version for a used number holds that number until its own matching proof is saved'
    : 'a closed CREATE frees its number with a matching unused number proof', async t => {
    const journal = open(t);
    const { content } = await approvedWrite(journal, { name: 'first' });
    const { hash, nonce } = await journal.get(key(content.to));
    const intent = 'devnet/native-transfer/' + hash;
    const closing = used ? { block: null } : { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: 12, hash: 'c'.repeat(64) } };
    const failure = { blockNumber: 12, ...(used ? { supersededByHash: 'b'.repeat(64) } : { nonceFence: nonce - 1 }) };
    const closed = { stage: 'failed', hash, nonce, networkBinding: pins, closing, failure, signedTransaction: { hash, content } };
    for (const change of [{ hash: '0'.repeat(64) }, { nonce: nonce + 1 }, { networkBinding: { ...pins, network: 'other' } },
      { networkBinding: { ...pins, chainIdentity: 'd'.repeat(64) } }, { closing: undefined }, { failure: { unsent: true } },
      { failure: { withheld: true } }, { failure: { blockNumber: 12 } }]) {
      await journal.put(intent, JSON.parse(JSON.stringify({ ...closed, ...change })));
      refused(await approvedWrite(journal, { scoped: true }));
    }
    await journal.put(intent, closed);
    if (used) {
      refused(await approvedWrite(journal, { scoped: true }));
      await journal.put(intent, { ...closed, closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: 12, hash: 'c'.repeat(64) } }, failure: { blockNumber: 12, nonceFence: nonce - 1 } });
    }
    assert.equal((await approvedWrite(journal, { scoped: true })).calls, 1);
  });
}

test('a retained call holds only its wallet and nonce for CREATE, including rows saved by an earlier session', async t => {
  const journal = open(t);
  const row = { stage: 'key-called', requestHash: 'b'.repeat(64), requestId: 'first', hash: 'c'.repeat(64), referenceBlock: 1 };
  const destination = key('stor-' + 'd'.repeat(40));
  await journal.put(destination, { ...row, nonce: 1 });
  refused(await approvedWrite(journal, { name: 'held' }));
  assert.equal((await approvedWrite(journal, { nonce: 2 })).calls, 1);
  assert.equal((await approvedWrite(journal, { from: '0x' + '2'.repeat(64) })).calls, 1);
  assert.equal((await approvedWrite(journal, { native: true })).calls, 1);
  await journal.put(key('stor-' + 'e'.repeat(40)), row);
  await journal.put(keyCallLane({ ...pins, address: buyer, chainIdentity: 'f'.repeat(64), nativeAddress: 'stor-' + 'a'.repeat(40) }), { ...row, nonce: 3 });
  refused(await approvedWrite(journal, { name: 'unnumbered', nonce: 3 }));
  await journal.put(key('stor-' + 'e'.repeat(40)), { stage: 'key-closed', requestHash: row.requestHash });
  const next = await approvedWrite(journal, { nonce: 3 });
  assert.equal(next.calls, 1);
  await journal.put(key(next.content.to), row);
  const same = await approvedWrite(journal, { nonce: 3 });
  assert.equal(same.calls, 0);
  assert.equal(same.answer.error.code, 'paid_approval_used');
});

test('closing a key call before the key runs frees the nonce for a different CREATE', async t => {
  const journal = open(t);
  const first = await approvedWrite(journal, { name: 'first', afterSave() { throw new Error('stop'); } });
  assert.equal(first.calls, 0);
  assert.equal((await journal.get(key(first.content.to))).stage, 'key-closed');
  assert.equal((await approvedWrite(journal)).calls, 1);
  refused(await approvedWrite(journal, { name: 'third' }));
});

test('an unreadable key-call history stops a CREATE before the key', async t => {
  const journal = open(t);
  const unreadable = { ...journal, entries: async () => { throw Object.assign(new Error('read failed'), { code: 'journal-error' }); } };
  const { calls, answer } = await approvedWrite(unreadable);
  assert.equal(calls, 0);
  assert.equal(answer.error.code, 'journal-error');
  const missing = await approvedWrite({ ...journal, entries: async () => [] });
  assert.equal(missing.calls, 0);
  assert.equal(missing.answer.error.code, 'paid_approval_used');
});

test('direct and scoped CREATEs check and save their key calls under one lock', async t => {
  const journal = open(t);
  const ready = Promise.withResolvers();
  let entered = 0;
  const beforeLock = () => {
    if (++entered === 2) ready.resolve();
    return ready.promise;
  };
  const writes = await Promise.all([approvedWrite(journal, { name: 'first', beforeLock }), approvedWrite(journal, { scoped: true, beforeLock })]);
  assert.equal(writes[0].calls + writes[1].calls, 1);
  refused(writes.find(write => write.calls === 0));
});

for (const field of ['intent hash', 'intent nonce', 'receipt nonce', 'payer', 'network', 'chainIdentity', 'payee']) {
  test(`an observation with another ${field} keeps the CREATE number held`, async t => {
    const journal = open(t);
    const { content } = await approvedWrite(journal, { name: 'first' });
    const { hash, nonce } = await journal.get(key(content.to));
    const receipt = { ...pins, hash, nonce, payer: buyer, payee: content.to, blockNumber: 12 };
    const observed = { stage: 'observed', hash, nonce, receipt };
    const wrong = structuredClone(observed);
    if (field === 'intent hash') wrong.hash = 'f'.repeat(64);
    else if (field === 'intent nonce') wrong.nonce++;
    else if (field === 'receipt nonce') wrong.receipt.nonce++;
    else wrong.receipt[field] = { network: 'testnet', chainIdentity: 'b'.repeat(64), payer: '0x' + '2'.repeat(64), payee: 'stor-' + 'e'.repeat(40) }[field];
    await journal.put('devnet/native-transfer/' + hash, wrong);
    refused(await approvedWrite(journal));
    await journal.put('devnet/native-transfer/' + hash, observed);
    assert.equal((await approvedWrite(journal)).calls, 1);
  });
}

test('direct CREATE reads only its wallet rows and holds on damage that could name its number', async t => {
  const journal = open(t);
  const damage = async name => {
    await journal.put(name, { stage: 'key-called', nonce: 1 });
    const db = new DatabaseSync(journal.path);
    try { db.prepare("UPDATE records SET digest = ? WHERE key = ?").run('f'.repeat(64), name); } finally { db.close(); }
  };
  await damage('another/record');
  await damage(keyCallLane({ ...pins, address: '0x' + '2'.repeat(64), nativeAddress: 'stor-' + 'd'.repeat(40) }));
  await journal.put(key('stor-' + 'c'.repeat(40)), { stage: 'damaged', nonce: 9 });
  assert.equal((await approvedWrite(journal)).calls, 1);
  await assert.rejects(journal.entries(), { code: 'journal-integrity' });
  await damage(walletLaneKey(key('stor-' + 'b'.repeat(40))));
  const { calls, answer } = await approvedWrite(journal, { name: 'held', nonce: 2 });
  assert.equal(calls, 0);
  assert.equal(answer.error.code, 'journal-integrity');
});

test('a malformed row for this wallet holds every number it could name', async t => {
  const journal = open(t);
  const name = key('stor-' + 'd'.repeat(40));
  for (const row of [{ stage: 'damaged', nonce: 1 }, { stage: 'key-called', nonce: '1' }, {}, null]) {
    await journal.put(name, row);
    refused(await approvedWrite(journal));
  }
});

for (const held of ['transport', 'anchor', 'both']) {
  test(`a paid CREATE checks a number held in ${held} before writing its request`, async t => {
    const transportJournal = open(t), anchor = open(t);
    for (const journal of [transportJournal, anchor]) {
      if (journal === anchor ? held === 'transport' : held === 'anchor') continue;
      assert.equal((await approvedWrite(journal, { name: 'first' })).calls, 1);
    }
    const before = await anchor.entries();
    refused(await approvedWrite(anchor, { transportJournal }));
    assert.deepEqual(await anchor.entries(), before);
  });
}

for (const scoped of [false, true]) {
  test(`a paid CREATE with a separate ${scoped ? 'scoped' : 'direct'} anchor uses its own row once`, async t => {
    const transportJournal = open(t), anchor = open(t), steps = [];
    const result = await approvedWrite(anchor, { transportJournal, scoped,
      onKey: () => steps.push('key'), save: () => steps.push('save'), send: () => steps.push('send') });
    assert.equal(result.calls, 1);
    assert.deepEqual(steps, ['key', 'save', 'send']);
    const lane = key(result.content.to);
    assert.equal((await anchor.get(scoped ? walletLaneKey(lane) : lane)).stage, 'key-called');
    assert.equal(await transportJournal.get(lane), undefined);
  });
}

test('a matching request in the transport journal still belongs to another CREATE', async t => {
  const transportJournal = open(t), anchor = open(t);
  const result = await approvedWrite(anchor, { transportJournal, beforeLock: async () => {
    const [[lane, row]] = await anchor.entries();
    await transportJournal.put(lane, row);
  } });
  assert.equal(result.calls, 0);
  assert.equal(result.answer.error.code, 'paid_approval_used');
});

function connection(t, journal) {
  const other = openDurableWalletJournal({ path: journal.path, mode: 'open', lockTimeoutMs: 0 });
  t.after(() => other.close());
  return other;
}

for (const side of ['anchor', 'transport']) {
  test(`a paid CREATE stops before the key when the ${side} journal closes the request`, async t => {
    const transportJournal = open(t), anchor = open(t);
    const writer = connection(t, side === 'anchor' ? anchor : transportJournal);
    const result = await approvedWrite(anchor, { transportJournal, afterSave: async () => {
      const [[lane, saved]] = await anchor.entries();
      await writer.withWalletLock(nonceLock(pins, JSON.parse(saved.contentJson)), () => writer.put(lane, { ...saved, closing: {} }));
    } });
    assert.equal(result.calls, 0);
    assert.equal(result.answer.error.code, 'paid_approval_used');
    assert.deepEqual((await writer.get(key(result.content.to))).closing, {});
  });
}

test('the two CREATE locks follow the same file order from either connection', async t => {
  const a = open(t), b = open(t), otherA = connection(t, a), otherB = connection(t, b);
  const content = { type: 'storageProgram', from: buyer, nonce: 1, to: 'stor-' + '1'.repeat(40) };
  const lock = nonceLock(pins, content);
  async function order(rowStore, transport, writers) {
    const taken = [];
    for (const journal of [rowStore, transport]) {
      const acquire = journal.withWalletLock;
      journal.withWalletLock = (name, work) => acquire(name, owner => {
        taken.push(journal.path);
        return work(owner);
      });
    }
    await duringPaidRequest({ rowStore }, () => withOpenCreate(transport, pins, { content }, async () => {
      for (const writer of writers) {
        await assert.rejects(writer.withWalletLock(lock, () => writer.put(key(content.to), { closing: {} })), { code: 'journal-busy' });
      }
    }));
    assert.equal(taken.length, 2);
    return taken;
  }
  assert.deepEqual(await order(a, b, [otherA, otherB]), await order(otherB, otherA, [a, b]));
});

test('two handles on the same wallet database take the CREATE lock once', async t => {
  const anchor = open(t), transportJournal = connection(t, anchor);
  const steps = [];
  const result = await approvedWrite(anchor, { scoped: true, transportJournal, onKey: () => steps.push('key'), send: () => steps.push('send') });
  assert.equal(result.calls, 1);
  assert.deepEqual(steps, ['key', 'send']);
});

test('a busy transport number refuses the paid CREATE before the key', async t => {
  const anchor = open(t), writer = open(t), transportJournal = connection(t, writer);
  const result = await writer.withWalletLock(nonceLock(pins, { from: buyer, nonce: 1 }), () => approvedWrite(anchor, { transportJournal }));
  assert.equal(result.calls, 0);
  assert.equal(result.answer.error.code, 'journal-busy');
});

for (const side of ['anchor', 'transport']) {
  test(`the paid key starts with the ${side} closing mark excluded`, async t => {
    const transportJournal = open(t), anchor = open(t);
    const journal = side === 'anchor' ? anchor : transportJournal, writer = connection(t, journal);
    const lock = nonceLock(pins, { from: buyer, nonce: 1 }), steps = [];
    const result = await approvedWrite(anchor, { transportJournal, afterSave: async () => {
      const [[lane, saved]] = await anchor.entries(), get = journal.get;
      journal.get = async name => {
        const row = await get(name);
        if (name === lane) {
          await assert.rejects(writer.withWalletLock(lock, () => writer.put(lane, { ...saved, closing: {} })), { code: 'journal-busy' });
          steps.push('locked');
        }
        return row;
      };
    }, onKey: () => steps.push('key') });
    assert.equal(result.calls, 1);
    assert.deepEqual(steps, ['locked', 'key']);
  });
}

test('one paid journal keeps the same request, key and transfer reads in order', async t => {
  const journal = open(t), get = journal.get, put = journal.put, steps = [];
  journal.get = async name => {
    const row = await get(name);
    if (name !== lane) steps.push(row?.stage ?? 'empty');
    return row;
  };
  journal.put = (name, row) => { steps.push('put ' + row.stage); return put(name, row); };
  const result = await approvedWrite(journal, { onKey: () => steps.push('key'), send: () => steps.push('send') });
  assert.equal(result.calls, 1);
  assert.deepEqual(steps, ['empty', 'put request-taken', 'request-taken', 'request-taken', 'put key-called', 'key-called',
    'key-called', 'empty', 'key', 'key-called', 'empty', 'send']);
});
