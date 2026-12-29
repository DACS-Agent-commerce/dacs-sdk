// A completed public purchase whose payment process dies at each point of the wallet call, and its restart. The parent drives the
// purchase to its handoff and makes every seller request; a child process makes only the wallet call and is killed at a held node
// request or a hook; the parent reopens the world over the same files and rechecks. No restart sends, approves or guards again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { routeEntries, savedAnswer, savedCommandBody } from '../../packages/dacs-client/src/dacs/delegated-commands.mjs';
import { captureServers } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { walletLane } from '../../packages/dacs-client/src/wallet/wallet-lane.mjs';
import { world as walletWorld } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { FIRST_CLAIM_STOP_CODE, beginCompletedPurchase, completedWorld, crashCut, driveCompletedPurchase, payCompletedPurchase, protocolStatus, readBuyerEvents,
  resumeCompletedPurchase, savedOperation, sellerAuthorityOf, sellerRequestsOf, sellerRoutesOf, submitCompletedAgreement } from './client-purchase.mjs';

// A crash test drives the delegated session start, the cut and a restart, and a recovered payment's seller delivery follows it.
const CRASH_TIMEOUT_MS = 120_000;
const CUTS = Object.freeze({
  beforeApprover: { hold: { method: 'getNetworkInfo', phase: 'request' } },
  beforeConfirm: { hold: { method: 'confirmTx', phase: 'request' } },
  beforeBroadcast: { hold: { method: 'broadcastTx', phase: 'request' } },
  answerLost: { hold: { method: 'broadcastTx', phase: 'response' } },
  walletReturned: { stopAt: 'afterWalletReturned' },
  eventsWritten: { stopAt: 'afterEventsWritten' },
});
const RETAINED = 'retained-native-journal';
const nativeSends = (broadcasts) => broadcasts.filter((tx) => tx.content.type === 'native');
const heldHash = (run) => run.held.body.params[0].data.response.data.transaction.hash;
const kinds = (path) => readBuyerEvents(path).map((frame) => frame.kind);
const requestOf = ({ operationId, token }) => ({ operationId, token });
const intentRow = (world, hash) => world.journal.get(`devnet/native-transfer/${hash}`);
// The payments commands among the requests a host saw.
const paymentClaims = (seen) => sellerRoutesOf(seen).filter((route, index) => seen[index].method === 'POST' && route === DACS_SELLER_HTTP_PATHS.payments);

/** Throws unless exactly one native transfer reached the node. */
function assertOneNativeSend(broadcasts) {
  assert.equal(nativeSends(broadcasts).length, 1, 'one native transfer reached the node');
}

/**
 * Throws unless the saved purchase `operationId` asked the seller again for its payment: every payments command after the first
 * names the first command's ID as `reaskOf` and carries its payload byte for byte, and the newest answer has a ready delivery.
 */
function assertReasked(world, operationId) {
  const entries = routeEntries(savedOperation(world, operationId).state.protocol, DACS_SELLER_HTTP_PATHS.payments).reverse();
  const [[firstId, first], ...reasks] = entries, payload = canonicalize(savedCommandBody(first).body.payload);
  assert.ok(reasks.length >= 1, 'the payment was asked again');
  assert.equal(first.reaskOf, undefined, 'the first payments command is no re-ask');
  for (const [requestId, entry] of reasks) {
    assert.deepEqual([entry.reaskOf, canonicalize(savedCommandBody(entry).body.payload)], [firstId, payload], `${requestId}: a re-ask of the first command with its payload`);
  }
  assert.ok(['delivery-ready', 'delivered'].includes(savedAnswer(entries.at(-1)[1]).delivery?.status), 'the newest answer has a ready delivery');
}

function laneOf(world) {
  const { pins } = sellerAuthorityOf(world).built.settlement;
  return walletLane({ network: pins.network, chainIdentity: pins.chainIdentity, address: world.wallet.getPublicAccount().address });
}

function assertNoReceipt(world, run) {
  const view = protocolStatus(world, requestOf(run));
  assert.equal(Object.hasOwn(view, 'payment'), false, 'no payment receipt');
  assert.equal(Object.hasOwn(view, 'paymentRecovery'), false, 'no recovery receipt');
}

