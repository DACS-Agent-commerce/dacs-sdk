import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { world, purchase, savedBegin, T0 } from './helpers/wire-client-fixture.mjs';
import { OperationError } from '../src/client-errors.mjs';
import { createSourceDemoSellerTransport, sourceDemoSellerTransportConfig } from '../src/dacs/source-demo-seller-transport.mjs';

// The seller world loads only after the kit guard registers the checkout's operation guard.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { withOwnKeyObject } = await import('../../dacs-seller/test/helpers/agent-signing.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { routeEntries, savedAnswer, savedCommandBody, selectedEffectEntry } = await import('../src/dacs/delegated-commands.mjs');
const { SELLER_ANSWER_CLASS } = await import('../src/dacs/seller-response-class.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');

const { payments: PAYMENTS, state: STATE } = DACS_SELLER_HTTP_PATHS;
const COMMANDS_PATH = '/dacs/v1/sessions/commands';
// The seller derives a command's nonce and expiry from its own clock; a command lives 30 seconds.
const COMMAND_LIFETIME_MS = 30_000;

const members = () => ({ authority: 'TEST-seller', sessionPolicyFor: () => ({}), endpointProofFor: () => ({}), effectBoundary: { signerFor() {} } });

test('a seller transport given a session signer resolver refuses with session_signer_unsupported before anything else', () => {
  let called = false;
  const signer = () => { called = true; throw Error('TEST signer called'); };
  for (const value of [signer, null, false, 0, '', {}]) {
    assert.throws(() => createSourceDemoSellerTransport({ ...members(), sessionSignerFor: value }), (error) => error instanceof OperationError && error.code === 'session_signer_unsupported');
    assert.throws(() => createSourceDemoSellerTransport({ ...members(), authority: null, sessionSignerFor: value }), (error) => error instanceof OperationError && error.code === 'session_signer_unsupported');
  }
  assert.equal(called, false);
  assert.throws(() => sourceDemoSellerTransportConfig({ ...members() }), TypeError);
});

test('a seller transport without a session signer resolver constructs, and an explicit undefined is the same as none', () => {
  const absent = createSourceDemoSellerTransport(members());
  const explicit = createSourceDemoSellerTransport({ ...members(), sessionSignerFor: undefined });
  assert.deepEqual(absent.declaration, explicit.declaration);
  assert.equal(Object.isFrozen(absent), true);
  assert.equal(Object.isFrozen(explicit), true);
  for (const required of ['effectBoundary', 'sessionPolicyFor', 'endpointProofFor']) {
    const options = members();
    delete options[required];
    assert.throws(() => createSourceDemoSellerTransport(options), TypeError);
  }
});

test('the package root exports no seller session key registry', async () => {
  const root = await import('../src/index.mjs');
  assert.equal(Object.hasOwn(root, 'createSellerSessionKeys'), false);
});

test('the purchase service and protocol purchases expose no session renewal call', async (t) => {
  const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
  const world = await compositionWorld(t);
  for (const service of [world.service, world.protocol]) {
    assert.equal(Object.hasOwn(service, 'sessionRenewal'), false);
    assert.equal(Object.hasOwn(service, 'sessionRenewalAccept'), false);
  }
  for (const name of ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept']) {
    assert.equal(typeof world.service[name], 'function');
  }
});

