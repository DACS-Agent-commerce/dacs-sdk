import { nativeSendEdits } from '../helpers/node-transaction-answer.mjs';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, contentHash, isDemosChainId, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { isListingPublicEndpoint } from '@kynesyslabs/dacs/artifacts';
import * as readOnlyListing from '@kynesyslabs/dacs/listing/read-only';
import { createPayDemSellerObserver, observePayDemTransferCore } from '@kynesyslabs/dacs/seller';
import * as wire from '@kynesyslabs/dacs/wire';
import { canonicalNodeEndpoint, TP1_APPROVED_CHAIN_IDENTITY } from '@kynesyslabs/dacs/wire/node-endpoint';
import {
  RigProfileError,
  assertRigWrite,
  readEvidence,
  rigRail,
  stampEvidence,
  withRigProfile,
  withRigRecovery,
} from '@kynesyslabs/dacs/rig';

const quiet = { write() {} };

// Runs `start` and resolves the messages of the rejections nobody handled, in the order they were reported.
async function unhandledFrom(start) {
  const kept = process.listeners('unhandledRejection'), seen = [], note = error => { seen.push(error.message); };
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', note);
  try {
    await start();
    await new Promise(resolve => { setTimeout(resolve, 20); });
  } finally {
    process.off('unhandledRejection', note);
    for (const listener of kept) process.on('unhandledRejection', listener);
  }
  return seen;
}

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
  const rpc = overrides.rpc ?? 'http://127.0.0.1:53550';
  const seller = overrides.seller ?? 'http://127.0.0.1:8787';
  const directory = overrides.directory ?? 'http://127.0.0.1:8788';
  const policy = overrides.policy ?? 'http://127.0.0.1:8789';
  const genesisHash = overrides.genesisHash ?? sha256Hex('rig-core-genesis-' + operator.b64);
  const signatureChainId = overrides.signatureChainId ?? 7;
  const signatureDomainActivationHeight = overrides.signatureDomainActivationHeight ?? 5;
  const payload = {
    artifactSha256: sha256Hex('artifact-' + operator.b64),
    chainIdentity: genesisHash,
    commit: sha256Hex('commit-' + operator.b64).slice(0, 40),
    dirty: false,
    reportedVersion: '0.1.0-rig',
    endpoint: rpc + '/',
    observedAt,
    qualifiedOperations: ['fee', 'nonce', 'broadcast', 'confirmation'],
  };
  const stewardClaim = 'did:demos:agent:' + steward.hex;
  const unsignedRail = rigRail(stewardClaim, Math.floor(observedAt / 1000));
  const body = {
    kind: 'rig',
    version: 4,
    chain: { chainId: signatureChainId, genesisHash, genesisDataHash: sha256Hex('data-' + operator.b64) },
    signatureChainId,
    signatureDomainActivationHeight,
    blockTwoHash: sha256Hex('block-two-' + operator.b64),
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
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-core-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.json');
  await writeFile(path, bytes, { mode: 0o600 });
  return {
    path,
    operatorKey: operator.b64,
    hash: sha256Hex(bytes),
    rpc,
    seller,
    directory,
    genesisHash,
  };
}

