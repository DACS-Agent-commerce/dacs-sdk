// A seller process that stops between the approval of a write and its signature leaves an open sign line on the wallet number. The
// next start ends that line only when it is proven that nothing was signed under it: real processes, killed at a cut, over the
// production wallet session, the real policy ledger and the wallet's own durable history. Every other line stays open, the operator
// is told why, and no second signature is made on its number.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { JOBS, killedSeller, openLines, openSignLineWorld, sellerFiles, sellerProcess, signLines, writeKind } from './helpers/open-sign-line-world.mjs';
import { COMPOSITION_JOURNAL, jsonResponse, ok, replyTo, spyTransactionSignatures, T0 } from './helpers/seller-node-wallet-world.mjs';
import { APPROVAL_LEDGER, mnemonicSigner } from './helpers/seller-wallet-session-world.mjs';
import { listingRecord } from './helpers/wallet-journal-room-world.mjs';
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import { networkInfo, scriptedNode } from '../../dacs-client/test/helpers/tp1-node-fixture.mjs';

const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { acquireSellerStateLock } = await import('../src/devnet-demo/seller-state-lock.mjs');

const PROCESS_TEST_TIMEOUT_MS = 300_000;
const ledgerText = ({ directory }) => readFileSync(join(directory, APPROVAL_LEDGER), 'utf8');
// Collects what this process writes to stderr while the test runs.
function stderrOf(t) {
  const written = [], write = process.stderr.write;
  t.mock.method(process.stderr, 'write', function capture(text, ...rest) { written.push(String(text)); return Reflect.apply(write, this, [text, ...rest]); });
  return () => written.filter((line) => line.startsWith('seller-policy-sign-line stays open: ')).map((line) => JSON.parse(line.slice(line.indexOf('{'))));
}
// The next publication on the number an open line holds: refused as contention, with nothing signed and the line as it was.
async function assertNumberStaysTaken(seller, files, signatures) {
  const before = openLines(files.directory).map(({ reservationId }) => reservationId);
  const answer = await writeKind(seller, 'commitment', JOBS[1]);
  assert.equal(answer.status, 'indeterminate');
  assert.match(answer.reason, /^sign-authorization-open/);
  assert.deepEqual([openLines(files.directory).map(({ reservationId }) => reservationId), signatures.length, seller.node.broadcasts.length], [before, 0, 0], 'the line is open, nothing signed or sent');
}

for (const [kind, artifactKind, cut, where] of [
  ['commitment', 'FinalityCommitmentRecord', 'approved', 'before its create pass'],
  ['delivery', 'Deliverable', 'before-key', 'at the last check before its key'],
]) test(`a seller process killed after a ${artifactKind} was approved, ${where}, leaves a sign line that the next start ends as never signed, and the write is then signed and sent once`, { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t);
  await killedSeller(t, files, cut, kind);
  const [line] = openLines(files.directory);
  assert.equal(line.artifactKind, artifactKind, 'the killed process left the sign line open');
  const signatures = await spyTransactionSignatures(t.mock), seller = await openSignLineWorld(t, files, { open: true });
  assert.deepEqual(signLines(files.directory).ended, [{ reservationId: line.reservationId, outcome: 'released', reason: 'never-signed' }], 'the start ended exactly that line');
  const answer = await writeKind(seller, kind);
  assert.equal(answer.status, 'present', answer.reason);
  assert.deepEqual([signatures.length, seller.sent()], [1, [artifactKind]], 'one signature, one send');
  await writeKind(seller, kind);
  assert.deepEqual([signatures.length, seller.sent()], [1, [artifactKind]], 'a repeat reads the write back');
});

test('a seller process killed after its payment evidence was approved leaves a line that the next start ends, and the evidence and a later write of the wallet are each signed once', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t);
  await killedSeller(t, files, 'approved', 'paymentEvidence');
  assert.deepEqual(openLines(files.directory).map(({ retained }) => retained), [true], 'the killed process left the evidence\'s line open');
  const signatures = await spyTransactionSignatures(t.mock), seller = await openSignLineWorld(t, files, { open: true });
  assert.deepEqual(openLines(files.directory), []);
  await writeKind(seller, 'paymentEvidence');
  assert.equal((await writeKind(seller, 'commitment', JOBS[1])).status, 'present');
  assert.deepEqual([signatures.length, seller.sent()], [2, ['SettlementEvidence', 'FinalityCommitmentRecord']]);
});

