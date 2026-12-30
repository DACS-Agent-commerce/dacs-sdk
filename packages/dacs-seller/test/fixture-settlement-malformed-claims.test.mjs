import test from 'node:test';
import assert from 'node:assert/strict';
import { firstPayment, secondPayment, agentFixture} from './helpers/seller-agent-isolated-fixture.mjs';
import {JOBS} from './helpers/bilateral-vet-fixture.mjs';
import {refusedForAnotherOrder} from './helpers/settlement-contest.mjs';

const [FIRST_JOB, SECOND_JOB] = JOBS;
const TX_HASH = firstPayment;

const malformedTxHashes = [
  ['empty', ''],
  ['prefix only', '0x'],
  ['non-hex digits', 'z'.repeat(64)],
  ['one digit short', 'a'.repeat(63)],
  ['one digit long', 'a'.repeat(65)],
  ['leading space', ` ${TX_HASH}`],
  ['trailing newline', `${TX_HASH}\n`],
  ['doubled prefix', `0x0x${TX_HASH}`],
];

const missingOrMalformedPayerKeys = (w) => [
  ['missing', undefined],
  ['null', null],
  ['empty', ''],
  ['number', 5],
  ['object', {}],
  ['array holding the buyer claim', [w.buyer.claim]],
  ['not a claim', 'not-a-key'],
  ['buyer claim cut short', w.buyer.claim.slice(0, -2)],
  ['seller claim', w.seller.claim],
];

// Nothing was anchored and no payment work was kept for the job.
function assertNothingRetained(w, jobId, writesBefore) {
  assert.equal(w.anchors.writes.length, writesBefore, 'no anchor write');
  const session = w.agent.durableSessionOf(jobId);
  assert.equal(session.paymentWork, undefined, 'no retained payment work');
  assert.equal(session.payment, undefined, 'no recorded payment');
  assert.equal(w.agent.stageOf(jobId), 'committed');
}

test('fixture settlement refuses a malformed transaction hash with no write and no retained work', async () => {
  const w = await agentFixture();
  try {
    await w.agent.commit({jobId: FIRST_JOB});
    const writesBefore = w.anchors.writes.length;
    for (const [label, txHash] of malformedTxHashes) {
      await assert.rejects(w.agent.submitPayment({jobId: FIRST_JOB, txHash, payerPayingKey: w.buyer.claim}), {code: 'payment_tx_hash_invalid', status: 422}, label);
      assertNothingRetained(w, FIRST_JOB, writesBefore);
    }
    const answer = await w.agent.submitPayment({jobId: FIRST_JOB, txHash: TX_HASH, payerPayingKey: w.buyer.claim});
    assert.equal(answer.status, 'delivered', 'the correct claim still delivers after the refusals');
  } finally {
    w.close();
  }
});

test('fixture settlement delivers a transaction hash with an uppercase 0X prefix and still refuses malformed ones', async () => {
  const w = await agentFixture();
  try {
    await w.agent.commit({jobId: FIRST_JOB});
    const writesBefore = w.anchors.writes.length;
    for (const txHash of ['0X', `0X0X${TX_HASH}`, `0X${'a'.repeat(63)}`, `0X${TX_HASH}\n`]) {
      await assert.rejects(w.agent.submitPayment({jobId: FIRST_JOB, txHash, payerPayingKey: w.buyer.claim}), {code: 'payment_tx_hash_invalid', status: 422}, txHash);
      assertNothingRetained(w, FIRST_JOB, writesBefore);
    }
    const answer = await w.agent.submitPayment({jobId: FIRST_JOB, txHash: `0X${TX_HASH}`, payerPayingKey: w.buyer.claim});
    assert.equal(answer.status, 'delivered');
    const repeat = await w.agent.submitPayment({jobId: FIRST_JOB, txHash: `0x${TX_HASH}`, payerPayingKey: w.buyer.claim});
    assert.equal(repeat.status, 'delivered', 'the 0x spelling is the same settlement identity');
  } finally {
    w.close();
  }
});

