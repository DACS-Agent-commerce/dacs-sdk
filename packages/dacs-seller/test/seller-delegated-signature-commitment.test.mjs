// The commitment signature route through a delegated host. A host composed with commitment on signature mints capabilities that
// name the route and mounts it as a command; every other host keeps the nine routes and refuses it at the capability gate. The
// buyer's signed CREATE travels as its JSON text, because the command's canonical bytes would sort its keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { commitmentBody, signedProjectionOfText } from '../src/dacs/commit-on-signature.mjs';
import { DELEGATED_COMMAND_ROUTES, delegatedCommandRoutes } from '../src/dacs/seller-delegated-capabilities.mjs';
import { createDelegatedSessionRoutes } from '../src/dacs/seller-delegated-sessions.mjs';
import { createEffectCommandRows } from '../src/dacs/seller-effect-rows.mjs';
import { commandRows } from './helpers/delegated-command-world.mjs';
import { delegatedHostWorld, transportPath, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { JOURNAL_LEASE_MS, proposeJob, stubAgent, world } from './helpers/wire-routes-world.mjs';

const { proposals: PROPOSALS, commitments: COMMITMENTS, commitmentSignature: SIGNATURE } = DACS_SELLER_HTTP_PATHS;
const NOT_BOOLEAN = { name: 'TypeError', message: 'commitOnSignature must be boolean' };
const escapedDuplicate = '{"hash":1,"\\u0068ash":2}';
const underflow = '{"amount":1e-400}';

test('only a two-sided order requires distinct decoded names and exact numbers in the projection text', async () => {
  const payload = { jobId: 'TEST-job', agreement: {} }, asked = [];
  const rebuild = (twoSided, signedProjectionText) => createEffectCommandRows({ agent: stubAgent(), publicSignedCreates: null, commitOnSignature: true,
    twoSidedOrder: (jobId) => { asked.push(jobId); return twoSided; } }).commitmentSignature.rebuild({ jobId: 'TEST-job', payload: { ...payload, signedProjectionText } });
  for (const text of ['{"hash":1,"hash":2}', escapedDuplicate, underflow]) {
    assert.deepEqual(signedProjectionOfText(text), JSON.parse(text), text);
    assert.deepEqual(commitmentBody({ ...payload, signedProjectionText: text }), { ...payload, signedProjection: JSON.parse(text) }, text);
    assert.equal((await rebuild(false, text)).wireBody.signedProjectionText, text);
    assert.equal(signedProjectionOfText(text, true), undefined, text);
    assert.throws(() => commitmentBody({ ...payload, signedProjectionText: text }, true), { code: 'bad_request', status: 400 }, text);
    await assert.rejects(rebuild(true, text), { code: 'bad_request', status: 400 }, text);
  }
  assert.deepEqual(new Set(asked), new Set(['TEST-job']));
  assert.equal(JSON.stringify(signedProjectionOfText('{"z":1,"a":2}', true)), '{"z":1,"a":2}', 'the key order is kept');
});

// What a refused signature commitment must leave as it was: no proof read, row, signature or agent run.
const effects = (w) => ({ proofReads: w.counts.proofReads, delegatedSignatures: w.counts.delegatedSignatures, responseSignatures: w.counts.responseSignatures,
  signatureCommitments: w.counts.signatureCommitments, rows: commandRows({ path: transportPath(w.native.dataDirectory) }).length });
// The routes each capability the host minted stores, in mint order.
const mintedRoutes = (w) => withDatabase(transportPath(w.native.dataDirectory), (db) => db.prepare('SELECT scope FROM seller_delegated_capabilities ORDER BY rowid').all())
  .map(({ scope }) => JSON.parse(scope).allowedRoutes);
// A session of `w` whose proposal was answered and bound.
const boundSession = async (w) => {
  const s = await w.session();
  const proposal = await w.command(s, { route: PROPOSALS, requestId: `TEST-proposal-${s.jobId}`, payload: await w.payload(s, PROPOSALS) });
  assert.equal(proposal.status, 200, proposal.text);
  assert.equal(typeof s.agreementHash, 'string', 'the proposal bound the Agreement');
  return s;
};
const refusedWith = (answer, status, code, leg) => assert.deepEqual([answer.status, answer.json.error, answer.peerHeader], [status, code, null], leg);

test('with commitment on signature, a delegated signature commitment reaches the seller once and answers commitment-held, and a repeat of its request ID makes no second commitment', async (t) => {
  const w = await paidDelegatedHostWorld(t, { commitOnSignature: true }), s = await boundSession(w), payload = await w.payload(s, SIGNATURE);
  const signed = JSON.parse(payload.signedProjectionText);
  assert.notEqual(JSON.stringify(Object.keys(signed.content)), JSON.stringify(Object.keys(signed.content).sort()), 'the CREATE keeps the node\'s unsorted key order');
  const first = await w.command(s, { route: SIGNATURE, requestId: 'TEST-signature-1', payload });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.result.answer.status, 'commitment-held');
  await w.verifyPeer(first.text, first.peerHeader);
  assert.equal(w.counts.signatureCommitments, 1, 'the command reached the agent once');
  const repeat = await w.command(s, { route: SIGNATURE, requestId: 'TEST-signature-1', payload });
  assert.deepEqual([repeat.status, repeat.text], [first.status, first.text], 'the repeat answers the stored text');
  assert.equal(w.counts.signatureCommitments, 1, 'the repeat made no second commitment');
});

