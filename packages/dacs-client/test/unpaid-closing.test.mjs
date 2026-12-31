import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { bindingId } from '../src/dacs/network-binding.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import {
  closeUnpaid, closingText, createProvenUnpaid, paymentFacts, standingOf, walletFacts, walletFactsSync,
} from '../src/dacs/unpaid-closing.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { courses } from './helpers/unpaid-model.mjs';
import { accountId, approved, buyer, claim, claimsKey, digest, intentFor, key, lane, laneFor, now, other as sender, purchase,
  reopen, signText, transfer, world } from './helpers/unpaid-world.mjs';

test('both journal reads verify the same retained records and detect a loss', async t => {
  const { journal } = world(t);
  assert.equal(claimsKey('buyer'), 'devnet/transfer-claims/["test","chain","buyer"]');
  const row = { claims: [claim(1)] };
  await journal.put(claimsKey('buyer'), row);
  assert.deepEqual(journal.entriesSync(), [[claimsKey('buyer'), row]]);
  assert.deepEqual(await journal.entries(), journal.entriesSync());
  const writer = new DatabaseSync(journal.path);
  writer.exec('DELETE FROM records');
  writer.close();
  assert.throws(() => journal.entriesSync(), { code: 'journal-integrity' });
  await assert.rejects(journal.entries(), { code: 'journal-integrity' });
});

test('joined steps see the event, roll back together and run only on a change of status', t => {
  const w = world(t), { ops } = w, { id } = purchase(w);
  assert.throws(() => ops.joinTransition(null), TypeError);
  assert.throws(() => ops.joinTransition(async () => {}), TypeError);
  let calls = 0;
  const leave = ops.joinTransition(operation => {
    calls++;
    assert.equal(inTransaction(w.db), true);
    assert.deepEqual(operation, ops.get(accountId, id));
    assert.equal(ops.history(id).at(-1).type, 'cancelled');
    ops.appendEvent(id, 'joined');
  });
  ops.transition(id, 'agreement_pending', 'agreement_pending');
  assert.equal(calls, 0);
  const cancel = () => ops.transition(id, 'agreement_pending', 'cancelled');
  const stop = ops.joinTransition(() => { throw new Error('stop'); });
  assert.throws(cancel, /stop/);
  stop();
  assert.equal(ops.get(accountId, id).status, 'agreement_pending');
  assert.equal(ops.history(id).length, 2);
  const deferred = ops.joinTransition(() => Promise.resolve());
  assert.throws(cancel, TypeError);
  deferred();
  leave();
  cancel();
  assert.equal(calls, 2);
  assert.equal(ops.history(id).length, 3);
});

const clear = { signed: 'none', claim: 'none' };
const none = { handoff: 'none', ...clear };
const options = { wallet: buyer, claimsKey: claimsKey(buyer), now: now() };
const short = (stage, type = 'native', from = buyer) => ({ stage, signedTransaction: { content: { type, from } } });
const sentence = 'This seller is no longer on your own list, so this purchase was closed. Nothing was paid.';
function close(w, id, args = {}) {
  const { journal, claimsKey, now } = w;
  return closeUnpaid(w, { accountId, id, why: 'admission-ended', holds: () => true, journal, claimsKey, now, ...args });
}

