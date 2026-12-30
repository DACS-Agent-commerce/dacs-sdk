// A commitment accepted by the seller after the purchase's payment time or after the seller session's
// payment margin leaves the purchase without handoff, payment signature or payment, and allows it to
// end unpaid through the existing expiry or cancel path so the wallet can prepare a new purchase.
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
const isCommitment = (tx) => tx.content.type === 'storageProgram' && tx.content.data?.[1]?.metadata?.artifactKind === 'FinalityCommitmentRecord';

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

function readTables(stateDir, operationId) {
  const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'), { readOnly: true });
  try {
    return {
      operation: db.prepare('SELECT status, state, expires_at FROM operations WHERE id = ?').get(operationId),
      coords: db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(operationId),
      approvals: db.prepare('SELECT count(*) AS n FROM approvals WHERE operation_id = ?').get(operationId).n,
    };
  } finally { db.close(); }
}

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

// Opens a buyer with its own stop latch so follow-up calls (prepareHandoff, cancel, prepare) can run after a refused run.
async function openWithSeparateLatch(world, { onSubmit } = {}) {
  world.options.latch = createRunLatch();
  const buyer = await world.open();
  if (onSubmit) {
    const origSubmit = buyer.service.agreementSubmit;
    buyer.service.agreementSubmit = async (input) => {
      const answer = await origSubmit(input);
      onSubmit(answer);
      return answer;
    };
  }
  world.open = async () => buyer;
  return buyer;
}

// Advances the shared wall clock right before the buyer dispatches its commit command (once the buyer's Agreement CREATE
// is applied on chain) and calls `onCommit`, and optionally advances again inside the seller's commit while it reads the buyer's Agreement.
function scheduleCommitClock(world, { beforeCommitMs, duringCommitMs = null, onCommit = () => {} }) {
  const agreementTx = () => [...world.node.applied.values()].find(isAgreement);
  const baseFetch = world.options.fetchImpl;
  let beforeDone = false;
  const wrappedFetch = async (url, init = {}) => {
    const { origin, pathname } = new URL(url);
    if (!beforeDone && origin === world.config.publicOrigin && pathname === '/dacs/v1/sessions/commands' && agreementTx()) {
      beforeDone = true;
      world.wall.offsetMs = beforeCommitMs;
      onCommit();
    }
    return baseFetch(url, init);
  };
  world.options.fetchImpl = wrappedFetch;
  globalThis.__dacsTestnetBuyFetchImpl = wrappedFetch;
  if (duringCommitMs === null) return;
  const prior = world.node.intercept;
  let duringDone = false;
  world.node.intercept = async (row) => {
    const tx = agreementTx();
    const { data } = row.body?.params?.[0] ?? {};
    const commitInFlight = beforeDone && world.sellerCalls.some(
      (call) => call.path === '/dacs/v1/sessions/commands' && call.status === undefined,
    );
    if (!duringDone && commitInFlight && tx && data?.hash === tx.hash) {
      duringDone = true;
      world.wall.offsetMs = duringCommitMs;
    }
    return prior(row);
  };
}

function assertNoPaymentSideEffects(world, operationId) {
  const { coords, approvals } = readTables(world.options.stateDir, operationId);
  assert.equal(coords, undefined, 'no payment handoff saved');
  assert.equal(approvals, 0, 'no payment approval recorded');
  assert.equal(world.nativeSignatures.length, 0, 'no payment signature');
  assert.equal(world.node.confirms.filter(isNative).length, 0, 'no payment confirm');
  assert.equal(world.node.broadcasts.filter(isNative).length, 0, 'no payment broadcast');
  assert.equal(world.node.broadcasts.filter(isAgreement).length, 1, 'Agreement CREATE anchored');
  assert.equal(world.node.broadcasts.filter(isCommitment).length, 1, 'seller commitment landed on chain');
}