for (const [cut, where] of [['after-key', 'after its key signed and before the signature was saved'], ['recorded', 'after its signature was saved and before it was sent']]) {
  test(`a seller process killed ${where} keeps its sign line open at the next start, which tells the operator why, and nothing is signed on that number`, { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
    const files = sellerFiles(t), told = stderrOf(t);
    await killedSeller(t, files, cut, 'delivery');
    const [line] = openLines(files.directory);
    assert.equal(line.walletAsked, true, 'the line says that the key was asked');
    const signatures = await spyTransactionSignatures(t.mock), seller = await openSignLineWorld(t, files, { open: true });
    assert.deepEqual(told(), [{ reason: 'wallet-asked', jobId: JOBS[0], artifactKind: 'Deliverable', reservationId: line.reservationId }]);
    if (cut === 'after-key') await assertNumberStaysTaken(seller, files, signatures);
    else {
      assert.notEqual((await writeKind(seller, 'delivery')).status, 'rejected');
      assert.deepEqual([openLines(files.directory).length, signatures.length], [1, 0], 'the readback has not decided, and nothing is signed again');
    }
  });
}

// Runs `work` on the wallet's journal in the files a killed process left, through the client's own journal.
async function withJournal({ directory }, work) {
  const lock = await acquireSellerStateLock(directory), journal = openDurableWalletJournal({ path: join(directory, COMPOSITION_JOURNAL), mode: 'open' });
  try { return await work(journal); } finally { journal.close(); lock.release(); }
}
const plantRecord = (files, record) => withJournal(files, (journal) => {
  const key = `eb/${encodeURIComponent(record.lane)}/${record.artifactHash}/${record.passId}/${record.state}`;
  return journal.withOwnedOrAcquiredLane(record.lane, () => journal.appendUnderLock(record.lane, key, record));
});
// The states the history has of the wallet's writes, each once.
const savedStates = (files) => withJournal(files, async (journal) => [...new Set((await journal.entries()).filter(([key]) => key.startsWith('eb/')).map(([, { state }]) => state))].sort());

for (const [cut, where, kind, artifactKind, received] of [
  ['sending', 'once its send was saved as started, before the first byte', 'delivery', 'Deliverable', 0],
  ['sent', 'right after its send', 'commitment', 'FinalityCommitmentRecord', 1],
]) test(`a seller process killed ${where} leaves a history that shows the send, and the ${artifactKind}'s sign line and wallet-asked line stay open at every later start and at any height, with nothing signed on that number`, { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), told = stderrOf(t);
  await killedSeller(t, files, cut, kind);
  assert.equal(JSON.parse(readFileSync(files.stateFile, 'utf8')).broadcasts.length, received, 'what the node received');
  assert.deepEqual(await savedStates(files), ['confirm-acknowledged', 'confirm-started', 'dispatch-started', 'signed']);
  const [line] = openLines(files.directory), signatures = await spyTransactionSignatures(t.mock);
  assert.deepEqual([line.artifactKind, line.walletAsked, line.referenceBlock], [artifactKind, true, 1]);
  // The node shows neither the write nor a use of its number, and far more blocks than a proof reads.
  for (const head of [12, 10_000]) {
    const seller = await openSignLineWorld(t, files, { open: true, script: (node) => replyTo(node, 'getLastBlockNumber', () => jsonResponse(ok(head))) });
    // The seller knows its order again before any write, as a host does from its records.
    await (kind === 'delivery' ? seller.pay(JOBS[0]) : seller.agree(JOBS[0]));
    await assert.rejects(writeKind(seller, 'commitment', JOBS[1]), { code: 'indeterminate', message: /requires readback \(pending\)/ }, 'the send is not decided, so no other write is made');
    await assert.rejects(seller.world.options.approve(line.request), { code: 'approval_refused', reason: 'sign-authorization-open' });
    assert.deepEqual([signatures.length, seller.sent().length], [0, received], 'nothing is signed or sent');
    await seller.stop();
  }
  assert.deepEqual(told().map(({ reason, reservationId }) => [reason, reservationId]), [['wallet-asked', line.reservationId], ['wallet-asked', line.reservationId]]);
  const { signed, asked, ended } = signLines(files.directory);
  assert.deepEqual([signed.map(({ reservationId }) => reservationId), asked.map(({ reservationId }) => reservationId), ended], [[line.reservationId], [line.reservationId], []], 'both lines are as they were');
});

