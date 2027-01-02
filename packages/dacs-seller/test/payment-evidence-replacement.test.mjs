// A paid order whose signed payment record the chain never executes: the seller signs it again only on the chain's proof, at most three
// times, and the order ends with one record and one delivery. The seller's journal and pass run over the client's adapter and a
// scripted chain (helpers/evidence-replacement-world.mjs); signatures, sends, records and deliveries are counted in every test.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { completeWireEffect, DACS_SELLER_HTTP_PATHS, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { journalStore, lapsedAttempts, reserveEffect } from '../../../dist/wire/journal.js';
import { assertReplacementReads, closeAt, evidenceSeller, FIRST_BLOCK, overAt, slowNode } from './helpers/evidence-replacement-world.mjs';

const { evidenceAdapter, evidenceOf, signText } = await import('../../dacs-client/test/helpers/evidence-write-chain.mjs');
const { signatureDomainPrefix } = await import('../../dacs-client/src/dacs/transaction-signature-domain.mjs');
const { openDurableWalletJournal } = await import('../../dacs-client/src/wallet/durable-journal.mjs');
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { QUALIFIED_NODE_BUILDS } = await import('../src/devnet-demo/deployment-qualification.mjs');
const { createPaymentAskTurns } = await import('../src/dacs/payment-ask-turns.mjs');
const { openEvidenceJournal } = await import('./helpers/evidence-replacement-world.mjs');

const CHILD = fileURLToPath(new URL('./helpers/evidence-replacement-child.mjs', import.meta.url));
const CLOSE_AT = closeAt(FIRST_BLOCK), OVER = overAt(CLOSE_AT), AGENT_MESSAGE_LIMIT = 240;
const lands = (chain) => { chain.onBroadcast = () => {}; };
const drops = (chain) => { chain.onBroadcast = () => 'dropped'; };
const fails = (state) => (chain) => { chain.onBroadcast = () => 'fails'; chain.failedState = state; };
const refuses = (chain) => { chain.onConfirm = () => 'busy'; };

// Losing the broadcast leaves two empty indexes. Replay additionally needs a
// positive drop for just this hash. The chain answers the body lookup itself.
function reportDrop(chain, { hash }) {
  const reply = chain.reply;
  chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === hash && !chain.programs(evidenceOf('a').logicalAddress).includes(hash)
    ? { result: 200, response: { state: 'dropped' }, extra: null, require_reply: false } : reply(message, data);
}

// Advances the chain past the fair-chance window, closes the held write (without freeing it), and advances to 16 blocks past the closing block.
async function closeAndAdvance(s, label = 'a') {
  const closing = Math.max(closeAt(s.chain.head), s.chain.head);
  s.chain.head = closing;
  await s.ask(label);
  s.chain.head = overAt(closing);
  return overAt(closing);
}

async function staysHeld(s, label, code, counts) {
  for (const request of ['the first request', 'the second request']) {
    assert.equal(await s.ask(label), code, request);
    assert.deepEqual(s.counts(label), counts, request);
  }
}

const WAYS = [
  { title: 'was refused at its confirmation', fault: refuses, sends: 0 },
  { title: 'was accepted and never put in a block', fault: drops, sends: 1 },
  { title: 'was recorded in a block as failed, with the status failed', fault: fails('failed'), sends: 1 },
  { title: 'was recorded in a block as failed, with the status included until it says failed', fault: fails('included'), sends: 1, unclear: true },
];
for (const { title, fault, sends, unclear } of WAYS) {
  test(`a paid order whose record ${title} gets one record and one delivery, and the next paid order goes on`, async (t) => {
    const s = await evidenceSeller(t);
    let at = Date.now();
    if (fault === refuses) t.mock.method(Date, 'now', () => at);
    fault(s.chain);
    await s.ask();
    assert.deepEqual(s.counts(), { signatures: 1, sends, records: 0, deliveries: 0 });
    const closing = Math.max(CLOSE_AT, s.chain.head), over = overAt(closing);
    s.chain.head = closing;
    await s.ask('b');
    assert.deepEqual([s.order('b').error?.code, s.counts().signatures], ['signer_lane_busy', 1], 'closing alone frees nothing');
    s.chain.head = over - 1;
    await s.ask('b');
    assert.deepEqual([s.order('b').error?.code, s.counts().signatures], ['signer_lane_busy', 1], 'one block before the end the next order waits');
    s.chain.head = over;
    s.chain.onConfirm = () => {};
    lands(s.chain);
    if (unclear) {
      await s.ask();
      await s.ask('b');
      assert.deepEqual([s.order('b').error?.code, s.counts()], ['signer_lane_busy', { signatures: 1, sends, records: 0, deliveries: 0 }], 'a status that contradicts the body ends nothing');
      s.chain.failedState = 'failed';
    }
    if (fault === refuses) {
      at += 599_999;
      await s.ask();
      assert.deepEqual(s.counts(), { signatures: 1, sends: 0, records: 0, deliveries: 0 });
      assert.equal(s.chain.confirms.length, 1);
      at++;
    }
    await s.ask();
    await s.ask();
    assert.deepEqual(s.counts(), { signatures: 2, sends: sends + 1, records: 1, deliveries: 1 });
    await s.ask('b');
    await s.ask('b');
    assert.deepEqual(s.counts('b'), { signatures: 3, sends: sends + 2, records: 1, deliveries: 1 });
    // The approval of the last write is settled when the wallet next reads that write.
    assert.deepEqual([...s.approval.settled.values()], ['released', 'spent']);
  });
}

test('a paid order whose record was recorded in a block as failed, with the status included, stays held: nothing is signed again', async (t) => {
  const s = await evidenceSeller(t);
  fails('included')(s.chain);
  await s.ask();
  await closeAndAdvance(s);
  lands(s.chain);
  for (const label of ['a', 'b', 'a']) await s.ask(label);
  assert.equal(s.order('b').error?.code, 'signer_lane_busy');
  assert.deepEqual([s.counts().signatures, s.counts().records, s.counts('b').records], [1, 0, 0]);
});

test('a paid order whose record is over does not hold the next paid order, which is asked first', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  s.chain.head = CLOSE_AT;
  await s.ask('b');
  assert.equal(s.order('b').error?.code, 'signer_lane_busy', 'first pass closes without freeing');
  s.chain.head = OVER;
  lands(s.chain);
  await s.ask('b');
  await s.ask('b');
  assert.deepEqual(s.counts('b'), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
  assert.equal(await s.ask(), 'submitted');
  assert.deepEqual(s.counts(), { signatures: 3, sends: 3, records: 1, deliveries: 1 });
  assert.equal(await s.ask(), 'recorded');
  assert.deepEqual(s.counts(), { signatures: 3, sends: 3, records: 1, deliveries: 1 });
});

test('a busy node holds the record, and the same bytes go out at the first request after it answers', async (t) => {
  const s = await evidenceSeller(t);
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  refuses(s.chain);
  for (let request = 0; request < 3; request += 1) assert.equal(await s.ask(), 'outcome_unknown');
  assert.deepEqual(s.counts(), { signatures: 1, sends: 0, records: 0, deliveries: 0 });
  s.chain.onConfirm = () => {};
  assert.equal(s.chain.confirms.length, 1);
  at += 600_000;
  await s.ask();
  await s.ask();
  assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 1, deliveries: 1 });
});

