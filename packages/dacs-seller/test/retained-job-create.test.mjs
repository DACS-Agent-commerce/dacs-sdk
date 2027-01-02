// The seller journal and scripted node survive a restart at the confirmation of a job CREATE.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
// Loaded before the wallet: it engages the fixture deployment of a node of the listed build.
import { lostDeployment } from './helpers/lost-write-release-world.mjs';
import { jobRecords, journalRows, listingRecord, publish, roomWorld } from './helpers/wallet-journal-room-world.mjs';
import { JOBS, T0, killedSeller, openLines, openSignLineWorld, proveSavedVetUnused, sellerFiles, sellerProcess, signLines, writeKind } from './helpers/open-sign-line-world.mjs';
import { jsonResponse, ok, replayNode, replyTo, sellerApproval, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { losingNode, passWindow, spendNumber } from './helpers/lost-write-node.mjs';
import { sweepCommitments } from '../src/devnet-demo/commitment-close.mjs';
import { bindCommitmentWindow, commitmentKey } from '../src/devnet-demo/commitment-window.mjs';

const { vetCleanupReader } = await import('../src/devnet-demo/vet-cleanup-read.mjs');
const { readHeldWrite } = await import('../src/cli/held-write-report.mjs');
const { continuingPayment } = await import('../src/devnet-demo/job-create-continuation.mjs');
const { deliverySweep } = await import('../src/devnet-demo/delivery-sweep.mjs');
const { canonicalize, contentHash } = await import('@kynesyslabs/dacs');
const { preparedDelivery } = await import('../src/dacs/prepared-delivery.mjs');
const { sellerWithheldReopen } = await import('../src/devnet-demo/seller-wallet-session.mjs');
const lost = () => { throw new Error('TEST no confirmation answer'); };
const refused = ({ body }) => jsonResponse(ok({ data: { valid: false, message: 'TEST refused', gas_operation: null, transaction: body.params[0].data } }));
const limited = { timeout: 300_000 };
const gap = 600_000;
// A job CREATE is sent again, or proven over, only on a node that names its reference block rule: 1.0.0-rc.33 with referenceBlockRoom10.
const openSeller = (t, files, options = {}) => openSignLineWorld(t, files, { ...options, deployment: lostDeployment(t),
  script: (node) => { lostDeployment(t, node); options.script?.(node); } });
const openRoom = (t, { node = replayNode(), options = {}, ...rest } = {}) => roomWorld(t, { ...rest, node, options: { ...lostDeployment(t, node), ...options } });
// The node searched for the signed CREATE `hash` and does not have it; every later write lands.
const withoutCreate = (node, hash) => losingNode({ node }, { next: 'lands', unsent: hash });
test('ordinary seller purchase keeps the START counts for signatures, confirmations, broadcasts and node reads', limited, async t => {
  const signatures = await spyTransactionSignatures(t.mock);
  const seller = await openSeller(t, sellerFiles(t));
  const { node } = seller;
  const counts = () => [signatures.length, node.confirms.length, node.broadcasts.length,
    node.reads.filter(call => !['confirmTx', 'broadcastTx'].includes(call)).length];
  const before = counts();
  for (const kind of ['buyerVet', 'sellerVet', 'commitment', 'delivery']) {
    const answer = await writeKind(seller, kind);
    assert.equal(answer.status, 'present', answer.reason);
  }
  const totals = counts().map((n, i) => n - before[i]);
  assert.deepEqual(totals, [4, 4, 4, 327]);
});

const attempts = (seller) => [seller.node.confirms.length, journalRows(seller.world.directory).history.length,
  signLines(seller.world.directory).signed.length];

test('the seller admits an approved Deliverable awaiting its first broadcast after the session ends', limited, async t => {
  const signatures = await spyTransactionSignatures(t.mock), jobId = JOBS[0];
  let at = T0, decisions = 0, ended = false;
  const seller = await openSeller(t, sellerFiles(t), { now: () => at, decided: () => { decisions++; } });
  const reply = seller.node.reply;
  replyTo(seller.node, 'confirmTx', lost);
  try { assert.equal((await writeKind(seller, 'delivery')).status, 'indeterminate'); }
  finally { seller.node.reply = reply; }
  const [signed] = seller.node.confirms;
  const { delivery } = await seller.records(jobId);
  const { logicalAddress, artifact: report, deliveryBinding } = delivery;
  const { settlementId } = report, { fulfilmentId } = deliveryBinding;
  const query = { jobId, logicalAddress, report, receiptContentHash: contentHash(report), deliveryBinding };
  const session = {
    jobId, stage: 'native-payment-evidenced', deliverySubmitted: [fulfilmentId], deliveryAdapter: { fulfilmentId, deliveryBinding },
    deliverySentReport: { settlementId, canonical: canonicalize(report) },
    nativeEvidenceWork: { nativeReceipt: {}, intake: { settlementId }, deliveryEvidenceRecord: 1 },
  };
  const readDelivery = () => seller.world.port.artifactAnchor.read(delivery);
  const inspect = afterSession => preparedDelivery.inspect(null, session, query, afterSession, {
    nativeReader: true, readDelivery, released: () => false, evidenceReady: async () => true,
  });
  const effects = () => [signatures.length, decisions, seller.node.confirms.length, seller.sent()];
  await preparedDelivery.run(jobId, () => ended, () => deliverySweep.run(session, () => false, async () => {
    assert.equal((await inspect(false)).open, undefined);
    at += gap;
    assert.equal((await inspect(false)).open?.problem, preparedDelivery.waiting);
    ended = true;
    const { open } = await inspect(true);
    assert.equal(open?.first, true);
    assert.equal(open.confirmationHash, signed.hash);
    const read = await readDelivery();
    const confirm = (answer, authorize = () => true) => preparedDelivery.confirm(open.confirmationHash, answer, query, authorize);
    await assert.rejects(confirm(structuredClone(read)), { code: 'wallet_journal_conflict' });
    await assert.rejects(preparedDelivery.confirm('0'.repeat(64), read, query, () => true), { code: 'wallet_journal_conflict' });
    ended = false;
    await assert.rejects(confirm(read), { code: 'wallet_journal_conflict' });
    ended = true;
    await confirm(read, () => false);
    assert.deepEqual(effects(), [1, 1, 1, []]);
    const answer = await confirm(await readDelivery());
    assert.equal(answer.status, 'present', answer.reason);
    assert.deepEqual(effects(), [1, 2, 2, ['Deliverable']]);
    assert.deepEqual(seller.node.broadcasts, [signed]);
    assert.equal((await inspect(true)).open, undefined);
    assert.deepEqual(effects(), [1, 2, 2, ['Deliverable']]);
  }));
});

test('a paid read recognizes the original approval proof during the first gap without sending', limited, async t => {
  const approve = sellerApproval(), recorded = approve.approvedCreateRequests;
  let referenceBlock;
  approve.approvedCreateRequests = async options => {
    const lines = await recorded(options);
    if (lines?.length && referenceBlock !== undefined) Object.assign(lines[0], { neverRuns: true, referenceBlock });
    return lines;
  };
  const { isDeadRefusedCreate } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
  const world = await openRoom(t, { approve, options: { clock: { now: () => T0 } } });
  await world.finalize();
  const { delivery } = await jobRecords(world.signer, JOBS[0], { report: 'Fixture report' });
  replyTo(world.node, 'confirmTx', lost);
  assert.equal((await publish(world, delivery)).status, 'indeterminate');
  const [signed] = world.node.confirms;
  const read = () => continuingPayment(JOBS[0], () => world.port.artifactAnchor.readRetained(delivery));
  referenceBlock = signed.content.reference_block + 1;
  assert.equal(isDeadRefusedCreate(await read()), false);
  referenceBlock = signed.content.reference_block;
  assert.equal(isDeadRefusedCreate(await read()), true);
  assert.equal((await continuingPayment(JOBS[0], () => publish(world, delivery))).status, 'indeterminate');
  assert.deepEqual([world.node.confirms, world.node.broadcasts], [[signed], []]);
});

test('a normal paid order signs and sends payment evidence and delivery once each within the existing read counts', limited, async t => {
  const signatures = await spyTransactionSignatures(t.mock);
  const seller = await openSignLineWorld(t, sellerFiles(t));
  const { node } = seller, start = node.calls.length;
  const counts = () => ({
    reads: node.calls.length - start - node.confirms.length - node.broadcasts.length,
    signatures: signatures.length, confirmations: node.confirms.length, sends: node.broadcasts.length,
  });
  assert.equal((await writeKind(seller, 'paymentEvidence')).status, 'submitted');
  assert.deepEqual(counts(), { reads: 30, signatures: 1, confirmations: 1, sends: 1 });
  assert.equal((await writeKind(seller, 'delivery')).status, 'present');
  assert.deepEqual(counts(), { reads: 122, signatures: 2, confirmations: 2, sends: 2 });
});

for (const [outcome, answer] of [
  ['lost', lost], ['late', null], ['unavailable', () => new Response('unavailable', { status: 503 })], ['refused', refused],
]) test(`a paid Deliverable with a ${outcome} confirmation uses the signed transaction on the next claim`, limited, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  const first = await openSeller(t, files);
  let complete;
  if (answer) replyTo(first.node, 'confirmTx', answer);
  else {
    const limit = new AbortController(), timer = t.mock.method(AbortSignal, 'timeout', () => limit.signal);
    const late = new Promise((resolve) => { complete = resolve; });
    replyTo(first.node, 'confirmTx', () => {
      timer.mock.restore();
      limit.abort(new DOMException('TEST late confirmation', 'TimeoutError'));
      return late;
    });
  }
  assert.notEqual((await writeKind(first, 'delivery')).status, 'present');
  assert.deepEqual([signatures.length, first.node.confirms.length, first.sent()], [1, 1, []]);
  complete?.();
  await new Promise(setImmediate);
  const [signed] = first.node.confirms;
  const report = await readHeldWrite(files.directory);
  assert.deepEqual([report.state, report.write?.hash, report.write?.nonce], ['held', signed.hash, signed.content.nonce]);
  await first.stop();
  let at = T0 + gap - 1;
  const next = await openSeller(t, files, { open: true, now: () => at });
  const before = attempts(next);
  assert.equal((await writeKind(next, 'delivery')).status, 'indeterminate');
  assert.deepEqual(attempts(next), before);
  at++;
  assert.equal((await writeKind(next, 'delivery')).status, 'present');
  assert.equal((await writeKind(next, 'delivery')).status, 'present');
  assert.deepEqual(next.node.confirms, [signed, signed]);
  assert.deepEqual(next.node.broadcasts, [signed]);
  assert.deepEqual([signatures.length, openLines(files.directory)], [1, []]);
});

