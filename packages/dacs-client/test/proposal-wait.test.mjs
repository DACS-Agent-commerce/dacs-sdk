import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { openDatabase, createOperationStore } = await import('./helpers/composed-purchase-store.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { createPurchaseService, purchaseNext } = await import('../src/purchases.mjs');
const { createHostStop } = await import('../src/host-stop.mjs');
const { protocolStageHelp, createSellerRequestRecords } = await import('../src/dacs/protocol-purchases.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { commandFailures, mayHaveReachedSeller, savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');

// Give this test's own factory a handle to the command adapters. Its store, command selection and answer handling run unchanged.
async function proposalFactory() {
  const target = new URL('../src/dacs/protocol-purchases.mjs?proposal-unit', import.meta.url).href;
  const hook = registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== target) return loaded;
    const source = Buffer.from(loaded.source).toString().replace('const purchases = {', 'const purchases = { proposalCommand, settleProposal, bundleCommand, note,');
    return { ...loaded, source };
  } });
  try { return (await import(target)).createProtocolPurchases; }
  finally { hook.deregister(); }
}
const createProtocol = await proposalFactory();
const START = Date.UTC(2040, 0, 1), END = START + 1_800_000;
const hash = 'a'.repeat(64), accountId = 'buyer', jobId = 'order';
const payload = { jobId, agreementSignature: 'saved-proposal-signature' };
const result = { disposition: 'complete', contribution: 'recorded-contribution' };
const refusal = { error: 'peer_proposal_invalid', message: 'invalid proposal' };
const signedUnavailable = { error: 'seller_unavailable', message: 'try later' };
const invalid = { code: 'seller_command_answer_invalid' };
const iso = (ms) => new Date(ms).toISOString();

