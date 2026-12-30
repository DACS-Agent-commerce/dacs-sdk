// The testnet buy driver's run guards, with no network: the fee ceiling, the early full-debit check, the stop latch and
// its deadline, step error labels, terminal approval and the paid-write refusal, the result record and the purchase policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutboundError, PAID_WRITE_FEE_CEILING_OS, canonicalize } from '@kynesyslabs/dacs-client';
import {
  RUN_DEADLINE_MS, armRunDeadline, assertFeeCeiling, assertListingWithinLimit, classifyStepError, createRunLatch,
  openPurchasePolicy, validatePurchasePolicy,
} from '../../scripts/testnet-buy/limits.mjs';
import { createTerminalApproval } from '../../scripts/testnet-buy/approval.mjs';
import { writeResultRecord } from '../../scripts/testnet-buy/result-record.mjs';
import { createScriptedTerminal } from './testnet-buy-terminal.mjs';

const DEM = 1_000_000_000n;
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const ADDRESS = `0x${'ab'.repeat(32)}`;
const signRequest = (message = 'sign in to the seller') => ({ method: 'sign', address: ADDRESS, message });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function approvalOn(latch = createRunLatch()) {
  const terminal = createScriptedTerminal();
  return { terminal, latch, approval: createTerminalApproval({ input: terminal.input, output: terminal.output, latch }) };
}

// A monotonic clock whose timers fire only when the test says so.
function scriptedClock() {
  const timers = [], cleared = [];
  return {
    timers, cleared,
    now: () => 0,
    setTimer: (fire, ms) => { const timer = { id: timers.length + 1, fire, ms }; timers.push(timer); return timer.id; },
    clearTimer: (id) => { cleared.push(id); },
    fireAll: () => { for (const timer of timers) if (!cleared.includes(timer.id)) timer.fire(); },
  };
}

test('the client-root paid-write ceiling is 18 DEM and the run fee ceiling must be a positive decimal OS amount at or under it', () => {
  assert.equal(PAID_WRITE_FEE_CEILING_OS, '18000000000');
  for (const value of ['18000000000', '9', '1']) assert.equal(assertFeeCeiling(value), value);
  for (const value of ['100000000000', '18000000001']) assert.throws(() => assertFeeCeiling(value), { code: 'fee_ceiling_above_limit' }, value);
  for (const value of ['0', '018000000000', '-1', '1.5', ' 1', '1 ', '', '1e9', 18_000_000_000, 18_000_000_000n, null, undefined]) {
    assert.throws(() => assertFeeCeiling(value), { code: 'fee_ceiling_invalid' }, String(value));
  }
});

test('the early debit check adds the signed fee components to the verified price and refuses a debit over the run ceiling before prepare', () => {
  // The verifier's own return shape: a normalized price beside the Listing, which carries its price in DEM, not OS.
  const verified = (amountOs, changes = {}) => ({
    transactable: true, contentHash: 'c'.repeat(64),
    listing: { pricing: { kind: 'fixed', price: { amount: '1', currency: 'DEM' } } },
    price: { amount: String(BigInt(amountOs) / DEM), currency: 'DEM', amountOs: String(amountOs) },
    ...changes,
  });
  const ceiling = PAID_WRITE_FEE_CEILING_OS;
  assert.equal(assertListingWithinLimit(verified(9n * DEM), ceiling, 9n * DEM), 18n * DEM, 'a full debit equal to the ceiling passes');
  assert.equal(assertListingWithinLimit(verified(9n * DEM), ceiling, 0n), 9n * DEM);
  assert.throws(() => assertListingWithinLimit(verified(16n * DEM), ceiling, 3n * DEM), { code: 'write-fee-cap' },
    'an item price under the ceiling still refuses when the fees take the debit over it');
  assert.throws(() => assertListingWithinLimit(verified(9n * DEM), '9000000000', 1n), { code: 'write-fee-cap' }, 'the run ceiling, not the limit, bounds the debit');
  const refusals = [
    ['not transactable', verified(DEM, { transactable: false }), 0n, 'listing_not_transactable'],
    ['transactable as text', verified(DEM, { transactable: 'true' }), 0n, 'listing_not_transactable'],
    ['no transactable flag', verified(DEM, { transactable: undefined }), 0n, 'listing_not_transactable'],
    ['no normalized price', verified(DEM, { price: null }), 0n, 'listing_price_invalid'],
    ['a price with no OS amount', verified(DEM, { price: { amount: '1', currency: 'DEM' } }), 0n, 'listing_price_invalid'],
    ['a zero price', verified(DEM, { price: { amount: '0', currency: 'DEM', amountOs: '0' } }), 0n, 'listing_price_invalid'],
    ['a leading-zero price', verified(DEM, { price: { amount: '1', currency: 'DEM', amountOs: '01000000000' } }), 0n, 'listing_price_invalid'],
    ['a numeric price', verified(DEM, { price: { amount: '1', currency: 'DEM', amountOs: 1_000_000_000 } }), 0n, 'listing_price_invalid'],
    ['a negative fee', verified(DEM), -1n, 'transaction_fee_invalid'],
    ['a numeric fee', verified(DEM), 1, 'transaction_fee_invalid'],
    ['a text fee', verified(DEM), '1', 'transaction_fee_invalid'],
    ['no fee read', verified(DEM), undefined, 'transaction_fee_invalid'],
    ['no verification', undefined, 0n, 'listing_not_transactable'],
  ];
  for (const [label, value, fee, code] of refusals) assert.throws(() => assertListingWithinLimit(value, ceiling, fee), { code }, label);
  assert.throws(() => assertListingWithinLimit(verified(DEM), '0', 0n), { code: 'fee_ceiling_invalid' }, 'an invalid run ceiling refuses');
});

