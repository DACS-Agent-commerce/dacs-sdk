// A buyer's explicit resume of a delegated payment the seller withheld, against the real paid delegated host. The host's Deliverable
// wallet asks the test for each send approval; refusing the first one makes the seller keep its signed CREATE and answer the payment
// command with a signed suspension. The buyer's command client then names that CREATE in one scope header on a new payment command,
// sent through the real pinned connector, and the seller sends the kept CREATE once.
import { approved, digestOf, policy } from './helpers/approved-policy.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
const { canonicalize } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS, signWireResponse } = await import('@kynesyslabs/dacs/wire');

// Seller source loads after the kit guard fixture; the buyer world installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { withOwnKeyObject } = await import('../../dacs-seller/test/helpers/agent-signing.mjs');
const { untilCommitted } = await import('./helpers/paid-receipt-steps.mjs');

const { routeEntries, savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');

const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');

const { payments: PAYMENTS, state: STATE } = DACS_SELLER_HTTP_PATHS;
approved.push(digestOf(policy));
// A seller's own key object signs a suspension; the key of the seller package signs none.
const ownKey = { sendControl: { capabilities: withOwnKeyObject } };
const openWorld = (t, options) => delegatedBuyerWorld(t, { checked: policy, paid: true, connectionWaitFactor: 6, ...options });

const json = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));

/** The change of the host's next answer that replaces its answer with `refusal` under `status`, signed again with the seller's own key. */
const resignedRefusal = (w, refusal, status = 503) => async (answer) => {
  const derived = JSON.parse(Buffer.from(answer.headers['x-dacs-derived-request'], 'base64url').toString('utf8')), { binding } = w.admission, { sellerKey } = w.native;
  const text = canonicalize({ ...json(answer.body), result: { answer: refusal } });
  const peer = await signWireResponse(derived.envelope.payload, status, text, { signer: { claim: sellerKey.claim, sign: (bytes) => sellerKey.sign(bytes) }, binding,
    local: w.admission.currentLocal(), purchaseProfile: binding.profile, now: w.now() });
  return { status, headers: { ...answer.headers, 'x-dacs-seller-peer': peer }, body: Buffer.from(text) };
};

/** A paid purchase run through the public service up to its submitted Agreement: the row then waits for the buyer's approval. */
async function agreedPurchase(w) {
  const p = w.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: w.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: w.walletSign(identity.delegation.message) });
  const presentationSignature = w.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: presentationSignature });
  await p.call('agreementSubmit', { agreementSignature: w.walletSign(request.agreementMessage) });
  await untilCommitted(w, p);
  await w.savedAsChecked(p);
  w.seedProtocol(p.id, { paymentRequest: NO_PAYMENT_REQUEST });
  return p;
}

/**
 * A paid purchase whose first payment command the seller withheld: the buyer approves and pays, the first send approval is refused,
 * and the reported transfer sends the payment command. It waits for the host's own answer to that command, which a loaded machine
 * may give after the buyer's call ended; the buyer then sends the same command once more on a recheck and the seller answers it
 * from its suspended row. Returns `{ p, requestId, entry, reported }`: the payment command's ID, its handoff entry and what the
 * public report call resolved.
 */
async function withheldPurchase(w) {
  const p = await agreedPurchase(w);
  await w.handOff(p);
  w.approval.script.push('refuse');
  let answered;
  const hostAnswered = new Promise((resolve) => { answered = resolve; });
  w.changeNext(PAYMENTS, (answer) => { answered(); return answer; });
  const reported = await p.call('reportWalletResult', { txHash: w.buyerPays(p) });
  await hostAnswered;
  if (!w.stored(p.id).state.protocol.sellerSuspension) await p.call('protocolRecheck');
  const [[requestId, entry]] = routeEntries(w.stored(p.id).state.protocol, PAYMENTS);
  return { p, requestId, entry, reported };
}

/** The last evidence-step event of purchase `p`: a held row's code or cause is kept in its data. */
const heldEvent = (w, p) => w.events(p.id).filter(({ type }) => type === 'protocol_native-evidence').at(-1);