function purchase(t, answers, { approval = END, deadline = END, session = END, capability = END, stopped, beforeTransmit } = {}) {
  setPurchaseAdmission('testnet-tp1');
  const dir = mkdtempSync(join(tmpdir(), 'proposal-wait-'));
  const store = createSqlitePurchaseStore(), requests = [], signedAnswers = [];
  let time = START, db, ops, service, protocol, operationId, coordinates = null;
  const now = () => time, row = () => ops.get(accountId, operationId), state = () => row().state.protocol;
  const open = () => {
    db?.close();
    db = openDatabase(join(dir, 'purchase.sqlite'));
    ops = createOperationStore({ db, handoffSecret: 'unit-test-'.repeat(4), now });
    const options = { db, ops, store, now, coordinates: { get: () => coordinates }, config: {}, purposes: { APPROVE_PURCHASE: 'test' } };
    service = createPurchaseService(options);
    protocol = createProtocol(options);
  };
  t.after(() => {
    setPurchaseAdmission('held');
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  open();
  db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(accountId, 'test', accountId, iso(START));
  const scope = { jobId, buyer: accountId, seller: 'seller', listingPin: {}, contextScopeHash: hash, expiresAt: session };
  const initial = { stage: 'agreement-signing', attempts: [], signatures: { agreement: payload.agreementSignature },
    planned: { plan: { agreementHash: hash }, draft: { terms: { deadline } } },
    sessionBegin: { scope, approvalSnapshot: { purchaseId: 'test-purchase', buyer: accountId, bindingDigest: hash, valuesDigest: hash,
      originalDeadline: approval, currentDeadline: approval, expiresAt: session, signedRev: null, approved: null } },
    sessionCommandCapability: { token: 'test', generation: 1, expiresAt: capability },
    sessionDelegation: { payload: { expiresAt: session }, signature: 'saved-delegation' } };
  const expiresAt = iso(approval);
  operationId = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: 'test', request: {}, status: 'agreement_pending',
    terms: { protocol: { jobId }, buyer: { wallet: 'buyer' }, approvalExpiresAt: expiresAt }, termsHash: hash, expiresAt,
    state: { protocol: initial } }).operation.id;
  ops.record(operationId, 'protocol_agreement_signed', { agreementHash: hash });

  // Unsigned replies arrive at the session client. Signed fixtures enter at its verified answer boundary.
  function pipe() {
    let current = row();
    const holder = { get: () => current, set: (next) => { current = next; } };
    const requestRecords = createSellerRequestRecords({ db, ops, transaction: store.transaction, holder, now, hostStop: createHostStop(stopped) });
    const sessionClient = createSellerSessionCommandClient({ endpoint: 'https://seller.example.invalid', seller: 'seller', requestRecords, now,
      admission: { binding: {}, currentLocal: () => ({}) }, assertNotStopped() {},
      connector: { send(request) {
        beforeTransmit?.();
        request.beforeTransmit();
        const reply = answers[requests.length];
        requests.push(request.body.toString());
        if (reply === 'lost' || reply === 'bound') {
          if (reply === 'bound') signedAnswers.push(result);
          throw new Error('answer lost');
        }
        if (Number.isInteger(reply)) return { status: reply, headers: {}, body: Buffer.from('{}') };
        assert.ok(['scope', 'undecided'].includes(reply), 'expected an unsigned reply');
        const scopeError = reply === 'scope';
        return { status: scopeError ? 403 : 503, headers: {},
          body: Buffer.from(JSON.stringify({ error: scopeError ? 'session_scope_refused' : 'operation_uncertain' })) };
      } } });
    const client = { command(input) {
      const answer = answers[requests.length];
      if (answer !== result && answer !== refusal && answer !== signedUnavailable) return sessionClient.command(input);
      const attempt = requestRecords.start(DACS_SELLER_SESSION_PATHS.commands, input.body);
      attempt.check();
      requests.push(attempt.text);
      signedAnswers.push(answer);
      const status = answer === signedUnavailable ? 503 : answer === refusal ? 422 : 200;
      const request = { ...input.expected.request, agreementHash: answer === refusal ? null : hash, nonce: requests.length };
      const bodyBytes = Buffer.from(JSON.stringify({ request, result: { answer } }));
      const headers = { [DACS_SELLER_HTTP_HEADER]: 'proof', 'x-dacs-derived-request': 'request' };
      return { status, request, bodyBytes, finish: () => attempt.finish('result', { status, headers, body: bodyBytes }) };
    } };
    return { client, requestRecords, holder, failures: commandFailures() };
  }
  function counts(sends, ids, answersSigned) {
    const history = ops.history(operationId), entries = state().delegatedCommandHandoffs;
    const events = (name) => history.filter(({ type }) => type === name).length;
    assert.deepEqual([requests.length, new Set(requests.map(text => JSON.parse(text).requestId)).size, Object.keys(entries).length], [sends, ids, ids]);
    assert.deepEqual([events('protocol_agreement_signed'), signedAnswers.length, events('protocol_wallet_anchor_intent'), events('payment_handoff')], [1, answersSigned, 0, 0]);
    assert.deepEqual(state().signatures, initial.signatures);
    for (const text of requests) {
      const body = JSON.parse(text);
      assert.deepEqual(body.body.payload, payload);
      assert.deepEqual(savedCommandBody(entries[body.requestId]), body);
    }
  }
  return { requests, state, row, counts, restart: open, at: ms => { time = START + ms; }, handoff: () => { coordinates = { reportedTxHash: hash }; },
    proposalAttempt() {
      const adapter = pipe();
      return { ask: () => protocol.proposalCommand(adapter, payload), failures: adapter.failures,
        save: (error) => protocol.note(adapter.holder.get(), 'agreement', 'indeterminate', error.message, {},
          { causeCode: adapter.failures.cause, dispatched: adapter.failures.dispatched }) };
    },
    events: () => ops.history(operationId),
    ask: () => protocol.proposalCommand(pipe(), payload), settle: () => protocol.settleProposal(pipe()),
    bundle: () => protocol.bundleCommand(pipe(), DACS_SELLER_HTTP_PATHS.bundleRequest, { jobId }),
    cancel: () => service.cancel({ accountId, operationId }), view: () => service.status(accountId, operationId) };
}

test('only unsigned 500 through 599 carry the command cause and leave the seller write unresolved', async (t) => {
  for (const [status, cause] of [[499, undefined], [500, 'status-5xx'], [503, 'status-5xx'], [599, 'status-5xx'], [600, undefined]]) {
    const w = purchase(t, [status]), attempt = w.proposalAttempt();
    const error = await attempt.ask().then(() => assert.fail('accepted unsigned answer'), (error) => error);
    assert.equal(error.code, invalid.code);
    assert.deepEqual(error.details, { unsignedStatus: status });
    assert.deepEqual([error.causeCode, attempt.failures.cause, attempt.failures.dispatched], [cause, cause, undefined]);
    const [id] = Object.keys(w.state().delegatedCommandHandoffs);
    assert.equal(mayHaveReachedSeller(w.state(), id), true);
    assert.equal(w.state().delegatedCommandHandoffs[id].stage, 'pending');
    w.counts(1, 1, 0);
  }
  const signed = purchase(t, [signedUnavailable]), attempt = signed.proposalAttempt();
  await assert.rejects(attempt.ask(), { code: 'seller_unavailable', details: { status: 503 } });
  assert.equal(attempt.failures.cause, undefined);
  assert.equal(Object.values(signed.state().delegatedCommandHandoffs)[0].stage, 'answered');
  signed.counts(1, 1, 1);
});

