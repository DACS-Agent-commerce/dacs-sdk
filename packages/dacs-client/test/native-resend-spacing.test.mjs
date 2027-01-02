// When the same bytes of a lost CREATE of the seller go out again, and when they do not: the growing gap between two tries, what the
// node must answer first, and one sender at a time. The real transport, boundary and durable journal run against a scripted TEST node
// that takes a write and forgets it; the clock is the test's. No network, chain or funds.
import { nodeDrop } from '../../../test/helpers/dropped-status.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SAFETY_MARGIN_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { ARTIFACT_SEPARATORS, contentHash, logicalToStorageProgramName, paymentEvidenceAddress, signComponentArtifact } from '@kynesyslabs/dacs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { STORAGE_WRITE_SUBMISSION_PROFILE } from '../src/devnet-demo/storage-write-recovery.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { cutAppend } from './helpers/effect-boundary-fixture.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { createWorld, JOB_IDS, NOW } from './helpers/native-create-world.mjs';
import { commitment, droppedAt, retainCommitment, sendThenDrop } from './helpers/windowed-commitment.mjs';
import { networkInfo, releaseNetworkInfo } from './helpers/network-info.mjs';

const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { classifyDispatchHistory } = await import('../src/wallet/native-dispatch-history.mjs');
const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');

const CHILD = fileURLToPath(new URL('./helpers/windowed-commitment-child.mjs', import.meta.url));
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE, GAP = 10 * MINUTE;
const intentKey = (tx) => `devnet/native-transfer/${tx.hash}`;
const rowsOf = async (journal, world, tx) => [await journal.get(intentKey(tx)), await journal.get(world.laneKey)];
const reasonOf = async (world, tx) => {
  const { reason, ...answer } = await world.recover(tx);
  assert.deepEqual(answer, { disposition: 'pending', hash: tx.hash, noResend: true });
  return reason;
};
const dropped = droppedAt();
const envelope = (result, response, extra) => ({ result, response, require_reply: false, extra });
// A world whose node took one CREATE at `nonce` and forgot it.
async function lostWrite(t, { nonce = 1, ...options } = {}) {
  const c = await boundedCreateWorld(t, options), tx = await sendThenDrop(c, 1, nonce);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  return { c, tx };
}

test('nothing is confirmed or sent inside the gap, also after a restart', async (t) => {
  const { c, tx } = await lostWrite(t), history = await c.states(tx);
  for (const row of await rowsOf(c.journal, c.world, tx)) assert.deepEqual(row.storageWriteTries, { count: 0, lastAt: NOW }, 'the first send is marked on both rows');
  c.elapsedMs = GAP - 1000;
  for (const restart of [false, true]) {
    if (restart) c.restart();
    assert.equal(await reasonOf(c.world, tx), 'resend_not_due');
    assert.deepEqual((await c.world.readback(tx.hash)).tries, { count: 0, nextAt: NOW + GAP });
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
    assert.deepEqual(await c.states(tx), history, 'no history record is added inside the gap');
  }
  c.elapsedMs = GAP;
  assert.equal(await reasonOf(c.world, tx), 'sent_again');
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 });
  assert.deepEqual((await c.world.readback(tx.hash)).tries, { count: 1, nextAt: NOW + GAP + 2 * GAP }, 'the next gap is twice as long');
  for (const row of await rowsOf(c.journal, c.world, tx)) assert.deepEqual([row.storageWriteTries, row.storageWriteResends], [{ count: 1, lastAt: NOW + GAP }, 1]);
});

test('a write signed before the signature domain activates and in no block is held: it is not confirmed or sent again, also after a restart', async (t) => {
  const { c, tx } = await lostWrite(t);
  c.answer = (message) => (message === 'getNetworkInfo' ? envelope(200, releaseNetworkInfo(true, 7, 1), null) : dropped(message));
  for (const [restart, elapsedMs] of [[false, GAP], [true, 3 * GAP]]) {
    if (restart) c.restart();
    c.elapsedMs = elapsedMs;
    assert.equal(await reasonOf(c.world, tx), 'not_sent_again');
    assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
    await assert.rejects(c.world.lease(), { code: 'outcome_unknown' }, 'the wallet stays held, so no other write is signed in its place');
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
    for (const row of await rowsOf(c.journal, c.world, tx)) assert.deepEqual(row.signedTransaction, tx, 'the signed bytes stay kept');
  }
});

test('a clock set back starts the gap again and a clock set forward sends the same bytes', async (t) => {
  // One refused try at +10 minutes; then the clock goes back to +1, so the last try lies nine minutes ahead.
  const back = await lostWrite(t), set = MINUTE;
  back.c.elapsedMs = GAP;
  back.c.answer = (message, call) => (message === 'confirmTx' ? confirmation(call.data, { valid: false }) : dropped(message));
  assert.equal(await reasonOf(back.c.world, back.tx), 'resend_not_confirmed');
  back.c.answer = droppedAt();
  back.c.elapsedMs = set;
  assert.deepEqual((await back.c.world.readback(back.tx.hash)).tries, { count: 1, nextAt: NOW + set }, 'a try can start at once, to save the new time');
  let asked = 0;
  back.c.nodeHook = async () => { asked += 1; };
  assert.equal(await reasonOf(back.c.world, back.tx), 'resend_not_due');
  assert.equal(asked, 0, 'the new time is saved without asking the node');
  for (const row of await rowsOf(back.c.journal, back.c.world, back.tx)) assert.deepEqual(row.storageWriteTries, { count: 1, lastAt: NOW + set }, 'no try is counted');
  for (let minute = 1; minute < 2 * GAP / MINUTE; minute += 1) {
    back.c.elapsedMs = set + minute * MINUTE;
    assert.equal(await reasonOf(back.c.world, back.tx), 'resend_not_due');
  }
  assert.equal(back.c.calls.broadcastTx, 1);
  back.c.elapsedMs = set + 2 * GAP;
  assert.equal(await reasonOf(back.c.world, back.tx), 'sent_again', 'one whole gap after the new time');
  assert.equal(back.c.calls.broadcastTx, 2);

  // Set back past the moment the row's chain was read, that read is not valid yet: the write waits and nothing is sent.
  const far = await lostWrite(t);
  for (const [elapsedMs, reason] of [[-365 * DAY, 'resend_not_due'], [-364 * DAY, 'not_sent_again'], [MINUTE, 'sent_again']]) {
    far.c.elapsedMs = elapsedMs;
    assert.equal(await reasonOf(far.c.world, far.tx), reason);
    assert.equal(far.c.calls.broadcastTx, reason === 'sent_again' ? 2 : 1);
  }

  const forward = await lostWrite(t);
  forward.c.elapsedMs = 365 * DAY;
  assert.equal(await reasonOf(forward.c.world, forward.tx), 'sent_again');
  assert.deepEqual(forward.c.world.sent.broadcasts, [forward.tx.hash, forward.tx.hash], 'the same write both times');
});