const suspensionOf = (w, p) => w.stored(p.id).state.protocol.sellerSuspension;
/** The resume entries `[requestId, entry]` of purchase `p`, the latest first. */
const resumeEntries = (w, p) => routeEntries(w.stored(p.id).state.protocol, PAYMENTS).filter(([, entry]) => entry.resumeOf);
/** The buyer's explicit act: the public recheck naming suspension `id`. */
const act = (p, id) => p.call('protocolRecheck', { resumeSuspensionId: id });
const otherHash = 'ab12'.repeat(16);
const resumeRefusal = { error: 'TEST-session-123', message: `TEST-session-123 ${otherHash}` };
const views = async (w, p) => {
  const { protocolView, diagnosticProtocolView } = await import('../src/dacs/protocol-purchases.mjs');
  const row = w.stored(p.id);
  return [protocolView(row), diagnosticProtocolView(row), w.events(p.id)];
};

test('a refused payment shows the reported transaction hash after reopening', async (t) => {
  const w = await openWorld(t), p = await agreedPurchase(w);
  await w.handOff(p);
  const txHash = w.buyerPays(p);
  w.changeNext(PAYMENTS, resignedRefusal(w, { error: 'job_closed', message: otherHash }, 409));
  await p.call('reportWalletResult', { txHash });
  w.restart();
  const shown = await views(w, p);
  assert.equal(heldEvent(w, p).data.code, 'job_closed');
  assert.equal(shown[0].lastAttempt.txHash, txHash);
  assert.ok(!JSON.stringify(shown).includes(otherHash));
});

test('a refused resumed payment keeps its full answer privately and stays pending after reopening', async (t) => {
  const w = await openWorld(t, ownKey), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
  let answer;
  w.changeNext(PAYMENTS, async (original) => {
    const changed = await resignedRefusal(w, resumeRefusal)(original);
    answer = json(changed.body);
    return changed;
  });
  const result = await act(p, id), sends = w.commandSends(PAYMENTS).length;
  w.restart();
  const [[, head]] = resumeEntries(w, p);
  assert.ok(answer);
  assert.deepEqual(head.refusedAnswer, { status: 503, answer });
  assert.deepEqual([head.stage, head.unresolved, head.answer, head.refusal, suspensionOf(w, p).id], ['pending', true, undefined, undefined, id]);
  const shown = JSON.stringify([result, await views(w, p)]);
  for (const text of [resumeRefusal.error, otherHash]) assert.ok(!shown.includes(text));
  await p.call('protocolRecheck');
  assert.equal(w.commandSends(PAYMENTS).length, sends);
});

test('a resumed payment refusal uses a plain error and the saved command hash', async (t) => {
  const { OperationError } = await import('../src/client-errors.mjs');
  const w = await openWorld(t, ownKey), { p } = await withheldPurchase(w), { id } = suspensionOf(w, p);
  w.changeNext(PAYMENTS, resignedRefusal(w, resumeRefusal));
  // The payment step catches the error to record a held attempt. Observe it at that check.
  let refusal;
  Object.defineProperty(OperationError, Symbol.hasInstance, { configurable: true, value(error) {
    const matches = Function.prototype[Symbol.hasInstance].call(this, error);
    if (matches && error.details?.status === 503) refusal = error;
    return matches;
  } });
  try { await act(p, id); } finally { delete OperationError[Symbol.hasInstance]; }
  const [[, head]] = resumeEntries(w, p), { txHash } = savedCommandBody(head).body.payload;
  assert.equal(txHash, w.coordinates(p.id).reportedTxHash);
  assert.equal(refusal.code, 'seller_refusal_invalid');
  assert.equal(refusal.message, 'the seller refused this request: seller_refusal_invalid');
  assert.deepEqual(refusal.details, { status: 503, txHash });
});

test('a refused state read keeps the suspension and reports the buyer transaction hash', async (t) => {
  const w = await openWorld(t, ownKey), { p } = await withheldPurchase(w), suspension = suspensionOf(w, p);
  const sends = w.commandSends(PAYMENTS).length, txHash = w.coordinates(p.id).reportedTxHash;
  w.changeNext(STATE, resignedRefusal(w, { error: 'job_closed', message: otherHash }, 409));
  await assert.rejects(act(p, suspension.id), { code: 'job_closed', details: { status: 409, txHash } });
  assert.deepEqual(suspensionOf(w, p), suspension);
  assert.deepEqual([w.commandSends(PAYMENTS).length, resumeEntries(w, p).length], [sends, 0]);
});