test('wallet evidence counts either lane, held transfers, other senders and expiry at the clock boundary', async t => {
  const { journal } = world(t);
  async function check(signed, claim, args = options) {
    assert.deepEqual(walletFactsSync(journal, args), { signed, claim });
    assert.deepEqual(await walletFacts(journal, args), { signed, claim });
  }
  await journal.put(key, transfer('observed'));
  await journal.put(lane, transfer('broadcast-started', 'storageProgram'));
  await journal.put(claimsKey(buyer), { claims: [claim(-1), claim(0)] });
  await journal.put(claimsKey('other'), { claims: [claim(1)] });
  await check('none', 'none');
  await check('none', 'unknown', { ...options, now: NaN });
  const pending = transfer('pending', 'native', sender);
  await journal.put(intentFor(pending), pending);
  await journal.put(lane, { ...transfer('failed'), failure: { blockNumber: 1, nonceFence: 1 } });
  await check('none', 'none');
  for (const bad of [{}, transfer(''), transfer('failed', 'other'), transfer('observed', 'native', ''),
    { ...transfer('failed'), failure: 'unclear' }, { ...transfer('failed'), failure: { withheld: 1 } }]) {
    await journal.put(key, bad);
    await check('unknown', 'none');
  }
  await journal.put(lane, { ...transfer('failed'), failure: { withheld: true } });
  await journal.put(claimsKey(buyer), { claims: [{}, claim(1), {}] });
  await check('present', 'present');
  await journal.put(key, transfer('broadcast-started'));
  await journal.put(lane, {});
  await journal.put(claimsKey(buyer), { claims: [{ expiresAt: 'unreadable' }, claim(0)] });
  await check('present', 'unknown');
  await journal.put(claimsKey(buyer), {});
  await check('present', 'unknown');
  for (const partial of [{ wallet: '' }, { claimsKey: undefined }]) await check('unknown', 'unknown', { ...options, ...partial });
  journal.close();
  await check('unknown', 'unknown');
});

test('journal stages require consistent transfer evidence on both native prefixes', async () => {
  const hash = 'a'.repeat(64);
  const active = ['pending', 'broadcast-started', 'broadcast-answered', 'broadcast-accepted'];
  const failures = [
    { withheld: true }, { nonceFence: 1, blockNumber: 1 }, { supersededByHash: hash, blockNumber: 1 },
  ];
  const examples = ['devnet/native-transfer/', 'devnet/native-wallet/'].map(prefix => prefix + 'example');
  async function check(record, signed, paths = examples) {
    for (const prefix of paths) {
      const entries = [[prefix, record]];
      const journal = { entriesSync: () => entries, entries: async () => entries };
      const expected = { signed, claim: 'none' };
      assert.deepEqual(walletFactsSync(journal, options), expected, JSON.stringify(entries));
      assert.deepEqual(await walletFacts(journal, options), expected, JSON.stringify(entries));
    }
  }
  for (const [type, from] of [['native', buyer], ['native', sender], ['storageProgram', buyer]]) {
    const open = type === 'native' && from === buyer ? 'present' : 'none';
    for (const stage of [...active, 'observed', 'failed']) {
      const row = short(stage, type, from);
      await check(row, 'unknown');
      const complete = transfer(stage, type, from, 'Listing');
      const paths = [intentFor(complete), laneFor(complete)];
      if (stage === 'failed' && type === 'native') complete.failure = failures[1];
      await check(complete, active.includes(stage) ? open : 'none', paths);
      for (const failure of failures) {
        const valid = stage === 'failed' && (type === 'native' || !('nonceFence' in failure));
        await check({ ...row, failure }, 'unknown');
        await check({ ...complete, failure }, valid ? (failure.withheld ? open : 'none') : 'unknown', paths);
      }
      for (const failure of [undefined, null, false, 'failed', [], {}, { withheld: false }, { withheld: 1 },
        { withheld: true, blockNumber: 1 }, { blockNumber: 1 }, { nonceFence: 2 }, { blockNumber: -1, nonceFence: 2 },
        { blockNumber: 1, nonceFence: null }, { blockNumber: 1, nonceFence: 0 }, { blockNumber: 1, supersededByHash: 'other' },
        { blockNumber: 1, nonceFence: 2, supersededByHash: hash }]) {
        await check({ ...row, failure }, 'unknown');
        await check({ ...complete, failure }, 'unknown', paths);
      }
      for (const extra of [{ withheld: true }, { receipt: {} }, { receipt: null }, { unexpected: 1 },
        { signedTransaction: null }, { signedTransaction: {} }, { signedTransaction: { content: { type } } },
        { signedTransaction: { content: { from } } }]) {
        await check({ ...row, ...extra }, 'unknown');
        await check({ ...complete, ...extra }, 'unknown', paths);
      }
    }
    for (const stage of [null, 1, '', 'other']) {
      await check(short(stage, type, from), 'unknown');
      const complete = transfer(stage, type, from);
      await check(complete, 'unknown', [intentFor(complete), laneFor(complete)]);
    }
    await check({ signedTransaction: { content: { type, from } } }, 'unknown');
  }
});