test('a record of the wallet\'s history that cannot be judged keeps a never-signed line open, and the operator is told that the history is the reason', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), told = stderrOf(t);
  await killedSeller(t, files, 'approved', 'commitment');
  const [line] = openLines(files.directory), { network, chainIdentity, wallet } = line.request.content;
  await plantRecord(files, { lane: nativeWalletLaneKey({ network, chainIdentity }, wallet), artifactHash: 'd'.repeat(64), passId: 'p1', state: 'confirmTx-started', operationId: 'TEST-another-operation' });
  const signatures = await spyTransactionSignatures(t.mock), seller = await openSignLineWorld(t, files, { open: true });
  assert.deepEqual(told().map(({ reason, reservationId }) => ({ reason, reservationId })), [{ reason: 'history-unreadable', reservationId: line.reservationId }]);
  const before = openLines(files.directory).map(({ reservationId }) => reservationId);
  await assert.rejects(writeKind(seller, 'commitment', JOBS[1]), { code: 'indeterminate', message: /it is unknown whether this CREATE was signed: an artifact has no signed record/ });
  assert.deepEqual([openLines(files.directory).map(({ reservationId }) => reservationId), signatures.length, seller.node.broadcasts.length], [before, 0, 0], 'the line is open, nothing signed or sent');
  assert.equal(told().length, 1, 'told once, not at every write');
});

test('a start that cannot write the ledger finishes, tells the operator and keeps a never-signed line open, and the next write on its number ends the line and is signed once', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), told = stderrOf(t), { openSync } = fs;
  await killedSeller(t, files, 'approved', 'commitment');
  const [line] = openLines(files.directory), before = ledgerText(files);
  let full = true;
  t.after(() => { fs.openSync = openSync; syncBuiltinESMExports(); });
  fs.openSync = (path, flags, ...rest) => {
    if (full && flags === 'a+' && String(path).endsWith(APPROVAL_LEDGER)) throw Object.assign(new Error('TEST the disk is full'), { code: 'ENOSPC' });
    return openSync(path, flags, ...rest);
  };
  syncBuiltinESMExports();
  const signatures = await spyTransactionSignatures(t.mock), seller = await openSignLineWorld(t, files, { open: true });
  assert.deepEqual(told().map(({ reason, reservationId }) => ({ reason, reservationId })), [{ reason: 'ledger-unwritable', reservationId: line.reservationId }]);
  assert.equal(ledgerText(files), before, 'the line is open');
  full = false;
  assert.equal((await writeKind(seller, 'commitment')).status, 'present');
  assert.deepEqual([signLines(files.directory).ended.map(({ outcome, reason }) => reason ?? outcome), signatures.length], [['never-signed', 'spent'], 1]);
});

test('a sign line of a process that still runs is never ended: a second start is refused and changes nothing, and once the process is gone the next start ends the line', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), living = sellerProcess(t, files, 'alive', 'commitment');
  await living.heard('held');
  const before = ledgerText(files), second = sellerProcess(t, files, 'start', 'commitment');
  await second.heard('ready');
  second.send('go');
  assert.equal((await second.heard('done')).refused, 'seller_state_locked');
  assert.equal(ledgerText(files), before, 'the ledger is byte for byte the same');
  assert.equal(openLines(files.directory).length, 1);
  living.kill('SIGKILL');
  await living.exited;
  await openSignLineWorld(t, files, { open: true });
  assert.deepEqual(signLines(files.directory).ended.map(({ reason }) => reason), ['never-signed']);
});

