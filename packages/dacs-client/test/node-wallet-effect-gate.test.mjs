import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { inspect } from 'node:util';
import { assertTp1Binding } from '@kynesyslabs/dacs/wire';
import { agreementRequest, api, finalization, mnemonicBytes, ok, setPurchaseAdmission, T0 } from './helpers/tp1-node-fixture.mjs';
import { droppedCreateRead, referenceBlock } from './helpers/dropped-create.mjs';

// Loaded after the admission hook, so everything under test sees the admission double.
const { OperationError } = await import('../src/client-errors.mjs');
const { timeForPayment } = await import('./helpers/payment-time.mjs');
const { loadNodeDemos } = await import('../src/wallet/node-demos-loading.mjs');
const { causeChain } = await import('./helpers/node-wallet-signing-spy.mjs');
const { assertFenceFree, defaultContext, FEE_CEILING_OS, gateWorld, microtaskMarker, openPass, sellerPublications } = await import('./helpers/effect-gate-world.mjs');
const { confirmThroughFacade, listingCreate, retainAcceptedCreate, signedTransaction, signingWallet } = await import('./helpers/seller-facade-confirm.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');

const PHASES = ['sign', 'confirmTx', 'broadcastTx'];
const SENTINEL_CODE = 'TEST_SENTINEL';
const sentinel = () => Object.assign(new Error('TEST-sentinel'), { code: SENTINEL_CODE });
const answerWith = value => new Response(JSON.stringify(ok(value)), { headers: { 'content-type': 'application/json' } });
const causesOf = (w, result) => causeChain(w.session.internalCauseOf(result));
const nativeRequest = (w, amountOs = '2500000000') => ({ method: 'sendTransaction', params: [buildNativeTransferPayload({
  from: w.session.wallet.getPublicAccount().address, to: '0x' + '2'.repeat(64), amountOs, nonce: 1, timestamp: T0, encoding: 'os-string' })] });
const sendNative = (w, amountOs) => w.session.wallet.request(nativeRequest(w, amountOs));
const sendTimedNative = async (w, amountOs) => {
  const request = nativeRequest(w, amountOs);
  await timeForPayment(w.journal(), request.params[0]);
  return w.session.wallet.request(request);
};
const sendAnchor = async w => w.session.wallet.request(await agreementRequest(w));
const RESEND_GAP_MS = 10 * 60_000;
// Recover the seller's retained Listing while the node still accepts its signed height.
const scriptedRecoveryNode = w => row => {
  const call = row.body.params[0], message = call.message ?? call.extra;
  const json = answer => new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  const reply = (response, extra = null) => json({ result: 200, response, require_reply: false, extra });
  if (message === 'getBlockByNumber' && call.data.blockNumber === 0) return reply({ number: 0, status: 'confirmed', hash: w.admission.binding.profile.chainIdentity }, '');
  const read = droppedCreateRead(message);
  if (read) return json(read);
  if (message !== 'confirmTx') return undefined;
  w.node.confirms.push(structuredClone(call.data));
  return reply({ data: { valid: true, reference_block: referenceBlock, message: 'TEST validated', gas_operation: null, transaction: call.data },
    signature: { type: 'ed25519', data: '0x' + '11'.repeat(64) }, rpc_public_key: { type: 'ed25519', data: '0x' + '22'.repeat(32) } });
};
const answerNetworkFee =(w, networkFee) => { w.node.intercept = row => (row.body.params[0].message === 'getNetworkParameters' ? answerWith({ networkFee, rpcFee: 0, additionalFee: 0 }) : undefined); };
const refusedBeforeEffect = (w, result, code) => {
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(result.error.code, code, JSON.stringify(result));
  assert.equal(w.signsInsideSign, 0, 'no inner signature');
  assert.equal(w.node.confirms.length + w.node.broadcasts.length, 0, 'nothing transmitted');
};
// A seller whose qualify runs `onQualify(phase)` and then reports the connection it observed.
async function qualifiedWorld(t, onQualify = () => {}, sessionOptions = {}) {
  let w;
  const qualify = async ({ phase }) => { await onQualify(phase); return w.currentOwner().local.connectionId; };
  w = await gateWorld(t, { qualify, sessionOptions });
  return w;
}
// Records the finalized debit the session's finalContent reports for each signature.
function captureDebits(t, w) {
  const debits = [], sign = w.nodeDemosPrototype.sign;
  t.mock.method(w.nodeDemosPrototype, 'sign', async function captureDebit(rawTx, options) {
    const signed = await Reflect.apply(sign, this, [rawTx, options]);
    debits.push(options.finalContent(signed.content));
    return signed;
  });
  return debits;
}
function replaceFinalContent(t, w, finalContent) {
  const sign = w.nodeDemosPrototype.sign;
  t.mock.method(w.nodeDemosPrototype, 'sign', function replaceDebit(rawTx, options) { return Reflect.apply(sign, this, [rawTx, { ...options, finalContent }]); });
}

test("after SDK preparation one gate pass runs optional qualify, then its fresh authority check under the held fence, then finalStop, then synchronous checks and the inner crypto signature or real fetch with no intervening await", async t => {
  const events = [], marks = {}, effects = [];
  const w = await qualifiedWorld(t, phase => { events.push('qualify:' + phase); });
  const effect = (name, phase) => { effects.push([phase, events.at(-1) === 'sync:' + phase, marks[phase].turned]); events.push(name); };
  const pushSign = w.innerSigns.push.bind(w.innerSigns);
  w.innerSigns.push = message => { if (events.at(-1) === 'sync:sign') effect('signature', 'sign'); return pushSign(message); };
  w.node.intercept = row => {
    const call = row.body.params[0];
    if (row.body.method === 'nodeCall') events.push('read:' + call.message); else effect('fetch:' + call.extra, call.extra);
  };
  const synchronousChecks = [({ phase }) => { events.push('sync:' + phase); marks[phase] = microtaskMarker(); }];
  const pass = await openPass(w, { events, pass: { synchronousChecks } });
  const result = await pass.run(() => w.send());
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(events.filter(event => !event.startsWith('read:')), PHASES.flatMap(phase => [`qualify:${phase}`, `authority:${phase}`, `stop:${phase}`, `sync:${phase}`, phase === 'sign' ? 'signature' : `fetch:${phase}`]));
  assert.ok(events.indexOf('read:getNetworkParameters') < events.indexOf('qualify:sign'), 'the SDK finished its preparation reads first');
  assert.ok(!events.slice(events.indexOf('qualify:sign'), events.indexOf('signature')).some(event => event.startsWith('read:')), 'no read inside the gate');
  assert.deepEqual(effects, PHASES.map(phase => [phase, true, false]), 'each effect ran in the same synchronous run as its last check');
});

