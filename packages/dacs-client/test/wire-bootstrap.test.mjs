// The delegation-first bootstrap through the client's public purchase service against the real delegated seller host: the
// wallet delegation is accepted first, the bootstrap command asks the seller for its challenge, and the wallet signs a
// presentation carrying the seller's nonce. Every wallet message is saved before it is returned.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the buyer world installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { buildUnsignedIdentityBundle } = await import('../src/dacs/listing.mjs');

const { begin: BEGIN, bootstrap: BOOTSTRAP } = wire.DACS_SELLER_SESSION_PATHS;
const HEX64 = /^[0-9a-f]{64}$/;
const DELEGATION_MARGIN_MS = 540_000;
// Each restart moves both clocks on, within the wire's clock skew, so a rebuilt time would differ.
const SKIPPED_MS = 5_000;
const SESSION_ANSWER_PROOF = 'x-dacs-session-answer';
const SESSION_ANSWER_DOMAIN = 'dacs-session-answer:v1:';
const protocolOf = (w, p) => w.stored(p.id).state.protocol;
const refusal = (expected) => (error) => { assert.equal(error.code, expected); return true; };
const json = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));
const issuedNonces = (w) => new Set(w.relayed(BOOTSTRAP).map(({ host }) => json(host.body).sessionNonce));
const world = (t) => delegatedBuyerWorld(t, { resolvers: 'delegated-only' });
// Purchase `p`'s calls on `service` (default: the world's current one), as a second process would make them.
const on = (service, p) => (method, args) => service[method]({ operationId: p.id, token: p.token, ...args });

/** Runs purchase `p` through the begin exchange; returns the identity step's answer, which holds the delegation message. */
async function delegationRequested(w, p, call = p.call) {
  const begin = await call('agreementBeginRequest', { address: w.address });
  await call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  return call('agreementIdentity', { address: w.address });
}
/** Runs purchase `p` through the bootstrap command: `{ delegation, presentation }`, each the step's answer. */
async function bootstrapped(w, p) {
  const delegation = await delegationRequested(w, p);
  return { delegation, presentation: await p.call('agreementDelegation', { delegationSignature: w.walletSign(delegation.delegation.message) }) };
}

/** The front change that replaces the seller's bootstrap answer with `replace(answer)` and signs the session answer proof again with the seller key. */
const resignedSession = (w, replace) => async (answer) => {
  const body = Buffer.from(JSON.stringify(replace(json(answer.body)))), proof = JSON.parse(answer.headers[SESSION_ANSWER_PROOF]);
  delete proof.signature;
  const signed = { ...proof, bodyHash: sha256Hex(body) }, { sellerKey } = w.host.native;
  const signature = sellerKey.signBytes(Buffer.from(SESSION_ANSWER_DOMAIN + canonicalize(signed), 'utf8')).toString('base64url');
  return { ...answer, headers: { ...answer.headers, [SESSION_ANSWER_PROOF]: canonicalize({ ...signed, signature }) }, body };
};
/** A bootstrap answer carrying `sessionNonce` and `expiresAt` in both its result and its request projection; a member set to undefined is left out. */
const withChallenge = (sessionNonce, expiresAt) => (answer) => JSON.parse(JSON.stringify({ ...answer, sessionNonce, expiresAt, request: { ...answer.request, nonce: sessionNonce, expiresAt } }));