async function withOperator(key, fn) {
  const previous = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = key;
  try { return await fn(); }
  finally {
    if (previous === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
    else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = previous;
  }
}

function authorityReaderFor(record) {
  return scope => ({
    local: scope.local,
    chainIdentity: record.chainIdentity,
    provenance: 'test-authority',
    sessionId: scope.sessionId,
    participants: scope.participants.map(claim => ({
      claim,
      profile: {
        id: wire.TP1_PROFILE_ID,
        revision: wire.TP1_PROFILE_REVISION,
        base: wire.TP1_BASE_REVISION,
        chainIdentity: record.chainIdentity,
        pinVersion: record.pinVersion,
      },
      modules: wire.TESTNET_PROFILE_TP1.tuple,
    })),
  });
}

test('unselected endpoint, listing, and read-only checks keep baseline public and private behavior', () => {
  assert.equal(typeof wire.selectedNodeEndpoint, 'function');
  const endpoints = [
    ['https://node2.demos.sh/', undefined],
    ['http://10.0.0.1/', undefined],
    ['http://10.0.0.1/', { chainIdentity: TP1_APPROVED_CHAIN_IDENTITY }],
    ['http://127.0.0.1:53550/', undefined],
    ['http://127.0.0.1:53550/', { chainIdentity: TP1_APPROVED_CHAIN_IDENTITY }],
    ['http://127.0.0.1:53550/', { chainIdentity: '1'.repeat(64) }],
    ['https://node2.demos.sh/extra', undefined],
  ];
  for (const [ep, opts] of endpoints) {
    assert.equal(wire.selectedNodeEndpoint(ep, opts), canonicalNodeEndpoint(ep, opts), ep);
  }
  assert.equal(wire.isPublicEndpoint('https://seller.example.com'), true);
  assert.equal(wire.isPublicEndpoint('http://127.0.0.1:8787'), false);
  assert.equal(isListingPublicEndpoint('https://seller.example.com'), true);
  assert.equal(isListingPublicEndpoint('http://127.0.0.1:8787'), false);
  assert.equal(readOnlyListing.selectedDirectoryPolicy(), undefined);

  // One shared chainId predicate: accepts null, text, and non-negative safe integers (not -0).
  assert.equal(isDemosChainId(null), true);
  assert.equal(isDemosChainId('demos-testnet'), true);
  assert.equal(isDemosChainId(0), true);
  assert.equal(isDemosChainId(7), true);
  assert.equal(isDemosChainId(Number.MAX_SAFE_INTEGER), true);
  assert.equal(isDemosChainId(''), true, 'empty text stays as before');
  for (const invalid of [-0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, true, {}, [], undefined]) {
    assert.equal(isDemosChainId(invalid), false, `isDemosChainId(${Object.is(invalid, -0) ? '-0' : String(invalid)})`);
  }
});

test('wire bindings and approved record digests are isolated per profile scope', async t => {
  const rigA = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53551', seller: 'http://127.0.0.1:8781' });
  const rigB = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53552', seller: 'http://127.0.0.1:8782' });

  const tp1Local = { endpoint: 'https://node2.demos.sh/', transportAuthority: 'tls', connectionId: 'tp1-c1' };
  const tp1Binding = await wire.bindTp1Profile({
    record: wire.TP1_APPROVED_IDENTITY_RECORD,
    local: tp1Local,
    readAuthority: authorityReaderFor(wire.TP1_APPROVED_IDENTITY_RECORD),
  });
  await wire.assertTp1Binding(tp1Binding, tp1Local, { participants: ['did:demos:agent:' + '11'.repeat(32)], sessionId: 's1' });

  let rigABinding;
  let rigALocal;
  let rigARecord;
  await withOperator(rigA.operatorKey, () => withRigProfile(rigA.path, async profile => {
    rigARecord = profile.record;
    rigALocal = { endpoint: rigA.rpc + '/', transportAuthority: 'rig-local', connectionId: 'rig-a-c1' };

    // Public record and public endpoint are refused inside rigA.
    await assert.rejects(wire.bindTp1Profile({
      record: wire.TP1_APPROVED_IDENTITY_RECORD,
      local: tp1Local,
      readAuthority: authorityReaderFor(wire.TP1_APPROVED_IDENTITY_RECORD),
    }), { code: 'tp1_identity_unapproved' });
    await assert.rejects(wire.bindTp1Profile({
      record: profile.record,
      local: tp1Local,
      readAuthority: authorityReaderFor(profile.record),
    }), { code: 'tp1_local_binding_invalid' });

    // TP-1 binding made outside is refused inside rigA.
    await assert.rejects(wire.assertTp1Binding(tp1Binding, tp1Local, {
      participants: ['did:demos:agent:' + '11'.repeat(32)], sessionId: 's1',
    }), { code: 'tp1_binding_required' });

    // Rig A record and listed RPC bind and verify inside rigA.
    rigABinding = await wire.bindTp1Profile({
      record: profile.record,
      local: rigALocal,
      readAuthority: authorityReaderFor(profile.record),
    });
    await wire.assertTp1Binding(rigABinding, rigALocal, {
      participants: ['did:demos:agent:' + '22'.repeat(32)], sessionId: 's2',
    });
  }, quiet));

  // Rig A record and binding are refused outside any scope.
  await assert.rejects(wire.bindTp1Profile({
    record: rigARecord,
    local: rigALocal,
    readAuthority: authorityReaderFor(rigARecord),
  }), { code: 'tp1_identity_unapproved' });
  await assert.rejects(wire.assertTp1Binding(rigABinding, rigALocal, {
    participants: ['did:demos:agent:' + '22'.repeat(32)], sessionId: 's2',
  }), { code: 'tp1_binding_required' });

  // Rig A binding and record are refused inside rigB.
  await withOperator(rigB.operatorKey, () => withRigProfile(rigB.path, async () => {
    await assert.rejects(wire.assertTp1Binding(rigABinding, rigALocal, {
      participants: ['did:demos:agent:' + '22'.repeat(32)], sessionId: 's2',
    }), { code: 'tp1_binding_required' });
    await assert.rejects(wire.bindTp1Profile({
      record: rigARecord,
      local: rigALocal,
      readAuthority: authorityReaderFor(rigARecord),
    }), { code: 'tp1_identity_unapproved' });
  }, quiet));
});

test('origin matching inside a profile is exact: rejects public, unlisted private, prefix, DNS, trailing dot, port, userinfo, and uppercase', async t => {
  const rig = await makeRigFixture(t, {
    rpc: 'http://127.0.0.1:53550',
    seller: 'http://127.0.0.1:8787',
    directory: 'http://127.0.0.1:8788',
  });

  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, profile => {
    assert.equal(wire.isPublicEndpoint('http://127.0.0.1:8787'), true);
    assert.equal(isListingPublicEndpoint('http://127.0.0.1:8787'), true);
    assert.equal(wire.selectedNodeEndpoint('http://127.0.0.1:53550/'), 'http://127.0.0.1:53550/');
    assert.equal(wire.selectedNodeEndpoint('http://127.0.0.1:53550/', { chainIdentity: rig.genesisHash }), 'http://127.0.0.1:53550/');
    assert.equal(wire.selectedNodeEndpoint('http://127.0.0.1:53550/', { chainIdentity: TP1_APPROVED_CHAIN_IDENTITY }), null);

    const badSellers = [
      'https://seller.example.com',
      'http://127.0.0.1:9999',
      'http://10.0.0.5:8787',
      'http://127.0.0.1:8787/',
      'http://127.0.0.1:8787/extra',
      'http://127.0.0.1:87870',
      'http://localhost:8787',
      'http://127.0.0.1.:8787',
      'http://127.0.0.1:8788',
      'http://user@127.0.0.1:8787',
      'http://user:pass@127.0.0.1:8787',
      'HTTP://127.0.0.1:8787',
    ];
    for (const candidate of badSellers) {
      assert.equal(wire.isPublicEndpoint(candidate), false, `isPublicEndpoint(${candidate})`);
      assert.equal(isListingPublicEndpoint(candidate), false, `isListingPublicEndpoint(${candidate})`);
    }

    const badRpcs = [
      'https://node2.demos.sh/',
      'http://127.0.0.1:53550',
      'http://127.0.0.1:53550/extra',
      'http://127.0.0.1:53551/',
      'http://10.0.0.1:53550/',
      'http://localhost:53550/',
      'http://127.0.0.1.:53550/',
      'http://user@127.0.0.1:53550/',
      'HTTP://127.0.0.1:53550/',
    ];
    for (const candidate of badRpcs) {
      assert.equal(wire.selectedNodeEndpoint(candidate), null, `selectedNodeEndpoint(${candidate})`);
    }

    const policy = readOnlyListing.selectedDirectoryPolicy();
    assert.deepEqual(policy, {
      hash: profile.hash,
      directoryOrigins: ['http://127.0.0.1:8788'],
      rpcOrigins: ['http://127.0.0.1:53550'],
      chainIdentity: rig.genesisHash,
    });
    const included = (blockNumber, height) => wire.selectedRig().committedInclusion({ state: 'included', blockNumber, resultCommittedInBlock: blockNumber + 1, ...height }, blockNumber);
    assert.equal(included(5, { checkedThroughBlock: 6 }), true);
    assert.equal(included(4, { checkedThroughBlock: 6 }), false);
    for (const height of [{}, { checkedThroughBlock: 5 }, { checkedThroughBlock: null }, { checkedThroughBlock: '6' }]) assert.equal(included(5, height), false, JSON.stringify(height));
  }, quiet));
});

