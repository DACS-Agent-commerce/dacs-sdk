import { nodeDrop } from '../../../test/helpers/dropped-status.mjs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '@kynesyslabs/dacs/substrate';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { agreementRequest, api, mnemonicBytes, ok, setPurchaseAdmission, T0 } from './helpers/tp1-node-fixture.mjs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';

// Loaded after the admission hook, so everything under test sees the admission double.
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { inPass, openPass, sellerPublications } = await import('./helpers/effect-gate-world.mjs');
const { adapterWorld, assertNothingSent, evidenceInput, RECORD_KEY_PREFIX, recordOf, releasedIds, replayWorld, responseOf, signerOf, successfulConfirmation } = await import('./helpers/payment-evidence-adapter-world.mjs');
const { confirmThroughFacade, sha, signedTransaction, signingWallet } = await import('./helpers/seller-facade-confirm.mjs');
const { causeChain } = await import('./helpers/node-wallet-signing-spy.mjs');
const { recordingApproval } = await import('./helpers/payment-evidence-approval-double.mjs');
const { installNoEgress } = await import('./helpers/no-egress.mjs');
const { rpcEnvelope, storageWriteConfirmationMatches } = await import('../src/devnet-demo/storage-write-recovery.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { loadNodeDemos } = await import('../src/wallet/node-demos-loading.mjs');
const { createSignerReservations, signerReservationKey } = await import('../src/wallet/signer-reservation.mjs');
const { passContext, runInPassContext } = await import('../src/wallet/pass-context.mjs');
const { spawnJournalChild } = await import('./helpers/journal-child-process.mjs');

// The kit journal refuses every send while the kit's operation guard is off. This test-only loader hook admits it in this process, so it is
// registered before the journal module is loaded.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../../dacs-seller/src/dacs/payment-evidence-wallet-journal.mjs');

const egress = installNoEgress();
test.after(() => egress.restore());

const FIRST_NONCE = 1;
// Network fee 1 DEM, RPC fee 0, one DEM of gas and one DEM of storage fee for a small artifact.
const FULL_DEBIT_OS = '3000000000';
const answerWith = value => new Response(JSON.stringify(ok(value)), { headers: { 'content-type': 'application/json' } });

const signIn = (w, input, options) => inPass(w, () => w.adapter.signCreate(input, options));
const sdkMessage = (w, message, respond) => { w.node.intercept = row => (row.body?.params[0].message === message ? respond(row) : undefined); };
const codes = error => causeChain(error).map(link => link.code);
const settle = () => new Promise(resolve => setImmediate(resolve));
// A reservation instance over the world's journal, standing for a process that wrote its records and then died.
const deadProcess = w => createSignerReservations({ journal: w.journal(), pins: TP1_APPROVED_IDENTITY_RECORD,
  openApproval: requestText => w.approval.open(requestText), settleApproval: (ledgerId, outcome, reason, requestText) => w.approval.settle({ ledgerId, requestText }, outcome, reason) });

test("a plain signCreate in the default seller composition stores and returns one signed projection that passes the kit journal's projection rules", async t => {
  const w = await adapterWorld(t), dir = mkdtempSync(join(tmpdir(), 'payment-evidence-adapter-')), input = evidenceInput(w);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent = [], returned = [], journal = createPaymentEvidenceWalletJournal({ path: join(dir, 'journal.sqlite'),
    signCreate: async (asked, options) => { const result = await signIn(w, asked, options); returned.push(result); return result; },
    broadcast: async ({ signedTransaction }) => { sent.push(signedTransaction); }, readAccountNonce: async () => 0, readTransactionState: async () => 'pending' });
  t.after(() => journal.close());
  await journal.anchorEvidence(input);
  const kept = await journal.readSignedProjection({ logicalAddress: input.logicalAddress }), stored = (await recordOf(w)).active.signed;
  assert.deepEqual(Object.keys(kept).sort(), ['content', 'hash', 'signature'], 'the journal kept exactly the public signed projection');
  assert.deepEqual(returned[0], { signedTransaction: stored.projectionText, txHash: stored.txHash, nonce: FIRST_NONCE }, 'the returned bytes are the stored bytes');
  assert.equal(sent.length, 1); assert.deepEqual(JSON.parse(sent[0]), kept, 'the journal broadcast the bytes signCreate returned');
  assert.equal(w.signsInsideSign, 1); assertNothingSent(w);
});

test("stored signed bytes come back for the same input with no signature or write, also after a restart; a changed input is refused signer_lane_busy and changes nothing", async t => {
  const w = await adapterWorld(t), input = evidenceInput(w);
  const first = await signIn(w, input), stored = await recordOf(w), signaturesBefore = w.innerSigns.length, prepared = w.approval.prepared.length;
  assert.deepEqual(await signIn(w, input), first, 'the same input returns the stored bytes');
  assert.deepEqual(await recordOf(w), stored, 'no write: the revision is unchanged');
  await assert.rejects(signIn(w, { ...input, artifact: { TEST: 'changed-evidence' } }), { code: 'signer_lane_busy' });
  assert.deepEqual(await recordOf(w), stored, 'a changed input retires nothing');
  await w.restart();
  assert.deepEqual(await recordOf(w), stored, 'recovery keeps signed bytes');
  assert.deepEqual(await signIn(w, input), first, 'after a restart the same input returns the stored bytes');
  assert.equal(w.innerSigns.length, signaturesBefore, 'no second inner signature');
  assert.equal(w.approval.prepared.length, prepared, 'no second preparation'); assert.deepEqual(releasedIds(w), []);
  assertNothingSent(w);
});

test("signed bytes that were never sent hold the signer for every other input, also after a restart, because only an execution of the stored bytes frees signed bytes; the same input is the way out", async t => {
  const w = await adapterWorld(t), input = evidenceInput(w);
  const first = await signIn(w, input), stored = await recordOf(w), signaturesBefore = w.innerSigns.length;
  const otherAddress = evidenceInput(w, 'b'), changedEvidence = { ...input, artifact: { TEST: 'changed-evidence' } };
  for (const phase of ['before the restart', 'after the restart']) {
    for (const [name, other] of [['another evidence address', otherAddress], ['changed evidence at the same address', changedEvidence]]) {
      await assert.rejects(signIn(w, other), { code: 'signer_lane_busy' }, `${name} ${phase}`);
    }
    assert.deepEqual(await recordOf(w), stored, `${phase}: nothing is retired or rewritten`);
    if (phase === 'before the restart') await w.restart();
  }
  assert.deepEqual(await signIn(w, input), first, 'the same input still returns the stored bytes for the journal to send');
  assert.equal(w.innerSigns.length, signaturesBefore, 'no second inner signature'); assert.deepEqual(releasedIds(w), []);
  assertNothingSent(w);
});

test("every unsigned exit retires the reservation, keeps the floor and releases a bound authorization once; a different evidence address then signs at the same nonce", async t => {
  const w = await adapterWorld(t), input = evidenceInput(w);
  let late;
  const unsignedExits = {
    'approval refusal': { arrange: () => w.approval.script.push('refuse'), code: 'user_rejected' },
    'approval throw': { arrange: () => w.approval.script.push('throw'), code: 'approval_required', cause: /TEST-approval-failed/ },
    'approval answer for other bytes': { arrange: () => w.approval.script.push('other-text'), code: 'approval_mismatch' },
    'approval mutating its request': { arrange: () => w.approval.script.push('mutate'), code: 'approval_mismatch' },
    'fee read failure': { arrange: () => sdkMessage(w, 'getNetworkParameters', () => { throw new Error('TEST-fee-read-failed'); }), cause: /TEST-fee-read-failed/ },
    'fork read failure': { arrange: () => sdkMessage(w, 'getNetworkInfo', () => { throw new Error('TEST-fork-read-failed'); }), cause: /TEST-fork-read-failed/ },
    'gate refusal': { arrange: () => {}, run: () => w.adapter.signCreate(input), code: 'effect_pass_required' },
    'signer failure': { arrange: () => w.nodeDemosPrototype.sign.mock.mockImplementationOnce(async () => { throw new Error('TEST-signer-failed'); }), cause: /TEST-signer-failed/ },
    'abort before the approval request is stored': { arrange: () => { const stop = new AbortController(); w.stop = stop; sdkMessage(w, 'getNetworkInfo', () => { stop.abort(new Error('TEST-abort')); }); }, cause: /TEST-abort/ },
    'abort during the inner signature': { arrange: () => { const stop = new AbortController(); w.stop = stop;
      w.nodeDemosPrototype.sign.mock.mockImplementationOnce(() => { stop.abort(new Error('TEST-deadline')); return new Promise(resolve => { late = resolve; }); }); }, cause: /TEST-deadline/ },
  };
  for (const [name, exit] of Object.entries(unsignedExits)) {
    w.node.intercept = null; w.stop = undefined;
    exit.arrange();
    const settledBefore = w.approval.settlements.length, preparedBefore = w.approval.entries.length;
    const error = await (exit.run ?? (() => signIn(w, input, { signal: w.stop?.signal })))().then(() => assert.fail(`${name} signed`), caught => caught);
    if (exit.code) assert.ok(codes(error).includes(exit.code), `${name}: ${codes(error)}`);
    if (exit.cause) assert.ok(causeChain(error).some(link => exit.cause.test(link.message)), `${name}: the cause is kept`);
    assert.equal(w.signsInsideSign, 0, `${name}: inner signatures 0`);
    const record = await recordOf(w);
    assert.equal(record.active, null, `${name}: the unsigned reservation is retired`); assert.equal(record.floor, 0, `${name}: the floor is kept`);
    if (w.approval.entries.length > preparedBefore) assert.deepEqual(releasedIds(w).slice(-1), [w.approval.entries.at(-1).ledgerId], `${name}: the authorization is released`);
    else assert.equal(w.approval.settlements.length, settledBefore, `${name}: nothing was prepared, nothing is settled`);
  }
  assert.equal(new Set(releasedIds(w)).size, releasedIds(w).length, 'every authorization is released once');
  w.node.intercept = null;
  const other = await signIn(w, evidenceInput(w, 'b')), afterOther = await w.journal().entries();
  assert.equal(other.nonce, FIRST_NONCE, 'a different evidence address signs at the same nonce');
  late({ hash: 'a'.repeat(64), content: {}, signature: { type: 'ed25519', data: '0'.repeat(128) } }); await settle();
  assert.deepEqual(await w.journal().entries(), afterOther, 'a signature that arrives after the abort changes no record');
  assert.equal(w.signsInsideSign, 1); assertNothingSent(w);
});

test("the approval request is stored before prepare, the returned id before the inner signature, and the signed bytes before signCreate returns", async t => {
  const w = await adapterWorld(t), snapshots = {};
  w.approval.script.push(async () => { snapshots.atPrepare = (await recordOf(w)).active; });
  let signReads = 0;
  sdkMessage(w, 'getNetworkParameters', async () => { if (++signReads === 2) snapshots.atSign = (await recordOf(w)).active; });
  const signed = await signIn(w, evidenceInput(w));
  assert.equal(w.approval.prepared.length, 1, 'prepare is called once');
  const [request] = w.approval.prepared, { requestText } = w.approval.entries[0], content = JSON.parse(signed.signedTransaction).content;
  assert.equal(requestText, JSON.stringify(request), 'the kit compares the exact text unchanged');
  assert.equal(request.content.exactCreate, JSON.stringify(content.data[1]), 'the exact CREATE is shown');
  assert.equal('referenceBlock' in request.content, false, 'the request has no height');
  assert.equal(content.reference_block, 1, 'the signed CREATE has its own');
  assert.deepEqual([request.content.wallet, request.content.nonce, request.content.timestamp, request.content.debit.totalOs], [content.from, signed.nonce, content.timestamp, FULL_DEBIT_OS]);
  assert.deepEqual([snapshots.atPrepare.approvalIntent, snapshots.atPrepare.approvalId], [requestText, null], 'the request text is stored before prepare returns');
  assert.deepEqual([snapshots.atSign.approvalId, snapshots.atSign.signed], ['TEST-ledger-1', null], 'the returned id is bound before signing');
  assert.equal((await recordOf(w)).active.signed.projectionText, signed.signedTransaction, 'the signed bytes are stored');
});

test("an abort while prepare has not settled keeps the reservation as signer_reservation_uncertain; later calls write nothing, and after recovery at a restart the next call signs at the same nonce", async t => {
  const w = await adapterWorld(t), input = evidenceInput(w), stop = new AbortController();
  w.approval.script.push(() => { stop.abort(new Error('TEST-deadline')); return new Promise(() => {}); });
  await assert.rejects(signIn(w, input, { signal: stop.signal }), error => error.code === 'signer_reservation_uncertain' && /TEST-deadline/.test(error.cause?.message));
  const kept = await recordOf(w);
  assert.equal(kept.active.approvalIntent, w.approval.entries[0].requestText, 'the request text is kept'); assert.deepEqual(releasedIds(w), []);
  await assert.rejects(signIn(w, input), { code: 'signer_reservation_uncertain' });
  await assert.rejects(signIn(w, evidenceInput(w, 'b')), { code: 'signer_lane_busy' });
  assert.deepEqual(await recordOf(w), kept, 'later calls write nothing'); assert.equal(w.approval.prepared.length, 1, 'and prepare nothing');
  await w.restart();
  assert.deepEqual(releasedIds(w), ['TEST-ledger-1'], 'recovery finds the late preparation by its exact text and releases it once');
  const signed = await signIn(w, input);
  assert.equal(signed.nonce, FIRST_NONCE); assertNothingSent(w);
});

for (const [expected, reasons] of [
  ['approval_required', ['sign-authorization-open', 'hourly-write-limit', 'hourly-dem-limit', 'operator-fee-budget', 'job-write-limit', 'write-fee-cap']],
  ['user_rejected', ['manual-declined', 'payment-tx', 'request-changed', 'unknown-policy-reason']],
]) {
  test(`a payment evidence policy refusal keeps its cause and reports ${expected}`, async t => {
    const w = await adapterWorld(t), input = evidenceInput(w);
    for (const reason of reasons) {
      const cause = Object.assign(new Error('TEST policy'), { code: 'approval_refused', reason });
      w.approval.script.push(() => { throw cause; });
      await assert.rejects(w.adapter.approveAhead(input), error => error.code === expected && error.cause === cause, reason);
      assert.equal((await recordOf(w)).active, null);
      assert.equal(w.innerSigns.length, 0);
      assertNothingSent(w);
    }
  });
}

test('an ahead approval distinguishes an explicit refusal from a ledger failure', async t => {
  const w = await adapterWorld(t), input = evidenceInput(w);
  for (const [code, expected] of [['approval_refused', 'user_rejected'], ['user_rejected', 'user_rejected'],
    ['operator_closing', 'operator_closing'], ['EIO', 'approval_required']]) {
    const cause = Object.assign(new Error('TEST approval'), { code });
    w.approval.script.push(() => { throw cause; });
    await assert.rejects(w.adapter.approveAhead(input), error => error.code === expected && error.cause === cause);
    assert.equal((await recordOf(w)).active, null);
    assert.equal(w.innerSigns.length, 0);
    assertNothingSent(w);
  }
});

test("a committed preparation whose answer was lost is released by its exact request; a lookup that cannot decide keeps the reservation until recovery", async t => {
  const w = await adapterWorld(t), input = evidenceInput(w);
  w.approval.script.push('commit-then-throw');
  await assert.rejects(signIn(w, input), error => codes(error).includes('approval_required'));
  assert.deepEqual(releasedIds(w), ['TEST-ledger-1']); assert.equal((await recordOf(w)).active, null);
  w.approval.script.push('commit-then-throw'); w.approval.lookupDown = true;
  await assert.rejects(signIn(w, input), { code: 'approval_lookup_refused' });
  assert.equal((await recordOf(w)).active.approvalIntent, w.approval.entries[1].requestText, 'the request text is kept');
  w.approval.lookupDown = false;
  await assert.rejects(signIn(w, input), { code: 'signer_reservation_uncertain' });
  assert.deepEqual(releasedIds(w), ['TEST-ledger-1'], 'nothing is released while the lookup could not decide');
  await w.restart();
  assert.deepEqual(releasedIds(w), ['TEST-ledger-1', 'TEST-ledger-2']);
  assert.equal((await signIn(w, input)).nonce, FIRST_NONCE); assertNothingSent(w);
});

test("a wallet locked during the SDK's fee read inside the signature refuses locked, stores no bytes and releases the approval", async t => {
  const w = await adapterWorld(t); let reads = 0;
  sdkMessage(w, 'getNetworkParameters', () => { if (++reads === 2) w.session.wallet.lock(); });
  await assert.rejects(signIn(w, evidenceInput(w)), error => codes(error).includes('locked'));
  assert.equal(reads, 2, 'the lock happened inside the SDK preparation');
  assert.equal(w.signsInsideSign, 0, 'inner signatures 0');
  assert.equal((await recordOf(w)).active, null); assert.deepEqual(releasedIds(w), ['TEST-ledger-1']);
});

function failingJournal() {
  const faults = { failPut: null, failed: false, getDown: false };
  const wrap = journal => new Proxy(journal, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    if (key === 'put') return (storedKey, storedValue) => {
      if (faults.failPut?.(storedKey, storedValue) && !faults.failed) { faults.failed = true; throw new Error('TEST-put-failed'); }
      return Reflect.apply(value, target, [storedKey, storedValue]);
    };
    if (key === 'get') return storedKey => { if (faults.getDown && faults.failed) throw new Error('TEST-get-down'); return Reflect.apply(value, target, [storedKey]); };
    return value.bind(target);
  } });
  return { faults, wrap };
}

for (const getDown of [false, true]) {
  test(`a failed store of signed bytes holds the key call with ${getDown ? 'unavailable' : 'available'} journal readback`, async t => {
    const { faults, wrap } = failingJournal(), w = await adapterWorld(t, { journalWrap: wrap }), input = evidenceInput(w);
    const storesBytes = (key, value) => key.startsWith(RECORD_KEY_PREFIX) && value?.active?.signed;
    Object.assign(faults, { failPut: storesBytes, failed: false, getDown });
    await assert.rejects(signIn(w, input), error => error.code === 'signer_reservation_uncertain'
      && causeChain(error).some(link => /TEST-put-failed/.test(link.message)));
    Object.assign(faults, { failPut: null, getDown: false });
    const kept = await recordOf(w);
    assert.deepEqual([kept.active.approvalId, kept.active.signed, kept.active.nonce], ['TEST-ledger-1', null, FIRST_NONCE]);
    assert.deepEqual(kept.active.keyCall, { attemptId: kept.active.attemptId, nonce: FIRST_NONCE,
      referenceBlock: kept.active.keyCall.referenceBlock, closing: null });
    assert.ok(Number.isSafeInteger(kept.active.keyCall.referenceBlock) && kept.active.keyCall.referenceBlock >= 0);
    assert.deepEqual(releasedIds(w), []);
    await assert.rejects(signIn(w, input), { code: 'signer_lane_busy' });
    assert.equal(w.signsInsideSign, 1);
    assertNothingSent(w);
    await w.restart();
    assert.deepEqual(await recordOf(w), kept);
    const before = w.signsInsideSign;
    await assert.rejects(signIn(w, input), { code: 'signer_lane_busy' });
    await assert.rejects(signIn(w, evidenceInput(w, 'b')), { code: 'signer_lane_busy' });
    assert.deepEqual(await recordOf(w), kept);
    assert.deepEqual(releasedIds(w), []);
    assert.equal(w.signsInsideSign, before);
    assert.equal(w.approval.prepared.length, 1);
    assertNothingSent(w);
  });
}

