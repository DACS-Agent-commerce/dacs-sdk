// Tests for the loopback relay, read-only tally readers, and inert
// challenge-judging HTTP roles across both presentation directions.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { compositeVerificationAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DIRECTIONS } from '../../dist/identity/presentationContract.js';
import { readRelayCounts, readTally, startInertRole, startRelay } from './mutual-presentations-world.mjs';
import { registerMutualPresentations } from './mutual-presentations-cases.mjs';
import { openLoopback } from './mutual-presentations-loopback.mjs';

const BUYER_CLAIM = `did:demos:agent:${'1'.repeat(64)}`;
const SELLER_CLAIM = `did:demos:agent:${'2'.repeat(64)}`;
const STRANGER_CLAIM = `did:demos:agent:${'3'.repeat(64)}`;
const REQUIREMENT = 'a'.repeat(64);
const DEADLINE = 10_000;
const IN_TIME = 5_000;
const AFTER_DEADLINE = 10_000;

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-mutual-presentations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sendHttp(url, path, body, headers = {}) {
  const target = new URL(url);
  const payload = Buffer.from(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        method: 'POST',
        path,
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function sendRawHttp(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1', () => socket.write(rawRequest));
    let raw = '';
    socket.on('data', (chunk) => { raw += chunk.toString('utf8'); });
    socket.on('end', () => resolve(raw));
    socket.on('error', reject);
  });
}