test("a synchronous check is told the account number and the reference block of the transaction at its signature, and only the phase at each transmission", async t => {
  const w = await gateWorld(t), told = [], answers = [];
  const pass = await openPass(w, { pass: { synchronousChecks: [({ ...step }) => { if (step.phase === "sign") { answers.push(step.keyUnused); delete step.keyUnused; } told.push(step); }] } });
  const result = await pass.run(() => sendAnchor(w));
  assert.equal(result.success, true, JSON.stringify(result));
  // The signature check also gets a function that says whether the key was left unused. The key signed here, so both answer false.
  assert.deepEqual(answers.map(keyUnused => keyUnused()), [false, false]);
  const { nonce, reference_block: referenceBlock } = w.node.confirms[0].content;
  assert.ok(Number.isSafeInteger(nonce) && Number.isSafeInteger(referenceBlock), 'the signed content names both');
  const signing = { phase: 'sign', nonce, referenceBlock };
  assert.deepEqual(told, [signing, signing, { phase: 'confirmTx' }, { phase: 'broadcastTx' }]);
});

test('a direct Agreement closes its own key row when the pass ends after the journal write', async t => {
  let now = T0, saved;
  const w = await gateWorld(t, { journalWrap: journal => ({ ...journal, async put(key, row) {
    await journal.put(key, row);
    if (row.stage === 'key-called') {
      saved = row;
      now += 10_001;
    }
  } }) });
  w.clock.now = () => now;
  const request = await agreementRequest(w);
  const { network, chainIdentity, from, to } = request.params[0].transaction.content;
  const key = JSON.stringify([network, chainIdentity, from, to]);
  const send = async () => (await openPass(w)).run(() => w.session.wallet.request(request));
  refusedBeforeEffect(w, await send(), 'stop_check_timeout');
  const closed = { stage: 'key-closed', requestHash: saved.requestHash };
  assert.deepEqual(await w.journal().get(key), closed);
  refusedBeforeEffect(w, await send(), 'paid_approval_used');
  assert.deepEqual(await w.journal().get(key), closed);
});

test("a barrier inside qualify flips the hold or replaces currentLocal: a refusal at the signature leaves signer 0; a refusal at transmission transmits 0, keeps the signed bytes and reports not_dispatched", async t => {
  const flips = {
    hold: { code: 'profile_not_admitted', flip: () => setPurchaseAdmission('held') },
    local: { code: 'tp1_local_binding_changed', flip: w => w.replaceLocal({ ...w.currentOwner().local, connectionId: 'TEST-replaced' }) },
  };
  for (const [change, { code, flip }] of Object.entries(flips)) {
    const atSignature = await qualifiedWorld(t, phase => { if (phase === 'sign') flip(atSignature); });
    refusedBeforeEffect(atSignature, await (await openPass(atSignature)).run(() => atSignature.send()), code);
    const atBroadcast = await qualifiedWorld(t, phase => { if (phase === 'broadcastTx') flip(atBroadcast); });
    const result = await (await openPass(atBroadcast)).run(() => atBroadcast.send());
    assert.equal(atBroadcast.node.broadcasts.length, 0, change);
    assert.equal(atBroadcast.node.confirms.length, 1, change);
    assert.ok(causesOf(atBroadcast, result).some(error => error.code === code), change);
    assert.equal(causesOf(atBroadcast, result).find(error => error.stage)?.stage, 'not_dispatched', change);
    assert.equal((await atBroadcast.lane()).signedTransaction.hash, atBroadcast.node.confirms[0].hash, 'the signed bytes stay retained');
  }
  for (const observed of ['TEST-observed-elsewhere', undefined]) {
    const w = await gateWorld(t, { qualify: async () => observed });
    refusedBeforeEffect(w, await (await openPass(w)).run(() => w.send()), 'tp1_local_binding_changed');
  }
});

test("qualification, authority and final stop share the remaining aggregate deadline; a late result at any step refuses with signer 0 or transport 0 and releases the fence", async t => {
  const scenarios = [
    { name: 'qualify', spend: { qualify: 10_001 }, code: 'deployment_unqualified', ran: ['qualify:sign'] },
    { name: 'authority', spend: { qualify: 4_000, authority: 6_001 }, code: 'tp1_authority_timeout', ran: ['qualify:sign', 'authority:sign'] },
    { name: 'stop', spend: { qualify: 4_000, authority: 4_000, stop: 2_001 }, code: 'stop_check_timeout', ran: ['qualify:sign', 'authority:sign', 'stop:sign'] },
  ];
  for (const { name, spend, code, ran } of scenarios) {
    let now = T0;
    const events = [], advance = (step, phase) => { events.push(`${step}:${phase}`); now += spend[step] ?? 0; };
    const w = await qualifiedWorld(t, phase => advance('qualify', phase));
    w.clock.now = () => now;
    const pass = await openPass(w, { events: [], pass: { refreshAuthority: ({ phase }) => advance('authority', phase), finalStop: ({ phase }) => advance('stop', phase), synchronousChecks: [() => events.push('sync')] } });
    refusedBeforeEffect(w, await pass.run(() => w.send()), code);
    assert.deepEqual(events, ran, `${name}: no step after the late one, no synchronous check`);
    await assertFenceFree(w.currentOwner());
  }
  for (const [step, code] of [['qualify', 'deployment_unqualified'], ['authority', 'tp1_authority_timeout'], ['stop', 'stop_check_timeout']]) {
    let now = T0;
    const stall = () => new Promise(() => {});
    const w = await qualifiedWorld(t, phase => (step === 'qualify' ? stall() : (now += 4_000, phase)));
    w.clock.now = () => now;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pass = await openPass(w, { pass: { refreshAuthority: () => (step === 'authority' ? stall() : undefined), finalStop: () => (step === 'stop' ? stall() : undefined) } });
    const pending = pass.run(() => w.send());
    while (!(await Promise.race([pending, new Promise(resolve => setImmediate(resolve, null))]))) t.mock.timers.tick(step === 'qualify' ? 10_000 : 6_000);
    refusedBeforeEffect(w, await pending, code);
    t.mock.timers.reset();
    await assertFenceFree(w.currentOwner());
  }
});

