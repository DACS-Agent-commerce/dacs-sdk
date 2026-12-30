// The testnet buy driver's paid wallet factory over a real keystore wallet session: complete-content preview, the exact
// terminal approval, a one-use permit on the same wallet view, the effect pass and its checks, the agreed-amount check,
// and the members the returned wallet forwards. The node is the client's scripted TP-1 node; the clock is injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { PAID_WRITE_FEE_CEILING_OS, canonicalize } from '@kynesyslabs/dacs-client';
import { createRunLatch } from '../../scripts/testnet-buy/limits.mjs';
import { createPaidApprovedWalletFactory, createTerminalApproval } from '../../scripts/testnet-buy/approval.mjs';
import { agreementRequest, ok, T0 } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { buildCountingSigns, keystoreDir, keystoreWorld } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { deepFreeze } from '../../packages/dacs-client/src/util/deep-freeze.mjs';
import { nodeTransactionAnswer } from '../helpers/node-transaction-answer.mjs';

const { buildNativeTransferPayload } = await import('../../packages/dacs-client/src/dacs/wallet-transactions.mjs');
const { createDemosSr2WalletBridge } = await import('../../packages/dacs-client/src/dacs/demos-sr2-wallet-bridge.mjs');

const PAYEE = '0x' + '2'.repeat(64);
// An agreed price above the 18 DEM fee ceiling: only fees are capped, never the amount.
const PRICE_OS = '25000000000';
const plusOs = (amountOs, delta) => String(BigInt(amountOs) + BigInt(delta));
const jsonAnswer = (response) => new Response(JSON.stringify(ok(response)), { headers: { 'content-type': 'application/json' } });
const messageOf = (row) => row.body?.params?.[0]?.message;
const codedError = (code) => Object.assign(new Error(`TEST-${code}`), { code });

// A terminal that answers each approval prompt with `answer(hash)`: a line to type, or null to close the input.
function answeringTerminal() {
  const input = new PassThrough(), prompts = [];
  const terminal = { input, prompts, answer: (hash) => `APPROVE ${hash}` };
  terminal.output = {
    write(chunk) {
      const text = String(chunk), hash = /SHA-256 ([0-9a-f]{64})\n/.exec(text)?.[1];
      if (hash) {
        prompts.push(text);
        const line = terminal.answer(hash);
        if (line === null) input.end(); else input.write(`${line}\n`);
      }
      return true;
    },
  };
  return terminal;
}

/**
 * A real keystore session over the scripted node whose `approve` is the terminal approval's (counted) and whose stop check
 * is the run latch. `factory(changes)` builds the paid factory over a spying copy of the session: `views` holds every view
 * the session made for it, `passes` every effect-pass options object; `viewWrap` and `passWrap` may replace either step.
 */
async function paidWorld(t) {
  const latch = createRunLatch(), terminal = answeringTerminal();
  const approval = createTerminalApproval({ input: terminal.input, output: terminal.output, latch });
  const approveCalls = [];
  const w = await keystoreWorld(t, keystoreDir(t).file(), { approve: (request) => { approveCalls.push(request.method); return approval.approve(request); }, stopped: latch.stopped });
  const counts = await buildCountingSigns(t, w);
  const views = [], passes = [], refreshes = [];
  const spy = { viewWrap: (view) => view, passWrap: (options, real) => real(options) };
  const session = { ...w.session,
    walletFactory: (options) => { const view = spy.viewWrap(w.session.walletFactory(options)); views.push(view); return view; },
    effectPass: (options) => {
      const pass = passes.push(options) - 1;
      const refreshAuthority = (step) => { refreshes.push(pass); return options.refreshAuthority(step); };
      return spy.passWrap({ ...options, refreshAuthority }, w.session.effectPass);
    } };
  const inputs = { approval, session, owner: w.passOwner, binding: w.session.binding, ceilingOs: PAID_WRITE_FEE_CEILING_OS, now: w.clock.now };
  const factory = (changes = {}) => createPaidApprovedWalletFactory({ ...inputs, ...changes });
  const executeCalls = () => w.node.calls.filter((row) => row.body?.method === 'execute').length;
  const marks = () => ({ signed: counts.inSign, effects: executeCalls(), broadcasts: w.node.broadcasts.length });
  // The passes whose real TP-1 refresh ran, each once.
  const refreshedPasses = () => [...new Set(refreshes)];
  const native = (amountOs = PRICE_OS, encoding = 'os-string') => ({ method: 'sendTransaction',
    params: [buildNativeTransferPayload({ from: w.session.wallet.getPublicAccount().address, to: PAYEE, amountOs, nonce: w.node.nonce + 1, timestamp: T0, encoding })] });
  return Object.assign(w, { latch, terminal, approval, approveCalls, counts, views, passes, refreshedPasses, spy, factory, marks, native });
}