function createBuyerDb(dbPath, jobId) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE operations (id TEXT PRIMARY KEY, job_id TEXT UNIQUE);
    CREATE TABLE identity_challenges (place INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, state TEXT NOT NULL, refusal TEXT);
    CREATE TABLE identity_refusals (place INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL);
  `);
  db.prepare('INSERT INTO operations (id, job_id) VALUES (?, ?)').run(`op-${jobId}`, jobId);
  return db;
}

function createSellerDb(transportDbPath) {
  const db = new Database(transportDbPath);
  db.exec(`
    CREATE TABLE kit_challenges (nonce TEXT PRIMARY KEY, jobId TEXT NOT NULL, issuedAt INTEGER NOT NULL, state TEXT NOT NULL, failure TEXT);
    CREATE TABLE kit_refused_messages (place INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL);
    CREATE TABLE kit_context_admissions (jobId TEXT PRIMARY KEY, state TEXT NOT NULL);
  `);
  return db;
}

function appendWalletEntry(walletLog, event, prefix, tag) {
  const digest = sha256Hex(`${prefix}${tag}`);
  appendFileSync(walletLog, `${JSON.stringify({ event, prefix, digest })}\n`);
}

function createTallyFixture(t, relay, jobId) {
  const dir = makeTempDir(t);
  const dbPath = join(dir, 'purchases.sqlite');
  const dataDirectory = join(dir, 'seller');
  const transportDir = join(dataDirectory, 'transport');
  const walletLog = join(dir, 'wallet.log');
  const buyerDb = createBuyerDb(dbPath, jobId);
  t.after(() => buyerDb.close());
  const snapshot = { creates: [], payments: [] };
  const world = {
    paths: { dbPath },
    install: { dataDirectory },
    relay,
    node: { snapshot: () => snapshot },
    buyerIdentity: { claim: BUYER_CLAIM },
    sellerClaim: SELLER_CLAIM,
  };
  return { dir, dbPath, dataDirectory, transportDir, walletLog, buyerDb, snapshot, world };
}

test('the relay passes, holds, loses, repeats and replaces one message and keeps a record of each', async (t) => {
  const received = [];
  const target = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received.push({ url: req.url, host: req.headers.host, body });
      const parsed = JSON.parse(body.toString('utf8'));
      const reply = Buffer.from(JSON.stringify({ kind: 'none', echo: parsed.step }));
      res.writeHead(200, { 'content-type': 'application/json', 'x-dacs-session-answer': `sig-${parsed.step}` });
      res.end(reply);
    });
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => target.close(() => resolve())));
  const targetPort = target.address().port;

  const relay = await startRelay({ target: `http://127.0.0.1:${targetPort}` });
  t.after(() => relay.close());

  const path = '/dacs/v1/sessions/replies';
  const msg = (step) => Buffer.from(JSON.stringify({ requestId: `req-${step}`, step }));

  // 1. Pass unchanged, including Host header and answer header.
  const passedReq = msg('pass');
  const passRes = await sendHttp(relay.url, path, passedReq, { host: 'custom.example:8443' });
  assert.equal(passRes.status, 200);
  assert.equal(passRes.headers['x-dacs-session-answer'], 'sig-pass');
  assert.deepEqual(JSON.parse(passRes.body.toString('utf8')), { kind: 'none', echo: 'pass' });
  assert.equal(received[0].host, 'custom.example:8443');
  assert.deepEqual(received[0].body, passedReq);

  // 2. Hold once on request, then release.
  let releaseHold;
  const holdGate = new Promise((resolve) => { releaseHold = resolve; });
  let holdStarted;
  const holdEntered = new Promise((resolve) => { holdStarted = resolve; });
  const holdHook = relay.next('request', (m) => m.requestId === 'req-hold', async () => {
    holdStarted();
    await holdGate;
    return 'pass';
  });
  const holdPromise = sendHttp(relay.url, path, msg('hold'));
  await holdEntered;
  assert.equal(received.length, 1, 'held message has not reached the target yet');
  releaseHold();
  const holdRes = await holdPromise;
  await holdHook;
  assert.equal(holdRes.status, 200);
  assert.deepEqual(JSON.parse(holdRes.body.toString('utf8')), { kind: 'none', echo: 'hold' });
  assert.equal(received.length, 2);

  // 3. Lose once on reply; the next message with the same requestId is unaffected.
  const loseHook = relay.next('reply', (m) => m.requestId === 'req-lose-or-repeat', () => 'lose');
  await assert.rejects(sendHttp(relay.url, path, msg('lose-or-repeat')));
  await loseHook;

  // 4. Repeat the same bytes; because `next` acts once, this reply passes through.
  const repeatRes = await sendHttp(relay.url, path, msg('lose-or-repeat'));
  assert.equal(repeatRes.status, 200);
  assert.deepEqual(JSON.parse(repeatRes.body.toString('utf8')), { kind: 'none', echo: 'lose-or-repeat' });
  assert.equal(received.length, 4);

  // 5. Replace once on reply; the target's reply is preserved in `passed`.
  const replacement = Buffer.from(JSON.stringify({ kind: 'none', echo: 'replaced' }));
  const replaceHook = relay.next('reply', (m) => m.requestId === 'req-replace', () => ({
    reply: { status: 409, header: 'sig-fake', body: replacement },
  }));
  const replaceRes = await sendHttp(relay.url, path, msg('replace'));
  await replaceHook;
  assert.equal(replaceRes.status, 409);
  assert.equal(replaceRes.headers['x-dacs-session-answer'], 'sig-fake');
  assert.deepEqual(replaceRes.body, replacement);

  assert.equal(relay.passed.length, 5);
  assert.deepEqual(
    relay.passed.map((entry) => entry.requestId),
    ['req-pass', 'req-hold', 'req-lose-or-repeat', 'req-lose-or-repeat', 'req-replace'],
  );
  assert.deepEqual(JSON.parse(relay.passed[4].reply.body.toString('utf8')), { kind: 'none', echo: 'replace' });
  assert.equal(relay.passed[4].reply.status, 200);
  assert.equal(relay.passed[4].reply.header, 'sig-replace');
  assert.equal(relay.passed[0].reply.header, 'sig-pass');
  assert.equal(relay.passed[0].kind, 'none');

  // Direct send bypasses `next` hooks and does not append to `passed`.
  const straightEntry = await relay.straight(path, msg('direct'));
  assert.equal(straightEntry.requestId, 'req-direct');
  assert.equal(straightEntry.reply.status, 200);
  assert.equal(relay.passed.length, 5);
});