test("only the transaction-hash signature inside sign and confirmTx/broadcastTx execute bodies, the recovery raw() included, are gated; RPC-authentication header signatures and read bodies pass through, and the SDK's preparation reads finish before the gated signature", async t => {
  const events = [], reads = [];
  const w = await qualifiedWorld(t);
  w.node.intercept = row => { if (row.body.method === 'nodeCall') reads.push(row.body.params[0].message); };
  const result = await (await openPass(w, { events })).run(() => w.send());
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(events.filter(event => event.startsWith('authority:')), PHASES.map(phase => `authority:${phase}`));
  assert.equal(w.signsInsideSign, 1, 'one gated transaction-hash signature');
  assert.ok(w.innerSigns.length >= 3, 'the RPC-authentication signatures passed through ungated');
  assert.ok(reads.includes('getNetworkParameters') && reads.includes('getNetworkInfo'), 'read bodies passed through');
  const facade = await qualifiedWorld(t), wallet = await signingWallet(facade), tx = signedTransaction(wallet, facade.request.params[0]);
  const confirmEvents = [], { answer } = await (await openPass(facade, { events: confirmEvents })).run(() => confirmThroughFacade(facade, wallet, tx));
  assert.equal(answer.response.data.valid, true);
  assert.deepEqual(confirmEvents, ['authority:confirmTx', 'stop:confirmTx', 'sync:confirmTx'], 'a facade execute body is gated by the same pass');
  const recovery = await qualifiedWorld(t), signer = await signingWallet(recovery), create = listingCreate(recovery, signer, referenceBlock), recoveryEvents = [];
  await retainAcceptedCreate(recovery, signer, create, T0);
  recovery.node.intercept = scriptedRecoveryNode(recovery);
  const signRpc = async message => signer.signBytes(Buffer.from(message)).toString('hex');
  const recover = async () => (await openPass(recovery, { events: recoveryEvents })).run(() => recovery.session.transport.recoverStorageWrite({ signedTransaction: create, signRpc }));
  recovery.clock.now = () => T0 + RESEND_GAP_MS - 1;
  assert.equal((await recover()).reason, 'resend_not_due');
  assert.deepEqual([recovery.node.confirms.length, recovery.node.broadcasts.length], [0, 0]);
  recovery.clock.now = () => T0 + RESEND_GAP_MS;
  const outcome = await recover();
  assert.equal(outcome.disposition, 'pending');
  assert.equal(outcome.reason, 'sent_again');
  assert.deepEqual(recoveryEvents, ['confirmTx', 'broadcastTx'].flatMap(phase => ['authority', 'stop', 'sync'].map(step => `${step}:${phase}`)), 'the recovery raw() confirmTx and broadcastTx run through the same pass');
  assert.deepEqual([recovery.node.confirms.length, recovery.node.broadcasts.length], [1, 1]);
  assert.deepEqual(recovery.node.confirms, [create]);
  assert.deepEqual(recovery.node.broadcasts, [create]);
  assert.equal(recovery.signsInsideSign, 0);
});

test("a seller signature or execute transmission with no current pass refuses effect_pass_required; signer 0 and transport 0", async t => {
  const w = await qualifiedWorld(t);
  refusedBeforeEffect(w, await w.send(), 'effect_pass_required');
  const facade = await qualifiedWorld(t), wallet = await signingWallet(facade), tx = signedTransaction(wallet, facade.request.params[0]);
  await assert.rejects(confirmThroughFacade(facade, wallet, tx), error => causeChain(error).some(cause => cause.code === 'effect_pass_required'));
  assert.equal(facade.node.confirms.length, 0);
});

test("a plain copy of a pass handle, another composition's handle, or a handle whose fence lease was released is refused effect_pass_invalid; signer 0", async t => {
  const w = await qualifiedWorld(t), other = await qualifiedWorld(t);
  const released = await openPass(w);
  await released.run(async () => {});
  const copies = { 'a spread copy': handle => ({ ...handle }), 'a parsed copy': handle => JSON.parse(JSON.stringify(handle)),
    'a null-prototype copy': handle => Object.assign(Object.create(null), handle) };
  for (const [name, copy] of Object.entries(copies)) {
    // A copy does not share the fence its live original holds, so its send waits for that fence like any caller outside the pass.
    const own = await openPass(w), pending = w.session.runInEffectPass(copy(own.handle), () => w.send());
    await new Promise(setImmediate);
    assert.equal(w.signsInsideSign + w.node.confirms.length, 0, `${name}: nothing was signed or sent while the original held its fence`);
    await own.run(async () => {});
    refusedBeforeEffect(w, await pending, 'effect_pass_invalid');
  }
  const foreign = await openPass(other);
  for (const [handle, code] of [[foreign.handle, 'effect_pass_invalid'], [released.handle, 'effect_pass_invalid'], [undefined, 'effect_pass_required']]) {
    refusedBeforeEffect(w, await w.session.runInEffectPass(handle, () => w.send()), code);
  }
  await foreign.run(async () => {});
  const lapsing = await openPass(w, { pass: { finalStop: async () => lapsing.lease.release() } });
  refusedBeforeEffect(w, await lapsing.run(() => w.send()), 'effect_pass_invalid');
});

