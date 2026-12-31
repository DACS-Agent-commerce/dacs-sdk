// A delegated host's direct Base gate and command route (seller-delegated-commands.mjs), on the installed host over real HTTP: a
// direct request to a Base path is refused, and POST /dacs/v1/sessions/commands reaches a Base route only through the command's
// one dispatch under a spent grant. The command and its handlers are recording stand-ins; the routes, wire and agent are the host's.
import test from 'node:test';
import assert from 'node:assert/strict';

import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

import { SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';
import { commandOf, effectCommand, mint, openContext, proposalOf, purchaseWorld, refused, send } from './helpers/delegated-command-world.mjs';

// The endpoint the host verifies and stores for a capability, not one a buyer names.

const { proposals: PROPOSALS_PATH } = DACS_SELLER_HTTP_PATHS;

/**
 * A delegated host whose handler is built with `slot` as its `delegatedCommands` (a recording slot by default: the command is
 * `hooks.command`, and each path in `fill` has a handler that runs `hooks.handler[path]` or else `ctx.run()`; `slot: null` keeps
 * the host's own). `counts` holds the bootstrap scope entries, the context challenge and context step calls, the credit checks,
 * the handler calls with their context keys, `hooks.creditFails` makes the agent's credit check throw, and `hooks.contextAnswer`, when
 * set, answers the context step in place of the host's (the fixture's context admission is never completed).
 */

/** POSTs `text` to `path` (the command route by default); `{ status, text, json, peer, derived }`, or `{ withheld: true }` when the host closes with no answer. */

/** Begins job `n`: the session `claim` and the buyer's `delegation` to it; with `identity`, also bootstraps and presents identity. */

/** The Base body for `path` and the internal request envelope `{ payload, signature, delegation }` the session key signs for it. */

/** The four values a command returns for `text` (the answer `{ request, result }`'s request is `projection`), with `peerHeader`. */

/**
 * A command that dispatches session `s`'s request for `path` (with `call` replacing members of the dispatch input) and signs the
 * final answer; `result` receives what it dispatched and the answer, whose `peerHeader` stays 'pending' when it is not signed.
 */

/**
 * Asserts `answer`, the route's answer to a command that dispatched `path` as `result` records. The context challenge's result is
 * signed. On every other path this world's Base refuses the request and decides nothing by it, and an undecided answer is not signed: the buyer gets
 * no part of it and its client asks again, and session `s`'s order at the seller is as `before` (orderState).
 */

test('held commands stay unsigned and resume with the same request ID', async (t) => {
  const w = await purchaseWorld(t), s = await mint(w);
  await openContext(w, s);
  const request = await proposalOf(w, s);
  const proposal = effectCommand(s, PROPOSALS_PATH, 'TEST-proposal-held', request);
  const state = commandOf(s, { requestId: 'TEST-state-held', payload: { transportIdentity: request.transportIdentity },
    scope: { agreementHash: request.proposal.plan.agreementHash } });
  for (const [command, route] of [[proposal, 'proposal'], [state, 'state']]) {
    const calls = () => w.base.calls.filter(call => call === route).length;
    const before = calls(), signed = w.spy.answerSigns;
    w.base.agent.refuseHeldJob = () => { throw new SellerTransportError('PROFILE-JOB-HELD', 503); };
    refused(await send(w, command), 503, 'PROFILE-JOB-HELD', route);
    assert.deepEqual([calls(), w.spy.answerSigns], [before, signed]);
    delete w.base.agent.refuseHeldJob;
    const answer = await send(w, command);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(typeof answer.peer, 'string');
    assert.equal(typeof answer.derived, 'string');
    assert.equal(calls(), before + 1);
  }
});
