// The context provider and record approvals are local fixtures. Both directions use
// real HTTPS and the actual seller reply store, signing role and buyer poll client.
// Only a build that speaks the two-sided profile reopens a saved two-sided order.
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

await import('../wire/privateProfile.mjs');
const { BASE_REQUIREMENT, canonicalize, identityBundleHash } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS: routes, DACS_SELLER_SESSION_PATHS: paths } = await import('@kynesyslabs/dacs/wire');
const { openReplies, bytes } = await import('../../packages/dacs-seller/test/helpers/seller-replies-store.mjs');
const { seller, buyer, ENDPOINT } = await import('../../packages/dacs-seller/test/helpers/session-answer-world.mjs');
const { FIXTURE_PROFILE } = await import('../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { createLoopbackTestTlsMaterial } = await import('../../packages/dacs-client/test/helpers/loopback-test-tls.mjs');
const { presentationOf } = await import('../../packages/dacs-client/test/helpers/buyer-presentation-world.mjs');
const { delegatedCommandBody } = await import('../../packages/dacs-client/src/dacs/delegated-commands.mjs');
const { sessionRequest, sessionRequestKey } = await import('../../packages/dacs-client/src/dacs/seller-session-records.mjs');
const { createSellerHttpsConnector } = await import('../../packages/dacs-client/src/dacs/seller-https-connector.mjs');
const { createSellerSessionCommandClient } = await import('../../packages/dacs-client/src/dacs/seller-session-command-client.mjs');
const { runSellerReplies } = await import('../../packages/dacs-client/src/dacs/seller-replies.mjs');

test('a context command recovers both sides over HTTPS and delivers one approved record', { timeout: 120_000 }, async t => {
  const material = createLoopbackTestTlsMaterial({ san: 'DNS:' + new URL(ENDPOINT).hostname });
  let w = await openReplies(t);
  const { jobId, requestId, capability, delegation } = w.request;
  w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(jobId, canonicalize(FIXTURE_PROFILE), w.clock.time);
  const file = join(w.dataDirectory, 'buyer.sqlite'), commandId = 'context-1';
  const scope = { jobId, seller: seller.claim, buyer: buyer.claim };
  const initial = { sessionBegin: { scope, requestId: requestId.replace(/-reply-1$/, '') },
    sessionCommandCapability: { token: capability }, sessionDelegation: delegation };
  const command = bytes(delegatedCommandBody(initial, commandId, routes.context, {}));
  const nonce = 'c'.repeat(64), effects = [], requests = [];
  const first = new DatabaseSync(file);
  first.exec('CREATE TABLE requests (id TEXT PRIMARY KEY, path TEXT, encoded TEXT); CREATE TABLE records (job TEXT PRIMARY KEY, body TEXT)');
  first.prepare('INSERT INTO requests VALUES (?, ?, ?)').run(sessionRequestKey(commandId), paths.commands, command.toString('base64url'));
  first.close();

  for (const restart of [false, true]) {
    const db = new DatabaseSync(file), control = new AbortController();
    const rows = () => Object.fromEntries(db.prepare('SELECT * FROM requests').all().map(row =>
      [row.id, { path: row.path, bodyB64: row.encoded }]));
    const read = () => ({ ...initial, sellerRequests: rows() });
    const saved = () => JSON.parse(db.prepare('SELECT body FROM records WHERE job = ?').get(jobId).body);
    const start = (path, body) => {
      const { key, text } = sessionRequest(body, canonicalize(body));
      db.prepare('INSERT OR IGNORE INTO requests VALUES (?, ?, ?)').run(key, path, Buffer.from(text).toString('base64url'));
      const exact = Buffer.from(rows()[key].bodyB64, 'base64url').toString();
      assert.equal(exact, text);
      if (!restart && body.answer) {
        // Stop after saving the answer, before sending it. No buyer work is repeated.
        control.abort();
        w.control.abort();
      }
      return { text: exact, check() { control.signal.throwIfAborted(); }, finish() {} };
    };
    let failed;
    const server = https.createServer(material, async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks);
        assert.equal(req.socket.encrypted, true);
        if (req.url === paths.commands) {
          assert.deepEqual(raw, command);
          const challenge = await w.ask();
          assert.equal(challenge.sessionNonce, nonce);
          const identityBundle = presentationOf({ claim: seller.claim, sign: message => seller.signBytes(Buffer.from(message)).toString('base64url') }, nonce);
          const question = { ...scope, identityBundle, requirement: BASE_REQUIREMENT };
          const record = await w.counterparty.evaluate(question);
          assert.deepEqual(await w.counterparty.readRecord(question), { status: 'present', record });
          return res.end(bytes(record));
        }
        assert.equal(req.url, paths.replies);
        const body = JSON.parse(raw);
        assert.deepEqual(raw, Buffer.from(rows()[sessionRequestKey(body.requestId)].bodyB64, 'base64url'));
        requests.push(body.requestId);
        const answer = await w.send(body);
        res.writeHead(answer.status, { 'content-type': 'application/json', 'x-dacs-session-answer': answer.proofHeader });
        res.end(answer.bodyBytes);
      } catch (error) {
        if (!control.signal.aborted) failed = error;
        res.writeHead(503).end('{}');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const connector = createSellerHttpsConnector({
      resolveHost: async () => ['8.8.8.8'],
      request: (options, callback) => https.request({ ...options, port: server.address().port, ca: material.cert,
        lookup: (_, opts, done) => opts.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4) }, callback),
    });
    const client = createSellerSessionCommandClient({ endpoint: ENDPOINT, seller: seller.claim, connector, requestRecords: { start },
      admission: { binding: {}, currentLocal: () => ({}) }, now: () => w.clock.time, assertNotStopped() {} });
    const presentation = {
      issue(input) {
        assert.equal(input.sender(), seller.claim);
        effects.push('challenge');
        return { refusal: null, challenge: { sessionNonce: nonce } };
      },
      accepted: () => null,
      receive(input) {
        assert.equal(input.sender(), seller.claim);
        assert.equal(JSON.parse(input.bytes).identityBundle.sessionNonce, nonce);
        effects.push('check');
        return { refusal: null };
      },
      limited: input => ({ refusal: input.sender() === seller.claim ? null : 'sender-unknown' }),
    };
    const approveSign = Promise.withResolvers(), approveWrite = Promise.withResolvers();
    const asked = Promise.withResolvers(), signed = Promise.withResolvers();
    const response = connector.send({ origin: ENDPOINT, method: 'POST', path: paths.commands,
      body: Buffer.from(rows()[sessionRequestKey(commandId)].bodyB64, 'base64url'),
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      deadlineMs: 20000, maxResponseBytes: 65536, maxResponseHeaderBytes: 8192 });
    const loop = runSellerReplies({ client, read, commandId, signal: control.signal, presentation,
      async signedRecord({ identityBundle }) {
        asked.resolve();
        await approveSign.promise;
        const statement = { jobId, bundleHash: identityBundleHash(identityBundle) };
        const record = { ...statement, signature: buyer.signBytes(bytes(statement)).toString('base64url') };
        effects.push('sign');
        signed.resolve();
        await approveWrite.promise;
        db.prepare('INSERT INTO records VALUES (?, ?)').run(jobId, canonicalize(record));
        effects.push('write');
        return { status: 200, body: record };
      },
      savedRecord: () => ({ status: 200, body: { status: 'present', record: saved() } }),
    });
    try {
      if (restart) {
        await Promise.race([asked.promise, response, loop]);
        assert.deepEqual(effects, ['challenge', 'check']);
        approveSign.resolve();
        await signed.promise;
        assert.deepEqual(effects, ['challenge', 'check', 'sign']);
        approveWrite.resolve();
      }
      const result = await response;
      if (failed) throw failed;
      assert.equal(result.status, restart ? 200 : 503);
      if (restart) assert.deepEqual(JSON.parse(Buffer.from(result.body)), saved());
      else assert.deepEqual(effects, ['challenge']);
    } finally {
      control.abort();
      w.control.abort();
      await loop;
      await new Promise(resolve => server.close(resolve));
      db.close();
    }
    if (!restart) {
      const previous = w.restart();
      w.close();
      w = await openReplies(t, previous);
    }
  }
  assert.deepEqual(effects, ['challenge', 'check', 'sign', 'write']);
  assert.deepEqual(requests, [1, 2, 3, 4].map(n => 'TEST-begin-1-reply-' + n));
});