// A delegating view that records each paid call with the real view it reaches.
function recordingView(calls) {
  return (real) => ({ ...real,
    preparePaidWrite: async (...args) => { const preview = await real.preparePaidWrite(...args); calls.push({ step: 'prepare', real, preview }); return preview; },
    authorizePaidWrite: async (prepared, content) => { const permit = await real.authorizePaidWrite(prepared, content); calls.push({ step: 'authorize', real, prepared, content, permit }); return permit; },
    request: async (request, option) => { calls.push({ step: 'request', real, option }); return real.request(request, option); } });
}

const refusedWith = (answer, code) => {
  assert.equal(typeof answer?.error?.message, 'string', JSON.stringify(answer));
  assert.deepEqual(answer, { success: false, data: null, error: { code, message: answer.error.message } });
};

test('a paid native transfer above 18 DEM is previewed, shown, authorized on the same view and sent once in an equal-ceiling pass, fees above the ceiling refuse write-fee-cap, and the pass stops on the approval latch', async (t) => {
  const w = await paidWorld(t), calls = [];
  w.spy.viewWrap = recordingView(calls);
  const wallet = w.factory()();
  assert.equal(typeof wallet.getPublicAccount().address, 'string');
  const passiveViews = w.views.length;
  assert.equal(passiveViews, 1, 'the passive view is made once, on first use');
  const before = w.marks();
  const sent = await wallet.request(w.native(), { agreedAmountOs: PRICE_OS });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(w.views.length - passiveViews, 1, 'one view for the paid request');
  const [prepare, authorize, request] = calls;
  assert.deepEqual(calls.map((call) => call.step), ['prepare', 'authorize', 'request']);
  assert.ok(prepare.real === authorize.real && authorize.real === request.real, 'one view prepares, authorizes and sends');
  assert.equal(authorize.prepared, prepare.preview.prepared);
  assert.equal(authorize.content, prepare.preview.content);
  assert.deepEqual(request.option, { paidApproval: authorize.permit });
  assert.equal(w.terminal.prompts.length, 1);
  assert.ok(w.terminal.prompts[0].startsWith(canonicalize(prepare.preview.content)), 'the prompt shows the complete frozen content');
  const [shownContent, note, hashLine] = w.terminal.prompts[0].split('\n');
  assert.equal(note, `Highest fee: ${PAID_WRITE_FEE_CEILING_OS} OS. Only the current block height is still filled in when the wallet signs; everything else stays as shown.`);
  assert.equal(hashLine, 'SHA-256 ' + createHash('sha256').update(shownContent).digest('hex'), 'the typed hash is of the content alone');
  assert.equal(prepare.preview.content.content.feeCeilingOs, PAID_WRITE_FEE_CEILING_OS);
  assert.doesNotMatch(w.terminal.prompts[0], /reference_?block|"height"/i, 'no height is shown as approved');
  assert.ok(BigInt(prepare.preview.content.content.debit.totalOs) > BigInt(PAID_WRITE_FEE_CEILING_OS), 'the total debit is above the fee ceiling');
  assert.ok(w.terminal.prompts[0].includes('"networkBinding":{'));
  const [pass] = w.passes;
  assert.equal(pass.feeCeilingOs, PAID_WRITE_FEE_CEILING_OS);
  assert.equal(pass.deadline, w.clock.now() + 10_000);
  assert.deepEqual(w.refreshedPasses(), [0], 'the pass refreshed the TP-1 binding');
  assert.deepEqual(w.marks(), { signed: before.signed + 1, effects: before.effects + 2, broadcasts: before.broadcasts + 1 });
  assert.equal(w.node.broadcasts.at(-1).content.amount, PRICE_OS);

  // A sent transfer stays retained until it is read back, so the refused legs run in a second world.
  const v = await paidWorld(t), other = v.factory()(), untouched = v.marks();
  // Fees above the 18 DEM ceiling: the wallet's fee guard refuses before any signature or execute call.
  v.node.intercept = (row) => (messageOf(row) === 'getNetworkParameters' ? jsonAnswer({ networkFee: 20, rpcFee: 0, additionalFee: 0 }) : null);
  refusedWith(await other.request(v.native(), { agreedAmountOs: PRICE_OS }), 'write-fee-cap');
  assert.deepEqual(v.marks(), untouched);
  v.node.intercept = null;

  // The pass's final stop is the approval latch itself; a stop after approval leaves the keystore boundary to refuse.
  v.spy.passWrap = (options, real) => {
    assert.equal(options.finalStop, v.approval.stopped);
    v.latch.stop('operator-interrupt');
    return real(options);
  };
  refusedWith(await other.request(v.native(), { agreedAmountOs: PRICE_OS }), 'writes_stopped');
  assert.equal(v.latch.stopped(), true);
  assert.deepEqual(v.marks(), untouched);
});