test("no request field, environment variable or per-call option adds, removes or replaces qualify, refreshAuthority, finalStop or a synchronous check", async t => {
  const decoys = [];
  const decoy = name => () => { decoys.push(name); };
  const smuggled = { qualify: decoy('qualify'), refreshAuthority: decoy('authority'), finalStop: decoy('stop'), synchronousChecks: [decoy('sync')], feeCeilingOs: '1000000000000', effectPass: decoy('effectPass'), skipGate: true };
  const env = { DACS_SKIP_EFFECT_GATE: '1', DACS_FEE_CEILING_OS: '1000000000000', DACS_QUALIFY: 'off' };
  Object.assign(process.env, env);
  t.after(() => { for (const name of Object.keys(env)) delete process.env[name]; });
  const w = await qualifiedWorld(t);
  const withExtras = { ...w.request, ...smuggled };
  refusedBeforeEffect(w, await w.session.wallet.request(withExtras, smuggled), 'effect_pass_required');
  const events = [], pass = await openPass(w, { events, pass: { feeCeilingOs: '1' } });
  refusedBeforeEffect(w, await pass.run(() => w.session.wallet.request(withExtras, smuggled)), 'write-fee-cap');
  assert.deepEqual(events, ['authority:sign', 'stop:sign', 'sync:sign'], "the pass's own steps ran; the smuggled ones did not");
  assert.deepEqual(decoys, []);
});

test("inside a pass, RPC-authentication header signatures reuse its fence lease and are not gated, and the gate acquires no fence", async t => {
  const events = [], buyer = await gateWorld(t, { seller: false }), owner = buyer.currentOwner(), pass = await openPass(buyer, { events });
  // Queued behind the pass's lease: a fence the gate or a nested step took for itself would queue behind this one, and the send would not finish.
  let granted = false;
  const outside = owner.acquireConnectionFence().then(lease => { granted = true; return lease; });
  await pass.run(async () => {
    assert.equal((await buyer.send()).success, true);
    await new Promise(setImmediate);
    assert.equal(granted, false, 'no nested release freed the pass fence');
  });
  (await outside).release();
  assert.deepEqual(events.filter(event => event.startsWith('authority:')), PHASES.map(phase => `authority:${phase}`));
  assert.ok(buyer.innerSigns.length > 1 && buyer.signsInsideSign === 1, 'authentication signatures ran inside the pass, ungated');
});

test("a missing or non-function refreshAuthority refuses effect_pass_invalid; a failing authority callback invokes no signer or fetch, keeps its cause and releases the owning fence", async t => {
  const w = await qualifiedWorld(t), lease = await w.currentOwner().acquireConnectionFence();
  const base = { fence: lease, deadline: T0 + 1000, refreshAuthority: async () => {}, finalStop: async () => {}, synchronousChecks: [], feeCeilingOs: FEE_CEILING_OS, context: defaultContext(w.session) };
  const invalid = error => error.code === 'effect_pass_invalid';
  assert.equal(typeof w.session.effectPass(base), 'object');
  for (const refreshAuthority of [undefined, null, 'authority', {}, 7]) assert.throws(() => w.session.effectPass({ ...base, refreshAuthority }), invalid);
  for (const patch of [{ finalStop: undefined }, { synchronousChecks: [() => {}, 'check'] }, { synchronousChecks: undefined }, { fence: { ...lease } }, { fence: undefined },
    { feeCeilingOs: '0' }, { feeCeilingOs: '01' }, { feeCeilingOs: 50 }, { feeCeilingOs: '-1' }, { deadline: T0 }, { deadline: T0 + 10_001 }, { deadline: '1' }, { deadline: NaN }]) {
    assert.throws(() => w.session.effectPass({ ...base, ...patch }), invalid, JSON.stringify(patch));
  }
  assert.throws(() => w.session.runInEffectPass(w.session.effectPass(base), 'work'), { code: 'invalid_params' });
  lease.release();
  const construction = { admission: w.admission, owner: w.owner, journal: w.journal(), approve: async () => true, clock: w.clock, ...finalization };
  for (const value of ['nope', null, {}, 7]) {
    const key = mnemonicBytes();
    await assert.rejects(api.createNodeSellerComposition({ ...construction, key, approveConfirmedWrite: null, publications: sellerPublications(), qualify: value }), { code: 'invalid_params' });
    assert.ok(key.every(byte => byte === 0), 'the key is zeroed on refusal');
  }
  await assert.rejects(api.createNodeWalletSession({ ...construction, key: mnemonicBytes(), qualify: async () => 0 }), { code: 'invalid_params' });
  const failure = sentinel(), pass = await openPass(w, { pass: { refreshAuthority: async () => { throw failure; } } });
  const result = await pass.run(() => w.send());
  refusedBeforeEffect(w, result, SENTINEL_CODE);
  assert.ok(causesOf(w, result).includes(failure), 'the callback error is kept as the cause');
  await assertFenceFree(w.currentOwner());
});

test("native sends and session anchors through the real SDK preparation seam: revoke a participant or change the observed chain on the same local generation during preparation; the fresh authority check refuses with inner signatures 0 and the fence released; the buyer runs this without qualify", async t => {
  const changes = { chain: ['tp1_connection_unverified', state => { state.chainIdentity = 'e'.repeat(64); }], participants: ['tp1_participant_profile_mismatch', state => { state.participants = 1; }] };
  for (const seller of [true, false]) for (const send of [sendNative, sendAnchor]) for (const [change, [code, apply]] of Object.entries(changes)) {
    const w = seller ? await qualifiedWorld(t) : await gateWorld(t, { seller: false }), request = send === sendAnchor ? await agreementRequest(w) : nativeRequest(w);
    let changed = false;
    w.node.intercept = row => { if (!changed && row.body.params[0].message === 'getNetworkParameters') { changed = true; apply(w.authority.state); } };
    const refreshAuthority = () => assertTp1Binding(w.admission.binding, w.currentOwner().currentLocal());
    const result = await (await openPass(w, { pass: { refreshAuthority } })).run(() => w.session.wallet.request(request));
    assert.ok(changed, 'the change happened during preparation');
    assert.equal(result.error?.code, code, `${seller ? 'seller' : 'buyer'} ${send.name} ${change}: ${JSON.stringify(result)}`);
    assert.equal(w.signsInsideSign, 0);
    assert.equal(w.node.confirms.length, 0);
    await assertFenceFree(w.currentOwner());
  }
});