test("the delegation is accepted first, the bootstrap command asks the seller for its challenge, and the wallet signs a bundle carrying the seller's nonce", async (t) => {
  const w = await world(t), p = w.purchase();
  const first = await delegationRequested(w, p);
  assert.deepEqual(Object.keys(first).sort(), ['delegation', 'operation'], 'the identity step returns the delegation message only');
  assert.ok(first.delegation.message.startsWith(wire.DACS_SELLER_HTTP_DOMAINS.delegation));
  assert.deepEqual([w.sent(BOOTSTRAP).length, protocolOf(w, p).sessionDelegation.signature], [0, undefined], 'nothing asks for the challenge before the delegation is signed');

  const second = await p.call('agreementDelegation', { delegationSignature: w.walletSign(first.delegation.message) });
  const [request, ...more] = w.sent(BOOTSTRAP), saved = protocolOf(w, p);
  assert.deepEqual(more, [], 'one bootstrap command');
  assert.deepEqual(json(request.body).delegation, { payload: saved.sessionDelegation.payload, signature: saved.sessionDelegation.signature }, 'the command carries the accepted delegation');
  const issued = json(w.relayed(BOOTSTRAP)[0].host.body);
  assert.match(issued.sessionNonce, HEX64);
  assert.equal(saved.identity.bundle.sessionNonce, issued.sessionNonce);
  assert.equal(second.message, saved.identity.message);
  const presentationSignature = w.walletSign(second.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementPlan', { signature: presentationSignature });
  assert.equal(protocolOf(w, p).buyerBundle.sessionNonce, issued.sessionNonce, 'the accepted presentation carries the seller nonce');
  assert.equal(protocolOf(w, p).stage, 'agreement-signing');
});

test('the client derives no session nonce', async (t) => {
  const w = await world(t), undeclared = w.purchase();
  for (const sessionNonce of [undefined, '', 'A'.repeat(64), 'a'.repeat(63), 7]) {
    assert.throws(() => buildUnsignedIdentityBundle({ address: w.address, presentedAt: w.now(), sessionNonce }), TypeError);
  }
  w.writeStore("UPDATE operations SET terms = json_remove(terms, '$.protocol.sellerTransport') WHERE id = ?", undeclared.id);
  await assert.rejects(undeclared.call('agreementIdentity', { address: w.address }), refusal('seller_challenge_unavailable'));
  assert.equal(protocolOf(w, undeclared).identity, undefined);
  assert.equal(w.sent(BEGIN).length + w.sent(BOOTSTRAP).length, 0);
});

test('a challenge reply naming another job, buyer or challenge scope, or a nonce that is not 64 lowercase hex, is refused before the wallet is asked', async (t) => {
  const w = await world(t);
  await bootstrapped(w, w.purchase());
  const [{ host: otherAnswer }] = w.relayed(BOOTSTRAP), p = w.purchase(), delegation = await delegationRequested(w, p), at = w.now();
  const nonce = 'b'.repeat(64), lifetime = 600_000;
  const replies = [
    // The other job's own signed answer: it names that job, buyer request and challenge scope, not this one.
    () => otherAnswer,
    resignedSession(w, withChallenge(nonce.toUpperCase(), at + lifetime)),
    resignedSession(w, withChallenge(nonce.slice(1), at + lifetime)),
    resignedSession(w, withChallenge(nonce, at)),
    resignedSession(w, (answer) => ({ ...withChallenge(nonce, at + lifetime)(answer), jobId: 'TEST-other-job' })),
    resignedSession(w, withChallenge(nonce, undefined)),
  ];
  for (const reply of replies) {
    w.changeNext(BOOTSTRAP, reply);
    await assert.rejects(p.call('agreementDelegation', { delegationSignature: w.walletSign(delegation.delegation.message) }));
    assert.equal(protocolOf(w, p).identity, undefined, 'no presentation message was built');
    assert.equal(protocolOf(w, p).challenge, undefined);
  }
  assert.equal(w.sent(BOOTSTRAP).length, 1 + replies.length);
});

test('a challenge is never reused across jobs, and a new purchase gets a new challenge', async (t) => {
  const w = await world(t), first = w.purchase(), next = w.purchase();
  const a = await bootstrapped(w, first), b = await bootstrapped(w, next);
  const [nonceA, nonceB] = [protocolOf(w, first), protocolOf(w, next)].map((p) => p.identity.bundle.sessionNonce);
  assert.notEqual(nonceA, nonceB);
  assert.notEqual(a.presentation.message, b.presentation.message);
  assert.deepEqual(w.sent(BOOTSTRAP).map((request) => json(request.body).scope.jobId), [first.jobId, next.jobId]);
  const again = await first.call('agreementDelegation', { delegationSignature: w.walletSign(a.delegation.delegation.message) });
  assert.equal(again.message, null);
  assert.equal(w.sent(BOOTSTRAP).length, 2, 'and asks for none');
});

test('an absent, expired or wrong-scope delegation refuses the challenge and context with no new seller work and no extra approval', async (t) => {
  const w = await world(t), p = w.purchase(), other = w.purchase();
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: w.walletSign('TEST-no-delegation-requested') }), refusal('invalid_state'));
  const delegation = await p.call('agreementIdentity', { address: w.address });
  await assert.rejects(p.call('agreementPlan', { signature: w.walletSign('TEST-no-presentation') }), refusal('invalid_state'));
  const otherDelegation = await delegationRequested(w, other);
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: w.walletSign(otherDelegation.delegation.message) }), refusal('peer_delegation_signature_invalid'));
  w.advanceBoth(protocolOf(w, p).sessionDelegation.payload.expiresAt - DELEGATION_MARGIN_MS + 1 - w.now());
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: w.walletSign(delegation.delegation.message) }), refusal('seller_delegation_expiring'));
  assert.equal(protocolOf(w, p).sessionDelegation.signature, undefined, 'no delegation was accepted');
  assert.equal(w.sent(BOOTSTRAP).length, 0, 'no bootstrap command was sent');
  assert.deepEqual(protocolOf(w, p).sessionDelegation.payload, delegation.delegation.payload, 'one delegation payload per purchase, none minted again');
});

