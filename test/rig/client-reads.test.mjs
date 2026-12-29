import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { demosSignedTransactionProofHash } from '@kynesyslabs/dacs';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import * as wire from '@kynesyslabs/dacs/wire';
import { TP1_APPROVED_CHAIN_IDENTITY } from '@kynesyslabs/dacs/wire/node-endpoint';
import { rigRail, withRigProfile } from '@kynesyslabs/dacs/rig';
import { createDemosChainReader } from '../../packages/dacs-client/src/dacs/chain.mjs';
import { createDirectoryClient } from '../../packages/dacs-client/src/dacs/directory.mjs';
import { createDemosNetworkBinder, rigGenesisProjection } from '../../packages/dacs-client/src/dacs/network-binding.mjs';
import { createSellerHttpsClient } from '../../packages/dacs-client/src/dacs/seller-http.mjs';
import { createSellerHttpsConnector } from '../../packages/dacs-client/src/dacs/seller-https-connector.mjs';
import { verifyAgreementCreateAuthorization } from '../../packages/dacs-client/src/dacs/commit-on-signature.mjs';
import { SUPPORTED_PIPELINE } from '../../packages/dacs-client/src/dacs/purchase-protocol.mjs';
import { retainedAnswerProblem } from '../../packages/dacs-client/src/dacs/seller-session-lifecycle.mjs';
import { BARE_HASH_DOMAIN, inSignatureDomainPoolGrace, signatureDomainPrefix, signatureDomainFromNetworkInfo, transactionSignatureMessage } from '../../packages/dacs-client/src/dacs/transaction-signature-domain.mjs';
import { createListingVerifier } from '../../packages/dacs-client/src/dacs/verification.mjs';
import { openBuyerEnrollment } from '../../packages/dacs-client/src/host/buyer-enrollment.mjs';
import { parseTrustedNodePin } from '../../packages/dacs-client/src/host/enrollment-proof.mjs';
import { createReadOnlyListingVerifier } from '../../packages/dacs-client/src/listing/read-only-verifier.mjs';
import { approvedPins, approvedSourcePolicy } from '../../packages/dacs-client/src/wallet/approved-record-pins.mjs';
import { chainIdentityRead } from '../../packages/dacs-client/src/wallet/chain-identity-read.mjs';
import { readNodeAddressBalance } from '../../packages/dacs-client/src/wallet/node-address-balance.mjs';
import { createNodeObserver } from '../../packages/dacs-client/src/wallet/node-observer.mjs';
import { openVerifiedEnrollmentReader } from '../../packages/dacs-client/src/host/verified-enrollment-reader.mjs';
import { networkIdentityRecord } from '../../packages/dacs-client/src/util/network-selection.mjs';
import { OperationError } from '../../packages/dacs-client/src/client-errors.mjs';
import { entryFor, signResponse, successEnvelope, unsignedResponse } from '../../packages/dacs-seller/test/helpers/enrollment-signing.mjs';
import { loadStandaloneHelpers } from '../../packages/dacs-client/test/helpers/sdk-provider-standalone.mjs';
import * as sellerDomain from '../../packages/dacs-seller/src/dacs/signature-domain.mjs';
import { rigScope } from '../../dist/internal/rig-context.js';
import { isNonPayingConsumer, readFailedPaymentEnd, unissuedAfterPaymentEnd } from '../../packages/dacs-client/src/devnet-demo/issued-readback.mjs';
import { readPaymentForCancel } from '../../packages/dacs-client/src/dacs/payment-failure-read.mjs';
import { lastRunBlock } from '../../packages/dacs-client/src/wallet/reference-block-window.mjs';
import { retireSignedCreate } from '../../packages/dacs-client/src/wallet/signed-create-retirement.mjs';
import { nativePaymentContent, signedTransaction } from '../helpers/node-transaction-answer.mjs';
import { createEphemeralWallet } from '../../packages/dacs-client/test/fixtures/wallet.mjs';
import { FIXTURE_LISTING, boundTerms, retainedAnswerFixture } from '../../packages/dacs-client/test/helpers/retained-answer-fixture.mjs';

const quiet = { write() {} };
const jsonReply = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const b64 = publicKey.export({ format: 'jwk' }).x;
  const hex = Buffer.from(b64, 'base64url').toString('hex');
  return { privateKey, b64, hex };
}

function edSign(privateKey, text) {
  return { algorithm: 'ed25519', value: sign(null, Buffer.from(text), privateKey).toString('base64url') };
}

async function makeRigFixture(t, overrides = {}) {
  const operator = keyPair();
  const deployer = keyPair();
  const steward = keyPair();
  const enrollment = keyPair();
  const observedAt = overrides.observedAt ?? Date.now() - 60_000;
  const rpc = overrides.rpc ?? 'http://127.0.0.1:53570';
  const seller = overrides.seller ?? 'http://127.0.0.1:8797';
  const directory = overrides.directory ?? 'http://127.0.0.1:8798';
  const policy = overrides.policy ?? 'http://127.0.0.1:8799';
  const genesisHash = overrides.genesisHash ?? sha256Hex('rig-client-genesis-' + operator.b64);
  const genesisDataHash = sha256Hex('rig-client-data-' + operator.b64);
  const signatureChainId = overrides.signatureChainId ?? 17;
  const signatureDomainActivationHeight = overrides.signatureDomainActivationHeight ?? 2;
  const commit = sha256Hex('commit-' + operator.b64).slice(0, 40);
  const artifactSha256 = sha256Hex('artifact-' + operator.b64);
  const blockTwoHash = sha256Hex('block-two-' + operator.b64);
  const payload = {
    artifactSha256,
    chainIdentity: genesisHash,
    commit,
    dirty: false,
    reportedVersion: '0.2.0-rig',
    endpoint: rpc + '/',
    observedAt,
    qualifiedOperations: ['fee', 'nonce', 'broadcast', 'confirmation'],
  };
  const stewardClaim = 'did:demos:agent:' + steward.hex;
  const unsignedRail = rigRail(stewardClaim, Math.floor(observedAt / 1000));
  const body = {
    kind: 'rig',
    version: 4,
    chain: { chainId: signatureChainId, genesisHash, genesisDataHash },
    signatureChainId,
    signatureDomainActivationHeight,
    blockTwoHash,
    rpcOrigins: [rpc],
    sellerOrigins: [seller],
    directoryOrigins: [directory],
    policyOrigins: [policy],
    enrollmentAttestationKey: enrollment.b64,
    deployerPublicKey: deployer.hex,
    deployment: {
      schema: 'dacs-testnet-deployment/v1',
      payload,
      signature: edSign(deployer.privateKey, 'dacs-testnet-deployment:v1\n' + canonicalize(payload)),
    },
    railRecord: {
      stewardPublicKey: steward.b64,
      stewardClaim,
      railRegistryVersion: 1,
      production: false,
      rail: {
        ...unsignedRail,
        signature: { signer: stewardClaim, ...edSign(steward.privateKey, 'dacs-rail:v1:' + contentHash(unsignedRail)) },
      },
    },
  };
  const signature = edSign(operator.privateKey, 'dacs-rig-profile:v4\n' + canonicalize(body));
  const bytes = Buffer.from(canonicalize({ ...body, signature }));
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-client-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.json');
  await writeFile(path, bytes, { mode: 0o600 });
  return {
    path,
    operatorKey: operator.b64,
    enrollmentKey: enrollment.b64,
    enrollmentPrivateKey: enrollment.privateKey,
    hash: sha256Hex(bytes),
    rpc,
    seller,
    directory,
    genesisHash,
    genesisDataHash,
    signatureChainId,
    signatureDomainActivationHeight,
    commit,
    artifactSha256,
    reportedVersion: '0.2.0-rig',
    blockTwoHash,
  };
}