test('a malformed block height at the gate signs nothing and releases the approval', async t => {
  const w = await adapterWorld(t);
  // The library reads a good height first, and the gate gets the malformed one.
  for (const height of [-1, 0.5, '1', null]) {
    let reads = 0;
    sdkMessage(w, 'getLastBlockNumber', () => (++reads === 2 ? answerWith(height) : undefined));
    await assert.rejects(signIn(w, evidenceInput(w)), { code: 'upstream_unavailable' }, String(height));
    assert.equal(reads, 2, `${height}: no second try`);
    assert.equal((await recordOf(w)).active, null); assert.equal(releasedIds(w).length, w.approval.prepared.length);
  }
  // Malformed from the first read on: the library refuses it before the gate reads, and the transport a number JSON cannot carry exactly.
  const byLibrary = /the node returned no valid block height/, unsafe = Number.MAX_SAFE_INTEGER + 1;
  for (const height of [-1, 0.5, '1', null, unsafe]) {
    let reads = 0;
    sdkMessage(w, 'getLastBlockNumber', () => { reads += 1; return answerWith(height); });
    await assert.rejects(signIn(w, evidenceInput(w)), height === unsafe ? { code: 'node_wallet_rpc_failed' } : byLibrary, String(height));
    assert.equal(reads, 1, `${height}: no second try`);
    assert.equal((await recordOf(w)).active, null); assert.equal(releasedIds(w).length, w.approval.prepared.length);
  }
  assert.equal(w.innerSigns.length, 0);
  assertNothingSent(w);
});

// Key calls inside `sign`, confirmations and broadcasts.
const countsOf = w => [w.signsInsideSign, w.node.confirms.length, w.node.broadcasts.length];
const NONE = [0, 0, 0], ONE_SEND = [1, 1, 1];
const withOperation = (content, change) => ({ ...content, data: [content.data[0], { ...content.data[1], ...change }] });
const withMetadata = (content, change) => withOperation(content, { metadata: { ...content.data[1].metadata, ...change } });
const changedMembers = {
  to: content => ({ ...content, to: `stor-${'0'.repeat(40)}` }),
  from: content => ({ ...content, from: `0x${'2'.repeat(64)}` }),
  from_ed25519_address: content => ({ ...content, from_ed25519_address: `0x${'2'.repeat(64)}` }),
  amount: content => ({ ...content, amount: '1' }),
  type: content => ({ ...content, type: 'native' }),
  'a stored byte': content => withOperation(content, { data: { ...content.data[1].data, TEST: 'changed' } }),
  'the content hash': content => withMetadata(content, { contentHash: '0'.repeat(64) }),
  'the envelope hash': content => withMetadata(content, { envelopeHash: '0'.repeat(64) }),
  nonce: content => ({ ...content, nonce: content.nonce + 1 }),
  timestamp: content => ({ ...content, timestamp: content.timestamp + 1 }),
  transaction_fee: content => ({ ...content, transaction_fee: { ...content.transaction_fee, network_fee: '2000000000' } }),
  gcr_edits: content => ({ ...content, gcr_edits: [{ ...content.gcr_edits[0], amount: '2000000000' }, ...content.gcr_edits.slice(1)] }),
  network: content => ({ ...content, network: 'TEST-other-network' }),
  chainIdentity: content => ({ ...content, chainIdentity: '0'.repeat(64) }),
  'an extra member': content => ({ ...content, custom_charges: { burn: 1 } }),
  'a missing height': content => Object.fromEntries(Object.entries(content).filter(([name]) => name !== 'reference_block')),
  'a height that is text': content => ({ ...content, reference_block: '1' }),
  'a negative height': content => ({ ...content, reference_block: -1 }),
};
test('the finalized content may differ from the approved one in its height only', async t => {
  const w = await adapterWorld(t), sign = w.nodeDemosPrototype.sign;
  let change = null, planned = null, accepted = null;
  t.mock.method(w.nodeDemosPrototype, 'sign', function signChanged(transaction, options) {
    assert.equal(Object.hasOwn(transaction.content, 'reference_block'), false, 'the library alone gives the height');
    planned = options.finalContent;
    return Reflect.apply(sign, this, [transaction, { ...options, finalContent: content => (accepted = planned(change(content))) }]);
  });
  for (const [name, changed] of Object.entries(changedMembers)) {
    change = content => { const next = changed(content); assert.notDeepEqual(next, content, `${name} changes the content`); return next; };
    await assert.rejects(signIn(w, evidenceInput(w)), { code: 'payload_mismatch' }, name);
    assert.deepEqual([accepted, w.innerSigns.length], [null, 0], name); assertNothingSent(w);
    assert.equal((await recordOf(w)).active, null, name); assert.equal(releasedIds(w).length, w.approval.prepared.length, `${name}: the approval is released`);
  }
  // Another height is no change of what was approved; the gate alone judges it.
  const debit = { totalDebitOs: FULL_DEBIT_OS, feeDebitOs: FULL_DEBIT_OS };
  change = content => {
    for (const height of [0, 2, Number.MAX_SAFE_INTEGER]) assert.deepEqual(planned({ ...content, reference_block: height }), debit, String(height));
    return content;
  };
  await signIn(w, evidenceInput(w));
  assert.deepEqual([accepted, w.innerSigns.length], [debit, 1]);
});

test('the evidence height is compared with the source the library signs with', async t => {
  for (const reportedHeight of [4, 6, 5000]) for (const [version, room10] of [['0.9.8', null], ['1.0.0-rc.33', false], ['1.0.0-rc.33', true]]) {
    const label = `${version}, room 10 ${room10}, reported ${reportedHeight}`, w = await replayWorld(t), input = evidenceInput(w);
    // The node counts its height answers only while a hook is set.
    Object.assign(w.node, { version, room10, reportedHeight, head: 5, afterHeadRead: () => {} });
    const { approval: hold } = await w.adapter.approveAhead(input);
    assert.equal(w.node.headReads, 0, `${label}: no height read before the question`);
    const signed = await signIn(w, input, { approval: hold });
    assert.equal(w.node.headReads, 2, `${label}: the library's read and one of the gate`);
    await broadcastIn(w, signed);
    assert.deepEqual([countsOf(w), w.node.broadcasts[0].content.reference_block], [ONE_SEND, 5], label);
    assert.equal(w.node.headReads, 2, `${label}: a send reads no height`);
  }
});

test('a node with an unknown height rule is refused before anyone is asked', async t => {
  const unknown = [{ version: '1.0.0-rc.34' }, { version: undefined }, { version: '0.9.8', room10: true }, { version: '1.0.0-rc.33', room10: null }];
  for (const rule of unknown) {
    const label = JSON.stringify(rule), w = await adapterWorld(t), input = evidenceInput(w);
    Object.assign(w.node, rule);
    for (const ask of [() => w.adapter.approveAhead(input), () => signIn(w, input)]) {
      await assert.rejects(ask(), { code: 'node_window_unknown' }, label);
      assert.equal((await recordOf(w)).active, null, `${label}: no open reservation`);
    }
    assert.deepEqual([w.approval.prepared, w.approval.settlements, countsOf(w), w.innerSigns.length], [[], [], NONE, 0], label);
    // Known when the question was asked, unknown at the read before the signature.
    Object.assign(w.node, { version: '0.9.8', room10: null });
    const { approval: hold } = await w.adapter.approveAhead(input);
    Object.assign(w.node, rule);
    await assert.rejects(signIn(w, input, { approval: hold }), { code: 'node_window_unknown' }, label);
    assert.deepEqual([countsOf(w), w.innerSigns.length, releasedIds(w), (await recordOf(w)).active], [NONE, 0, ['TEST-ledger-1'], null], label);
  }
});

test('one evidence approval makes one key call even when the library asks twice', async t => {
  const { Demos } = await loadNodeDemos(), sign = Demos.prototype.sign;
  for (const ahead of [false, true]) {
    const w = await adapterWorld(t), input = evidenceInput(w), heights = [];
    const options = ahead ? { approval: (await w.adapter.approveAhead(input)).approval } : undefined;
    const twice = t.mock.method(Demos.prototype, 'sign', async function signsTwice(transaction, sdkOptions) {
      const unsigned = structuredClone(transaction), signed = structuredClone(await Reflect.apply(sign, this, [transaction, sdkOptions]));
      heights.push(transaction.content.reference_block);
      w.node.head += 1;
      Object.assign(transaction, unsigned);
      try { await Reflect.apply(sign, this, [transaction, sdkOptions]); } finally { heights.push(transaction.content.reference_block); }
      return signed;
    });
    // The key was called once, so its signature may exist: the refusal of the second call does not undo the first.
    await assert.rejects(signIn(w, input, options), error => error.code === 'signer_reservation_uncertain'
      && causeChain(error).some(link => link.code === 'approval_required'), `ahead ${ahead}`);
    twice.mock.restore();
    assert.deepEqual([heights, countsOf(w), w.innerSigns.length], [[1, 2], [1, 0, 0], 1], `ahead ${ahead}: the second height reaches no key`);
    const { active } = await recordOf(w);
    assert.deepEqual([active.approvalId, active.signed, active.nonce, w.approval.prepared.length, w.approval.settlements], ['TEST-ledger-1', null, FIRST_NONCE, 1, []], `ahead ${ahead}: its one ledger line stays held`);
    assert.deepEqual(active.keyCall, { attemptId: active.attemptId, nonce: FIRST_NONCE, referenceBlock: 1, closing: null }, `ahead ${ahead}: the first height is saved`);
    assertNothingSent(w);
  }
});

test('an ended attempt never reaches the key', async t => {
  for (const ahead of [false, true]) for (const blocks of [0, 1]) {
    const label = `ahead ${ahead}, ${blocks} new blocks`, w = await adapterWorld(t), input = evidenceInput(w), stop = new AbortController();
    const approval = ahead ? (await w.adapter.approveAhead(input)).approval : undefined;
    let answer, reads = 0;
    const answered = new Promise(resolve => { answer = resolve; });
    sdkMessage(w, 'getLastBlockNumber', async () => { if (++reads === 2) { stop.abort(new Error('TEST-deadline')); await answered; } });
    // The pass stays open while the read is answered, so only the ended attempt stands before the key.
    await (await openPass(w)).run(async () => {
      await assert.rejects(w.adapter.signCreate(input, { signal: stop.signal, approval }), error => causeChain(error).some(link => /TEST-deadline/.test(link.message)), label);
      assert.deepEqual([(await recordOf(w)).active, releasedIds(w)], [null, ['TEST-ledger-1']], `${label}: retired`);
      w.node.head += blocks;
      answer();
      await assert.rejects(w.nodeDemosPrototype.sign.mock.calls.at(-1).result, { code: blocks === 0 || ahead ? 'approval_required' : 'paid_approval_height' }, label);
    });
    assert.deepEqual([reads, w.innerSigns.length, countsOf(w)], [2, 0, NONE], `${label}: no key call and no second try`);
    w.node.intercept = null;
    assert.equal((await signIn(w, input)).nonce, FIRST_NONCE);
    assert.deepEqual([w.approval.prepared.length, countsOf(w)], [2, [1, 0, 0]], `${label}: the next approval signs once`);
  }
});

test("evidence is signed only while the node reports the OS denomination active: any other answer refuses os_denomination_required with nothing asked, signed or kept, and signed evidence is still answered and read back", async t => {
  const reports = { inactive: { forks: { osDenomination: { activated: false }, signatureDomain: { activated: false } }, nodeVersion: { version: '0.9.8' } },
    'without the fork': { forks: { signatureDomain: { activated: false } }, nodeVersion: { version: '0.9.8' } }, 'without forks': { nodeVersion: { version: '0.9.8' } },
    'as text': { forks: { osDenomination: { activated: 'true' }, signatureDomain: { activated: false } }, nodeVersion: { version: '0.9.8' } }, unreadable: null };
  const w = await adapterWorld(t), input = evidenceInput(w);
  const report = info => sdkMessage(w, 'getNetworkInfo', () => { if (info === null) throw new Error('TEST-no answer'); return answerWith(info); });
  for (const [label, info] of Object.entries(reports)) {
    report(info);
    await assert.rejects(signIn(w, input), { code: 'os_denomination_required' }, label);
    await assert.rejects(w.adapter.approveAhead(input), { code: 'os_denomination_required' }, label);
    assert.deepEqual([w.signsInsideSign, w.approval.prepared.length], [0, 0], label); assertNothingSent(w);
    const { active, floor } = await recordOf(w);
    assert.deepEqual([active, floor], [null, 0], `${label}: no reservation is kept`);
  }
  w.node.intercept = null;
  const signed = await signIn(w, input);
  assert.equal(signed.nonce, FIRST_NONCE); assert.equal(JSON.parse(signed.signedTransaction).content.transaction_fee.network_fee, '1000000000');
  report(reports.inactive);
  assert.deepEqual(await signIn(w, input), signed); assert.equal(w.signsInsideSign, 1);
  applyWithoutBroadcast(w, signed);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
});

test("a fee, storage-edit or denomination change at a barrier inside the SDK's preparation refuses at the final content check before the inner signature", async t => {
  const preForkInfo = { forks: { osDenomination: { activated: false }, signatureDomain: { activated: false } }, nodeVersion: { version: '0.9.8' } };
  for (const [message, answer] of [['getNetworkParameters', { networkFee: 60, rpcFee: 0, additionalFee: 0 }], ['getNetworkParameters', { networkFee: 1, rpcFee: 1, additionalFee: 0 }],
    ['getNetworkInfo', preForkInfo]]) {
    const w = await adapterWorld(t); let reads = 0;
    sdkMessage(w, message, () => (++reads > 1 ? answerWith(answer) : undefined));
    await assert.rejects(signIn(w, evidenceInput(w)), error => codes(error).includes('payload_mismatch'), message);
    assert.equal(w.signsInsideSign, 0, `${message}: inner signatures 0`); assert.equal((await recordOf(w)).active, null);
    assertNothingSent(w);
    assert.deepEqual(releasedIds(w), ['TEST-ledger-1'], `${message}: the approval is released`);
  }
  const w = await adapterWorld(t), captured = [], original = w.nodeDemosPrototype.sign;
  t.mock.method(w.nodeDemosPrototype, 'sign', async function captureSign(rawTx, options) {
    assert.equal(Object.hasOwn(rawTx.content, 'reference_block'), false, 'the planned transaction has no height');
    const result = await Reflect.apply(original, this, [rawTx, options]);
    captured.push({ finalContent: options.finalContent, content: result.content });
    return result;
  });
  await signIn(w, evidenceInput(w));
  const { finalContent, content } = captured[0], [storageFee, , gas] = content.gcr_edits;
  assert.deepEqual(finalContent(content), { totalDebitOs: FULL_DEBIT_OS, feeDebitOs: FULL_DEBIT_OS });
  const storageEdit = { ...content.gcr_edits[1], context: { ...content.gcr_edits[1].context, data: { variables: { ...content.gcr_edits[1].context.data.variables, salt: 'x' } } } };
  for (const changed of [{ ...content, nonce: content.nonce + 1 }, { ...content, to: `stor-${'0'.repeat(40)}` }, { ...content, custom_charges: { burn: 1 } }, { ...content, amount: 0 },
    { ...content, gcr_edits: [{ ...storageFee, amount: '2000000000' }, ...content.gcr_edits.slice(1)] }, { ...content, gcr_edits: [storageFee, storageEdit, gas, content.gcr_edits[3]] },
    { ...content, gcr_edits: content.gcr_edits.slice(1) }, { ...content, transaction_fee: { ...content.transaction_fee, rpc_address: '0x1' } }]) {
    assert.throws(() => finalContent(changed), error => error.code === 'payload_mismatch');
  }
});

test("an authorization withdrawn while the fee is read refuses at the inner signature and releases the approval", async t => {
  const w = await adapterWorld(t); let withdrawn = false, reads = 0;
  sdkMessage(w, 'getNetworkParameters', () => { if (++reads === 2) withdrawn = true; });
  const pass = await openPass(w, { pass: { synchronousChecks: [() => { if (withdrawn) throw new Error('TEST-authorization-withdrawn'); }] } });
  await assert.rejects(pass.run(() => w.adapter.signCreate(evidenceInput(w))), error => causeChain(error).some(link => /TEST-authorization-withdrawn/.test(link.message)));
  assert.equal(w.signsInsideSign, 0, 'inner signatures 0');
  assert.equal((await recordOf(w)).active, null); assert.deepEqual(releasedIds(w), ['TEST-ledger-1']);
});

test("a process that died after reserving, or after storing the approval request, leaves nothing that blocks the next call: it signs at the same nonce", async t => {
  for (const storeIntent of [false, true]) {
    const w = await adapterWorld(t), input = evidenceInput(w), dead = deadProcess(w);
    const { reservation } = await dead.reserve({ signer: signerOf(w), operation: 'payment-evidence', operationKey: input.logicalAddress, readChainNonce: async () => 0 });
    if (storeIntent) await dead.bindApprovalIntent(reservation, JSON.stringify({ TEST: 'request of the dead process' }));
    await w.restart();
    const signed = await signIn(w, input);
    assert.equal(signed.nonce, FIRST_NONCE, `request stored ${storeIntent}: the nonce is reused`);
    assert.equal(w.approval.prepared.length, 1, 'one new preparation');
    assert.equal((await recordOf(w)).active.signed.txHash, signed.txHash);
    assertNothingSent(w);
  }
});

test("signCreate refuses signer_lane_busy while the transport lane holds an issued write, on the key the transport itself uses, and while another evidence address holds signed bytes", async t => {
  const w = await adapterWorld(t), first = await signIn(w, evidenceInput(w)), held = await recordOf(w);
  await assert.rejects(signIn(w, evidenceInput(w, 'b')), { code: 'signer_lane_busy' });
  assert.equal(w.signsInsideSign, 1, 'a busy signer is refused with signer calls 0');
  assert.deepEqual(await recordOf(w), held, 'no transition for the refused call'); assert.equal(held.active.signed.txHash, first.txHash);
  const lane = await adapterWorld(t); lane.node.mode = 'drop';
  await inPass(lane, () => lane.send());
  const [laneKey, record] = (await lane.journal().entries()).find(([key]) => key.startsWith('devnet/native-wallet/'));
  assert.equal(laneKey, nativeWalletLaneKey(TP1_APPROVED_IDENTITY_RECORD, lane.session.wallet.getPublicAccount().address), 'the adapter reads the transport\'s own lane key');
  assert.ok(!['observed', 'failed'].includes(record.stage));
  const signedBefore = lane.signsInsideSign;
  const reads = [];
  lane.node.intercept = row => {
    const call = row.body?.params[0];
    if (call?.message !== 'getTransactionStatus') return;
    reads.push(call.data.hash);
    throw new Error('TEST-status-unavailable');
  };
  await assert.rejects(signIn(lane, evidenceInput(lane)), { code: 'signer_lane_busy' });
  assert.equal(lane.signsInsideSign, signedBefore, 'signer calls 0'); assert.equal(await recordOf(lane), null, 'no reservation is made');
  assert.deepEqual(reads, [record.hash]);
  lane.node.intercept = null;
  assert.equal((await signIn(lane, evidenceInput(lane))).nonce, record.nonce + 1);
  assert.equal((await lane.journal().get(laneKey)).stage, 'observed');
  assert.equal(lane.node.broadcasts.length, 1);
});