test('the relay forwards raw headers and chunked bodies unchanged in both directions and surfaces fits errors', async (t) => {
  const seen = [];
  const replyBody = JSON.stringify({ kind: 'none', echo: 'raw' });
  const target = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        rawHeaders: req.rawHeaders,
        hostDistinct: req.headersDistinct.host,
        contentTypeDistinct: req.headersDistinct['content-type'],
        transferEncoding: req.headers['transfer-encoding'],
        contentLength: req.headers['content-length'],
        body: Buffer.concat(chunks),
      });
      res.writeHead(200, [
        'Content-Type', 'application/json',
        'X-Dacs-Session-Answer', 'sig-one',
        'X-Dacs-Session-Answer', 'sig-two',
        'Transfer-Encoding', 'chunked',
        'Connection', 'close',
      ]);
      res.end(replyBody);
    });
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => target.close(() => resolve())));
  const targetPort = target.address().port;

  const relay = await startRelay({ target: `http://127.0.0.1:${targetPort}` });
  t.after(() => relay.close());

  const chunkPayload = JSON.stringify({ requestId: 'req-raw' });
  const chunkSize = Buffer.byteLength(chunkPayload).toString(16);
  const rawRequest = [
    'POST /dacs/v1/sessions/replies HTTP/1.1',
    'Host: first.example:8443',
    'Host: second.example:9443',
    'Content-Type: application/json',
    'Content-Type: text/plain',
    'Transfer-Encoding: chunked',
    'Connection: close',
    '',
    chunkSize,
    chunkPayload,
    '0',
    '',
    '',
  ].join('\r\n');

  const rawResponse = await sendRawHttp(relay.port, rawRequest);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].hostDistinct, ['first.example:8443', 'second.example:9443']);
  assert.deepEqual(seen[0].contentTypeDistinct, ['application/json', 'text/plain']);
  assert.equal(seen[0].transferEncoding, 'chunked');
  assert.equal(seen[0].contentLength, undefined);
  assert.equal(seen[0].body.toString('utf8'), chunkPayload);
  assert.deepEqual(seen[0].rawHeaders, [
    'Host', 'first.example:8443',
    'Host', 'second.example:9443',
    'Content-Type', 'application/json',
    'Content-Type', 'text/plain',
    'Transfer-Encoding', 'chunked',
    'Connection', 'close',
  ]);

  const splitAt = rawResponse.indexOf('\r\n\r\n');
  assert.ok(splitAt > 0);
  const head = rawResponse.slice(0, splitAt);
  const bodyPart = rawResponse.slice(splitAt + 4);
  const headerLines = head.split('\r\n').slice(1);
  assert.deepEqual(
    headerLines.filter((line) => line.toLowerCase().startsWith('x-dacs-session-answer:')),
    ['X-Dacs-Session-Answer: sig-one', 'X-Dacs-Session-Answer: sig-two'],
  );
  assert.ok(headerLines.some((line) => line.toLowerCase() === 'transfer-encoding: chunked'));
  assert.ok(!headerLines.some((line) => line.toLowerCase().startsWith('content-length:')));
  const replySize = Buffer.byteLength(replyBody).toString(16);
  assert.equal(bodyPart, `${replySize}\r\n${replyBody}\r\n0\r\n\r\n`);

  // A throwing `fits` settles `next` with its own message before the relay closes.
  const requestFitHook = relay.next('request', () => { throw new Error('request fits boom'); }, () => 'pass');
  await Promise.all([
    assert.rejects(sendHttp(relay.url, '/dacs/v1/sessions/replies', chunkPayload)),
    assert.rejects(requestFitHook, /request fits boom/),
  ]);

  const replyFitHook = relay.next('reply', () => { throw new Error('reply fits boom'); }, () => 'pass');
  await Promise.all([
    assert.rejects(sendHttp(relay.url, '/dacs/v1/sessions/replies', chunkPayload)),
    assert.rejects(replyFitHook, /reply fits boom/),
  ]);
});