test('the run latch keeps its first reason and notifies every listener once; the deadline on the injected clock settles an open prompt false and disarm clears the timer once', async () => {
  const latch = createRunLatch();
  assert.equal(latch.stopped(), false);
  assert.equal(latch.reason(), null);
  const calls = [];
  const removed = latch.subscribe(() => calls.push('removed'));
  removed();
  removed();
  latch.subscribe(() => { calls.push('first'); throw new Error('listener failure'); });
  latch.subscribe((reason) => calls.push(`second:${reason}`));
  latch.stop('refused');
  latch.stop('deadline');
  assert.equal(latch.stopped(), true);
  assert.equal(latch.reason(), 'refused', 'the first reason stays');
  assert.deepEqual(calls, ['first', 'second:refused'], 'a throwing listener does not skip the next one, and a removed one is not called');
  const late = [];
  const unsubscribeLate = latch.subscribe((reason) => late.push(reason));
  assert.deepEqual(late, ['refused'], 'a subscriber added after the stop is called at once');
  unsubscribeLate();
  unsubscribeLate();
  latch.stop('operator-interrupt');
  assert.deepEqual(late, ['refused'], 'and only once');

  const runLatch = createRunLatch();
  const active = new Set();
  // The same latch, with its open subscriptions counted, so the test sees the prompt remove its own.
  const countedLatch = {
    ...runLatch,
    subscribe(listener) {
      const token = {};
      active.add(token);
      const unsubscribe = runLatch.subscribe(listener);
      return () => { active.delete(token); unsubscribe(); };
    },
  };
  const { terminal, approval } = approvalOn(countedLatch);
  const clock = scriptedClock();
  const disarm = armRunDeadline({ clock, latch: runLatch });
  assert.equal(RUN_DEADLINE_MS, 1_800_000);
  assert.deepEqual(clock.timers.map((timer) => timer.ms), [RUN_DEADLINE_MS]);
  const request = signRequest();
  let answer;
  approval.approve(request).then((value) => { answer = value; });
  assert.equal(terminal.input.listenerCount('data'), 1, 'the prompt is open');
  assert.equal(active.size, 1);
  clock.fireAll();
  assert.equal(runLatch.reason(), 'deadline');
  assert.equal(terminal.input.listenerCount('data'), 0, 'the stop removed the prompt line listener in the same turn');
  assert.equal(active.size, 0, 'and its latch subscription');
  await tick();
  assert.equal(answer, false);
  terminal.send(`APPROVE ${sha256(canonicalize(request))}`);
  await tick();
  assert.equal(answer, false, 'a late line changes nothing');
  disarm();
  disarm();
  assert.deepEqual(clock.cleared, [clock.timers[0].id], 'disarm clears the timer once');
});

