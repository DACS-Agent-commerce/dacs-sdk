// What a buyer gets from `dacs-seller start` while an open sign line whose key was asked holds the wallet's account number, and once the
// chain has proven that line over. A child process (asked-line-host-child.mjs) runs the host with the real capability factory and is killed
// between the wallet's key and the first saved row of the second order's commitment; this process starts the host again over the same
// files and chain, whose last block a test moves. The purchase world's stand-ins are the ones cli-start-purchase-world.mjs lists.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

// Registered before the composition module is first imported.
installFactoryStandIns();

const { buyerDriver, purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { jsonResponse, ok, runWalletChild } = await import('./helpers/seller-node-wallet-world.mjs');
const { toldLines } = await import('./helpers/asked-line-world.mjs');

const CHILD = new URL('./helpers/asked-line-host-child.mjs', import.meta.url);
const HOST_TEST_TIMEOUT_MS = 300_000;
// The scripted node is at block 1 when the key is asked, so block 12 closes the line and block 28 proves it over.
const CLOSES_AT = 12, OVER_AT = 28;
// How far a test moves the host's wall clock to pass the 300,000 ms lease of the order's last commitment attempt.
const WIRE_LEASE_LAPSE_MS = 300_001;
const kindOf = (tx) => tx.content.data[1].metadata.artifactKind;

// The host started again after the kill: `orders` as the child's buyer held them, `chain.head` the node's last block, `line()` the
// killed write's sign line, `sent()` the artifact kinds of the writes sent since the start and `newJobId()` an id no order has.
async function restartedHost(t) {
  const created = await purchaseWorld(t, { keepChain: true });
  const exited = await runWalletChild('the second order\'s commitment', null, null, { child: { url: CHILD, args: [created.dataDirectory] } });
  assert.equal(exited.signal, 'SIGKILL', `the child was killed at its cut\n${exited.stderr}`);
  const orders = JSON.parse(readFileSync(join(dirname(created.dataDirectory), 'orders.json'), 'utf8'));
  const world = await purchaseWorld(t, { dataDirectory: created.dataDirectory, stewardTag: 'TEST asked line' }), chain = { head: 1 }, { node } = world, { intercept } = node, before = node.broadcasts.length;
  node.intercept = async (row) => (row.body?.params?.[0]?.message === 'getLastBlockNumber' ? jsonResponse(ok(chain.head)) : intercept(row));
  const [open] = world.ledger().rows.filter((row) => row.signAuthorized && row.outcome === null);
  assert.deepEqual([open.jobId, open.artifactKind, open.walletAsked, open.referenceBlock], [orders.agreed.jobId, 'FinalityCommitmentRecord', true, 1], 'the kill left the commitment\'s line open');
  const started = await world.start(), { buyer } = started;
  for (const order of Object.values(orders)) assert.equal(buyer.newJobId(), order.jobId);
  return { world, chain, orders, started, buyer, newJobId: buyer.newJobId, sent: () => node.broadcasts.slice(before).map(kindOf),
    line: () => world.ledger().rows.find((row) => row.reservationId === open.reservationId) };
}

test('while the line holds the number, an agreed order gets no commitment and an order committed before is held after its payment; once the line has ended both go through with one payment each', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  const told = toldLines(t), { world, chain, orders, started, buyer, sent, line } = await restartedHost(t);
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

test('once the line has ended, a new purchase is agreed, committed and paid', { timeout: HOST_TEST_TIMEOUT_MS }, async (t) => {
  const { world, chain, orders, started, buyer, newJobId, sent, line } = await restartedHost(t), committed = buyer.adopt(orders.committed);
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
