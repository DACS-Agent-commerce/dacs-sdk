import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUnpaidHistory } from '../src/devnet-demo/unpaid-history.mjs';
import { commitmentSweep } from '../src/devnet-demo/commitment-sweep.mjs';

const hash = 'b'.repeat(64);
const transfer = (to, recipient = to) => ({
  type: 'native', to, data: ['native', { nativeOperation: 'send', args: [recipient, '1'] }],
});

function history() {
  const seen = [], saved = [];
  const input = {
    unpaid: { payee: 'seller', ref: { blockNumber: 10 } },
    closingBlock: { number: 200, hash, account: 2 },
    head: 216, first: 1, last: 5,
    normalize: value => value.toLowerCase(),
    read: async nonce => {
      seen.push(nonce);
      return { content: transfer('other'), blockNumber: 201, blockHash: hash };
    },
    blockAt: async number => ({ number, hash }),
    confirm: async () => true,
    inTime: () => false,
    finalized: async () => true,
    reads: { accountNumber: async () => input.last, head: async () => input.head },
    save: async (mark, progress) => {
      assert.deepEqual(mark, input.closingBlock);
      saved.push(structuredClone(progress));
    },
  };
  return { input, seen, saved };
}

function timedHistory(t, cost) {
  const { input, seen, saved } = history();
  const read = input.read;
  let now = 0, timeouts = 0, proven = false;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  input.last = input.first + 60;
  input.read = nonce => {
    now += cost;
    t.mock.timers.tick(cost);
    return read(nonce);
  };
  const journal = { entries: () => [['demo/artifact/a', { stage: 'verified', input: { artifactKind: 'FinalityCommitmentRecord' },
    progress: structuredClone(saved.at(-1)) }]] };
  const open = () => commitmentSweep(journal, async (key, row, turn) => {
    const result = await turn.read(() => checkUnpaidHistory({
      ...input, unpaid: { ...input.unpaid, progress: row.progress, remaining: turn.check },
      save: async (mark, progress) => {
        turn.check();
        await input.save(mark, progress);
        turn.progress();
      },
    }), () => { timeouts++; });
    turn.check();
    proven = result.proven;
  });
  return { open, seen, saved, proven: () => proven, timeouts: () => timeouts };
}

test('sixty confirmed numbers at one second each finish over timed sweeps across restart', async t => {
  const f = timedHistory(t, 1000);
  await f.open()();
  assert.equal(f.proven(), false);
  const through = f.saved.at(-1)?.through;
  assert.ok(through > 1 && through < 31);
  const restart = f.open(), count = f.seen.length;
  await restart();
  assert.equal(f.seen[count], through + 1);
  assert.ok(f.saved.at(-1).through > through);
  await restart();
  assert.equal(f.proven(), true);
  assert.equal(f.seen.at(-1), 61);
});

test('the sweep reports a deadline too short for one number and saves nothing', async t => {
  const f = timedHistory(t, 30_000);
  await f.open()();
  assert.equal(f.timeouts(), 1);
  assert.equal(f.proven(), false);
  assert.deepEqual(f.saved, []);
});

test('each interrupted read keeps only the contiguous checked numbers for the next sweep', async () => {
  const { input, seen, saved } = history();
  const read = input.read;
  for (const stop of [3, 5]) {
    input.read = async nonce => {
      const used = await read(nonce);
      if (nonce === stop) throw new DOMException('proof deadline', 'TimeoutError');
      return used;
    };
    await assert.rejects(checkUnpaidHistory(input), { name: 'TimeoutError' });
    input.unpaid.progress = saved.at(-1);
    assert.deepEqual(input.unpaid.progress, { first: 1, through: stop - 1, block: { number: 201, hash }, below: false, agreementBlock: 10 });
  }
  input.read = read;
  input.last++;
  assert.deepEqual(await checkUnpaidHistory(input), { proven: true, head: 216, first: 1, last: 6 });
  assert.deepEqual(seen, [2, 3, 3, 4, 5, 5, 6]);
  assert.equal(saved.length, 2);
});

test('a failed transaction leaves its number unexplained for an ordinary order and explains it for a two-sided one', async () => {
  for (const twoSided of [undefined, false, true]) {
    const { input } = history(), read = input.read;
    input.unpaid.twoSided = twoSided;
    input.read = async nonce => ({ ...await read(nonce), ...(nonce === 3 ? { content: transfer('seller'), failed: true } : {}) });
    const result = await checkUnpaidHistory(input);
    assert.deepEqual([result.proven, result.historyMissing], twoSided ? [true, undefined] : [undefined, true]);
  }
});