test('a purchase without delegated commands saves its approval but makes no seller request or payment', async (t) => {
  const w = await world(t);
  const seller = t.mock.fn(async () => { throw new Error('unexpected seller send'); });
  const plain = await purchase(t, w, { seller });
  await assert.rejects(plain.service.identityRequest(plain.get(), w.buyer.address), { code: 'seller_delegation_invalid' });
  assert.equal(plain.get().state.protocol.sessionDelegation == null, true);
  assert.equal(plain.get().state.protocol.sellerRequests == null, true);

  const begin = savedBegin(w);
  const walletSign = t.mock.method(w.buyer, 'sign');
  const seeded = await purchase(t, w, { seller, protocolPatch: { sessionBegin: begin } });
  const requested = await seeded.service.identityRequest(seeded.get(), w.buyer.address);
  const signature = w.buyer.sign(Buffer.from(requested.delegation.message, 'utf8')).toString('base64url');
  const accept = async () => {
    try { return await seeded.service.agreementDelegation(seeded.get(), signature); }
    catch (error) { assert.ok(error instanceof OperationError); throw error; }
  };
  await assert.rejects(accept(), { code: 'seller_agent_unavailable', message: 'this purchase has no delegated seller command channel; nothing was signed or sent to the seller' });
  assert.deepEqual(seeded.get().state.protocol.sessionBegin, begin);
  const accepted = seeded.get().state.protocol.sessionDelegation;
  assert.equal(accepted.signature, signature);
  assert.equal(seeded.get().state.protocol.sellerRequests == null, true);
  const before = JSON.stringify(seeded.get().state.protocol);
  await Promise.all([assert.rejects(accept(), { code: 'seller_agent_unavailable' }), assert.rejects(accept(), { code: 'seller_agent_unavailable' })]);
  assert.equal(JSON.stringify(seeded.get().state.protocol), before);
  seeded.reopen();
  await assert.rejects(accept(), { code: 'seller_agent_unavailable', message: 'this purchase has no delegated seller command channel; nothing was signed or sent to the seller' });
  assert.equal(JSON.stringify(seeded.get().state.protocol), before);

  const paid = await purchase(t, w, { seller, paid: true, status: 'settled_verified', protocolPatch: { stage: 'payment-observed' } });
  const paymentWrite = t.mock.method(paid.config.walletAgreement.journal, 'put');
  await paid.service.recheck(paid.get(), { verifiedAt: 'TEST-verified', reportedTxHash: 'a'.repeat(64), observation: { observation: { blockNumber: 1 } } });
  const row = paid.get();
  assert.equal(row.status, 'settled_verified');
  assert.equal(row.state.protocol.sellerRequests == null, true);
  assert.equal(row.state.protocol.delegatedCommandHandoffs == null, true);
  assert.equal(row.state.protocol.delivery == null, true);
  assert.equal(seller.mock.callCount(), 0);
  assert.equal(walletSign.mock.callCount(), 1, 'only the caller signs its approval');
  assert.equal(w.state.signs.length, 0, 'no seller request is signed');
  assert.equal(paymentWrite.mock.callCount(), 0, 'no payment journal write');
  assert.equal(paid.ops.history(paid.op.id).filter((event) => event.type === 'protocol_native-evidence').at(-1)?.data.code, 'seller_agent_unavailable');
});

test('a saved begin delegation message survives a restart before wallet approval', async (t) => {
  const w = await world(t);
  const p = await purchase(t, w, { protocolPatch: { sessionBegin: { claim: w.session.claim, scope: { expiresAt: T0 + 1_800_000 } } } });
  const first = await p.service.identityRequest(p.get(), w.buyer.address);
  const saved = p.get().state.protocol;
  p.reopen();
  const again = await p.service.identityRequest(p.get(), w.buyer.address);
  assert.deepEqual(again.delegation, first.delegation);
  assert.deepEqual(p.get().state.protocol.sessionDelegation, saved.sessionDelegation);
  assert.equal(p.get().state.protocol.sellerRequests == null, true);
});

/** A paid purchase run through the public service to its submitted Agreement: the row then waits for the buyer's approval. */
async function agreedPurchase(w, earlier) {
  const p = w.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: w.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: w.walletSign(identity.delegation.message) });
  const presentationSignature = w.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementContextAccept');
  const plan = () => p.call('agreementPlan', { signature: presentationSignature });
  if (earlier.length) {
    const signatures = w.signatures();
    await assert.rejects(plan(), (error) => {
      assert.equal(error.code, 'open_paid_order');
      assert.deepEqual(error.details.openPaidOrders.map(({ operationId, payment, txHash }) => [operationId, payment, txHash]),
        earlier.map(({ id }) => [id, 'paid', w.coordinates(id).reportedTxHash]));
      return true;
    });
    await p.call('acknowledgePaidOrders', { operationIds: earlier.map(({ id }) => id) });
    assert.equal(w.signatures(), signatures);
  }
  const { request } = await plan();
  await p.call('agreementSubmit', { agreementSignature: w.walletSign(request.agreementMessage) });
  return p;
}

// The cases with this world run with a seller's own key object, which signs any answer: the key of the seller package signs no suspension,
// and the buyer reads one a seller's own key signed.
const ownKeyWorld = (t) => delegatedBuyerWorld(t, { paid: true, sendControl: { capabilities: withOwnKeyObject } });

