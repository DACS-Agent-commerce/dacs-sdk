import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { AGREEMENT_CONTEXT_SOURCE } from '../../src/dacs/agreement-context-consumer.mjs';
import { refusedWithoutResult, savedAnswer } from '../../src/dacs/delegated-commands.mjs';
import { withheldEntry } from '../../src/dacs/delegated-payment-resume.mjs';
import { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } from '../../src/dacs/protocol-purchases.mjs';
import { createSourceDemoSellerTransport } from '../../src/dacs/source-demo-seller-transport.mjs';
import { driveCompletedPublicPurchase } from '../../src/drive-completed-public-purchase.mjs';
import { createSqlitePurchaseStore } from '../../src/seams/purchase-store-not-wired.mjs';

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
const purchase = protocol => ({ id: 'TEST', accountId, terms: { ...terms }, status: 'agreement_pending', state: { protocol } });

async function session(method, protocol) {
  const operation = purchase({ stage: 'identity', ...protocol });
  const reader = createProtocolPurchases({ db: {}, coordinates: {}, ops: { get: () => operation }, store: createSqlitePurchaseStore(),
    dacsProtocol: { sellerTransport }, fetchImpl: unexpected });
  return reader[method](operation);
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
    payment: await read(() => savedAnswer(payment)), context: await read(() => savedAnswer(context)),
    begin: await read(() => session('sessionBeginAccept', { sessionBegin: { refusal } })),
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