// Every save and every other step of the request that replaces a record, in order. Bytes signed but not saved never left the process,
// so only that stop leads to one more signature.
const STEPS = [
  ...['the end of the first hold', 'the new claim of the number', 'the approval request', 'the approval', 'the key call', 'the new signed bytes'].flatMap((name, put) => ['before', 'after'].map((when) => (
    { title: `${when} ${name} ${put === 5 ? 'are' : 'is'} saved`, point: { put, when }, signatures: put === 5 && when === 'before' ? 3 : 2,
      waits: put + (when === 'after' ? 1 : 0) === 5 }))),
  { title: 'before the kept replacement is confirmed', point: 'confirmation', signatures: 2 },
  { title: 'after the replacement is sent', point: 'send', signatures: 2 },
  { title: 'before the agent keeps the answer for the replacement', point: 'answer', signatures: 2 },
];
for (const { title, point, signatures, waits = false } of STEPS) {
  test(`a seller stopped ${title} ends with one replacement after a restart`, async (t) => {
    const s = await evidenceSeller(t);
    drops(s.chain);
    await s.ask();
    await closeAndAdvance(s);
    if (point === 'answer') drops(s.chain); else lands(s.chain);
    s.stopAt(point);
    await s.ask();
    assert.equal(s.stopped, true, 'the replacement reached that step');
    await s.restart();
    lands(s.chain);
    if (point === 'answer') {
      const now = Date.now(), before = s.counts();
      t.mock.method(Date, 'now', () => now);
      assert.equal(await s.ask(), 'outcome_unknown');
      assert.deepEqual(s.counts(), before);
      reportDrop(s.chain, s.chain.broadcasts[1]);
      Date.now.mock.mockImplementation(() => now + 600_000);
    }
    if (waits) {
      const before = s.counts();
      assert.deepEqual([await s.ask(), await s.ask(), s.counts()], ['signer_lane_busy', 'signer_lane_busy', before], 'nothing is signed or sent before the proof');
      await closeAndAdvance(s);
    }
    await s.ask();
    await s.ask();
    const replaced = [...new Set(s.chain.broadcasts.map(({ hash }) => hash))];
    assert.deepEqual([replaced.length, s.records(), s.counts().signatures, s.counts().deliveries], [2, [replaced[1]], signatures, 1]);
  });
}


test('a replacement stopped before the agent kept its answer is sent again as the same bytes, not refused as unknown', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  await closeAndAdvance(s);
  s.stopAt('answer');
  await s.ask();
  await s.restart();
  const before = s.counts();
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  assert.equal(await s.ask(), 'outcome_unknown');
  assert.deepEqual(s.counts(), before);
  reportDrop(s.chain, s.chain.broadcasts[1]);
  at += 600_000;
  assert.equal(await s.ask(), 'submitted');
  assert.deepEqual(s.chain.broadcasts.at(-1), s.chain.broadcasts[1]);
  assert.equal(s.chain.broadcasts.length, 3);
  assert.deepEqual([s.order('a').error, s.counts().signatures, new Set(s.chain.broadcasts.map(({ hash }) => hash)).size], [null, 2, 2]);
});

test('a missing replacement without a drop waits for its own window, then delivers once', async t => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  await closeAndAdvance(s);
  s.stopAt('answer');
  await s.ask();
  assert.equal(s.stopped, true);
  await s.restart();
  lands(s.chain);
  const at = Date.now();
  t.mock.method(Date, 'now', () => at + 600_000);
  assert.equal(await s.ask(), 'retained_transaction_invalid');
  const before = { signatures: 2, sends: 2, records: 0, deliveries: 0 };
  assert.deepEqual(s.counts(), before);
  const closingTime = at + 86_400_000;
  Date.now.mock.mockImplementation(() => closingTime);
  await closeAndAdvance(s);
  assert.deepEqual(s.counts(), before);
  // The failed retry at the close reserved another ten minutes for this hash.
  // Its window proof alone cannot authorize a new signature during that wait.
  for (const elapsed of [5_000, 599_999]) {
    Date.now.mock.mockImplementation(() => closingTime + elapsed);
    assert.equal(await s.ask(), 'outcome_unknown');
    assert.deepEqual(s.counts(), before);
  }
  Date.now.mock.mockImplementation(() => closingTime + 600_000);
  assert.equal(await s.ask(), 'submitted');
  assert.equal(await s.ask(), 'recorded');
  assert.deepEqual(s.counts(), { signatures: 3, sends: 3, records: 1, deliveries: 1 });
  assert.equal(new Set(s.chain.broadcasts.map(tx => tx.hash)).size, 3);
});

// Two seller processes replace the record of the order `a`. With `forced` the second one is held at its first block read, which it asks
// while the kept record is the live one, until the first one has ended, and one short read meets the commit of the first one's new row.
async function replaceTogether(t, forced) {
  const s = await evidenceSeller(t), { directory, chain, approval } = s;
  const reservations = openDurableWalletJournal({ path: join(directory, 'reservations.sqlite'), mode: 'create' });
  const first = evidenceAdapter({ chain, journal: reservations, approval }), evidence = openEvidenceJournal({ directory, wallet: first });
  drops(chain);
  await evidence.ensureEvidence({ ...evidenceOf('a'), expectedJournalId: evidence.journalId, authorize: () => true });
  chain.head = CLOSE_AT;
  await first.adapter.readTransactionState({ txHash: chain.broadcasts[0].hash });
  evidence.close();
  reservations.close();
  chain.head = OVER;
  lands(chain);
  const targets = { ...approval, handle: chain.handle, program: async (url) => { const answer = await chain.fetchImpl(url); return { status: answer.status, body: await answer.json() }; } };
  const reading = Promise.withResolvers();
  let held = false;
  const sellers = [0, 1].map((index) => {
    const child = fork(CHILD, forced ? [directory, '20000', index === 0 ? 'row-once' : 'none'] : [directory]), seller = { child };
    seller.ready = new Promise((resolve) => { seller.isReady = resolve; });
    seller.done = new Promise((resolve, reject) => { seller.isDone = resolve; child.once('exit', (code) => reject(new Error(`TEST-the seller process exited with ${code}`))); });
    child.on('message', async ({ id, target, args = [] }) => {
      if (target === 'ready') { seller.isReady(); return; }
      if (target === 'done') { seller.isDone(args[0]); return; }
      if (forced && index === 1 && !held && target === 'handle' && args[0].params[0].message === 'getBlockByNumber') {
        held = true;
        reading.resolve();
        await sellers[0].done;
      }
      try { child.send({ id, value: await targets[target](...args) }); } catch (error) { child.send({ id, error: { code: error.code, message: error.message } }); }
    });
    return seller;
  });
  await Promise.all(sellers.map(({ ready }) => ready));
  sellers[1].child.send({ id: 'go' });
  if (forced) await Promise.race([reading.promise, sellers[1].done]);
  sellers[0].child.send({ id: 'go' });
  const answers = await Promise.all(sellers.map(({ done }) => done)), hashes = new Set(chain.broadcasts.map(({ hash }) => hash));
  assert.equal(answers[0].signatures + answers[1].signatures, 1, JSON.stringify(answers));
  assert.deepEqual([hashes.size, s.records().length], [2, 1], JSON.stringify(answers));
  if (forced) assert.deepEqual([held, answers[0].status, answers[0].signatures, chain.broadcasts.length], [true, 'submitted', 1, 2], JSON.stringify(answers));
  await s.ask();
  assert.deepEqual([s.order('a').deliveries.size, s.records()], [1, [[...hashes][1]]]);
}

test('two seller processes that replace the same record at once sign one replacement', { timeout: 60_000 }, (t) => replaceTogether(t, false));

test('a replacement whose commit meets a short read of the other seller is kept and sent once', { timeout: 60_000 }, (t) => replaceTogether(t, true));

