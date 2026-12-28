// The proof that an open sign line of a process that is gone was never signed, over the real policy ledger, the real seller lock and
// rows of the wallet's dispatch history: each reason a line stays open, the reconciliation and the sign gates that ask for the proof,
// and the ledger's reading of the wallet-asked line. A gone process's line is this process's line under another reservation id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { runAheadOperation } from '../src/devnet-demo/create-operation.mjs';
import { createNeverSignedProof } from '../src/devnet-demo/never-signed-line.mjs';
import { createExactOperatorApproval, parsePolicyLedger } from '../src/devnet-demo/operator-approval.mjs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { announceWalletAsk, recordWalletAsk } from '../src/devnet-demo/wallet-asks.mjs';
import { buyer, pin, sourceBinding, artifactAuthority, T0, JOBS, PAYMENT_TX_REF, requestFor as policyRequest } from './helpers/d5-policy-fixtures.mjs';
import { seller as wallet, buyer as other } from './helpers/protocol-fixture.mjs';
import { historyRow, signedHistory, signedTransaction } from './helpers/signed-history.mjs';

const { address, claim: seller } = wallet;
const requestFor = (options) => policyRequest({ walletAddress: address, writer: seller, artifact: { producer: seller }, ...options });
const deliveredHashFor = (job) => requestFor({ job }).content.contentHash;

const OPERATION = 'TEST-operation-delivery', NONCE = 1;
const LANE = nativeWalletLaneKey(sourceBinding, address);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const purchase = (jobId) => ({ jobId, seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash: 'e'.repeat(64), amountOs: '1000000000',
  paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: false });
const inOperation = (work, operationId = OPERATION) => runAheadOperation({ operationId, operationClass: 'job-create', currentAuthorization: () => true }, work);
const payDem = (nonce = NONCE) => requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem', job: JOBS[1], nonce, editArtifact: (artifact) => { artifact.signature.signer = seller; }, artifact: {} });

// A policy ledger in a directory whose seller lock this process holds; `policy(limits)` opens another approval over it.
async function ledger(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'TEST-never-signed-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'ledger'), stateLock = await acquireSellerStateLock(directory);
  t.after(() => stateLock.release());
  const policy = (limits = {}) => createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath: path, now: () => T0, sellerApproval: { mode: 'policy', ...limits },
    policy: { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: async (jobId) => purchase(jobId), paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3,
      deliveredPayloadHash: deliveredHashFor } });
  const text = () => readFile(path, 'utf8'), rows = async () => parsePolicyLedger(await text()).rows;
  return { directory, path, stateLock, policy, text, rows, line: async () => (await rows()).find((row) => row.signAuthorized),
    prove: (history = [], options = {}) => createNeverSignedProof({ journal: { entries: async () => { if (history instanceof Error) throw history; return history; } }, pins: sourceBinding, address, stateLock, ...options }) };
}
// A Deliverable's sign line as a process that is gone left it: `asked` once its wallet called the key, `announced` when its wallet marks lines.
async function goneLine(l, { asked = false, announced = true } = {}) {
  const request = requestFor({ nonce: NONCE });
  if (announced) announceWalletAsk(request);
  assert.equal(await inOperation(() => l.policy().prepare(request)), true);
  if (asked) recordWalletAsk(request);
  const { reservationId } = await l.line(), gone = randomUUID();
  await writeFile(l.path, (await l.text()).replaceAll(reservationId, gone));
  return gone;
}

// One artifact's history rows: its signed record and what the wallet recorded of its send.
function signedRows({ nonce = NONCE, signer = wallet, operationId = OPERATION, change = {}, states = ['signed', 'confirmTx-started'] } = {}) {
  const tx = signedTransaction({ from: signer.address, nonce }, signer);
  return signedHistory(tx, { lane: LANE, operationId, states }).map(([key, record]) => [key, { ...record, ...change }]);
}
const elsewhere = { nonce: NONCE + 1, operationId: 'TEST-another-operation' };
const otherLane = nativeWalletLaneKey(sourceBinding, `0x${'c'.repeat(64)}`);