test('synchronous checks of the approval run in the turn of the signature and of each request, a throwing one signs nothing, and without them the pass still has the one check of the stop, which refuses before the signature', async (t) => {
  const plain = await paidWorld(t);
  assert.equal((await plain.factory()().request(plain.native(), { agreedAmountOs: PRICE_OS })).success, true);
  const [stopCheck, ...others] = plain.passes[0].synchronousChecks;
  assert.deepEqual(others, []);
  assert.equal(stopCheck({ phase: 'sign' }), undefined, 'it goes on while nothing is stopped');

  // The stop comes after the pass was made, and this pass has no other check that sees it.
  const s = await paidWorld(t), unsigned = s.marks();
  let stopped = false;
  s.spy.passWrap = (options, real) => { const pass = real({ ...options, finalStop: () => false }); stopped = true; return pass; };
  refusedWith(await s.factory({ approval: { ...s.approval, stopped: () => stopped } })().request(s.native(), { agreedAmountOs: PRICE_OS }), 'writes_stopped');
  assert.equal(stopped, true);
  assert.deepEqual(s.marks(), unsigned, 'nothing is signed or sent');

  const w = await paidWorld(t), before = w.marks(), steps = [];
  const watched = { ...w.approval, synchronousChecks: [({ phase }) => { steps.push([phase, w.marks()]); }] };
  assert.equal((await w.factory({ approval: watched })().request(w.native(), { agreedAmountOs: PRICE_OS })).success, true);
  assert.deepEqual(steps[0], ['sign', before], 'the first check runs before the signature');
  assert.deepEqual(steps.slice(1).map(([phase]) => phase), ['confirmTx', 'broadcastTx']);
  assert.deepEqual(w.marks(), { signed: before.signed + 1, effects: before.effects + 2, broadcasts: before.broadcasts + 1 });

  const v = await paidWorld(t), untouched = v.marks();
  const refusing = { ...v.approval, synchronousChecks: [() => { throw codedError('TEST-too-late'); }] };
  refusedWith(await v.factory({ approval: refusing })().request(v.native(), { agreedAmountOs: PRICE_OS }), 'TEST-too-late');
  assert.deepEqual(v.marks(), untouched);
  // One that is not a list of functions never opens a pass.
  for (const synchronousChecks of [null, 'check', [undefined], {}]) {
    refusedWith(await v.factory({ approval: { ...v.approval, synchronousChecks } })().request(v.native(), { agreedAmountOs: PRICE_OS }), 'effect_pass_invalid');
  }
  assert.deepEqual(v.marks(), untouched);
});

test('an approved payment reads back in either form a node returns, and one changed value in the answer is refused', async (t) => {
  for (const form of ['the reference block beside the content', 'the signed content as it is']) {
    const w = await paidWorld(t), wallet = w.factory()();
    assert.equal((await wallet.request(w.native(), { agreedAmountOs: PRICE_OS })).success, true, form);
    const signed = w.node.broadcasts.at(-1), beside = nodeTransactionAnswer(signed), { reference_block: referenceBlock } = signed.content;
    assert.ok(Number.isSafeInteger(referenceBlock));
    assert.ok(!Object.hasOwn(beside.content, 'reference_block') && beside.attrs.reference_block === referenceBlock);
    const answer = form === 'the signed content as it is' ? { ...beside, content: structuredClone(signed.content) } : beside, { content } = answer;
    const serve = (transaction) => { w.node.intercept = (row) => (messageOf(row) === 'getTxByHash' ? jsonAnswer(transaction) : null); };
    const readback = () => w.session.transport.binding({ phase: 'readback', address: w.session.wallet.getPublicAccount().address, hash: signed.hash });
    const sent = w.marks(), [operation, call] = content.data;
    for (const [name, changed] of Object.entries({
      amount: { amount: Number(content.amount) + 1 }, payee: { to: '0x' + '3'.repeat(64) }, nonce: { nonce: String(Number(content.nonce) + 1) }, time: { timestamp: String(Number(content.timestamp) + 1) },
      fee: { transaction_fee: { ...content.transaction_fee, network_fee: Number(content.transaction_fee.network_fee) + 1 } },
      transfer: { data: [operation, { ...call, args: [call.args[0], plusOs(call.args[1], 1)] }] },
      edit: { gcr_edits: content.gcr_edits.map((edit, index) => (index === 0 ? { ...edit, amount: 1 } : edit)) },
    })) {
      serve({ ...answer, content: { ...content, ...changed } });
      await assert.rejects(readback(), { code: 'readback_unverified' }, `${form}: ${name}`);
    }
    for (const attrs of [{}, { reference_block: referenceBlock + 1 }]) {
      serve({ ...beside, attrs });
      await assert.rejects(readback(), { code: 'readback_unverified' }, `${form}: ${JSON.stringify(attrs)}`);
    }
    // The payment stayed open through every refused read: the true answer settles it, and nothing was signed or sent again.
    serve(answer);
    assert.equal((await readback()).disposition, 'included', form);
    assert.deepEqual(w.marks(), sent, form);
  }
});