test('the step error classifier marks only the named unknown outcomes unknown and keeps the code and cause code apart', () => {
  const coded = (code, extra = {}) => Object.assign(new Error('step failed'), { code }, extra);
  const unknowns = [
    ['outcome_unknown', coded('outcome_unknown')],
    ['eb_readback_required', coded('eb_readback_required')],
    ['an outbound timeout', new OutboundError('timeout', 'the node did not answer')],
    ['an outbound timeout with a code', new OutboundError('timeout', 'the directory did not answer', { code: 'directory_timeout' })],
    ['a stage ending in -unknown', coded('transport_failed', { stage: 'broadcast-unknown' })],
    ['broadcast_rejected with retained data', coded('broadcast_rejected', { data: { hash: 'd'.repeat(64), nonce: 4 } })],
    ['an error with no code', new Error('plain')],
    ['a numeric code', { code: 7 }],
    ['a thrown string', 'failure text'],
    ['nothing thrown', null],
  ];
  for (const [label, error] of unknowns) assert.equal(classifyStepError(error).unknown, true, label);
  const definite = [
    ['write-fee-cap', coded('write-fee-cap')],
    ['writes_stopped', coded('writes_stopped')],
    ['broadcast_rejected with no data', coded('broadcast_rejected')],
    ['an outbound refusal with a code', new OutboundError('invalid', 'bad row', { code: 'directory_row_malformed' })],
    ['a stage that is not unknown', coded('transport_failed', { stage: 'broadcast-rejected' })],
    ['a code naming unknown in the middle', coded('outcome_unknown_later')],
  ];
  for (const [label, error] of definite) assert.equal(classifyStepError(error).unknown, false, label);
  const cause = Object.assign(new Error('socket closed'), { code: 'peer_reset' });
  assert.deepEqual(classifyStepError(coded('outcome_unknown', { cause })), { code: 'outcome_unknown', causeCode: 'peer_reset', unknown: true });
  assert.deepEqual(classifyStepError(new OutboundError('timeout', 'slow')), { code: 'outbound_timeout', causeCode: undefined, unknown: true });
  assert.deepEqual(classifyStepError(new Error('plain')), { code: undefined, causeCode: undefined, unknown: true });
});

test('the approval prompt shows the canonical bytes with non-ASCII escaped and their SHA-256, and approves a sign request only for APPROVE and that exact hash', async () => {
  const request = signRequest('pay 9 DEM\u001b[2K‮é');
  const text = canonicalize(request);
  const hash = sha256(text);
  {
    const { terminal, approval } = approvalOn();
    terminal.send(`APPROVE ${hash}`);
    assert.equal(await approval.approve(request), true);
    const shown = terminal.written();
    assert.match(shown, /^[\x20-\x7e\n]*$/, 'only printable ASCII and line ends reach the terminal');
    assert.ok(shown.includes('\\u001b[2K\\u202e\\u00e9'), 'the control, direction and accented characters are escaped');
    assert.ok(shown.includes(`"method":"sign"`) && shown.includes(ADDRESS), 'the canonical request is shown');
    assert.ok(shown.includes(hash), 'the hash of the exact canonical bytes is shown');
    assert.equal(terminal.input.listenerCount('data'), 0);
  }
  const wrong = [`APPROVE ${sha256(`${text} `)}`, `approve ${hash}`, hash, `APPROVE ${hash} `, `APPROVE  ${hash}`, `APPROVE ${hash.toUpperCase()}`, 'APPROVE', 'yes'];
  for (const line of wrong) {
    const { terminal, approval } = approvalOn();
    terminal.send(line);
    assert.equal(await approval.approve(request), false, line);
  }
  {
    const { terminal, approval } = approvalOn();
    const answer = approval.approve(request);
    terminal.end();
    assert.equal(await answer, false, 'end of input answers no');
  }
  {
    const { terminal, approval } = approvalOn();
    terminal.send('no');
    assert.equal(await approval.approve(request), false);
    terminal.send(`APPROVE ${hash}`);
    await tick();
    assert.equal(terminal.input.listenerCount('data'), 0, 'one answer per prompt: there is no second ask');
  }
});

