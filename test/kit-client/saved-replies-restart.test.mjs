// The durable part of 12 and 19. Start with a real delegated session and
// pending challenge. Neither peer needs to finish a directed Vet for this cut.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BASE_REQUIREMENT, contentHash, requirementHash } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS as paths, DACS_SELLER_HTTP_PATHS as routes } from '@kynesyslabs/dacs/wire';
import { bytes, conflict, next, openReplies, restartQuestion } from '../../packages/dacs-seller/test/helpers/seller-replies-store.mjs';
import { buyer, seller } from '../../packages/dacs-seller/test/helpers/session-answer-world.mjs';
import { createOperationStore, openDatabase } from '../../packages/dacs-client/test/helpers/composed-purchase-store.mjs';
import { runSellerReplies } from '../../packages/dacs-client/src/dacs/seller-replies.mjs';
import { sessionRequestKey } from '../../packages/dacs-client/src/dacs/seller-session-records.mjs';
import { delegatedCommandBody } from '../../packages/dacs-client/src/dacs/delegated-commands.mjs';

function saveBuyer(t, world, answer) {
  const dir = mkdtempSync(join(tmpdir(), 'saved-replies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'purchases.sqlite');
  const db = openDatabase(path, { twoSided: true });
  const accountId = 'local:' + buyer.address, commandId = randomUUID();
  const { request, clock } = world, { jobId } = request;
  const begin = request.requestId.replace(/-reply-1$/, '');
  const store = db => createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => clock.time });
  const scope = { jobId, buyer: buyer.claim, seller: seller.claim };
  const terms = { buyer: { wallet: buyer.address }, seller: { claim: seller.claim },
    protocol: { partyCheck: 'two-sided', jobId, requirement: BASE_REQUIREMENT, requirementHash: requirementHash(BASE_REQUIREMENT) } };
  const protocol = {
    session: 'vet-pending', stage: 'identity', sessionBegin: { scope, requestId: begin },
    sessionCommandCapability: { token: request.capability }, sessionDelegation: request.delegation,
  };
  const command = delegatedCommandBody(protocol, commandId, routes.context, {});
  const record = (path, body) => ({ path, bodyB64: bytes(body).toString('base64url') });
  protocol.contextAcceptance = { requestId: commandId, body: command };
  protocol.delegatedCommandHandoffs = { [commandId]: { stage: 'pending', route: routes.context, ...record(paths.commands, command) } };
  protocol.sellerRequests = {
    [sessionRequestKey(commandId)]: record(paths.commands, command),
    [sessionRequestKey(request.requestId)]: record(paths.replies, request),
    [sessionRequestKey(answer.requestId)]: record(paths.replies, answer),
  };
  let id;
  try {
    db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(accountId, 'TEST', 'TEST', 'TEST');
    const { operation } = store(db).createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending',
      jobId, terms, termsHash: contentHash(terms), idempotencyKey: begin, request: { idempotencyKey: begin },
      expiresAt: new Date(clock.time + 600_000).toISOString(), state: { protocol } });
    id = operation.id;
  } finally { db.close(); }
  return () => {
    const reopened = openDatabase(path, { twoSided: true });
    try {
      const current = store(reopened).get(accountId, id);
      assert.equal(current.terms.protocol.jobId, jobId);
      assert.equal(current.terms.protocol.partyCheck, 'two-sided');
      return current.state.protocol;
    } finally { reopened.close(); }
  };
}

async function replay(read, world, expected) {
  const control = new AbortController();
  const sent = [];
  let response;
  const client = { replies({ body, signal }) {
    sent.push(bytes(body));
    response = world.send(body, signal);
    return response;
  } };
  // Disconnect the long poll after the answer is committed. A fresh buyer
  // must use exactly the same bytes without issuing another challenge.
  const loop = runSellerReplies({ client, read, commandId: read().contextAcceptance.requestId, signal: control.signal });
  control.abort();
  await loop;
  assert.equal(sent.length, 1);
  assert.ok(sent[0].equals(bytes(expected)));
  await assert.rejects(response, { code: 'seller_session_answer_unavailable' });
}

test('12 and 19 the buyer repeats one answer and the reopened seller takes it once for that job', async t => {
  const first = await restartQuestion(t, false);
  const { jobId } = first.request;
  const issued = { issuer: buyer.claim, jobId, seller: seller.claim, sessionNonce: randomUUID(), expiresAt: first.clock.time + 60_000 };
  const answer = next(first.request, issued);
  const read = saveBuyer(t, first, answer);
  const before = read();
  const question = JSON.parse(first.rows()[0].body);
  await replay(read, first, answer);
  const saved = first.rows();
  const stored = JSON.parse(saved[0].body);
  assert.equal(stored.taken, false);
  assert.equal(stored.expiresAt, question.expiresAt);
  assert.deepEqual(stored.answer, answer.answer);
  first.close();

  const second = await openReplies(t, first.restart());
  assert.deepEqual(second.rows(), saved);
  await replay(read, second, answer);
  assert.deepEqual(read(), before);
  assert.deepEqual(second.rows(), saved);
  await assert.rejects(second.send(next(first.request, { ...issued, sessionNonce: randomUUID() })), conflict);
  assert.deepEqual(await second.ask(), issued);
  const taken = second.rows();
  assert.equal(JSON.parse(taken[0].body).taken, true);
  second.close();

  const third = await openReplies(t, second.restart());
  const waiting = third.ask();
  const poll = third.send(answer);
  assert.deepEqual((await poll).bodyBytes, bytes({ kind: 'challenge', ...third.challenge }));
  third.control.abort();
  await assert.rejects(waiting, /buyer answer unavailable/);
  const other = await third.makeRequest(2);
  assert.notEqual(other.jobId, jobId);
  await assert.rejects(third.send({ ...other, answer: answer.answer }, new AbortController().signal), conflict);
  assert.ok(third.rows().every(row => row.jobId === jobId));
});
