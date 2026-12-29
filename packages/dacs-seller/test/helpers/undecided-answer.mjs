// What an undecided answer of a delegated command is on both sides: the seller's key signs none, so the buyer gets an unsigned refusal
// that names no outcome; the order, what is held for it and the seller's wallet stay as they are; and the buyer's client asks again.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { createSellerSessionCommandClient } from '../../../dacs-client/src/dacs/seller-session-command-client.mjs';
import { TEST_BINDING } from './agent-signing.mjs';
import { withDatabase } from './delegated-custody-fixture.mjs';
import { TEST_CONNECTION } from './wire-authority-fixture.mjs';

const DERIVED_HEADER = 'x-dacs-derived-request';
const { payments: PAYMENTS, proposals: PROPOSALS } = DACS_SELLER_HTTP_PATHS;
// The rows of one job in the agent's signed state and in the transport store, by what they say of the order.
const AGENT_ROWS = Object.freeze({
  order: 'SELECT value FROM seller_jobs WHERE job = ?',
  settlements: 'SELECT id, value FROM seller_settlements WHERE job = ? ORDER BY id',
  writes: 'SELECT address, value FROM seller_anchors WHERE job = ? ORDER BY address',
});
const TRANSPORT_ROWS = Object.freeze({
  owner: 'SELECT buyer, agreement_hash, closed FROM kit_job_owners WHERE job = ?',
  hold: 'SELECT buyer, listing_pin, context FROM kit_job_holds WHERE jobId = ?',
  reservations: 'SELECT key, route, class, state, code FROM kit_reservations WHERE jobId = ? ORDER BY key',
  allocations: 'SELECT record FROM kit_allocations WHERE jobId = ?',
  payments: 'SELECT tx, operationId FROM kit_payment_transactions WHERE jobId = ? ORDER BY tx',
  closures: 'SELECT state FROM kit_terminal_closures WHERE jobId = ?',
});
const rowsOf = (path, queries, jobId) => withDatabase(path, (db) => Object.fromEntries(Object.entries(queries).map(([name, sql]) => [name, db.prepare(sql).all(jobId)])));

/**
 * The state of job `jobId`'s order at the seller, read from the files beside its transport store at `path`: its record, settlements and
 * the seller's own writes in the agent's state, and its owner, hold, reservations, allocation, payments and closure in the transport
 * store. `wallet` is the seller wallet's number and the CREATEs at the node, null in a world with no node, where `writes` are all the
 * seller has sent.
 */
export const orderState = (path, jobId, wallet = null) => ({ wallet, ...rowsOf(join(dirname(dirname(path)), 'seller', 'seller-state.sqlite'), AGENT_ROWS, jobId),
  ...rowsOf(path, TRANSPORT_ROWS, jobId) });

/** Asserts that `answer` is the unsigned 503 a buyer gets for an answer the seller's key does not sign: no outcome, no peer or derived header. */
export const assertUnsigned = (answer, leg) => assert.deepEqual([answer.status, answer.json?.error, answer.peer ?? answer.peerHeader ?? null, answer.derived ?? answer.derivedHeader ?? null],
  [503, 'operation_uncertain', null, null], `an undecided answer is not signed: ${leg}`);

/**
 * Asserts that the buyer's session command client reads `answer`, as received from `seller` for the command `body`, as "try again" and
 * never as a refusal of the order: each ask rejects as an answer the seller did not sign, no outcome is kept for the request, and the
 * next ask sends the same bytes under the same request ID.
 */
