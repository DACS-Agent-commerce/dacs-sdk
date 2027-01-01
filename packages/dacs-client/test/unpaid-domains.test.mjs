import { writtenTransfers } from './helpers/unpaid-transport.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { closeUnpaid, walletFacts, walletFactsSync } from '../src/dacs/unpaid-closing.mjs';
import { findIssuedNativeTransfer } from '../src/devnet-demo/issued-readback.mjs';
import { journalDomains } from '../src/wallet/journal-identity.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { accountId, approved, buyer, claimsKey, digest, intentFor, laneFor, now, other, purchase, signText, world } from './helpers/unpaid-world.mjs';

const first = 'c'.repeat(64), second = 'd'.repeat(64);
const options = { wallet: buyer, claimsKey: claimsKey(buyer), now: now() };
const pair = row => [intentFor(row), row];
const journalOf = rows => {
  const entries = rows.map(pair);
  return { entriesSync: () => entries, entries: async () => entries };
};
const read = journal => walletFactsSync(journal, options).signed;
function close(w, id, journal = w.journal) {
  return closeUnpaid(w, { accountId, id, why: 'admission-ended', holds: () => true, journal, claimsKey, now });
}

function untagged(row) {
  const copy = structuredClone(row);
  delete copy.signatureChainId;
  return copy;
}

const samples = [];
before(async t => {
  for (const chainIdentity of [first, second]) {
    for (const [type, id] of [['native', 0], ['native', 17], ['storageProgram', 0], ['native', null]]) {
      const rows = await writtenTransfers(t, type, id, 'observed', { chainIdentity, offset: samples.length });
      const stage = name => rows.find(([path, row]) => path === intentFor(row) && row.stage === name)[1];
      samples.push({ chainIdentity, type, id, done: stage('observed'), open: stage('broadcast-accepted') });
    }
  }
});

function readCopies(intent, lane, operation, reported) {
  const { content } = intent.signedTransaction;
  const journal = { entries: async () => [pair(intent), [laneFor(lane), lane]] };
  return findIssuedNativeTransfer({ sourceCapability: { pins: intent.networkBinding, journal }, operation,
    coordinates: { from: buyer, expectedNonce: intent.nonce, target: content.to, amountOs: String(content.amount),
      payload: { content }, ...(reported ? { reportedTxHash: intent.hash } : {}) }, events: reported ? undefined : [] });
}

test('ordinary payment recovery returns the issued transfer when only the lane lacks the number', async () => {
  const row = samples[0].done;
  for (const reported of [false, true]) {
    assert.deepEqual(await readCopies(row, untagged(row), { id: 'TEST-op' }, reported),
      { status: 'issued', hash: row.hash, signedTransaction: row.signedTransaction, journalStage: row.stage });
  }
});

test('issued payment copies must agree on both the number and its presence', async () => {
  const numbered = samples[0].done, bare = samples[3].done;
  const operation = { id: 'TEST-op', terms: { protocol: { partyCheck: 'two-sided' } } };
  for (const reported of [false, true]) {
    const find = (intent, lane) => readCopies(intent, lane, operation, reported);
    for (const row of [numbered, bare]) assert.equal((await find(row, structuredClone(row))).hash, row.hash);
    for (const lane of [untagged(numbered), { ...numbered, signatureChainId: 17 }, { ...numbered, signatureChainId: -0 }]) {
      await assert.rejects(find(numbered, lane), { code: 'payment_recovery_uncertain' });
    }
    await assert.rejects(find(bare, { ...bare, signatureChainId: undefined }), { code: 'payment_recovery_uncertain' });
  }
});

test('a finished transfer and a live transfer share one verified domain across wallets', async t => {
  const w = world(t), { journal } = w;
  const mine = approved(w), theirs = purchase(w, 'agreement_pending', {}, other), handed = approved(w);
  w.handout(handed.id);
  const history = w.ops.history(handed.id);
  const done = untagged(samples[0].done);
  const source = samples[2].done;
  await journal.put(...pair(done));
  await journal.put(...pair(source));
  assert.equal(read(journal), 'none');
  // The second payment uses a distinct hash in the same domain.
  const rows = await writtenTransfers(t, 'native', 0, 'observed', { offset: samples.length });
  const payment = stage => untagged(rows.find(([, row]) => row.stage === stage)[1]);
  const active = payment('broadcast-accepted');
  await journal.put(...pair(active));
  assert.equal(read(journal), 'present');
  assert.equal(close(w, mine.id).closed, false);
  assert.equal(w.ops.get(accountId, mine.id).status, 'approved');
  await journal.put(...pair(payment('observed')));
  const saved = journal.entriesSync();
  assert.equal(close(w, mine.id).closed, true);
  assert.equal(close(w, theirs.id).closed, true);
  assert.equal(close(w, handed.id).closed, false);
  assert.deepEqual(w.ops.history(handed.id), history);
  assert.deepEqual(journal.entriesSync(), saved);
});