for (const [scenario, restart, refuse] of [
  ['with the live grant', false, false],
  ['after restart', true, false],
  ['after restart and a refusal on the first report', true, true],
]) {
  test(`0.9.8: a manual seller resends the dropped evidence once ten blocks later ${scenario}`, async t => {
    const { evidenceAdapter, evidenceChain, evidenceOf } = await import('./helpers/evidence-write-chain.mjs');
    setPurchaseAdmission('testnet-tp1');
    t.after(() => setPurchaseAdmission('held'));
    const chain = evidenceChain({ rule: 'old', head: 100 });
    chain.onBroadcast = () => 'dropped';
    const manual = journal => evidenceAdapter({ chain, journal, approval: recordingApproval({ manual: true }) });
    const first = manual(), kept = await first.adapter.signCreate(evidenceOf('a'));
    const accepted = { status: 'accepted', txHash: kept.txHash };
    assert.deepEqual(await first.adapter.broadcast(kept), accepted);
    assert.equal(first.approval.decisions, 1);
    const before = await first.reservation();
    assert.equal(before.active.approvalId, null);
    chain.later(10);
    chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === kept.txHash
      ? ok({ state: 'dropped' }) : undefined;
    const seller = restart ? manual(first.journal) : first;
    const report = async () => seller.adapter.broadcast(kept, await seller.adapter.approveSendAhead(kept));
    if (refuse) {
      seller.approval.script.push('refuse');
      await assert.rejects(report(), { code: 'approval_required' });
      assert.equal(seller.approval.decisions, 1);
      assert.deepEqual([chain.confirms.length, chain.broadcasts.length], [1, 1]);
      assert.deepEqual(await seller.reservation(), before);
      chain.later(1);
    }
    assert.deepEqual(await report(), accepted);
    assert.equal(seller.approval.decisions, refuse ? 2 : 1);
    assert.equal(seller.approval.grants[0].requestText, before.active.approvalIntent);
    assert.equal((await seller.reservation()).active.finalDispatch, kept.txHash);
    await assert.rejects(seller.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
    chain.later(10);
    const again = manual(first.journal);
    await assert.rejects(again.adapter.broadcast(kept), { code: 'retained_transaction_invalid' });
    assert.equal(again.approval.decisions, 0);
    assert.deepEqual(chain.broadcasts.map(tx => JSON.stringify(tx)), [kept.signedTransaction, kept.signedTransaction]);
    assert.deepEqual([first.signatures, seller.signatures, again.signatures], [1, restart ? 0 : 1, 0]);
  });
}

// Policy sellers check each confirmed write. A manual seller also holds the earlier
// signed but unsent job, independently of the evidence reservation.
const policySeller = t => adapterWorld(t, { sessionOptions: { approveConfirmedWrite: async () => true } });

test("a manual seller retains the refused job even after the evidence reservation ends", async t => {
  const w = await adapterWorld(t, { approval: recordingApproval({ manual: true }) }), signed = await signIn(w, evidenceInput(w));
  assert.equal((await recordOf(w)).active.approvalId, null);
  const create = () => inPass(w, async () => w.session.wallet.request(await agreementRequest(w)));
  const refused = await create();
  assert.equal(refused.error.code, 'signer_lane_busy');
  const confirmations = w.node.confirms.length;
  assert.equal(confirmations, 1);
  applyWithoutBroadcast(w, signed);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.equal((await create()).error.code, 'signer_lane_busy');
  assert.equal(w.node.confirms.length, confirmations);
  assert.equal(w.node.broadcasts.length, 0);
});

test("a native write is refused while a stored evidence CREATE holds the signer, also once the reserved nonce is used, and goes out once the chain shows that CREATE executed", async t => {
  const w = await policySeller(t), signed = await signIn(w, evidenceInput(w));
  const refused = await inPass(w, () => w.send());
  assert.equal(refused.success, false); assert.equal(refused.error.code, 'signer_lane_busy', JSON.stringify(refused));
  assert.ok(codes(w.session.internalCauseOf(refused)).includes('signer_lane_busy'), 'the refusal keeps its cause');
  assert.equal(w.node.broadcasts.length, 0, 'the native write sent nothing');
  assert.equal((await w.journal().entries()).some(([key]) => key.startsWith('devnet/native-wallet/')), false, 'no native lane record was written');
  w.node.nonce = signed.nonce;
  const next = digit => ({ method: 'sendTransaction', params: [buildNativeTransferPayload({ from: signerOf(w), to: `0x${digit.repeat(64)}`, amountOs: '2500000000', nonce: signed.nonce + 1, timestamp: T0, encoding: 'os-string' })] });
  const waiting = await inPass(w, () => w.session.wallet.request(next('2')));
  assert.equal(waiting.success, false); assert.equal(waiting.error.code, 'signer_lane_busy', JSON.stringify(waiting));
  assert.equal(w.node.broadcasts.length, 0, 'a used nonce does not free the signer'); assert.equal((await recordOf(w)).active.signed.txHash, signed.txHash);
  applyWithoutBroadcast(w, signed);
  assert.equal((await inPass(w, () => w.session.wallet.request(next('3')))).success, true);
  assert.equal(w.node.broadcasts.length, 1, 'the native write goes out once the signer is free');
});

test("a seller storage CREATE refused while a stored evidence CREATE holds the signer is a clean refusal that leaves no issued lane, and the next CREATE and native write go out once the chain shows the reserved CREATE executed", async t => {
  const createRequest = w => inPass(w, async () => w.session.wallet.request(await agreementRequest(w)));
  const nativeRequest = w => inPass(w, () => w.session.wallet.request({ method: 'sendTransaction', params: [buildNativeTransferPayload({ from: signerOf(w), to: `0x${'2'.repeat(64)}`,
    amountOs: '2500000000', nonce: w.node.nonce + 1, timestamp: T0, encoding: 'os-string' })] }));
  for (const [name, next] of [['storage CREATE', createRequest], ['native write', nativeRequest]]) {
    const w = await policySeller(t), signed = await signIn(w, evidenceInput(w));
    const refused = await createRequest(w);
    assert.equal(refused.success, false); assert.equal(refused.error.code, 'signer_lane_busy', JSON.stringify(refused));
    assert.equal(w.node.broadcasts.length, 0, 'nothing was sent');
    assert.deepEqual((await w.journal().entries()).filter(([, row]) => row?.stage === 'broadcast-started'), [], 'no lane was left issued');
    w.node.nonce = signed.nonce;
    assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending', `${name}: a used nonce does not end the reserved CREATE`);
    assert.equal((await recordOf(w)).active.signed.txHash, signed.txHash);
    applyWithoutBroadcast(w, signed);
    const sent = await next(w);
    assert.equal(sent.success, true, `${name}: ${JSON.stringify(sent)}`); assert.equal(w.node.broadcasts.length, 1, `the ${name} goes out`);
  }
});

test("the transaction a reservation holds is not refused when it is sent through the native transport, while another write at its nonce is", async t => {
  const w = await policySeller(t), wallet = await signingWallet(w), signer = wallet.address, tx = signedTransaction(wallet, w.request.params[0]);
  const requestText = JSON.stringify({ TEST: 'reserved native send' }), holder = deadProcess(w);
  let held = (await holder.reserve({ signer, operation: 'native', operationKey: 'TEST-reserved-send', readChainNonce: async () => 0 })).reservation;
  assert.equal(held.active.nonce, tx.content.nonce);
  held = await holder.bindApprovalIntent(held, requestText); held = await holder.bindApproval(held, { ledgerId: null, requestText });
  await holder.bindSigned(held, { txHash: tx.hash, projectionText: JSON.stringify(tx), inputDigest: sha('TEST-input') });
  let at = T0;
  const send = payload => { at += 1000; w.clock.now = () => at; return inPass(w, async () => {
    const { answer: confirmed, lease } = await confirmThroughFacade(w, wallet, payload);
    try {
      await w.session.transport.binding({ phase: 'broadcast', address: signer, leaseId: lease.leaseId, hash: payload.hash });
      const identity = `ed25519:${signer}`, timestamp = String(w.clock.now() + 2);
      const headers = { identity, timestamp, signature: wallet.signBytes(Buffer.from(sha(`${identity}:${timestamp}`))).toString('hex') };
      return await w.session.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, headers);
    } finally { await w.session.transport.binding({ phase: 'release', address: signer, leaseId: lease.leaseId }); }
  }); };
  const other = signedTransaction(wallet, buildNativeTransferPayload({ from: signer, to: `0x${'3'.repeat(64)}`, amountOs: '2500000000', nonce: tx.content.nonce, timestamp: T0, encoding: 'os-string' }));
  await assert.rejects(send(other), { code: 'signer_lane_busy' });
  assert.equal(w.node.broadcasts.length, 0, 'the other write sent nothing');
  const answer = await send(tx);
  assert.equal(answer.result, 200, JSON.stringify(answer));
  assert.deepEqual(w.node.broadcasts.map(sent => sent.hash), [tx.hash], 'the reserved transaction was sent once');
});

test("a native write and an evidence CREATE started together never take the same nonce", async t => {
  const w = await adapterWorld(t), input = evidenceInput(w), pass = await openPass(w);
  // The evidence CREATE is started from here, outside the native write's lock context, as the native write first reads the chain nonce after its confirmation.
  let reached; const atNonceRead = new Promise(resolve => { reached = resolve; });
  w.node.intercept = row => { if (row.body.params[0].message === 'getAddressNonce' && w.node.confirms.length > 0) { w.node.intercept = null; reached(); } return undefined; };
  const evidence = atNonceRead.then(() => w.session.runInEffectPass(pass.handle, () => w.adapter.signCreate(input))).then(value => ({ value }), error => ({ error }));
  const { native, outcome } = await pass.run(async () => ({ native: await w.send(), outcome: await evidence }));
  assert.equal(native.success, true); assert.equal(w.node.broadcasts.length, 1);
  const sent = w.node.broadcasts[0].content.nonce, held = (await recordOf(w))?.active ?? null;
  if (outcome.error) { assert.ok(codes(outcome.error).includes('signer_lane_busy'), 'the evidence CREATE is refused'); assert.equal(held, null, 'and holds nothing'); }
  else { assert.notEqual(outcome.value.nonce, sent, 'the evidence CREATE took another nonce'); assert.equal(held.nonce, outcome.value.nonce); }
});

const nativeLaneOrIntentKeys = async w => (await w.journal().entries()).map(([key]) => key).filter(key => key.startsWith('devnet/native-wallet/') || key.startsWith('devnet/native-transfer/'));
// The effect boundary's history records and the native lane and intent records.
const sendRecords = async w => (await w.journal().entries()).filter(([key]) => key.startsWith('eb/') || key.startsWith('devnet/native-wallet/') || key.startsWith('devnet/native-transfer/'));

test("a boundary refusal before the broadcast's dispatch leaves no native lane or intent record, and the signed write keeps its nonce: an evidence CREATE is refused signer_lane_busy, also once the chain has used it", async t => {
  const w = await adapterWorld(t);
  // The admission is withdrawn at the broadcast claim's nonce read, so the effect boundary refuses before its dispatch runs.
  w.node.intercept = row => { if (row.body?.params[0].message === 'getAddressNonce' && w.node.confirms.length > 0) { w.node.intercept = null; setPurchaseAdmission('held'); } return undefined; };
  const refused = await inPass(w, () => w.send());
  setPurchaseAdmission('testnet-tp1');
  assert.equal(refused.success, false, JSON.stringify(refused));
  assert.ok(codes(w.session.internalCauseOf(refused)).includes('profile_not_admitted'), JSON.stringify(refused));
  assert.equal(w.node.broadcasts.length, 0, 'nothing was sent');
  assert.deepEqual(await nativeLaneOrIntentKeys(w), [], 'no lane or intent record');
  assert.deepEqual(w.journal().inspectLocks(), [], 'no lock is left held');
  const signedBefore = w.signsInsideSign;
  await assert.rejects(signIn(w, evidenceInput(w)), { code: 'signer_lane_busy' });
  assert.equal(w.signsInsideSign, signedBefore, 'signer calls 0'); assert.equal(await recordOf(w), null, 'no reservation is made');
  w.node.nonce = FIRST_NONCE;
  await assert.rejects(signIn(w, evidenceInput(w)), { code: 'signer_lane_busy' });
  assert.equal(w.signsInsideSign, signedBefore, 'signer calls 0'); assert.equal(await recordOf(w), null, 'no reservation is made');
});

test("an evidence CREATE started while a native broadcast is being sent is refused journal-busy or signer_lane_busy and takes no nonce; after the send the lane refuses it signer_lane_busy", async t => {
  const w = await adapterWorld(t), pass = await openPass(w);
  // The evidence CREATE is started from here, outside the native write's lock context, and settles before the node answers the broadcast.
  let reached; const atBroadcast = new Promise(resolve => { reached = resolve; });
  const evidence = atBroadcast.then(() => w.session.runInEffectPass(pass.handle, () => w.adapter.signCreate(evidenceInput(w)))).then(value => ({ value }), error => ({ error }));
  w.node.intercept = async row => { if (row.body?.params[0].extra === 'broadcastTx') { w.node.intercept = null; reached(); await evidence; } return undefined; };
  const native = await pass.run(() => w.send());
  assert.equal(native.success, true, JSON.stringify(native)); assert.equal(w.node.broadcasts.length, 1);
  const during = await evidence;
  assert.equal(during.value, undefined, 'no nonce was claimed during the send');
  assert.ok(codes(during.error).some(code => ['journal-busy', 'signer_lane_busy'].includes(code)), String(codes(during.error)));
  assert.equal((await recordOf(w))?.active ?? null, null, 'no reservation is held');
  const [sent] = w.node.broadcasts;
  w.node.intercept = row => row.body?.params[0].message === 'getTxByHash' ? answerWith(null) : undefined;
  await assert.rejects(signIn(w, evidenceInput(w, 'b')), { code: 'signer_lane_busy' });
  assert.equal((await recordOf(w))?.active ?? null, null, 'still no reservation after the send');
  w.node.intercept = null;
  assert.equal((await signIn(w, evidenceInput(w, 'b'))).nonce, sent.content.nonce + 1);
  assert.deepEqual(w.node.broadcasts.map(tx => tx.hash), [sent.hash]);
});

test("a native write whose signer an evidence CREATE reserved after the wallet's broadcast request is refused signer_lane_busy before the dispatch pass, with no boundary record and nothing transmitted", async t => {
  const w = await adapterWorld(t), wallet = await signingWallet(w), signer = wallet.address, tx = signedTransaction(wallet, w.request.params[0]);
  await assert.rejects(inPass(w, async () => {
    const { answer: confirmed, lease } = await confirmThroughFacade(w, wallet, tx);
    try {
      await w.session.transport.binding({ phase: 'broadcast', address: signer, leaseId: lease.leaseId, hash: tx.hash });
      // Another process reserves the signer for an evidence CREATE at this transfer's nonce between the pre-broadcast request and the broadcast.
      await deadProcess(w).reserve({ signer, operation: 'native', operationKey: 'TEST-evidence-after-request', readChainNonce: async () => 0 });
      const before = await sendRecords(w);
      const identity = `ed25519:${signer}`, timestamp = String(w.clock.now() + 2);
      const headers = { identity, timestamp, signature: wallet.signBytes(Buffer.from(sha(`${identity}:${timestamp}`))).toString('hex') };
      await w.session.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, headers).finally(async () => {
        assert.deepEqual(await sendRecords(w), before, 'the refused broadcast wrote no boundary, lane or intent record');
      });
    } finally { await w.session.transport.binding({ phase: 'release', address: signer, leaseId: lease.leaseId }); }
  }), { code: 'signer_lane_busy' });
  assert.equal(w.node.broadcasts.length, 0, 'nothing was transmitted');
  assert.deepEqual(await nativeLaneOrIntentKeys(w), []);
});

test("a dead process's lock on the signer reservation key is taken over by the broadcast claim, which sends once and leaves no lock", async t => {
  const w = await adapterWorld(t), key = signerReservationKey(TP1_APPROVED_IDENTITY_RECORD, signerOf(w));
  const holder = await spawnJournalChild(t, { path: w.path });
  holder.request('hold', { key });
  await holder.event('locked');
  holder.kill();
  await holder.exited;
  assert.deepEqual(w.journal().inspectLocks().map(lock => [lock.key, lock.holder]), [[key, 'exited']]);
  const sent = await inPass(w, () => w.send());
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(w.node.broadcasts.length, 1, 'sent once');
  assert.deepEqual(w.journal().inspectLocks(), [], 'the claim took the dead holder\'s lock over and released it');
});

const readbackOf = (w, hash) => w.session.transport.binding({ phase: 'readback', address: signerOf(w), hash });
const lockRows = w => w.journal().inspectLocks().map(({ key, instance, fence, holder }) => ({ key, instance, fence, holder }));

test("a native write's readback leaves a live holder's signer reservation lock and record untouched and still returns its answer", async t => {
  const w = await adapterWorld(t), signer = signerOf(w), key = signerReservationKey(TP1_APPROVED_IDENTITY_RECORD, signer);
  const sent = await inPass(w, () => w.send());
  assert.equal(sent.success, true, JSON.stringify(sent));
  await deadProcess(w).reserve({ signer, operation: 'native', operationKey: 'TEST-live-holder', readChainNonce: async () => w.node.nonce });
  const holder = await spawnJournalChild(t, { path: w.path });
  const held = holder.request('hold', { key });
  await holder.event('locked');
  const [locksBefore, recordBefore] = [lockRows(w), await recordOf(w)];
  assert.deepEqual(locksBefore.map(lock => [lock.key, lock.holder]), [[key, 'live']]);
  assert.equal((await readbackOf(w, w.node.broadcasts[0].hash)).disposition, 'included');
  assert.deepEqual(lockRows(w), locksBefore, 'the live holder keeps its lock row');
  assert.deepEqual(await recordOf(w), recordBefore, 'the reservation record is unchanged');
  await holder.request('release', { key });
  assert.deepEqual((await held).result, { released: key }, 'the holder released its own lock');
});

test("only for a talked price can a write that holds the signer's reservation lock for its own send read an earlier write back", async t => {
  const w = await adapterWorld(t), key = signerReservationKey(TP1_APPROVED_IDENTITY_RECORD, signerOf(w));
  const sent = await inPass(w, () => w.send());
  assert.equal(sent.success, true, JSON.stringify(sent));
  await w.journal().withWalletLock(key, async () => {
    const before = lockRows(w);
    assert.deepEqual(before.map(lock => [lock.key, lock.holder]), [[key, 'this-process']]);
    const read = () => readbackOf(w, w.node.broadcasts[0].hash);
    // An ordinary write refuses unchanged, with or without a pass; so does a talk pass on a non-talk step.
    await assert.rejects(read(), { code: 'journal-reentrant' });
    for (const context of [passContext(), passContext({ talked: () => false })]) {
      await assert.rejects(runInPassContext(context, read), { code: 'journal-reentrant' });
    }
    for (const talked of [true, () => true]) {
      assert.equal((await runInPassContext(passContext({ talked }), read)).disposition, 'included');
      // A pass inside that pass, such as the one of a reopened write, keeps the mark.
      assert.equal((await runInPassContext(passContext({ talked }), () => runInPassContext(passContext(), read))).disposition, 'included');
    }
    assert.deepEqual(lockRows(w), before, 'the send keeps its lock row');
  });
});

test("after a process died holding the signer's reservation lock, a native write's readback clears that lock and an evidence CREATE then claims the next nonce the chain gives", async t => {
  const w = await adapterWorld(t), key = signerReservationKey(TP1_APPROVED_IDENTITY_RECORD, signerOf(w));
  const sent = await inPass(w, () => w.send());
  assert.equal(sent.success, true, JSON.stringify(sent));
  const holder = await spawnJournalChild(t, { path: w.path });
  holder.request('hold', { key });
  await holder.event('locked');
  holder.kill();
  await holder.exited;
  assert.deepEqual(w.journal().inspectLocks().map(lock => [lock.key, lock.holder]), [[key, 'exited']]);
  assert.equal((await readbackOf(w, w.node.broadcasts[0].hash)).disposition, 'included');
  assert.deepEqual(w.journal().inspectLocks(), [], 'the readback cleared the dead holder\'s lock');
  assert.equal(await recordOf(w), null, 'the readback wrote no reservation record');
  assert.equal((await signIn(w, evidenceInput(w))).nonce, w.node.nonce + 1, 'the evidence CREATE claims the nonce after the chain\'s');
});

