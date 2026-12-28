// Payment signing checks the purchase's saved payment time and seller session synchronously before the key call,
// leaves Agreement writes and already-signed transmissions unaffected, refuses missing or malformed saved times,
// and keeps the purchase in payment_handoff until cancel proves nothing was sent.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

const seams = await installPaidWorldSeams({ mock });
const { T0 } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
const { createRunLatch } = await import('../../scripts/testnet-buy/limits.mjs');
const { createPaidWorld, stampBlocks, assertPaidResult } = await import('./paid-world.mjs');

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

test('crossing the saved payment time after the payment signature still confirms and broadcasts, while crossing before signature refuses', async (t) => {
  const limitOffsetMs = 180_000;
  const pastLimitOffsetMs = 181_000;
  for (const [label, when] of [['after signature', 'after'], ['control before signature', 'before']]) {
    await t.test(label, async (t) => {
      const world = await createPaidWorld(t, { seams });
      stampBlocks(world);
      const buyer = await openWithSeparateLatch(t, world);
      seams.beforePaymentPreview = () => { setPaymentDeadline(world, T0 + limitOffsetMs); };
      t.after(() => { delete seams.beforePaymentPreview; });
      if (when === 'before') {
        onPaymentPrompt(world, () => { world.wall.offsetMs = pastLimitOffsetMs; });
      } else {
        const push = world.nativeSignatures.push.bind(world.nativeSignatures);
        world.nativeSignatures.push = (...args) => {
          world.wall.offsetMs = pastLimitOffsetMs;
          return push(...args);
        };
      }
      const { record } = await world.run();
      if (when === 'after') {
        assert.equal(world.nativeSignatures.length, 1);
        assert.equal(world.node.confirms.filter(isNative).length, 1);
        assert.equal(world.node.broadcasts.filter(isNative).length, 1);
        assert.equal(world.wall.offsetMs, pastLimitOffsetMs);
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
      onPaymentPrompt(world, () => {
        const row = readStatus(world.options.stateDir, world.prepared[0].id);
        const p = JSON.parse(row.state).protocol;
        const sessionEnd = Math.min(p.sessionBegin.scope.expiresAt, p.sessionDelegation.payload.expiresAt), keyEnd = p.sessionCommandCapability.expiresAt;
        assert.ok(keyEnd < sessionEnd && sessionEnd < Date.parse(row.expires_at), 'the key ends before the seller session, and that before the payment window');
        movedTo = ((end === 'key' ? keyEnd : sessionEnd) - T0) + deltaMs;
        world.wall.offsetMs = movedTo;
      });
      const { record } = await world.run();
      assert.ok(movedTo !== null && world.wall.offsetMs === movedTo, 'the clock was moved at the payment prompt');
      if (expectedCode === null) {
        assert.equal(world.nativeSignatures.length, 1);
        assert.equal(world.node.confirms.filter(isNative).length, 1);
        assert.equal(world.node.broadcasts.filter(isNative).length, 1);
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