test('retained transfers bind their stage evidence to one transaction and sender', () => {
  const observed = transfer('observed'), { hash, receipt } = observed;
  const failed = { ...transfer('failed'), failure: { blockNumber: 1, nonceFence: 1 } };
  const storage = transfer('broadcast-started', 'storageProgram');
  function check(row, expected, path = intentFor(row)) {
    assert.equal(walletFactsSync({ entriesSync: () => [[path, row]] }, options).signed, expected, JSON.stringify(row));
  }
  for (const row of [observed, failed, storage]) {
    check(row, 'none');
    check(row, 'none', lane);
    const unsigned = structuredClone(row);
    delete unsigned.signedTransaction.signature;
    check(unsigned, 'unknown');
    check(unsigned, 'unknown', lane);
    check(short(row.stage), 'unknown', key);
    check(short(row.stage), 'unknown', lane);
    check(short(row.stage), 'unknown', 'devnet/native-transfer/example');
    check(row, 'unknown', `devnet/native-transfer/${'b'.repeat(64)}`);
    check(row, 'unknown', 'devnet/native-wallet/["test","chain","other"]');
    for (const field of Object.keys(row)) {
      const partial = { ...row };
      delete partial[field];
      check(partial, 'unknown', intentFor(row));
    }
  }
  for (const field of Object.keys(receipt)) {
    const partial = { ...receipt };
    delete partial[field];
    check({ ...observed, receipt: partial }, 'unknown');
  }
  check({ ...failed, failure: { blockNumber: 1, nonceFence: failed.nonce } }, 'unknown');
  for (const [field, bound] of [['to', 'payee'], ['amount', 'amount']]) {
    const incomplete = structuredClone(observed);
    incomplete.signedTransaction.content[field] = undefined;
    incomplete.receipt[bound] = undefined;
    check(incomplete, 'unknown');
  }
  check({ ...observed, receipt: { ...receipt, payer: 'other' } }, 'unknown');
  check({ ...observed, nonce: 3 }, 'unknown');
  check({ ...failed, failure: { blockNumber: 1, supersededByHash: hash } }, 'unknown');
  check({ ...failed, receipt }, 'unknown');
  check({ ...storage, storageWriteSubmission: 'accepted' }, 'unknown');
  check({ ...storage, storageWriteTries: {} }, 'unknown');
  const accepted = { ...storage, stage: 'broadcast-accepted', storageWriteSubmission: 'accepted',
    storageWriteSubmissionProfile: 'hash-or-validator-relay/v3' };
  check(accepted, 'none');
  const unsigned = structuredClone(accepted);
  delete unsigned.signedTransaction.signature;
  check(unsigned, 'unknown');
  check({ ...accepted, storageWriteSubmission: 'refused-not-validator' }, 'unknown');
  check({ ...accepted, stage: 'broadcast-answered' }, 'unknown');
});

test('only synchronous verification can establish the sender', async () => {
  const row = transfer('observed');
  const entriesSync = () => [[intentFor(row), row]];
  const journal = { entriesSync, entries: entriesSync };
  for (const [mode, body] of [['pending', 'return Promise.resolve(false)'], ['unavailable', 'throw new Error()']]) {
    const url = new URL(`../src/dacs/unpaid-closing.mjs?${mode}`, import.meta.url);
    const hook = registerHooks({ resolve(specifier, context, next) {
      if (specifier === '../signatures.mjs' && context.parentURL === url.href) {
        return { shortCircuit: true, url: `data:text/javascript,export function verifyDemosSignature() { ${body} }` };
      }
      return next(specifier, context);
    } });
    try {
      const proof = await import(url);
      assert.equal(proof.walletFactsSync(journal, options).signed, 'unknown', mode);
      assert.equal((await proof.walletFacts(journal, options)).signed, 'unknown', mode);
    } finally { hook.deregister(); }
  }
});

