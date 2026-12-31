import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { canonicalize, contentHash, DACS_STANDARD_PIN, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { withSeller } from './seller-stand-in.mjs';
import { connect, START } from './payment-time-world.mjs';
import { fixtureApproval, offlineBinding as binding, seedApproval } from './approval-reader.mjs';
import { savePaymentApproval } from './payment-approval.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { transaction, isUniqueViolation } from './purchase-integrity-database.mjs';
import { twoSidedBuyer } from './two-sided-buyer.mjs';
import { twoSidedProfile } from './two-sided-order.mjs';

const { claimForAddress } = await import('../../src/signatures.mjs');
const { createSourceDemoSellerTransport } = await import('../../src/dacs/source-demo-seller-transport.mjs');
const { sessionRequestKey } = await import('../../src/dacs/seller-session-records.mjs');
const { delegatedCommandBody, pendingHandoffEntry, routeEntries } = await import('../../src/dacs/delegated-commands.mjs');
const { createProtocolPurchases, purchaseTimes } = await import('../../src/dacs/protocol-purchases.mjs');
const { createAgreementCreateClaim } = await import('../../src/dacs/agreement-create-claim.mjs');
const { createDevnetAgreementTransport } = await import('../../src/wallet/devnet-native-transport.mjs');

const [file, scenario, step] = process.argv.slice(2);
const stop = () => process.kill(process.pid, 'SIGKILL');
const minute = 60_000, end = START + (scenario === 'margin' ? 8 : 20) * minute;
const paid = !['agreement', 'margin'].includes(scenario);
const restart = !paid && ['restart', 'inspect', 'claim'].includes(step);
// The saved clock belongs to a two-sided order. A paid ordinary order keeps the ordinary rules.
// A restart goes on only with an order under the released profile.
const released = { id: 'dacs-testnet-tp1', revision: 'TP-1', base: DACS_STANDARD_PIN, ...binding.profile };
const w = connect(file, restart ? START - 10 * minute : START, !paid, paid ? undefined : released), { db, ops } = w;
const endpoint = 'https://seller.example.test', approval = fixtureApproval({ db, binding });
const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-clock', effectBoundary: readOnlyBoundary,
  delegatedCommandsFor: () => ({ endpoint, approval }), sessionPolicyFor: () => ({}), endpointProofFor: () => ({}) });
const status = paid ? 'settled_verified' : 'agreement_pending';
const txHash = sha256Hex('transfer'), resumeSuspensionId = 'TEST-held';

function seed() {
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run(w.accountId, 'TEST', w.accountId, new Date(START).toISOString());
  w.request = w.open(status, end);
  const row = w.row(), buyer = claimForAddress(w.wallet), seller = row.terms.seller.claim, { jobId } = row.terms.protocol;
  Object.assign(row.terms.protocol, { sellerAgent: endpoint, sellerTransport: sellerTransport.declaration }, !paid && { wireProfile: released });
  row.termsHash = contentHash(row.terms);
  db.prepare('UPDATE operations SET terms=?, terms_hash=? WHERE id=?').run(JSON.stringify(row.terms), row.termsHash, row.id);
  const agreementHash = row.state.protocol.agreement.hash, planHash = sha256Hex('plan');
  const scope = { buyer, seller, jobId, expiresAt: end, contextScopeHash: sha256Hex('scope'), listingPin: row.terms.listing };
  const begin = randomUUID(), sentBegin = Buffer.from(canonicalize({ requestId: begin }));
  const p = {
    sellerRequests: { [sessionRequestKey(begin)]: { path: DACS_SELLER_SESSION_PATHS.begin, bodyHash: sha256Hex(sentBegin),
      bodyB64: sentBegin.toString('base64url'), attemptId: 'TEST-begin', attempts: 1, clearAttempts: 1, lastClass: 'result' } },
    sessionBegin: { requestId: begin, scope }, sessionDelegation: { payload: { expiresAt: end }, signature: ['TEST', 'delegation'].join('-') },
    sessionCommandCapability: { token: ['TEST', 'capability'].join('-'), expiresAt: paid ? end : START + 90_000, generation: 1 } };
  const { versionAdmission, attempts, session, recipeSnapshotHash, paymentRequest } = row.state.protocol;
  row.state.protocol = p;
  if (!paid) {
    Object.assign(p, { versionAdmission, attempts, session, recipeSnapshotHash, paymentRequest });
    p.stage = 'agreement-signing';
    p.planned = { agreementMessage: 'TEST-agreement' };
    seedApproval(db, row, binding);
    return;
  }
  Object.assign(p, { stage: 'payment-observed', planned: { plan: { agreementHash, planHash } },
    agreement: { hash: agreementHash }, agreementBinding: { agreementHash },
    agreementTransportIdentity: { buyer, seller, jobId, agreementHash, planHash, proposalHash: sha256Hex('proposal') } });
  savePaymentApproval(db, row, START);
  const requestId = randomUUID(), cause = 'explicit_resume_required';
  const body = delegatedCommandBody(p, requestId, paths.payments, { txHash });
  p.transfer = { txHash };
  p.sellerSuspension = { id: resumeSuspensionId, path: paths.payments, cause };
  p.delegatedCommandHandoffs = { [requestId]: { ...pendingHandoffEntry(p, body), stage: 'answered', refusal: { cause } } };
  seedApproval(db, row, binding, START);
  w.open('awaiting_approval', end, 'TEST-clock');
}

