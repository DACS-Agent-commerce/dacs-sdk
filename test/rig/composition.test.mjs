import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { activeRig, assertRigWrite, loadRigProfile, networkIdentityRecord, withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { assertTp1Binding, bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD as tp1 } from '@kynesyslabs/dacs/wire';
import { createAuthorityReader } from '@kynesyslabs/dacs-client';
import { createNodeAuthorityCapability, createNodeTransportOwner, createQualificationObserverSource } from '@kynesyslabs/dacs-client/node-wallet';
import { readBoundSellerConfig, sellerEnrollmentTrustPin } from '../../packages/dacs-seller/src/cli/config.mjs';
import { readPackagedListingEvidence, sellerNodeConnection } from '../../packages/dacs-seller/src/cli/seller-composition.mjs';
import { main as sellerMain } from '../../packages/dacs-seller/src/cli/main.mjs';
import { openDoctorNode } from '../../packages/dacs-seller/src/devnet-demo/doctor-node.mjs';
import { readQualificationObservation } from '../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs';
import { fakeNode } from './fake-node.mjs';

const quiet = { write() {} };
test('seller and client independently bind a private node and qualify the signed deployment and rail', async t => {
  const { dir, endpoint, options, hash } = await fakeNode(t);
  const config = { format: 'dacs-seller-config/v1', dataDirectory: dir, keyPath: join(dir, 'seller-key.json'),
    networkProfile: { kind: 'rig', file: options.out }, rpcUrl: endpoint, publicOrigin: null, listener: null, directoryOrigin: null,
    delegatedSessions: { encryptionKeyPath: join(dir, 'seller-session-key.json') },
    listing: null, service: null, sellerApproval: null };
  await writeFile(join(dir, 'seller.json'), JSON.stringify(config));
  let seller;
  const run = async () => {
    const settings = await readBoundSellerConfig(dir);
    assert.deepEqual(settings.delegatedSessions, config.delegatedSessions);
    assert.equal(sellerEnrollmentTrustPin(settings).chainIdentity, networkIdentityRecord().chainIdentity);
    const connection = sellerNodeConnection(settings);
    const node = openDoctorNode({ rpcUrl: connection.endpoint, sellerClaim: 'did:demos:agent:' + '1'.repeat(64) });
    try {
      const binding = await bindTp1Profile({ record: networkIdentityRecord(), local: node.owner.currentLocal(), readAuthority: node.readAuthority });
      const { railAuthority, readDeploymentEvidence } = await readPackagedListingEvidence();
      assert.equal(railAuthority.rail.phaseHandler, 'pay-dem');
      const clock = { now: Date.now };
      const source = await createQualificationObserverSource({ owner: node.owner, binding, clock });
      const observation = await readQualificationObservation({ ...source, binding, readDeploymentEvidence, clock });
      assert.equal(observation.authorityClass, 'live');
      seller = binding;
    } finally { node.close(); }
  };
  assert.equal(await sellerMain(['start', '--data-dir', dir], { commands: { start: { run } }, stderr: quiet }), 0);
  assert.equal(seller.profile.pinVersion, 'rig/' + hash);
  await assert.rejects(assertTp1Binding(seller, seller.local), { code: 'tp1_binding_required' });
  const other = await fakeNode(t);
  await withRigProfile(other.options.out, async () => {
    await assert.rejects(assertTp1Binding(seller, seller.local), { code: 'tp1_binding_required' });
  }, quiet);
  await withRigProfile(options.out, async () => {
    const owner = createNodeTransportOwner({ endpoint, transportAuthority: 'buyer' });
    try {
      const authority = createNodeAuthorityCapability({ owner, claim: () => 'did:demos:agent:' + '2'.repeat(64) });
      const readAuthority = createAuthorityReader({ authority, identityRecord: networkIdentityRecord(), claim: authority.claim,
        listings: { isRegistered: () => false }, purchases: { findByJobId: () => null }, participantImplementations: { entriesFor: () => [] } });
      const binding = await bindTp1Profile({ record: networkIdentityRecord(), local: owner.currentLocal(), readAuthority });
      assert.deepEqual(binding.profile, seller.profile);
      await assert.rejects(bindTp1Profile({ record: tp1, local: owner.currentLocal(), readAuthority }));
    } finally { owner.close(); }
  }, quiet);
});

test('fresh reads refuse TP-1, mainnet, identity drift, chain continuation drift and build drift', async t => {
  const { options, chain, info, second, endpoint } = await fakeNode(t);
  await withRigProfile(options.out, async () => {
    const node = openDoctorNode({ rpcUrl: endpoint, sellerClaim: 'did:demos:agent:' + '1'.repeat(64) });
    try {
      const observe = () => node.observer.observe();
      await observe();
      for (const [object, key, value] of [[chain, 'genesisHash', tp1.chainIdentity], [chain, 'chainId', 'mainnet'],
        ...['7', '07', -1, 7.1, 2 ** 53, true, {}, []].map(id => [chain, 'chainId', id]),
        [chain, 'genesisDataHash', '0'.repeat(64)], [info, 'chainId', 999], [info.nodeVersion, 'commit', 'a'.repeat(40)], [second, 'hash', 'c'.repeat(64)]]) {
        const original = object[key];
        object[key] = value;
        await assert.rejects(observe);
        object[key] = original;
      }
    } finally { node.close(); }
  }, quiet);
});

test('embedded wallet accepts HTTP only for the selected rig declaration', async t => {
  const { agreementProfileFor } = await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');
  const { createDevnetAgreementWalletTransport, createRigAgreementWalletTransport } =
    await import('../../packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs');
  const { options, endpoint } = await fakeNode(t);
  const relayOrigin = 'https://node-wallet.invalid';
  const profile = await withRigProfile(options.out, async rig => {
    const pins = { endpoint, network: rig.record.network, transportAuthority: 'buyer', chainIdentity: rig.chain.genesisHash, pinVersion: rig.record.pinVersion };
    const valid = agreementProfileFor(pins, relayOrigin);
    await createRigAgreementWalletTransport(valid, { relayOrigin });
    for (const change of [{ endpoint: 'https://example.org/' }, { pinVersion: 'wrong' }, { chainIdentity: tp1.chainIdentity }]) {
      await assert.rejects(createRigAgreementWalletTransport(agreementProfileFor({ ...pins, ...change }, relayOrigin), { relayOrigin }));
    }
    return valid;
  }, quiet);
  assert.throws(() => createDevnetAgreementWalletTransport(profile, { relayOrigin }));
  await assert.rejects(createRigAgreementWalletTransport(profile, { relayOrigin }));
});

test('buy driver opens a keystore, native source, receipt reader and passive service with rig admission', async t => {
  const { addressOfFixture, keystoreDir, PASSPHRASE } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
  const { composeTestnetBuyer } = await import('../../scripts/testnet-buy/buyer.mjs');
  const { createRunLatch, validatePurchasePolicy, openPurchasePolicy } = await import('../../scripts/testnet-buy/limits.mjs');
  const { makeEnrollment } = await import('../../scripts/rig/make-enrollment.mjs');
  const { dir, options, endpoint, hash } = await fakeNode(t);
  const seller = 'did:demos:agent:' + '3'.repeat(64), sellerEnrollmentFile = join(dir, 'enrollment.json');
  await makeEnrollment({ file: options.out, claim: seller, out: sellerEnrollmentFile }, quiet);
  const keystorePath = keystoreDir(t).file(), buyerAddress = await addressOfFixture(t);
  await withRigProfile(options.out, async () => {
    const policy = validatePurchasePolicy({ use: 'live-testnet', purpose: 'approve purchase', challengeTtlMs: 300000,
      handoffTtlMs: 900000, origin: options.policyOrigins[0] });
    await openPurchasePolicy({ stateDir: dir, mode: 'buy', policy });
    const buyer = await composeTestnetBuyer({ stateDir: dir, mode: 'buy', rpcUrl: endpoint, transportAuthority: 'buyer',
      keystorePath, passphrase: PASSPHRASE, buyerAddress, feeCeilingOs: '50000000000', latch: createRunLatch(),
      approval: { approve: async () => false }, clock: { now: Date.now, setTimer: setTimeout, clearTimer: clearTimeout }, now: Date.now,
      directoryOrigin: options.directoryOrigins[0], purchasePolicy: policy, sellerEnrollmentFile,
      selection: { listingId: 'rig-listing', version: 1, seller } });
    try {
      assert.equal(buyer.binding.profile.pinVersion, 'rig/' + hash);
      assert.ok(buyer.openPassiveService());
    } finally { await buyer.close(); }
  }, quiet);
});

test('expiry permits only passive seller commands and bars promotion or stale writes', async t => {
  const { dir, options, hash } = await fakeNode(t);
  const networkProfile = { kind: 'rig', file: options.out };
  const config = { format: 'dacs-seller-config/v1', dataDirectory: dir, keyPath: join(dir, 'seller-key.json'),
    networkProfile, rpcUrl: options.rpc + '/', publicOrigin: null, listener: null, directoryOrigin: null,
    listing: null, service: null, sellerApproval: null };
  await writeFile(join(dir, 'seller.json'), JSON.stringify(config));
  const expires = loadRigProfile(options.out).deployment.payload.observedAt + 30 * 86400000;
  const now = t.mock.method(Date, 'now', () => expires);
  await withRigRecovery(options.out, () => {
    assert.throws(assertRigWrite, /rig_profile_invalid/);
    assert.throws(() => withRigProfile(options.out, () => {}, quiet), /rig_profile_invalid/);
  }, quiet);
  await withRigProfile(options.out, () => {
    assertRigWrite();
    now.mock.mockImplementation(() => expires + 1);
    assert.throws(assertRigWrite, /rig_profile_invalid/);
  }, quiet);
  let calls = 0;
  const run = async () => {
    assert.equal(activeRig().hash, hash);
    assert.equal(activeRig().readOnly, true);
    assert.equal((await readBoundSellerConfig(dir)).rpcUrl, config.rpcUrl);
    calls++;
  };
  const commands = { status: { run }, backup: { run, options: ['--output'] }, doctor: { run }, start: { run },
    'session-key': { run }, approvals: { run, operands: true } };
  const invoke = (...args) => sellerMain([...args, '--data-dir', dir], { commands, stderr: quiet, stdout: quiet });
  for (const args of [['status'], ['backup', '--output', join(dir, 'copy')], ['doctor'], ['approvals', 'list']]) {
    assert.equal(await invoke(...args), 0);
  }
  for (const args of [['start'], ['session-key'], ['approvals', 'approve', 'example']]) assert.equal(await invoke(...args), 1);
  assert.equal(calls, 4);
  now.mock.mockImplementation(() => expires - 31 * 86400000);
  assert.throws(() => withRigRecovery(options.out, () => {}, quiet), /rig_profile_invalid/);
});