test('two parties count one question, one challenge and one outcome in each direction', async (t) => {
  for (const direction of DIRECTIONS) {
    const jobId = `job-${direction}`;
    const nonce = sha256Hex(`nonce-${direction}`);
    const otherNonce = sha256Hex(`nonce-other-${direction}`);
    const lateNonce = sha256Hex(`nonce-late-${direction}`);
    const subject = direction === 'buyerAboutSeller' ? SELLER_CLAIM : BUYER_CLAIM;
    const bundle = { presentedBy: subject, nonce };

    const f = createTallyFixture(t, null, jobId);
    mkdirSync(f.transportDir, { recursive: true });
    const sellerDb = createSellerDb(join(f.transportDir, 'transport.sqlite'));
    t.after(() => sellerDb.close());

    const makeRole = async (roleNonce, roleJobId) => {
      const role = await startInertRole({
        direction,
        jobId: roleJobId,
        buyerClaim: BUYER_CLAIM,
        sellerClaim: SELLER_CLAIM,
        requirement: REQUIREMENT,
        nonce: roleNonce,
        until: DEADLINE,
        onOutcome: ({ outcome, parsed }) => {
          if (direction === 'buyerAboutSeller') {
            const existing = f.buyerDb
              .prepare('SELECT place FROM identity_challenges WHERE job = ?')
              .get(roleJobId);
            if (existing === undefined) {
              f.buyerDb
                .prepare('INSERT INTO identity_challenges (job, state, refusal) VALUES (?, ?, ?)')
                .run(roleJobId, outcome.state, outcome.refusal);
            } else if (outcome.refusal !== 'already-used') {
              f.buyerDb
                .prepare('UPDATE identity_challenges SET state = ?, refusal = ? WHERE job = ?')
                .run(outcome.state, outcome.refusal, roleJobId);
            }
            if (outcome.refusal !== null) {
              f.buyerDb
                .prepare('INSERT INTO identity_refusals (source) VALUES (?)')
                .run(`job ${roleJobId}`);
            }
          } else {
            const failure = outcome.state === 'failed'
              ? JSON.stringify({ code: outcome.refusal, status: 409, at: parsed.time })
              : null;
            const existing = sellerDb
              .prepare('SELECT nonce FROM kit_challenges WHERE nonce = ?')
              .get(roleNonce);
            if (existing === undefined) {
              sellerDb
                .prepare('INSERT INTO kit_challenges (nonce, jobId, issuedAt, state, failure) VALUES (?, ?, ?, ?, ?)')
                .run(roleNonce, roleJobId, 1_000, outcome.state, failure);
            } else if (outcome.refusal !== 'already-used') {
              sellerDb
                .prepare('UPDATE kit_challenges SET state = ?, failure = ? WHERE nonce = ?')
                .run(outcome.state, failure, roleNonce);
            }
            if (outcome.refusal !== null) {
              sellerDb
                .prepare('INSERT INTO kit_refused_messages (source) VALUES (?)')
                .run(`job ${roleJobId}`);
            }
          }
        },
      });
      t.after(() => role.close());
      return role;
    };

    const primaryRole = await makeRole(nonce, jobId);
    const relay = await startRelay({ target: primaryRole.url });
    t.after(() => relay.close());
    f.world.relay = relay;

    // For a clean tally in each direction, seed the opposite side as accepted with no refusals.
    if (direction === 'buyerAboutSeller') {
      sellerDb
        .prepare('INSERT INTO kit_challenges (nonce, jobId, issuedAt, state, failure) VALUES (?, ?, ?, ?, NULL)')
        .run(sha256Hex(`opposite-${direction}`), jobId, 1_000, 'accepted');
    } else {
      f.buyerDb
        .prepare('INSERT INTO identity_challenges (job, state, refusal) VALUES (?, ?, NULL)')
        .run(jobId, 'accepted');
    }
    sellerDb
      .prepare('INSERT INTO kit_context_admissions (jobId, state) VALUES (?, ?)')
      .run(jobId, 'settled');

    const answerPayload = (reqId, ansJob, ansNonce, sender, time, ansBundle) => Buffer.from(JSON.stringify({
      requestId: reqId,
      job: ansJob,
      nonce: ansNonce,
      sender,
      time,
      ...(direction === 'buyerAboutSeller' ? { bundle: ansBundle } : { buyerIdentityBundle: ansBundle }),
    }));

    // 1. Right answer -> accepted.
    const acceptedRes = await sendHttp(relay.url, primaryRole.path, answerPayload('r-1', jobId, nonce, subject, IN_TIME, bundle));
    const acceptedBody = JSON.parse(acceptedRes.body.toString('utf8'));
    assert.equal(acceptedRes.status, 200);
    assert.equal(acceptedBody.outcome, 'accepted');
    assert.equal(acceptedBody.state, 'accepted');
    assert.equal(primaryRole.record().state, 'accepted');

    // 2. Same answer again -> already-used.
    const repeatRes = await sendHttp(relay.url, primaryRole.path, answerPayload('r-2', jobId, nonce, subject, IN_TIME, bundle));
    const repeatBody = JSON.parse(repeatRes.body.toString('utf8'));
    assert.equal(repeatRes.status, 409);
    assert.equal(repeatBody.outcome, 'already-used');
    assert.equal(repeatBody.refusal, 'already-used');
    assert.equal(primaryRole.record().state, 'accepted');

    // 3. Another party on a fresh issued challenge -> failed (wrong-sender).
    const otherJobId = `${jobId}-other`;
    const otherRole = await makeRole(otherNonce, otherJobId);
    const otherRes = await sendHttp(otherRole.url, otherRole.path, answerPayload('r-3', otherJobId, otherNonce, STRANGER_CLAIM, IN_TIME, { presentedBy: STRANGER_CLAIM, nonce: otherNonce }));
    const otherBody = JSON.parse(otherRes.body.toString('utf8'));
    assert.equal(otherRes.status, 409);
    assert.equal(otherBody.outcome, 'failed');
    assert.equal(otherBody.refusal, 'wrong-sender');

    // 4. After the deadline on a fresh issued challenge -> failed (late).
    const lateJobId = `${jobId}-late`;
    const lateRole = await makeRole(lateNonce, lateJobId);
    const lateRes = await sendHttp(lateRole.url, lateRole.path, answerPayload('r-4', lateJobId, lateNonce, subject, AFTER_DEADLINE, { presentedBy: subject, nonce: lateNonce }));
    const lateBody = JSON.parse(lateRes.body.toString('utf8'));
    assert.equal(lateRes.status, 409);
    assert.equal(lateBody.outcome, 'failed');
    assert.equal(lateBody.refusal, 'late');

    // Write wallet log and node snapshot for the accepted job and verify exact counts.
    appendWalletEntry(f.walletLog, 'asked', 'dacs-session-begin:v1:', direction);
    appendWalletEntry(f.walletLog, 'answered', 'dacs-session-begin:v1:', direction);
    appendWalletEntry(f.walletLog, 'asked', 'dacs-bundle-presentation:v1:', direction);
    appendWalletEntry(f.walletLog, 'answered', 'dacs-bundle-presentation:v1:', direction);
    f.snapshot.creates.push({
      artifactKind: 'CompositeVerificationRecord',
      logicalAddress: compositeVerificationAddress(jobId, subject),
    });

    const tally = readTally(f.world, {
      jobId,
      walletLog: f.walletLog,
      buyerOutcome: 'accepted',
    });
    assert.deepEqual(tally.wallet, { begin: 1, delegation: 0, identity: 1, record: 0, agreement: 0, other: 0 });
    assert.deepEqual(tally.questions, { challenge: 0, record: 0, identity: 1 });
    assert.deepEqual(
      tally.presentations,
      direction === 'buyerAboutSeller' ? { buyer: 0, seller: 1 } : { buyer: 1, seller: 0 },
    );
    assert.deepEqual(tally.buyerChallenges, ['accepted']);
    assert.deepEqual(tally.sellerChallenges, ['accepted']);
    assert.deepEqual(
      tally.refusedAtBuyer,
      direction === 'buyerAboutSeller' ? { connection: 0, job: 1 } : { connection: 0, job: 0 },
    );
    assert.deepEqual(
      tally.refusedAtSeller,
      direction === 'sellerAboutBuyer' ? { connection: 0, job: 1 } : { connection: 0, job: 0 },
    );
    assert.deepEqual(
      tally.records,
      direction === 'buyerAboutSeller' ? { aboutBuyer: 0, aboutSeller: 1 } : { aboutBuyer: 1, aboutSeller: 0 },
    );
    assert.equal(tally.payments, 0);
    assert.deepEqual(tally.told, { buyer: 'accepted', seller: 'settled' });
  }
});

