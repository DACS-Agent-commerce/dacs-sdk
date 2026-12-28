// A payment that is still pending when the request that reported it runs out, and what a lookup after the session changes and shows, on a
// real delegated host over native payments. A payment is served once, from the proof that it was executed; nothing is claimed, signed
// or sent before that proof.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { commandOf } from './helpers/delegated-command-world.mjs';
import { transportPath, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { assertInProgress, assertReceipt, assertUnsigned, atRead, attempts, expiryWorld, HELD, IN_PROGRESS, LOOKUP, lookUp, lookupState,
  ONE_OF_EACH, PAST_REQUEST_MS, SESSION_MS, workEnded } from './helpers/payment-expiry-world.mjs';
import { buyer } from './helpers/protocol-fixture.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { DELEGATED_COMMANDS_PATH } from '../src/dacs/seller-delegated-commands.mjs';

const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;

// The seller's own effects; the world counts the buyer's transfer only once a block holds it.
const sellerEffects = (w) => { const own = { ...w.effects() }; delete own.transfers; return own; };
const NONE = Object.freeze({ evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });
// A world whose buyer's transfer the node holds in no block yet; an empty block first commits the result of the seller's commitment, the
// last transaction before it. `mining()` starts the blocks and keeps making them, so the payment is
// shown as executed and the seller's own CREATEs land. A block shows whole seconds, so the clock first moves to one: no block is then
// older than what it holds.
async function pendingWorld(t, options = {}) {
  let block = null;
  const w = await expiryWorld(t, { ...options, beforeTransfer: ({ native }) => {
    const { setInterval } = globalThis;
    globalThis.setInterval = (callback) => { block = callback; return setInterval(() => {}, 1 << 30); };
    try { native.node.everyBlock(1); } finally { globalThis.setInterval = setInterval; }
    block();
  } });
  const state = () => w.native.node.transactionState(w.s.txHash);
  assert.equal(state(), 'pending');
  const mining = () => {
    w.advance((1000 - (w.native.clock() % 1000)) % 1000);
    block();
    block();
    const timer = setInterval(block, 5);
    t.after(() => clearInterval(timer));
    assert.equal(state(), 'applied');
  };
  return { ...w, state, mining };
}
// The rows the seller keeps for payments it has claimed for a job.
const claimsOf = (w) => Object.entries(everythingStored(w)).filter(([key]) => key.endsWith('#seller_settlements')).reduce((sum, [, rows]) => sum + rows.length, 0);
const readsPayment = (w) => ({ hash, message }) => hash === w.s.txHash && message === 'getTransactionStatus';
const assertPending = async (w, answer, label) => {
  assert.deepEqual([answer.status, answer.json.result?.answer?.status], [200, 'indeterminate'], `${label} ${answer.text}`);
  assert.equal('delivery' in answer.json.result.answer, false, label);
  await w.verifyPeer(answer.text, answer.peerHeader);
};

test('the evidence broadcast waits for its own block while blocks are running', HELD, async (t) => {
  let accepted;
  const w = await pendingWorld(t, { nativeOptions: { onEvent(step, event) {
    if (step === 'broadcastAccepted') accepted = event.txHash;
  } } });
  const { node } = w.native, { included } = node, reads = [];
  t.mock.method(node, 'included', async (hash) => {
    await included(hash);
    reads.push([hash, node.transactionState(hash)]);
  });
  w.mining();
  await assertReceipt(w, await w.pay('first'));
  assert.ok(accepted);
  assert.deepEqual(reads, [[accepted, 'applied']]);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

test('a payment still pending when its request runs out, and shown as executed to the read of the same call, is finished once', HELD, async (t) => {
  const w = await pendingWorld(t);
  let atRunOut = null;
  atRead(w, readsPayment(w), () => { w.advance(PAST_REQUEST_MS); atRunOut = [w.state(), sellerEffects(w)]; w.mining(); });
  assertUnsigned(await w.pay('first'), 408, 'peer_expired', 'no answer is signed for the expired request');
  await workEnded(w);
  assert.deepEqual(atRunOut, ['pending', NONE], 'the payment was pending when the request ran out');
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  await assertReceipt(w, await w.pay('second'));
  assert.deepEqual([w.effects(), w.counts.baseCalls.submitDelegatedPayment], [ONE_OF_EACH, 1]);
  w.agent().assertSettlementCredit(w.s.jobId);
});

test('the same with a second request at the same time, which adds nothing', HELD, async (t) => {
  let reach, release;
  const reached = new Promise((resolve) => { reach = resolve; }), released = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const w = await pendingWorld(t, { onAgent: (agent) => {
    const run = agent.submitDelegatedPayment;
    let first = true;
    agent.submitDelegatedPayment = async (...args) => { if (first) { first = false; reach(); await released; } return run.apply(agent, args); };
  } });
  const first = w.pay('first');
  await reached;
  const second = w.pay('second');
  w.advance(PAST_REQUEST_MS);
  assert.equal(w.state(), 'pending');
  const third = await w.pay('third');
  await assertInProgress(w, third, 'a request sent after the first one ran out:');
  assert.deepEqual([sellerEffects(w), attempts(w)], [NONE, [null]], 'nothing signed or sent while the payment is pending');
  w.mining();
  release();
  assertUnsigned(await first, 408, 'peer_expired');
  const answered = await second;
  assert.ok(answered.status === 408 ? answered.peerHeader === null : canonicalize(answered.json.result.answer) === canonicalize(IN_PROGRESS), answered.text);
  await workEnded(w);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  for (const name of ['fourth', 'fifth']) await assertReceipt(w, await w.pay(name), name);
  assert.deepEqual([w.effects(), w.counts.baseCalls.submitDelegatedPayment, attempts(w)], [ONE_OF_EACH, 1, [{ status: 200 }]]);
});

for (const [name, shownDuringTheCall] of [['a payment pending until the end of the call', false], ['a payment read as pending and executed before the call ends', true]]) {
  test(`${name} claims, signs and writes nothing, and the next request after it is shown finishes the job`, HELD, async (t) => {
    const w = await pendingWorld(t), signatures = w.counts.responseSignatures, creates = w.native.node.applied.length;
    if (shownDuringTheCall) {
      const held = w.holdObservation(), first = w.pay('first');
      await held.reached;
      w.advance(PAST_REQUEST_MS);
      w.mining();
      held.release();
      assertUnsigned(await first, 408, 'peer_expired');
    } else {
      atRead(w, readsPayment(w), () => w.advance(PAST_REQUEST_MS));
      assertUnsigned(await w.pay('first'), 408, 'peer_expired');
    }
    await workEnded(w);
    assert.deepEqual([sellerEffects(w), w.native.node.applied.length - creates, w.counts.responseSignatures - signatures, w.counts.evidenceSignatures], [NONE, 0, 0, 0]);
    assert.equal(claimsOf(w), 0, 'no claim on the payment');
    const before = lookupState(w), looked = await lookUp(w, 'first');
    t.diagnostic(`lookup of the unanswered request: ${looked.status} ${looked.text.slice(0, 160)} signed=${looked.peerHeader !== null}`);
    assert.deepEqual(lookupState(w), before, 'a lookup starts nothing');
    if (!shownDuringTheCall) {
      await assertPending(w, await w.pay('second'), 'while pending:');
      assert.deepEqual([sellerEffects(w), claimsOf(w), w.counts.evidenceSignatures], [NONE, 0, 0]);
      w.mining();
    }
    await assertReceipt(w, await w.pay('third'));
    assert.deepEqual([w.effects(), claimsOf(w)], [ONE_OF_EACH, 1]);
    w.agent().assertSettlementCredit(w.s.jobId);
  });
}

// Every table of every database under the seller's directory, and the digest of every other file there.
function everythingStored(w) {
  const found = {};
  const walk = (directory) => { for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { walk(path); continue; }
    if (!entry.isFile() || /-(wal|shm|journal)$/.test(entry.name)) continue;
    const bytes = readFileSync(path);
    if (bytes.subarray(0, 15).toString('latin1') !== 'SQLite format 3') { found[path] = sha256Hex(bytes.toString('base64')); continue; }
    withDatabase(path, (db) => { for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
      found[`${path}#${name}`] = db.prepare(`SELECT * FROM "${name}"`).all().map((row) => JSON.stringify(row, (_key, value) => (typeof value === 'bigint' ? String(value) : value))).sort();
    } });
  } };
  walk(w.native.dataDirectory);
  return found;
}
const changedIn = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));

