// A paid order whose signed payment record the chain never executes: the seller signs it again only on the chain's proof, at most three
// times, and the order ends with one record and one delivery. The seller's journal and pass run over the client's adapter and a
// scripted chain (helpers/evidence-replacement-world.mjs); signatures, sends, records and deliveries are counted in every test.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { completeWireEffect, DACS_SELLER_HTTP_PATHS, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { journalStore, lapsedAttempts, reserveEffect } from '../../../dist/wire/journal.js';
import { closeAt, evidenceSeller, FIRST_BLOCK, overAt, slowNode } from './helpers/evidence-replacement-world.mjs';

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
// Advances the chain past the fair-chance window, closes the held write (without freeing it), and advances to 16 blocks past the closing block.
async function closeAndAdvance(s, label = 'a') {
  const closing = Math.max(closeAt(s.chain.head), s.chain.head);
  s.chain.head = closing;
  await s.ask(label);
  s.chain.head = overAt(closing);
  return overAt(closing);
}

const WAYS = [
  { title: 'was refused at its confirmation', fault: refuses, sends: 0 },
  { title: 'was accepted and never put in a block', fault: drops, sends: 1 },
  { title: 'was recorded in a block as failed, with the status failed', fault: fails('failed'), sends: 1 },
  { title: 'was recorded in a block as failed, with the status included', fault: fails('included'), sends: 1 },
];
for (const { title, fault, sends } of WAYS) {
  test(`a paid order whose record ${title} gets one record and one delivery, and the next paid order goes on`, async (t) => {
    const s = await evidenceSeller(t);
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
  await s.ask();
  await s.ask();
  assert.deepEqual(s.counts(), { signatures: 3, sends: 3, records: 1, deliveries: 1 });
});

test('a busy node holds the record, and the same bytes go out at the first request after it answers', async (t) => {
  const s = await evidenceSeller(t);
  refuses(s.chain);
  for (let request = 0; request < 3; request += 1) assert.equal(await s.ask(), 'outcome_unknown');
  assert.deepEqual(s.counts(), { signatures: 1, sends: 0, records: 0, deliveries: 0 });
  s.chain.onConfirm = () => {};
  await s.ask();
  await s.ask();
  assert.deepEqual(s.counts(), { signatures: 1, sends: 1, records: 1, deliveries: 1 });
});

// Every save and every other step of the request that replaces a record, in order. Bytes signed but not saved never left the process,
// so only that stop leads to one more signature.
const STEPS = [
  ...['the end of the first hold', 'the new claim of the number', 'the approval request', 'the approval', 'the new signed bytes'].flatMap((name, put) => ['before', 'after'].map((when) => (
    { title: `${when} ${name} ${put === 4 ? 'are' : 'is'} saved`, point: { put, when }, signatures: put === 4 && when === 'before' ? 3 : 2 }))),
  { title: 'before the kept replacement is confirmed', point: 'confirmation', signatures: 2 },
  { title: 'after the replacement is sent', point: 'send', signatures: 2 },
  { title: 'before the agent keeps the answer for the replacement', point: 'answer', signatures: 2 },
];
for (const { title, point, signatures } of STEPS) {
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
  assert.equal(await s.ask(), 'submitted');
  assert.deepEqual([s.order('a').error, s.counts().signatures, new Set(s.chain.broadcasts.map(({ hash }) => hash)).size], [null, 2, 2]);
});

test('two seller processes that replace the same record at once sign one replacement', { timeout: 60_000 }, async (t) => {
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
  const sellers = [0, 1].map(() => {
    const child = fork(CHILD, [directory]), seller = { child };
    seller.ready = new Promise((resolve) => { seller.isReady = resolve; });
    seller.done = new Promise((resolve, reject) => { seller.isDone = resolve; child.once('exit', (code) => reject(new Error(`TEST-the seller process exited with ${code}`))); });
    child.on('message', async ({ id, target, args = [] }) => {
      if (target === 'ready') { seller.isReady(); return; }
      if (target === 'done') { seller.isDone(args[0]); return; }
      try { child.send({ id, value: await targets[target](...args) }); } catch (error) { child.send({ id, error: { code: error.code, message: error.message } }); }
    });
    return seller;
  });
  await Promise.all(sellers.map(({ ready }) => ready));
  for (const { child } of sellers) child.send({ id: 'go' });
  const answers = await Promise.all(sellers.map(({ done }) => done)), hashes = new Set(chain.broadcasts.map(({ hash }) => hash));
  assert.equal(answers[0].signatures + answers[1].signatures, 1, JSON.stringify(answers));
  assert.deepEqual([hashes.size, s.records().length], [2, 1]);
  await s.ask();
  assert.deepEqual([s.order('a').deliveries.size, s.records()], [1, [[...hashes][1]]]);
});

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
  lands(s.chain);
  await s.ask('b');
  await s.ask('b');
  assert.deepEqual(s.counts('b'), { signatures: 3, sends: 3, records: 1, deliveries: 1 });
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