test('a seller reply uses a legacy bundle only when identityBundle is absent', () => {
  const count = (value) => readRelayCounts([{
    path: '/dacs/v1/sessions/replies', request: Buffer.from('{}'), kind: 'record',
    reply: { status: 200, body: Buffer.from(JSON.stringify(value)) },
  }]).presentations.seller;
  for (const legacy of [{ sellerIdentityBundle: {} }, { bundle: {} }]) {
    assert.equal(count(legacy), 1);
    assert.throws(() => count({ ...legacy, identityBundle: null }), /missing a known bundle/);
  }
});

test('a failed challenge needs an answer before the buyer bundle may leave', async (t) => {
  const w = await openLoopback(t, {});
  const db = new Database(join(w.install.dataDirectory, 'transport', 'transport.sqlite'));
  t.after(() => db.close());
  const nonce = sha256Hex('expired challenge');
  db.prepare(`INSERT INTO kit_challenges (nonce, jobId, buyer, issuedAt, expiresAt, state)
    VALUES (?, ?, ?, 1, 2, 'failed')`).run(nonce, 'expired', w.buyerIdentity.claim);
  assert.equal(await w.buyerBundleMayLeave(nonce), false);
  db.prepare('UPDATE kit_challenges SET attemptedAt = 3, presentationHash = ? WHERE nonce = ?').run(sha256Hex('answer'), nonce);
  assert.equal(await w.buyerBundleMayLeave(nonce), true);
});