export async function assertClientAsksAgain({ seller, body, answer }, leg) {
  const text = canonicalize(body), sent = [], kept = [];
  const peer = answer.peer ?? answer.peerHeader, derived = answer.derived ?? answer.derivedHeader;
  const headers = { 'content-type': 'application/json', ...(peer ? { [DACS_SELLER_HTTP_HEADER]: peer } : {}), ...(derived ? { [DERIVED_HEADER]: derived } : {}) };
  const connector = { send: async (request) => {
    request.beforeTransmit();
    sent.push(request.body.toString('utf8'));
    return { status: answer.status, headers, body: Buffer.from(answer.text, 'utf8') };
  } };
  const client = createSellerSessionCommandClient({ endpoint: 'https://seller.example.invalid', seller, connector,
    requestRecords: { start: () => ({ text, check() {}, finish: (...outcome) => { kept.push(outcome); } }) },
    admission: { binding: TEST_BINDING, currentLocal: () => TEST_CONNECTION }, assertNotStopped() {}, now: () => 0 });
  for (const ask of ['the first ask', 'the next ask']) {
    const error = await client.command({ body }).then(() => null, (caught) => caught);
    assert.deepEqual([error?.code, error?.details?.unsignedStatus], ['seller_command_answer_invalid', answer.status], `${leg}, ${ask}: the client takes no answer`);
  }
  assert.deepEqual([sent, kept], [[text, text], []], `${leg}: the client keeps no outcome and sends the same request again`);
}

/** What a command asked the key to sign, as `{ status, request, answer }`, from the input of its `signCommandAnswer` call. */
export const askedToSign = ({ status, text }) => { const { request, result } = JSON.parse(text); return { status, request, answer: result.answer }; };
// `state` without what the seller writes when it first admits a request `{ route, payload }`: the request's own entry in the ledger of
// requests, a payment's claim on its transaction unless that is claimed already, and the Agreement hash of a job's first proposal on its
// owner entry. Asserts that the first two are there, the entry in the state `admitted` ('new', or for a later request of the same operation
// 'recover', or 'completed' once that has its result), and nothing else is new in their tables; the caller compares the rest with `before`.
function withoutAdmission(state, before, { route, payload }, admitted, leg) {
  const known = new Set([...before.reservations.map(({ key }) => key), ...before.payments.map(({ tx }) => tx)]);
  const entries = state.reservations.filter(({ key }) => !known.has(key)), claims = state.payments.filter(({ tx }) => !known.has(tx));
  assert.deepEqual([entries.map((entry) => [entry.route, entry.state, entry.code]), claims.length], [[[route, admitted, null]], route === PAYMENTS && !known.has(payload.txHash) ? 1 : 0],
    `${leg}: the request's own admission`);
  const named = route === PROPOSALS && before.owner[0]?.agreement_hash === null;
  if (named) assert.match(state.owner[0].agreement_hash, /^[0-9a-f]{64}$/, `${leg}: the proposal's Agreement hash`);
  return { ...state, ...(named ? { owner: state.owner.map((entry) => ({ ...entry, agreement_hash: null })) } : {}), reservations: state.reservations.filter(({ key }) => known.has(key)), payments: state.payments.filter(({ tx }) => known.has(tx)) };
}
/**
 * Asserts that `answer`, to the command `body` in the command world `w`, is an undecided one. An undecided answer is not signed: the
 * command asked the key once more, for the Base's answer `base` (its status, and its code or the whole answer), and the buyer got the
 * unsigned 503; the order is as `before` (`w.order`), but for the request's own admission when it is the `first` admitted under its ID,
 * and the buyer's client asks again. `first` is true, or the state 'recover' or 'completed' for a later request of the same operation.
 * `w.asked` is emptied. Returns what the key was asked to sign.
 */
export async function assertUndecided(w, { body, answer, base: [status, expected], before, first = false }, leg) {
  const asked = w.asked.splice(0).at(-1);
  assert.deepEqual([asked?.status, typeof expected === 'string' ? asked?.answer.error : asked?.answer], [status, expected], `${leg}: the Base's own answer`);
  assertUnsigned(answer, leg);
  const { jobId } = body.body, after = w.order(jobId);
  assert.deepEqual(first ? withoutAdmission(after, before, body.body, first === true ? 'new' : first, leg) : after, before, `${leg}: the order, what is held for it and the seller's wallet stay as they are`);
  await assertClientAsksAgain({ seller: w.seller, body, answer }, leg);
  return asked;
}