test("signCreate refuses an input that is not this signer's evidence CREATE, a locked wallet and an aborted call before it reserves anything", async t => {
  const w = await adapterWorld(t), input = evidenceInput(w);
  for (const bad of [null, { ...input, writer: `did:demos:agent:${'3'.repeat(64)}` }, { ...input, logicalAddress: '' }, { ...input, artifact: [] }, { ...input, receiptContentHash: 'abc' }, { ...input, jobId: 7 },
    { ...input, deliveryBinding: { TEST: 'a member the evidence CREATE does not carry' } }]) {
    await assert.rejects(signIn(w, bad), { code: 'signer_input_invalid' });
  }
  await assert.rejects(signIn(w, input, { signal: AbortSignal.abort(new Error('TEST-aborted-early')) }), /TEST-aborted-early/);
  w.session.wallet.lock();
  await assert.rejects(signIn(w, input), { code: 'locked' });
  assert.equal(await recordOf(w), null, 'nothing was reserved'); assert.equal(w.node.calls.length, 0, 'no node call');
});

test("the hold refuses signCreate with profile_not_admitted and no node call, and the composition requires the whole approval ledger input", async t => {
  const w = await adapterWorld(t), callsBefore = w.node.calls.length;
  assert.deepEqual(Object.keys(w.adapter).sort(), ['approveAhead', 'approveSendAhead', 'broadcast', 'readAccountNonce', 'readTransactionState', 'signCreate']);
  setPurchaseAdmission('held');
  await assert.rejects(signIn(w, evidenceInput(w)), { code: 'profile_not_admitted' });
  assert.equal(w.node.calls.length, callsBefore, '0 node calls'); assert.equal(await recordOf(w), null);
  setPurchaseAdmission('testnet-tp1');
  for (const missing of ['prepare', 'open', 'reopen', 'confirm', 'settle']) {
    const key = mnemonicBytes(), partial = { ...recordingApproval(), [missing]: undefined };
    await assert.rejects(api.createNodeSellerComposition({ admission: w.admission, owner: w.owner, journal: w.journal(), key, approve: async () => true, clock: w.clock, approveConfirmedWrite: null,
      publications: sellerPublications(), stateOwnership: { directory: tmpdir(), held: () => true }, paymentEvidenceApproval: partial }), { code: 'invalid_params' }, missing);
    assert.ok(key.every(byte => byte === 0), 'the key is zeroed on refusal');
  }
});

// The replay half runs over `replayWorld`'s scripted node, with `w.reply` as the hook that changes any one answer.
const broadcastIn = (w, signed, options) => inPass(w, () => w.adapter.broadcast(signed, options));
const spentIds = w => [...w.approval.settled].filter(([, outcome]) => outcome === 'spent').map(([id]) => id);
const applyWithoutBroadcast = (w, signed) => { w.node.applied.set(signed.txHash, JSON.parse(signed.signedTransaction)); w.node.nonce = signed.nonce; };
const messageOf = row => row.body?.params[0].message || row.body?.params[0].extra;
const replyFor = (w, message, respond) => { w.reply = row => (messageOf(row) === message ? respond(row) : undefined); };

test("signCreate signs the journal's three-member projection with one signature and no egress; the first broadcast confirms against the serving-node confirmation shape and dispatches the retained bytes once, byte-equal at the receiver; the positive fixture passes every validator in the path", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  assert.equal(w.signsInsideSign, 1); assertNothingSent(w);
  assert.deepEqual(await broadcastIn(w, signed), { status: 'accepted', txHash: signed.txHash });
  assert.equal(w.node.broadcasts.length, 1); assert.equal(JSON.stringify(w.node.broadcasts[0]), signed.signedTransaction);
  const { validity } = w.approval.confirmations[0];
  assert.ok(rpcEnvelope(validity, 200, null)); assert.ok(storageWriteConfirmationMatches(validity.response));
  assert.equal(JSON.stringify(validity.response.data.transaction), signed.signedTransaction);
  assert.deepEqual(Object.keys(validity.response.data.transaction), ['hash', 'content', 'signature']);
  assert.equal(w.signsInsideSign, 1, 'broadcast signs nothing');
});

// Keep the first dispatch out of the block. The indexes then cover the same head
// for this hash on both reads, including the last read under the send locks.
async function retryWorld(t, options) {
  const w = await replayWorld(t, options);
  Object.assign(w.node, { version: '1.0.0-rc.33', room10: true });
  return w;
}

function prepareRetry(w, signed, { withheld = false, observe } = {}) {
  const now = w.clock.now() + 5000;
  w.clock.now = () => now;
  // A replacement authorization first checks the index for an unknown hash.
  // The node reports a dropped submission when the next confirmation arrives.
  let confirmed = false;
  w.reply = async row => {
    if (messageOf(row) === 'confirmTx') confirmed = true;
    await observe?.(row);
    const { message, data } = row.body.params[0];
    if (data?.hash !== signed.txHash || w.node.applied.has(signed.txHash)) return;
    if (message === 'getTransactionStatus') return responseOf(withheld || !confirmed
      ? { result: 404, response: { state: 'unknown', checkedThroughBlock: w.node.head }, require_reply: false, extra: { reason: 'not_found' } }
      : ok({ state: 'dropped' }));
    if (message === 'getTxByHash') return responseOf({ result: 404, response: null, require_reply: false,
      extra: { reason: 'not_found', checkedThroughBlock: w.node.head } });
  };
}

test("after reopening the journal and the composition, a replay confirms and dispatches the same three-member projection; no second signature is made", async t => {
  const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
  keepBroadcastsOffChain(w);
  await broadcastIn(w, signed); await w.restart(); prepareRetry(w, signed);
  await broadcastIn(w, signed);
  assert.equal(w.node.confirms.length, 2); assert.equal(w.node.broadcasts.length, 2);
  assert.deepEqual(w.node.broadcasts.map(tx => JSON.stringify(tx)), [signed.signedTransaction, signed.signedTransaction]);
  assert.equal(w.signsInsideSign, 1, 'no second signature'); assert.equal(w.approval.prepared.length, 1);
  assert.deepEqual(w.approval.reopened, ['TEST-ledger-1', 'TEST-ledger-1'], 'the replay reopens the original authorization');
});

test("a confirmation whose transaction has an extra or missing member, or changed content, hash or signature, is an unknown confirmation and nothing is dispatched", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  const changes = { extra: tx => ({ ...tx, status: '' }), missing: ({ hash, content }) => ({ hash, content }), content: tx => ({ ...tx, content: { ...tx.content, amount: '1' } }),
    hash: tx => ({ ...tx, hash: 'f'.repeat(64) }), signature: tx => ({ ...tx, signature: { ...tx.signature, data: `0x${'7'.repeat(128)}` } }) };
  for (const [name, change] of Object.entries(changes)) {
    replyFor(w, 'confirmTx', row => responseOf(successfulConfirmation(change(row.body.params[0].data))));
    await assert.rejects(broadcastIn(w, signed), { code: 'outcome_unknown' }, name);
  }
  assert.equal(w.node.broadcasts.length, 0); assert.equal(w.approval.confirmations.length, 0, 'the callback never ran');
});

test("a valid:true confirmation with the exact projection and malformed gas or charge fields is an unknown confirmation, never confirm_rejected, and nothing is dispatched", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  for (const data of [{ gas_operation: { TEST: 'unexpected gas' } }, { reference_block: -1 }, { message: 7 }]) {
    replyFor(w, 'confirmTx', row => responseOf(successfulConfirmation(row.body.params[0].data, data)));
    await assert.rejects(broadcastIn(w, signed), error => error.code === 'outcome_unknown' && error.code !== 'confirm_rejected', JSON.stringify(data));
  }
  assert.equal(w.node.broadcasts.length, 0);
});

test("a validated valid:false confirmation is confirm_rejected with its cause; nothing is dispatched", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  replyFor(w, 'confirmTx', row => responseOf(successfulConfirmation(row.body.params[0].data, { valid: false, message: 'TEST-insufficient-balance' })));
  await assert.rejects(broadcastIn(w, signed), error => error.code === 'confirm_rejected' && /TEST-insufficient-balance/.test(error.cause.message));
  assert.equal(w.node.broadcasts.length, 0); assert.deepEqual(w.approval.settlements, [], 'the authorization stays held');
});

test("a lost or malformed confirmation answer never advances to broadcast and is reported unknown, never unsent", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  for (const answer of [() => { throw new Error('TEST-confirm-lost'); }, () => responseOf({ result: 200, response: 'TEST-garbled' }), () => new Response('TEST-unavailable', { status: 503 })]) {
    replyFor(w, 'confirmTx', answer);
    await assert.rejects(broadcastIn(w, signed), { code: 'outcome_unknown' });
  }
  assert.equal(w.node.broadcasts.length, 0); assert.equal(w.approval.confirmations.length, 0);
  assert.equal((await recordOf(w)).active.signed.projectionText, signed.signedTransaction, 'the bytes are kept');
});

test("a lost broadcast acknowledgement after the receiver recorded the bytes is outcome_unknown with its cause, never unsent", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  replyFor(w, 'broadcastTx', row => { const tx = row.body.params[0].data.response.data.transaction; w.node.applied.set(tx.hash, tx); throw new Error('TEST-acknowledgement-lost'); });
  await assert.rejects(broadcastIn(w, signed), error => error.code === 'outcome_unknown' && causeChain(error).some(link => /TEST-acknowledgement-lost/.test(link.message)));
  assert.ok(w.node.applied.has(signed.txHash)); assert.deepEqual(w.approval.settlements, [], 'the authorization stays held');
  assert.equal((await recordOf(w)).active.signed.txHash, signed.txHash);
});

test("each explicit broadcast call re-dispatches the identical bytes once with fresh authentication headers; no second signature is made", async t => {
  const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
  keepBroadcastsOffChain(w);
  await broadcastIn(w, signed); prepareRetry(w, signed); await broadcastIn(w, signed);
  assert.deepEqual(w.node.broadcasts.map(tx => JSON.stringify(tx)), [signed.signedTransaction, signed.signedTransaction]);
  const stamps = w.node.calls.filter(row => row.headers.identity?.startsWith('ed25519:') && ['confirmTx', 'broadcastTx'].includes(row.body.params[0].extra)).map(row => Number(row.headers.timestamp));
  assert.equal(stamps.length, 4); stamps.slice(1).forEach((stamp, index) => assert.ok(stamp > stamps[index], 'each stamp is above the last'));
  assert.equal(w.signsInsideSign, 1);
});

test("two overlapping broadcast calls for one CREATE serialize; each dispatches at most once", async t => {
  const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
  let running = 0, most = 0;
  keepBroadcastsOffChain(w);
  const first = w.reply;
  const observe = async () => { running += 1; most = Math.max(most, running); await settle(); running -= 1; };
  w.reply = async row => {
    await observe();
    const response = first(row);
    if (response) prepareRetry(w, signed, { observe });
    return response;
  };
  await inPass(w, () => Promise.all([w.adapter.broadcast(signed), w.adapter.broadcast(signed)]));
  assert.equal(most, 1, 'one request at a time'); assert.equal(w.node.broadcasts.length, 2, 'one dispatch per call');
});

test("signCreate refuses signer_lane_busy while another evidence address's CREATE holds the reservation; after that one is applied it signs at the next nonce", async t => {
  const w = await replayWorld(t), first = await signIn(w, evidenceInput(w));
  await assert.rejects(signIn(w, evidenceInput(w, 'b')), { code: 'signer_lane_busy' });
  await broadcastIn(w, first);
  assert.equal((await w.adapter.readTransactionState(first)).state, 'applied');
  assert.equal((await signIn(w, evidenceInput(w, 'b'))).nonce, first.nonce + 1);
});

test("readTransactionState answers applied only for authenticated successful execution of the retained CREATE; included-but-failed is pending", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending', 'not on the chain');
  applyWithoutBroadcast(w, signed);
  replyFor(w, 'getTxByHash', () => responseOf(ok(nodeTransactionAnswer(JSON.parse(signed.signedTransaction), { status: 'failed' }))));
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending', 'included but failed');
  assert.deepEqual(spentIds(w), []); w.reply = null;
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
});

test("included evidence trusts the pinned node when commitment is omitted and requires the next block when reported", async t => {
  for (const fields of [
    {}, { checkedThroughBlock: 1 },
    { resultCommittedInBlock: 2, checkedThroughBlock: 2 },
    { resultCommittedInBlock: 2, checkedThroughBlock: 9 },
  ]) {
    const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
    applyWithoutBroadcast(w, signed);
    replyFor(w, 'getTransactionStatus', () => responseOf(ok({ state: 'included', blockNumber: 1, ...fields })));
    assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', JSON.stringify(fields));
    assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
  }
});

test("a null result stays pending even when the node has checked through the next block", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), next = evidenceInput(w, 'b');
  applyWithoutBroadcast(w, signed);
  for (const checkedThroughBlock of [2, 9]) {
    replyFor(w, 'getTransactionStatus', () => responseOf(ok({ state: 'included', blockNumber: 1, resultCommittedInBlock: null, checkedThroughBlock })));
    const pending = await w.adapter.readTransactionState(signed);
    assert.equal(pending.state, 'pending');
    assert.equal(w.session.internalCauseOf(pending).code, 'readback_unverified');
    await assert.rejects(signIn(w, next), error => error.code === 'signer_lane_busy' && error.cause?.code === 'readback_unverified');
    assert.equal((await recordOf(w)).active.signed.txHash, signed.txHash);
    assert.deepEqual(spentIds(w), []);
  }
});

test("malformed inclusion or an uncommitted result keeps the signer reserved until a verified result is available", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), next = evidenceInput(w, 'b');
  applyWithoutBroadcast(w, signed);
  const serve = fields => replyFor(w, 'getTransactionStatus', () => responseOf(ok({ state: 'included', blockNumber: 1, ...fields })));
  const invalidHeights = ['2', 2.5, 0, null], outside = Number.MAX_SAFE_INTEGER + 1;
  const inadmissible = [{ resultCommittedInBlock: outside, checkedThroughBlock: 2 },
    { checkedThroughBlock: outside }, { resultCommittedInBlock: 2, checkedThroughBlock: outside }];
  const unverified = [
    { extra: true, resultCommittedInBlock: 2, checkedThroughBlock: 9 }, { blockNumber: '1' }, { state: 'failed' },
    { blockNumber: 0, resultCommittedInBlock: 1, checkedThroughBlock: 1 },
    { resultCommittedInBlock: 1, checkedThroughBlock: 9 }, { resultCommittedInBlock: 3, checkedThroughBlock: 9 },
    { resultCommittedInBlock: 2 }, { resultCommittedInBlock: 2, checkedThroughBlock: 1 },
    { resultCommittedInBlock: null },
    ...invalidHeights.map(resultCommittedInBlock => ({ resultCommittedInBlock, checkedThroughBlock: 2 })),
    ...invalidHeights.map(checkedThroughBlock => ({ checkedThroughBlock })),
    ...invalidHeights.map(checkedThroughBlock => ({ resultCommittedInBlock: 2, checkedThroughBlock })),
  ];
  const pendingResult = { resultCommittedInBlock: null, checkedThroughBlock: 1 };
  for (const fields of [...unverified, ...inadmissible, pendingResult]) {
    const start = w.node.calls.length;
    serve(fields);
    const answer = await w.adapter.readTransactionState(signed);
    assert.equal(answer.state, 'pending', JSON.stringify(fields));
    const mayRead = unverified.includes(fields);
    const refusal = inadmissible.includes(fields) ? 'NUMBER-OUTSIDE-DACS-MAGNITUDE' : 'transaction_result_pending';
    assert.equal(w.session.internalCauseOf(answer).code, mayRead ? 'readback_unverified' : refusal, JSON.stringify(fields));
    assert.equal(w.node.calls.slice(start).filter(row => messageOf(row) === 'getTxByHash').length, mayRead ? 1 : 0, JSON.stringify(fields));
    assert.deepEqual(spentIds(w), []);
  }
  serve({ resultCommittedInBlock: null, checkedThroughBlock: 1 });
  const pending = await w.adapter.readTransactionState(signed);
  assert.equal(pending.state, 'pending');
  assert.equal(w.session.internalCauseOf(pending).code, 'transaction_result_pending');
  await assert.rejects(signIn(w, next), error => error.code === 'signer_lane_busy' && error.cause?.code === 'transaction_result_pending');
  assert.deepEqual(spentIds(w), []);
  serve({ resultCommittedInBlock: 2, checkedThroughBlock: 2 });
  assert.equal((await signIn(w, next)).nonce, signed.nonce + 1);
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
});

// The kit journal over the real adapter: the journal asks the adapter for the state of a kept CREATE with the bytes and nonce it keeps.
function wiredJournal(t, w, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'payment-evidence-adapter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = createPaymentEvidenceWalletJournal({ path: join(dir, 'journal.sqlite'), signCreate: (asked, options) => signIn(w, asked, options),
    broadcast: (signed, options) => broadcastIn(w, signed, options), readAccountNonce: () => w.adapter.readAccountNonce(),
    readTransactionState: asked => w.adapter.readTransactionState(asked), ...overrides });
  t.after(() => journal.close());
  return journal;
}
const keepBroadcastsOffChain = w => replyFor(w, 'broadcastTx', row => responseOf({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: row.body.params[0].data.response.data.transaction.hash, disposition: 'mempool' } }));
const heldBytes = async w => { const { signed, nonce } = (await recordOf(w)).active; return { txHash: signed.txHash, signedTransaction: signed.projectionText, nonce }; };

test("through the kit journal over the real adapter, job B's evidence is refused signer_lane_busy while job A's sent CREATE has not executed, also after a restart, and goes out at the next nonce once A executed", async t => {
  const w = await replayWorld(t), journal = wiredJournal(t, w), [inputA, inputB] = [evidenceInput(w, 'a'), evidenceInput(w, 'b')];
  keepBroadcastsOffChain(w);
  assert.equal((await journal.anchorEvidence(inputA)).status, 'submitted');
  const held = await recordOf(w);
  await assert.rejects(journal.anchorEvidence(inputB), { code: 'signer_lane_busy' });
  await w.restart();
  await assert.rejects(journal.anchorEvidence(inputB), { code: 'signer_lane_busy' }, 'after the restart');
  assert.deepEqual(await recordOf(w), held, 'A still holds the signer'); assert.equal(w.node.broadcasts.length, 1); assert.deepEqual(spentIds(w), []);
  const first = await heldBytes(w); applyWithoutBroadcast(w, first);
  assert.equal((await journal.anchorEvidence(inputB)).status, 'submitted');
  const next = await recordOf(w);
  assert.equal(next.active.operationKey, inputB.logicalAddress); assert.equal(next.active.nonce, first.nonce + 1);
  assert.equal(w.node.broadcasts.length, 2); assert.deepEqual(spentIds(w), ['TEST-ledger-1'], 'A\'s authorization was settled spent once');
});

test("re-anchoring job A after its CREATE executed answers applied and sends nothing; the readback frees the signer for job B", async t => {
  const w = await replayWorld(t), journal = wiredJournal(t, w), [inputA, inputB] = [evidenceInput(w, 'a'), evidenceInput(w, 'b')];
  assert.equal((await journal.anchorEvidence(inputA)).status, 'submitted');
  assert.equal((await journal.anchorEvidence(inputA)).status, 'applied');
  assert.equal(w.node.broadcasts.length, 1, 'A\'s bytes were not sent again'); assert.equal((await recordOf(w)).active, null);
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
  assert.equal((await journal.anchorEvidence(inputB)).status, 'submitted');
  assert.equal(w.node.broadcasts.length, 2);
});