test('signed rows require consistent binding, storage, fee and receipt fields', () => {
  function check(row) {
    const journal = { entriesSync: () => [[intentFor(row), row]] };
    assert.equal(walletFactsSync(journal, options).signed, 'unknown');
  }
  for (const fields of [{ observedAt: 0, expiresAt: 10000 }, { network: 'TEST' }]) {
    const row = transfer('observed');
    Object.assign(row.networkBinding, fields);
    row.networkBinding.bindingId = bindingId(row.networkBinding);
    row.receipt.network = row.networkBinding.network;
    check(row);
  }
  for (const fallbackDocumentation of [' ', 'x'.repeat(513)]) {
    const row = transfer('observed');
    Object.assign(row.networkBinding.source, { kind: 'stabilised-genesis', fallbackDocumentation });
    check(row);
  }
  const receipt = transfer('observed');
  Object.setPrototypeOf(receipt.receipt, { attribution: receipt.receipt.attribution });
  delete receipt.receipt.attribution;
  receipt.receipt.extra = true;
  check(receipt);
  const gas = transfer('broadcast-started', 'storageProgram');
  gas.storageWriteGas = { fees: { network_fee: 1, rpc_fee: '1000000000', additional_fee: '0' } };
  check(gas);
  for (const edit of [
    op => { delete op.programName; }, op => { op.extra = true; }, op => { op.salt = 'different'; },
    op => { op.encoding = 'xml'; }, op => { op.acl.mode = 'private'; },
    op => { op.metadata.networkBinding.pinVersion = 'different'; }, (_, content) => { content.gcr_edits = [{}, {}, {}, {}]; },
  ]) {
    const row = transfer('broadcast-started', 'storageProgram');
    const { content, signature } = row.signedTransaction;
    edit(content.data[1], content);
    row.hash = row.signedTransaction.hash = digest(content);
    signature.data = signText(buyer, row.hash);
    check(row);
  }
});

test('the proof verifies the exact signed hash across 400 changes of content', t => {
  const w = world(t), op = approved(w);
  for (let i = 0; i < 400; i++) {
    const row = transfer(i % 2 ? 'observed' : 'failed', i % 4 < 2 ? 'native' : 'storageProgram', i % 8 < 4 ? buyer : sender);
    if (row.failure) row.failure = row.signedTransaction.content.type === 'native' ? { blockNumber: 2, nonceFence: 1 } : { withheld: true };
    const journal = { entriesSync: () => [[intentFor(row), row]] };
    const proof = createProvenUnpaid({ ...w, journal });
    assert.equal(proof(op), true);
    row.signedTransaction.content.timestamp += i + 1;
    row.hash = row.signedTransaction.hash = digest(row.signedTransaction.content);
    if (row.receipt) row.receipt.hash = row.hash;
    assert.equal(walletFactsSync(journal, options).signed, 'unknown', String(i));
    assert.equal(proof(op), false);
  }
  assert.deepEqual(w.ops.get(accountId, op.id), op);
});

test('the synchronous proof rereads a purchase and requires the same buyer and all three facts', async t => {
  const w = world(t), { db, ops, transaction, journal } = w;
  const proven = createProvenUnpaid(w);
  const a = approved(w);
  transaction(db, () => {
    for (const op of [purchase(w), purchase(w, 'awaiting_approval'), a]) {
      assert.equal(proven(op), true);
      assert.equal(standingOf(db, op.id, clear), 'unpaid');
      assert.deepEqual(paymentFacts(db, op.id, clear), none);
    }
    for (const other of [null, {}, { ...a, status: 'cancelled' }, { ...a, terms: { buyer: { wallet: 'other' } } }]) {
      assert.equal(proven(other), false);
    }
    for (const change of [{ journal: null }, { journal: {} }, { now: () => NaN },
      { claimsKey: () => { throw new Error(); } }, { now: () => { throw new Error(); } }]) {
      assert.equal(createProvenUnpaid({ ...w, ...change })(a), false);
      assert.equal(close(w, a.id, change).closed, false);
    }
    assert.equal(close(w, a.id, { wallet: { signed: 'none' } }).closed, false);
    assert.deepEqual(close(w, a.id, { accountId: 'other' }), { closed: false, facts: null });
    assert.equal(standingOf(db, 'missing', clear), 'may-be-paid');
    assert.equal(standingOf(db, a.id, { ...clear, claim: 'expired' }), 'may-be-paid');
  });
  const other = reopen(w.dir);
  try {
    await other.journal.put(key, transfer('broadcast-started'));
    transaction(db, () => {
      assert.equal(proven(a), false);
      assert.equal(close(w, a.id).facts.signed, 'present');
    });
    await other.journal.put(key, transfer('observed'));
    await other.journal.put(options.claimsKey, { claims: [claim(1)] });
    transaction(db, () => {
      assert.equal(proven(a), false);
      assert.equal(close(w, a.id).facts.claim, 'present');
    });
    await other.journal.put(options.claimsKey, { claims: [claim(0)] });
    other.ops.transition(a.id, 'approved', 'cancelled');
    transaction(db, () => {
      assert.equal(proven(a), false);
      assert.equal(standingOf(db, a.id, clear), 'ended');
      assert.deepEqual(close(w, a.id), { closed: false, facts: null });
    });
  } finally { other.db.close(); other.journal.close(); }
  journal.close();
  assert.equal(ops.history(a.id).length, 2);
});