test('a count that is missing is an error, not a zero', async (t) => {
  const dir = makeTempDir(t);
  const jobId = 'job-missing';
  const relay = { passed: [] };
  const node = { snapshot: () => ({ creates: [], payments: [] }) };

  // Case 1: an empty buyer database (no tables, no operations row).
  const emptyDbPath = join(dir, 'empty.sqlite');
  const emptyDb = new Database(emptyDbPath);
  emptyDb.close();
  const dataDirectory = join(dir, 'seller');
  mkdirSync(join(dataDirectory, 'transport'), { recursive: true });
  const sellerDb = createSellerDb(join(dataDirectory, 'transport', 'transport.sqlite'));
  t.after(() => sellerDb.close());
  const validLog = join(dir, 'wallet.log');
  writeFileSync(validLog, '');

  assert.throws(
    () => readTally(
      { paths: { dbPath: emptyDbPath }, install: { dataDirectory }, relay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
      { jobId, walletLog: validLog, buyerOutcome: 'accepted' },
    ),
    /missing required table/,
  );

  // Case 2: a missing wallet log file.
  const validDbPath = join(dir, 'valid.sqlite');
  const validDb = createBuyerDb(validDbPath, jobId);
  t.after(() => validDb.close());
  const missingLog = join(dir, 'does-not-exist.log');

  assert.throws(
    () => readTally(
      { paths: { dbPath: validDbPath }, install: { dataDirectory }, relay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
      { jobId, walletLog: missingLog, buyerOutcome: 'accepted' },
    ),
    /ENOENT/,
  );

  // Case 3: missing operations row for the requested jobId.
  assert.throws(
    () => readTally(
      { paths: { dbPath: validDbPath }, install: { dataDirectory }, relay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
      { jobId: 'job-absent', walletLog: validLog, buyerOutcome: 'accepted' },
    ),
    /missing operations row/,
  );

  // Case 4: unreadable failed row (missing refusal code).
  validDb.prepare('INSERT INTO identity_challenges (job, state, refusal) VALUES (?, ?, NULL)').run(jobId, 'failed');
  assert.throws(
    () => readTally(
      { paths: { dbPath: validDbPath }, install: { dataDirectory }, relay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
      { jobId, walletLog: validLog, buyerOutcome: 'accepted' },
    ),
    /null or empty refusal/,
  );

  // Case 5: malformed wallet log line.
  const badLog = join(dir, 'bad-wallet.log');
  writeFileSync(badLog, 'not-json\n');
  assert.throws(
    () => readTally(
      { paths: { dbPath: validDbPath }, install: { dataDirectory }, relay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
      { jobId, walletLog: badLog, buyerOutcome: 'accepted' },
    ),
    /not valid JSON/,
  );

  // Clean buyer database for cases 6-9 so earlier bad rows do not shadow checks.
  const freshDbPath = join(dir, 'fresh.sqlite');
  const freshDb = createBuyerDb(freshDbPath, 'job-src');
  t.after(() => freshDb.close());

  // Case 6: `record` or `identity` 200 reply on the replies path without a known bundle.
  for (const kind of ['record', 'identity']) {
    const wrongBundleRelay = {
      passed: [{
        path: '/dacs/v1/sessions/replies',
        request: Buffer.from('{}'),
        kind,
        reply: { status: 200, header: null, body: Buffer.from(JSON.stringify({ kind, sellerBundle: { presentedBy: SELLER_CLAIM } })) },
      }],
    };
    assert.throws(
      () => readTally(
        { paths: { dbPath: freshDbPath }, install: { dataDirectory }, relay: wrongBundleRelay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
        { jobId: 'job-src', walletLog: validLog, buyerOutcome: 'accepted' },
      ),
      /missing a known bundle/,
    );
  }

  // Case 7: 200 reply on the replies path without a known kind.
  for (const badKind of [null, 'unexpected']) {
    const unknownKindRelay = {
      passed: [{
        path: '/dacs/v1/sessions/replies',
        request: Buffer.from('{}'),
        kind: badKind,
        reply: { status: 200, header: null, body: Buffer.from(JSON.stringify({ kind: badKind })) },
      }],
    };
    assert.throws(
      () => readTally(
        { paths: { dbPath: freshDbPath }, install: { dataDirectory }, relay: unknownKindRelay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
        { jobId: 'job-src', walletLog: validLog, buyerOutcome: 'accepted' },
      ),
      /unknown reply kind/,
    );
  }

  // Case 8: unknown refusal sources outside the exact prefix list throw.
  for (const badSource of ['conn 127.0.0.1', 'job', 'job ', 'connection', 'connection ']) {
    freshDb.prepare('DELETE FROM identity_refusals').run();
    freshDb.prepare('INSERT INTO identity_refusals (source) VALUES (?)').run(badSource);
    assert.throws(
      () => readTally(
        { paths: { dbPath: freshDbPath }, install: { dataDirectory }, relay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
        { jobId: 'job-src', walletLog: validLog, buyerOutcome: 'accepted' },
      ),
      /unknown refusal source/,
    );
  }
  freshDb.prepare('DELETE FROM identity_refusals').run();
  freshDb.prepare('INSERT INTO identity_refusals (source) VALUES (?)').run('job job-other');
  sellerDb.prepare('INSERT INTO kit_refused_messages (source) VALUES (?)').run('conn 127.0.0.1');
  assert.throws(
    () => readTally(
      { paths: { dbPath: freshDbPath }, install: { dataDirectory }, relay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
      { jobId: 'job-src', walletLog: validLog, buyerOutcome: 'accepted' },
    ),
    /unknown refusal source/,
  );

  // Case 9: `failed:` rows and `since` offsets.
  sellerDb.prepare('DELETE FROM kit_refused_messages').run();
  freshDb.prepare('INSERT INTO identity_challenges (job, state, refusal) VALUES (?, ?, ?)').run('job-src', 'failed', 'late');
  sellerDb.prepare('INSERT INTO kit_challenges (nonce, jobId, issuedAt, state, failure) VALUES (?, ?, ?, ?, ?)').run(sha256Hex('f-1'), 'job-src', 1, 'failed', JSON.stringify({ code: 'context_challenge_expired' }));
  const failedTally = readTally(
    { paths: { dbPath: freshDbPath }, install: { dataDirectory }, relay, node, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
    { jobId: 'job-src', walletLog: validLog, buyerOutcome: 'late' },
  );
  assert.deepEqual({ buyer: failedTally.buyerChallenges, seller: failedTally.sellerChallenges }, { buyer: ['failed:late'], seller: ['failed:context_challenge_expired'] });

  const priorRefusalBuyer = freshDb.prepare('INSERT INTO identity_refusals (source) VALUES (?)').run('connection 127.0.0.1').lastInsertRowid;
  const priorRefusalSeller = sellerDb.prepare('INSERT INTO kit_refused_messages (source) VALUES (?)').run('job job-src').lastInsertRowid;
  const sinceRelay = { passed: [{ path: '/dacs/v1/sessions/replies', request: Buffer.from('{}'), kind: 'challenge', reply: { status: 200, header: null, body: Buffer.from('{"kind":"challenge"}') } }] };
  const sinceNode = { snapshot: () => ({ creates: [], payments: [{ id: 'p-1' }] }) };
  const sinceTally = readTally(
    { paths: { dbPath: freshDbPath }, install: { dataDirectory }, relay: sinceRelay, node: sinceNode, buyerIdentity: { claim: BUYER_CLAIM }, sellerClaim: SELLER_CLAIM },
    { jobId: 'job-src', walletLog: validLog, buyerOutcome: 'late', since: { passedFrom: 1, paymentsFrom: 1, buyerRefusalPlace: Number(priorRefusalBuyer), sellerRefusalPlace: Number(priorRefusalSeller) } },
  );
  assert.deepEqual({ questions: sinceTally.questions, payments: sinceTally.payments, refusedAtBuyer: sinceTally.refusedAtBuyer, refusedAtSeller: sinceTally.refusedAtSeller }, { questions: { challenge: 0, record: 0, identity: 0 }, payments: 0, refusedAtBuyer: { connection: 0, job: 0 }, refusedAtSeller: { connection: 0, job: 0 } });
});

test('loopback refusal places start at one when the last refusal is sixty seconds old', async (t) => {
  const w = await openLoopback(t, { clocks: true });
  const refuse = async () => {
    const body = Buffer.from(JSON.stringify({ jobId: '1'.repeat(26), requestId: `probe-${w.now()}` }));
    const { reply } = await w.relay.straight('/dacs/v1/sessions/replies', body);
    assert.equal(reply.status, 408);
    return w.offsets().sellerRefusalPlace;
  };
  assert.equal(await refuse(), 1);
  w.moveClocks(59_999);
  assert.equal(await refuse(), 2);
  w.moveClocks(60_000);
  assert.equal(await refuse(), 1);
});

// Installed CI supplies the candidate processes to the same ten scenarios.
describe('loopback identity exchange', () => registerMutualPresentations(openLoopback));