test('payDemObserver enforces rig status reply form and committed inclusion under profile and preserves TP-1 outside', async t => {
  const rig = await makeRigFixture(t, { signatureDomainActivationHeight: 5 });
  const payer = keyPair(), from = `0x${payer.hex}`, to = '0x' + '22'.repeat(32);
  const content = { type: 'native', from, from_ed25519_address: from, to, amount: '1000000000',
    nonce: 1, data: ['native', { nativeOperation: 'send', args: [to, '1000000000'] }],
    gcr_edits: nativeSendEdits({ payer: from, payee: to, amount: '1000000000' }) };
  const txHash = sha256Hex(JSON.stringify(content));
  const signature = { type: 'ed25519', data: sign(null, Buffer.from(`demos-tx:v1:7:${txHash}`), payer.privateKey).toString('hex') };
  const makeClient = (statusReply, status = 'confirmed') => ({
    getNetworkInfo: async () => ({ chainId: 7, forks: { signatureDomain: { activated: true, activationHeight: 5 } } }),
    getTransactionStatus: async () => statusReply,
    getTxByHash: async () => ({
      result: 200, response: { hash: txHash, status, blockNumber: 6, content, signature },
    }),
    getBlockByNumber: async blockNumber => ({
      result: 200,
      response: {
        number: blockNumber,
        status: 'confirmed',
        content: { ordered_transactions: [txHash], timestamp: 1_750_000_000_000 },
      },
    }),
  });

  // Public TP-1: two-field envelope without resultCommittedInBlock confirms as before.
  const tp1Status = { result: 200, response: { state: 'included', blockNumber: 6 } };
  const tp1Obs = await observePayDemTransferCore(txHash, makeClient(tp1Status));
  assert.equal(tp1Obs.status, 'included');

  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    // Malformed status envelope under rig is unavailable.
    const badEnvelope = await observePayDemTransferCore(txHash, makeClient(tp1Status));
    assert.equal(badEnvelope.status, 'unavailable');
    assert.equal(badEnvelope.reason, 'transaction status envelope is malformed');

    // An included status has the members recorded from node build b4f11efe2: checkedThroughBlock stands beside resultCommittedInBlock.
    const badExtra = await observePayDemTransferCore(
      txHash,
      makeClient({ result: 200, response: { state: 'included', blockNumber: 6, resultCommittedInBlock: 7, checkedThroughBlock: 7 }, extra: 'unexpected', require_reply: false }),
    );
    assert.equal(badExtra.status, 'unavailable');

    // Missing resultCommittedInBlock under rig stays pending.
    const uncommitted = await observePayDemTransferCore(
      txHash,
      makeClient({ result: 200, response: { state: 'included', blockNumber: 6 }, extra: null, require_reply: false }),
    );
    assert.equal(uncommitted.status, 'pending');
    assert.equal(uncommitted.reason, 'transaction execution commitment is unverified');

    // Inclusion below activation height stays pending.
    const preActivation = await observePayDemTransferCore(
      txHash,
      makeClient({ result: 200, response: { state: 'included', blockNumber: 4, resultCommittedInBlock: 5, checkedThroughBlock: 7 }, extra: '', require_reply: false }),
    );
    assert.equal(preActivation.status, 'pending');

    // Valid committed inclusion with extra: "" or extra: null confirms.
    for (const extra of [null, '']) {
      const committed = await observePayDemTransferCore(
        txHash,
        makeClient({ result: 200, response: { state: 'included', blockNumber: 6, resultCommittedInBlock: 7, checkedThroughBlock: 7 }, extra, require_reply: false }),
      );
      assert.equal(committed.status, 'included', `extra=${JSON.stringify(extra)}`);
    }

    const failed = { state: 'failed', blockNumber: 6, resultCommittedInBlock: 7, checkedThroughBlock: 7 };
    const read = (response, status = 'failed') => observePayDemTransferCore(txHash,
      makeClient({ result: 200, response, extra: null, require_reply: false }, status));
    assert.equal((await read({ state: 'failed', blockNumber: 6 })).status, 'pending');
    assert.equal((await read({ ...failed, checkedThroughBlock: 6, resultCommittedInBlock: null })).status, 'pending');
    assert.equal((await read(failed)).status, 'failed');
    assert.equal((await read(failed, 'confirmed')).status, 'unavailable');
    const client = makeClient({ result: 200, response: failed, extra: '', require_reply: false }, 'failed');
    const tx = (await client.getTxByHash()).response;
    assert.equal((await observePayDemTransferCore(txHash, {
      ...client, getTxByHash: async () => ({ ...tx, signature: null }),
    })).status, 'unavailable');
    assert.equal((await observePayDemTransferCore(txHash, {
      ...client, getBlockByNumber: async () => ({ number: 6, status: 'confirmed', content: { ordered_transactions: [] } }),
    })).status, 'unavailable');
  }, quiet));
});

