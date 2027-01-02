// Payment signing checks the purchase's saved payment time and seller session synchronously before the key call,
// leaves Agreement writes and already-signed transmissions unaffected, refuses missing or malformed saved times,
// and keeps the purchase in payment_handoff until cancel proves nothing was sent.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

const seams = await installPaidWorldSeams({ mock });
const { T0, ok } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
const { createRunLatch } = await import('../../scripts/testnet-buy/limits.mjs');
const { createPaidWorld, stampBlocks, assertPaidResult } = await import('./paid-world.mjs');
const { composeTestnetBuyer } = await import('../../scripts/testnet-buy/buyer.mjs');
const { paymentLane } = await import('../../packages/dacs-client/src/wallet/payment-key-end.mjs');
const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('../../packages/dacs-client/src/wallet/storage-write-fate.mjs');
const { block, envelope, notFound } = await import('../../packages/dacs-client/test/helpers/used-number-node.mjs');

const isNative = (tx) => tx.content.type === 'native';
const isAgreement = (tx) => tx.content.type === 'storageProgram' && tx.content.data?.[1]?.metadata?.artifactKind === 'Agreement';

function editOperation(stateDir, operationId, edit) {
  const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'));
  try {
    const row = db.prepare('SELECT terms, state, expires_at FROM operations WHERE id = ?').get(operationId);
    const terms = JSON.parse(row.terms), state = JSON.parse(row.state);
    const next = { terms, state, expiresAt: row.expires_at };
    edit(next);
    db.prepare('UPDATE operations SET terms = ?, state = ?, expires_at = ? WHERE id = ?')
      .run(JSON.stringify(next.terms), JSON.stringify(next.state), next.expiresAt, operationId);
  } finally { db.close(); }
}

function readStatus(stateDir, operationId) {
  const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT status, state, terms, expires_at FROM operations WHERE id = ?').get(operationId); }
  finally { db.close(); }
}

// Intercepts the payment approval prompt once, running `betweenPromptAndKey` right before the prompt answer is delivered.
function onPaymentPrompt(world, betweenPromptAndKey) {
  const write = world.terminal.output.write;
  let handled = false;
  world.terminal.output.write = (chunk) => {
    const match = /^(.*)\n(?:Highest fee: \d+ OS\. [^\n]*\n)?SHA-256 ([0-9a-f]{64})\nType APPROVE/m.exec(chunk);
    if (match && !handled) {
      const shown = JSON.parse(match[1]);
      if (shown.content?.action === 'native DEM transfer') {
        handled = true;
        betweenPromptAndKey();
      }
    }
    return write(chunk);
  };
}

// Opens a buyer with its own stop latch so cancel and follow-up calls can run after a refused run stops the run latch.
async function openWithSeparateLatch(t, world) {
  world.options.latch = createRunLatch();
  const buyer = await world.open();
  world.open = async () => buyer;
  return buyer;
}

// Sets the purchase's saved payment deadline to `deadlineMs` before the payment preview begins.
function setPaymentDeadline(world, deadlineMs) {
  const iso = new Date(deadlineMs).toISOString();
  editOperation(world.options.stateDir, world.prepared[0].id, (saved) => {
    saved.expiresAt = iso;
    saved.terms.approvalExpiresAt = iso;
    if (saved.state.protocol?.sessionBegin?.approvalSnapshot) {
      saved.state.protocol.sessionBegin.approvalSnapshot.originalDeadline = deadlineMs;
      saved.state.protocol.sessionBegin.approvalSnapshot.currentDeadline = deadlineMs;
    }
  });
}

async function assertRefusedBeforeKey(world, buyer, record, expectedCode) {
  const id = world.prepared[0].id;
  assert.equal(record.success, false, JSON.stringify(record.steps));
  const refused = record.steps.find(({ step }) => step === 'payment-handoff');
  assert.equal(refused?.outcome, 'refused', JSON.stringify(record.steps));
  assert.equal(refused?.code, expectedCode, JSON.stringify(record.steps));
  assert.equal(world.nativeSignatures.length, 0, 'no payment signature');
  assert.equal(world.node.confirms.filter(isNative).length, 0, 'no payment confirm');
  assert.equal(world.node.broadcasts.filter(isNative).length, 0, 'no payment broadcast');
  assert.equal(world.node.broadcasts.filter(isAgreement).length, 1, 'Agreement write ran unaffected');
  assert.equal(readStatus(world.options.stateDir, id).status, 'payment_handoff');
  // The elapsed clock does not free the wallet; a new purchase stays blocked until cancel proves nothing was sent.
  await assert.rejects(
    buyer.service.prepare({ ...world.selection(buyer), idempotencyKey: 'TEST-blocked-after-refusal' }),
    { code: 'unresolved_payment' },
  );
  const cancelled = await buyer.service.cancel({ accountId: buyer.accountId, operationId: id });
  assert.equal(cancelled.cancelled, true, JSON.stringify(cancelled));
  assert.equal(cancelled.operation.status, 'cancelled');
}

