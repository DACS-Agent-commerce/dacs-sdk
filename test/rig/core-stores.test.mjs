import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { createFsSellerReceiptStore } from '@kynesyslabs/dacs/seller';
import {
  completeWireEffect,
  inspectWireOperation,
  listWireNonceKeys,
  openWireRequestJournal,
} from '@kynesyslabs/dacs/wire';
import { RigProfileError, rigRail, withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { journalStore, reserveEffect } from '../../dist/wire/journal.js';

const quiet = { write() {} };

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const b64 = publicKey.export({ format: 'jwk' }).x;
  const hex = Buffer.from(b64, 'base64url').toString('hex');
  return { privateKey, b64, hex };
}

function edSign(privateKey, text) {
  return { algorithm: 'ed25519', value: sign(null, Buffer.from(text), privateKey).toString('base64url') };
}

async function makeRigFixture(t, portOffset = 0) {
  const operator = keyPair();
  const deployer = keyPair();
  const steward = keyPair();
  const enrollment = keyPair();
  const observedAt = Date.now() - 60_000;
  const rpc = `http://127.0.0.1:${53560 + portOffset}`;
  const genesisHash = sha256Hex('rig-store-genesis-' + operator.b64);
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
    chain: { chainId: 11 + portOffset, genesisHash, genesisDataHash: sha256Hex('data-' + operator.b64) },
    signatureChainId: 11 + portOffset,
    signatureDomainActivationHeight: 0,
    blockTwoHash: sha256Hex('block-two-' + operator.b64),
    rpcOrigins: [rpc],
    sellerOrigins: [`http://127.0.0.1:${8790 + portOffset}`],
    directoryOrigins: [`http://127.0.0.1:${8800 + portOffset}`],
    policyOrigins: [`http://127.0.0.1:${8810 + portOffset}`],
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
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.json');
  await writeFile(path, bytes, { mode: 0o600 });
  return { dir, path, operatorKey: operator.b64, hash: sha256Hex(bytes) };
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

function makeClaim(jobId = '01JABCDEFGHJKMNPQRSTVWXYZ0') {
  const txHash = 'ee'.repeat(32), settlementId = 'demos:' + txHash, phaseIndex = 1, observedAt = 5000;
  const evidenceInput = {
    evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success',
    paymentTxRefs: [{ kind: 'demos', txHash, blockNumber: 1 }],
    paymentAmount: { amount: '1', currency: 'DEM' },
    settlementFinality: { model: 'bft-final', finalityObservedAt: observedAt },
    observedAt,
  };
  const evidenceHash = contentHash(evidenceInput);
  return {
    settlementId, jobId, phaseIndex, observedAt, evidenceHash,
    authorization: {
      jobId, phaseIndex, agreementHash: 'aa'.repeat(32),
      listingRef: { listingId: 'listing-baseline', version: 1, contentHash: 'bb'.repeat(32) },
      railId: 'demos-native:DEM', railRegistryVersion: 7,
      commitment: { ref: 'dacs3:commitment:' + jobId, contentHash: 'cc'.repeat(32), finalizedAt: 0, signer: 'did:demos:agent:' + '99'.repeat(32) },
      settlementIdentity: { kind: 'demos', txHash, blockNumber: 1, includedAt: observedAt },
      settlementId, evidenceHash, evidenceInput, payoutBindingTier: 1,
    },
  };
}

test('unselected journal and receipt store keep their exact saved layout, without networkProfile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-store-base-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const jdir = await mkdtemp(join(dir, 'j-'));
  const journal = openWireRequestJournal(jdir, { clock: () => 1_750_000_000_000, leaseMs: 60_000 });
  const seller = 'did:demos:agent:' + '11'.repeat(32);
  const jobId = '01JABCDEFGHJKMNPQRSTVWXYZ0';
  const path = '/dacs/v1/agreements/proposals';
  const reservation = { key: '22'.repeat(32), seller, jobId, path, binding: '33'.repeat(32), requestHash: '44'.repeat(32) };
  const effect = reserveEffect(journalStore(journal), reservation);
  completeWireEffect(journal, effect, { status: 200, text: '{"ok":true}' });
  const operationId = sha256Hex(canonicalize({ seller, jobId, path }));
  assert.equal(await readFile(join(jdir, `k-${reservation.key}`), 'utf8'), canonicalize({ key: reservation.key, operationId, binding: reservation.binding, requestHash: reservation.requestHash }));
  assert.equal(await readFile(join(jdir, `o-${operationId}-0`), 'utf8'), canonicalize({ operationId, attempt: 0, requestHash: reservation.requestHash, leaseUntil: 1_750_000_060_000, binding: reservation.binding, superseded: 0 }));
  const storedOutcome = { status: 200, textBytes: Buffer.from('{"ok":true}', 'utf8').toString('base64url') };
  assert.equal(await readFile(join(jdir, `o-${operationId}-0.end`), 'utf8'), canonicalize({ operationId, attempt: 0, superseded: false, outcome: storedOutcome }));
  assert.equal(await readFile(join(jdir, `o-${operationId}.done`), 'utf8'), canonicalize({ operationId, attempt: 0, outcome: storedOutcome }));

  const rdir = join(dir, 'receipts');
  const store = await createFsSellerReceiptStore({ dir: rdir });
  const claim = makeClaim(jobId);
  const claimed = await store.claim(claim);
  assert.equal(claimed.status, 'claimed');
  const raw = await readFile(join(rdir, 'seller-receipts.json'), 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(Object.hasOwn(parsed, 'networkProfile'), false);
  assert.equal(raw, JSON.stringify({ storeVersion: 1, records: parsed.records, permits: parsed.permits }));
});

test('journal and receipt store stamp under rig, refuse mismatched networks, and forbid writes in withRigRecovery', async t => {
  const rigA = await makeRigFixture(t, 0);
  const rigB = await makeRigFixture(t, 1);
  const seller = 'did:demos:agent:' + '11'.repeat(32);
  const jobId = '01JABCDEFGHJKMNPQRSTVWXYZ0';
  const path = '/dacs/v1/agreements/proposals';
  const reservation = { key: '22'.repeat(32), seller, jobId, path, binding: '33'.repeat(32), requestHash: '44'.repeat(32) };

  const jdir = await mkdtemp(join(rigA.dir, 'journal-'));
  let journal;
  await withOperator(rigA.operatorKey, () => withRigProfile(rigA.path, () => {
    journal = openWireRequestJournal(jdir, { clock: () => 1_750_000_000_000, leaseMs: 60_000 });
    const effect = reserveEffect(journalStore(journal), reservation);
    completeWireEffect(journal, effect, { status: 200, text: '{"ok":true}' });
    assert.equal(inspectWireOperation(journal, { seller, jobId, path }).state, 'completed');
    assert.equal(listWireNonceKeys(journal).length, 1);
  }, quiet));

  // Unselected scope and rigB refuse rigA's journal records.
  const otherNetwork = { code: 'seller_replay_guard_invalid', detail: 'NETWORK-PROFILE-MISMATCH' };
  assert.throws(() => inspectWireOperation(journal, { seller, jobId, path }), otherNetwork);
  assert.throws(() => listWireNonceKeys(journal), otherNetwork);
  await withOperator(rigB.operatorKey, () => withRigProfile(rigB.path, () => {
    assert.throws(() => inspectWireOperation(journal, { seller, jobId, path }), otherNetwork);
  }, quiet));

  // withRigRecovery reads and compares rigA journal records, but refuses writes.
  await withOperator(rigA.operatorKey, () => withRigRecovery(rigA.path, () => {
    assert.equal(inspectWireOperation(journal, { seller, jobId, path }).state, 'completed');
    assert.equal(listWireNonceKeys(journal).length, 1);
    const second = { ...reservation, key: '55'.repeat(32), jobId: '01JABCDEFGHJKMNPQRSTVWXYZ1' };
    assert.throws(() => reserveEffect(journalStore(journal), second), err => err instanceof RigProfileError && err.reason === 'read_only');
  }, quiet));

  // Receipt store: stamp under rigA, refuse outside and in rigB, read-only under withRigRecovery.
  const rdir = join(rigA.dir, 'receipts');
  const store = await createFsSellerReceiptStore({ dir: rdir });
  const claim = makeClaim(jobId);
  let permitId;
  await withOperator(rigA.operatorKey, () => withRigProfile(rigA.path, async () => {
    const claimed = await store.claim(claim);
    assert.equal(claimed.status, 'claimed');
    permitId = claimed.permitId;
    const raw = JSON.parse(await readFile(join(rdir, 'seller-receipts.json'), 'utf8'));
    assert.deepEqual(raw.networkProfile, { kind: 'rig', hash: rigA.hash });
  }, quiet));

  await assert.rejects(store.inspectPermit(permitId), { message: 'network_profile_mismatch' });
  await withOperator(rigB.operatorKey, () => withRigProfile(rigB.path, async () => {
    await assert.rejects(store.inspectPermit(permitId), { message: 'network_profile_mismatch' });
  }, quiet));

  // Remove init marker to verify withRigRecovery does not even write the marker during inspectPermit.
  await unlink(join(rdir, 'seller-receipts.initialized'));
  await withOperator(rigA.operatorKey, () => withRigRecovery(rigA.path, async () => {
    const inspected = await store.inspectPermit(permitId);
    assert.equal(inspected.status, 'available');
    await assert.rejects(store.claim(makeClaim('01JABCDEFGHJKMNPQRSTVWXYZ2')), err => err instanceof RigProfileError && err.reason === 'read_only');
  }, quiet));
  const filesAfterRecovery = await readdir(rdir);
  assert.equal(filesAfterRecovery.includes('seller-receipts.initialized'), false);
});

test('unawaited journal save started by run either finishes before withRigProfile settles or is refused', async t => {
  const rig = await makeRigFixture(t, 2);
  const jdir = await mkdtemp(join(rig.dir, 'unawaited-journal-'));
  const journal = openWireRequestJournal(jdir, { clock: () => 1_750_000_000_000, leaseMs: 60_000 });
  const reservation = {
    key: '66'.repeat(32),
    seller: 'did:demos:agent:' + '11'.repeat(32),
    jobId: '01JABCDEFGHJKMNPQRSTVWXYZ9',
    path: '/dacs/v1/agreements/proposals',
    binding: '33'.repeat(32),
    requestHash: '44'.repeat(32),
  };

  let unawaited;
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, () => {
    unawaited = new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          reserveEffect(journalStore(journal), reservation);
          resolve('saved');
        } catch (error) {
          reject(error);
        }
      }, 20);
    });
  }, quiet));

  await assert.rejects(unawaited, err => err instanceof RigProfileError && err.reason === 'profile_mismatch');
  assert.deepEqual(await readdir(jdir), []);
});

