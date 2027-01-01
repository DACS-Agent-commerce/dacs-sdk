import assert from 'node:assert/strict';
import test from 'node:test';
import { TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID } from '@kynesyslabs/dacs/wire';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';
import { twoSidedBuyer } from './helpers/two-sided-buyer.mjs';
import { twoSidedProfile } from './helpers/two-sided-order.mjs';

const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
const { createSourceDemoSellerTransport } = await import('../src/dacs/source-demo-seller-transport.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');

const refusal = { status: 409, error: 'context_generated_at', message: 'TEST saved bootstrap refusal' };

async function runDelegation({ twoSided }) {
  const unexpected = () => assert.fail('unexpected purchase effect');
  const sellerTransport = createSourceDemoSellerTransport({
    authority: 'TEST-seller', delegatedCommandsFor: () => ({}),
    sessionPolicyFor: unexpected, endpointProofFor: unexpected, effectBoundary: { signerFor: unexpected },
  });
  const buyer = '0x' + '11'.repeat(32), seller = 'TEST-seller', sellerOrigin = 'https://seller.example';
  const listing = { listingId: 'TEST', version: 1, contentHash: 'ab'.repeat(32), seller, endpoint: sellerOrigin, provenance: { test: true } };
  const accountId = 'TEST';
  const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const profile = twoSidedProfile({ id: TP1_PROFILE_ID, revision: 'TP-1', base: TP1_BASE_REVISION, chainIdentity, pinVersion });
  const operation = {
    id: 'TEST',
    accountId,
    status: 'agreement_pending',
    terms: {
      listing,
      seller: { claim: seller },
      buyer: { wallet: buyer },
      network: 'testnet',
      domain: { chainIdentity: 'TEST' },
      protocol: {
        profile: OFFLINE_AGREEMENT_PROFILE,
        agreementContext: AGREEMENT_CONTEXT_SOURCE,
        sellerTransport: sellerTransport.declaration,
        ...(twoSided ? { partyCheck: 'two-sided' } : {}),
      },
    },
    state: {
      protocol: {
        stage: 'identity',
        delegationMessage: 'TEST',
        sessionDelegation: { bootstrapRefusal: refusal },
      },
    },
  };
  const db = openDatabase(':memory:', { twoSided }), store = createSqlitePurchaseStore(), ops = { get: () => operation };
  const vet = twoSided ? twoSidedBuyer({ accountId, seller, profile, now: Date.now })
    .join({ db, store, ops, journal: { entriesSync: () => [] }, claimsKey: () => 'TEST-claims' }).twoSidedVet : undefined;
  let readinessChecks = 0;
  const admission = {
    binding: { profile },
    currentLocal() {
      readinessChecks += 1;
      throw Object.assign(new Error('TEST fresh proof unavailable'), { code: 'seller_not_ready' });
    },
  };
  const reader = createProtocolPurchases({
    db, coordinates: {}, ops, store, admission,
    dacsProtocol: { sellerTransport, ...(vet ? { twoSidedVet: vet } : {}) },
    fetchImpl: unexpected,
  });
  let error = null;
  try {
    await reader.agreementDelegation(operation);
  } catch (caught) {
    error = caught;
  } finally {
    db.close();
  }
  return { readinessChecks, error };
}

test('ordinary delegation retry with a saved bootstrap refusal calls readyProofSession first', async () => {
  const { readinessChecks, error } = await runDelegation({ twoSided: false });
  assert.equal(readinessChecks, 1);
  assert.equal(error?.code, 'seller_not_ready');
  assert.equal(error?.message, 'TEST fresh proof unavailable');
});

test('two-sided delegation retry with a saved bootstrap refusal keeps the shortcut', async () => {
  const { readinessChecks, error } = await runDelegation({ twoSided: true });
  assert.equal(readinessChecks, 0);
  assert.equal(error?.code, refusal.error);
});