test('a record that lands after its replacement was sent is the one record of the order, and nothing more is signed', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  await closeAndAdvance(s);
  await s.ask();
  const [first, second] = s.chain.broadcasts.map(({ hash }) => hash);
  assert.notEqual(second, undefined, 'a replacement was sent');
  s.chain.injectConfirmed(first);
  await s.ask();
  await s.restart();
  await s.ask();
  assert.deepEqual([s.records(), [...s.order('a').deliveries], s.counts().signatures], [[first], [first], 2]);
  // The journal keeps it as the live record again, also for a request that raced with the readback.
  const { logicalAddress } = evidenceOf('a');
  const answer = await s.journal.ensureEvidence({ ...evidenceOf('a'), expectedJournalId: s.journal.journalId, authorize: () => true, attempt: { outcome: 'sent', answer: { status: 'submitted', txHash: second } } });
  assert.deepEqual([answer, (await s.journal.readSignedProjection({ logicalAddress })).hash, s.chain.broadcasts.length], [{ status: 'applied', txHash: first }, first, 2]);
  // The replacement that was sent holds the signer until its own end is proven, also when its number is used.
  lands(s.chain);
  await staysHeld(s, 'b', 'signer_lane_busy', { signatures: 2, sends: 2, records: 0, deliveries: 0 });
  await s.ask('b');
  assert.deepEqual([s.order('b').error?.code, s.counts('b')], ['signer_lane_busy', { signatures: 2, sends: 2, records: 0, deliveries: 0 }]);
});

test('two records of one order that both show as executed count as one', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  await closeAndAdvance(s);
  lands(s.chain);
  await s.ask();
  const [first] = s.chain.broadcasts;
  s.chain.record(first, 'confirmed');
  await s.ask();
  await s.ask();
  assert.deepEqual([s.records().length, s.counts().deliveries, s.counts().signatures], [2, 1, 2]);
});

async function checkUsedNumber(s) {
  const answers = [];
  for (const request of ['the first request', 'the second request']) {
    answers.push(await s.ask());
    assert.deepEqual(s.counts(), ONE_SIGNED, request);
  }
  await staysHeld(s, 'b', 'signer_lane_busy', ONE_SIGNED);
  assert.deepEqual(s.chain.broadcasts.map(({ content }) => content.nonce), [1]);
  assert.deepEqual(answers, [HELD, HELD]);
  await assertUsedNumberHeld(s);
}

async function assertUsedNumberHeld(s) {
  const { hash } = s.chain.broadcasts[0];
  assert.equal(s.order('a').answer.txHash, hash);
  assert.equal((await s.journal.readSignedProjection(evidenceOf('a'))).hash, hash);
  assert.deepEqual(s.counts(), ONE_SIGNED);
}

async function deliverAfterWindow(s) {
  await assertUsedNumberHeld(s);
  const next = s.chain.number + 1;
  await closeAndAdvance(s);
  assert.deepEqual(s.counts(), ONE_SIGNED);
  assert.equal(await s.ask(), 'submitted');
  assert.equal(await s.ask(), 'recorded');
  assert.deepEqual(s.chain.broadcasts.map(tx => tx.content.nonce), [1, next]);
  assert.deepEqual(s.counts(), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
}

test('a record whose number another transaction used stays held and is not signed again, also once the history shows which one', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  assert.deepEqual(s.counts(), ONE_SIGNED);
  s.chain.spend();
  lands(s.chain);
  for (const history of [{ result: 503, response: null }, { result: 200, response: 'TEST-no-list' }, { result: 200, response: [] }]) {
    s.chain.reply = (message) => (message === 'getTransactionHistory' ? { require_reply: false, extra: null, ...history } : undefined);
    s.chain.onConfirm = () => 'busy';
    await s.ask();
    assert.deepEqual(s.counts(), ONE_SIGNED);
    await s.ask('b');
    assert.deepEqual([s.order('b').error.code, s.counts()], ['signer_lane_busy', { signatures: 1, sends: 1, records: 0, deliveries: 0 }], JSON.stringify(history));
  }
  s.chain.reply = () => {};
  s.chain.onConfirm = () => {};
  await checkUsedNumber(s);
  await deliverAfterWindow(s);
});

test('a retained record waits for its own proof before one signature at the next number', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  s.chain.spend();
  lands(s.chain);
  s.chain.onConfirm = () => 'busy';
  for (const history of [{ result: 503, response: null }, { result: 200, response: 'TEST-no-list' }, { result: 200, response: [] }, null]) {
    s.chain.reply = (message) => (history !== null && message === 'getTransactionHistory' ? { require_reply: false, extra: null, ...history } : undefined);
    await s.ask();
    await s.ask('b');
    assert.deepEqual([s.order('b').error.code, s.counts()], ['signer_lane_busy', { signatures: 1, sends: 1, records: 0, deliveries: 0 }], JSON.stringify(history));
  }
  s.chain.onConfirm = () => {};
  await s.restart();
  await s.ask();
  assert.deepEqual([s.counts().signatures, s.records(), new Set(s.chain.broadcasts.map(({ hash }) => hash)).size], [1, [], 1], 'after a restart too');
  await closeAndAdvance(s);
  assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
  await s.ask();
  await s.ask();
  assert.deepEqual([s.counts(), s.chain.broadcasts.map(({ content }) => content.nonce)], [{ signatures: 2, sends: 2, records: 1, deliveries: 1 }, [1, 2]]);
});

test('a closed record whose number another transaction then used is replaced exactly once, at the next number, when its own window is read to the end', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  s.chain.head = CLOSE_AT;
  await s.ask('b');
  s.chain.spend();
  lands(s.chain);
  s.chain.head = OVER - 1;
  await s.ask();
  assert.deepEqual(s.counts().signatures, 1, 'one block before the end it is held');
  s.chain.head = OVER;
  for (let request = 0; request < 3; request += 1) await s.ask();
  assert.deepEqual([s.counts(), s.chain.broadcasts.map(({ content }) => content.nonce)], [{ signatures: 2, sends: 2, records: 1, deliveries: 1 }, [1, 2]]);
});

