// What a buyer gets from `dacs-seller start` while an open sign line whose key was asked holds the wallet's account number, and once the
// chain has proven that line over. A child process (asked-line-host-child.mjs) runs the host with the real capability factory and is killed
// between the wallet's key and the first saved row of the second order's commitment; this process starts the host again over the same
// files and chain, whose last block a test moves. The purchase world's stand-ins are the ones cli-start-purchase-world.mjs lists.
import { onPackagedDeployment } from './helpers/order-deployment.mjs';
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

// Registered before the composition module is first imported.
installFactoryStandIns();

const { buyerDriver, purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { ARTIFACT_JOURNAL, T0, jsonResponse, ok, runWalletChild } = await import('./helpers/seller-node-wallet-world.mjs');
const { toldLines, windowNetworkInfo } = await import('./helpers/asked-line-world.mjs');
const { hostBuyer } = await import('./helpers/host-context-client.mjs');
const { fetchAsHost } = await import('./helpers/listener-host.mjs');
const { buyer: buyerKey } = await import('./helpers/protocol-fixture.mjs');
const { canonicalize, compositeVerificationAddress } = await import('@kynesyslabs/dacs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { SELLER_ANSWER_CLASS, classifySellerAnswer } = await import('../../dacs-client/src/dacs/seller-response-class.mjs');
const { isFinalPaymentAnswer } = await import('../src/dacs/seller-agent.mjs');
const { brief } = await import('./helpers/claim-moments.mjs');
const { pollOnDecision, withoutDiskWaits } = await import('./helpers/without-waits.mjs');
const { SELLER_APPROVAL_LEDGER_FILE } = await import('../src/cli/config.mjs');
const { deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');

const CHILD = new URL('./helpers/asked-line-host-child.mjs', import.meta.url);
const HOST_TEST_TIMEOUT_MS = 300_000;
// The scripted node is at block 1 when the key is asked, so block 12 closes the line and block 28 proves it over.
const CLOSES_AT = 12, OVER_AT = 28;
// How far a test moves the host's wall clock to pass the 300,000 ms lease of the order's last commitment attempt.
const WIRE_LEASE_LAPSE_MS = 300_001;
// How many attempts of one order may end without an outcome.
const ATTEMPT_LIMIT = 16;
const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1', ASKED_FORMAT = 'dacs-node2-seller-policy-wallet-asked/v1';
const kindOf = (tx) => tx.content.data[1].metadata.artifactKind;

function scriptHead(node, chain, windowed) {
  const { intercept } = node;
  node.intercept = async (row) => {
    const message = row.body?.params?.[0]?.message;
    if (windowed && message === 'getNetworkInfo') return jsonResponse(ok(windowNetworkInfo()));
    if (message === 'getLastBlockNumber') return jsonResponse(ok(chain.head));
    return intercept(row);
  };
}

// The host started again after the kill: `orders` as the child's buyer held them, `chain.head` the node's last block, `line()` the
// killed write's sign line, `sent()` the artifact kinds of the writes sent since the start and `newJobId()` an id no order has.
async function restartedHost(t, windowed = false) {
  // The killed process and the next start use the same node: its endpoint is part of the binding that the first one saved.
  const deployment = windowed ? windowDeployment(t) : null, created = await purchaseWorld(t, { keepChain: true, deployment });
  const exited = await runWalletChild('the second order\'s commitment', null, null, { child: { url: CHILD, args: [created.dataDirectory, ...(windowed ? ['window'] : [])] } });
  assert.equal(exited.signal, 'SIGKILL', `the child was killed at its cut\n${exited.stderr}`);
  const orders = JSON.parse(readFileSync(join(dirname(created.dataDirectory), 'orders.json'), 'utf8'));
  const world = await purchaseWorld(t, { dataDirectory: created.dataDirectory, stewardTag: 'TEST asked line',
    deployment }), chain = { head: 1 }, { node } = world, before = node.broadcasts.length;
  scriptHead(node, chain, windowed);
  const [open] = world.ledger().rows.filter((row) => row.signAuthorized && row.outcome === null);
  assert.deepEqual([open.jobId, open.artifactKind, open.walletAsked, open.referenceBlock], [orders.agreed.jobId, 'FinalityCommitmentRecord', true, 1], 'the kill left the commitment\'s line open');
  const started = await world.start(), { buyer } = started;
  for (const order of Object.values(orders)) assert.equal(buyer.newJobId(), order.jobId);
  return { world, chain, orders, started, buyer, newJobId: buyer.newJobId, sent: () => node.broadcasts.slice(before).map(kindOf),
    line: () => world.ledger().rows.find((row) => row.reservationId === open.reservationId) };
}

test('while the line holds the number, an agreed order gets no commitment and an order committed before is held after its payment; once the line has ended both go through with one payment each', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  const told = toldLines(t), { world, chain, orders, started, buyer, sent, line } = await restartedHost(t, true);
  const committed = buyer.adopt(orders.committed), { agreed } = orders;
  // The buyer once the lease has lapsed: it reads the seller's endpoint proof again and goes on with both orders.
  const later = async () => {
    world.wall.offsetMs += WIRE_LEASE_LAPSE_MS;
    const again = await buyerDriver(world, started);
    for (const order of [committed, agreed]) { assert.equal(again.newJobId(), order.jobId); again.adopt(order); }
    return again;
  };
  assert.equal((await buyer.pay(committed.jobId)).body.status, 'held', 'the paid order waits for its payment evidence');
  for (const head of [1, CLOSES_AT, OVER_AT - 1]) {
    chain.head = head;
    const again = await later(), refused = await again.commit(agreed.jobId);
    assert.deepEqual([refused.status, refused.body.error], [503, 'operation_uncertain'], JSON.stringify(refused.body));
    assert.equal((await again.pay(committed.jobId, { txHash: committed.txHash })).body.status, 'held');
  }
  assert.deepEqual([line().outcome, world.signatures.length, sent()], [null, 0, []], 'the line is open, nothing is signed or sent');
  chain.head = OVER_AT;
  const last = await later();
  assert.equal((await last.commit(agreed.jobId)).body.status, 'committed', 'the order\'s own commitment, approved again');
  assert.deepEqual([line().outcome, told().map(({ state, reason }) => [state, reason])], ['released', [['open', 'wallet-asked'], ['ended', 'never-executed']]]);
  assert.deepEqual(sent(), ['FinalityCommitmentRecord']);
  assert.equal((await last.pay(committed.jobId, { txHash: committed.txHash })).body.status, 'payment-evidenced', 'the same transfer is evidenced, no second one is asked for');
  assert.equal((await last.pay(agreed.jobId)).body.status, 'payment-evidenced');
  assert.equal(new Set(world.signatures).size, world.signatures.length, 'each write has a number of its own');
  await started.close();
});

test('a paid order whose Deliverable needs the number of an open asked line has its delivery answered `held` in more claims than there are attempts, uses none of them up, and is delivered once after the line has ended', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  await withoutDiskWaits(t); // Everything here runs in this process, and nothing stops it.
  const told = toldLines(t), world = await purchaseWorld(t, { deployment: windowDeployment(t) });
  pollOnDecision(t, world);
  const chain = { head: 1 }, { node } = world, started = await world.start();
  scriptHead(node, chain, true);
  const order = await started.buyer.agree(started.buyer.newJobId()), { jobId } = order;
  assert.equal((await started.buyer.commit(jobId)).body.status, 'committed');
  // The payment evidence takes the wallet's next number. An earlier process left the line of another order's commitment on the one after it.
  const number = node.nonce + 2, reservationId = randomUUID(), { requestBytes: own, totalOs, recordedAt } = world.ledger().lines.findLast((line) => line.format === SIGN_FORMAT);
  const request = JSON.parse(own);
  Object.assign(request.content, { jobId: started.buyer.newJobId(), nonce: number });
  const requestBytes = JSON.stringify(request), approvalHash = sha256Hex(requestBytes);
  appendFileSync(join(world.dataDirectory, SELLER_APPROVAL_LEDGER_FILE), [{ format: SIGN_FORMAT, reservationId, approvalHash, requestBytes, totalOs, recordedAt, operationId: 'TEST-another-order' },
    { format: ASKED_FORMAT, reservationId, approvalHash, recordedAt, nonce: number, referenceBlock: 1 }].map((line) => `${JSON.stringify(line)}\n`).join(''));
  assert.equal(world.ledger().rows.at(-1).walletAsked, true);
  const claim = async (head) => {
    chain.head = head;
    world.wall.offsetMs += WIRE_LEASE_LAPSE_MS;
    const buyer = await buyerDriver(world, started), job = buyer.adopt(order), answer = await buyer.pay(jobId, { txHash: order.txHash ?? null });
    order.txHash = job.txHash;
    return answer;
  };
  const wireJournal = openWireRequestJournal(join(world.dataDirectory, 'wire-journal'), { leaseMs: WIRE_LEASE_LAPSE_MS - 1, clock: () => T0 + world.wall.offsetMs });
  const spent = () => inspectWireOperation(wireJournal, { seller: world.signer.claim, jobId, path: PATHS.payments }).superseded;
  for (let claims = 1; claims <= ATTEMPT_LIMIT + 1; claims += 1) {
    const held = await claim(claims < ATTEMPT_LIMIT ? 1 : claims === ATTEMPT_LIMIT ? CLOSES_AT : OVER_AT - 1);
    assert.deepEqual([held.status, held.body.status, held.body.delivery?.status, spent()], [200, 'payment-evidenced', 'held', 0], `claim ${claims}: ${brief(held)}`);
  }
  assert.equal(node.broadcasts.filter((tx) => kindOf(tx) === 'Deliverable').length, 0, 'nothing is sent for the Deliverable while the line is open');
  const delivered = await claim(OVER_AT);
  assert.deepEqual([delivered.status, delivered.body.status, delivered.body.delivery?.status], [200, 'payment-evidenced', 'delivery-ready'], brief(delivered));
  assert.deepEqual(told().map((line) => [line.reservationId, line.state, line.reason]).at(-1), [reservationId, 'ended', 'never-executed']);
  assert.deepEqual(node.broadcasts.filter((tx) => tx.content.data[1].metadata.logicalAddress === deliverableAddress(jobId)).map((tx) => tx.content.nonce), [number], 'one Deliverable, on the freed number');
  assert.equal(new Set(world.signatures).size, world.signatures.length, 'each write has a number of its own');
  await started.close();
});

test('once the line has ended, a new purchase is agreed, committed and paid', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  const { world, chain, orders, started, buyer, newJobId, sent, line } = await restartedHost(t, true), committed = buyer.adopt(orders.committed);
  chain.head = CLOSES_AT;
  const waiting = await buyer.pay(committed.jobId);
  assert.equal(waiting.body.status, 'held', JSON.stringify(waiting));
  chain.head = OVER_AT;
  assert.equal((await buyer.pay(committed.jobId, { txHash: committed.txHash })).body.status, 'payment-evidenced');
  assert.equal(line().outcome, 'released');
  const before = sent().length, next = await buyer.agree(newJobId()), made = await buyer.commit(next.jobId);
  assert.equal(made.body.status, 'committed', JSON.stringify(made));
  assert.deepEqual(sent().slice(before).filter((kind) => kind === 'FinalityCommitmentRecord'), ['FinalityCommitmentRecord'], 'its one commitment');
  assert.equal((await buyer.pay(next.jobId)).body.status, 'payment-evidenced');
  assert.equal(new Set(world.signatures).size, world.signatures.length, 'each write has a number of its own');
  await started.close();
});