test('a lookup after the session changes no stored row and no file', async (t) => {
  const w = await expiryWorld(t);
  await assertReceipt(w, await w.pay('first'));
  w.advance(SESSION_MS);
  const before = everythingStored(w);
  t.diagnostic(`compared: ${Object.keys(before).map((key) => key.replace(w.native.dataDirectory, '')).join(' ').slice(0, 1500)}`);
  assert.ok(Object.keys(before).some((key) => key.endsWith('#delegated_command_requests')));
  await assertReceipt(w, await lookUp(w, 'first'));
  assert.deepEqual(changedIn(before, everythingStored(w)), []);
});

test('a lookup on a store that never had a command is answered as for an unknown request and makes no table', async (t) => {
  const w = await paidDelegatedHostWorld(t), s = await w.session();
  const look = (session) => w.command(session, { route: PAYMENTS, requestId: 'TEST-payment-unknown', headers: LOOKUP,
    payload: { jobId: session.jobId, txHash: 'a'.repeat(64), payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE } });
  const schema = () => withDatabase(transportPath(w.native.dataDirectory), (db) => db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all().map((row) => ({ ...row })));
  const hasCommands = () => schema().some(({ name }) => name === 'delegated_command_requests');
  const before = schema(), stored = everythingStored(w);
  assert.equal(hasCommands(), false);
  const early = await look(s);
  assertUnsigned(early, 503, 'operation_uncertain');
  w.advance(SESSION_MS);
  const late = await look(s);
  assertUnsigned(late, 408, 'seller_session_expired');
  assert.deepEqual(schema(), before);
  assert.deepEqual(changedIn(stored, everythingStored(w)), []);
  // The first command makes the table, and the same lookups are answered the same.
  const next = await w.session();
  assert.equal((await w.command(next, { route: DACS_SELLER_HTTP_PATHS.contextChallenge, requestId: 'TEST-first-command', payload: {} })).status, 200);
  assert.equal(hasCommands(), true);
  assert.deepEqual([await look(next), await look(s)], [early, late]);
});