test('the approval stopped member is the run latch stopped function itself and turns true synchronously on stop, with no prompt or output', () => {
  const { terminal, latch, approval } = approvalOn();
  assert.equal(approval.stopped, latch.stopped);
  assert.equal(approval.stopped(), false);
  latch.stop('operator-interrupt');
  assert.equal(approval.stopped(), true);
  assert.equal(terminal.written(), '');
  assert.equal(terminal.input.listenerCount('data'), 0);
});

// The session's synchronous walletFactory and its views, counting every call a refused write must not reach.
function sessionDouble() {
  const counts = { walletFactory: 0, request: 0, effectPass: 0, signature: 0, execute: 0 };
  const journals = [];
  const view = {
    request: async (call) => {
      counts.request += 1;
      if (call?.method !== 'connect') { counts.signature += 1; counts.execute += 1; }
      return { success: true, data: `inner ${call?.method}`, error: null };
    },
    preparePaidWrite: () => { counts.request += 1; },
    authorizePaidWrite: () => { counts.request += 1; },
    getPublicAccount: () => 'public account', getWriteProfile: () => 'write profile', isLocked: () => false, lock: () => 'locked',
  };
  const session = {
    walletFactory: ({ anchorJournal } = {}) => { counts.walletFactory += 1; journals.push(anchorJournal); return view; },
    effectPass: () => { counts.effectPass += 1; },
    runInEffectPass: () => { counts.effectPass += 1; },
  };
  return { counts, journals, session };
}

test('a paid request is refused at the wallet view with the failure envelope even when the matching params hash is queued, and reaches no prompt, pass, signature or send', async () => {
  const { terminal, approval } = approvalOn();
  const { counts, journals, session } = sessionDouble();
  const paid = { method: 'sendTransaction', params: [{ transaction: { amount: '9000000000' }, envelopeHash: 'e'.repeat(64), contentHash: 'f'.repeat(64) }] };
  terminal.send(`APPROVE ${sha256(canonicalize(paid.params))}`);
  const factory = approval.approvedWalletFactory({ session });
  const journal = { name: 'anchor journal' };
  const wallet = factory({ anchorJournal: journal });
  assert.equal(typeof wallet.then, 'undefined', 'the factory returns the wallet view synchronously');
  assert.deepEqual(journals, [journal], 'the session view is chosen with the given anchor journal');
  const answer = await wallet.request(paid);
  assert.equal(typeof answer.error?.message, 'string');
  assert.deepEqual(answer, { success: false, data: null, error: { code: 'paid_approval_unavailable', message: answer.error.message } });
  assert.equal(await approval.approve(paid), false, 'the callback answers no for a paid request');
  for (const method of ['addGithubIdentity', 'addTwitterIdentity', 'removeWeb2Identity', 'getWeb2IdentityProofPayload', 'signTransaction', 'readNativeTransfer']) {
    assert.deepEqual((await wallet.request({ method, params: [] })).error.code, 'paid_approval_unavailable', method);
    assert.equal(await approval.approve({ method, address: ADDRESS }), false, method);
  }
  assert.equal((await wallet.request(undefined)).error.code, 'paid_approval_unavailable');
  assert.deepEqual(counts, { walletFactory: 1, request: 0, effectPass: 0, signature: 0, execute: 0 });
  assert.equal(terminal.written(), '', 'no prompt was shown');
  assert.ok(terminal.input.readableLength > 0, 'the queued answer was never read');
  assert.equal(wallet.preparePaidWrite, undefined);
  assert.equal(wallet.authorizePaidWrite, undefined);
  assert.equal(wallet.getPublicAccount(), 'public account');
  assert.equal(wallet.isLocked(), false);
  assert.deepEqual(await wallet.request({ method: 'connect' }), { success: true, data: 'inner connect', error: null }, 'connect reaches the session');
  factory();
  assert.deepEqual(journals, [journal, undefined], 'with no journal the session keeps its own default');
});

// A file handle that records every write, append, truncate and sync, and keeps the bytes written.
function handleDouble() {
  const calls = [];
  return {
    calls,
    text: () => calls.filter((call) => call.name === 'writeFile').map((call) => call.data).join(''),
    writeFile: async (data) => { calls.push({ name: 'writeFile', data: String(data) }); },
    write: async (data) => { calls.push({ name: 'write', data: String(data) }); },
    appendFile: async (data) => { calls.push({ name: 'appendFile', data: String(data) }); },
    truncate: async () => { calls.push({ name: 'truncate' }); },
    sync: async () => { calls.push({ name: 'sync' }); },
  };
}
const writes = (handle) => handle.calls.filter((call) => call.name !== 'sync').length;