// The reference block of the first confirmation in the lookup rows, and the last block that could run the write without a signed network record.
const REFERENCE = 5, LAST = REFERENCE + 11;
const lookups = {
  status: (answer) => (message) => (message === 'getTransactionStatus' ? answer : undefined),
  body: (answer) => (message, call) => (message === 'getTxByHash' ? answer(call) : undefined),
  number: (answer) => (message) => (message === 'getAddressNonce' ? answer : undefined),
};
const notFound = (checkedThroughBlock) => () => envelope(404, null, { reason: 'not_found', checkedThroughBlock });
const UNCLEAR = [
  ['a status error', { answer: lookups.status(envelope(503, 'TEST-unavailable', null)) }],
  ['a status read that fails', { fails: 'getTransactionStatus', reason: 'not_sent_again' }],
  ['a pending status', { answer: lookups.status(envelope(200, { state: 'pending' }, '')) }],
  ['a drop with only a heightless miss', { answer: lookups.body(() => envelope(400, 'error', null)) }],
  ['a drop with an extra member', { answer: lookups.status(envelope(200, { state: 'dropped', code: 1 }, '')) }],
  ['a drop one block short of the head', { answer: lookups.body(notFound(REFERENCE - 1)) }],
  ['a status with one more member', { answer: lookups.status(envelope(200, { state: 'unknown', code: 1 }, '')) }],
  ['a body that is found', { answer: lookups.body((call) => envelope(200, { hash: call.data.hash }, null)) }],
  ['a body read that is unavailable', { answer: lookups.body(() => envelope(503, null, null)) }],
  ['a body through R+10 ahead of the head', { answer: lookups.body(notFound(LAST - 1)) }],
  ['a 400 with a named reason', { answer: lookups.body(() => envelope(400, 'error', { reason: 'not_found' })) }],
  ['an account number that is unreadable', { answer: lookups.number(envelope(200, { nonce: 0 }, null)) }],
  ['an account number that is used', { answer: lookups.number(envelope(200, 1, null)) }],
  ['an account number with a gap before the write', { nonce: 2 }],
];
test('only a drop checked through the current head permits a try inside the window', async (t) => {
  for (const [label, { answer = null, fails = null, nonce = 1, reason = 'write_not_clearly_unknown' }] of UNCLEAR) {
    const c = await boundedCreateWorld(t);
    const tx = await sendThenDrop(c, REFERENCE, nonce), rows = await rowsOf(c.journal, c.world, tx);
    c.elapsedMs = GAP;
    const valid = c.answer;
    c.answer = (message, call) => answer?.(message, call) ?? valid(message);
    c.nodeHook = async (message) => { if (message === fails) throw new Error('TEST-timeout'); };
    assert.equal(await reasonOf(c.world, tx), reason, label);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 }, label);
    assert.deepEqual(await rowsOf(c.journal, c.world, tx), rows, `${label}: the rows stay as they were`);
  }
  for (const [label, answer] of [['searched far enough', lookups.body(notFound(LAST))], ['the answer without a block', null]]) {
    const c = await boundedCreateWorld(t);
    const tx = await sendThenDrop(c, REFERENCE), rows = await rowsOf(c.journal, c.world, tx);
    c.elapsedMs = GAP;
    c.answer = answer;
    assert.equal(await reasonOf(c.world, tx), 'write_not_clearly_unknown', label);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 }, label);
    assert.deepEqual(await rowsOf(c.journal, c.world, tx), rows, label);
  }
  const c = await boundedCreateWorld(t);
  const tx = await sendThenDrop(c, REFERENCE);
  c.elapsedMs = GAP;
  assert.equal(await reasonOf(c.world, tx), 'sent_again');
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 });
  assert.deepEqual(c.world.sent.broadcasts, [tx.hash, tx.hash]);
});

const FEE_VIEW = { fees: { network_fee: '0', rpc_fee: '0', additional_fee: '0' } };
const confirmation = (transaction, data) => envelope(200, { data: { valid: true, reference_block: 0, message: 'TEST validated\n', gas_operation: null, transaction, ...data },
  signature: { type: 'ed25519', data: `0x${'11'.repeat(64)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'22'.repeat(32)}` } }, null);
const REFUSED_CONFIRMATIONS = [
  ['a fee where the first confirmation named none', () => ({ gas_operation: FEE_VIEW })],
  ['bytes the node calls invalid', () => ({ valid: false })],
  ['other bytes', (tx) => ({ transaction: { ...tx, content: { ...tx.content, nonce: 2 } } })],
];
test('a changed fee or refused confirmation stops the resend and the next gap asks again', async (t) => {
  for (const [label, changed] of REFUSED_CONFIRMATIONS) {
    const { c, tx } = await lostWrite(t);
    c.elapsedMs = GAP;
    c.answer = (message, call) => (message === 'confirmTx' ? confirmation(call.data, changed(call.data)) : dropped(message));
    assert.equal(await reasonOf(c.world, tx), 'resend_not_confirmed', label);
    assert.equal(await reasonOf(c.world, tx), 'resend_not_due', label);
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 }, label);
    c.answer = droppedAt();
    c.elapsedMs = 3 * GAP;
    assert.equal(await reasonOf(c.world, tx), 'sent_again', label);
    assert.deepEqual(c.calls, { confirmTx: 3, broadcastTx: 2 }, label);
  }
  // The row keeps the fee the first confirmation named: a confirmation without one is a changed fee.
  const { c, tx } = await lostWrite(t), kept = await rowsOf(c.journal, c.world, tx);
  for (const [at, key] of [intentKey(tx), c.world.laneKey].entries()) await c.journal.put(key, { ...kept[at], storageWriteGas: FEE_VIEW });
  c.elapsedMs = GAP;
  assert.equal(await reasonOf(c.world, tx), 'resend_not_confirmed', 'the fee of the row is gone');
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 });
});

// A child that recovers the seeded write when told to, and the promise of what it reported last.
function recoveringChild(t, path) {
  const env = { ...process.env, DACS_LOCK_ORDER_JOURNAL: path, DACS_LOCK_ORDER_SCENARIO: 'recover-on-go' };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(CHILD, [], { env, execArgv: [] });
  t.after(() => child.kill('SIGKILL'));
  const next = (event) => new Promise((resolve, reject) => {
    child.on('message', (message) => { if (message.event === event) resolve(message); });
    child.once('exit', (code) => reject(new Error(`the child ended with ${code} before ${event}`)));
  });
  return { child, ready: next('ready'), recovered: next('recovered') };
}
test('two processes that are both due send once', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'native-resend-spacing-')), path = join(directory, 'journal.sqlite');
  const journal = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const world = createWorld({ journal }), tx = await commitment(world);
  await retainCommitment(world, journal, tx);
  const children = [recoveringChild(t, path), recoveringChild(t, path)];
  await Promise.all(children.map(({ ready }) => ready));
  for (const { child } of children) child.send('go');
  const reports = await Promise.all(children.map(({ recovered }) => recovered));
  assert.deepEqual(reports.map(({ reason }) => reason).sort(), ['not_sent_again', 'sent_again']);
  assert.deepEqual(reports.flatMap(({ sent }) => sent.confirms), [tx.hash], 'one confirmation in both processes');
  assert.deepEqual(reports.flatMap(({ sent }) => sent.broadcasts), [tx.hash], 'one send in both processes');
  assert.deepEqual((await journal.get(world.laneKey)).storageWriteTries, { count: 1, lastAt: NOW });
});

const UNMARKED = [['no member', null], ['a negative count', { count: -1, lastAt: 0 }], ['a fraction', { count: 0.5, lastAt: 0 }], ['a text', { count: '0', lastAt: 0 }],
  ['a third member', { count: 0, lastAt: 0, extra: 0 }], ['no time', { count: 0 }], ['no count', { lastAt: 0 }]];
test('a write saved before the rule is read back and never sent, and a native transfer is refused', async (t) => {
  for (const stage of ['broadcast-started', 'broadcast-answered', 'broadcast-accepted']) {
    for (const [label, tries] of UNMARKED) {
      const c = await boundedCreateWorld(t), tx = await commitment(c.world);
      c.answer = droppedAt();
      await retainCommitment(c.world, c.journal, tx, stage, { signed: true, tries });
      const rows = await rowsOf(c.journal, c.world, tx);
      c.elapsedMs = 60 * DAY;
      assert.equal(await reasonOf(c.world, tx), 'saved_before_resend_rule', `${stage}: ${label}`);
      assert.deepEqual((await c.world.readback(tx.hash)).tries, { count: null, nextAt: null }, `${stage}: ${label}`);
      assert.deepEqual(c.calls, { confirmTx: 0, broadcastTx: 0 }, `${stage}: ${label}`);
      assert.deepEqual(await rowsOf(c.journal, c.world, tx), rows, 'nothing adds the member to an old row');
    }
  }
  const c = await boundedCreateWorld(t), { address } = c.world.wallet;
  await assert.rejects(c.world.recover({ hash: 'a'.repeat(64), content: { type: 'native', from: address, to: address, amount: 1, nonce: 1 } }), { code: 'storage_recovery_only' });
});

