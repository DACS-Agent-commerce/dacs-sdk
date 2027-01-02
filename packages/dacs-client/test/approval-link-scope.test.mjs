import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';

// Baseline approval-link answers for a fixed-price order before and after the link expires.
installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
const { TWO_SIDED_PURCHASE_SCHEMA } = await import('../src/purchase-state-schema.mjs');
const { DIRECTED_VET_MARK } = await import('../src/dacs/buyer-directed-vet.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { createPurchaseOperations } = await import('../src/host/purchase-ops.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { createPublicPurchaseService } = await import('../src/purchases.mjs');

const accountId = 'local-buyer', wallet = '0x' + '1'.repeat(64), payee = '0x' + '2'.repeat(64);
const jobId = '01MAQVMWTV5KAR0H50655FG71K', txHash = '3'.repeat(64), network = 'demos-testnet', amountOs = '100';
const { binding: { profile } } = await bindFixture();
const requirement = { requirementVersion: '1', required: [], preferredPresentation: 'any' };

function order(t, { twoSided, status, stage }) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  if (!db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get('operations')) db.exec(TWO_SIDED_PURCHASE_SCHEMA);
  if (!db.prepare('PRAGMA table_info(operations)').all().some(c => c.name === 'vet_operation_id')) db.exec('ALTER TABLE operations ADD COLUMN ' + DIRECTED_VET_MARK);
  const iso = time => new Date(time).toISOString(), time = Date.now(), now = () => time, expiresAt = iso(time + 3_600_000);
  db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(accountId, 'issuer', 'owner', iso(time));
  const store = createSqlitePurchaseStore(), coordinates = createCoordinateStore({ db, now });
  const ops = createPurchaseOperations({ db, store, handoffSecret: 'fixture'.repeat(6), handoffTtlMs: 3_600_000, now });
  const seller = claimForAddress(payee);
  const terms = { buyer: { accountId, wallet }, seller: { claim: seller, payee }, domain: { network, rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: profile.chainIdentity },
    listing: { listingId: 'listing', version: 1, contentHash: txHash }, price: { amountOs, amount: '0.0000001' },
    approvalExpiresAt: expiresAt, network, rail: 'DEM', protocol: { jobId,
      ...(twoSided && { wireProfile: profile, partyCheck: 'two-sided', requirement, requirementHash: sha256Hex(canonicalize(requirement)) }) } };
  const { operation, handoffToken: token } = ops.createIdempotent({ accountId, jobId, terms, termsHash: contentHash(terms), kind: 'purchase',
    state: { protocol: { stage, listing: { title: 'Report', pricing: { kind: 'fixed' } } } }, request: {}, idempotencyKey: 'one', status, expiresAt });
  const operationId = operation.id, link = { operationId, token };
  if (status !== 'awaiting_approval') coordinates.save({ operationId, kind: 'native-dem-transfer', network, from: wallet, nonceFence: 0, expectedNonce: 1, target: payee, amountOs, payload: {} });
  if (['broadcast_reported', 'settled_verified'].includes(status)) coordinates.reportHash(operationId, txHash);
  // The network answers no transfer, so a report is saved and nothing is settled here.
  const chain = { network, pinnedIdentity: profile.chainIdentity, networkIdentity: async () => ({ identity: profile.chainIdentity, mode: 'public-chain-read' }),
    observeTransfer: async () => { throw new Error('unreachable'); }, getTransaction: async () => null };
  const protocol = { available: true, assertBuyerAccess() {}, readIssued: async () => true, recheck: async row => row };
  const service = extra => createPublicPurchaseService({ db, now, store, ops, coordinates, chain, protocol, config: {}, feeCeilingOs: '5000000000',
    accounts: { listWallets: () => [{ address: wallet }] }, purposes: { APPROVE_PURCHASE: 'approve' }, ...extra });
  return { db, ops, link, service,
    // The saved end must lie after the creation time, so both move into the past.
    endLink: () => db.exec("UPDATE operations SET created_at='2000-01-01T00:00:00.000Z', handoff_expires_at='2000-01-01T01:00:00.000Z'"),
    rows: () => ['operations', 'operation_events', 'write_coordinates', 'approvals', 'challenges'].map(name => db.prepare(`SELECT * FROM ${name}`).all()) };
}

// One call for each scope that the purchase service asks the link check for.
const CALLS = {
  'none, a new approval': w => w.service().issueApprovalChallenge(w.link),
  'none, a new handing out': w => w.service().prepareHandoff(w.link),
  'display': w => w.service().status(accountId, w.link.operationId, w.link.token, 'display'),
  'readback, the page': w => w.service().portalOperation(w.link.operationId, w.link.token),
  'readback, the read-only host': w => w.service({ passiveOnly: true }).status(accountId, w.link.operationId, w.link.token),
  'readback, the check again': w => w.service().protocolRecheck(w.link),
  'report, a transaction': w => w.service().reportWalletResult({ ...w.link, txHash }),
  'report, a wallet error': w => w.service().reportWalletResult({ ...w.link, walletError: 'closed' }),
};
const STATES = {
  'unpaid': { status: 'awaiting_approval', stage: 'seller-committed' },
  'handed out': { status: 'payment_handoff', stage: 'seller-committed' },
  'paid': { status: 'broadcast_reported', stage: 'seller-committed' },
  'settled, delivery open': { status: 'settled_verified', stage: 'payment-evidenced' },
  'settled, delivered': { status: 'settled_verified', stage: 'completed' },
};