test('two seller processes started at once over a never-signed line end it once and sign and send its write once', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t);
  await killedSeller(t, files, 'approved', 'delivery');
  const starts = [0, 1].map(() => sellerProcess(t, files, 'start', 'delivery'));
  await Promise.all(starts.map((start) => start.heard('ready')));
  for (const start of starts) start.send('go');
  const results = await Promise.all(starts.map((start) => start.heard('done')));
  assert.ok(results.every(({ status, refused }) => status === 'present' || refused === 'seller_state_locked'), JSON.stringify(results));
  assert.ok(results.some(({ status }) => status === 'present'), 'one of them delivered');
  const { signed, asked, ended } = signLines(files.directory);
  assert.deepEqual([signed.length, asked.length, ended.map(({ outcome, reason }) => reason ?? outcome)], [2, 1, ['never-signed', 'spent']]);
  assert.equal(JSON.parse(readFileSync(files.stateFile, 'utf8')).broadcasts.length, 1);
});

// How the confirmation request of a write ends: no answer, the node's refusal, a confirmation with another fee, or one the policy refuses.
const CONFIRMATIONS = {
  'whose answer is lost': () => { throw new Error('TEST the answer is lost'); },
  'the node refuses': (transaction) => ({ valid: false, transaction }),
  'answered with another fee': (transaction) => {
    transaction.content.transaction_fee.network_fee = String(BigInt(transaction.content.transaction_fee.network_fee) + 1n);
    return { valid: true, transaction };
  },
  'the policy refuses, as the order is paid meanwhile': async (transaction, seller) => {
    await seller.pay(JOBS[0]);
    return { valid: true, transaction };
  },
};
for (const [answered, answer] of Object.entries(CONFIRMATIONS)) {
  test(`a running seller keeps the asked line of a write after a confirmation request ${answered}, and signs nothing more on its number`, { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
    const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock), seller = await openSignLineWorld(t, files);
    replyTo(seller.node, 'confirmTx', async ({ body }) => jsonResponse(ok({ data: { message: 'TEST-answer', gas_operation: null, ...await answer(structuredClone(body.params[0].data), seller) } })));
    assert.notEqual((await writeKind(seller, 'commitment')).status, 'present');
    assert.deepEqual([signatures.length, seller.node.confirms.length, seller.sent()], [1, 1, []], 'signed once, given to the node to confirm once, never sent');
    const [line] = openLines(files.directory);
    assert.deepEqual([line?.walletAsked, signLines(files.directory).ended], [true, []], 'the line stays open');
    seller.node.reply = null;
    await writeKind(seller, 'commitment', JOBS[1]).catch(() => {});
    await seller.agree(JOBS[0]);
    await assert.rejects(seller.world.options.approve(line.request), { code: 'approval_refused', reason: 'sign-authorization-open' });
    assert.deepEqual([signatures.length, openLines(files.directory).map(({ reservationId }) => reservationId), signLines(files.directory).ended], [1, [line.reservationId], []],
      'no later write is signed on the number, and none of them ends the line');
  });
}

function windowSeller(t, files, confirm, now) {
  return openSignLineWorld(t, files, { now, deployment: windowDeployment(t), script(node) {
    Object.assign(node, { version: '1.0.0-rc.35', room10: true });
    const heights = new Map();
    node.blockOf = tx => heights.get(tx.hash);
    let lost;
    node.reply = row => {
      const call = row.body?.params?.[0];
      if (call?.message === 'getNetworkInfo') return jsonResponse(networkInfo(node, { nonceEnforcement: { activated: true, activationHeight: 0 } }));
      if (call?.extra === 'confirmTx' && !lost) {
        lost = call.data.hash;
        return confirm(row);
      }
      if (lost && call?.data?.hash === lost) {
        const miss = { result: 404, require_reply: false, extra: { reason: 'not_found' } };
        if (call.message === 'getTransactionStatus') return jsonResponse({ ...miss, response: { state: 'unknown', checkedThroughBlock: node.head } });
        if (call.message === 'getTxByHash') return jsonResponse({ ...miss, response: null, extra: { ...miss.extra, checkedThroughBlock: node.head } });
      }
      // Later broadcasts enter new blocks and leave the proven window unchanged.
      if (call?.extra === 'broadcastTx') heights.set(call.data.response.data.transaction.hash, ++node.head);
      if (call?.message === 'getTransactionHistory' && call.data.type === 'all') {
        const { address, start, limit } = call.data;
        const rows = [...node.applied.values()].filter(tx => tx.content.from === address).reverse();
        return jsonResponse(ok(rows.slice(start, start + limit).map(tx => nodeTransactionAnswer(tx, { blockNumber: node.blockOf(tx) }))));
      }
      if (heights.size && call?.message === 'getBlockByNumber' && call.data.blockNumber > 0) {
        const block = scriptedNode();
        block.applied = new Map([...node.applied].filter(([, tx]) => node.blockOf(tx) === call.data.blockNumber));
        return block.fetch(row.url, { body: JSON.stringify(row.body) });
      }
    };
  } });
}

