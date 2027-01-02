import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { contentHash, canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { openDatabase, transaction, isUniqueViolation } from './helpers/purchase-integrity-database.mjs';
import { registerPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { PUBLIC_PROFILE, FIXTURE_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';

// Local ports only. Keep the two factories, purchase store and Listing checks real.
function configuration(path, name) {
  const url = new URL('../src/dacs/' + path, import.meta.url);
  return `export * from "${url}"; export const ${name} = value => value;`;
}

const fixtures = {
  '../wallet/devnet-native-transport.mjs': configuration('../wallet/devnet-native-transport.mjs', 'isDevnetAgreementTransport'),
  '../devnet-demo/commitment-consumer.mjs': configuration('../devnet-demo/commitment-consumer.mjs', 'devnetNativeCommitmentConfig'),
  './buyer-chain-readback.mjs': configuration('./buyer-chain-readback.mjs', 'createBuyerChainReadback'),
  './native-agreement-payment-consumer.mjs': configuration('./native-agreement-payment-consumer.mjs', 'nativeAgreementPaymentConfig'),
  './native-payment-evidence-consumer.mjs': configuration('./native-payment-evidence-consumer.mjs', 'nativePaymentEvidenceConfig'),
  '../wallet/journal-identity.mjs': 'export const boundJournalId = () => "local", journalHolders = { get: journal => journal };',
  './source-demo-seller-transport.mjs': 'export const sourceDemoSellerTransportConfig = value => value;',
};

fixtures['./two-sided-vet.mjs'] = `
  export { mutualAgreementInput, sellerIdentityMatches } from "${new URL('../src/dacs/two-sided-vet.mjs', import.meta.url)}";
  export const isTwoSidedVet = () => true, joinTwoSidedVet = vet => vet, requireApprovedPolicy = () => {};
`;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/protocol-purchases.mjs') && Object.hasOwn(fixtures, specifier)) {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fixtures[specifier]) };
    }
    return next(specifier, context);
  },
});
const { createProtocolPurchases, OFFLINE_AGREEMENT_MODE, protocolStageHelp } = await import('../src/dacs/protocol-purchases.mjs');
const { createPurchaseService, approvalBinding, purchaseNext } = await import('../src/purchases.mjs');
const { createPurchaseOperations } = await import('../src/host/purchase-ops.mjs');
const { buyerAdmission } = await import('../src/public-admission.mjs');
hook.deregister();

const minute = 60_000, start = 1_900_000_000_000;
const iso = time => new Date(time).toISOString();
const wallet = '0x' + 'cd'.repeat(32), payee = '0x' + 'ab'.repeat(32);
const seller = 'did:demos:agent:' + payee.slice(2);
const jobId = '01M5YKPJG0248H248H248H248H', accountId = 'local';
const digest = value => sha256Hex(canonicalize(value));
function range(seconds = 21600, end = start + 24 * 60 * minute) {
  const identity = { bundleVersion: '1', presentedBy: seller, presentedAt: start, claims: [{ ref: seller }],
    presentation: { kind: 'per-claim', signatures: [{ ref: seller, signature: 'proof' }] } };
  return {
    dacsVersion: '1', listingId: 'report', listingVersion: 1,
    seller: { identity, displayName: 'Report', publicEndpoint: 'https://seller.example.test' },
    offering: { title: 'Report', description: 'Report', category: 'data.test', tags: ['report'],
      deliverable: { kind: 'storage-program', accessModel: 'public', expectedSizeBytes: 1024 } },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pipeline: [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: 'demos-native:DEM' } }, { kind: 'deliver-storage-program' }],
    pricing: { kind: 'negotiable', bandCenter: { amount: '2', currency: 'DEM' }, minPct: 20, maxPct: 10 },
    acceptedRails: [{ railId: 'demos-native:DEM', railVersion: 1 }],
    terms: { deadlineSecAfterCommit: seconds }, validity: { notBefore: start - 1, notAfter: end },
    signature: { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 7).toString('base64url') },
  };
}
const store = { transaction, isUniqueViolation };
const endpoint = 'https://seller.example.test';
const wireProfile = PUBLIC_PROFILE.revision === 'TP-1' ? PUBLIC_PROFILE : FIXTURE_PROFILE;
const binding = holder => ({ profile: wireProfile, recordDigest: digest('record'), local: { endpoint, transportAuthority: 'local' }, holder });
const input = { accountId, listingId: 'report', version: 1, seller, idempotencyKey: 'request', walletAddress: wallet, protocol: OFFLINE_AGREEMENT_MODE };