test("re-anchoring job A after job B's signing freed A's executed bytes answers applied from the bytes the journal keeps, also after a restart, and sends no bytes", async t => {
  const w = await replayWorld(t), journal = wiredJournal(t, w), [inputA, inputB] = [evidenceInput(w, 'a'), evidenceInput(w, 'b')];
  const sentA = await journal.anchorEvidence(inputA); await journal.anchorEvidence(inputB);
  await w.restart();
  assert.deepEqual(await journal.anchorEvidence(inputA), { status: 'applied', txHash: sentA.txHash });
  assert.equal(w.node.broadcasts.length, 2, 'only A and B were sent, once each');
  assert.equal((await recordOf(w)).active.operationKey, inputB.logicalAddress, 'B still holds the signer');
});

test("with a readback that answers applied, the kit journal over the adapter's signCreate does not send the anchored CREATE again", async t => {
  const w = await replayWorld(t), sent = [], journal = wiredJournal(t, w, { broadcast: async ({ signedTransaction }) => { sent.push(signedTransaction); }, readTransactionState: async () => 'applied' });
  assert.equal((await journal.anchorEvidence(evidenceInput(w))).status, 'submitted');
  assert.equal((await journal.anchorEvidence(evidenceInput(w))).status, 'applied');
  assert.equal(sent.length, 1);
});

test("signCreate for another address consumes executed bytes that hold the signer without holding the signer's lock during the chain read; unexecuted bytes still refuse signer_lane_busy", async t => {
  const w = await replayWorld(t), first = await signIn(w, evidenceInput(w));
  await assert.rejects(signIn(w, evidenceInput(w, 'b')), { code: 'signer_lane_busy' });
  applyWithoutBroadcast(w, first);
  let release; const readStarted = new Promise(resolve => { replyFor(w, 'getTransactionStatus', () => { resolve(); return new Promise(done => { release = done; }); }); });
  const second = signIn(w, evidenceInput(w, 'b')); await readStarted;
  const lockKey = signerReservationKey(TP1_APPROVED_IDENTITY_RECORD, signerOf(w));
  assert.equal(await w.journal().withWalletLock(lockKey, async () => 'free'), 'free', 'the chain read holds no signer lock');
  w.reply = null; release();
  assert.equal((await second).nonce, first.nonce + 1);
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
});

test("readTransactionState with only a hash answers pending, with the cause kept, when no reservation holds that hash", async t => {
  const w = await replayWorld(t), first = await signIn(w, evidenceInput(w));
  const answer = await w.adapter.readTransactionState({ txHash: 'f'.repeat(64) });
  assert.equal(answer.state, 'pending'); assert.equal(w.session.internalCauseOf(answer).code, 'retained_transaction_invalid');
  assert.equal((await w.adapter.readTransactionState({ txHash: first.txHash })).state, 'pending', 'held but not on the chain');
  applyWithoutBroadcast(w, first);
  assert.equal((await w.adapter.readTransactionState({ txHash: first.txHash })).state, 'applied');
  assert.equal((await recordOf(w)).active, null);
  assert.equal((await w.adapter.readTransactionState({ txHash: first.txHash })).state, 'pending', 'the freed reservation no longer names the bytes');
});

// Replies as a live node records them: block one with every member of its `content`, and an executed transaction with the members the node adds.
const recordedJson = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const recordedBlockOne = JSON.parse(recordedJson('../../../conformance/tp1-node-observations/block1.json').body).response;
const liveBlock = (ordered, content = {}) => ({ ...recordedBlockOne, number: 1, content: { ...recordedBlockOne.content, previousHash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ordered_transactions: ordered, ...content } });
const liveExecuted = (signed, extra = {}) => nodeTransactionAnswer(JSON.parse(signed.signedTransaction), extra);
const serveReadback = (w, executed, block) => {
  const answers = { getTransactionStatus: ok({ state: 'included', blockNumber: 1 }), getTxByHash: ok(executed), getBlockByNumber: ok(block) };
  w.reply = row => (Object.hasOwn(answers, messageOf(row)) && (messageOf(row) !== 'getBlockByNumber' || row.body.params[0].data.blockNumber === 1) ? responseOf(answers[messageOf(row)]) : undefined);
};

test("a block recorded from a live node, with all ten members of its content, answers applied when it lists the hash and pending when it does not", async t => {
  assert.equal(Object.keys(recordedBlockOne.content).length, 10, 'the fixture is the live shape');
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  for (const [name, ordered] of [['no transactions', []], ['another transaction only', ['c'.repeat(64)]]]) {
    serveReadback(w, liveExecuted(signed), liveBlock(ordered));
    const answer = await w.adapter.readTransactionState(signed);
    assert.equal(answer.state, 'pending', name); assert.ok(w.session.internalCauseOf(answer), `${name}: the cause is kept`);
  }
  assert.deepEqual(spentIds(w), []);
  serveReadback(w, liveExecuted(signed), liveBlock(['c'.repeat(64), signed.txHash]));
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
});

test("the executed record a live node serves, with its empty dual signature and attrs, is applied; any other member, a dual signature, a block with no listing or another chain identity is pending", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  const listed = liveBlock([signed.txHash]);
  const refused = {
    'an unknown member of the executed record': [liveExecuted(signed, { TEST_extra: 1 }), listed],
    'a non-empty dual signature': [liveExecuted(signed, { ed25519_signature: `0x${'1'.repeat(128)}` }), listed],
    'attrs that are not an object': [liveExecuted(signed, { attrs: 'TEST' }), listed],
    'block content without a listing': [liveExecuted(signed), liveBlock(undefined)],
    'a listing that is not an array': [liveExecuted(signed), liveBlock(signed.txHash)],
    'a block one that follows another chain': [liveExecuted(signed), liveBlock([signed.txHash], { previousHash: 'd'.repeat(64) })],
    'an unknown member of the block': [liveExecuted(signed), { ...listed, TEST_extra: 1 }],
  };
  for (const [name, [executed, block]] of Object.entries(refused)) {
    serveReadback(w, executed, block);
    const answer = await w.adapter.readTransactionState(signed);
    assert.equal(answer.state, 'pending', name); assert.ok(w.session.internalCauseOf(answer), `${name}: the cause is kept`);
  }
  assert.deepEqual(spentIds(w), []);
  serveReadback(w, liveExecuted(signed), listed);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
});

test("a readback body with the matching hash but changed signed fields, changed execution edits or changed fees is pending, never applied; equal hashes in a scripted answer do not suffice", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), original = nodeTransactionAnswer(JSON.parse(signed.signedTransaction));
  applyWithoutBroadcast(w, signed);
  const changes = { nonce: c => ({ ...c, nonce: String(Number(c.nonce) + 1) }), data: c => ({ ...c, data: ['storageProgram', { ...c.data[1], programName: 'TEST-other' }] }),
    edits: c => ({ ...c, gcr_edits: c.gcr_edits.map((edit, index) => (index === 0 ? { ...edit, amount: '1' } : edit)) }),
    fees: c => ({ ...c, transaction_fee: { ...c.transaction_fee, network_fee: 7 } }), amount: c => ({ ...c, amount: 5 }) };
  for (const [name, change] of Object.entries(changes)) {
    replyFor(w, 'getTxByHash', () => responseOf(ok({ ...original, content: change(original.content) })));
    const answer = await w.adapter.readTransactionState(signed);
    assert.equal(answer.state, 'pending', name); assert.ok(w.session.internalCauseOf(answer), `${name}: the cause is kept`);
  }
  assert.deepEqual(spentIds(w), []); assert.notEqual((await recordOf(w)).active, null);
});

test("reopened before the first readback, readTransactionState compares the chain with the retained projection the reservation holds, not an in-memory copy", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed); await w.restart();
  assert.equal((await w.adapter.readTransactionState({ ...signed, signedTransaction: ` ${signed.signedTransaction}` })).state, 'pending', 'other text than the held bytes');
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.equal((await recordOf(w)).active, null, 'the execution ended the reservation');
});

test("a broadcast of bytes the reservation does not hold refuses with no egress, and a readback of bytes that are not this signer's signed CREATE answers pending with the cause kept", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), tx = JSON.parse(signed.signedTransaction);
  const callsBefore = w.node.calls.length;
  for (const bad of [{ ...signed, txHash: 'f'.repeat(64) }, { ...signed, signedTransaction: ` ${signed.signedTransaction}` },
    { ...signed, signedTransaction: JSON.stringify({ ...tx, signature: { ...tx.signature, data: `0x${'7'.repeat(128)}` } }) }]) {
    await assert.rejects(broadcastIn(w, bad), { code: 'retained_transaction_invalid' });
    const answer = await w.adapter.readTransactionState(bad);
    assert.equal(answer.state, 'pending'); assert.equal(w.session.internalCauseOf(answer).code, 'retained_transaction_invalid');
  }
  assert.equal(w.node.calls.length, callsBefore, 'no node call'); assertNothingSent(w);
  const other = await replayWorld(t);
  await assert.rejects(broadcastIn(other, signed), { code: 'retained_transaction_invalid' }, 'no reservation holds these bytes');
  assertNothingSent(other);
});

test("readAccountNonce returns a scalar nonce and readTransactionState never answers absent, so the journal's supersession stays disabled", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  assert.equal(await w.adapter.readAccountNonce(), 0); w.node.nonce = '5'; assert.equal(await w.adapter.readAccountNonce(), 5);
  replyFor(w, 'getAddressNonce', () => responseOf(ok({ nonce: 5, blockHeight: 9 })));
  await assert.rejects(w.adapter.readAccountNonce(), { code: 'invalid_nonce' });
  for (const answer of [await w.adapter.readTransactionState(signed), await w.adapter.readTransactionState({ ...signed, signedTransaction: '{' })]) assert.deepEqual(answer, { state: 'pending' });
});

test("an authenticated applied readback with no approval in this process, also after restart, consumes the transaction and settles its authorization spent once by id; a repeated applied settles nothing new", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed); await w.restart();
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']); assert.equal((await recordOf(w)).active, null);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', 'applied again with no reservation left');
  assert.equal(w.approval.settlements.filter(call => call.outcome === 'spent').length, 1, 'settled once');
  assert.equal((await recordOf(w)).floor, signed.nonce + 1);
});

test("a reservation write that fails after the authorization was settled spent leaves an unchanged record and a pending answer, and the next readback ends it with one settlement", async t => {
  const { faults, wrap } = failingJournal(), w = await replayWorld(t, { journalWrap: wrap }), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed); const held = await recordOf(w);
  faults.failPut = (key, value) => key.startsWith(RECORD_KEY_PREFIX) && value?.active === null;
  const first = await w.adapter.readTransactionState(signed);
  assert.equal(first.state, 'pending'); assert.match(w.session.internalCauseOf(first).message, /TEST-put-failed/);
  assert.deepEqual(await recordOf(w), held, 'the record is unchanged'); assert.deepEqual(spentIds(w), ['TEST-ledger-1'], 'the authorization is already spent');
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.equal((await recordOf(w)).active, null); assert.deepEqual(w.approval.settlements.map(call => `${call.ledgerId}/${call.outcome}`).filter((row, index, rows) => rows.indexOf(row) === index), ['TEST-ledger-1/spent'], 'one id and outcome settled');
});

test("held, signCreate and broadcast reject profile_not_admitted with signer and node calls 0; the reads keep working", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  setPurchaseAdmission('held'); const callsBefore = w.node.calls.length, signatures = w.innerSigns.length;
  await assert.rejects(signIn(w, evidenceInput(w)), { code: 'profile_not_admitted' });
  await assert.rejects(broadcastIn(w, signed), { code: 'profile_not_admitted' });
  assert.equal(w.node.calls.length, callsBefore, 'node calls 0'); assert.equal(w.innerSigns.length, signatures, 'signer calls 0');
  assert.equal(await w.adapter.readAccountNonce(), 0); assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending');
});

test("readAccountNonce and readTransactionState honour the received signal: after an abort no further read in that sequence starts, and no consume or settlement happens", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  await assert.rejects(w.adapter.readAccountNonce({ signal: AbortSignal.abort(new Error('TEST-aborted-early')) }), /TEST-aborted-early/);
  applyWithoutBroadcast(w, signed); const controller = new AbortController(), reads = [];
  w.reply = row => { reads.push(messageOf(row)); if (messageOf(row) === 'getTransactionStatus') controller.abort(new Error('TEST-deadline')); };
  assert.equal((await w.adapter.readTransactionState(signed, { signal: controller.signal })).state, 'pending');
  assert.deepEqual(reads.slice(reads.indexOf('getTransactionStatus') + 1), [], 'no read starts after the abort');
  assert.deepEqual(w.approval.settlements, []); assert.notEqual((await recordOf(w)).active, null);
});

test("the inner signature and each confirm and broadcast transmission run through the effect gate; a gate refusal after signing keeps the bytes, records no transmission and transmits 0", async t => {
  const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w)), events = [];
  keepBroadcastsOffChain(w);
  await (await openPass(w, { events })).run(() => w.adapter.broadcast(signed));
  prepareRetry(w, signed);
  assert.ok(events.indexOf('authority:confirmTx') < events.indexOf('authority:broadcastTx') && events.includes('authority:broadcastTx'), 'both transmissions are gated in order');
  for (const phase of ['confirmTx', 'broadcastTx']) {
    const sentBefore = w.node.broadcasts.length, confirmedBefore = w.node.confirms.length;
    const pass = await openPass(w, { pass: { synchronousChecks: [({ phase: at }) => { if (at === phase) throw new Error('TEST-gate-refused'); }] } });
    await assert.rejects(pass.run(() => w.adapter.broadcast(signed)), error => causeChain(error).some(link => /TEST-gate-refused/.test(link.message)), phase);
    assert.equal(w.node.broadcasts.length, sentBefore, `${phase}: transmits 0`); assert.equal(w.node.confirms.length, confirmedBefore + (phase === 'confirmTx' ? 0 : 1));
    assert.equal((await recordOf(w)).active.signed.projectionText, signed.signedTransaction, `${phase}: the bytes are kept`);
  }
  assert.equal(w.signsInsideSign, 1, 'the one transaction signature');
});

test("a broadcast that never left the process because the gate refused it after the confirmation leaves the bytes and authorization as they were, and a restarted replay sends exactly those bytes once with no second signature", async t => {
  const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
  const pass = await openPass(w, { pass: { synchronousChecks: [({ phase }) => { if (phase === 'broadcastTx') throw new Error('TEST-gate-refused'); }] } });
  await assert.rejects(pass.run(() => w.adapter.broadcast(signed)), error => causeChain(error).some(link => /TEST-gate-refused/.test(link.message)));
  assert.equal(w.node.confirms.length, 1, 'the confirmation was sent'); assert.equal(w.node.broadcasts.length, 0, 'the broadcast was not');
  const held = (await recordOf(w)).active;
  await w.restart();
  prepareRetry(w, signed, { withheld: true });
  await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
  assert.equal(w.node.broadcasts.length, 0, 'two empty indexes cannot authorize the replay');
  prepareRetry(w, signed);
  await broadcastIn(w, signed);
  assert.equal(w.node.broadcasts.length, 1); assert.equal(JSON.stringify(w.node.broadcasts[0]), signed.signedTransaction, 'the retained bytes, unchanged');
  const after = (await recordOf(w)).active;
  assert.equal(after.signed.projectionText, held.signed.projectionText); assert.equal(after.approvalId, held.approvalId);
  assert.equal(w.signsInsideSign, 1, 'no second signature'); assert.equal(w.approval.prepared.length, 1, 'no second authorization');
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied'); assert.deepEqual(spentIds(w), [held.approvalId]);
});

test("after a restart, a replay reopens the original authorization by ledgerId and creates no second budgeted write; an authorization the operator released is replaced only by the exact request's open or new authorization, linked before any egress", async t => {
  const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
  await w.restart(); keepBroadcastsOffChain(w); await broadcastIn(w, signed);
  assert.equal(w.approval.prepared.length, 1, 'no second write'); assert.equal((await recordOf(w)).active.approvalId, 'TEST-ledger-1');
  await w.approval.settle(w.approval.bindingOf('TEST-ledger-1'), 'released', 'TEST-operator-released');
  const linkedBeforeEgress = [];
  prepareRetry(w, signed, { observe: async row => { if (messageOf(row) === 'confirmTx') linkedBeforeEgress.push((await recordOf(w)).active.approvalId); } });
  const lookup = w.reply;
  keepBroadcastsOffChain(w);
  const pending = w.reply;
  w.reply = async row => pending(row) ?? await lookup(row);
  await broadcastIn(w, signed);
  assert.equal(w.approval.prepared.length, 2, 'a new authorization'); assert.deepEqual(linkedBeforeEgress, ['TEST-ledger-2'], 'linked before the first transmission');
  assert.equal(w.approval.confirmations.at(-1).binding.ledgerId, 'TEST-ledger-2');
  await w.approval.settle(w.approval.bindingOf('TEST-ledger-2'), 'released', 'TEST-operator-released');
  w.approval.entries.push({ ledgerId: 'TEST-ledger-open', requestText: w.approval.entries[0].requestText });
  prepareRetry(w, signed);
  await broadcastIn(w, signed);
  assert.equal(w.approval.prepared.length, 2, 'the exact request\'s open authorization is used'); assert.equal((await recordOf(w)).active.approvalId, 'TEST-ledger-open');
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-open'], 'only the linked authorization is spent');
});

test("a replacement authorization prepared but not linked is found by its exact request after a restart and linked without a second preparation", async t => {
  const { faults, wrap } = failingJournal(), w = await replayWorld(t, { journalWrap: wrap }), signed = await signIn(w, evidenceInput(w));
  await w.approval.settle(w.approval.bindingOf('TEST-ledger-1'), 'released', 'TEST-operator-released');
  faults.failPut = (key, value) => key.startsWith(RECORD_KEY_PREFIX) && value?.active?.approvalId === 'TEST-ledger-2';
  await assert.rejects(broadcastIn(w, signed), error => error.code === 'approval_required' && causeChain(error).some(link => /TEST-put-failed/.test(link.message)));
  assertNothingSent(w); assert.equal((await recordOf(w)).active.approvalId, 'TEST-ledger-1', 'the replacement is not linked');
  assert.equal(w.approval.prepared.length, 2, 'the replacement was prepared');
  await w.restart(); await broadcastIn(w, signed); w.node.applied.delete(signed.txHash); // the chain has not executed the CREATE yet
  assert.equal(w.approval.prepared.length, 2, 'no third preparation'); assert.equal((await recordOf(w)).active.approvalId, 'TEST-ledger-2');
  w.approval.lookupDown = true; w.approval.settled.set('TEST-ledger-2', 'released');
  await assert.rejects(broadcastIn(w, signed), { code: 'approval_required' }); assert.equal(w.approval.prepared.length, 2, 'an unreadable lookup never prepares another');
});

test("the confirmed-write callback runs once on the validated confirmation against the reopened binding; false, a throw or an unavailable binding broadcasts nothing and the authorization stays held", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  for (const result of [false, new Error('TEST-policy-down')]) {
    w.approval.confirmResult = result;
    await assert.rejects(broadcastIn(w, signed), { code: 'approval_required' });
  }
  w.approval.confirmResult = true; w.approval.lookupDown = true; w.approval.settled.set('TEST-ledger-1', 'released');
  await assert.rejects(broadcastIn(w, signed), { code: 'approval_required' });
  assert.equal(w.node.broadcasts.length, 0); assert.deepEqual(w.approval.settlements.map(call => `${call.ledgerId}/${call.outcome}`), ['TEST-ledger-1/released'], 'only the already released id is settled again');
  assert.equal(w.approval.confirmations.length, 2, 'one callback per validated confirmation'); assert.deepEqual(w.approval.confirmations[0].binding, w.approval.entries[0]);
});