// What a node may answer while the window of a record is read, each of which leaves the record held.
const LAST_READ = (data) => data?.blockNumber === OVER;
const block = (response) => ({ result: 200, response, require_reply: false, extra: null });
const UNPROVEN = [
  { title: 'a block of its window is not there', reply: (message, data) => (message === 'getBlockByNumber' && data.blockNumber === CLOSE_AT + 3 ? block(null) : undefined) },
  { title: 'a block of its window cannot be read', reply: (message, data) => (message === 'getBlockByNumber' && data.blockNumber === CLOSE_AT + 3 ? { ...block(null), result: 500 } : undefined) },
  { title: 'a block of its window does not follow the one before it',
    reply: (message, data) => (message === 'getBlockByNumber' && data.blockNumber === CLOSE_AT + 3 ? block({ number: data.blockNumber, hash: 'c'.repeat(64), status: 'confirmed', content: { previousHash: 'd'.repeat(64), ordered_transactions: [] } }) : undefined) },
  { title: 'the node reports another build at the end of the read',
    reply: (message, data, s) => { if (message === 'getBlockByNumber' && LAST_READ(data)) s.chain.room10 = false; } },
  { title: 'the connection changes between two reads',
    reply: (message, data, s) => { if (message === 'getBlockByNumber' && LAST_READ(data)) s.chain.connection = `TEST-connection-${s.chain.broadcasts.length}-later`; } },
  { title: 'the seller restarts between two reads', restart: true,
    reply: (message, data) => { if (message === 'getBlockByNumber' && LAST_READ(data)) throw new Error('TEST-the process stopped'); } },
];
for (const { title, reply, restart = false } of UNPROVEN) {
  test(`a record stays held while ${title}, and is replaced exactly once after a full read`, async (t) => {
    const s = await evidenceSeller(t);
    drops(s.chain);
    await s.ask();
    await closeAndAdvance(s);
    s.chain.reply = (message, data) => reply(message, data, s);
    await s.ask();
    assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
    s.chain.reply = () => undefined;
    s.chain.room10 = true;
    if (restart) await s.restart();
    lands(s.chain);
    for (let request = 0; request < 3; request += 1) await s.ask();
    assert.deepEqual(s.counts(), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
  });
}

// The route check is asked once at the end of the proof that frees the reservation, and once in the read after it, before the replacement is
// signed. The one of a real connection refuses when that connection is gone, and every later answer is then on another connection.
for (const [how, other] of [['refuses', () => { throw new Error('The proof connection changed'); }], ['names another connection', () => 'TEST-other-connection']]) {
  for (const nth of [1, 2]) test(`a record is not replaced when route check ${nth} ${how}, and is replaced exactly once after a full read`, async (t) => {
    const s = await evidenceSeller(t), { connection } = s.chain;
    drops(s.chain);
    await s.ask();
    await closeAndAdvance(s);
    lands(s.chain);
    let checks = 0;
    Object.defineProperty(s.chain, 'connection', { configurable: true, get() {
      if (/\bcheckRoute\b/.test(new Error().stack)) checks += 1;
      return checks >= nth ? other() : connection;
    } });
    const { active } = await s.wallet.reservation();
    await s.ask();
    assert.ok(checks >= nth, 'the route check was asked');
    assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
    // Without the first check the proof is not complete. With it the proof stands, and only the replacement waits.
    const kept = await s.wallet.reservation(), { txHash, closed } = active.signed;
    assert.deepEqual(kept.active, nth === 1 ? active : null);
    if (nth === 2) assert.deepEqual(kept.closedBlocks, { [txHash]: { ...closed.block, build: closed.build, nonce: active.nonce } });
    Object.defineProperty(s.chain, 'connection', { configurable: true, writable: true, value: connection });
    for (let request = 0; request < 3; request += 1) await s.ask();
    assert.deepEqual(s.counts(), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
  });
}

test('a held record that appears in a block later is the one record of the order, also after another transaction used its number', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  await closeAndAdvance(s);
  s.chain.reply = (message) => (message === 'getNetworkInfo' ? { result: 500, response: null, require_reply: false, extra: null } : undefined);
  await s.ask();
  s.chain.reply = () => undefined;
  const [first] = s.chain.broadcasts;
  s.chain.record(first, 'confirmed', s.chain.head);
  s.chain.spend();
  lands(s.chain);
  for (let request = 0; request < 3; request += 1) await s.ask();
  assert.deepEqual([s.records(), [...s.order('a').deliveries], s.counts().signatures, s.chain.broadcasts.length], [[first.hash], [first.hash], 1, 1]);
});

test('a record whose number another write for the same address used is never signed again', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  const { to, data } = s.chain.broadcasts[0].content;
  s.chain.spend({ type: 'storageProgram', to, data: ['storageProgram', { ...data[1], metadata: { logicalAddress: 'TEST-other' } }] });
  await checkUsedNumber(s);
  s.chain.onConfirm = () => 'busy';
  for (let request = 0; request < 2; request += 1) await s.ask();
  await closeAndAdvance(s);
  assert.equal(await s.ask(), 'wallet_journal_conflict');
  assert.match(s.order('a').error.message, /another write for the same address/);
  assert.equal(await s.ask(), 'wallet_journal_conflict');
  assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
});

test('while an ended record has no clear answer from the chain nothing is signed for its order, and one replacement is signed once it has', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  await closeAndAdvance(s);
  const attempt = { outcome: 'sent', answer: s.order('a').answer };
  assert.equal((await s.journal.reconcilePaymentEvidence({ ...evidenceOf('a'), attempt })).status, 'unsigned', 'the record is ended and none is live');
  s.chain.reply = (message) => (message === 'getTransactionStatus' ? { result: 500, response: null, require_reply: false, extra: null } : undefined);
  for (let request = 0; request < 2; request += 1) {
    assert.equal(await s.ask(), 'wallet_journal_conflict');
    assert.match(s.order('a').error.message, /no clear answer from the chain; nothing is signed again/);
    assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
  }
  s.chain.reply = () => undefined;
  lands(s.chain);
  await s.ask();
  assert.deepEqual(s.counts(), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
});

test('a record that failed four times stops for a person with a plain text, and a late one still finishes the order', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await s.ask();
    assert.equal(s.counts().signatures, attempt, `signature ${attempt}`);
    await closeAndAdvance(s);
  }
  for (let request = 0; request < 2; request += 1) {
    assert.equal(await s.ask(), 'payment_evidence_person_required');
    await s.restart();
  }
  const { message } = s.order('a').error;
  assert.ok(message.length <= AGENT_MESSAGE_LIMIT, `${message.length} characters`);
  assert.match(message, /signed 4 times.*Nothing more is signed.*a person must check/);
  assert.deepEqual(s.counts(), { signatures: 4, sends: 4, records: 0, deliveries: 0 });
  // Each signature ran as an operation of its own, which a stop of the first one also covers.
  const first = `payment-evidence-sign-${sha256Hex(evidenceOf('a').logicalAddress)}`, signing = s.operations.filter(({ operationId }) => operationId.startsWith(first));
  assert.deepEqual(signing.map(({ operationId, suspensionOf }) => [operationId, suspensionOf]), [[first, undefined], ...[2, 3, 4].map((attempt) => [`${first}-${attempt}`, [first]])]);
  // Another order is not held by it, and the last one of the four landing late is the record.
  s.chain.injectConfirmed(s.chain.broadcasts[3].hash);
  await s.ask();
  assert.deepEqual(s.counts(), { signatures: 4, sends: 4, records: 1, deliveries: 1 });
});

test('a record signed before the switch of the signature form is held until the chain proves it is over, and its replacements in the new form count among the three', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  s.chain.activationHeight = FIRST_BLOCK + 1;
  for (const head of [FIRST_BLOCK + 1, CLOSE_AT, OVER - 1]) {
    s.chain.head = head;
    assert.deepEqual([await s.ask(), await s.ask('b')], ['wallet_journal_conflict', 'signer_lane_busy'], `block ${head}`);
    const { message } = s.order('a').error;
    assert.match(message, /earlier signature form; it stays held until the chain proves that it can never be executed/);
    assert.ok(message.length <= AGENT_MESSAGE_LIMIT, `${message.length} characters`);
    assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
  }
  s.chain.head = OVER;
  for (let attempt = 2; attempt <= 4; attempt += 1) {
    await s.ask();
    assert.deepEqual([s.counts().signatures, s.counts().sends], [attempt, attempt], `signature ${attempt}`);
    await closeAndAdvance(s);
  }
  assert.equal(await s.ask(), 'payment_evidence_person_required');
  const formOf = ({ hash, signature }) => ['', signatureDomainPrefix(1)].find((prefix) => signature.data === signText(`${prefix}${hash}`));
  assert.deepEqual(s.chain.broadcasts.map(formOf), ['', ...Array(3).fill(signatureDomainPrefix(1))]);
  assert.deepEqual(s.counts(), { signatures: 4, sends: 4, records: 0, deliveries: 0 });
});

test('a record signed before the switch of the signature form is held until proven over, then replaced once in the new form and delivered once', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  s.chain.activationHeight = FIRST_BLOCK + 1;
  for (const head of [FIRST_BLOCK + 1, CLOSE_AT, OVER - 1]) {
    s.chain.head = head;
    assert.deepEqual([await s.ask(), await s.ask('b')], ['wallet_journal_conflict', 'signer_lane_busy'], `block ${head}`);
    assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
  }
  s.chain.head = OVER;
  lands(s.chain);
  await s.ask();
  await s.ask();
  const formOf = ({ hash, signature }) => ['', signatureDomainPrefix(1)].find((prefix) => signature.data === signText(`${prefix}${hash}`));
  assert.deepEqual(s.chain.broadcasts.map(formOf), ['', signatureDomainPrefix(1)]);
  assert.deepEqual(s.chain.broadcasts.map((tx) => tx.content.nonce), [1, 1]);
  assert.deepEqual(s.counts(), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
});

