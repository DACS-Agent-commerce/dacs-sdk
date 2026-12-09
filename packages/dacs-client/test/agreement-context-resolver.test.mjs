// The installed Agreement context resolver on its own, over a stand-in for the plan step's seller route, and the plan step's
// provider read that calls it. Nothing here reaches a seller: the stand-in answers or throws what each case gives it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementContextConfig, agreementContextScope, contextWireScope, resolveAgreementContext } from '../src/dacs/agreement-context-consumer.mjs';
import { createAgreementContextResolver } from '../src/dacs/agreement-context-resolver.mjs';
import { SellerRefusedError, SellerUnavailableError } from '../src/dacs/seller-http.mjs';
import { SELLER_ANSWER_CLASS } from '../src/dacs/seller-response-class.mjs';
import { StaleProtocolCheck } from '../src/dacs/protocol-purchases.mjs';
import { OperationError } from '../src/client-errors.mjs';
import { claimForAddress } from '../src/signatures.mjs';

const AUTHORITY = 'operator:test-resolver';
const JOB = 'TEST-job-1';
const GENERATED_AT = 1_700_000_000_000;
const BUYER_WALLET = '0x' + 'b'.repeat(64);
const SELLER = 'did:demos:agent:' + 'a'.repeat(64);
const OTHER_PARTY = 'did:demos:agent:' + 'f'.repeat(64);
const operation = { accountId: 'TEST-buyer', id: 'TEST-operation', terms: { buyer: { wallet: BUYER_WALLET }, seller: { claim: SELLER, payee: '0x' + 'c'.repeat(64) },
  listing: { listingId: 'TEST-listing', version: 1, contentHash: 'd'.repeat(64) }, price: { amount: '1', currency: 'DEM', amountOs: '1000000000' }, protocol: { jobId: JOB } } };
const buyerBundle = { bundleVersion: '1', presentedBy: claimForAddress(BUYER_WALLET) };
// The plan step's full scope (with the local account and operation ids) and the request it gives the provider.
const scope = agreementContextScope({ operation, buyerBundle, generatedAt: GENERATED_AT });
const request = () => structuredClone({ scope, buyerIdentityBundle: buyerBundle });
// The members of the seller's input the resolver reads; the plan step's consumer checks the rest.
const sellerInput = { jobId: JOB, seller: { identityBundle: { presentedBy: SELLER } } };
const present = () => ({ disposition: 'present', value: { input: structuredClone(sellerInput), scope: contextWireScope(scope) } });
const VET_REFUSAL = { code: 'party_vet_non_pass', disposition: 'rejected', errorClass: 'counterparty', reason: 'TEST the buyer did not pass Vet' };

/** A stand-in for the plan step's seller route: `respond()` gives each answer (or throws), and `calls` keeps each send's arguments. */
function sellerRoute(respond) {
  const calls = [];
  return { calls, route: { sendContext: async (...args) => { calls.push(args); return respond(); } } };
}
const answering = (answer) => sellerRoute(() => structuredClone(answer));
const throwing = (error) => sellerRoute(() => { throw error; });
const resolver = () => createAgreementContextResolver({ authority: AUTHORITY });
const resolveOver = (seller) => resolver().resolve(request(), seller.route);
/** Matches the resolver's own refusal: an OperationError whose message starts with its code, with `cause` kept when given. */
const refusal = (code, cause) => (error) => {
  assert.equal(error.name, 'OperationError', error.message);
  assert.equal(error.code, code, error.message);
  assert.ok(error.message.startsWith(`${code}: `), error.message);
  if (cause !== undefined) assert.equal(error.cause, cause);
  return true;
};
/** The plan step's provider read of the installed resolver, its seller route answering through `sendContextBody`. */
const planStepRead = (sendContextBody, config = agreementContextConfig(resolver())) => resolveAgreementContext(config, { operation, listing: null, buyerBundle,
  generatedAt: GENERATED_AT, ...(sendContextBody ? { sendContextBody } : {}) });

test('a present answer comes back with the full request scope and the seller\'s input unchanged', async () => {
  const answer = present(), seller = answering(answer);
  const result = await resolveOver(seller);
  assert.deepEqual(result, { disposition: 'present', value: { input: answer.value.input, scope } });
  assert.deepEqual(Object.keys(result.value.scope).sort(), Object.keys(scope).sort(), 'the full scope, account and operation included');
  assert.deepEqual(seller.calls, [[]], 'one send, which carries nothing the resolver chose');
});

test('an answer that echoes another scope or job is refused as a request mismatch', async () => {
  const changes = {
    'another price': (value) => { value.scope.price = { ...value.scope.price, amount: '2' }; },
    'another generation time': (value) => { value.scope.generatedAt += 1; },
    'another buyer bundle hash': (value) => { value.scope.buyerBundleHash = 'e'.repeat(64); },
    'an added scope member': (value) => { value.scope.account = scope.account; },
    'another input job': (value) => { value.input.jobId = 'TEST-job-2'; },
  };
  for (const [label, change] of Object.entries(changes)) {
    const answer = present();
    change(answer.value);
    await assert.rejects(resolveOver(answering(answer)), refusal('agreement_context_request_mismatch'), label);
  }
});

