// Join invariants for paid approvals across blocks, keyless CREATE retirement,
// retained native payment settlement, payment-evidence approvals without a
// block height, and the public branch's hold and status rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { installPurchaseAdmissionHook } from './helpers/purchase-admission-hook.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

installPurchaseAdmissionHook();
const { BOUND_PIN_VERSION, signPayment } = await import('./helpers/native-payment-relay.mjs');
const standIns = installRetainedReadbackStandIns();
const { agreementRequest, setPurchaseAdmission } = await import('./helpers/tp1-node-fixture.mjs');
const { openPass } = await import('./helpers/effect-gate-world.mjs');
const { adapterWorld, assertNothingSent, evidenceInput, recordOf, replayWorld, responseOf } = await import('./helpers/payment-evidence-adapter-world.mjs');
const { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } = await import('./helpers/keystore-world.mjs');
const { agreementCreateWorld } = await import('./helpers/agreement-create-world.mjs');
const { passiveNativeWorld } = await import('./helpers/passive-native-world.mjs');
const { retainedLaneWorld, IDENTITY } = await import('./helpers/retained-native-lane-world.mjs');
const { createPurchaseService } = await import('../src/index.mjs');
const { agreementRequestHash, readClaimedAgreementCreate, retireUnsentAgreementCreate } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, nativeWalletLaneKey, registerHeldTransportFacade } = await import('../src/wallet/devnet-native-transport.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { createEffectHistory } = await import('../src/wallet/effect-history.mjs');
const { keyCallLane, walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');

const code = (expected) => (error) => error?.code === expected;
const CURRENT_UNKNOWN = (checkedThroughBlock) => ({
  result: 404,
  response: { state: 'unknown', checkedThroughBlock },
  extra: { reason: 'not_found' },
  require_reply: false,
});
const NEAR_MISS_200 = { result: 200, response: { state: 'unknown', checkedThroughBlock: 5 }, extra: '', require_reply: false };
const NEAR_MISS_NO_EXTRA = { result: 200, response: { state: 'unknown' } };
const CONFIRMING = [['p1', 'signed'], ['p1', 'confirm-started']];
const differentSignature = (tx) => ({ ...tx, signature: { ...tx.signature, data: tx.signature.data.slice(2) } });

function tempJournal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-join-test-'));
  const storeDir = join(dir, 'journal');
  mkdirSync(storeDir, { mode: 0o700 });
  const journal = openDurableWalletJournal({ path: join(storeDir, 'wallet.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  return journal;
}

function agreementCreateRequest(network, plan) {
  return {
    kind: DEVNET_AGREEMENT_KIND,
    profile: DEVNET_AGREEMENT_PROFILE,
    network,
    owner: plan.writer,
    artifactKind: plan.artifactKind ?? plan.artifact.artifactType,
    jobId: plan.artifact.jobId,
    logicalAddress: plan.logicalAddress,
    contentHash: plan.hash,
    envelopeHash: plan.envelopeHash,
    transaction: plan.payload,
  };
}

async function seedIssuedAgreementPlan(t, { withRpc = true } = {}) {
  const w = agreementCreateWorld(t);
  const id = w.purchase();
  let issued = null;
  w.onPut = (key, value) => {
    if (key.startsWith('sr2/adapter/') && value.stage === 'handoff-issued') issued = value;
  };
  w.at = (point) => { if (point === 'handoff') throw new Error('TEST-stop-before-key'); };
  await w.submit(id);
  w.at = undefined;
  assert.ok(issued, 'handoff was issued');
  await w.cancel(id);
  let sourceCapability = w.source;
  if (!withRpc) {
    sourceCapability = Object.freeze(Object.fromEntries(Object.entries(w.source).filter(([name]) => name !== 'rpc')));
    registerHeldTransportFacade(sourceCapability, w.source);
  }
  const { pins } = sourceCapability;
  const laneKey = walletLaneKey(walletLane({ network: 'testnet', chainIdentity: IDENTITY, address: issued.owner }));
  const requestHash = agreementRequestHash(agreementCreateRequest('testnet', issued));
  const keyRowKey = walletLaneKey(keyCallLane({ network: 'testnet', chainIdentity: IDENTITY, address: issued.owner, nativeAddress: issued.nativeAddress }));
  await w.journal.put(keyRowKey, { stage: 'request-taken', requestHash, nonce: issued.nonce, requestId: 'TEST-req-1' });
  const proof = { writer: issued.writer, logicalAddress: issued.logicalAddress, agreementHash: issued.hash, recorded: false, unfetched: false };
  const config = { rpcUrl: pins.endpoint, network: 'testnet', journal: w.journal, sourceCapability };
  const planKey = `sr2/adapter/${issued.planId}`;
  return { w, id, config, proof, issued, planKey, journal: w.journal, laneKey, keyRowKey, requestHash, pins, owner: issued.owner };
}

test('an uncertain send stays held although the key-call record alone would free it', async (t) => {
  t.after(() => setPurchaseAdmission('testnet-tp1'));
  setPurchaseAdmission('testnet-tp1');

  // 1a. Signed CREATE bytes in dispatch history keep the handoff held even when the key-call row is request-taken.
  {
    const s = await seedIssuedAgreementPlan(t, { withRpc: true });
    let recordedCalls = 0;
    const lane = nativeWalletLaneKey(s.pins, s.owner);
    const bytes = Buffer.from(JSON.stringify({ content: { to: s.issued.nativeAddress, nonce: s.issued.nonce } })).toString('base64');
    await createEffectHistory({ journal: s.journal }).append({ lane, artifactHash: 'b'.repeat(64), passId: 'TEST-pass', operationId: 'TEST-op', state: 'signed', bytes, pinVersion: s.pins.pinVersion });
    await assert.rejects(retireUnsentAgreementCreate(s.config, s.proof, () => { recordedCalls += 1; }), code('agreement_handoff_issued'));
    assert.equal(recordedCalls, 0);
    assert.equal((await s.journal.get(s.planKey)).stage, 'handoff-issued');
    assert.equal((await s.journal.get(s.keyRowKey)).stage, 'request-taken');
  }

  // 1b. Unreadable signed history bytes count as signed and keep the handoff held.
  {
    const s = await seedIssuedAgreementPlan(t, { withRpc: true });
    const lane = nativeWalletLaneKey(s.pins, s.owner);
    await createEffectHistory({ journal: s.journal }).append({ lane, artifactHash: 'c'.repeat(64), passId: 'TEST-pass', operationId: 'TEST-op', state: 'signed', bytes: Buffer.from('not-json').toString('base64'), pinVersion: s.pins.pinVersion });
    await assert.rejects(retireUnsentAgreementCreate(s.config, s.proof, () => {}), code('agreement_handoff_issued'));
    assert.equal((await s.journal.get(s.planKey)).stage, 'handoff-issued');
  }

  // 1c. A non-sending source (no rpc) cannot prove unsigned from empty history even with request-taken.
  {
    const s = await seedIssuedAgreementPlan(t, { withRpc: false });
    await assert.rejects(retireUnsentAgreementCreate(s.config, s.proof, () => {}), code('agreement_handoff_issued'));
    assert.equal((await s.journal.get(s.planKey)).stage, 'handoff-issued');
  }

  // 1d. An uncertain record on the wallet lane for this Agreement keeps the handoff held even with request-taken.
  {
    const s = await seedIssuedAgreementPlan(t, { withRpc: true });
    await s.journal.put(s.laneKey, { stage: 'broadcast-started', nonce: s.issued.nonce, signedTransaction: { content: { to: s.issued.nativeAddress, nonce: s.issued.nonce } } });
    await assert.rejects(retireUnsentAgreementCreate(s.config, s.proof, () => {}), code('agreement_signed_record_present'));
    assert.equal((await s.journal.get(s.planKey)).stage, 'handoff-issued');
  }

  // 1e. With every condition met, retirement closes the key-call row and a retired plan is never read back as claimed.
  {
    const s = await seedIssuedAgreementPlan(t, { withRpc: true });
    const calls = [];
    assert.deepEqual(await retireUnsentAgreementCreate(s.config, s.proof, (reqHash, refused) => calls.push([reqHash, refused])), { retired: true });
    assert.deepEqual(calls, [[undefined, true]]);
    assert.equal((await s.journal.get(s.planKey)).stage, 'denied-unsigned');
    assert.deepEqual(await s.journal.get(s.keyRowKey), { stage: 'key-closed', requestHash: s.requestHash });
    const intent = { logicalAddress: s.issued.logicalAddress, artifact: s.issued.artifact, writer: s.issued.writer, artifactKind: 'Agreement', jobId: s.issued.jobId, receiptContentHash: s.issued.hash };
    const claim = { planId: s.issued.planId, nonce: s.issued.nonce, nativeAddress: s.issued.nativeAddress, requestHash: s.requestHash, feeCeilingOs: '50000000000' };
    assert.equal(await readClaimedAgreementCreate(s.config, intent, claim), null);
  }

  // 1f. A host stop or purchase admission hold (public branch rule) blocks retirement even when the key-call row would free it.
  {
    const s = await seedIssuedAgreementPlan(t, { withRpc: true });
    setPurchaseAdmission('held');
    await assert.rejects(s.w.retire(s.id), code('profile_not_admitted'));
    assert.equal((await s.journal.get(s.planKey)).stage, 'handoff-issued');

    setPurchaseAdmission('testnet-tp1');
    s.w.stop.on = true;
    await assert.rejects(s.w.retire(s.id), code('writes_stopped'));
    assert.equal((await s.journal.get(s.planKey)).stage, 'handoff-issued');

    s.w.stop.on = false;
    assert.deepEqual(await s.w.retire(s.id), { retired: true });
    assert.equal((await s.journal.get(s.planKey)).stage, 'denied-unsigned');
  }
});

test('an approval that survives new blocks does not end a hold of the public branch early', async (t) => {
  t.after(() => setPurchaseAdmission('testnet-tp1'));
  setPurchaseAdmission('testnet-tp1');

  // 2a. Payment-evidence CREATE approved without referenceBlock stays held under public-branch 404/near-miss unknown answers across new blocks.
  {
    const w = await replayWorld(t);
    const input = evidenceInput(w);
    const signed = await (await openPass(w)).run(() => w.adapter.signCreate(input));
    for (const [label, envelope, expectedCode, head] of [
      ['404 unknown at block 2', CURRENT_UNKNOWN(5), 'transaction_not_executed', 2],
      ['404 unknown at block 6', CURRENT_UNKNOWN(5), 'transaction_not_executed', 6],
      ['near-miss 200 unknown at block 8', NEAR_MISS_200, 'readback_unverified', 8],
    ]) {
      w.node.head = head;
      w.reply = (row) => (row.body?.params?.[0]?.message === 'getTransactionStatus' ? responseOf(envelope) : undefined);
      const state = await w.adapter.readTransactionState(signed);
      assert.equal(state.state, 'pending', label);
      assert.equal(w.session.internalCauseOf(state).code, expectedCode, label);
      assert.notEqual((await recordOf(w)).active, null, `${label}: reservation stays held`);
      await assert.rejects(w.adapter.approveAhead(evidenceInput(w, 'second')), code('signer_lane_busy'), label);
    }
    assertNothingSent(w);
  }

  // 2b. A height-less payment-evidence approveAhead hold surviving new blocks cannot bypass a host stop or admission hold.
  {
    let stopped = false;
    const w = await adapterWorld(t, { stopped: () => stopped });
    const input = evidenceInput(w);
    const { approval: hold } = await w.adapter.approveAhead(input);
    w.node.head = 4; // new blocks arrived; hold is still current while open
    assert.equal(hold.revision(), hold.approvalHash);

    stopped = true;
    assert.equal(hold.revision(), null, 'stop invalidates the block-surviving approval hold');
    await assert.rejects((await openPass(w)).run(() => w.adapter.signCreate(input, { approval: hold })), code('approval_required'));
    assert.equal(w.signsInsideSign, 0);
    assertNothingSent(w);

    stopped = false;
    await hold.release();
    const { approval: secondHold } = await w.adapter.approveAhead(input);
    w.node.head = 6;
    setPurchaseAdmission('held');
    await assert.rejects((await openPass(w)).run(() => w.adapter.signCreate(input, { approval: secondHold })), code('profile_not_admitted'));
    assert.equal(w.signsInsideSign, 0);
    assertNothingSent(w);
    setPurchaseAdmission('testnet-tp1');
  }

  // 2c. A buyer paid-write permit that survives new blocks cannot bypass a purchase admission hold or host stop.
  {
    let stopped = false;
    const ksPath = keystoreDir(t).file();
    const w = await keystoreWorld(t, ksPath, { stopped: () => stopped });
    const counts = await buildCountingSigns(t, w);
    const request = await agreementRequest(w);
    const fee = { feeCeilingOs: '50000000000' };

    const preview1 = await w.session.preparePaidWrite(request, fee);
    const permit1 = await w.session.authorizePaidWrite(preview1.prepared, preview1.content);
    w.node.head += 2;
    setPurchaseAdmission('held');
    await assert.rejects(inPlainPass(w, () => w.session.wallet.request(request, { paidApproval: permit1 })), code('profile_not_admitted'));
    assert.equal(counts.inSign, 0);
    assert.equal(w.node.broadcasts.length, 0);
    setPurchaseAdmission('testnet-tp1');

    const preview2 = await w.session.preparePaidWrite(request, fee);
    const permit2 = await w.session.authorizePaidWrite(preview2.prepared, preview2.content);
    w.node.head += 2;
    stopped = true;
    const stoppedOutcome = await inPlainPass(w, () => w.session.wallet.request(request, { paidApproval: permit2 })).then(
      (value) => ({ ok: value.success, code: value.error?.code }),
      (error) => ({ ok: false, code: error?.code }),
    );
    assert.deepEqual(stoppedOutcome, { ok: false, code: 'writes_stopped' });
    assert.equal(counts.inSign, 0);
    assert.equal(w.node.broadcasts.length, 0);
    stopped = false;

    const wOpen = await keystoreWorld(t, keystoreDir(t).file(), { stopped: () => false });
    const countsOpen = await buildCountingSigns(t, wOpen);
    const openReq = await agreementRequest(wOpen);
    const preview3 = await wOpen.session.preparePaidWrite(openReq, fee);
    const permit3 = await wOpen.session.authorizePaidWrite(preview3.prepared, preview3.content);
    wOpen.node.head += 2;
    const sent = await inPlainPass(wOpen, () => wOpen.session.wallet.request(openReq, { paidApproval: permit3 }));
    assert.equal(sent.success, true);
    assert.equal(countsOpen.inSign, 1);
    assert.equal(wOpen.node.broadcasts.length, 1);
  }
});

test('a payment found from the wallet own bytes settles once and never under the other side hold rule by accident', async (t) => {
  t.after(() => setPurchaseAdmission('testnet-tp1'));
  setPurchaseAdmission('testnet-tp1');

  // 3a. observeRetainedTransfer respects the public branch's strict unknown transaction status decoding.
  {
    const journal = tempJournal(t);
    let statusEnvelope = CURRENT_UNKNOWN(5);
    const native = passiveNativeWorld({
      journal,
      onFetch: (message) => (message === 'getTransactionStatus' ? responseOf(statusEnvelope) : undefined),
    });
    t.after(() => native.source.close());
    await native.seed();
    const reader = native.source.chainReader();
    const tx = { hash: native.transaction.hash, content: { ...native.transaction.content, amount: String(native.transaction.content.amount), nonce: Number(native.transaction.content.nonce), timestamp: Number(native.transaction.content.timestamp) } };
    const lane = nativeWalletLaneKey(native.source.pins, tx.content.from);
    const bytes = Buffer.from(JSON.stringify(tx)).toString('base64');
    await createEffectHistory({ journal }).append({ lane, artifactHash: sha256Hex(JSON.stringify(tx)), passId: 'TEST-pass', operationId: 'TEST-op', state: 'signed', bytes, pinVersion: native.source.pins.pinVersion });
    const binding = await native.source.observeBinding();
    await journal.put(lane, { stage: 'broadcast-accepted', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, networkBinding: binding });
    await journal.put(`devnet/native-transfer/${tx.hash}`, { stage: 'broadcast-accepted', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, networkBinding: binding });

    const notFound = await reader.observeRetainedTransfer({ from: tx.content.from, payload: { content: tx.content } });
    assert.equal(notFound.status, 'not-found');

    for (const bad of [NEAR_MISS_200, NEAR_MISS_NO_EXTRA]) {
      statusEnvelope = bad;
      const seen = await reader.observeRetainedTransfer({ from: tx.content.from, payload: { content: tx.content } });
      assert.equal(seen.status, 'unavailable');
    }
  }

  // 3b. A hold or host stop landing mid-flight during settleRetainedPayment blocks the DB save; once lifted it settles once and frees the wallet.
  {
    const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
    const p = await w.issue('TEST-join-settle');
    const request = await signPayment(w, p);
    await w.recordPasses(request.tx, CONFIRMING);
    w.chainNonce = p.expectedNonce;
    const saved = async () => JSON.stringify([w.rows(), await w.durable.entries()]);
    const before = await saved();

    // The node must return the exact signature kept with the payment.
    w.node.set(p, differentSignature(request.tx));
    const unproven = await w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId });
    assert.deepEqual([unproven.operation.status, unproven.verification], ['payment_handoff', { outcome: 'chain_unavailable' }]);
    assert.equal(await saved(), before, 'a different signature saves nothing');
    w.node.set(p, { ...request.tx, mode: 'executed' });

    // Hold lands mid-flight during passivePaymentRead.
    const hold1 = w.holdNodeRead();
    const settling1 = w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId });
    await hold1.reached;
    setPurchaseAdmission('held');
    hold1.release();
    await assert.rejects(settling1, code('profile_not_admitted'));
    assert.equal(await saved(), before, 'mid-flight admission hold saves nothing');
    setPurchaseAdmission('testnet-tp1');

    // Host stop lands mid-flight during passivePaymentRead.
    const hold2 = w.holdNodeRead();
    const settling2 = w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId });
    await hold2.reached;
    w.stop = true;
    hold2.release();
    await assert.rejects(settling2, code('writes_stopped'));
    assert.equal(await saved(), before, 'mid-flight host stop saves nothing');
    w.stop = false;

    // Hold lands inside withNativePaymentLane: its entry check has passed, and assertReady reads the lane's record under the lane lock. The
    // passive read before it never uses this journal get, so only the check inside the save can refuse here.
    const hold3 = w.holdJournalGet(), journalGets = w.counters.journalGets;
    const settling3 = w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId });
    // A settlement that ends before it reaches the lane's record ends the wait and shows its own result.
    await Promise.race([hold3.reached, settling3]);
    assert.equal(w.counters.journalGets, journalGets + 1, 'the settlement waits at its first read of the lane record');
    setPurchaseAdmission('held');
    hold3.release();
    await assert.rejects(settling3, code('profile_not_admitted'));
    assert.equal(await saved(), before, 'an admission hold inside the payment lane saves nothing');
    setPurchaseAdmission('testnet-tp1');

    // Wallet is still blocked until settled.
    await assert.rejects(w.handOff('TEST-still-blocked', { createNonce: w.chainNonce }), code('unresolved_payment'));

    // Once open, settles exactly once, repeat is idempotent, and next purchase handoff succeeds.
    const settled = await w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId });
    assert.equal(settled.operation.status, 'settled_verified');
    assert.equal(settled.verification.outcome, 'verified');
    assert.equal(settled.verification.txHash, request.hash);
    assert.equal(settled.verification.nativeNonceResolved, true);
    const reports = w.history(p).filter((event) => event.type === 'broadcast_reported').map((event) => event.data);
    assert.deepEqual(reports, [{ txHash: request.hash, source: 'retained-native-journal' }]);
    const afterFirst = await saved();
    const repeat = await w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId });
    assert.equal(repeat.verification.outcome, 'verified');
    assert.equal(await saved(), afterFirst);
    await w.handOff('TEST-after-settle', { createNonce: w.chainNonce }, p);
  }
});