test('missing or contradictory handoff evidence keeps the purchase open and its history unchanged', t => {
  const w = world(t), { ops, db } = w;
  for (const status of ['agreement_pending', 'approved']) {
    for (const issue of ['missing', 'unknown', 'given', 'coordinates', 'issued', 'unreadable']) {
      const { id } = purchase(w, status, {
        missing: { paymentRequest: undefined }, unknown: { paymentRequest: 'unknown' },
        given: { paymentRequest: 'handed to the wallet' }, issued: { nativePaymentLaneIssued: true },
      }[issue]);
      if (issue === 'coordinates') w.save(id);
      if (issue === 'unreadable') db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(id);
      const result = close(w, id, { holds: () => assert.fail('reason checked without payment proof') });
      assert.equal(result.closed, false);
      assert.equal(result.facts.handoff, 'unknown');
      assert.equal(paymentFacts(db, id, clear).handoff, 'unknown');
      assert.equal(standingOf(db, id, clear), 'may-be-paid');
      assert.equal(ops.history(id).length, 1);
      assert.equal(db.prepare('SELECT status FROM operations WHERE id = ?').get(id).status, status);
    }
  }
  const a = approved(w);
  db.exec('DROP TABLE write_coordinates');
  assert.equal(close(w, a.id).closed, false);
  assert.equal(standingOf(db, a.id, clear), 'may-be-paid');
  assert.equal(createProvenUnpaid(w)(a), false);
});

test('a closing joins the outer commit and preserves the approved terms and state', t => {
  const w = world(t), { db, transaction, ops } = w, a = approved(w);
  const proven = createProvenUnpaid(w);
  assert.throws(() => transaction(db, () => {
    assert.equal(proven(a), true);
    assert.deepEqual(close(w, a.id), { closed: true, facts: none });
    assert.equal(proven(a), false);
    throw new Error('rollback');
  }), /rollback/);
  assert.deepEqual(ops.get(accountId, a.id), a);
  assert.equal(ops.history(a.id).length, 1);
  transaction(db, () => {
    assert.equal(close(w, a.id, { holds: () => 'yes' }).closed, false);
    assert.equal(close(w, a.id, { why: 'check-failed' }).closed, false);
    const wallet = walletFactsSync(w.journal, options);
    assert.deepEqual(wallet, clear);
    assert.equal(close(w, a.id, { wallet, journal: undefined }).closed, false);
    assert.equal(close(w, a.id, { wallet }).closed, true);
  });
  const saved = ops.get(accountId, a.id);
  assert.equal(saved.status, 'cancelled');
  assert.deepEqual(saved.terms, a.terms);
  assert.equal(saved.state.kept, true);
  assert.equal(saved.state.protocol.paymentRequest, 'no payment request yet');
  assert.equal(closingText(saved.state.protocol), sentence);
  assert.deepEqual(ops.history(a.id).map(e => e.type), ['created', 'closed_unpaid']);
  assert.deepEqual(ops.history(a.id)[1].data, { session: 'aborted-by-self',
    reason: 'withdrawn by us, reason: the seller is no longer on our own list', facts: none });
  assert.equal(db.prepare('SELECT count(*) AS n FROM approvals').get().n, 1);
  assert.throws(() => w.handout(a.id), { code: 'invalid_state' });
  assert.ok(!w.coordinates.get(a.id));
});