test('an unknown execution window gives no expiry decision even at the signed reference', async () => {
  const { privateModule } = await import('./helpers/private-module.mjs');
  const { expiredReference } = await privateModule(new URL('../src/devnet-demo/job-create-continuation.mjs', import.meta.url),
    ['expiredReference'], source => source.replace("import { executionWindow } from './write-exclusion.mjs';", 'const executionWindow = () => null;'));
  const anchor = { readRpc: async () => ok(10) };
  assert.equal(await expiredReference(anchor, { content: { reference_block: 10 } }), null);
});

test('on a node build without an execution window a paid Deliverable with a lost confirmation stays held: nothing is signed, confirmed or sent again', limited, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock), first = await openSignLineWorld(t, files);
  replyTo(first.node, 'confirmTx', lost);
  assert.notEqual((await writeKind(first, 'delivery')).status, 'present');
  const [signed] = first.node.confirms, [line] = openLines(files.directory);
  await first.stop();
  let at = T0;
  const next = await openSignLineWorld(t, files, { open: true, now: () => at });
  assert.equal(next.node.version, '0.9.8');
  for (const wait of [gap, 86_400_000]) {
    at += wait;
    assert.equal((await writeKind(next, 'delivery')).status, 'indeterminate');
    assert.deepEqual([signatures.length, next.node.confirms, next.node.broadcasts], [1, [signed], []]);
    assert.deepEqual(openLines(files.directory).map(({ reservationId }) => reservationId), [line.reservationId]);
  }
});

test('each claim asks once while the node refuses the same signed Deliverable', limited, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  let at = T0, decisions = 0;
  const seller = await openSeller(t, files, { now: () => at, decided: () => { decisions++; } });
  replyTo(seller.node, 'confirmTx', refused);
  for (const count of [1, 2, 3]) {
    const held = await writeKind(seller, 'delivery');
    assert.equal(held.status, 'indeterminate');
    assert.match(held.reason, /confirm/i);
    const status = await readHeldWrite(files.directory);
    assert.deepEqual([status.state, status.write?.kind, status.write?.hash, status.write?.reason],
      ['held', 'Deliverable', seller.node.confirms[0].hash, 'confirmation_refused'], `check ${count}`);
    assert.deepEqual([seller.node.confirms.length, signatures.length, seller.sent()], [count, 1, []]);
    const before = attempts(seller);
    at += gap * 2 ** (count - 1) - 1;
    assert.equal((await writeKind(seller, 'delivery')).status, 'indeterminate');
    assert.deepEqual(attempts(seller), before);
    assert.equal(decisions, count);
    at++;
  }
  seller.node.reply = null;
  assert.equal((await writeKind(seller, 'delivery')).status, 'present');
  assert.deepEqual(seller.node.broadcasts, [seller.node.confirms[0]]);
});

test('two seller processes continue one signed Deliverable under the shared wallet lock', limited, async (t) => {
  const files = sellerFiles(t), seller = await openSeller(t, files, { now: () => T0 - gap });
  replyTo(seller.node, 'confirmTx', lost);
  assert.notEqual((await writeKind(seller, 'delivery')).status, 'present');
  const [signed] = seller.node.confirms;
  const before = attempts(seller);
  assert.equal((await writeKind(seller, 'delivery')).status, 'indeterminate');
  assert.deepEqual(attempts(seller), before);
  await seller.stop();
  const starts = [0, 1].map(() => sellerProcess(t, files, 'start', 'delivery', { windowed: true }));
  await Promise.all(starts.map((start) => start.heard('ready')));
  for (const start of starts) start.send('go');
  const results = await Promise.all(starts.map((start) => start.heard('done')));
  assert.ok(results.every(({ status, refused: code }) => status === 'present' || code === 'seller_state_locked'), JSON.stringify(results));
  assert.ok(results.some(({ status }) => status === 'present'));
  const { confirms, broadcasts } = JSON.parse(readFileSync(files.stateFile, 'utf8'));
  assert.deepEqual(confirms, [signed, signed]);
  assert.deepEqual(broadcasts, [signed]);
  assert.equal(signLines(files.directory).asked.length, 1);
});

test('the seller replaces a Deliverable once after another order uses its released number', limited, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock), seller = await openSeller(t, files);
  replyTo(seller.node, 'confirmTx', lost);
  await writeKind(seller, 'delivery');
  seller.node.reply = null;
  withoutCreate(seller.node, seller.node.confirms[0].hash);
  for (seller.node.head of [12, 28]) await writeKind(seller, 'commitment', JOBS[1]);
  assert.deepEqual(seller.sent(), ['FinalityCommitmentRecord']);
  const { signed, ended } = signLines(files.directory);
  assert.equal(ended[0].reason, 'never-executed');
  assert.notEqual(signed.at(-1).operationId, signed[0].operationId);
  await seller.stop();
  let decisions = 0;
  const next = await openSeller(t, files, { open: true, now: () => T0 + gap, script: (node) => withoutCreate(node, seller.node.confirms[0].hash), decided: () => { decisions++; } });
  for (let i = 0; i < 2; i++) {
    const { status, reason } = await writeKind(next, 'delivery');
    assert.equal(status, 'present', reason);
    assert.deepEqual([decisions, signatures], [1, [1, 1, 2]]);
    assert.deepEqual(next.node.confirms.map((tx) => tx.content.nonce), [1, 1, 2]);
    assert.deepEqual(next.sent(), ['FinalityCommitmentRecord', 'Deliverable']);
  }
  assert.notEqual(signLines(files.directory).signed.at(-1).operationId, signed[0].operationId);
});

