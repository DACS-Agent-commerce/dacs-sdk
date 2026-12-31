// The buyer's private session client against the real delegated seller host. The host answers behind a loopback TLS rig on
// the Listing's endpoint, reached through the real pinned connector, and the buyer keeps its requests in a durable purchase
// row through the real request records. The rig forwards each request to the host and may change the answer first, so each
// refusal below is a real seller answer changed in one way. A refused call returns nothing and leaves no answer snapshot.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the purchase fixture installs its admission double before any client source,
// and the adapter capture its resolve hook.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');

const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');

const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');

const { commands: COMMANDS } = DACS_SELLER_SESSION_PATHS;
const { proposals: PROPOSALS, state: STATE } = DACS_SELLER_HTTP_PATHS;

// The fifteen members of a command's derived request, written out as the oracle.

/** The answer a seller's Base proposal run gives while its responder still works: the seller binds nothing. */

const json = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));

/**
 * One delegated seller host behind the rig and one buyer purchase row. `rig.gate(record)` runs before a request is forwarded and
 * may return CLOSE, or an answer the rig writes in place of the host's; `rig.change(answer, record)` may return a changed `{status, headers, body}`; `rig.local` is the buyer's
 * connection; `rig.relayed` lists the host's answers as forwarded. `client(options)` makes a session client over the purchase's
 * request records, `sent(path)` lists the requests the rig received on `path`, and `secrets()` the capabilities, header values and
 * bodies no refusal may name. `options` are the command world's.
 */

/**
 * Begins, bootstraps and identifies job `n` through client `c`, checking that each step returns the relayed status and bytes and
 * finishing it. `before(path, body)`, when given, runs before each step's own call. Returns the session a command is built from.
 */

/** What the buyer expects of command `body`'s derived request: the seller-derived members null unless `saved` gives them. */

/** The Agreement hash the context step signs: the accepted challenge scope with the buyer's identity bundle hash added. */

/**
 * Awaits the refusal of `call` with `code` (any code when null) and checks that its message and cause name no capability,
 * header value or body the rig relayed or received. Returns the error.
 */

/** Asserts the stored request `requestId` has no answer snapshot and, when given, its last class. */

/** The rig's answer change that replaces the derived header with `header(original)`. */

/** The derived header with its envelope signature padded so the header is exactly `length` characters. */

/** The same bytes in a noncanonical encoding: unused low bits set in the last character, or a dangling character. */

/** The derived header with one bit of the decoded envelope signature flipped, re-encoded canonically. */

// ---- The buyer's delegated seller session through the public purchase service ----
const STEPS = ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept'];
// What each public step is called with, from the answers of the steps before it; each signature is the buyer wallet's.
const STEP_ARGS = {
  agreementBeginRequest: (b) => ({ address: b.address }),
  agreementBeginAccept: (b, out) => ({ buyerProofSignature: b.walletSign(out.agreementBeginRequest.message) }),
  agreementIdentity: (b) => ({ address: b.address }),
  agreementDelegation: (b, out) => ({ delegationSignature: b.walletSign(out.agreementIdentity.delegation.message) }),
  agreementIdentityAccept: (b, out) => ({ presentationSignature: b.walletSign(out.agreementDelegation.message) }),
};
/** Runs purchase `p` through the public steps up to `until`, running `before[step]` ahead of a step; returns each step's answer and arguments. */
async function runSteps(b, p, until = 'agreementIdentityAccept', before = {}) {
  const out = {}, args = {};
  for (const step of STEPS.slice(0, STEPS.indexOf(until) + 1)) {
    await before[step]?.();
    args[step] = STEP_ARGS[step](b, out);
    out[step] = await p.call(step, args[step]);
  }
  return { out, args };
}
const bodyOf = (request) => JSON.parse(request.body.toString('utf8'));

const protocolOf = (b, p) => b.stored(p.id).state.protocol;
/** The counts a refused call must leave as they were: the store's reads and writes, the front's sends, the records and the signatures. */

/** Awaits `call`'s refusal with `code` and returns it. */

// ---- The context steps of a delegated purchase ----
/** The commands the front received for Base route `route`, optionally only those under request ID `requestId`. */

/** A purchase of `source` (the world's default DEM delivery context) taken through the identity step; returns it and the steps' arguments. */
async function identified(b, source = DEM_DELIVERY_CONTEXT_SOURCE) {
  const p = b.purchase({ agreementContext: source }), { args } = await runSteps(b, p);
  return { p, args };
}