test('a running seller frees the number of a write whose confirmation is lost once the chain proves that it can never run, and signs and sends the next write once', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock);
  const seller = await windowSeller(t, files, () => { throw new Error('TEST the answer is lost'); }), chain = seller.node;
  await writeKind(seller, 'commitment');
  const [line] = openLines(files.directory);
  assert.equal(line.walletAsked, true);
  // The transaction names block 1: its closing block is block 12, and its window is over at block 28.
  for (chain.head of [1, 12, 27]) {
    // The earlier wallet check identifies the signed CREATE before asking policy.
    const answer = await writeKind(seller, 'commitment', JOBS[1]);
    assert.deepEqual([answer.status, answer.noResend], ['indeterminate', true]);
    assert.match(answer.reason, new RegExp(seller.node.confirms[0].hash));
    assert.match(answer.reason, /no approval was asked/);
    assert.equal(signLines(files.directory).signed.length, 1);
    assert.deepEqual([signatures.length, seller.sent(), signLines(files.directory).ended], [1, [], []]);
  }
  chain.head = 28;
  assert.equal((await writeKind(seller, 'commitment', JOBS[1])).status, 'present');
  assert.deepEqual([signatures.length, seller.sent().length], [2, 1]);
  assert.deepEqual(signLines(files.directory).ended.map(({ outcome, reason }) => reason ?? outcome), ['never-executed', 'spent']);
  assert.deepEqual(signLines(files.directory).signed.map(({ requestBytes }) => JSON.parse(requestBytes).content.nonce), [1, 1]);
});

for (const [answers, reply] of [
  ['confirms the write', () => undefined],
  ['refuses the write', ({ body }) => jsonResponse(ok({ data: { valid: false, message: 'TEST-answer', gas_operation: null, transaction: body.params[0].data } }))],
]) test(`a late answer that ${answers} of a freed number leaves the ledger unchanged and the next request publishes one replacement`, { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  let now = T0;
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock), limit = new AbortController();
  let answerLate, answered = false;
  const late = new Promise((resolve) => { answerLate = resolve; });
  // The confirmation request reaches its time limit with no answer; the node answers it when the test says so.
  const seller = await windowSeller(t, files, async (row) => {
    limit.abort(new DOMException('TEST the time limit has passed', 'TimeoutError'));
    limited.mock.restore();
    await late;
    answered = true;
    return reply(row);
  }, () => now), chain = seller.node;
  const limited = t.mock.method(AbortSignal, 'timeout', () => limit.signal);
  assert.notEqual((await writeKind(seller, 'commitment')).status, 'present');
  assert.deepEqual([openLines(files.directory).map(({ walletAsked }) => walletAsked), answered], [[true], false], 'the line is held, and the request has ended without its answer');
  for (chain.head of [12, 28]) await writeKind(seller, 'commitment', JOBS[1]);
  const seen = () => [createHash('sha256').update(ledgerText(files)).digest('hex'), signatures.length, seller.node.confirms.length, seller.sent(), signLines(files.directory).ended.map(({ outcome, reason }) => reason ?? outcome)], before = seen();
  assert.deepEqual(before.slice(1), [2, 2, ['FinalityCommitmentRecord'], ['never-executed', 'spent']], 'the number is freed, and the next write used it');
  answerLate();
  await new Promise(setImmediate);
  assert.equal(answered, true);
  assert.deepEqual(seen(), before);
  now += 600_000;
  seller.node.blockAt = now;
  const retry = await writeKind(seller, 'commitment');
  assert.equal(retry.status, 'present', retry.reason);
  assert.equal(retry.signedProjection.content.nonce, 2);
  assert.deepEqual([seller.node.confirms.length, seller.sent(), openLines(files.directory)], [3, ['FinalityCommitmentRecord', 'FinalityCommitmentRecord'], []]);
  assert.deepEqual(seen()[4], [...before[4], 'spent']);
  assert.equal((await writeKind(seller, 'commitment')).status, 'present');
  assert.deepEqual([signatures.length, seller.node.confirms.length, seller.sent().length], [3, 3, 2]);
});