test('a write that never lands keeps the history small', async (t) => {
  // Compare a node that keeps refusing confirmation with one that forgets even the permitted resend.
  const refused = await lostWrite(t), forgotten = await lostWrite(t);
  const before = (await refused.c.states(refused.tx)).length;
  const beforeForgotten = (await forgotten.c.states(forgotten.tx)).length;
  refused.c.answer = (message, call) => message === 'confirmTx' ? confirmation(call.data, { valid: false }) : dropped(message);
  // A read every minute for a day; later gaps are a day long, so the reads around each end of a gap are the ones that can send.
  const minutes = [...Array(24 * 60).keys()].map((minute) => minute + 1);
  for (let day = 1; day < 30; day += 1) for (let minute = -3; minute <= 3; minute += 1) minutes.push(...[0, 370, 1110].map((offset) => day * 24 * 60 + offset + minute));
  for (const minute of minutes.filter((value) => value > 0).sort((left, right) => left - right)) {
    for (const { c, tx } of [refused, forgotten]) {
      c.elapsedMs = minute * MINUTE;
      if ((await c.world.readback(tx.hash)).tries.nextAt <= NOW + c.elapsedMs) await c.world.recover(tx);
    }
  }
  const tries = refused.c.calls.confirmTx - 1;
  assert.ok(tries >= 25 && tries <= 40, `${tries} tries in 30 days`);
  assert.equal(refused.c.calls.broadcastTx, 1);
  assert.ok((await refused.c.states(refused.tx)).length - before <= 6 * tries, 'at most six history records for each try');
  assert.deepEqual(forgotten.c.calls, { confirmTx: 2, broadcastTx: 2 });
  assert.equal((await forgotten.c.states(forgotten.tx)).length - beforeForgotten, 6, 'one resend in 30 days');
});

test('recoverStorageWrite uses one clock reading for its due decision and keeps the write pending without saving when the clock is invalid', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'native-resend-clock-')), path = join(directory, 'journal.sqlite');
  const journal = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  let clock = () => NOW;
  const world = createWorld({ journal, now: () => clock(), answer: droppedAt() }), tx = await commitment(world);
  await retainCommitment(world, journal, tx, 'broadcast-accepted', { signed: true, tries: { count: 0, lastAt: NOW } });

  // A clock that ticks from NOW - 1 to NOW between two readings must still make one consistent decision (not resend inside the gap).
  let reads = 0;
  clock = () => (reads++ === 0 ? NOW - 1 : NOW);
  assert.equal(await reasonOf(world, tx), 'resend_not_due');
  assert.equal(reads, 1, 'one clock reading for the whole decision');
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
  for (const row of await rowsOf(journal, world, tx)) assert.deepEqual(row.storageWriteTries, { count: 0, lastAt: NOW - 1 });

  // A clock that returns no safe integer or a negative value keeps the write pending and saves nothing.
  for (const bad of [-1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, undefined, '1000']) {
    const before = await rowsOf(journal, world, tx);
    clock = () => bad;
    assert.equal(await reasonOf(world, tx), 'not_sent_again', String(bad));
    assert.deepEqual(world.sent, { confirms: [], broadcasts: [] }, String(bad));
    assert.deepEqual(await rowsOf(journal, world, tx), before, `${String(bad)}: nothing is saved`);
  }
});

async function makePaymentEvidenceCreate(world, jobId, nonce) {
  const logicalAddress = paymentEvidenceAddress(jobId, 'demos-native:DEM', 2);
  const artifact = await signComponentArtifact({
    evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', observedAt: NOW,
    paymentTxRefs: [{ kind: 'demos', txHash: 'a'.repeat(64), blockNumber: 7 }],
    paymentAmount: { amount: '2.5', currency: 'DEM' },
    settlementFinality: { model: 'bft-final', finalityObservedAt: NOW },
  }, ARTIFACT_SEPARATORS.SettlementEvidence, {
    algorithm: 'ed25519', signer: world.wallet.claim, sign: (bytes) => world.wallet.signBytes(bytes),
  });
  const programName = logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(world.wallet.address, programName, 1, '');
  const profile = world.capability.profile('https://wallet.test');
  const tx = buildStorageProgramCreatePayload({ from: world.wallet.address, storageAddress, programName, logicalAddress, signedListing: artifact, nonce, timestamp: NOW });
  tx.content.network = profile.transportBinding.network;
  tx.content.chainIdentity = profile.transportBinding.chainIdentity;
  Object.assign(tx.content.data[1].metadata, {
    artifactKind: 'SettlementEvidence',
    contentHash: contentHash(artifact),
    networkBinding: structuredClone(profile.transportBinding),
  });
  tx.hash = createHash('sha256').update(JSON.stringify(tx.content)).digest('hex');
  tx.signature = { type: 'ed25519', data: world.wallet.signHex(tx.hash) };
  return tx;
}

test('recoverStorageWrite requires an accepted submission and current submission profile before resending payment evidence', async (t) => {
  const refusedCases = [
    ['unknown submission', { storageWriteSubmission: 'unknown', storageWriteSubmissionProfile: STORAGE_WRITE_SUBMISSION_PROFILE }],
    ['refused-not-validator submission', { storageWriteSubmission: 'refused-not-validator', storageWriteSubmissionProfile: STORAGE_WRITE_SUBMISSION_PROFILE }],
    ['missing submission', { storageWriteSubmission: undefined, storageWriteSubmissionProfile: STORAGE_WRITE_SUBMISSION_PROFILE }],
    ['older submission profile', { storageWriteSubmission: 'accepted', storageWriteSubmissionProfile: 'hash-or-validator-relay/v2' }],
    ['missing submission profile', { storageWriteSubmission: 'accepted', storageWriteSubmissionProfile: undefined }],
  ];
  for (const [label, changes] of refusedCases) {
    const c = await boundedCreateWorld(t), tx = await makePaymentEvidenceCreate(c.world, JOB_IDS[0], 1);
    await c.world.retain(tx, 'broadcast-accepted', { signed: true, tries: null });
    for (const key of [intentKey(tx), c.world.laneKey]) {
      const updated = { ...await c.journal.get(key) };
      for (const [field, value] of Object.entries(changes)) {
        if (value === undefined) delete updated[field];
        else updated[field] = value;
      }
      await c.journal.put(key, updated);
    }
    assert.equal((await c.world.readback(tx.hash)).noFurtherSend, true, `${label}: the readback says so`);
    assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true }, label);
    assert.deepEqual(c.calls, { confirmTx: 0, broadcastTx: 0 }, `${label}: nothing is confirmed or resent`);
  }
  // Control: with accepted submission and the current submission profile, payment evidence is resent once.
  const control = await boundedCreateWorld(t), tx = await makePaymentEvidenceCreate(control.world, JOB_IDS[0], 1);
  await control.world.retain(tx, 'broadcast-accepted', { signed: true, tries: null });
  assert.equal(Object.hasOwn(await control.world.readback(tx.hash), 'noFurtherSend'), false, 'one more send is open');
  assert.deepEqual(await control.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true });
  assert.deepEqual(control.calls, { confirmTx: 1, broadcastTx: 1 }, 'control resends once');
  assert.equal((await control.world.readback(tx.hash)).noFurtherSend, true, 'its one resend is used');
  assert.deepEqual(await control.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true });
  assert.deepEqual(control.calls, { confirmTx: 1, broadcastTx: 1 }, 'payment evidence is resent at most once');
});