test('an expired delegation never requests a new challenge', async (t) => {
  const w = await world(t), p = w.purchase(), delegation = await delegationRequested(w, p);
  const signature = w.walletSign(delegation.delegation.message);
  w.gate(BOOTSTRAP, 'lose-answer');
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: signature }));
  assert.equal(typeof protocolOf(w, p).sessionDelegation.signature, 'string', 'the delegation was accepted before the challenge was sent');
  w.advanceBoth(protocolOf(w, p).sessionDelegation.payload.expiresAt + 1 - w.now());
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: signature }), refusal('seller_delegation_expiring'));
  assert.equal(w.sent(BOOTSTRAP).length, 1, 'only the first, failed attempt was sent');
});

test("two page requests for one purchase's bootstrap share one challenge", async (t) => {
  const w = await world(t), p = w.purchase(), delegation = await delegationRequested(w, p);
  const signature = w.walletSign(delegation.delegation.message);
  const [a, b] = await Promise.all([p.call('agreementDelegation', { delegationSignature: signature }), p.call('agreementDelegation', { delegationSignature: signature })]);
  assert.deepEqual([a.message, b.message].sort(), [protocolOf(w, p).identity.message, null].sort());
  assert.equal(issuedNonces(w).size, 1, 'the seller issued one challenge');
  assert.equal(new Set(w.sent(BOOTSTRAP).map((request) => request.body.toString('utf8'))).size, 1, 'every send carried the one stored body');
  const [, record] = w.records(p.id).find(([key]) => key === `session:${protocolOf(w, p).sessionBegin.requestId}-bootstrap`);
  assert.equal(record.bodyB64, w.sent(BOOTSTRAP)[0].body.toString('base64url'));
});

test('a repeat and a restart return null after the identity message is issued', async t => {
  const w = await world(t), p = w.purchase(), { delegation } = await delegationRequested(w, p);
  const delegationSignature = w.walletSign(delegation.message);
  const request = async () => (await p.call('agreementDelegation', { delegationSignature })).message;
  const first = await request();
  assert.match(first, /^dacs-bundle-presentation:v1:/);
  assert.equal(await request(), null);
  w.restart();
  assert.equal(await request(), null);
  assert.equal(protocolOf(w, p).identity.message, first);
  assert.equal(w.sent(BOOTSTRAP).length, 1);
});

test('a service killed after saving the identity message returns null on restart', async t => {
  const child = fork(new URL('./helpers/identity-service-child.mjs', import.meta.url));
  let saved;
  child.once('message', data => {
    saved = data;
    for (const file of [data.path, data.journal]) t.after(() => rmSync(dirname(file), { recursive: true, force: true }));
  });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  const fixture = await import('./helpers/wire-client-fixture.mjs');
  const w = await fixture.world(t), p = await fixture.delegatedPurchase(t, w, { resume: saved });
  const first = p.get().state.protocol.identity.message;
  assert.match(first, /^dacs-bundle-presentation:v1:/);
  assert.equal((await p.service.agreementDelegation(p.get(), saved.signature)).message, null);
  assert.equal(p.get().state.protocol.identity.message, first);
});