// A node's getNetworkInfo answer with the fork active for `chainId` from block `activationHeight` on.
const activeInfo = (chainId, activationHeight) => ({ chainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } } });

async function withOperator(key, fn) {
  const previous = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = key;
  try { return await fn(); }
  finally {
    if (previous === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
    else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = previous;
  }
}

test('an earlier retained payment and a committed consumer use their own heights under the selected profile', async t => {
  const rig = await makeRigFixture(t, { signatureDomainActivationHeight: 500 });
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async profile => {
    const { address: from, signHex } = createEphemeralWallet(), pins = profile.record;
    const target = '0x' + '1'.repeat(64), other = '0x' + '2'.repeat(64);
    const prefix = signatureDomainPrefix(rig.signatureChainId);
    const payment = (to, reference_block, form) => signedTransaction({
      ...nativePaymentContent({ from, to, amount: '1', nonce: 1, timestamp: 1_793_102_400_000 }),
      ...(reference_block === undefined ? {} : { reference_block }),
    }, signHex, form);
    const before = payment(target, 499, ''), at = payment(other, 500, prefix);
    const info = activeInfo(rig.signatureChainId, 500);
    async function check({ held = before, consumer = at, height = 500, network = info, kept = false,
      binding = pins, committed = true, original = true, conflict = false } = {}) {
      const { hash } = consumer;
      const row = { stage: 'failed', hash: held.hash, nonce: 1, networkBinding: binding, signedTransaction: held,
        failure: { supersededByHash: hash } };
      const rows = new Map([['devnet/native-transfer/' + held.hash, row]]);
      if (kept) rows.set('devnet/native-transfer/' + hash, { hash, networkBinding: pins, signedTransaction: consumer });
      const answers = {
        getNetworkInfo: network,
        getTransactionStatus: { state: 'included', blockNumber: height,
          ...(committed ? { resultCommittedInBlock: height + 1, checkedThroughBlock: height + 1 } : {}) },
        getTxByHash: { ...consumer, status: 'confirmed', blockNumber: height },
        getBlockByNumber: { number: height, status: 'confirmed', content: { ordered_transactions: conflict ? [hash, held.hash] : [hash] } },
      };
      const source = { pins, journal: rows, readRpc: async (_, { params: [{ message }] }) => ({ result: 200, response: answers[message] }) };
      const coords = { from, expectedNonce: 1, reportedTxHash: held.hash, target, amountOs: '1' };
      return isNonPayingConsumer(source, coords, hash, original ? { original: row } : undefined);
    }
    for (const kept of [false, true]) {
      assert.equal(await check({ kept }), true);
      const early = payment(target, 499, prefix);
      assert.equal(await check({ held: early, kept }), true);
      assert.equal(await check({ held: early, kept, original: false }), true);
      assert.equal(await check({ held: { ...early, signature: at.signature }, kept }), false);
      for (const [label, change] of Object.entries({
        'different chain id': { network: activeInfo(rig.signatureChainId + 1, 500) },
        'different activation': { network: activeInfo(rig.signatureChainId, 501) },
        'unknown activation': { network: activeInfo(rig.signatureChainId, undefined) },
        'another wallet profile': { binding: { ...pins, pinVersion: 'other' } },
        'no signed reference': { held: payment(target, undefined, '') },
        'reference outside the signature': { held: { ...before, content: { ...before.content, reference_block: 498 } } },
        'bare at activation': { held: payment(target, 500, '') },
        'reversed forms': { held: payment(target, 500, prefix), consumer: payment(other, 499, ''), height: 499 },
        'missing result': { committed: false },
        'original also listed': { conflict: true },
        'no independent window check': { original: false },
      })) assert.equal(await check({ ...change, kept }), false, label);
    }
  }, quiet));
});

test('a failed payment checks the retained signature and its named consumer after its own readback', async t => {
  const rig = await makeRigFixture(t, { signatureDomainActivationHeight: 500 });
  const { address: from, signHex } = createEphemeralWallet();
  const target = '0x' + '1'.repeat(64), other = '0x' + '2'.repeat(64);
  const payment = (to, reference_block, prefix) => signedTransaction({
    ...nativePaymentContent({ from, to, amount: '1', nonce: 1, timestamp: 1_793_102_400_000 }),
    reference_block,
  }, signHex, prefix);
  const held = payment(target, 498, ''), consumer = payment(other, 500, signatureDomainPrefix(rig.signatureChainId));
  const { hash } = held, key = 'devnet/native-transfer/' + hash;
  const answers = {
    getNetworkInfo: activeInfo(rig.signatureChainId, 500),
    getTransactionStatus: { state: 'included', blockNumber: 500, resultCommittedInBlock: 501, checkedThroughBlock: 501 },
    getTxByHash: { ...consumer, status: 'confirmed', blockNumber: 500 },
    getBlockByNumber: { number: 500, status: 'confirmed', content: { ordered_transactions: [consumer.hash] } },
  };
  async function check({ kept = true, resolved = true, original = held, missing = false, unreadable = false } = {}) {
    const pins = networkIdentityRecord(), { network } = pins;
    const operation = { id: 'TEST', status: 'payment_uncertain',
      terms: { network, buyer: { wallet: from }, seller: { payee: target }, price: { amountOs: '1' } } };
    const coords = { from, expectedNonce: 1, nonceFence: 0, reportedTxHash: hash, target, amountOs: '1', network,
      payload: { content: held.content }, payloadHash: hash,
      observation: { txHash: hash, txStatus: 'failed', txNonce: 1, slotConsumed: false } };
    const rows = new Map();
    if (kept) rows.set('devnet/native-transfer/' + consumer.hash, { stage: 'observed', nonce: 1,
      hash: consumer.hash, networkBinding: pins, signedTransaction: consumer });
    const source = {
      pins, journal: {
        get(name) { if (unreadable) throw new Error('unreadable intent'); return rows.get(name); },
        entries: () => [...rows],
      },
      binding: async request => {
        assert.deepEqual(request, { phase: 'readback', address: from, hash, failedNonceFence: 0 });
        const block = { number: 499, hash: 'a'.repeat(64) };
        if (!missing) rows.set(key, { stage: 'failed', hash, nonce: 1, networkBinding: pins, signedTransaction: original,
          failure: { supersededByHash: consumer.hash, blockNumber: 500 },
          closing: { build: '1.0.0-rc.33', block, failure: { blockNumber: 499, blockHash: block.hash, nonceFence: 0, usedByFailure: false } } });
        return { disposition: 'failed', hash, resolved, neverExecuted: true, consumedByHash: consumer.hash };
      },
      readRpc: async (_, { params: [{ message }] }) => ({ result: 200, response: answers[message] }),
    };
    let proof;
    const result = await readPaymentForCancel(operation, coords, {
      coordinates: new Map([[operation.id, coords]]), namedElsewhere: new Map(), assertBoundDomain() {},
      verifySettlement: async () => ({ operation, verification: { outcome: 'execution_failed' } }),
      protocol: { async nativePaymentFailed(op, saved, why) {
        proof = await readFailedPaymentEnd(source, from, saved, why);
        return proof && unissuedAfterPaymentEnd(source, op, saved, proof);
      } },
    });
    return { result, proof };
  }

  const unpinned = await check();
  assert.equal(unpinned.proof, null);
  assert.equal(unpinned.result.held, true);
  assert.match(unpinned.result.message, /missing a pinned signature chain id/);
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    assert.equal((await check()).proof.provenConsumer, consumer.hash);
    const ended = await check({ kept: false });
    assert.equal(ended.proof.provenConsumer, consumer.hash);
    assert.ok(ended.result.ended);
    for (const change of [{ resolved: false }, { missing: true }, { unreadable: true },
      { original: { ...held, signature: consumer.signature } }]) {
      const { result, proof } = await check(change);
      assert.equal(proof, null);
      assert.equal(result.held, true);
    }
  }, quiet));
});

