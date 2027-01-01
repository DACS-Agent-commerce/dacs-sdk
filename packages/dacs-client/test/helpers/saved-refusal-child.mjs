await import('../../../../test/wire/privateProfile.mjs');
const { partyCheck, twoSidedProfile } = await import('./two-sided-order.mjs');
const { twoSidedBuyer } = await import('./two-sided-buyer.mjs');
const { openDatabase } = await import('./purchase-integrity-database.mjs');
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const { DACS_SELLER_HTTP_PATHS: paths, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID } = await import('@kynesyslabs/dacs/wire');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../../src/dacs/agreement-context-consumer.mjs');
const { refusedWithoutResult, savedAnswer } = await import('../../src/dacs/delegated-commands.mjs');
const { withheldEntry } = await import('../../src/dacs/delegated-payment-resume.mjs');
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await import('../../src/dacs/protocol-purchases.mjs');
const { createSourceDemoSellerTransport } = await import('../../src/dacs/source-demo-seller-transport.mjs');
const { driveCompletedPublicPurchase } = await import('../../src/drive-completed-public-purchase.mjs');
const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');

const file = process.argv[2];
if (!existsSync(file)) {
  writeFileSync(file, readFileSync(0), { flag: 'wx', flush: true });
  process.kill(process.pid, 'SIGKILL');
}
const bytes = readFileSync(file, 'utf8'), rows = JSON.parse(bytes);
const unexpected = () => assert.fail('unexpected purchase effect');
const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-seller', delegatedCommandsFor: () => ({}),
  sessionPolicyFor: unexpected, endpointProofFor: unexpected, effectBoundary: { signerFor: unexpected } });
const buyer = '0x' + '11'.repeat(32), seller = 'TEST-seller', sellerOrigin = 'https://seller.example';
const listing = { listingId: 'TEST', version: 1, contentHash: 'ab'.repeat(32), seller, endpoint: sellerOrigin, provenance: { test: true } };
const accountId = 'TEST', chain = { network: 'testnet', pinnedIdentity: 'TEST' };
const terms = { listing, seller: { claim: seller }, buyer: { wallet: buyer }, network: chain.network, domain: { chainIdentity: chain.pinnedIdentity },
  protocol: { profile: OFFLINE_AGREEMENT_PROFILE, agreementContext: AGREEMENT_CONTEXT_SOURCE, sellerTransport: sellerTransport.declaration } };
// A two-sided order carries the mark in its saved terms; an ordinary one has none.
const purchase = (protocol, mark = partyCheck) => ({ id: 'TEST', accountId, terms: { ...terms, protocol: { ...terms.protocol, ...mark } },
  status: 'agreement_pending', state: { protocol } });

async function session(method, protocol, mark) {
  const operation = purchase({ stage: 'identity', ...protocol }, mark);
  const db = openDatabase(':memory:', { twoSided: true }), store = createSqlitePurchaseStore(), ops = { get: () => operation };
  const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const profile = twoSidedProfile({ id: TP1_PROFILE_ID, revision: 'TP-1', base: TP1_BASE_REVISION, chainIdentity, pinVersion });
  const { twoSidedVet } = twoSidedBuyer({ accountId, seller, profile, now: Date.now })
    .join({ db, store, ops, journal: { entriesSync: () => [] }, claimsKey: () => 'TEST-claims' });
  const reader = createProtocolPurchases({ db, coordinates: {}, ops, store, admission: { binding: { profile } },
    dacsProtocol: { sellerTransport, twoSidedVet }, fetchImpl: unexpected });
  try { return await reader[method](operation); } finally { db.close(); }
}

async function commitment(entry) {
  const expiresAt = 3600000, end = new Date(expiresAt).toISOString();
  const approvalSnapshot = { purchaseId: 'TEST', buyer, bindingDigest: listing.contentHash, approved: null, signedRev: null,
    originalDeadline: expiresAt, currentDeadline: expiresAt, expiresAt };
  const parties = ['buyer', 'seller'].map(role => ({ role, vetRecordRef: { role } }));
  const operation = purchase({ stage: 'agreement-anchored', planned: { draft: { parties } }, sessionCommandCapability: { expiresAt },
    sessionBegin: { scope: { buyer, seller, jobId: 'TEST', expiresAt }, approvalSnapshot }, sessionDelegation: { payload: { expiresAt } },
    delegatedCommandHandoffs: { saved: { ...entry, route: paths.commitments, buyer, seller, jobId: 'TEST' } } });
  operation.expiresAt = operation.terms.approvalExpiresAt = end;
  const attempts = [{ step: 'commitment', at: new Date(0).toISOString(), reason: entry.refusal.message }];
  const after = { ...operation, state: { protocol: { ...operation.state.protocol, attempts } } };
  let checked = false;
  const purchaseService = new Proxy({ prepare: () => ({ operation }), protocolRecheck() { assert.equal(checked, false); checked = true; },
    portalOperation: () => checked ? after : operation,
  }, { get: (target, key) => target[key] ?? unexpected });
  return driveCompletedPublicPurchase({ listing, sellerOrigin, accountId, chain, purchaseService, handoffTokenFor: () => 'TEST', authorizePaidSend: unexpected,
    protocolPurchases: { agreementContextCapabilityAvailable: true, observeReportedPayment: unexpected }, wallet: { getPublicAccount: () => ({ address: buyer }), request: unexpected } });
}

async function read(call) {
  try { return await call(); } catch ({ code, message, details, cause }) { return { code, message, details, cause }; }
}
const replies = [];
for (const { payment, context } of rows.refused) {
  const { refusal } = payment;
  replies.push({
    ordinaryPayment: await read(() => savedAnswer(payment)),
    ordinaryBegin: await read(() => session('sessionBeginAccept', { sessionBegin: { refusal } }, {})),
    payment: await read(() => savedAnswer(payment, { terms: { protocol: partyCheck } })),
    context: await read(() => savedAnswer(context, { terms: { protocol: partyCheck } })),
    bootstrap: await read(() => session('agreementDelegation', { delegationMessage: 'TEST', sessionDelegation: { bootstrapRefusal: refusal } })),
    identity: await read(() => session('sessionIdentityAccept', { identity: {}, sessionDelegation: { identityRefusal: refusal } })),
    end: await read(() => session('sessionBeginAccept', { bootstrapEnd: { kind: 'failed-bootstrap', code: refusal.error, status: refusal.status } })),
    vet: await read(() => session('sessionBeginAccept', { stage: 'agreement-rejected', bootstrapEnd: { kind: 'vet-non-pass', code: refusal.error } })),
    commitment: await read(() => commitment(payment)),
  });
}
const held = { sessionBegin: { scope: rows.held }, delegatedCommandHandoffs: { saved: rows.held } };
const result = { replies, paid: savedAnswer(rows.paid), held: withheldEntry(held)?.[0], reask: refusedWithoutResult(paths.payments, rows.held.refusal) };
assert.equal(JSON.stringify(rows), bytes);
process.stdout.write(JSON.stringify(result));
