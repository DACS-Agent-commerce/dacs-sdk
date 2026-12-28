// The scripted purchase limits chain checks per direct request and compares the sequence of signed and sent numbers.
// Node reads and SQLite commit counts are diagnostics.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { channel } from 'node:diagnostics_channel';
import { DatabaseSync } from 'node:sqlite';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();

const { contentHash } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { protocolFixture, seller } = await import('./helpers/protocol-fixture.mjs');
const { pollOnDecision, withoutDiskWaits } = await import('./helpers/without-waits.mjs');
const { createNodeChainReaders } = await import('../src/devnet-demo/node-chain-readers.mjs');
const { createPaymentDispatch, PAYMENT_ANSWER_WAIT_MS, PAYMENT_IN_PROGRESS } = await import('../src/dacs/seller-payment-dispatch.mjs');
const { asOneRequest, identityForRequest, requestChainCheck } = await import('../src/dacs/request-chain-check.mjs');

const later = () => new Promise(resolve => setImmediate(resolve));

test('the work of one request sees one request object through its awaits, and work outside a request sees none', async () => {
  assert.equal(requestChainCheck(), undefined);
  const seen = await Promise.all([1, 2].map(() => asOneRequest(async () => {
    const first = requestChainCheck();
    await later();
    return [first, requestChainCheck()];
  })));
  for (const [first, second] of seen) assert.ok(first !== undefined && first === second);
  assert.notEqual(seen[0][0], seen[1][0], 'two requests at one time stay apart');
  assert.equal(requestChainCheck(), undefined);
});

for (const changed of [false, true]) test(`a payment report checks each read after its command is answered on ${changed ? 'a changed chain' : 'the same chain'}`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let chain = 'TEST-chain', asked = 0, resume, work, token;
  const wait = new Promise(resolve => { resume = resolve; });
  const observer = async () => { asked += 1; return chain; };
  const read = request => identityForRequest({ request, observer, connectionId: 'TEST-connection', expected: 'TEST-chain', observe: observer });
  const dispatch = createPaymentDispatch({ now: Date.now, stopped: () => false, trackWork: start => { work = start(); return work; },
    runRoute: async (answer, { request, onOpened, onReserved }) => {
      onOpened(request);
      onReserved(request);
      token = requestChainCheck();
      await read(token);
      await read(requestChainCheck());
      await wait;
      return [requestChainCheck(), await read(requestChainCheck()), await read(requestChainCheck()), await read(token)];
    },
    send: async (answer, status, value) => { answer.writeHead(status); answer.end(JSON.stringify(value)); } });
  const request = { jobId: 'TEST-job', expiresAt: Date.now() + 30_000 };
  const reply = asOneRequest(() => dispatch({ request, body: { txHash: '1'.repeat(64) }, onOpened: () => {} }));
  await later();
  assert.ok(token);
  assert.equal(asked, 1);
  t.mock.timers.tick(PAYMENT_ANSWER_WAIT_MS);
  assert.deepEqual(JSON.parse((await reply).text), PAYMENT_IN_PROGRESS);
  if (changed) chain = 'TEST-next-chain';
  resume();
  assert.deepEqual(await work, [undefined, chain, chain, chain]);
  assert.equal(asked, 4);
});

test('the observed identity is shared by one request, observer and connection for 60 seconds, and only while it is the expected one', async t => asOneRequest(async () => {
  let elapsed = 0, answer = 'TEST-chain', asked = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const request = requestChainCheck(), observer = () => {};
  const read = (changed = {}) => identityForRequest({ request, observer, connectionId: 'TEST-connection', expected: 'TEST-chain', observe: async () => { asked += 1; return answer; }, ...changed });
  const asks = async (expected, changed) => { const before = asked; assert.equal(await read(changed), answer); assert.equal(asked - before, expected); };
  answer = 'TEST-other-chain';
  await asks(1);
  answer = 'TEST-chain';
  await asks(1);
  await asks(0);
  for (const changed of [{ request: {} }, { observer: () => {} }, { request: undefined }, { connectionId: undefined }, { connectionId: 'TEST-next-connection' }]) await asks(1, changed);
  await asks(1);
  elapsed = 59_999;
  await asks(0);
  elapsed = 60_000;
  await asks(1);
  await assert.rejects(read({ request: {}, observe: async () => { throw new Error('TEST no answer'); } }), /TEST no answer/);
}));

test('a connection opened during an observation makes its own identity check', () => asOneRequest(async () => {
  let connectionId = 'TEST-first', finish, asked = 0;
  const observer = async () => {
    asked += 1;
    if (asked === 1) return new Promise(resolve => { finish = resolve; });
    return 'TEST-other-chain';
  };
  const read = () => identityForRequest({ request: requestChainCheck(), observer, connectionId, expected: 'TEST-chain', observe: observer });
  const first = read();
  connectionId = 'TEST-next';
  finish('TEST-chain');
  assert.equal(await first, 'TEST-chain');
  assert.equal(await read(), 'TEST-other-chain');
  assert.equal(asked, 2);
}));

