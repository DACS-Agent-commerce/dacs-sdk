// A held two-sided order through a delegated host's command route (seller-delegated-commands.mjs), over real HTTP. The host is the shipped
// two-sided one, and its own context route saves the buyer's admission that marks the order. The same commands of an ordinary order, which
// is never held, are in delegated-commands.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import 'better-sqlite3';
// The private build and its host are chosen before the SDK is loaded.
import { twoSidedHostSource as hostSource } from './helpers/two-sided-own-run.mjs';
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { SellerTransportError } = await import('../src/dacs/seller-transport-auth.mjs');
const { orderKindOf } = await import('../src/dacs/seller-transport-reads.mjs');
const { transportPath, withDatabase } = await import('./helpers/delegated-custody-fixture.mjs');
const { paidDelegatedHostWorld } = await import('./helpers/delegated-host.mjs');
const { assertUnsigned } = await import('./helpers/payment-expiry-world.mjs');

const { contextChallenge: CHALLENGE_PATH, context: CONTEXT_PATH, proposals: PROPOSALS_PATH, state: STATE_PATH } = DACS_SELLER_HTTP_PATHS;

test('held commands stay unsigned and resume with the same request ID', async (t) => {
  let states = 0;
  const onAgent = (agent) => { const run = agent.agreementState; agent.agreementState = (...args) => { states++; return run.apply(agent, args); }; };
  const w = await paidDelegatedHostWorld(t, { hostSource, onAgent, nativeOptions: { vetMode: 'counterparty', policyDigest: sha256Hex('TEST policy') } });
  const s = await w.session();
  for (const route of [CHALLENGE_PATH, CONTEXT_PATH]) {
    const opened = await w.command(s, { route, requestId: `TEST-${route.split('/').pop()}-${s.jobId}`, payload: {} });
    assert.equal(opened.status, 200, opened.text);
  }
  const kind = withDatabase(transportPath(w.native.dataDirectory), (db) => orderKindOf({ db, get: (sql, ...values) => db.prepare(sql).get(...values), immediate: (read) => read() }, s.jobId));
  assert.equal(kind, 'two-sided');
  const request = await w.payload(s, PROPOSALS_PATH);
  const proposal = { route: PROPOSALS_PATH, requestId: 'TEST-proposal-held', payload: request };
  const state = { route: STATE_PATH, requestId: 'TEST-state-held', payload: { transportIdentity: request.transportIdentity } };
  for (const [command, route, calls] of [[proposal, 'proposal', () => w.counts.baseCalls.receiveProposal], [state, 'state', () => states]]) {
    const before = calls(), signed = w.counts.responseSignatures;
    w.agent().refuseHeldJob = () => { throw new SellerTransportError('PROFILE-JOB-HELD', 503); };
    assertUnsigned(await w.command(s, command), 503, 'PROFILE-JOB-HELD', route);
    assert.deepEqual([calls(), w.counts.responseSignatures], [before, signed]);
    delete w.agent().refuseHeldJob;
    const answer = await w.command(s, command);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(typeof answer.peerHeader, 'string');
    assert.equal(typeof answer.derivedHeader, 'string');
    assert.equal(calls(), before + 1);
  }
});