test('only an unambiguous number from a complete verified row applies to its identity', async t => {
  const w = world(t), op = approved(w), history = w.ops.history(op.id);
  const old = untagged(samples[0].done), source = samples[2].done, wrong = samples[1].done;
  const change = (row, edit) => {
    const copy = structuredClone(row);
    edit(copy, copy.signedTransaction);
    return copy;
  };
  const altered = change(old, (row, tx) => {
    tx.content.timestamp++;
    row.receipt.hash = row.hash = tx.hash = digest(tx.content);
  });
  const sender = change(old, (row, tx) => {
    row.receipt.payer = tx.content.from = tx.content.from_ed25519_address = other;
    row.receipt.hash = row.hash = tx.hash = digest(tx.content);
  });
  const open = untagged(samples[0].open);
  const damaged = [
    [open], [open, samples[4].done], [open, source, wrong], [open, wrong],
    [open, change(source, row => { delete row.receipt; })],
    [open, change(source, row => { row.receipt.hash = old.hash; })],
    [open, change(source, (_, tx) => { tx.signature.data = signText(other, tx.hash); })],
    [old], [old, samples[4].done], [old, source, wrong], [wrong, old, source], [old, wrong],
    [old, change(source, row => { delete row.receipt; })],
    [old, change(source, (_, tx) => { tx.signature.data = signText(other, tx.hash); })],
    [old, change(source, row => { row.signatureChainId = -0; })],
    [source, change(old, (_, tx) => { tx.signature.data = signText(other, tx.hash); })],
    [source, altered], [source, sender], [source, change(old, row => { delete row.receipt.blockHash; })],
    [source, change(old, row => { delete row.networkBinding.source; })],
  ];
  for (const rows of damaged) {
    const journal = journalOf(rows);
    assert.equal(read(journal), 'unknown');
    assert.equal((await walletFacts(journal, options)).signed, 'unknown');
    assert.equal(close(w, op.id, journal).closed, false);
    assert.deepEqual(w.ops.history(op.id), history);
  }
  assert.equal(read(journalOf([old, source, samples[5].done])), 'none');
  assert.equal(read(journalOf([open, source])), 'present');
  assert.equal(read(journalOf([untagged(source), samples[0].done])), 'none');
  assert.equal(read(journalOf([old])), 'unknown');
});

test('a storage witness requires public access and onchain storage', () => {
  const old = untagged(samples[0].done);
  for (const edit of [op => { op.acl.extra = true; }, op => { op.storageLocation = 'elsewhere'; }]) {
    const source = structuredClone(samples[2].done), tx = source.signedTransaction;
    edit(tx.content.data[1]);
    source.receipt.hash = source.hash = tx.hash = digest(tx.content);
    tx.signature.data = signText(buyer, 'demos-tx:v1:0:' + tx.hash);
    assert.equal(read(journalOf([old, source])), 'unknown');
  }
  assert.equal(read(journalOf([old, samples[2].done])), 'none');
});

test('an active transport observation applies after both identity checks on its journal', async t => {
  const w = world(t), { journal } = w, op = approved(w);
  const old = untagged(samples[0].done);
  await journal.put(...pair(old));
  let offset = 24;
  const observe = (id, fields = {}) => writtenTransfers(t, 'native', id, 'observed', { journal, offset: offset++, ...fields });
  assert.equal(read(journal), 'unknown');
  await observe(null);
  await observe(0, { chainIdentity: second });
  assert.equal(read(journal), 'unknown');
  await assert.rejects(observe(0, { afterConfirm: () => false }), { code: 'identity_mismatch' });
  assert.equal(close(w, op.id).closed, false);
  await observe(0, { afterConfirm: () => assert.equal(read(journal), 'unknown') });
  const saved = journal.entriesSync();
  assert.equal(read(journalOf([old])), 'unknown');
  assert.equal(read(journal), 'none');
  assert.equal((await walletFacts(journal, options)).signed, 'none');
  assert.deepEqual(journal.entriesSync(), saved);
  await writtenTransfers(t, 'storageProgram', 17, 'observed', { journal });
  assert.equal(read(journal), 'unknown');
  await observe(0);
  assert.equal(read(journal), 'unknown');
  assert.equal(close(w, op.id).closed, false);

  const fresh = world(t);
  await fresh.journal.put(...pair(old));
  await writtenTransfers(t, 'storageProgram', 0, 'observed', { journal: fresh.journal });
  assert.equal(read(fresh.journal), 'none');
  await fresh.journal.put(...pair(samples[1].done));
  assert.equal(read(fresh.journal), 'unknown');
  assert.equal(close(fresh, approved(fresh).id).closed, false);
});