// The parent's restart after a cut: the world reopened over the node and the same files, the purchase still at its handoff with no
// receipt, and the second handoff and the second lane call both refused for the issued payment.
async function restart(run) {
  const world = await run.reopen(), request = requestOf(run);
  const saved = savedOperation(world, run.operationId);
  assert.deepEqual({ status: saved.status, stage: saved.state.protocol.stage }, { status: 'payment_handoff', stage: 'seller-committed' });
  assertNoReceipt(world, run);
  const again = await world.service.prepareHandoff(request);
  assert.deepEqual({ payload: again.payload, refused: again.refused }, { payload: null, refused: 'native_payment_already_issued' });
  await assert.rejects(world.service.nativePaymentLane({ ...request, key: laneOf(world) }), { code: 'native_payment_already_issued' });
  return world;
}

// What every restart keeps: nothing the buyer signed reaches the node after the cut, no question to the reopened world's approver
// and one guard and one attempt. The seller's own CREATEs for a payment the restart recovered may follow.
function assertNothingSentAgain(run, world) {
  const buyer = world.wallet.getPublicAccount().address;
  assert.deepEqual(run.node.broadcasts.slice(run.broadcastsAtCut).filter((tx) => tx.content.from === buyer), [], 'nothing the buyer signed reached the node after the cut');
  assert.deepEqual(world.approver.seen, [], 'the reopened wallet was never asked');
  const frames = kinds(run.paths.buyerEventsPath);
  assert.equal(frames.filter((kind) => kind === 'guard-issue').length, 1, 'one guard');
  assert.equal(frames.filter((kind) => kind === 'approval-attempt').length, 1, 'one approval attempt');
}

// The resume of a cut whose transfer the node accepted: the journal's hash is attached and verified by readback, both receipts name it
// with the retained-journal source, and the node holds that one transfer.
async function assertRecoveredByReadback(run, world) {
  const [transfer] = nativeSends(run.node.broadcasts);
  const resumed = await resumeCompletedPurchase(world, run.operationId, run.token);
  assert.deepEqual({ status: resumed.status, paymentHash: resumed.paymentHash, recoverySource: resumed.recoverySource },
    { status: 'settled_verified', paymentHash: transfer.hash, recoverySource: RETAINED });
  assert.ok(run.node.applied.has(transfer.hash), 'the attached hash is the applied transfer');
  assert.ok(deliveredVerified(savedOperation(world, run.operationId)), 'the reopened buyer verified delivery for the recovered payment');
  const { payment, paymentRecovery } = protocolStatus(world, requestOf(run));
  assert.deepEqual({ payment: payment.txHash, recovery: paymentRecovery.txHash, source: paymentRecovery.source }, { payment: transfer.hash, recovery: transfer.hash, source: RETAINED });
  assertOneNativeSend(run.node.broadcasts);
}

// Holds the first storage CREATE the seller broadcasts after the buyer's native transfer (its payment evidence): the node applies it
// and reads it as not yet included. Returns a reader of the held hash.
function holdSellerEvidence(node) {
  let held = null;
  node.reply = async (row) => {
    const call = row.body?.params?.[0];
    if (held !== null || call?.extra !== 'broadcastTx') return undefined;
    const tx = call.data.response.data.transaction;
    if (tx.content.type === 'storageProgram' && nativeSends(node.broadcasts).length > 0) {
      held = tx.hash;
      node.holdInclusion(held);
    }
    return undefined;
  };
  return () => held;
}

// Replaces the world's service by one that records each call by name, in order; `decide[name](count, forward)` answers a call in
// place of forwarding it. Returns `{ calls, count(name), real }`.
function countCalls(world, decide = {}) {
  const real = world.service, calls = [], counted = {};
  const count = (name) => calls.filter((entry) => entry === name).length;
  for (const name of Object.keys(real)) {
    const value = real[name];
    counted[name] = typeof value !== 'function' ? value : (...args) => {
      calls.push(name);
      const forward = () => value.apply(real, args);
      return decide[name] ? decide[name](count(name), forward) : forward();
    };
  }
  world.service = counted;
  return { calls, count, real };
}

const deliveredVerified = (operation) => operation.status === 'settled_verified' && operation.state.protocol.stage === 'delivery-ready';