test("after successful confirmation and a lost broadcast answer, every replay calls the current policy again; unavailable purchase resolution, revoked payment observation or changed bound purchase data each broadcasts zero and retains the same authorization; valid evidence restored permits the exact-byte replay", async t => {
  const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
  replyFor(w, 'broadcastTx', () => { throw new Error('TEST-acknowledgement-lost'); });
  await assert.rejects(broadcastIn(w, signed), { code: 'outcome_unknown' }); prepareRetry(w, signed);
  for (const refusal of ['purchase resolution unavailable', 'payment observation revoked', 'bound purchase data changed']) {
    w.approval.confirmResult = new Error(`TEST-${refusal}`);
    await assert.rejects(broadcastIn(w, signed), { code: 'approval_required' }, refusal);
  }
  assert.equal(w.node.broadcasts.length, 1, 'zero further dispatches'); assert.equal((await recordOf(w)).active.approvalId, 'TEST-ledger-1'); assert.deepEqual(w.approval.settlements, []);
  w.approval.confirmResult = true; await broadcastIn(w, signed);
  assert.equal(w.node.broadcasts.length, 2); assert.equal(w.approval.confirmations.length, 5, 'the policy ran on every replay');
  assert.equal(JSON.stringify(w.node.broadcasts[1]), signed.signedTransaction);
});

test("a lost broadcast answer followed by a withheld replay keeps the bytes and the authorization through two restarts, and a later permitted replay sends the same bytes", async t => {
  const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
  replyFor(w, 'broadcastTx', () => { throw new Error('TEST-acknowledgement-lost'); });
  await assert.rejects(broadcastIn(w, signed), { code: 'outcome_unknown' }); prepareRetry(w, signed); w.approval.confirmResult = false;
  const held = await recordOf(w);
  for (let reopen = 0; reopen < 2; reopen += 1) {
    await w.restart(); await assert.rejects(broadcastIn(w, signed), { code: 'approval_required' });
    assert.deepEqual(await recordOf(w), held, 'the record is unchanged'); assert.deepEqual(w.approval.settlements, []);
  }
  w.approval.confirmResult = true; await broadcastIn(w, signed);
  assert.equal(w.node.broadcasts.length, 2); assert.equal(JSON.stringify(w.node.broadcasts[1]), signed.signedTransaction);
});

const replyForms = {
  'an extra top-level member': answer => ({ ...answer, TEST_extra: 1 }),
  'an extra nested response member': answer => ({ ...answer, response: typeof answer.response === 'object' ? { ...answer.response, TEST_extra: 1 } : { value: answer.response, TEST_extra: 1 } }),
  'a forged writeProof': answer => ({ ...answer, response: typeof answer.response === 'object' ? { ...answer.response, writeProof: { TEST: 'forged' } } : { value: answer.response, writeProof: { TEST: 'forged' } } }),
  'a contradicting number': answer => (typeof answer.response?.blockNumber === 'number' ? { ...answer, response: { ...answer.response, blockNumber: 2 } }
    : typeof answer.response?.number === 'number' ? { ...answer, response: { ...answer.response, number: 2 } } : { ...answer, TEST_extra: 1 }),
  'a rejected answer': () => ({ result: 400, response: 'TEST-rejected', require_reply: false, extra: null }),
};
// These two fill only `response` of a broadcast answer whose `extra` names the sent hash as taken, so the write is accepted.
const TAKEN_FORMS = ['an extra nested response member', 'a forged writeProof'];
const readAnswers = signed => ({ getAddressNonce: ok(0), getTransactionStatus: ok({ state: 'included', blockNumber: 1 }),
  getTxByHash: ok(nodeTransactionAnswer(JSON.parse(signed.signedTransaction))),
  getBlockByNumber: ok({ number: 1, status: 'confirmed', hash: 'b'.repeat(64), content: { previousHash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ordered_transactions: [signed.txHash] } }) });
test("replies table (confirmTx, broadcastTx, getAddressNonce, getTransactionStatus, getTxByHash, getBlockByNumber) × (extra top-level or nested response member, forged writeProof, contradicting nested status or block number, rejected answer after dispatch): never confirmed/applied; a broadcast is accepted only when its extra still names the sent hash as taken and the envelope is exact, else outcome_unknown; the reservation stays live; another address's signCreate refuses signer_lane_busy; settlements 0", async t => {
  for (const [form, forge] of Object.entries(replyForms)) {
    for (const message of ['confirmTx', 'broadcastTx', 'getAddressNonce', 'getTransactionStatus', 'getTxByHash', 'getBlockByNumber']) {
      const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), label = `${message} with ${form}`;
      if (message === 'confirmTx') {
        replyFor(w, message, row => responseOf(forge(successfulConfirmation(row.body.params[0].data))));
        await assert.rejects(broadcastIn(w, signed), { code: 'outcome_unknown' }, label); assert.equal(w.node.broadcasts.length, 0, `${label}: dispatches 0`);
      } else if (message === 'broadcastTx') {
        // The forged member is on top of the node's answer to a write it took: src/libs/network/endpointExecution.ts of node build b4f11efe2.
        replyFor(w, message, row => { const { hash } = row.body.params[0].data.response.data.transaction;
          return responseOf(forge({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' } })); });
        if (TAKEN_FORMS.includes(form)) assert.deepEqual(await broadcastIn(w, signed), { status: 'accepted', txHash: signed.txHash }, label);
        else await assert.rejects(broadcastIn(w, signed), { code: 'outcome_unknown' }, label);
        assert.equal(w.node.broadcasts.length, 1, `${label}: one dispatch`);
      } else {
        // The nonce read is not part of proving an execution, so those bytes stay unexecuted for it.
        if (message !== 'getAddressNonce') applyWithoutBroadcast(w, signed);
        replyFor(w, message, () => responseOf(forge(readAnswers(signed)[message])));
        if (message === 'getAddressNonce') await assert.rejects(w.adapter.readAccountNonce(), error => ['node_reply_invalid', 'invalid_nonce'].includes(error.code), label);
        else assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending', label);
      }
      assert.deepEqual(w.approval.settlements, [], `${label}: settlements 0`); assert.equal((await recordOf(w)).active.signed.txHash, signed.txHash, `${label}: the reservation stays live`);
      await assert.rejects(signIn(w, evidenceInput(w, 'b')), { code: 'signer_lane_busy' }, label);
    }
  }
});

test("a node reply over 4 MiB is refused before it is decoded and a block listing more than 10,000 hashes is not trusted: the confirmation is unknown and the readback is pending", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), oversized = () => responseOf(ok('x'.repeat(4 * 1024 * 1024 + 1)));
  replyFor(w, 'confirmTx', oversized);
  await assert.rejects(broadcastIn(w, signed), { code: 'outcome_unknown' }); assert.equal(w.node.broadcasts.length, 0);
  applyWithoutBroadcast(w, signed); replyFor(w, 'getTxByHash', oversized);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending', 'oversized transaction');
  let executedRead = false; const crowded = readAnswers(signed).getBlockByNumber;
  crowded.response.content.ordered_transactions = [signed.txHash, ...Array(10_000).fill('c'.repeat(64))];
  w.reply = row => { if (messageOf(row) === 'getTxByHash') executedRead = true; if (executedRead && messageOf(row) === 'getBlockByNumber') return responseOf(crowded); };
  const answer = await w.adapter.readTransactionState(signed);
  assert.equal(answer.state, 'pending', 'oversized block list'); assert.equal(w.session.internalCauseOf(answer).code, 'readback_unverified');
  assert.deepEqual(spentIds(w), []);
});

test("broadcast with a never-settling fetch, aborted by the journal deadline: the call rejects, the signed bytes and authorization stay, and the next call is not blocked", async t => {
  const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w)), deadline = new AbortController();
  w.reply = row => { if (messageOf(row) === 'broadcastTx') { deadline.abort(new Error('TEST-deadline')); return new Promise(() => {}); } };
  await assert.rejects(broadcastIn(w, signed, { signal: deadline.signal }), error => error.code === 'outcome_unknown' && causeChain(error).some(link => /TEST-deadline/.test(link.message)));
  assert.equal((await recordOf(w)).active.signed.txHash, signed.txHash); assert.deepEqual(w.approval.settlements, []);
  prepareRetry(w, signed); assert.equal((await broadcastIn(w, signed)).status, 'accepted', 'the queue is free again');
});

test("a broadcast retried after an executed write whose settlement was not recorded sends nothing and opens no second authorization", async t => {
  const { faults, wrap } = failingJournal(), w = await replayWorld(t, { journalWrap: wrap }), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  faults.failPut = (key, value) => key.startsWith(RECORD_KEY_PREFIX) && value?.active === null;
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1'], 'the first authorization is already spent');
  await assert.rejects(broadcastIn(w, signed), { code: 'transaction_already_executed' });
  assertNothingSent(w); assert.equal(w.approval.prepared.length, 1, 'no second authorization was prepared');
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1'], 'only the first authorization is ever spent');
  assert.equal((await recordOf(w)).active, null);
});

test("a broadcast in a fresh composition after the authorization was settled spent and the reservation write was lost refuses already executed and opens no second authorization", async t => {
  const { faults, wrap } = failingJournal(), w = await replayWorld(t, { journalWrap: wrap }), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  faults.failPut = (key, value) => key.startsWith(RECORD_KEY_PREFIX) && value?.active === null;
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1'], 'the authorization is spent while the record still names it');
  await w.restart();
  await assert.rejects(broadcastIn(w, signed), { code: 'transaction_already_executed' });
  assertNothingSent(w); assert.equal(w.approval.prepared.length, 1, 'no second authorization was prepared');
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1'], 'only the first authorization is ever spent'); assert.equal((await recordOf(w)).active, null);
});

test("a broadcast whose authorization lookup is still waiting while a readback proves the execution and ends the reservation sends nothing and leaves no second authorization open", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  const reopen = w.approval.reopen;
  let reached, release;
  const waiting = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { release = resolve; });
  w.approval.reopen = async ledgerId => { reached(); await gate; return reopen(ledgerId); };
  const sending = broadcastIn(w, signed).then(() => null, error => error);
  await waiting;
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', 'the readback does not wait for the broadcast');
  release();
  assert.equal((await sending)?.code, 'approval_required'); assertNothingSent(w);
  assert.equal(w.approval.prepared.length, 1, 'no second authorization was prepared');
  assert.deepEqual(w.approval.entries.filter(row => !w.approval.settled.has(row.ledgerId)), [], 'no authorization is left open');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']); assert.equal((await recordOf(w)).active, null);
});

for (const [name, change] of [
  ['a status that is still pending', w => replyFor(w, 'getTransactionStatus', () => responseOf(ok({ state: 'pending' })))],
  ['an unknown status with another member', w => replyFor(w, 'getTransactionStatus', () => responseOf(ok({ state: 'unknown', blockNumber: 1 })))],
  ['an included status whose transaction the node does not serve', w => { applyWithoutBroadcast(w, w.signed); replyFor(w, 'getTxByHash', () => responseOf({ result: 400, response: 'error' })); }],
  ['an included CREATE whose storage program answer is incomplete', w => {
    applyWithoutBroadcast(w, w.signed); const scripted = w.node.intercept;
    w.node.intercept = row => (row.body === null ? responseOf({ success: true }) : scripted(row));
  }],
]) {
  test(`a replay whose released authorization meets ${name} cannot tell that the CREATE never ran, so it opens no second authorization and sends nothing`, async t => {
    const w = await replayWorld(t); w.signed = await signIn(w, evidenceInput(w));
    await w.approval.settle(w.approval.bindingOf('TEST-ledger-1'), 'released', 'TEST-operator-released');
    change(w);
    await assert.rejects(broadcastIn(w, w.signed), { code: 'approval_required' });
    assertNothingSent(w); assert.equal(w.approval.prepared.length, 1, 'no second authorization was prepared');
  });
}

test("after a spent settlement whose reservation write was lost and a restart, a replay that gets an incomplete storage program answer opens no second authorization, and the next readback leaves one authorization spent", async t => {
  const { faults, wrap } = failingJournal(), w = await replayWorld(t, { journalWrap: wrap }), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  faults.failPut = (key, value) => key.startsWith(RECORD_KEY_PREFIX) && value?.active === null;
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending');
  await w.restart();
  const scripted = w.node.intercept;
  w.node.intercept = row => (row.body === null ? responseOf({ success: true }) : scripted(row));
  await assert.rejects(broadcastIn(w, signed), { code: 'approval_required' });
  assertNothingSent(w); assert.equal(w.approval.prepared.length, 1, 'no second authorization was prepared');
  w.node.intercept = scripted;
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1'], 'one authorization is spent for the CREATE');
  assert.deepEqual(w.approval.entries.filter(row => !w.approval.settled.has(row.ledgerId)), [], 'no authorization is left open');
});

test("a stale unknown status for bytes whose authorization was settled spent and whose reservation write was lost refuses, binds no second authorization, and a valid execution read later leaves exactly one authorization spent", async t => {
  const { faults, wrap } = failingJournal(), w = await replayWorld(t, { journalWrap: wrap }), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  faults.failPut = (key, value) => key.startsWith(RECORD_KEY_PREFIX) && value?.active === null;
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1'], 'the first authorization is spent while the record still names it');
  let stale = true;
  w.reply = row => {
    if (messageOf(row) !== 'getTransactionStatus' || !stale) return undefined;
    stale = false; return responseOf(ok({ state: 'unknown' }));
  };
  await assert.rejects(broadcastIn(w, signed), error => error.code === 'approval_required' && causeChain(error).some(link => /TEST-ledger-1-already-spent/.test(link.message)));
  assertNothingSent(w); assert.equal(w.approval.prepared.length, 1, 'no second authorization was prepared');
  assert.equal((await recordOf(w)).active.approvalId, 'TEST-ledger-1', 'no second authorization was bound');
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1'], 'exactly one authorization is spent for the CREATE');
  assert.deepEqual(w.approval.entries.filter(row => !w.approval.settled.has(row.ledgerId)), [], 'no authorization is left open');
  assert.equal((await recordOf(w)).active, null);
});

test("an unknown status for a released authorization whose settled outcome the ledger cannot confirm refuses and binds no second authorization", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  await w.approval.settle(w.approval.bindingOf('TEST-ledger-1'), 'released', 'TEST-operator-released');
  const { settle } = w.approval; w.approval.settle = async () => { throw new Error('TEST-ledger-down'); };
  await assert.rejects(broadcastIn(w, signed), error => error.code === 'approval_required' && causeChain(error).some(link => /TEST-ledger-down/.test(link.message)));
  assertNothingSent(w); assert.equal(w.approval.prepared.length, 1, 'no second authorization was prepared');
  assert.equal((await recordOf(w)).active.approvalId, 'TEST-ledger-1', 'no second authorization was bound');
  w.approval.settle = settle;
});

test("the approval ledger double settles only a binding of its own authorization, as the seller ledger does: a bare id and another request text are refused and a spent one is not released", async t => {
  const w = await replayWorld(t); await signIn(w, evidenceInput(w));
  const binding = w.approval.bindingOf('TEST-ledger-1');
  await assert.rejects(w.approval.settle('TEST-ledger-1', 'released', 'TEST-bare-id'), { code: 'invalid_params' });
  await assert.rejects(w.approval.settle({ ledgerId: 'TEST-ledger-1', requestText: 'TEST-other-text' }, 'released', 'TEST-other-text'), { code: 'approval_reservation_unavailable' });
  assert.deepEqual(w.approval.settlements, [], 'a refused call settles nothing');
  await w.approval.settle(binding, 'spent', 'TEST-spent');
  await assert.rejects(w.approval.settle(binding, 'released', 'TEST-again'), /already-spent/);
});

test("an executed CREATE whose authorization the operator released ends its reservation without a spend, also after a restart, and the next evidence signs at the next nonce", async t => {
  for (const restart of [false, true]) {
    const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w, `released-${restart}`));
    applyWithoutBroadcast(w, signed);
    await w.approval.settle(w.approval.bindingOf('TEST-ledger-1'), 'released', 'TEST-operator-released');
    if (restart) await w.restart();
    assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', `restart ${restart}`);
    assert.equal((await recordOf(w)).active, null, 'the reservation ended'); assert.deepEqual(spentIds(w), [], 'the released authorization is never spent');
    assert.equal(w.approval.prepared.length, 1, 'no second authorization was prepared');
    assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', 'a repeated readback changes nothing');
    assert.equal((await signIn(w, evidenceInput(w, `next-${restart}`))).nonce, signed.nonce + 1);
  }
});

test("a replay of executed bytes whose authorization the operator released ends the reservation without a spend, refuses already executed and opens no second authorization", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  await w.approval.settle(w.approval.bindingOf('TEST-ledger-1'), 'released', 'TEST-operator-released');
  await assert.rejects(broadcastIn(w, signed), { code: 'transaction_already_executed' });
  assertNothingSent(w); assert.equal(w.approval.prepared.length, 1, 'no second authorization was prepared');
  assert.equal((await recordOf(w)).active, null, 'the reservation ended'); assert.deepEqual(spentIds(w), []);
});

test("an executed CREATE whose authorization the ledger still holds open stays reserved when the spend fails, and a released one is found only by the ledger's answer", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  const { settle, reopen } = w.approval; w.approval.settle = async () => { throw new Error('TEST-ledger-down'); };
  const first = await w.adapter.readTransactionState(signed);
  assert.equal(first.state, 'pending'); assert.equal(w.session.internalCauseOf(first).code, 'signer_settlement_failed');
  assert.equal((await recordOf(w)).active.approvalId, 'TEST-ledger-1', 'the reservation is kept');
  w.approval.reopen = async () => { throw Object.assign(new Error('TEST-ledger-down'), { code: 'TEST-other' }); };
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending', 'an unreadable ledger never ends the reservation');
  assert.equal((await recordOf(w)).active.approvalId, 'TEST-ledger-1');
  w.approval.reopen = reopen; w.approval.settle = settle;
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied'); assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
});

test("a confirmed transaction whose storage program is absent or differs from the CREATE is pending, and the matching program is applied", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), { content: created } = JSON.parse(signed.signedTransaction), operation = created.data[1];
  applyWithoutBroadcast(w, signed);
  const program = answer => { w.node.intercept = row => (row.body === null ? answer(row) : undefined); };
  const complete = change => ({ success: true, data: operation.data, owner: created.from, programName: operation.programName, storageAddress: created.to, metadata: operation.metadata, ...change });
  for (const [name, answer] of [
    ['absent', () => new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })],
    ['without data', () => responseOf({ success: true })],
    ['other data', () => responseOf(complete({ data: { TEST: 'other' } }))],
    ['other owner', () => responseOf(complete({ owner: `0x${'9'.repeat(64)}` }))],
    ['other program name', () => responseOf(complete({ programName: 'TEST-other' }))],
    ['no storage address or metadata', () => responseOf(complete({ storageAddress: undefined, metadata: undefined }))],
    ['other storage address', () => responseOf(complete({ storageAddress: `stor-${'9'.repeat(40)}` }))],
    ['other metadata', () => responseOf(complete({ metadata: { ...operation.metadata, logicalAddress: 'dacs4:other' } }))],
    ['other content hash in the metadata', () => responseOf(complete({ metadata: { ...operation.metadata, contentHash: 'f1'.repeat(32) } }))]]) {
    program(answer);
    assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending', name);
    assert.deepEqual(spentIds(w), [], `${name}: nothing is spent`);
  }
  program(() => responseOf(complete({})));
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', 'the program this CREATE made');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
  w.node.intercept = null;
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.ok(w.node.calls.some(row => row.body === null && row.url.endsWith(`/storage-program/${created.to}`)), 'the program was read at the CREATE\'s storage address');
});