test('the result writer writes one bounded line of allowlisted fields, closed values and code tokens, once per file', async () => {
  const purchaseId = 'pur_resultRecord0001';
  const leaks = { rpcUrl: 'https://rpc.example.org/root', transportAuthority: 'authority-token-text', keystorePath: '/home/buyer/keystore.json', buyerAddress: ADDRESS, message: 'secret message', cause: { code: 'nested_code', message: 'nested' }, stack: 'stack text', extra: { url: 'https://other.example.org' } };
  const record = {
    ...leaks,
    startedAt: '2026-01-02T03:04:05.000Z', endedAt: '2026-01-02T03:10:00.250Z', purchaseId,
    steps: [
      { step: 'prepare', outcome: 'ok', ...leaks },
      { step: 'agreement-delegation', outcome: 'refused', code: 'delegation_refused', causeCode: 'peer_reset', ...leaks },
      { step: 'payment-handoff', outcome: 'unknown', code: 'Not A Token!', ...leaks },
    ],
    transactions: [{ step: 'agreement-submit', hash: 'a'.repeat(64), ...leaks }, { step: 'payment-handoff', hash: 'b'.repeat(64) }],
    readback: [{ read: 'verify-deal', result: 'verified', ...leaks }, { read: 'status', result: 'incomplete', causeCode: 'x'.repeat(65) }],
    stop: { reason: 'none', ...leaks },
    seller: { exitCode: 0, ...leaks },
  };
  const dir = await nodeFs.mkdtemp(join(tmpdir(), 'testnet-buy-record-'));
  try {
    const path = join(dir, 'result.json');
    const file = await nodeFs.open(path, 'wx', 0o600);
    try {
      await writeResultRecord(file, record);
      await assert.rejects(writeResultRecord(file, record), { code: 'result_record_written' });
    } finally { await file.close(); }
    const written = await nodeFs.readFile(path, 'utf8');
    assert.equal(written.indexOf('\n'), written.length - 1, 'one line with its newline, written once');
    assert.deepEqual(JSON.parse(written), {
      format: 'dacs-testnet-buy-result/v1', startedAt: record.startedAt, endedAt: record.endedAt, purchaseId,
      steps: [
        { step: 'prepare', outcome: 'ok' },
        { step: 'agreement-delegation', outcome: 'refused', code: 'delegation_refused', causeCode: 'peer_reset' },
        { step: 'payment-handoff', outcome: 'unknown', code: 'unknown_error' },
      ],
      transactions: [{ step: 'agreement-submit', hash: 'a'.repeat(64) }, { step: 'payment-handoff', hash: 'b'.repeat(64) }],
      readback: [{ read: 'verify-deal', result: 'verified' }, { read: 'status', result: 'incomplete', causeCode: 'unknown_error' }],
      stop: { reason: 'none' },
      seller: { exitCode: 0 },
    });
    for (const text of ['rpc.example.org', 'authority-token-text', 'keystore', ADDRESS, 'secret message', 'nested', 'stack text', 'other.example.org']) assert.ok(!written.includes(text), text);
  } finally { await nodeFs.rm(dir, { recursive: true, force: true }); }

  const valid = (changes = {}) => ({ startedAt: '2026-01-02T03:04:05.000Z', endedAt: '2026-01-02T03:04:06.000Z', purchaseId: null, steps: [], transactions: [], readback: [], stop: { reason: 'refused', code: 'cli_usage' }, seller: { exitCode: null }, ...changes });
  const accepts = async (input, label) => {
    const handle = handleDouble();
    await writeResultRecord(handle, input);
    assert.equal(writes(handle), 1, label);
    return JSON.parse(handle.text());
  };
  const refuses = async (input, label) => {
    const handle = handleDouble();
    await assert.rejects(writeResultRecord(handle, input), { code: 'result_record_invalid' }, label);
    assert.equal(writes(handle), 0, label);
  };
  assert.deepEqual((await accepts(valid(), 'a stop before prepare')).purchaseId, null);
  const offList = await accepts(valid({ steps: [{ step: 'prepare', outcome: 'refused', code: 'ADMISSION-NOT-LISTED' }], stop: { reason: 'refused', code: 'ADMISSION-NOT-LISTED' } }), 'ADMISSION-NOT-LISTED preserved');
  assert.deepEqual(offList.steps, [{ step: 'prepare', outcome: 'refused', code: 'ADMISSION-NOT-LISTED' }]);
  assert.deepEqual(offList.stop, { reason: 'refused', code: 'ADMISSION-NOT-LISTED' });
  for (const step of ['seller-start', 'seller-ready', 'listing-verify', 'price-check', 'discovery-verify', 'agreement-delegation', 'verify-deal-poll']) {
    for (const outcome of ['ok', 'refused']) await accepts(valid({ steps: [{ step, outcome }] }), `${step} ${outcome}`);
  }
  for (const read of ['verify-deal', 'status']) {
    for (const result of ['verified', 'incomplete', 'refused', 'unknown']) await accepts(valid({ readback: [{ read, result }] }), `${read} ${result}`);
  }
  await accepts(valid({ stop: { reason: 'none' } }), 'success');
  const action = 'readback_same_state_dir_before_new_buy';
  const stopped = { reason: 'unknown-outcome', code: 'token_window_elapsed', action, closeCode: 'seller_stop_failed' };
  assert.deepEqual((await accepts(valid({ stop: stopped }), 'separate close failure')).stop, stopped);
  const unsafe = { ...stopped, closeCode: 'private error text' };
  assert.equal((await accepts(valid({ stop: unsafe }), 'close code token')).stop.closeCode, 'unknown_error');
  assert.deepEqual((await accepts(valid({ stop: { reason: 'unknown-outcome', code: 'outcome_unknown', action } }), 'unknown outcome')).stop,
    { reason: 'unknown-outcome', code: 'outcome_unknown', action });
  assert.equal((await accepts(valid({ stop: { reason: 'unknown-outcome' } }), 'the fixed action is supplied')).stop.action, action);
  assert.deepEqual((await accepts(valid({ stop: { reason: 'unknown-outcome', code: 'token_window_elapsed' } }), 'elapsed window omits readback action')).stop,
    { reason: 'unknown-outcome', code: 'token_window_elapsed' });
  const continueAction = 'continue_same_command';
  assert.deepEqual((await accepts(valid({ stop: { reason: 'refused', code: 'agreement_commit_pending', action: continueAction } }), 'agreement commit pending')).stop,
    { reason: 'refused', code: 'agreement_commit_pending', action: continueAction });
  assert.equal((await accepts(valid({ stop: { reason: 'refused', code: 'agreement_commit_pending' } }), 'the continue action is supplied')).stop.action, continueAction);
  const refused = [
    ['a different action', { stop: { reason: 'unknown-outcome', action: 'retry_now' } }],
    ['a different continue action', { stop: { reason: 'refused', code: 'agreement_commit_pending', action: 'retry_now' } }],
    ['a continue action on another refused code', { stop: { reason: 'refused', code: 'other_refusal', action: continueAction } }],
    ['an action on another reason', { stop: { reason: 'refused', action } }],
    ['an old step name', { steps: [{ step: 'agreementPlan', outcome: 'ok' }] }],
    ['an unknown step', { steps: [{ step: 'pay', outcome: 'ok' }] }],
    ['an old outcome', { steps: [{ step: 'prepare', outcome: 'completed' }] }],
    ['an old read name', { readback: [{ read: 'verifyDeal', result: 'verified' }] }],
    ['an unknown result', { readback: [{ read: 'status', result: 'ok' }] }],
    ['an old stop reason', { stop: { reason: 'completed' } }],
    ['no stop', { stop: undefined }],
    ['an unknown transaction step', { transactions: [{ step: 'create', hash: 'a'.repeat(64) }] }],
    ['an uppercase hash', { transactions: [{ step: 'prepare', hash: 'A'.repeat(64) }] }],
    ['a short hash', { transactions: [{ step: 'prepare', hash: 'a'.repeat(63) }] }],
    ['a time with no zone', { startedAt: '2026-01-02T03:04:05.000' }],
    ['a time that is no date', { endedAt: '2026-13-02T03:04:05.000Z' }],
    ['a time as a number', { endedAt: 0 }],
    ['a fractional exit code', { seller: { exitCode: 1.5 } }],
    ['a text exit code', { seller: { exitCode: '0' } }],
    ['no seller', { seller: undefined }],
    ['a malformed purchase id', { purchaseId: 'pur_short' }],
    ['steps that are no list', { steps: {} }],
  ];
  for (const [label, changes] of refused) await refuses(valid(changes), label);
  const longSteps = Array.from({ length: 1300 }, () => ({ step: 'agreement-delegation', outcome: 'incomplete', code: 'x'.repeat(10) }));
  assert.ok(Buffer.byteLength(JSON.stringify(valid({ steps: longSteps }))) > 65_536);
  await refuses(valid({ steps: longSteps }), 'a line over 65,536 bytes');
});