test('payment signing refuses at or past the saved payment time between prompt and key, and signs before the limit', async (t) => {
  const limitOffsetMs = 180_000;
  for (const [label, offsetMs, expectedCode] of [
    ['control at 121 seconds before the saved payment time', limitOffsetMs - 121_000, null],
    ['at 120 seconds before the saved payment time', limitOffsetMs - 120_000, null],
    ['at 119 seconds before the saved payment time', limitOffsetMs - 119_000, 'payment_time_too_short'],
    ['at the exact saved payment time', limitOffsetMs, 'payment_window_elapsed'],
    ['past the saved payment time', limitOffsetMs + 1, 'payment_window_elapsed'],
  ]) {
    await t.test(label, async (t) => {
      const world = await createPaidWorld(t, { seams });
      stampBlocks(world);
      const buyer = await openWithSeparateLatch(t, world);
      seams.beforePaymentPreview = () => { setPaymentDeadline(world, T0 + limitOffsetMs); };
      t.after(() => { delete seams.beforePaymentPreview; });
      onPaymentPrompt(world, () => { world.wall.offsetMs = offsetMs; });
      const { record } = await world.run();
      if (expectedCode === null) {
        assertPaidResult(world, record);
        assert.equal(world.nativeSignatures.length, 1);
      } else {
        await assertRefusedBeforeKey(world, buyer, record, expectedCode);
      }
      assert.equal(world.wall.offsetMs, offsetMs, 'the clock was moved at the payment prompt');
    });
  }
});

// Keep the world's existing blocks and advance only the empty blocks after the signed payment's reference.
function advancePaymentBlocks(node, { hash, content }) {
  const prior = node.intercept, reference = content.reference_block;
  assert.ok(Number.isSafeInteger(reference));
  node.version = '1.0.0-rc.35';
  node.room10 = true;
  node.intercept = async (row) => {
    const { message, data } = row.body?.params?.[0] ?? {};
    if (message === 'getLastBlockNumber') return Response.json(ok(node.head));
    if (message === 'getBlockByNumber' && data.blockNumber > reference && data.blockNumber <= node.head) {
      return Response.json(ok(block(data.blockNumber, [], node.blockHash)));
    }
    if (data?.hash === hash && !node.applied.has(hash)) {
      if (message === 'getTransactionStatus') return Response.json(envelope(404, { state: 'unknown', checkedThroughBlock: node.head }, { reason: 'not_found' }));
      if (message === 'getTxByHash') return Response.json(notFound(node.head));
    }
    return prior(row);
  };
  return (blocks) => { node.head = node.reportedHeight = reference + blocks; };
}

