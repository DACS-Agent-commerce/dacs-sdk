// The native transport's pinned chain identity and pin version, and its
// effect boundary: the signature lease holds the boundary's connection fence,
// confirmation is retained as its own stage in the dispatch history, and the
// broadcast and CREATE recovery run as boundary passes whose last check sits
// right before the request.
// A lower-case chain identity written with or without 0x is the same pin: it is
// canonicalised once to its bare form, and every lane key and stored binding
// uses that form. Upper-case or padded identities are refused with the
// binder's own cause. A retained transfer stamped by another pin version stays
// readback-only: it is never reconfirmed, resent or re-keyed.
// The real transport and durable journal run in this process against a
// scripted TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bindFixture } from './fixtures/tp1-authority-reader.mjs';

// Loaded after the admission hook, so everything under test sees the admission double.

const { IDENTITY, LANE_PREFIX, nativeWorld: world } = await import('./helpers/native-effect-world.mjs');

const states = records => records.map(record => record.state);

// A signed TEST transfer pays a 1 DEM network fee and a 1 DEM rpc fee, plus the SDK's 1 DEM gas, whatever its amount.

// Broadcast and recovery through the boundary.

// A recovery sends the same bytes again no sooner than this after the last send.

const settled = promise => promise.then(value => ({ value }), error => ({ error }));

// Makes `target.stopped` a counted stop read that answers false; read number `changeAt` first moves the live connection.

// A boundary bound by the approved record whose signer counts its calls; `readsAtSign` is the stop read count when the signer ran.

// Each send runs on approved retained bytes; `changeAt` moves the live connection at that stop read. Each returns the send's
// transmission count, the stop read count when it reached the node, and the outcome.

// The tests below run the real Node wallet session over the real transport, effect boundary and SQLite journal, with only the node scripted.
const { fork } = await import('node:child_process');
const { once } = await import('node:events');
const { fileURLToPath } = await import('node:url');
const { finalizedWorld, cutHistory } = await import('./helpers/finalized-node-world.mjs');

const { gateWorld, openPass } = await import('./helpers/effect-gate-world.mjs');
const { passContext } = await import('../src/wallet/pass-context.mjs');

const CHILD = fileURLToPath(new URL('./helpers/finalized-node-child.mjs', import.meta.url));

test('a job pass whose authority is withdrawn before the broadcast is withheld before any lane record is written, and the wallet can send again', async t => {
  const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
  const { timeForPayment } = await import('./helpers/payment-time.mjs');
  const { T0 } = await import('./helpers/tp1-node-fixture.mjs');
  let current = true, withdrawOnce = true;
  const cause = Object.assign(new Error('TEST-current-authorization'), { code: 'context_admission_closed' });
  const currentAuthorization = () => { if (!current) throw cause; return true; };
  const w = await gateWorld(t, { seller: false, journalWrap: cutHistory(record => { if (withdrawOnce && record.state === 'dispatch-started') { withdrawOnce = false; current = false; } }) });
  const first = await (await openPass(w, { pass: { context: passContext({ operationClass: 'job-create', currentAuthorization }) } })).run(() => w.send());
  assert.equal(first.success, false);
  assert.equal(w.node.broadcasts.length, 0);
  const records = (await w.journal().entries()).map(([, record]) => record);
  assert.ok(records.some(record => record.state === 'dispatch-withheld'), 'the boundary records the broadcast as withheld');
  // The transport's lane and intent records carry a `stage` (a withheld one is finished as `failed`); the boundary's own records carry a `state`.
  assert.deepEqual(records.filter(record => 'stage' in record), [], 'no lane or intent record names bytes that were never sent');
  current = true;
  const other = { method: 'sendTransaction', params: [buildNativeTransferPayload({ from: w.session.wallet.getPublicAccount().address, to: '0x' + '3'.repeat(64),
    amountOs: '2600000000', nonce: 1, timestamp: T0, encoding: 'os-string' })] };
  await timeForPayment(w.session.transport.journal, other.params[0]);
  const second = await (await openPass(w, { pass: { context: passContext({ operationClass: 'job-create', currentAuthorization }) } })).run(() => w.session.wallet.request(other));
  assert.equal(second.success, true);
  assert.equal(w.node.broadcasts.length, 1);
});