async function answerOf(call) {
  try {
    const value = await call(), operation = value.operation ?? value;
    return [operation.status || 'shown without a status', ...(value.verification ? [value.verification.outcome, value.verification.reason].filter(Boolean) : [])].join(', ');
  } catch (error) { return `${error.code ?? error.name}: ${error.message}`; }
}

// Expected fixed-price baseline answers, in the order of CALLS, before and after the link expires.
const LINK = 'not_found: unknown or invalid approval link', ORDER = 'not_found: purchase not found for this account';
const AGREEMENT = 'agreement_required: this purchase was not prepared with the DACS Agreement mode, so it is not approved or paid; cancel it if it was never handed to a wallet, and prepare a new one with the Agreement mode';
const MARGIN = 'payment_margin_unmeasured: this service has no measured value for how long a payment takes to get into a block on this network, so this request started no payment';
const UNKNOWN = "payment_state_unknown: We can't tell yet whether a payment was sent, so this purchase stays open while we look it up. Don't pay again.";
const NOTHING_SENT = 'invalid_state: purchase is awaiting_approval; there is no transaction to verify';
const UNPAID = 'awaiting_approval', HANDED = 'payment_handoff', PAID = 'broadcast_reported', SETTLED = 'settled_verified', BARE = 'shown without a status';
const SENT = 'broadcast_reported, chain_unavailable', SAME = 'settled_verified, settled_verified', UNPROVEN = 'settled_verified, transaction_unconfirmed, payment_result_unproven';
const EXPECTED = {
  'one-sided': {
    'unpaid': [[AGREEMENT, AGREEMENT, BARE, UNPAID, UNPAID, UNPAID, NOTHING_SENT, UNPAID], [LINK, LINK, ORDER, LINK, LINK, LINK, LINK, LINK]],
    'handed out': [[AGREEMENT, HANDED, BARE, HANDED, HANDED, HANDED, SENT, HANDED], [LINK, LINK, BARE, HANDED, HANDED, HANDED, SENT, HANDED]],
    'paid': [[AGREEMENT, PAID, BARE, PAID, PAID, PAID, SENT, PAID], [LINK, LINK, BARE, PAID, PAID, PAID, SENT, PAID]],
    'settled, delivery open': [[AGREEMENT, AGREEMENT, BARE, SETTLED, SETTLED, SETTLED, SAME, SETTLED], [LINK, LINK, BARE, SETTLED, SETTLED, SETTLED, LINK, LINK]],
    'settled, delivered': [[AGREEMENT, AGREEMENT, BARE, SETTLED, SETTLED, SETTLED, SAME, SETTLED], [LINK, LINK, ORDER, LINK, LINK, LINK, LINK, LINK]],
  },
  'two-sided': {
    'unpaid': [[UNKNOWN, MARGIN, UNPAID, UNPAID, UNPAID, UNPAID, NOTHING_SENT, UNPAID], [LINK, LINK, UNPAID, LINK, LINK, LINK, LINK, LINK]],
    'handed out': [[MARGIN, MARGIN, HANDED, HANDED, HANDED, HANDED, SENT, HANDED], [LINK, LINK, HANDED, HANDED, HANDED, HANDED, SENT, HANDED]],
    'paid': [[MARGIN, MARGIN, PAID, PAID, PAID, PAID, SENT, PAID], [LINK, LINK, PAID, PAID, PAID, PAID, SENT, PAID]],
    'settled, delivery open': [[MARGIN, MARGIN, SETTLED, SETTLED, SETTLED, UNPROVEN, UNPROVEN, SETTLED], [LINK, LINK, SETTLED, SETTLED, SETTLED, UNPROVEN, LINK, LINK]],
    'settled, delivered': [[MARGIN, MARGIN, SETTLED, SETTLED, SETTLED, UNPROVEN, UNPROVEN, SETTLED], [LINK, LINK, SETTLED, LINK, LINK, LINK, LINK, LINK]],
  },
};

for (const [kind, twoSided] of [['one-sided', false], ['two-sided', true]]) for (const [state, saved] of Object.entries(STATES)) {
  for (const ended of [false, true]) test(`${kind} ordinary order, ${state}, ${ended ? 'after' : 'before'} the link's end`, async t => {
    const answers = {};
    for (const [name, call] of Object.entries(CALLS)) {
      const w = order(t, { twoSided, ...saved });
      if (ended) w.endLink();
      const before = w.rows();
      answers[name] = await answerOf(() => call(w));
      if (answers[name].startsWith('not_found')) assert.deepEqual(w.rows(), before, `${name} saved something`);
    }
    assert.deepEqual(answers, Object.fromEntries(Object.keys(CALLS).map((name, i) => [name, EXPECTED[kind][state][Number(ended)][i]])));
  });
}
