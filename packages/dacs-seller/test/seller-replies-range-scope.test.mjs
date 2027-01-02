// A seller with a price range signs its reply inside the scope of the buyer's delegation. An ordinary seller enters no scope.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { createBootstrapScopes } from '../src/dacs/bootstrap-scope.mjs';
import { createRefusedMessageLimit } from '../src/dacs/seller-presentation.mjs';
import { createSellerReplies } from '../src/dacs/seller-replies.mjs';
import { PIN } from './helpers/delegated-custody-fixture.mjs';
import { bytes } from './helpers/seller-replies-store.mjs';
import { ENDPOINT, buyer, pendingIdentity, seller, sessionAnswerWorld } from './helpers/session-answer-world.mjs';

const path = DACS_SELLER_SESSION_PATHS.replies ?? '/dacs/v1/sessions/replies';

for (const range of [true, false]) test(range
  ? 'a range seller enters the delegation scope only while it signs its reply'
  : 'an ordinary seller signs its reply without entering a scope', async t => {
  const w = await sessionAnswerWorld(t), { internals } = w.custody, { db, transaction } = internals;
  const now = () => w.clock.time, entered = [], during = [];
  const scopes = createBootstrapScopes({ sellerClaim: seller.claim, listingPin: PIN, maxConcurrent: 2,
    retainedJob: jobId => ({ jobId, state: 'settled', contextOutcome: 'success', buyer: buyer.claim, seller: seller.claim, listingPin: PIN }) });
  const { jobId, delegation, minted } = await pendingIdentity(w, 1);
  const wire = { ...w.wire, binding: w.binding, policyDigest: null, tuple: id => w.store.purchaseProfile(id),
    ...(range && { range: { seller: seller.claim, listingPin: PIN, openEnded: true } }),
    bootstrap: { current: scopes.current, enter(header, at) { entered.push(at); return scopes.enter(header, at); } },
    readSigner(purpose, body, live, evidence) { during.push(scopes.current(jobId)); return w.wire.readSigner(purpose, body, live, evidence); } };
  const { handler, counterparty } = createSellerReplies({ internals, capabilityStore: w.capabilities, hostLease: w.lease, wire,
    publicEndpoint: ENDPOINT, now, messageLimit: createRefusedMessageLimit({ db, transaction, now }) });
  const control = new AbortController();
  t.after(() => control.abort());
  counterparty.issueChallenge({ jobId, buyer: buyer.claim, seller: seller.claim, idempotencyKey: '00000000-0000-4000-8000-000000000001' },
    { signal: control.signal }).catch(() => {});
  const request = { jobId, requestId: 'TEST-begin-1-reply-1', capability: minted.capability, delegation, answer: null };
  const reply = await handler({ body: request, rawBody: bytes(request), signal: control.signal, connection: 'loopback' });
  assert.equal(reply.status, 200);
  assert.ok(reply.proofHeader);
  assert.ok(during.length > 0);
  if (range) {
    assert.deepEqual(entered, [path]);
    for (const scope of during) assert.deepEqual(scope, { jobId, buyer: buyer.claim, seller: seller.claim, listingPin: PIN });
  } else {
    assert.deepEqual(entered, []);
    assert.ok(during.every(scope => scope === null));
  }
  assert.equal(scopes.current(jobId), null);
});