test('the saved reason selects a fixed sentence only for an allowed session change', t => {
  const w = world(t);
  for (const session of ['vet-pending', 'negotiate-pending', 'commit-pending', 'settle-pending',
    'draft', 'vet-completed', 'negotiate-completed', 'commit-completed', 'settle-asymmetric',
    'rate-pending', 'audit-pending', 'settle-completed', 'rate-completed', 'substrate-failure-paused', undefined, 'other']) {
    const { id } = purchase(w, 'agreement_pending', { session });
    const allowed = ['vet-pending', 'negotiate-pending', 'commit-pending', 'settle-pending'].includes(session);
    assert.equal(close(w, id, { why: 'records-undecided' }).closed, allowed, session);
    const protocol = w.ops.get(accountId, id).state.protocol;
    assert.equal(closingText(protocol), allowed ? 'The evaluator signed two different results, so this purchase was closed. Nothing was paid.' : null);
  }
  for (const why of ['check-failed', 'check-interrupted', 'record-missing', 'answer-refused', 'seller-check-failed',
    'check-unclear', 'seller-check-unclear', 'admission-ended', 'credential-ended', 'program-updated']) {
    const { id } = purchase(w);
    const failed = ['check-failed', 'answer-refused', 'seller-check-failed', 'check-unclear', 'seller-check-unclear'].includes(why);
    assert.equal(close(w, id, { why }).closed, true);
    const protocol = w.ops.get(accountId, id).state.protocol;
    assert.equal(protocol.session, failed ? 'vet-failed' : 'aborted-by-self');
    assert.match(closingText(protocol), /Nothing was paid\./);
    assert.equal(closingText({ endReason: protocol.endReason + ' ' }), null);
  }
  for (const status of ['agreement_pending', 'awaiting_approval']) {
    const { id } = purchase(w, status);
    assert.equal(close(w, id, { why: 'program-updated', failRow: true }).closed, true);
    const protocol = w.ops.get(accountId, id).state.protocol;
    assert.equal(protocol.session, status === 'agreement_pending' ? 'vet-failed' : 'aborted-by-self');
    assert.equal(closingText(protocol), 'This program was updated before the purchase was paid, so this purchase was closed. Nothing was paid.');
  }
  assert.throws(() => close(w, purchase(w).id, { why: 'constructor' }), TypeError);
  assert.equal(closingText(null), null);
});