test('each payment reading of an approval makes its own chain check, once for all its node reads', async () => {
  const { agreement } = await protocolFixture(), { jobId } = agreement, agreementHash = contentHash(agreement), txHash = 'a'.repeat(64), named = [];
  const transport = { chainReader: ({ chainCheck }) => ({ observeTransfer: async () => { named.push([chainCheck(), chainCheck()]); return { status: 'pending' }; } }) };
  const session = { jobId, agreement, agreementHash, commitment: { committedAt: 1 }, nativeEvidenceWork: { txHash, intake: { settlementIdentity: { txHash, blockNumber: 7 } } } };
  const readers = createNodeChainReaders({ claim: () => seller.claim, chain: () => ({ transport, clock: { now: () => 1 } }), sessionOf: () => session });
  await asOneRequest(async () => {
    for (let reading = 0; reading < 2; reading += 1) {
      await assert.rejects(readers.observePayment({ jobId, agreementHash, agreement, observedAt: 1 }, { timeoutMs: 10_000, maxBytes: 1024 }), { code: 'payment_unverified' });
    }
    assert.ok(!named.flat().includes(requestChainCheck()), 'no reading uses the request\'s check');
  });
  assert.equal(named.length, 2);
  for (const [first, second] of named) assert.ok(typeof first === 'object' && first === second);
  assert.notEqual(named[0][0], named[1][0], 'no reading uses an earlier one\'s check');
});

// Counts the commits of both SQLite drivers from here to the end of this file's process.
function countCommits() {
  const counted = { commits: 0 };
  for (const { prototype } of [DatabaseSync, Database]) {
    const { exec } = prototype;
    prototype.exec = function countedExec(sql) { if (/^\s*COMMIT/i.test(sql)) counted.commits += 1; return Reflect.apply(exec, this, [sql]); };
  }
  const { transaction } = Database.prototype;
  Database.prototype.transaction = function countedTransaction(work) {
    const database = this, made = Reflect.apply(transaction, this, [work]);
    const counting = run => function runCounted(...args) {
      const outermost = !database.inTransaction, value = Reflect.apply(run, this, args);
      if (outermost) counted.commits += 1;
      return value;
    };
    return Object.assign(counting(made), Object.fromEntries(['default', 'deferred', 'immediate', 'exclusive'].map(kind => [kind, counting(made[kind])])));
  };
  return counted;
}

const isChainCheck = ({ body }) => body?.params?.[0]?.message === 'getBlockByNumber' && body.params[0].data?.blockNumber === 0;
// Upper bounds for block-zero calls from the start to the finish of each measured request.
const MOST_CHECKS = { [DACS_SELLER_HTTP_PATHS.proposals]: 50, [DACS_SELLER_HTTP_PATHS.payments]: 125 };

test('a proposal and a payment request share their chain checks, and each signature has its own check directly before it', { timeout: 600_000 }, async t => {
  const counted = countCommits();
  await withoutDiskWaits(t);
  const signed = [], measured = [];
  let node = null;
  const world = await purchaseWorld(t, { onSigned: tx => {
    const { calls } = node;
    signed.push({ nonce: tx.content.nonce, since: calls.slice(calls.findLastIndex(isChainCheck) + 1).map(({ body }) => body?.params?.[0]?.message) });
  } });
  ({ node } = world);
  pollOnDecision(t, world);
  const started = await world.start(), requests = channel('http.server.request.start');
  const start = ({ request, response }) => {
    if (!Object.hasOwn(MOST_CHECKS, request.url)) return;
    const from = node.calls.length, before = counted.commits;
    response.once('finish', () => {
      const calls = node.calls.slice(from);
      measured.push({ path: request.url, reads: calls.length, chainChecks: calls.filter(isChainCheck).length, commits: counted.commits - before });
    });
  };
  requests.subscribe(start);
  t.after(() => requests.unsubscribe(start));
  const { jobId } = await started.buyer.agree(started.buyer.newJobId());
  assert.equal((await started.buyer.commit(jobId)).body.status, 'committed');
  assert.equal((await started.buyer.pay(jobId)).body.status, 'payment-evidenced');

  assert.deepEqual(measured.map(({ path }) => path), Object.keys(MOST_CHECKS));
  for (const row of measured) t.diagnostic(JSON.stringify(row));
  for (const row of measured) {
    assert.ok(row.chainChecks > 0 && row.chainChecks <= MOST_CHECKS[row.path], `${row.path} checks the chain ${row.chainChecks} times`);
  }
  assert.ok(signed.length > 0);
  // The wallet may ask for the current height between its check and its signature, and for nothing else.
  for (const { since } of signed) assert.ok(since.every(message => message === 'getLastBlockNumber') && since.length <= 1, `read between check and signature: ${since}`);
  const signatures = signed.map(({ nonce }) => nonce);
  assert.equal(new Set(signatures).size, signatures.length, 'each number is signed once');
  assert.deepEqual(node.broadcasts.map(tx => tx.content.nonce), signatures, 'each signed write is sent once');
});
