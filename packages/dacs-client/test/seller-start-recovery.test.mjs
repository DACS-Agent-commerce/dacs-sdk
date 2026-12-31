await import('../../../test/wire/privateProfile.mjs');
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { world, delegatedPurchase, waitingPurchase, T0 } = await import('./helpers/wire-client-fixture.mjs');
const { keepSeller } = await import('./helpers/seller-stand-in.mjs');

// A two-sided order also reads the computer's clock, so it stands at the time of the fixture.
beforeEach((t) => t.mock.method(Date, 'now', () => T0));
const waiting = { code: 'seller_start_waiting', httpStatus: 202 };

test('only an unbegun purchase reads the public hint and a long wait changes no saved state', async (t) => {
  const w = await world(t);
  let ms = 1_140_000;
  const calls = [];
  const seller = async (url, init) => {
    calls.push([url, init.method]);
    return Response.json({ nextStartFreeInMs: ms });
  };
  const p = await delegatedPurchase(t, w, { twoSided: true, paid: true, begun: false, seller });
  keepSeller(t, seller);
  const begin = () => p.service.sessionBeginRequest(p.get(), w.buyer.address);
  const original = p.get();
  await assert.rejects(begin(), waiting);
  assert.deepEqual(p.get(), original);
  ms = 480_000;
  const first = await begin();
  ms = 1_140_000;
  assert.equal((await begin()).message, first.message);
  assert.deepEqual(calls, Array(2).fill([w.publicEndpoint + '/status', 'GET']));
});

test('a process stopped after saving a bootstrap or receiving a rate limit leaves the same unanswered bytes', async (t) => {
  const w = await world(t);
  const p = await delegatedPurchase(t, w, { twoSided: true });
  const path = p.db.prepare('PRAGMA database_list').get().file;
  const child = `
    import { setPurchaseAdmission, T0 } from './helpers/wire-client-fixture.mjs';
    import { writeSync } from 'node:fs';
    const { openDatabase, transaction } = await import('./helpers/purchase-integrity-database.mjs');
    const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
    const { createSellerRequestRecords } = await import('../src/dacs/protocol-purchases.mjs');
    const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
    const [path, id, cut] = process.argv.slice(1);
    setPurchaseAdmission('testnet-tp1');
    const db = openDatabase(path), now = () => T0;
    const ops = createOperationStore({ db, handoffSecret: 'TEST-wire-fixture-'.repeat(3), now });
    let row = ops.get('TEST-buyer', id);
    const holder = { get: () => row, set: (next) => { row = next; } };
    const requestRecords = createSellerRequestRecords({ db, ops, transaction, holder, now });
    const body = { requestId: 'TEST-begin-bootstrap', scope: row.state.protocol.sessionBegin.scope };
    const connector = { async send(input) {
      input.beforeTransmit();
      writeSync(1, input.body);
      if (cut === 'stored') process.kill(process.pid, 'SIGKILL');
      return { status: 429, headers: {}, body: new Uint8Array() };
    } };
    const client = createSellerSessionCommandClient({ endpoint: 'https://seller.example.invalid', seller: body.scope.seller,
      partyCheck: 'two-sided', connector, requestRecords, admission: { binding: {}, currentLocal: () => ({}) }, assertNotStopped() {}, now });
    try { await client.bootstrap({ body }); } catch (error) {
      if (error.code !== 'seller_start_waiting') throw error;
      process.kill(process.pid, 'SIGKILL');
    }
  `;
  let prior;
  for (const cut of ['stored', 'answered']) {
    const stopped = spawnSync(process.execPath, ['--input-type=module', '-e', child, path, p.op.id, cut],
      { cwd: new URL('.', import.meta.url), encoding: 'utf8' });
    assert.equal(stopped.signal, 'SIGKILL', stopped.stderr);
    p.reopen();
    const row = p.get(), records = Object.values(row.state.protocol.sellerRequests);
    assert.equal(row.status, 'agreement_pending');
    assert.equal(records.length, 1);
    assert.equal(records[0].lastClass, 'unknown');
    assert.equal(records[0].answer, undefined);
    assert.equal(Buffer.from(records[0].bodyB64, 'base64url').toString(), stopped.stdout);
    if (prior) assert.equal(stopped.stdout, prior);
    prior = stopped.stdout;
  }
});