/**
 * A paid purchase whose first payment command the seller withheld: the buyer approves and pays, the first send approval is refused,
 * and the reported transfer sends the payment command. Waits for the host's own answer, which a loaded machine may give after the
 * buyer's call ended, and returns the payment command's ID, its handoff entry and the reported transfer hash.
 */
async function withheldPurchase(w, ...earlier) {
  const p = await agreedPurchase(w, earlier);
  await w.handOff(p);
  w.approval.script.push('refuse');
  let answered;
  const hostAnswered = new Promise((resolve) => { answered = resolve; });
  w.changeNext(PAYMENTS, (answer) => { answered(); return answer; });
  const txHash = w.buyerPays(p);
  await p.call('reportWalletResult', { txHash });
  await hostAnswered;
  if (!w.stored(p.id).state.protocol.sellerSuspension) await p.call('protocolRecheck');
  const [[requestId, entry]] = routeEntries(w.stored(p.id).state.protocol, PAYMENTS);
  return { p, requestId, entry, txHash };
}

const suspensionOf = (w, p) => w.stored(p.id).state.protocol.sellerSuspension;
/** The resume entries `[requestId, entry]` of purchase `p`, the latest first. */
const resumeEntries = (w, p) => routeEntries(w.stored(p.id).state.protocol, PAYMENTS).filter(([, entry]) => entry.resumeOf);
/** The buyer's explicit act: the public recheck naming suspension `id`. */
const act = (p, id) => p.call('protocolRecheck', { resumeSuspensionId: id });
const deliverables = (w) => w.native.node.applied.filter((entry) => entry.artifactKind === 'Deliverable');
/** The bytes of the connector's request `requestId` and its headers, as the seller received them. */
function sentCommand(w, requestId) {
  const request = w.sent(COMMANDS_PATH).find((sent) => JSON.parse(sent.body.toString('utf8')).requestId === requestId);
  return { ...JSON.parse(request.body.toString('utf8')), headers: request.headers };
}
/** The derived request the seller answered the last payment command with, as the buyer verified it. */
const resumedDerived = (w) => JSON.parse(Buffer.from(w.relayed(PAYMENTS).at(-1).answer.headers['x-dacs-derived-request'], 'base64url').toString('utf8'));