test('a failed payment retry with its own proof and no named consumer needs only its hash readback', async () => {
  const hash = 'b'.repeat(64), address = '0x' + '1'.repeat(64);
  const proof = { disposition: 'failed', hash, resolved: true, usedByFailure: true };
  const source = { async binding(request) {
    assert.deepEqual(request, { phase: 'readback', address, hash, failedNonceFence: 4 });
    return proof;
  } };
  assert.equal(await readFailedPaymentEnd(source, address, { reportedTxHash: hash, nonceFence: 4 }), proof);
});

test('a retained bare CREATE reaches readback after activation and an incomplete window keeps it held', async t => {
  const rig = await makeRigFixture(t, { signatureDomainActivationHeight: 500 });
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async ({ record: pins }) => {
    const { address: owner, signHex } = createEphemeralWallet();
    const plan = { owner, nonce: 1, logicalAddress: 'agreement', nativeAddress: 'storage', artifact: { record: 1 } };
    const metadata = { artifactKind: 'Agreement', logicalAddress: plan.logicalAddress, networkBinding: pins };
    const signed = signedTransaction({
      type: 'storageProgram', from: owner, network: pins.network, chainIdentity: pins.chainIdentity,
      data: ['storageProgram', { metadata, data: plan.artifact, storageAddress: plan.nativeAddress }],
      nonce: 1, reference_block: 499,
    }, signHex);
    const { hash } = signed, binding = { ...pins, connectionId: 'TEST' };
    const intent = { hash, nonce: 1, stage: 'broadcast-started', networkBinding: binding, signedTransaction: signed };
    const journal = new Map([['devnet/native-transfer/' + hash, intent]]);
    const reads = [];
    const source = {
      pins, journal, observeBinding: async () => binding, rpc: () => assert.fail('no send'),
      readRpc: async () => ({ result: 200, extra: '', require_reply: false, response: activeInfo(rig.signatureChainId, 500) }),
      binding: async request => {
        reads.push([request.phase, request.hash]);
        return { hash, nonce: 1, disposition: 'failed', resolved: true, neverExecuted: true };
      },
    };
    const config = { source, plan: { ...plan, authorizedTransaction: signed, authorizationMessage: hash }, journal,
      records: [], request: { matches: () => true }, walletKey: 'anchor', namesAddress: () => false };
    const close = (number, build) => journal.set('devnet/native-transfer/' + hash, {
      ...intent, stage: 'failed', closing: { build, block: { number, hash: 'a'.repeat(64) } }, failure: { blockNumber: number, nonceFence: 0 },
    });
    for (const [number, build] of [[499, '1.0.0-rc.33'], [9999, 'unknown']]) {
      close(number, build);
      await assert.rejects(retireSignedCreate(config), { code: 'agreement_handoff_issued' });
    }
    assert.deepEqual(reads, [['readback', hash], ['readback', hash]]);
    const expected = { reason: 'signed-create-ended', proof: { hash, nonce: 1, neverExecuted: true } };
    close(lastRunBlock(499), '1.0.0-rc.33');
    assert.deepEqual((await retireSignedCreate(config)).retirement, expected);

    const pinned = signedTransaction(signed.content, signHex, signatureDomainPrefix(rig.signatureChainId));
    const key = 'devnet/native-transfer/' + pinned.hash;
    journal.set(key, { ...journal.get(key), signedTransaction: pinned });
    const pinnedConfig = { ...config, plan: { ...config.plan, authorizedTransaction: pinned } };
    assert.deepEqual((await retireSignedCreate(pinnedConfig)).retirement, expected);
    assert.deepEqual(reads.slice(2), [['readback', hash], ['readback', pinned.hash]]);
  }, quiet));
});

