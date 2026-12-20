// Node e6af8f40's storage-write replies: its mempool broadcast reply, its refusal on a node that is not a staked
// validator, and its not-found lookup that names the block it searched through (endpointExecution.ts and
// transactionHandlers.ts there). The classifiers run directly, then through the real transport, boundary and durable
// journal against a scripted TEST node. No network, chain or funds.
import { miss, invalidStatuses, statusOk } from './helpers/transaction-status.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyStorageWriteSubmission, storageWriteAbsent } from '../src/devnet-demo/storage-write-recovery.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { JOB_IDS } from './helpers/native-create-world.mjs';

const HASH = 'a'.repeat(64), R = 41;
const mempoolReply = (hash, extra = {}) => ({ result: 200, response: null, require_reply: false,
  extra: { confirmationBlock: R + 1, lastBlockNumber: R, published: true, hash, disposition: 'mempool', ...extra } });
const notValidatorReply = () => ({ result: 400, require_reply: false, extra: { error: 'NOT_A_VALIDATOR' },
  response: { message: 'This node is not a staked validator and does not accept transactions; submit to a validator RPC' } });
const notFound = (extra) => ({ result: 404, response: null, require_reply: false, extra });
const unknownStatus = { result: 200, response: { state: 'unknown' }, require_reply: false, extra: '' };
const withoutKey = (reply, key) => { const extra = { ...reply.extra }; delete extra[key]; return { ...reply, extra }; };

// Mempool replies that must stay unknown, each built for the hash that was sent.
const unboundMempoolReplies = (hash) => [
  ['another hash', mempoolReply('b'.repeat(64))],
  ['another disposition', mempoolReply(hash, { disposition: 'relay' })],
  ['an extra key', mempoolReply(hash, { error: 'TEST' })],
  ...['confirmationBlock', 'lastBlockNumber', 'published', 'hash', 'disposition'].map((key) => [`no ${key}`, withoutKey(mempoolReply(hash), key)]),
];

// Not-found answers that never prove absence through R+2.
const nonProofs = [
  ['one block short', notFound({ reason: 'not_found', checkedThroughBlock: R + 1 })],
  ['no block', notFound({ reason: 'not_found' })],
  ['a negative block', notFound({ reason: 'not_found', checkedThroughBlock: -1 })],
  ['a fractional block', notFound({ reason: 'not_found', checkedThroughBlock: R + 2.5 })],
  ['an extra key', notFound({ reason: 'not_found', checkedThroughBlock: R + 2, error: 'TEST' })],
  ['a failed lookup', { result: 500, response: null, require_reply: false, extra: { reason: 'lookup_failed', error: 'TEST' } }],
];

test('the mempool broadcast reply is accepted only when it names the hash that was sent, and both older replies keep their reading', () => {
  assert.equal(classifyStorageWriteSubmission(mempoolReply(HASH), HASH), 'accepted');
  assert.equal(classifyStorageWriteSubmission(mempoolReply(HASH, { published: false }), HASH), 'accepted');
  for (const [label, reply] of unboundMempoolReplies(HASH)) assert.equal(classifyStorageWriteSubmission(reply, HASH), 'unknown', label);
  for (const reply of [mempoolReply(HASH, { confirmationBlock: null }), mempoolReply(HASH, { published: 1 }), { ...mempoolReply(HASH), response: { hash: HASH } }, { ...mempoolReply(HASH), result: 400 }])
    assert.equal(classifyStorageWriteSubmission(reply, HASH), 'unknown', JSON.stringify(reply));
  assert.equal(classifyStorageWriteSubmission({ result: 200, response: { hash: HASH }, require_reply: false, extra: null }, HASH), 'accepted');
  assert.equal(classifyStorageWriteSubmission({ result: 200, response: { message: 'Transaction relayed to validators' }, require_reply: false, extra: { confirmationBlock: 1 } }, HASH), 'accepted');
});