const held = { code: 'profile_not_admitted', message: 'Negotiated purchases are held on the public purchase path.' };
const domain = { network: 'testnet', mode: 'public-chain-read', chainIdentity: wireProfile.chainIdentity };

function local(t, { fixed = false, checked = false, explicitNull = false, partyCheck = 'two-sided' } = {}) {
  const db = openDatabase(':memory:', { twoSided: true }), now = () => start;
  t.after(() => db.close());
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'test', accountId, iso(start));
  const ops = createPurchaseOperations({ db, store, now, handoffSecret: 'local-'.repeat(7), handoffTtlMs: 180 * minute });
  const coordinates = { get: () => null, unresolvedForSender: () => [] };
  const listing = range();
  if (fixed) {
    listing.pricing = { kind: 'fixed', price: { amount: '2', currency: 'DEM' } };
    listing.pipeline[0] = { kind: 'negotiate-fixed-price' };
  }
  const verification = { listing, listingId: 'report', version: 1, contentHash: contentHash(listing), transactable: true,
    seller, payee, checks: [], evidence: {}, anchor: { kind: 'storage-program', locator: 'local' },
    ...(fixed ? { price: { amount: '2', currency: 'DEM', amountOs: '2000000000' } } : {}) };
  const verifier = { verify: () => verification };
  const chain = { network: domain.network, pinnedIdentity: domain.chainIdentity, networkIdentity: () => ({ identity: domain.chainIdentity, mode: domain.mode }),
    getAddressBalance: () => 10n ** 15n, getTransactionFees: () => 1n, getAddressNonce: () => 0 };
  const effect = t.mock.fn(() => assert.fail('unexpected signing, wallet or transport call'));
  const journal = { holder: 'first', holderState: () => 'current' };
  const sourceCapability = { pins: { network: domain.network, chainIdentity: domain.chainIdentity }, transportBinding: 'fixture' };
  registerPaymentLane(sourceCapability, { journal, laneLock: effect });
  const twoSidedVet = { usePaymentClock() {}, async prepareTerms() {
    return { terms: { ...(partyCheck && { partyCheck }), policyDigest: digest('policy') }, forJob: () => ({}) };
  } };
  const common = { db, ops, store, coordinates, now };
  const protocol = createProtocolPurchases({ ...common, admission: { binding: binding('first') }, fetchImpl: effect,
    buyerAccess: { assertWallet() {} }, listingVerifier: verifier, service: { kind: 'fixed-text' },
    receiptFeeCeilings: { payFeeCeilingOs: '7', anchorFeeCeilingOs: '8' }, buyerMandateCapOs: '3000000000',
    dacsProtocol: { ...(checked && { twoSidedVet }), sellerTransport: { declaration: { delegation: true }, delegatedCommandsFor: effect },
      walletAgreement: { bridgeFor: effect, journal, network: chain.network, rpcUrl: endpoint, sourceCapability },
      nativeSellerCommitment: {}, nativeAgreementPayment: {}, nativePaymentEvidence: { rpcOrigin: endpoint } } }, ...(explicitNull ? [null] : []));
  const purchaseChecks = Object.fromEntries(['admission', 'requiredCredentials', 'provenUnpaid', 'walletFactsSync', 'closeUnpaid',
    'closingText', 'proofStart', 'provePayment'].map(name => [name, effect]));
  const service = (candidate, admit) => createPurchaseService({ ...common, chain, protocol: candidate, verifier, challenges: { issue: effect },
    ...(checked && { purchaseChecks }), purposes: { APPROVE_PURCHASE: 'local' }, accounts: { listWallets: () => [{ address: wallet }] },
    generateJobId: () => jobId, feeCeilingOs: '7', config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.example.test',
      purchaseLimits: { maxUnpaidPerAccount: 2, maxUnpaidPerWallet: 2, maxStartsPerHour: 10 } } }, ...(explicitNull || admit ? [undefined, false, admit ?? null] : []));
  const rows = () => db.prepare('SELECT terms, state, status, expires_at FROM operations').all();
  // Moves a saved order on, and with `ended` its link into the past.
  const age = (id, { status, stage, ended }) => {
    const row = ops.get(accountId, id);
    db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run(status, JSON.stringify({ ...row.state, protocol: { ...row.state.protocol, stage } }), id);
    if (ended) db.prepare('UPDATE operations SET created_at = ?, handoff_expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', '2000-01-01T01:00:00.000Z', id);
  };
  return { protocol, service, verification, effect, rows, ops, age };
}