test('an over-limit answer is refused as oversized', async () => {
  const cause = new SellerUnavailableError('TEST over the limit', 'oversized');
  await assert.rejects(resolveOver(throwing(cause)), refusal('agreement_context_oversized', cause));
});

test('a seller timeout is refused as late', async () => {
  const cause = new SellerUnavailableError('TEST no answer in time', 'timeout');
  await assert.rejects(resolveOver(throwing(cause)), refusal('agreement_context_late', cause));
});

test('an unauthenticated answer is refused as unauthenticated', async () => {
  const cause = new SellerUnavailableError('TEST unsigned', 'response-auth');
  await assert.rejects(resolveOver(throwing(cause)), refusal('agreement_context_unauthenticated', cause));
});

test('any other transport failure is refused as unavailable with its cause kept', async () => {
  const causes = [...['network', 'tls', 'status-5xx'].map((causeCode) => new SellerUnavailableError(`TEST ${causeCode}`, causeCode)), new TypeError('TEST a plain failure')];
  for (const cause of causes) await assert.rejects(resolveOver(throwing(cause)), refusal('agreement_context_unavailable', cause), cause.message);
});

test('a malformed request or route is refused with agreement_context_request_invalid before any route call', async () => {
  const seller = answering(present());
  const withScope = (change) => { const value = request(); change(value.scope); return value; };
  const cyclic = request();
  cyclic.buyerIdentityBundle.self = cyclic.buyerIdentityBundle;
  const forms = {
    'a null request': [null],
    'an array request': [[]],
    'a text request': ['TEST'],
    'a request without its scope': [{ buyerIdentityBundle: buyerBundle }],
    'a request without its bundle': [{ scope }],
    'a request with an extra member': [{ ...request(), extra: true }],
    'a bundle that is not an object': [{ scope, buyerIdentityBundle: 'TEST' }],
    'a scope that is not an object': [{ scope: [], buyerIdentityBundle: buyerBundle }],
    'a scope without its account': [withScope((value) => { delete value.account; })],
    'a scope whose account is undefined': [withScope((value) => { value.account = undefined; })],
    'a scope whose operation is not text': [withScope((value) => { value.operation = 1; })],
    'a scope with a NaN member': [withScope((value) => { value.generatedAt = Number.NaN; })],
    'a scope with a BigInt member': [withScope((value) => { value.generatedAt = 1n; })],
    'a cyclic request': [cyclic],
    'no route': [request(), undefined],
    'an empty route': [request(), {}],
    'a route whose send is not a function': [request(), { sendContext: 'TEST' }],
  };
  for (const [label, [value, ...route]] of Object.entries(forms)) {
    await assert.rejects(resolver().resolve(value, route.length ? route[0] : seller.route), refusal('agreement_context_request_invalid'), label);
  }
  assert.equal(seller.calls.length, 0, 'nothing was sent');
});

test('an answer that is neither present nor a Vet refusal is refused as invalid', async () => {
  const valueWith = (change) => { const answer = present(); change(answer); return answer; };
  const answers = {
    'a text answer': 'TEST',
    'a null answer': null,
    'an array answer': [],
    'an unknown disposition': valueWith((answer) => { answer.disposition = 'TEST'; }),
    'an absent answer': { disposition: 'absent', reason: 'TEST' },
    'an indeterminate answer': { disposition: 'indeterminate', reason: 'TEST' },
    'a bare rejected answer': { disposition: 'rejected', reason: 'TEST' },
    'a Vet refusal of another error class': { ...VET_REFUSAL, errorClass: 'TEST' },
    'a present answer without its value': { disposition: 'present' },
    'a value without its input': valueWith((answer) => { delete answer.value.input; }),
    'an input that is not an object': valueWith((answer) => { answer.value.input = 'TEST'; }),
    'an extra answer member': valueWith((answer) => { answer.extra = true; }),
    'an extra value member': valueWith((answer) => { answer.value.extra = true; }),
  };
  for (const [label, answer] of Object.entries(answers)) await assert.rejects(resolveOver(answering(answer)), refusal('agreement_context_invalid'), label);
});

test('an answer that names another seller is refused as a seller mismatch', async () => {
  const answer = present();
  answer.value.input.seller.identityBundle.presentedBy = OTHER_PARTY;
  await assert.rejects(resolveOver(answering(answer)), refusal('agreement_context_seller_mismatch'));
  delete answer.value.input.seller;
  await assert.rejects(resolveOver(answering(answer)), refusal('agreement_context_seller_mismatch'), 'no seller party');
});

test('a seller Vet refusal comes back as the rejected answer the plan step holds', async () => {
  assert.deepEqual(await resolveOver(answering(VET_REFUSAL)), { disposition: 'rejected', reason: VET_REFUSAL.reason, code: VET_REFUSAL.code, errorClass: VET_REFUSAL.errorClass });
});