test('the refusal of a node that is not a staked validator is its own definite answer, never an acceptance', () => {
  assert.equal(classifyStorageWriteSubmission(notValidatorReply(), HASH), 'refused-not-validator');
  for (const reply of [{ ...notValidatorReply(), result: 200 }, { ...notValidatorReply(), extra: { error: 'OTHER' } }, { ...notValidatorReply(), response: null }, { ...notValidatorReply(), extra: { error: 'NOT_A_VALIDATOR', hash: HASH } }])
    assert.notEqual(classifyStorageWriteSubmission(reply, HASH), 'refused-not-validator', JSON.stringify(reply));
});

test('a not-found lookup proves absence only once it reaches R+2 of the kept reference block, and the older answer keeps its reading', () => {
  for (const through of [R + 2, R + 30]) assert.equal(storageWriteAbsent(unknownStatus, notFound({ reason: 'not_found', checkedThroughBlock: through }), R), true);
  for (const [label, answer] of nonProofs) assert.equal(storageWriteAbsent(unknownStatus, answer, R), false, label);
  for (const reference of [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER]) assert.equal(storageWriteAbsent(unknownStatus, notFound({ reason: 'not_found', checkedThroughBlock: Number.MAX_SAFE_INTEGER }), reference), false, String(reference));
  for (const reference of [R, undefined]) assert.equal(storageWriteAbsent(unknownStatus, { result: 400, response: 'error', require_reply: false, extra: null }, reference), true);
});

const rows = async (c, tx) => [await c.journal.get(c.world.laneKey), await c.journal.get(`devnet/native-transfer/${tx.hash}`)];

/** A storage CREATE at nonce 1 confirmed against R whose broadcast the node answers with `broadcastReply(hash)`. */
async function sendAnswered(t, broadcastReply, referenceBlock = R) {
  const c = await boundedCreateWorld(t);
  c.referenceBlock = referenceBlock;
  c.answer = (message, call) => (message === 'broadcastTx' ? broadcastReply(call.data.response.data.transaction.hash) : undefined);
  const { tx } = await c.send(JOB_IDS[0], 1);
  return { c, tx };
}

test('a mempool reply naming the sent hash is kept as accepted, and a not-found lookup through R+2 lets recovery resend once', async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => mempoolReply(hash));
  for (const row of await rows(c, tx)) assert.deepEqual([row.stage, row.storageWriteSubmission, row.storageWriteReferenceBlock], ['broadcast-accepted', 'accepted', R]);
  c.answer = (message, call) => (message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: R + 2 })
    : message === 'broadcastTx' ? mempoolReply(call.data.response.data.transaction.hash) : undefined);
  assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true });
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 }, 'the sole resend is sent');
  await c.world.recover(tx);
  assert.equal(c.calls.broadcastTx, 2, 'the resend is never sent again');
});

for (const [index, [label]] of unboundMempoolReplies(HASH).entries()) test(`a mempool reply with ${label} stays unknown and recovery sends nothing`, async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => unboundMempoolReplies(hash)[index][1]);
  for (const row of await rows(c, tx)) assert.equal(row.storageWriteSubmission, 'unknown');
  c.answer = (message) => (message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: R + 2 }) : undefined);
  assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true });
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('a node that is not a staked validator refuses the broadcast: the refusal is recorded and recovery never resends', async (t) => {
  const { c, tx } = await sendAnswered(t, () => notValidatorReply());
  for (const row of await rows(c, tx)) assert.deepEqual([row.stage, row.storageWriteSubmission], ['broadcast-answered', 'refused-not-validator']);
  c.answer = (message) => (message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: R + 2 }) : undefined);
  assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true });
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 }, 'the broadcast was sent once and never again');
});

for (const [label, answer] of nonProofs) test(`a not-found lookup with ${label} is no absence proof and recovery sends nothing`, async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => mempoolReply(hash));
  c.answer = (message) => (message === 'getTxByHash' ? answer : undefined);
  assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true });
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('a not-found lookup is no absence proof for a write whose confirmation carried no reference block', async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => mempoolReply(hash), null);
  c.answer = (message) => (message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: Number.MAX_SAFE_INTEGER }) : undefined);
  assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true });
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});


