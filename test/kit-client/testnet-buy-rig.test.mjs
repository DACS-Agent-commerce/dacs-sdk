import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { loadRigProfile, networkIdentityRecord, withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { fakeNode } from '../rig/fake-node.mjs';

// Stub Listing verification before loading the buyer. Keep the real wallet and HTTP connector.
const verificationModule = new URL('../../packages/dacs-client/src/dacs/verification.mjs', import.meta.url);
const real = await import(verificationModule);
let verification;
mock.module(verificationModule, { namedExports: { ...real, createListingVerifier: () => ({ verify: async () => verification }) } });
const { OFFLINE_AGREEMENT_MODE } = await import('@kynesyslabs/dacs-client');
const { fixtureListing } = await import('../../packages/dacs-client/test/fixtures/listings.mjs');
const { purchaseSupport } = await import('../../packages/dacs-client/src/dacs/listing.mjs');
const { testWallet } = await import('../../packages/dacs-seller/test/helpers/protocol-fixture.mjs');
const quiet = { write() {} };

// The fixture seller answers just the signed begin exchange, over the private HTTP connector.
async function beginSeller(t, signer, claim) {
  const { signSessionAnswer } = await import('../../packages/dacs-seller/src/dacs/seller-session-answer.mjs');
  const wire = { signer, readSigner: async () => ({ sign: signer.signBytes }) };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const requestBytes = Buffer.concat(chunks);
    const { requestId, scope } = JSON.parse(requestBytes);
    const path = req.url;
    const request = { ...scope, requestId, method: req.method, path, bodyHash: sha256Hex(requestBytes),
      wireBodyHash: null, nonce: null, generation: null };
    const bodyBytes = Buffer.from(canonicalize({ claim, request }));
    const proof = await signSessionAnswer({ wire, publicEndpoint, path, requestId, requestBytes, status: 200,
      bodyBytes, jobId: scope.jobId, buyer: scope.buyer, now: Date.now });
    res.writeHead(200, { 'content-type': 'application/json', 'x-dacs-session-answer': proof });
    res.end(bodyBytes);
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const publicEndpoint = 'http://127.0.0.1:' + server.address().port;
  return publicEndpoint;
}

test('a rig buyer prepares delegated native terms and accepts a signed session begin answer', async t => {
  const { addressOfFixture, keystoreDir, PASSPHRASE } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
  const { composeTestnetBuyer, openBuyerReadback, openBuyerState } = await import('../../scripts/testnet-buy/buyer.mjs');
  const { createRunLatch, validatePurchasePolicy, openPurchasePolicy } = await import('../../scripts/testnet-buy/limits.mjs');
  const { makeEnrollment } = await import('../../scripts/rig/make-enrollment.mjs');
  const signer = testWallet(2), seller = signer.claim, session = testWallet(3);
  const publicEndpoint = await beginSeller(t, signer, session.claim);
  const { dir, options, endpoint, hash } = await fakeNode(t, { sellerOrigins: [publicEndpoint] });
  const sellerEnrollmentFile = join(dir, 'enrollment.json');
  await makeEnrollment({ file: options.out, claim: seller, out: sellerEnrollmentFile }, quiet);
  const keystorePath = keystoreDir(t).file(), buyerAddress = await addressOfFixture(t);
  const expires = loadRigProfile(options.out).deployment.payload.observedAt + 30 * 86400000;
  const now = t.mock.method(Date, 'now', () => expires - 1000);
  let retainedId;
  await withRigProfile(options.out, async () => {
    const policy = validatePurchasePolicy({ use: 'live-testnet', purpose: 'approve purchase', challengeTtlMs: 300000,
      handoffTtlMs: 900000, origin: options.policyOrigins[0] });
    await openPurchasePolicy({ stateDir: dir, mode: 'buy', policy });
    const buyer = await composeTestnetBuyer({ stateDir: dir, mode: 'buy', rpcUrl: endpoint, transportAuthority: 'buyer',
      keystorePath, passphrase: PASSPHRASE, buyerAddress, feeCeilingOs: '50000000000', latch: createRunLatch(),
      approval: { approve: async request => request.method === 'sign' }, clock: { now: Date.now, setTimer: setTimeout, clearTimer: clearTimeout }, now: Date.now,
      directoryOrigin: options.directoryOrigins[0], purchasePolicy: policy, sellerEnrollmentFile,
      selection: { listingId: 'rig-listing', version: 1, seller } });
    try {
      assert.equal(buyer.binding.profile.pinVersion, 'rig/' + hash);
      const listing = fixtureListing(signer, { listingId: 'rig-listing', publicEndpoint: options.sellerOrigins[0] });
      const { price, payee } = purchaseSupport(listing);
      const selection = { listingId: listing.listingId, version: listing.listingVersion, seller };
      verification = { ...selection, transactable: true, listing, price, payee, contentHash: contentHash(listing),
        anchor: { kind: 'storage-program', locator: 'a'.repeat(64) }, checks: [], evidence: {} };
      buyer.registerVerifiedSeller(verification, { publicOrigin: listing.seller.publicEndpoint });
      const { operation } = await buyer.service.prepare({ ...selection, accountId: buyer.accountId, walletAddress: buyer.walletAddress,
        idempotencyKey: 'rig-begin', protocol: OFFLINE_AGREEMENT_MODE });
      assert.equal(operation.terms.network, networkIdentityRecord().network);
      assert.equal(operation.terms.domain.chainIdentity, networkIdentityRecord().chainIdentity);
      assert.equal(operation.terms.protocol.wireProfile.pinVersion, 'rig/' + hash);
      const { operationId, token } = buyer.soleRetainedPurchase();
      retainedId = operationId;
      const begin = await buyer.service.agreementBeginRequest({ operationId, token, address: buyer.walletAddress });
      assert.equal(begin.operation.state.protocol.sessionBegin.scope.route, '/dacs/v1/sessions/begin');
      assert.equal(begin.operation.state.protocol.sessionBegin.scope.seller, seller);
      const { approvalSnapshot } = begin.operation.state.protocol.sessionBegin;
      assert.equal(approvalSnapshot.bindingDigest, sha256Hex(canonicalize(buyer.binding)));
      assert.match(approvalSnapshot.recoveryDigest, /^[0-9a-f]{64}$/);
      const signed = await buyer.wallet.request({ method: 'sign', params: [begin.message] });
      assert.equal(signed.success, true, signed.error?.code);
      const accepted = await buyer.service.agreementBeginAccept({ operationId, token, buyerProofSignature: signed.data.signature ?? signed.data });
      assert.equal(accepted.operation.state.protocol.sessionBegin.claim, session.claim);
    } finally { await buyer.close(); }
  }, quiet);

  // The original purchase and handoff are still live across the deployment cutoff.
  now.mock.mockImplementation(() => expires + 1);
  assert.throws(() => withRigProfile(options.out, () => {}, quiet), /rig_profile_invalid/);
  await withRigRecovery(options.out, async rig => {
    assert.equal(rig.hash, hash);
    const policy = validatePurchasePolicy({ use: 'live-testnet', purpose: 'approve purchase', challengeTtlMs: 300000,
      handoffTtlMs: 900000, origin: options.policyOrigins[0] });
    await openPurchasePolicy({ stateDir: dir, mode: 'readback', policy });
    await assert.rejects(openPurchasePolicy({ stateDir: dir, mode: 'buy', policy }), /rig_profile_invalid/);
    await assert.rejects(openBuyerState({ stateDir: dir, mode: 'buy', validatedPolicy: policy }), /rig_profile_invalid/);
    const reader = await openBuyerReadback({ stateDir: dir, validatedPolicy: policy, rpcUrl: endpoint, transportAuthority: 'buyer',
      keystorePath, passphrase: PASSPHRASE, buyerAddress, clock: { now: Date.now }, now: Date.now, sellerEnrollmentFile });
    try {
      assert.equal(reader.operationId, retainedId);
      assert.deepEqual(Object.keys(reader.service).sort(), ['status', 'verifyDeal']);
      assert.ok(await reader.service.status(reader.accountId, retainedId, reader.token));
    } finally { await reader.close(); }
  }, quiet);
});
