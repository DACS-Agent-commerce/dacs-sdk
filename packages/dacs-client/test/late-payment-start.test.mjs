// The seller starts again after each way a paid two-sided order can finish. Every start is a process of its own (helpers/late-start-seller.mjs).
import { twoSidedHostSource as hostSource } from '../../dacs-seller/test/helpers/two-sided-own-run.mjs';
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { serialize } from 'node:v8';
import { useTP2 } from './helpers/next-profile.mjs';

useTP2();
const { approved, digestOf, policy } = await import('./helpers/approved-policy.mjs');
const policyDigest = digestOf(policy);
approved.push(policyDigest);
const { answerOf, ask, askToEnd, assertLateDelivery, committedPurchase, loseReport, PAYMENTS, placeOf, savedReport } = await import('./helpers/paid-access-world.mjs');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
const { checkSellerStart } = await import('../../dacs-seller/src/dacs/seller-start.mjs');
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../../dacs-seller/src/dacs/seller-durable-state.mjs');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { wireOperationId } = await import('@kynesyslabs/dacs/wire');

// The payment evidence and the delivery evidence are each signed once. The wallet signs and sends the payment evidence only.
const ONE_ORDER = Object.freeze({ evidenceSigned: 2, walletSigned: 1, sent: 1, resent: 0, permits: 1, paymentEvidence: 1, deliverable: 1, deliveryEvidence: 1 });
const TWO_ORDERS = Object.freeze(Object.fromEntries(Object.entries(ONE_ORDER).map(([name, count]) => [name, 2 * count])));
const OPEN = { code: 'previous_purchase_open' };

/** Two paid two-sided orders whose reports never reached the seller, on the folders of that seller, which has stopped. */
async function paidOrders(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-late-start-'))), file = (name) => join(directory, name);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const directories = { data: file('data'), wallet: file('wallet') };
  for (const path of Object.values(directories)) mkdirSync(path, { mode: 0o700 });
  let railAuthority;
  const w = await committedPurchase(t, { agreementContext: AGREEMENT_CONTEXT_SOURCE, world: { checked: policy, paidHost: { hostSource,
    nativeOptions: { directories, vetMode: 'counterparty', policyDigest }, capabilities: (built) => { ({ railAuthority } = built); return { ...built, maxStartsPerHour: 8 }; } } } });
  const { b, p, minute } = w;
  await b.savedAsChecked(p);
  await loseReport(w, p, { approved: 1, paid: 2 });
  const first = { ...p, txHash: b.stored(p.id).state.protocol.transfer.txHash, report: savedReport(b) };
  const other = await w.purchaseAgain({ earlier: p });
  await b.savedAsChecked(other);
  await loseReport(w, other, { approved: 3, paid: 4, earlier: p });
  const second = { ...other, report: savedReport(b) };
  for (const { id } of [first, second]) assert.equal(b.stored(id).terms.protocol.partyCheck, 'two-sided');
  assert.deepEqual([b.native.counts.walletSignatures, b.native.counts.walletBroadcasts, b.native.grantedReceipts()], [0, 0, 0]);
  await b.native.host().close();
  const { terms } = b.stored(p.id), sourceBinding = { network: terms.network, chainIdentity: terms.domain.chainIdentity, transportBinding: terms.protocol.transportBinding };
  writeFileSync(file('chain'), serialize(b.native.retain()));
  writeFileSync(file('events'), '');

  // Starts the seller in a new process at minute `at`: its steps, or `refused` with the code it could not start with.
  const start = async (at) => {
    minute(at);
    writeFileSync(file('start'), serialize({ now: b.now(), policyDigest, railAuthority, sourceBinding }));
    const child = fork(new URL('./helpers/late-start-seller.mjs', import.meta.url), [directory], { execArgv: [] });
    t.after(() => { child.kill('SIGKILL'); });
    const exit = once(child, 'exit'), reply = () => Promise.race([once(child, 'message').then(([value]) => value), exit.then((end) => ({ end }))]);
    const { url, refused, message, end } = await reply();
    if (url === undefined) { await exit; return { refused: refused ?? String(end), message }; }
    b.native.host = () => ({ url });
    const step = async (name, value) => { const done = reply(); child.send({ step: name, value }); assert.deepEqual(await done, { done: name }); };
    return { step, minute: async (next) => { minute(next); await step('clock', b.now()); }, killed: async () => assert.deepEqual(await exit, [null, 'SIGKILL']),
      close: async () => { child.send({ step: 'close' }); assert.deepEqual(await exit, [0, null]); } };
  };
  const started = async (at) => { const seller = await start(at); assert.equal(seller.refused, undefined, seller.message); return seller; };
  const operation = join(directories.data, 'wire-journal', 'o-' + wireOperationId({ seller: b.native.listing.seller.identity.presentedBy, jobId: p.jobId, path: PAYMENTS }));
  // How each wire attempt of the first order's payment ended, 'open' without an end, and the kept answer or null.
  const journal = () => {
    const names = readdirSync(join(directories.data, 'wire-journal')).map((name) => join(directories.data, 'wire-journal', name)), ends = [];
    for (let n = 0; names.includes(`${operation}-${n}`); n++) ends.push(names.includes(`${operation}-${n}.end`) ? JSON.parse(readFileSync(`${operation}-${n}.end`, 'utf8')).outcome?.status ?? null : 'open');
    return { ends, answer: names.includes(operation + '.done') ? JSON.parse(Buffer.from(JSON.parse(readFileSync(operation + '.done', 'utf8')).outcome.textBytes, 'base64url').toString('utf8')) : null };
  };
  // What every process since the payment signed, sent, wrote on the chain and permitted.
  const effects = () => {
    const events = readFileSync(file('events'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)), counts = events.flatMap((event) => event.counts ?? []);
    const sum = (name) => counts.reduce((total, count) => total + count[name], 0), wrote = (kind) => events.filter(({ write }) => write?.startsWith(`dacs4:${kind}:`)).length;
    const { permits } = JSON.parse(readFileSync(join(directories.data, 'seller/sdk-receipts/seller-receipts.json'), 'utf8'));
    return { evidenceSigned: sum('evidenceSigned'), walletSigned: sum('walletSigned'), sent: sum('sent'), resent: sum('resent'), permits: Object.keys(permits).length,
      paymentEvidence: wrote('payment'), deliverable: wrote('deliverable'), deliveryEvidence: wrote('evidence') };
  };
  return { ...w, first, second, directory, data: directories.data, start, started, journal, effects, operation };
}