test('payment evidence whose confirmation the node refuses waits one growing gap before the node is asked again, also after a restart, and then goes out once', async (t) => {
  for (const [label, changed] of REFUSED_CONFIRMATIONS) {
    const c = await boundedCreateWorld(t), tx = await makePaymentEvidenceCreate(c.world, JOB_IDS[0], 1), answer = { disposition: 'pending', hash: tx.hash, noResend: true };
    await c.world.retain(tx, 'broadcast-accepted', { signed: true, tries: null });
    const mark = async () => { for (const row of await rowsOf(c.journal, c.world, tx)) assert.deepEqual(row.storageWriteConfirmTries, { count, lastAt }, label); };
    let count = 0, lastAt = NOW;
    c.answer = (message, call) => (message === 'confirmTx' ? confirmation(call.data, changed(call.data)) : undefined);
    assert.deepEqual(await c.world.recover(tx), answer, label);
    await mark();
    const history = await c.states(tx);
    for (const [restart, elapsedMs] of [[false, 0], [false, GAP - 1], [true, GAP - 1]]) {
      if (restart) c.restart();
      c.elapsedMs = elapsedMs;
      assert.deepEqual(await c.world.recover(tx), answer, label);
      assert.equal(Object.hasOwn(await c.world.readback(tx.hash), 'noFurtherSend'), false, `${label}: its one resend is still open`);
      assert.deepEqual([c.calls, await c.states(tx)], [{ confirmTx: 1, broadcastTx: 0 }, history], `${label}: nothing is asked or recorded inside the gap`);
    }
    c.elapsedMs = GAP;
    assert.deepEqual(await c.world.recover(tx), answer, label);
    count = 1; lastAt = NOW + GAP;
    await mark();
    c.answer = null;
    c.elapsedMs = 3 * GAP - 1;
    await c.world.recover(tx);
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 0 }, `${label}: the next gap is twice as long`);
    c.elapsedMs = 3 * GAP;
    await c.world.recover(tx);
    assert.deepEqual(c.calls, { confirmTx: 3, broadcastTx: 1 }, label);
    c.elapsedMs = 60 * DAY;
    await c.world.recover(tx);
    assert.deepEqual(c.calls, { confirmTx: 3, broadcastTx: 1 }, `${label}: it goes out again once at most`);
  }
});

test('reads of payment evidence the node never confirms keep the history small, and an unreadable mark of its tries asks nothing', async (t) => {
  const c = await boundedCreateWorld(t), tx = await makePaymentEvidenceCreate(c.world, JOB_IDS[0], 1);
  await c.world.retain(tx, 'broadcast-accepted', { signed: true, tries: null });
  const before = (await c.states(tx)).length;
  c.answer = (message, call) => (message === 'confirmTx' ? confirmation(call.data, { valid: false }) : undefined);
  for (let minute = 0; minute <= 24 * 60; minute += 5) { c.elapsedMs = minute * MINUTE; await c.world.recover(tx); }
  assert.ok(c.calls.confirmTx >= 5 && c.calls.confirmTx <= 9, `${c.calls.confirmTx} confirmations in a day`);
  assert.equal((await c.states(tx)).length - before, 3 * c.calls.confirmTx - 1, 'three history records for each confirmation, the first of which finds its signed record there');
  const asked = c.calls.confirmTx;
  for (const key of [intentKey(tx), c.world.laneKey]) await c.journal.put(key, { ...await c.journal.get(key), storageWriteConfirmTries: { count: -1, lastAt: 0 } });
  c.elapsedMs = 60 * DAY;
  await c.world.recover(tx);
  assert.equal(c.calls.confirmTx, asked);
});

test('a write at stage failed is never resent and with kept tries answers pending', async (t) => {
  for (const [label, extra] of [['withheld at last check', { failure: { withheld: true } }], ['proven failed', { failure: { blockNumber: 42, nonceFence: 0 } }]]) {
    const c = await boundedCreateWorld(t), tx = await c.world.makeCreate(JOB_IDS[0], 1);
    await c.world.retain(tx, 'failed', { signed: true, tries: { count: 0, lastAt: 0 } });
    for (const key of [intentKey(tx), c.world.laneKey]) await c.journal.put(key, { ...await c.journal.get(key), ...extra });
    const rows = await rowsOf(c.journal, c.world, tx);
    c.elapsedMs = 60 * DAY;
    assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true, reason: 'not_sent_again' }, label);
    assert.deepEqual(c.calls, { confirmTx: 0, broadcastTx: 0 }, label);
    assert.deepEqual(await rowsOf(c.journal, c.world, tx), rows, `${label}: nothing is changed`);
  }
});

test('the resend gap doubles from ten minutes and stays at one day once it reaches the cap', async (t) => {
  const c = await boundedCreateWorld(t), tx = await c.world.makeCreate(JOB_IDS[0], 1);
  for (const [count, minutes] of [[0, 10], [1, 20], [7, 1280], [8, 1440], [9, 1440]]) {
    await c.world.retain(tx, 'broadcast-accepted', { tries: { count, lastAt: NOW } });
    assert.deepEqual((await c.world.readback(tx.hash)).tries, { count, nextAt: NOW + minutes * MINUTE });
  }
  assert.deepEqual(c.calls, { confirmTx: 0, broadcastTx: 0 });
});

test('a CREATE withheld at the last check whose rows still say broadcast-started is not confirmed or sent by the timed resend, also after a restart', async t => {
  const c = await boundedCreateWorld(t);
  // The stop arrives once both rows are saved, and the writes that finish them as withheld fail.
  c.putFault = (key, value) => {
    if (value?.stage === 'broadcast-started') c.stopped = true;
    return value?.stage === 'failed';
  };
  await assert.rejects(c.send(JOB_IDS[0], 1), { code: 'writes_stopped' });
  c.stopped = false; c.putFault = null;
  const tx = await c.world.makeCreate(JOB_IDS[0], 1), rows = await rowsOf(c.journal, c.world, tx), records = await c.records(tx);
  assert.deepEqual(rows.map(row => [row.stage, row.storageWriteTries]), Array(2).fill(['broadcast-started', { count: 0, lastAt: NOW }]));
  assert.deepEqual(classifyDispatchHistory(records), { status: 'never-transmitted' }, 'one explicit reopen may still send these bytes');
  for (const restart of [false, true]) {
    if (restart) c.restart();
    c.elapsedMs += 60 * DAY;
    assert.equal(await reasonOf(c.world, tx), 'not_sent_again');
    assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });
    const answer = await c.world.capability.binding({ phase: 'readback', address: tx.content.from, hash: tx.hash, consumedByHash: 'b'.repeat(64) });
    assert.equal(answer.disposition, 'pending');
    assert.equal(answer.consumedByHash, undefined);
    assert.deepEqual([await rowsOf(c.journal, c.world, tx), await c.records(tx)], [rows, records], 'nothing is changed');
  }
});

