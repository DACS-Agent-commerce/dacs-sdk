// The replay of a completed delegated command through the installed `POST /dacs/v1/sessions/commands` route of a real delegated
// host, after a clean restart: a stored answer goes out again only through the current agent's checks (the route's revalidate, the
// credit check and the Agreement co-signature pass), never signed or dispatched again. The job is held, and its proposal and
// commitment are made, through an ordinary host on the same directory; the agent, its pass and its retained sources are real, and
// rows of routes the command path does not run yet are written through the live host's own custody handle.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, contentHash, fixedPriceAgreementLogicalAddress, finalizeFixedPriceAgreementContributions, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { COSIGNATURE_ANSWER } from '../src/dacs/cosignature-answer.mjs';
import { contributionVerifier } from '../src/dacs/purchase-protocol.mjs';
import { commandOf, commandRows, commandWorld, holdThroughOrdinaryHost, mint, refused, send } from './helpers/delegated-command-world.mjs';
import { LIFETIME_MS } from './helpers/delegated-session-routes-world.mjs';
import { buyer, fixtureRecord } from './helpers/protocol-fixture.mjs';

const { state: STATE_PATH, proposals: PROPOSALS_PATH, commitments: COMMITMENTS_PATH, payments: PAYMENTS_PATH } = DACS_SELLER_HTTP_PATHS;
const CREDIT_TIMEOUT_MS = 10_000;
const STORED_PEER_HEADER = 'TEST-stored-peer-header';

/**
 * A command world whose agent, at every start, is seen through recorders that delegate to the real methods: `calls` lists, in order,
 * `['credit', jobId]`, `['revalidate', path]`, `['lookup']` (agreementState) and, inside the real co-signature pass, `['pass']`,
 * `['recheck', readback]`, `['write']` and `['pass refused', code]`. `rejections` holds each revalidate rejection. `behave.credit(run)`
 * replaces a credit check (`run()` is the real one), `behave.lookup(answer)` maps the real agreementState answer, and with
 * `behave.firstTransmission` the pass's recheck is told that nothing was acknowledged yet.
 */
async function replayWorld(t) {
  const calls = [], rejections = [], behave = { credit: null, lookup: null, firstTransmission: false };
  const spiedPass = (pass) => Object.freeze({ ...pass, send: async ({ recheck, write }) => {
    calls.push(['pass']);
    try {
      await pass.send({ recheck: ({ readback }) => { calls.push(['recheck', readback]); recheck({ readback: behave.firstTransmission ? false : readback }); },
        write: () => { calls.push(['write']); write(); } });
    } catch (error) { calls.push(['pass refused', error.code]); throw error; }
  } });
  const onAgent = (agent) => {
    const { assertSettlementCredit, agreementState, revalidateCompletedAnswer } = agent;
    agent.assertSettlementCredit = (jobId) => { calls.push(['credit', jobId]); return behave.credit === null ? assertSettlementCredit(jobId) : behave.credit(() => assertSettlementCredit(jobId)); };
    agent.revalidateCompletedAnswer = async (input) => {
      calls.push(['revalidate', input.path]);
      try { return await revalidateCompletedAnswer(input); } catch (error) { rejections.push(error); throw error; }
    };
    agent.agreementState = (identity) => {
      calls.push(['lookup']);
      const answer = agreementState(identity);
      if (behave.lookup !== null) return behave.lookup(answer);
      return Object.defineProperty({ ...answer }, COSIGNATURE_ANSWER, { value: spiedPass(answer[COSIGNATURE_ANSWER]) });
    };
  };
  const w = await commandWorld(t, { onAgent });
  // Restarts cleanly, running `whileStopped()` between the stop and the start, with every recorder and behaviour reset.
  const fresh = async (whileStopped) => {
    await w.running().close();
    whileStopped?.();
    await w.start();
    w.reset();
    calls.length = 0;
    rejections.length = 0;
    Object.assign(behave, { credit: null, lookup: null, firstTransmission: false });
  };
  return Object.assign(w, { calls, rejections, behave, fresh });
}

/**
 * Holds job `s.jobId` (with `more` run on the ordinary host, see holdThroughOrdinaryHost), then completes a real state command for
 * it on the delegated host. Returns `{ request, answer, state }`: the proposal request and answer, and `{ command, row }` of the
 * completed state row.
 */