test('each wallet message is durable before it is returned and the identity message is returned once', async (t) => {
  const w = await world(t), p = w.purchase();
  // What a restarted process reads from the store right after the call returned.
  const stored = () => { w.restart(); return protocolOf(w, p); };
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  assert.equal(stored().sessionBegin.buyerProofMessage, begin.message);
  assert.equal((await p.call('agreementBeginRequest', { address: w.address })).message, begin.message);
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const first = await p.call('agreementIdentity', { address: w.address });
  assert.equal(stored().delegationMessage, first.delegation.message);
  assert.equal((await p.call('agreementIdentity', { address: w.address })).delegation.message, first.delegation.message);
  const delegationSignature = w.walletSign(first.delegation.message);
  const second = await p.call('agreementDelegation', { delegationSignature });
  assert.equal(stored().identity.message, second.message);
  assert.equal((await p.call('agreementDelegation', { delegationSignature })).message, null);
  const signature = w.walletSign(second.message);
  await p.call('agreementIdentityAccept', { presentationSignature: signature });
  const third = await p.call('agreementPlan', { signature });
  assert.equal(stored().planned.agreementMessage, third.request.agreementMessage);
  assert.equal((await p.call('agreementPlan', { signature })).request.agreementMessage, third.request.agreementMessage);
  assert.deepEqual([w.sent(BEGIN).length, w.sent(BOOTSTRAP).length], [1, 1]);
});

test('a cut before and after each checkpoint and each wallet response, then a restart, returns the same pending signing bytes and rebuilds no presentedAt or generatedAt', async (t) => {
  const w = await world(t), p = w.purchase(), beganAt = w.now();
  const restart = () => { w.restart(); w.advanceBoth(SKIPPED_MS); };
  // The begin message is saved with the challenge scope; its answer to the page is lost.
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  restart();
  assert.equal((await p.call('agreementBeginRequest', { address: w.address })).message, begin.message);
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  // The delegation message is saved; its answer to the page is lost.
  const delegation = await p.call('agreementIdentity', { address: w.address });
  restart();
  assert.equal((await p.call('agreementIdentity', { address: w.address })).delegation.message, delegation.delegation.message);
  // The delegation is saved; the process stops before the bootstrap command reaches the seller.
  const delegationSignature = w.walletSign(delegation.delegation.message);
  w.gate(BOOTSTRAP, 'lose-request');
  await assert.rejects(p.call('agreementDelegation', { delegationSignature }));
  const scope = protocolOf(w, p).challengeScope;
  assert.equal(scope.generatedAt, beganAt);
  // The seller issues the challenge; its answer is lost before the presentation is saved.
  restart();
  w.gate(BOOTSTRAP, 'lose-answer');
  await assert.rejects(p.call('agreementDelegation', { delegationSignature }));
  const lost = json(w.relayed(BOOTSTRAP).at(-1).host.body).sessionNonce;
  restart();
  const presentation = await p.call('agreementDelegation', { delegationSignature });
  assert.equal(new Set(w.sent(BOOTSTRAP).map((request) => request.body.toString('utf8'))).size, 1, 'every send carried the stored bytes');
  assert.deepEqual(protocolOf(w, p).challengeScope, scope, 'the stored challenge scope and its generatedAt are kept');
  assert.equal(protocolOf(w, p).identity.bundle.sessionNonce, lost, 'the seller answered the challenge it had already issued');
  const presentedAt = protocolOf(w, p).identity.bundle.presentedAt;
  // The presentation message is saved; the wallet's answer is lost.
  restart();
  assert.equal((await p.call('agreementDelegation', { delegationSignature })).message, null);
  assert.equal(protocolOf(w, p).identity.bundle.presentedAt, presentedAt);
  // The presentation is accepted; the plan save fails, and the process restarts.
  const signature = w.walletSign(presentation.message);
  await p.call('agreementIdentityAccept', { presentationSignature: signature });
  const accepted = protocolOf(w, p).buyerBundle;
  assert.equal(accepted.sessionNonce, lost);
  w.failWrites(({ state }) => state?.protocol?.planned !== undefined);
  await assert.rejects(p.call('agreementPlan', { signature }), /TEST the process stops/);
  w.failWrites(null);
  restart();
  await p.call('agreementPlan', { signature });
  assert.deepEqual(protocolOf(w, p).buyerBundle, accepted);
  assert.equal(w.sent(BOOTSTRAP).length, 3, 'one send per cut, each with the stored bytes');
});