test("a storage program that names only its creating transaction or only its interactions, another creating transaction or interactions without the CREATE is pending; both naming the CREATE is applied", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), { hash, content: created } = JSON.parse(signed.signedTransaction), operation = created.data[1];
  applyWithoutBroadcast(w, signed);
  const serve = provenance => { w.node.intercept = row => (row.body === null ? responseOf({ success: true, data: operation.data, owner: created.from, programName: operation.programName,
    storageAddress: created.to, metadata: operation.metadata, ...provenance }) : undefined); };
  for (const [name, provenance] of [['the creating transaction alone', { createdByTx: hash }], ['the interactions alone', { interactionTxs: [hash] }],
    ['another creating transaction', { createdByTx: 'c'.repeat(64), interactionTxs: [hash] }], ['interactions without the CREATE', { createdByTx: hash, interactionTxs: ['c'.repeat(64)] }]]) {
    serve(provenance);
    assert.equal((await w.adapter.readTransactionState(signed)).state, 'pending', name); assert.deepEqual(spentIds(w), [], `${name}: nothing is spent`);
  }
  serve({ createdByTx: hash, interactionTxs: ['c'.repeat(64), hash] });
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied'); assert.deepEqual(spentIds(w), ['TEST-ledger-1']);
});

test("signCreate reads the fees only after the node's chain identity matches the pinned one", async t => {
  const w = await adapterWorld(t);
  sdkMessage(w, 'getBlockByNumber', row => (row.body.params[0].data.blockNumber === 0 ? answerWith({ number: 0, status: 'confirmed', hash: 'd'.repeat(64), content: {} }) : undefined));
  await assert.rejects(signIn(w, evidenceInput(w)));
  assert.deepEqual(w.node.calls.filter(row => ['getNetworkInfo', 'getNetworkParameters'].includes(row.body?.params[0].message)), [], 'no fee input was read from the foreign chain');
  assert.equal((await recordOf(w)).active, null, 'the reservation was retired'); assert.equal(w.signsInsideSign, 0);
});

test("a readback with the kept bytes of an executed CREATE answers applied after the reservation ended and after a newer CREATE executed, also after a restart, and a hash that was never held stays pending", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.equal((await recordOf(w)).active, null, 'the first readback ended the reservation');
  const newer = await signIn(w, evidenceInput(w, 'b'));
  applyWithoutBroadcast(w, newer);
  assert.equal((await w.adapter.readTransactionState(newer)).state, 'applied');
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', 'the older CREATE still reads applied');
  await w.restart();
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', 'applied again after a restart');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1', 'TEST-ledger-2'], 'each authorization settled once'); assert.equal((await recordOf(w)).floor, newer.nonce + 1);
  assert.equal((await w.adapter.readTransactionState({ txHash: 'c'.repeat(64) })).state, 'pending');
});

test("signCreate waits for the signer lock a native write holds to issue, then refuses when the write was retained under it", async t => {
  const w = await replayWorld(t), signer = signerOf(w), lane = nativeWalletLaneKey(TP1_APPROVED_IDENTITY_RECORD, signer);
  let startNativeWrite;
  const nativeWriteStarts = new Promise(resolve => { startNativeWrite = resolve; });
  const issuing = w.journal().withWalletLock(signerReservationKey(TP1_APPROVED_IDENTITY_RECORD, signer), async () => {
    await nativeWriteStarts; await w.journal().put(lane, { stage: 'broadcast-started', hash: 'a'.repeat(64) });
  });
  await settle();
  const outcome = assert.rejects(signIn(w, evidenceInput(w)), { code: 'signer_lane_busy' });
  for (let turn = 0; turn < 20; turn += 1) await settle();
  assert.equal(await recordOf(w), null, 'nothing is reserved while a native write holds the signer lock');
  startNativeWrite(); await issuing; await outcome;
  assert.equal(await recordOf(w), null, 'no reservation was made'); assert.equal(w.signsInsideSign, 0, 'nothing was signed');
});

test("a 55 KB evidence executes and the next 55 KB evidence signs at the next nonce", async t => {
  const w = await replayWorld(t), big = label => evidenceInput(w, label, { artifact: { TEST: 'x'.repeat(55_000) } });
  const first = await signIn(w, big('a'));
  applyWithoutBroadcast(w, first);
  assert.equal((await w.adapter.readTransactionState(first)).state, 'applied');
  assert.equal((await signIn(w, big('b'))).nonce, first.nonce + 1);
});

test("broadcast checks the node's chain identity before confirmTx: a node now serving another chain gets no confirmation, the approval sees nothing and nothing is broadcast", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  w.approval.confirmResult = true;
  replyFor(w, 'getBlockByNumber', row => (row.body.params[0].data.blockNumber === 0 ? answerWith({ number: 0, status: 'confirmed', hash: 'd'.repeat(64), content: {} }) : undefined));
  await assert.rejects(broadcastIn(w, signed), error => !codes(error).includes('outcome_unknown'));
  assert.equal(w.node.confirms.length, 0, 'no confirmTx'); assert.equal(w.approval.confirmations.length, 0, 'the approval saw no confirmation');
  assert.equal(w.node.broadcasts.length, 0, 'no broadcastTx');
  assert.equal((await recordOf(w)).active.signed.txHash, signed.txHash, 'the bytes stay held');
});

test("a broadcast whose reservation ended while the approval checked its confirmation refuses retained_transaction_invalid and sends nothing", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  // The CREATE executes and a readback ends its reservation while the approval is still deciding.
  w.approval.confirmResult = async () => {
    applyWithoutBroadcast(w, signed);
    assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
    return true;
  };
  await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
  assert.equal(w.node.broadcasts.length, 0, 'no broadcastTx');
});

test("a broadcast that reaches its send while another holder has the signer lock waits for it, and sends nothing when that holder ended the reservation", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), key = signerReservationKey(TP1_APPROVED_IDENTITY_RECORD, signerOf(w));
  let holder, heldLock;
  const lockAcquired = new Promise(resolve => { heldLock = resolve; });
  // The holder stands for a native write's broadcast claim or a readback's consume: it takes the signer lock after
  // confirmation (before dispatchHeld reaches its send) and ends the reservation only some turns after the approval answered.
  w.approval.confirmResult = async () => {
    holder = w.journal().withWalletLock(key, async () => {
      heldLock();
      for (let turn = 0; turn < 20; turn += 1) await settle();
      const record = await recordOf(w);
      await w.journal().put(key, { ...record, revision: record.revision + 1, floor: record.active.nonce + 1, active: null });
    });
    await lockAcquired;
    return true;
  };
  await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
  await holder;
  assert.equal(w.node.broadcasts.length, 0, 'no broadcastTx');
});

const withoutMembers = (record, ...names) => Object.fromEntries(Object.entries(record).filter(([key]) => !names.includes(key)));
const APPROVAL_CONTENT_KEYS = ['kind', 'action', 'artifactKind', 'jobId', 'owner', 'wallet', 'logicalAddress', 'storageAddress', 'programName', 'contentHash', 'envelopeHash',
  'exactCreate', 'nonce', 'timestamp', 'network', 'chainIdentity', 'debit'];

test("the payment-evidence CREATE metadata carries the session's networkBinding", async t => {
  const w = await adapterWorld(t), input = evidenceInput(w), binding = w.session.transport.transportBinding;
  assert.ok(binding?.bindingId, 'the seller transport has an Agreement source binding');
  const { content } = JSON.parse((await signIn(w, input)).signedTransaction);
  assert.equal(content.network, TP1_APPROVED_IDENTITY_RECORD.network);
  assert.equal(content.chainIdentity, TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
  const { networkBinding, ...metadata } = content.data[1].metadata;
  assert.deepEqual(metadata, { logicalAddress: input.logicalAddress, artifactKind: input.artifactKind, contentHash: input.receiptContentHash, envelopeHash: sha(canonicalize(input.artifact)) });
  assert.equal(canonicalize(networkBinding), canonicalize(binding), 'the metadata carries the session transport binding');
  const [asked] = w.approval.prepared;
  assert.deepEqual(Object.keys(asked.content), APPROVAL_CONTENT_KEYS, 'no approval content member is added');
  assert.equal(asked.content.debit.totalOs, FULL_DEBIT_OS, 'the debit is unchanged');
  assert.equal(canonicalize(JSON.parse(asked.content.exactCreate).metadata.networkBinding), canonicalize(binding), 'the approved CREATE carries the binding');
});

test("the payment-evidence adapter refuses construction without a transport binding", async t => {
  const w = await adapterWorld(t), entriesBefore = JSON.stringify(await w.journal().entries());
  let addressReads = 0;
  const demos = { getAddress: () => { addressReads++; return signerOf(w); } };
  const { createPaymentEvidenceCreateAdapter } = await import('../src/wallet/node-payment-evidence-adapter.mjs');
  for (const transportBinding of [undefined, null, 'TEST-binding', []]) {
    assert.throws(() => createPaymentEvidenceCreateAdapter({ approval: w.approval, demos, journal: w.journal(), pins: TP1_APPROVED_IDENTITY_RECORD, transportBinding }),
      error => error instanceof TypeError && error.message === 'transport_binding_required', JSON.stringify(transportBinding) ?? 'undefined');
  }
  assert.equal(addressReads, 0, 'the wallet was not read');
  assert.deepEqual(w.approval.prepared, [], 'nothing was asked');
  assert.equal(w.signsInsideSign, 0, 'nothing was signed');
  assert.equal(JSON.stringify(await w.journal().entries()), entriesBefore, 'the journal is unchanged');
});

test("a node that serves the evidence program without the networkBinding member is refused at readback", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), { content: created } = JSON.parse(signed.signedTransaction), operation = created.data[1];
  applyWithoutBroadcast(w, signed);
  const { networkBinding, ...withoutBinding } = operation.metadata;
  assert.ok(networkBinding, 'the signed CREATE carries the binding');
  w.node.intercept = row => (row.body === null ? responseOf({ success: true, data: operation.data, owner: created.from, programName: operation.programName,
    storageAddress: created.to, metadata: withoutBinding }) : undefined);
  const answer = await w.adapter.readTransactionState(signed);
  assert.equal(answer.state, 'pending');
  assert.equal(w.session.internalCauseOf(answer).code, 'readback_unverified');
  assert.deepEqual(spentIds(w), [], 'nothing is spent');
  assertNothingSent(w);
});

// The signed CREATE as an adapter that did not yet write the source binding planned it: four metadata members and no network or
// chain identity in its content, signed by the same wallet.
async function fourMemberPlan(w, current) {
  const { network, chainIdentity, ...content } = JSON.parse(current.signedTransaction).content;
  const { networkBinding, ...metadata } = content.data[1].metadata;
  assert.ok(network && chainIdentity && networkBinding, 'the current CREATE carries all three members');
  const operation = { ...content.data[1], metadata };
  content.data = ['storageProgram', operation];
  content.gcr_edits = content.gcr_edits.map(edit => (edit.type === 'storageProgram' ? { ...edit, context: { ...edit.context, data: { variables: operation, metadata } } } : edit));
  const wallet = await signingWallet(w), hash = sha(JSON.stringify(content));
  return { hash, content, signature: { type: 'ed25519', data: `0x${wallet.signBytes(Buffer.from(hash)).toString('hex')}` } };
}

test("a retained pre-change plan is replayed byte for byte", async t => {
  const w = await replayWorld(t), current = await signIn(w, evidenceInput(w));
  const [[key, record]] = (await w.journal().entries()).filter(([name]) => name.startsWith(RECORD_KEY_PREFIX));
  const legacy = await fourMemberPlan(w, current), legacyText = JSON.stringify(legacy), asked = JSON.parse(record.active.approvalIntent);
  const legacyRequest = JSON.stringify({ ...asked, content: { ...asked.content, exactCreate: JSON.stringify(legacy.content.data[1]) } });
  w.approval.entries[0].requestText = legacyRequest;
  await w.journal().put(key, { ...record, revision: record.revision + 1,
    active: { ...record.active, approvalIntent: legacyRequest, unsentHash: legacy.hash, signed: { ...record.active.signed, txHash: legacy.hash, projectionText: legacyText } } });
  await w.restart();
  const signaturesBefore = w.signsInsideSign, preparedBefore = w.approval.prepared.length;
  assert.deepEqual(await broadcastIn(w, { signedTransaction: legacyText, txHash: legacy.hash }), { status: 'accepted', txHash: legacy.hash });
  assert.deepEqual(w.node.broadcasts.map(tx => JSON.stringify(tx)), [legacyText], 'the retained bytes were sent once, unchanged');
  assert.equal(w.signsInsideSign, signaturesBefore, 'nothing was signed again');
  assert.equal(w.approval.prepared.length, preparedBefore, 'no new plan was asked for');
  assert.equal((await recordOf(w)).active.signed.projectionText, legacyText, 'the reservation still holds the retained bytes');
});

test('kept bytes without a usable block height are not covered by their approval and are not sent', async t => {
  const heights = { 'the kept height': [undefined, true], 'no height': [null, false], 'a height that is text': ['1', false], 'a negative height': [-1, false], 'a broken height': [0.5, false] };
  for (const [name, [height, sent]] of Object.entries(heights)) {
    const w = await replayWorld(t), current = await signIn(w, evidenceInput(w)), wallet = await signingWallet(w);
    const [[key, record]] = (await w.journal().entries()).filter(([entry]) => entry.startsWith(RECORD_KEY_PREFIX));
    const { reference_block: signedHeight, ...rest } = JSON.parse(current.signedTransaction).content;
    const content = height === null ? rest : { ...rest, reference_block: height ?? signedHeight }, txHash = sha(JSON.stringify(content));
    const kept = JSON.stringify({ hash: txHash, content, signature: { type: 'ed25519', data: `0x${wallet.signBytes(Buffer.from(txHash)).toString('hex')}` } });
    await w.journal().put(key, { ...record, revision: record.revision + 1, active: { ...record.active, unsentHash: txHash, signed: { ...record.active.signed, txHash, projectionText: kept } } });
    await w.restart();
    const sending = broadcastIn(w, { signedTransaction: kept, txHash });
    if (sent) assert.deepEqual(await sending, { status: 'accepted', txHash }, name);
    else await assert.rejects(sending, error => error.code === 'approval_required' && error.cause?.code === 'approval_mismatch', name);
    assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], sent ? [1, 1] : [0, 0], name);
    assert.equal((await recordOf(w)).active.signed.projectionText, kept, `${name}: the reservation still holds the kept bytes`);
  }
});

test("the payment-evidence readback admits a node that omits network and chain identity and refuses one that changes them", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  applyWithoutBroadcast(w, signed);
  const listed = liveBlock([signed.txHash]), executedWith = change => liveExecuted(signed, { content: change(JSON.parse(signed.signedTransaction).content) });
  const refused = {
    'another network': content => ({ ...content, network: 'TEST-network' }),
    'another chain identity': content => ({ ...content, chainIdentity: 'd'.repeat(64) }),
    'no network and another chain identity': content => ({ ...withoutMembers(content, 'network'), chainIdentity: 'd'.repeat(64) }),
  };
  for (const [name, change] of Object.entries(refused)) {
    serveReadback(w, executedWith(change), listed);
    const answer = await w.adapter.readTransactionState(signed);
    assert.equal(answer.state, 'pending', name); assert.equal(w.session.internalCauseOf(answer).code, 'readback_unverified', name);
  }
  assert.deepEqual(spentIds(w), []);
  serveReadback(w, executedWith(content => withoutMembers(content, 'network', 'chainIdentity')), listed);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', 'an executed copy without both members');
  assertNothingSent(w);

  const dropping = await adapterWorld(t), original = dropping.nodeDemosPrototype.sign;
  t.mock.method(dropping.nodeDemosPrototype, 'sign', function signWithoutNetwork(rawTx, options) {
    return Reflect.apply(original, this, [{ ...rawTx, content: withoutMembers(rawTx.content, 'network') }, options]);
  });
  await assert.rejects(signIn(dropping, evidenceInput(dropping)), error => codes(error).includes('payload_mismatch'));
  assert.equal(dropping.signsInsideSign, 0, 'nothing was signed'); assert.equal((await recordOf(dropping)).active, null);
  assertNothingSent(dropping);
});

test("a payment-evidence CREATE whose reference block the node returns in attrs is applied, and is pending when that value is missing, malformed or another one, when the content holds another one, or when a signed field differs", async t => {
  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w)), tx = JSON.parse(signed.signedTransaction), served = liveExecuted(signed);
  assert.equal(tx.content.reference_block, 1); assert.deepEqual(served.attrs, { reference_block: 1 });
  assert.equal(Object.hasOwn(served.content, 'reference_block'), false);
  applyWithoutBroadcast(w, signed);
  const refused = {
    'no attrs value': { attrs: {} }, 'another value': { attrs: { reference_block: 2 } }, 'a text value': { attrs: { reference_block: '1' } },
    'another value in the content': { content: { ...served.content, reference_block: 2 } },
    'the content and attrs disagree': { content: { ...served.content, reference_block: 1 }, attrs: { reference_block: 2 } },
    'another amount': { content: { ...served.content, amount: 1 } }, 'another nonce': { content: { ...served.content, nonce: '2' } },
    'another recipient': { content: { ...served.content, to: `stor-${'a'.repeat(40)}` } },
  };
  for (const [name, change] of Object.entries(refused)) {
    serveReadback(w, { ...served, ...change }, liveBlock([signed.txHash]));
    const answer = await w.adapter.readTransactionState(signed);
    assert.equal(answer.state, 'pending', name); assert.equal(w.session.internalCauseOf(answer).code, 'readback_unverified', name);
  }
  assert.deepEqual(spentIds(w), []); assert.notEqual((await recordOf(w)).active, null, 'the reservation still holds the signed bytes');
  serveReadback(w, served, liveBlock([signed.txHash]));
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.deepEqual(spentIds(w), ['TEST-ledger-1']); assertNothingSent(w);
});

test("unknown transaction status decoding treats older and current 404 envelopes as not executed, rejects near misses, and finds inclusion once after two current misses", async t => {
  const currentUnknown = checkedThroughBlock => ({
    result: 404,
    response: { state: 'unknown', checkedThroughBlock },
    extra: { reason: 'not_found' },
    require_reply: false,
  });
  const olderUnknown = { result: 200, response: { state: 'unknown' }, extra: '', require_reply: false };
  const nearMisses = [
    ['extra member', { ...currentUnknown(5), unexpected: true }, 'node_reply_invalid'],
    ['checkedThroughBlock as text', currentUnknown('5'), 'node_reply_invalid'],
    ['negative checkedThroughBlock', currentUnknown(-1), 'node_reply_invalid'],
    ['another reason', { ...currentUnknown(5), extra: { reason: 'other' } }, 'node_reply_invalid'],
    ['result 200 with checkedThroughBlock', { result: 200, response: { state: 'unknown', checkedThroughBlock: 5 }, extra: '', require_reply: false }, 'readback_unverified'],
    ['result 404 with null', { result: 404, response: null, extra: { reason: 'not_found' }, require_reply: false }, 'node_reply_invalid'],
  ];

  const w = await replayWorld(t), signed = await signIn(w, evidenceInput(w));
  for (const [label, envelope] of [['older', olderUnknown], ['current 404', currentUnknown(5)]]) {
    replyFor(w, 'getTransactionStatus', () => responseOf(envelope));
    const state = await w.adapter.readTransactionState(signed);
    assert.equal(state.state, 'pending', label);
    assert.equal(w.session.internalCauseOf(state).code, 'transaction_not_executed', label);
  }
  assert.notEqual((await recordOf(w)).active, null, 'an unknown status never frees the signer reservation');

  await w.approval.settle(w.approval.bindingOf('TEST-ledger-1'), 'released', 'TEST-operator-released');
  for (const [label, envelope, expectedCode] of nearMisses) {
    replyFor(w, 'getTransactionStatus', () => responseOf(envelope));
    const state = await w.adapter.readTransactionState(signed);
    assert.equal(state.state, 'pending', label);
    assert.equal(w.session.internalCauseOf(state).code, expectedCode, label);
    await assert.rejects(broadcastIn(w, signed), { code: 'approval_required' }, label);
  }
  assertNothingSent(w);
  assert.equal(w.approval.prepared.length, 1, 'near misses open no second authorization');

  replyFor(w, 'getTransactionStatus', () => responseOf(currentUnknown(5)));
  const replayed = await broadcastIn(w, signed);
  assert.deepEqual(replayed, { status: 'accepted', txHash: signed.txHash });
  assert.equal(w.signsInsideSign, 1, 'replay sends the saved bytes without signing anew');

  const w2 = await replayWorld(t), signed2 = await signIn(w2, evidenceInput(w2));
  applyWithoutBroadcast(w2, signed2);
  let misses = 0;
  w2.reply = row => {
    if (messageOf(row) === 'getTransactionStatus' && misses < 2) {
      misses += 1;
      return responseOf(currentUnknown(misses));
    }
    return undefined;
  };
  for (let i = 0; i < 2; i += 1) {
    const pending = await w2.adapter.readTransactionState(signed2);
    assert.equal(pending.state, 'pending');
    assert.equal(w2.session.internalCauseOf(pending).code, 'transaction_not_executed');
  }
  assert.deepEqual(spentIds(w2), []);
  assert.equal((await w2.adapter.readTransactionState(signed2)).state, 'applied');
  assert.deepEqual(spentIds(w2), ['TEST-ledger-1']);
  assert.equal((await recordOf(w2)).active, null);
  assertNothingSent(w2);
});