// The claims of one paid order on a slow node, with the times of the production host: 45 s for one wallet read, a lease of 300 s, and an
// ask of the operator that ends 90 s before the lease does.
const LEASE_MS = 300_000, ASK_MARGIN_MS = 90_000, WALLET_READ_MS = 45_000, SLOW_READ_MS = 400, SLOWER_READ_MS = 1_400, HELD_READ_MS = 2_000;
const ONE_SIGNED = { signatures: 1, sends: 1, records: 0, deliveries: 0 };
const HELD = 'wallet_journal_conflict', THREE_SIGNED = { signatures: 3, sends: 3, records: 0, deliveries: 0 }, DELIVERED = { signatures: 4, sends: 4, records: 1, deliveries: 1 };

/**
 * A seller with `copies` signed records, the last one over too, still live or ended when `live` is false. Other writes
 * took the numbers of the first `used` records. `claim(atAsk)` is one payment claim, with the agent's own reads around the journal's and
 * `atAsk()` run while the operator is asked. It resolves `{ answer, ms, afterAskMs }`: how long it ran, and how long after the operator's
 * answer (null when the operator was not asked).
 */
async function slowClaims(t, { live = true, used = 0, legacy = false, copies = 3 }) {
  const s = await evidenceSeller(t, { readTimeoutMs: WALLET_READ_MS }), node = slowNode(t, s, SLOW_READ_MS);
  const runPaymentClaim = createPaymentAskTurns({ keepMs: LEASE_MS, monotonic: () => node.now });
  drops(s.chain);
  for (let signed = 1; signed <= copies; signed += 1) {
    await s.ask();
    await closeAndAdvance(s);
    if (signed <= used || (signed === copies && !live)) await s.journal.reconcilePaymentEvidence({ ...evidenceOf('a'), attempt: { outcome: 'sent', answer: s.order('a').answer } });
    if (signed <= used) s.chain.spend();
  }
  assert.deepEqual(s.counts(), { signatures: copies, sends: copies, records: 0, deliveries: 0 });
  if (legacy) {
    // All three rows ended. With today's saved proofs the short hash checks
    // fit at 1.4 s per read. An older journal has to prove each window again.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(s.directory, 'evidence.sqlite'));
    try {
      const changed = db.prepare("UPDATE journal_meta SET value = 'number-unused' WHERE key LIKE 'never-executed:%'").run();
      assert.equal(changed.changes, 3);
    } finally { db.close(); }
  }
  lands(s.chain);
  async function claim(atAsk = () => {}) {
    const from = node.now;
    let answeredAt = null;
    s.approval.script.push(() => { atAsk(); answeredAt = node.now; });
    const answer = await node.run(() => runPaymentClaim({ jobId: evidenceOf('a').jobId, asks: true, windowMs: () => from + LEASE_MS - ASK_MARGIN_MS - node.now }, async () => {
      await node.reads(5);
      const code = await s.ask('a', { recheck: () => node.reads(4) });
      await node.reads(4);
      return code;
    }));
    s.approval.script.length = 0;
    return { answer, ms: node.now - from, afterAskMs: answeredAt === null ? null : node.now - answeredAt };
  }
  return { s, node, claim };
}

for (const { title, ...state } of [
  { title: 'the third one live, all signed with one number' },
  { title: 'the third one ended, all signed with one number', live: false },
  { title: 'the third one live, the earlier numbers used by other writes', used: 2 },
  { title: 'the third one ended, the earlier numbers used by other writes', used: 2, live: false },
  { title: 'all three numbers used by other writes', used: 3 },
]) {
  test(`at 0.4 s per read a claim over a record replaced twice ends inside its lease and the time kept after the operator's answer: ${title}`, async (t) => {
    const { s, claim } = await slowClaims(t, state);
    const { answer, ms, afterAskMs } = await claim();
    assert.equal(answer, 'submitted');
    assert.ok(afterAskMs !== null && afterAskMs <= ASK_MARGIN_MS, `${afterAskMs} ms after the operator's answer`);
    assert.ok(ms <= LEASE_MS, `${ms} ms in all`);
    assert.deepEqual(s.counts(), DELIVERED);
  });
}

for (const live of [true, false]) {
  test(`at 1.4 s per read a claim over a record replaced twice is held inside its lease before the operator is asked, and nothing is signed: the third one ${live ? 'live' : 'ended'}`, async (t) => {
    const { s, node, claim } = await slowClaims(t, { live, legacy: !live });
    node.readMs = SLOWER_READ_MS;
    const { ms, afterAskMs } = await claim();
    assert.ok(ms <= LEASE_MS, `${ms} ms in all`);
    assert.deepEqual([afterAskMs, s.counts()], [null, THREE_SIGNED]);
  });
}