test('a reopened CREATE records its send first and stays on readback across the next gap', async t => {
  const grants = createReopenGrants(), sentAt = NOW + DAY;
  let requests = 0;
  const stamps = { next: () => NOW + c.elapsedMs + (requests += 1) };
  const c = await boundedCreateWorld(t, { reopenGrants: { consume: grants.consume }, stamps }), { wallet } = c.world;
  c.referenceBlock = 1;
  const made = await c.world.makeCreate(JOB_IDS[0], 1), tx = { ...made, ...signedTransaction(signedCreateContent(made.content, { referenceBlock: 1 }), wallet.signHex) };
  c.putFault = (key, value) => {
    if (value?.stage === 'broadcast-started') c.stopped = true;
    return value?.stage === 'failed';
  };
  const lease = await c.world.lease();
  await assert.rejects(c.world.confirm(tx).then(confirmation => c.world.broadcast(lease, confirmation, tx.hash)), { code: 'writes_stopped' });
  c.stopped = false; c.putFault = null;
  const tries = async () => (await rowsOf(c.journal, c.world, tx)).map(row => [row.stage, row.storageWriteTries]);
  assert.deepEqual(await tries(), Array(2).fill(['broadcast-started', { count: 0, lastAt: NOW }]));
  c.elapsedMs = DAY;
  let atSend;
  c.nodeHook = async message => { if (message === 'broadcastTx') atSend = await tries(); };
  const [{ operationId }] = await c.records(tx), confirms = c.calls.confirmTx;
  const reopen = () => c.world.capability.reopenWithheldBroadcast({
    capability: grants.register({ operationId, lane: c.world.laneKey, hash: tx.hash }), signRpc: async message => wallet.signHex(message),
  });
  const known = releaseNetworkInfo();
  const inactive = { ...known, forks: { ...known.forks, referenceBlockRoom10: { activated: false } } };
  const report = (head, info) => {
    c.answer = message => {
      if (message === 'getNetworkInfo') return envelope(200, info, null);
      if (message === 'getLastBlockNumber') return envelope(200, head, null);
    };
  };
  for (const [head, info] of [[1, { ...known, nodeVersion: { version: 'TEST-unknown' } }], [1, networkInfo()], [0, known], [12, known], [3, inactive]]) {
    report(head, info);
    await assert.rejects(reopen(), { code: 'native_confirmation_required' });
    assert.deepEqual([c.calls.confirmTx - confirms, c.calls.broadcastTx], [0, 0]);
    assert.deepEqual(await tries(), Array(2).fill(['broadcast-started', { count: 0, lastAt: NOW }]));
  }
  report(2, known);
  const { result } = await reopen();
  assert.equal(c.calls.confirmTx, confirms);
  assert.equal(result, 200);
  assert.deepEqual(atSend, Array(2).fill(['broadcast-started', { count: 0, lastAt: sentAt }]), 'the time is saved before the request');
  assert.deepEqual(await tries(), Array(2).fill(['broadcast-accepted', { count: 0, lastAt: sentAt }]));
  const sent = { ...c.calls };
  assert.equal(sent.broadcastTx, 1);
  c.elapsedMs += GAP - 1000;
  assert.equal(await reasonOf(c.world, tx), 'not_sent_again');
  assert.deepEqual(c.calls, sent);
  c.restart();
  c.elapsedMs += 1000;
  assert.equal(await reasonOf(c.world, tx), 'not_sent_again');
  assert.deepEqual(c.calls, { confirmTx: sent.confirmTx, broadcastTx: 1 });
  assert.equal((await c.world.readback(tx.hash)).tries.nextAt, null);
});

test('a kept broadcast-started CREATE reconfirmed at a higher block saves that block before sending and holds the number until the count from it ends', async t => {
  const grants = createReopenGrants();
  let requests = 0;
  const stamps = { next: () => NOW + c.elapsedMs + (requests += 1) };
  const c = await boundedCreateWorld(t, { reopenGrants: { consume: grants.consume }, stamps }), { wallet } = c.world;
  const chain = createReferenceBlockNode({ reviewed: true, head: 5, room10: true, notFoundMode: '404', address: wallet.address, signHex: wallet.signHex });
  chain.reply = (message, data) => message === 'getBlockByNumber' && data.blockNumber === 0
    ? envelope(200, { number: 0, status: 'confirmed', hash: 'c'.repeat(64), content: { ordered_transactions: [] } }, null) : undefined;
  c.answer = (message, call) => (['confirmTx', 'broadcastTx'].includes(message) ? undefined : chain.handle({ method: 'nodeCall', params: [call] }));
  c.referenceBlock = 1;
  const made = await c.world.makeCreate(JOB_IDS[0], 1), tx = { ...made, ...signedTransaction(signedCreateContent(made.content, { referenceBlock: 1 }), wallet.signHex) };
  c.putFault = (_key, value) => {
    if (value?.stage === 'broadcast-started') c.stopped = true;
    return value?.stage === 'failed';
  };
  const lease = await c.world.lease();
  await assert.rejects(c.world.confirm(tx).then(confirmation => c.world.broadcast(lease, confirmation, tx.hash)), { code: 'writes_stopped' });
  c.stopped = false; c.putFault = null;
  const refs = async () => (await rowsOf(c.journal, c.world, tx)).map(row => [row.stage, row.storageWriteReferenceBlock]);
  assert.deepEqual(await refs(), Array(2).fill(['broadcast-started', 1]));
  c.referenceBlock = 5;
  c.elapsedMs = DAY;
  let atSend;
  c.nodeHook = async message => {
    if (message === 'broadcastTx') {
      atSend = await refs();
      throw new Error('TEST-broadcast-lost');
    }
  };
  const [{ operationId }] = await c.records(tx);
  const previous = chain.reply, confirms = c.calls.confirmTx;
  const info = await chain.handle({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
  info.response.nodeVersion.version = 'TEST-unknown';
  chain.reply = (message, data) => message === 'getNetworkInfo' ? info : previous(message, data);
  const unknown = grants.register({ operationId, lane: c.world.laneKey, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => true });
  await assert.rejects(c.world.capability.reopenWithheldBroadcast({ capability: unknown, signRpc: async message => wallet.signHex(message) }), { code: 'native_confirmation_required' });
  assert.deepEqual([c.calls.confirmTx - confirms, c.calls.broadcastTx], [0, 0]);
  assert.deepEqual(await refs(), Array(2).fill(['broadcast-started', 1]));
  chain.reply = previous;
  const capability = grants.register({ operationId, lane: c.world.laneKey, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => true });
  await assert.rejects(c.world.capability.reopenWithheldBroadcast({ capability, signRpc: async message => wallet.signHex(message) }), error => error.message === 'request failed' && error.cause?.message === 'TEST-broadcast-lost');
  assert.deepEqual(atSend, Array(2).fill(['broadcast-started', 5]), 'the higher reference block is saved before the request goes out');
  assert.deepEqual(await refs(), Array(2).fill(['broadcast-started', 5]));
  c.nodeHook = null;
  c.restart();
  chain.later(7); // head 12: old count from 1 would open closing here
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  assert.deepEqual((await rowsOf(c.journal, c.world, tx)).map(row => row.closing?.block?.number), [undefined, undefined]);
  chain.later(4); // head 16: count from 5 opens closing here
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  assert.deepEqual((await rowsOf(c.journal, c.world, tx)).map(row => row.closing?.block?.number), [16, 16]);
  chain.later(12); // head 28: old count from 1 ends (12 + 11 + 5)
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending', 'still held where the old count ends');
  chain.later(3); // head 31: one block before the count from 5 ends
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  chain.later(1); // head 32: after the count from 5 ends (16 + 11 + 5)
  const answer = await c.world.readback(tx.hash);
  assert.equal(answer.disposition, 'failed');
  assert.equal(answer.neverExecuted, true);
});

test('a kept broadcast-started CREATE reconfirmed at a lower block keeps its higher block, and one reconfirmed without a readable block sends nothing', async t => {
  const grants = createReopenGrants();
  let requests = 0;
  const stamps = { next: () => NOW + c.elapsedMs + (requests += 1) };
  const c = await boundedCreateWorld(t, { reopenGrants: { consume: grants.consume }, stamps }), { wallet } = c.world;
  const chain = createReferenceBlockNode({ head: 5, room10: true, notFoundMode: '404', address: wallet.address, signHex: wallet.signHex });
  chain.reply = (message, data) => message === 'getBlockByNumber' && data.blockNumber === 0
    ? envelope(200, { number: 0, status: 'confirmed', hash: 'c'.repeat(64), content: { ordered_transactions: [] } }, null) : undefined;
  c.answer = (message, call) => (['confirmTx', 'broadcastTx'].includes(message) ? undefined : chain.handle({ method: 'nodeCall', params: [call] }));
  c.referenceBlock = 5;
  const made = await c.world.makeCreate(JOB_IDS[0], 1), tx = { ...made, ...signedTransaction(signedCreateContent(made.content, { referenceBlock: 5 }), wallet.signHex) };
  c.putFault = (_key, value) => {
    if (value?.stage === 'broadcast-started') c.stopped = true;
    return value?.stage === 'failed';
  };
  const lease = await c.world.lease();
  await assert.rejects(c.world.confirm(tx).then(confirmation => c.world.broadcast(lease, confirmation, tx.hash)), { code: 'writes_stopped' });
  c.stopped = false; c.putFault = null;
  const [{ operationId }] = await c.records(tx);
  const refs = async () => (await rowsOf(c.journal, c.world, tx)).map(row => row.storageWriteReferenceBlock);
  assert.deepEqual(await refs(), [5, 5]);
  // Reconfirmation with no readable reference block sends nothing and keeps the stored rows.
  c.referenceBlock = null;
  c.elapsedMs = DAY;
  const missing = grants.register({ operationId, lane: c.world.laneKey, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => true });
  await assert.rejects(c.world.capability.reopenWithheldBroadcast({ capability: missing, signRpc: async message => wallet.signHex(message) }), { code: 'native_confirmation_required' });
  assert.equal(c.calls.broadcastTx, 0);
  assert.deepEqual(await refs(), [5, 5]);
  // Reconfirmation at a lower block keeps the row's higher block.
  c.referenceBlock = 3;
  const lower = grants.register({ operationId, lane: c.world.laneKey, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => true });
  const { result } = await c.world.capability.reopenWithheldBroadcast({ capability: lower, signRpc: async message => wallet.signHex(message) });
  assert.equal(result, 200);
  assert.equal(c.calls.broadcastTx, 1);
  assert.deepEqual(await refs(), [5, 5]);
});

for (const side of ['lane', 'intent']) {
  test(`a closing ${side} prevents a due CREATE confirmation and resend after restart`, async t => {
    const { c, tx } = await lostWrite(t);
    const key = side === 'lane' ? c.world.laneKey : intentKey(tx);
    await c.journal.put(key, { ...await c.journal.get(key), closing: { block: null } });
    const before = await rowsOf(c.journal, c.world, tx);
    c.restart();
    c.elapsedMs = GAP;
    assert.equal(await reasonOf(c.world, tx), 'not_sent_again');
    assert.deepEqual(await rowsOf(c.journal, c.world, tx), before);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  });
}

test('one slot left for two broadcast rows preserves every earlier row and sends nothing', async t => {
  const c = await boundedCreateWorld(t, { journalOptions: { maxRecords: 8 } });
  for (let n = 0; n < 7; n++) await c.journal.put(`TEST-kept/${n}`, { n });
  const before = await c.journal.entries();
  await assert.rejects(c.send(JOB_IDS[0], 1), { code: 'journal-capacity' });
  c.restart();
  assert.deepEqual((await c.journal.entries()).filter(([key]) => !key.startsWith('eb/')), before);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });
});