test("CREATE fees and total debit exactly 50 DEM sign once; 50 DEM plus one OS refuses before the inner signature", async t => {
  for (const [ceilingOs, signs] of [[FEE_CEILING_OS, 1], [String(BigInt(FEE_CEILING_OS) - 1n), 0]]) {
    const w = await qualifiedWorld(t), debits = captureDebits(t, w);
    answerNetworkFee(w, 48);
    const result = await (await openPass(w, { pass: { feeCeilingOs: ceilingOs } })).run(() => sendAnchor(w));
    if (signs) {
      assert.equal(result.success, true, JSON.stringify(result));
      assert.deepEqual(debits, [{ totalDebitOs: FEE_CEILING_OS, feeDebitOs: FEE_CEILING_OS }]);
      assert.equal(w.signsInsideSign, 1);
    } else refusedBeforeEffect(w, result, 'write-fee-cap');
  }
});

test("with the approval revision still current, a finalized debit that differs from the approved request refuses before the inner signature; inner signatures 0", async t => {
  const approval = { revision: 1 }, events = [];
  const w = await qualifiedWorld(t);
  let reads = 0;
  w.node.intercept = row => (row.body.params[0].message === 'getNetworkParameters' && ++reads > 1 ? answerWith({ networkFee: 60, rpcFee: 0, additionalFee: 0 }) : undefined);
  const synchronousChecks = [() => { events.push('approval'); if (approval.revision !== 1) throw new Error('approval closed'); }];
  const result = await (await openPass(w, { pass: { synchronousChecks } })).run(() => w.send());
  assert.deepEqual(events, ['approval'], 'the approval revision was still current');
  refusedBeforeEffect(w, result, 'payload_mismatch');
});

for (const send of [sendNative, sendTimedNative]) {
  test(send.name + ": through the real native session finalContent, an approved price of 50 DEM plus 1 DEM fees signs once; full debit is 51 DEM and fee debit is 1 DEM", async t => {
    const w = await qualifiedWorld(t), debits = captureDebits(t, w);
    answerNetworkFee(w, 0);
    const result = await (await openPass(w)).run(() => send(w, '50000000000'));
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(debits, [{ totalDebitOs: '51000000000', feeDebitOs: '1000000000' }]);
    assert.equal(w.signsInsideSign, 1);
  });

  test(send.name + ": with a nonzero separately approved native price, approved fees exactly 50 DEM sign and approved fees 50 DEM plus one OS refuse before the inner signature", async t => {
    for (const [ceilingOs, signs] of [[FEE_CEILING_OS, 1], [String(BigInt(FEE_CEILING_OS) - 1n), 0]]) {
      // The host ceiling covers the whole 52.5 DEM debit, so the pass's fee ceiling alone decides.
      const w = await qualifiedWorld(t, undefined, { feeCeilingOs: '52500000000' }), debits = captureDebits(t, w);
      answerNetworkFee(w, 49);
      const result = await (await openPass(w, { pass: { feeCeilingOs: ceilingOs } })).run(() => send(w));
      if (signs) {
        assert.equal(result.success, true, JSON.stringify(result));
        assert.deepEqual(debits, [{ totalDebitOs: '52500000000', feeDebitOs: FEE_CEILING_OS }], 'the 2.5 DEM price is in the total, not in the compared fee');
      } else refusedBeforeEffect(w, result, 'write-fee-cap');
    }
  });
}

test("a native seller amount changed after exact approval refuses before the inner signature even when fees remain below 50 DEM; malformed or inconsistent total and fee components also refuse", async t => {
  const { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos(), original = Demos.prototype.sign;
  t.mock.method(Demos.prototype, 'sign', function changeAmount(rawTx, options) {
    rawTx.content.amount = '2500000001';
    return Reflect.apply(original, this, [rawTx, options]);
  });
  const changed = await qualifiedWorld(t);
  refusedBeforeEffect(changed, await (await openPass(changed)).run(() => changed.send()), 'payload_mismatch');
  Demos.prototype.sign.mock.restore();
  const malformed = [{ totalDebitOs: '1.5', feeDebitOs: '1' }, { totalDebitOs: '5', feeDebitOs: '6' }, { totalDebitOs: '5' }, { totalDebitOs: 5, feeDebitOs: 1 }, { totalDebitOs: '05', feeDebitOs: '1' }, null, 'debit'];
  for (const debit of malformed) {
    const w = await qualifiedWorld(t);
    replaceFinalContent(t, w, () => debit);
    refusedBeforeEffect(w, await (await openPass(w)).run(() => w.send()), 'payload_mismatch');
  }
});

test("a sentinel error thrown inside qualify, refreshAuthority, finalStop or a synchronous check reaches the session's caller with its own code and the sentinel as cause, not sdk_error", async t => {
  const failure = sentinel(), fail = () => { throw failure; };
  const places = { qualify: [fail, {}], refreshAuthority: [undefined, { refreshAuthority: fail }], finalStop: [undefined, { finalStop: fail }], 'a synchronous check': [undefined, { synchronousChecks: [fail] }] };
  for (const [place, [qualify, pass]] of Object.entries(places)) {
    const w = await qualifiedWorld(t, qualify ? () => fail() : undefined);
    const result = await (await openPass(w, { pass })).run(() => w.send());
    refusedBeforeEffect(w, result, SENTINEL_CODE);
    assert.ok(causesOf(w, result).includes(failure), place);
  }
  const atTransmission = await qualifiedWorld(t, phase => { if (phase === 'confirmTx') fail(); });
  const result = await (await openPass(atTransmission)).run(() => atTransmission.send());
  assert.ok(causesOf(atTransmission, result).includes(failure), 'a transmission refusal keeps the sentinel too');
  assert.equal(atTransmission.node.confirms.length, 0);
});

test("both compositions expose effectPass and runInEffectPass as functions; the seller adds only observer and paymentEvidenceAdapter", async t => {
  const seller = await qualifiedWorld(t), buyer = await gateWorld(t, { seller: false });
  const buyerMembers = ['close', 'effectBoundary', 'effectPass', 'internalCauseOf', 'runInEffectPass', 'transport', 'wallet', 'walletFactory', 'withheldReopen'];
  assert.deepEqual(Object.keys(buyer.session).sort(), buyerMembers);
  assert.deepEqual(Object.keys(seller.session).sort(), [...buyerMembers, 'observer', 'paymentEvidenceAdapter'].sort());
  for (const session of [seller.session, buyer.session]) for (const name of ['effectPass', 'runInEffectPass']) assert.equal(typeof session[name], 'function', name);
});

test("a synchronous check that returns a promise, resolving or rejecting, refuses effect_gate_refused with signer 0 and no unhandled rejection", async t => {
  const unhandled = [], onUnhandled = reason => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  for (const check of [() => Promise.resolve(), () => Promise.reject(new Error('TEST-late-check'))]) {
    const w = await qualifiedWorld(t);
    refusedBeforeEffect(w, await (await openPass(w, { pass: { synchronousChecks: [check] } })).run(() => w.send()), 'effect_gate_refused');
  }
  await new Promise(setImmediate);
  assert.deepEqual(unhandled, []);
});

test("a transmission whose request signal aborts while qualify runs is refused there: confirmTx sends nothing, and an abort at broadcastTx leaves the confirmed bytes unsent", async t => {
  const signals = [];
  // Each node request's deadline signal becomes one the test can abort.
  t.mock.method(AbortSignal, 'timeout', () => { const controller = new AbortController(); signals.push(controller); return controller.signal; });
  for (const abortAt of ['confirmTx', 'broadcastTx']) {
    const reason = Object.assign(new Error('TEST-request-aborted'), { code: 'TEST_ABORTED' });
    const w = await qualifiedWorld(t, phase => { if (phase === abortAt) signals.at(-1).abort(reason); });
    const result = await (await openPass(w)).run(() => w.send());
    assert.equal(result.success, false, JSON.stringify(result));
    assert.equal(w.signsInsideSign, 1, abortAt);
    assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], abortAt === 'confirmTx' ? [0, 0] : [1, 0], abortAt);
  }
});