test('each status check sends the stored delegation once and the local deadline survives reopening', async (t) => {
  const w = await world(t);
  const sent = [];
  const p = await waitingPurchase(t, w, async (_url, init) => {
    sent.push(init.body);
    return new Response('{}', { status: 429 });
  }, { twoSided: true });
  const { delegation } = await p.service.identityRequest(p.get(), w.buyer.address);
  const signature = w.buyer.sign(Buffer.from(delegation.message)).toString('base64url');
  await assert.rejects(p.service.agreementDelegation(p.get(), signature), waiting);
  assert.equal(sent.length, 1);
  assert.equal(p.get().status, 'agreement_pending');
  p.reopen();
  w.state.time += 420_000;
  const resume = () => p.service.agreementDelegation(p.get());
  await assert.rejects(resume(), waiting);
  assert.equal(sent.length, 2);
  w.state.time += 60_000;
  await assert.rejects(resume(), { code: 'context_generated_at' });
  assert.equal(p.get().status, 'agreement_rejected');
  p.reopen();
  await assert.rejects(resume(), { code: 'context_generated_at' });
  assert.equal(sent.length, 2);
  assert.equal(new Set(sent).size, 1);
});

const ended = { code: 'context_generated_at', message: 'the seller had no free start in time; nothing was paid: your wallet only signed its request to start, which moves no money; start the purchase again' };
const worker = fileURLToPath(new URL('./helpers/seller-start-process.mjs', import.meta.url));

async function interruptedStart(t) {
  const w = await world(t);
  const p = await waitingPurchase(t, w, assert.fail, { twoSided: true });
  await p.service.identityRequest(p.get(), w.buyer.address);
  const file = p.db.prepare('PRAGMA database_list').get().file;
  const run = (cut) => {
    const child = spawnSync(process.execPath, [worker, file, p.op.id, cut], { encoding: 'utf8', env: { ...process.env, TMPDIR: dirname(file) } });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    p.reopen();
    return child.stdout.split('\n');
  };
  assert.deepEqual(run('delegated'), ['']);
  const signature = p.get().state.protocol.sessionDelegation.signature;
  assert.ok(signature);
  const [hash] = run('sent');
  const [request] = Object.values(p.get().state.protocol.sellerRequests);
  assert.equal(request.bodyHash, hash);
  assert.equal(request.lastClass, 'unknown');
  return { w, p, run, hash, signature };
}

for (const [cut, title] of [
  ['ready', 'a verified start in the last millisecond survives restart'],
  ['late', 'a late success after restart stays expired when the clock moves back'],
  ['saving', 'a start reaching the deadline during validation ends before challenge storage'],
]) {
  test(title, async (t) => {
    const { w, p, run, hash, signature } = await interruptedStart(t);
    const [resent, result] = run(cut);
    assert.equal(resent, hash);
    const row = p.get(), saved = row.state.protocol;
    const [request] = Object.values(saved.sellerRequests);
    assert.equal(request.attempts, 2);
    assert.equal(saved.sessionDelegation.signature, signature);
    const history = p.ops.history(row.id);
    w.state.time = T0 + 1;
    const resume = () => p.service.agreementDelegation(p.get());
    if (cut === 'ready') {
      assert.equal(row.status, 'agreement_pending');
      assert.ok(saved.challenge);
      assert.equal(sha256Hex(saved.identity.message), result);
      const sentBody = JSON.parse(Buffer.from(request.bodyB64, 'base64url').toString('utf8'));
      assert.equal(sentBody.delegation.signature, signature);
      let walletCalls = 0;
      const sign = w.buyer.sign;
      w.buyer.sign = (...args) => { walletCalls += 1; return sign(...args); };
      try {
        const resumed = await resume();
        assert.equal(resumed.message, null);
        assert.equal(walletCalls, 0);
        assert.equal(resumed.operation.state.protocol.sessionDelegation.signature, signature);
      } finally { w.buyer.sign = sign; }
    } else {
      assert.equal(row.status, 'agreement_rejected');
      assert.equal(result, ended.message);
      assert.deepEqual(saved.bootstrapEnd, { kind: 'failed-bootstrap', code: ended.code, local: true });
      assert.equal(saved.attempts.filter(a => a.reason === ended.message).length, 1);
      assert.equal(saved.challenge, undefined);
      assert.equal(saved.identity, undefined);
      assert.equal(request.lastClass, 'unknown');
      assert.equal(request.answer, undefined);
      await assert.rejects(resume(), ended);
    }
    assert.deepEqual(p.get(), row);
    assert.deepEqual(p.ops.history(row.id), history);
  });
}