const included = { state: 'included', blockNumber: R + 1, checkedThroughBlock: R + 2, resultCommittedInBlock: R + 2 };
const pendingResult = { ...included, checkedThroughBlock: R + 1, resultCommittedInBlock: null };
const through = checkedThroughBlock => notFound({ reason: 'not_found', checkedThroughBlock });

test('recovery requires two independent current searches through expiry and the nonce snapshot before one same-byte resend', async t => {
  const { c, tx } = await sendAnswered(t, hash => mempoolReply(hash));
  const at = R + 4;
  let status = miss(at), transaction = through(at), account = { nonce: 0, blockHeight: at };
  c.answer = (message, call) => {
    if (message === 'getAddressNonce') return statusOkNonce(account);
    if (message === 'getTransactionStatus') return status;
    if (message === 'getTxByHash') return transaction;
    if (message === 'broadcastTx') {
      assert.deepEqual(call.data.response.data.transaction, tx);
      return mempoolReply(tx.hash);
    }
  };
  function statusOkNonce(response) { return { ...statusOk(response), extra: null }; }
  const held = async () => {
    await c.world.recover(tx);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  };
  for (status of [...invalidStatuses, miss(0), miss(R + 1), miss(at - 1), unknownStatus,
    statusOk({ state: 'pending' }), statusOk(pendingResult)]) await held();
  status = miss(at);
  for (transaction of [through(R + 1), through(at - 1), { ...statusOkNonce('error'), result: 400 }]) await held();
  transaction = through(at);
  for (account of [{ nonce: 1, blockHeight: at }, { nonce: 0, blockHeight: R + 1 }, { nonce: 0, blockHeight: at + 1 },
    { nonce: 0, blockHeight: null }, { nonce: 0, blockHeight: at, extra: true }]) await held();
  account = { nonce: 0, blockHeight: at };
  await c.world.recover(tx);
  await c.world.recover(tx);
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 });
});

async function inclusionWorld(t, sequence, options = {}) {
  const c = await boundedCreateWorld(t, { inclusionWaitMs: 10000, inclusionPollMs: 1000, sleep: async () => {}, ...options });
  c.referenceBlock = R;
  let signed;
  const searches = [], proofs = [];
  c.answer = (message, call) => {
    if (message === 'broadcastTx') {
      signed = call.data.response.data.transaction;
      return mempoolReply(signed.hash);
    }
    if (message === 'getTransactionStatus') {
      searches.push(call.data.hash);
      const next = sequence.shift();
      return typeof next === 'function' ? next() : next ?? miss(R);
    }
    if (message === 'getTxByHash') {
      proofs.push(searches.length);
      return statusOk({ ...signed, status: 'confirmed', blockNumber: R + 1 });
    }
    if (message === 'getBlockByNumber' && call.data.blockNumber === R + 1)
      return statusOk({ number: R + 1, hash: HASH, status: 'confirmed', content: { ordered_transactions: [signed.hash] } });
    if (message === 'storage') {
      const { content } = signed, { data, metadata, programName } = content.data[1];
      return { success: true, owner: content.from, storageAddress: content.to, data, metadata, programName };
    }
  };
  return { c, searches, proofs };
}