for (const lost of [false, true]) test('an unsigned undecided 503 keeps its cause on a ' + (lost ? 'lost save' : 'saved attempt'), async (t) => {
  const w = purchase(t, ['undecided']), attempt = w.proposalAttempt();
  const error = await attempt.ask().then(() => assert.fail('accepted undecided answer'), (error) => error);
  assert.deepEqual(error.details, { unsignedStatus: 503, undecided: true });
  const [id] = Object.keys(w.state().delegatedCommandHandoffs);
  assert.equal(w.state().sellerRequests['session:' + id].undecided, true);
  if (lost) {
    assert.equal((await w.cancel()).cancelled, true);
    assert.throws(() => attempt.save(error), { code: 'invalid_state' });
    assert.equal(w.row().status, 'cancelled');
    assert.deepEqual(w.state().attempts, []);
  } else {
    attempt.save(error);
    assert.equal(w.row().status, 'agreement_pending');
    assert.equal(w.state().attempts.at(-1).causeCode, 'status-5xx');
  }
  const [event] = w.events().filter(({ type }) => type === 'protocol_agreement');
  assert.deepEqual([event.data.outcome, event.data.causeCode, event.data.dispatched, event.data.written],
    ['indeterminate', 'status-5xx', undefined, undefined]);
  assert.equal(w.state().delegatedCommandHandoffs[id].stage, 'pending');
  w.counts(1, 1, 0);
});

function waiting(w, end) {
  const { next, protocol } = w.view();
  for (const text of [next, protocol.next]) {
    assert.match(text, /waiting for the seller/i);
    assert.match(text, /no payment was signed or sent/i);
    assert.ok(text.includes(iso(end)), text);
    assert.doesNotMatch(text, /refus|nothing was signed|sign the|approve the/i);
  }
}

test('two undecided replies each wait five seconds across restarts before the planned hash is used', async (t) => {
  const w = purchase(t, ['lost', 'undecided', 'undecided', 'scope']);
  await assert.rejects(w.ask(), /answer lost/);
  w.counts(1, 1, 0);
  await assert.rejects(w.settle(), invalid);
  w.counts(2, 1, 0);
  waiting(w, END);
  const [id] = Object.keys(w.state().delegatedCommandHandoffs), entry = w.state().delegatedCommandHandoffs[id];
  for (const [at, sends] of [[5_000, 2], [10_000, 3]]) {
    w.at(at - 2_500);
    w.restart();
    w.at(at - 1);
    await assert.rejects(w.ask(), invalid);
    w.counts(sends, 1, 0);
    waiting(w, END);
    const prior = w.state().sellerRequests[`session:${id}`];
    w.at(at);
    await assert.rejects(w.settle(), invalid);
    if (at === 10_000) assert.deepEqual(w.state().sellerRequests[`session:${id}`], prior);
    w.counts(sends + 1, sends === 2 ? 1 : 2, 0);
    assert.deepEqual(w.state().delegatedCommandHandoffs[id], entry);
    waiting(w, END);
  }
  const [first, retry, repeat, fresh] = w.requests;
  assert.equal(first, retry);
  assert.equal(retry, repeat);
  assert.equal(JSON.parse(first).scope.agreementHash, null);
  assert.equal(JSON.parse(fresh).scope.agreementHash, hash);
  assert.notEqual(JSON.parse(fresh).requestId, id);
  assert.deepEqual(JSON.parse(fresh).body, JSON.parse(first).body);
  for (const saved of Object.values(w.state().delegatedCommandHandoffs)) assert.deepEqual([saved.stage, saved.answer, saved.refusal], ['pending', undefined, undefined]);
});