const idFor = value => db.prepare('SELECT id FROM operations WHERE status=?').get(value)?.id;
if (!idFor(status)) seed();
else w.request = w.auth(idFor(status));
if (step === 'seed') stop();
if (step === 'future') {
  w.time += 60 * minute;
  ops.record(w.row().id, 'protocol_check_not_saved');
  stop();
}

const sent = [];
const connector = { async send({ body, beforeTransmit }) {
  beforeTransmit();
  sent.push(JSON.parse(body).body.route);
  throw new Error('TEST-no-answer');
} };
const store = { transaction, isUniqueViolation };
const exec = db.exec.bind(db);
db.exec = sql => {
  exec(sql);
  if (sql !== 'COMMIT') return;
  const p = w.row().state.protocol;
  if (step === 'record' && p.sellerRequests) stop();
  if (step === 'handoff' && routeEntries(p, paths.state).length === 1) stop();
  if (step === 'attempt' && Object.values(p.sellerRequests ?? {}).some(record => record.attempts === 2)) stop();
};
function agreementOptions() {
  const unused = () => assert.fail('unexpected wallet or network call');
  const journal = { get: unused, put: unused, entries: unused, withWalletLock: (_id, work) => work() };
  const sourceCapability = createDevnetAgreementTransport({ boundary: readOnlyBoundary, journal, fetchImpl: unused,
    transportOwner: { getContext: unused, acquireConnectionFence: unused },
    expected: { network: 'testnet', ...binding.profile, ...binding.local, endpoint: new URL(binding.local.endpoint).href } });
  return { journal, sourceCapability, bridgeFor: unused };
}
function checkedAgreement() {
  const walletAgreement = agreementOptions(), { seller } = w.row().terms;
  const { twoSidedVet } = twoSidedBuyer({ accountId: w.accountId, seller: seller.claim, profile: twoSidedProfile(released), now: () => w.time })
    .join({ db, store, ops, journal: walletAgreement.journal, claimsKey: () => 'TEST-claims' });
  return { walletAgreement, twoSidedVet };
}
const protocol = withSeller(connector, () => createProtocolPurchases({ db, ops, store, now: () => w.time,
  chain: { getTransactionFees: async () => 1n }, feeCeilingOs: '50000000000',
  listingVerifier: { verify: () => assert.fail('unexpected listing read') }, service: { kind: 'fixed-text' },
  admission: { binding, currentLocal: () => binding.local },
  dacsProtocol: { sellerTransport, ...(paid ? {} : checkedAgreement()) } }));

if (!paid) {
  const before = w.row(), history = w.events();
  if (step === 'claim') {
    const claims = createAgreementCreateClaim({ db, ops, transaction, isStopped: () => false, sameProgress: () => true,
      now: row => row ? purchaseTimes(db, ops, row, w.time)[0] : w.time });
    assert.throws(() => claims.claim(before, {}), { code: 'create-not-claimed', message: /the approval window has passed; the Agreement CREATE was not issued/ });
  } else {
    assert.equal(w.status(), 'agreement_pending');
    if (step === 'run') w.time -= 10 * minute;
    await assert.rejects(protocol.submitAgreement(before, { agreementSignature: 'TEST-signature' }),
      { code: 'seller_delegation_expiring', message: scenario === 'margin' ? /less than 9 minutes/
        : 'the seller session of this purchase ends in less than 2 minutes, so the seller may not commit to the Agreement in time; nothing was signed or sent. Prepare a new purchase.' });
  }
  assert.deepEqual(w.row(), before);
  assert.deepEqual(w.events(), history);
  assert.equal(w.row().state.protocol.signatures, undefined);
  assert.equal(w.count(), 0);
  assert.deepEqual(sent, []);
  stop();
}
if (step === 'inspect') {
  await protocol.recheck(w.row());
  assert.deepEqual(sent, []);
} else {
  if (scenario === 'paid') {
    w.time += 60 * minute;
    assert.equal(w.service.status(w.accountId, idFor('awaiting_approval')).operation.status, 'expired');
    w.time = START;
  } else assert.ok(w.events().some(event => Date.parse(event.at) > end));
  const error = await protocol.recheck(w.row(), null, { resumeSuspensionId }).catch(cause => cause);
  assert.deepEqual(sent, [paths.state], error?.code ?? error?.message);
  assert.equal(step, 'run');
}
const saved = w.row().state.protocol;
assert.equal(w.status(), status);
assert.equal(saved.transfer.txHash, txHash);
assert.equal(saved.sellerSuspension.id, resumeSuspensionId);
assert.equal(routeEntries(saved, paths.state).length, 1);
assert.equal(routeEntries(saved, paths.payments).length, 1);
assert.equal(w.count(), 0);
stop();