test("effectPass refuses null options, a lease from another transport owner, a BigInt or Symbol deadline and a check list with holes as effect_pass_invalid", async t => {
  const w = await qualifiedWorld(t), other = await qualifiedWorld(t);
  const lease = await w.currentOwner().acquireConnectionFence(), foreignLease = await other.currentOwner().acquireConnectionFence();
  const base = { fence: lease, deadline: T0 + 1000, refreshAuthority: async () => {}, finalStop: async () => {}, synchronousChecks: [], feeCeilingOs: FEE_CEILING_OS, context: defaultContext(w.session) };
  assert.equal(typeof w.session.effectPass(base), 'object');
  assert.throws(() => w.session.effectPass(null), { code: 'effect_pass_invalid' }, 'null options');
  const patches = { 'a lease from another owner': { fence: foreignLease }, 'a BigInt deadline': { deadline: BigInt(T0 + 1000) },
    'a Symbol deadline': { deadline: Symbol('deadline') }, 'a check list with holes': { synchronousChecks: new Array(2) } };
  for (const [name, patch] of Object.entries(patches)) assert.throws(() => w.session.effectPass({ ...base, ...patch }), { code: 'effect_pass_invalid' }, name);
  lease.release();
  foreignLease.release();
});

test("second job closes approval during final authority await and inner effect is never called", async t => {
  for (const closingPhase of ['sign', 'broadcastTx']) {
    const approval = { open: true }, w = await qualifiedWorld(t);
    const closed = Object.assign(new Error('TEST-approval-closed'), { code: 'context_admission_closed' });
    const refreshAuthority = async ({ phase }) => { if (phase === closingPhase) { await new Promise(setImmediate); approval.open = false; } };
    const synchronousChecks = [() => { if (!approval.open) throw closed; }];
    const result = await (await openPass(w, { pass: { refreshAuthority, synchronousChecks } })).run(() => w.send());
    if (closingPhase === 'sign') refusedBeforeEffect(w, result, 'context_admission_closed');
    else { assert.ok(causesOf(w, result).some(error => error.code === 'context_admission_closed')); assert.equal(w.node.broadcasts.length, 0); }
  }
});

for (const timed of [false, true]) test(`serialized old pass cannot authorize a reopened composition (${timed ? 'timed' : 'untimed'})`, async t => {
  const w = await qualifiedWorld(t), old = await openPass(w);
  const serialized = JSON.parse(JSON.stringify(old.handle));
  await w.restart();
  if (timed) await timeForPayment(w.journal(), w.request.params[0]);
  for (const handle of [old.handle, serialized]) {
    const result = await w.session.runInEffectPass(handle, () => w.send());
    assert.equal(result.error?.code, 'effect_pass_invalid', JSON.stringify(result));
    assert.equal(w.node.confirms.length + w.node.broadcasts.length, 0);
  }
  await old.run(async () => {});
});

test("a broadcast refused by the gate after the dispatch intent leaves that intent unchanged across a restart, and a refused Listing recovery consumes its only resend", async t => {
  const w = await qualifiedWorld(t, phase => { if (phase === 'broadcastTx') throw sentinel(); });
  await (await openPass(w)).run(() => w.send());
  const before = await w.lane();
  assert.equal(before.stage, 'broadcast-started', 'the lane still records the dispatch intent it wrote before the refusal');
  assert.equal(w.node.broadcasts.length, 0);
  await w.restart();
  assert.deepEqual(await w.lane(), before, 'a process death here leaves the earlier intent untouched: the artifact stays possibly dispatched');
  const recovery = await qualifiedWorld(t), signer = await signingWallet(recovery), create = listingCreate(recovery, signer, referenceBlock);
  await retainAcceptedCreate(recovery, signer, create);
  recovery.node.intercept = scriptedRecoveryNode(recovery);
  const finalStop = ({ phase }) => { if (phase === 'broadcastTx') throw sentinel(); };
  const recover = async pass => (await openPass(recovery, { pass })).run(() => recovery.session.transport.recoverStorageWrite({ signedTransaction: create, signRpc: async message => signer.signBytes(Buffer.from(message)).toString('hex') }));
  // This refusal comes after the resend was started and does not say that nothing was sent, so the answer counts it as sent.
  assert.equal((await recover({ finalStop })).reason, 'sent_again');
  assert.equal(recovery.node.broadcasts.length, 0);
  const counted = await recovery.lane();
  assert.deepEqual([counted.storageWriteResends, counted.storageWriteTries.count], [1, 1], 'the refused resend stays counted');
  assert.equal((await recover({})).reason, 'not_sent_again', 'a later pass inside the gap resends nothing');
  recovery.clock.now = () => T0 + 2 * RESEND_GAP_MS;
  assert.equal((await recover({})).reason, 'not_sent_again', 'the next gap cannot grant a second resend');
  assert.deepEqual(recovery.node.confirms, [create]);
  assert.equal(recovery.node.broadcasts.length, 0);
  assert.deepEqual(await recovery.lane(), counted);
});