test('two services sharing one store give one identity message and keep the accepted presentation', async (t) => {
  const w = await world(t), p = w.purchase(), one = on(w.service, p), two = on(w.secondService().service, p);
  const begin = await one('agreementBeginRequest', { address: w.address });
  await one('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const [d1, d2] = await Promise.all([one('agreementIdentity', { address: w.address }), two('agreementIdentity', { address: w.address })]);
  assert.equal(d1.delegation.message, d2.delegation.message);
  const delegationSignature = w.walletSign(d1.delegation.message);
  const [p1, p2] = await Promise.all([one('agreementDelegation', { delegationSignature }), two('agreementDelegation', { delegationSignature })]);
  assert.deepEqual([p1.message, p2.message].sort(), [protocolOf(w, p).identity.message, null].sort());
  assert.equal(issuedNonces(w).size, 1);
  const presentation = w.walletSign(p1.message ?? p2.message);
  await Promise.all([one('agreementIdentityAccept', { presentationSignature: presentation }), two('agreementIdentityAccept', { presentationSignature: presentation })]);
  const accepted = protocolOf(w, p).buyerBundle;
  // Both plan while the plan save fails, so the accepted presentation is all that is saved.
  w.failWrites(({ state }) => state?.protocol?.planned !== undefined);
  const failed = await Promise.allSettled([one('agreementPlan', { signature: presentation }), two('agreementPlan', { signature: presentation })]);
  w.failWrites(null);
  assert.deepEqual(failed.map((result) => result.status), ['rejected', 'rejected']);
  await assert.rejects(two('agreementPlan', { signature: `${presentation.slice(0, -4)}AAAA` }), refusal('bad_signature'));
  assert.deepEqual(protocolOf(w, p).buyerBundle, accepted, 'the accepted presentation is never replaced');
  const [r1, r2] = await Promise.all([one('agreementPlan', { signature: presentation }), two('agreementPlan', { signature: presentation })]);
  assert.equal(r1.request.agreementMessage, r2.request.agreementMessage);
  assert.deepEqual(protocolOf(w, p).buyerBundle, accepted);
});

test('a saved presentation answers the seller and plans the Agreement without another signature', async t => {
  const w = await world(t), p = w.purchase(), { presentation } = await bootstrapped(w, p);
  w.gate(wire.DACS_SELLER_SESSION_PATHS.identity, 'lose-request');
  await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: w.walletSign(presentation.message) }));
  const saved = protocolOf(w, p).buyerBundle;
  assert.ok(saved);
  w.restart();
  await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: null }), refusal('bad_signature'));
  await p.call('agreementIdentityAccept', {});
  await p.call('agreementPlan', {});
  assert.deepEqual(protocolOf(w, p).buyerBundle, saved);
});

test('an unused challenge past its expiry before the presentation is accepted is not rebuilt, and the bootstrap stops with no new wallet message', async (t) => {
  const w = await world(t), p = w.purchase();
  const { delegation, presentation } = await bootstrapped(w, p);
  const kept = protocolOf(w, p).identity;
  w.restart();
  w.advanceBoth(protocolOf(w, p).challenge.expiresAt - w.now());
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: w.walletSign(delegation.delegation.message) }), refusal('context_challenge_expired'));
  await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: w.walletSign(presentation.message) }), refusal('context_challenge_expired'));
  await assert.rejects(p.call('agreementPlan', { signature: w.walletSign(presentation.message) }), refusal('context_challenge_expired'));
  assert.deepEqual(protocolOf(w, p).identity, kept);
  assert.equal(protocolOf(w, p).buyerBundle, undefined);
  assert.equal(w.sent(BOOTSTRAP).length, 1, 'no new challenge was asked');
});

test('a purchase cancelled while its challenge request is in flight saves no presentation message', async (t) => {
  const w = await world(t), p = w.purchase(), delegation = await delegationRequested(w, p);
  const held = w.holdNext(BOOTSTRAP);
  const call = p.call('agreementDelegation', { delegationSignature: w.walletSign(delegation.delegation.message) });
  await held.reached;
  w.writeStore("UPDATE operations SET status = 'cancelled' WHERE id = ?", p.id);
  held.release();
  await assert.rejects(call, refusal('invalid_state'));
  assert.equal(protocolOf(w, p).identity, undefined);
  assert.equal(w.sent(BOOTSTRAP).length, 1);
});
