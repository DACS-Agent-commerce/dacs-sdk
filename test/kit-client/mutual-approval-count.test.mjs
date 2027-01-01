import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startBuyerRpcProxy } from './buyer-rpc-proxy.mjs';

test('the buyer proxy and tally count only approval reads for the current purchase', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-approval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'key.pem');
  const cert = execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyFile, '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const proxy = await startBuyerRpcProxy({ key: readFileSync(keyFile), cert, nodeFetch: async () => Response.json({}) });
  t.after(() => proxy.close());
  function send(method, path, body) {
    return new Promise((resolve, reject) => {
      const req = request(new URL(path, proxy.endpoint), { method, ca: cert }, res => {
        res.on('end', () => resolve(res.statusCode));
        res.resume();
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const storage = '/storage-program/stor-' + '0'.repeat(64);
  const proof = JSON.stringify({ params: [{ message: 'getStorageProof' }] });
  for (const [verb, path, body] of [['POST', '/', proof], ['GET', storage + '?check=1'], ['POST', storage, '{}'], ['GET', '/other']]) {
    assert.equal(await send(verb, path, body), 200);
  }
  assert.deepEqual(proxy.requests.map(r => [r.httpMethod, r.path]), [
    ['POST', '/'], ['GET', storage], ['POST', storage], ['GET', '/other'],
  ]);
  assert.ok(!JSON.stringify(proxy.requests).includes('check=1'));

  const { readTally } = await import('./mutual-presentations-world.mjs');
  const dbPath = join(dir, 'buyer.sqlite'), walletLog = join(dir, 'wallet.log');
  const jobId = 'a'.repeat(64);
  writeFileSync(walletLog, '');
  mkdirSync(join(dir, 'transport'));
  const buyer = new DatabaseSync(dbPath), seller = new DatabaseSync(join(dir, 'transport', 'transport.sqlite'));
  try {
    buyer.exec(`CREATE TABLE operations (id, job_id);
      CREATE TABLE identity_challenges (operation_id, position, state, why);
      CREATE TABLE identity_refusals (place, source);`);
    buyer.prepare('INSERT INTO operations VALUES (?, ?)').run('order', jobId);
    seller.exec(`CREATE TABLE kit_challenges (jobId, nonce, issuedAt, state, failure);
      CREATE TABLE kit_refused_messages (place, source);
      CREATE TABLE kit_context_admissions (jobId, state);`);
  } finally { buyer.close(); seller.close(); }
  const world = { proxy, paths: { dbPath }, install: { dataDirectory: dir }, relay: { passed: [] },
    node: { snapshot: () => ({ creates: [], payments: [] }) }, buyerOutcome: 'pending',
    buyerIdentity: { claim: 'did:demos:agent:' + '1'.repeat(64) }, sellerClaim: 'did:demos:agent:' + '2'.repeat(64) };
  const count = requestsFrom => readTally(world, { jobId, walletLog, since: { requestsFrom } }).approvalQuestions;
  assert.equal(count(0), 2);
  assert.equal(count(0), 2);
  const start = proxy.requests.length;
  assert.equal(count(start), 0);
  assert.equal(await send('POST', '/', proof), 200);
  assert.equal(count(start), 1);
  assert.throws(() => count(-1), /requestsFrom/);
});