for (const withheld of [true, false]) {
  test(`payment evidence ${withheld ? 'withheld before broadcast ends on proof' : 'accepted for broadcast stays held on absence'}`, async t => {
    const c = await boundedCreateWorld(t), { wallet } = c.world;
    const chain = createReferenceBlockNode({ reviewed: true, head: 100, notFoundMode: '404', address: wallet.address, signHex: wallet.signHex });
    chain.reply = (message, data) => message === 'getBlockByNumber' && data.blockNumber === 0
      ? envelope(200, { number: 0, status: 'confirmed', hash: 'c'.repeat(64), content: { ordered_transactions: [] } }, null) : undefined;
    c.answer = (_message, call) => chain.handle({ method: 'nodeCall', params: [call] });
    const { content } = await makePaymentEvidenceCreate(c.world, JOB_IDS[0], 1);
    const tx = signedTransaction({ ...content, reference_block: 100 }, wallet.signHex);
    await c.world.retain(tx, withheld ? 'failed' : 'broadcast-accepted', { signed: true, tries: null });
    if (withheld) {
      for (const key of [intentKey(tx), c.world.laneKey]) {
        await c.journal.put(key, { ...await c.journal.get(key), failure: { withheld: true } });
      }
    }
    chain.later(11);
    const closing = await c.world.readback(tx.hash);
    assert.equal(closing.disposition, 'pending');
    for (const row of await rowsOf(c.journal, c.world, tx)) assert.equal(row.closing?.block.number, withheld ? 111 : undefined);
    c.restart();
    chain.later(16);
    const answer = await c.world.readback(tx.hash);
    assert.equal(answer.disposition, withheld ? 'failed' : 'pending');
    assert.equal(answer.neverExecuted, withheld ? true : undefined);
    assert.deepEqual(c.calls, { confirmTx: 0, broadcastTx: 0 });
  });
}

test('a later signed CREATE for the same publication keeps the earlier bytes on readback', async t => {
  const grants = createReopenGrants();
  const c = await boundedCreateWorld(t, { reopenGrants: { consume: grants.consume } }), { wallet, laneKey } = c.world;
  const made = await c.world.makeCreate(JOB_IDS[0], 1);
  const tx = signedTransaction(signedCreateContent(made.content, { referenceBlock: 1 }), wallet.signHex);
  await c.world.retain(tx, 'broadcast-started');
  const operationId = 'TEST-publication';
  const keep = (id, signed) => c.boundary.signPass({ operationId: id, lane: laneKey, kind: 'create', paidWrite: true,
    debitOs: '0', pinVersion: c.bound.binding.profile.pinVersion }, async () => Buffer.from(JSON.stringify(signed)));
  await keep(operationId, tx);
  const scope = { operationId, lane: laneKey, hash: tx.hash };
  const capability = grants.register(scope);
  assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'never-transmitted');
  const next = signedTransaction(signedCreateContent({ ...made.content, timestamp: NOW + 1 }, { referenceBlock: 1 }), wallet.signHex);
  assert.notEqual(next.hash, tx.hash);
  await keep(`demo/replacement/${tx.hash}`, next);
  await assert.rejects(c.world.capability.reopenWithheldBroadcast({ capability, signRpc: async message => wallet.signHex(message) }),
    { code: 'outcome_unknown' });
  c.restart();
  assert.notEqual((await c.world.capability.reopenEligibility(scope)).status, 'never-transmitted');
  assert.equal(await reasonOf(c.world, tx), 'not_sent_again');
  assert.deepEqual(c.calls, { confirmTx: 0, broadcastTx: 0 });
});

function signedDeliverable({ wallet, capability }) {
  const jobId = JOB_IDS[0], logicalAddress = 'dacs4:deliverable:' + jobId, programName = logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(wallet.address, programName, 1, '');
  const profile = capability.profile('https://wallet.test'), { policy, authority } = profile.demoArtifactPublication;
  const { phase, phaseIndex, policy: deliveryPolicy } = profile.deliveryPublication;
  const listing = { listingId: 'report', version: 1, contentHash: 'b'.repeat(64) }, agreementHash = 'a'.repeat(64);
  const report = { reportVersion: '1', kind: 'dacs-chatgpt-plugin/devnet-purchased-report', jobId, agreementHash, listing,
    title: 'Report', settlementId: 'demos:' + 'c'.repeat(64), producer: wallet.claim, content: { mediaType: 'text/plain; charset=utf-8', text: 'TEST' } };
  const tx = buildStorageProgramCreatePayload({ from: wallet.address, storageAddress, programName, logicalAddress, signedListing: report, nonce: 1, timestamp: NOW });
  const { content } = tx;
  const networkBinding = structuredClone(profile.transportBinding), artifactKind = 'Deliverable', payloadHash = contentHash(report);
  Object.assign(content, { network: networkBinding.network, chainIdentity: networkBinding.chainIdentity });
  Object.assign(content.data[1].metadata, { networkBinding, artifactKind, contentHash: payloadHash,
    artifactBinding: { version: '1', policy, authority, artifactKind, jobId, logicalAddress, writer: wallet.claim },
    deliveryBinding: { version: '1', profile: deliveryPolicy, jobId, phase, phaseIndex, listing, agreementHash,
      fulfilmentId: 'TEST-delivery', purchaseAmount: { currency: 'DEM', amount: '2.5' }, payloadHash } });
  return { ...tx, ...signedTransaction(signedCreateContent(content, { referenceBlock: 1 }), wallet.signHex) };
}

