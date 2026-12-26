// When the same bytes of a lost CREATE of the seller go out again, and when they do not: the growing gap between two tries, what the
// node must answer first, and one sender at a time. The real transport, boundary and durable journal run against a scripted TEST node
// that takes a write and forgets it; the clock is the test's. No network, chain or funds.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ARTIFACT_SEPARATORS, contentHash, logicalToStorageProgramName, paymentEvidenceAddress, signComponentArtifact } from '@kynesyslabs/dacs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { STORAGE_WRITE_SUBMISSION_PROFILE } from '../src/devnet-demo/storage-write-recovery.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { createWorld, JOB_IDS, NOW } from './helpers/native-create-world.mjs';
import { networkInfo } from './helpers/network-info.mjs';

const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');

const CHILD = fileURLToPath(new URL('./helpers/native-lock-order-child.mjs', import.meta.url));
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE, GAP = 10 * MINUTE;
const intentKey = (tx) => `devnet/native-transfer/${tx.hash}`;
const rowsOf = async (journal, world, tx) => [await journal.get(intentKey(tx)), await journal.get(world.laneKey)];
const reasonOf = async (world, tx) => {
  const { reason, ...answer } = await world.recover(tx);
  assert.deepEqual(answer, { disposition: 'pending', hash: tx.hash, noResend: true });
  return reason;
};
const envelope = (result, response, extra) => ({ result, response, require_reply: false, extra });
// A world whose node took one CREATE at `nonce` and forgot it.
async function lostWrite(t, { nonce = 1, ...options } = {}) {
  const c = await boundedCreateWorld(t, options), { tx } = await c.send(JOB_IDS[0], nonce);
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
  c.answer = (message) => (message === 'getNetworkInfo' ? envelope(200, networkInfo(true, 7, 1), null) : undefined);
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
  back.c.answer = (message, call) => (message === 'confirmTx' ? confirmation(call.data, { valid: false }) : undefined);
  assert.equal(await reasonOf(back.c.world, back.tx), 'resend_not_confirmed');
  back.c.answer = null;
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

// The reference block of the first confirmation in the lookup rows.
const REFERENCE = 5;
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
  ['a dropped status', { answer: lookups.status(envelope(200, { state: 'dropped' }, '')) }],
  ['a status with one more member', { answer: lookups.status(envelope(200, { state: 'unknown', code: 1 }, '')) }],
  ['a body that is found', { answer: lookups.body((call) => envelope(200, { hash: call.data.hash }, null)) }],
  ['a body read that is unavailable', { answer: lookups.body(() => envelope(503, null, null)) }],
  ['a body searched one block short', { answer: lookups.body(notFound(REFERENCE + 1)) }],
  ['a 400 with a named reason', { answer: lookups.body(() => envelope(400, 'error', { reason: 'not_found' })) }],
  ['an account number that is unreadable', { answer: lookups.number(envelope(200, { nonce: 0 }, null)) }],
  ['an account number that is used', { answer: lookups.number(envelope(200, 1, null)) }],
  ['an account number with a gap before the write', { nonce: 2 }],
];
test('a lookup that is not a clear unknown sends nothing and counts no try', async (t) => {
  for (const [label, { answer = null, fails = null, nonce = 1, reason = 'write_not_clearly_unknown' }] of UNCLEAR) {
    const c = await boundedCreateWorld(t);
    c.referenceBlock = REFERENCE;
    const { tx } = await c.send(JOB_IDS[0], nonce), rows = await rowsOf(c.journal, c.world, tx);
    c.elapsedMs = GAP;
    c.answer = answer;
    c.nodeHook = async (message) => { if (message === fails) throw new Error('TEST-timeout'); };
    assert.equal(await reasonOf(c.world, tx), reason, label);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 }, label);
    assert.deepEqual(await rowsOf(c.journal, c.world, tx), rows, `${label}: the rows stay as they were`);
  }
  for (const [label, answer] of [['searched far enough', lookups.body(notFound(REFERENCE + 2))], ['the answer without a block', null]]) {
    const c = await boundedCreateWorld(t);
    c.referenceBlock = REFERENCE;
    const { tx } = await c.send(JOB_IDS[0], 1);
    c.elapsedMs = GAP;
    c.answer = answer;
    assert.equal(await reasonOf(c.world, tx), 'sent_again', label);
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 }, label);
  }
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
    c.answer = (message, call) => (message === 'confirmTx' ? confirmation(call.data, changed(call.data)) : undefined);
    assert.equal(await reasonOf(c.world, tx), 'resend_not_confirmed', label);
    assert.equal(await reasonOf(c.world, tx), 'resend_not_due', label);
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 }, label);
    c.answer = null;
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
  const world = createWorld({ journal }), tx = await world.makeCreate(JOB_IDS[0], 1);
  await world.retain(tx, 'broadcast-accepted', { signed: true });
  const children = [recoveringChild(t, path), recoveringChild(t, path)];
  await Promise.all(children.map(({ ready }) => ready));
  for (const { child } of children) child.send('go');
  const reports = await Promise.all(children.map(({ recovered }) => recovered));
  assert.deepEqual(reports.map(({ reason }) => reason).sort(), ['resend_not_due', 'sent_again']);
  assert.deepEqual(reports.flatMap(({ sent }) => sent.confirms), [tx.hash], 'one confirmation in both processes');
  assert.deepEqual(reports.flatMap(({ sent }) => sent.broadcasts), [tx.hash], 'one send in both processes');
  assert.deepEqual((await journal.get(world.laneKey)).storageWriteTries, { count: 1, lastAt: NOW });
});