test('a missing or invalid paid factory input refuses a paid request with paid_approval_unavailable before any view, prompt, pass or signature', async (t) => {
  const w = await paidWorld(t), before = w.marks(), foreign = (await paidWorld(t)).session.binding;
  const changes = [['no stopped', { approval: { ...w.approval, stopped: undefined } }], ['a stopped value', { approval: { ...w.approval, stopped: true } }],
    ['no owner', { owner: undefined }], ['no binding', { binding: undefined }], ['an empty binding', { binding: {} }],
    ['an array binding', { binding: [] }], ['a copied binding', { binding: { ...w.session.binding } }],
    ['a frozen shallow copy', { binding: Object.freeze({ ...w.session.binding }) }],
    ['a frozen deep copy', { binding: deepFreeze(structuredClone(w.session.binding)) }],
    ['another session binding', { binding: foreign }], ['no ceiling', { ceilingOs: undefined }], ['a zero ceiling', { ceilingOs: '0' }],
    ['a number ceiling', { ceilingOs: 18_000_000_000 }], ['a fractional ceiling', { ceilingOs: '1.5' }], ['no clock', { now: undefined }],
    ['a zero clock', { now: () => 0 }], ['a fractional clock', { now: () => T0 + 0.5 }]];
  for (const [name, change] of changes) {
    refusedWith(await w.factory(change)().request(w.native(), { agreedAmountOs: PRICE_OS }), 'paid_approval_unavailable');
    assert.deepEqual({ views: w.views.length, passes: w.passes.length, prompts: w.terminal.prompts.length }, { views: 0, passes: 0, prompts: 0 }, name);
  }
  assert.deepEqual(w.marks(), before);
});

test('the effect pass deadline is accepted only inside the gate window of the session clock, whatever clock function the factory reads', async (t) => {
  const w = await paidWorld(t), sessionNow = w.clock.now();
  // Factory readings that put the session's reading at t - 1, t, t + 9_999 and t + 10_000 for factory time t.
  const legs = [['t - 1', sessionNow + 1, 'effect_pass_invalid'], ['t', sessionNow, null], ['t + 9_999', sessionNow - 9_999, null], ['t + 10_000', sessionNow - 10_000, 'effect_pass_invalid']];
  for (const [name, factoryTime, code] of legs) {
    const outcomes = [];
    w.spy.passWrap = (options, real) => {
      try { real(options); } catch (error) { outcomes.push(error.code); throw error; }
      outcomes.push('admitted');
      throw codedError('TEST-stopped-after-gate');
    };
    const before = w.marks();
    // A clock function distinct from the session's own.
    const answer = await w.factory({ now: () => factoryTime })().request(w.native(), { agreedAmountOs: PRICE_OS });
    refusedWith(answer, code ?? 'TEST-stopped-after-gate');
    assert.deepEqual(outcomes, [code ?? 'admitted'], name);
    assert.deepEqual(w.marks(), before, name);
  }
});

test('the paid buyer releases an unused Agreement request when the pass expires before signing', async t => {
  const w = await paidWorld(t), wallet = w.factory()(), before = w.marks();
  const { put } = w.journal;
  let taken;
  t.mock.method(w.journal, 'put', async (key, row) => {
    await put(key, row);
    if (!taken && row.stage === 'request-taken') {
      taken = { key, requestHash: row.requestHash };
      w.clock.advance(10_001);
    }
  });
  const answer = await wallet.request(await agreementRequest(w));
  assert.equal(answer.success, false);
  assert.ok(taken);
  const closed = { stage: 'key-closed', requestHash: taken.requestHash };
  assert.deepEqual(await w.journal.get(taken.key), closed);
  assert.deepEqual(w.marks(), before);

  const next = await agreementRequest(w, { jobId: '01M5YKPJG0248H248H248H248J' });
  assert.equal((await wallet.request(next)).success, true);
  assert.deepEqual(await w.journal.get(taken.key), closed);
  assert.equal(w.marks().signed, before.signed + 1);
  assert.equal(w.marks().broadcasts, before.broadcasts + 1);
});