// Sends a lookup with the given session and changes, and returns what an outsider sees of its answer.
const lookupAs = (w) => {
  const fetch = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host });
  return async (session, { requestId = 'TEST-payment-first', payload = w.body, scope = {}, body = {} } = {}) => {
    const command = commandOf(session, { requestId, route: PAYMENTS, payload, body, scope: { agreementHash: w.s.agreementHash, ...scope } });
    const reply = await fetch(`${w.native.host().url}${DELEGATED_COMMANDS_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', ...LOOKUP }, body: canonicalize(command) });
    return { status: reply.status, text: await reply.text(), signed: reply.headers.get('x-dacs-seller-peer') !== null || reply.headers.get('x-dacs-seller-derived') !== null,
      headers: [...reply.headers].filter(([name]) => name !== 'date').sort() };
  };
};
test('a refused lookup has no signed answer and does not show whether the job exists', async (t) => {
  const w = await expiryWorld(t), { s } = w, other = await w.session(), send = lookupAs(w);
  await assertReceipt(w, await w.pay('first'));
  w.advance(SESSION_MS);
  const before = everythingStored(w), unknown = `${s.jobId.slice(0, -1)}${s.jobId.endsWith('0') ? '1' : '0'}`, guessed = Buffer.alloc(32, 7).toString('base64url');
  const forJob = (session, jobId) => [{ ...session, jobId, delegation: { ...session.delegation, payload: { ...session.delegation.payload, jobId } } },
    { payload: { ...w.body, jobId }, scope: { jobId }, body: { jobId } }];
  for (const [label, session] of [['a wrong secret', { ...s, capability: guessed }], ['another job\'s secret', other], ['another job\'s secret with this job\'s approval', { ...s, capability: other.capability }]]) {
    const real = await send(...forJob(session, s.jobId)), none = await send(...forJob(session, unknown));
    t.diagnostic(`${label}: ${real.status} ${real.text}`);
    assert.ok(real.status >= 400 && !real.signed && !real.text.includes('delivery'), `${label}: ${real.text}`);
    assert.deepEqual(real, none, `${label}: the same answer for a job that never existed`);
  }
  for (const [label, sent] of [['a changed body', { payload: { ...w.body, txHash: '1'.repeat(64) } }], ['another request ID', { requestId: 'TEST-payment-new' }]]) {
    const answer = await send(s, sent);
    t.diagnostic(`${label}: ${answer.status} ${answer.text}`);
    assert.ok(answer.status >= 400 && !answer.signed && !answer.text.includes('delivery'), `${label}: ${answer.text}`);
  }
  assert.deepEqual(changedIn(before, everythingStored(w)), [], 'a refused lookup stores nothing');
});
test('a lookup after the job\'s session record was replaced is refused like a wrong secret', async (t) => {
  const w = await expiryWorld(t), { s } = w, send = lookupAs(w);
  await assertReceipt(w, await w.pay('first'));
  w.advance(SESSION_MS);
  assert.equal((await send(s)).status, 200);
  assert.equal(withDatabase(transportPath(w.native.dataDirectory), (db) => db.prepare('UPDATE seller_delegated_keys SET generation = generation + 1, revision = revision + 1 WHERE jobId = ?').run(s.jobId)).changes, 1);
  const answer = await send(s), wrong = await send({ ...s, capability: Buffer.alloc(32, 7).toString('base64url') });
  t.diagnostic(`replaced: ${answer.status} ${answer.text}`);
  assert.ok(answer.status >= 400 && !answer.signed);
  assert.deepEqual(answer, wrong);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});