// While the proof cannot be read, a live record whose bytes were closed is held before its send, and an ended one before a new signature.
for (const [third, live, refusal] of [['live', true, HELD], ['ended', false, HELD]]) {
  test(`claims that a slow node holds end inside their lease and spend none of the 16 attempts, and the first ones on a faster node deliver once: the third record ${third}`, async (t) => {
    const { s, node, claim } = await slowClaims(t, { live, legacy: !live }), directory = mkdtempSync(join(tmpdir(), 'evidence-replacement-wire-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const operation = { seller: evidenceOf('a').writer, jobId: '01J8N4YV7YVYQ4DB7M8T4C7W0A', path: DACS_SELLER_HTTP_PATHS.payments };
    const wire = openWireRequestJournal(directory, { leaseMs: LEASE_MS, clock: () => 1_793_102_400_000 + node.now });
    // One buyer request: it takes the order's next attempt, and the claim gives it back without an outcome.
    const request = async (number) => {
      const effect = reserveEffect(journalStore(wire), { ...operation, key: sha256Hex(`key-${number}`), binding: sha256Hex('binding'), requestHash: sha256Hex(`request-${number}`) });
      const { answer, ms } = await claim();
      assert.ok(ms <= LEASE_MS, `claim ${number}: ${ms} ms`);
      completeWireEffect(wire, effect, null);
      return answer;
    };
    node.readMs = 3_000; // Even with finished proofs kept, all twenty claims still hold.
    const asked = s.approval.prepared.length;
    for (let number = 1; number <= 20; number += 1) assert.equal(await request(number), refusal, `claim ${number}`);
    assert.deepEqual([lapsedAttempts(wire, operation), s.approval.prepared.length, s.counts()], [0, asked, THREE_SIGNED]);
    node.readMs = SLOW_READ_MS;
    assert.deepEqual([await request(21), await request(22)], ['submitted', 'recorded']);
    assert.deepEqual([lapsedAttempts(wire, operation), s.counts()], [0, DELIVERED]);
  });
}

test('two saved records at 2.1 s per read hold before approval and a faster retry delivers once', async t => {
  const { s, node, claim } = await slowClaims(t, { copies: 2 });
  const held = s.counts(), asks = s.approval.prepared.length;
  node.readMs = 3_000;
  assert.equal((await claim()).answer, HELD);
  await s.restart();
  node.readMs = 2_100;
  const slow = await claim();
  assert.deepEqual([slow.answer, slow.afterAskMs, s.approval.prepared.length, s.counts()], [HELD, null, asks, held]);
  node.readMs = SLOWER_READ_MS;
  const retry = await claim();
  assert.equal(retry.answer, 'submitted');
  assert.ok(retry.afterAskMs > 0 && retry.afterAskMs <= ASK_MARGIN_MS);
  assert.equal((await claim()).answer, 'recorded');
  assert.deepEqual(s.counts(), { signatures: 3, sends: 3, records: 1, deliveries: 1 });
});

test('with three saved proofs a held claim can deliver at 1.4 s per read', async (t) => {
  const { s, node, claim } = await slowClaims(t, { live: false });
  node.readMs = 3_000;
  const { ms, afterAskMs } = await claim();
  assert.ok(ms <= LEASE_MS, `${ms} ms in all`);
  assert.deepEqual([afterAskMs, s.counts()], [null, THREE_SIGNED]);
  node.readMs = SLOWER_READ_MS;
  const next = await claim();
  assert.ok(next.ms <= LEASE_MS);
  assert.deepEqual([next.answer, next.afterAskMs, s.counts()], ['submitted', 51_800, DELIVERED]);
});

test('a claim asks for approval once its remaining time covers the signing checks', async (t) => {
  const { s, node, claim } = await slowClaims(t, { used: 3 });
  node.readMs = 3_000;
  const { answer, ms, afterAskMs } = await claim();
  assert.deepEqual([answer, afterAskMs, s.counts()], [HELD, null, THREE_SIGNED]);
  assert.ok(ms <= LEASE_MS, `${ms} ms`);
  node.readMs = HELD_READ_MS;
  const held = await claim();
  assert.ok(held.ms <= LEASE_MS);
  assert.deepEqual([held.answer, held.afterAskMs, s.counts()], [HELD, null, THREE_SIGNED]);
  node.readMs = SLOWER_READ_MS;
  const hashes = s.chain.broadcasts.map(tx => tx.hash), calls = [], { handle } = s.chain;
  s.chain.handle = body => { calls.push(body.params[0]); return handle(body); };
  const next = await claim(() => { calls.push({ message: 'approval' }); });
  assert.ok(next.ms <= LEASE_MS);
  assert.deepEqual([next.answer, next.afterAskMs, s.counts()], ['submitted', 51_800, DELIVERED]);
  assertReplacementReads(calls, hashes);
  node.readMs = SLOW_READ_MS;
  assert.equal((await claim()).answer, 'recorded');
  assert.deepEqual(s.counts(), DELIVERED);
});

test('a claim whose shared time cannot cover the proofs again before the signature is held before the operator is asked', async (t) => {
  const { s, node, claim } = await slowClaims(t, { used: 3, legacy: true });
  node.readMs = HELD_READ_MS;
  const { answer, ms, afterAskMs } = await claim();
  assert.deepEqual([answer, afterAskMs, s.counts()], [HELD, null, THREE_SIGNED]);
  assert.ok(ms <= LEASE_MS, `${ms} ms`);
  node.readMs = SLOW_READ_MS;
  assert.equal((await claim()).answer, 'submitted');
  assert.deepEqual(s.counts(), DELIVERED);
});

test('the proofs that let a replacement be signed are made after the operator\'s answer: one that is unclear by then signs nothing', async (t) => {
  const { s, claim } = await slowClaims(t, { used: 2 }), [first] = s.chain.broadcasts;
  const { answer, afterAskMs } = await claim(() => {
    s.chain.reply = (message, data) => (message === 'getTransactionStatus' && data.hash === first.hash ? { result: 500, response: null, require_reply: false, extra: null } : undefined);
  });
  assert.equal(answer, HELD);
  assert.match(s.order('a').error.message, /no clear answer from the chain; nothing is signed again/);
  assert.deepEqual([afterAskMs !== null, s.counts()], [true, THREE_SIGNED]);
  s.chain.reply = () => undefined;
  assert.equal((await claim()).answer, 'submitted');
  assert.deepEqual(s.counts(), DELIVERED);
});

test('every qualified node build without referenceBlockRoom10 is matched by the proof\'s verified-build rule', () => {
  // The proof closes signed bytes first and counts 11 + 5 blocks from the saved closing block; on a node without
  // forks.referenceBlockRoom10 it accepts only commits identified by qualified deployment evidence on the same connection.
  assert.deepEqual(QUALIFIED_NODE_BUILDS.map(({ commit }) => commit), ['e6af8f4023fa4e77f482503dae97f1ca00834bf9']);
});

test('after the signature switch the original proof permits one record at the next number and one delivery', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  s.chain.spend();
  s.chain.activationHeight = FIRST_BLOCK + 2;
  s.chain.head = s.chain.activationHeight;
  lands(s.chain);
  s.chain.reply = message => message === 'getTransactionHistory' ? { result: 503, response: null, require_reply: false, extra: null } : undefined;
  assert.equal(await s.ask(), 'wallet_journal_conflict');
  assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });

  s.chain.reply = () => {};
  await closeAndAdvance(s);
  assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
  await s.ask();
  await s.ask();
  assert.deepEqual(s.counts(), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
  const [first, next] = s.chain.broadcasts;
  assert.deepEqual([first.content.nonce, next.content.nonce], [1, 2]);
  assert.equal(first.signature.data, signText(first.hash));
  assert.equal(next.signature.data, signText(signatureDomainPrefix(1) + next.hash));
});

// Keep the refusal in a seller checkpoint while the wallet's actual reservation changes underneath it.
async function savedWait(s) {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdirSync } = await import('node:fs');
  const { paymentAnchorError } = await import('../src/dacs/payment-evidence-refusal.mjs');
  const { withEvidenceWait } = await import('../src/cli/payment-evidence-wait.mjs');
  const { isNativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  const { jobId } = evidenceOf('b'), anchorError = paymentAnchorError(s.order('b').error);
  const session = { jobId, nativeEvidenceWork: { anchorOutcome: 'not-sent', anchorError } };
  mkdirSync(join(s.directory, 'seller'));
  const db = new DatabaseSync(join(s.directory, 'seller', 'seller-state.sqlite'));
  try {
    db.exec('CREATE TABLE seller_jobs (job TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL)');
    db.prepare('INSERT INTO seller_jobs VALUES (?,?,?)').run(jobId, 1, JSON.stringify({ payload: { body: { session } } }));
  } finally { db.close(); }
  return async () => withEvidenceWait(s.directory, { state: 'free' }, await s.wallet.journal.entries(), isNativeWalletLaneKey).paymentWait;
}

// The node leaves the blocking status request unanswered. Its normal HTTP deadline ends the read.
// The test timer keeps the event loop alive while the unreferenced deadline runs.
async function askDuringSilence(s, hash) {
  let timer, reads = 0;
  s.chain.reply = (message, data) => {
    if (message !== 'getTransactionStatus' || data.hash !== hash) return;
    reads++;
    return new Promise(() => {});
  };
  try {
    const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('TEST-status read did not end')), 20_000); });
    assert.equal(await Promise.race([s.ask('b'), limit]), 'signer_lane_busy');
    assert.equal(reads, 1);
    assert.equal(s.order('b').error.cause.kind, 'timeout');
    assert.equal(s.order('b').error.details.hash, hash);
    assert.equal((await s.wallet.reservation()).active.signed.txHash, hash);
    assert.equal(await s.journal.readSignedProjection({ logicalAddress: evidenceOf('b').logicalAddress }), null);
    assert.deepEqual(s.counts('b'), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
  } finally { clearTimeout(timer); }
}