test('verifyDealPassive supports both the joined anchor stage and retained payment stage and refuses holds on both', async (t) => {
  t.after(() => setPurchaseAdmission('testnet-tp1'));
  setPurchaseAdmission('testnet-tp1');

  // Anchor stage verified (public branch) and unavailable when held via the public admitted service.
  const anchorWorld = agreementCreateWorld(t);
  const anchorId = anchorWorld.purchase();
  await anchorWorld.submit(anchorId);
  const publicAnchorService = createPurchaseService({
    ...anchorWorld.options,
    admission: { binding: {}, currentLocal: () => ({}) },
  });
  const anchorVerified = await publicAnchorService.verifyDealPassive({ accountId: anchorWorld.accountId, operationId: anchorId, stage: 'anchor' });
  assert.equal(anchorVerified.status, 'verified');
  assert.equal(anchorVerified.stage, 'anchor');
  setPurchaseAdmission('held');
  assert.deepEqual(
    await publicAnchorService.verifyDealPassive({ accountId: anchorWorld.accountId, operationId: anchorId, stage: 'anchor' }),
    { status: 'unavailable', stage: 'anchor', operationId: anchorId },
  );
  setPurchaseAdmission('testnet-tp1');

  // Retained payment stage without saved hash verified (our branch) and unavailable when held.
  const payWorld = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const payOp = await payWorld.issue('TEST-join-passive');
  const request = await signPayment(payWorld, payOp);
  await payWorld.recordPasses(request.tx, CONFIRMING);
  payWorld.chainNonce = payOp.expectedNonce;
  payWorld.node.set(payOp, differentSignature(request.tx));
  assert.deepEqual(
    await payWorld.service.verifyDealPassive({ accountId: payWorld.accountId, operationId: payOp.operationId, stage: 'payment' }),
    { status: 'unavailable', stage: 'payment', operationId: payOp.operationId },
  );
  payWorld.node.set(payOp, { ...request.tx, mode: 'executed' });
  const payVerified = await payWorld.service.verifyDealPassive({ accountId: payWorld.accountId, operationId: payOp.operationId, stage: 'payment' });
  assert.deepEqual(payVerified, {
    status: 'verified',
    stage: 'payment',
    operationId: payOp.operationId,
    evidence: { txHash: request.hash, nonce: payOp.expectedNonce, chainIdentity: IDENTITY },
  });
  setPurchaseAdmission('held');
  assert.deepEqual(
    await payWorld.service.verifyDealPassive({ accountId: payWorld.accountId, operationId: payOp.operationId, stage: 'payment' }),
    { status: 'unavailable', stage: 'payment', operationId: payOp.operationId },
  );
});