for (const kind of ['commitment', 'buyerVet']) test(`a ${kind} continues the signed CREATE after a restart`, limited, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock), seller = await openSeller(t, files);
  replyTo(seller.node, 'confirmTx', lost);
  assert.notEqual((await writeKind(seller, kind)).status, 'present');
  const [signed] = seller.node.confirms;
  await seller.stop();
  let at = T0;
  const next = await openSeller(t, files, { open: true, now: () => at });
  const before = attempts(next);
  assert.equal((await writeKind(next, kind)).status, 'indeterminate');
  assert.deepEqual(attempts(next), before);
  at += gap;
  assert.equal((await writeKind(next, kind)).status, 'present');
  assert.deepEqual(next.node.confirms, [signed, signed]);
  assert.deepEqual(next.node.broadcasts, [signed]);
  assert.equal(signatures.length, 1);
});

test('a refused continuation holds its asked line until the paid order proves the number free', limited, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  let at = T0;
  const seller = await openSeller(t, files, { now: () => at });
  seller.node.room10 = true;
  replyTo(seller.node, 'confirmTx', refused);
  await writeKind(seller, 'delivery');
  const [original] = openLines(files.directory);
  at += 600_000;
  await writeKind(seller, 'delivery');
  assert.equal(seller.node.confirms.length, 2);
  assert.deepEqual(openLines(files.directory).map((line) => line.reservationId), [original.reservationId]);
  seller.node.reply = null;
  withoutCreate(seller.node, seller.node.confirms[0].hash);
  for (seller.node.head of [12, 27]) {
    assert.equal((await writeKind(seller, 'delivery')).status, 'indeterminate');
    assert.equal(openLines(files.directory)[0].closingBlock.number, 12);
    assert.deepEqual([signatures.length, seller.node.confirms.length, seller.sent()], [1, 2, []]);
  }
  seller.node.head = 28;
  at += 2 * gap;
  for (let i = 0; i < 2; i++) { const { status, reason } = await writeKind(seller, 'delivery'); assert.equal(status, 'present', reason); }
  assert.deepEqual(seller.node.confirms.map((tx) => tx.content.reference_block), [1, 1, 28]);
  assert.deepEqual([signatures.length, seller.sent()], [2, ['Deliverable']]);
  assert.deepEqual(signLines(files.directory).ended.map((line) => line.reason ?? line.outcome), ['never-executed', 'spent']);
});

test('manual approval replaces one expired Deliverable after the chain closes the unused number', limited, async (t) => {
  let at = T0, decisions = 0;
  const world = await openRoom(t, { manualOperator: () => { decisions++; return true; }, options: { clock: { now: () => at } } });
  await world.finalize();
  const { delivery } = await jobRecords(world.signer, JOBS[0], { report: 'Fixture report' });
  world.node.room10 = true;
  replyTo(world.node, 'confirmTx', lost);
  await publish(world, delivery);
  world.node.reply = null;
  withoutCreate(world.node, world.node.confirms[0].hash);
  at += 600_000;
  for (world.node.head of [12, 27]) {
    assert.equal((await publish(world, delivery)).status, 'indeterminate');
    assert.deepEqual([decisions, world.node.confirms.length, world.node.broadcasts.length], [1, 1, 0]);
  }
  world.node.head = 28;
  assert.equal((await publish(world, delivery)).status, 'present');
  assert.deepEqual(world.node.confirms.map((tx) => tx.content.nonce), [1, 1]);
  assert.deepEqual([decisions, world.node.broadcasts.length], [2, 1]);
});

test('the paid order reads its closing approval to completion after one restart', limited, async (t) => {
  const files = sellerFiles(t), first = await openSeller(t, files);
  replyTo(first.node, 'confirmTx', lost);
  await writeKind(first, 'delivery');
  await first.stop();
  const next = await openSeller(t, files, { open: true, now: () => T0 + 600_000,
    script: (node) => { node.head = 12; withoutCreate(node, node.confirms[0].hash); } });
  assert.equal(openLines(files.directory)[0].closingBlock.number, 12);
  await next.pay(JOBS[0]);
  const { delivery } = await next.records(JOBS[0]);
  next.node.head = 28;
  await next.world.port.artifactAnchor.readRetained(delivery, { resend: true, authorizeResend: () => true });
  assert.deepEqual(signLines(files.directory).ended.map((line) => line.reason), ['never-executed']);
  assert.equal((await writeKind(next, 'delivery')).status, 'present');
  assert.deepEqual(next.node.confirms.map((tx) => tx.content.reference_block), [1, 28]);
  assert.deepEqual(next.sent(), ['Deliverable']);
});

test('the second confirmation gap survives a restart and does not ask the operator', limited, async (t) => {
  const files = sellerFiles(t);
  let at = T0, decisions = 0;
  const options = { now: () => at, decided: () => { decisions++; } };
  const seller = await openSeller(t, files, options);
  replyTo(seller.node, 'confirmTx', refused);
  await writeKind(seller, 'delivery');
  at += gap;
  await writeKind(seller, 'delivery');
  await seller.stop();
  const next = await openSeller(t, files, { ...options, open: true });
  const before = attempts(next);
  at += 2 * gap - 1;
  await writeKind(next, 'delivery');
  assert.deepEqual([decisions, attempts(next)], [2, before]);
  at++;
  assert.equal((await writeKind(next, 'delivery')).status, 'present');
  assert.deepEqual([decisions, next.node.confirms.length, next.sent()], [3, 3, ['Deliverable']]);
});

// Shows that a passive read holds a conflicting retained hash without contacting the node or wallet.
test('a passive read holds a job whose retained hash conflicts with its signed history', limited, async (t) => {
  const files = sellerFiles(t), seller = await openSeller(t, files);
  replyTo(seller.node, 'confirmTx', lost);
  await writeKind(seller, 'delivery');
  const { delivery } = await seller.records(JOBS[0]);
  const journal = seller.session.artifactJournal;
  const [key, row] = (await journal.entries()).find(([, value]) => value?.input?.logicalAddress === delivery.logicalAddress);
  await journal.put(key, { ...row, hash: 'f'.repeat(64) });
  const before = attempts(seller);
  const read = await seller.world.port.artifactAnchor.readRetained(delivery);
  assert.equal(read.status, 'indeterminate');
  assert.equal(read.noResend, true);
  assert.deepEqual(attempts(seller), before);
  assert.deepEqual(seller.sent(), []);
});