test('the checkpoint needs its confirmed block and a matching account range', async () => {
  const { input, seen, saved } = history();
  input.confirm = async () => seen.length < 2;
  assert.deepEqual(await checkUnpaidHistory(input), {});
  assert.equal(saved[0].through, 2);
  input.confirm = async () => true;
  for (const change of [{ first: 2 }, { through: 6 }, { through: 2.5 }, { block: { number: 201, hash: 'c'.repeat(64) } }]) {
    input.unpaid.progress = { ...saved[0], ...change };
    assert.deepEqual(await checkUnpaidHistory(input), {});
  }
  assert.deepEqual(seen, [2, 3]);
});

test('an interruption during the last observation requires fresh final checks', async () => {
  const { input, seen, saved } = history();
  input.finalized = async () => { throw new DOMException('proof deadline', 'TimeoutError'); };
  await assert.rejects(checkUnpaidHistory(input), { name: 'TimeoutError' });
  input.unpaid.progress = saved[0];
  assert.equal(saved[0].through, 5);
  input.finalized = async () => false;
  assert.deepEqual(await checkUnpaidHistory(input), {});
  input.finalized = async () => true;
  assert.equal((await checkUnpaidHistory(input)).proven, true);
  assert.deepEqual(seen, [2, 3, 4, 5]);
});

for (const [label, content, number] of [
  ['a payment before the mark', transfer('seller'), 199],
  ['a payment in the mark block', transfer('SELLER'), 200],
  ['a payment after the mark', transfer('seller'), 201],
  ['another transaction kind', { ...transfer('other'), type: 'other' }, 201],
  ['another payload kind', { ...transfer('other'), data: ['other', transfer('other').data[1]] }, 201],
  ['two different recipients', transfer('other', 'seller'), 201],
  ['an unreadable number', null, 201],
]) {
  test(`${label} keeps the place and stops the checkpoint before that number`, async () => {
    const { input, seen, saved } = history();
    const read = input.read;
    input.read = async nonce => nonce === 3 ? content && { content, blockNumber: number, blockHash: hash } : read(nonce);
    assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: content === null });
    assert.equal(saved[0].through, 2);
    input.unpaid.progress = saved[0];
    assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: content === null });
    assert.deepEqual(seen, [2]);
    assert.equal(saved.length, 1);
  });
}

