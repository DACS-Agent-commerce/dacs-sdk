import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { storedWorld, PATHS, bodyFor } from './helpers/stored-request-fixture.mjs';
import { signatureCommitmentAnchor } from '../src/dacs/commit-on-signature.mjs';
const P = PATHS.proposals;
const timeout = e => e.causeCode === 'timeout';

for (const boundary of ['storage', 'evidence', 'authority', 'stop-check', 'host-sign', 'signed', 'check']) {
  test(`one absolute deadline stops a send after ${boundary} consumes the budget`, async t => {
    t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
    const s = await storedWorld(t); let authentication = s.auth, requestRecords = s.records(), path = P;
    // At the default block interval, proposals budget two inclusions and fixture payments three.
    const budgetMs = boundary === 'evidence' ? 105_000 : 75_000;
    if (boundary === 'storage') requestRecords = { ...requestRecords, start(...args) { const attempt = s.records().start(...args); s.advance(budgetMs); return attempt; } };
    if (boundary === 'authority') s.w.state.gate = async () => { s.advance(budgetMs); };
    if (boundary === 'evidence') {
      path = PATHS.payments;
      const bytes = value => Buffer.from(canonicalize(value));
      authentication = s.w.signedPeerAuthentication({ ...s.w.options, evidence: async () => {
        s.advance(budgetMs); return { commitment: bytes(s.made.anchored), agreement: bytes(s.made.agreement), signedListing: bytes(s.made.listing) };
      } });
    }
    if (boundary === 'stop-check') s.w.requests.control.onStop = () => { s.advance(budgetMs); };
    if (boundary === 'host-sign') authentication = s.w.signedPeerAuthentication({ ...s.w.options, sessionSigner: { claim: s.w.session.claim,
      async sign(bytes) { s.w.state.signs.push(bytes); s.advance(budgetMs); return s.w.session.sign(bytes); } } });
    if (boundary === 'signed') authentication = { ...s.auth, async request(...args) { const signed = await s.auth.request(...args); s.advance(budgetMs); return signed; } };
    if (boundary === 'check') requestRecords = { ...requestRecords, start(...args) { const attempt = s.records().start(...args); return { ...attempt, check() { attempt.check(); s.advance(budgetMs); } }; } };
    const client = s.client({ authentication, requestRecords });
    await assert.rejects(client.request(path, bodyFor(path)), timeout);
    assert.equal(s.fetches.length, 0); assert.equal(client.failureCause, 'timeout');
    assert.equal(s.w.state.signs.length, ['host-sign', 'signed', 'check'].includes(boundary) ? 1 : 0);
    assert.equal(s.record(path).attempts, 1); assert.equal(s.record(path).clearAttempts, 1);
  });
}

test('a failed signer is never retried as an unknown dispatch', async t => {
  const s = await storedWorld(t); let signs = 0;
  const authentication = s.w.signedPeerAuthentication({ ...s.w.options, sessionSigner: { claim: s.w.session.claim, sign() { signs++; throw new Error('TEST-sign'); } } });
  await assert.rejects(s.client({ authentication }).propose(bodyFor(P)), e => e.causeCode === 'client-sign' && e.answerClass === 'not-sent');
  assert.equal(signs, 1); assert.equal(s.fetches.length, 0); assert.equal(s.record(P).clearAttempts, 1);
});

test('a swallowed signature-request failure records its bounded class and cause in a neutral event', async t => {
  const s = await storedWorld(t);
  const client = s.client({ respond() { throw Object.assign(new Error('TEST-network'), { code: 'ECONNRESET' }); } });
  let done;
  const seller = { ...client, commitOnSignature(...args) { done = client.commitOnSignature(...args); return done; } };
  const anchor = signatureCommitmentAnchor({ onCreateAuthorized(_input, fn) { fn({ version: 1 }); }, async anchorAgreement() { return {}; } }, seller, true);
  await anchor.anchorAgreement({ artifact: { jobId: s.w.job.jobId } });
  await assert.rejects(done); await new Promise(resolve => setImmediate(resolve));
  const event = s.p.ops.history(s.p.op.id).find(e => e.type === 'seller_request_failed');
  assert.ok(event); assert.deepEqual(event.data, { code: 'seller_unavailable', answerClass: 'unknown', causeCode: 'network' });
});


test('an already exhausted deadline creates no attempt and never calls the signer', async t => {
  const s = await storedWorld(t);
  const client = s.client({ timeoutMs: 0 });
  await assert.rejects(client.propose(bodyFor(P)), timeout);
  assert.equal(s.record(P), undefined); assert.equal(s.w.state.signs.length, 0); assert.equal(s.fetches.length, 0);
  assert.equal(client.failureCause, 'timeout'); assert.equal(client.failureDispatched, false);
});

test('authenticated read calls have no stored attempt and send once', async t => {
  const s = await storedWorld(t);
  await assert.rejects(s.client({ respond: init => s.reply(init, 503, { error: 'seller_effect_pending' }) }).agreementState({ jobId: s.w.job.jobId }));
  assert.equal(s.record(PATHS.state), undefined); assert.equal(s.fetches.length, 1);
});