async function confirmedDelivery(t, afterSave) {
  const grants = createReopenGrants();
  let stamp = 0;
  const c = await boundedCreateWorld(t, {
    reopenGrants: { consume: grants.consume }, stamps: { next: () => NOW + c.elapsedMs + (++stamp) },
    wrap: journal => ({ ...journal, async put(key, value) {
      await journal.put(key, value);
      if (value.stage === 'broadcast-started' && value.storageWriteReopened) await afterSave(c, key, value);
    } }),
  });
  const { world } = c, tx = signedDeliverable(world);
  c.referenceBlock = 1;
  const lease = await world.lease(), confirmed = await world.confirm(tx);
  const [{ operationId }] = await c.records(tx), scope = { operationId, lane: world.laneKey, hash: tx.hash };
  // Stop before the request and interrupt the write that would finish both rows as failed.
  c.putFault = (_key, value) => {
    if (value.stage === 'broadcast-started') c.stopped = true;
    if (value.stage !== 'failed') return false;
    c.stopped = false;
    c.elapsedMs = GAP;
    return true;
  };
  const interrupt = () => assert.rejects(world.broadcast(lease, confirmed, tx.hash), { code: 'writes_stopped' });
  const rows = () => rowsOf(c.journal, c.world, tx);
  return { c, tx, rows, scope, grants, interrupt };
}

async function countedDelivery(t) {
  const delivery = await confirmedDelivery(t);
  const { c, tx, rows, interrupt } = delivery;
  // A saved dispatch-withheld rules out timed recovery. Restart at the cut before that record commits.
  cutAppend(c, 'dispatch-withheld');
  await interrupt();
  c.restart();
  const history = await c.states(tx);
  assert.equal(history.at(-1), 'dispatch-started');
  assert.deepEqual((await rows()).map(row => [row.stage, row.storageWriteTries]), Array(2).fill(['broadcast-started', { count: 0, lastAt: NOW }]));
  // Stop after saving the try, before recovery can ask the node to confirm.
  c.putFault = (_key, value) => {
    if (value.storageWriteTries?.count === 1) c.stopped = true;
    return false;
  };
  assert.equal(await reasonOf(c.world, tx), 'not_sent_again');
  c.stopped = false;
  return restartCountedDelivery(delivery, history);
}

// The saved journal of a seller before 94819b6ed. Recovery used to count before noticing that dispatch
// was withheld while it waited. Today's seller rechecks history under the lane lock before counting.
async function savedWithheldDelivery(t, afterSave) {
  const delivery = await confirmedDelivery(t, afterSave);
  const { c, tx, rows, scope, interrupt } = delivery;
  await interrupt();
  const records = await c.records(tx), history = records.map(record => record.state);
  assert.deepEqual(history, ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-withheld']);
  assert.deepEqual(records.at(-1), { ...records.at(-2), state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const [intent, lane] = await rows();
  assert.deepEqual(intent, lane);
  assert.deepEqual([intent.stage, intent.storageWriteTries], ['broadcast-started', { count: 0, lastAt: NOW }]);
  const counted = { ...intent, storageWriteTries: { count: intent.storageWriteTries.count + 1, lastAt: NOW + c.elapsedMs } };
  await c.journal.withWalletLock(scope.lane, async () => {
    await c.journal.put(intentKey(tx), counted);
    await c.journal.put(scope.lane, counted);
  });
  const restarted = await restartCountedDelivery(delivery, history);
  assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'never-transmitted');
  return restarted;
}

async function restartCountedDelivery({ c, tx, rows, scope, grants }, history) {
  c.restart();
  c.elapsedMs += GAP;
  c.answer = message => message === 'getNetworkInfo' ? envelope(200, releaseNetworkInfo(), null) : undefined;
  const [intent, lane] = await rows();
  assert.deepEqual(intent, lane);
  assert.deepEqual([intent.stage, intent.storageWriteTries], ['broadcast-started', { count: 1, lastAt: NOW + GAP }]);
  assert.deepEqual(await c.states(tx), history);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });
  const reopen = () => c.world.capability.reopenWithheldBroadcast({
    capability: grants.register({ ...scope, operationClass: 'job-create', currentAuthorization: () => true }),
    signRpc: async message => c.world.wallet.signHex(message),
  });
  return { c, tx, rows, scope, reopen };
}

for (const stop of [false, true]) {
  test('a counted Deliverable saves both rows and sends its retained bytes once' + (stop ? ' after a stop at the save and restart' : ''), async t => {
    const saves = [], sent = [];
    const { c, tx, rows, scope, reopen } = await savedWithheldDelivery(t, async (current, key, row) => {
      saves.push({ key, row, pair: await rows() });
      if (stop && saves.length === 1) current.stopped = true;
    });
    c.nodeHook = (message, call) => { if (message === 'broadcastTx') sent.push(JSON.stringify(call.data.response.data.transaction)); };
    if (stop) {
      await assert.rejects(reopen(), { code: 'writes_stopped' });
      assert.equal(c.calls.broadcastTx, 0);
      c.stopped = false;
      c.restart();
      c.elapsedMs += GAP;
      const [intent, lane] = await rows();
      assert.deepEqual(intent, lane);
      assert.deepEqual([intent.stage, intent.failure, intent.storageWriteTries.count], ['failed', { withheld: true }, 1]);
      assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'never-transmitted');
    }
    assert.equal((await reopen()).result, 200);
    assert.equal(saves.length, stop ? 2 : 1);
    for (const [i, { key, row, pair }] of saves.entries()) {
      assert.equal(key, intentKey(tx));
      assert.deepEqual(pair, [row, row]);
      assert.deepEqual(row.storageWriteTries, { count: 1, lastAt: NOW + (2 + i) * GAP });
    }
    assert.deepEqual(sent, [JSON.stringify(tx)]);
    c.restart();
    c.elapsedMs += DAY;
    const [intent, lane] = await rows();
    assert.deepEqual(intent, lane);
    assert.deepEqual([intent.stage, intent.storageWriteTries.count, intent.storageWriteReopened], ['broadcast-accepted', 1, true]);
    await assert.rejects(reopen(), { code: 'outcome_unknown' });
    assert.equal(await reasonOf(c.world, tx), 'not_sent_again');
    assert.equal(c.calls.broadcastTx, 1);
  });
}

test('a counted Deliverable with no dispatch answer after the paired save stays held across restart', async t => {
  const { c, tx, rows, scope, reopen } = await savedWithheldDelivery(t, () => { throw new Error('TEST-stop-after-save'); });
  await assert.rejects(reopen(), /TEST-stop-after-save/);
  c.restart();
  c.elapsedMs += DAY;
  const [intent, lane] = await rows();
  assert.deepEqual(intent, lane);
  assert.deepEqual([intent.stage, intent.storageWriteTries.count, intent.storageWriteReopened], ['broadcast-started', 1, true]);
  assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'earlier-possible');
  await assert.rejects(reopen(), { code: 'outcome_unknown' });
  assert.equal(await reasonOf(c.world, tx), 'not_sent_again');
  assert.equal(c.calls.broadcastTx, 0);
});

test('a single-key save of a counted row keeps its order and a split count holds the Deliverable', async t => {
  const { c, tx, rows, scope, reopen } = await savedWithheldDelivery(t);
  const [intent, lane] = await rows();
  const changed = { ...intent, storageWriteTries: { ...intent.storageWriteTries, count: 2 } };
  for (const value of [{ ...changed, storageWriteReopened: true }, changed]) {
    await c.journal.withWalletLock(scope.lane, () => c.journal.put(intentKey(tx), value));
    assert.deepEqual(await rows(), [value, lane]);
  }
  assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'unavailable');
  await assert.rejects(reopen(), { code: 'outcome_unknown' });
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });
});

test('a counted Deliverable with an interrupted dispatch-withheld record stays held across restart inside the gap', async t => {
  const { c, tx, rows, scope, reopen } = await countedDelivery(t);
  assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'earlier-possible');
  const before = await rows();
  c.restart();
  assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'earlier-possible');
  await assert.rejects(reopen(), { code: 'outcome_unknown' });
  assert.equal(await reasonOf(c.world, tx), 'resend_not_due');
  assert.deepEqual(await rows(), before);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });
});