test("a delegated suspended payment reads the seller's retained scope before explicit resume", async (t) => {
  const w = await ownKeyWorld(t);
  const { p, requestId, entry } = await withheldPurchase(w);
  const suspension = suspensionOf(w, p), scope = await w.withheldScope(p.jobId);
  assert.deepEqual(Object.keys(scope).sort(), ['hash', 'lane', 'operationId']);
  assert.deepEqual([suspension.cause, suspension.path, w.sellerCommandRows().find((row) => row.requestId === requestId)?.state],
    ['explicit_resume_required', PAYMENTS, 'suspended'], 'the seller holds the retained CREATE');
  const stateSends = w.commandSends(STATE).length, signatures = w.signatures(), sentAt = w.now();
  // The state read is sent under the suspension, and the suspension stands until its hint passes the buyer's check.
  const held = w.holdNext(STATE), acting = act(p, suspension.id);
  await held.reached;
  assert.equal(suspensionOf(w, p)?.id, suspension.id, 'the suspension stands while the state read is in flight');
  held.release();
  await acting;
  assert.equal(w.commandSends(STATE).length, stateSends + 1, 'one suspension-bound state read under its own ID');
  const [[stateId, stateEntry]] = routeEntries(w.stored(p.id).state.protocol, STATE).filter(([, read]) => read.resumeOf === suspension.id);
  assert.deepEqual([stateEntry.stage, stateEntry.resumeOf], ['answered', suspension.id]);
  assert.deepEqual(sentCommand(w, stateId).body.payload.transportIdentity, w.stored(p.id).state.protocol.agreementTransportIdentity);
  // One new payment command carries the suspended payload and the frozen scope.
  const [[resumeId, resumed]] = resumeEntries(w, p);
  assert.notEqual(resumeId, requestId);
  assert.deepEqual([resumed.resumeOf, resumed.resumeSuspension.id, resumed.resumeSuspension.path, resumed.resumeSuspension.cause],
    [requestId, suspension.id, PAYMENTS, 'explicit_resume_required']);
  assert.deepEqual(resumed.explicitResumeScope, scope);
  assert.equal(canonicalize(savedCommandBody(resumed).body), canonicalize(savedCommandBody(entry).body), 'the inner payment body is the suspended one');
  assert.deepEqual(w.commandSends(PAYMENTS).map(({ requestId: id }) => id), [requestId, resumeId]);
  assert.deepEqual(JSON.parse(Buffer.from(sentCommand(w, resumeId).headers['x-dacs-explicit-resume-scope'], 'base64url').toString('utf8')), scope);
  // The seller derives the new command's nonce and its 30-second expiry.
  const derived = resumedDerived(w);
  assert.deepEqual([derived.request.requestId, typeof derived.request.nonce, derived.request.expiresAt], [resumeId, 'string', sentAt + COMMAND_LIFETIME_MS]);
  // The retained CREATE is broadcast once, and no second wallet payment is made.
  assert.deepEqual(deliverables(w).map(({ hash }) => hash), [scope.hash], 'the kept CREATE was broadcast once');
  assert.deepEqual([w.signatures(), suspensionOf(w, p), savedAnswer(resumed).delivery.status], [signatures, undefined, 'held']);
  const suspended = routeEntries(w.stored(p.id).state.protocol, PAYMENTS).find(([id]) => id === requestId)[1];
  assert.deepEqual([suspended.refusal.status, suspended.answer !== undefined], [503, true], 'the suspended entry keeps its signed 503');
  // An automatic recheck carries no resume scope and does not send the resume again.
  await p.call('protocolRecheck');
  assert.deepEqual([w.commandSends(PAYMENTS).filter(({ requestId: id }) => id === resumeId).length,
    w.sent(COMMANDS_PATH).filter((request) => request.headers['x-dacs-explicit-resume-scope'] !== undefined).length], [1, 1]);
  // A wrong hint is refused before anything is resumed.
  const wrong = await withheldPurchase(w, p), wrongSuspension = suspensionOf(w, wrong.p);
  w.changeNext(STATE, resignedAnswer(w, (answer) => ({ ...answer, resumeHint: { ...answer.resumeHint, extra: 'TEST-wrong-hint' } })));
  const paymentsBefore = w.commandSends(PAYMENTS).length;
  await assert.rejects(act(wrong.p, wrongSuspension.id), { code: 'explicit_resume_unavailable' });
  assert.deepEqual([w.commandSends(PAYMENTS).length, resumeEntries(w, wrong.p).length, suspensionOf(w, wrong.p).id],
    [paymentsBefore, 0, wrongSuspension.id], 'nothing is resumed and the suspension stands');
  // A scope the seller cannot match dispatches and broadcasts nothing.
  const mismatched = await withheldPurchase(w, p, wrong.p), broadcasts = deliverables(w).length;
  w.changeNext(STATE, resignedAnswer(w, (answer) => ({ ...answer, resumeHint: { ...answer.resumeHint, hash: 'f'.repeat(64) } })));
  await act(mismatched.p, suspensionOf(w, mismatched.p).id);
  assert.deepEqual([deliverables(w).length, resumeEntries(w, mismatched.p)[0][1].stage, suspensionOf(w, mismatched.p) !== undefined],
    [broadcasts, 'pending', true], 'a scope the seller does not match makes no broadcast');
});