test('accepted CREATE waits through current misses, queue and a null result, then rechecks the same hash even with a proof', async t => {
  const { c, searches, proofs } = await inclusionWorld(t, [miss(0), miss(R), unknownStatus, statusOk({ state: 'queued', checkedThroughBlock: R }),
    statusOk({ state: 'pending' }), statusOk(pendingResult), statusOk(included), miss(R), statusOk(included)]);
  const { tx, answer } = await c.send(JOB_IDS[0], 1);
  assert.equal(answer.writeProof?.receipt.hash, tx.hash);
  assert.deepEqual(proofs, [7]);
  const read = () => c.world.capability.binding({ phase: 'readback', address: tx.content.from, hash: tx.hash, writeProof: answer.writeProof });
  assert.deepEqual(await read(), { disposition: 'pending', hash: tx.hash, nonce: 1, noResend: true, referenceBlock: R });
  assert.equal((await read()).disposition, 'included');
  assert.deepEqual(searches, Array(9).fill(tx.hash));
  assert.equal((await c.journal.get(c.world.laneKey)).stage, 'observed');
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('exhausting the poll count retains the signed CREATE and never turns malformed or failed reads into misses', async t => {
  const sequence = [];
  const { c, searches } = await inclusionWorld(t, sequence);
  const { tx, answer } = await c.send(JOB_IDS[0], 1);
  assert.equal(answer.writeProof, undefined);
  assert.deepEqual(searches, Array(10).fill(tx.hash));
  for (const bad of [...invalidStatuses, statusOk({ ...pendingResult, checkedThroughBlock: R + 2 }),
    statusOk({ ...included, resultCommittedInBlock: R }), statusOk({ ...included, checkedThroughBlock: R }),
    () => new Response(JSON.stringify(miss(R)), { status: 404 }), () => { throw new Error('lost'); }]) {
    sequence.push(bad);
    await assert.rejects(c.world.readback(tx.hash));
  }
  for (const row of await rows(c, tx)) assert.equal(row.stage, 'broadcast-accepted');
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('closing the transport cancels a pending poll delay and preserves the accepted hash', async t => {
  let started;
  const sleeping = new Promise(resolve => { started = resolve; });
  const { c, searches } = await inclusionWorld(t, [], { sleep: () => { started(); return new Promise(() => {}); } });
  const sending = c.send(JOB_IDS[0], 1);
  await sleeping;
  const closing = c.world.capability.close();
  const { tx } = await sending;
  await closing;
  assert.deepEqual(searches, [tx.hash]);
  assert.equal((await c.journal.get(c.world.laneKey)).stage, 'broadcast-accepted');
});

// Hold a single read after acceptance. Even the last context read must be
// cancellable while a valid proof is waiting to be cached.
for (const site of ['poll context', 'status context', 'getTransactionStatus', 'proof context', 'intent',
  'binding context', 'getTxByHash', 'getBlockByNumber', 'storage', 'final context']) {
  for (const stop of ['deadline', 'close']) test(`${stop} keeps the accepted CREATE pending during ${site}`, async t => {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers(), events = [];
    let phase, held = false;
    const read = async (name, value) => {
      events.push(name);
      if (!held && name === site) {
        held = true;
        entered.resolve();
        await resume.promise;
      }
      return value;
    };
    const sequence = [statusOk(included)];
    const { c } = await inclusionWorld(t, sequence, {
      inclusionWaitMs: stop === 'deadline' ? 100 : 10000,
      wrap: journal => ({ ...journal, get(key) {
        const row = journal.get(key);
        if (phase !== 'intent') return row;
        phase = 'binding context';
        return read('intent', row);
      } }),
    });
    const getContext = c.owner.getContext, answerNode = c.answer;
    c.owner.getContext = () => {
      const current = phase;
      if (current === 'poll context') phase = 'status context';
      if (current === 'proof context') phase = 'intent';
      return current ? read(current, getContext()) : getContext();
    };
    c.answer = (message, call) => {
      const reply = answerNode(message, call);
      if (message === 'broadcastTx') phase = 'poll context';
      if (message === 'getTransactionStatus') phase = 'proof context';
      if (message === 'storage') phase = 'final context';
      return phase && reply !== undefined ? read(message, reply) : reply;
    };
    c.world.capability.onPurchaseStep(({ step }) => events.push(step));
    const sending = c.send(JOB_IDS[0], 1);
    const stopping = entered.promise.then(() => stop === 'close' ? c.world.capability.close() : undefined);
    // Keep the event loop alive for the unref'ed inclusion timer and bound a regression.
    const guard = Promise.withResolvers();
    const timer = setTimeout(() => guard.reject(new Error('inclusion did not settle')), 3000);
    t.after(() => { clearTimeout(timer); resume.resolve(); });
    const [{ tx, answer }] = await Promise.race([Promise.all([sending, stopping]), guard.promise]);
    assert.deepEqual(answer, { ...mempoolReply(tx.hash), referenceBlock: R });
    assert.equal(c.owner.isHeld(), false);
    const kept = await rows(c, tx), before = [...events];
    for (const row of kept) {
      assert.deepEqual([row.stage, row.hash, row.nonce, row.storageWriteReferenceBlock], ['broadcast-accepted', tx.hash, 1, R]);
    }
    assert.ok(!events.includes('readback-verified'));
    if (stop === 'close' && site === 'status context') resume.reject(new Error('late context failure'));
    else resume.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, before);
    assert.deepEqual(await rows(c, tx), kept);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
    if (stop === 'close') c.restart();
    sequence.unshift(miss(R));
    assert.deepEqual(await c.world.readback(tx.hash), { disposition: 'pending', hash: tx.hash, nonce: 1, noResend: true, referenceBlock: R });
  });
}

test('close also ends a stalled context read during later binding readback', async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const { c, searches } = await inclusionWorld(t, [statusOk(included)], { inclusionWaitMs: 0 });
  const { tx } = await c.send(JOB_IDS[0], 1), before = await rows(c, tx);
  const getContext = c.owner.getContext;
  c.owner.getContext = () => { entered.resolve(); return resume.promise; };
  const reading = c.world.readback(tx.hash);
  await entered.promise;
  await Promise.all([assert.rejects(reading, { code: 'transport_closed' }), c.world.capability.close()]);
  assert.equal(c.owner.isHeld(), false);
  resume.resolve(getContext());
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(searches, []);
  assert.deepEqual(await rows(c, tx), before);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('a close from the verification listener prevents proof retention', async t => {
  const { c } = await inclusionWorld(t, [statusOk(included)]);
  let closing;
  c.world.capability.onPurchaseStep(({ step }) => {
    if (step === 'readback-verified') closing = c.world.capability.close();
  });
  const { tx, answer } = await c.send(JOB_IDS[0], 1);
  assert.ok(closing);
  await closing;
  assert.deepEqual(answer, { ...mempoolReply(tx.hash), referenceBlock: R });
  for (const row of await rows(c, tx)) assert.equal(row.stage, 'broadcast-accepted');
});

test('after commitment an altered projection, block or program cannot complete the retained CREATE', async t => {
  const sequence = [], { c } = await inclusionWorld(t, sequence, { inclusionWaitMs: 0 });
  const { tx } = await c.send(JOB_IDS[0], 1), original = c.answer;
  for (const [site, change] of [
    ['getTxByHash', value => { value.response.hash = HASH; }],
    ['getTxByHash', value => { value.response.content.nonce++; }],
    ['getBlockByNumber', value => { value.response.content.ordered_transactions = []; }],
    ['getBlockByNumber', value => { value.response.status = 'pending'; }],
    ['storage', value => { value.programName += 'other'; }],
    ['storage', value => { value.metadata.contentHash = HASH; }],
  ]) {
    sequence.push(statusOk(included));
    c.answer = (message, call) => {
      const answer = structuredClone(original(message, call));
      if (message === site && answer !== undefined) change(answer);
      return answer;
    };
    await assert.rejects(c.world.readback(tx.hash), { code: 'readback_unverified' }, site);
    assert.equal((await c.journal.get(c.world.laneKey)).stage, 'broadcast-accepted');
  }
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('RPC failures, HTTP errors and transport loss end the wait without a proof or a second dispatch', async t => {
  for (const bad of [invalidStatuses[0], invalidStatuses[1], () => new Response(JSON.stringify(miss(R)), { status: 404 }),
    () => { throw new Error('transport loss'); }]) {
    const { c, searches } = await inclusionWorld(t, [bad, statusOk(included)]);
    const { tx, answer } = await c.send(JOB_IDS[0], 1);
    assert.equal(answer.writeProof, undefined);
    assert.deepEqual(searches, [tx.hash]);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
    assert.equal((await c.journal.get(c.world.laneKey)).stage, 'broadcast-accepted');
  }
});