test('scope write fencing refuses late unawaited writes and awaits tracked in-flight writes before settling', async t => {
  const rig = await makeRigFixture(t);

  // 1. Unawaited work attempting assertWrite or assertRigWrite after withRigProfile settles is refused.
  let lateWrite;
  let lateExportedWrite;
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, () => {
    const sel = wire.selectedRig();
    lateWrite = new Promise((resolve, reject) => {
      setTimeout(() => {
        try { sel.assertWrite(); resolve('wrote'); }
        catch (err) { reject(err); }
      }, 15);
    });
    lateExportedWrite = new Promise((resolve, reject) => {
      setTimeout(() => {
        try { assertRigWrite(); resolve('wrote'); }
        catch (err) { reject(err); }
      }, 15);
    });
  }, quiet));
  await assert.rejects(lateWrite, err => err instanceof RigProfileError && err.reason === 'profile_mismatch');
  await assert.rejects(lateExportedWrite, err => err instanceof RigProfileError && err.reason === 'profile_mismatch');

  // 2. Tracked write started inside run without await delays settlement until done.
  let finished = false;
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, () => {
    const sel = wire.selectedRig();
    assert.equal(typeof sel.trackWrite, 'function');
    void sel.trackWrite(async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
      finished = true;
    });
  }, quiet));
  assert.equal(finished, true);

  // A tracked write that fails reaches its caller, and only its caller: the scope settles and no rejection is left unhandled.
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, () =>
    assert.rejects(wire.selectedRig().trackWrite(async () => { throw new Error('TEST disk full'); }), /TEST disk full/), quiet));
  await new Promise(resolve => setImmediate(resolve));

  // 3. Recovery scope refuses assertWrite and trackWrite without running callback.
  let ran = false;
  await withOperator(rig.operatorKey, () => withRigRecovery(rig.path, () => {
    const sel = wire.selectedRig();
    assert.throws(() => sel.assertWrite(), err => err instanceof RigProfileError && err.reason === 'read_only');
    assert.throws(() => sel.trackWrite(async () => { ran = true; }), err => err instanceof RigProfileError && err.reason === 'read_only');
  }, quiet));
  assert.equal(ran, false);

  // 4. Evidence stamps stay absent outside a rig scope and mismatch across scopes.
  const plain = { ok: true };
  assert.equal(stampEvidence(plain), plain);
  const stamped = await withOperator(rig.operatorKey, () => withRigProfile(rig.path, () => stampEvidence(plain), quiet));
  assert.deepEqual(stamped.networkProfile, { kind: 'rig', hash: rig.hash });
  assert.throws(() => readEvidence(stamped), { message: 'network_profile_mismatch' });
});