test('a delegated signature commitment sent before the seller bound an Agreement is refused session_agreement_unbound with no signature or command row', async (t) => {
  const w = await paidDelegatedHostWorld(t, { commitOnSignature: true }), s = await w.session(), before = effects(w);
  const answer = await w.command(s, { route: SIGNATURE, requestId: 'TEST-signature-early', payload: { jobId: s.jobId, agreement: {}, signedProjectionText: '{}' } });
  refusedWith(answer, 409, 'session_agreement_unbound', 'the early commitment');
  assert.deepEqual(effects(w), before, 'no proof read, row, signature or agent run');
});

test('a delegated host that does not commit on signature refuses a signature commitment command before any seller work', async (t) => {
  const w = await paidDelegatedHostWorld(t), s = await boundSession(w), payload = await w.payload(s, SIGNATURE), before = effects(w);
  const answer = await w.command(s, { route: SIGNATURE, requestId: 'TEST-signature-off', payload });
  refusedWith(answer, 409, 'seller_session_request_conflict', 'the route outside the capability');
  assert.deepEqual(effects(w), before, 'no proof read, row, signature or agent run');
});

test('the delegated route list and the effect rows add the signature commitment route only for a true commitOnSignature and refuse any other value', async (t) => {
  await t.test('the route list', () => {
    assert.equal(delegatedCommandRoutes(false), DELEGATED_COMMAND_ROUTES);
    const ten = delegatedCommandRoutes(true);
    assert.ok(Object.isFrozen(ten));
    assert.deepEqual(ten, [...DELEGATED_COMMAND_ROUTES, SIGNATURE]);
    for (const value of ['yes', undefined]) assert.throws(() => delegatedCommandRoutes(value), NOT_BOOLEAN, String(value));
  });

  await t.test('the effect rows', () => {
    const rows = (commitOnSignature) => createEffectCommandRows({ agent: stubAgent(), publicSignedCreates: null, commitOnSignature });
    const five = ['proposal', 'commitment', 'payment', 'bundleRequest', 'countersignature'];
    assert.deepEqual(Object.keys(createEffectCommandRows({ agent: stubAgent(), publicSignedCreates: null })), five, 'the default has five rows');
    assert.deepEqual(Object.keys(rows(false)), five);
    const six = rows(true);
    assert.deepEqual(Object.keys(six), [...five, 'commitmentSignature']);
    assert.deepEqual([six.commitmentSignature.path, Object.hasOwn(six.commitmentSignature, 'afterEffect')], [SIGNATURE, false]);
    assert.throws(() => rows('yes'), NOT_BOOLEAN);
  });

  await t.test('the session routes and the HTTP handler refuse a non-boolean option', async (t) => {
    assert.throws(() => createDelegatedSessionRoutes({ commitOnSignature: 'yes' }), NOT_BOOLEAN, 'before any other option is read');
    const routes = await delegatedHostWorld(t, { routeOptions: (options) => ({ ...options, commitOnSignature: 'yes' }) });
    await assert.rejects(routes.start(), NOT_BOOLEAN, 'the session routes');
    const handler = await delegatedHostWorld(t, { handlerOptions: (_agent, options) => ({ ...options, commitOnSignature: 'yes' }) });
    await assert.rejects(handler.start(), NOT_BOOLEAN, 'the HTTP handler');
  });

  await t.test('a host that commits on signature mints the ten routes and mounts the route; the shipped composition mints the nine', async (t) => {
    const on = await paidDelegatedHostWorld(t, { commitOnSignature: true });
    await on.session();
    assert.deepEqual(mintedRoutes(on), [delegatedCommandRoutes(true)]);
    const off = await paidDelegatedHostWorld(t);
    await off.session();
    assert.deepEqual(mintedRoutes(off), [DELEGATED_COMMAND_ROUTES]);
  });
});