for (const windowed of [false, true]) {
  const version = windowed ? '1.0.0-rc.33' : '0.9.8';
  test(`an included Deliverable with only its signature saved lets the next order use the next number on ${version}`, limited, async t => {
    const files = sellerFiles(t);
    await killedSeller(t, files, 'saved', 'delivery');
    const { history, native } = journalRows(files.directory);
    assert.deepEqual(history.map(({ value }) => value.state), ['signed']);
    assert.deepEqual(native, []);
    const first = JSON.parse(Buffer.from(history[0].value.bytes, 'base64'));

    // Older journals can lack both transport rows even though the node included these bytes.
    const signatures = await spyTransactionSignatures(t.mock);
    const seller = await (windowed ? openSeller : openSignLineWorld)(t, files, { open: true, ...(windowed ? { script: (node) => { node.version = version; } } : {}) });
    const { node } = seller;
    assert.equal(node.version, version);
    node.applied.set(first.hash, first);
    node.nonce = first.content.nonce;
    const next = await writeKind(seller, 'delivery', JOBS[1]);
    assert.equal(next.status, 'present', next.reason);
    const saved = journalRows(files.directory).native.find(({ key }) => key === 'devnet/native-transfer/' + first.hash);
    assert.equal(saved.value.stage, 'observed');
    assert.equal(saved.value.receipt.hash, first.hash);
    assert.deepEqual(signatures, [first.content.nonce + 1]);
    assert.deepEqual(node.confirms.map(tx => tx.content.nonce), signatures);
    assert.deepEqual(node.broadcasts.map(tx => tx.hash), [node.confirms[0].hash]);
    assert.notEqual(node.broadcasts[0].hash, first.hash);
  });
}

test('a Deliverable whose send started without a saved row stays pending and is not signed, confirmed or sent again', limited, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  await killedSeller(t, files, 'started', 'delivery');
  const { history, native } = journalRows(files.directory);
  assert.deepEqual([[...new Set(history.map(({ value }) => value.state))].sort(), native], [['confirm-acknowledged', 'confirm-started', 'dispatch-started', 'signed'], []]);
  let at = T0;
  for (const wait of [0, gap, 86_400_000]) {
    at += wait;
    const next = await openSeller(t, files, { open: true, now: () => at }), before = attempts(next);
    await next.pay(JOBS[0]);
    const { delivery } = await next.records(JOBS[0]);
    const read = await next.world.port.artifactAnchor.readRetained(delivery, { resend: true, authorizeResend: () => true });
    assert.deepEqual([read.status, read.noResend], ['indeterminate', true]);
    assert.match(read.reason, /it was signed and no record says that it was sent/);
    for (const claim of [() => writeKind(next, 'delivery'), () => continuingPayment(JOBS[0], () => writeKind(next, 'delivery'))]) {
      const { status, reason } = await claim();
      assert.equal(status, 'indeterminate');
      assert.match(reason, /it was signed and no record says that it was sent/);
    }
    assert.deepEqual([attempts(next), next.node.confirms.length, signatures.length, next.sent()], [before, 1, 0, []], 'signed and confirmed once, by the first process');
    await next.stop();
  }
});

test('a Deliverable whose row the chain proof closes or ends is never continued, also when its next try is due and after a restart', limited, async (t) => {
  let at = T0, decisions = 0;
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  const start = async (journalMode) => {
    // The operator approves the first CREATE and refuses a replacement.
    const world = await openRoom(t, { directory: files.directory, node: replayNode(files.stateFile), manualOperator: () => ++decisions === 1,
      options: { clock: { now: () => at }, journalMode } });
    await world.finalize();
    world.node.room10 = true;
    return world;
  };
  let world = await start('create');
  const { delivery } = await jobRecords(world.signer, JOBS[0], { report: 'Fixture report' });
  replyTo(world.node, 'confirmTx', lost);
  assert.equal((await publish(world, delivery)).status, 'indeterminate');
  const [signed] = world.node.confirms, [{ value: { operationId, lane } }] = journalRows(files.directory).history;
  const eligibility = async () => (await sellerWithheldReopen(world.session).eligibility({ operationId, lane, hash: signed.hash })).status;
  const row = () => journalRows(files.directory).native.find(({ key }) => key === `devnet/native-transfer/${signed.hash}`).value;
  assert.equal(await eligibility(), 'never-transmitted', 'a due try may continue it until its row is closing');
  const read = () => world.port.artifactAnchor.readRetained(delivery, { resend: true, authorizeResend: () => true });
  const claims = [read, () => publish(world, delivery), () => continuingPayment(JOBS[0], () => publish(world, delivery)), read];
  const steps = [
    { head: 12, status: 'indeterminate', failure: { unsent: true } },
    { head: 27, status: 'indeterminate', failure: { unsent: true } },
    { head: 28, status: 'rejected', failure: { blockNumber: 12, nonceFence: 0 } },
    { head: 40, status: 'rejected', failure: { blockNumber: 12, nonceFence: 0 } },
  ];
  for (const { head, status, failure } of steps) {
    at += 86_400_000;
    for (const journalMode of [null, 'open']) {
      if (journalMode) {
        await world.stages.close();
        world.lock.release();
        world = await start(journalMode);
      }
      Object.assign(world.node, { head, reply: null });
      withoutCreate(world.node, signed.hash);
      for (const claim of claims) assert.equal((await claim()).status, status, `block ${head}`);
      assert.deepEqual([row().stage, row().closing.block.number, row().failure], ['failed', 12, failure]);
      assert.notEqual(await eligibility(), 'never-transmitted');
      assert.deepEqual([signatures.length, world.node.confirms, world.node.broadcasts], [1, [signed], []], `block ${head}: signed and confirmed once`);
    }
  }
  assert.equal(decisions, 2, 'one question for the original and one for its replacement');
});

test('a replacement at the released number owns the live wallet lane', async () => {
  const { artifactRowSuppression } = await import('../src/devnet-demo/wallet-lane-hold.mjs');
  const transaction = { content: { from: 'wallet', nonce: 3, data: [null, { metadata: { logicalAddress: 'delivery' } }] } };
  const supersedes = { hash: 'a'.repeat(64), transaction, approvalHash: 'b'.repeat(64) };
  const { superseded, rejected } = artifactRowSuppression([['demo/artifact/delivery', { supersedes }]]);
  assert.equal(superseded.has(supersedes.hash), true);
  assert.equal(rejected({ signedTransaction: transaction, hash: 'c'.repeat(64), stage: 'broadcast-accepted' }), false);
});

test('a manual seller keeps the number of a checked delivery while its outcome is open', limited, async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await openRoom(t, { manualOperator: () => true });
  await world.finalize();
  const first = await jobRecords(world.signer, JOBS[0], { report: 'Fixture report' });
  const second = await jobRecords(world.signer, JOBS[1], { report: 'Other report' });
  replyTo(world.node, 'confirmTx', lost);
  await publish(world, first.delivery);
  world.node.reply = null;
  assert.notEqual((await publish(world, second.commitment)).status, 'present');
  assert.deepEqual([signatures.length, world.node.confirms.length, world.node.broadcasts], [1, 1, []]);
});

async function pendingCommitment(t, sent = false) {
  let at = T0;
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  const seller = await openSeller(t, files, { now: () => at });
  const { node, session: { artifactJournal } } = seller;
  node.room10 = true;
  replyTo(node, sent ? 'broadcastTx' : 'confirmTx', lost);
  assert.equal((await writeKind(seller, 'commitment')).status, 'indeterminate');
  node.reply = null;
  const [signed] = node.confirms, key = commitmentKey(signed.content);
  withoutCreate(node, signed.hash);
  const before = signLines(files.directory);
  assert.equal(before.asked.length, 1);
  const sameWrite = () => assert.deepEqual([signatures.length, node.confirms, node.broadcasts], [1, [signed], sent ? [signed] : []]);
  const stillHeld = () => {
    assert.deepEqual(signLines(files.directory), before);
    sameWrite();
    assert.equal(openLines(files.directory).length, 1);
  };
  const endedOnce = () => {
    sameWrite();
    assert.deepEqual(signLines(files.directory), { ...before, ended: [
      { reservationId: before.asked[0].reservationId, outcome: 'released', reason: 'never-executed' },
    ] });
    assert.equal(openLines(files.directory).length, 0);
  };
  return { seller, node, artifactJournal, key, stillHeld, endedOnce, setTime: (time) => { at = time; } };
}

