import assert from 'node:assert/strict';
import { register } from 'node:module';
import '../../../test/wire/privateProfile.mjs';
import { nodeTests } from '../../../test/ingress/consumers/node-tests.mjs';
import { prepareSdk } from '../../../test/ingress/consumers/sdk.mjs';
import { resultRun } from '../../../test/ingress/result-rows.mjs';

// The seller doctor selects its profile check independently of the SDK's wire revision.
const run = resultRun('sdk-seller');
register('../../../test/kit-client/whole-purchase-mode.mjs', import.meta.url, {
  data: { only: 'host', sellerRoot: run?.packageRoot },
});
if (!run) await import('../../../test/ingress/consumers/source-client.mjs');
const { createSellerAgentClient, SellerRefusedError } = await import('../src/dacs/seller-http.mjs');
const { exchange } = await import('./helpers/d5-http-fixture.mjs');
const { PATHS, proposeJob, world } = await import('./helpers/wire-routes-world.mjs');
const runExamples = await prepareSdk('sdk-seller');
let publish;
const test = nodeTests(() => publish);
test('answers the shared seller examples', async () => {
  publish = await runExamples();
});

const NONCE = 'ab'.repeat(32);

test('an exact proposal reaches the agent once', async t => {
  const w = await world(t);
  const job = await proposeJob(w, 'exact-proposal');
  assert.equal((await job.post()).status, 200);
  assert.equal(w.effects(), 1);
});

test('a loopback refusal with a repeated JSON name leaves the outcome unknown', async () => {
  const fetchImpl = async () => new Response('{"error":"job_closed","\\u0065rror":"job_closed"}',
    { status: 409, headers: { 'content-type': 'application/json' } });
  const client = createSellerAgentClient({ url: 'http://127.0.0.1', fetchImpl });
  await assert.rejects(client.propose({}), { code: 'seller_unavailable' });
});

test('a body that is not exact JSON is refused with the code alone and repeats nothing of it', async (t) => {
  const w = await world(t);
  const text = Buffer.from(`{"nonce":"${NONCE}","nonce":"${NONCE}"}`);
  const res = await exchange(w.handle.handler, { url: PATHS.proposals, text });
  assert.equal(res.status, 400);
  assert.equal(res.text, '{"error":"bad_json"}');
  assert.equal(w.effects(), 0);
});

test('a refusal is shown to the loopback client as a plain code and a fixed sentence, with nothing else the seller wrote', async () => {
  for (const error of ['job_closed', NONCE, Buffer.from(NONCE, 'hex').toString('base64url')]) {
    const fetchImpl = async () => Response.json({ error, message: `refused ${NONCE}` }, { status: 409 });
    const client = createSellerAgentClient({ url: 'http://127.0.0.1', fetchImpl });
    const code = error === 'job_closed' ? error : 'seller_refusal_invalid';
    await assert.rejects(client.propose({}), (failure) => {
      assert.ok(failure instanceof SellerRefusedError);
      assert.equal(failure.status, 409);
      assert.equal(failure.code, code);
      assert.equal(failure.message, `the seller refused this request: ${code}`);
      return true;
    });
  }
});
