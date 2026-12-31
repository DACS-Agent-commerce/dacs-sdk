import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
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
const { createCoordinateStore, createSourceDemoSellerTransport, createSqlitePurchaseStore, purchaseNext } = await import('../src/index.mjs');
const { createProtocolPurchases } = await import('../src/dacs/protocol-purchases.mjs');
const { buildUnsignedIdentityBundle } = await import('../src/dacs/listing.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
const { transferClaimsKey } = await import('../src/wallet/devnet-native-transport.mjs');

const expired = { code: 'context_challenge_expired', message: "The seller's challenge expired. Nothing was paid. Start a new purchase when you are ready." };

function buyer(t) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const dir = mkdtempSync(join(tmpdir(), 'buyer-expiry-')), file = join(dir, 'buyer.sqlite');
  const db = openDatabase(file, { twoSided: true }), now = () => NOW;
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const accountId = 'TEST-buyer', ops = createOperationStore({ db, now, handoffSecret: 'TEST'.repeat(10) });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'TEST', accountId, new Date(NOW).toISOString());
  const unexpected = () => assert.fail('unexpected seller or wallet work');
  const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-expiry', sessionPolicyFor: unexpected,
    endpointProofFor: unexpected, effectBoundary: { signerFor: unexpected } });
  const jobId = generateCanonicalJobId();
  const terms = { network: 'testnet', domain: { network: 'testnet', chainIdentity: PUBLIC_PROFILE.chainIdentity },
    buyer: { accountId, wallet: PAYER }, seller: { payee: '0x' + 'b'.repeat(64) }, protocol: { jobId, partyCheck: 'two-sided', wireProfile: PUBLIC_PROFILE, sellerTransport: sellerTransport.declaration } };
  const challenge = { sessionNonce: 'a'.repeat(64), expiresAt: NOW };
  const identity = buildUnsignedIdentityBundle({ address: PAYER, presentedAt: NOW - 1, sessionNonce: challenge.sessionNonce });
  const protocol = { stage: 'identity', challenge, identity, paymentRequest: NO_PAYMENT_REQUEST, sessionBegin: { approvalSnapshot: { approved: null } } };
  const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', request: {}, idempotencyKey: 'TEST', status: 'agreement_pending', jobId,
    state: { protocol }, terms, termsHash: contentHash(terms), expiresAt: new Date(NOW + 600000).toISOString() });
  const { source, journal } = passiveNativeWorld(), store = createSqlitePurchaseStore();
  const { twoSidedVet } = twoSidedBuyer({ accountId, profile: twoSidedProfile(PUBLIC_PROFILE), now })
    .join({ db, store, ops, journal, claimsKey: wallet => transferClaimsKey(source.pins, wallet) });
  const purchases = createProtocolPurchases({ db, ops, now, store, coordinates: createCoordinateStore({ db, now }),
    dacsProtocol: { sellerTransport, twoSidedVet, walletAgreement: { sourceCapability: source, journal, bridgeFor: unexpected } } });
  const read = () => ops.get(accountId, operation.id);
  return { file, read, journal, expire: () => purchases.agreementDelegation(read()), history: () => ops.history(operation.id) };
}

test('the buyer reports an expired challenge only after reading the wallet and saving the unpaid end', async t => {
  const b = buyer(t), read = b.journal.entriesSync;
  b.journal.entriesSync = () => { throw new Error('TEST read unavailable'); };
  await assert.rejects(b.expire(), { code: 'unresolved_payment' });
  assert.equal(b.read().status, 'agreement_pending');
  b.journal.entriesSync = read;
  await assert.rejects(b.expire(), expired);
  assert.equal(purchaseNext(b.read()), expired.message);
  await assert.rejects(b.expire(), expired);
  assert.equal(b.history().filter(event => event.data.stage === 'bootstrap-failed').length, 1);
});

for (const point of ['before', 'after']) {
  test(`the buyer reads one durable end after a process stops ${point} the expiry commit`, async t => {
    const b = buyer(t), { accountId, id } = b.read();
    const child = fork(new URL('./helpers/expired-challenge-child.mjs', import.meta.url), [b.file, accountId, id, point]);
    assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
    assert.equal(b.read().status, point === 'before' ? 'agreement_pending' : 'agreement_rejected');
    await assert.rejects(b.expire(), expired);
    assert.equal(b.history().filter(event => event.data.stage === 'bootstrap-failed').length, 1);
    assert.equal(purchaseNext(b.read()), expired.message);
  });
}
