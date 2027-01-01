import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const privateProfile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateProfile);
const { contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { account, client, connect, remaining, setPurchaseAdmission, testBuyer } = await import('./helpers/approval-world.mjs');

const seed = randomBytes(32);
const buyer = testBuyer(seed);
const { address, terms } = buyer;
const { checkFiveFieldTransfer } = await import('../src/dacs/approval-steps.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const child = fileURLToPath(new URL('./helpers/approval-child.mjs', import.meta.url));
const notFound = { code: 'not_found' }, changed = { code: 'review_changed' }, replay = { code: 'challenge_replayed' };
const mismatch = { code: 'binding_mismatch' }, denied = { code: 'paid_send_not_authorized' };

async function world(t, path, effects) {
  if (!path) {
    const dir = mkdtempSync(join(tmpdir(), 'approval-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    path = join(dir, 'orders.sqlite');
  }
  const w = await connect(path, buyer, effects);
  t.after(() => { if (w.db.isOpen) w.db.close(); });
  return w;
}

test('reads the exact frozen review synchronously without writes, challenges or authority reads', async t => {
  const w = await world(t), { id } = w.seed();
  const before = w.db.prepare('SELECT total_changes() n').get().n, reads = w.authority.state.calls;
  const prompt = w.prompt(id);
  assert.ok(Object.isFrozen(prompt) && Object.isFrozen(prompt.counterpartyRows[0]));
  assert.equal(prompt.network, 'testnet');
  assert.equal(prompt.hash, sha256Hex(prompt.text));
  assert.equal(prompt.revision, w.ops.history(id).at(-1).seq);
  assert.equal(prompt.maximumDebitOs, '16999999900');
  w.db.exec('BEGIN');
  assert.equal(w.prompt(id), null);
  w.db.exec('ROLLBACK');
  for (const [service, owner, operation] of [[w.service, 'foreign', id], [w.service, account, 'bad'], [w.passive, account, id]]) {
    assert.throws(() => service.readApprovalPrompt(owner, operation), notFound);
  }
  w.config.unlinked = true;
  assert.throws(() => w.prompt(id), notFound);
  assert.equal(w.db.prepare('SELECT total_changes() n').get().n, before);
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM challenges').get().n, 0);
  assert.equal(w.authority.state.calls, reads);
  assert.deepEqual(w.calls, []);
});

test('saves the handout before the wallet and uses one claim across connections and a restart', async t => {
  const w = await world(t), other = await world(t, w.path), { id } = w.seed(), input = w.step(id);
  const answers = await Promise.allSettled([w.send(input), other.send(input)]);
  assert.deepEqual(answers.filter(x => x.status === 'fulfilled'), [{ status: 'fulfilled', value: undefined }]);
  assert.deepEqual(answers.filter(x => x.status === 'rejected').map(x => x.reason.code), ['challenge_replayed']);
  const sends = [...w.sends, ...other.sends];
  assert.equal(sends.length, 1);
  assert.equal(sends[0].coordinates, 1);
  assert.equal(sends[0].status, 'payment_handoff');
  assert.equal(w.claims(id).length, 1);
  assert.equal(w.get(id).status, 'payment_uncertain');
  w.db.close();
  other.db.close();
  const restarted = await world(t, w.path);
  assert.equal(restarted.prompt(id), null);
  await assert.rejects(restarted.send(input), replay);
  assert.equal(restarted.signed.length + restarted.sends.length, 0);
});

test('two processes at one store send one payment', async t => {
  const w = await world(t), { id } = w.seed(), input = w.step(id);
  const children = [1, 2].map(() => {
    const proc = fork(child, [w.path, JSON.stringify(input)], { execArgv: ['--import', privateProfile], stdio: ['pipe', 'inherit', 'inherit', 'ipc'] });
    proc.stdin.end(seed);
    return proc;
  });
  const results = children.map(async proc => {
    const exit = once(proc, 'exit');
    const message = () => Promise.race([once(proc, 'message'), exit.then(([code]) => { throw new Error('child exit ' + code); })]);
    assert.equal((await message())[0], 'ready');
    const result = await message();
    assert.equal((await exit)[0], 0);
    return result[0];
  });
  const ready = children.map(proc => once(proc, 'message'));
  try {
    await Promise.race([Promise.all(ready), Promise.all(results)]);
    for (const proc of children) proc.send('go');
    const both = await Promise.all(results);
    assert.deepEqual(both.sort((a, b) => a.code.localeCompare(b.code)), [
      { code: 'challenge_replayed', signatures: 0, sends: 0 }, { code: 'done', signatures: 1, sends: 1 } ]);
    assert.equal(w.claims(id).length, 1);
  } finally { for (const proc of children) if (proc.exitCode === null) proc.kill(); }
});

test('different revisions may hold challenges but only one enters approved', async t => {
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const w = await world(t, undefined, { sign: () => { entered(); return gate; } });
  const other = await world(t, w.path), { id } = w.seed(), first = w.send(w.step(id));
  await Promise.race([waiting, first]);
  try { await other.send(other.step(id)); } finally { release(); }
  await assert.rejects(first, { code: 'invalid_state' });
  assert.equal(w.signed.length + other.signed.length, 2);
  assert.equal(w.sends.length + other.sends.length, 1);
});

test('a current revision cannot pay after a handout through another route', async t => {
  const w = await world(t), op = w.seed(), input = w.step(op.id);
  w.patch(op, {}, 'payment_handoff');
  await assert.rejects(w.send({ ...input, revision: w.ops.history(op.id).at(-1).seq }), changed);
  assert.equal(w.claims(op.id).length + w.signed.length + w.sends.length, 0);
});

test('checks the stop before claiming and after the permit, recording the suspension', async t => {
  const w = await world(t), { id } = w.seed(), input = w.step(id);
  w.config.stopped = true;
  for (const service of [w.service, w.internal]) await assert.rejects(w.send(input, service), { code: 'writes_stopped' });
  assert.equal(w.claims(id).length, 0);
  w.config.stopped = false;
  w.config.stopAfterPermit = true;
  await assert.rejects(w.send(input), { code: 'writes_stopped' });
  assert.equal(w.sends.length, 0);
  assert.equal(w.get(id).state.protocol.sellerSuspension.cause, 'writes_stopped');
});

test('requires a wallet and a permit function before claiming the review', async t => {
  const w = await world(t), { id } = w.seed(), input = w.step(id);
  await assert.rejects(w.service.sendApprovedStep(input), { code: 'invalid_request' });
  await assert.rejects(w.service.sendApprovedStep(input, { wallet: w.ports.wallet }), denied);
  assert.equal(w.claims(id).length + w.calls.length, 0);
  assert.equal(w.coordinates.get(id), null);
  await w.send(input);
  assert.equal(w.sends.length, 1);
});

test('binds the remaining fee after Agreement costs to the permit and the same wallet request', async t => {
  const w = await world(t), { id } = w.seed();
  assert.equal(w.prompt(id).feeCapOs, remaining);
  await w.send(w.step(id));
  const [permit] = w.permits;
  assert.deepEqual(permit.limit, { feeCeilingOs: remaining });
  assert.equal(permit.bound, remaining);
  assert.ok(Object.isFrozen(permit.request.params[0]));
  assert.equal(w.sends[0].request, permit.request);
  assert.equal(w.sends[0].options.paidApproval, w.permit);
  assert.equal(w.signed[0], w.db.prepare('SELECT message FROM challenges').get().message);
});

test('refuses a missing, invalid or increased handout limit before requesting a permit', async t => {
  for (const limit of [undefined, '0', '01', '15000000000']) {
    const w = await world(t), { id } = w.seed();
    w.override({ approve: async input => ({ ...await w.service.approve(input), paymentFeeCeilingOs: limit }) });
    await assert.rejects(w.send(w.step(id), w.internal), limit === '15000000000' ? changed : denied);
    assert.equal(w.permits.length + w.sends.length, 0);
    assert.equal(w.get(id).status, 'payment_handoff');
  }
});

test('keeps a refused permit held and returns from a renewal without sending', async t => {
  const w = await world(t), { id } = w.seed();
  w.override({ approve: () => ({ operation: { status: 'agreement_pending' }, payload: null }) });
  assert.equal(await w.send(w.step(id), w.internal), undefined);
  assert.equal(w.permits.length, 0);
  w.config.denied = true;
  await assert.rejects(w.send(w.step(id)), denied);
  assert.equal(w.get(id).status, 'payment_handoff');
  assert.equal(w.sends.length, 0);
});

test('checks the public profile again between the permit and the native lane', async t => {
  const w = await world(t), { id } = w.seed();
  w.config.disconnect = true;
  await assert.rejects(w.send(w.step(id)), { code: 'profile_not_admitted' });
  assert.equal(w.sends.length, 0);
  assert.equal(w.permits.length, 1);
});

test('refuses malformed, stale, expired, unlinked or unmeasured steps before the claim', async t => {
  const w = await world(t), { id } = w.seed(), input = w.step(id);
  for (const extra of [{ extra: true }, { [Symbol()]: 3 }, { revision: -1 }, { account: ' buyer' }, { step: 'pay' }, { expiresAt: 'bad' }]) {
    await assert.rejects(w.send({ ...input, ...extra }), { code: 'invalid_request' });
  }
  for (const different of [{ hash: 'f'.repeat(64) }, { jobId: 'other' }, { revision: 99 }, { expiresAt: new Date().toISOString() }]) {
    await assert.rejects(w.send({ ...input, ...different }), mismatch);
  }
  w.config.unlinked = true;
  await assert.rejects(w.send(input), { code: 'wrong_wallet' });
  w.config.unlinked = false;
  w.config.measured = false;
  await assert.rejects(w.send(input), { code: 'payment_margin_unmeasured' });
  w.config.measured = true;
  w.db.prepare('UPDATE operations SET expires_at = ?').run(new Date(0).toISOString());
  await assert.rejects(w.send(input), changed);
  assert.equal(w.claims(id).length + w.signed.length, 0);
});

test('checks challenge and transfer bindings before their respective wallet calls', async t => {
  const w = await world(t), { id } = w.seed();
  w.config.badBinding = true;
  await assert.rejects(w.send(w.step(id)), mismatch);
  assert.equal(w.signed.length, 0);
  w.config.badBinding = false;
  w.override({ approve: async input => {
    const answer = await w.service.approve(input);
    answer.payload.content.to = address;
    return answer;
  } });
  await assert.rejects(w.send(w.step(id), w.internal), mismatch);
  assert.equal(w.permits.length + w.sends.length, 0);
});

test('Pay rejects a signature on different text and leaves the challenge unspent', async t => {
  const w = await world(t), { id } = w.seed(), input = w.step(id);
  const request = w.ports.wallet.request;
  w.ports.wallet.request = (call, options) => call.method === 'sign'
    ? request({ ...call, params: [call.params[0] + '\n'] }) : request(call, options);
  await assert.rejects(w.send(input), { code: 'bad_signature' });
  await assert.rejects(w.send(input), replay);
  assert.equal(w.db.prepare('SELECT consumed_at FROM challenges').get().consumed_at, null);
  assert.equal(w.get(id).status, 'awaiting_approval');
  assert.equal(w.signed.length, 1);
  assert.equal(w.permits.length + w.sends.length, 0);
});

test('Pay consumes its signed challenge once for this purchase', async t => {
  const w = await world(t), { id } = w.seed();
  await w.send(w.step(id));
  const row = w.db.prepare('SELECT id, purpose, binding, consumed_by FROM challenges').get();
  assert.equal(row.consumed_by, id);
  const { signature } = w.db.prepare('SELECT signature FROM approvals WHERE challenge_id = ?').get(row.id);
  assert.throws(() => w.challenges.verifyAndConsume({ challengeId: row.id, purpose: row.purpose, signature,
    expectedBinding: JSON.parse(row.binding), consumedBy: id }), replay);
  assert.equal(w.sends.length, 1);
});

test('runs Start with the Vet message between context and plan and returns no nonce', async t => {
  const w = await world(t), { id } = w.seed('agreement_pending');
  w.config.version = 'expected';
  assert.equal(await w.send(w.step(id)), undefined);
  assert.deepEqual(w.calls.filter(call => call !== 'chain'), ['begin', 'claim', 'identity', 'delegate', 'present', 'context', 'vet', 'vet signed', 'plan', 'submit']);
  assert.deepEqual(w.signed, ['begin\n', 'delegate', 'present', 'check', 'agreement']);
  assert.equal(w.get(id).status, 'awaiting_approval');
  assert.equal(w.prompt(id), null);
});

async function checkRetainedSession(t, change, code) {
  const w = await world(t), { id } = w.seed('agreement_pending');
  w.config.unresolved = true;
  await assert.rejects(w.send(w.step(id)), { code: 'agreement_context_missing' });
  w.config.unresolved = false;
  const op = w.get(id);
  w.patch(op, change(op.state.protocol));
  const input = w.step(id), calls = w.calls.length;
  await assert.rejects(w.send(input), { code });
  await assert.rejects(w.send(input), replay);
  assert.equal(w.calls.length, calls);
  assert.deepEqual(w.signed, ['begin\n', 'delegate', 'present', 'check']);
  assert.equal(w.sends.length, 0);
  assert.equal(w.get(id).status, 'agreement_pending');
}

test('Start checks the saved challenge nonce against the signed presentation', async t => {
  await checkRetainedSession(t, ({ challenge }) => ({ challenge: { ...challenge, sessionNonce: 'other' } }), 'challenge_unverified');
});

test('Start checks the saved session scope against the signed begin request', async t => {
  await checkRetainedSession(t, ({ sessionBegin }) => ({
    sessionBegin: { ...sessionBegin, scope: { listing: 'other' } },
  }), 'invalid_state');
});

test('Start requires the two-sided check before planning a two-sided agreement', async t => {
  const w = await world(t), { id } = w.seed('agreement_pending'), input = w.step(id);
  w.override({ vetStep: undefined });
  await assert.rejects(w.send(input, w.internal), { code: 'two_sided_check_off' });
  await assert.rejects(w.send(input), replay);
  assert.equal(w.get(id).state.protocol.contextAcceptance.resolved, true);
  assert.equal(w.calls.includes('plan'), false);
  assert.deepEqual(w.signed, ['begin\n', 'delegate', 'present']);
  assert.equal(w.sends.length, 0);
  assert.equal(w.get(id).status, 'agreement_pending');
});

test('requires a fresh identity message and resolved context before planning', async t => {
  for (const [setting, code] of [['lost', 'identity_signature_unknown'], ['unresolved', 'agreement_context_missing'], ['pending', 'agreement_create_unverified']]) {
    const w = await world(t), { id } = w.seed('agreement_pending');
    w.config[setting] = true;
    await assert.rejects(w.send(w.step(id)), { code });
    if (setting === 'lost') assert.deepEqual(w.signed, ['begin\n', 'delegate']);
    if (setting === 'unresolved') assert.equal(w.calls.includes('plan'), false);
    assert.equal(w.get(id).status, 'agreement_pending');
  }
});

test('reports the wallet hash through the public result method once', async t => {
  const w = await world(t), { id } = w.seed(), input = w.step(id), reports = [];
  const txHash = 'a'.repeat(64), request = w.ports.wallet.request;
  w.ports.wallet.request = action => action.method === 'sign' ? request(action) : { success: true, data: { hash: txHash } };
  w.override({ reportWalletResult: result => reports.push(result) });
  await w.send(input, w.internal);
  assert.deepEqual(reports, [{ operationId: id, token: w.ops.handoffTokenFor(id), txHash }]);
  await assert.rejects(w.send(input), replay);
});

test('offers no step without a version match and requires matched for Pay', async t => {
  for (const status of ['agreement_pending', 'awaiting_approval']) {
    const w = await world(t), { id } = w.seed(status), input = w.step(id);
    for (const version of ['ended', 'unknown', ...(input.step === 'Pay' ? ['expected'] : [])]) {
      w.config.version = version;
      assert.equal(w.prompt(id), null);
      await assert.rejects(w.send(input), changed);
      assert.equal(w.claims(id).length + w.signed.length, 0);
    }
  }
});

test('passes waiting answers through and resumes with a new revision and the saved proof', async t => {
  const w = await world(t), { id } = w.seed('agreement_pending');
  for (const code of ['seller_start_waiting', 'admission_unknown']) {
    const input = w.step(id);
    w.config.wait = code;
    await assert.rejects(w.send(input), { code });
    await assert.rejects(w.send(input), replay);
    assert.ok(w.step(id).revision > input.revision);
  }
  w.config.wait = null;
  await w.send(w.step(id));
  assert.equal(w.signed.filter(message => message === 'begin\n').length, 1);
  assert.equal(w.get(id).status, 'awaiting_approval');
  assert.equal(w.sends.length, 0);
});

test('keeps the purchase open and consumes the decision on an uncertain Pay check', async t => {
  const w = await world(t), { id } = w.seed();
  for (const code of ['admission_unknown', 'credential_state_unknown', 'proof_start_unknown', 'unresolved_payment']) {
    w.config.rejected = code;
    const input = w.step(id);
    await assert.rejects(w.send(input), { code });
    await assert.rejects(w.send(input), replay);
    assert.equal(w.get(id).status, 'awaiting_approval');
    assert.equal(w.signed.length + w.sends.length, 0);
  }
});

test('verifies delivery bytes and the purchase token during a stop and after expiry', async t => {
  const w = await world(t), report = { body: 'x'.repeat(20000) }, payloadHash = contentHash(report);
  const delivery = { report, verified: true, payloadHash };
  const { id } = w.seed('settled_verified', { delivery });
  const other = w.seed('settled_verified', {}, 'other');
  const token = w.ops.handoffTokenFor(id);
  w.config.stopped = true;
  w.config.version = 'ended';
  w.db.prepare('UPDATE operations SET expires_at = ?').run(new Date(0).toISOString());
  const reads = w.authority.state.calls;
  const read = value => w.service.readSavedDelivery(account, id, value);
  const passive = value => w.passive.readSavedDelivery(account, id, value);
  for (const result of [read(), read(token), passive(token)]) {
    assert.deepEqual(result, { report, payloadHash });
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.report));
  }
  assert.throws(() => passive(), notFound);
  for (const fn of [read, passive]) {
    for (const wrong of ['', null, 'x'.repeat(43), w.ops.handoffTokenFor(other.id)]) assert.throws(() => fn(wrong), notFound);
    assert.throws(() => w.service.readSavedDelivery('foreign', id, token), notFound);
  }
  w.config.unlinked = true;
  assert.throws(() => read(token), notFound);
  w.config.unlinked = false;
  setPurchaseAdmission('held');
  try { for (const fn of [read, passive]) for (const value of [undefined, token]) assert.throws(() => fn(value), notFound); }
  finally { setPurchaseAdmission('testnet-tp1'); }
  w.db.prepare('UPDATE operations SET handoff_expires_at = ?').run(new Date(0).toISOString());
  for (const fn of [read, passive]) assert.throws(() => fn(token), notFound);
  assert.deepEqual(read(), { report, payloadHash });
  w.patch(w.get(id), {}, 'payment_uncertain');
  assert.deepEqual(read(), { report, payloadHash });
  w.patch(w.get(id), {}, 'cancelled');
  assert.equal(read(), null);
  w.patch(w.get(id), { delivery: { ...delivery, report: { body: 'changed' } } }, 'settled_verified');
  assert.equal(read(), null);
  assert.equal(w.authority.state.calls, reads);
  assert.deepEqual(w.calls, []);
});

test('shared review, linked wallet and transfer checks cover consumed Start and strict expiry', () => {
  const { assertBoundLinkedWallet, assertOfferedReview } = client;
  const op = { terms }, accounts = { walletOwner: () => account };
  assertBoundLinkedWallet(accounts, op, account);
  assert.throws(() => assertBoundLinkedWallet({}, op, account), notFound);
  assert.throws(() => assertBoundLinkedWallet({}, op, account, true), { code: 'wrong_wallet' });
  const display = { format: 'purchase-display/v1', jobId: 'job', versionMatch: { state: 'expected' }, payment: { state: 'not started' },
    actions: ['review Pay'], review: { step: 'Pay', expiresAt: new Date(1).toISOString() } };
  const expected = { step: 'Pay' };
  assert.throws(() => assertOfferedReview(display, expected, 0), changed);
  display.versionMatch.state = 'matched';
  assert.throws(() => assertOfferedReview(display, expected, 1), { code: 'challenge_expired' });
  assert.equal(assertOfferedReview(display, expected, 0), display);
  const consumed = { step: 'Start', allowConsumed: true };
  display.review = null;
  assert.equal(assertOfferedReview(display, consumed, 2), display);
  display.versionMatch.state = 'ended';
  assert.throws(() => assertOfferedReview(display, consumed, 2), changed);
  display.versionMatch.state = 'matched';
  display.payment.state = 'unpaid';
  assert.throws(() => assertOfferedReview(display, consumed, 2), changed);
  const payload = buildNativeTransferPayload({ from: address, to: terms.seller.payee, nonce: 1, amountOs: terms.price.amountOs, timestamp: 1, encoding: 'os-string' });
  checkFiveFieldTransfer(payload, terms);
  assert.throws(() => checkFiveFieldTransfer(payload, terms, { network: 'other' }), mismatch);
  assert.throws(() => checkFiveFieldTransfer(payload, { ...terms, rail: 'other' }), mismatch);
  for (const field of ['from', 'to', 'amount']) {
    assert.throws(() => checkFiveFieldTransfer({ content: { ...payload.content, [field]: 'wrong' } }, terms), mismatch);
  }
  payload.content.data[1].args[1] = '42';
  assert.throws(() => checkFiveFieldTransfer(payload, terms), mismatch);
});

test('a killed process leaves committed steps spent, a lost identity unsigned and a handout held', async t => {
  const start = ['begin', 'identity', 'presentation', 'context', 'plan', 'submit'];
  for (const stop of ['uncommitted', 'claim', ...start, 'challenge', 'approved', 'handoff', 'lane', 'sent', 'reported']) {
    const w = await world(t), { id } = w.seed(start.includes(stop) ? 'agreement_pending' : 'awaiting_approval');
    const input = w.step(id);
    w.db.close();
    const result = spawnSync(process.execPath, ['--import', privateProfile, child, w.path, JSON.stringify(input), stop], { input: seed });
    assert.equal(result.signal, 'SIGKILL', stop + ' ' + result.stderr);
    const again = await world(t, w.path);
    if (stop === 'uncommitted') {
      assert.equal(again.claims(id).length, 0);
      assert.deepEqual(again.step(id), input);
      assert.equal(again.db.prepare('SELECT count(*) n FROM challenges').get().n, 0);
      continue;
    }
    await assert.rejects(again.send(input), replay);
    assert.equal(again.claims(id).length, 1);
    if (stop === 'begin') assert.equal(again.get(id).state.protocol.sessionBegin.claim, true);
    if (stop === 'presentation') assert.ok(again.get(id).state.protocol.buyerBundle);
    if (stop === 'context') assert.equal(again.get(id).state.protocol.contextAcceptance.resolved, true);
    if (stop === 'plan') assert.ok(again.get(id).state.protocol.planned);
    if (stop === 'submit') assert.equal(again.get(id).status, 'awaiting_approval');
    if (stop === 'identity') await assert.rejects(again.send(again.step(id)), { code: 'identity_signature_unknown' });
    if (['approved', 'handoff', 'lane', 'sent', 'reported'].includes(stop)) assert.equal(again.prompt(id), null);
    if (['handoff', 'lane', 'sent', 'reported'].includes(stop)) assert.ok(again.coordinates.get(id));
    if (['lane', 'sent', 'reported'].includes(stop)) assert.equal(again.get(id).state.protocol.nativePaymentLaneIssued, true);
    if (stop === 'reported') assert.equal(again.get(id).status, 'payment_uncertain');
    assert.equal(again.sends.length + again.signed.length, 0, stop);
  }
});