test('a new purchase that needs the number the line holds is refused at its first request: nothing is signed or sent, and it gets no Agreement, no commitment and no payment request', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  const { world, started, buyer, newJobId, sent, line } = await restartedHost(t), jobId = newJobId();
  await assert.rejects(buyer.agree(jobId), /the context request was refused: 503 .*operation_uncertain/);
  assert.deepEqual([line().outcome, world.signatures.length, sent()], [null, 0, []]);
  const asked = world.ledger().lines.flatMap(({ requestBytes, decision, policyReason }) => { const { jobId: order, artifactKind } = requestBytes ? JSON.parse(requestBytes).content : {}; return order === jobId ? [[artifactKind, decision, policyReason]] : []; });
  assert.deepEqual(asked, [['CompositeVerificationRecord', 'rejected', 'sign-authorization-open']], 'the one write it needed first was refused for the number');
  await started.close();
});

// The state of `jobId`'s context admission row, read through a separate read-only handle.
const admissionState = (world, jobId) => {
  const db = new Database(join(world.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try { return db.prepare('SELECT state FROM kit_context_admissions WHERE jobId = ?').get(jobId)?.state ?? null; } finally { db.close(); }
};
const readyOf = async (world, { host }) => {
  const answer = await fetchAsHost({ authority: new URL(world.listing.seller.publicEndpoint).host })(`${host.url}/ready`);
  return [answer.status, JSON.parse(await answer.text()).causes];
};
const clientOf = (world, { host }) => hostBuyer(host, world.listing, { buyer: buyerKey, seller: world.signer, clock: () => T0 + world.wall.offsetMs });
// A new purchase refused for the held number: its job and the challenge its presentation answered.
async function refusedPurchase(world, started, jobId) {
  const client = await clientOf(world, started);
  const issued = await client.challenge(jobId), answer = await client.context(jobId, issued.body.sessionNonce);
  assert.deepEqual([answer.status, answer.signed, answer.body.error], [503, true, 'operation_uncertain'], answer.text);
  return { jobId, nonce: issued.body.sessionNonce };
}
// The refused order asked again: a new challenge and the same presentation each get one signed refusal, which the buyer's client takes as
// the end of that order and the start of a new one.
async function assertClosedForItsBuyer(world, started, { jobId, nonce }) {
  const client = await clientOf(world, started);
  for (const [path, answer, code] of [[PATHS.contextChallenge, await client.challenge(jobId), 'context_job_closed'], [PATHS.context, await client.context(jobId, nonce), 'context_admission_closed']]) {
    assert.deepEqual([answer.status, answer.signed, answer.body.error], [409, true, code], answer.text);
    await client.verify(answer);
    const context = { path, dispatched: true, continuation: false, newPurchase: true };
    assert.equal(classifySellerAnswer({ status: answer.status, signed: true, body: answer.body }, context).answerClass, SELLER_ANSWER_CLASS.FAILED_BOOTSTRAP);
  }
}
// A new purchase through to its delivery: the seller's writes for it, in order, with one payment and one settlement evidence.
async function deliveredPurchase(world, driver, jobId) {
  const before = world.node.broadcasts.length, sent = () => world.node.broadcasts.slice(before).filter((tx) => kindOf(tx) !== undefined).map(kindOf);
  await driver.agree(jobId);
  const committed = await driver.commit(jobId);
  assert.equal(committed.body.status, 'committed', JSON.stringify(committed));
  const paid = await driver.pay(jobId);
  assert.equal(paid.body.status, 'payment-evidenced', JSON.stringify(paid));
  assert.equal(isFinalPaymentAnswer(paid.body), true, `the order is delivered: ${JSON.stringify(paid.body)}`);
  assert.deepEqual(sent(), ['CompositeVerificationRecord', 'CompositeVerificationRecord', 'FinalityCommitmentRecord', 'SettlementEvidence', 'Deliverable']);
}

test('a purchase refused while the line holds the number is closed at once and holds back no other order: once the number is free the next purchase is delivered with one payment, and the refused order gets a signed, final refusal', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  const { world, chain, started, buyer: driver, newJobId, sent, line } = await restartedHost(t, true), refused = await refusedPurchase(world, started, newJobId());
  assert.equal(admissionState(world, refused.jobId), 'aborted', 'its own journals prove that nothing was signed or saved for it');
  assert.deepEqual(await readyOf(world, started), [200, []]);
  await assertClosedForItsBuyer(world, started, refused);
  const record = { logicalAddress: compositeVerificationAddress(refused.jobId, buyerKey.claim), artifactKind: 'CompositeVerificationRecord' };
  await assert.rejects(started.walletSession.artifactAnchor.readRetained(record), { code: 'buyer_access_closed' }, 'a read of its records for a buyer is refused');
  chain.head = CLOSES_AT;
  const second = await refusedPurchase(world, started, newJobId());
  assert.deepEqual([admissionState(world, second.jobId), await readyOf(world, started)], ['aborted', [200, []]], 'the next one asked too early is refused for the number again, not for the first');
  assert.deepEqual([line().outcome, world.signatures.length, sent()], [null, 0, []], 'the line still holds the number, and nothing was signed or sent');
  chain.head = OVER_AT;
  await deliveredPurchase(world, driver, newJobId());
  assert.equal(line().outcome, 'released');
  await assertClosedForItsBuyer(world, started, refused);
  await started.close();
});

test('after a restart that follows the refusal, the refused order stays closed and the next purchase is delivered with one payment', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  const { world, chain, orders, started, newJobId } = await restartedHost(t, true), refused = await refusedPurchase(world, started, newJobId());
  await started.close();
  chain.head = CLOSES_AT;
  const again = await world.start(), driver = again.buyer;
  assert.deepEqual([admissionState(world, refused.jobId), await readyOf(world, again)], ['aborted', [200, []]]);
  chain.head = OVER_AT;
  await assertClosedForItsBuyer(world, again, refused);
  for (let made = 0; made < Object.keys(orders).length + 1; made++) driver.newJobId();
  await deliveredPurchase(world, driver, driver.newJobId());
  await again.close();
});

