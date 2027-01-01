import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASE_REQUIREMENT, DACS_STANDARD_PIN, canonicalize, generateCanonicalJobId, requirementHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS as paths, DACS_SELLER_HTTP_PATHS as routes } from '@kynesyslabs/dacs/wire';
import { expectParticipant, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { createFsFencedSessionStore } from '../../../dist/agent/fencedSessionStoreFs.js';
import { signComponentArtifact } from '../../../dist/artifacts/signatures.js';
import { signedBytes } from '../../../dist/crypto/signedBytes.js';
import { contentHash } from '../../../dist/canonical/index.js';
import { makeParty, presentationOf } from './helpers/buyer-presentation-world.mjs';
import { openDatabase, createOperationStore } from './helpers/composed-purchase-store.mjs';
import { createOwnListStore } from '../src/host/own-list-store.mjs';
import { NO_PAYMENT_REQUEST } from '../src/dacs/unpaid-closing.mjs';

async function signedList() {
  const { claim: signer, sign } = makeParty();
  const recipe = await signComponentArtifact({
    recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600,
    parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
    governance: { proposedBy: signer, acceptedAt: 1, anchoring: 'in-code' },
  }, 'dacs-recipe:v1:', { algorithm: 'ed25519', signer, sign: bytes => Buffer.from(sign(bytes), 'base64url') });
  const entries = [recipe], value = sign(signedBytes('dacs-x-recipe-list:v1:', contentHash({ entries })));
  return { entries, signature: { algorithm: 'ed25519', signer, value } };
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reply-restart-')), path = join(dir, 'purchase.sqlite');
  const db = openDatabase(path, { twoSided: true }), at = Date.now(), expiresAt = at + 1800000;
  const children = new Set();
  t.after(async () => {
    for (const child of children) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const jobId = generateCanonicalJobId(), buyer = makeParty(), seller = makeParty(), accountId = 'local:' + buyer.address;
  const list = await signedList();
  const registry = await createFsFencedSessionStore({ dir: join(dir, 'registry') });
  await registry.create({ jobId, now: at });
  assert.ok((await registry.acquireLease({ jobId, owner: 'buyer', ttlMs: 1000000, now: at })).ok);
  db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(accountId, 'TEST', 'TEST', 'TEST');
  const ownList = createOwnListStore({ db, accountId });
  ownList.add(seller.claim, at);
  const versions = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  const wireProfile = { ...versions, recordWrites: 'before-agreement/v1' };
  const admission = expectParticipant(ownList.read(accountId), versions, { jobId, party: seller.claim, role: 'seller' });
  assert.ok(admission.ok);
  const scope = { jobId, buyer: buyer.claim, seller: seller.claim };
  const command = randomUUID(), begin = randomUUID(), requirement = BASE_REQUIREMENT;
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => at });
  const { operation: { id } } = ops.createIdempotent({
    accountId, kind: 'purchase', status: 'agreement_pending', idempotencyKey: begin, request: { idempotencyKey: begin },
    terms: { buyer: { wallet: buyer.address }, seller: { claim: seller.claim }, protocol: {
      partyCheck: 'two-sided', jobId, wireProfile, requirement, requirementHash: requirementHash(requirement), credentialLimits: { domain: 1000, lei: 1000 },
    } }, termsHash: 'TEST', expiresAt: new Date(expiresAt).toISOString(),
    state: { protocol: {
      session: 'vet-pending', stage: 'identity', paymentRequest: NO_PAYMENT_REQUEST, recipeSnapshotHash: null,
      versionAdmission: admission.value, listing: { buyerRequirement: requirement },
      sessionBegin: { scope: { ...scope, expiresAt }, requestId: begin, approvalSnapshot: {
        purchaseId: 'TEST', buyer: buyer.claim, bindingDigest: 'a'.repeat(64), signedRev: null, approved: null,
        originalDeadline: expiresAt, currentDeadline: expiresAt, expiresAt } },
      sessionCommandCapability: { token: 'TEST-capability', expiresAt }, sessionDelegation: { payload: { expiresAt }, signature: 'TEST-delegation' },
      delegatedCommandHandoffs: { [command]: { stage: 'pending', route: routes.context } }, contextAcceptance: { requestId: command },
      sellerRequests: { ['session:' + command]: { path: paths.commands, bodyB64: Buffer.from('{}').toString('base64url') } },
    } },
  });
  db.prepare('UPDATE operations SET job_id = ? WHERE id = ?').run(jobId, id);
  db.exec('CREATE TABLE decisions (key TEXT); CREATE TRIGGER counted AFTER INSERT ON directed_vet_rows BEGIN INSERT INTO decisions VALUES (NEW.key); END');
  let identity, saved;
  const challenge = { ...scope, kind: 'challenge', idempotencyKey: randomUUID() };
  function respond(request) {
    const { requestId, answer } = JSON.parse(request);
    if (answer) {
      identity ??= { ...scope, kind: 'identity', requirement, identityBundle: presentationOf(seller, answer.body.sessionNonce) };
      saved ??= request;
      assert.equal(request, saved);
    }
    const body = canonicalize(answer ? identity : challenge);
    const proof = { version: '1', seller: seller.claim, endpoint: 'https://seller.example.test', path: paths.replies,
      requestId, requestHash: sha256Hex(request), bodyHash: sha256Hex(body), status: 200, issuedAt: at, expiresAt: at + 10000 };
    const signature = seller.sign('dacs-session-answer:v1:' + canonicalize(proof));
    return { status: 200, headers: { 'x-dacs-session-answer': canonicalize({ ...proof, signature }) }, body };
  }
  async function start(mode) {
    const child = fork(new URL('./helpers/buyer-reply-worker.mjs', import.meta.url), [], { execArgv: [] });
    children.add(child);
    child.once('exit', () => children.delete(child));
    const send = async input => {
      const reply = once(child, 'message');
      child.send(input);
      return (await reply)[0];
    };
    let msg = await send({ path, id, at, accountId, list, mode });
    for (let i = 0; msg.request && i < (mode === 'transient' ? 3 : mode === 'stop' ? 2 : 1); i++) msg = await send(respond(msg.request));
    assert.equal(msg.reading, true, msg.error ?? 'replayed the question without deciding');
    return { async stop() { const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit; },
      async signedReply() {
        const challenge = await send('continue');
        assert.match(challenge.message ?? '', /^dacs-composite:v1:[0-9a-f]{64}$/, challenge.error);
        const signature = buyer.sign(challenge.message);
        const poll = await send(signature);
        assert.equal(poll.request, saved, poll.error);
        const reply = await send(respond(poll.request));
        assert.ok(reply.request, reply.error);
        const { answer } = JSON.parse(reply.request);
        assert.equal(answer.to, JSON.parse(saved).requestId);
        assert.equal(answer.status, 200);
        assert.equal(answer.body.signature.value, signature);
        return answer.body;
      },
      async finish() {
        const result = await send('continue');
        assert.equal(result.code, 'vet_signature_required', result.error);
        assert.equal(result.reads, mode === 'transient' ? 2 : 1);
      } };
  }
  return { db, start, id, jobId };
}

for (const mode of ['stop', 'transient']) test('accepted identity survives ' + mode + ' before the decision', { timeout: 30000 }, async t => {
  const { db, start, id, jobId } = await setup(t);
  const first = await start(mode);
  assert.equal(db.prepare('SELECT state FROM identity_challenges').get().state, 'accepted');
  assert.equal(db.prepare('SELECT * FROM directed_vet_rows').get(), undefined);
  if (mode === 'stop') {
    await first.stop();
    const buyers = await Promise.all([start('restart'), start('restart')]);
    await Promise.all(buyers.map(buyer => buyer.finish()));
  } else await first.finish();
  assert.equal(db.prepare('SELECT count(*) n FROM decisions').get().n, 1);
  const { operationId, body, signature } = JSON.parse(db.prepare('SELECT value FROM directed_vet_rows').get().value);
  assert.equal(body.overallDecision, 'pass');
  assert.ok(!signature);
  assert.equal(db.prepare('SELECT vet_operation_id FROM operations WHERE id = ?').get(id).vet_operation_id, operationId);
  assert.equal(db.prepare('SELECT bundle_hash FROM credential_reads WHERE job_id = ?').get(jobId).bundle_hash, body.bundleHash);
});

test('the composed buyer returns its actual signed decision on replay after a stop', { timeout: 30000 }, async t => {
  const { db, start } = await setup(t);
  await (await start('stop')).stop();
  const buyer = await start('sign');
  const answer = await buyer.signedReply();
  await buyer.stop();
  const row = JSON.parse(db.prepare('SELECT value FROM directed_vet_rows').get().value);
  assert.deepEqual(answer, { ...row.body, signature: row.signature });
  assert.equal(db.prepare('SELECT count(*) n FROM decisions').get().n, 1);
});