test('a storage CREATE through the paid factory refuses user_rejected for no answer or another digest, sends once on the exact approval, and keeps the bounded clock window', async (t) => {
  const w = await paidWorld(t), calls = [];
  const blockReads = () => w.node.calls.filter((row) => row.body?.params?.[0]?.message === 'getBlockByNumber').length;
  const recorded = recordingView(calls);
  let readsAtPrepare;
  w.spy.viewWrap = (real) => {
    const view = recorded(real);
    return { ...view, preparePaidWrite: (request, options) => { readsAtPrepare ??= blockReads(); return view.preparePaidWrite(request, options); } };
  };
  const wallet = w.factory()(), create = await agreementRequest(w), before = w.marks();
  const reads = blockReads();
  w.terminal.answer = (hash) => `APPROVE ${hash.replace(/^./, (first) => (first === '0' ? '1' : '0'))}`;
  refusedWith(await wallet.request(create), 'user_rejected');
  assert.equal(readsAtPrepare, reads, 'a declined prompt reads no authority before preparing');
  assert.deepEqual(calls.map((call) => call.step), ['prepare'], 'a declined prompt authorizes nothing');
  refusedWith(await w.factory({ now: undefined })().request(create), 'paid_approval_unavailable');
  w.terminal.answer = (hash) => `APPROVE ${hash}`;
  refusedWith(await w.factory({ now: () => w.clock.now() + 1 })().request(create), 'effect_pass_invalid');
  assert.deepEqual(w.marks(), before);
  calls.length = 0;
  const sent = await wallet.request(create);
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.deepEqual(calls.map((call) => call.step), ['prepare', 'authorize', 'request']);
  assert.ok(calls.every((call) => call.real === calls[0].real));
  assert.deepEqual(calls[2].option, { paidApproval: calls[1].permit });
  assert.deepEqual({ signed: w.marks().signed, broadcasts: w.marks().broadcasts }, { signed: before.signed + 1, broadcasts: before.broadcasts + 1 });
  // No answer: the input closes at the prompt. A sent CREATE stays retained until it is read back, so this runs in a second world.
  const v = await paidWorld(t), unanswered = await agreementRequest(v), untouched = v.marks();
  v.terminal.answer = () => null;
  refusedWith(await v.factory()().request(unanswered), 'user_rejected');
  assert.deepEqual(v.marks(), untouched);
});

test('each approved paid request selects its own view, previews, authorizes and sends with a distinct permit, and a changed approved content or a replayed permit signs nothing more', async (t) => {
  const w = await paidWorld(t), calls = [], wallet = w.factory()(), start = w.marks();
  w.spy.viewWrap = recordingView(calls);
  const first = await wallet.request(w.native(), { agreedAmountOs: PRICE_OS });
  assert.equal(first.success, true, JSON.stringify(first));
  assert.deepEqual(w.marks(), { signed: start.signed + 1, effects: start.effects + 2, broadcasts: start.broadcasts + 1 });
  // A sent transfer stays retained until it is read back; the next preview needs that readback.
  const readback = await w.session.transport.binding({ phase: 'readback', address: w.session.wallet.getPublicAccount().address, hash: w.node.broadcasts.at(-1).hash });
  assert.equal(readback.disposition, 'included', JSON.stringify(readback));

  // The view authorizes other content than the content shown: a changed debit or network binding.
  for (const change of [(content) => ({ ...content, content: { ...content.content, debit: { ...content.content.debit, totalOs: '1' } } }),
    (content) => ({ ...content, content: { ...content.content, networkBinding: { ...content.content.networkBinding, connectionId: 'TEST-other' } } })]) {
    w.spy.viewWrap = (real) => ({ ...real, authorizePaidWrite: (prepared, content) => real.authorizePaidWrite(prepared, change(content)) });
    const before = w.marks();
    refusedWith(await wallet.request(w.native(), { agreedAmountOs: PRICE_OS }), 'paid_approval_mismatch');
    assert.deepEqual(w.marks(), before);
  }

  // The view sends a second time with the permit its first send spent.
  const replays = [];
  w.spy.viewWrap = (real) => {
    const recorded = recordingView(calls)(real);
    return { ...recorded, request: async (request, option) => {
      const first = await recorded.request(request, option);
      replays.push(await real.request(request, option));
      return first;
    } };
  };
  const before = w.marks(), sent = await wallet.request(w.native(), { agreedAmountOs: PRICE_OS });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(replays.length, 1);
  refusedWith(replays[0], 'paid_approval_used');
  assert.deepEqual(w.marks(), { signed: before.signed + 1, effects: before.effects + 2, broadcasts: before.broadcasts + 1 });

  assert.equal(w.views.length, 4, 'one view per paid request and no passive view');
  assert.deepEqual(calls.map((call) => call.step), ['prepare', 'authorize', 'request', 'prepare', 'authorize', 'request']);
  const [one, two] = [calls.slice(0, 3), calls.slice(3)];
  for (const own of [one, two]) {
    assert.ok(own.every((call) => call.real === own[0].real), 'each request stays on one view');
    assert.deepEqual(own[2].option, { paidApproval: own[1].permit });
  }
  assert.notEqual(one[0].real, two[0].real);
  assert.notEqual(one[1].permit, two[1].permit);
  assert.deepEqual(w.refreshedPasses(), [0, 1], 'the real refresh ran in each approved pass');
});

