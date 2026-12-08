// The delegated command path through the installed `POST /dacs/v1/sessions/commands` route of a real delegated host: the caller
// forms, the capability gate and the supplied scope, the durable command row across restarts and concurrent requests, and the host
// wiring of the factory. A job is held only through an ordinary host on the same directory, as no delegated route reaches one yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { DELEGATED_COMMAND_ROUTES } from '../src/dacs/seller-delegated-capabilities.mjs';
import { createDelegatedCommand } from '../src/dacs/seller-delegated-command.mjs';
import { withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { BOOTSTRAP_PATH, IDENTITY_PATH, LIFETIME_MS, beginWorld, buyer, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { signedBuyerClient } from './helpers/signed-buyer-driver.mjs';
import { seller as sellerKey, testWallet } from './helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { wireAuthentication } from './helpers/wire-buyer.mjs';

const COMMANDS_PATH = '/dacs/v1/sessions/commands';
const DERIVED_HEADER = 'x-dacs-derived-request';
const { state: STATE_PATH, proposals: PROPOSALS_PATH, bundleBuyerCopy: BUYER_COPY_PATH } = DACS_SELLER_HTTP_PATHS;
const SIGNED_LIFETIME_MS = 30_000;
const BARRIER = Symbol.for('TEST-command-barrier');
const fetch = fetchAsHost();

/**
 * A delegated host whose command path is seen through spies: `spy.gate` (each `requireDelegatedCapability` lease), `spy.store`
 * (command transactions), `spy.signer` (each `signDelegatedRequest` lease), `spy.dispatches`, `spy.sources` (the agent's Agreement
 * reads), and `seen` the factory's options and return and the handler's `delegatedCommands` option. `faults.sign` makes the next
 * signature throw, and `faults.transaction(n)` runs before the nth command transaction since the last reset and may throw. With
 * `barrier`, every command waits at `globalThis[BARRIER]` right after its read-only row lookup.
 */
async function commandWorld(t, { barrier = false } = {}) {
  const spy = { gate: [], store: 0, signer: [], dispatches: 0, sources: 0 }, seen = {}, faults = { sign: null, transaction: null };
  const commandSource = barrier ? (source) => {
    const lookup = 'const stored = inStore((tx) => readCommand(tx, key));';
    if (!source.includes(lookup)) throw new Error('TEST the command module no longer has its row lookup');
    return source.replace(lookup, `${lookup}\n    await globalThis[Symbol.for('TEST-command-barrier')]?.();`);
  } : undefined;
  const w = await beginWorld(t, {
    commandSource,
    delegatedCommand: (create, options) => {
      const { handle, capabilities } = options;
      seen.options = options;
      const spied = { ...options, capabilities: { requireDelegatedCapability: (input) => { spy.gate.push(input.lease); return capabilities.requireDelegatedCapability(input); } },
        handle: { ...handle, transaction: (fn) => { spy.store++; faults.transaction?.(spy.store); return handle.transaction(fn); },
          signDelegatedRequest: (input) => { spy.signer.push(input.lease); const fault = faults.sign; faults.sign = null; fault?.(); return handle.signDelegatedRequest(input); } } };
      const made = create(spied);
      const command = (ctx) => made.command({ ...ctx, dispatchSellerCommand: (input) => { spy.dispatches++; return ctx.dispatchSellerCommand(input); } });
      seen.made = made;
      seen.returned = { command, handlers: made.handlers };
      return seen.returned;
    },
    handlerOptions: (agent, options) => {
      const read = agent.transportAgreementOf;
      agent.transportAgreementOf = (jobId) => { spy.sources++; return read(jobId); };
      seen.option = options.delegatedCommands;
      return options;
    },
  });
  await w.start();
  const reset = () => { w.clear(); Object.assign(spy, { gate: [], store: 0, signer: [], dispatches: 0, sources: 0 }); };
  return Object.assign(w, { spy, seen, faults, reset });
}

/** POSTs `text` (the canonical command by default) to the command route; `{ status, text, json, peer, derived }`. */
async function send(w, body, { text = canonicalize(body) } = {}) {
  const response = await fetch(`${w.running().url}${COMMANDS_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text });
  const bytes = Buffer.from(await response.arrayBuffer()).toString('utf8');
  let json = null;
  try { json = JSON.parse(bytes); } catch { /* not JSON */ }
  return { status: response.status, text: bytes, json, peer: response.headers.get(DACS_SELLER_HTTP_HEADER), derived: response.headers.get(DERIVED_HEADER) };
}
const refused = (answer, status, code, leg) => assert.deepEqual([answer.status, answer.json?.error, answer.peer, answer.derived], [status, code, null, null], leg);

/** Every command row, read through a separate connection; none before the host has made the table. */
const commandRows = (w) => withDatabase(w.path, (db) => (db.prepare('SELECT 1 FROM sqlite_master WHERE name = \'delegated_command_requests\'').get() === undefined
  ? [] : db.prepare('SELECT * FROM delegated_command_requests ORDER BY requestId').all()));

/**
 * Mints the capability of job `n` through begin, bootstrap and identity, with the session lasting `sessionMs` and the delegation
 * `delegationMs`. Returns `{ jobId, capability, delegation, scope, minted }`: `scope` is the supplied scope for the state route, its
 * expiry the earlier of the session's and the delegation's, and `minted` the identity answer.
 */
async function mint(w, n = 1, { sessionMs = LIFETIME_MS, delegationMs = LIFETIME_MS } = {}) {
  const jobId = jobOf(n), begin = w.body({ requestId: `TEST-begin-${n}`, jobId, scope: { expiresAt: w.clock.time + sessionMs } });
  const { json: { claim } } = await w.post(begin);
  const delegation = w.delegation({ claim, jobId, lifetimeMs: delegationMs });
  const { json: { sessionNonce } } = await w.post({ requestId: `TEST-bootstrap-${n}`, scope: begin.scope, claim, delegation }, { path: BOOTSTRAP_PATH });
  const presented = await w.post({ requestId: `TEST-identity-${n}`, scope: begin.scope, claim, sessionNonce, delegation, buyerIdentityBundle: w.bundle({ sessionNonce }) },
    { path: IDENTITY_PATH });
  assert.equal(presented.status, 200, presented.bytes.toString('utf8'));
  const scope = { buyer: buyer.claim, seller: w.seller, jobId, listingPin: listingPin(w.listing), contextScopeHash: begin.scope.contextScopeHash, agreementHash: null,
    route: STATE_PATH, expiresAt: Math.min(begin.scope.expiresAt, delegation.payload.expiresAt) };
  return { jobId, capability: presented.json.capability, delegation, scope, minted: presented.json };
}

/** A command of session `s` with its `bodyHash` computed over what is sent; `scope` and `body` replace the members they name. */
function commandOf(s, { requestId = 'TEST-command-1', route = STATE_PATH, payload = { transportIdentity: { jobId: s.jobId } }, scope = {}, body = {} } = {}) {
  const unhashed = { capability: s.capability, requestId, scope: { ...s.scope, route, ...scope }, delegation: s.delegation, body: { route, jobId: s.jobId, payload, ...body } };
  return { ...unhashed, bodyHash: sha256Hex(canonicalize(unhashed)) };
}
// The command work a refusal must not reach: gate calls, command transactions, signatures, dispatches and Agreement reads.
const work = (w) => [w.spy.gate.length, w.spy.store, w.spy.signer.length, w.spy.dispatches, w.spy.sources];
const noWork = (w, leg) => assert.deepEqual(work(w), [0, 0, 0, 0, 0], leg);
// The answer of a state command for a job with no Agreement, after its row was prepared.
const unknownJob = (answer, leg) => refused(answer, 404, 'peer_unknown_job', leg);

/**
 * Holds job `s.jobId` through an ordinary host on the same directory: the delegated host stops, an ordinary host accepts the job's
 * context and proposal, stops, and the delegated host starts again. Returns the proposal request, whose transport identity a state
 * read names.
 */
async function holdThroughOrdinaryHost(w, s) {
  await w.running().close();
  const ordinary = await w.start({ withoutCustody: true });
  const request = await w.fixture.proposal(ordinary, s.jobId);
  const client = signedBuyerClient({ url: ordinary.url, timeoutMs: 60000, fetchImpl: fetch, authentication: wireAuthentication({ buyer: { claim: buyer.claim, sign: buyer.signBytes },
    seller: { claim: sellerKey.claim, sign: sellerKey.signBytes }, listingPin: ordinary.listingPin, clock: () => w.clock.time }, () => request.proposal.plan.agreementHash) });
  const answer = await client.propose(request);
  assert.equal(answer.disposition, 'complete', JSON.stringify(answer));
  await ordinary.close();
  await w.start();
  return request;
}
const restart = async (w) => { await w.running().close(); await w.start(); };

test('seller custody refuses a foreign expired or unleased delegation before signing or reading', async (t) => {
  const w = await commandWorld(t);
  const s = await mint(w, 1, { sessionMs: 2 * LIFETIME_MS, delegationMs: 3 * LIFETIME_MS });
  const control = async (requestId, leg) => {
    w.reset();
    unknownJob(await send(w, commandOf(s, { requestId })), `${leg}: the control request is admitted`);
    assert.equal(commandRows(w).filter((row) => row.requestId === requestId).length, 1, `${leg}: the control request prepares its row`);
  };

  await t.test('an exact state command is admitted and prepares one row keyed by the token digest, with no signature', async () => {
    w.reset();
    unknownJob(await send(w, commandOf(s)));
    const [row] = commandRows(w);
    assert.equal(row.capabilityDigest, sha256Hex(Buffer.from(s.capability, 'utf8')));
    assert.deepEqual([row.state, row.route, w.spy.signer.length, w.spy.dispatches], ['prepared', STATE_PATH, 0, 0]);
  });

  await t.test('each caller form the command refuses is bad_request before the gate, the store, the signer or a dispatch', async () => {
    const valid = commandOf(s, { requestId: 'TEST-forms' });
    const forms = [];
    for (const member of Object.keys(valid)) { const body = { ...valid }; delete body[member]; forms.push([`top-level ${member} omitted`, body]); }
    forms.push(['an extra top-level member', { ...valid, extra: 1 }]);
    for (const hash of [valid.bodyHash.toUpperCase(), valid.bodyHash.slice(1), `${valid.bodyHash.slice(1)}g`]) forms.push([`bodyHash ${hash}`, { ...valid, bodyHash: hash }]);
    const rehashed = (change) => { const body = structuredClone(valid); delete body.bodyHash; change(body); return { ...body, bodyHash: sha256Hex(canonicalize(body)) }; };
    for (const member of Object.keys(s.scope)) forms.push([`scope ${member} omitted`, rehashed((body) => { delete body.scope[member]; })]);
    forms.push(['an extra scope member', rehashed((body) => { body.scope.endpoint = 'https://seller.example'; })]);
    for (const member of ['route', 'jobId', 'payload']) forms.push([`body ${member} omitted`, rehashed((body) => { delete body.body[member]; })]);
    forms.push(['an extra body member', rehashed((body) => { body.body.extra = 1; })], ['a number route', rehashed((body) => { body.body.route = 1; })],
      ['a number job', rehashed((body) => { body.body.jobId = 1; })], ['an array payload', rehashed((body) => { body.body.payload = []; })]);
    for (const [index, [leg, body]] of forms.entries()) {
      await control(`TEST-control-${index}`, leg);
      w.reset();
      refused(await send(w, body), 400, 'bad_request', leg);
      noWork(w, leg);
    }
    for (const [leg, text] of [['reordered members', JSON.stringify(Object.fromEntries(Object.entries(valid).reverse()))], ['whitespace', JSON.stringify(valid, null, 1)]]) {
      w.reset();
      refused(await send(w, null, { text }), 400, 'bad_request', leg);
      noWork(w, leg);
    }
    for (const [leg, text] of [['a truncated body', canonicalize(valid).slice(0, -1)], ['invalid UTF-8', Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')])]]) {
      w.reset();
      refused(await send(w, null, { text }), 400, 'bad_json', leg);
      noWork(w, leg);
    }
  });

  await t.test('a bodyHash that is not the hash of the body is refused, also on a retry of a prepared row', async () => {
    w.reset();
    refused(await send(w, { ...commandOf(s, { requestId: 'TEST-hash' }), bodyHash: sha256Hex('TEST other bytes') }), 400, 'bad_request', 'first request');
    noWork(w, 'first request');
    assert.equal(commandRows(w).some((row) => row.requestId === 'TEST-hash'), false);
    const first = commandOf(s, { requestId: 'TEST-hash-retry' });
    unknownJob(await send(w, first));
    const before = commandRows(w).find((row) => row.requestId === 'TEST-hash-retry');
    w.reset();
    refused(await send(w, { ...commandOf(s, { requestId: 'TEST-hash-retry', payload: { transportIdentity: { jobId: s.jobId, other: 1 } } }), bodyHash: first.bodyHash }),
      400, 'bad_request', 'retry with changed payload and the first hash');
    noWork(w, 'retry');
    assert.deepEqual(commandRows(w).find((row) => row.requestId === 'TEST-hash-retry'), before);
  });

  await t.test('each supplied scope member that is not the capability\'s is refused session_scope_refused before any row, signature or read', async () => {
    const legs = [['buyer', { scope: { buyer: sellerKey.claim } }], ['seller', { scope: { seller: buyer.claim } }], ['scope job', { scope: { jobId: jobOf(9) } }],
      ['body job', { body: { jobId: jobOf(9) } }], ['listingPin', { scope: { listingPin: { ...s.scope.listingPin, version: s.scope.listingPin.version + 1 } } }],
      ['contextScopeHash', { scope: { contextScopeHash: sha256Hex('TEST other context') } }], ['agreementHash', { scope: { agreementHash: sha256Hex('TEST agreement') } }],
      ['route', { scope: { route: PROPOSALS_PATH } }], ['expiresAt', { scope: { expiresAt: s.scope.expiresAt + 1 } }]];
    for (const [leg, change] of legs) {
      await control(`TEST-scope-control-${leg.replace(/\W/g, '')}`, leg);
      w.reset();
      refused(await send(w, commandOf(s, { requestId: `TEST-scope-${leg.replace(/\W/g, '')}`, ...change })), 403, 'session_scope_refused', leg);
      assert.deepEqual(work(w).slice(1), [0, 0, 0, 0], `${leg}: nothing after the gate`);
    }
  });

  await t.test('the supplied expiry is the earlier of the session and delegation expiries, whichever is earlier', async () => {
    const other = await mint(w, 2, { sessionMs: 3 * LIFETIME_MS, delegationMs: 2 * LIFETIME_MS });
    for (const session of [s, other]) {
      assert.equal(session.scope.expiresAt, Math.min(w.running().sessions.state(session.jobId).expiresAt, session.delegation.payload.expiresAt));
      for (const [leg, expiresAt] of [['one millisecond early', session.scope.expiresAt - 1], ['the later term', session.scope.expiresAt + LIFETIME_MS]]) {
        w.reset();
        refused(await send(w, commandOf(session, { requestId: 'TEST-expiry', scope: { expiresAt } })), 403, 'session_scope_refused', leg);
      }
      unknownJob(await send(w, commandOf(session, { requestId: 'TEST-expiry-held' })), 'the begin scope expiry is accepted');
    }
    assert.ok(s.minted.expiresAt < s.scope.expiresAt, 'the capability expires first: its nonce term is the earliest');
    refused(await send(w, commandOf(s, { requestId: 'TEST-identity-expiry', scope: { expiresAt: s.minted.expiresAt } })), 403, 'session_scope_refused', 'the identity answer expiry');
  });

  await t.test('another body under a stored request ID is a conflict, even when only the route changed, and a fresh ID with that route is out of scope', async () => {
    unknownJob(await send(w, commandOf(s, { requestId: 'TEST-route' })));
    const before = commandRows(w).find((row) => row.requestId === 'TEST-route');
    for (const [leg, change] of [['changed payload', { payload: { transportIdentity: { jobId: s.jobId, other: 2 } } }], ['changed route', { route: PROPOSALS_PATH }]]) {
      w.reset();
      refused(await send(w, commandOf(s, { requestId: 'TEST-route', ...change })), 409, 'seller_session_request_conflict', leg);
      assert.deepEqual([w.spy.signer.length, w.spy.dispatches, w.spy.sources], [0, 0, 0], leg);
      assert.deepEqual(commandRows(w).find((row) => row.requestId === 'TEST-route'), before, leg);
    }
    w.reset();
    refused(await send(w, commandOf(s, { requestId: 'TEST-route-fresh', route: PROPOSALS_PATH })), 403, 'session_scope_refused', 'fresh ID');
    assert.deepEqual([commandRows(w).some((row) => row.requestId === 'TEST-route-fresh'), w.spy.signer.length, w.spy.sources], [false, 0, 0]);
    refused(await send(w, commandOf(s, { requestId: 'TEST-route', scope: { route: PROPOSALS_PATH } })), 403, 'session_scope_refused', 'only scope.route changed');
  });

  await t.test('a stopped host refuses before the gate reads anything', async () => {
    writeFileSync(join(w.dataDirectory, 'KILL'), '');
    try {
      w.reset();
      refused(await send(w, commandOf(s, { requestId: 'TEST-stopped' })), 503, 'seller_stopped', 'KILL');
      assert.deepEqual(work(w).slice(1), [0, 0, 0, 0]);
    } finally { rmSync(join(w.dataDirectory, 'KILL')); }
  });

  await t.test('once the capability expires an exact retry and a fresh command are refused by the gate with no row read', async () => {
    w.clock.time = s.minted.expiresAt - 1000;
    unknownJob(await send(w, commandOf(s, { requestId: 'TEST-late' })));
    const late = commandRows(w).find((row) => row.requestId === 'TEST-late');
    assert.equal(late.expiresAt, Math.min(w.clock.time + SIGNED_LIFETIME_MS, s.scope.expiresAt));
    assert.ok(late.expiresAt > s.minted.expiresAt, 'the envelope may outlive the capability');
    w.clock.time = s.minted.expiresAt + 1;
    const rowsBefore = commandRows(w);
    for (const requestId of ['TEST-late', 'TEST-late-fresh']) {
      w.reset();
      refused(await send(w, commandOf(s, { requestId })), 408, 'seller_session_capability_expired', requestId);
      assert.deepEqual(work(w).slice(1), [0, 0, 0, 0], requestId);
    }
    assert.deepEqual(commandRows(w), rowsBefore);
  });
});

test('seller prepared command keeps one nonce and expiry across restart', async (t) => {
  await t.test('a prepared state row keeps its nonce and expiry across a clean restart and is never signed', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    unknownJob(await send(w, commandOf(s)));
    const [before] = commandRows(w);
    w.clock.time += 1000;
    await restart(w);
    w.reset();
    unknownJob(await send(w, commandOf(s)));
    assert.deepEqual(commandRows(w), [before]);
    assert.deepEqual([w.spy.signer.length, w.spy.dispatches], [0, 0]);
  });

  await t.test('two identical concurrent first commands share one row, one Agreement read and one answer', async (t) => {
    const w = await commandWorld(t, { barrier: true });
    const s = await mint(w);
    let release, waiting = 0;
    const gate = new Promise((resolve) => { release = resolve; });
    globalThis[BARRIER] = () => { if (++waiting === 2) release(); return gate; };
    t.after(() => { delete globalThis[BARRIER]; });
    w.reset();
    const answers = await Promise.all([send(w, commandOf(s)), send(w, commandOf(s))]);
    answers.forEach((answer) => unknownJob(answer));
    assert.deepEqual([commandRows(w).length, w.spy.sources, w.spy.signer.length], [1, 1, 0]);
  });

  await t.test('two concurrent first commands with different bodies under one ID leave one row and one clean conflict', async (t) => {
    const w = await commandWorld(t, { barrier: true });
    const s = await mint(w);
    let release, waiting = 0;
    const gate = new Promise((resolve) => { release = resolve; });
    globalThis[BARRIER] = () => { if (++waiting === 2) release(); return gate; };
    t.after(() => { delete globalThis[BARRIER]; });
    const bodies = [commandOf(s), commandOf(s, { payload: { transportIdentity: { jobId: s.jobId, other: 1 } } })];
    const answers = await Promise.all(bodies.map((body) => send(w, body)));
    assert.deepEqual(answers.map((answer) => [answer.status, answer.json?.error]).sort(), [[404, 'peer_unknown_job'], [409, 'seller_session_request_conflict']]);
    const rows = commandRows(w);
    assert.equal(rows.length, 1);
    assert.ok(bodies.some((body) => body.bodyHash === rows[0].bodyHash));
  });

  await t.test('a command whose signature fails after its row is prepared signs with the stored nonce and expiry after a restart', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    const request = await holdThroughOrdinaryHost(w, s);
    w.faults.sign = () => { throw new Error('TEST the process stops before signing'); };
    const body = commandOf(s, { payload: { transportIdentity: request.transportIdentity } });
    refused(await send(w, body), 503, 'operation_uncertain', 'the signature fails');
    const [prepared] = commandRows(w);
    assert.equal(prepared.state, 'prepared');
    await restart(w);
    w.reset();
    const answer = await send(w, body);
    assert.equal(answer.status, 200, answer.text);
    const [completed] = commandRows(w);
    assert.deepEqual([completed.state, completed.nonce, completed.expiresAt, w.spy.signer.length, w.spy.dispatches], ['completed', prepared.nonce, prepared.expiresAt, 1, 1]);
    assert.equal(JSON.parse(Buffer.from(answer.derived, 'base64url').toString('utf8')).envelope.payload.nonce, prepared.nonce);
  });

  // A fresh signed command runs four command transactions: the lookup, the prepared row, the pending row and the completion.
  for (const [point, failing, state, signatures, dispatches] of [['the signed request is stored', 3, 'prepared', 2, 1], ['the answer is stored', 4, 'pending', 1, 2]]) {
    await t.test(`a store failure before ${point} keeps the row ${state} and a retry after a restart finishes it with the same nonce and expiry`, async (t) => {
      const w = await commandWorld(t);
      const s = await mint(w);
      const request = await holdThroughOrdinaryHost(w, s);
      const body = commandOf(s, { payload: { transportIdentity: request.transportIdentity } });
      w.reset();
      w.faults.transaction = (n) => { if (n === failing) throw new Error('TEST the store fails'); };
      refused(await send(w, body), 503, 'seller_command_store_unavailable', 'the store fails');
      const [stopped] = commandRows(w);
      assert.deepEqual([stopped.state, w.spy.dispatches], [state, state === 'pending' ? 1 : 0]);
      w.faults.transaction = null;
      await restart(w);
      const answer = await send(w, body);
      assert.equal(answer.status, 200, answer.text);
      const [completed] = commandRows(w);
      assert.deepEqual([completed.state, completed.nonce, completed.expiresAt, w.spy.signer.length, w.spy.dispatches], ['completed', stopped.nonce, stopped.expiresAt, signatures, dispatches]);
    });
  }

  await t.test('the replay of a stored 200 after a restart is withheld, unsigned, with the row unchanged', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    const request = await holdThroughOrdinaryHost(w, s);
    const body = commandOf(s, { payload: { transportIdentity: request.transportIdentity } });
    const first = await send(w, body);
    assert.equal(first.status, 200, first.text);
    const [completed] = commandRows(w);
    assert.deepEqual([completed.state, completed.status, completed.text, completed.peerHeader, completed.derivedHeader], ['completed', 200, first.text, first.peer, first.derived]);
    await restart(w);
    w.reset();
    refused(await send(w, body), 503, 'operation_uncertain', 'the replay');
    assert.deepEqual([commandRows(w), w.spy.signer.length, w.spy.dispatches], [[completed], 0, 0]);
  });
});

test('the mounted delegated route reaches this card\'s command path', async (t) => {
  await t.test('the host installs the factory\'s command and its two Base-path handlers unchanged', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    unknownJob(await send(w, commandOf(s)));
    assert.equal(commandRows(w).length, 1);
    const option = w.seen.option;
    assert.deepEqual(Object.keys(w.seen.returned).sort(), ['command', 'handlers']);
    assert.deepEqual(Object.keys(option).sort(), ['command', 'handlers']);
    assert.equal(typeof option, 'object');
    assert.equal(option.command, w.seen.returned.command);
    assert.equal(option.handlers, w.seen.returned.handlers);
    assert.equal(typeof w.seen.made.command, 'function');
    assert.deepEqual(Object.keys(option.handlers).sort(), [STATE_PATH, BUYER_COPY_PATH].sort());
    for (const [path, handler] of Object.entries(option.handlers)) assert.ok(DELEGATED_COMMAND_ROUTES.includes(path) && typeof handler === 'function', path);
    assert.equal(['state', 'buyerCopy'].some((label) => Object.hasOwn(option.handlers, label)), false);
  });

  await t.test('every route with no row here is out of scope, and a route outside the capability is refused, with no row or signature', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    const { proposals, commitments, payments, bundleRequest, bundleCountersignature } = DACS_SELLER_HTTP_PATHS;
    for (const route of [proposals, commitments, payments, bundleRequest, bundleCountersignature]) {
      w.reset();
      refused(await send(w, commandOf(s, { requestId: `TEST-${route.split('/').pop()}`, route })), 403, 'session_scope_refused', route);
      assert.deepEqual([w.spy.signer.length, w.spy.dispatches, w.spy.sources], [0, 0, 0], route);
    }
    for (const route of ['/dacs/v1/unknown', DACS_SELLER_HTTP_PATHS.commitmentSignature]) {
      const answer = await send(w, commandOf(s, { requestId: 'TEST-unmapped', route }));
      assert.deepEqual([answer.status, answer.json?.error, answer.peer], [409, 'seller_session_request_conflict', null], route);
    }
    assert.equal(commandRows(w).length, 0);
  });

  await t.test('a command at the longest request ID passes both header bounds and prepares its row', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    unknownJob(await send(w, commandOf(s, { requestId: 'R'.repeat(128) })));
    assert.equal(commandRows(w)[0].requestId, 'R'.repeat(128));
  });

  await t.test('the gate and the signer get the host\'s own lease across a stop, an ordinary host and a restart', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    const request = await holdThroughOrdinaryHost(w, s);
    w.reset();
    const answer = await send(w, commandOf(s, { payload: { transportIdentity: request.transportIdentity } }));
    const { hostLease } = w.captured.at(-1);
    assert.equal(w.seen.options.hostLease, hostLease);
    assert.deepEqual([w.spy.gate.length, w.spy.signer.length], [1, 1], answer.text);
    assert.ok([...w.spy.gate, ...w.spy.signer].every((lease) => lease === hostLease));
  });
});

test('a retry after the session generation changed or with another buyer\'s delegation is refused by the gate with no row read', async (t) => {
  const w = await commandWorld(t);
  const s = await mint(w);
  unknownJob(await send(w, commandOf(s)));
  const [prepared] = commandRows(w);
  const advance = () => withDatabase(w.path, (db) => db.prepare('UPDATE seller_delegated_keys SET generation = generation + 1, revision = revision + 1 WHERE jobId = ?').run(s.jobId));
  const foreign = { ...s, delegation: w.delegation({ claim: w.running().sessions.state(s.jobId).claim, jobId: s.jobId, actor: testWallet(13) }) };
  for (const [leg, session] of [['another buyer\'s delegation', foreign], ['a changed generation', s]]) {
    if (session === s) advance();
    for (const requestId of ['TEST-command-1', 'TEST-command-fresh']) {
      w.reset();
      refused(await send(w, commandOf(session, { requestId })), 409, 'seller_session_request_conflict', `${leg} ${requestId}`);
      assert.deepEqual(work(w).slice(1), [0, 0, 0, 0], `${leg} ${requestId}: no row read, signature, dispatch or Agreement read`);
    }
    assert.deepEqual(commandRows(w), [prepared], leg);
  }
});

test('a prepared row whose stored expiry has passed is refused peer_expired and never signed', async (t) => {
  const w = await commandWorld(t);
  const s = await mint(w);
  const request = await holdThroughOrdinaryHost(w, s);
  w.faults.sign = () => { throw new Error('TEST the process stops before signing'); };
  const body = commandOf(s, { payload: { transportIdentity: request.transportIdentity } });
  refused(await send(w, body), 503, 'operation_uncertain', 'the signature fails');
  const [prepared] = commandRows(w);
  w.clock.time = prepared.expiresAt + 1;
  w.reset();
  refused(await send(w, body), 408, 'peer_expired', 'the retry');
  assert.deepEqual([w.spy.signer.length, w.spy.dispatches], [0, 0]);
  assert.deepEqual(commandRows(w), [prepared]);
});

test('a Base refusal of a stored request is answered signed and leaves the row pending, with no second signature', async (t) => {
  const w = await commandWorld(t);
  const s = await mint(w);
  const request = await holdThroughOrdinaryHost(w, s);
  const body = commandOf(s, { payload: { transportIdentity: request.transportIdentity } });
  w.reset();
  w.faults.transaction = (n) => { if (n === 4) throw new Error('TEST the store fails'); };
  refused(await send(w, body), 503, 'seller_command_store_unavailable', 'the answer is not stored');
  w.faults.transaction = null;
  const [pending] = commandRows(w);
  assert.equal(pending.state, 'pending');
  w.clock.time = pending.expiresAt + 1;
  for (const attempt of [1, 2]) {
    const answer = await send(w, body);
    assert.deepEqual([answer.status, typeof answer.peer, typeof answer.derived], [408, 'string', 'string'], `attempt ${attempt}: ${answer.text}`);
    assert.deepEqual(commandRows(w), [pending], `attempt ${attempt}: the row stays pending`);
    assert.equal(w.spy.signer.length, 1, `attempt ${attempt}: the request is not signed again`);
  }
});

test('a host that stopped before the answer is stored withholds it and leaves the row pending', async (t) => {
  const w = await commandWorld(t);
  const s = await mint(w);
  const request = await holdThroughOrdinaryHost(w, s);
  const body = commandOf(s, { payload: { transportIdentity: request.transportIdentity } });
  w.reset();
  w.faults.transaction = (n) => { if (n === 4) writeFileSync(join(w.dataDirectory, 'KILL'), ''); };
  try {
    refused(await send(w, body), 503, 'seller_command_store_unavailable', 'the stop');
  } finally { rmSync(join(w.dataDirectory, 'KILL'), { force: true }); }
  assert.equal(commandRows(w)[0].state, 'pending');
});

test('a request that finds its row past prepared never signs again', async (t) => {
  const w = await commandWorld(t, { barrier: true });
  const s = await mint(w);
  const request = await holdThroughOrdinaryHost(w, s);
  const body = commandOf(s, { payload: { transportIdentity: request.transportIdentity } });
  t.after(() => { delete globalThis[BARRIER]; });
  // A request that read the row before it existed finishes after another run completed it.
  let release, reached, first = true;
  const gate = new Promise((resolve) => { release = resolve; }), arrived = new Promise((resolve) => { reached = resolve; });
  globalThis[BARRIER] = () => { if (!first) return undefined; first = false; reached(); return gate; };
  w.reset();
  const late = send(w, body);
  await arrived;
  assert.equal((await send(w, body)).status, 200);
  release();
  refused(await late, 503, 'operation_uncertain', 'the late request');
  assert.deepEqual([w.spy.signer.length, w.spy.dispatches], [1, 1], 'one signature and one dispatch in all');
});

test('the run in progress under a request ID is not replaced by a conflicting body, so an identical request still joins it', async (t) => {
  const w = await commandWorld(t, { barrier: true });
  const s = await mint(w);
  let waiting = 0, open;
  const wait = new Promise((resolve) => { open = resolve; });
  globalThis[BARRIER] = () => { if (++waiting === 3) open(); return wait; };
  t.after(() => { delete globalThis[BARRIER]; });
  const a = commandOf(s), b = commandOf(s, { payload: { transportIdentity: { jobId: s.jobId, other: 1 } } });
  w.reset();
  const answers = (await Promise.all([send(w, a), send(w, b), send(w, a)])).map((answer) => answer.json?.error);
  assert.equal(w.spy.sources, 1, 'one Agreement read for the identical pair');
  const [granted, conflicting] = ['peer_unknown_job', 'seller_session_request_conflict'];
  assert.ok([[granted, conflicting, granted], [conflicting, granted, conflicting]].some((expected) => expected.every((code, index) => code === answers[index])), answers.join());
});

test('a command built from the largest accepted values passes both header bounds and prepares its row, and one over them is refused', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const jobId = jobOf(1), pin = { listingId: 'L'.repeat(128), version: Number.MAX_SAFE_INTEGER, contentHash: 'f'.repeat(64) };
  const gate = { jobId, generation: 1, scope: { buyer: buyer.claim, seller: sellerKey.claim, listingPin: pin, contextScopeHash: 'e'.repeat(64), agreementHash: null, allowedRoutes: [STATE_PATH] } };
  const session = { status: 'live', generation: 1, expiresAt: 4_000_000_000_000 };
  const handle = { transaction: (fn) => fn({ db, assertLease() {}, readSession: () => session }), registerSchema: (_id, ddl) => db.exec(ddl),
    signDelegatedRequest: () => assert.fail('TEST the command is not signed while the job has no Agreement') };
  const { command } = createDelegatedCommand({ handle, hostLease: { assertCurrent() {} }, sessions: { state: () => session }, sessionStore: { delegatedDigest: (bytes) => sha256Hex(bytes) },
    capabilities: { requireDelegatedCapability: () => gate }, now: () => 1_000 });
  const delegation = (signature) => ({ payload: { version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, seller: sellerKey.claim, sessionPublicKey: 'a'.repeat(64), listingPin: pin, jobId,
    expiresAt: 3_000_000_000_000 }, signature });
  const commandOver = (requestId, signature) => {
    const unhashed = { capability: 'C'.repeat(43), requestId, scope: { buyer: buyer.claim, seller: sellerKey.claim, jobId, listingPin: pin, contextScopeHash: 'e'.repeat(64), agreementHash: null,
      route: STATE_PATH, expiresAt: 3_000_000_000_000 }, delegation: delegation(signature), body: { route: STATE_PATH, jobId, payload: { transportIdentity: { jobId } } } };
    const body = { ...unhashed, bodyHash: sha256Hex(canonicalize(unhashed)) };
    return { rawBody: Buffer.from(canonicalize(body), 'utf8'), body, wire: { binding: { profile: { ...FIXTURE_PROFILE } }, plannedAgreementOf: async () => null }, agent: { transportAgreementOf: () => null } };
  };
  await assert.rejects(command(commandOver('R'.repeat(128), 'f'.repeat(128))), { code: 'peer_unknown_job', status: 404 });
  assert.deepEqual(db.prepare('SELECT state, requestId FROM delegated_command_requests').all(), [{ state: 'prepared', requestId: 'R'.repeat(128) }]);
  await assert.rejects(command(commandOver('R'.repeat(127), 'f'.repeat(4096))), { code: 'bad_request', status: 400 });
  assert.equal(db.prepare('SELECT count(*) AS n FROM delegated_command_requests').get().n, 1, 'the refused command wrote no row');
});

test('a host started with no delegated sessions beside a delegated one answers its Base routes and has no command route', async (t) => {
  const w = await commandWorld(t);
  const s = await mint(w);
  const request = await holdThroughOrdinaryHost(w, s);
  await w.running().close();
  const ordinary = await w.start({ withoutCustody: true });
  const answer = await fetch(`${ordinary.url}${COMMANDS_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalize(commandOf(s)) });
  assert.equal(answer.status, 404);
  await ordinary.close();
  await w.start();
  const read = await send(w, commandOf(s, { payload: { transportIdentity: request.transportIdentity } }));
  assert.equal(read.status, 200, read.text);
});

test('a paid purchase through a host started with no delegated sessions is evidenced by its Base routes', async (t) => {
  const w = await nativePaymentWorld(t);
  const purchase = await w.purchase();
  const paid = await purchase.send(purchase.pay(), { lapse: false });
  assert.deepEqual([paid.status, paid.body.status], [200, 'payment-evidenced'], paid.text);
  assert.equal(w.evidenceCreates(purchase), 1, 'the payment is settled once');
});

test('a delegated host refuses a direct Base-route request before and after a session is minted, and does no command work', async (t) => {
  const w = await commandWorld(t);
  const direct = async (leg) => {
    const response = await fetch(`${w.running().url}${STATE_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalize({ jobId: jobOf(1) }) });
    const text = await response.text();
    assert.deepEqual([response.status, JSON.parse(text).error, response.headers.get(DACS_SELLER_HTTP_HEADER)], [403, 'seller_session_identity_required', null], `${leg}: ${text}`);
  };
  await direct('before a session');
  await mint(w);
  w.reset();
  await direct('after identity');
  noWork(w, 'a direct request reaches no command work');
  assert.deepEqual(commandRows(w), []);
});