const UNMARKED = [['no member', null], ['a negative count', { count: -1, lastAt: 0 }], ['a fraction', { count: 0.5, lastAt: 0 }], ['a text', { count: '0', lastAt: 0 }],
  ['a third member', { count: 0, lastAt: 0, extra: 0 }], ['no time', { count: 0 }], ['no count', { lastAt: 0 }]];
test('a write saved before the rule is read back and never sent, and a native transfer is refused', async (t) => {
  for (const stage of ['broadcast-started', 'broadcast-answered', 'broadcast-accepted']) {
    for (const [label, tries] of UNMARKED) {
      const c = await boundedCreateWorld(t), tx = await c.world.makeCreate(JOB_IDS[0], 1);
      await c.world.retain(tx, stage, { signed: true, tries });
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
  const { c, tx } = await lostWrite(t), before = (await c.states(tx)).length;
  // A read every minute for a day; later gaps are a day long, so the reads around each end of a gap are the ones that can send.
  const minutes = [...Array(24 * 60).keys()].map((minute) => minute + 1);
  for (let day = 1; day < 30; day += 1) for (let minute = -3; minute <= 3; minute += 1) minutes.push(...[0, 370, 1110].map((offset) => day * 24 * 60 + offset + minute));
  for (const minute of minutes.filter((value) => value > 0).sort((left, right) => left - right)) {
    c.elapsedMs = minute * MINUTE;
    if ((await c.world.readback(tx.hash)).tries.nextAt <= NOW + c.elapsedMs) await c.world.recover(tx);
  }
  const tries = c.calls.broadcastTx - 1;
  assert.ok(tries >= 25 && tries <= 40, `${tries} tries in 30 days`);
  assert.ok((await c.states(tx)).length - before <= 6 * tries, 'at most six history records for each try');
});

test('recoverStorageWrite uses one clock reading for its due decision and keeps the write pending without saving when the clock is invalid', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'native-resend-clock-')), path = join(directory, 'journal.sqlite');
  const journal = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  let clock = () => NOW;
  const world = createWorld({ journal, now: () => clock() }), tx = await world.makeCreate(JOB_IDS[0], 1);
  await world.retain(tx, 'broadcast-accepted', { signed: true, tries: { count: 0, lastAt: NOW } });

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