test('fixture settlement refuses a missing or malformed payer paying key with no write and no retained work', async () => {
  const w = await agentFixture();
  try {
    await w.agent.commit({jobId: FIRST_JOB});
    const writesBefore = w.anchors.writes.length;
    for (const [label, payerPayingKey] of missingOrMalformedPayerKeys(w)) {
      await assert.rejects(w.agent.submitPayment({jobId: FIRST_JOB, txHash: TX_HASH, payerPayingKey}), {code: 'payer_not_authenticated', status: 422}, label);
      assertNothingRetained(w, FIRST_JOB, writesBefore);
    }
    const answer = await w.agent.submitPayment({jobId: FIRST_JOB, txHash: TX_HASH, payerPayingKey: w.buyer.claim});
    assert.equal(answer.status, 'delivered', 'the correct claim still delivers after the refusals');
  } finally {
    w.close();
  }
});

test('fixture settlement refuses a transfer another live job keeps, keeps no work for the second job and leaves the first delivered', async () => {
  const w = await agentFixture();
  try {
    for (const jobId of [FIRST_JOB, SECOND_JOB]) await w.agent.commit({jobId});
    const claim = (jobId) => ({jobId, txHash: TX_HASH, payerPayingKey: w.buyer.claim});
    assert.equal((await w.agent.submitPayment(claim(FIRST_JOB))).status, 'delivered');
    const writesBefore = w.anchors.writes.length;
    const refused = await w.agent.submitPayment(claim(SECOND_JOB));
    assert.deepEqual(refused, refusedForAnotherOrder(FIRST_JOB), 'the second job is refused');
    assertNothingRetained(w, SECOND_JOB, writesBefore);
    assert.equal((await w.agent.submitPayment(claim(FIRST_JOB))).status, 'delivered', 'the first job still reads its delivery');
    assert.equal(w.agent.stageOf(FIRST_JOB), 'delivered');
    assert.equal(w.anchors.writes.length, writesBefore, 'no further anchor write for either job');
  } finally {
    w.close();
  }
});

test('without durable state a fixture write that never answers ends at its deadline, and the job is not busy after it', async (t) => {
  const w = await agentFixture({memory: true});
  try {
    const write = w.anchors.write;
    let entered, seen;
    // Stalls the next write and lets the deadline pass; `landed` says whether its record arrived although the answer did not.
    const stalled = async (run, landed) => {
      const reached = new Promise((resolve) => { entered = resolve; });
      w.anchors.write = async (request) => { seen = request; if (landed) await write(request); entered(); return new Promise(() => {}); };
      t.mock.timers.enable({apis: ['setTimeout']});
      const attempt = run().then(() => null, (error) => error);
      await reached;
      t.mock.timers.tick(10_000);
      const error = await attempt;
      t.mock.timers.reset();
      w.anchors.write = write;
      assert.equal(seen.timeoutMs, 10_000);
      assert.equal(seen.signal.aborted, true);
      return error;
    };
    const uncommitted = await stalled(() => w.agent.commit({jobId: FIRST_JOB}), false);
    assert.equal(uncommitted.code, 'commitment_failed');
    assert.match(String(uncommitted.cause?.cause?.message ?? uncommitted.cause?.message), /fixture anchor write timed out/);
    assert.equal((await w.agent.commit({jobId: FIRST_JOB})).status, 'committed');

    const pay = () => w.agent.submitPayment({jobId: FIRST_JOB, txHash: TX_HASH, payerPayingKey: w.buyer.claim});
    assert.equal((await stalled(pay, true)).name, 'TimeoutError');
    assert.equal((await pay()).status, 'delivered', 'the retry reads the write that arrived back and finishes');

    await w.agent.commit({jobId: SECOND_JOB});
    const second = () => w.agent.submitPayment({jobId: SECOND_JOB, txHash: secondPayment, payerPayingKey: w.buyer.claim});
    assert.equal((await stalled(second, false)).name, 'TimeoutError');
    const writes = w.anchors.writes.length;
    await assert.rejects(second(), {code: 'payment_readback_required'}, 'a write whose outcome is unknown is not sent again');
    assert.equal(w.anchors.writes.length, writes);
  } finally {
    w.close();
  }
});