for (const answer of [result, refusal]) {
  test(`an unbound proposal waits for the first request's ${answer === result ? 'contribution' : 'final refusal'} across restart`, async (t) => {
    const w = purchase(t, ['undecided', 'undecided', 'scope', answer]);
    for (const ms of [0, 5_000, 10_000]) {
      w.at(ms);
      await assert.rejects(w.ask(), invalid);
    }
    w.restart();
    w.at(14_999);
    await assert.rejects(w.settle(), invalid);
    w.counts(3, 2, 0);
    w.at(15_000);
    if (answer === result) await w.settle();
    else await assert.rejects(w.settle(), { code: refusal.error, details: { status: 422 } });
    assert.equal(w.requests[3], w.requests[0]);
    assert.equal(JSON.parse(w.requests[2]).scope.agreementHash, hash);
    w.restart();
    if (answer === result) assert.deepEqual(await w.ask(), result);
    else await assert.rejects(w.ask(), { code: refusal.error, details: { status: 422 } });
    await w.settle();
    w.counts(4, 2, 1);
    assert.deepEqual(w.state().agreementBinding, answer === result ? { agreementHash: hash, generation: 1 } : undefined);
    const entries = w.state().delegatedCommandHandoffs;
    assert.deepEqual(entries[JSON.parse(w.requests[0]).requestId].answer.result.answer, answer);
    assert.equal(entries[JSON.parse(w.requests[2]).requestId].stage, 'pending');
  });
}

test('a proposal bound during the wait reuses the saved planned request', async (t) => {
  const w = purchase(t, ['undecided', 'undecided', 'scope', 'scope', result]);
  for (const ms of [0, 5_000, 10_000]) {
    w.at(ms);
    await assert.rejects(w.ask(), invalid);
  }
  w.at(15_000);
  assert.deepEqual(await w.ask(), result);
  assert.equal(w.requests[3], w.requests[0]);
  assert.equal(w.requests[4], w.requests[2]);
  assert.equal(w.state().agreementBinding.agreementHash, hash);
  w.counts(5, 2, 1);
});

test('a lost resend allows immediate recovery and preserves the first completed wait', async (t) => {
  const w = purchase(t, ['undecided', 'lost', 'undecided', result]);
  await assert.rejects(w.ask(), invalid);
  w.at(5_000);
  await assert.rejects(w.ask(), /answer lost/);
  w.counts(2, 1, 0);
  w.restart();
  await assert.rejects(w.ask(), invalid);
  w.at(9_999);
  await assert.rejects(w.ask(), invalid);
  w.counts(3, 1, 0);
  w.at(10_000);
  assert.deepEqual(await w.ask(), result);
  w.counts(4, 2, 1);
  assert.equal(JSON.parse(w.requests[3]).scope.agreementHash, hash);
  assert.doesNotMatch(w.view().next, /waiting for the seller/i);
});

test('a wait that would run past the end of the session or the approval holds no proposal back', async (t) => {
  for (const ends of [{ capability: START + 9_000 }, { session: START + 9_000 }, { approval: START + 9_000 }]) {
    const w = purchase(t, ['undecided', 'undecided', 'scope'], ends);
    await assert.rejects(w.ask(), invalid);
    w.at(5_000);
    await assert.rejects(w.settle(), invalid);
    w.counts(2, 1, 0);
    w.at(5_001);
    await assert.rejects(w.settle(), invalid);
    assert.equal(w.requests.length, 3, `${Object.keys(ends)[0]}: the next ask goes out before the end`);
  }
});

for (const [name, ask] of [['proposal', 'ask'], ['bundle request', 'bundle']]) {
  test(`an undecided ${name} waits for a live session and an open purchase`, async (t) => {
    for (const limit of ['approval', 'session', 'capability', 'stop']) {
      await t.test(limit, async (t) => {
        let stopped = false;
        const bounds = limit === 'stop' ? { stopped: () => stopped } : { [limit]: START + 5_000 };
        const w = purchase(t, ['undecided', 'undecided'], bounds);
        await assert.rejects(w[ask](), invalid);
        const { delegatedCommandHandoffs, sellerRequests, signatures } = w.state();
        assert.equal(Object.keys(delegatedCommandHandoffs).length, 1);
        assert.equal(Object.values(sellerRequests)[0].undecided, true);
        w.at(5_000);
        stopped = limit === 'stop';
        const code = stopped ? 'writes_stopped' : limit === 'approval' ? 'invalid_state' : 'session_key_expired';
        await assert.rejects(w[ask](), { code });
        const after = w.state();
        assert.equal(w.requests.length, 1);
        assert.deepEqual([after.delegatedCommandHandoffs, after.sellerRequests, after.signatures], [delegatedCommandHandoffs, sellerRequests, signatures]);
      });
    }
  });
}