test('a saved confirmation-only close from an earlier version needs a fresh head before its sent window', async () => {
  const { shop, keepConfirmation } = await import('./helpers/commitment-close-world.mjs');
  const s = shop();
  keepConfirmation(s);
  await s.open()();
  const close = () => s.artifacts.get(s.first.key).commitmentClose;
  assert.equal(close().closingBlock.number, 100);
  Object.assign(close(), { sent: false, needed: 116 });
  s.node.head = 117;
  await s.open()();
  assert.deepEqual([close().closingBlock.number, close().head, close().needed, close().sent], [117, 117, 134, true]);
  assert.equal(s.released(), false);
  assert.equal(s.ended(), undefined);
});

test('the commitment deadline gives its close the proof of a pending confirmation', limited, async (t) => {
  const { seller, node, artifactJournal, key, setTime, stillHeld, endedOnce } = await pendingCommitment(t);
  node.head = 12;
  assert.equal((await writeKind(seller, 'commitment')).status, 'indeterminate');
  assert.equal(openLines(seller.world.directory)[0].closingBlock.number, 12);
  setTime(T0 + 86_400_000 - 60_000);
  node.head = 28;
  assert.equal((await writeKind(seller, 'commitment')).status, 'indeterminate');
  assert.equal((await artifactJournal.get(key)).commitmentClose.hash, node.confirms[0].hash);
  stillHeld();
  // The confirmation may have reached the node. Count the full sent window from the closing head.
  for (node.head of [28, 44]) {
    await sweepCommitments(artifactJournal);
    const close = (await artifactJournal.get(key)).commitmentClose;
    assert.deepEqual([close.hash, close.sent, close.closingBlock.number, close.needed], [node.confirms[0].hash, true, 28, 45]);
    stillHeld();
  }
  node.head = 45;
  for (let sweep = 0; sweep < 2; sweep++) {
    await sweepCommitments(artifactJournal);
    const close = (await artifactJournal.get(key)).commitmentClose;
    assert.deepEqual([close.sent, close.closingBlock.number, close.proven], [true, 28, true]);
    endedOnce();
  }
});

test('the commitment deadline keeps a possible broadcast held at head 28', limited, async (t) => {
  const { node, artifactJournal, key, setTime, stillHeld } = await pendingCommitment(t, true);
  setTime(T0 + 86_400_000);
  node.head = 28;
  await sweepCommitments(artifactJournal);
  const close = (await artifactJournal.get(key)).commitmentClose;
  assert.deepEqual([close.hash, close.sent, close.closingBlock.number, close.needed], [node.confirms[0].hash, true, 28, 45]);
  stillHeld();
});

test('a marked commitment stays closed when the clock returns to a due confirmation', limited, async (t) => {
  const { seller, node, artifactJournal, key, setTime, stillHeld } = await pendingCommitment(t);
  setTime(T0 + 86_400_000);
  await sweepCommitments(artifactJournal);
  const marked = await artifactJournal.get(key);
  assert.equal(marked.commitmentClose.hash, node.confirms[0].hash);
  setTime(T0 + gap);
  await assert.rejects(writeKind(seller, 'commitment'), { code: 'indeterminate', message: /it is not signed again/ });
  const { commitment } = await seller.records(JOBS[0]);
  const read = await seller.world.port.artifactAnchor.readRetained(commitment, { resend: true, authorizeResend: () => true });
  assert.equal(read.status, 'indeterminate');
  assert.deepEqual(await artifactJournal.get(key), marked);
  stillHeld();
});

test('a manual seller reuses the number of a closed commitment for another order after the full proof', limited, async (t) => {
  let at = T0, decisions = 0;
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await openRoom(t, { manualOperator: () => { decisions++; return true; }, options: { clock: { now: () => at } } });
  const { session: { artifactJournal } } = await world.finalize();
  const { commitment } = await jobRecords(world.signer, JOBS[0], { report: 'First' });
  const { delivery } = await jobRecords(world.signer, JOBS[1], { report: 'Next' });
  bindCommitmentWindow(artifactJournal, () => ({ agreementHash: commitment.artifact.agreementHash,
    agreement: { terms: { deadline: T0 + gap } } }), () => at);
  const { node } = world;
  node.room10 = true;
  replyTo(node, 'confirmTx', lost);
  assert.equal((await publish(world, commitment)).status, 'indeterminate');
  const [signed] = node.confirms, key = commitmentKey(signed.content);
  const transfer = () => world.session.transport.journal.get(`devnet/native-transfer/${signed.hash}`);
  assert.equal(await transfer() ?? null, null);
  at += gap;
  node.reply = ({ body }) => {
    if (body?.params?.[0]?.message === 'searchStoragePrograms') return jsonResponse(ok([]));
  };
  withoutCreate(node, signed.hash);
  // The chain has passed the last block in which the signed CREATE could run.
  node.head = signed.content.reference_block + 11;
  const closing = node.head;
  for (node.head of [closing, closing + 15, closing + 16]) {
    await sweepCommitments(artifactJournal);
    assert.equal((await artifactJournal.get(key)).commitmentClose.needed, closing + 17);
    assert.equal(await transfer() ?? null, null);
    assert.equal((await readHeldWrite(world.directory)).state, 'held');
  }
  node.head++;
  await sweepCommitments(artifactJournal);
  const ended = await artifactJournal.get(key);
  assert.deepEqual([ended.stage, ended.commitmentClose.proven], ['expired', true]);
  assert.deepEqual((await transfer()).commitmentClose, ended.commitmentClose);
  await assert.rejects(publish(world, commitment), { code: 'agreement_deadline_passed' });
  assert.deepEqual([decisions, signatures.length, node.confirms, node.broadcasts], [1, 1, [signed], []]);
  node.reply = null;
  assert.equal((await publish(world, delivery)).status, 'present');
  assert.equal((await publish(world, delivery)).status, 'present');
  assert.deepEqual(node.confirms.map((tx) => tx.content.nonce), [1, 1]);
  assert.deepEqual([decisions, signatures.length, node.broadcasts], [2, 2, [node.confirms[1]]]);
});

test('a manual seller resolves a lost Listing confirmation after the full proof before asking for a paid CREATE', limited, async (t) => {
  let decisions = 0;
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await openRoom(t, { manualOperator: () => { decisions++; return true; } });
  await world.finalize();
  const { node } = world;
  node.room10 = true;
  const listing = listingRecord(world.signer);
  const { delivery } = await jobRecords(world.signer, JOBS[1], { report: 'Paid' });
  replyTo(node, 'confirmTx', lost);
  assert.equal((await publish(world, listing)).status, 'indeterminate');
  const [signed] = node.confirms;
  node.reply = ({ body }) => {
    if (body?.params?.[0]?.message === 'searchStoragePrograms') return jsonResponse(ok([]));
  };
  withoutCreate(node, signed.hash);
  const open = await publish(world, delivery);
  assert.equal(open.status, 'indeterminate');
  assert.match(open.reason, new RegExp(`Listing ${signed.hash} holds account number ${signed.content.nonce}.*block`));
  assert.equal(decisions, 1, 'no operator question while the proof is open');
  const closing = signed.content.reference_block + 11;
  node.head = closing;
  const marked = await publish(world, delivery);
  assert.equal(marked.status, 'indeterminate');
  assert.match(marked.reason, new RegExp(`Listing ${signed.hash} holds account number ${signed.content.nonce}.*block ${closing + 16}`));
  assert.equal(decisions, 1);
  node.head = closing + 16;
  node.reply = null;
  withoutCreate(node, signed.hash);
  const recovered = await publish(world, delivery);
  assert.equal(recovered.status, 'present', recovered.reason);
  assert.deepEqual(node.confirms.map((tx) => tx.content.nonce), [1, 1]);
  assert.deepEqual([decisions, signatures.length, node.broadcasts.length], [2, 2, 1]);
});

