// Saved orders and a local purchase service for the cases of the normal start. A test that needs the switch selects the private profile first.
import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from '../../packages/dacs-client/test/helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { createPurchaseService } = await import('../../packages/dacs-client/src/purchases.mjs');
const { OFFLINE_AGREEMENT_MODE } = await import('../../packages/dacs-client/src/dacs/protocol-purchases.mjs');
const { createCoordinateStore } = await import('../../packages/dacs-client/src/dacs/wallet-transactions.mjs');
const { createOperationStore } = await import('../../packages/dacs-client/test/helpers/purchase-integrity-operations.mjs');
const { openDatabase, transaction, isUniqueViolation } = await import('../../packages/dacs-client/test/helpers/purchase-integrity-database.mjs');
const { party } = await import('../../packages/dacs-client/test/helpers/wire-client-fixture.mjs');
const { createRunLatch } = await import('../../scripts/testnet-buy/limits.mjs');
const { createRunRecord, resumePurchase } = await import('../../scripts/testnet-buy/steps.mjs');

const NOW = 1793102400000, { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;

/** One open unpaid order in memory, before its first seller message. `p.get()` reads it. */
export async function order(t) {
  const wallet = party(1).address, accountId = 'local:' + wallet, db = openDatabase(':memory:'), at = new Date(NOW).toISOString();
  t.after(() => db.close());
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'test', accountId, at);
  const ops = createOperationStore({ db, handoffSecret: 'test'.repeat(10), now: () => NOW }), jobId = generateCanonicalJobId();
  const wireProfile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion,
    modules: TESTNET_PROFILE_TP1.tuple, recordWrites: TESTNET_PROFILE_TP1.recordWrites };
  const terms = { buyer: { accountId, wallet }, seller: { claim: party(2).claim, payee: party(2).address }, price: { amount: '1', amountOs: '1000000000' },
    listing: { listingId: 'test-listing', version: 1, contentHash: 'a'.repeat(64) }, protocol: { mode: OFFLINE_AGREEMENT_MODE, jobId, wireProfile } };
  const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: 'first', request: {}, status: 'agreement_pending', terms,
    termsHash: contentHash(terms), jobId, state: { protocol: { stage: 'identity' } }, expiresAt: new Date(NOW + 900_000).toISOString() });
  return { p: { db, get: () => ops.get(accountId, operation.id) } };
}

/** The product's own purchase service over an open store, with a local chain. */
export function serviceFor(db, ops, protocol, now, identity, options) {
  setPurchaseAdmission('testnet-tp1');
  const chain = { network: 'testnet', pinnedIdentity: identity, networkIdentity: async () => ({ identity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 15n, getTransactionFees: async () => 1n, getAddressNonce: async () => 1 };
  return createPurchaseService({ db, ops, coordinates: createCoordinateStore({ db, now }), chain, now, protocol, store: { transaction, isUniqueViolation },
    challenges: {}, purposes: { APPROVE_PURCHASE: 'approve-purchase' }, feeCeilingOs: '50000000000', paymentInclusionMarginMs: 180_000, networkName: 'testnet',
    config: { publicOrigin: 'https://portal.invalid', demAmountEncoding: 'os-string' }, ...options });
}

/** A resumed order whose first step is refused for its profile revision, driven through the command's own steps. */
export async function revisionRefusalShown(partyCheck) {
  const operation = { id: 'purchase-1', accountId: 'local:buyer', status: 'agreement_pending', state: { protocol: { stage: 'identity' } },
    terms: { protocol: { mode: OFFLINE_AGREEMENT_MODE, ...(partyCheck && { partyCheck }) } } };
  const refuse = async () => { throw Object.assign(new Error('TEST-refusal-text'), { name: 'OperationError', code: 'tp1_profile_revision_unknown' }); };
  const shown = [], record = createRunRecord(new Date(NOW).toISOString());
  const retained = { accountId: 'local:buyer', operationId: operation.id, token: 'token', operation };
  await resumePurchase({ retained, record, latch: createRunLatch(), tokenWindowEnd: 1_000, onHeld: text => shown.push(text),
    clock: { now: () => 1, setTimer: () => 1, clearTimer() {} }, passiveReadback: { service: {} },
    buyer: { accountId: 'local:buyer', walletAddress: 'buyer', service: new Proxy({}, { get: () => refuse }), wallet: { request: refuse }, soleRetainedPurchase: () => retained },
    selection: { accountId: 'local:buyer', listingId: 'listing', version: 1, seller: 'seller', idempotencyKey: 'resume', walletAddress: 'buyer',
      protocol: OFFLINE_AGREEMENT_MODE, publicEndpoint: 'https://seller.example.test' } });
  return { shown, record };
}