test('recovery neither counts nor sends a Deliverable when dispatch history changes while it waits', async t => {
  const { c, tx, rows, interrupt } = await confirmedDelivery(t);
  const before = await c.states(tx);
  let checked = false;
  c.nodeHook = message => { if (message === 'getTransactionStatus') checked = true; };
  const recovery = reasonOf(c.world, tx);
  await c.owner.queued();
  await interrupt();
  assert.equal(await recovery, 'not_sent_again');
  c.restart();
  assert.equal(checked, true);
  assert.deepEqual(await c.states(tx), [...before, 'signed', 'dispatch-started', 'dispatch-withheld']);
  const [intent, lane] = await rows();
  assert.deepEqual(intent, lane);
  assert.deepEqual([intent.stage, intent.storageWriteTries], ['broadcast-started', { count: 0, lastAt: NOW }]);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });
});

for (const [cut, last] of [
  ['a refused recovery confirmation', 'recovery-confirm-unknown'],
  ['a stop after the count', 'dispatch-unknown'],
  ['a refusal at the last check', 'recovery-dispatch-withheld'],
]) {
  test('a possible first send stays on readback after ' + cut, async t => {
    const grants = createReopenGrants(), c = await boundedCreateWorld(t, { reopenGrants: { consume: grants.consume } });
    const tx = signedDeliverable(c.world), lease = await c.world.lease();
    c.referenceBlock = 1;
    c.nodeHook = message => { if (message === 'broadcastTx') throw new Error('TEST-lost-answer'); };
    await assert.rejects(c.world.broadcast(lease, await c.world.confirm(tx), tx.hash), error => error.cause?.message === 'TEST-lost-answer');
    c.nodeHook = null;
    c.elapsedMs = GAP;
    const rejected = last === 'recovery-confirm-unknown';
    if (rejected) c.answer = message => message === 'confirmTx' ? confirmation(tx, { valid: false }) : undefined;
    c.putFault = (_key, value) => {
      if (!rejected && (last === 'dispatch-unknown' ? value.storageWriteTries?.count === 1 : value.storageWriteResends === 1)) c.stopped = true;
      return false;
    };
    assert.equal(await reasonOf(c.world, tx), rejected ? 'resend_not_confirmed' : 'not_sent_again');
    c.stopped = false;
    c.restart();
    const [intent, lane] = await rowsOf(c.journal, c.world, tx);
    assert.deepEqual(intent, lane);
    assert.deepEqual([intent.stage, intent.storageWriteTries.count, intent.storageWriteResends],
      ['broadcast-started', 1, last === 'recovery-dispatch-withheld' ? 1 : undefined]);
    const records = await c.records(tx);
    assert.equal(records.at(-1).state, last);
    const scope = { operationId: records[0].operationId, lane: c.world.laneKey, hash: tx.hash };
    assert.equal((await c.world.capability.reopenEligibility(scope)).status, 'earlier-possible');
    await assert.rejects(c.world.capability.reopenWithheldBroadcast({
      capability: grants.register(scope), signRpc: async message => c.world.wallet.signHex(message),
    }), { code: 'outcome_unknown' });
    assert.deepEqual(c.calls, { confirmTx: last === 'dispatch-unknown' ? 1 : 2, broadcastTx: 1 });
  });
}

test('a five-member dropped Deliverable enforces the safety margin, allows one send per try mark, and never signs again', async t => {
  const dropWorld = async (head = REFERENCE) => {
    const c = await boundedCreateWorld(t);
    const tx = signedDeliverable(c.world), lease = await c.world.lease();
    const content = signedCreateContent(tx.content, { referenceBlock: REFERENCE });
    const signed = { ...tx, ...signedTransaction(content, c.world.wallet.signHex) };
    c.referenceBlock = REFERENCE;
    c.nodeHook = message => { if (message === 'broadcastTx') throw new Error('TEST-lost-answer'); };
    await assert.rejects(c.world.broadcast(lease, await c.world.confirm(signed), signed.hash), error => error.cause?.message === 'TEST-lost-answer');
    c.nodeHook = null;
    const node = { head };
    c.answer = message => {
      if (message === 'getNetworkInfo') return envelope(200, releaseNetworkInfo(), null);
      if (message === 'getLastBlockNumber') return envelope(200, node.head, null);
      if (message === 'getAddressNonce') return envelope(200, 0, null);
      if (message === 'getTransactionStatus') return envelope(200, nodeDrop(node.head), '');
      if (message === 'getTxByHash') return envelope(404, null, { reason: 'not_found', checkedThroughBlock: node.head });
    };
    c.elapsedMs = GAP;
    return { c, signed, node };
  };
  // At end - SAFETY_MARGIN_BLOCKS (5 + 11 - 5 = 11), five-member drop is refused; repeated drop leaves rows open and signs nothing.
  {
    const { c, signed } = await dropWorld(LAST - SAFETY_MARGIN_BLOCKS);
    const origSign = c.world.wallet.signHex.bind(c.world.wallet);
    const signTx = t.mock.method(c.world.wallet, 'signHex');
    const recoverOnly = () => c.world.capability.recoverStorageWrite({ signedTransaction: signed, signRpc: async m => origSign(m) }).then(r => r.reason);
    const before = await rowsOf(c.journal, c.world, signed);
    assert.equal(await recoverOnly(), 'write_not_clearly_unknown');
    assert.equal(await recoverOnly(), 'write_not_clearly_unknown');
    assert.deepEqual(await rowsOf(c.journal, c.world, signed), before);
    assert.equal(signTx.mock.callCount(), 0);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
    // Old form is unchanged at the exact same height.
    const valid = c.answer;
    c.answer = message => message === 'getTransactionStatus' ? envelope(200, { state: 'dropped' }, '') : valid(message);
    assert.equal(await recoverOnly(), 'sent_again');
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 });
    assert.equal(signTx.mock.callCount(), 0);
  }
  // If head advances into the margin during confirmTx, the last check before broadcastTx refuses to send.
  {
    const { c, signed, node } = await dropWorld(LAST - SAFETY_MARGIN_BLOCKS - 1);
    c.nodeHook = message => { if (message === 'confirmTx') node.head = LAST - SAFETY_MARGIN_BLOCKS; };
    assert.equal(await reasonOf(c.world, signed), 'not_sent_again');
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 });
  }
  // Once per mark: crash after saving storageWriteTries blocks immediate retry across restart; failed confirmation consumes mark too.
  {
    const { c, signed } = await dropWorld(REFERENCE);
    const origSign = c.world.wallet.signHex.bind(c.world.wallet);
    const signTx = t.mock.method(c.world.wallet, 'signHex');
    const recoverOnly = () => c.world.capability.recoverStorageWrite({ signedTransaction: signed, signRpc: async m => origSign(m) }).then(r => r.reason);
    c.putFault = (_key, value) => { if (value.storageWriteTries?.count === 1) c.stopped = true; return false; };
    assert.equal(await recoverOnly(), 'not_sent_again');
    c.stopped = false;
    c.putFault = null;
    c.restart();
    assert.equal(await recoverOnly(), 'resend_not_due');
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
    assert.equal(signTx.mock.callCount(), 0);
    assert.equal((await c.journal.get(intentKey(signed))).closing, undefined);
    // Failed confirmation after delay elapsed consumes the next mark.
    c.elapsedMs += 2 * GAP;
    c.answer = (message) => {
      if (message === 'confirmTx') return confirmation(signed, { valid: false });
      if (message === 'getNetworkInfo') return envelope(200, releaseNetworkInfo(), null);
      if (message === 'getLastBlockNumber') return envelope(200, REFERENCE, null);
      if (message === 'getAddressNonce') return envelope(200, 0, null);
      if (message === 'getTransactionStatus') return envelope(200, nodeDrop(REFERENCE), '');
      if (message === 'getTxByHash') return envelope(404, null, { reason: 'not_found', checkedThroughBlock: REFERENCE });
    };
    assert.equal(await recoverOnly(), 'resend_not_confirmed');
    assert.equal(await recoverOnly(), 'resend_not_due');
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 });
    assert.equal(signTx.mock.callCount(), 0);
  }
});