for (const [label, history, openBecause] of [
  ['an empty history', [], null],
  ['a history whose signatures are all other operations\' at other numbers', signedRows(elsewhere), null],
  ['another wallet\'s signature at the same number', signedRows({ operationId: 'TEST-another-operation', signer: other }), null],
  ['a signed message of the wallet', (() => {
    const lane = 'wallet-message:38ebf47c-8e04-4ac7-8c39-a3faa01dbff9';
    const [key, record] = historyRow({ lane, operationId: lane, bytes: Buffer.from('ab'.repeat(64)) });
    return [[key, { ...record, kind: 'signature', paidWrite: false, pinVersion: networkIdentityRecord().pinVersion }]];
  })(), null],
  ['a signature under the line\'s operation at another number', signedRows({ nonce: NONCE + 1 }), 'signature-recorded'],
  ['another operation\'s signature at the line\'s number', signedRows({ operationId: 'TEST-another-operation' }), 'signature-recorded'],
  ['a journal that cannot be read', new Error('TEST the journal is busy'), 'history-unreadable'],
  ['a dispatch record without its signed record', signedRows({ ...elsewhere, states: ['confirmTx-started'] }), 'history-unreadable'],
  ['a record that names no operation', signedRows({ ...elsewhere, change: { operationId: undefined } }), 'history-unreadable'],
  ['a signed record whose bytes are not the ones it names', signedRows({ ...elsewhere, change: { bytes: Buffer.from('{}').toString('base64') } }), 'history-unreadable'],
  ['a signed record without a wallet number', signedRows({ ...elsewhere, nonce: 'TEST' }), 'history-unreadable'],
  ['a record whose body does not match its key', signedRows({ ...elsewhere, change: { passId: 'p2' } }), 'history-unreadable'],
  ['a record on another lane', signedRows(elsewhere).map(([key, value]) => [key.replace(encodeURIComponent(LANE), encodeURIComponent(otherLane)), { ...value, lane: otherLane }]), 'history-unreadable'],
]) test(`with ${label}, reconciliation ${openBecause === null ? 'ends the line as never signed and frees its number' : `keeps the line open as ${openBecause} and its number taken`}`, async (t) => {
  const l = await ledger(t), reservationId = await goneLine(l), policy = l.policy();
  const { released, held } = await policy.reconcile(null, l.prove(history));
  assert.deepEqual(released.map((row) => row.reservationId), openBecause === null ? [reservationId] : []);
  assert.deepEqual(held.map((row) => [row.reservationId, row.openBecause]), openBecause === null ? [] : [[reservationId, openBecause]]);
  assert.equal((await l.line()).outcome, openBecause === null ? 'released' : null);
  const next = await policy.decide(requestFor({ job: JOBS[1], nonce: NONCE }));
  assert.deepEqual([next.outcome, next.reason], openBecause === null ? ['approved', undefined] : ['refused', 'sign-authorization-open']);
});

test('a saved signature whose own line was released keeps a line that was never asked open at its number', async (t) => {
  const l = await ledger(t), policy = l.policy(), earlier = 'TEST-operation-earlier', gone = randomUUID();
  const approve = async (request, operationId) => {
    announceWalletAsk(request);
    assert.equal(await inOperation(() => policy.prepare(request), operationId), true);
    return request;
  };
  const signed = await approve(requestFor({ nonce: NONCE }), earlier);
  recordWalletAsk(signed);
  await policy.settle(signed, 'released');
  await approve(requestFor({ job: JOBS[1], nonce: NONCE }));
  const [, { reservationId }] = (await l.rows()).filter((row) => row.signAuthorized);
  await writeFile(l.path, (await l.text()).replaceAll(reservationId, gone));
  const { released, held } = await l.policy().reconcile(null, l.prove(signedRows({ operationId: earlier })));
  assert.deepEqual([released, held.map((row) => [row.reservationId, row.openBecause])], [[], [[gone, 'signature-recorded']]]);
  assert.deepEqual((await l.rows()).filter((row) => row.signAuthorized).map((row) => row.outcome), ['released', null]);
});

test('a line whose key was asked, one that promised no wallet-asked line, one this process wrote and one whose directory lock does not cover its ledger all stay open under a clean history', async (t) => {
  const open = async (l, proof) => (await l.policy().reconcile(null, proof)).held.map((row) => row.openBecause);
  const asked = await ledger(t);
  await goneLine(asked, { asked: true });
  assert.deepEqual(await open(asked, asked.prove()), ['wallet-asked']);
  const unannounced = await ledger(t);
  await goneLine(unannounced, { announced: false });
  assert.equal((await unannounced.line()).operationId, null);
  assert.deepEqual(await open(unannounced, unannounced.prove()), ['operation-unnamed']);
  const own = await ledger(t), request = requestFor({ nonce: NONCE });
  announceWalletAsk(request);
  await inOperation(() => own.policy().prepare(request));
  assert.deepEqual(await open(own, own.prove()), ['writer-running'], 'also for another approval of the same process');
  const lost = await ledger(t);
  await goneLine(lost);
  assert.deepEqual(await open(lost, lost.prove([], { stateLock: { path: lost.stateLock.path, held: () => false } })), ['seller-lock-not-held']);
  await mkdir(join(lost.directory, 'other'), { mode: 0o700 });
  assert.deepEqual(await open(lost, lost.prove([], { stateLock: { path: join(lost.directory, 'other', 'seller-state.lock'), held: () => true } })), ['seller-lock-not-held']);
  let reads = 0;
  assert.deepEqual(await open(lost, lost.prove([], { stateLock: { path: lost.stateLock.path, held: () => ++reads === 1 } })), ['seller-lock-not-held'], 'a lock lost while the history was read');
  assert.equal((await lost.line()).outcome, null);
});