test('a completed public purchase journals the original native transfer before broadcast', async (t) => {
  const { node, world, paths } = await completedWorld(t);
  let atBroadcast = null, atReturn = null;
  node.reply = async (row) => {
    const tx = row.body?.params?.[0]?.extra === 'broadcastTx' ? row.body.params[0].data.response.data.transaction : null;
    if (tx?.content.type === 'native') atBroadcast = { hash: tx.hash, row: await intentRow(world, tx.hash), frames: kinds(paths.buyerEventsPath) };
    return undefined;
  };
  const afterWalletReturned = async () => {
    const [transfer] = nativeSends(node.broadcasts);
    atReturn = { row: await intentRow(world, transfer.hash), frames: kinds(paths.buyerEventsPath) };
  };
  const result = await driveCompletedPurchase(world, { hooks: { afterWalletReturned } });
  assertOneNativeSend(node.broadcasts);
  assert.equal(result.paymentHash, atBroadcast.hash, 'the paid hash is the one broadcast');
  assert.ok(node.applied.has(result.paymentHash));
  assert.deepEqual({ stage: atBroadcast.row?.stage, hash: atBroadcast.row?.hash }, { stage: 'broadcast-started', hash: result.paymentHash }, 'the intent row was retained before the node saw the transfer');
  assert.deepEqual({ stage: atReturn.row.stage, hash: atReturn.row.hash }, { stage: 'broadcast-accepted', hash: result.paymentHash }, 'the node\'s answer is journaled before the grant record');
  assert.deepEqual(atBroadcast.frames, ['guard-issue', 'approval-attempt']);
  assert.deepEqual(atReturn.frames, ['guard-issue', 'approval-attempt'], 'no grant or send record before the wallet returned');
  assert.deepEqual(kinds(paths.buyerEventsPath), ['guard-issue', 'approval-attempt', 'approval-grant', 'send']);
});

test('a cut after journal commit and before broadcast recovers by readback with zero resends', { timeout: CRASH_TIMEOUT_MS }, async (t) => {
  const run = await crashCut(t, CUTS.beforeBroadcast);
  assert.deepEqual({ reached: run.reached, method: run.held.method, signal: run.exit.signal }, { reached: 'held', method: 'broadcastTx', signal: 'SIGKILL' });
  assert.equal(nativeSends(run.node.broadcasts).length, 0, 'the node saw no transfer at the cut');
  const world = await restart(run), hash = heldHash(run);
  assert.deepEqual({ stage: (await intentRow(world, hash)).stage, hash: (await intentRow(world, hash)).hash }, { stage: 'broadcast-started', hash }, 'the held request is the journaled intent');
  const resumed = await resumeCompletedPurchase(world, run.operationId, run.token);
  assert.notEqual(resumed.status, 'settled_verified', 'nothing on chain verifies');
  assert.equal(resumed.paymentHash, hash, 'the journal\'s issued hash is attached');
  assertNoReceipt(world, run);
  assert.equal(nativeSends(run.node.broadcasts).length, 0, 'no transfer was sent by the restart');
  assertNothingSentAgain(run, world);
});

test('an uncertain broadcast outcome never grants a second send or approval', { timeout: CRASH_TIMEOUT_MS }, async (t) => {
  const run = await crashCut(t, CUTS.answerLost);
  assert.deepEqual({ reached: run.reached, method: run.held.method, phase: run.held.phase }, { reached: 'held', method: 'broadcastTx', phase: 'response' });
  assertOneNativeSend(run.node.broadcasts);
  assert.deepEqual(kinds(run.paths.buyerEventsPath), ['guard-issue', 'approval-attempt'], 'one attempt, no grant and no send at the cut');
  const world = await restart(run);
  await assertRecoveredByReadback(run, world);
  assert.deepEqual(kinds(run.paths.buyerEventsPath), ['guard-issue', 'approval-attempt'], 'the resumed process wrote no event record');
  assertNothingSentAgain(run, world);
});