async function checkExpiredLease(t, world, buyer) {
  const { accountId, operationId, token } = buyer.soleRetainedPurchase();
  const payment = world.signedTransactions.find(isNative);
  const { key } = paymentLane(seams.walletTransport, payment.content);
  const { protocol } = JSON.parse(readStatus(world.options.stateDir, operationId).state);
  const keyRow = () => seams.walletTransport.journal.get(key);
  const { requestId } = await keyRow();
  assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const called = { stage: 'key-called', operationId, requestId, requestHash: protocol.nativePaymentRequestHash,
    createHash: protocol.agreement.anchorReceipt.transactionRef.value, hash: payment.hash, nonce: payment.content.nonce,
    referenceBlock: payment.content.reference_block, contentJson: JSON.stringify(payment.content) };
  const unsent = () => {
    assert.deepEqual([...world.nativeSignatures], [payment.hash]);
    assert.equal(world.node.confirms.filter(isNative).length, 0);
    assert.equal(world.node.broadcasts.filter(isNative).length, 0);
  };
  const assertHeld = async (current, status, expected = called) => {
    const saved = current.service.status(accountId, operationId, token);
    assert.equal(saved.operation.status, status);
    assert.equal(saved.coordinates.reportedTxHash, null);
    assert.deepEqual(await keyRow(), expected);
    unsent();
  };
  const recheck = (current) => assert.rejects(current.service.protocolRecheck({ operationId, token }),
    { code: 'payment_recovery_uncertain', details: { operationId, keyCalled: true } });

  await assertHeld(buyer, 'payment_handoff');
  await recheck(buyer);
  await assertHeld(buyer, 'payment_handoff');
  const advance = advancePaymentBlocks(world.node, payment);
  advance(EXECUTION_WINDOW_BLOCKS);
  const first = await buyer.service.cancel({ accountId, operationId });
  assert.equal(first.cancelled, false);
  const number = called.referenceBlock + EXECUTION_WINDOW_BLOCKS;
  const closing = { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', block: { number, hash: world.node.blockHash(number) } };
  const marked = { ...called, closing };
  await assertHeld(buyer, 'payment_uncertain', marked);
  await assert.rejects(buyer.service.prepare({ ...world.selection(buyer), idempotencyKey: 'TEST-after-expired-lease' }),
    { code: 'unresolved_payment' });

  await buyer.close();
  const end = 2 * EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  advance(end - 1);
  const reopened = await composeTestnetBuyer({ ...world.options, mode: 'resume', latch: createRunLatch() });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.soleRetainedPurchase(), { accountId, operationId, token });
  await assertHeld(reopened, 'payment_uncertain', marked);
  await recheck(reopened);
  const again = await reopened.service.cancel({ accountId, operationId });
  assert.equal(again.cancelled, false);
  await assertHeld(reopened, 'payment_uncertain', marked);

  // Even with a high enough head, an unreadable closing block keeps the original hold.
  advance(end);
  const read = world.node.intercept;
  world.node.intercept = row => {
    const call = row.body?.params?.[0];
    return call?.message === 'getBlockByNumber' && call.data.blockNumber === number ? Response.json(ok(null)) : read(row);
  };
  try {
    assert.equal((await reopened.service.cancel({ accountId, operationId })).cancelled, false);
    await assertHeld(reopened, 'payment_uncertain', marked);
  } finally { world.node.intercept = read; }

  const final = await reopened.service.cancel({ accountId, operationId });
  assert.equal(final.cancelled, true);
  assert.equal(readStatus(world.options.stateDir, operationId).status, 'cancelled');
  assert.deepEqual(await keyRow(), { ...called, closing: { ...closing, proof: { numberUsedBy: null, sameLogicalAddress: false }, forks: { l2psSettlement: 0, referenceBlockRoom10: true } } });
  unsent();
}

test('payment signing checks the saved time at the key and needs a live lease to confirm and broadcast', async (t) => {
  for (const [label, when, limitOffsetMs, offsetMs] of [
    // Only the first jump crosses the two-minute signing threshold with a live lease.
    ['after signature with a live lease', 'after', 125_000, 6_000],
    ['after signature with an expired lease', 'expired', 180_000, 181_000],
    ['control before signature', 'before', 180_000, 181_000],
  ]) {
    await t.test(label, async (t) => {
      const world = await createPaidWorld(t, { seams });
      stampBlocks(world);
      const buyer = await openWithSeparateLatch(t, world);
      seams.beforePaymentPreview = () => { setPaymentDeadline(world, T0 + limitOffsetMs); };
      t.after(() => { delete seams.beforePaymentPreview; });
      if (when === 'before') {
        onPaymentPrompt(world, () => { world.wall.offsetMs = offsetMs; });
      } else {
        const push = world.nativeSignatures.push.bind(world.nativeSignatures);
        world.nativeSignatures.push = (...args) => {
          world.wall.offsetMs = offsetMs;
          return push(...args);
        };
      }
      const { record } = await world.run();
      if (when === 'after') {
        assert.equal(world.nativeSignatures.length, 1);
        assert.equal(world.node.confirms.filter(isNative).length, 1);
        assert.equal(world.node.broadcasts.filter(isNative).length, 1);
        assert.equal(world.wall.offsetMs, offsetMs);
      } else if (when === 'expired') {
        assert.equal(world.nativeSignatures.length, 1);
        assert.equal(world.node.confirms.filter(isNative).length, 0);
        assert.equal(world.node.broadcasts.filter(isNative).length, 0);
        assert.equal(world.wall.offsetMs, offsetMs);
        assert.equal(record.success, false);
        await checkExpiredLease(t, world, buyer);
      } else {
        await assertRefusedBeforeKey(world, buyer, record, 'payment_window_elapsed');
      }
    });
  }
});