test('network-selection resolves per call and overlapping async client reads stay isolated', async t => {
  const net = await import('../../packages/dacs-client/src/util/network-selection.mjs');
  const rigA = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53571', seller: 'http://127.0.0.1:8771', directory: 'http://127.0.0.1:8781', signatureChainId: 21 });
  const rigB = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53572', seller: 'http://127.0.0.1:8772', directory: 'http://127.0.0.1:8782', signatureChainId: 22 });

  assert.equal(net.activeRig(), undefined);
  assert.equal(net.networkIdentityRecord(), wire.TP1_APPROVED_IDENTITY_RECORD);

  let releaseA;
  const gateA = new Promise(resolve => { releaseA = resolve; });
  let enteredA;
  const waitEnteredA = new Promise(resolve => { enteredA = resolve; });

  const owner = {
    currentLocal: () => ({ endpoint: rigA.rpc + '/', transportAuthority: 'rig', connectionId: 'c-shared' }),
    getContext: () => ({ network: 'demos-testnet', endpoint: rigA.rpc + '/', transportAuthority: 'rig', connectionId: 'c-shared' }),
    fetchImpl: async () => { throw new Error('unused'); },
  };
  const otherNetwork = { code: 'network_profile_mismatch' };
  // What a signature covers under the node answer that names the profile's own domain; the other profile's answer is refused.
  const infoOf = rig => activeInfo(rig.signatureChainId, rig.signatureDomainActivationHeight);
  const signedUnder = (own, other) => {
    assert.throws(() => signatureDomainFromNetworkInfo(infoOf(other)), { code: 'signature_domain_malformed' });
    return transactionSignatureMessage(signatureDomainFromNetworkInfo(infoOf(own)), 'ab'.repeat(32));
  };
  // An observer refuses under every network but its own, before it reads anything.
  const refusesHere = async observer => {
    assert.throws(() => observer.provenance(), otherNetwork);
    await assert.rejects(observer.observe({}), otherNetwork);
    await assert.rejects(observer.readNodeInfo('getNetworkInfo'), otherNetwork);
  };
  const publicObserver = createNodeObserver({ owner });
  let observerA;

  // Run rigA scope and rigB scope overlapping asynchronously.
  const previousEnv = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  t.after(() => {
    if (previousEnv === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
    else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = previousEnv;
  });

  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = rigA.operatorKey;
  const promiseA = withRigProfile(rigA.path, async profileA => {
    observerA = createNodeObserver({ owner });
    await refusesHere(publicObserver);
    const before = {
      hash: net.activeRig()?.hash,
      recordId: net.networkIdentityRecord().recordId,
      prov: observerA.provenance(),
      policy: approvedSourcePolicy().reviewedBlockTwoHash,
      txMsg: signedUnder(rigA, rigB),
    };
    enteredA();
    await gateA;
    const after = {
      hash: net.activeRig()?.hash,
      recordId: net.networkIdentityRecord().recordId,
      prov: observerA.provenance(),
      policy: approvedSourcePolicy().reviewedBlockTwoHash,
      txMsg: signedUnder(rigA, rigB),
    };
    assert.deepEqual(before, after);
    assert.equal(after.hash, profileA.hash);
    assert.equal(after.prov, `dacs-node-observer:rig/${profileA.hash}:c-shared`);
    assert.equal(after.policy, rigA.blockTwoHash);
    assert.equal(after.txMsg, `demos-tx:v1:21:${'ab'.repeat(32)}`);
    return after;
  }, quiet);

  await waitEnteredA;
  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = rigB.operatorKey;
  const resultB = await withRigProfile(rigB.path, async profileB => {
    const seen = {
      hash: net.activeRig()?.hash,
      recordId: net.networkIdentityRecord().recordId,
      prov: createNodeObserver({ owner }).provenance(),
      policy: approvedSourcePolicy().reviewedBlockTwoHash,
      txMsg: signedUnder(rigB, rigA),
    };
    await refusesHere(observerA);
    releaseA();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(net.activeRig()?.hash, profileB.hash);
    assert.equal(seen.prov, `dacs-node-observer:rig/${profileB.hash}:c-shared`);
    assert.equal(seen.policy, rigB.blockTwoHash);
    assert.equal(seen.txMsg, `demos-tx:v1:22:${'ab'.repeat(32)}`);
    return seen;
  }, quiet);

  const resultA = await promiseA;
  assert.notEqual(resultA.hash, resultB.hash);
  assert.equal(net.activeRig(), undefined);
  await refusesHere(observerA);
  assert.equal(publicObserver.provenance(), `dacs-node-observer:${wire.TP1_APPROVED_IDENTITY_RECORD.recordId}:c-shared`);
});

test('bidirectional isolation across enrollment, approved pins, chain-identity-read, directory, and read-only verifier', async t => {
  const rig = await makeRigFixture(t, {
    rpc: 'http://127.0.0.1:53573',
    seller: 'http://127.0.0.1:8773',
    directory: 'http://127.0.0.1:8783',
  });
  const otherKey = keyPair().b64;

  // Outside rig: private enrollment pin and rig approvedPins refused.
  assert.throws(() => parseTrustedNodePin({ chainIdentity: rig.genesisHash, publicKey: rig.enrollmentKey }), { code: 'enrollment_unverified' });
  assert.doesNotThrow(() => parseTrustedNodePin({ chainIdentity: TP1_APPROVED_CHAIN_IDENTITY, publicKey: otherKey }));

  // Outside rig: rigGenesisProjection is refused (returns undefined).
  const projReply = { result: 200, response: { number: 0, hash: rig.genesisHash }, require_reply: false, extra: '' };
  assert.equal(rigGenesisProjection(0, projReply), undefined);

  // A binder constructed outside a rig scope with a public HTTPS endpoint cannot bind inside a rig scope.
  const prebuiltPublicBinder = createDemosNetworkBinder({
    expected: {
      network: 'demos-testnet',
      chainIdentity: rig.genesisHash,
      pinVersion: 'rig/' + rig.hash,
      endpoint: 'https://node2.demos.sh/',
      transportAuthority: 'tls',
    },
    now: () => 1_750_000_000_000,
    reader: {
      getContext: async () => ({ network: 'demos-testnet', endpoint: 'https://node2.demos.sh/', transportAuthority: 'tls', connectionId: 'pub-c1' }),
      getChainIdentity: async () => { throw new Error('should not query public node inside rig'); },
      getBlockByNumber: async () => { throw new Error('should not query public node inside rig'); },
    },
  });

  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async profile => {
    await assert.rejects(prebuiltPublicBinder.bind(), { code: 'transport_mismatch' });
    // Inside rig: rigGenesisProjection works for numeric 0 only, and binder verifies live rig identity.
    assert.deepEqual(rigGenesisProjection(0, projReply), { number: 0, hash: rig.genesisHash });
    assert.equal(rigGenesisProjection(1, projReply), undefined);
    const makeRigBinder = (chainIdOverride = rig.signatureChainId) => createDemosNetworkBinder({
      expected: {
        network: 'demos-testnet',
        chainIdentity: rig.genesisHash,
        pinVersion: profile.record.pinVersion,
        endpoint: rig.rpc + '/',
        transportAuthority: 'rig',
      },
      now: () => 1_750_000_000_000,
      reader: {
        getContext: async () => ({ network: 'demos-testnet', endpoint: rig.rpc + '/', transportAuthority: 'rig', connectionId: 'c1' }),
        getChainIdentity: async () => ({
          value: { result: 200, response: { chainId: chainIdOverride, genesisHash: rig.genesisHash, genesisDataHash: rig.genesisDataHash }, require_reply: false, extra: '' },
          context: { network: 'demos-testnet', endpoint: rig.rpc + '/', transportAuthority: 'rig', connectionId: 'c1' },
          observedAt: 1_750_000_000_000,
          fromCache: false,
          redirected: false,
        }),
        getBlockByNumber: async () => ({
          value: projReply,
          context: { network: 'demos-testnet', endpoint: rig.rpc + '/', transportAuthority: 'rig', connectionId: 'c1' },
          observedAt: 1_750_000_000_000,
          fromCache: false,
          redirected: false,
        }),
      },
    });
    assert.equal((await makeRigBinder().bind()).chainIdentity, rig.genesisHash);
    await assert.rejects(makeRigBinder(rig.signatureChainId + 1).bind(), { code: 'identity_mismatch' });

    // A chain reader aimed at a public RPC is refused inside a rig scope even if built beforehand.
    const publicChain = createDemosChainReader({
      rpcUrl: 'https://node2.demos.sh/',
      network: 'testnet',
      fetchImpl: async () => { throw new Error('should not fetch public RPC inside rig'); },
    });
    await assert.rejects(publicChain.getAddressNonce('0x' + 'ab'.repeat(32)), { kind: 'invalid' });
    await assert.rejects(publicChain.readStorageProgram('stor-' + 'a'.repeat(40)), { kind: 'invalid' });

    // Enrollment pin: TP-1 pin refused; wrong attestation key refused; matching rig key + genesis accepted.
    assert.throws(() => parseTrustedNodePin({ chainIdentity: TP1_APPROVED_CHAIN_IDENTITY, publicKey: rig.enrollmentKey }), { code: 'enrollment_unverified' });
    assert.throws(() => parseTrustedNodePin({ chainIdentity: rig.genesisHash, publicKey: otherKey }), { code: 'enrollment_unverified' });
    assert.equal(parseTrustedNodePin({ chainIdentity: rig.genesisHash, publicKey: rig.enrollmentKey }).chainIdentity, rig.genesisHash);

    // openBuyerEnrollment refuses public https and unlisted private inside rig.
    await assert.rejects(openBuyerEnrollment({
      endpoint: 'https://node2.demos.sh/',
      transportAuthority: 'buyer-host',
      claim: 'did:demos:agent:' + '11'.repeat(32),
      listingPin: { listingId: 'l1', version: 1, contentHash: '22'.repeat(32) },
      trustedNode: { chainIdentity: rig.genesisHash, publicKey: rig.enrollmentKey },
    }), { code: 'transport_mismatch' });
    await assert.rejects(openBuyerEnrollment({
      endpoint: 'http://127.0.0.1:59999/',
      transportAuthority: 'buyer-host',
      claim: 'did:demos:agent:' + '11'.repeat(32),
      listingPin: { listingId: 'l1', version: 1, contentHash: '22'.repeat(32) },
      trustedNode: { chainIdentity: rig.genesisHash, publicKey: rig.enrollmentKey },
    }), { code: 'transport_mismatch' });

    // approvedPins accepts rig digest and refuses TP-1 digest inside rig.
    assert.throws(() => approvedPins({
      recordDigest: wire.TP1_APPROVED_IDENTITY_RECORD_DIGESTS[0],
      profile: { chainIdentity: TP1_APPROVED_CHAIN_IDENTITY, pinVersion: wire.TP1_APPROVED_IDENTITY_RECORD.pinVersion },
      local: { endpoint: 'https://node2.demos.sh/', transportAuthority: 'tls' },
    }), { code: 'admission_required' });
    const pins = approvedPins({
      recordDigest: profile.recordDigest,
      profile: { chainIdentity: rig.genesisHash, pinVersion: profile.record.pinVersion },
      local: { endpoint: rig.rpc + '/', transportAuthority: 'rig' },
    });
    assert.equal(pins.chainIdentity, rig.genesisHash);

    // chainIdentityRead verifies private chain + getNetworkInfo build and signature domain.
    const readGood = chainIdentityRead({
      context: async () => ({ network: 'demos-testnet', endpoint: rig.rpc + '/', transportAuthority: 'rig', connectionId: 'c1' }),
      now: () => 1_750_000_000_000,
      post: async body => {
        const msg = body.params[0].message;
        if (msg === 'getChainIdentity') {
          return { result: 200, response: { chainId: rig.signatureChainId, genesisHash: rig.genesisHash, genesisDataHash: rig.genesisDataHash }, require_reply: false, extra: '' };
        }
        return {
          result: 200,
          response: {
            chainId: rig.signatureChainId,
            forks: { signatureDomain: { activated: true, activationHeight: rig.signatureDomainActivationHeight } },
            nodeVersion: { version: rig.reportedVersion, commit: rig.commit, dirty: false, artifactSha256: rig.artifactSha256 },
          },
          require_reply: false,
          extra: null,
        };
      },
    });
    const receipt = await readGood({ cache: 'no-store', redirect: 'error' });
    assert.equal(receipt.value.response.genesisHash, rig.genesisHash);

    // Wrong build commit refused inside rig.
    const readBadBuild = chainIdentityRead({
      context: async () => ({ network: 'demos-testnet', endpoint: rig.rpc + '/', transportAuthority: 'rig', connectionId: 'c1' }),
      now: () => 1_750_000_000_000,
      post: async body => {
        if (body.params[0].message === 'getChainIdentity') {
          return { result: 200, response: { chainId: rig.signatureChainId, genesisHash: rig.genesisHash, genesisDataHash: rig.genesisDataHash }, require_reply: false, extra: '' };
        }
        return {
          result: 200,
          response: {
            chainId: rig.signatureChainId,
            forks: { signatureDomain: { activated: true, activationHeight: rig.signatureDomainActivationHeight } },
            nodeVersion: { version: rig.reportedVersion, commit: '0'.repeat(40), dirty: false },
          },
          require_reply: false,
          extra: null,
        };
      },
    });
    await assert.rejects(readBadBuild({ cache: 'no-store', redirect: 'error' }), { code: 'identity_mismatch' });

    // Directory client refuses public and unlisted private origins inside rig.
    assert.throws(() => createDirectoryClient({ origin: 'https://directory.example.com' }), /directory origin not in rig profile/);
    assert.throws(() => createDirectoryClient({ origin: 'http://127.0.0.1:9999' }), /directory origin not in rig profile/);
    const dirClient = createDirectoryClient({ origin: rig.directory, fetchImpl: async () => new Response(JSON.stringify({ listings: [] }), { status: 200 }) });

    // Read-only listing verifier refuses public rpcUrl or TP-1 pinnedIdentity inside rig.
    const badVerifier = createReadOnlyListingVerifier({
      directoryOrigin: rig.directory,
      rpcUrl: 'https://node2.demos.sh/',
      network: 'testnet',
      pinnedIdentity: TP1_APPROVED_CHAIN_IDENTITY,
      directoryFetchImpl: async () => { throw new Error('should not fetch'); },
      chainFetchImpl: async () => { throw new Error('should not fetch'); },
    });
    await assert.rejects(badVerifier.verify({
      listingId: 'example-listing',
      version: 1,
      seller: 'did:demos:agent:' + '11'.repeat(32),
    }), { code: 'listing_read_unavailable', reason: 'listing_chain_identity_mismatch' });

    // Keep dirClient to verify scope change outside below.
    return dirClient;
  }, quiet)).then(async dirClient => {
    // Calling a rig-constructed directory client outside its scope fails!
    await assert.rejects(dirClient.findSummary({
      listingId: 'example-listing',
      version: 1,
      seller: 'did:demos:agent:' + '11'.repeat(32),
    }), error => error?.cause?.message === 'directory profile changed' || error?.message === 'directory profile changed');
  });
});

