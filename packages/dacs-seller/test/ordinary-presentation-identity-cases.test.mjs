// The identity step of a one-sided purchase over HTTP: a refused answer leaves the buyer's challenge open, also after a restart and
// beside a two-sided purchase on the same seller, whose challenge a foreign answer uses up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { canonicalize } from '@kynesyslabs/dacs';
import { BOOTSTRAP_PATH, IDENTITY_PATH, beginWorld, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

const OTHER = testWallet(13);
const stateOf = (w, nonce) => withDatabase(w.path, (db) => db.prepare('SELECT state FROM kit_challenges WHERE nonce = ?').get(nonce)?.state);
// Saves an order whose challenge the one-sided host issued as a two-sided one on that host.
const saveAsTwoSided = (path, jobId) => withDatabase(path, (db) => {
  for (const { nonce, evaluationInputs } of db.prepare('SELECT nonce, evaluationInputs FROM kit_challenges WHERE jobId = ?').all(jobId)) {
    db.prepare('UPDATE kit_challenges SET evaluationInputs = ? WHERE nonce = ?').run(canonicalize({ ...JSON.parse(evaluationInputs), profile: FIXTURE_PROFILE }), nonce);
  }
});

async function started(t) {
  const w = await beginWorld(t);
  await w.start();
  return w;
}
/** Purchase `n` up to the seller's challenge. */
async function challenged(w, n) {
  const jobId = jobOf(n), begin = w.body({ requestId: `TEST-begin-${n}`, jobId });
  const answer = await w.post(begin);
  assert.equal(answer.status, 200, answer.bytes.toString('utf8'));
  const { claim } = answer.json, delegation = w.delegation({ claim, jobId });
  const bootstrap = await w.post({ requestId: `TEST-bootstrap-${n}`, scope: begin.scope, claim, delegation }, { path: BOOTSTRAP_PATH });
  assert.equal(bootstrap.status, 200, bootstrap.bytes.toString('utf8'));
  const nonce = bootstrap.json.sessionNonce;
  const identify = (tag, bundle = w.bundle({ sessionNonce: nonce })) => w.post({ requestId: `TEST-identity-${n}-${tag}`, scope: begin.scope, claim, sessionNonce: nonce,
    delegation, buyerIdentityBundle: bundle }, { path: IDENTITY_PATH });
  return { jobId, nonce, identify };
}
async function restarted(w) {
  await w.running().close();
  await w.start();
}
const refused = (answer, code) => assert.deepEqual([answer.status, answer.json.error], [409, code]);

test('a one-sided purchase keeps its challenge after a foreign presenter, a second claim and an unknown kind, also after a restart', async (t) => {
  const w = await started(t), s = await challenged(w, 1);
  const { ref } = w.bundle({ sessionNonce: s.nonce }).claims[0];
  const foreign = w.bundle({ sessionNonce: s.nonce, actor: OTHER });
  const twoClaims = w.bundle({ sessionNonce: s.nonce, change: { claims: [{ ref }, { ref: OTHER.claim }] } });
  const unknownKind = { ...w.bundle({ sessionNonce: s.nonce }), presentation: { kind: 'siwd', message: 'TEST', signature: 'TEST', address: 'TEST' } };
  for (const round of ['first', 'restarted']) {
    refused(await s.identify(`foreign-${round}`, foreign), 'peer_context_mismatch');
    refused(await s.identify(`claims-${round}`, twoClaims), 'buyer_bundle_unauthenticated');
    refused(await s.identify(`kind-${round}`, unknownKind), 'buyer_bundle_unauthenticated');
    assert.equal(stateOf(w, s.nonce), 'issued', round);
    if (round === 'first') await restarted(w);
  }
  const good = await s.identify('good');
  assert.equal(good.status, 200, good.bytes.toString('utf8'));
  assert.equal(typeof good.json.capability, 'string');
  assert.equal((await (await challenged(w, 2)).identify('good')).status, 200, 'the next purchase goes the same way');
});

test('a foreign presenter uses up the challenge of the two-sided purchase only, not that of its one-sided neighbour', async (t) => {
  const w = await started(t), one = await challenged(w, 1), two = await challenged(w, 2);
  saveAsTwoSided(w.path, two.jobId);
  const foreign = (s) => s.identify('foreign', w.bundle({ sessionNonce: s.nonce, actor: OTHER }));
  for (const s of [one, two]) assert.equal((await foreign(s)).status, 409);
  assert.deepEqual([stateOf(w, one.nonce), stateOf(w, two.nonce)], ['issued', 'failed']);
  await restarted(w);
  assert.equal((await one.identify('good')).status, 200);
  assert.equal((await two.identify('good')).status, 409);
  const next = await challenged(w, 3);
  saveAsTwoSided(w.path, next.jobId);
  assert.equal((await next.identify('good')).status, 200, 'a two-sided purchase with the right answer goes through');
});
