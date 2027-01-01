// Loopback roles use digest labels in place of signatures. They have no wallet or network credentials.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '../../dist/canonical/index.js';
import { identityBundleHash } from '../../dist/identity/bundle.js';
import { challengeDigest } from '../../dist/identity/presentationContract.js';
import { decideAnswer, decideAsk, decideCheck, nonceIsUsedUp } from '../../dist/agent/presentationChallenge.js';
const { dbPath, clock, parties, url, port, retryAfterMs } = JSON.parse(process.argv[2]);
const db = new Database(dbPath);
const now = () => Number(readFileSync(clock, 'utf8'));
const time = () => ({ now: now(), uncertainty: 0 });
const { buyer, seller } = parties;
const record = (jobId, about) => process.send({ type: 'create', jobId, about });
const read = (job) => JSON.parse(db.prepare('SELECT data FROM progress WHERE job = ?').get(job)?.data ?? '{}');
const save = (job, data) => db.prepare('INSERT OR REPLACE INTO progress VALUES (?, ?)').run(job, JSON.stringify(data));
db.exec('CREATE TABLE IF NOT EXISTS progress(job TEXT PRIMARY KEY, data TEXT)');
const source = (job, known) => known ? `job ${job}` : 'connection 127.0.0.1';
function counter(table, name) {
  const at = now(), cutoff = at - 60_000;
  const full = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE source = ? AND at > ? AND at <= ?`).get(name, cutoff, at).n >= 20;
  const refuse = db.transaction(() => {
    db.prepare(`DELETE FROM ${table} WHERE at <= ? OR at > ?`).run(cutoff, at);
    db.prepare(`INSERT INTO ${table}(source, at) VALUES (?, ?)`).run(name, at);
  });
  return { full, refuse };
}
function pause(point) {
  process.send({ type: 'pause', point });
  return new Promise(() => {});
}

async function serve() {
  const { createSellerChallengeLedger } = await import('../../packages/dacs-seller/src/dacs/seller-challenge-ledger.mjs');
  const { SELLER_PROFILE } = await import('../../packages/dacs-seller/src/dacs/session-admission.mjs');
  const ledger = createSellerChallengeLedger({ db, now, generation: randomUUID(), transaction: (act) => db.transaction(act)(),
    ready: () => true, stopped: () => false, sessionState: () => null,
    admissionCounts: () => ({ contextRecords: 0, starts: 0, buyerStarts: () => 0 }) });
  const commands = new Map();
  let pauseBeforeSave = false;
  function admit(jobId, s) {
    const { sessionNonce: nonce, expiresAt } = s.challenge;
    const buyerBundleText = canonicalize(s.bundle), buyerBundleHash = identityBundleHash(s.bundle);
    const attempt = ledger.attempt({ path: 'context', jobId, buyer, nonce, challengeScopeHash: sha256Hex(jobId), presentationHash: sha256Hex(buyerBundleText) });
    assert.equal(attempt.kind, 'validate');
    const participants = Object.entries(parties).map(([role, claim]) => ({ role, claim, ...SELLER_PROFILE }));
    assert.ok(ledger.accept(attempt.owner, nonce, { buyerBundleText, buyerBundleHash, admittedAt: now(),
      firstAdmission: { challengeExpiresAt: expiresAt, checkedAt: now(), generatedAt: now() },
      admission: { jobId, buyer, buyerBundleHash, participants, disposition: 'admitted', listingPin: {} } }));
    db.prepare("INSERT INTO kit_context_admissions VALUES (?, 'running')").run(jobId);
    record(jobId, buyer);
    s.admitted = true;
    save(jobId, s);
  }

  async function handle(req, res) {
    if (req.url === '/ready') return res.end('ready');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw), { requestId, jobId = body.scope?.jobId } = body;
    const step = req.url.split('/').at(-1), s = read(jobId);
    const send = (status, data, signed = true) => {
      const text = JSON.stringify(data);
      if (signed) {
        const tag = randomUUID();
        res.setHeader('x-dacs-session-answer', `${tag}.${sha256Hex(tag + req.url + raw + text)}`);
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(text);
    };
    const seen = s.saved?.[requestId];
    const complete = (value) => {
      s.saved ??= {};
      s.saved[requestId] = { raw, value };
      save(jobId, s);
      send(200, value);
    };
    const open = !s.consumed && s.challenge?.sessionNonce === body.buyerIdentityBundle?.sessionNonce;
    const live = body.capability === s.capability && s.capability && s.challenge.expiresAt > now();
    const limit = counter('kit_refused_messages', source(jobId, step === 'identity' ? open : live));
    const refuse = (status, error, signed) => { limit.refuse(); send(status, { error }, signed); };
    if (step === 'identity' || step === 'replies') {
      if (limit.full) return send(503, { error: 'refused_message_limit' }, false);
      if (step === 'replies' && !live) return refuse(408, 'seller_session_capability_expired', false);
    }
    if (seen) {
      assert.equal(seen.raw, raw);
      return send(200, seen.value);
    }
    if (step === 'begin') return complete({ jobId });
    if (step === 'bootstrap') {
      s.challenge = ledger.issue({ jobId, buyer }, sha256Hex(jobId), { assertStillLive() {} });
      return complete(s.challenge);
    }
    if (step === 'identity') {
      const bundle = body.buyerIdentityBundle;
      if (body.sessionNonce !== s.challenge.sessionNonce) return refuse(409, 'peer_context_mismatch', false);
      const other = bundle.presentedBy !== buyer;
      if (s.consumed) return refuse(409, other ? 'peer_context_mismatch' : 'seller_session_request_conflict', true);
      s.consumed = true;
      s.bundle = bundle;
      s.capability = randomUUID();
      if (other || now() >= s.challenge.expiresAt) {
        ledger.attempt({ path: 'context', jobId, nonce: body.sessionNonce, buyer: bundle.presentedBy,
          challengeScopeHash: sha256Hex(jobId), presentationHash: sha256Hex(canonicalize(bundle)) });
        save(jobId, s);
        return refuse(409, other ? 'peer_context_mismatch' : 'seller_session_request_conflict', true);
      }
      return complete({ capability: s.capability });
    }
    if (step === 'commands') {
      if (!s.admitted) admit(jobId, s);
      if (s.done) return send(200, { jobId });
      commands.set(jobId, () => send(200, { jobId }));
      return;
    }
    assert.equal(step, 'replies');
    while (!read(jobId).admitted) await wait(5);
    Object.assign(s, read(jobId));
    const common = { jobId, buyer, seller };
    if (!body.answer) {
      if (pauseBeforeSave) return pause('before-save');
      return complete({ ...common, kind: 'challenge', idempotencyKey: randomUUID() });
    }
    const previous = s.saved[body.answer.to].value.kind;
    if (previous === 'challenge') s.identityBundle = { presentedBy: seller, sessionNonce: body.answer.body.nonce, presentedAt: now() };
    if (previous !== 'identity') return complete({ ...common, kind: previous === 'challenge' ? 'record' : 'identity',
      identityBundle: s.identityBundle, requirement: 'did' });
    db.prepare("UPDATE kit_context_admissions SET state = 'settled' WHERE jobId = ?").run(jobId);
    s.done = true;
    complete({ kind: 'none', jobId });
    commands.get(jobId)?.();
    commands.delete(jobId);
  }
  const listener = createServer((req, res) => handle(req, res).catch(fatal));
  listener.listen(port, '127.0.0.1', () => process.send({ type: 'ready', port: listener.address().port }));
  return {
    pauseBeforeSave() { pauseBeforeSave = true; },
    buyerBundleMayLeave({ nonce }) {
      const row = ledger.retained(nonce);
      return row?.state === 'attempted' || row?.state === 'accepted' ||
        (row?.state === 'failed' && Number.isSafeInteger(row.attemptedAt));
    },
  };
}

const prefixes = { begin: 'dacs-session-begin:v1:', delegation: 'dacs-seller-http:v1:delegation:',
  identity: 'dacs-bundle-presentation:v1:', record: 'dacs-composite:v1:', agreement: 'dacs-agreement:v1:' };

function history(jobId) {
  const rows = db.prepare('SELECT * FROM identity_challenges WHERE operation_id = ? ORDER BY position').all(jobId);
  return { job: 'unpaid', deadline: now() + 1_200_000, challenges: rows.map((r) => ({ ...r, challenge: JSON.parse(r.challenge) })) };
}

function openBuyerPresentation(jobId) {
  const apply = (decision) => {
    for (const change of decision.changes) db.prepare('UPDATE identity_challenges SET state = ?, owner = ?, why = ? WHERE digest = ?')
      .run(change.to, change.owner, change.why, change.challenge);
    return decision;
  };
  return {
    issue({ bytes }) {
      const request = JSON.parse(bytes).idempotencyKey, saved = history(jobId);
      const evaluation = { session: { job: jobId, parties }, evaluator: buyer, subject: seller, requirement: sha256Hex('did') };
      const result = decideAsk(saved, { request, evaluation, nonce: sha256Hex(randomUUID()), lifetime: 600_000 }, time());
      assert.equal(result.refusal, null);
      if (result.save) db.prepare("INSERT INTO identity_challenges VALUES (?, ?, ?, ?, ?, ?, 'issued', NULL, NULL)")
        .run(result.challenge.nonce, jobId, saved.challenges.length + 1, request, JSON.stringify(result.challenge), challengeDigest(result.challenge));
      return result;
    },
    receive({ bytes, sender }) {
      const nonce = JSON.parse(bytes).identityBundle.sessionNonce, owner = randomUUID();
      const decision = apply(decideAnswer(history(jobId), { job: jobId, nonce, sender: sender(), owner }, time()));
      return decision.refusal ? decision : apply(decideCheck(history(jobId), { owner, outcome: 'proved' }));
    },
    nonceStanding(job, nonce) {
      const saved = history(job);
      if (!saved.challenges.some((r) => r.nonce === nonce)) return 'unknown';
      return nonceIsUsedUp(saved, nonce) ? 'used-up' : 'open';
    },
  };
}

async function send(step, body) {
  const path = `/dacs/v1/sessions/${step}`, raw = JSON.stringify(body);
  for (let i = 0; i < 80; i++) {
    try {
      const result = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: raw });
      const text = await result.text(), header = result.headers.get('x-dacs-session-answer');
      const tag = header?.split('.')[0];
      const valid = header === `${tag}.${sha256Hex(tag + path + raw + text)}`;
      return { data: JSON.parse(text), valid, text };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      await wait(250);
    }
  }
  throw new Error('no loopback reply');
}

async function identify({ purchaseNumber, walletLog, pause: at, olderChallenge }) {
  const jobId = String(purchaseNumber).padStart(26, '0'), scope = { jobId, buyer, seller };
  const s = read(jobId), presentation = openBuyerPresentation(jobId);
  db.prepare('INSERT OR IGNORE INTO operations VALUES (?, ?)').run(jobId, jobId);
  const end = (outcome) => ({ jobId, outcome });
  const begin = `purchase-${purchaseNumber}`;
  async function ask(name, message) {
    const prefix = prefixes[name], digest = sha256Hex(prefix + canonicalize(message));
    for (const event of ['asked', 'answered']) {
      appendFileSync(walletLog, JSON.stringify({ event, prefix, digest }) + '\n');
      if (at === `${name}-${event}`) await pause(at);
    }
    return name === 'agreement' ? { success: false } : { success: true, digest };
  }
  if (olderChallenge) {
    const { challenge } = presentation.issue({ bytes: JSON.stringify({ jobId, idempotencyKey: randomUUID() }) });
    process.send({ type: 'older-issued', nonce: challenge.nonce, jobId });
    await new Promise((resolve) => process.once('continue', resolve));
  }
  if (!s.begin) {
    s.begin = { scope, requestId: begin, buyerProof: await ask('begin', scope) };
    save(jobId, s);
  }
  if (!s.bootstrap) {
    await send('begin', s.begin);
    s.bootstrap = { scope, requestId: begin + '-bootstrap', delegation: await ask('delegation', scope) };
    save(jobId, s);
  }
  if (!s.identity) {
    if (s.prepared) return end('identity_signature_unknown');
    const { data: { sessionNonce } } = await send('bootstrap', s.bootstrap);
    s.prepared = { sessionNonce, presentedBy: buyer, presentedAt: now() };
    save(jobId, s);
    const proof = await ask('identity', s.prepared);
    s.identity = { scope, requestId: begin + '-identity', sessionNonce, delegation: s.bootstrap.delegation,
      buyerIdentityBundle: { ...s.prepared, presentation: proof } };
    save(jobId, s);
  }
  if (!s.capability) {
    const { data, valid } = await send('identity', s.identity);
    assert.ok(valid);
    if (data.error) return end(data.error);
    s.capability = data.capability;
    save(jobId, s);
  }
  const common = { jobId, capability: s.capability, delegation: s.bootstrap.delegation };
  const command = send('commands', { ...common, requestId: begin + '-context' });
  command.catch(fatal);
  if (!s.request) {
    s.n = 1;
    s.request = { ...common, requestId: begin + '-reply-1', answer: null };
    save(jobId, s);
  }
  for (let i = 0; i < 40; i++) {
    const { data, valid, text } = await send('replies', s.request);
    const nonce = data.identityBundle?.sessionNonce;
    const known = history(jobId).challenges.some((r) => r.state === 'issued' && r.nonce === nonce);
    const limit = counter('identity_refusals', source(jobId, known));
    const input = { bytes: text, sender: () => valid ? seller : null };
    if (limit.full || !valid) {
      if (!limit.full) limit.refuse();
      await wait(retryAfterMs);
      continue;
    }
    let body;
    if (data.kind === 'challenge') body = presentation.issue(input).challenge;
    else if (data.kind === 'record') body = { saved: false };
    else if (data.kind === 'identity') {
      if (presentation.nonceStanding(jobId, nonce) !== 'used-up') {
        const decision = presentation.receive(input);
        if (decision.refusal) {
          limit.refuse();
          if (decision.endsJob) return end(decision.refusal);
          continue;
        }
      }
      s.message ??= { jobId, about: seller, nonce, issued: now() };
      save(jobId, s);
      body = await ask('record', s.message);
      record(jobId, seller);
    } else {
      assert.equal(data.kind, 'none');
      await command;
      if (!(await ask('agreement', scope)).success) return end('bad_signature');
      throw new Error('agreement must be refused');
    }
    const answer = { to: s.request.requestId, status: 200, body };
    s.request = { ...common, requestId: `${begin}-reply-${++s.n}`, answer };
    save(jobId, s);
  }
  return end('no-answer');
}

function fatal(error) {
  process.send({ type: 'failure', message: error.stack });
}

const buyerNonceIsUsedUp = (protocol) => Boolean(protocol.capability);
const actions = url ? {
  identify,
  standing: ({ jobId, nonce }) => ({ buyerNonceIsUsedUp: buyerNonceIsUsedUp(read(jobId)),
    nonceStanding: openBuyerPresentation(jobId).nonceStanding(jobId, nonce) }),
} : await serve();
process.on('message', async ({ type, input, id }) => {
  try {
    if (type === 'continue') return process.emit('continue');
    process.send({ id, result: await actions[type](input) });
  } catch (error) { fatal(error); }
});
if (url) process.send({ type: 'ready' });