const ENROLLED_BUYER = 'did:demos:agent:' + 'b7'.repeat(32);

/**
 * A node at the profile's https root, which the public network accepts too. It answers every read as the chain of the caller's network and
 * signs enrollments with the profile's attestation key. `sent` lists each request; `node.hold`, when set, delays the enrollment reply.
 */
function enrollmentNodeFor(t, rig) {
  const node = { sent: [], hold: null };
  const reply = async (_url, init) => {
    const { message, data } = JSON.parse(init.body).params[0], { chainIdentity, pinVersion } = networkIdentityRecord();
    node.sent.push(message);
    const ok = response => jsonReply({ result: 200, response, require_reply: false, extra: '' });
    if (message === 'getChainIdentity') return ok({ chainId: rig.signatureChainId, genesisHash: rig.genesisHash, genesisDataHash: rig.genesisDataHash });
    if (message === 'getNetworkInfo') {
      return ok({ chainId: rig.signatureChainId, forks: { signatureDomain: { activated: true, activationHeight: rig.signatureDomainActivationHeight } },
        nodeVersion: { version: rig.reportedVersion, commit: rig.commit, dirty: false, artifactSha256: rig.artifactSha256 } });
    }
    if (message === 'getBlockByNumber') {
      const { blockNumber } = data;
      if (blockNumber === 0) return ok(chainIdentity === rig.genesisHash ? { number: 0, hash: chainIdentity } : { number: 0, status: 'confirmed', hash: chainIdentity, content: {} });
      return ok({ number: blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { previousHash: chainIdentity } });
    }
    await node.hold?.();
    const { sellerClaim, participantClaim, listingPin, nonce } = data, request = { sellerClaim, participantClaim, listingPin, nonce }, entry = entryFor(participantClaim);
    const unsigned = unsignedResponse({ request, observedBlock: { height: 120345, blockHash: 'b'.repeat(64) } }, [{ ...entry, profile: { ...entry.profile, chainIdentity, pinVersion } }]);
    return jsonReply(successEnvelope(signResponse({ ...unsigned, chainIdentity }, { privateKey: rig.enrollmentPrivateKey })));
  };
  node.open = () => {
    const reader = openVerifiedEnrollmentReader({ endpoint: rig.rpc + '/', transportAuthority: 'TEST-enrollment', fetchImpl: reply, claim: 'did:demos:agent:' + '5e'.repeat(32),
      listingPin: { listingId: 'l1', version: 1, contentHash: 'c4'.repeat(32) }, trustedNode: { chainIdentity: networkIdentityRecord().chainIdentity, publicKey: rig.enrollmentKey } });
    t.after(() => reader.close());
    return reader;
  };
  // The reader answers under the active network: one entry of that network's chain.
  node.readsHere = async reader => {
    const entries = await reader.entriesFor(ENROLLED_BUYER);
    assert.deepEqual(entries.map(({ profile }) => profile.chainIdentity), [networkIdentityRecord().chainIdentity]);
  };
  node.refusesHere = async (reader, label) => {
    const before = node.sent.length;
    await assert.rejects(reader.entriesFor(ENROLLED_BUYER), error => error instanceof OperationError && error.code === 'network_profile_mismatch', label);
    assert.equal(node.sent.length, before, `${label}: no request is sent`);
  };
  return node;
}