test('20,000 seeded purchase courses match the model for proof, standing, closing and replay', async t => {
  const w = world(t), { db, ops } = w;
  const journals = { clear: w.journal, unavailable: null };
  for (const [name, k, row] of [
    ['observed', key, transfer('observed')], ['expired', options.claimsKey, { claims: [claim(0)] }],
    ['sending', lane, transfer('broadcast-started')], ['withheld', key, { ...transfer('failed'), failure: { withheld: true } }],
    ['damaged', key, {}], ['claimed', options.claimsKey, { claims: [claim(1)] }], ['undated', options.claimsKey, { claims: [{}] }],
  ]) {
    const journal = openDurableWalletJournal({ path: join(w.dir, name + '.sqlite'), mode: 'create' });
    t.after(() => journal.close());
    await journal.put(k, row);
    journals[name] = journal;
  }
  const statuses = { uncertain: 'payment_uncertain', handout: 'payment_handoff', settled: 'settled_verified', cancelled: 'cancelled' };
  const events = {
    lane: { nativePaymentLaneIssued: true }, missing: { paymentRequest: undefined },
    handout: { paymentRequest: 'handed to the wallet' }, uncertain: { paymentRequest: 'handed to the wallet' },
  };
  // Read every course on disk. Exercise the commit and replay once for each
  // distinct decision. A blocked proof must never reach the reason or session.
  const decisions = new Map(), starts = new Map();
  const update = db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?');
  let total = 0, closed = 0;
  for (const c of courses()) {
    const { change, evidence, session, start, why, holds } = c;
    const journal = journals[evidence], proven = createProvenUnpaid({ ...w, journal });
    const withCoords = ['coordinates', 'handout', 'uncertain', 'settled'].includes(change);
    const slot = start + withCoords;
    if (!starts.has(slot)) {
      const row = purchase(w, start);
      if (withCoords) w.save(row.id);
      starts.set(slot, row);
    }
    const original = starts.get(slot), { id } = original;
    const protocol = { ...original.state.protocol, session, ...events[change] };
    const state = { ...original.state, protocol };
    const status = statuses[change] ?? start;
    db.exec('BEGIN IMMEDIATE');
    let ready;
    try {
      update.run(status, JSON.stringify(state), id);
      ready = proven(original);
      assert.equal(ready, c.unpaid, String(c.i));
      const reading = walletFactsSync(journal, options);
      assert.equal(standingOf(db, id, reading), c.standing, String(c.i));
      if (c.result.facts) assert.deepEqual(paymentFacts(db, id, reading), c.result.facts, String(c.i));
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const decision = JSON.stringify(ready ? [start, evidence, session, why, holds] : [start, evidence, change]);
    if (!decisions.has(decision)) {
      const before = ops.get(accountId, id);
      const args = { why, holds: () => { assert.equal(ready, true); return holds; }, journal };
      const result = close(w, id, args);
      assert.equal(close(w, id, args).closed, false, String(c.i));
      const saved = ops.get(accountId, id);
      if (result.closed) {
        assert.equal(saved.status, 'cancelled');
        assert.equal(ops.history(id).filter(e => e.type === 'closed_unpaid').length, 1);
        starts.delete(slot);
      } else assert.deepEqual(saved, before);
      decisions.set(decision, result);
    }
    const result = decisions.get(decision);
    assert.deepEqual(result, c.result, String(c.i));
    if (result.closed) closed++;
    total++;
  }
  assert.equal(total, 20_000);
  assert.equal(closed, 549);
});

const worker = fileURLToPath(new URL('./helpers/unpaid-worker.mjs', import.meta.url));

test('closing reads the journal after a transfer is saved and its writer stops', t => {
  const w = world(t), op = approved(w);
  const wallet = walletFactsSync(w.journal, options);
  assert.deepEqual(wallet, { signed: 'none', claim: 'none' });
  const run = step => spawnSync(process.execPath, [worker, w.dir, step, op.id], {
    encoding: 'utf8', input: step === 'transfer' ? JSON.stringify(transfer('broadcast-started')) : undefined,
  });
  const writer = run('transfer');
  assert.equal(writer.signal, 'SIGKILL', writer.stderr);
  const held = { closed: false, facts: { handoff: 'none', signed: 'present', claim: 'none' } };
  assert.deepEqual(close(w, op.id, { wallet }), held);
  const restart = run('restart');
  assert.equal(restart.status, 0, restart.stderr);
  assert.deepEqual(JSON.parse(restart.stdout), { first: held, retry: held });
  assert.deepEqual(w.ops.get(accountId, op.id), op);
});

test('an observation with a withheld failure keeps the approved purchase open across restart', async t => {
  const w = world(t), op = approved(w);
  const history = w.ops.history(op.id);
  const run = step => spawnSync(process.execPath, [worker, w.dir, step, op.id], {
    encoding: 'utf8', input: step === 'contradiction' ? JSON.stringify({ ...transfer('observed'), failure: { withheld: true } }) : undefined,
  });
  const writer = run('contradiction');
  assert.equal(writer.signal, 'SIGKILL', writer.stderr);
  const reading = { signed: 'unknown', claim: 'none' };
  assert.deepEqual(walletFactsSync(w.journal, options), reading);
  assert.deepEqual(await walletFacts(w.journal, options), reading);
  assert.equal(createProvenUnpaid(w)(op), false);
  assert.equal(standingOf(w.db, op.id, reading), 'may-be-paid');
  const restart = run('restart');
  assert.equal(restart.status, 0, restart.stderr);
  const held = { closed: false, facts: { handoff: 'none', ...reading } };
  assert.deepEqual(JSON.parse(restart.stdout), { first: held, retry: held });
  assert.deepEqual(w.ops.history(op.id), history);
  assert.deepEqual(w.ops.get(accountId, op.id), op);
  assert.equal(closingText(op.state.protocol), null);
});

test('a closing and a handout have one winner across processes in either lock order', async t => {
  const w = world(t);
  const a = fork(worker, [w.dir, 'race']), b = fork(worker, [w.dir, 'race']);
  t.after(async () => {
    await Promise.all([a, b].map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }));
  });
  async function message(child) {
    const abort = new AbortController();
    try {
      return await Promise.race([
        once(child, 'message', { signal: abort.signal }).then(([value]) => value),
        once(child, 'exit', { signal: abort.signal }).then(() => assert.fail('worker exited')),
      ]);
    } finally { abort.abort(); }
  }
  assert.deepEqual(await Promise.all([message(a), message(b)]), ['ready', 'ready']);
  for (const first of ['close', 'handout', ...Array(40).fill(null)]) {
    const { id } = approved(w);
    const send = (child, role, order) => child.send({ id, role, order });
    if (first) {
      const holder = first === 'close' ? a : b;
      send(holder, first, 'first');
      assert.equal(await message(holder), 'locked');
    }
    const replies = Promise.all([message(a), message(b)]);
    if (first !== 'close') send(a, 'close', first && 'second');
    if (first !== 'handout') send(b, 'handout', first && 'second');
    const [closed, handout] = await replies;
    const saved = w.ops.get(accountId, id);
    if (first) assert.equal(closed.closed, first === 'close');
    assert.equal(w.ops.history(id).length, 2);
    assert.equal(Boolean(w.coordinates.get(id)), !closed.closed);
    if (closed.closed) {
      assert.equal(handout, 'invalid_state');
      assert.equal(saved.status, 'cancelled');
      assert.equal(closingText(saved.state.protocol), sentence);
    } else {
      assert.equal(handout, 'saved');
      assert.equal(closed.facts.handoff, 'present');
      assert.equal(saved.status, 'payment_handoff');
      assert.equal(closingText(saved.state.protocol), null);
    }
  }
});