for (const [what, options, signed] of [
  ['whose key fails', { onInnerSign: ({ inTransaction }) => { if (inTransaction) throw new Error('TEST the key failed'); } }, 0],
  ['whose signature fails its check', { onSigned: (transaction) => { transaction.hash = 'e'.repeat(64); } }, 1],
]) test(`a running seller releases the asked line of a write ${what}, and signs the next write on the same number`, { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  let armed = true;
  const { onSigned = () => {}, onInnerSign = () => {} } = options, files = sellerFiles(t);
  const signatures = await spyTransactionSignatures(t.mock, (transaction) => (armed ? onSigned(transaction) : undefined), { onInnerSign: (call) => (armed ? onInnerSign(call) : undefined) });
  const seller = await openSignLineWorld(t, files);
  assert.notEqual((await writeKind(seller, 'commitment')).status, 'present');
  assert.deepEqual([signatures.length, seller.node.confirms.length, signLines(files.directory).asked.length], [signed, 0, 1], 'the key was asked, and nothing was given to the node');
  assert.deepEqual(signLines(files.directory).ended.map(({ outcome, reason }) => [outcome, reason]), [['released', 'wallet-released']]);
  armed = false;
  assert.equal((await writeKind(seller, 'commitment', JOBS[1])).status, 'present');
  assert.deepEqual(signLines(files.directory).signed.map(({ requestBytes }) => JSON.parse(requestBytes).content.nonce), [1, 1]);
});

test('a Listing the operator approves in policy mode is signed and sent once, and the ledger holds no sign line and no wallet-asked line for it', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock), seller = await openSignLineWorld(t, files, { operator: ({ content }) => content.artifactKind === 'Listing' });
  const answer = await seller.publish(listingRecord(await mnemonicSigner()));
  assert.equal(answer.status, 'present', answer.reason);
  assert.deepEqual([signatures.length, seller.sent(), signLines(files.directory)], [1, ['Listing'], { signed: [], asked: [], ended: [] }]);
});

test('the wallet-asked line is the ledger\'s last line when the key is called, and a write whose wallet-asked line cannot be saved is not signed and its sign line is released', { timeout: PROCESS_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), atKey = [];
  const signatures = await spyTransactionSignatures(t.mock, undefined, { onInnerSign: ({ inTransaction }) => { if (inTransaction) atKey.push(JSON.parse(ledgerText(files).trimEnd().split('\n').at(-1)).format); } });
  const seller = await openSignLineWorld(t, files), { openSync } = fs;
  let failed = 0;
  t.after(() => { fs.openSync = openSync; syncBuiltinESMExports(); });
  // Only the append after an open sign line fails, once: the wallet-asked line's.
  fs.openSync = (path, flags, ...rest) => {
    if (failed === 0 && flags === 'a+' && String(path).endsWith(APPROVAL_LEDGER) && openLines(files.directory).length === 1) { failed += 1; throw Object.assign(new Error('TEST the disk is full'), { code: 'ENOSPC' }); }
    return openSync(path, flags, ...rest);
  };
  syncBuiltinESMExports();
  const refused = await writeKind(seller, 'commitment');
  assert.deepEqual([refused.status, failed, signatures.length, seller.sent()], ['indeterminate', 1, 0, []], refused.reason);
  assert.deepEqual(signLines(files.directory).ended.map(({ outcome }) => outcome), ['released']);
  assert.equal((await writeKind(seller, 'commitment')).status, 'present', 'the same write is asked again and signed');
  assert.deepEqual([atKey, signatures.length, seller.sent()], [['dacs-node2-seller-policy-wallet-asked/v1'], 1, ['FinalityCommitmentRecord']]);
});