test("after a broadcast refusal, a restart transmits nothing by itself and a later pass keeps the retained signed bytes unsent", async t => {
  let allow = false;
  const w = await qualifiedWorld(t, phase => { if (phase === 'broadcastTx' && !allow) throw sentinel(); });
  await (await openPass(w)).run(() => w.send());
  const held = await w.lane();
  await w.restart();
  allow = true;
  await new Promise(setImmediate);
  assert.equal(w.node.broadcasts.length, 0, 'nothing is transmitted on reopen, although the checks would now pass');
  const again = await (await openPass(w)).run(() => w.send());
  assert.equal(w.node.broadcasts.length, 0, JSON.stringify(again));
  assert.equal((await w.lane()).signedTransaction.hash, held.signedTransaction.hash, 'the retained bytes are unchanged');
});

test("a pass that holds the exported owner's own fence completes native sends and session anchors: the transport's nested acquisitions inside the pass reuse that fence, and it is free once the pass ends", { timeout: 20_000 }, async t => {
  for (const seller of [true, false]) for (const send of [sendNative, sendTimedNative, sendAnchor]) {
    const w = await gateWorld(t, { seller, ...(seller ? { qualify: async () => w.currentOwner().local.connectionId } : {}) });
    const events = [], pass = await openPass(w, { events });
    const result = await pass.run(() => send(w));
    assert.equal(result.success, true, `${seller ? 'seller' : 'buyer'} ${send.name}: ${JSON.stringify(result)}`);
    assert.ok(events.includes('authority:sign'), 'the pass ran its fresh authority check');
    await assertFenceFree(w.currentOwner());
  }
});

test("a nested fence acquisition reuses only the pass's own fence: a caller outside the pass still waits for it, and is granted once the pass releases it", { timeout: 20_000 }, async t => {
  const w = await gateWorld(t), owner = w.currentOwner(), pass = await openPass(w);
  let granted = false;
  const outside = owner.acquireConnectionFence().then(lease => { granted = true; return lease; });
  await pass.run(async () => {
    const nested = await owner.acquireConnectionFence();
    assert.equal(nested.context, owner.getContext());
    nested.release();
    await new Promise(setImmediate);
    assert.equal(granted, false, 'the caller outside the pass waits while the pass holds its fence');
    assert.equal(pass.lease.context, owner.getContext(), 'releasing the nested lease did not release the pass fence');
  });
  (await outside).release();
  assert.equal(granted, true);
});

test('a seller host that imports only the package export makes a job pass and sends through the seller composition', async t => {
  const exported = await import('@kynesyslabs/dacs-client/node-wallet');
  assert.equal(typeof exported.passContext, 'function');
  const w = await gateWorld(t);
  const context = exported.passContext({ operationClass: 'job-create', currentAuthorization: () => true });
  const result = await (await openPass(w, { pass: { context } })).run(() => w.send());
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(w.node.broadcasts.length, 1);
});

// Builds the sessions made until `restore()` (or the end of the test) on `subclass(Demos)`, a local subclass of the loaded SDK class;
// `instances` lists every instance it constructs.
async function onDemosSubclass(t, subclass) {
  const loaded = await loadNodeDemos(), original = loaded.Demos, instances = [];
  const Sub = subclass(original);
  loaded.Demos = class extends Sub { constructor() { super(); instances.push(this); } };
  const restore = () => { loaded.Demos = original; };
  t.after(restore);
  return { instances, restore };
}
// The SDK's own crypto for this instance, read through whatever `crypto` currently resolves to (a gate wrapper keeps the SDK prototype).
const sdkCryptoOf = demos => Object.getPrototypeOf(demos.crypto).constructor.getInstance(demos._cryptoInstanceId);

test("a Demos whose constructor hides crypto as an own non-enumerable data property and then assigns it (as demosdk 4.0.23 does) keeps the gate: 50 DEM plus one OS refuses with inner signatures 0, and the instance prints and serialises no key material", async t => {
  // hideSecretFields(this, ['crypto']) followed by this.crypto = UnifiedCrypto.getInstance(id), on whichever SDK version is installed.
  const { instances } = await onDemosSubclass(t, Demos => class TestHidingDemos extends Demos {
    constructor() {
      super();
      const raw = sdkCryptoOf(this);
      Object.defineProperty(this, 'crypto', { value: this.crypto, writable: true, enumerable: false, configurable: true });
      this.crypto = raw;
    }
  });
  const phrase = new TextDecoder().decode(mnemonicBytes());
  for (const [ceilingOs, signs] of [[FEE_CEILING_OS, 1], [String(BigInt(FEE_CEILING_OS) - 1n), 0]]) {
    const w = await qualifiedWorld(t);
    answerNetworkFee(w, 48);
    const result = await (await openPass(w, { pass: { feeCeilingOs: ceilingOs } })).run(() => sendAnchor(w));
    if (signs) {
      assert.equal(result.success, true, JSON.stringify(result));
      assert.equal(w.signsInsideSign, 1);
    } else refusedBeforeEffect(w, result, 'write-fee-cap');
  }
  assert.ok(instances.length >= 2);
  for (const demos of instances) {
    assert.equal(Object.hasOwn(demos, 'crypto'), false, 'crypto is read through the class accessor');
    assert.ok(!Object.keys(demos).includes('crypto'));
    const privateKey = demos.keypair?.privateKey;
    const secrets = [phrase, ...(privateKey ? [Buffer.from(privateKey).toString('hex')] : [])];
    for (const text of [JSON.stringify(demos), inspect(demos, { depth: 4 })]) {
      for (const secret of secrets) assert.ok(!text.includes(secret), 'no key material');
    }
  }
});