test('inner protocol refuses unvetted range terms before asking the wallet or seller', t => {
  const w = local(t);
  assert.throws(() => w.protocol.prepareTerms({ verification: w.verification, domain, accountId }), held);
  assert.deepEqual(w.rows(), []);
  assert.equal(w.effect.mock.callCount(), 0);
});

test('inner service independently refuses a range before delegating or saving it', async t => {
  const w = local(t, { explicitNull: true });
  const prepareTerms = t.mock.fn(() => ({ terms: {}, state: { listing: w.verification.listing } }));
  await assert.rejects(w.service({ supportsMode: () => true, prepareTerms }).prepare(input), held);
  assert.equal(prepareTerms.mock.callCount(), 0);
  assert.deepEqual(w.rows(), []);
  assert.equal(w.effect.mock.callCount(), 0);
});

test('inner service with both checks still saves the unpriced pending session', async t => {
  const w = local(t, { checked: true });
  const { operation } = await w.service(w.protocol).prepare(input);
  assert.equal(operation.terms.protocol.partyCheck, 'two-sided');
  assert.equal(operation.terms.price, undefined);
  assert.equal(operation.state.protocol.paymentRequest, 'no payment request yet');
  assert.equal(operation.state.protocol.session, 'vet-pending');
  assert.equal(w.effect.mock.callCount(), 0);
});

test('ordinary preparation keeps the saved bytes and the buyer texts', async t => {
  const w = local(t, { fixed: true });
  const { operation } = await w.service(w.protocol).prepare(input);
  const binding = approvalBinding({ ...operation, id: '<id>' });
  const texts = [binding, purchaseNext(operation, domain.mode), protocolStageHelp(operation, { now: () => start })];
  assert.deepEqual([digest(w.rows()), digest(texts)], [
    // A fixed measurement, with only the generated operation id normalized before computing the binding.
    '62e4a7e9f03ed08e97e4701351264210b245fccc180708af0bf29100bda47b6f',
    'd7160e738634c7fcc406aa49d767b303ab8972b57dfb333d3aef8ce8049aebd4',
  ]);
});

test('restart holds either saved range marker without paying, expiring or cancelling', async t => {
  for (const byListing of [true, false]) {
    const w = local(t, { explicitNull: true });
    const expiresAt = iso(start - 1);
    const terms = { buyer: { accountId, wallet }, seller: { claim: seller, payee }, approvalExpiresAt: expiresAt,
      protocol: { jobId, ...(!byListing && { substrate: 'source-pinned-native-rfq' }) } };
    const { operation, handoffToken: token } = w.ops.createIdempotent({
      accountId, kind: 'purchase', status: 'approved', jobId, expiresAt, terms, termsHash: contentHash(terms),
      idempotencyKey: 'saved', request: {}, state: { protocol: { stage: 'seller-committed', ...(byListing && { listing: w.verification.listing }) } },
    });
    const before = w.rows(), service = w.service(w.protocol), operationId = operation.id;
    await assert.rejects(service.prepareHandoff({ operationId, token }), held);
    await assert.rejects(service.approve({ operationId, token }), held);
    await assert.rejects(service.cancel({ accountId, operationId }), held);
    await assert.rejects(w.protocol.sessionBeginRequest(operation, wallet), held);
    await assert.rejects(async () => w.protocol.readNativePaymentLane(operation, 'unused'), held);
    assert.deepEqual(w.rows(), before);
    assert.equal(w.effect.mock.callCount(), 0);
  }
});