test('a proposal checks the capability again just before transmission', async (t) => {
  const w = purchase(t, ['undecided', 'undecided'], { capability: START + 6_000, beforeTransmit() {
    if (w.requests.length) w.at(6_000);
  } });
  await assert.rejects(w.ask(), invalid);
  const saved = w.state().delegatedCommandHandoffs;
  w.at(5_000);
  await assert.rejects(w.settle(), { code: 'session_key_expired' });
  assert.deepEqual(w.state().delegatedCommandHandoffs, saved);
  w.counts(1, 1, 0);
});

test('admitting the planned proposal and repeating it both require a current capability', async (t) => {
  for (const asks of [2, 3]) {
    const w = purchase(t, ['undecided', 'undecided', 'scope', 'undecided'], { capability: START + asks * 5_000 });
    for (let i = 0; i < asks; i++) {
      w.at(i * 5_000);
      await assert.rejects(w.ask(), invalid);
    }
    const saved = w.row();
    w.at(asks * 5_000);
    await assert.rejects(w.settle(), { code: 'session_key_expired' });
    assert.deepEqual(w.row(), saved);
    w.counts(asks, asks - 1, 0);
  }
});

test('the planned scope stays on one ID through another undecided reply', async (t) => {
  const w = purchase(t, ['undecided', 'undecided', 'undecided', 'scope']);
  for (const [ms, sends, ids] of [[0, 1, 1], [4_999, 1, 1], [5_000, 2, 1], [9_999, 2, 1], [10_000, 3, 2], [14_999, 3, 2], [15_000, 4, 2]]) {
    w.at(ms);
    await assert.rejects(w.ask(), invalid);
    w.counts(sends, ids, 0);
  }
  assert.equal(w.requests[0], w.requests[1]);
  assert.equal(w.requests[2], w.requests[3]);
  assert.equal(JSON.parse(w.requests[2]).scope.agreementHash, hash);
});

test('a bound proposal with a lost answer recovers its recorded contribution immediately after a scope refusal', async (t) => {
  const w = purchase(t, ['bound', 'scope', result]);
  await assert.rejects(w.ask(), /answer lost/);
  w.counts(1, 1, 1);
  w.restart();
  assert.deepEqual(await w.ask(), result);
  w.counts(3, 2, 2);
  assert.equal(w.requests[0], w.requests[1]);
  assert.equal(JSON.parse(w.requests[2]).scope.agreementHash, hash);
  assert.equal(w.state().agreementBinding.agreementHash, hash);
  assert.deepEqual(await w.ask(), result);
  w.counts(3, 2, 2);
});

for (const answer of [result, refusal]) {
  test(`a signed ${answer === result ? 'result' : 'final refusal'} on the first resend is kept and replayed`, async (t) => {
    const w = purchase(t, ['undecided', answer]);
    await assert.rejects(w.ask(), invalid);
    w.counts(1, 1, 0);
    w.at(5_000);
    for (let i = 0; i < 2; i++) {
      if (answer === result) assert.deepEqual(await w.ask(), result);
      else await assert.rejects(w.ask(), { code: refusal.error, details: { status: 422 } });
      w.counts(2, 1, 1);
      const [saved] = Object.values(w.state().delegatedCommandHandoffs);
      assert.equal(saved.stage, 'answered');
      assert.deepEqual(saved.answer.result.answer, answer);
      assert.doesNotMatch(w.view().next, /waiting for the seller/i);
      w.restart();
    }
  });
}

test('cancelling while waiting ends local requests and keeps the saved proposal', async (t) => {
  const w = purchase(t, ['undecided']);
  await assert.rejects(w.ask(), invalid);
  w.counts(1, 1, 0);
  const saved = w.state().delegatedCommandHandoffs;
  w.at(4_999);
  assert.equal((await w.cancel()).cancelled, true);
  w.restart();
  w.at(5_000);
  await assert.rejects(w.ask(), { code: 'invalid_state' });
  assert.equal(w.row().status, 'cancelled');
  assert.doesNotMatch(w.view().next, /waiting for the seller|ended unpaid/i);
  assert.deepEqual(w.state().delegatedCommandHandoffs, saved);
  w.counts(1, 1, 0);
});