test('a lost confirmation whose CREATE actually ran is never freed', limited, async (t) => {
  let decisions = 0;
  const world = await openRoom(t, { manualOperator: () => { decisions++; return true; } });
  await world.finalize();
  const { node } = world;
  node.room10 = true;
  const listing = listingRecord(world.signer);
  const { delivery } = await jobRecords(world.signer, JOBS[1], { report: 'Paid' });
  replyTo(node, 'confirmTx', lost);
  assert.equal((await publish(world, listing)).status, 'indeterminate');
  const [signed] = node.confirms;
  node.reply = ({ body }) => {
    if (body?.params?.[0]?.message === 'searchStoragePrograms') return jsonResponse(ok([]));
  };
  withoutCreate(node, signed.hash);
  const closing = signed.content.reference_block + 11;
  node.head = closing;
  assert.equal((await publish(world, delivery)).status, 'indeterminate');
  assert.equal(decisions, 1);
  // The CREATE executes on chain before the proof window finishes; its number stays held to the inclusion outcome.
  node.applied.set(signed.hash, structuredClone(signed));
  node.head = closing + 16;
  node.reply = null;
  const after = await publish(world, delivery);
  assert.notEqual(after.status, 'present');
  assert.equal(after.status, 'indeterminate');
  assert.equal(after.noResend, true);
  assert.match(after.reason, new RegExp(signed.hash));
  assert.equal(decisions, 1, 'no operator question for a CREATE that ran');
  assert.deepEqual(node.broadcasts, []);
});

test('a reopen refuses before confirmation when getNetworkInfo does not clearly name referenceBlockRoom10', limited, async (t) => {
  let at = T0;
  const files = sellerFiles(t), seller = await openSeller(t, files, { now: () => at });
  replyTo(seller.node, 'confirmTx', lost);
  assert.equal((await writeKind(seller, 'delivery')).status, 'indeterminate');
  assert.equal(seller.node.confirms.length, 1);
  const [signed] = seller.node.confirms;
  seller.node.head = signed.content.reference_block + 2;
  for (const [index, forks] of [{}, { referenceBlockRoom10: {} }, { referenceBlockRoom10: { activated: true }, referenceBlockRoom20: { activated: true } }].entries()) {
    seller.node.reply = ({ body }) => {
      if (body?.params?.[0]?.message === 'getNetworkInfo') return jsonResponse(ok({ forks, chainId: 1, nodeVersion: { version: '1.0.0-rc.33' } }));
    };
    at += gap * 2 ** index;
    assert.equal((await writeKind(seller, 'delivery')).status, 'indeterminate');
    assert.equal(seller.node.confirms.length, 1, 'no second confirmTx without a clear room-10 rule');
    assert.deepEqual(seller.sent(), []);
  }
});

test('an unreadable dispatch record holds the seller wallet number in policy mode as well as manual mode', async () => {
  const { reconcileUnsentNumber } = await import('../src/devnet-demo/kept-unsent-number.mjs');
  const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  const pins = { network: 'testnet', chainIdentity: 'cd'.repeat(32) }, owner = `0x${'11'.repeat(32)}`;
  const lane = nativeWalletLaneKey(pins, owner);
  const anchor = {
    pins,
    owner,
    snapshot: async () => ({ sourceRows: [[`eb/${encodeURIComponent(lane)}/${'ab'.repeat(32)}/p1/signed`, { lane, state: 'signed', bytes: 'not-valid' }]] }),
    accountNonce: async () => assert.fail('account nonce should not be read for an unreadable dispatch record'),
    observeSource: async () => assert.fail('observeSource should not run for an unreadable dispatch record'),
  };
  for (const manualMode of [false, true]) {
    assert.deepEqual(await reconcileUnsentNumber(anchor, { manualMode }), {
      answer: { status: 'indeterminate', reason: 'an unreadable dispatch record still holds the seller wallet number; the transaction hash is unknown; no approval was asked', noResend: true },
    });
  }
});

test('a resumed replacement skips only its own proven predecessors in the unsent number check', async () => {
  const { reconcileUnsentNumber } = await import('../src/devnet-demo/kept-unsent-number.mjs');
  const { publicationSnapshot } = await import('../src/devnet-demo/publication-snapshot.mjs');
  const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  const { sha256Hex } = await import('@kynesyslabs/dacs');
  const pins = { network: 'testnet', chainIdentity: 'cd'.repeat(32) }, owner = `0x${'11'.repeat(32)}`;
  const lane = nativeWalletLaneKey(pins, owner);
  const content = { from: owner, nonce: 1, reference_block: 1, type: 'storageProgram', data: [null, { metadata: { artifactBinding: {} } }] };
  const hash = sha256Hex(JSON.stringify(content)), signedTransaction = { content, hash };
  // The lane still shows the hold, but the per-hash record can already have its own release proof.
  const row = { stage: 'failed', hash, nonce: 1, signedTransaction, failure: { unsent: true } };
  const ended = { ...row, storageWriteTries: { count: 1 }, failure: { blockNumber: 12, nonceFence: 0 },
    closing: { build: '1.0.0-rc.33', block: { number: 12, hash: 'd'.repeat(64) } } };
  const sourceRows = [[lane, row], [`devnet/native-transfer/${hash}`, ended]], reads = [];
  const anchor = {
    pins, owner,
    snapshot: async () => publicationSnapshot(sourceRows, []),
    observeSource: async id => { reads.push(id); return { disposition: 'pending' }; },
  };
  const other = 'b'.repeat(64), latest = 'c'.repeat(64);
  const resume = (earlier, extra) => reconcileUnsentNumber(anchor, { supersedes: { hash: latest, earlier, ...extra } });
  assert.equal(await resume([hash, other]), null);
  assert.equal(await resume([other, hash]), null);
  assert.deepEqual(reads, []);
  assert.equal((await resume([other])).answer.noResend, true);
  assert.equal((await resume([hash], { approvalHash: other })).answer.noResend, true);
  sourceRows.pop();
  assert.equal((await resume([hash])).answer.noResend, true);
  assert.deepEqual(reads, [hash, hash, hash]);
});

test('the Listing hold follows the exact saved proof through a fresh read of the journal', async () => {
  const { reconcileUnsentNumber } = await import('../src/devnet-demo/kept-unsent-number.mjs');
  const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  const { sha256Hex } = await import('@kynesyslabs/dacs');
  const pins = { network: 'testnet', chainIdentity: 'cd'.repeat(32) }, owner = `0x${'11'.repeat(32)}`;
  const lane = nativeWalletLaneKey(pins, owner), other = 'b'.repeat(64);
  const content = { from: owner, nonce: 1, reference_block: 1, type: 'storageProgram', data: [null, { metadata: { artifactKind: 'Listing' } }] };
  const hash = sha256Hex(JSON.stringify(content)), signedTransaction = { content, hash };
  const row = { stage: 'failed', hash, nonce: 1, signedTransaction, closing: { block: null }, failure: { supersededByHash: other } };
  const end = { disposition: 'failed', resolved: true, hash, nonce: 1, noResend: true, neverExecuted: true };
  for (const manualMode of [false, true]) {
    const saved = structuredClone(row);
    let observations = 0, proven = false;
    const read = proof => reconcileUnsentNumber({
      pins, owner, accountNonce: async () => 1,
      snapshot: async () => ({ sourceRows: structuredClone([[lane, saved], [`devnet/native-transfer/${hash}`, saved]]), unused: new Set(proven ? [hash] : []) }),
      observeSource: async (id, tx) => {
        assert.equal(id, hash);
        assert.deepEqual(tx, signedTransaction);
        observations++;
        if (proven) {
          saved.failure = { nonceFence: 0, blockNumber: 12 };
          saved.closing.block = { number: 12, hash: 'd'.repeat(64) };
        }
        return proof;
      },
    }, { manualMode });
    for (const proof of [{ ...end, neverExecuted: false, consumedByHash: other }, { ...end, hash: other }, { ...end, nonce: 2 }, end]) {
      const held = await read(proof);
      assert.equal(held.answer.noResend, true);
      assert.match(held.answer.reason, new RegExp(hash));
    }
    assert.equal(observations, 4);
    proven = true;
    assert.equal(await read(end), null);
    assert.equal(await read(end), null);
    assert.equal(observations, 5);
  }
});