async function completedState(w, s, more) {
  const { request, answer } = await holdThroughOrdinaryHost(w, s, more);
  const command = commandOf(s, { requestId: 'TEST-state', payload: { transportIdentity: request.transportIdentity } });
  const sent = await send(w, command);
  assert.equal(sent.status, 200, sent.text);
  return { request, answer, state: { command, row: commandRows(w).find((row) => row.requestId === 'TEST-state') } };
}

/**
 * A completed row of session `s` for `route`, built on the completed `template` row: its command (payload `payload`), its canonical
 * wire body, and its text and derived header carrying the same fifteen-member request, over `answer` with `status`. Returns
 * `{ command, row }`.
 */
function completedRow(s, template, { requestId, route, payload, answer, status = 200 }) {
  const command = commandOf(s, { requestId, route, payload });
  const wireBody = canonicalize(payload), proof = JSON.parse(Buffer.from(template.derivedHeader, 'base64url').toString('utf8'));
  const request = { ...proof.request, requestId, path: route, route, bodyHash: command.bodyHash, wireBodyHash: sha256Hex(wireBody) };
  return { command, row: { ...template, requestId, route, bodyHash: command.bodyHash, wireBody, wireBodyHash: sha256Hex(wireBody), status,
    text: canonicalize({ request, result: { answer } }), derivedHeader: Buffer.from(canonicalize({ envelope: proof.envelope, request }), 'utf8').toString('base64url'),
    peerHeader: STORED_PEER_HEADER } };
}
/** Writes `rows` through the running host's own custody handle, under its live lease. */
function seedRows(w, rows) {
  const { internals, hostLease } = w.captured.at(-1);
  internals.transaction((tx) => {
    tx.assertLease(hostLease);
    for (const row of rows) {
      const columns = Object.keys(row);
      tx.db.prepare(`INSERT INTO delegated_command_requests (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((name) => row[name]));
    }
  });
}

/** `value` with its first character replaced by another one, so the result always differs (the last character of a 64-byte base64url signature can only be A, Q, g or w). */
const withFirstCharacterChanged = (value) => `${value[0] === 'A' ? 'B' : 'A'}${value.slice(1)}`;

test('a changed co-signature differs from the real one whatever its last character is', () => {
  for (const real of ['A', 'Q', 'g', 'w'].map((last) => `abcdefg${last}`)) {
    assert.notEqual(withFirstCharacterChanged(real), real, real);
    assert.equal(withFirstCharacterChanged(real).length, real.length, real);
  }
  assert.notEqual(withFirstCharacterChanged('Abc'), 'Abc');
});

/** Asserts that `answer` is exactly the stored `row`: its status, text, derived header and peer header. */
const storedAnswer = (answer, row, leg) => assert.deepEqual([answer.status, answer.text, answer.derived, answer.peer], [row.status, row.text, row.derivedHeader, row.peerHeader], leg);
// Nothing was signed, dispatched or answer-signed again.
const nothingSigned = (w, leg) => assert.deepEqual([w.spy.signer.length, w.spy.dispatches, w.spy.answerSigns], [0, 0, 0], leg);
const returnedPass = (w) => Object.hasOwn(w.seen.answer ?? {}, 'answerPass');

test('a completed command is replayed after a clean restart only through the current credit check and co-signature pass', async (t) => {
  const w = await replayWorld(t);
  const s = await mint(w, 1, { sessionMs: 2 * LIFETIME_MS, delegationMs: 3 * LIFETIME_MS });
  const { request, answer, state } = await completedState(w, s);
  assert.equal(typeof answer.contribution.signature.value, 'string', 'the proposal answer carries the co-signature');
  const proposal = completedRow(s, state.row, { requestId: 'TEST-proposal', route: PROPOSALS_PATH, payload: request, answer });
  const changed = completedRow(s, state.row, { requestId: 'TEST-proposal-changed', route: PROPOSALS_PATH, payload: request,
    answer: { ...answer, contribution: { ...answer.contribution, signature: { ...answer.contribution.signature, value: withFirstCharacterChanged(answer.contribution.signature.value) } } } });
  const missing = completedRow(s, state.row, { requestId: 'TEST-state-404', route: STATE_PATH, payload: { transportIdentity: request.transportIdentity },
    answer: { error: 'peer_unknown_job' }, status: 404 });
  const payment = completedRow(s, state.row, { requestId: 'TEST-payment', route: PAYMENTS_PATH, payload: { jobId: s.jobId }, answer: { status: 'paid' } });
  assert.notEqual(changed.row.text, proposal.row.text);
  seedRows(w, [proposal.row, changed.row, missing.row, payment.row]);
  const rows = commandRows(w);
  const unchanged = (leg) => assert.deepEqual(commandRows(w), rows, `${leg}: every row is unchanged`);
  const credits = () => w.calls.filter(([name]) => name === 'credit');

  await t.test('a stored state 200 is sent again byte for byte once the current credit check passes', async () => {
    await w.fresh();
    storedAnswer(await send(w, state.command), state.row);
    assert.deepEqual(credits(), [['credit', s.jobId]]);
    assert.equal(returnedPass(w), false, 'no answer pass for an answer without the co-signature');
    nothingSigned(w);
    unchanged('state 200');
  });

  await t.test('a stored state 200 is withheld with operation_uncertain when the credit check throws or rejects', async () => {
    for (const [leg, credit] of [['throws', () => { throw new Error('TEST no credit'); }], ['rejects', async () => { throw new Error('TEST no credit'); }]]) {
      await w.fresh();
      w.behave.credit = credit;
      refused(await send(w, state.command), 503, 'operation_uncertain', leg);
      assert.equal(credits().length, 1, leg);
      nothingSigned(w, leg);
      unchanged(leg);
    }
  });

  await t.test('a stored state 200 is withheld with operation_uncertain when the credit check does not settle within its deadline', async (t) => {
    await w.fresh();
    w.behave.credit = () => {
      // The bounded call sets its deadline timer right after it starts the work; the timer is run once it is set.
      setImmediate(() => t.mock.timers.tick(CREDIT_TIMEOUT_MS));
      return new Promise(() => {});
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const answer = await send(w, state.command);
    t.mock.timers.reset();
    refused(answer, 503, 'operation_uncertain');
    assert.equal(credits().length, 1);
    unchanged('never settles');
  });

  await t.test('a stored state 404 is sent again with no credit check', async () => {
    await w.fresh();
    storedAnswer(await send(w, missing.command), missing.row);
    assert.deepEqual([credits().length, w.calls.length], [0, 0]);
    nothingSigned(w);
  });

  await t.test('a stored proposal answer is written inside the co-signature pass after revalidate and the credit check', async () => {
    await w.fresh();
    storedAnswer(await send(w, proposal.command), proposal.row);
    assert.deepEqual(w.calls, [['revalidate', PROPOSALS_PATH], ['lookup'], ['credit', s.jobId], ['pass'], ['recheck', true], ['write']]);
    assert.equal(returnedPass(w), true);
    nothingSigned(w);
    unchanged('both pass');
  });

  await t.test('a stored proposal answer is withheld when the credit check refuses, before the co-signature pass is entered', async () => {
    await w.fresh();
    w.behave.credit = () => { throw new Error('TEST no credit'); };
    refused(await send(w, proposal.command), 503, 'operation_uncertain');
    assert.deepEqual(w.calls, [['revalidate', PROPOSALS_PATH], ['lookup'], ['credit', s.jobId]]);
    nothingSigned(w);
    unchanged('credit refuses');
  });

  await t.test('a stored proposal answer is refused cosignature_answer_unavailable when the agent names no pass, with no credit check', async () => {
    await w.fresh();
    w.behave.lookup = (answer) => ({ ...answer });
    refused(await send(w, proposal.command), 409, 'cosignature_answer_unavailable');
    assert.deepEqual(w.calls, [['revalidate', PROPOSALS_PATH], ['lookup']]);
    nothingSigned(w);
    unchanged('no pass');
  });

  await t.test('a stored proposal answer is withheld with operation_uncertain when the pass lookup throws', async () => {
    await w.fresh();
    w.behave.lookup = () => { throw new Error('TEST the lookup fails'); };
    refused(await send(w, proposal.command), 503, 'operation_uncertain');
    assert.deepEqual(w.calls, [['revalidate', PROPOSALS_PATH], ['lookup']]);
    unchanged('lookup throws');
  });

  await t.test('a stored proposal answer that no longer matches the retained contribution is refused seller_source_unavailable', async () => {
    await w.fresh();
    refused(await send(w, changed.command), 503, 'seller_source_unavailable');
    assert.deepEqual(w.calls, [['revalidate', PROPOSALS_PATH]]);
    assert.equal(w.rejections[0]?.cause, 'changed');
    nothingSigned(w);
    unchanged('revalidate refuses');
  });

  await t.test('an acknowledged co-signature is written again after the capability expires, a first transmission only while it is current', async () => {
    assert.ok(s.minted.expiresAt < s.scope.expiresAt, 'the capability expires before the session and the delegation');
    // Each leg starts a second before the capability expires; `expire` moves the clock past it during the credit call.
    const near = s.minted.expiresAt - 1000, expire = (run) => { w.clock.time = s.minted.expiresAt + 1; return run(); };
    const fromNear = async (behaviour) => { w.clock.time = near; await w.fresh(); Object.assign(w.behave, behaviour); };
    await fromNear({ credit: expire });
    storedAnswer(await send(w, proposal.command), proposal.row, 'acknowledged, capability expired');
    assert.deepEqual(w.calls.slice(-2), [['recheck', true], ['write']]);
    await fromNear({ credit: expire, firstTransmission: true });
    refused(await send(w, proposal.command), 408, 'seller_session_capability_expired', 'first transmission, capability expired');
    assert.deepEqual(w.calls.slice(-2), [['recheck', true], ['pass refused', 'seller_session_capability_expired']]);
    await fromNear({ firstTransmission: true });
    storedAnswer(await send(w, proposal.command), proposal.row, 'first transmission, capability current');
    nothingSigned(w);
    unchanged('live check');
  });

  // The boundary keeps the refused transmission's operation suspended afterwards, so this leg runs after every leg that writes.
  await t.test('a stored proposal answer is withheld when the co-signature pass refuses on a stopped host', async () => {
    await w.fresh();
    const stopFile = join(w.dataDirectory, 'KILL');
    w.behave.credit = (run) => { writeFileSync(stopFile, ''); return run(); };
    try {
      refused(await send(w, proposal.command), 503, 'seller_stopped');
    } finally { rmSync(stopFile, { force: true }); }
    assert.deepEqual(w.calls, [['revalidate', PROPOSALS_PATH], ['lookup'], ['credit', s.jobId], ['pass'], ['pass refused', 'seller_stopped']]);
    nothingSigned(w);
    unchanged('pass refuses');
  });

  await t.test('a stored payment 200 whose payment the agent does not retain is withheld with seller_source_unavailable before the credit check', async () => {
    await w.fresh();
    refused(await send(w, payment.command), 503, 'seller_source_unavailable');
    assert.deepEqual(w.calls, [['revalidate', PAYMENTS_PATH]]);
    nothingSigned(w);
    unchanged('payment');
  });
});

test("a completed commitment is replayed after a clean restart only through the route's revalidate", async (t) => {
  const w = await replayWorld(t);
  const s = await mint(w);
  let committed = null;
  const { state } = await completedState(w, s, async (client, request, answer) => {
    const agreement = await finalizeFixedPriceAgreementContributions(request.proposal.plan, [request.proposal.buyerContribution, answer.contribution], contributionVerifier);
    w.fixture.controls.agreement = fixtureRecord(fixedPriceAgreementLogicalAddress(agreement.jobId), agreement, buyer);
    committed = await client.commit(s.jobId);
  });
  assert.equal(committed.status, 'committed', JSON.stringify(committed));
  const commitment = completedRow(s, state.row, { requestId: 'TEST-commitment', route: COMMITMENTS_PATH, payload: { jobId: s.jobId }, answer: committed });
  seedRows(w, [commitment.row]);
  const rows = commandRows(w);

  await t.test('an unchanged commitment source lets the stored answer out once', async () => {
    await w.fresh();
    storedAnswer(await send(w, commitment.command), commitment.row);
    assert.deepEqual(w.calls, [['revalidate', COMMITMENTS_PATH], ['credit', s.jobId]]);
    nothingSigned(w);
  });

  await t.test('a commitment source changed after the stop withholds the stored answer with seller_source_unavailable', async () => {
    const source = w.fixture.local.rows, address = `dacs3:commit:${s.jobId}`, retained = source.get(address);
    const record = { ...retained.artifact, agreementHash: sha256Hex('TEST another agreement') };
    assert.notEqual(contentHash(record), contentHash(retained.artifact));
    try {
      await w.fresh(() => source.set(address, { ...retained, artifact: record }));
      refused(await send(w, commitment.command), 503, 'seller_source_unavailable');
    } finally { source.set(address, retained); }
    assert.deepEqual(w.calls, [['revalidate', COMMITMENTS_PATH]]);
    assert.equal(w.rejections[0]?.cause, 'changed');
    nothingSigned(w);
    assert.deepEqual(commandRows(w), rows);
  });
});