// The link of a price talk ends as the link of an ordinary order does (approval-link-scope.test.mjs). The talk's own host admits the order.
for (const [status, stage, readback, report] of [['awaiting_approval', 'seller-committed', false, false], ['payment_handoff', 'seller-committed', true, true],
  ['broadcast_reported', 'seller-committed', true, true], ['settled_verified', 'payment-evidenced', true, false], ['settled_verified', 'completed', false, false]]) test(`a price talk's link with ${status} at ${stage}, before and after its end`, async t => {
  const answers = {};
  for (const ended of [false, true]) {
    const w = local(t, { checked: true });
    const { operation: { id } } = await w.service(w.protocol).prepare(input);
    const token = w.ops.handoffTokenFor(id), link = { operationId: id, token };
    const talk = w.service(w.protocol, buyerAdmission({ accountId }));
    w.age(id, { status, stage, ended });
    const before = w.rows();
    for (const [name, call] of Object.entries({
      approval: () => talk.issueApprovalChallenge(link), handout: () => talk.prepareHandoff(link),
      display: () => talk.status(accountId, id, token, 'display'), readback: () => talk.portalOperation(id, token),
      report: () => talk.reportWalletResult({ ...link, walletError: 'closed' }),
    })) {
      let answer;
      try { const value = await call(); answer = (value.operation ?? value).status || 'shown without a status'; } catch (error) { answer = `${error.code ?? error.name}: ${error.message}`; }
      answers[`${name} ${ended ? 'after' : 'before'}`] = answer;
      if (answer.startsWith('not_found')) assert.deepEqual(w.rows(), before);
    }
  }
  const link = 'not_found: unknown or invalid approval link', shown = 'shown without a status';
  const margin = 'payment_margin_unmeasured: this service has no measured value for how long a payment takes to get into a block on this network, so this request started no payment';
  // This fixture has no payment ports, so a taken report of a handed-out payment stops at them, behind the link check.
  const taken = status === 'payment_handoff' ? answers['report before'] : status;
  assert.notEqual(taken, link);
  assert.deepEqual(answers, {
    'approval before': margin, 'handout before': margin, 'display before': shown, 'readback before': status, 'report before': taken,
    'approval after': link, 'handout after': link, 'display after': shown, 'readback after': readback ? status : link, 'report after': report ? taken : link,
  });
});

test('injected terms require the two-sided marker even with a policy digest', async t => {
  for (const partyCheck of [null, 'one-sided']) {
    const w = local(t, { checked: true, partyCheck });
    await assert.rejects(w.protocol.prepareTerms({ verification: w.verification, domain, accountId }), { code: 'two_sided_check_off' });
    assert.deepEqual(w.rows(), []);
    assert.equal(w.effect.mock.callCount(), 0);
  }
});

test('portal admission receives the saved purchase itself on every token check', async t => {
  const w = local(t, { fixed: true });
  const { operation } = await w.service(w.protocol).prepare(input);
  const admit = t.mock.fn();
  const portal = w.service(w.protocol, admit);
  const token = w.ops.handoffTokenFor(operation.id);
  assert.equal(portal.portalOperation(operation.id, token).id, operation.id);
  assert.ok(admit.mock.callCount() > 0);
  for (const call of admit.mock.calls) assert.deepEqual(call.arguments, [w.ops.get(accountId, operation.id)]);
});
