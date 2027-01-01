import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Load the private wire in this test process only. Use its real envelope and delegation checks.
const hook = registerHooks({ load(url, context, next) {
  if (url === new URL('../../../dist/wire/revision.js', import.meta.url).href)
    return { format: 'module', source: 'export const phaseOneWire = true;', shortCircuit: true };
  return next(url, context);
} });
const { canonicalize } = await import('@kynesyslabs/dacs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { createDelegatedCommands } = await import('../src/dacs/seller-delegated-commands.mjs');
const { world, PATHS, SESSION, derive, jobFor } = await import('./helpers/wire-routes-world.mjs');
hook.deregister();

test('changed delegated progress reopens only a saved two-sided payment and signs its current answer', async t => {
  const w = await world(t);
  const jobId = jobFor('payment'), route = PATHS.payments;
  const payload = w.payloadFor(route, '{}', { jobId, agreementHash: derive(jobId) });
  const delegation = w.delegationFor({ jobId, expiresAt: payload.expiresAt });
  const header = w.headerFor(payload, { signer: SESSION, delegation });
  const envelope = JSON.parse(Buffer.from(header, 'base64url'));
  const request = { jobId, route }, text = canonicalize({ request, result: { answer: { status: 'held', reason: 'payment_evidence_pending' } } });
  const stored = { status: 200, text, peerHeader: null, derivedHeader: Buffer.from(canonicalize({ envelope, request })).toString('base64url') };
  const signed = [];
  const store = sellerStoreInternals(w.handle.store);
  store.transaction(() => store.keepPurchaseProfileWithin(jobId, payload.profile));
  const replay = async id => {
    const mount = createDelegatedCommands({
      delegatedCommands: { handlers: {}, command: async () => ({ ...stored }) },
      wire: w.handle.wire,
      auth: { sign: async (p, status, body) => { signed.push([p.jobId, status, body]); return 'current'; } },
      write: (_res, status, _headers, body) => ({ status, body }),
      refuseUnsigned: (_res, error) => error.code,
    });
    return mount.serve({ destroy: () => 'closed' }, null, { scope: { jobId: id, buyer: payload.buyer }, body: { route } }, {});
  };
  assert.ok(payload.profile.modules);
  assert.deepEqual(await replay(jobId), { status: 200, body: text });
  w.reopen();
  assert.deepEqual(await replay(jobId), { status: 200, body: text });
  assert.equal(await replay(jobFor('next')), 'closed');
  sellerStoreInternals(w.handle.store).db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?')
    .run(canonicalize({ ...payload.profile, modules: null }), jobId);
  assert.notDeepEqual(await replay(jobId), { status: 200, body: text });
  assert.deepEqual(signed, [[jobId, 200, text], [jobId, 200, text]]);
});