test('a signed suspended payment refusal resumes once for the matching buyer action', async (t) => {
  const w = await ownKeyWorld(t);
  const { p, requestId, entry, txHash } = await withheldPurchase(w);
  const suspension = suspensionOf(w, p), scope = await w.withheldScope(p.jobId), signatures = w.signatures();
  // The authenticated suspension arrives under the payment's own ID.
  const heldAnswer = w.relayed(PAYMENTS).find(({ answer }) => answer.status === 503);
  const suspendedAnswer = JSON.parse(Buffer.from(heldAnswer.answer.body).toString('utf8')).result.answer;
  assert.deepEqual([heldAnswer.answer.status, suspendedAnswer.error, suspendedAnswer.cause], [503, 'seller_stopped', 'explicit_resume_required']);
  const record = w.records(p.id).find(([key]) => key === `session:${requestId}`)[1];
  assert.deepEqual([entry.request.requestId, typeof entry.bodyB64], [requestId, 'string'], 'the verified ID and body are retained');
  assert.deepEqual([record.lastClass, record.answer, suspension.cause, suspension.path],
    [SELLER_ANSWER_CLASS.SUSPENDED, undefined, 'explicit_resume_required', PAYMENTS], 'the recorder keeps its class and cause with no snapshot');
  assert.deepEqual([scope !== null, w.sellerCommandRows().find((row) => row.requestId === requestId)?.state], [true, 'suspended']);
  // Nothing automatic, after a restart, or on a second connection continues or sends.
  const sends = w.sent(COMMANDS_PATH).length, payments = w.commandSends(PAYMENTS).length;
  await p.call('protocolRecheck');
  w.restart();
  const second = w.secondService();
  await second.service.protocolRecheck({ operationId: p.id, token: p.token });
  assert.deepEqual([w.sent(COMMANDS_PATH).length, w.commandSends(PAYMENTS).length, second.protocolRechecks(), deliverables(w).length],
    [sends, payments, 0, 0], 'the suspension gate stops every automatic path first');
  // An ordinary payment step selects the suspended entry and replays its saved 503, sending nothing.
  await p.call('reportWalletResult', { txHash });
  assert.deepEqual([selectedEffectEntry(w.stored(p.id).state.protocol, PAYMENTS, savedCommandBody(entry).body.payload),
    w.commandSends(PAYMENTS).length, routeEntries(w.stored(p.id).state.protocol, PAYMENTS).find(([id]) => id === requestId)[1].refusal.status],
    [requestId, payments, 503]);
  // A resume the seller refuses before broadcast closes unsent and restores the suspension.
  w.approval.script.push('refuse');
  await act(p, suspension.id);
  const [[r1, r1Entry]] = resumeEntries(w, p);
  assert.deepEqual([resumeEntries(w, p).length, r1Entry.refusedUnsent, r1Entry.refusal.status, r1Entry.refusal.cause,
    suspensionOf(w, p).id, deliverables(w).length], [1, true, 503, 'explicit_resume_required', suspension.id, 0]);
  const afterRefusal = w.sent(COMMANDS_PATH).length;
  await p.call('protocolRecheck');
  w.restart();
  assert.equal(w.sent(COMMANDS_PATH).length, afterRefusal, 'an automatic recheck and a restart send nothing');
  // With the approval given, the next act sends one new command that retries the refused one.
  const sentAt = w.now();
  await act(p, suspension.id);
  const [[r2, r2Entry], [r1Again]] = resumeEntries(w, p);
  assert.deepEqual([resumeEntries(w, p).length, r2Entry.resumeOf, r2Entry.retryOf, r1Again], [2, requestId, r1, r1], 'the second resume retries the refused one');
  assert.equal(canonicalize(savedCommandBody(r2Entry).body), canonicalize(savedCommandBody(entry).body), 'the second resume carries the same payment body');
  assert.deepEqual(r2Entry.explicitResumeScope, scope);
  assert.deepEqual(w.commandSends(PAYMENTS).map(({ requestId: id }) => id), [requestId, r1, r2]);
  assert.deepEqual([w.commandSends(PAYMENTS).filter(({ requestId: id }) => id === r1).length, deliverables(w).map(({ hash }) => hash)],
    [1, [scope.hash]], 'the refused resume is never sent again and the kept CREATE is broadcast once');
  assert.deepEqual([w.signatures(), suspensionOf(w, p)], [signatures, undefined], 'one payment, with no second wallet signature');
  const derived = resumedDerived(w);
  assert.deepEqual([derived.request.requestId, typeof derived.request.nonce, derived.request.expiresAt], [r2, 'string', sentAt + COMMAND_LIFETIME_MS]);
  // A repeat act and a restart send nothing and pay nothing.
  const afterPay = [w.commandSends(PAYMENTS).length, w.sent(COMMANDS_PATH).length];
  await act(p, suspension.id);
  w.restart();
  assert.deepEqual([w.commandSends(PAYMENTS).length, w.sent(COMMANDS_PATH).length], afterPay);
  // Past its capability window a second suspended purchase refuses the act locally with nothing sent.
  const later = await withheldPurchase(w, p), laterSuspension = suspensionOf(w, later.p);
  w.advanceBoth(w.stored(later.p.id).state.protocol.sessionCommandCapability.expiresAt - w.now() + 1);
  const laterSends = w.sent(COMMANDS_PATH).length;
  await assert.rejects(act(later.p, laterSuspension.id), { code: 'explicit_resume_unavailable' });
  assert.deepEqual([w.sent(COMMANDS_PATH).length, suspensionOf(w, later.p).id], [laterSends, laterSuspension.id], 'the purchase stays suspended');
});