test('a commitment accepted by the seller after the purchase payment time produces no handoff, signature or payment, and ends unpaid', async (t) => {
  const limitOffsetMs = 60_000;

  await t.test('control: a commitment accepted before the payment time completes through handoff, signature and delivery', async (t) => {
    const world = await createPaidWorld(t, { seams });
    stampBlocks(world);
    // A payment starts only while at least seven minutes are left before the payment time.
    const lastPaidMs = 59_000, lateLimitMs = lastPaidMs + 420_000;
    scheduleCommitClock(world, { beforeCommitMs: lastPaidMs, onCommit: () => setPaymentDeadline(world, T0 + lateLimitMs) });
    await openWithSeparateLatch(world);
    const { record } = await world.run();
    assertPaidResult(world, record);
    assert.equal(world.nativeSignatures.length, 1);
  });

  await t.test('accepted at the saved payment time: held after commit, refused before approval and handoff, and ends expired unpaid', async (t) => {
    const world = await createPaidWorld(t, { seams });
    stampBlocks(world);
    scheduleCommitClock(world, { beforeCommitMs: limitOffsetMs - 1_000, duringCommitMs: limitOffsetMs, onCommit: () => setPaymentDeadline(world, T0 + limitOffsetMs) });
    let afterCommit = null;
    const buyer = await openWithSeparateLatch(world, {
      onSubmit: ({ operation }) => { afterCommit = operation; },
    });
    const { record } = await world.run();
    const id = world.prepared[0].id;
    const { token } = buyer.soleRetainedPurchase();

    assert.equal(record.success, false, JSON.stringify(record.steps));
    assert.equal(afterCommit?.status, 'awaiting_approval', 'commitment moved purchase to awaiting_approval');
    assert.equal(afterCommit?.state?.protocol?.stage, 'seller-committed');
    assert.equal(afterCommit?.state?.protocol?.commitment?.committedAt, T0 + limitOffsetMs, 'seller commitment landed at the payment limit');

    const refused = record.steps.find(({ step }) => step === 'payment-approval');
    assert.equal(refused?.outcome, 'refused', JSON.stringify(record.steps));
    assert.equal(refused?.code, 'invalid_state', JSON.stringify(record.steps));
    assertNoPaymentSideEffects(world, id);

    await assert.rejects(buyer.service.prepareHandoff({ operationId: id, token }), { code: 'invalid_state' });
    assert.equal(readTables(world.options.stateDir, id).operation.status, 'expired');

    const next = await buyer.service.prepare({ ...world.selection(buyer), idempotencyKey: 'TEST-after-expired-commit' });
    assert.equal(next.created, true, 'wallet can prepare a new purchase once the expired purchase ended unpaid');
  });
});

test('a commitment accepted by the seller with too little time left to pay leaves the purchase held until cancel ends it unpaid', async (t) => {
  const world = await createPaidWorld(t, { seams });
  stampBlocks(world);
  // The buyer's delegation ends at T0 + 840_000 and a payment needs 420_000 ms before it (cutoff T0 + 420_000), and the seller's session at
  // T0 + 600_000. At T0 + 570_000 the seller still accepts the commit while the approval link (900_000 ms) and payment window (1_800_000 ms) remain open.
  const commitOffsetMs = 570_000;
  scheduleCommitClock(world, { beforeCommitMs: commitOffsetMs });
  let afterCommit = null;
  const buyer = await openWithSeparateLatch(world, {
    onSubmit: ({ operation }) => { afterCommit = operation; },
  });
  const { record } = await world.run();
  const id = world.prepared[0].id;
  const { token } = buyer.soleRetainedPurchase();

  assert.equal(record.success, false, JSON.stringify(record.steps));
  assert.equal(afterCommit?.status, 'awaiting_approval');
  assert.equal(afterCommit?.state?.protocol?.stage, 'seller-committed');
  assert.equal(afterCommit?.state?.protocol?.commitment?.committedAt, T0 + commitOffsetMs);

  const refused = record.steps.find(({ step }) => step === 'payment-approval');
  assert.equal(refused?.outcome, 'refused', JSON.stringify(record.steps));
  assert.equal(refused?.code, 'payment_time_too_short', JSON.stringify(record.steps));
  assertNoPaymentSideEffects(world, id);

  assert.equal(readTables(world.options.stateDir, id).operation.status, 'awaiting_approval', 'purchase remains held before cancel');
  await assert.rejects(buyer.service.prepareHandoff({ operationId: id, token }), { code: 'invalid_state' });

  const cancelled = await buyer.service.cancel({ accountId: buyer.accountId, operationId: id });
  assert.equal(cancelled.cancelled, true, JSON.stringify(cancelled));
  assert.equal(cancelled.operation.status, 'cancelled');
  assert.equal(readTables(world.options.stateDir, id).operation.status, 'cancelled');

  const next = await buyer.service.prepare({ ...world.selection(buyer), idempotencyKey: 'TEST-after-cancelled-late-commit' });
  assert.equal(next.created, true, 'wallet can prepare a new purchase after cancel');
});

