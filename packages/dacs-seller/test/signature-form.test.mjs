// Seller transaction signature domain checks across signature-domain, commit-on-signature
// and seller-wallet-session's payment-evidence journal.
import assert from 'node:assert/strict';
import { sign } from 'node:crypto';
import { test } from 'node:test';
import { canonicalize, contentHash, logicalToStorageProgramName, privateKeyFromSeed, publicKeyFromSeed, sha256Hex } from '@kynesyslabs/dacs';
import './helpers/kit-guard-fixture.mjs';
import * as sigDomain from '../src/dacs/signature-domain.mjs';
import { verifyAgreementCreateAuthorization } from '../src/dacs/commit-on-signature.mjs';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { evidenceInput, jsonResponse, ok, replyTo } from './helpers/seller-node-wallet-world.mjs';
import { walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';

const seed = new Uint8Array(32).fill(9);
const buyerAddress = `0x${publicKeyFromSeed(seed).export({ format: 'der', type: 'spki' }).subarray(12).toString('hex')}`;
const buyerClaim = `did:demos:agent:${buyerAddress.slice(2)}`;
const sellerClaim = `did:demos:agent:${'b'.repeat(64)}`;
const signHex = (msg) => sign(null, Buffer.from(msg, 'utf8'), privateKeyFromSeed(seed)).toString('hex');
const activeInfo = (chainId = 7) => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId });
const inactiveInfo = () => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } });

test('seller signatureDomainFromNetworkInfo requires an active OS denomination and a boolean signatureDomain flag, and rejects a missing signatureDomain', () => {
  assert.throws(
    () => sigDomain.signatureDomainFromNetworkInfo({ forks: { osDenomination: { activated: true } }, chainId: 7 }),
    { code: 'signature_domain_unreadable' },
    'missing signatureDomain fork must be refused',
  );
  for (const bad of [
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } } },
    activeInfo('7'),
    activeInfo(-1),
  ]) {
    assert.throws(() => sigDomain.signatureDomainFromNetworkInfo(bad), { code: 'signature_domain_unreadable' }, JSON.stringify(bad));
  }
});

test('seller signature domain latch never reverts to bare hash or changes chainId once active', () => {
  assert.equal(typeof sigDomain.createSignatureDomainLatch, 'function', 'exports createSignatureDomainLatch');
  const latch = sigDomain.createSignatureDomainLatch();
  assert.equal(latch.observe(inactiveInfo()).chainId, null);
  assert.equal(latch.observe(activeInfo(7)).chainId, 7);
  assert.throws(() => latch.observe(inactiveInfo()), { code: 'signature_domain_unreadable' });
  assert.throws(() => latch.observe(activeInfo(8)), { code: 'signature_domain_unreadable' });
});

test('seller commit-on-signature verifies active chain-bound and inactive bare-hash authorizations exclusively', () => {
  const agreement = {
    artifactType: 'Agreement',
    jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    listingRef: { listingId: 'listing', version: 1, contentHash: 'a'.repeat(64) },
    parties: [{ role: 'buyer', primaryClaim: buyerClaim }, { role: 'seller', primaryClaim: sellerClaim }],
    terms: { price: { amount: '1', currency: 'DEM' }, payoutBindings: [{ railId: 'demos-native:DEM', phaseIndex: 2, payeeAddress: `0x${'b'.repeat(64)}` }], deadline: 1790003600000 },
  };
  const logicalAddress = `dacs4:agreement:${agreement.jobId}`;
  const programName = logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(buyerAddress, programName, 1, '');
  const content = {
    type: 'storageProgram', from: buyerAddress, from_ed25519_address: buyerAddress, to: storageAddress, nonce: 1, amount: '0',
    data: ['storageProgram', {
      operation: 'CREATE_STORAGE_PROGRAM', programName, storageAddress, salt: '', encoding: 'json', storageLocation: 'onchain',
      acl: { mode: 'public' }, data: agreement,
      metadata: { logicalAddress, artifactKind: 'Agreement', contentHash: contentHash(agreement), envelopeHash: sha256Hex(canonicalize(agreement)) },
    }],
  };
  const hash = sha256Hex(JSON.stringify(content));
  const bareSigned = { hash, content, signature: { type: 'ed25519', data: signHex(hash) } };
  const activeSigned = { hash, content, signature: { type: 'ed25519', data: signHex(`demos-tx:v1:7:${hash}`) } };

  const active = sigDomain.signatureDomainFromNetworkInfo(activeInfo(7));
  const inactive = sigDomain.signatureDomainFromNetworkInfo(inactiveInfo());
  assert.doesNotThrow(() => verifyAgreementCreateAuthorization(activeSigned, agreement, logicalAddress, buyerClaim, { domain: active }));
  assert.throws(() => verifyAgreementCreateAuthorization(bareSigned, agreement, logicalAddress, buyerClaim, { domain: active }));
  assert.doesNotThrow(() => verifyAgreementCreateAuthorization(bareSigned, agreement, logicalAddress, buyerClaim, { domain: inactive }));
  assert.throws(() => verifyAgreementCreateAuthorization(activeSigned, agreement, logicalAddress, buyerClaim, { domain: inactive }));
  assert.throws(() => verifyAgreementCreateAuthorization(activeSigned, agreement, logicalAddress, buyerClaim, { domain: { chainId: 7, activationHeight: 0 } }));
  assert.throws(() => verifyAgreementCreateAuthorization(activeSigned, agreement, logicalAddress, buyerClaim, { signatureChainId: 7 }), TypeError);
});

test('seller-wallet-session wires getNetworkInfo into payment-evidence journal and latches active domain', async (t) => {
  const sessionWorld = await walletSessionWorld(t);
  let info = activeInfo(7);
  replyTo(sessionWorld.node, 'getNetworkInfo', () => jsonResponse(ok(info)));
  const { session } = await sessionWorld.finalize();
  const input = evidenceInput({ wallet: session });

  // Under active domain (chainId 7), the payment-evidence journal must read getNetworkInfo
  // and refuse when the node later regresses to inactive.
  const firstRead = await session.paymentEvidence.reconcilePaymentEvidence({
    ...input,
    expectedJournalId: session.paymentEvidence.journalId,
  });
  assert.equal(firstRead.status, 'unsigned');

  // Now regress the node answer to inactive: the session's monotonic latch must refuse.
  info = inactiveInfo();
  await assert.rejects(
    session.paymentEvidence.reconcilePaymentEvidence({
      ...input,
      expectedJournalId: session.paymentEvidence.journalId,
    }),
    { code: 'wallet_signature_domain_unreadable' },
  );
});

test('seller-wallet-session payment-evidence journal refuses missing, text or negative chainId when active', async (t) => {
  for (const bad of [
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } } },
    activeInfo('7'),
    activeInfo(-1),
  ]) {
    const sessionWorld = await walletSessionWorld(t);
    replyTo(sessionWorld.node, 'getNetworkInfo', () => jsonResponse(ok(bad)));
    const { session } = await sessionWorld.finalize();
    const input = evidenceInput({ wallet: session });
    await assert.rejects(
      session.paymentEvidence.reconcilePaymentEvidence({
        logicalAddress: input.logicalAddress,
        attempt: { status: 'failed-before-sign' },
        expectedJournalId: session.paymentEvidence.journalId,
      }),
      { code: 'wallet_signature_domain_unreadable' },
      JSON.stringify(bad),
    );
  }
});