test('a remembered network refuses another profile, a lost or later one, and writes in a closed or read-only scope', async t => {
  const rigA = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53561', seller: 'http://127.0.0.1:8791' });
  const rigB = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53562', seller: 'http://127.0.0.1:8792' });
  const other = { code: 'network_profile_mismatch', message: 'network_profile_mismatch' };
  const refuses = guard => { assert.throws(guard.assertSame, other); assert.throws(guard.assertWrite, other); };
  const publicGuard = wire.rememberNetwork();
  publicGuard.assertSame();
  publicGuard.assertWrite();
  let guardA, late;
  await withOperator(rigA.operatorKey, () => withRigProfile(rigA.path, () => {
    guardA = wire.rememberNetwork();
    guardA.assertSame();
    guardA.assertWrite();
    refuses(publicGuard);
    late = new Promise(resolve => { setTimeout(resolve, 15); }).then(() => { guardA.assertSame(); guardA.assertWrite(); });
    late.catch(() => {});
  }, quiet));
  await assert.rejects(late, error => error instanceof RigProfileError && error.reason === 'profile_mismatch', 'the scope has settled');
  refuses(guardA);
  await withOperator(rigB.operatorKey, () => withRigProfile(rigB.path, () => refuses(guardA), quiet));
  await withOperator(rigA.operatorKey, () => withRigRecovery(rigA.path, () => {
    guardA.assertSame();
    assert.throws(guardA.assertWrite, error => error instanceof RigProfileError && error.reason === 'read_only');
  }, quiet));
  publicGuard.assertWrite();
});