// ---- The Agreement exchange of a delegated purchase ----
/** A purchase taken through its context and plan; returns it, the planned Agreement hash and the Agreement signature `agreementSubmit` takes. */
async function planned(b) {
  const { p, args } = await identified(b);
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: args.agreementIdentityAccept.presentationSignature });
  return { p, h: request.agreementHash, signature: { agreementSignature: b.walletSign(request.agreementMessage) } };
}
/** The `[route, requestId]` of each seller command the front received, from the `from`th on. */
const commandLog = (b, from = 0) => b.sent(COMMANDS).slice(from).map(bodyOf).map((body) => [body.body.route, body.requestId]);
const routeIds = (b, route, from = 0) => commandLog(b, from).filter(([sent]) => sent === route).map(([, requestId]) => requestId);
const handoffsOn = (b, p, route) => Object.entries(protocolOf(b, p).delegatedCommandHandoffs).filter(([, entry]) => entry.route === route);
const savedBody = (entry) => JSON.parse(Buffer.from(entry.bodyB64, 'base64url').toString('utf8'));
const agreementAttempt = (b, p) => protocolOf(b, p).attempts.filter((attempt) => attempt.step === 'agreement').at(-1);
/** The seller's command answer and delegated request signatures so far. */
const sellerSignatures = (b) => [b.host.counts.responseSignatures, b.host.counts.delegatedSignatures];
const grownBy = (now, before) => now.map((count, at) => count - before[at]);
/** The request IDs of the purchase's request records that carry a command on `route`. */

/** Arms the seller's next Base proposal run to answer `answer()` in place of running; returns how many times it ran. */
function replaceNextProposal(b, answer) {
  const replaced = { runs: 0 };
  b.host.interceptNextBaseCall('receiveProposal', () => { replaced.runs++; return answer(); });
  return replaced;
}

// ---- The commitment and payment of a delegated purchase ----
const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;

/** A purchase of a paid world taken through its Agreement and the seller's commitment, which leaves it awaiting the buyer's approval. */
async function committed(b) {
  const { p, h, signature } = await planned(b);
  await p.call('agreementSubmit', signature);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed'], 'the Agreement is anchored and the seller committed');
  assert.deepEqual(b.anchorCalls, { readRetained: 0, verifyReceipt: 0 }, 'the buyer read the commitment from the chain');
  return { p, h };
}
/** A committed purchase of a paid world the buyer approved; the row waits for the wallet's payment. */
async function paidPurchase(b) {
  const { p, h } = await committed(b);
  await b.handOff(p);
  return { p, h };
}
/** The wallet's transfer for purchase `p`, reported through the public wallet-result call; returns the transfer hash. */
async function reportPayment(b, p) {
  const txHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash });
  return txHash;
}

/** The data of the purchase's last stored event of protocol step `step`, which keeps the refusal code. */

/** What a refused or replayed payment must leave as it was: the payment sends, entries, records and seller payment runs. */

/** A planned purchase whose process stopped at the first save after its anchored Agreement, before any commitment; restarted once. */

/**
 * Arms `patch(binding)` on the stored binding of a purchase at rest after its anchored Agreement and runs the public recheck; the
 * edit lands inside the recheck, after its Agreement state read and anchored save and before its commitment. Returns the purchase,
 * the binding before the edit and the counts before the recheck.
 */

/** Asserts that the commitment of `p` was refused for its binding before anything was admitted or sent. */

/**
 * A paid purchase cut after its payment answer was saved and before the purchase retained it: the buyer's first evidence read after
 * the answer fails once, so the purchase holds. Returns the purchase and the transfer hash.
 */

// ---- The early commitment of a delegated purchase that commits on signature ----

/** Five event-loop turns: enough for the wallet's detached callback to run its gate, send and saves. */

/** What an early commitment that is refused before it is admitted must leave as it was. */

/**
 * A paid world whose host and buyer commit on signature. The wallet's `onCreateAuthorized(id, notify)` keeps the last `notify` of each
 * purchase in `notifies`, and `adapters` receives each seller adapter an Agreement exchange wraps.
 */

/**
 * Runs `run({ p, agreement, projection, notify })` on a planned purchase whose Agreement submission waits in its Agreement write,
 * after the wallet's callback was handed its `notify` and the seller took the Agreement in, and before the node write: `agreement` is
 * the Agreement it anchors and `projection` the buyer's signed CREATE of it as the scripted node builds it (keys unsorted). Then the
 * write fails and the submission settles, whatever `run` did.
 */

/** Notifies `signedProjection` and waits for the saved answer of the early commitment's entry. */

/** The gate's refusals through the wallet's callback and through the adapter's entry, then the valid early commitment. */