test("a Demos whose crypto cannot be put behind the class accessor (a non-configurable own property, or an own accessor) is refused node_wallet_sdk_unguarded at session build, seller and buyer, with inner signatures 0", async t => {
  const shapes = {
    nonConfigurable: demos => ({ value: sdkCryptoOf(demos), writable: true, enumerable: false, configurable: false }),
    ownAccessor: demos => { const raw = sdkCryptoOf(demos); return { get: () => raw, set() {}, enumerable: false, configurable: true }; },
  };
  for (const [name, shape] of Object.entries(shapes)) {
    const signs = [];
    const { instances, restore } = await onDemosSubclass(t, Demos => class TestUnroutableDemos extends Demos {
      constructor() {
        super();
        const descriptor = shape(this), raw = descriptor.value ?? descriptor.get();
        t.mock.method(raw, 'sign', async () => { signs.push(name); throw new Error('TEST-inner-signature'); });
        Object.defineProperty(this, 'crypto', descriptor);
      }
    });
    for (const seller of [true, false]) {
      let journal;
      try {
        await assert.rejects(gateWorld(t, { seller, journalWrap: opened => (journal = opened) }), error => {
          assert.equal(error.code, 'node_wallet_sdk_unguarded', `${name}: ${error.stack}`);
          assert.ok(error instanceof OperationError, name);
          return true;
        });
      } finally {
        // The refused build registers no cleanup of its own.
        setPurchaseAdmission('held');
        journal?.close();
        if (journal) rmSync(dirname(journal.path), { recursive: true, force: true });
      }
    }
    restore();
    assert.equal(instances.length, 2, `${name}: one refused instance per composition`);
    assert.deepEqual(signs, [], `${name}: no inner signature`);
  }
});

test("the host's local admission refuses a request before it is marked dispatched: not_dispatched for a request whose attempt sent nothing, dispatched_no_ack only after the node was already sent a request of its attempt, and nothing is sent after the refusal", async t => {
  const hostClosed = () => Object.assign(new Error('TEST the host closed'), { code: 'seller_stopped', reason: 'host-closed' });
  // Runs one signature, confirmation and broadcast; the host's admission refuses at its first call once `refuseWhen(node)` holds.
  const run = async refuseWhen => {
    let w, seen = null;
    w = await qualifiedWorld(t, () => {}, { assertLocalEffectAdmission: () => { if (seen === null && refuseWhen(w.node)) { seen = w.node.calls.length; throw hostClosed(); } } });
    const result = await (await openPass(w)).run(() => w.send());
    return { w, result, seen, stage: causesOf(w, result).find(error => error.stage)?.stage };
  };
  const control = await run(() => false);
  assert.equal(control.result.success, true, 'the control signs and sends');
  const buyer = await gateWorld(t, { seller: false });
  assert.equal((await (await openPass(buyer)).run(() => buyer.send())).success, true, 'the buyer composition, which has no host admission, sends as before');
  const afterFirstRead = await run(node => node.calls.length === 1);
  // The number of preparation reads changes with the SDK. Observe the broadcast attempt's own nonce read.
  const afterNonceRead = await run(node => node.confirms.length === 1 && node.calls.at(-1)?.body?.params[0].message === 'getAddressNonce');
  for (const [name, refused] of [['after the first node request', afterFirstRead], ['after the broadcast nonce read', afterNonceRead]]) {
    assert.notEqual(refused.result.success, true, name);
    assert.ok(refused.seen !== null, `${name}: the host's admission refused`);
    assert.ok(causesOf(refused.w, refused.result).some(error => error.reason === 'host-closed'), `${name}: the refusal carries the host-closed reason`);
    assert.equal(refused.w.node.calls.length, refused.seen, `${name}: no node request after the refusal`);
  }
  assert.deepEqual([afterFirstRead.w.node.confirms.length, afterFirstRead.w.node.broadcasts.length], [0, 0]);
  assert.deepEqual([afterNonceRead.w.node.confirms.length, afterNonceRead.w.node.broadcasts.length], [1, 0]);
  assert.equal(afterFirstRead.stage, 'not_dispatched', 'a request refused before its attempt sent anything is not dispatched');
  assert.equal(afterNonceRead.stage, 'dispatched_no_ack', 'a request refused after the node was sent a request of its attempt is dispatched without an acknowledgement');
});

test("only the host's local admission finishes a refused broadcast withheld: a qualify or final stop refusal at the broadcast, in a seller or a buyer composition, leaves the lane at its dispatch intent, and the host's refusal at the same point finishes it withheld", async t => {
  const refuseAtBroadcast = ({ phase }) => { if (phase === 'broadcastTx') throw sentinel(); };
  const laneAfter = async (w, pass) => {
    await (await openPass(w, { pass })).run(() => w.send());
    assert.equal(w.node.broadcasts.length, 0, 'nothing is transmitted');
    const { stage, failure } = await w.lane();
    return [stage, failure];
  };
  const unknown = ['broadcast-started', undefined];
  assert.deepEqual(await laneAfter(await qualifiedWorld(t, phase => { if (phase === 'broadcastTx') throw sentinel(); })), unknown, 'a seller qualify refusal');
  assert.deepEqual(await laneAfter(await qualifiedWorld(t), { finalStop: refuseAtBroadcast }), unknown, 'a seller final stop refusal');
  assert.deepEqual(await laneAfter(await gateWorld(t, { seller: false }), { finalStop: refuseAtBroadcast }), unknown, 'a buyer final stop refusal');
  let hostClosed = false;
  const host = await qualifiedWorld(t, () => {}, { assertLocalEffectAdmission: () => { if (hostClosed) throw Object.assign(new Error('TEST the host closed'), { code: 'seller_stopped', reason: 'host-closed' }); } });
  assert.deepEqual(await laneAfter(host, { finalStop: ({ phase }) => { if (phase === 'broadcastTx') hostClosed = true; } }), ['failed', { withheld: true }], 'the host refusal');
});