test('an outer scope waits for an inner one that nobody awaited, and refuses one that starts too late', async t => {
  const rig = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53563', seller: 'http://127.0.0.1:8793' });
  let innerDone = false, late;
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, () => {
    void withRigProfile(rig.path, async () => {
      await new Promise(resolve => { setTimeout(resolve, 20); });
      assertRigWrite();
      innerDone = true;
    }, quiet);
    late = new Promise(resolve => { setTimeout(resolve, 60); }).then(() => withRigProfile(rig.path, () => 'ran', quiet));
    late.catch(() => {});
  }, quiet).then(async () => {
    assert.equal(innerDone, true);
    await assert.rejects(late, error => error instanceof RigProfileError && error.reason === 'profile_mismatch');
  }));
});

test('an error of an unawaited inner scope or tracked write is reported, and an awaited one only reaches its caller', async t => {
  const { rememberNetwork, trackNetworkWrite } = await import('../../packages/dacs-client/src/util/network-selection.mjs');
  const rig = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53567', seller: 'http://127.0.0.1:8793' });
  const failing = message => async () => { throw new Error(message); };
  const starts = {
    'an inner scope': message => withRigProfile(rig.path, failing(message), quiet),
    'a tracked write': message => wire.selectedRig().trackWrite(failing(message)),
    'a client write': message => trackNetworkWrite(rememberNetwork(), wire.selectedRig(), failing(message)),
  };
  for (const [name, start] of Object.entries(starts)) {
    const inScope = run => withOperator(rig.operatorKey, () => withRigProfile(rig.path, run, quiet));
    assert.deepEqual(await unhandledFrom(() => inScope(() => { void start(`TEST ${name}`); })), [`TEST ${name}`], `${name}, not awaited`);
    assert.deepEqual(await unhandledFrom(() => inScope(() => assert.rejects(start(`TEST ${name}`), { message: `TEST ${name}` }))), [], `${name}, awaited`);
  }
});

