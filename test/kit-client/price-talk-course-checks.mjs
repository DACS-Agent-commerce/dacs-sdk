// What the plain run has to show at its end. Every check runs, also after a stop, so that a red run tells what both saved records and the
// node's own history hold. It reuses the course's own checks (price-talk-evidence.mjs) and only reads.
import assert from 'node:assert/strict';
import { cpSync, existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { ACTIONABLE, BLOCKS_PURCHASE } from '../../packages/dacs-client/src/purchases.mjs';
import { NO_RECEIPT_NOTICE, deliveredWithoutReceipt, purchaseDelivered } from '../../packages/dacs-client/src/dacs/purchase-protocol.mjs';
import { talkReport } from '../../packages/dacs-seller/src/cli/talk-approvals.mjs';
import { readTalkSnapshot } from '../../packages/dacs-seller/src/dacs/negotiation/store.mjs';
import { TEXT } from '../../scripts/testnet-buy/talk.mjs';
import { agreedPrice, checkAgreement, checkCommitmentPayload, checkDeliverablePayload, checkRecords, checkSettlementEvidencePayload, readTurn, writtenOnce } from './price-talk-evidence.mjs';
import { buyerTalk } from './price-talk-restart.mjs';
import { keepFile, keyLog, mark } from './price-talk-course-log.mjs';

const AMOUNT_OS = '2400000000';

export async function courseChecks({ world, stateDir, keystorePath, outcome, seen }) {
  const { exit, text, problem, left, extras = [] } = outcome, { node } = world, { history } = node.rc35, results = [];
  async function check(name, work) {
    try { results.push({ check: name, ok: true, found: await work() ?? null }); }
    catch (error) { results.push({ check: name, ok: false, error: String(error.message).slice(0, 600), at: error.stack?.match(/\/((?:test|packages|scripts|dist)\/[^)\s]+:\d+):\d+/)?.[1] }); }
  }
  // The buyer's order book and the seller's talk of this one run stay readable afterwards, outside out/. No wallet or key file is copied.
  await check('copies for a later look', () => {
    const to = new URL(`../../../.scratch/records-${Date.now()}/`, import.meta.url).pathname;
    for (const file of ['purchases.sqlite', 'purchases.sqlite-wal']) if (existsSync(join(stateDir, file))) cpSync(join(stateDir, file), join(to, 'buyer', file));
    const talks = join(world.dataDirectory, 'seller', 'negotiation');
    for (const entry of existsSync(talks) ? readdirSync(talks, { withFileTypes: true }) : []) if (entry.isDirectory()) cpSync(join(talks, entry.name), join(to, 'seller', entry.name), { recursive: true });
  });
  const query = (sql,...values) => { const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'), { readOnly: true }); try { return db.prepare(sql).all(...values); } finally { db.close(); } };
  const rows = existsSync(join(stateDir, 'purchases.sqlite')) ? query('SELECT id, status, terms, state, created_at, expires_at FROM operations ORDER BY created_at') : [];
  const operation = rows[0] && { id: rows[0].id, status: rows[0].status, terms: JSON.parse(rows[0].terms), state: JSON.parse(rows[0].state) };
  const jobId = operation?.terms.protocol.jobId, p = operation?.state.protocol;
  const own = jobId && buyerTalk(stateDir, jobId), root = join(world.dataDirectory, 'seller', 'negotiation'), name = sha256Hex('seller\0' + jobId);
  const theirs = jobId && existsSync(join(root, name, 'talk.json')) ? await readTalkSnapshot(root, name).catch((error) => ({ refused: error.message })) : null;
  const record = theirs?.record, writes = (event, kind) => history.filter((line) => line.event === event && (!kind || line.kind === kind));
  const payment = jobId && JSON.parse(query('SELECT payment FROM buyer_payments WHERE job_id = ?', jobId)[0]?.payment ?? 'null');

  // The facts, for a green and for a red run. No key, no token and no signed text is in them.
  const some = (saved, names) => saved && Object.fromEntries(names.filter((key) => saved[key] !== undefined).map((key) => [key, saved[key]]));
  const talkFacts = ['revision', 'lastClock', 'end', 'B', 'paused', 'stopped', 'stop', 'terminalCause', 'closedAt'];
  const life = (saved) => saved?.session && { status: saved.session.status, agreed: saved.session.agreed ?? null, turns: saved.transcript.length, failure: saved.failure ?? null, agreement: saved.agreement ? Object.keys(saved.agreement) : null, outbox: saved.outbox.map((item) => [item.packet.kind, item.state]) };
  await check('both saved records could be read', () => keepFile('facts.json', { exit, askedAgain: extras, problem: problem?.message ?? null, questionsThatNeverCame: left, approvalsGiven: seen, operations: rows.map(({ id, status, created_at, expires_at }) => ({ id, status, created_at, expires_at })),
    buyer: { stage: p?.stage ?? null, chainReadbackHeld: p?.chainReadbackHeld ?? null, talk: some(own?.talk, talkFacts), life: life(own?.life),
      payment: payment && { stage: payment.stage, holdOs: payment.holdOs, approvedAmountOs: payment.approvedAmountOs, signedHash: payment.signed?.txHash ?? null },
      delivery: p?.delivery ? { status: p.delivery.status, evidencePublication: p.delivery.evidencePublication, evidenceHold: p.delivery.evidenceHold ?? null, hasReport: Boolean(p.delivery.report), receiptState: p.delivery.anchorReceipt?.state } : null },
    seller: { talk: some(theirs?.talk, talkFacts), life: life(record), refused: theirs?.refused ?? null },
    node: { writes: history.filter((line) => line.event !== 'block'), blocks: writes('block').length, longestLateMs: Math.max(0, ...writes('block').map((line) => line.lateMs)) },
    paymentSignatures: world.nativeSignatures.length, signedTransactions: world.signedTransactions.map((tx) => [tx.content.type === 'native' ? 'payment' : tx.content.data[1].metadata.artifactKind, tx.hash]) }));

  await check('the command ended by itself with exit 0, after every expected question and no other', () => { assert.equal(problem, undefined, problem?.message); assert.deepEqual(left, []); assert.deepEqual(extras, []); assert.equal(exit, 0); });
  await check('question, offer, counter-offer, acceptance', () => {
    const turns = record.transcript.map((_, index) => readTurn(record, index));
    assert.deepEqual(turns.map(({ type, body }) => [type, body.price?.amount ?? null]), [['offer', '2.1'], ['counter', '2.4'], ['accept', null]]);
    // The wallet signs with the SDK's own key, which node:crypto never sees: both sides are counted from the key log.
    const keys = keyLog(), count = (domain) => ['wallet', 'seller'].map((role) => keys.filter((key) => key.role === role && key.domain === domain).length);
    assert.deepEqual({ turn: count('dacs-canonical-channel-message:v1:'), opening: count('dacs-x-rfq-open:v1:'), entry: count('dacs-x-rfq-entry:v1:'), agreement: count('dacs-payee-bound-agreement:v1:') },
      { turn: [2, 1], opening: [1, 1], entry: [0, 1], agreement: [1, 1] });
    assert.equal(keys.filter((key) => key.again).length, 0, 'signed twice');
    return turns.map(({ type, sender, body }) => ({ type, by: sender === record.session.buyer.primaryClaim ? 'buyer' : 'seller', price: body.price?.amount ?? null }));
  });
  const price = { amount: '2.4', currency: 'DEM', amountOs: AMOUNT_OS };
  await check('both signatures on the Agreement at the talked price', () => { assert.deepEqual(agreedPrice(world, record, '2.45'), price); checkAgreement(record, operation, price); return { signatures: record.agreement.finalized.signatures.length, price }; });
  await check('the checks of both sides', () => checkRecords(world, operation));
  await check('the commitment is saved', () => {
    const tx = writtenOnce(world, 'FinalityCommitmentRecord');
    checkCommitmentPayload(tx, { jobId, agreementHash: operation.terms.agreementHash, listingPin: record.session.listingPin, parties: [record.session.buyer.primaryClaim, record.session.seller.primaryClaim] });
    return tx.hash;
  });
  await check('one payment signature, one payment send, one executed payment of the talked price to the seller (node history)', () => {
    const sends = [...writes('broadcast', 'payment'), ...writes('sent-again', 'payment'), ...writes('broadcast-refused', 'payment')], done = writes('executed', 'payment');
    assert.deepEqual([world.nativeSignatures.length, sends.length, done.length], [1, 1, 1]);
    const [{ hash, amount, to, by, block }] = done;
    assert.deepEqual([hash, sends[0].hash, String(amount), to, by], [world.nativeSignatures[0], world.nativeSignatures[0], AMOUNT_OS, operation.terms.seller.payee, 'buyer']);
    assert.ok(text.includes('Payment: ' + hash));
    return { hash, amount, to, block };
  });
  await check('the payment record of the seller, one', () => {
    const tx = writtenOnce(world, 'SettlementEvidence');
    checkSettlementEvidencePayload(tx, { jobId, txHash: world.nativeSignatures[0], price });
    assert.equal(p.paymentEvidence.txHash, world.nativeSignatures[0]);
    assert.equal(p.paymentEvidence.anchorReceipt.transactionRef.value, tx.hash);
    return tx.hash;
  });
  await check('one delivery, read and verified by the buyer', () => {
    const tx = writtenOnce(world, 'Deliverable'), { listingId, version, contentHash: hash } = world.verification;
    checkDeliverablePayload(tx, { jobId, agreementHash: operation.terms.agreementHash, listingPin: { listingId, version, contentHash: hash }, producer: world.signer.claim });
    assert.equal(p.delivery.anchorReceipt.transactionRef.value, tx.hash);
    assert.equal(p.delivery.payloadHash, contentHash(tx.content.data[1].data));
    const reads = world.calls.filter((call) => call.method === 'GET' && call.path === '/storage-program/' + tx.content.to).length;
    assert.ok(reads > 0, 'the buyer never read the delivery from the chain');
    return { hash: tx.hash, buyerReads: reads, receipt: p.delivery.anchorReceipt.state };
  });
  // The stricter end: delivered, and either the seller's statement that it writes no receipt, with its notice on the screen, or a receipt.
  await check('delivered, and the screen says what is proven', () => {
    const delivered = purchaseDelivered(operation), sellerWritesNone = deliveredWithoutReceipt(operation);
    assert.equal(operation.status, 'settled_verified');
    assert.equal(delivered, true);
    assert.ok(text.includes(sellerWritesNone ? NO_RECEIPT_NOTICE : TEXT.delivered), 'the screen does not show the matching sentence');
    if (!sellerWritesNone) assert.ok(p.delivery.evidenceReceipt, 'neither a statement nor a receipt');
    return { stage: p.stage, delivered, sellerWritesNone };
  });
  await check('each approval was asked once', () => { assert.deepEqual(extras, []); assert.deepEqual(seen.filter((kind) => kind !== 'session'), ['agreement', 'purchase', 'transfer']); return { session: seen.filter((kind) => kind === 'session').length, agreement: 1, purchase: 1, transfer: 1 }; });
  await check('the wallet is free afterwards', async () => {
    assert.deepEqual([payment.stage, payment.holdOs, payment.approvedAmountOs, payment.signed.txHash], ['settled', '0', AMOUNT_OS, world.nativeSignatures[0]]);
    assert.equal(rows.length, 1);
    assert.equal(rows.filter((row) => ACTIONABLE.has(row.status) || BLOCKS_PURCHASE.includes(row.status)).length, 0);
    const { state, open, held } = await talkReport(world.dataDirectory, Date.now(), world.config);
    assert.deepEqual([state, open, held], ['ok', 0, 0]);
    return { beside: readdirSync(dirname(keystorePath)).filter((file) => file !== basename(keystorePath)) };
  });
  await check('nothing else was written', () => {
    const kinds = writes('executed').map(({ kind, by }) => `${by} ${kind}`).sort();
    assert.deepEqual([writes('dropped-by-block').length, writes('failed-in-block').length, writes('sent-again').length, writes('broadcast-refused').length], [0, 0, 0, 0]);
    return { executed: kinds, refusedChecks: writes('confirm').filter((line) => !line.valid).length };
  });
  keepFile('checks.json', results);
  mark('end checks done');
  const red = results.filter((result) => !result.ok);
  if (red.length) assert.fail('not shown: ' + red.map((result) => `${result.check} (${result.error.split('\n')[0]})`).join('; '));
}