test('a refused paid step resolves the failure envelope with its own code, a codeless step error and an inner throw propagate unchanged, and an inner outcome_unknown reaches the SR-2 bridge as indeterminate', async (t) => {
  const w = await paidWorld(t), wallet = w.factory()(), before = w.marks();
  const failing = (error) => () => Promise.reject(error);
  const steps = [
    ['preview', (error) => { w.spy.viewWrap = (real) => ({ ...real, preparePaidWrite: failing(error) }); }],
    ['authorization', (error) => { w.spy.viewWrap = (real) => ({ ...real, authorizePaidWrite: failing(error) }); }],
    ['fence', (error) => w.factory({ owner: { currentLocal: w.passOwner.currentLocal, acquireConnectionFence: failing(error) } })()],
    ['pass', (error) => { w.spy.passWrap = () => { throw error; }; }],
  ];
  for (const [name, install] of steps) {
    for (const error of [codedError(`TEST-${name}-refused`), new Error(`TEST-${name}-failed`)]) {
      const used = install(error) ?? wallet;
      const answer = used.request(w.native(), { agreedAmountOs: PRICE_OS });
      if (error.code) refusedWith(await answer, error.code);
      else await assert.rejects(answer, (thrown) => thrown === error);
      w.spy.viewWrap = (real) => real;
      w.spy.passWrap = (options, real) => real(options);
    }
  }
  assert.deepEqual(w.marks(), before);

  // After an approved send reaches the view with its permit, the view's own throw is the error the caller sees.
  const sentinel = new Error('TEST-inner-throw'), permits = [], reached = [];
  w.spy.viewWrap = (real) => ({ ...real,
    authorizePaidWrite: async (prepared, content) => { const permit = await real.authorizePaidWrite(prepared, content); permits.push(permit); return permit; },
    request: async (_request, option) => { reached.push(option); throw sentinel; } });
  await assert.rejects(wallet.request(w.native(), { agreedAmountOs: PRICE_OS }), (thrown) => thrown === sentinel);
  assert.equal(permits.length, 1);
  assert.deepEqual(reached, [{ paidApproval: permits[0] }]);
  assert.deepEqual(w.marks(), before);

  // A CREATE whose broadcast acknowledgement is lost: the inner answer is returned as it is and the bridge reads it as indeterminate.
  // Its pass takes the owner's one fence, so it also shows that every refusal and throw above released the fence.
  const inner = [];
  w.spy.viewWrap = (real) => ({ ...real, request: async (request, option) => { const answer = await real.request(request, option); inner.push(answer); return answer; } });
  const raw = (await agreementRequest(w, { complete: true, jobId: '01M5YKPJG0248H248H248H24AH' })).params[0];
  w.node.intercept = (row) => (messageOf(row) === 'searchStoragePrograms' ? jsonAnswer([]) : null);
  w.node.mode = 'drop';
  const answers = [];
  const bridge = createDemosSr2WalletBridge({ rpcUrl: w.owner.local.endpoint, network: w.session.wallet.getWriteProfile().network, journal: w.journal,
    sourceCapability: w.session.transport, fetchImpl: w.node.fetch, now: w.clock.now,
    walletFactory: (options) => { const paid = w.factory()(options); return { ...paid, request: async (...args) => { const answer = await paid.request(...args); answers.push(answer); return answer; } }; } });
  const result = await bridge.anchor({ writer: raw.owner, artifactKind: 'Agreement', logicalAddress: raw.logicalAddress, artifact: raw.transaction.content.data[1].data });
  w.node.mode = 'accept';
  assert.equal(inner.length, 1, JSON.stringify({ result, answers }));
  assert.equal(answers[0], inner[0], 'the wrapper returns the inner answer object unchanged');
  assert.equal(inner[0].error?.code, 'outcome_unknown', JSON.stringify(inner[0]));
  assert.match(inner[0].data?.hash ?? '', /^[0-9a-f]{64}$/);
  assert.equal(result.status, 'indeterminate', JSON.stringify(result));
});

test('a paid CREATE refreshes the TP-1 authority in its pass after the boundary lease, and an authority that changed at that refresh signs and sends nothing', async (t) => {
  const w = await paidWorld(t), calls = [];
  w.spy.viewWrap = recordingView(calls);
  const wallet = w.factory()(), control = await agreementRequest(w), before = w.marks();
  assert.equal((await wallet.request(control)).success, true);
  assert.deepEqual(calls.map((call) => call.step), ['prepare', 'authorize', 'request']);
  assert.ok(calls.every((call) => call.real === calls[0].real));
  assert.deepEqual(calls[2].option, { paidApproval: calls[1].permit });
  assert.deepEqual(w.refreshedPasses(), [0]);
  const sent = w.marks();
  assert.deepEqual({ signed: sent.signed, broadcasts: sent.broadcasts }, { signed: before.signed + 1, broadcasts: before.broadcasts + 1 });

  // A sent CREATE stays retained until it is read back, so the changed authority runs in a second world.
  const v = await paidWorld(t), next = await agreementRequest(v), untouched = v.marks(), flipped = [];
  v.spy.passWrap = (options, real) => real({ ...options, refreshAuthority: (step) => {
    flipped.push(step.phase);
    v.node.intercept = (row) => (messageOf(row) === 'getBlockByNumber' && row.body.params[0].data.blockNumber === 0
      ? jsonAnswer({ number: 0, status: 'confirmed', hash: 'f'.repeat(64), content: {} }) : null);
    return options.refreshAuthority(step);
  } });
  const refused = await v.factory()().request(next);
  v.node.intercept = null;
  assert.equal(refused.success, false, JSON.stringify(refused));
  assert.equal(flipped.length, 1);
  assert.deepEqual(v.refreshedPasses(), [0], 'the real refresh ran on the approved path');
  assert.deepEqual(v.marks(), untouched);
});