test('a refused order whose own record cannot be read keeps its row and holds back no other order, and the next start closes that row by the same proof', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  const { world, chain, started, buyer: driver, newJobId, sent } = await restartedHost(t, true), jobId = newJobId();
  // Another holder of the lock on the order's buyer Vet record: the host cannot read that one record.
  const { network, chainIdentity } = started.binding, held = openDurableWalletJournal({ path: join(world.dataDirectory, ARTIFACT_JOURNAL), mode: 'open' });
  t.after(() => held.close());
  const key = `demo/artifact/${sha256Hex(canonicalize([network, chainIdentity, world.signer.claim, compositeVerificationAddress(jobId, buyerKey.claim)]))}`;
  let release;
  const locked = new Promise((resolve) => { release = resolve; }), holding = held.withWalletLock(key, () => locked);
  const refused = await refusedPurchase(world, started, jobId);
  assert.deepEqual([admissionState(world, jobId), await readyOf(world, started)], ['compensating', [200, []]], 'its row stays, and holds back only its own order');
  await assertClosedForItsBuyer(world, started, refused);
  chain.head = CLOSES_AT;
  const second = await refusedPurchase(world, started, newJobId());
  assert.deepEqual([admissionState(world, second.jobId), sent()], ['aborted', []], 'another refused order, whose records are read, is closed beside it');
  chain.head = OVER_AT;
  await deliveredPurchase(world, driver, newJobId());
  assert.equal(admissionState(world, jobId), 'compensating', 'no other order and no freed number ends it');
  await started.close();
  release();
  await holding;
  const again = await world.start();
  assert.deepEqual([admissionState(world, jobId), await readyOf(world, again)], ['aborted', [200, []]], 'the next start reads the record and ends the row');
  await assertClosedForItsBuyer(world, again, refused);
  await again.close();
});