const sourceDirectory = fileURLToPath(new URL('../src/', import.meta.url));
const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const REMOVED_NAMES = ['seller-session-keys', 'seller-wire-authentication', 'createSellerSessionKeys', 'createSellerSessionKeysInternal', 'createSellerWireAuthentication'];

// Source text with comments removed: a doc that names a retired symbol is not a use of it.
function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}
function removedNames(text) {
  const code = withoutComments(text);
  return REMOVED_NAMES.filter((name) => code.includes(name));
}
function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? sourceFiles(join(directory, entry.name)) : entry.name.endsWith('.mjs') ? [join(directory, entry.name)] : []);
}
const filesNamingRemoved = (entries) => entries.filter(([, text]) => removedNames(text).length > 0);

test('no shipped client module imports or names the removed session key and wire authentication files', async () => {
  const root = await import('../src/index.mjs');
  const files = sourceFiles(sourceDirectory);
  assert.deepEqual(filesNamingRemoved(files.map((file) => [file, readFileSync(file, 'utf8')])).map(([file]) => file.slice(sourceDirectory.length)), []);
  // Only the delegated transport still names a session signer, in its refusal of a buyer-supplied one.
  const namesSigner = files.filter((file) => withoutComments(readFileSync(file, 'utf8')).includes('sessionSignerFor')).map((file) => file.slice(sourceDirectory.length));
  assert.deepEqual(namesSigner, ['dacs/source-demo-seller-transport.mjs']);
  // The two deleted files are gone; the brand module stays for its wallet importers.
  for (const path of ['src/dacs/seller-session-keys.mjs', 'src/dacs/seller-wire-authentication.mjs']) assert.equal(existsSync(join(packageDirectory, path)), false, path);
  assert.equal(existsSync(join(packageDirectory, 'src/dacs/keyless-brands.mjs')), true);
  // Every shipped source file exists, and the root has no registry export.
  const manifest = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8'));
  for (const path of manifest.files.filter((entry) => entry.startsWith('src/'))) assert.equal(existsSync(join(packageDirectory, path)), true, path);
  assert.equal('createSellerSessionKeys' in root, false);
  assert.equal('createSellerSessionKeysInternal' in root, false);
  // A source file that imports a deleted module is one scan hit, so the scan would catch its return.
  assert.equal(filesNamingRemoved([['TEST-sample.mjs', "import { createSellerWireAuthentication } from './seller-wire-authentication.mjs';"]]).length, 1);
});

for (const [label, listing] of [
  ['missing Listing', undefined], ['null Listing', null], ['missing seller', {}],
  ['missing endpoint', { seller: {} }], ['empty endpoint', { seller: { publicEndpoint: '' } }]
]) {
  test(`a non-delegated purchase reports its ${label} before the missing channel`, async t => {
    const w = await world(t);
    const p = await purchase(t, w, { paid: true, status: 'settled_verified', protocolPatch: { listing, stage: 'payment-observed' } });
    const recheck = async () => {
      await p.service.recheck(p.get(), { verifiedAt: 'TEST-verified', reportedTxHash: 'a'.repeat(64), observation: { observation: { blockNumber: 1 } } });
      const event = p.ops.history(p.op.id).filter(event => event.type === 'protocol_native-evidence').at(-1);
      assert.equal(event.data.code, 'seller_agent_unavailable');
      assert.equal(event.data.reason, 'paid, delivery not confirmed yet; do not pay again (held: no seller agent endpoint is known for this seller)');
      assert.equal(p.get().status, 'settled_verified');
    };
    await recheck();
    await recheck();
    p.reopen();
    await recheck();
    assert.equal(p.get().state.protocol.sellerRequests == null, true);
    assert.equal(p.get().state.protocol.delegatedCommandHandoffs == null, true);
  });
}
