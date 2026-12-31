import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto, { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import '../../packages/dacs-client/test/helpers/wire-client-fixture.mjs';
import { ordersForReview } from '../../packages/dacs-client/test/helpers/order-review.mjs';
import { installRetainedReadbackStandIns } from '../../packages/dacs-client/test/helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('../../packages/dacs-client/test/helpers/retained-native-lane-world-two-sided.mjs');
const { buildNativeTransferPayload } = await import('../../packages/dacs-client/src/dacs/wallet-transactions.mjs');
const { nativeWalletLaneKey } = await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');
const { HANDED_TO_WALLET } = await import('../../packages/dacs-client/src/dacs/unpaid-closing.mjs');
const { withTransaction } = await import('../../packages/dacs-client/src/dacs/transfer-record.mjs');
const { OperationError } = await import('../../packages/dacs-client/src/index.mjs');
const { bindHostStop, hostStopSourceOf } = await import('../../packages/dacs-client/src/host-stop.mjs');

// The purchase's own signed transfer and another one of the same wallet, as the journal keeps them. A is the hash of the first.
const OWN = 'own', OTHER = 'other';
let A;
const warning = '; this step wrote and sent nothing, and the payment may have been sent: do not pay again';
const held = 'The payment may have been sent and remains on hold because ';
const mismatch = held + 'the complete saved payload needs confirmation. Please do not pay again. Check the wallet history for ';
const onePayload = "the wallet's payment cannot be recovered from the journal: the claim read failed" + warning;
const evidence = "the wallet's payment cannot be recovered from the journal: the purchase's own records show a sign of a payment" + warning;
const unreadable = held + 'the journal could not be read. Please do not pay again.';
const rejected = "the wallet's payment cannot be recovered: the readback already rejected the transfer the journal holds" + warning;
const shared = "the wallet's payment cannot be recovered: another purchase of this wallet may own the same transfer, so the journal does not show whose payment it holds" + warning;
const invalid = "the wallet's payment cannot be recovered: the journal returned an unreadable recovery answer" + warning;
const RECOVERED = 'retained-native-journal';
const VERIFIED_AT_HELP = 'Your wallet reported a transaction. Waiting for the configured Demos RPC node to report it included (call verify_deal).';
const guidance = {
  payment_handoff: 'The payment was handed to your wallet once. If the page got no answer, open it again to look for this payment. Do not pay again.',
  // The guard went out for these payments, so the status names the possible send until the chain shows the transfer.
  broadcast_reported: 'The payment is unresolved. Retry is blocked because it may have been sent. Use verify_deal to check the original payment.',
  payment_uncertain: 'The payment outcome is uncertain. This wallet stays locked for new purchases here until the payment is resolved. Check this purchase and your wallet. Do not pay again.',
  settled_verified: 'paid, delivery not confirmed yet; do not pay again (the seller has not confirmed the delivery; ask again later)',
};

// The blocks of these tests come before the network's rule for signed results, so a payment needs no proof of its result.
const purchaseChecks = { finalResultFrom: 'not-active' };

const choices = [
  { name: 'saved hash with portal source', pointer: 'portal', journal: OWN, reads: 0, pending: true },
  { name: 'saved hash matches the journal', pointer: 'saved', journal: OWN, reads: 1, pending: true, attach: true },
  { name: 'saved hash differs from the journal', pointer: 'saved', journal: OTHER, reads: 1, refusal: mismatch },
  { name: 'saved hash with no journal transfer', pointer: 'saved', reads: 1, refusal: evidence },
  { name: 'saved hash with unreadable journal', pointer: 'saved', journal: 'unreadable', reads: 1, refusal: unreadable },
  { name: 'no hash and no journal transfer', reads: 4 },
  { name: 'journal transfer without a saved hash', journal: OWN, reads: 1, pending: true, attach: true },
  { name: 'journal transfer with a rejected pointer', pointer: 'rejected', journal: OWN, reads: 1, refusal: rejected },
  { name: 'no hash with unreadable journal', journal: 'unreadable', reads: 1, refusal: unreadable },
  { name: 'already verified payment', pointer: 'verified', journal: OWN, reads: 0 },
  { name: 'two purchases and a saved hash without a source', other: true, pointer: 'saved', journal: OWN, reads: 1, refusal: shared },
  { name: 'two purchases and no saved hash', other: true, journal: OWN, reads: 1, refusal: shared },
  { name: 'two purchases and a saved portal source', other: true, pointer: 'portal', journal: OWN, reads: 0, pending: true },
  { name: 'two purchases and no journal transfer', other: 'another time', reads: 4 },
  { name: 'no journal answer', invalidAnswer: true, reads: 0, refusal: invalid },
  { name: 'an unknown journal status', invalidAnswer: true, answer: { status: 'unknown' }, reads: 0, refusal: invalid },
  { name: 'an invalid issued hash', invalidAnswer: true, answer: { status: 'issued', hash: 'bad' }, reads: 0, refusal: invalid },
  { name: 'a verification time on a reported transfer', pointer: 'portal', verifiedAt: true, journal: OWN, reads: 0 },
  { name: 'two purchases with one payload and no journal transfer', other: true, reads: 1, refusal: onePayload },
];

// Compare all purchase tables and journal rows across process boundaries without passing their contents to the runner.
async function snapshot(w) {
  return createHash('sha256').update(w.rows()).update(JSON.stringify(await w.durable.entries())).digest('hex');
}

function pending(w) {
  w.node.answer(A, { observation: { status: 'pending', txHash: A }, body: { hash: A, status: 'pending' } });
}

// These recovery answers belong to a two-sided order; an ordinary order keeps its Phase 0 recovery. New two-sided
// purchases are switched off here, so the approved handoff is saved as an earlier process left it.
async function handedOff(w, key, timestamp = w.clock) {
  const p = await w.seedCommitted(key, { twoSided: true, status: 'approved', seedOrder({ protocol }) {
    protocol.wireProfile = { ...protocol.wireProfile, revision: w.binding.profile.revision, modules: TESTNET_PROFILE_TP1.tuple };
  } });
  const { terms: { buyer, seller, price, network }, state: { protocol } } = w.operation(p);
  const nonceFence = p.createNonce, expectedNonce = nonceFence + 1;
  const payload = buildNativeTransferPayload({ from: buyer.wallet, to: seller.payee, amountOs: price.amountOs,
    timestamp, nonce: expectedNonce, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId: p.operationId, kind: 'dem-transfer', network, from: buyer.wallet,
    target: seller.payee, amountOs: price.amountOs, nonceFence, expectedNonce, payload });
  w.ops.transition(p.operationId, 'approved', 'payment_handoff', {
    state: { protocol: { ...protocol, paymentRequest: HANDED_TO_WALLET } }, data: { nonceFence, expectedNonce, payloadHash },
  });
  return { ...p, expectedNonce };
}

// The lane row, then the intent row, in the exact shape the native transport saves for a sent payment.
async function keepSent(w, { hash, content, signature }) {
  const { source } = w.native;
  const row = { stage: 'broadcast-accepted', hash, nonce: content.nonce, networkBinding: await source.observeBinding(),
    signedTransaction: { hash, content, signature, status: '', blockNumber: null } };
  await w.durable.put(nativeWalletLaneKey(source.pins, content.from), row);
  await w.durable.put(`devnet/native-transfer/${hash}`, row);
}

async function seed(w, choice) {
  const other = choice.other && await handedOff(w, 'TEST-earlier', choice.other === 'another time' ? w.clock - 1 : w.clock);
  if (other) w.ops.transition(other.operationId, 'payment_handoff', 'cancelled');
  const p = await handedOff(w, 'TEST-recovery-choice');
  if (other) await w.service.acknowledgePaidOrders({ operationId: p.operationId, token: p.token, operationIds: [other.operationId] },
    ordersForReview(w, p.operationId));
  await w.service.nativePaymentLane(p);
  if (other) {
    const transfer = ({ network, from, expectedNonce, target, amountOs }) => ({ network, from, expectedNonce, target, amountOs });
    assert.notEqual(other.operationId, p.operationId);
    assert.deepEqual(transfer(w.coordinates.get(other.operationId)), transfer(w.coordinates.get(p.operationId)));
  }
  const own = w.signedTransfer(p);
  A = own.hash;
  if (choice.journal === OWN) await keepSent(w, own);
  const another = w.signedTransfer(p, { timestamp: w.clock + 1 });
  if (choice.journal === OTHER) await keepSent(w, another);
  if (choice.pointer === 'saved') {
    assert.equal(w.coordinates.reportHash(p.operationId, A), true);
  } else if (choice.pointer === 'portal') {
    pending(w);
    await w.reportPortal(p, A);
    if (choice.verifiedAt) w.db.prepare('UPDATE write_coordinates SET verified_at = ? WHERE operation_id = ?')
      .run(new Date(w.clock).toISOString(), p.operationId);
  } else if (choice.pointer === 'rejected') {
    const { from, target, amountOs } = w.coordinates.get(p.operationId);
    const content = { from, from_ed25519_address: from, nonce: p.expectedNonce + 1 };
    const body = { hash: A, status: 'confirmed', blockNumber: 7, content };
    const observation = withTransaction({ status: 'included', txHash: A, payer: from, payee: target, amountOs, blockNumber: 7,
      sourceDisposition: 'included', execution: 'executed', nonce: content.nonce, includedAt: w.clock }, body);
    w.node.answer(A, { observation, body });
    assert.equal((await w.reportPortal(p, A)).verification.outcome, 'pointer_rejected');
  } else if (choice.pointer === 'verified') {
    w.node.set(p, { ...own, mode: 'executed' });
    const { verification } = await w.reportPortal(p, A);
    assert.equal(verification.outcome, 'verified', JSON.stringify(verification));
  }
  if (choice.cuts) w.node.set(p, { ...own, mode: 'executed' });
  return {
    ...(choice.cuts ? { transaction: w.native.transaction, journal: await w.durable.entries() } : {}),
    existing: { directory: w.directory, wallet: { address: w.wallet.address } },
    hash: A, another: another.hash, operationId: p.operationId, key: p.key, chainNonce: w.chainNonce,
    agreements: [...standIns.agreements], commitments: [...standIns.commitments],
  };
}

function assertState(w, p, choice, attached) {
  const verified = choice.pointer === 'verified';
  const reported = choice.pointer === 'portal' || attached;
  const status = verified ? 'settled_verified' : reported ? 'broadcast_reported'
    : choice.pointer === 'rejected' ? 'payment_uncertain' : 'payment_handoff';
  const operation = w.operation(p), coords = w.coordinates.get(p.operationId);
  assert.equal(operation.status, status);
  assert.equal(coords.reportedTxHash, reported || verified || choice.pointer === 'saved' ? A : null);
  assert.equal(Boolean(coords.verifiedAt), verified || choice.verifiedAt === true);
  assert.equal(operation.state.protocol.nativePaymentLaneIssued, true);
  const events = (type) => w.history(p).filter((event) => event.type === type).map((event) => event.data);
  assert.equal(events('protocol_native_wallet_guard_issued').length, 1);
  assert.deepEqual(events('pointer_rejected').map(({ txHash }) => txHash), choice.pointer === 'rejected' ? [A] : []);
  const portal = verified || choice.pointer === 'portal' || choice.pointer === 'rejected';
  assert.deepEqual(events('broadcast_reported'), attached ? [{ txHash: A, source: RECOVERED }] : portal ? [{ txHash: A, source: 'portal' }] : []);
  const { next, protocol: { payment, paymentRecovery } } = w.service.status(w.accountId, p.operationId, p.token);
  assert.equal(next, choice.verifiedAt ? VERIFIED_AT_HELP : guidance[status]);
  if (verified) assert.deepEqual({ payment, paymentRecovery }, w.receiptsFor(p, A, attached ? RECOVERED : 'portal'));
  else assert.deepEqual([payment, paymentRecovery], [undefined, undefined]);
}

async function assertLaneHeld(w, p) {
  const code = w.operation(p).status === 'payment_handoff' ? 'native_payment_already_issued' : 'native_payment_lane_held';
  await assert.rejects(w.service.nativePaymentLane(p), { code });
}

async function recheck(w, choice, saved) {
  const { operationId, key } = saved;
  const p = { operationId, key, token: w.ops.handoffTokenFor(operationId) };
  const attach = choice.attach && !saved.replayed;
  assert.equal(await snapshot(w), saved.snapshot);
  assertState(w, p, choice, choice.attach && saved.replayed);
  const before = w.history(p), journal = await w.durable.entries();
  const reads = w.counters.entries;
  if (choice.pending) pending(w);
  if (choice.journal === 'unreadable') w.failEntries();
  let calls = 0, concurrent;
  const guard = mock.fn(w.protocol.readNativePaymentLane);
  const service = w.serviceWith(bindHostStop({
    ...w.protocol, readNativePaymentLane: guard,
    async readIssuedPaymentForHandoff(operation, options) {
      if (choice.race) {
        const answer = await w.protocol.readIssuedPaymentForHandoff(operation, options);
        assert.equal(answer.status, 'none');
        assert.equal(w.coordinates.reportHash(operationId, A), true);
        concurrent = await snapshot(w);
        return answer;
      }
      if (!choice.invalidAnswer) return w.protocol.readIssuedPaymentForHandoff(operation, options);
      assert.equal(operation.id, operationId);
      calls++;
      return choice.answer;
    },
  }, hostStopSourceOf(w.protocol)), { purchaseChecks });
  const answer = service.protocolRecheck({ operationId, token: p.token });
  if (choice.refusal) {
    await assert.rejects(answer, (error) => {
      assert.ok(error instanceof OperationError);
      assert.equal(error.code, 'payment_recovery_uncertain');
      assert.equal(error.message, choice.refusal === mismatch ? `${mismatch}${saved.another}.` : choice.refusal);
      assert.deepEqual(error.details, [mismatch, evidence, unreadable, onePayload].includes(choice.refusal) ? { operationId } : undefined);
      if (choice.refusal === onePayload) assert.equal(error.cause.code, 'outcome_unknown');
      else assert.deepEqual(error.cause, choice.refusal === unreadable ? new Error('TEST-entries-failed') : undefined);
      return true;
    });
  } else {
    const { operation, verification } = await answer;
    assert.deepEqual(operation, w.operation(p));
    if (choice.pending) {
      assert.equal(verification.outcome, 'awaiting_inclusion');
      assert.equal(verification.txHash, A);
      assert.equal(w.coordinates.get(operationId).observation.observation.status, 'pending');
    } else if (choice.pointer === 'verified') {
      // A settled two-sided payment is read back again and stays the same.
      assert.deepEqual([verification.outcome, verification.txHash], ['verified', A]);
    } else {
      assert.deepEqual(verification, choice.verifiedAt ? null : { outcome: 'no_transaction_reported' });
    }
  }
  assert.equal(w.counters.entries - reads, choice.attach && saved.replayed ? 0 : choice.reads, `journal entries reads: ${w.counters.entries - reads}`);
  assert.equal(guard.mock.callCount(), 0, 'wallet guard requests during recovery');
  if (choice.invalidAnswer) assert.equal(calls, 1);
  const history = w.history(p);
  assert.deepEqual(history.slice(0, before.length), before);
  assert.deepEqual(history.slice(before.length).map(({ type, data }) => ({ type, data })),
    attach ? [{ type: 'broadcast_reported', data: { txHash: A, source: RECOVERED } }] : []);
  assertState(w, p, choice.race ? { pointer: 'saved' } : choice, choice.attach);
  await assertLaneHeld(w, p);
  assert.deepEqual(await w.durable.entries(), journal);
  assert.equal(w.native.writes.length, 0);
  if (!attach) assert.equal(await snapshot(w), choice.race ? concurrent : saved.snapshot);
  return { ...saved, replayed: true };
}

// Follow one journal transfer through each durable step. Read the committed state again in the next process.
async function recoverThrough(w, saved, cut, stop) {
  const { operationId, transaction, after } = saved;
  const p = { operationId, key: saved.key, token: w.ops.handoffTokenFor(operationId) };
  const coords = () => w.coordinates.get(operationId);
  const paid = ['settlement', 'transfer', 'resolution'].includes(after);
  const attached = after && after !== 'pointer';
  assert.deepEqual(await w.durable.entries(), saved.journal);
  assertState(w, p, { pointer: paid ? 'verified' : after ? 'saved' : undefined }, attached);
  await assertLaneHeld(w, p);
  const count = (type) => w.history(p).filter((event) => event.type === type).length;
  assert.equal(count('settled_verified'), Number(paid));
  assert.equal(count('native_nonce_resolved'), Number(after === 'resolution'));
  const executed = ['pending', 'intent', 'lane'].includes(after);
  if (executed) assert.equal(coords().observation.observation.status, 'pending');
  if (paid) assert.equal(coords().observation.nativeNonceResolved === true, after === 'resolution');
  if (executed || paid) {
    w.native.transaction = transaction;
    w.native.block.content.ordered_transactions = [A];
    w.native.statusAnswer = { state: 'included', blockNumber: transaction.blockNumber };
  } else pending(w);
  const put = w.native.journal.put;
  mock.method(w.native.journal, 'put', async (key, row) => {
    const step = key === `devnet/native-transfer/${A}` ? 'intent' : 'lane';
    if (step === 'lane') assert.ok(key.startsWith('devnet/native-wallet/'));
    const current = saved.journal.find(([name]) => name === key);
    assert.equal(current?.[1].hash, A);
    assert.equal(row.hash, A);
    assert.equal(row.stage, 'observed');
    await put(key, row);
    current[1] = row;
    if (cut === step) stop({ ...saved, after: cut });
  });
  const exec = w.db.exec.bind(w.db);
  mock.method(w.db, 'exec', (sql) => {
    // The pointer is an autocommit write before the status transaction.
    if (cut === 'pointer' && sql === 'BEGIN IMMEDIATE' && coords().reportedTxHash === A) stop({ ...saved, after: cut });
    const result = exec(sql);
    if (sql === 'COMMIT' && (
      (cut === 'source' && count('broadcast_reported') === 1)
      || (cut === 'pending' && coords().observation?.observation?.status === 'pending')
      || (cut === 'settlement' && count('settled_verified') === 1)
      || (cut === 'transfer' && w.operation(p).state.protocol.transfer?.txHash === A)
      || (cut === 'resolution' && count('native_nonce_resolved') === 1)
    )) stop({ ...saved, after: cut });
    return result;
  });
  if (paid) {
    assert.equal((await w.service.protocolRecheck(p)).verification.outcome, 'verified');
    assert.equal(coords().observation.nativeNonceResolved === true, after === 'resolution');
    const result = await w.service.verifyDeal({ accountId: w.accountId, operationId, token: p.token });
    assert.equal(result.verification.outcome, 'verified');
    assert.equal(result.verification.nativeNonceResolved, true);
    assert.equal(count('native_nonce_resolved'), 1);
    assert.equal(count('settled_verified'), 1);
  } else await w.service.protocolRecheck(p);
  assert.equal(cut, 'finished', 'recovery must reach the requested save');
  return saved;
}

// Each worker stops with both databases open. Only public fixture identities and readback answers cross the restart.
async function worker({ choice, saved }) {
  let signatures = 0;
  if (saved) {
    A = saved.hash;
    saved.existing.wallet.signHex = () => { signatures++; throw new Error('unexpected signature'); };
    for (const [key, value] of saved.agreements) standIns.agreements.set(key, value);
    for (const [key, value] of saved.commitments) standIns.commitments.set(key, value);
  }
  const w = await retainedLaneWorld({ after() {} }, standIns, { fileBacked: true, existing: saved?.existing });
  w.service = w.serviceWith(w.protocol, { purchaseChecks });
  try {
    if (saved) {
      w.chainNonce = saved.chainNonce;
      mock.method(crypto, 'sign', saved.existing.wallet.signHex);
      syncBuiltinESMExports();
    }
    const stop = (data) => {
      assert.equal(w.sends(), 0);
      assert.equal(signatures, 0);
      if (saved && !['intent', 'lane', 'settlement'].includes(choice.cut)) assert.equal(w.native.writes.length, 0);
      writeSync(1, JSON.stringify(data));
      process.kill(process.pid, 'SIGKILL');
    };
    const next = !saved ? await seed(w, choice)
      : choice.cut ? await recoverThrough(w, saved, choice.cut, stop) : await recheck(w, choice, saved);
    stop({ ...next, snapshot: await snapshot(w) });
  } catch (error) {
    if (!saved) rmSync(w.directory, { recursive: true, force: true });
    throw error;
  }
}

function run(choice, saved) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'recovery-worker'], {
    input: JSON.stringify({ choice, saved }), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
  });
  if (child.error) throw child.error;
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  return JSON.parse(child.stdout);
}