/** The seller retires the finished first order an hour after its last request and stops. */
async function retire({ b, first, effects }, seller) {
  assert.equal(placeOf(b, first.jobId).retired, 0);
  await seller.minute(95);
  await seller.step('sweep');
  assert.deepEqual(placeOf(b, first.jobId), { units: 'released', retired: 1, details: true });
  await seller.close();
  assert.deepEqual(effects(), ONE_ORDER, 'the finished order');
}

/** The stores of the retired order start a new process, which serves the second order and answers the first one as before. */
async function startAgain(w, answer) {
  const { b, first, second } = w, seller = await w.started(96), again = await ask(b, first.report);
  assertLateDelivery(again);
  assert.deepEqual(plain(answerOf(again)), plain(answer), 'the finished order\'s answer');
  assertLateDelivery(await askToEnd(b, second.report));
  await seller.close();
  assert.deepEqual(w.effects(), TWO_ORDERS, 'nothing more for the finished order');
}
// The kept answer holds its signed CREATE as an object. A sent one holds it as text and may add the public CREATEs.
function plain(answer) {
  const { signedProjection } = answer, same = { ...answer, signedProjection: typeof signedProjection === 'string' ? JSON.parse(signedProjection) : signedProjection };
  delete same.publicSignedCreates;
  return same;
}