test('a late payment excludes a transfer only with its bound final delivery and fresh readback', async t => {
  const { default: Database } = await import('better-sqlite3');
  const { contentHash } = await import('@kynesyslabs/dacs');
  const { DACS_SELLER_HTTP_PATHS: paths, wireOperationBinding, wireOperationId } = await import('@kynesyslabs/dacs/wire');
  const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
  const { startLateReport } = await import('../src/dacs/refused-payment-reports.mjs');
  const { paymentAssignments } = await import('../src/devnet-demo/unpaid-commitment.mjs');
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE kit_payment_transactions (tx TEXT PRIMARY KEY, jobId TEXT, operationId TEXT);
    CREATE TABLE kit_late_payment_reports (jobId TEXT, tx TEXT, binding TEXT, reason TEXT, PRIMARY KEY(jobId, tx));`);
  const jobId = 'B', buyer = 'buyer', seller = 'seller', profile = {}, txHash = 'a'.repeat(64), settlementId = 'demos:' + txHash;
  const target = { jobId, seller, path: paths.payments };
  const agreement = { jobId, listingRef: { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) }, parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }],
    terms: { payoutBindings: [{ payeeAddress: seller }], price: { amount: '1', currency: 'DEM' } } };
  const agreementHash = contentHash(agreement), binding = wireOperationBinding({ profile, buyer, agreementHash });
  const latePaymentReport = { jobId, txHash, payerPayingKey: buyer, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, includedBefore: 100 };
  const intake = { disposition: 'verified', fulfilment: 'claim', settlementId, evidenceHash: hash,
    settlementIdentity: { txHash, blockNumber: 201, includedAt: 99 } };
  const paid = { jobId, agreement, agreementHash, settlementBound: true, stage: 'delivered', latePaymentReport,
    nativeEvidenceWork: { txHash, payerPayingKey: buyer, address: 'evidence', nativeReceipt: {}, intake },
    deliveryReady: { anchorReceipt: {} }, deliveryEvidenceWork: { receipt: {} } };
  db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txHash, jobId, wireOperationId(target));
  const run = async ({ session = paid, state = 'none', price = '1000000000', enabled = true, unreadable = false, proven = false } = {}) => {
    const { input, saved } = history(), read = input.read, assignments = new Map(), checked = [];
    const agent = {
      settlementJob: id => id === settlementId ? jobId : null,
      durableSessionOf: job => job === jobId ? structuredClone(session) : null,
      retainsPaymentClaim: (job, claim) => job === jobId && claim.txHash === txHash && claim.payerPayingKey === buyer,
      async revalidateCompletedAnswer({ jobId, path, outcome }) {
        checked.push({ jobId, path, answer: JSON.parse(outcome.text) });
        if (unreadable) throw new Error('TEST source unavailable');
      },
    };
    const { paymentFor } = paymentAssignments({ agent, db, seller, profile, deliveryEvidenceEnabled: enabled,
      inspectOperation: () => ({ state }) });
    input.read = nonce => nonce === 2 ? { hash: txHash, content: transfer(seller), blockNumber: 201, blockHash: hash } : read(nonce);
    Object.assign(input.unpaid, { jobId: 'A', amountOs: price, paymentFor: used => paymentFor(used, buyer, assignments) });
    if (unreadable) await assert.rejects(checkUnpaidHistory(input), /TEST source unavailable/);
    else if (proven) assert.equal((await checkUnpaidHistory(input)).proven, true);
    else assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: false });
    if (!proven) assert.deepEqual(saved, []);
    assert.deepEqual([...assignments.keys()], proven ? [txHash] : []);
    assert.equal(checked.length, proven || unreadable ? 1 : 0);
    if (checked.length) {
      const [{ jobId: job, path, answer }] = checked;
      assert.deepEqual([job, path, answer.status, answer.settlementId, answer.evidenceAddress, answer.evidenceHash, answer.delivery.status],
        [jobId, paths.payments, 'payment-evidenced', settlementId, 'evidence', hash, session.stage]);
    }
  };

  await t.test('a claim alone', () => run({ session: { jobId, agreement, agreementHash } }));
  await t.test('delivery without a late report in the store', () => run());
  assert.ok(startLateReport(db, latePaymentReport, binding));
  for (const [label, change] of [
    ['claim before payment work', { nativeEvidenceWork: undefined }],
    ['no authenticated late report', { latePaymentReport: undefined }],
    ['another reported transfer', { latePaymentReport: { ...latePaymentReport, txHash: hash } }],
    ['inclusion at expiry', { latePaymentReport: { ...latePaymentReport, includedBefore: 99 } }],
    ['delivery held', { deliveryReady: undefined }],
    ['delivery evidence held', { deliveryEvidenceWork: {} }],
    ['work still running', { stage: 'native-payment-evidence-held' }],
    ['indeterminate credit', { settlementCredit: 'indeterminate' }],
    ['another intake block', { nativeEvidenceWork: { ...paid.nativeEvidenceWork,
      intake: { ...intake, settlementIdentity: { ...intake.settlementIdentity, blockNumber: 202 } } } }],
  ]) await t.test(label, () => run({ session: { ...paid, ...change } }));
  await t.test('pending wire attempt', () => run({ state: 'pending' }));
  await t.test('readback unavailable', () => run({ unreadable: true }));
  const ready = { ...paid, stage: 'delivery-ready', deliveryEvidenceWork: undefined };
  await t.test('evidence publication still required', () => run({ session: ready }));
  await t.test('delivery ready is final when publication is disabled', () => run({ session: ready, enabled: false, proven: true }));
  for (const price of ['1000000000', '2000000000']) await t.test('final delivery with unpaid amount ' + price, () => run({ price, proven: true }));
  db.prepare('UPDATE kit_late_payment_reports SET binding = ?').run(wireOperationBinding({ profile, buyer: 'other', agreementHash }));
  await t.test('late report bound to a different buyer', () => run());
});

test('only an exact verified completed payment of another price and order passes a seller transfer', async () => {
  const { input, saved } = history();
  const tx = 'a'.repeat(64), read = input.read;
  input.read = nonce => nonce === 2 ? { hash: tx, content: transfer('seller'), blockNumber: 201, blockHash: hash } : read(nonce);
  let verified = 0;
  const record = { jobId: 'B', txHash: tx, amountOs: '1', answer: { state: 'completed', outcome: { status: 200 } },
    verify: async () => { verified++; } };
  input.unpaid.jobId = 'A';
  input.unpaid.amountOs = '1';
  input.unpaid.paymentFor = () => record;
  assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: false });
  input.unpaid.amountOs = '2';
  assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: false });
  record.settlementId = 'demos:' + tx;
  for (const payment of [null, { ...record, settlementId: 'demos:' + hash }, { ...record, answer: { state: 'pending' } },
    { ...record, answer: { state: 'completed', outcome: { status: 409 } } },
    { ...record, txHash: hash }, { ...record, jobId: 'A' }]) {
    input.unpaid.paymentFor = () => payment;
    assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: false });
  }
  assert.equal(verified, 0);
  input.unpaid.paymentFor = () => ({ ...record, verify: async () => { throw new Error('unverified payment'); } });
  await assert.rejects(checkUnpaidHistory(input), /unverified payment/);
  assert.deepEqual(saved, []);
  input.unpaid.paymentFor = used => used.hash === tx ? record : null;
  assert.equal((await checkUnpaidHistory(input)).proven, true);
  assert.equal(verified, 1);
});

test('the verified settlement for this exact transfer rules out a second order at the same price', async () => {
  const { input, saved } = history();
  const tx = 'a'.repeat(64), read = input.read;
  input.read = nonce => nonce === 2 ? { hash: tx, content: transfer('seller'), blockNumber: 201, blockHash: hash } : read(nonce);
  const settlementId = 'demos:' + tx;
  const outcome = { status: 200, text: JSON.stringify({ status: 'payment-evidenced', settlementId, delivery: { status: 'delivered' } }) };
  let verified = 0;
  const paid = { jobId: 'B', amountOs: '1', txHash: tx, settlementId, answer: { state: 'completed', outcome },
    verify: async () => { verified++; } };
  Object.assign(input.unpaid, { jobId: 'A', amountOs: '1', paymentFor: () => paid });
  for (const change of [{ settlementId: 'demos:' + hash }, { jobId: 'A' }, { txHash: hash }, { answer: { state: 'pending' } }]) {
    input.unpaid.paymentFor = () => ({ ...paid, ...change });
    assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: false });
  }
  assert.equal(verified, 0);
  input.unpaid.paymentFor = () => ({ ...paid, verify: async () => { throw new Error('source unavailable'); } });
  await assert.rejects(checkUnpaidHistory(input), /source unavailable/);
  assert.deepEqual(saved, []);
  input.unpaid.paymentFor = () => paid;
  assert.equal((await checkUnpaidHistory(input)).proven, true);
  assert.equal(verified, 1);
  assert.ok(saved.length);
});

test('storage writes and one-argument sends to other recipients pass the final observations', async () => {
  const { input } = history();
  input.read = async nonce => ({
    content: nonce === 2 ? { type: 'storageProgram', data: ['storageProgram', {}] }
      : { type: 'native', to: 'other', data: ['native', { nativeOperation: 'send', args: ['other'] }] },
    blockNumber: nonce === 2 ? 10 : 216, blockHash: hash,
  });
  assert.deepEqual(await checkUnpaidHistory(input), { proven: true, head: 216, first: 1, last: 5 });
});

test('native history requires a send with one or two arguments', async () => {
  for (const [nativeOperation, args] of [['send', []], ['send', ['other', '1', 'extra']], ['other', ['other']]]) {
    const { input, saved } = history();
    input.read = async () => ({ content: { type: 'native', to: 'other', data: ['native', { nativeOperation, args }] }, blockNumber: 201 });
    assert.deepEqual(await checkUnpaidHistory(input), { historyMissing: false });
    assert.equal(saved.length, 0);
  }
});

test('a transaction outside the agreement and head or a checkpoint outside the mark and head keeps the place', async () => {
  for (const blockNumber of [9, 217]) {
    const { input, saved } = history();
    input.read = async () => ({ content: transfer('other'), blockNumber, blockHash: hash });
    assert.deepEqual(await checkUnpaidHistory(input), {});
    assert.equal(saved.length, 0);
  }
  for (const number of [199, 217, 201.5]) {
    const { input, seen } = history();
    input.unpaid.progress = { first: 1, through: 2, block: { number, hash }, below: false, agreementBlock: 10 };
    assert.deepEqual(await checkUnpaidHistory(input), {});
    assert.deepEqual(seen, []);
  }
});

test('a different account number or a lower head requires another final observation', async () => {
  for (const change of [{ accountNumber: async () => 6 }, { head: async () => 215 }]) {
    const { input, saved } = history();
    Object.assign(input.reads, change);
    assert.deepEqual(await checkUnpaidHistory(input), {});
    assert.equal(saved[0].through, 5);
  }
});

for (const [remaining, checkpoints] of [
  [14_999, [2, 3, 4, 5, 6, 7, 8, 9, 10]],
  [15_000, [5, 9]],
  [15_001, [5, 9]],
]) {
  test(`confirmed buyer history saves every ${remaining < 15_000 ? 'transaction' : 'fourth transaction'} with ${remaining} ms left`, async () => {
    const { input, saved } = history();
    input.last = 10;
    input.unpaid.remaining = () => remaining;
    assert.equal((await checkUnpaidHistory(input)).proven, true);
    assert.deepEqual(saved.map(({ through }) => through), checkpoints);
  });
}

for (const [label, below, answer, seen, from = 10] of [
  ['a payment to the seller', { 4: ['seller', 10], 3: ['other', 9] }, { historyMissing: false }, [4]],
  ['a payment further down', { 4: ['other', 10], 3: ['seller', 10], 2: ['other', 9] }, { historyMissing: false }, [4, 3]],
  ['only an earlier transfer to the seller', { 4: ['other', 10], 3: ['seller', 9] }, 'proven', [4, 3]],
  ['nothing down to the first number', { 4: ['other', 10], 3: ['other', 10], 2: ['other', 10], 1: ['other', 10] }, 'proven', [4, 3, 2, 1]],
  ['a number that is not shown', { 4: ['other', 10], 3: null }, { historyMissing: true }, [4, 3]],
  ['a later block', { 4: ['other', 11] }, {}, [4]],
  ['a payment in an earlier block with the commitment\'s time', { 4: ['other', 9], 3: ['seller', 9], 2: ['other', 8] }, { historyMissing: false }, [4, 3], 9],
  ['nothing in an earlier block with the commitment\'s time', { 4: ['other', 9], 3: ['seller', 8] }, 'proven', [4, 3], 9],
]) {
  test(`numbers below an Agreement at the commitment's time are checked: ${label}`, async () => {
    const { input, saved } = history(), { read } = input, lower = [];
    Object.assign(input, { first: 5, last: 9, closingBlock: { ...input.closingBlock, account: 6 }, inTime: ({ blockNumber }) => blockNumber >= from });
    input.read = async nonce => {
      if (nonce > 5) return read(nonce);
      lower.push(nonce);
      return below[nonce] && { content: transfer(below[nonce][0]), blockNumber: below[nonce][1], blockHash: hash };
    };
    const result = await checkUnpaidHistory(input);
    assert.deepEqual(answer === 'proven' ? result.proven : result, answer === 'proven' ? true : answer);
    assert.deepEqual(lower, seen);
    if (answer !== 'proven') return assert.deepEqual(saved, []);
    // They were checked before the saved checkpoint, and are not read again behind it.
    const progress = saved[0];
    lower.length = 0;
    assert.equal((await checkUnpaidHistory({ ...input, unpaid: { ...input.unpaid, progress } })).proven, true);
    assert.deepEqual(lower, []);
    // Nothing below an Agreement before the commitment's time is read. A checkpoint from then doesn't count once the node names a later time.
    saved.length = 0;
    assert.equal((await checkUnpaidHistory({ ...input, inTime: () => false })).proven, true);
    assert.deepEqual([lower, saved[0].below], [[], false]);
    assert.equal((await checkUnpaidHistory({ ...input, unpaid: { ...input.unpaid, progress: saved[0] } })).proven, true);
    assert.deepEqual(lower, seen);
    // One that names another block of the Agreement, or none, starts again as well.
    for (const agreementBlock of [9, undefined]) {
      lower.length = 0;
      assert.equal((await checkUnpaidHistory({ ...input, unpaid: { ...input.unpaid, progress: { ...progress, agreementBlock } } })).proven, true);
      assert.deepEqual(lower, seen);
    }
  });
}

test('a changed build or connection during the lower numbers proves and saves nothing', async () => {
  const { input, seen, saved } = history();
  Object.assign(input, { first: 5, last: 9, closingBlock: { ...input.closingBlock, account: 6 }, inTime: () => true, confirm: async () => false });
  input.read = async nonce => { seen.push(nonce); return { content: transfer('other'), blockNumber: 10, blockHash: hash }; };
  assert.deepEqual(await checkUnpaidHistory(input), {});
  assert.deepEqual([seen, saved], [[4], []]);
});