test('a kill before the approver is asked leaves one approval attempt and no signature or node send', { timeout: CRASH_TIMEOUT_MS }, async (t) => {
  const run = await crashCut(t, CUTS.beforeApprover);
  assert.deepEqual({ reached: run.reached, method: run.held.method }, { reached: 'held', method: 'getNetworkInfo' });
  assert.deepEqual(run.approverAtCut.seen, [], 'the approver was not asked before the cut');
  assert.deepEqual(kinds(run.paths.buyerEventsPath), ['guard-issue', 'approval-attempt']);
  assert.equal(run.childRequests.some(({ method }) => ['confirmTx', 'broadcastTx'].includes(method)), false, 'nothing was confirmed or sent');
  const world = await restart(run), before = savedOperation(world, run.operationId), history = world.ops.history(run.operationId).length;
  const answer = await world.service.protocolRecheck(requestOf(run));
  assert.equal(answer.verification.outcome, 'no_transaction_reported');
  assert.deepEqual(savedOperation(world, run.operationId), before, 'the recheck wrote nothing');
  assert.equal(world.ops.history(run.operationId).length, history);
  assert.equal(world.coordinates.get(run.operationId).reportedTxHash ?? null, null);
  assert.equal(nativeSends(run.node.broadcasts).length, 0);
  assertNothingSentAgain(run, world);
});

test('a kill after approval and signing and before the confirm request restarts with nothing sent', { timeout: CRASH_TIMEOUT_MS }, async (t) => {
  const run = await crashCut(t, CUTS.beforeConfirm);
  assert.deepEqual({ reached: run.reached, method: run.held.method }, { reached: 'held', method: 'confirmTx' });
  assert.deepEqual(run.approverAtCut.seen.map(({ granted }) => granted), [true], 'the payment was approved before the cut');
  const world = await restart(run), before = savedOperation(world, run.operationId), frames = kinds(run.paths.buyerEventsPath);
  for (let recheck = 0; recheck < 2; recheck++) await assert.rejects(world.service.protocolRecheck(requestOf(run)), { code: 'payment_recovery_uncertain' });
  assert.deepEqual(savedOperation(world, run.operationId), before, 'nothing was written');
  assertNoReceipt(world, run);
  assert.deepEqual(kinds(run.paths.buyerEventsPath), frames, 'no event record was added');
  assert.deepEqual(run.node.broadcasts.length, run.broadcastsAtCut);
  assert.equal(nativeSends(run.node.broadcasts).length, 0);
  assertNothingSentAgain(run, world);
});

test('a kill after the wallet returned and before its grant and send records restarts with no second send', { timeout: CRASH_TIMEOUT_MS }, async (t) => {
  const run = await crashCut(t, CUTS.walletReturned);
  assert.equal(run.reached, 'hook');
  assertOneNativeSend(run.node.broadcasts);
  const world = await restart(run);
  assert.equal((await intentRow(world, nativeSends(run.node.broadcasts)[0].hash)).stage, 'broadcast-accepted');
  await assertRecoveredByReadback(run, world);
  assert.deepEqual(kinds(run.paths.buyerEventsPath), ['guard-issue', 'approval-attempt'], 'the missing grant and send records are not repaired');
  assertNothingSentAgain(run, world);
});

test('a kill after the grant and send records and before the result is reported restarts by readback with no second send', { timeout: CRASH_TIMEOUT_MS }, async (t) => {
  const run = await crashCut(t, CUTS.eventsWritten);
  assert.equal(run.reached, 'hook');
  assert.deepEqual(kinds(run.paths.buyerEventsPath), ['guard-issue', 'approval-attempt', 'approval-grant', 'send'], 'the grant and send records once each');
  const world = await restart(run);
  await assertRecoveredByReadback(run, world);
  assert.deepEqual(kinds(run.paths.buyerEventsPath), ['guard-issue', 'approval-attempt', 'approval-grant', 'send']);
  assertNothingSentAgain(run, world);
});