/** A copy of the stopped seller's folder after `change(copy)`, for the start check alone. */
function changedStore(t, w, change) {
  const root = mkdtempSync(join(w.directory, 'copy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(w.data, root, { recursive: true });
  const record = (suffix) => w.operation.replace(w.data, root) + suffix;
  change?.({ root, record,
    edit: (suffix, act, to = suffix) => { const row = JSON.parse(readFileSync(record(suffix), 'utf8')); act(row); writeFileSync(record(to), canonicalize(row)); },
    // The seller's own key signs the changed session again, so only the changed fact can stop the start.
    session: (act) => {
      const db = new DatabaseSync(join(root, 'seller/seller-state.sqlite'));
      try {
        const { payload } = JSON.parse(db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(w.first.jobId).value);
        act(payload.body.session);
        const signature = Buffer.from(w.b.native.sellerKey.signBytes(Buffer.from(SELLER_STATE_SIGNING_DOMAIN + canonicalize(payload)))).toString('base64url');
        db.prepare('UPDATE seller_jobs SET value = ? WHERE job = ?').run(JSON.stringify({ payload, signature }), w.first.jobId);
      } finally { db.close(); }
    } });
  return root;
}
// The own pass finishes an order through a new wire attempt, which keeps its answer. Without that attempt, what stays is what the
// program wrote before it: the ended first attempt and every payment record, with no late report.
function assertStartsWithoutAnswer(t, w) {
  const root = changedStore(t, w, ({ record }) => { for (const suffix of ['.done', '-1', '-1.end']) rmSync(record(suffix)); });
  assert.deepEqual(checkSellerStart(root), new Set());
}

test('the seller starts again after a late report alone finished an order', async (t) => {
  const w = await paidOrders(t), { b, first } = w, seller = await w.started(31);
  const answer = await askToEnd(b, first.report);
  assertLateDelivery(answer);
  assert.deepEqual(w.journal(), { ends: [], answer: null });
  await retire(w, seller);
  await startAgain(w, answerOf(answer));
});

test('the seller starts again after a late report finished an order whose first report ended in progress, and only with every record', async (t) => {
  const w = await paidOrders(t), { b, first } = w, seller = await w.started(5);
  await seller.step('hide', { txHash: first.txHash });
  assert.equal(answerOf(await ask(b, first.report)).delivery, undefined);
  await seller.step('hide', null);
  assert.deepEqual(w.journal(), { ends: [null], answer: null });
  await seller.minute(31);
  const answer = await askToEnd(b, first.report);
  assertLateDelivery(answer);
  assert.deepEqual(w.journal(), { ends: [null], answer: null });
  await retire(w, seller);
  await startAgain(w, answerOf(answer));
  assert.deepEqual(checkSellerStart(changedStore(t, w)), new Set());
  for (const [label, change] of [
    ['the attempt has no end', ({ record }) => rmSync(record('-0.end'))],
    ['the end has an outcome and no answer is kept', ({ edit }) => edit('-0.end', (end) => { end.outcome = { status: 200, textBytes: Buffer.from('{}').toString('base64url') }; })],
    ['an end belongs to no attempt', ({ edit }) => edit('-0.end', (end) => { end.attempt = 1; }, '-1.end')],
    ['the attempt names another operation', ({ edit }) => edit('-0', (attempt) => { attempt.operationId = sha256Hex('another'); })],
    ['the payment evidence receipt is missing', ({ session }) => session((saved) => { delete saved.nativeEvidenceWork.nativeReceipt; })],
    ['the delivery evidence receipt is missing', ({ session }) => session((saved) => { delete saved.deliveryEvidenceWork.receipt; })],
    ['the permit is missing', ({ root }) => {
      const path = join(root, 'seller/sdk-receipts/seller-receipts.json'), receipts = JSON.parse(readFileSync(path, 'utf8'));
      for (const id of Object.keys(receipts.permits)) delete receipts.permits[id];
      writeFileSync(path, JSON.stringify(receipts));
    }],
    ['the session names another transaction', ({ session }) => session((saved) => { saved.nativeEvidenceWork.txHash = sha256Hex('another'); })],
  ]) await t.test(`no start when ${label}`, (t) => { assert.throws(() => checkSellerStart(changedStore(t, w, change)), OPEN); });
  // The signed copy itself starts, so the refusals above come from the changed facts.
  assert.deepEqual(checkSellerStart(changedStore(t, w, ({ session }) => session(() => {}))), new Set());
});

test('the seller starts again after its own pass finished an order whose report ended in progress', async (t) => {
  const w = await paidOrders(t), { b, first } = w, seller = await w.started(5);
  await seller.step('hide', { txHash: first.txHash, jobId: first.jobId, afterWork: true });
  assert.equal(answerOf(await ask(b, first.report)).status, 'held');
  await seller.step('hide', null);
  assert.deepEqual(w.journal(), { ends: [null], answer: null });
  await seller.minute(7);
  await seller.step('pass');
  const { ends, answer } = w.journal();
  assert.deepEqual([ends, answer.delivery.status], [[null, 200], 'delivered']);
  await retire(w, seller);
  await startAgain(w, answer);
  assertStartsWithoutAnswer(t, w);
});

test('the seller starts again after a new process finished an order whose seller was killed during the report', async (t) => {
  const w = await paidOrders(t), { b, first } = w, killed = await w.started(5);
  await killed.step('hide', { txHash: first.txHash, jobId: first.jobId, afterWork: true, kill: true });
  await assert.rejects(ask(b, first.report));
  await killed.killed();
  assert.deepEqual(w.journal(), { ends: ['open'], answer: null });
  // The lease of an open attempt is five minutes.
  const seller = await w.started(11), { ends, answer } = w.journal();
  assert.deepEqual([ends, answer.delivery.status], [[null, 200], 'delivered']);
  await retire(w, seller);
  await startAgain(w, answer);
  assertStartsWithoutAnswer(t, w);
});
