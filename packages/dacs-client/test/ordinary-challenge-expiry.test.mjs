import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { PUBLIC_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { twoSidedBuyer } from './helpers/two-sided-buyer.mjs';
import { twoSidedProfile } from './helpers/two-sided-order.mjs';

const { openDatabase } = await import('./helpers/purchase-integrity-database.mjs');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
const { passiveNativeWorld, NOW, PAYER } = await import('./helpers/passive-native-world.mjs');
const { createCoordinateStore, createSourceDemoSellerTransport, createSqlitePurchaseStore } = await import('../src/index.mjs');
const { createProtocolPurchases, protocolStageHelp } = await import('../src/dacs/protocol-purchases.mjs');
const { buildUnsignedIdentityBundle } = await import('../src/dacs/listing.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
const { transferClaimsKey } = await import('../src/wallet/devnet-native-transport.mjs');

const P0_FIRST_REASON = 'the seller challenge expired before the identity presentation was accepted';
const P0_BOOTSTRAP_FAILED_HELP = 'The purchase bootstrap ended. Start a new purchase to try again, with a new job, seller challenge and wallet delegation. The earlier attempt may have done seller work.';
const TWO_SIDED_EXPIRED_HELP = "The seller's challenge expired. Nothing was paid. Start a new purchase when you are ready.";

function buyer(t, { twoSided }) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const dir = mkdtempSync(join(tmpdir(), 'ordinary-expiry-')), file = join(dir, 'buyer.sqlite');
  const db = openDatabase(file, { twoSided }), now = () => NOW;
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const accountId = 'TEST-buyer', ops = createOperationStore({ db, now, handoffSecret: 'TEST'.repeat(10) });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'TEST', accountId, new Date(NOW).toISOString());
  const unexpected = () => assert.fail('unexpected seller or wallet work');
  const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-expiry', sessionPolicyFor: unexpected,
    endpointProofFor: unexpected, effectBoundary: { signerFor: unexpected } });
  const jobId = generateCanonicalJobId();
  const terms = { network: 'testnet', domain: { network: 'testnet', chainIdentity: PUBLIC_PROFILE.chainIdentity },
    buyer: { accountId, wallet: PAYER }, seller: { payee: '0x' + 'b'.repeat(64) },
    protocol: { jobId, ...(twoSided ? { partyCheck: 'two-sided' } : {}), wireProfile: PUBLIC_PROFILE, sellerTransport: sellerTransport.declaration } };
  const challenge = { sessionNonce: 'a'.repeat(64), expiresAt: NOW };
  const identity = buildUnsignedIdentityBundle({ address: PAYER, presentedAt: NOW - 1, sessionNonce: challenge.sessionNonce });
  const protocol = { stage: 'identity', challenge, identity, paymentRequest: NO_PAYMENT_REQUEST, sessionBegin: { approvalSnapshot: { approved: null } } };
  const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', request: {}, idempotencyKey: 'TEST', status: 'agreement_pending', jobId,
    state: { protocol }, terms, termsHash: contentHash(terms), expiresAt: new Date(NOW + 600000).toISOString() });
  const { source, journal } = passiveNativeWorld(), store = createSqlitePurchaseStore();
  const vet = twoSided ? twoSidedBuyer({ accountId, profile: twoSidedProfile(PUBLIC_PROFILE), now })
    .join({ db, store, ops, journal, claimsKey: wallet => transferClaimsKey(source.pins, wallet) }).twoSidedVet : undefined;
  const purchases = createProtocolPurchases({ db, ops, now, store, coordinates: createCoordinateStore({ db, now }),
    dacsProtocol: { sellerTransport, ...(vet ? { twoSidedVet: vet } : {}), walletAgreement: { sourceCapability: source, journal, bridgeFor: unexpected } } });
  const read = () => ops.get(accountId, operation.id);
  return { read, expire: () => purchases.agreementDelegation(read()), history: () => ops.history(operation.id) };
}

test('ordinary local challenge expiry uses Phase 0 wording for first error, repeat refusal and status help', async t => {
  const b = buyer(t, { twoSided: false });
  await assert.rejects(b.expire(), { code: 'context_challenge_expired', message: P0_FIRST_REASON });
  assert.equal(protocolStageHelp(b.read(), { now: () => NOW }), P0_BOOTSTRAP_FAILED_HELP);
  await assert.rejects(b.expire(), { code: 'context_challenge_expired', message: P0_BOOTSTRAP_FAILED_HELP });
  assert.equal(b.history().filter(event => event.data.stage === 'bootstrap-failed').length, 1);
});

test('two-sided local challenge expiry keeps expiredChallengeHelp wording for first error, repeat refusal and status help', async t => {
  const b = buyer(t, { twoSided: true });
  await assert.rejects(b.expire(), { code: 'context_challenge_expired', message: TWO_SIDED_EXPIRED_HELP });
  assert.equal(protocolStageHelp(b.read(), { now: () => NOW }), TWO_SIDED_EXPIRED_HELP);
  await assert.rejects(b.expire(), { code: 'context_challenge_expired', message: TWO_SIDED_EXPIRED_HELP });
  assert.equal(b.history().filter(event => event.data.stage === 'bootstrap-failed').length, 1);
});