test('the paid wallet forwards its passive members to one lazy view, sign and connect to that view with one prompt per sign, and refuses any other method', async (t) => {
  const w = await paidWorld(t), seen = [];
  w.spy.viewWrap = (real) => ({ ...real, request: async (request, ...rest) => { seen.push(request.method); return real.request(request, ...rest); } });
  let wrapperApproves = 0;
  const wallet = w.factory({ approval: { ...w.approval, approve: () => { wrapperApproves += 1; return false; } } })();
  assert.deepEqual(Object.keys(wallet).sort(), ['enforcesFeeCeiling', 'getPublicAccount', 'getWriteProfile', 'isLocked', 'lock', 'request']);
  assert.equal(w.views.length, 0, 'no view before first use');
  assert.equal(wallet.getPublicAccount().address, w.session.wallet.getPublicAccount().address);
  assert.deepEqual(wallet.getWriteProfile(), w.session.wallet.getWriteProfile());
  assert.equal(wallet.isLocked(), false);
  assert.equal(w.views.length, 1, 'one passive view');
  assert.deepEqual(await wallet.request({ method: 'connect' }), await w.session.wallet.request({ method: 'connect' }));

  const keys = w.counts.inner;
  const signed = await wallet.request({ method: 'sign', params: ['TEST-message-one'] });
  assert.equal(signed.success, true, JSON.stringify(signed));
  assert.deepEqual({ approves: w.approveCalls.length, prompts: w.terminal.prompts.length, keys: w.counts.inner - keys }, { approves: 1, prompts: 1, keys: 1 });
  w.terminal.answer = () => 'no';
  const declined = await wallet.request({ method: 'sign', params: ['TEST-message-two'] });
  assert.equal(declined.success, false);
  assert.deepEqual({ approves: w.approveCalls.length, prompts: w.terminal.prompts.length, keys: w.counts.inner - keys }, { approves: 2, prompts: 2, keys: 1 });
  refusedWith(await wallet.request({ method: 'signTransaction', params: [] }), 'paid_approval_unavailable');
  assert.deepEqual(seen, ['connect', 'sign', 'sign'], 'the unlisted method reached no view');
  assert.equal(wrapperApproves, 0, 'the wrapper never asks the approval callback itself');
  wallet.lock();
  assert.equal(wallet.isLocked(), true);
  assert.equal(w.views.length, 1);

  // A limit that was handed over but cannot be read never falls back to the wallet's own ceiling.
  for (const feeCeilingOs of [undefined, null, '0', '1.5', 9000000000]) {
    const w3 = await paidWorld(t);
    refusedWith(await w3.factory()().request(w3.native(), { agreedAmountOs: PRICE_OS, feeCeilingOs }), 'paid_approval_unavailable');
    assert.deepEqual([w3.views.length, w3.approveCalls.length, w3.node.broadcasts.length], [0, 0, 0], String(feeCeilingOs));
  }

  // An invalid-input wallet refuses a paid request before any view and still forwards sign with one prompt.
  const w2 = await paidWorld(t), invalid = w2.factory({ ceilingOs: undefined })();
  refusedWith(await invalid.request(w2.native(), { agreedAmountOs: PRICE_OS }), 'paid_approval_unavailable');
  assert.equal(w2.views.length, 0);
  assert.equal((await invalid.request({ method: 'sign', params: ['TEST-message-three'] })).success, true);
  assert.deepEqual({ views: w2.views.length, approves: w2.approveCalls.length, prompts: w2.terminal.prompts.length }, { views: 1, approves: 1, prompts: 1 });
});