test('a line that the start could not judge is ended by the next sign gate on its number once the history reads, and no longer counts against a limit', async (t) => {
  const decide = async (policy) => { const next = await policy.decide(requestFor({ job: JOBS[1], nonce: NONCE })); return next.outcome; };
  const retained = async (policy) => ((await policy.authorizeRetained(payDem())).ledgerId ? 'approved' : 'waiver');
  for (const gate of [decide, retained]) {
    const l = await ledger(t), policy = l.policy({ maxWritesPerHour: 1 }), history = [...signedRows({ ...elsewhere, states: ['confirmTx-started'] })];
    const reservationId = await goneLine(l), proof = l.prove(history);
    assert.deepEqual((await policy.reconcile(null, proof)).held.map((row) => row.openBecause), ['history-unreadable']);
    assert.notEqual(await gate(policy).catch((error) => error.reason), 'approved');
    history.splice(0, history.length, ...signedRows(elsewhere));
    assert.equal(await gate(policy), 'approved');
    const signed = (await l.rows()).filter((row) => row.signAuthorized);
    assert.deepEqual(signed.map((row) => row.outcome), ['released', null]);
    assert.equal((await l.text()).split('\n').filter((line) => line.includes('"never-signed"') && line.includes(reservationId)).length, 1);
  }
});

test('a request is saved as asked at most once, under its own open line, and never after its line ended', async (t) => {
  const l = await ledger(t), policy = l.policy(), request = requestFor({ nonce: NONCE });
  announceWalletAsk(request);
  recordWalletAsk(request);
  await inOperation(() => policy.prepare(request));
  recordWalletAsk(request);
  recordWalletAsk(request);
  assert.equal((await l.text()).split('\n').filter((line) => line.includes('wallet-asked')).length, 1);
  assert.equal((await l.line()).walletAsked, true);
  const ended = requestFor({ job: JOBS[1], nonce: NONCE + 1 });
  announceWalletAsk(ended);
  await inOperation(() => policy.prepare(ended));
  await policy.settle(ended, 'released');
  const before = await l.text();
  assert.throws(() => recordWalletAsk(ended), /reservation is unavailable/);
  assert.throws(() => recordWalletAsk(ended), /nothing was signed/);
  assert.equal(await l.text(), before);
});

test('a line whose key is asked while the next write\'s approval reads the ledger stays open', async (t) => {
  const l = await ledger(t), policy = l.policy(), request = requestFor({ nonce: NONCE }), { readFile: read } = fs.promises;
  announceWalletAsk(request);
  await inOperation(() => policy.prepare(request));
  const restore = () => { fs.promises.readFile = read; syncBuiltinESMExports(); };
  t.after(restore);
  let asked = false;
  fs.promises.readFile = async (path, ...options) => {
    const text = await read(path, ...options);
    if (path === l.path && !asked) asked = recordWalletAsk(request);
    return text;
  };
  syncBuiltinESMExports();
  await policy.settle(request, 'released', 'replaced');
  restore();
  const line = await l.line();
  assert.deepEqual([asked, line.walletAsked, line.outcome], [true, true, null]);
});

test('the ledger refuses a wallet-asked line for an unknown, ended, unnamed or retained sign line, a second one and one with other members', async (t) => {
  const l = await ledger(t);
  await goneLine(l);
  const text = await l.text(), sign = JSON.parse(text.trim().split('\n').at(-1)), { reservationId, approvalHash } = sign;
  const asked = { format: 'dacs-node2-seller-policy-wallet-asked/v1', reservationId, approvalHash, recordedAt: T0 };
  const ended = { format: 'dacs-node2-seller-policy-attempt/v1', reservationId, approvalHash, outcome: 'released', reason: 'never-signed', recordedAt: T0 };
  const read = (...lines) => parsePolicyLedger(lines.map((line) => JSON.stringify(line)).join('\n'));
  assert.deepEqual(read(sign, asked, ended).rows.map((row) => [row.walletAsked, row.outcome]), [[true, 'released']]);
  const { operationId, ...unnamed } = sign, evidence = payDem(), requestBytes = JSON.stringify(evidence);
  const retained = { format: sign.format, reservationId, approvalHash: sha256(requestBytes), requestBytes, totalOs: evidence.content.debit.totalOs, retained: true, recordedAt: T0 };
  assert.equal(operationId, OPERATION);
  assert.equal(read(retained).rows.length, 1);
  for (const lines of [[asked], [sign, asked, asked], [sign, ended, asked], [unnamed, asked], [retained, { ...asked, approvalHash: retained.approvalHash }], [sign, { ...asked, reservationId: randomUUID() }],
    [sign, { ...asked, approvalHash: 'f'.repeat(64) }], [sign, { ...asked, TEST: 1 }], [sign, { ...asked, recordedAt: -1 }], [{ ...sign, operationId: '' }], [{ ...retained, operationId }]]) {
    assert.throws(() => read(...lines), /evidence is malformed/, JSON.stringify(lines.map(({ format }) => format)));
  }
});