test('a signature commitment whose projection text is missing, not a string, not JSON or not an object, or that also carries an object projection, is refused bad_request before any work, and a text request is parsed with its key order', async (t) => {
  await t.test('through a delegated host: no row, signature or dispatch', async (t) => {
    const w = await paidDelegatedHostWorld(t, { commitOnSignature: true }), s = await boundSession(w), payload = await w.payload(s, SIGNATURE);
    const { signedProjectionText, ...withoutText } = payload;
    const legs = [['no text', withoutText], ['a number', { ...payload, signedProjectionText: 7 }], ['not JSON', { ...payload, signedProjectionText: '{"hash":' }],
      ['an array', { ...payload, signedProjectionText: '[1]' }], ['a string', { ...payload, signedProjectionText: '"TEST"' }], ['null', { ...payload, signedProjectionText: 'null' }],
      ['both members', { ...payload, signedProjection: JSON.parse(signedProjectionText) }]];
    for (const [leg, body] of legs) {
      const before = effects(w);
      refusedWith(await w.command(s, { route: SIGNATURE, requestId: `TEST-signature-${leg.replaceAll(' ', '-')}`, payload: body }), 400, 'bad_request', leg);
      assert.deepEqual(effects(w), before, `${leg}: no proof read, row, signature or agent run`);
    }
  });

  for (const [route, method, extra] of [[SIGNATURE, 'commitOnSignature', { agreement: {} }], [COMMITMENTS, 'commit', {}]]) {
    await t.test(`${route}: a bad text reserves nothing, a text is parsed with its key order, and an object projection is taken as before`, async (t) => {
      const w = await world(t), job = await proposeJob(w, 'signature-text'), bodies = [];
      assert.equal((await job.post()).status, 200);
      w.agent[method] = async (body) => { bodies.push(body); return { status: 'committed', jobId: body.jobId }; };
      const scope = { jobId: job.jobId, agreementHash: job.agreementHash }, text = JSON.stringify({ z: 1, a: { y: 2, b: 3 } });
      for (const bad of [7, '{"z":', '[1]', 'null']) {
        const rows = w.rows(), refused = await w.post(route, { jobId: job.jobId, ...extra, signedProjectionText: bad }, scope);
        assert.deepEqual([refused.status, refused.body.error], [400, 'bad_request'], String(bad));
        assert.deepEqual(w.rows(), rows, `${bad}: nothing was reserved`);
      }
      const both = await w.post(route, { jobId: job.jobId, ...extra, signedProjection: {}, signedProjectionText: text }, scope);
      assert.deepEqual([both.status, both.body.error, bodies.length], [400, 'bad_request', 0], 'both members');
      assert.equal((await w.post(route, { jobId: job.jobId, ...extra, signedProjectionText: text }, scope)).status, 200);
      assert.deepEqual(Object.keys(bodies[0]), ['jobId', ...Object.keys(extra), 'signedProjection'], 'the agent takes the projection, not its text');
      assert.equal(JSON.stringify(bodies[0].signedProjection), text, 'with the text\'s key order');
      const objectJob = await proposeJob(w, 'signature-object');
      assert.equal((await objectJob.post()).status, 200);
      const objectBody = { jobId: objectJob.jobId, ...extra, signedProjection: { z: 1 } };
      assert.equal((await w.post(route, objectBody, { jobId: objectJob.jobId, agreementHash: objectJob.agreementHash })).status, 200);
      assert.deepEqual(bodies[1], objectBody, 'an object projection reaches the agent unchanged');
    });

    await t.test(`${route}: a reserved text request whose answer was lost reconciles with the parsed projection and answers the same commitment`, async (t) => {
      const w = await world(t), job = await proposeJob(w, 'signature-reconcile'), text = JSON.stringify({ z: 1, a: 2 }), reconciled = [];
      assert.equal((await job.post()).status, 200);
      const body = { jobId: job.jobId, ...extra, signedProjectionText: text }, scope = { jobId: job.jobId, agreementHash: job.agreementHash };
      w.agent.retains = true;
      w.agent[method] = async () => { throw new Error('TEST the answer is lost after the commitment'); };
      const lost = await w.post(route, body, scope);
      assert.deepEqual([lost.status, lost.body.error], [503, 'operation_uncertain'], 'the first answer is lost');
      w.agent.reconcileTransport = async ({ request, body: given, transport }) => {
        reconciled.push(given);
        transport.claim();
        await transport.settle({ disposition: 'present', status: 200, value: { status: 'committed', jobId: request.jobId }, settle: true });
      };
      w.state.time += JOURNAL_LEASE_MS;
      const retried = await w.post(route, body, scope);
      assert.deepEqual([retried.status, retried.body], [200, { status: 'committed', jobId: job.jobId }], 'the commitment, not operation_uncertain');
      assert.equal(reconciled.length, 1, 'the retry reconciled the reserved request');
      assert.deepEqual([Object.hasOwn(reconciled[0], 'signedProjectionText'), JSON.stringify(reconciled[0].signedProjection)], [false, text], 'the agent takes the parsed projection');
    });
  }
});