test('a payment hash saved without its source record restarts by readback with no second send', { timeout: CRASH_TIMEOUT_MS }, async (t) => {
  const run = await crashCut(t, CUTS.answerLost);
  const world = await restart(run), hash = heldHash(run);
  world.coordinates.reportHash(run.operationId, hash);
  const reported = () => world.ops.history(run.operationId).filter((event) => event.type === 'broadcast_reported');
  assert.deepEqual(reported(), [], 'the pointer is saved with no source transition');
  const resumed = await resumeCompletedPurchase(world, run.operationId, run.token);
  assert.deepEqual({ status: resumed.status, paymentHash: resumed.paymentHash, recoverySource: resumed.recoverySource }, { status: 'settled_verified', paymentHash: hash, recoverySource: RETAINED });
  assert.deepEqual(reported().map(({ data }) => ({ txHash: data.txHash, source: data.source })), [{ txHash: hash, source: RETAINED }], 'the move is completed once from the journal');
  await world.service.protocolRecheck(requestOf(run));
  assert.equal(reported().length, 1, 'a repeat adds no transition');
  assertOneNativeSend(run.node.broadcasts);
  assertNothingSentAgain(run, world);
});

test('a held seller evidence read keeps the verified payment without a second transfer', async (t) => {
  const { node, world } = await completedWorld(t);
  const evidence = holdSellerEvidence(node);
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const { sent } = await payCompletedPurchase(world, purchase);
  const request = requestOf(purchase);
  const reported = await world.service.reportWalletResult({ ...request, txHash: sent.data.hash });
  assert.ok(evidence(), 'the seller\'s evidence CREATE was held');
  assert.equal(reported.operation.status, 'settled_verified');
  assert.equal(deliveredVerified(reported.operation), false, 'no Deliverable while the evidence read is held');
  const held = await world.service.protocolRecheck(request);
  assert.equal(held.operation.status, 'settled_verified', 'the payment stays verified');
  assert.equal(protocolStatus(world, request).payment.txHash, sent.data.hash);
  node.releaseInclusion(evidence());
  const finished = await world.service.protocolRecheck(request);
  assert.ok(deliveredVerified(finished.operation), 'a recheck after the release finishes');
  assertOneNativeSend(node.broadcasts);
  assertReasked(world, request.operationId);
});

test('reversing journal and broadcast order fails the crash cut assertion', async (t) => {
  const cuts = [];
  const w = await walletWorld(t, { journalWrap: journal => {
    const putPaymentPair = journal.putPaymentPair;
    journal.putPaymentPair = async (lane, key, record, expected) => {
      await putPaymentPair(lane, key, record, expected);
      // Stop after both rows commit and before returning to the sender.
      if (key === 'devnet/native-transfer/' + record.hash && record.stage === 'broadcast-started' && w.node.broadcasts.length === 0) {
        cuts.push({ record, intent: await journal.get(key), lane: await w.lane() });
        throw new Error('TEST-journal-row-before-any-broadcast');
      }
    };
    return journal;
  } });
  const answer = await w.send().catch((error) => ({ success: false, thrown: error }));
  assert.notEqual(answer.success, true, 'the wallet call does not complete');
  assert.equal(cuts.length, 1, 'one journal commit before transmission');
  assert.deepEqual(cuts[0].lane, cuts[0].record, 'the lane row is written before the transmission');
  assert.deepEqual(cuts[0].intent, cuts[0].record, 'the intent is durable with the lane');
  assert.equal(w.node.broadcasts.length, 0, 'the node saw no broadcast: the journal comes first');
});

test('an unresolved payment result yields no receipt and neither process sends again', { timeout: CRASH_TIMEOUT_MS }, async (t) => {
  const run = await crashCut(t, CUTS.answerLost);
  const world = await restart(run), hash = heldHash(run), request = requestOf(run);
  run.node.holdInclusion(hash);
  const pending = await world.service.protocolRecheck(request);
  assert.notEqual(pending.operation.status, 'settled_verified', 'a pending readback stays unresolved');
  assertNoReceipt(world, run);
  assert.equal(world.coordinates.get(run.operationId).reportedTxHash, hash);
  assertOneNativeSend(run.node.broadcasts);
  run.node.releaseInclusion(hash);
  const verified = await world.service.protocolRecheck(request);
  assert.equal(verified.operation.status, 'settled_verified');
  assert.equal(world.coordinates.get(run.operationId).reportedTxHash, hash, 'the saved hash is unchanged');
  assert.equal(protocolStatus(world, request).payment.txHash, hash);
  assertOneNativeSend(run.node.broadcasts);
  assertNothingSentAgain(run, world);
});