for (const [title, offsetMs, ended] of [['as cancelled', 600_000, 'cancelled'], ['as expired after its payment time', 1_900_000, 'expired']]) {
  test(`a commitment request that reaches the seller as its session ends commits and pays nothing, and the purchase ends unpaid ${title}`, async (t) => {
    const world = await createPaidWorld(t, { seams });
    stampBlocks(world);
    scheduleCommitClock(world, { beforeCommitMs: 600_000 });
    let afterCommit = null;
    const buyer = await openWithSeparateLatch(world, { onSubmit: ({ operation }) => { afterCommit = operation; } });
    const { record } = await world.run();
    const id = world.prepared[0].id;
    const { token } = buyer.soleRetainedPurchase();
    const assertNothingCommittedOrPaid = () => {
      const { coords, approvals } = readTables(world.options.stateDir, id);
      assert.equal(coords, undefined, 'no payment handoff saved');
      assert.equal(approvals, 0, 'no payment approval recorded');
      assert.equal(world.nativeSignatures.length, 0, 'no payment signature');
      assert.equal(world.node.confirms.filter(isNative).length + world.node.broadcasts.filter(isNative).length, 0, 'no payment sent');
      assert.equal(world.node.broadcasts.filter(isAgreement).length, 1, 'Agreement CREATE anchored once');
      assert.equal(world.node.broadcasts.filter(isCommitment).length, 0, 'the seller committed nothing');
    };

    assert.equal(record.success, false, JSON.stringify(record.steps));
    assert.equal(afterCommit?.status, 'agreement_pending');
    assert.equal(afterCommit?.state?.protocol?.stage, 'agreement-anchored');
    assertNothingCommittedOrPaid();

    world.wall.offsetMs = offsetMs;
    await assert.rejects(buyer.service.prepareHandoff({ operationId: id, token }));
    const cancel = buyer.service.cancel({ accountId: buyer.accountId, operationId: id });
    if (ended === 'cancelled') assert.equal((await cancel).cancelled, true);
    else await assert.rejects(cancel, { code: 'invalid_state' });
    assert.equal(readTables(world.options.stateDir, id).operation.status, ended);
    assertNothingCommittedOrPaid();

    const next = await buyer.service.prepare({ ...world.selection(buyer), idempotencyKey: 'TEST-after-ended-session' });
    assert.equal(next.created, true, 'wallet can prepare a new purchase');
  });
}

for (const step of ['issueApprovalChallenge', 'approve']) {
  test(`a clock step at ${step} after commitment leaves the payment unissued`, async (t) => {
    const world = await createPaidWorld(t, { seams });
    stampBlocks(world);
    const last = 420_000;
    scheduleCommitClock(world, { beforeCommitMs: last - 1_000, duringCommitMs: last });
    const buyer = await openWithSeparateLatch(world);
    const call = buyer.service[step];
    let input;
    buyer.service[step] = (request) => {
      input = request;
      world.wall.offsetMs = last + 1;
      return call(request);
    };
    const { record } = await world.run();
    assert.equal(record.steps.find(({ step }) => step === 'payment-approval')?.code, 'payment_time_too_short');
    const id = world.prepared[0].id, approved = step === 'approve';
    assert.equal(input.operationId, id);
    const { operation, coords, approvals } = readTables(world.options.stateDir, id);
    assert.equal(JSON.parse(operation.state).protocol.commitment.committedAt, T0 + last);
    assert.equal(operation.status, approved ? 'approved' : 'awaiting_approval');
    assert.equal(approvals, approved ? 1 : 0);
    const db = new DatabaseSync(join(world.options.stateDir, 'purchases.sqlite'), { readOnly: true });
    try {
      const challenges = db.prepare("SELECT id, consumed_by FROM challenges WHERE json_extract(binding, '$.operation') = ?").all(id);
      assert.deepEqual(challenges.map(row => [row.id, row.consumed_by]), approved ? [[input.challengeId, id]] : []);
    } finally { db.close(); }
    if (approved) {
      await assert.rejects(call(input), { code: 'invalid_state' });
      assert.equal(readTables(world.options.stateDir, id).approvals, 1);
    }
    assert.equal(coords, undefined);
    assert.equal(world.nativeSignatures.length, 0);
    assert.equal(world.node.confirms.filter(isNative).length + world.node.broadcasts.filter(isNative).length, 0);
    assert.equal(world.node.broadcasts.filter(isCommitment).length, 1);
    assert.equal((await buyer.service.cancel({ accountId: buyer.accountId, operationId: id })).cancelled, true);
  });
}