const approvedPolicy = (changes = {}) => ({ use: 'live-testnet', origin: 'https://buyer.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000, ...changes });

// node:fs/promises behind the opener's seam, recording every open and every sync with its path.
function countingFs() {
  const opens = [], syncs = [];
  return {
    opens, syncs,
    open: async (path, flags, mode) => {
      opens.push({ path, flags, mode });
      const handle = await nodeFs.open(path, flags, mode);
      return {
        writeFile: (...args) => handle.writeFile(...args),
        readFile: (...args) => handle.readFile(...args),
        stat: () => handle.stat(),
        sync: () => { syncs.push(path); return handle.sync(); },
        close: () => handle.close(),
      };
    },
  };
}

test('a validated live purchase policy is kept once with owner-only mode and synced, readback refuses a changed, linked or non-regular policy file, and an invalid policy is refused before any state-root call', async () => {
  const policy = validatePurchasePolicy(approvedPolicy());
  assert.ok(Object.isFrozen(policy));
  assert.deepEqual(policy, approvedPolicy());
  assert.equal(validatePurchasePolicy(approvedPolicy({ origin: 'https://buyer.example.com:8443' })).origin, 'https://buyer.example.com:8443');
  const root = await nodeFs.mkdtemp(join(tmpdir(), 'testnet-buy-policy-'));
  try {
    const stateDir = join(root, 'state');
    await nodeFs.mkdir(stateDir, { mode: 0o700 });
    const path = join(stateDir, 'purchase-policy.json');
    const fsOps = countingFs();
    assert.equal(await openPurchasePolicy({ stateDir, mode: 'buy', policy, fsOps }), policy);
    assert.equal(fsOps.opens[0].flags, 'wx', 'the policy file is created exclusively');
    assert.equal((await nodeFs.stat(path)).mode & 0o777, 0o600);
    assert.equal(await nodeFs.readFile(path, 'utf8'), `${canonicalize(approvedPolicy())}\n`);
    assert.deepEqual(fsOps.syncs, [path, stateDir], 'the file, then its directory, are synced');
    await assert.rejects(openPurchasePolicy({ stateDir, mode: 'buy', policy, fsOps: countingFs() }), { code: 'EEXIST' });
    assert.equal(await openPurchasePolicy({ stateDir, mode: 'readback', policy, fsOps: countingFs() }), policy);

    const readback = countingFs();
    const changed = validatePurchasePolicy(approvedPolicy({ origin: 'https://other-buyer.example.com' }));
    await assert.rejects(openPurchasePolicy({ stateDir, mode: 'readback', policy: changed, fsOps: readback }), { code: 'purchase_policy_invalid' }, 'a changed tuple');
    assert.equal(readback.opens[0].flags & constants.O_NOFOLLOW, constants.O_NOFOLLOW, 'readback opens without following links');
    const linkedDir = join(root, 'linked');
    await nodeFs.mkdir(linkedDir, { mode: 0o700 });
    await nodeFs.symlink(path, join(linkedDir, 'purchase-policy.json'));
    await assert.rejects(openPurchasePolicy({ stateDir: linkedDir, mode: 'readback', policy, fsOps: countingFs() }), { code: 'purchase_policy_invalid' }, 'a link');
    const irregularDir = join(root, 'irregular');
    await nodeFs.mkdir(join(irregularDir, 'purchase-policy.json'), { recursive: true, mode: 0o700 });
    await assert.rejects(openPurchasePolicy({ stateDir: irregularDir, mode: 'readback', policy, fsOps: countingFs() }), { code: 'purchase_policy_invalid' }, 'a directory');
    await assert.rejects(openPurchasePolicy({ stateDir: join(root, 'absent'), mode: 'readback', policy, fsOps: countingFs() }), { code: 'purchase_policy_invalid' }, 'no policy file');

    const spy = countingFs();
    await assert.rejects(openPurchasePolicy({ stateDir, mode: 'buy', policy: Object.freeze(approvedPolicy()), fsOps: spy }), { code: 'purchase_policy_invalid' }, 'a frozen copy is not admitted');
    await assert.rejects(openPurchasePolicy({ stateDir, mode: 'create', policy, fsOps: spy }), { code: 'purchase_policy_invalid' }, 'an unknown mode');
    const without = (key) => { const value = approvedPolicy(); delete value[key]; return value; };
    const invalid = [
      ['no policy', undefined], ['null', null], ['a list', []], ['text', 'live-testnet'],
      ['an inherited prototype', Object.assign(Object.create({ inherited: true }), approvedPolicy())],
      ['the fixture marker', approvedPolicy({ fixture: true })], ['a false fixture key', approvedPolicy({ fixture: false })],
      ['a sixth key', approvedPolicy({ note: 'extra' })],
      ['the base fixture tuple', { use: 'live-testnet', origin: 'https://purchase.invalid', purpose: 'TEST-approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 }],
      ...['use', 'origin', 'purpose', 'challengeTtlMs', 'handoffTtlMs'].map((key) => [`no ${key}`, without(key)]),
      ['a mainnet use', approvedPolicy({ use: 'live-mainnet' })], ['a fixture use', approvedPolicy({ use: 'fixture' })],
      ...['TEST-approve purchase', 'Approve purchase', 'approve purchase ', 'approve'].map((purpose) => [`purpose ${purpose}`, approvedPolicy({ purpose })]),
      ...[300_001, 299_999, '300000', 0, -1, 300_000.5].map((ttl) => [`challenge lifetime ${ttl}`, approvedPolicy({ challengeTtlMs: ttl })]),
      ...[900_001, 1, '900000'].map((ttl) => [`handoff lifetime ${ttl}`, approvedPolicy({ handoffTtlMs: ttl })]),
      ...[
        'http://buyer.example.com', 'https://purchase.invalid', 'https://invalid', 'https://localhost', 'https://localhost.', 'https://api.localhost',
        'https://127.0.0.1', 'https://127.8.9.10', 'https://10.0.0.8', 'https://172.16.0.1', 'https://172.31.255.254', 'https://192.168.1.1',
        'https://169.254.1.1', 'https://0.0.0.0', 'https://[::1]', 'https://[::]', 'https://[fe80::1]', 'https://[febf::1]', 'https://[fc00::1]',
        'https://[fd12:3456::1]', 'https://[::ffff:127.0.0.1]', 'https://[::ffff:10.1.2.3]', 'https://[::ffff:7f00:1]', 'https://[::ffff:a01:203]',
        'https://user:pass@buyer.example.com',
        'https://buyer.example.com/', 'https://buyer.example.com/path', 'https://buyer.example.com?query=1', 'https://buyer.example.com#part',
        'https://BUYER.example.com', 'buyer.example.com', 42,
      ].map((origin) => [`origin ${origin}`, approvedPolicy({ origin })]),
    ];
    for (const [label, value] of invalid) {
      assert.throws(() => validatePurchasePolicy(value), { code: 'purchase_policy_invalid' }, label);
      await assert.rejects(openPurchasePolicy({ stateDir, mode: 'buy', policy: value, fsOps: spy }), { code: 'purchase_policy_invalid' }, label);
      await assert.rejects(openPurchasePolicy({ stateDir, mode: 'readback', policy: value, fsOps: spy }), { code: 'purchase_policy_invalid' }, label);
    }
    assert.deepEqual(spy.opens, [], 'no invalid policy reached the state root');
  } finally { await nodeFs.rm(root, { recursive: true, force: true }); }
});