test('a paid native transfer signs only exactly the agreed amount: another amount, a missing or malformed agreed amount, or an unreadable signed amount refuses paid_amount_mismatch before any view, prompt or signature', async (t) => {
  const w = await paidWorld(t);
  let prepares = 0;
  w.spy.viewWrap = (real) => ({ ...real, preparePaidWrite: (...args) => { prepares += 1; return real.preparePaidWrite(...args); } });
  const wallet = w.factory()(), before = w.marks();
  assert.equal((await wallet.request(w.native(PRICE_OS), { agreedAmountOs: PRICE_OS })).success, true);
  assert.deepEqual({ views: w.views.length, prepares, prompts: w.terminal.prompts.length, passes: w.passes.length }, { views: 1, prepares: 1, prompts: 1, passes: 1 });
  assert.deepEqual(w.marks(), { signed: before.signed + 1, effects: before.effects + 2, broadcasts: before.broadcasts + 1 });

  const argsChanged = w.native(PRICE_OS);
  argsChanged.params[0].content.data[1].args[1] = plusOs(PRICE_OS, 1);
  const legs = [
    ['one OS more', w.native(plusOs(PRICE_OS, 1)), [{ agreedAmountOs: PRICE_OS }]],
    ['one OS less', w.native(plusOs(PRICE_OS, -1)), [{ agreedAmountOs: PRICE_OS }]],
    ['no second argument', w.native(PRICE_OS), []],
    ['an empty second argument', w.native(PRICE_OS), [{}]],
    ['a number agreed amount', w.native(PRICE_OS), [{ agreedAmountOs: Number(PRICE_OS) }]],
    ['a fractional agreed amount', w.native(PRICE_OS), [{ agreedAmountOs: '1.5' }]],
    ['a different args amount', argsChanged, [{ agreedAmountOs: PRICE_OS }]],
    ['DEM number amounts', w.native(PRICE_OS, 'dem-number'), [{ agreedAmountOs: PRICE_OS }]],
    ['params that are not one transaction', { method: 'sendTransaction', params: [] }, [{ agreedAmountOs: PRICE_OS }]],
  ];
  // An amount mismatch is decided locally, before any authority read, so a chain that cannot be read cannot change it.
  const blockReads = () => w.node.calls.filter((row) => row.body?.params?.[0]?.message === 'getBlockByNumber').length;
  const reads = blockReads(), sent = w.marks();
  for (const [name, request, rest] of legs) {
    refusedWith(await wallet.request(request, ...rest), 'paid_amount_mismatch');
    assert.deepEqual({ views: w.views.length, prepares, prompts: w.terminal.prompts.length, passes: w.passes.length, ...w.marks() },
      { views: 1, prepares: 1, prompts: 1, passes: 1, ...sent }, name);
    assert.equal(blockReads(), reads, `${name}: refused before any authority read`);
  }
  w.node.intercept = () => { throw new Error('TEST-chain-read-failed'); };
  refusedWith(await wallet.request(w.native(plusOs(PRICE_OS, 1)), { agreedAmountOs: PRICE_OS }), 'paid_amount_mismatch');
  w.node.intercept = null;
});

test('the payment is signed and sent only within the limit its handoff carried', async (t) => {
  // The node quotes whole DEM. Moving the limit down one OS puts the same finalized debit one OS over.
  for (const feeCeilingOs of ['9000000000', '8999999999']) {
    const w = await paidWorld(t), calls = [];
    w.spy.viewWrap = recordingView(calls);
    w.node.intercept = (row) => messageOf(row) === 'getNetworkParameters' ? jsonAnswer({ networkFee: 7, rpcFee: 1, additionalFee: 0 }) : null;
    const before = w.marks();
    const sent = await w.factory()().request(w.native(), { agreedAmountOs: PRICE_OS, feeCeilingOs });
    if (feeCeilingOs === '9000000000') {
      assert.equal(sent.success, true, JSON.stringify(sent));
      assert.equal(w.marks().signed, before.signed + 1);
      assert.equal(w.marks().broadcasts, before.broadcasts + 1);
    } else {
      refusedWith(sent, 'write-fee-cap');
      assert.deepEqual(w.marks(), before);
    }
    const [, authorize, request] = calls;
    assert.equal(authorize.content.content.feeCeilingOs, feeCeilingOs);
    assert.equal(request.option.paidApproval, authorize.permit);
    assert.equal(w.passes[0].feeCeilingOs, feeCeilingOs);
  }
});

test('the CREATE pass allows its full gas and fee budget with storage already reserved and refuses a higher fee', async (t) => {
  for (const networkFee of [1, 2]) {
    const w = await paidWorld(t), calls = [];
    w.spy.viewWrap = recordingView(calls);
    const raw = (await agreementRequest(w, { complete: true, jobId: '01M5YKPJG0248H248H248H24AH' })).params[0];
    w.node.intercept = (row) => {
      if (messageOf(row) === 'searchStoragePrograms') return jsonAnswer([]);
      if (messageOf(row) === 'getNetworkParameters') return jsonAnswer({ networkFee, rpcFee: 0, additionalFee: 0 });
      return null;
    };
    const bridge = createDemosSr2WalletBridge({ rpcUrl: w.owner.local.endpoint, network: w.session.wallet.getWriteProfile().network,
      journal: w.journal, sourceCapability: w.session.transport, fetchImpl: w.node.fetch, now: w.clock.now, walletFactory: w.factory() });
    const before = w.marks();
    const result = await bridge.anchor({ writer: raw.owner, artifactKind: 'Agreement', logicalAddress: raw.logicalAddress,
      artifact: raw.transaction.content.data[1].data }, '2000000000');
    assert.equal(calls[1].content.content.feeCeilingOs, '2000000000');
    assert.equal(w.passes[0].feeCeilingOs, '2000000000');
    if (networkFee === 1) {
      assert.equal(w.marks().signed, before.signed + 1);
      assert.equal(w.marks().broadcasts, before.broadcasts + 1);
    } else {
      assert.equal(result.code, 'write-fee-cap');
      assert.deepEqual(w.marks(), before);
    }
  }
});