test('a killed writer leaves one durable answer on restart after each save and on both sides of closing', t => {
  for (const action of ['approval', 'before', 'after', 'claim', 'transfer', 'handout', 'settled']) {
    const w = world(t);
    let id = action === 'approval' ? '' : approved(w).id;
    if (action === 'settled') w.handout(id);
    const run = step => spawnSync(process.execPath, [worker, w.dir, step, id], {
      encoding: 'utf8', input: step === 'transfer' ? JSON.stringify(transfer('broadcast-started')) : undefined,
    });
    const killed = run(action);
    assert.equal(killed.signal, 'SIGKILL', killed.stderr);
    if (action === 'approval') id = w.db.prepare('SELECT operation_id FROM approvals').get().operation_id;
    const count = event => w.ops.history(id).filter(e => e.type === event).length;
    assert.equal(count('closed_unpaid'), Number(action === 'after'));
    assert.equal(count('challenge_closed'), Number(action === 'after'));
    const restart = run('restart');
    assert.equal(restart.status, 0, restart.stderr);
    const { first, retry } = JSON.parse(restart.stdout);
    assert.equal(first.closed, ['before', 'approval'].includes(action));
    assert.equal(retry.closed, false);
    const saved = w.ops.get(accountId, id);
    const ended = ['approval', 'before', 'after'].includes(action);
    assert.equal(count('closed_unpaid'), Number(ended));
    assert.equal(count('challenge_closed'), Number(ended));
    assert.equal(closingText(saved.state.protocol), ended ? sentence : null);
    if (action === 'handout' || action === 'settled') {
      assert.equal(saved.status, action === 'handout' ? 'payment_handoff' : 'settled_verified');
      if (action === 'handout') assert.equal(first.facts.handoff, 'present');
      assert.equal(saved.state.protocol.nativePaymentLaneIssued, undefined);
      assert.equal(w.db.prepare('SELECT handoffs FROM write_coordinates WHERE operation_id = ?').get(id).handoffs, 1);
    } else {
      assert.equal(saved.status, ended ? 'cancelled' : 'approved');
      assert.ok(!w.coordinates.get(id));
      if (!ended) assert.equal(first.facts[action === 'claim' ? 'claim' : 'signed'], 'present');
    }
  }
});