test('on the old build a purchase still waits for the asked number without signing or sending', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  const told = toldLines(t);
  const { world, chain, started, buyer, newJobId, sent, line } = await restartedHost(t, false);
  chain.head = OVER_AT;
  await assert.rejects(buyer.agree(newJobId()), /the context request was refused: 503 .*operation_uncertain/);
  assert.equal(told()[0].reason, 'wallet-asked');
  assert.match(told()[0].says, /only a person can close it/);
  assert.deepEqual([line().outcome, world.signatures.length, sent()], [null, 0, []]);
  await started.close();
});

test('a seller on the packaged build refuses the first challenge unsigned, even when the node claims a bounded version', { timeout: HOST_TEST_TIMEOUT_MS }, async t => {
  const world = await purchaseWorld(t);
  const started = await onPackagedDeployment(world.start);
  scriptHead(world.node, { head: OVER_AT }, true);
  const post = fetchAsHost({ authority: new URL(world.listing.seller.publicEndpoint).host });
  const unsigned = await post(started.host.url + PATHS.contextChallenge, { method: 'POST' });
  assert.equal(unsigned.status, 503);
  assert.match((await unsigned.json()).message, /no proven execution window/);
  const unread = await post(started.host.url + PATHS.contextChallenge, {
    method: 'POST', headers: { connection: 'keep-alive', 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(unread.status, 503);
  assert.equal(unread.headers.get('connection'), 'close');
  assert.equal((await unread.json()).error, 'seller_not_ready');
  const client = await clientOf(world, started), jobId = started.buyer.newJobId();
  const answer = await client.challenge(jobId);
  assert.deepEqual([answer.status, answer.body.error, answer.signed], [503, 'seller_not_ready', false]);
  assert.match(answer.body.message, /no proven execution window/);
  assert.deepEqual(await readyOf(world, started), [503, ['execution_window_unproven']]);
  assert.equal(admissionState(world, jobId), null);
  assert.deepEqual([world.signatures.length, world.node.broadcasts.length, world.manual.asked.length], [0, 0, 0]);
  await started.close();
});

test('on reopening the old crash state the committed payment remains held and the seller issues no new challenge', { timeout: HOST_TEST_TIMEOUT_MS }, async t => {
  const told = toldLines(t);
  const { world, chain, orders, started, buyer, newJobId, sent, line } = await onPackagedDeployment(restartedHost, t, false);
  const committed = buyer.adopt(orders.committed);
  assert.equal((await buyer.pay(committed.jobId)).body.status, 'held');
  chain.head = OVER_AT;
  assert.equal((await buyer.pay(committed.jobId, { txHash: committed.txHash })).body.status, 'held');
  assert.equal(told()[0].reason, 'wallet-asked');
  const answer = await (await clientOf(world, started)).challenge(newJobId());
  assert.deepEqual([answer.status, answer.body.error, answer.signed], [503, 'seller_not_ready', false]);
  assert.deepEqual([line().outcome, world.signatures.length, sent()], [null, 0, []]);
  await started.close();
});