for (const kind of ['Listing', 'Deliverable']) {
  const outcome = kind === 'Listing' ? 'a different Deliverable may use the next number' : 'the same Deliverable is replaced once at the next number';
  test(`after a retained ${kind} closes across restart, ${outcome}`, limited, async t => {
    const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
    let decisions = 0, at = T0, tries = 0;
    // Each check comes once the saved confirmation interval has passed.
    const pass = () => { at += gap * 2 ** tries++; };
    const start = async journalMode => {
      const node = replayNode(files.stateFile);
      node.room10 = true;
      const world = await openRoom(t, { directory: files.directory, node, manualOperator: () => { decisions++; return true; },
        options: { clock: { now: () => at }, journalMode } });
      await world.finalize();
      return world;
    };
    let world = await start('create');
    const { delivery } = await jobRecords(world.signer, JOBS[0], { report: 'Fixture report' });
    replyTo(world.node, 'confirmTx', lost);
    assert.equal((await publish(world, kind === 'Listing' ? listingRecord(world.signer) : delivery)).status, 'indeterminate');
    const [signed] = world.node.confirms;
    Object.assign(world.node, { head: 12, reply: null });
    spendNumber(world.node, signed.content.from);
    world.node.save();
    const held = async () => {
      pass();
      const answer = await publish(world, delivery);
      assert.equal(answer.status, 'indeterminate');
      assert.match(answer.reason, new RegExp(signed.hash));
      assert.deepEqual([decisions, world.node.confirms, world.node.broadcasts], [1, [signed], []]);
    };
    await held();
    await world.stages.close();
    world.lock.release();
    world = await start('open');
    const { node } = world;
    node.head = 27;
    await held();
    node.head = 28;
    let complete = false;
    node.reply = ({ body }) => {
      const { message, data } = body?.params?.[0] ?? {};
      if (message === 'searchStoragePrograms') return jsonResponse(ok([]));
      if (message !== 'getBlockByNumber' || data.blockNumber !== 4) return;
      const listed = ['a'.repeat(64), 'c'.repeat(64)];
      if (!complete) listed.push(signed.hash);
      return jsonResponse(ok({ number: 4, hash: node.blockHash(4), status: 'confirmed',
        content: { previousHash: node.blockHash(3), ordered_transactions: listed } }));
    };
    const chain = losingNode(world, { next: 'lands', unsent: signed.hash });
    await held();
    complete = true;
    if (kind === 'Deliverable') {
      chain.history = () => jsonResponse(ok([]));
      assert.deepEqual(await publish(world, delivery), { status: 'indeterminate', noResend: true,
        reason: `the signed CREATE ${signed.hash} awaits chain proof of non-execution on a node with a bounded execution window` });
      assert.deepEqual([decisions, node.confirms, node.broadcasts], [1, [signed], []]);
      chain.history = null;
    }
    for (let i = 0; i < 2; i++) assert.equal((await publish(world, delivery)).status, 'present');
    assert.deepEqual(node.confirms.map(tx => tx.content.nonce), [1, 2]);
    assert.deepEqual(signatures, [1, 2]);
    assert.deepEqual([decisions, node.broadcasts.length], [2, 1]);
  });
}

for (const spent of [true, false]) test(`after restart and proof for its saved approval, a Deliverable is replaced once at ${spent ? 'the next number after its own was spent' : 'its free number'}`, limited, async t => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  let decisions = 0;
  const decided = () => { decisions++; };
  const first = await openSeller(t, files, { decided });
  replyTo(first.node, 'confirmTx', lost);
  assert.equal((await writeKind(first, 'delivery')).status, 'indeterminate');
  const [signed] = first.node.confirms;
  await first.stop();
  const next = await openSeller(t, files, { decided, open: true, now: () => T0 + gap,
    script: node => {
      Object.assign(node, { head: 12, room10: true });
      if (spent) spendNumber(node, signed.content.from);
      losingNode({ node }, { next: 'lands', unsent: signed.hash });
    } });
  assert.equal(openLines(files.directory)[0].closingBlock.number, 12);
  next.node.head = 27;
  assert.equal((await writeKind(next, 'delivery')).status, 'indeterminate');
  assert.deepEqual([next.node.confirms, next.sent(), signLines(files.directory).ended], [[signed], [], []]);
  assert.deepEqual([decisions, signatures], [1, [1]]);
  next.node.head = 28;
  for (let i = 0; i < 2; i++) assert.equal((await writeKind(next, 'delivery')).status, 'present');
  const numbers = [1, spent ? 2 : 1];
  assert.deepEqual(next.node.confirms.map(tx => tx.content.nonce), numbers);
  assert.deepEqual([decisions, signatures], [2, numbers]);
  assert.deepEqual(next.sent(), ['Deliverable']);
  assert.deepEqual(signLines(files.directory).ended.map(line => line.reason ?? line.outcome), ['never-executed', 'spent']);
});

test('a retained delivery stopped after the send mark stays on readback across restart', limited, async t => {
  const files = sellerFiles(t), first = await openSeller(t, files, { now: () => T0 - gap });
  replyTo(first.node, 'confirmTx', lost);
  assert.equal((await writeKind(first, 'delivery')).status, 'indeterminate');
  const [signed] = first.node.confirms;
  await first.stop();
  await killedSeller(t, files, 'reopening', 'delivery', { windowed: true });
  const { native, history } = journalRows(files.directory);
  const rows = native.filter(({ value }) => value.hash === signed.hash);
  assert.deepEqual(rows.map(({ value }) => [value.stage, value.storageWriteReopened]),
    Array(2).fill(['broadcast-started', true]));
  assert.equal(history.filter(({ value }) => value.state === 'dispatch-started').length, 1);
  const next = await openSeller(t, files, { open: true, now: () => T0 + gap });
  assert.equal((await writeKind(next, 'delivery')).status, 'indeterminate');
  assert.deepEqual([next.node.confirms, next.node.broadcasts], [[signed, signed], []]);
  assert.equal(signLines(files.directory).asked.length, 1);
});

test('a clock correction costs the saved Deliverable one confirmation gap across restarts', limited, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  let at = T0;
  const first = await openSeller(t, files, { now: () => at });
  replyTo(first.node, 'confirmTx', refused);
  assert.equal((await writeKind(first, 'delivery')).status, 'indeterminate');
  const [signed] = first.node.confirms;
  at += gap;
  assert.equal((await writeKind(first, 'delivery')).status, 'indeterminate');
  assert.deepEqual(first.node.confirms, [signed, signed]);
  await first.stop();
  at = T0 - 4 * gap;
  const corrected = await openSeller(t, files, { open: true, now: () => at });
  const held = attempts(corrected);
  assert.equal((await writeKind(corrected, 'delivery')).status, 'indeterminate');
  assert.deepEqual(attempts(corrected), held);
  await corrected.stop();
  at += 2 * gap - 1;
  const next = await openSeller(t, files, { open: true, now: () => at });
  assert.equal((await writeKind(next, 'delivery')).status, 'indeterminate');
  assert.deepEqual(attempts(next), held);
  at++;
  assert.equal((await writeKind(next, 'delivery')).status, 'present');
  assert.deepEqual([next.node.confirms, next.node.broadcasts, signatures.length], [[signed, signed, signed], [signed], 1]);
});