test('the send counter fails when a second broadcast reaches the node', () => {
  const transfer = { hash: 'a'.repeat(64), content: { type: 'native' } }, create = { hash: 'b'.repeat(64), content: { type: 'storageProgram' } };
  assertOneNativeSend([create, transfer, create]);
  assert.throws(() => assertOneNativeSend([create, transfer, structuredClone(transfer)]), { name: 'AssertionError' });
});

// The child refuses its init line: exit 2, no world opened, nothing written after the guard frame and no node request.
function assertChildRefusedInit(run) {
  assert.deepEqual({ reached: run.reached, code: run.exit.code }, { reached: 'init-refused', code: 2 });
  assert.deepEqual(kinds(run.paths.buyerEventsPath), ['guard-issue']);
  assert.deepEqual(run.childRequests, [], 'the child sent no request');
  assert.equal(nativeSends(run.node.broadcasts).length, 0);
}

test('the crash child and the driver option refuse a bad shape, a bad payload and an unknown stop before any wallet call', async (t) => {
  const leg = { timeout: CRASH_TIMEOUT_MS };
  await t.test('shape bytes that are not canonical JSON', leg, async (t) => {
    assertChildRefusedInit(await crashCut(t, {}, (init) => ({ shape: JSON.stringify(JSON.parse(init.shape), null, 1) })));
  });
  await t.test('a payload that is not the guarded payload', leg, async (t) => {
    assertChildRefusedInit(await crashCut(t, {}, (init) => ({ payload: { ...init.payload, content: { ...init.payload.content, nonce: init.payload.content.nonce + 1 } } })));
  });
  await t.test('an init line with a node member', leg, async (t) => {
    assertChildRefusedInit(await crashCut(t, {}, { node: 'TEST-node' }));
  });
  await t.test('an init line without its operation', leg, async (t) => {
    assertChildRefusedInit(await crashCut(t, {}, { operationId: null }));
  });
  await t.test('a shape for another amount', leg, async (t) => {
    const run = await crashCut(t, {}, (init) => ({ shape: JSON.stringify({ ...JSON.parse(init.shape), amountOs: `${JSON.parse(init.shape).amountOs}0` }) }));
    assert.equal(run.reached, 'refused', JSON.stringify({ messages: run.messages, stderr: run.exit.stderr.slice(-2000) }));
    const final = run.messages.find(({ type }) => type === 'refused');
    assert.deepEqual({ code: final.code, granted: final.seen.map(({ granted }) => granted) }, { code: 'user_rejected', granted: [false] });
    assert.deepEqual(kinds(run.paths.buyerEventsPath), ['guard-issue', 'approval-attempt']);
    assert.equal(run.childRequests.some(({ method }) => method === 'confirmTx'), false, 'nothing was signed and confirmed');
    assert.equal(nativeSends(run.node.broadcasts).length, 0);
  });
  await t.test('an unknown stop and a stop option that is not a boolean', async (t) => {
    const { world, paths } = await completedWorld(t);
    await assert.rejects(driveCompletedPurchase(world, { until: 'send' }), { name: 'TypeError', message: 'until must be handoff' });
    await assert.rejects(driveCompletedPurchase(world, { stopAfterFirstClaim: 'yes' }), { name: 'TypeError', message: 'stopAfterFirstClaim must be a boolean' });
    assert.deepEqual(sellerRequestsOf(world), [], 'no seller request');
    assert.deepEqual(readBuyerEvents(paths.buyerEventsPath), [], 'no frame');
  });
});