for (const outcome of ['proves expiry', 'confirms inclusion', 'stays silent across restart']) {
  test(`evidence waits through a node read deadline and the node ${outcome}`, async t => {
    const s = await evidenceSeller(t), original = s.wallet;
    drops(s.chain);
    assert.equal(await s.ask('a'), 'submitted');
    const [{ hash }] = s.chain.broadcasts, waiting = { jobId: evidenceOf('b').jobId, hash };
    await askDuringSilence(s, hash);
    const status = await savedWait(s);
    assert.deepEqual(await status(), waiting);
    if (outcome === 'stays silent across restart') {
      s.chain.later(100);
      await s.restart();
      assert.notEqual(s.wallet, original);
      assert.deepEqual(await status(), waiting);
      await askDuringSilence(s, hash);
      assert.deepEqual(await status(), waiting);
      return;
    }
    s.chain.reply = () => undefined;
    if (outcome === 'confirms inclusion') s.chain.land(hash);
    else {
      s.chain.later(50);
      assert.equal(await s.ask('b'), 'signer_lane_busy');
      assert.equal((await s.wallet.reservation()).active.signed.closed.block.number, FIRST_BLOCK + 50);
      s.chain.later(15);
      assert.equal(await s.ask('b'), 'signer_lane_busy');
      assert.deepEqual(await status(), waiting);
      assert.equal(s.counts().signatures, 1);
      s.chain.later();
    }
    lands(s.chain);
    assert.equal(await s.ask('b'), 'submitted');
    assert.equal(s.wallet, original);
    assert.equal(await status(), undefined);
    assert.deepEqual(s.counts('b'), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
    assert.deepEqual(s.chain.broadcasts.map(tx => tx.content.nonce), [1, outcome === 'confirms inclusion' ? 2 : 1]);
    assert.deepEqual(s.chain.broadcasts.map(tx => tx.content.data[1].metadata.logicalAddress), ['a', 'b'].map(label => evidenceOf(label).logicalAddress));
  });
}

test('withEvidenceWait ignores a free transport row matching the blocking hash', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdirSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { withEvidenceWait } = await import('../src/cli/payment-evidence-wait.mjs');
  const { isNativeWalletLaneKey, nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  const dir = mkdtempSync(join(tmpdir(), 'pe-wait-free-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'seller'));
  const hash = 'f'.repeat(64), jobId = evidenceOf('b').jobId;
  const db = new DatabaseSync(join(dir, 'seller', 'seller-state.sqlite'));
  try {
    db.exec('CREATE TABLE seller_jobs (job TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL)');
    const session = { jobId, nativeEvidenceWork: { anchorOutcome: 'not-sent', anchorError: { code: 'signer_lane_busy', blockingHash: hash } } };
    db.prepare('INSERT INTO seller_jobs VALUES (?,?,?)').run(jobId, 1, JSON.stringify({ payload: { body: { session } } }));
  } finally { db.close(); }
  const lane = nativeWalletLaneKey({ network: 'testnet', chainIdentity: 'a'.repeat(64) }, `0x${'1'.repeat(64)}`);
  const freeRow = { hash, nonce: 1, stage: 'observed' };
  const result = withEvidenceWait(dir, { state: 'free' }, [[lane, freeRow], [`devnet/native-transfer/${hash}`, freeRow]], isNativeWalletLaneKey);
  assert.equal(result.state, 'free');
  assert.equal(result.paymentWait, undefined);
});

test('a paid order waits for confirmation of its saved record and reports the hold once', async (t) => {
  const { withEvidenceWait } = await import('../src/cli/payment-evidence-wait.mjs');
  const s = await evidenceSeller(t), { chain } = s, handle = chain.handle;
  const messages = [], write = process.stderr.write;
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  t.mock.method(process.stderr, 'write', function capture(text, ...rest) {
    if (String(text).startsWith('Seller wallet held.')) messages.push(String(text));
    return Reflect.apply(write, this, [text, ...rest]);
  });
  // A complete refusal names the exact projection.
  refuses(chain);
  chain.handle = async (body) => {
    const reply = await handle(body), call = body.params[0];
    if (call.extra === 'confirmTx' && reply.response.data.valid === false) reply.response.data.transaction = call.data;
    return reply;
  };
  assert.equal(await s.ask(), 'confirm_rejected');
  const [signed] = chain.confirms, rows = await s.wallet.journal.entries();
  const status = () => {
    copyFileSync(join(s.directory, 'evidence.sqlite'), join(s.directory, 'seller-payment-evidence.sqlite'));
    return withEvidenceWait(s.directory, { state: 'free' }, rows, () => false);
  };
  assert.deepEqual(status(), { state: 'held', write: { kind: 'SettlementEvidence', hash: signed.hash,
    nonce: signed.content.nonce, tries: 0, lastTryAt: at, reason: 'confirmation_refused' } });
  for (let count = 0; count <= 9; count++) {
    const due = at + Math.min(600_000 * 2 ** count, 86_400_000);
    const passes = s.operations.length;
    at = due - 1;
    if (count === 1) await s.restart();
    assert.equal(await s.ask(), 'confirm_rejected');
    assert.deepEqual([s.operations.length, chain.confirms.length], [passes, count + 1]);
    assert.deepEqual(s.counts(), { signatures: 1, sends: 0, records: 0, deliveries: 0 });
    at = due;
    assert.equal(await s.ask(), 'confirm_rejected');
    assert.equal(chain.confirms.length, count + 2);
    assert.deepEqual(chain.confirms.at(-1), signed);
  }
  assert.equal(messages.length, 1);
  assert.match(messages[0], /refused confirmation/);
  assert.ok(messages[0].includes(signed.hash));
  await s.ask('b');
  assert.equal(s.order('b').error.code, 'signer_lane_busy');
  at += 86_400_000;
  chain.onConfirm = () => {};
  await s.ask();
  assert.equal(await s.ask(), 'recorded');
  assert.deepEqual(chain.broadcasts, [signed]);
  assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 1, deliveries: 1 });
  assert.equal(status().write, undefined);
});

test('after the signature switch an immediate spend of the first number, shown or not, permits no record at the next number and no delivery', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  s.chain.spend();
  s.chain.activationHeight = FIRST_BLOCK + 2;
  s.chain.head = s.chain.activationHeight;
  lands(s.chain);
  s.chain.reply = message => message === 'getTransactionHistory' ? { result: 503, response: null, require_reply: false, extra: null } : undefined;
  assert.equal(await s.ask(), 'wallet_journal_conflict');
  assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });

  s.chain.reply = () => {};
  await staysHeld(s, 'a', 'wallet_journal_conflict', { signatures: 1, sends: 1, records: 0, deliveries: 0 });
  await staysHeld(s, 'b', 'signer_lane_busy', { signatures: 1, sends: 1, records: 0, deliveries: 0 });
  const [first, next] = s.chain.broadcasts;
  assert.deepEqual([first.content.nonce, next], [1, undefined]);
  assert.equal(first.signature.data, signText(first.hash));
});


/**
 * Without competing spends, two replacements have left the third record live or ended. With competing spends, the first
 * number is already taken before the record's window has passed. Later requests stay inside that window.
 * `claim(atAsk)` is one payment claim, with the agent's own reads around the journal's and
 * `atAsk()` run while the operator is asked. It resolves `{ answer, ms, afterAskMs }`: how long it ran, and how long after the operator's
 * answer (null when the operator was not asked).
 */
