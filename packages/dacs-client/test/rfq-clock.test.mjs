import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash, canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { agreementChallengeScope } from '../src/dacs/agreement-context-consumer.mjs';
import { rangeApprovalMatches } from '../src/dacs/rfq-approval.mjs';
import { sessionRequestKey } from '../src/dacs/seller-session-records.mjs';
import { openDatabase, transaction, isUniqueViolation } from './helpers/purchase-integrity-database.mjs';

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
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/purchases.mjs?talk') && specifier === './dacs/protocol-purchases.mjs') {
      return next(specifier + '?talk', context);
    }
    if (context.parentURL?.endsWith('/protocol-purchases.mjs?talk')) {
      if (specifier === './two-sided-vet.mjs') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(
        `export { mutualAgreementInput, requireApprovedPolicy, sellerIdentityMatches } from "${new URL('../src/dacs/two-sided-vet.mjs', import.meta.url)}";`
        + 'export const isTwoSidedVet = () => true, joinTwoSidedVet = vet => vet;') };
      if (Object.hasOwn(fixtures, specifier)) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fixtures[specifier]) };
    }
    if (context.parentURL?.endsWith('/protocol-purchases.mjs') && Object.hasOwn(fixtures, specifier)) {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fixtures[specifier]) };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    if (url.endsWith('/protocol-purchases.mjs?talk')) return { ...result,
      source: String(result.source).replace("import { BUYER_TALKS } from './negotiation-switch.mjs';", 'const BUYER_TALKS = true;') };
    if (url.endsWith('/purchases.mjs')) return { ...result, source: result.source + '\nexport { recheckOutcome };' };
    if (!url.endsWith('/protocol-purchases.mjs')) return result;
    return { ...result, source: result.source + '\nexport { approvalEnd, checkApproval, checkSessionWindow };' };
  },
});
const { approvalEnd, checkApproval, checkSessionWindow, requirePaymentTime, approvalRenewalOf, createProtocolPurchases, createPublicProtocolPurchases, buyerAdoptionOf, buyerEntryOf, sellerSessionEnd,
  OFFLINE_AGREEMENT_MODE, OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
const { createPurchaseService, createPublicPurchaseService, recheckOutcome, approvalBinding, COMMITMENT_DOMAIN, purchaseCommitment } = await import('../src/purchases.mjs');
const { createPurchaseOperations } = await import('../src/host/purchase-ops.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const { SELLER_SR2_PUBLIC_PROJECTION } = await import('../src/dacs/seller-sr2-agreement-consumer.mjs');
const enabled = await import('../src/dacs/protocol-purchases.mjs?talk');
const service = (await import('../src/purchases.mjs?talk')).createPublicPurchaseService;
hook.deregister();
import { registerPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { consentTimes, preparedEnd } from '../src/dacs/rfq-window.mjs';

const minute = 60_000, start = 1_900_000_000_000;
const offsets = [-1, 0, 1], iso = time => new Date(time).toISOString();
const wallet = '0x' + 'cd'.repeat(32), payee = '0x' + 'ab'.repeat(32);
const seller = 'did:demos:agent:' + payee.slice(2);
const jobId = '01M5YKPJG0248H248H248H248H', accountId = 'local';
const buyer = 'did:demos:agent:' + wallet.slice(2);
const digest = value => sha256Hex(canonicalize(value));
const restart = value => JSON.parse(JSON.stringify(value));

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

function prepared(listing = range()) {
  const expiresAt = iso(preparedEnd(listing, start));
  const terms = { buyer: { accountId, wallet }, seller: { claim: seller, payee }, preparedAt: iso(start), approvalExpiresAt: expiresAt,
    network: 'testnet', rail: 'DEM', listing: { listingId: 'report', version: 1, contentHash: contentHash(listing) },
    protocol: { jobId, sellerTransport: { delegation: true } } };
  return { id: 'purchase', accountId, status: 'agreement_pending', terms, termsHash: contentHash(terms), expiresAt, state: { protocol: { listing } } };
}

test('Clock bounds consent by the Listing, duration, local limit and two hours from preparation', () => {
  for (const [listing, until, minutes] of [
    [range(), 130, 90], [range(21600, start + 60 * minute), 130, 30], [range(4200), 130, 40], [range(), 75, 75],
  ]) {
    const row = prepared(listing), talkEnd = start + minutes * minute, signEnd = talkEnd - 330_000;
    const expected = { talkEnd, signEnd, expiresAt: talkEnd + 30 * minute };
    for (const saved of [row, restart(row)]) {
      const read = now => consentTimes(saved, start + until * minute, now);
      assert.deepEqual(read(start + 11 * minute), expected);
      for (const delta of offsets) {
        if (delta <= 0) assert.deepEqual(read(signEnd + delta), expected);
        else assert.throws(() => read(signEnd + delta), { code: 'late' });
      }
    }
  }
  assert.equal(preparedEnd({ terms: { deadlineSecAfterCommit: 9000 } }, start), start + 120 * minute);
  for (const seconds of [0, -1, 2.5, '7200', Number.MAX_SAFE_INTEGER, Math.floor(Number.MAX_SAFE_INTEGER / 1000)]) {
    assert.throws(() => preparedEnd(range(seconds), start), { code: 'late' });
  }
});

const feeLimits = { payment: '7' }, price = { amount: '2', currency: 'DEM', amountOs: '2000000000' };
const values = ({ terms, termsHash }) => digest({ terms, termsHash, feeLimits });
const snapshot = row => row.state.protocol.sessionBegin.approvalSnapshot;

function begun(priced = false, listing = range()) {
  const row = prepared(listing), p = row.state.protocol, expiresAt = start + 105 * minute;
  row.expiresAt = iso(expiresAt);
  const challengeScope = agreementChallengeScope({ operation: row, buyer, listing: p.listing });
  const contextScopeHash = digest(challengeScope);
  const scope = { jobId, buyer, seller, listingPin: challengeScope.listingPin, expiresAt, contextScopeHash, agreementHash: null };
  const delegation = { payload: { expiresAt }, signature: 'fixture' };
  const approvalSnapshot = { purchaseId: row.id, buyer, bindingDigest: digest('connection'), signedRev: digest(delegation),
    originalDeadline: Date.parse(row.terms.approvalExpiresAt), currentDeadline: expiresAt, expiresAt, approved: null,
    termsHash: row.termsHash, valuesDigest: values(row) };
  Object.assign(p, { challengeScope, contextScopeHash, sessionBegin: { scope, challengeScope, approvalSnapshot },
    sessionDelegation: delegation, sessionCommandCapability: { expiresAt, generation: 1 }, challenge: { expiresAt: start + 10 * minute } });
  if (priced) {
    const agreementHash = digest('deal'), deadline = start + 360 * minute + 1;
    Object.assign(row.terms, { agreementHash, price: { ...price }, deadline });
    row.termsHash = contentHash(row.terms);
    p.agreementBinding = { agreementHash, generation: 1 };
    p.valuesDigest = values(row);
    p.agreement = { hash: agreementHash, terms: { jobId, listing: challengeScope.listingPin, buyer, seller, payee, paymentPhaseIndex: 2,
      rail: 'demos-native:DEM', price: { ...price }, deadline } };
  }
  return row;
}

test('Seller commands need a saved command end even while approval can precede the command', () => {
  const row = begun(), p = row.state.protocol;
  const end = start + 75 * minute;
  p.sessionDelegation.payload.expiresAt = end;
  snapshot(row).signedRev = digest(p.sessionDelegation);
  assert.equal(sellerSessionEnd(p), end);
  p.sessionCommandCapability.expiresAt = end - 1;
  assert.equal(sellerSessionEnd(p), end - 1);
  delete p.sessionCommandCapability;
  assert.equal(approvalEnd(row), end);
  assert.equal(sellerSessionEnd(p), -Infinity);
});

test('Clock keeps the earliest approval, row, session, delegation and command expiry across reloads', () => {
  const end = start + 85 * minute;
  for (const field of ['original', 'current', 'session', 'delegation', 'command']) {
    const row = begun(), p = row.state.protocol;
    if (field === 'original') row.terms.approvalExpiresAt = iso(end);
    if (field === 'current') row.expiresAt = iso(end);
    if (field === 'session') p.sessionBegin.scope.expiresAt = end;
    if (field === 'delegation') p.sessionDelegation.payload.expiresAt = end;
    if (field === 'command') p.sessionCommandCapability.expiresAt = end;
    const retained = snapshot(row);
    retained.originalDeadline = Date.parse(row.terms.approvalExpiresAt);
    retained.currentDeadline = Date.parse(row.expiresAt);
    retained.expiresAt = p.sessionBegin.scope.expiresAt;
    for (const saved of [row, restart(row)]) {
      assert.equal(approvalEnd(saved), end, field);
      for (const delta of offsets) {
        const request = () => requirePaymentTime(saved, end - 7 * minute + delta);
        if (delta <= 0) assert.doesNotThrow(request);
        else assert.throws(request, { code: 'payment_time_too_short' });
        const check = () => checkSessionWindow(saved, snapshot(saved), end + delta, saved.state.protocol.sessionBegin.scope);
        if (delta >= 0) assert.throws(check, { code: 'session_key_expired' });
        else assert.doesNotThrow(check);
      }
    }
  }
});

test('Clock compares both digests, the approved job, fees and the complete agreed projection on restart', () => {
  for (const priced of [false, true]) {
    const row = begun(priced);
    const recheck = { transactable: true, payee, listing: range(), contentHash: row.terms.listing.contentHash };
    assert.equal(recheckOutcome(recheck, row), 'same');
    for (const change of [{ payee: wallet }, { price: null }, { price: { ...price, amountOs: '1' } }, { listing: range(9000) }]) {
      assert.equal(recheckOutcome({ ...recheck, ...change }, row), 'changed');
    }
    const matches = saved => rangeApprovalMatches(saved, snapshot(saved), feeLimits);
    assert.ok(matches(row));
    assert.ok(matches(restart(row)));
    assert.equal(rangeApprovalMatches(row, snapshot(row), { payment: '8' }), false);
    const changes = [
      saved => { saved.state.protocol.sessionDelegation.payload.expiresAt++; },
      saved => { snapshot(saved).termsHash = digest('other'); },
      saved => { snapshot(saved).valuesDigest = digest('other'); },
      saved => { saved.termsHash = digest('other'); },
      saved => { saved.state.protocol.challengeScope.jobId = 'different'; },
      saved => { saved.state.protocol.sessionBegin.scope.expiresAt++; },
      saved => { saved.expiresAt = iso(Date.parse(saved.expiresAt) + 1); },
      saved => { saved.terms.seller.payee = wallet; saved.termsHash = contentHash(saved.terms); saved.state.protocol.valuesDigest = values(saved); },
    ];
    if (priced) changes.push(
      saved => { saved.state.protocol.valuesDigest = digest('other'); },
      saved => { saved.state.protocol.sessionCommandCapability.generation++; },
      saved => { saved.state.protocol.agreement.hash = digest('other'); },
      saved => { saved.terms.deadline++; saved.termsHash = contentHash(saved.terms); saved.state.protocol.valuesDigest = values(saved); },
      ...Object.keys(row.state.protocol.agreement.terms).map(field => saved => { delete saved.state.protocol.agreement.terms[field]; }),
    );
    else changes.push(saved => { saved.terms.price = null; }, saved => { saved.state.protocol.plan = {}; });
    for (const change of changes) {
      const saved = restart(row);
      change(saved);
      assert.equal(matches(saved), false, String(change));
    }
  }
});

function agreedRow(changes, center = '2.5') {
  const listing = range();
  listing.pricing.bandCenter.amount = center;
  listing.pricing.maxPct = 12;
  const row = begun(true, listing), p = row.state.protocol;
  Object.assign(row.terms, changes);
  Object.assign(p.agreement.terms, restart(changes));
  row.termsHash = contentHash(row.terms);
  p.valuesDigest = values(row);
  return row;
}

test('Agreed prices use canonical DEM in the signed band and exact OS', () => {
  for (const [amount, amountOs, accepted] of [
    ['2', '2000000000', true], ['2.3', '2300000000', true], ['2.8', '2800000000', true],
    ['0', '0', false], ['2.00', '2000000000', false], ['02', '2000000000', false], ['.5', '500000000', false],
    ['1.99', '1990000000', false], ['2.81', '2810000000', false], ['2', '02000000000', false], ['2', '1', false],
  ]) {
    const row = agreedRow({ price: { amount, currency: 'DEM', amountOs } });
    assert.equal(rangeApprovalMatches(row, snapshot(row), feeLimits), accepted, amount);
  }
});

test('Agreed OS may reach the safe integer limit inside a larger band', () => {
  for (const [amount, amountOs, accepted] of [
    ['9007199.254740991', '9007199254740991', true], ['9007199.254740992', '9007199254740992', false],
  ]) {
    const row = agreedRow({ price: { amount, currency: 'DEM', amountOs } }, '9007199.254740991');
    assert.equal(rangeApprovalMatches(row, snapshot(row), feeLimits), accepted, amount);
  }
});

test('Agreed terms require the saved signed delegation revision', () => {
  for (const priced of [false, true]) {
    const row = begun(priced);
    delete row.state.protocol.sessionDelegation.signature;
    snapshot(row).signedRev = null;
    assert.equal(rangeApprovalMatches(row, snapshot(row), feeLimits), !priced);
  }
});

test('Agreement deadline strictly follows the effective approval, session, delegation and command ends', () => {
  const deadline = start + 105 * minute;
  for (const field of ['session', 'delegation', 'command']) {
    for (const delta of offsets) {
      const row = agreedRow({ deadline }), p = row.state.protocol, saved = snapshot(row);
      const end = name => deadline + (field === name ? delta : -1);
      saved.currentDeadline = saved.expiresAt = p.sessionBegin.scope.expiresAt = end('session');
      row.expiresAt = iso(saved.currentDeadline);
      p.sessionDelegation.payload.expiresAt = end('delegation');
      saved.signedRev = digest(p.sessionDelegation);
      p.sessionCommandCapability.expiresAt = end('command');
      assert.equal(rangeApprovalMatches(row, saved, feeLimits), delta < 0, field);
    }
  }
});

test('Local commitments include an amount only for priced terms', () => {
  for (const priced of [false, true]) {
    const row = begun(priced), t = row.terms;
    const expected = digest({ domain: COMMITMENT_DOMAIN, operation: row.id, termsHash: row.termsHash, listing: 'report@v1',
      listingHash: t.listing.contentHash, payer: wallet, payee, ...(priced ? { amountOs: price.amountOs } : {}),
      network: t.network, rail: t.rail, domainMode: null, chainIdentity: null });
    assert.equal(purchaseCommitment(restart(row)), expected);
    assert.equal(approvalBinding(row).commitment, expected);
    if (priced) row.state.protocol.listing.pricing.kind = 'fixed';
    else delete row.state.protocol.listing;
    if (priced) assert.equal(purchaseCommitment(row), expected);
    else assert.throws(() => purchaseCommitment(row));
  }
});

const store = { transaction, isUniqueViolation };
const limits = { feeCeilingOs: null, receiptFeeCeilings: null, buyerMandateCapOs: null };
const endpoint = 'https://seller.example.test';
import { PUBLIC_PROFILE, FIXTURE_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
const wireProfile = PUBLIC_PROFILE.revision === 'TP-1' ? PUBLIC_PROFILE : FIXTURE_PROFILE;
const binding = holder => ({ profile: wireProfile, recordDigest: digest('record'), local: { endpoint, transportAuthority: 'local' }, holder });
const input = { accountId, listingId: 'report', version: 1, seller, idempotencyKey: 'request', walletAddress: wallet, protocol: OFFLINE_AGREEMENT_MODE };

function world(t, fixed = false, native = false, installation) {
  const dir = mkdtempSync(join(tmpdir(), 'approval-')), file = join(dir, 'local.db');
  let db, time = start, issued;
  const now = () => time;
  t.after(() => { db?.close(); rmSync(dir, { recursive: true, force: true }); });
  const listing = range();
  if (fixed) {
    listing.pricing = { kind: 'fixed', price: { amount: '2', currency: 'DEM' } };
    listing.pipeline[0] = { kind: 'negotiate-fixed-price' };
  }
  const verification = { listing, listingId: 'report', version: 1, contentHash: contentHash(listing), transactable: true,
    seller, payee, checks: [], evidence: {}, anchor: { kind: 'storage-program', locator: 'local' }, ...(fixed ? { price } : {}) };
  const identity = fixed ? digest('chain') : wireProfile.chainIdentity;
  const chain = { network: 'testnet', pinnedIdentity: identity, networkIdentity: () => ({ identity, mode: 'public-chain-read' }),
    getAddressBalance: () => { assert.ok(fixed); return 10n ** 15n; }, getTransactionFees: () => 1n, getAddressNonce: () => { assert.ok(fixed); return 0; } };
  const challenges = {
    issue: request => { issued = request.binding; return issued; },
    verifyAndConsume({ expectedBinding, challengeId }) { assert.deepEqual(expectedBinding, { ...issued, address: wallet }); return { challengeId }; },
  };
  function open(holder, publicPath = false) {
    db?.close();
    db = openDatabase(file, { twoSided: Boolean(installation?.options?.twoSidedVet) });
    db.prepare('INSERT OR IGNORE INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'test', accountId, iso(start));
    const ops = createPurchaseOperations({ db, store, now, handoffSecret: 'local-'.repeat(7), handoffTtlMs: 180 * minute });
    const coordinates = { get: () => null, unresolvedForSender: () => [] };
    const declaration = { delegation: true };
    const sellerTransport = { declaration, delegatedCommandsFor: () => ({ endpoint, approval: { read() {}, readBeginState() {} } }),
      sessionPolicyFor: () => { assert.ok(fixed); return { expiresAt: start + 75 * minute }; } };
    const journal = { holder, entriesSync: installation?.walletEntries, holderState: previous => previous === holder ? 'current' : 'unproven' };
    const verifier = { verify: () => verification };
    const sourceCapability = { pins: { network: chain.network, chainIdentity: chain.pinnedIdentity }, transportBinding: 'fixture' };
    if (native) registerPaymentLane(sourceCapability, { journal, laneLock: () => assert.fail('unexpected lane release') });
    const protocol = (installation?.protocol ?? (publicPath ? createPublicProtocolPurchases : createProtocolPurchases))({ db, ops, store, coordinates, now, admission: { binding: binding(holder) },
      ...(native ? { buyerAccess: { assertWallet() {} }, listingVerifier: verifier, service: { kind: 'fixed-text' },
        receiptFeeCeilings: { payFeeCeilingOs: '7', anchorFeeCeilingOs: '8' }, buyerMandateCapOs: '3000000000' } : {}),
      dacsProtocol: { ...installation?.options, sellerTransport, walletAgreement: { bridgeFor() {}, journal, network: chain.network, rpcUrl: endpoint,
        ...(native ? { sourceCapability } : {}) },
        ...(native ? { nativeSellerCommitment: {}, nativeAgreementPayment: {}, nativePaymentEvidence: { rpcOrigin: endpoint } } : {}) } });
    if (!native) protocol.supportsMode = () => true;
    if (!native) protocol.prepareTerms = () => ({
      terms: { ...(!fixed && { wireProfile }), profile: OFFLINE_AGREEMENT_PROFILE, nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION,
        sellerAgent: endpoint, sellerTransport: declaration },
      state: { listing, stage: 'identity', attempts: [] },
    });
    if (installation?.walletEntries) installation.checks.provenUnpaid = enabled.unpaidProofOf(protocol);
    const purchases = (installation?.service ?? (publicPath ? createPublicPurchaseService : createPurchaseService))({ purchaseChecks: installation?.checks, db, ops, store, coordinates, now, chain, protocol, challenges, generateJobId: installation?.nextJob ?? (() => jobId),
      purposes: { APPROVE_PURCHASE: 'local' }, accounts: { listWallets: () => [{ address: wallet }] }, verifier, feeCeilingOs: '7',
      config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.example.test',
        purchaseLimits: { maxUnpaidPerAccount: 2, maxUnpaidPerWallet: 2, maxStartsPerHour: 10 } } });
    return { db, ops, purchases, protocol, verification, chain, reload: () => open('next'), reopenPublic: () => open('next', true), clock: value => { time = value; } };
  }
  return open('first');
}

test('Public purchases refuse a range from a custom verifier before reserving a job', async t => {
  const w = world(t, false, true).reopenPublic();
  assert.equal(w.purchases.setTalkEnd, undefined);
  assert.equal(buyerAdoptionOf(w.protocol), undefined);
  assert.equal(buyerEntryOf(w.protocol), undefined);
  await assert.rejects(w.purchases.prepare(input), { code: 'profile_not_admitted' });
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
});

test('Public restart keeps a negotiated job held before replay, cancellation or session start', async t => {
  const privateHost = world(t, false, true);
  const { operation } = await privateHost.purchases.prepare(input);
  const w = privateHost.reopenPublic();
  const held = { code: 'profile_not_admitted' };
  await assert.rejects(w.purchases.prepare(input), held);
  await assert.rejects(w.purchases.cancel({ accountId, operationId: operation.id }), held);
  assert.throws(() => w.protocol.prepareTerms({ verification: w.verification, domain: operation.terms.domain }), held);
  await assert.rejects(w.protocol.sessionBeginRequest(operation, wallet), held);
  assert.deepEqual(w.ops.get(accountId, operation.id), operation);
});

test('Public fixed-price preparation retains the normal approval and anchor', async t => {
  const w = world(t, true).reopenPublic();
  const { operation } = await w.purchases.prepare(input);
  assert.equal(operation.terms.approvalExpiresAt, iso(start + 30 * minute));
  assert.deepEqual(operation.terms.price, price);
  assert.ok(operation.state.protocol.anchorWrite);
});

test('Protocol preparation retains the range Listing without a plan, price or anchor', async t => {
  const w = world(t, false, true), { operation: row } = await w.purchases.prepare(input);
  assert.equal(row.terms.protocol.substrate, 'source-pinned-native-rfq');
  assert.deepEqual(row.state.protocol.listing, w.verification.listing);
  assert.ok(!Object.hasOwn(row.terms, 'price'));
  for (const field of ['planned', 'plan', 'anchorWrite']) assert.ok(!Object.hasOwn(row.state.protocol, field));
  const prepare = changes => w.protocol.prepareTerms({ verification: { ...w.verification, ...changes }, domain: row.terms.domain });
  for (const changes of [{ price }, { price: null }, { transactable: false }]) {
    assert.throws(() => prepare(changes), { code: 'approval_scope_changed' });
  }
  assert.throws(() => prepare({ contentHash: digest('other') }), { code: 'listing' });
});

test('The purchase service checks the saved end and fee ceiling before the begin request', async t => {
  const w = world(t, false, true), { operation: row } = await w.purchases.prepare(input);
  const request = { operationId: row.id, token: w.ops.handoffTokenFor(row.id), address: wallet };
  const begin = () => w.purchases.agreementBeginRequest(request);
  let fee = 8n, reads = 0;
  w.chain.getTransactionFees = () => { reads++; return fee; };
  await assert.rejects(begin(), { code: 'changed' });
  assert.equal(reads, 0);
  const end = start + 105 * minute;
  w.purchases.setTalkEnd(row.id, jobId, end);
  await assert.rejects(begin(), { code: 'write-fee-cap' });
  assert.equal(w.ops.get(accountId, row.id).state.protocol.sessionBegin, undefined);
  fee = 7n;
  const { operation } = await begin();
  assert.equal(operation.state.protocol.sessionBegin.scope.expiresAt, end);
  assert.equal(reads, 2);
});

test('An additional fee stops a range purchase before session begin', async t => {
  const w = world(t, false, true), { operation: row } = await w.purchases.prepare(input);
  w.purchases.setTalkEnd(row.id, jobId, start + 105 * minute);
  const before = w.ops.history(row.id);
  w.chain.getTransactionFees = options => {
    if (options?.refuseAdditionalFee) throw Object.assign(new Error('additional fee'), { code: 'additional_fee_unsupported' });
    return 2n;
  };
  await assert.rejects(w.purchases.agreementBeginRequest({ operationId: row.id, token: w.ops.handoffTokenFor(row.id), address: wallet }),
    error => error.code === 'write-fee-cap' && error.cause?.code === 'additional_fee_unsupported');
  assert.deepEqual(w.ops.history(row.id), before);
  assert.equal(w.ops.get(accountId, row.id).state.protocol.sessionBegin, undefined);
});

test('A direct range begin respects wall time when the local clock trails it', async t => {
  const w = world(t), { operation: row } = await w.purchases.prepare(input);
  w.purchases.setTalkEnd(row.id, jobId, start + 105 * minute);
  const saved = w.ops.get(accountId, row.id);
  t.mock.method(Date, 'now', () => start + 70 * minute);
  await assert.rejects(w.protocol.sessionBeginRequest(saved, wallet), { code: 'late' });
  assert.deepEqual(w.ops.get(accountId, row.id), saved);
});

test('Unpriced terms refuse a fixed plan and both stages of payment approval', async t => {
  const w = world(t, false, true), { operation: row } = await w.purchases.prepare(input);
  const request = { operationId: row.id, token: w.ops.handoffTokenFor(row.id), address: wallet };
  const before = w.ops.history(row.id);
  await assert.rejects(w.purchases.agreementPlan(request), { code: 'invalid_state', message: 'A price talk uses its own Agreement.' });
  for (const method of ['issueApprovalChallenge', 'approve']) {
    await assert.rejects(w.purchases[method](request), { code: 'invalid_state', message: 'Payment requires an agreed price.' });
  }
  assert.deepEqual(w.ops.history(row.id), before);
  assert.deepEqual(w.ops.get(accountId, row.id), row);
});

function setListing(w, listing) {
  Object.assign(w.verification, { listing, contentHash: contentHash(listing) });
}

test('Preparation reports the selection refusal and a changed saved Listing stays closed', async t => {
  const w = world(t);
  for (const [code, change] of [
    ['invalid', listing => { listing.pipeline[0] = { kind: 'negotiate-fixed-price' }; }],
    ['listing', listing => { listing.pricing.bandCenter.amount = '0'; }],
    ['transcript', listing => { listing.terms.transcriptDisclosurePolicy = 'encrypted-anchored-required'; }],
  ]) {
    const listing = range();
    change(listing);
    setListing(w, listing);
    await assert.rejects(w.purchases.prepare(input), { code, message: 'This talk is unavailable.' });
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
    assert.throws(() => consentTimes(prepared(listing), start + minute, start), { code: 'changed' });
  }
});

test('Preparation reserves a job only when the last signature can still fit', async t => {
  const w = world(t), limit = start + 30 * minute + 330_000;
  for (const listing of [range(21600, limit - 1), range(21600, start - 1), range(60)]) {
    setListing(w, listing);
    await assert.rejects(w.purchases.prepare(input), { code: 'late' });
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  }
  setListing(w, range(21600, limit));
  const { created, operation } = await w.purchases.prepare(input);
  assert.ok(created);
  assert.equal(operation.expiresAt, iso(limit));
});

test('The first talk end must fit the signing window and precede session begin', async t => {
  const w = world(t), { operation: row } = await w.purchases.prepare(input);
  const end = start + 105 * minute, signEnd = end - 30 * minute - 330_000;
  const save = () => w.purchases.setTalkEnd(row.id, jobId, end);
  w.clock(signEnd + 1);
  assert.throws(save, { code: 'late' });
  assert.deepEqual(w.ops.get(accountId, row.id), row);
  w.clock(signEnd);
  row.state.protocol.sessionBegin = begun().state.protocol.sessionBegin;
  w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(row.state), row.id);
  assert.throws(save, { code: 'changed' });
  assert.deepEqual(w.ops.get(accountId, row.id), row);
  assert.equal(w.ops.history(row.id).filter(event => event.type === 'purchase_talk_end').length, 0);
});

test('A saved talk end can be checked after the signing cutoff without starting a session', async t => {
  const w = world(t), { operation: row } = await w.purchases.prepare(input);
  const end = start + 105 * minute, expected = { talkEnd: end - 30 * minute, expiresAt: end };
  w.clock(expected.talkEnd - 330_000);
  assert.deepEqual(w.purchases.setTalkEnd(row.id, jobId, end), expected);
  const next = w.reload(), saved = next.ops.get(accountId, row.id), events = next.ops.history(row.id);
  next.clock(start + 70 * minute);
  assert.deepEqual(next.purchases.setTalkEnd(row.id, jobId, end), expected);
  assert.throws(() => next.purchases.setTalkEnd(row.id, jobId, end + 1), { code: 'changed' });
  await assert.rejects(next.protocol.sessionBeginRequest(saved, wallet), { code: 'late' });
  assert.deepEqual(next.ops.history(row.id), events);
  assert.deepEqual(next.ops.get(accountId, row.id), saved);
});

test('Clock saves the local end once before begin and repeats only that job and end after restart', async t => {
  for (const length of [105, 120]) {
    const w = world(t), { operation: row } = await w.purchases.prepare(input);
    assert.ok(row.id);
    assert.equal(row.status, 'agreement_pending');
    assert.equal(row.terms.protocol.jobId, jobId);
    assert.equal(row.terms.preparedAt, iso(start));
    assert.equal(row.terms.approvalExpiresAt, iso(start + 120 * minute));
    assert.equal(row.termsHash, contentHash(row.terms));
    assert.equal(approvalEnd(row), start + 120 * minute);
    for (const field of ['price', 'generatedAt', 'agreementHash', 'deadline']) assert.ok(!Object.hasOwn(row.terms, field));
    for (const field of ['anchorWrite', 'planned', 'plan', 'nonce']) assert.ok(!Object.hasOwn(row.state.protocol, field));
    await assert.rejects(w.protocol.sessionBeginRequest(row, wallet), { code: 'changed' });
    const end = start + length * minute, expected = { talkEnd: end - 30 * minute, expiresAt: end };
    w.clock(start + 11 * minute);
    assert.throws(() => w.purchases.setTalkEnd(row.id, jobId, start + 120 * minute + 1), { code: 'changed' });
    assert.deepEqual(w.purchases.setTalkEnd(row.id, jobId, end), expected);
    for (const reloaded of [false, true]) {
      const live = reloaded ? w.reload() : w;
      const set = (job, value) => live.purchases.setTalkEnd(row.id, job, value);
      assert.deepEqual(set(jobId, end), expected);
      assert.throws(() => set('other', end), { code: 'changed' });
      for (const delta of [-1, 1]) assert.throws(() => set(jobId, end + delta), { code: 'changed' });
      const restored = (await live.purchases.prepare(input)).operation;
      assert.deepEqual(restored, { ...row, expiresAt: iso(end) });
      assert.equal(approvalEnd(restored), end);
      assert.equal(live.ops.history(row.id).filter(event => event.type === 'purchase_talk_end').length, 1);
    }
    const next = w.reload(), saved = next.ops.get(accountId, row.id);
    const { operation } = await next.protocol.sessionBeginRequest(saved, wallet);
    const { scope, challengeScope, approvalSnapshot } = operation.state.protocol.sessionBegin;
    assert.equal(scope.expiresAt, end);
    assert.equal(scope.agreementHash, null);
    assert.deepEqual(Object.keys(challengeScope).sort(), ['buyer', 'jobId', 'listingPin', 'payee', 'rail', 'seller', 'source', 'wallet']);
    assert.equal(scope.contextScopeHash, digest(challengeScope));
    assert.equal(approvalSnapshot.termsHash, row.termsHash);
    assert.ok(rangeApprovalMatches(operation, approvalSnapshot, limits));
  }
});

test('Clock renews only the holder for the same unpriced or agreed job', async t => {
  for (const priced of [false, true]) {
    const w = world(t), { operation: row } = await w.purchases.prepare(input);
    const end = start + 105 * minute;
    w.purchases.setTalkEnd(row.id, jobId, end);
    const { operation } = await w.protocol.sessionBeginRequest(w.ops.get(accountId, row.id), wallet);
    const p = operation.state.protocol;
    // The transport saves the begin request when it sends it. Nothing is sent here.
    p.sellerRequests = { [sessionRequestKey(p.sessionBegin.requestId)]: { bodyB64: 'e30', sentAt: start } };
    if (priced) {
      const fixture = begun(true);
      for (const field of ['agreement', 'agreementBinding', 'sessionCommandCapability', 'sessionDelegation']) p[field] = fixture.state.protocol[field];
      Object.assign(operation.terms, { agreementHash: fixture.terms.agreementHash, price, deadline: fixture.terms.deadline });
      snapshot(operation).signedRev = digest(p.sessionDelegation);
      operation.termsHash = contentHash(operation.terms);
      p.valuesDigest = digest({ terms: operation.terms, termsHash: operation.termsHash, feeLimits: limits });
    }
    w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?')
      .run(JSON.stringify(operation.terms), operation.termsHash, JSON.stringify(operation.state), row.id);
    const next = w.reload(), before = next.ops.get(accountId, row.id);
    if (priced) {
      const history = next.ops.history(row.id);
      assert.deepEqual(next.purchases.setTalkEnd(row.id, jobId, end), { talkEnd: end - 30 * minute, expiresAt: end });
      assert.deepEqual(next.ops.get(accountId, row.id), before);
      assert.deepEqual(next.ops.history(row.id), history);
    }
    next.clock(start + 70 * minute);
    const ask = { operationId: row.id, token: next.ops.handoffTokenFor(row.id), address: wallet };
    const renewal = approvalRenewalOf(next.protocol, before);
    assert.match(renewal['seller-session'], /Nothing is paid\./);
    assert.equal(snapshot(next.ops.get(accountId, row.id)).holder, 'first');
    const challenge = await next.purchases.issueApprovalChallenge(ask);
    assert.equal(challenge['dacs-job'], jobId);
    assert.equal(challenge.commitment, purchaseCommitment(before));
    assert.equal(Object.hasOwn(challenge, 'amount'), priced);
    assert.equal(Object.hasOwn(challenge, 'amount-os'), priced);
    if (priced) assert.equal(challenge['amount-os'], price.amountOs);
    assert.equal(next.purchases.portalEvidence(row.id, ask.token).commitment, challenge.commitment);
    const result = await next.purchases.approve({ ...ask, challengeId: 'again', signature: 'fixture' });
    assert.equal(result.payload, null);
    assert.equal(result.operation.status, 'agreement_pending');
    assert.equal(result.operation.expiresAt, before.expiresAt);
    assert.deepEqual(result.operation.terms, before.terms);
    assert.deepEqual(snapshot(result.operation), { ...snapshot(before), holder: 'next', bindingDigest: digest(binding('next')) });
    assert.equal(approvalRenewalOf(next.protocol, result.operation), null);
    assert.equal(next.db.prepare('SELECT count(*) AS n FROM approvals').get().n, 0);
  }
});

test('Clock checks saved values on the current connection and applies the earliest end to fresh work', () => {
  const local = binding('first');
  for (const priced of [false, true]) {
    const row = begun(priced), saved = snapshot(row);
    saved.bindingDigest = digest(local);
    const end = saved.expiresAt;
    const answer = { signedDelegation: row.state.protocol.sessionDelegation, rev: saved.signedRev, originalDeadline: saved.originalDeadline,
      currentDeadline: saved.currentDeadline, approvedAt: null, approvedAmountOs: null, terminal: false, withdrawn: false,
      binding: local, purchaseId: row.id, buyer };
    const check = (operation, time, reply = answer) => checkApproval(operation, reply, local, time, false, null, false, feeLimits);
    for (const current of [row, restart(row)]) {
      for (const delta of offsets) {
        if (delta < 0) assert.equal(check(current, end + delta), null);
        else assert.throws(() => check(current, end + delta), { code: 'session_key_expired' });
      }
      assert.throws(() => check(current, start, { ...answer, approvedAt: start, approvedAmountOs: price.amountOs }), { code: 'approval_scope_changed' });
      snapshot(current).valuesDigest = digest('other');
      assert.throws(() => check(current, start), { code: 'approval_scope_changed' });
    }
  }
});

test('Fixed preparation preserves the thirty-minute window, approval bytes and digest', async t => {
  const w = world(t, true), { operation } = await w.purchases.prepare(input);
  const end = start + 30 * minute, terms = operation.terms;
  assert.equal(terms.approvalExpiresAt, iso(end));
  assert.equal(operation.expiresAt, iso(end));
  assert.ok(operation.state.protocol.anchorWrite);
  assert.throws(() => w.purchases.setTalkEnd(operation.id, jobId, end), { code: 'changed' });
  assert.equal(approvalEnd(operation), -Infinity);
  const { operation: begunFixed } = await w.protocol.sessionBeginRequest(operation, wallet);
  const { scope, approvalSnapshot, challengeScope } = begunFixed.state.protocol.sessionBegin;
  assert.equal(scope.expiresAt, end);
  assert.equal(challengeScope.generatedAt, start);
  assert.deepEqual(challengeScope.price, price);
  assert.ok(!Object.hasOwn(approvalSnapshot, 'termsHash'));
  assert.equal(approvalSnapshot.valuesDigest, digest({ terms, termsHash: contentHash(terms), feeLimits: limits }));
  assert.deepEqual(approvalBinding(operation), {
    operation: operation.id, 'terms-hash': contentHash(terms), network: 'testnet', 'network-identity': 'genesis ' + digest('chain'),
    rail: terms.rail, seller, payee, listing: 'report@v1', 'listing-hash': terms.listing.contentHash,
    amount: '2 DEM', 'amount-os': price.amountOs, commitment: purchaseCommitment(operation), account: accountId,
  });
});

function talkInstallation(buyerTalk) {
  const twoSidedVet = {
    usePaymentClock() {},
    async prepareTerms() { return { terms: { partyCheck: 'two-sided', policyDigest: digest('policy') }, forJob: () => ({}) }; },
  };
  return { protocol: enabled.createPublicProtocolPurchases, service,
    options: { buyerTalk, twoSidedVet, rfqPaymentScreen: () => true },
    checks: Object.fromEntries(['admission', 'requiredCredentials', 'provenUnpaid', 'walletFactsSync', 'closeUnpaid',
      'closingText', 'proofStart', 'provePayment'].map(name => [name, () => assert.fail(name)])) };
}

test('A switched-on buyer prepares only its own unpriced two-sided job through ordinary prepare', async t => {
  const install = talkInstallation({ accountId });
  const w = world(t, false, true, install);
  const { operation } = await w.purchases.prepare(input);
  assert.equal(operation.terms.protocol.partyCheck, 'two-sided');
  assert.equal(operation.terms.price, undefined);
  assert.equal(operation.state.protocol.anchorWrite, undefined);
  assert.equal(typeof enabled.buyerEntryOf(w.protocol), 'function');
  assert.equal(typeof enabled.buyerAdoptionOf(w.protocol).adopt, 'function');
  assert.equal((await w.purchases.prepare(input)).created, false);
  assert.equal((await w.reload().purchases.prepare(input)).operation.id, operation.id);
  for (const change of [{ buyerTalk: { accountId: 'other' } }, { twoSidedVet: undefined }, { rfqPaymentScreen: undefined }]) {
    const other = { ...install, options: { ...install.options, ...change } };
    const refused = world(t, false, true, other);
    await assert.rejects(refused.purchases.prepare(input), { code: 'profile_not_admitted' });
    assert.equal(refused.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  }
});

test('A second job stays busy across restart until the first is proven unpaid and cancelled', async t => {
  const installation = talkInstallation({ accountId });
  let next = jobId;
  installation.nextJob = () => next;
  let readable = false;
  installation.walletEntries = () => { if (!readable) throw new Error('wallet unavailable'); return []; };
  const w = world(t, false, true, installation);
  const { operation } = await w.purchases.prepare(input);
  const second = { ...input, idempotencyKey: 'second' };
  next = jobId.slice(0, -1) + 'J';
  await assert.rejects(w.purchases.prepare(second), { code: 'busy' });
  const restarted = w.reload();
  await assert.rejects(restarted.purchases.prepare(second), { code: 'busy' });
  await assert.rejects(restarted.purchases.cancel({ accountId, operationId: operation.id }), { code: 'unresolved_payment' });
  assert.equal(restarted.ops.get(accountId, operation.id).status, operation.status);
  await assert.rejects(restarted.purchases.prepare(second), { code: 'busy' });
  readable = true;
  const { cancelled, operation: closed } = await restarted.purchases.cancel({ accountId, operationId: operation.id });
  assert.equal(cancelled, true, closed.status);
  const again = restarted.reload();
  const result = await again.purchases.prepare(second);
  assert.equal(result.created, true);
  assert.equal(result.operation.terms.protocol.jobId, next);
  assert.equal((await again.purchases.prepare(second)).created, false);
  assert.equal(again.ops.get(accountId, operation.id).status, 'cancelled');
});