for (const field of ['approval', 'deadline', 'session', 'capability']) {
  test(`the ${field} ends the proposal wait at equality without a write`, async (t) => {
    const w = purchase(t, ['undecided'], { [field]: START + 4_000 });
    await assert.rejects(w.ask(), invalid);
    const saved = w.row();
    w.at(3_999);
    waiting(w, START + 4_000);
    w.at(4_000);
    const { operation, next, protocol } = w.view();
    assert.equal(operation.status, field === 'approval' ? 'expired' : 'agreement_pending');
    for (const text of [next, protocol.next]) {
      if (field === 'approval') {
        assert.match(text, /expired.*ended unpaid/i);
      } else {
        assert.match(text, /order window expired.*can no longer ask the seller for this order/i);
        assert.match(text, /no payment was signed or sent.*nothing was paid/i);
        assert.match(text, /cancel the order.*wait.*end automatically/i);
        assert.ok(text.includes(iso(END)));
        assert.doesNotMatch(text, /ended unpaid/i);
      }
      assert.doesNotMatch(text, /ask again|refus|sign the/i);
    }
    w.at(END - START);
    const expired = w.view();
    for (const text of [expired.next, expired.protocol.next]) assert.equal(text, 'The approval window expired. This purchase ended unpaid.');
    assert.equal(protocolStageHelp(saved, { now: () => END }), 'The order window expired. This purchase ended unpaid.');
    assert.deepEqual(w.row(), saved);
    w.counts(1, 1, 0);
  });
}

test('proposal guidance respects a result, a claimed CREATE, and payment evidence in every purchase status', async (t) => {
  const w = purchase(t, ['undecided']);
  await assert.rejects(w.ask(), invalid);
  const view = (status, patch) => ({ ...w.row(), status, state: { protocol: { ...w.state(), ...patch } } });
  for (const status of ['agreement_pending', 'expired']) {
    assert.doesNotMatch(purchaseNext(view(status, { proposalResult: result })), /waiting for the seller|ended unpaid/i);
    assert.match(purchaseNext(view(status, { walletAnchorClaimed: true })), /only read back/i);
  }
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain',
    'payment_mismatch', 'payment_failed', 'superseded', 'settled_verified', 'expired', 'cancelled', 'terms_changed', 'agreement_rejected']) {
    for (const evidence of [{ transfer: { txHash: hash } }, { claim: { txHash: hash } }, { paymentEvidence: { txHash: hash } }]) {
      const operation = view(status, evidence);
      for (const text of [purchaseNext(operation), protocolStageHelp(operation)]) {
        assert.doesNotMatch(text ?? '', /ask again until|ended unpaid|no payment was signed/i, status);
      }
    }
  }
  const paid = view('settled_verified', { stage: 'payment-observed', transfer: { txHash: hash },
    agreement: { artifact: { terms: { deadline: END } } },
    sellerRequests: { 'session:payment': { stage: 'payment-observed', undecided: true } } });
  for (const time of [END - 1, END]) {
    const text = protocolStageHelp(paid, { now: () => time });
    assert.match(text, /^paid, delivery not confirmed yet; do not pay again .*ask again/i);
    assert.ok(text.includes(iso(END)));
    assert.doesNotMatch(text, /ask again until|ended unpaid/i);
  }
  w.handoff();
  for (const at of [0, END - START]) {
    w.at(at);
    const { next, protocol } = w.view();
    for (const text of [next, protocol.next]) assert.match(text, /may have been sent.*do not pay again/i);
  }
  w.counts(1, 1, 0);
});

test('an expired pending proposal distinguishes a saved Agreement from a possible payment', async t => {
  const w = purchase(t, ['lost']);
  await assert.rejects(w.ask(), /answer lost/);
  const help = patch => protocolStageHelp({ ...w.row(), status: 'expired', state: { protocol: { ...w.state(), ...patch } } });
  assert.equal(help({}), 'The approval window expired before payment approval.');
  for (const patch of [{ nativePaymentLaneIssued: true }, { transfer: { txHash: hash } }, { claim: { txHash: hash } }]) {
    assert.match(help(patch), /may have been sent.*do not pay again/i);
  }
  assert.match(help({ walletAnchorClaimed: true }), /only read back/i);
  w.counts(1, 1, 0);
});

test('the direct protocol view treats an issued wallet guard as a possible payment', async t => {
  const w = purchase(t, ['undecided']);
  await assert.rejects(w.ask(), invalid);
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs');
  const operation = { ...w.row(), state: { protocol: { ...w.state(), nativePaymentLaneIssued: true } } };
  assert.match(protocolView(operation, { now: () => START }).next, /may have been sent.*do not pay again/i);
});