test('a client write starts at once and is waited for, and one refused because the profile\'s 30 days end meanwhile never starts', async t => {
  const { rememberNetwork, trackNetworkWrite } = await import('../../packages/dacs-client/src/util/network-selection.mjs');
  const rig = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53569', seller: 'http://127.0.0.1:8793' });
  const inScope = run => withOperator(rig.operatorKey, () => withRigProfile(rig.path, run, quiet));
  let finished = false;
  await inScope(() => {
    let started = false;
    void trackNetworkWrite(rememberNetwork(), wire.selectedRig(), async () => {
      started = true;
      await new Promise(resolve => { setTimeout(resolve, 20); });
      finished = true;
    });
    assert.equal(started, true, 'nothing comes between the last check and the start');
  });
  assert.equal(finished, true);

  // The profile is current for the first `fresh` looks at the clock and too old after them.
  const now = Date.now, stale = now() + 31 * 24 * 60 * 60 * 1000;
  let refusals = 0;
  for (let fresh = 0; ; fresh++) {
    let looks = 0, starts = 0, refused = null;
    await inScope(async () => {
      const guard = rememberNetwork(), selection = wire.selectedRig();
      const clock = t.mock.method(Date, 'now', () => (looks++ < fresh ? now() : stale));
      try { await trackNetworkWrite(guard, selection, async () => { starts++; }); } catch (error) { refused = error; }
      clock.mock.restore();
    });
    assert.equal(starts, refused ? 0 : 1, `after ${fresh} current looks`);
    if (!refused) break;
    assert.equal(refused.reason, 'deployment_stale');
    refusals++;
  }
  assert.ok(refusals >= 2, 'the age is looked at before the tracking and by it');
});

test('the core payment observer sends nothing to a node the selected profile does not list', async t => {
  const rig = await makeRigFixture(t, { rpc: 'http://127.0.0.1:53568', seller: 'http://127.0.0.1:8793' });
  const sent = [];
  const observe = rpc => createPayDemSellerObserver({ rpc, fetchImpl: async url => {
    sent.push(String(url));
    return new Response(JSON.stringify({ result: 404, response: null, require_reply: false, extra: null }), { headers: { 'content-type': 'application/json' } });
  } }).observeDemosTransfer('aa'.repeat(32));
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    for (const rpc of ['https://public-node.example', 'http://127.0.0.1:53569', 'http://127.0.0.1:53568/path', 'http://127.0.0.1:53568.example']) {
      assert.equal((await observe(rpc)).status, 'unavailable', rpc);
    }
    assert.deepEqual(sent, []);
    for (const rpc of ['http://127.0.0.1:53568', 'http://127.0.0.1:53568/']) await observe(rpc);
    assert.deepEqual(sent.splice(0), ['http://127.0.0.1:53568', 'http://127.0.0.1:53568/']);
  }, quiet));
  // Without a profile the caller's node is read as before.
  await observe('https://public-node.example');
  assert.deepEqual(sent, ['https://public-node.example']);
});

test('a rig requires the domain signature even inside the hash-only review window', async t => {
  const rig = await makeRigFixture(t, { signatureDomainActivationHeight: 5 });
  const payer = keyPair(), from = `0x${payer.hex}`, to = '0x' + '22'.repeat(32);
  const content = { type: 'native', from, from_ed25519_address: from, to, amount: '1', nonce: 1,
    data: ['native', { nativeOperation: 'send', args: [to, '1'] }],
    gcr_edits: nativeSendEdits({ payer: from, payee: to, amount: '1' }) };
  const hash = sha256Hex(JSON.stringify(content));
  const signature = { type: 'ed25519', data: sign(null, Buffer.from(hash), payer.privateKey).toString('hex') };
  const observe = () => observePayDemTransferCore(hash, {
    getNetworkInfo: async () => ({ chainId: 7, forks: { signatureDomain: { activated: true, activationHeight: 5 } } }),
    getTransactionStatus: async () => ({ result: 200, extra: null, require_reply: false,
      response: { state: 'included', blockNumber: 6, resultCommittedInBlock: 7, checkedThroughBlock: 7 } }),
    getTxByHash: async () => ({ hash, content, signature, blockNumber: 6, status: 'confirmed' }),
    getBlockByNumber: async () => ({ number: 6, status: 'confirmed', content: { timestamp: 5, ordered_transactions: [hash] } }),
  });
  assert.equal((await observe()).code, 'hash-only-signature');
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    const result = await observe();
    assert.equal(result.status, 'unavailable');
    assert.equal(result.code, undefined);
  }, quiet));
});
