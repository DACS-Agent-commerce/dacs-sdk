// Requests the wire refuses when it opens them, before any reservation or agent call: a signature or a buyer key outside
// what an Ed25519 verifier may accept, a body that is not an object, a payment body naming another job than the signed one,
// and a proposal draft whose parties are malformed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { CLAIM_PREFIX, SESSION, continuingWorld, jobFor, proposeJob, world } from './helpers/wire-routes-world.mjs';
import { BAD_KEYS, IDENTITY_SIGNATURE, raisedS } from './helpers/ed25519-edge-cases.mjs';

const header64 = (envelope) => Buffer.from(canonicalize(envelope)).toString('base64url');
const envelopeOf = (header) => JSON.parse(Buffer.from(header, 'base64url'));
const summary = (answer) => ({ status: answer.status, error: answer.body.error, signed: answer.signed });

test('an authentication envelope that repeats a member or carries a number that does not survive parsing is refused unsigned, before any agent call', async (t) => {
  const w = await world(t), job = await proposeJob(w, 'envelope-tokens'), text = JSON.stringify(job.body);
  const payload = w.payloadFor(PATHS.proposals, text, { jobId: job.jobId, agreementHash: job.agreementHash });
  const raw = Buffer.from(w.headerFor(payload), 'base64url').toString();
  const unsafe = `"expiresAt":${Number.MAX_SAFE_INTEGER}`;
  const changed = { 'a repeated member': raw.replace('"payload":', '"payload":{},"payload":'), 'a repeated signature': raw.replace('"signature":', '"signature":"x","signature":'),
    'a number with more digits than a double keeps': raw.replace(/"expiresAt":\d+/, `${unsafe}1`) };
  for (const [name, edited] of Object.entries(changed)) {
    assert.notEqual(edited, raw, name);
    const refused = await w.send(PATHS.proposals, { text, header: Buffer.from(edited).toString('base64url') });
    assert.deepEqual(summary(refused), { status: 401, error: 'wire_json_rejected', signed: false }, name);
  }
  assert.equal(w.effects(), 0, 'nothing reached the agent');
  assert.equal((await w.send(PATHS.proposals, { text, header: Buffer.from(raw).toString('base64url') })).status, 200, 'the same envelope with no change is admitted');
});

test('a request signature with S at or above the group order is refused unsigned, and the same request signed normally is admitted', async (t) => {
  const w = await world(t), job = await proposeJob(w, 'raised-s');
  const text = JSON.stringify(job.body), payload = w.payloadFor(PATHS.proposals, text, { jobId: job.jobId, agreementHash: job.agreementHash });
  const envelope = envelopeOf(w.headerFor(payload));
  const refused = await w.send(PATHS.proposals, { text, header: header64({ ...envelope, signature: raisedS(envelope.signature) }) });
  assert.deepEqual(summary(refused), { status: 401, error: 'peer_signature_invalid', signed: false });
  assert.equal(w.effects(), 0, 'nothing reached the agent');
  assert.equal((await w.send(PATHS.proposals, { text, header: header64(envelope) })).status, 200, 'the unchanged signature is admitted');
});

test('a buyer key of small order or with y at or above the field prime never authenticates a request', async (t) => {
  const w = await world(t), job = await proposeJob(w, 'bad-keys'), text = JSON.stringify(job.body);
  for (const [name, key] of Object.entries(BAD_KEYS)) {
    const payload = w.payloadFor(PATHS.proposals, text, { jobId: job.jobId, agreementHash: job.agreementHash, buyerClaim: `${CLAIM_PREFIX}${key}` });
    const refused = await w.send(PATHS.proposals, { text, header: header64({ payload, signature: IDENTITY_SIGNATURE }) });
    assert.deepEqual(summary(refused), { status: 401, error: 'peer_signature_invalid', signed: false }, name);
  }
  assert.equal(w.effects(), 0, 'nothing reached the agent');
});

test('a signed request whose body is not an object is refused bad_request before any agent call, on the proposal and payment routes', async (t) => {
  const w = await continuingWorld(t), calls = w.effects();
  for (const path of [PATHS.proposals, PATHS.payments]) for (const body of [null, [], 4, 'TEST', true]) {
    // The buyer's wire signer refuses such a body, so the request is signed by hand over its exact bytes.
    const text = JSON.stringify(body), payload = w.payloadFor(path, text, { jobId: w.jobId, agreementHash: w.agreementHash });
    const answer = await w.send(path, { text, header: w.headerFor(payload) });
    assert.deepEqual({ status: answer.status, error: answer.body.error }, { status: 400, error: 'bad_request' }, `${path} ${text}`);
  }
  assert.equal(w.effects(), calls, 'nothing reached the agent');
});

test('a payment body naming another job than the signed one is refused peer_job_mismatch before any agent call', async (t) => {
  const w = await continuingWorld(t), calls = w.effects(), body = w.bodyFor(PATHS.payments);
  const refused = await w.post(PATHS.payments, { ...body, jobId: jobFor('another-job') }, { jobId: w.jobId, agreementHash: w.agreementHash });
  assert.deepEqual({ status: refused.status, error: refused.body.error }, { status: 409, error: 'peer_job_mismatch' });
  assert.equal(w.effects(), calls, 'nothing reached the agent');
});

test('a proposal whose draft carries malformed parties is refused with a definite 4xx before any agent call, direct or delegated', async (t) => {
  const w = await world(t), job = await proposeJob(w, 'malformed-parties');
  const delegation = w.delegationFor({ jobId: job.jobId, expiresAt: job.deadline });
  const plan = job.body.proposal.plan;
  const malformed = (parties) => ({ ...job.body, proposal: { ...job.body.proposal, plan: { ...plan, draft: { ...plan.draft, parties } } } });
  for (const [label, parties] of [['a null entry', [null]], ['a string', 'parties'], ['an object', {}]]) {
    const body = malformed(parties);
    const direct = await w.post(PATHS.proposals, body, { jobId: job.jobId, agreementHash: job.agreementHash });
    assert.deepEqual(summary(direct), { status: 422, error: 'peer_proposal_invalid', signed: true }, `direct: ${label}`);
    await w.verified(direct);
    const delegated = await w.post(PATHS.proposals, body, { jobId: job.jobId, agreementHash: job.agreementHash, delegation, signer: SESSION });
    assert.deepEqual(summary(delegated), { status: 409, error: 'peer_delegation_agreement_required', signed: true }, `delegated: ${label}`);
    await w.verified(delegated);
  }
  assert.equal(w.effects(), 0, 'nothing reached the agent');
  assert.deepEqual(w.rows(), { peer_effects: 0, peer_jobs: 0, kit_purchase_profiles: 0 }, 'nothing was reserved or kept');
  // Once the job is held, a delegated proposal with malformed parties still fails validateBody with 422 rather than 503.
  assert.equal((await job.post()).status, 200);
  const calls = w.effects();
  for (const [label, parties] of [['a null entry', [null]], ['a string', 'parties'], ['an object', {}]]) {
    const delegated = await w.post(PATHS.proposals, malformed(parties), { jobId: job.jobId, agreementHash: job.agreementHash, delegation, signer: SESSION });
    assert.deepEqual(summary(delegated), { status: 422, error: 'peer_proposal_invalid', signed: true }, `retained delegated: ${label}`);
    await w.verified(delegated);
  }
  assert.equal(w.effects(), calls, 'nothing reached the agent');
});