test('payment signing refuses once the saved seller session has ended between prompt and key, and signs before it ends', async (t) => {
  for (const [label, deltaMs, expectedCode, end = 'session'] of [
    ['after the end of the seller session key, before any end of the approval', 1, null, 'key'],
    ['control at 121 seconds before seller session end', -121_000, null],
    ['at 120 seconds before seller session end', -120_000, null],
    ['at 119 seconds before seller session end', -119_000, 'payment_time_too_short'],
    ['at seller session end', 0, 'session_key_expired'],
    ['past seller session end', 1, 'session_key_expired'],
  ]) {
    await t.test(label, async (t) => {
      const world = await createPaidWorld(t, { seams });
      stampBlocks(world);
      const buyer = await openWithSeparateLatch(t, world);
      let movedTo = null;
      // The scripted poll delay advances only the run clock. After payment, let
      // the buyer and seller see that same time between checks. Otherwise an
      // undecided late lookup's saved five-second pause never ages.
      const { verifyDeal } = buyer.service;
      let previousPoll, elapsed = 0, firstPaidPollOffset;
      buyer.service.verifyDeal = (input) => {
        if (!world.node.broadcasts.some(isNative)) return verifyDeal(input);
        firstPaidPollOffset ??= world.wall.offsetMs;
        const now = world.clock.now();
        if (previousPoll !== undefined) {
          const gap = now - previousPoll;
          world.wall.offsetMs += gap;
          elapsed += gap;
        }
        previousPoll = now;
        return verifyDeal(input);
      };
      onPaymentPrompt(world, () => {
        const row = readStatus(world.options.stateDir, world.prepared[0].id);
        const p = JSON.parse(row.state).protocol;
        const sessionEnd = Math.min(p.sessionBegin.scope.expiresAt, p.sessionDelegation.payload.expiresAt), keyEnd = p.sessionCommandCapability.expiresAt;
        assert.ok(keyEnd < sessionEnd && sessionEnd < Date.parse(row.expires_at), 'the key ends before the seller session, and that before the payment window');
        movedTo = ((end === 'key' ? keyEnd : sessionEnd) - T0) + deltaMs;
        world.wall.offsetMs = movedTo;
      });
      const { record } = await world.run();
      assert.ok(movedTo !== null && world.wall.offsetMs === movedTo + elapsed, 'only the prompt and subsequent verification polls moved the clock');
      if (expectedCode === null) {
        assert.equal(firstPaidPollOffset, movedTo, 'the clock stayed at the prompt time through the native payment');
        assert.equal(world.nativeSignatures.length, 1);
        assert.equal(world.node.confirms.filter(isNative).length, 1);
        assert.equal(world.node.broadcasts.filter(isNative).length, 1);
        assertPaidResult(world, record);
      } else {
        await assertRefusedBeforeKey(world, buyer, record, expectedCode);
      }
    });
  }
});

test('payment signing refuses a malformed or missing saved time before the key, and signs with valid saved times', async (t) => {
  const cases = [
    ['control with valid saved times', null],
    ['malformed expires_at', (saved) => { saved.expiresAt = 'not-a-date'; }],
    ['missing terms approvalExpiresAt', (saved) => { delete saved.terms.approvalExpiresAt; }],
    ['malformed seller session expiry', (saved) => { saved.state.protocol.sessionDelegation.payload.expiresAt = 'bad'; }],
    ['missing Agreement deadline', (saved) => { delete saved.state.protocol.agreement.terms.deadline; }],
  ];
  for (const [label, corrupt] of cases) {
    await t.test(label, async (t) => {
      const world = await createPaidWorld(t, { seams });
      stampBlocks(world);
      const buyer = await openWithSeparateLatch(t, world);
      if (corrupt) {
        onPaymentPrompt(world, () => { editOperation(world.options.stateDir, world.prepared[0].id, corrupt); });
      }
      const { record } = await world.run();
      if (corrupt === null) {
        assertPaidResult(world, record);
        assert.equal(world.nativeSignatures.length, 1);
      } else {
        await assertRefusedBeforeKey(world, buyer, record, 'approval_unreadable');
      }
    });
  }
});