const { sha, signedTransaction, signingWallet } = await import('./helpers/seller-facade-confirm.mjs');

// What becomes of a payment evidence CREATE the node lost: the broadcasts it saw and the resends the wallet started.

// A send whose confirmation was acknowledged and whose process died before its broadcast intent was written, restarted once
// over the same journal under the approved record, with its retained operation registered for one explicit reopen. Stop reads
// are counted from the reopen on; `replaceAt` replaces the live connection at that read.

// Only a saved two-sided payment is held by an unanswered dispatch start, so the saved order carries its mark and its checkpoint.
async function reopenPurchase(t, tx, nowMs, twoSided = true) {
  const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
  const { openDatabase, createOperationStore } = await import('./helpers/composed-purchase-store.mjs');
  const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
  const { savePaymentApproval } = await import('./helpers/payment-approval.mjs');
  const { contentHash, generateCanonicalJobId } = await import('@kynesyslabs/dacs');
  const { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'retained-reopen-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, 'store.sqlite'), { twoSided });
  t.after(() => db.close());
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now: () => nowMs });
  const coordinates = createCoordinateStore({ db, now: () => nowMs });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('local', 'local', 'local', new Date(nowMs).toISOString());
  const jobId = generateCanonicalJobId();
  const terms = { network: 'testnet', domain: { network: 'testnet', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity },
    buyer: { wallet: tx.content.from }, seller: { payee: tx.content.to }, price: { amountOs: String(tx.content.amount) },
    protocol: { jobId, ...(twoSided ? { partyCheck: 'two-sided' } : {}), wireProfile: { modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1', id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion } } };
  const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'retained-reopen-1', status: 'approved',
    terms, termsHash: contentHash(terms), state: { protocol: { stage: 'seller-committed' } }, jobId, expiresAt: new Date(nowMs + 3600_000).toISOString() });
  savePaymentApproval(db, operation, nowMs);
  const { payloadHash } = coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from: tx.content.from, nonceFence: tx.content.nonce - 1,
    expectedNonce: tx.content.nonce, target: tx.content.to, amountOs: String(tx.content.amount), payload: { content: tx.content } });
  ops.transition(operation.id, 'approved', 'payment_handoff', { data: { expectedNonce: tx.content.nonce, nonceFence: tx.content.nonce - 1, payloadHash, ...(twoSided ? { proofStart: checkpoint(100) } : {}) } });
  return db;
}