test('an enrollment reader answers under the network it was opened with and refuses under the other one before any request', async t => {
  const rig = await makeRigFixture(t, { rpc: 'https://127.0.0.1:53578' }), node = enrollmentNodeFor(t, rig);
  const publicReader = node.open();
  await node.readsHere(publicReader);
  let rigReader;
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    await node.refusesHere(publicReader, 'opened on the public testnet, called under the profile');
    rigReader = node.open();
    await node.readsHere(rigReader);
  }, quiet));
  await node.refusesHere(rigReader, 'opened under the profile, called on the public testnet');
  await node.readsHere(publicReader);
  // A closed reader still says that it is closed.
  rigReader.close();
  await assert.rejects(rigReader.entriesFor(ENROLLED_BUYER), { code: 'enrollment_connection_changed' });
});

test('an enrollment read that waits for an earlier one refuses before any request when the network is another one at its turn', async t => {
  const rig = await makeRigFixture(t, { rpc: 'https://127.0.0.1:53579' }), node = enrollmentNodeFor(t, rig);
  // Starts one read that stays active and one that waits, switches the selection the reader sees to `other`, then ends the active read.
  const switchesWhileWaiting = async (reader, other, label) => {
    const caller = new AbortController();
    let entered;
    const active = new Promise(resolve => { entered = resolve; });
    node.hold = () => { entered(); return new Promise(() => {}); };
    const first = reader.entriesFor(ENROLLED_BUYER, { signal: caller.signal });
    await active;
    const waiting = reader.entriesFor(ENROLLED_BUYER), sent = node.sent.length;
    const selection = t.mock.method(rigScope, 'getStore', () => other);
    try {
      caller.abort(new Error('TEST the caller left'));
      await assert.rejects(first, { code: 'enrollment_unavailable' }, label);
      await assert.rejects(waiting, { code: 'network_profile_mismatch' }, label);
      assert.equal(node.sent.length, sent, `${label}: no request is sent`);
    } finally {
      selection.mock.restore();
      node.hold = null;
    }
    await node.readsHere(reader);
  };
  const publicReader = node.open();
  await withOperator(rig.operatorKey, async () => {
    const selected = await withRigProfile(rig.path, async () => {
      await switchesWhileWaiting(node.open(), undefined, 'from the profile to the public testnet');
      return wire.selectedRig();
    }, quiet);
    await switchesWhileWaiting(publicReader, selected, 'from the public testnet to the profile');
    // The selection changes inside the active read: its second chain read refuses with the same code.
    let selection;
    node.hold = () => { selection = t.mock.method(rigScope, 'getStore', () => selected); };
    await assert.rejects(publicReader.entriesFor(ENROLLED_BUYER), { code: 'network_profile_mismatch' }).finally(() => selection.mock.restore());
    // A call made under the other network refuses at once, although an earlier read is still active.
    let entered;
    const active = new Promise(resolve => { entered = resolve; });
    node.hold = () => { entered(); return new Promise(() => {}); };
    const first = publicReader.entriesFor(ENROLLED_BUYER);
    await active;
    await withRigProfile(rig.path, () => node.refusesHere(publicReader, 'called under the profile while a read is active'), quiet);
    publicReader.close();
    await assert.rejects(first, { code: 'enrollment_connection_changed' });
  });
});

test('seller connector and seller-http enforce exact rig origins, allow listed HTTP loopback, and refuse redirect, trailing dot, port, userinfo, and uppercase', async t => {
  // Start a local loopback HTTP server returning 302 redirect on /dacs/v1/context and 200 on discovery.
  const server = http.createServer((req, res) => {
    if (req.url === wire.DACS_SELLER_HTTP_PATHS.state) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(302, { location: 'http://127.0.0.1:9999/other' });
    res.end('redirected');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const sellerOrigin = `http://127.0.0.1:${port}`;
  const rig = await makeRigFixture(t, { seller: sellerOrigin });

  // Outside rig: seller-http and connector refuse private loopback HTTP origin.
  assert.throws(() => createSellerHttpsClient({ publicEndpoint: sellerOrigin }), TypeError);
  const connector = createSellerHttpsConnector();
  await assert.rejects(connector.send({
    origin: sellerOrigin,
    path: wire.DACS_SELLER_HTTP_PATHS.state,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: new Uint8Array(Buffer.from('{}')),
    deadlineMs: 5000,
    maxResponseBytes: 4096,
    maxResponseHeaderBytes: 4096,
  }), { code: 'seller_https_failed', causeCode: 'address' });

  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    // Exact listed HTTP loopback origin connects without DNS and reads body.
    const ok = await connector.send({
      origin: sellerOrigin,
      path: wire.DACS_SELLER_HTTP_PATHS.state,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array(Buffer.from('{}')),
      deadlineMs: 5000,
      maxResponseBytes: 4096,
      maxResponseHeaderBytes: 4096,
    });
    assert.equal(ok.status, 200);
    assert.equal(Buffer.from(ok.body).toString('utf8'), '{"ok":true}');

    // Redirect is never followed: returns 302 with empty body.
    const redir = await connector.send({
      origin: sellerOrigin,
      path: wire.DACS_SELLER_HTTP_PATHS.context,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array(Buffer.from('{}')),
      deadlineMs: 5000,
      maxResponseBytes: 4096,
      maxResponseHeaderBytes: 4096,
    });
    assert.equal(redir.status, 302);
    assert.equal(redir.body.byteLength, 0);

    // Trailing dot, other port, userinfo, uppercase, prefix, public HTTPS all refused.
    for (const bad of [
      `http://127.0.0.1.:${port}`,
      `http://127.0.0.1:${port + 1}`,
      `http://user@127.0.0.1:${port}`,
      `HTTP://127.0.0.1:${port}`,
      `${sellerOrigin}/`,
      'https://seller.example.com',
    ]) {
      assert.throws(() => createSellerHttpsClient({ publicEndpoint: bad }), TypeError, bad);
      await assert.rejects(connector.send({
        origin: bad,
        path: wire.DACS_SELLER_HTTP_PATHS.state,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: new Uint8Array(Buffer.from('{}')),
        deadlineMs: 5000,
        maxResponseBytes: 4096,
        maxResponseHeaderBytes: 4096,
      }), { code: 'seller_https_failed', causeCode: 'address' }, bad);
    }
  }, quiet));
});