test('a record whose number another transaction used is signed again at the next number, once the history shows which one', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  s.chain.spend();
  lands(s.chain);
  for (const history of [{ result: 503, response: null }, { result: 200, response: 'TEST-no-list' }, { result: 200, response: [] }]) {
    s.chain.reply = (message) => (message === 'getTransactionHistory' ? { require_reply: false, extra: null, ...history } : undefined);
    s.chain.onConfirm = () => 'busy';
    await s.ask();
    await s.ask('b');
    assert.deepEqual([s.order('b').error.code, s.counts()], ['signer_lane_busy', { signatures: 1, sends: 1, records: 0, deliveries: 0 }], JSON.stringify(history));
  }
  s.chain.reply = () => {};
  s.chain.onConfirm = () => {};
  await s.ask();
  await s.ask();
  assert.deepEqual([s.counts(), s.chain.broadcasts.map(({ content }) => content.nonce)], [{ signatures: 2, sends: 2, records: 1, deliveries: 1 }, [1, 2]]);
});

test('a record whose number another write for the same address used is never signed again', async (t) => {
  const s = await evidenceSeller(t);
  drops(s.chain);
  await s.ask();
  const { to, data } = s.chain.broadcasts[0].content;
  s.chain.spend({ type: 'storageProgram', to, data: ['storageProgram', { ...data[1], metadata: { logicalAddress: 'TEST-other' } }] });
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
const LEASE_MS = 300_000, ASK_MARGIN_MS = 90_000, WALLET_READ_MS = 45_000, SLOW_READ_MS = 1_400, HELD_READ_MS = 2_000;
const HELD = 'wallet_journal_conflict', THREE_SIGNED = { signatures: 3, sends: 3, records: 0, deliveries: 0 }, DELIVERED = { signatures: 4, sends: 4, records: 1, deliveries: 1 };

/**
 * A seller whose order had its record replaced twice, with the third one over too: still live, or ended when `live` is false. Other writes
 * took the numbers of the first `used` records. `claim(atAsk)` is one payment claim, with the agent's own reads around the journal's and
 * `atAsk()` run while the operator is asked. It resolves `{ answer, ms, afterAskMs }`: how long it ran, and how long after the operator's
 * answer (null when the operator was not asked).
 */
async function slowClaims(t, { live = true, used = 0 }) {
  const s = await evidenceSeller(t, { readTimeoutMs: WALLET_READ_MS }), node = slowNode(t, s, SLOW_READ_MS);
  const runPaymentClaim = createPaymentAskTurns({ keepMs: LEASE_MS, monotonic: () => node.now });
  drops(s.chain);
  for (let signed = 1; signed <= 3; signed += 1) {
    await s.ask();
    await closeAndAdvance(s);
    if (signed <= used || (signed === 3 && !live)) await s.journal.reconcilePaymentEvidence({ ...evidenceOf('a'), attempt: { outcome: 'sent', answer: s.order('a').answer } });
    if (signed <= used) s.chain.spend();
  }
  assert.deepEqual(s.counts(), THREE_SIGNED);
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
  test(`at 1.4 s per read a claim over a record replaced twice ends inside its lease and the time kept after the operator's answer: ${title}`, async (t) => {
    const { s, claim } = await slowClaims(t, state);
    const { answer, ms, afterAskMs } = await claim();
    assert.equal(answer, 'submitted');
    assert.ok(afterAskMs !== null && afterAskMs <= ASK_MARGIN_MS, `${afterAskMs} ms after the operator's answer`);
    assert.ok(ms <= LEASE_MS, `${ms} ms in all`);
    assert.deepEqual(s.counts(), DELIVERED);
  });
}

// While the proof cannot be read, a live record whose bytes were closed is refused at its send, and an ended one before a new signature.
for (const [third, live, refusal] of [['live', true, 'retained_transaction_invalid'], ['ended', false, HELD]]) {
  test(`claims that a slow node holds end inside their lease and spend none of the 16 attempts, and the first ones on a faster node deliver once: the third record ${third}`, async (t) => {
    const { s, node, claim } = await slowClaims(t, { live }), directory = mkdtempSync(join(tmpdir(), 'evidence-replacement-wire-'));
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
    node.readMs = HELD_READ_MS;
    const asked = s.approval.prepared.length;
    for (let number = 1; number <= 20; number += 1) assert.equal(await request(number), refusal, `claim ${number}`);
    assert.deepEqual([lapsedAttempts(wire, operation), s.approval.prepared.length, s.counts()], [0, asked, THREE_SIGNED]);
    node.readMs = SLOW_READ_MS;
    assert.deepEqual([await request(21), await request(22)], ['submitted', 'recorded']);
    assert.deepEqual([lapsedAttempts(wire, operation), s.counts()], [0, DELIVERED]);
  });
}

test('a claim whose shared time cannot cover the proofs again before the signature is held before the operator is asked', async (t) => {
  const { s, node, claim } = await slowClaims(t, { used: 3 });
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

test('after the signature switch a proven spend of the first number permits one record at the next number and one delivery', async (t) => {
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
  await s.ask();
  await s.ask();
  assert.deepEqual(s.counts(), { signatures: 2, sends: 2, records: 1, deliveries: 1 });
  const [first, next] = s.chain.broadcasts;
  assert.deepEqual([first.content.nonce, next.content.nonce], [1, 2]);
  assert.equal(first.signature.data, signText(first.hash));
  assert.equal(next.signature.data, signText(signatureDomainPrefix(1) + next.hash));
});