test('one synchronous snapshot checks each hash bare first and at most one numbered form', t => {
  const w = world(t), op = approved(w);
  const old = untagged(samples[0].done), bare = samples[3].done, source = samples[2].done;
  const journal = journalOf([old, bare, source]);
  const inTx = [];
  const snapshot = journalDomains.get.bind(journalDomains);
  const entries = t.mock.method(journal, 'entriesSync');
  t.mock.method(journalDomains, 'get', target => {
    inTx.push(inTransaction(w.db) && target === journal);
    return snapshot(target);
  });
  const checks = t.mock.method(crypto, 'verify');
  syncBuiltinESMExports();
  try {
    assert.equal(close(w, op.id, journal).closed, true);
    assert.deepEqual(inTx, [true]);
    assert.equal(entries.mock.callCount(), 1);
    const messages = checks.mock.calls.map(call => call.arguments[1].toString());
    const texts = row => messages.filter(message => message.endsWith(row.hash));
    assert.deepEqual(texts(old), [old.hash, 'demos-tx:v1:0:' + old.hash]);
    assert.deepEqual(texts(bare), [bare.hash]);
    assert.deepEqual(texts(source), ['demos-tx:v1:0:' + source.hash]);
  } finally {
    checks.mock.restore();
    syncBuiltinESMExports();
  }
});

test('each restart reads the active domain before closing and preserves one transition', t => {
  const w = world(t), { dir } = w, { id } = approved(w);
  const row = untagged(samples[0].done), history = w.ops.history(id);
  const worker = fileURLToPath(new URL('./helpers/unpaid-domain-worker.mjs', import.meta.url));
  for (const action of ['save', 'read', 'close', 'replay']) {
    const child = spawnSync(process.execPath, [worker], { encoding: 'utf8',
      input: JSON.stringify({ dir, action, id, wallet: buyer, row }) });
    assert.equal(child.signal, 'SIGKILL', action + ' ' + child.stderr);
    const closed = ['close', 'replay'].includes(action);
    assert.equal(w.ops.get(accountId, id).status, closed ? 'cancelled' : 'approved');
    assert.equal(w.ops.history(id).length, history.length + Number(closed));
    assert.deepEqual(w.journal.entriesSync().find(([path]) => path === intentFor(row)), pair(row));
  }
});

// Classify the writer's choices without reading signatures, bindings or stages back from the rows.
function model(items, wallet) {
  const sources = items.filter(item => item.numbered && !item.damaged);
  let uncertain = false;
  for (const item of items) {
    if (item.damaged) { uncertain = true; continue; }
    if (!item.numbered && item.id !== null) {
      const ids = new Set(sources.filter(s => s.chainIdentity === item.chainIdentity).map(s => s.id));
      if (ids.size !== 1 || !ids.has(item.id)) { uncertain = true; continue; }
    }
    if (item.type === 'native' && item.open && wallet === buyer) return 'present';
  }
  return uncertain ? 'unknown' : 'none';
}

test('two thousand mixed journals agree with the independent payment model', () => {
  let seed = 391;
  const draw = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(n * seed / 2 ** 32);
  };
  const totals = { none: 0, present: 0, unknown: 0 };
  for (let trial = 0; trial < 2000; trial++) {
    const wallet = draw(2) ? buyer : other, rows = [], items = [];
    for (const sample of samples) {
      if (draw(3) === 0) continue;
      const numbered = sample.id !== null && draw(2) === 1, open = draw(2) === 1, damaged = draw(13) === 0;
      const saved = open ? sample.open : sample.done;
      const row = numbered ? structuredClone(saved) : untagged(saved);
      if (damaged) delete row.nonce;
      rows.splice(draw(rows.length + 1), 0, row);
      items.push({ ...sample, numbered, open, damaged });
    }
    const expected = model(items, wallet);
    totals[expected]++;
    assert.equal(walletFactsSync(journalOf(rows), { ...options, wallet, claimsKey: claimsKey(wallet) }).signed, expected, String(trial));
  }
  for (const count of Object.values(totals)) assert.ok(count > 0);
});