test('chain reader and node-address-balance accept null and empty string extra on nonce/balance and refuse malformed extra under rig', async t => {
  const rig = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53574' });
  const addr = '0x' + 'ab'.repeat(32);


  // Outside rig: getAddressNonce accepts both extra: null and extra: '' (and preserves public behavior).
  for (const extra of [null, '']) {
    const reader = createDemosChainReader({
      rpcUrl: 'https://node2.demos.sh/',
      network: 'testnet',
      fetchImpl: async () => jsonReply({ result: 200, response: 4, require_reply: false, extra }),
    });
    assert.equal(await reader.getAddressNonce(addr), 4);
  }

  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    // Inside rig: extra: null and extra: '' accepted; unexpected extra refused.
    for (const extra of [null, '']) {
      const reader = createDemosChainReader({
        rpcUrl: rig.rpc,
        network: 'testnet',
        fetchImpl: async () => jsonReply({ result: 200, response: 9, require_reply: false, extra }),
      });
      assert.equal(await reader.getAddressNonce(addr), 9);
    }
    const badNonceReader = createDemosChainReader({
      rpcUrl: rig.rpc,
      network: 'testnet',
      fetchImpl: async () => jsonReply({ result: 200, response: 9, require_reply: false, extra: 'unexpected' }),
    });
    await assert.rejects(badNonceReader.getAddressNonce(addr), { kind: 'invalid' });

    // readNodeAddressBalance enforces rigReadReply under rig and accepts null / ''.
    const makeOwner = reply => ({
      currentLocal: () => ({ endpoint: rig.rpc + '/', transportAuthority: 'rig', connectionId: 'c1' }),
      fetchImpl: async () => jsonReply(reply),
    });
    for (const extra of [null, '']) {
      const bal = await readNodeAddressBalance({
        owner: makeOwner({ result: 200, response: { balance: '1000' }, require_reply: false, extra }),
        address: addr,
      });
      assert.equal(bal.balanceOs, '1000');
    }
    await assert.rejects(readNodeAddressBalance({
      owner: makeOwner({ result: 200, response: { balance: '1000' }, require_reply: false, extra: 'bad' }),
      address: addr,
    }), { code: 'seller_balance_malformed' });
  }, quiet));
});

test('client, seller and embedded wallet require the selected chain and activation height together', async t => {
  const rig = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53575', directory: 'http://127.0.0.1:8785', seller: 'http://127.0.0.1:8775', signatureChainId: 31 });
  const local = loadStandaloneHelpers(), hash = 'a'.repeat(64);
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async profile => {
    const { signatureChainId: id, signatureDomainActivationHeight: height } = profile;
    const info = activeInfo(id, height), expected = `demos-tx:v1:${id}:${hash}`;
    assert.equal(transactionSignatureMessage(signatureDomainFromNetworkInfo(info), hash), expected);
    assert.equal(sellerDomain.transactionSignatureMessage(sellerDomain.signatureDomainFromNetworkInfo(info), hash), expected);
    assert.equal(local.signatureDomainMessage(local.signatureDomainFromNetworkInfo(info, profile), hash), expected);
    const inactive = activeInfo(id, height);
    inactive.forks.signatureDomain.activated = false;
    for (const other of [inactive, activeInfo(id + 1, height), activeInfo(id, height + 1), activeInfo(id, undefined)]) {
      assert.throws(() => signatureDomainFromNetworkInfo(other), { code: 'signature_domain_malformed' });
      assert.throws(() => sellerDomain.signatureDomainFromNetworkInfo(other), { code: 'signature_domain_unreadable' });
      assert.equal(local.signatureDomainFromNetworkInfo(other, profile), null);
    }
  }, quiet));
});

test('commit-on-signature uses rig transaction domain only inside scope and listing verifier isolates rig evidence and rail', async t => {
  const rig = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53575', directory: 'http://127.0.0.1:8785', seller: 'http://127.0.0.1:8775', signatureChainId: 31 });
  const writer = keyPair();
  const writerClaim = 'did:demos:agent:' + writer.hex;
  const writerAddr = '0x' + writer.hex;
  const { logicalToStorageProgramName } = await import('@kynesyslabs/dacs');
  const { deriveStorageAddress } = await import('../../packages/dacs-client/src/dacs/wallet-transactions.mjs');
  const logicalAddress = 'dacs3:agreement:01JABCDEFGHJKMNPQRSTVWXYZ0';
  const programName = logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(writerAddr, programName, 1, '');
  const agreement = { agreementVersion: '1', jobId: '01JABCDEFGHJKMNPQRSTVWXYZ0', terms: { price: { amount: '1', currency: 'DEM' } } };
  const content = {
    from: writerAddr,
    from_ed25519_address: writerAddr,
    to: storageAddress,
    type: 'storageProgram',
    nonce: 1,
    amount: 0,
    data: ['storageProgram', {
      operation: 'CREATE_STORAGE_PROGRAM',
      programName,
      salt: '',
      storageAddress,
      storageLocation: 'onchain',
      acl: { mode: 'public' },
      encoding: 'json',
      metadata: {
        logicalAddress,
        artifactKind: 'Agreement',
        contentHash: contentHash(agreement),
        envelopeHash: sha256Hex(canonicalize(agreement)),
      },
      data: agreement,
    }],
  };
  const hash = sha256Hex(JSON.stringify(content));
  const bareSig = sign(null, Buffer.from(hash, 'utf8'), writer.privateKey).toString('hex');
  const rigSig = sign(null, Buffer.from(`demos-tx:v1:31:${hash}`, 'utf8'), writer.privateKey).toString('hex');
  const signedBare = { hash, content, signature: { type: 'ed25519', data: bareSig } };
  const signedRig = { hash, content, signature: { type: 'ed25519', data: rigSig } };

  // The explicitly selected bare hash accepts only the corresponding signature.
  for (const options of [undefined, {}, { domain: undefined }, Object.create({ domain: BARE_HASH_DOMAIN })]) {
    assert.throws(() => verifyAgreementCreateAuthorization(signedBare, agreement, logicalAddress, writerClaim, options), /buyer has not authorized/);
  }
  assert.doesNotThrow(() => verifyAgreementCreateAuthorization(signedBare, agreement, logicalAddress, writerClaim, { domain: BARE_HASH_DOMAIN }));
  assert.throws(() => verifyAgreementCreateAuthorization(signedRig, agreement, logicalAddress, writerClaim, { domain: BARE_HASH_DOMAIN }), /buyer has not authorized/);

  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async profile => {
    // Inside rig: the node's answer names the form; the rig-domain signature is accepted and the bare-hash one refused.
    const domain = signatureDomainFromNetworkInfo(activeInfo(profile.signatureChainId, profile.signatureDomainActivationHeight));
    assert.doesNotThrow(() => verifyAgreementCreateAuthorization(signedRig, agreement, logicalAddress, writerClaim, { domain }));
    assert.throws(() => verifyAgreementCreateAuthorization(signedBare, agreement, logicalAddress, writerClaim, { domain }), /buyer has not authorized/);
    // The profile does not supply a form: without a node answer, or with the bare-hash form, neither signature is accepted.
    for (const options of [undefined, { domain: BARE_HASH_DOMAIN }]) {
      for (const signed of [signedRig, signedBare]) {
        assert.throws(() => verifyAgreementCreateAuthorization(signed, agreement, logicalAddress, writerClaim, options), /buyer has not authorized/);
      }
    }

    // createListingVerifier stamps rig evidence fields and refuses a chain pinned to TP-1.
    const listing = {
      listingId: 'rig-l1',
      listingVersion: 1,
      seller: { identity: { presentedBy: writerClaim }, publicEndpoint: rig.seller },
    };
    const hashOfListing = contentHash(listing);
    const directory = {
      origin: rig.directory,
      evidenceMode: 'public-directory-read',
      findSummary: async () => ({
        listingId: 'rig-l1',
        version: 1,
        seller: writerClaim,
        contentHash: hashOfListing,
        status: 'active',
        catalogObservedAt: 1_750_000_000_000,
        anchor: { kind: 'storage-program', locator: 'stor-1' },
      }),
      getListingDetail: async () => listing,
    };
    const chain = {
      rpcOrigin: rig.rpc,
      network: 'testnet',
      evidenceMode: 'public-chain-read',
      pinnedIdentity: rig.genesisHash,
      networkIdentity: async () => ({ identity: rig.genesisHash }),
      readStorageProgram: async () => ({ status: 'found', owner: writerAddr, data: listing }),
    };
    const verifier = createListingVerifier({ directory, chain, now: () => 1_750_000_001_000 });
    const verdict = await verifier.verify({ listingId: 'rig-l1', version: 1, seller: writerClaim });
    assert.equal(verdict.evidence.directoryMode, 'rig-directory-read');
    assert.equal(verdict.evidence.chainNetwork, 'rig');
    assert.equal(verdict.evidence.chainMode, 'rig-chain-read');
    assert.deepEqual(verdict.evidence.networkProfile, profile.stamp);
  }, quiet));
});