test('a definite seller refusal comes back as a rejected answer, and a refusal with no definite class is refused as unavailable', async () => {
  const closed = new SellerRefusedError('context_job_closed', 'TEST the job is closed', 409, SELLER_ANSWER_CLASS.FAILED_BOOTSTRAP);
  assert.deepEqual(await resolveOver(throwing(closed)), { disposition: 'rejected', reason: 'context_job_closed: TEST the job is closed', code: 'context_job_closed', status: 409 });
  const unknown = new SellerRefusedError('TEST-code', 'TEST no class', 409, SELLER_ANSWER_CLASS.UNKNOWN);
  await assert.rejects(resolveOver(throwing(unknown)), refusal('agreement_context_unavailable', unknown));
});

test('a refusal raised by the route passes through unchanged', async () => {
  for (const error of [new OperationError('writes_stopped', 'TEST stopped'), new OperationError('profile_not_admitted', 'TEST held')]) {
    await assert.rejects(resolveOver(throwing(error)), (thrown) => thrown === error, error.code);
  }
});

test('the resolver value is exactly authority and resolve, frozen, and construction sends nothing', async () => {
  const built = resolver();
  assert.deepEqual(Object.keys(built).sort(), ['authority', 'resolve']);
  assert.ok(Object.isFrozen(built));
  assert.equal(built.authority, AUTHORITY);
  const configured = agreementContextConfig(built);
  assert.deepEqual([configured.authority, configured.resolve], [built.authority, built.resolve], 'the protocol accepts the value as its Agreement context');
  // The factory is given no route, so building one can send nothing; the route reaches a resolver only through the plan step.
  for (const authority of [undefined, null, 1, '', 'Operator:upper', 'a'.repeat(121), 'TEST-label', 'TP1-label', 'two\nlines']) {
    assert.throws(() => createAgreementContextResolver({ authority }), { name: 'TypeError', message: 'agreement_context_authority_invalid' }, String(authority));
  }
  assert.throws(() => createAgreementContextResolver(), { name: 'TypeError', message: 'agreement_context_authority_invalid' }, 'no options');
  assert.throws(() => createAgreementContextResolver({ authority: AUTHORITY, sellerEndpoint: 'https://seller.example.test' }),
    { name: 'TypeError', message: 'agreement context resolver option is not accepted: sellerEndpoint' });
});

test('the plan step\'s provider read ends held, not present, when the resolver refuses', async () => {
  const bodies = [];
  const answers = {
    unauthenticated: () => { throw new SellerUnavailableError('TEST unsigned', 'response-auth'); },
    'another seller': () => { const answer = present(); answer.value.input.seller.identityBundle.presentedBy = OTHER_PARTY; return answer; },
    'another scope': () => { const answer = present(); answer.value.scope.generatedAt += 1; return answer; },
    oversized: () => { throw new SellerUnavailableError('TEST over the limit', 'oversized'); },
  };
  for (const [label, answer] of Object.entries(answers)) {
    const resolved = await planStepRead(async (body) => { bodies.push(body); return answer(); });
    assert.notEqual(resolved.disposition, 'present', label);
    assert.ok(resolved.reason.startsWith('CONTEXT_PROVIDER_FAILED: agreement_context_'), `${label}: ${resolved.reason}`);
  }
  // The plan step fixes the one body the route sends: its wire scope and the buyer's bundle.
  for (const body of bodies) assert.deepEqual(body, { scope: contextWireScope(scope), buyerIdentityBundle: buyerBundle });
});

test('the plan step\'s provider read rethrows a route refusal and holds only the resolver\'s own refusals', async () => {
  const routeRefusals = [new OperationError('session_gone_reapprove', 'TEST approve again'), new OperationError('writes_stopped', 'TEST stopped'), new StaleProtocolCheck(operation)];
  for (const error of routeRefusals) await assert.rejects(planStepRead(async () => { throw error; }), (thrown) => thrown === error, error.code);
  const held = [[new SellerUnavailableError('TEST no answer in time', 'timeout'), 'agreement_context_late'], [new TypeError('TEST a plain failure'), 'agreement_context_unavailable']];
  for (const [error, code] of held) {
    const resolved = await planStepRead(async () => { throw error; });
    assert.equal(resolved.disposition, 'indeterminate', code);
    assert.ok(resolved.reason.startsWith(`CONTEXT_PROVIDER_FAILED: ${code}`), resolved.reason);
  }
  // An operator-written provider, given no seller route: every throw is held, as before.
  const operatorProvider = agreementContextConfig({ authority: 'operator:test-provider', resolve: async () => { throw new OperationError('writes_stopped', 'TEST stopped'); } });
  const resolved = await planStepRead(null, operatorProvider);
  assert.deepEqual(resolved, { disposition: 'indeterminate', reason: 'CONTEXT_PROVIDER_FAILED: TEST stopped' });
});