// Runs the child on the journal at `path` and resolves its message; at `cut` the child is killed once it has stopped there.
function childRuns(t, path, cut) {
  return async (...args) => {
    const child = fork(CHILD, [path, ...args], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(child, 'exit');
    t.after(() => child.kill('SIGKILL'));
    const [message] = await Promise.race([once(child, 'message'), exited.then(([code]) => { throw new Error('TEST-child-exited:' + code); })]);
    if (args[0] === cut) child.kill('SIGKILL');
    assert.deepEqual(await exited, args[0] === cut ? [null, 'SIGKILL'] : [0, null]);
    return message;
  };
}

async function restartDispatch(t, cut, waitMs = 60_000) {
  const first = await finalizedWorld(t);
  await first.close();
  const run = childRuns(t, first.path, cut);
  const stopped = await run(cut);
  assert.equal(stopped.record.state, cut === 'second-start' ? 'dispatch-started' : cut);
  assert.deepEqual(stopped.effects, ['confirmTx']);
  const tx = JSON.parse(Buffer.from(stopped.signed.bytes, 'base64').toString());
  // A payment without its two wallet rows is reopened from its history alone only for an ordinary order.
  const db = await reopenPurchase(t, tx, stopped.now, cut !== 'dispatch-withheld');
  const result = await run('reopen', db.location(), String(waitMs));
  assert.equal(db.prepare('SELECT status FROM operations').get().status, 'payment_handoff');
  assert.deepEqual(result.records.at(-1), stopped.record);
  assert.equal(result.records.find(r => r.state === 'signed').bytes, stopped.signed.bytes);
  assert.deepEqual(result.after, result.records);
  assert.deepEqual(result.rows, cut === 'second-start' ? stopped.rows : []);
  assert.deepEqual(result.effects, []);
  return result;
}

// A fresh process neither reopens, leases, confirms, sends nor cancels a payment with an unanswered dispatch start.
function assertHeld(result, status = 'earlier-possible') {
  assert.equal(result.status, status);
  assert.equal(result.error, 'outcome_unknown');
  assert.equal(result.requests, 0, 'the reopen gets no lease, so it asks for no authentication');
  assert.equal(result.claimed, 'dispatch-started');
  assert.deepEqual(result.cancellations, Array(2).fill({ cancelled: false, claimed: 'dispatch-started' }));
  assert.equal(result.proofs, 0);
  assert.equal(result.leaseError, 'outcome_unknown');
  assert.equal(result.sent, false);
  assert.equal(result.otherSent, false);
  assert.equal(result.unnamed, 'outcome_unknown');
  assert.deepEqual(result.effects, []);
}

test('explicit withheld reopen reaches authentication after a restart with a matching refusal and sends nothing', async t => {
  const result = await restartDispatch(t, 'dispatch-withheld');
  const [start, refusal] = result.records.slice(-2);
  assert.equal(start.state, 'dispatch-started');
  assert.equal(refusal.passId, start.passId);
  assert.equal(result.status, 'never-transmitted');
  assert.equal(result.error, 'TEST_stop');
  assert.equal(result.requests, 1);
  assert.equal(result.claimed, null);
});

test('explicit withheld reopen keeps an unanswered dispatch held past lease expiry after restart and sends nothing', async t => {
  const result = await restartDispatch(t, 'dispatch-started');
  assert.equal(result.status, 'earlier-possible');
  assert.equal(result.error, 'outcome_unknown');
  assert.equal(result.requests, 0);
  assert.equal(result.claimed, 'dispatch-started');
  assert.deepEqual(result.cancellations, Array(2).fill({ cancelled: false, claimed: 'dispatch-started' }));
  assert.equal(result.proofs, 0);
  assert.equal(result.leaseError, 'outcome_unknown');
});

for (const [name, waitMs] of [['a minute', 60_000], ['a year', 365 * 24 * 3600_000]]) {
  test(`a payment whose second dispatch started and was killed stays held behind the withheld rows of its first, ${name} later in a fresh process`, async t => {
    const result = await restartDispatch(t, 'second-start', waitMs);
    assert.deepEqual(result.rows.map(([, row]) => [row.stage, row.failure]), Array(2).fill(['failed', { withheld: true }]));
    const dispatches = result.records.filter(record => record.state.startsWith('dispatch-'));
    assert.deepEqual(states(dispatches), ['dispatch-started', 'dispatch-withheld', 'dispatch-started']);
    assert.equal(dispatches[1].passId, dispatches[0].passId);
    assert.notEqual(dispatches[2].passId, dispatches[0].passId);
    assertHeld(result);
  });
}

// This process takes its lease and sends through the transport itself, as a wallet behind the relay does; the other one is a Node wallet.
// 'after' has no wallet rows for its own bytes: a two-sided payment without both rows is unavailable, never reopened (ac94fc992c).
for (const [when, confirms, status] of [['before', 0, 'earlier-possible'], ['after', 1, 'unavailable']]) {
  test(`a lease that names its payment sends nothing once another process started that payment ${when} its confirmation and was killed`, async t => {
    const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
    const w = await finalizedWorld(t), run = childRuns(t, w.path, 'other-start');
    await w.build();
    const wallet = await signingWallet(w), { address } = wallet, { transport } = w.session, payload = w.request().params[0];
    const { nonce, to, amount } = payload.content, edit = (type, operation, account, value) => ({ type, operation, isRollback: false, account, txhash: '', amount: value });
    const transfer = { nonce, to, amountOs: String(amount), payloadDigest: await nativePayloadDigest(payload.content) };
    Object.assign(payload.content, { from_ed25519_address: address, transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
      gcr_edits: [edit('balance', 'remove', address, amount), edit('balance', 'add', to, amount), edit('balance', 'remove', address, '1000000000'), edit('nonce', 'add', address, 1)] });
    const tx = signedTransaction(wallet, payload);
    const { bindPaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');
    bindPaymentLane({}, transport, await reopenPurchase(t, tx, w.clock.now()));
    let ticks = 0;
    const rpc = (extra, data) => {
      const identity = 'ed25519:' + address, timestamp = String(w.clock.now() + ++ticks);
      return settled(transport.rpc({ method: 'execute', params: [{ extra, data }] }, { identity, timestamp, signature: wallet.signBytes(Buffer.from(sha(`${identity}:${timestamp}`))).toString('hex') }));
    };
    const { binding } = await transport.binding({ phase: 'bind', address });
    const { leaseId } = await transport.binding({ phase: 'signature', address, binding, transfer });
    let stopped = when === 'before' ? await run('other-start') : null;
    let refused = await rpc('confirmTx', tx);
    if (when === 'after') {
      assert.equal(refused.value?.result, 200, refused.error?.message);
      stopped = await run('other-start');
      await transport.binding({ phase: 'broadcast', address, leaseId, hash: tx.hash });
      refused = await rpc('broadcastTx', refused.value);
    }
    assert.equal(stopped.record.state, 'dispatch-started');
    assert.deepEqual(stopped.effects, ['confirmTx']);
    assert.notEqual(stopped.record.artifactHash, sha(JSON.stringify(tx)), 'the other process signed other bytes for the same payment');
    assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], [confirms, 0]);
    assert.equal(refused.error?.code, 'outcome_unknown');
    const records = await w.records();
    assert.deepEqual(records.at(-1), stopped.record, 'the refused send starts no dispatch of its own');
    await w.close();

    const saved = when === 'after' ? tx : JSON.parse(Buffer.from(stopped.signed.bytes, 'base64').toString());
    const db = await reopenPurchase(t, saved, stopped.now), result = await run('reopen', db.location());
    assert.equal(db.prepare('SELECT status FROM operations').get().status, 'payment_handoff');
    assert.deepEqual(result.after, records);
    assert.deepEqual(result.rows, []);
    assertHeld(result, status);
  });
}

test('an open dispatch start that cannot be read as a native transfer holds the payment', async t => {
  const { createEffectHistory } = await import('../src/wallet/effect-history.mjs');
  const { bindPaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');
  for (const [name, kind, bytes] of [['without its kind', undefined, null], ['with damaged signed bytes', { kind: 'native' }, 'TEST']]) await t.test(name, async t => {
    const w = world(t, { bound: await bindFixture(), agreement: true });
    w.open();
    const tx = w.signedTransfer(1);
    bindPaymentLane({}, w.transport(), await reopenPurchase(t, tx, Date.now()));
    const payload = { content: tx.content }, history = createEffectHistory({ journal: w.journal() });
    const record = { operationId: 'TEST-op', lane: `${LANE_PREFIX}${JSON.stringify(['testnet', IDENTITY, w.address])}`, artifactHash: 'a'.repeat(64), passId: 'p1', ...kind };
    assert.equal(await w.transport().nativeTransferClaimed(w.address, payload), null);
    if (bytes) await history.append({ ...record, state: 'signed', bytes });
    await history.append({ ...record, state: 'dispatch-started' });
    assert.equal(await w.transport().nativeTransferClaimed(w.address, payload), 'dispatch-started');
  });
});