test('a retained seller answer is judged in the form the node named, and a rig profile refuses a form that is not its own', async t => {
  const rig = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53578', signatureChainId: 31, signatureDomainActivationHeight: 1 });
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet(), jobId = '01JABCDEFGHJKMNPQRSTVWXYZ0';
  const fields = retainedAnswerFixture({ buyer, seller, jobId });
  const listing = { listingId: 'listing', listingVersion: 1, offering: { deliverable: { kind: 'storage-program' } }, pricing: { kind: 'fixed', price: { amount: '1', currency: 'DEM' } },
    pipeline: SUPPORTED_PIPELINE.map(kind => (kind === 'pay-dem' ? { kind, parameters: { rail: 'demos-native:DEM' } } : { kind })) };
  // The purchase whose seller signed the payment-evidence CREATE over `prefix` and its hash, which the receipt proves.
  const signedOver = prefix => {
    const protocol = { ...structuredClone(fields), listing }, signed = protocol.sellerAnswer.signedProjection, { evidence } = protocol.paymentEvidence.anchorReceipt;
    signed.signature.data = seller.signHex(prefix + signed.hash);
    const proof = JSON.parse(Buffer.from(evidence.value, 'base64url').toString('utf8'));
    evidence.value = Buffer.from(canonicalize({ ...proof, signedTransactionHash: demosSignedTransactionProofHash(signed) }), 'utf8').toString('base64url');
    return { status: 'settled_verified', state: { protocol }, terms: { ...boundTerms({ seller }), listing: FIXTURE_LISTING, buyer: { wallet: buyer.address }, protocol: { jobId } } };
  };
  const bare = signedOver(''), ofRig = signedOver('demos-tx:v1:31:'), unauthorized = /lacks the seller's authorization/;
  const active = signatureDomainFromNetworkInfo(activeInfo(31, 1)), otherStart = signatureDomainFromNetworkInfo(activeInfo(31, 0));
  assert.equal(retainedAnswerProblem(bare, { domain: BARE_HASH_DOMAIN }), null);
  assert.match(retainedAnswerProblem(ofRig, { domain: BARE_HASH_DOMAIN }), unauthorized);
  assert.equal(retainedAnswerProblem(ofRig, { domain: active }), null);
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    assert.equal(retainedAnswerProblem(ofRig, { domain: active }), null);
    // The bare hash in one of the first blocks of the chain-bound form is left undecided, as without a profile.
    assert.match(retainedAnswerProblem(bare, { domain: active }), /cannot be decided from here \(activation window\)/);
    assert.deepEqual([0, 1, 51, 52].map(block => inSignatureDomainPoolGrace(active, block)), [false, true, true, false]);
    // The bare-hash form and a domain that starts at another block are not the profile's: both answers are refused.
    for (const domain of [BARE_HASH_DOMAIN, otherStart]) {
      for (const kept of [ofRig, bare]) assert.match(retainedAnswerProblem(kept, { domain }), unauthorized);
    }
  }, quiet));
});

test('the balance read and readNodeInfo send nothing to a node the selected profile does not list', async t => {
  const rig = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53576' });
  const sent = [];
  const ownerOf = endpoint => {
    const local = { endpoint, transportAuthority: 'rig', connectionId: 'c1' };
    return { currentLocal: () => local, getContext: async () => ({ ...local, close: async () => {} }),
      fetchImpl: async url => { sent.push(String(url)); return jsonReply({ result: 200, response: { balance: '123' }, require_reply: false, extra: null }); } };
  };
  const address = '0x' + '12'.repeat(32), refused = { code: 'transport_mismatch' };
  const unlisted = ['https://public-node.example/', 'http://127.0.0.1:53577/', `${rig.rpc}/path`];
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    for (const endpoint of unlisted) {
      const owner = ownerOf(endpoint);
      await assert.rejects(readNodeAddressBalance({ owner, address }), refused);
      await assert.rejects(createNodeObserver({ owner }).readNodeInfo('getNetworkInfo'), refused);
    }
    assert.deepEqual(sent, []);
    const owner = ownerOf(`${rig.rpc}/`);
    assert.equal((await readNodeAddressBalance({ owner, address })).balanceOs, '123');
    assert.deepEqual(await createNodeObserver({ owner }).readNodeInfo('getNetworkParameters'), { balance: '123' });
    assert.equal(sent.length, 2);
  }, quiet));
  // Without a profile the public node is read as before.
  sent.length = 0;
  assert.equal((await readNodeAddressBalance({ owner: ownerOf(unlisted[0]), address })).balanceOs, '123');
  assert.deepEqual(await createNodeObserver({ owner: ownerOf(unlisted[0]) }).readNodeInfo('getNetworkInfo'), { balance: '123' });
  assert.equal(sent.length, 2);
});