test('a signed seller refusal of a delegated proposal is saved and replayed without a new send', async (t) => {
  const b = await delegatedBuyerWorld(t), { p, signature } = await planned(b), from = b.sent(COMMANDS).length;
  // A thrown proposal now gives an unsigned wait. Use a response with a
  // derived request and sign the refusal over that same request.
  const replaced = replaceNextProposal(b, () => ({ disposition: 'waiting', stage: 'lease', reason: 'TEST the responder is still working' }));
  const refusalAnswer = { error: 'operation_uncertain', message: 'the seller refused this request: operation_uncertain' };
  b.changeNext(PROPOSALS, resignedAnswer(b, () => refusalAnswer, 503));
  let previous = null;
  // `proposals` is how many proposal sends `run` makes; each is signed, as each state read is.
  const checkpoint = async (leg, run, proposals = 0) => {
    const before = { log: b.sent(COMMANDS).length, signatures: sellerSignatures(b) };
    await run();
    const [[x, entry]] = handoffsOn(b, p, PROPOSALS), { refusal } = entry;
    assert.deepEqual([handoffsOn(b, p, PROPOSALS).length, entry.stage, refusal.status, refusal.error, refusal.message], [1, 'answered', 503, 'operation_uncertain', 'the seller refused this request: operation_uncertain'], `${leg}: the refusal is saved`);
    assert.deepEqual([entry.answer.result.answer, protocolOf(b, p).agreementBinding], [json(b.relayed(PROPOSALS)[0].answer.body).result.answer, undefined], `${leg}: as the seller's answer, with no binding`);
    assert.deepEqual([agreementAttempt(b, p).outcome, agreementAttempt(b, p).reason, b.stored(p.id).status], ['indeterminate', `proposal-publication: ${refusal.message}`, 'agreement_pending'], `${leg}: the noted outcome`);
    assert.deepEqual(routeIds(b, PROPOSALS, from), [x], `${leg}: one proposal send`);
    assert.deepEqual(entry.answer.result.answer, refusalAnswer);
    const signedSends = routeIds(b, STATE, before.log).length + proposals;
    assert.deepEqual([commandLog(b, before.log).length, grownBy(sellerSignatures(b), before.signatures)], [signedSends, [signedSends, signedSends]], `${leg}: the sends, each signed`);
    assert.deepEqual([replaced.runs, b.host.counts.baseCalls.receiveProposal], [1, 1], `${leg}: one seller proposal run`);
    if (previous !== null) assert.equal(canonicalize(entry), previous, `${leg}: the saved entry is unchanged`);
    previous = canonicalize(entry);
  };
  await checkpoint('the first send', () => p.call('agreementSubmit', signature), 1);
  await checkpoint('an immediate repeat', () => p.call('agreementSubmit'));
  await checkpoint('a repeat after a restart', async () => { b.restart(); await p.call('agreementSubmit'); });
});

test('a lost answer to a payment re-ask is asked again under a new command ID with the same payload and no second transfer', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p } = await paidPurchase(b), { script } = b.native.node;
  // The seller cannot read back its native payment evidence, so its signed payments answer is not final.
  script.programRead = (record) => {
    if (record?.metadata.logicalAddress.startsWith('dacs4:payment:')) throw new Error('TEST node unreachable');
    return record;
  };
  await reportPayment(b, p);
  const payments = () => handoffsOn(b, p, PAYMENTS).sort(([, older], [, newer]) => older.revision - newer.revision);
  const payloadOf = (entry) => canonicalize(savedBody(entry).body.payload);
  const isReady = (entry) => ['delivery-ready', 'delivered'].includes(entry.answer?.result.answer.delivery?.status);
  const [[firstId, first], ...later] = payments(), { status } = first.answer.result.answer;
  assert.deepEqual([later, first.stage, ['held', 'indeterminate'].includes(status), isReady(first)], [[], 'answered', true, false], 'one signed answer whose delivery is not ready');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).delivery ?? null, protocolOf(b, p).stage === 'delivered'], ['settled_verified', null, false],
    'the purchase holds with no Deliverable');
  const signed = b.signatures();

  // The recheck asks again; the seller runs the re-ask and its answer is lost.
  b.gate(PAYMENTS, 'lose-answer');
  await p.call('protocolRecheck');
  assert.equal(payments().length, 2, 'the recheck asked again');
  const [, [lostId, lost]] = payments();
  assert.deepEqual([lost.stage, lost.reaskOf, payloadOf(lost)], ['pending', firstId, payloadOf(first)], 'the re-ask names the first command and carries its payload');

  // Read the pending answer in the same process before another linked report.
  script.programRead = null;
  const delegated = b.host.counts.delegatedSignatures;
  await p.call('protocolRecheck');
  const reports = b.sent(COMMANDS).filter(request => {
    const body = bodyOf(request);
    return body.body.route === PAYMENTS && body.requestId === lostId;
  });
  assert.equal(reports.length, 2);
  const [report, lookup] = reports;
  assert.equal(report.headers['x-dacs-replay-only'], undefined);
  assert.deepEqual(lookup.body, report.body);
  assert.equal(lookup.headers['x-dacs-replay-only'], '1');
  assert.equal(b.host.counts.delegatedSignatures, delegated);
  const read = payments();
  assert.deepEqual([read.length, read[1][0], read[1][1].stage, isReady(read[1][1])], [2, lostId, 'answered', false]);
  await p.call('protocolRecheck');
  const entries = payments(), [newestId, newest] = entries.at(-1);
  assert.equal(entries.length, 3);
  assert.deepEqual([newestId === lostId, newest.reaskOf, payloadOf(newest), newest.stage, isReady(newest)], [false, firstId, payloadOf(first), 'answered', true],
    'the newest re-ask has a new ID, names the first command, carries its payload and was answered with a ready delivery');
  assert.deepEqual(entries.find(([requestId]) => requestId === lostId), read[1], 'the verified lookup stays saved');
  const sent = b.commandSends(PAYMENTS).map(({ requestId }) => requestId);
  assert.deepEqual(sent, [firstId, lostId, lostId, newestId], 'three payment commands and one lookup');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'delivered'], 'the purchase reached its Deliverable');
  assert.equal(b.signatures(), signed, 'no wallet call, so no second transfer');
});