if (process.argv[2] === 'recovery-worker') {
  await worker(JSON.parse(readFileSync(0, 'utf8')));
} else {
  test('a pointer saved during a journal read stays held through restart', (t) => {
    const saved = run({});
    t.after(() => rmSync(saved.existing.directory, { recursive: true, force: true }));
    const concurrent = run({ race: true, reads: 4 }, saved);
    run({ pointer: 'saved', reads: 1, refusal: evidence }, concurrent);
  });
  test('recovery resumes after each save and resolves the verified transfer once', (t) => {
    let saved = run({ cuts: true, journal: OWN });
    t.after(() => rmSync(saved.existing.directory, { recursive: true, force: true }));
    for (const cut of ['pointer', 'source', 'pending', 'intent', 'lane', 'settlement', 'transfer', 'resolution', 'finished']) {
      saved = run({ cut }, saved);
      assert.equal(saved.after, cut === 'finished' ? 'resolution' : cut);
    }
  });
  for (const [index, choice] of choices.entries()) {
    test(`choice ${index + 1} after restart with ${choice.name}`, (t) => {
      const saved = run(choice);
      t.after(() => rmSync(saved.existing.directory, { recursive: true, force: true }));
      const checked = run(choice, saved);
      run(choice, checked);
    });
  }
}