async function claimsBeforeRelease(t, { live = true, used = 0, readMs = 1_400 }) {
  const s = await evidenceSeller(t, { readTimeoutMs: WALLET_READ_MS }), node = slowNode(t, s, readMs);
  const runPaymentClaim = createPaymentAskTurns({ keepMs: LEASE_MS, monotonic: () => node.now });
  drops(s.chain);
  for (let signed = 1; signed <= 3; signed += 1) {
    const held = used > 0 && signed > 1, answer = await s.ask();
    assert.equal(answer, held ? HELD : 'submitted', `request ${signed}`);
    if (used === 0) await closeAndAdvance(s);
    else if (signed <= used) s.chain.spend();
    if (signed <= used || (signed === 3 && !live)) {
      const reconciled = s.journal.reconcilePaymentEvidence({ ...evidenceOf('a'), attempt: { outcome: 'sent', answer: s.order('a').answer } });
      if (used) {
        const pending = await reconciled;
        assert.deepEqual([pending.status, pending.txHash], ['pending', s.chain.broadcasts[0].hash]);
        assert.match(pending.reason, /awaits its own proof at account number 1/);
        await assertUsedNumberHeld(s);
      } else assert.equal((await reconciled).status, 'unsigned');
    }
  }
  assert.deepEqual(s.counts(), used > 0 ? ONE_SIGNED : THREE_SIGNED);
  lands(s.chain);
  async function claim(atAsk = () => {}) {
    const from = node.now;
    let answeredAt = null;
    s.approval.script.push(() => { atAsk(); answeredAt = node.now; });
    const answer = await node.run(() => runPaymentClaim({ jobId: evidenceOf('a').jobId, asks: true, windowMs: () => from + LEASE_MS - ASK_MARGIN_MS - node.now }, async () => {
      await node.reads(5);
      const code = await s.ask('a', { recheck: () => node.reads(4) });
      await node.reads(4);
      return code;
    }));
    s.approval.script.length = 0;
    return { answer, ms: node.now - from, afterAskMs: answeredAt === null ? null : node.now - answeredAt };
  }
  return { s, node, claim };
}

for (const { title, ...state } of [
  { title: 'the third one live, all signed with one number', readMs: 1_200 },
  { title: 'the third one ended, all signed with one number', live: false },
  { title: 'two numbers used, the third request not reconciled', used: 2 },
  { title: 'two numbers used, the third request reconciled', used: 2, live: false },
  { title: 'three numbers used', used: 3 },
]) {
  if (state.used) {
    test(`at 1.4 s per read a claim over a record whose number another write used ends inside its lease, held before the operator is asked: ${title}`, async (t) => {
      const { s, claim } = await claimsBeforeRelease(t, state);
      for (const read of ['the first claim', 'the second claim']) {
        const { answer, ms, afterAskMs } = await claim();
        assert.deepEqual([answer, afterAskMs, s.counts()], [HELD, null, ONE_SIGNED], read);
        assert.ok(ms <= LEASE_MS, `${read}: ${ms} ms in all`);
      }
      await deliverAfterWindow(s);
    });
    continue;
  }
  test(`at ${(state.readMs ?? 1_400) / 1_000} s per read a claim over a record replaced twice ends inside its lease and the time kept after the operator's answer: ${title}`, async (t) => {
    const { s, claim } = await claimsBeforeRelease(t, state);
    if (state.readMs === 1_200) {
      // With one extra getAddressNonce read per proof, the live proof crosses readTimeoutMs / 2 (22.5 s) and finishes on the next claim.
      const first = await claim();
      assert.deepEqual([first.answer, first.afterAskMs, s.counts()], [HELD, null, THREE_SIGNED]);
      assert.ok(first.ms <= LEASE_MS, `first claim: ${first.ms} ms in all`);
    }
    const { answer, ms, afterAskMs } = await claim();
    assert.equal(answer, 'submitted');
    assert.ok(afterAskMs !== null && afterAskMs <= ASK_MARGIN_MS, `${afterAskMs} ms after the operator's answer`);
    assert.ok(ms <= LEASE_MS, `${ms} ms in all`);
    assert.deepEqual(s.counts(), DELIVERED);
  });
}

test('a claim over a record whose number another write used is held before the operator is asked, on a slow node and on a faster one', async (t) => {
  const { s, node, claim } = await claimsBeforeRelease(t, { used: 3 });
  node.readMs = 4_000;
  const { answer, ms, afterAskMs } = await claim();
  assert.deepEqual([answer, afterAskMs, s.counts()], [HELD, null, ONE_SIGNED]);
  assert.ok(ms <= LEASE_MS, `${ms} ms`);
  node.readMs = 1_400;
  const second = await claim();
  assert.deepEqual([second.answer, second.afterAskMs, s.counts()], [HELD, null, ONE_SIGNED]);
  await deliverAfterWindow(s);
});

for (const used of [0, 2]) {
  test(`the proofs that let a replacement be signed are made after the operator's answer: one that is unclear ${used ? 'before it, because its number is used, is held without asking' : 'by then signs nothing'}`, async (t) => {
    // Leave enough time for both rounds of proofs so the operator's callback can change the newest answer.
    const { s, claim } = await claimsBeforeRelease(t, used ? { used } : { live: false, readMs: 800 }), proven = s.chain.broadcasts.at(-1);
    const { answer, afterAskMs } = await claim(() => {
      s.chain.reply = (message, data) => (message === 'getTransactionStatus' && data.hash === proven.hash ? { result: 500, response: null, require_reply: false, extra: null } : undefined);
    });
    assert.equal(answer, HELD);
    assert.match(s.order('a').error.message, used ? /awaits its own proof at account number 1/ : /no clear answer from the chain; nothing is signed again/);
    assert.deepEqual([afterAskMs !== null, s.counts()], used ? [false, ONE_SIGNED] : [true, THREE_SIGNED]);
    s.chain.reply = () => undefined;
    assert.equal((await claim()).answer, used ? HELD : 'submitted');
    assert.deepEqual(s.counts(), used ? ONE_SIGNED : DELIVERED);
    if (used) await deliverAfterWindow(s);
  });
}

test('the saved confirmation wait also paces a dropped evidence CREATE on an unbounded build', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_793_102_400_000 });
  const s = await evidenceSeller(t), { chain } = s;
  chain.rule = 'old';
  chain.room10 = false;
  drops(chain);
  const counts = () => [s.counts().signatures, chain.confirms.length, chain.broadcasts.length];
  assert.equal(await s.ask(), 'submitted');
  const first = chain.broadcasts[0];
  chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === first.hash
    ? { result: 200, response: { state: 'dropped' }, extra: null, require_reply: false } : undefined;
  chain.later(12);
  for (const restart of [false, true]) {
    if (restart) await s.restart();
    await s.ask();
    await s.ask();
    assert.deepEqual(counts(), [1, 1, 1]);
  }
  t.mock.timers.tick(86_400_000);
  await s.ask();
  assert.deepEqual(counts(), [1, 2, 2]);
  assert.deepEqual(chain.broadcasts[1], chain.broadcasts[0]);
  for (const restart of [false, true]) {
    if (restart) await s.restart();
    t.mock.timers.tick(86_400_000);
    await s.ask();
    assert.deepEqual(counts(), [1, 2, 2]);
  }
});

test('a missing record on an unbounded build stays held past the saved wait and restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_793_102_400_000 });
  const s = await evidenceSeller(t), { chain } = s;
  chain.rule = 'old';
  chain.room10 = false;
  drops(chain);
  assert.equal(await s.ask(), 'submitted');
  chain.later(12);
  for (const restart of [false, true]) {
    if (restart) await s.restart();
    t.mock.timers.tick(86_400_000);
    await s.ask();
    assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 0, deliveries: 0 });
  }
});

test('ended CREATE with inconclusive readback returns null to the original journal reader', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createReplacements } = await import('../src/dacs/payment-evidence-replacements.mjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE journal_meta (key TEXT, value TEXT); CREATE TABLE attempts (tx_hash TEXT, nonce INTEGER, signed_transaction TEXT, logical_address TEXT, superseded_at INTEGER)");
  db.exec("INSERT INTO attempts VALUES ('prior', 1, 'saved', 'address', 2); INSERT INTO journal_meta VALUES ('never-executed:prior', 'number-unused')");
  let state = 'unknown';
  const reader = createReplacements({ db, table: 'attempts', readState: async () => ({ state }) });
  assert.equal(await reader.bytesToReadBack('address'), null);
  await assert.rejects(reader.bytesToReadBack('address', undefined, true), { code: 'wallet_journal_conflict' });
  state = 'applied';
  assert.equal(await reader.bytesToReadBack('address'), 'saved');
});
