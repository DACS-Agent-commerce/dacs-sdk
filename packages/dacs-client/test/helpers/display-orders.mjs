import { canonicalize, contentHash, generateCanonicalJobId, sha256Hex, vetKey } from '@kynesyslabs/dacs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createPurchaseOperations, createPurchaseService, createSqlitePurchaseStore, createCoordinateStore } = await import('../../src/index.mjs');
const { DIRECTED_VET_TABLE, DIRECTED_VET_MARK } = await import('../../src/dacs/buyer-directed-vet.mjs');
const { NO_PAYMENT_REQUEST } = await import('../../src/dacs/unpaid-closing.mjs');
const { claimForAddress } = await import('../../src/signatures.mjs');
const { binding, currentLocal, authority } = await bindFixture();

export const account = 'buyer';
const wallet = '0x' + '1'.repeat(64), payee = '0x' + '2'.repeat(64);
const buyer = claimForAddress(wallet), seller = claimForAddress(payee);
const requirement = { requirementVersion: '1', required: [], preferredPresentation: 'any' };
const requirementHash = sha256Hex(canonicalize(requirement)), digest = '3'.repeat(64);
const wireProfile = binding.profile;

// Keep the real service, display, prompt builder, transaction and WAL. Only local host answers are supplied.
export function orders(t, file) {
  const db = openDatabase(file, { twoSided: true });
  t.after(() => db.close());
  db.exec(DIRECTED_VET_TABLE);
  if (!db.prepare('PRAGMA table_info(operations)').all().some(c => c.name === 'vet_operation_id')) {
    db.exec('ALTER TABLE operations ADD COLUMN ' + DIRECTED_VET_MARK);
  }
  db.prepare('INSERT OR IGNORE INTO accounts VALUES (?, ?, ?, NULL, ?)').run(account, 'issuer', 'owner', new Date().toISOString());
  const store = createSqlitePurchaseStore();
  const ops = createPurchaseOperations({ db, store, handoffSecret: 'display-test'.repeat(4), handoffTtlMs: 3600000 });
  const coordinates = createCoordinateStore({ db });
  const checks = {
    currentProfile: wireProfile, provenUnpaid: () => true, admission: () => ({ status: 'ok' }),
    requirementOf: op => op.terms.protocol.requirementHash === requirementHash ? requirement : null,
    credentialsOf: () => null,
  };
  const options = {
    db, ops, store, coordinates, admission: { binding, currentLocal }, networkName: 'testnet', config: {},
    accounts: { listWallets: () => [{ address: wallet }] }, purchaseChecks: checks,
    purposes: { APPROVE_PURCHASE: 'approve' }, feeCeilingOs: '5000000000',
    chain: { getTransactionFees() { throw new Error('unexpected chain request'); } },
  };
  const service = createPurchaseService(options);
  const show = id => service.status(account, id, undefined, 'display');
  const prompt = id => service.readApprovalPrompt(account, id);
  const get = id => ops.get(account, id);

  function seed(key, pay = false, ordinary = false) {
    const jobId = generateCanonicalJobId(), expiresAt = new Date(Date.now() + 3600000).toISOString();
    const terms = {
      buyer: { accountId: account, wallet }, seller: { claim: seller, payee },
      domain: { chainIdentity: wireProfile.chainIdentity, mode: 'public-chain-read' },
      listing: { listingId: 'item', version: 1, contentHash: digest }, price: { amountOs: '100', amount: '0.0000001' },
      network: 'demos-testnet', rail: 'demos-native:DEM', approvalExpiresAt: expiresAt,
      protocol: { jobId, wireProfile, ...(!ordinary && { partyCheck: 'two-sided', requirement, requirementHash }) },
    };
    const protocol = {
      stage: 'identity', paymentRequest: NO_PAYMENT_REQUEST, listing: { title: 'Saved report', buyerRequirement: requirement },
      ...(!ordinary && { versionAdmission: { jobId, role: 'seller', party: seller, pin: { base: wireProfile.base, revision: wireProfile.revision } } }),
    };
    if (pay) {
      protocol.versionAdmission.admittedAt = Date.now();
      protocol.stage = 'seller-committed';
      protocol.commitment = { signer: seller, contentHash: digest };
      const edit = { type: 'balance', operation: 'remove', account: wallet, amount: '500000000' };
      const content = { from: wallet, gcr_edits: [edit, edit], transaction_fee: { network_fee: '200000000', rpc_fee: '0', additional_fee: '0' } };
      const hash = sha256Hex(JSON.stringify(content));
      protocol.agreement = { hash, signedProjection: { hash, content }, anchorReceipt: { transactionRef: { value: hash } } };
    }
    const { operation: { id } } = ops.createIdempotent({
      accountId: account, jobId, terms, termsHash: contentHash(terms), state: { protocol }, kind: 'purchase',
      request: {}, idempotencyKey: key, status: pay ? 'awaiting_approval' : 'agreement_pending', expiresAt,
    });
    if (pay) {
      const keep = (k, v) => db.prepare('INSERT INTO directed_vet_rows VALUES (?, ?)').run(k, JSON.stringify(v));
      const body = evaluatedParty => ({ jobId, evaluatedParty, overallDecision: 'pass', requirementHash });
      const signed = (signer, subject) => ({ ...body(subject), signature: { signer, value: 'sample' } });
      const record = signed(buyer, seller), operationId = 'vet-signature-' + sha256Hex('dacs-composite:v1:' + contentHash(body(seller)));
      keep(vetKey(buyer, jobId), { operationId, body: body(seller), signature: record.signature, receipt: { writer: buyer, contentHash: contentHash(record) } });
      db.prepare('UPDATE operations SET vet_operation_id=? WHERE id=?').run(operationId, id);
      const key = vetKey(seller, jobId) + '/copies', copy = signed(seller, buyer), content = contentHash(copy);
      keep(key, { proven: [{ id: digest, content, receipt: { writer: seller, contentHash: content } }], unproven: [], notKept: [], leftOut: false });
      keep(key + '/' + digest, copy);
    }
    return id;
  }
  return { db, ops, checks, get, service, seed, show, prompt, authority };
}