test('a Deliverable with an unfamiliar confirmation time waits one full gap on the kept bytes', limited, async t => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  let at = T0;
  const first = await openSeller(t, files, { now: () => at });
  replyTo(first.node, 'confirmTx', refused);
  await writeKind(first, 'delivery');
  const [signed] = first.node.confirms, { delivery } = await first.records(JOBS[0]);
  const journal = first.session.artifactJournal;
  const [key, row] = (await journal.entries()).find(([, value]) => value?.input?.logicalAddress === delivery.logicalAddress);
  const unreadable = { ...row, confirmationTries: { version: 2, count: 0, lastAt: T0 } };
  await journal.put(key, unreadable);
  at += gap;
  const read = await first.world.port.artifactAnchor.readRetained(delivery);
  assert.match(read.reason, /confirmation time cannot be read/);
  assert.deepEqual(await journal.get(key), unreadable);
  assert.equal((await writeKind(first, 'delivery')).status, 'indeterminate');
  assert.deepEqual(await journal.get(key), { ...row, confirmationTries: { count: 0, lastAt: at } });
  assert.deepEqual(first.node.confirms, [signed]);
  await first.stop();
  const next = await openSeller(t, files, { open: true, now: () => at });
  at += gap - 1;
  assert.equal((await writeKind(next, 'delivery')).status, 'indeterminate');
  at++;
  assert.equal((await writeKind(next, 'delivery')).status, 'present');
  assert.deepEqual([next.node.confirms, next.node.broadcasts, signatures.length], [[signed, signed], [signed], 1]);
});

test('a different order can use the number only after the signed seller Vet is durably retired', limited, async t => {
  const files = sellerFiles(t);
  await killedSeller(t, files, 'saved', 'sellerVet');
  const seller = await openSeller(t, files, { open: true });
  const [line] = openLines(files.directory);
  const { sellerVet, buyerVet } = await seller.records(JOBS[0]);
  const anchor = seller.world.port.artifactAnchor;
  const cleanup = vetCleanupReader(anchor, jobId => ({ jobId, state: 'compensating', seller: anchor.writer,
    vetAddresses: { seller: sellerVet.logicalAddress, buyer: buyerVet.logicalAddress } }));
  await proveSavedVetUnused(seller, line);
  assert.equal((await cleanup.readRetained(sellerVet)).status, 'never-dispatched');
  const vet = journalRows(files.directory).artifact.find(({ value }) => value.input?.logicalAddress === sellerVet.logicalAddress);
  assert.equal(vet.value.stage, 'retired');
  assert.deepEqual(signLines(files.directory).ended, [
    { reservationId: line.reservationId, outcome: 'released', reason: 'never-executed' },
  ]);
  assert.equal((await writeKind(seller, 'delivery', JOBS[1])).status, 'present');
  assert.deepEqual(seller.node.broadcasts.map(tx => tx.content.nonce), [1]);
});

test('only a fully closed lost-confirmation Vet receives the cleanup refusal marker', limited, async t => {
  const { isDeadRefusedCreate } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
  let at = T0;
  const seller = await openSeller(t, sellerFiles(t), { now: () => at });
  const { node } = seller, anchor = seller.world.port.artifactAnchor;
  replyTo(node, 'confirmTx', lost);
  assert.equal((await writeKind(seller, 'buyerVet')).status, 'indeterminate');
  const [signed] = node.confirms, { sellerVet, buyerVet } = await seller.records(JOBS[0]);
  const cleanup = vetCleanupReader(anchor, jobId => ({ jobId, state: 'compensating', seller: anchor.writer,
    vetAddresses: { seller: sellerVet.logicalAddress, buyer: buyerVet.logicalAddress } }));
  node.reply = null;
  withoutCreate(node, signed.hash);
  for (const [head, proven] of [[12, false], [27, false], [28, true]]) {
    at += gap;
    node.head = head;
    const answer = await cleanup.readRetained(buyerVet);
    assert.equal(isDeadRefusedCreate(answer), proven, `block ${head}: ${answer.status} ${answer.reason}`);
    assert.deepEqual([node.confirms, node.broadcasts], [[signed], []]);
  }
});

test('the seller names the held Deliverable and its number after a confirmation refusal', limited, async t => {
  const seller = await openSeller(t, sellerFiles(t));
  const notices = [], write = process.stderr.write;
  t.mock.method(process.stderr, 'write', function capture(text, ...rest) {
    if (String(text).startsWith('Seller wallet held.')) notices.push(String(text));
    return Reflect.apply(write, this, [text, ...rest]);
  });
  replyTo(seller.node, 'confirmTx', refused);
  await writeKind(seller, 'delivery');
  await writeKind(seller, 'delivery');
  const [signed] = seller.node.confirms;
  assert.deepEqual(notices, [
    `Seller wallet held. The node refused confirmation of Deliverable at number ${signed.content.nonce}. Check the balance and fees.\n`,
  ]);
  assert.deepEqual([seller.node.confirms, seller.node.broadcasts], [[signed], []]);
});

test('the seller saves a corrected confirmation time before checking the node for a reopen', limited, async t => {
  const files = sellerFiles(t);
  let at = T0;
  const first = await openSeller(t, files, { now: () => at });
  replyTo(first.node, 'confirmTx', refused);
  await writeKind(first, 'delivery');
  const [signed] = first.node.confirms, { delivery } = await first.records(JOBS[0]);
  const journal = first.session.artifactJournal;
  const [key, row] = (await journal.entries()).find(([, value]) => value?.input?.logicalAddress === delivery.logicalAddress);
  at -= 4 * gap;
  replyTo(first.node, 'getNetworkInfo', () => jsonResponse(ok({ forks: {}, chainId: 1 })));
  assert.equal((await writeKind(first, 'delivery')).status, 'indeterminate');
  assert.deepEqual(await journal.get(key), { ...row, confirmationTries: { count: 0, lastAt: at } });
  assert.deepEqual([first.node.confirms, first.node.broadcasts], [[signed], []]);
  await first.stop();
  const next = await openSeller(t, files, { open: true, now: () => at });
  at += gap - 1;
  assert.equal((await writeKind(next, 'delivery')).status, 'indeterminate');
  at++;
  assert.equal((await writeKind(next, 'delivery')).status, 'present');
  assert.deepEqual([next.node.confirms, next.node.broadcasts], [[signed, signed], [signed]]);
});

test('the automatic pass waits for the transport closing block and full delivery window', limited, async t => {
  let decisions = 0;
  const world = await openRoom(t, { manualOperator: () => { decisions++; return true; } });
  await world.finalize();
  const jobId = JOBS[0], { delivery } = await jobRecords(world.signer, jobId, { report: 'Fixture report' });
  const control = losingNode(world);
  await publish(world, delivery);
  const [first] = world.node.broadcasts;
  const saved = () => world.session.transport.journal.get(`devnet/native-transfer/${first.hash}`);
  const session = { jobId, stage: 'native-payment-evidenced', nativeEvidenceWork: { nativeReceipt: {} } };
  await deliverySweep.run(session, () => false, async () => {
    const read = () => world.port.artifactAnchor.readRetained(delivery);
    assert.equal((await saved()).closing, undefined);
    await passWindow(world.node, read);
    const closing = (await saved()).closing.block;
    assert.equal(closing.number, world.node.head - 16);
    world.node.head--;
    assert.equal((await read()).status, 'indeterminate');
    assert.deepEqual([decisions, world.node.broadcasts], [1, [first]]);
    world.node.head++;
    assert.equal(deliverySweep.proven(await read(), delivery.logicalAddress, contentHash(delivery.artifact)), true);
    assert.deepEqual((await saved()).closing.block, closing);
    control.next = 'lands';
    assert.equal((await publish(world, delivery)).status, 'present');
    assert.deepEqual(world.node.broadcasts.map(tx => tx.content.nonce), [first.content.nonce, first.content.nonce]);
    assert.equal(decisions, 2);
  });
});