test('an unfinished lane names only a readable hash and reads it before an evidence approval', async t => {
  const w = await adapterWorld(t), lane = nativeWalletLaneKey(TP1_APPROVED_IDENTITY_RECORD, signerOf(w));
  const { binding: networkBinding } = await w.session.transport.binding({ phase: 'bind', address: signerOf(w) });
  const hash = 'a'.repeat(64), reads = [];
  w.node.intercept = row => {
    const call = row.body?.params[0];
    if (call?.message === 'getTransactionStatus') reads.push(call.data.hash);
  };
  for (const value of [undefined, 'unknown', [hash], hash]) {
    const row = { stage: 'broadcast-accepted', networkBinding, nonce: 1, signedTransaction: { content: { from: signerOf(w), type: 'native' } } };
    if (value !== undefined) row.hash = value;
    await w.journal().put(lane, row);
    await assert.rejects(w.adapter.approveAhead(evidenceInput(w)), error => {
      assert.equal(error.code, 'signer_lane_busy');
      assert.equal(error.details?.hash, value === hash ? hash : undefined);
      return true;
    });
  }
  assert.deepEqual(reads, [hash]);
  assert.equal(await recordOf(w), null);
  assert.equal(w.approval.prepared.length, 0);
  assertNothingSent(w);
});

test('another evidence reservation names its signed hash and uses one evidence readback', async t => {
  const w = await adapterWorld(t), first = await signIn(w, evidenceInput(w)), reads = [];
  w.node.intercept = row => {
    const call = row.body?.params[0];
    if (call?.message !== 'getTransactionStatus') return;
    reads.push(call.data.hash);
    throw new Error('TEST-status-unavailable');
  };
  await assert.rejects(w.adapter.approveAhead(evidenceInput(w, 'b')), error =>
    error.code === 'signer_lane_busy' && error.details?.hash === first.txHash && error.message.includes(first.txHash));
  assert.deepEqual(reads, [first.txHash]);
  assert.equal(w.signsInsideSign, 1);
  assert.equal((await recordOf(w)).active.signed.txHash, first.txHash);
  assertNothingSent(w);
});

test('only proof for the named write permits another claim and each hash is checked once', async () => {
  const { claimEvidenceLane, keptNumber } = await import('../src/wallet/payment-evidence-intake.mjs');
  const hash = 'a'.repeat(64), other = 'b'.repeat(64), signal = new AbortController().signal;
  for (const [result, claims] of [
    [{ disposition: 'included', receipt: { hash: other } }, 1],
    [{ disposition: 'pending', hash }, 1],
    [{ disposition: 'failed', hash, resolved: true }, 1],
    [{ disposition: 'failed', hash, resolved: false, neverExecuted: true }, 1],
    [{ disposition: 'failed', hash, resolved: true, consumedByHash: other }, 1],
    [{ disposition: 'failed', hash, resolved: true, neverExecuted: true }, 2],
    [{ disposition: 'included', receipt: { hash } }, 2],
  ]) {
    const calls = [];
    let attempts = 0;
    const reserve = async () => { attempts++; throw keptNumber(hash); };
    const transport = { binding: async input => { calls.push(input); return result; } };
    await assert.rejects(claimEvidenceLane(reserve, transport, 'account', signal), { code: 'signer_lane_busy' });
    assert.equal(attempts, claims);
    assert.deepEqual(calls, [{ phase: 'readback', address: 'account', hash }]);
  }
});

test("no socket or DNS lookup leaves the process in the adapter suite", () => {
  assert.deepEqual(egress.attempts, []);
});

test('a native signature after ahead approval keeps its number through the evidence pass', async t => {
  const w = await adapterWorld(t), input = evidenceInput(w);
  const { approval } = await w.adapter.approveAhead(input);
  const native = await inPass(w, () => w.send());
  assert.equal(native.error.code, 'signer_lane_busy');
  const before = w.signsInsideSign;
  assert.ok(before > 0);
  await assert.rejects(inPass(w, () => w.adapter.signCreate(input, { approval })), { code: 'signer_lane_busy' });
  assert.equal(w.signsInsideSign, before);
  assert.equal(w.node.broadcasts.length, 0);
  assert.equal((await recordOf(w)).active, null);
});

test('a five-member dropped SettlementEvidence enforces the safety margin, sets finalDispatch before send, and never releases or re-signs', async t => {
  const dropWith = (w, signed, onCheckHead) => {
    const now = w.clock.now() + 5000;
    w.clock.now = () => now;
    let confirmed = false;
    const state = { drops: 0 };
    w.reply = async row => {
      if (messageOf(row) === 'confirmTx') { confirmed = true; return; }
      const { message, data } = row.body.params[0];
      if (data?.hash !== signed.txHash || w.node.applied.has(signed.txHash)) return;
      if (message === 'getTransactionStatus') {
        if (confirmed) { state.drops++; onCheckHead?.(); }
        return responseOf(confirmed ? ok(nodeDrop(w.node.head))
          : { result: 404, response: { state: 'unknown', checkedThroughBlock: w.node.head }, require_reply: false, extra: { reason: 'not_found' } });
      }
      if (message === 'getTxByHash') return responseOf({ result: 404, response: null, require_reply: false,
        extra: { reason: 'not_found', checkedThroughBlock: w.node.head } });
    };
    return state;
  };
  // Margin gate: inside margin refuses; old form is unchanged at same height.
  {
    const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
    const end = JSON.parse(signed.signedTransaction).content.reference_block + EXECUTION_WINDOW_BLOCKS;
    keepBroadcastsOffChain(w);
    await broadcastIn(w, signed);
    w.node.head = end - SAFETY_MARGIN_BLOCKS;
    const d = dropWith(w, signed);
    const before = await recordOf(w);
    await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
    await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
    assert.equal(d.drops, 2);
    assert.deepEqual(await recordOf(w), before);
    assert.deepEqual([w.signsInsideSign, w.node.broadcasts.length, w.approval.settlements.length], [1, 1, 0]);
    // Old form still allowed at the same height.
    prepareRetry(w, signed);
    await broadcastIn(w, signed);
    assert.deepEqual([w.signsInsideSign, w.node.broadcasts.length, w.approval.settlements.length], [1, 2, 0]);
  }
  // Margin gate inside checkHead when head advances into margin after initial check.
  {
    const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
    const end = JSON.parse(signed.signedTransaction).content.reference_block + EXECUTION_WINDOW_BLOCKS;
    keepBroadcastsOffChain(w);
    await broadcastIn(w, signed);
    w.node.head = end - SAFETY_MARGIN_BLOCKS - 1;
    let seen = 0;
    const d = dropWith(w, signed, () => { if (++seen === 2) w.node.head = end - SAFETY_MARGIN_BLOCKS; });
    await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
    assert.equal(d.drops, 2);
    assert.deepEqual([w.signsInsideSign, w.node.broadcasts.length, w.approval.settlements.length], [1, 1, 0]);
  }
  // Once per mark: five-member drop on bounded build sets finalDispatch before broadcastTx; crash after mark blocks retry; failed confirm sends 0.
  {
    const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
    keepBroadcastsOffChain(w);
    await broadcastIn(w, signed);
    // Failed confirmation sends nothing.
    dropWith(w, signed);
    replyFor(w, 'confirmTx', () => { throw new Error('TEST-confirm-down'); });
    await assert.rejects(broadcastIn(w, signed), { code: 'outcome_unknown' });
    assert.equal(w.node.broadcasts.length, 1);
    assert.equal((await recordOf(w)).active.finalDispatch, undefined);
    // Now allow confirm, crash right after finalDispatch is saved (before broadcastTx).
    let crashed = false, targetHash = null;
    const w2 = await retryWorld(t, { journalWrap: journal => new Proxy(journal, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === 'put') return async (storedKey, storedValue) => {
        await Reflect.apply(value, target, [storedKey, storedValue]);
        if (targetHash && storedKey.startsWith(RECORD_KEY_PREFIX) && storedValue?.active?.finalDispatch === targetHash && !crashed) {
          crashed = true;
          throw new Error('TEST-crash-after-mark');
        }
      };
      if (key === 'get') return storedKey => {
        if (crashed && storedKey.startsWith(RECORD_KEY_PREFIX)) throw new Error('TEST-process-stopped');
        return Reflect.apply(value, target, [storedKey]);
      };
      return typeof value === 'function' ? value.bind(target) : value;
    } }) });
    const signed2 = await signIn(w2, evidenceInput(w2));
    targetHash = signed2.txHash;
    keepBroadcastsOffChain(w2);
    await broadcastIn(w2, signed2);
    dropWith(w2, signed2);
    await assert.rejects(broadcastIn(w2, signed2), { code: 'signer_reservation_uncertain' });
    assert.equal(crashed, true);
    assert.equal(w2.node.broadcasts.length, 1);
    crashed = false; // process restarts cleanly and reads persisted journal
    await w2.restart();
    assert.equal((await recordOf(w2)).active.finalDispatch, signed2.txHash);
    await assert.rejects(broadcastIn(w2, signed2), { code: 'retained_transaction_invalid' });
    assert.deepEqual([w2.signsInsideSign, w2.node.broadcasts.length, w2.approval.settlements.length], [1, 1, 0]);
    assert.equal((await recordOf(w2)).active.signed.closed, undefined);
  }
});

test('a five-member dropped SettlementEvidence counts its margin from the signed reference block even when a later reference is saved', async t => {
  const setup = async savedOffset => {
    const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
    const signedAt = JSON.parse(signed.signedTransaction).content.reference_block;
    const saved = signedAt + savedOffset, fiveEnd = signedAt + EXECUTION_WINDOW_BLOCKS - SAFETY_MARGIN_BLOCKS;
    assert.ok(saved > signedAt && saved < fiveEnd, 'saved reference lies above signed and inside the signed margin');
    const offChain = row => responseOf({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: row.body.params[0].data.response.data.transaction.hash, disposition: 'mempool' } });
    w.reply = row => {
      if (messageOf(row) === 'confirmTx') return responseOf(successfulConfirmation(row.body.params[0].data, { reference_block: saved }));
      if (messageOf(row) === 'broadcastTx') return offChain(row);
    };
    await broadcastIn(w, signed);
    assert.equal(w.node.applied.has(signed.txHash), false);
    assert.equal((await recordOf(w)).active.signed.referenceBlock, saved);
    assert.equal((await recordOf(w)).active.finalDispatch, undefined);
    return { w, signed, saved, fiveEnd, offChain };
  };
  const dropRetry = (w, signed, saved, offChain) => {
    const now = w.clock.now() + 5000;
    w.clock.now = () => now;
    let confirmed = false;
    const state = { drops: 0 };
    w.reply = row => {
      if (messageOf(row) === 'confirmTx') {
        confirmed = true;
        return responseOf(successfulConfirmation(row.body.params[0].data, { reference_block: saved }));
      }
      if (messageOf(row) === 'broadcastTx') return offChain(row);
      const { message, data } = row.body.params[0];
      if (data?.hash !== signed.txHash || w.node.applied.has(signed.txHash)) return;
      if (message === 'getTransactionStatus') {
        if (confirmed) state.drops++;
        return responseOf(confirmed ? ok(nodeDrop(w.node.head))
          : { result: 404, response: { state: 'unknown', checkedThroughBlock: w.node.head }, require_reply: false, extra: { reason: 'not_found' } });
      }
      if (message === 'getTxByHash') return responseOf({ result: 404, response: null, require_reply: false,
        extra: { reason: 'not_found', checkedThroughBlock: w.node.head } });
    };
    return state;
  };
  // Head at the signed limit (fiveEnd): refused, nothing sent.
  {
    const { w, signed, saved, fiveEnd, offChain } = await setup(5);
    w.node.head = fiveEnd;
    const before = await recordOf(w);
    const d = dropRetry(w, signed, saved, offChain);
    await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
    assert.equal(d.drops, 1);
    assert.deepEqual(await recordOf(w), before);
    assert.deepEqual([w.signsInsideSign, w.node.broadcasts.length, w.approval.settlements.length], [1, 1, 0]);
  }
  // Head one block inside the signed limit (fiveEnd - 1): sent once with the final mark.
  {
    const { w, signed, saved, fiveEnd, offChain } = await setup(5);
    w.node.head = fiveEnd - 1;
    const d = dropRetry(w, signed, saved, offChain);
    assert.deepEqual(await broadcastIn(w, signed), { status: 'accepted', txHash: signed.txHash });
    assert.equal(d.drops, 2);
    assert.equal((await recordOf(w)).active.finalDispatch, signed.txHash);
    assert.deepEqual(w.node.broadcasts.map(tx => JSON.stringify(tx)), [signed.signedTransaction, signed.signedTransaction]);
    assert.deepEqual([w.signsInsideSign, w.node.broadcasts.length, w.approval.settlements.length], [1, 2, 0]);
    dropRetry(w, signed, saved, offChain);
    await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
    assert.equal(w.node.broadcasts.length, 2);
  }
});

for (const ahead of [false, true]) {
  test(`with an approval by hand${ahead ? ' asked ahead of the send' : ''}, a five-member drop seen only before the confirmation keeps the margin and final mark`, async t => {
    // Reads before the confirmation answer with the reason, all later ones without it.
    const attempt = async head => {
      const w = await retryWorld(t, { approval: recordingApproval({ manual: true }) }), signed = await signIn(w, evidenceInput(w));
      const end = JSON.parse(signed.signedTransaction).content.reference_block + EXECUTION_WINDOW_BLOCKS;
      keepBroadcastsOffChain(w);
      await broadcastIn(w, signed);
      assert.equal((await recordOf(w)).active.approvalId, null);
      w.node.head = head(end);
      const now = w.clock.now() + 5000, seen = { before: 0, after: 0 };
      w.clock.now = () => now;
      let confirmed = false;
      w.reply = row => {
        if (messageOf(row) === 'confirmTx') { confirmed = true; return; }
        const { message, data } = row.body.params[0];
        if (data?.hash !== signed.txHash || w.node.applied.has(signed.txHash)) return;
        if (message === 'getTransactionStatus') { seen[confirmed ? 'after' : 'before']++; return responseOf(ok(confirmed ? { state: 'dropped' } : nodeDrop(w.node.head))); }
        if (message === 'getTxByHash') return responseOf({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: w.node.head } });
      };
      const send = async () => broadcastIn(w, signed, ahead ? await inPass(w, () => w.adapter.approveSendAhead(signed)) : undefined);
      return { w, signed, seen, send, before: await recordOf(w) };
    };
    {
      const { w, seen, send, before } = await attempt(end => end - SAFETY_MARGIN_BLOCKS);
      await assert.rejects(send(), { code: 'retained_transaction_invalid' });
      assert.ok(seen.before > 0 && seen.after > 0);
      assert.deepEqual(await recordOf(w), before);
      assert.deepEqual([w.signsInsideSign, w.node.broadcasts.length, w.approval.settlements.length], [1, 1, 0]);
    }
    {
      const { w, signed, seen, send } = await attempt(end => end - SAFETY_MARGIN_BLOCKS - 1);
      assert.deepEqual(await send(), { status: 'accepted', txHash: signed.txHash });
      assert.ok(seen.before > 0 && seen.after > 0);
      assert.equal((await recordOf(w)).active.finalDispatch, signed.txHash);
      assert.deepEqual(w.node.broadcasts.map(tx => JSON.stringify(tx)), [signed.signedTransaction, signed.signedTransaction]);
      assert.deepEqual([w.signsInsideSign, w.approval.settlements.length], [1, 0]);
    }
  });
}

test('a five-member drop at the first read followed by the old form at the last read keeps the margin and final mark', async t => {
  const mixedDrop = (w, signed, onFirstDrop) => {
    const now = w.clock.now() + 5000;
    w.clock.now = () => now;
    let confirmed = false, drops = 0;
    w.reply = row => {
      if (messageOf(row) === 'confirmTx') { confirmed = true; return; }
      const { message, data } = row.body.params[0];
      if (data?.hash !== signed.txHash || w.node.applied.has(signed.txHash)) return;
      if (message === 'getTransactionStatus') {
        if (!confirmed) return responseOf({ result: 404, response: { state: 'unknown', checkedThroughBlock: w.node.head }, require_reply: false, extra: { reason: 'not_found' } });
        const reply = ++drops === 1 ? nodeDrop(w.node.head) : { state: 'dropped' };
        if (drops === 1) onFirstDrop?.();
        return responseOf(ok(reply));
      }
      if (message === 'getTxByHash') return responseOf({ result: 404, response: null, require_reply: false,
        extra: { reason: 'not_found', checkedThroughBlock: w.node.head } });
    };
    return () => drops;
  };
  // Margin holds when head advances to the margin boundary between the five-member first read and the old-form last read.
  {
    const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
    const end = JSON.parse(signed.signedTransaction).content.reference_block + EXECUTION_WINDOW_BLOCKS;
    keepBroadcastsOffChain(w);
    await broadcastIn(w, signed);
    w.node.head = end - SAFETY_MARGIN_BLOCKS - 1;
    const before = await recordOf(w);
    const drops = mixedDrop(w, signed, () => { w.node.head = end - SAFETY_MARGIN_BLOCKS; });
    await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
    assert.equal(drops(), 2);
    assert.deepEqual(await recordOf(w), before);
    assert.deepEqual([w.signsInsideSign, w.node.broadcasts.length, w.approval.settlements.length], [1, 1, 0]);
  }
  // Final mark holds when the head stays inside the margin and the last read falls back to the old form.
  {
    const w = await retryWorld(t), signed = await signIn(w, evidenceInput(w));
    const end = JSON.parse(signed.signedTransaction).content.reference_block + EXECUTION_WINDOW_BLOCKS;
    keepBroadcastsOffChain(w);
    await broadcastIn(w, signed);
    w.node.head = end - SAFETY_MARGIN_BLOCKS - 1;
    const drops = mixedDrop(w, signed);
    assert.deepEqual(await broadcastIn(w, signed), { status: 'accepted', txHash: signed.txHash });
    assert.equal(drops(), 2);
    assert.equal((await recordOf(w)).active.finalDispatch, signed.txHash);
    assert.deepEqual(w.node.broadcasts.map(tx => JSON.stringify(tx)), [signed.signedTransaction, signed.signedTransaction]);
    assert.deepEqual([w.signsInsideSign, w.node.broadcasts.length, w.approval.settlements.length], [1, 2, 0]);
    prepareRetry(w, signed);
    await assert.rejects(broadcastIn(w, signed), { code: 'retained_transaction_invalid' });
    assert.equal(w.node.broadcasts.length, 2);
  }
});