test('a read-only scope opens an existing receipt store and inspects it without touching the folder, and creates none', async t => {
  const rig = await makeRigFixture(t, 3);
  const dir = join(rig.dir, 'receipts'), missing = join(rig.dir, 'missing');
  let permitId;
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async () => {
    const store = await createFsSellerReceiptStore({ dir });
    ({ permitId } = await store.claim(makeClaim('01JABCDEFGHJKMNPQRSTVWXYZ0')));
  }, quiet));
  const before = { entries: await readdir(dir), mtimeNs: (await stat(dir, { bigint: true })).mtimeNs };
  await withOperator(rig.operatorKey, () => withRigRecovery(rig.path, async () => {
    const store = await createFsSellerReceiptStore({ dir });
    assert.equal((await store.inspectPermit(permitId)).status, 'available');
    await assert.rejects(createFsSellerReceiptStore({ dir: missing }), { code: 'ENOENT' });
  }, quiet));
  assert.deepEqual({ entries: await readdir(dir), mtimeNs: (await stat(dir, { bigint: true })).mtimeNs }, before);
  await assert.rejects(stat(missing), { code: 'ENOENT' });
});

test('a journal opens outside a read-only scope and is read inside it; opening it inside is refused', async t => {
  const rig = await makeRigFixture(t, 4);
  const jdir = await mkdtemp(join(rig.dir, 'journal-'));
  const journal = openWireRequestJournal(jdir);
  await withOperator(rig.operatorKey, () => withRigRecovery(rig.path, () => {
    assert.deepEqual(listWireNonceKeys(journal), []);
    assert.throws(() => openWireRequestJournal(jdir), error => error instanceof RigProfileError && error.reason === 'read_only');
  }, quiet));
  assert.deepEqual(await readdir(jdir), []);
});