test('the driver stops after its first seller claim answer without a verified Deliverable and makes no further recheck', async (t) => {
  // A world over a started host whose requests are recorded; `fault` holds the seller's payment evidence read.
  const claimWorld = async (t, { fault = true } = {}) => {
    const opened = await completedWorld(t, { created: captureServers(t) });
    return { ...opened, evidence: fault ? holdSellerEvidence(opened.node) : null, claims: () => paymentClaims(opened.seen).length };
  };
  const stopped = { code: FIRST_CLAIM_STOP_CODE };
  const assertOnePayment = ({ node, world, paths }) => {
    assertOneNativeSend(node.broadcasts);
    assert.equal(world.approver.contents.filter((content) => content.action === 'native DEM transfer').length, 1, 'one payment question');
    assert.deepEqual(kinds(paths.buyerEventsPath), ['guard-issue', 'approval-attempt', 'approval-grant', 'send']);
  };
  await t.test('a claim made by the wallet report that cannot deliver stops with no recheck', async (t) => {
    const opened = await claimWorld(t);
    const counted = countCalls(opened.world, { protocolRecheck: () => { throw new Error('unexpected protocolRecheck'); } });
    await assert.rejects(driveCompletedPurchase(opened.world, { stopAfterFirstClaim: true }), stopped);
    assert.deepEqual(['reportWalletResult', 'approve', 'issueApprovalChallenge', 'protocolRecheck'].map(counted.count), [1, 1, 1, 0]);
    assert.equal(opened.claims(), 1, 'one seller claim');
    assertOnePayment(opened);
    const { operationId } = readBuyerEvents(opened.paths.buyerEventsPath)[0];
    const saved = savedOperation(opened.world, operationId);
    assert.deepEqual({ status: saved.status, delivered: deliveredVerified(saved) }, { status: 'settled_verified', delivered: false });
    opened.node.releaseInclusion(opened.evidence());
    const after = await counted.real.protocolRecheck({ operationId, token: opened.world.ops.handoffTokenFor(operationId) });
    assert.ok(deliveredVerified(after.operation), 'control: the held evidence read was the cause');
    assert.equal(opened.claims(), 2);
    assertReasked(opened.world, operationId);
    assertOneNativeSend(opened.node.broadcasts);
  });

  await t.test('a verified answer keeps the ordinary result', async (t) => {
    let expected;
    await t.test('a plain drive', async (t) => {
      const plain = await claimWorld(t, { fault: false });
      const plainCount = countCalls(plain.world);
      await driveCompletedPurchase(plain.world);
      expected = plainCount.count('protocolRecheck');
      assert.ok(expected <= 1, 'a plain drive needs at most one recheck');
    });
    await t.test('the same drive with the stop', async (t) => {
      const opened = await claimWorld(t, { fault: false });
      const counted = countCalls(opened.world);
      const result = await driveCompletedPurchase(opened.world, { stopAfterFirstClaim: true });
      assert.equal(result.checkpoint, 'delivery-ready');
      assert.equal(counted.count('protocolRecheck'), expected, 'no recheck after the answer that delivered');
    });
  });

  await t.test('pending answers make no claim and the claim made by a recheck stops the driver', async (t) => {
    const opened = await claimWorld(t);
    let payment = null;
    const afterWalletReturned = async () => { payment = opened.node.broadcasts.at(-1).hash; opened.node.holdInclusion(payment); };
    const counted = countCalls(opened.world, { protocolRecheck: (count, forward) => {
      if (count === 1) return forward().then((answer) => { assert.equal(opened.claims(), 0, 'no claim while the payment is pending'); return answer; });
      if (count === 2) { opened.node.releaseInclusion(payment); return forward(); }
      throw new Error('third protocolRecheck');
    } });
    await assert.rejects(driveCompletedPurchase(opened.world, { stopAfterFirstClaim: true, hooks: { afterWalletReturned } }), stopped);
    assert.equal(counted.count('protocolRecheck'), 2, 'the first claim came with the second recheck');
    assert.equal(opened.claims(), 1);
    assertOnePayment(opened);
    const { operationId } = readBuyerEvents(opened.paths.buyerEventsPath)[0];
    assert.equal(deliveredVerified(savedOperation(opened.world, operationId)), false);
  });

  await t.test('a throw before the claim propagates unchanged', async (t) => {
    const opened = await claimWorld(t);
    const afterWalletReturned = async () => { opened.node.holdInclusion(opened.node.broadcasts.at(-1).hash); };
    const refusal = new Error('first recheck refused');
    const counted = countCalls(opened.world, { protocolRecheck: () => { throw refusal; } });
    await assert.rejects(driveCompletedPurchase(opened.world, { stopAfterFirstClaim: true, hooks: { afterWalletReturned } }), (error) => error === refusal);
    assert.equal(counted.count('protocolRecheck'), 1);
    assert.equal(opened.claims(), 0, 'no seller claim');
    assert.deepEqual(kinds(opened.paths.buyerEventsPath), ['guard-issue', 'approval-attempt', 'approval-grant', 'send'], 'no frame after the send frame');
  });
});
