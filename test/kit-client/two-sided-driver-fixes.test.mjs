// Targeted checks for the two-sided buy driver fixes (rows 4, 5, and 7).
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const genesisHash = 'f'.repeat(64);
const fixture = globalThis.driverFixesFixture = {
  rig: { chain: { genesisHash } },
  approved: [],
  release: { genesisHash, height: 10, hash: '1'.repeat(64) },
  composeOverride: null,
};
const moduleOf = (source) => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) });

registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith('/scripts/testnet-buy/two-sided.mjs') && name === '@kynesyslabs/dacs/rig') {
      const url = JSON.stringify(next(name, context).url);
      return moduleOf(`export * from ${url}; export const activeRig = () => globalThis.driverFixesFixture.rig;`);
    }
    if (context.parentURL?.endsWith('/scripts/testnet-buy/two-sided.mjs') && name.endsWith('/two-sided-composition.mjs')) {
      const url = JSON.stringify(next(name, context).url);
      return moduleOf(`import * as real from ${url}; export * from ${url}; export const composeBuyerTwoSided = (...args) => (globalThis.driverFixesFixture.composeOverride ?? real.composeBuyerTwoSided)(...args);`);
    }
    if (context.parentURL?.endsWith('/scripts/testnet-buy/two-sided.mjs') && name.endsWith('/dacs/chain.mjs')) {
      const url = JSON.stringify(next(name, context).url);
      return moduleOf(`import * as real from ${url}; export * from ${url}; export const createDemosChainReader = (...args) => globalThis.driverFixesFixture.chainOverride ? globalThis.driverFixesFixture.chainOverride(...args) : real.createDemosChainReader(...args);`);
    }
    if (context.parentURL?.endsWith('/host/two-sided-composition.mjs') && name === '@kynesyslabs/dacs/evidence') {
      const url = JSON.stringify(next(name, context).url);
      return moduleOf(`export * from ${url}; export const createDemosSource = () => ({ fetch: async () => { throw new Error('unexpected fetch'); } });`);
    }
    if (context.parentURL?.endsWith('/evidence/start.js') && name === './releaseBlocks.js') {
      return moduleOf('export const RELEASE_BLOCKS = [globalThis.driverFixesFixture.release];');
    }
    if (context.parentURL?.endsWith('/host/two-sided-composition.mjs') && name.endsWith('/sr2-receipts.mjs')) {
      return moduleOf('export const createAuthenticatedReceiptReader = () => ({ read: async () => { throw new Error("unexpected read"); }, verifyReceipt: () => { throw new Error("unexpected verify"); } });');
    }
    return next(name, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    if (url.endsWith('/ingress/v1/contract/compatibility.js')) {
      const empty = 'APPROVED_POLICY_DIGESTS = Object.freeze([])';
      const source = Buffer.from(result.source).toString('utf8');
      assert.equal(source.split(empty).length, 2, 'the product approves no policy record');
      return { ...result, source: source.replace(empty, 'APPROVED_POLICY_DIGESTS = globalThis.driverFixesFixture.approved') };
    }
    return result;
  },
});

const core = await import('@kynesyslabs/dacs');
const { canonicalize, sha256Hex } = core;
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { TWO_SIDED_PURCHASE_SCHEMA } = await import('@kynesyslabs/dacs-client');
const { PURCHASE_STATE_SCHEMA } = await import('../../packages/dacs-client/src/purchase-state-schema.mjs');
const { createSqlitePurchaseStore } = await import('../../packages/dacs-client/src/seams/purchase-store-not-wired.mjs');
const { composeBuyerTwoSided } = await import('../../packages/dacs-client/src/host/two-sided-composition.mjs');
const { requireApprovedPolicy } = await import('../../packages/dacs-client/src/dacs/two-sided-vet.mjs');
const { privateBuyerRelease, joinTwoSidedBuyer } = await import('../../scripts/testnet-buy/two-sided.mjs');
const { classifyPurchaseStoreEmptiness } = await import('../../scripts/testnet-buy/empty-store.mjs');

const network = 'testnet';
const rpcUrl = 'https://rpc.example.invalid/';
const accountId = 'local:0x' + '11'.repeat(32);
const versions = { id: 'dacs-testnet-tp1', base: core.DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION,
  modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };
const signing = { shardSize: 1, commitLock: true, widePoolFrom: null };
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const rawKey = core.rawPublicKey(publicKey);
const did = 'did:demos:agent:' + Buffer.from(rawKey).toString('hex');
const signBytes = (bytes) => core.ed25519Sign(bytes, privateKey);
const recipeEntry = await core.signComponentArtifact({
  recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600,
  parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
  governance: { proposedBy: did, acceptedAt: 1, anchoring: 'in-code' },
}, 'dacs-recipe:v1:', { algorithm: 'ed25519', signer: did, sign: signBytes });
const recipeEntries = [recipeEntry];
const recipeSig = { algorithm: 'ed25519', signer: did, value: Buffer.from(signBytes(core.signedBytes('dacs-x-recipe-list:v1:', core.contentHash({ entries: recipeEntries })))).toString('base64url') };
const recipes = { list: { entries: recipeEntries, signature: recipeSig }, signerKey: { signer: did, publicKey: Uint8Array.from(rawKey) } };
const fail = () => { throw new Error('unexpected call'); };

test('row 4: privateBuyerRelease checks and passes maxEncodedWriteBytes so prepare passes approvedPolicy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-two-sided-release-'));
  t.after(() => { fixture.approved.length = 0; rmSync(dir, { recursive: true, force: true }); });
  const policy = { versions, jobIds: 'JID-1', sellerRequirement: core.BASE_REQUIREMENT, maxClockError: 17, maxFutureSkewMs: 21,
    signing, maxEncodedWriteBytes: 65_536, finalResultFrom: 'not-active' };
  const digest = sha256Hex(canonicalize(policy));
  const baseRelease = { genesisHash, height: 10, hash: '1'.repeat(64), signing, recipes, finalResultFrom: 'not-active',
    approvedPolicyDigest: digest, policy };
  const baseOptions = { clockUncertaintyMs: 17, maxFutureSkewMs: 21, vetFeeCeilingOs: '18000000000' };

  // Reads from release.policy when omitted from release, and from release when supplied there.
  const fromPolicy = privateBuyerRelease({ ...baseOptions, releases: [baseRelease] });
  assert.equal(fromPolicy.maxEncodedWriteBytes, 65_536);
  const fromRelease = privateBuyerRelease({ ...baseOptions, releases: [{ ...baseRelease, maxEncodedWriteBytes: 32_768 }] });
  assert.equal(fromRelease.maxEncodedWriteBytes, 32_768);

  // Rejects missing or non-positive-safe-integer values with two_sided_release_missing.
  const missingBoth = { ...baseRelease, policy: { ...policy } };
  delete missingBoth.policy.maxEncodedWriteBytes;
  for (const bad of [missingBoth, ...[null, 0, -1, 1.5, '65536', NaN, Infinity].map((v) => ({ ...baseRelease, maxEncodedWriteBytes: v }))]) {
    assert.throws(() => privateBuyerRelease({ ...baseOptions, releases: [bad] }), { code: 'two_sided_release_missing' });
  }

  // Feed the real selector output into composeBuyerTwoSided and prepare an order.
  fixture.release = baseRelease;
  fixture.approved.push(digest);
  const db = new DatabaseSync(join(dir, 'purchase.sqlite'));
  t.after(() => db.close());
  db.exec(PURCHASE_STATE_SCHEMA);
  db.exec('ALTER TABLE operations ADD COLUMN vet_operation_id TEXT');
  db.exec(TWO_SIDED_PURCHASE_SCHEMA);
  const journal = { get: () => null, put: fail, entries: fail, withWalletLock: fail };
  const store = createSqlitePurchaseStore();
  const ops = { get: () => null };
  const compose = async (selectedRelease) => composeBuyerTwoSided({
    db, store, ops, accountId, directory: dir, now: () => 1_000,
    ...selectedRelease,
    currentProfile: { ...versions, chainIdentity: genesisHash },
    chain: { getIdentities: fail }, networkName: network,
    claimsKey: () => 'claims', credentialAges: () => undefined,
    protocolFor: fail, delegatedCommandsFor: fail, journal, walletFactoryForVet: fail,
    walletAgreement: { rpcUrl, network, journal, obtainPaidWritePermit: fail,
      sourceCapability: { pins: { chainIdentity: genesisHash, network, endpoint: rpcUrl }, transportBinding: { network }, readRpc: fail } },
  });

  const host = await compose(fromPolicy);
  t.after(() => host.close());
  requireApprovedPolicy(host.twoSidedVet);

  // Without maxEncodedWriteBytes, two-sided-composition.mjs records null and compatibility.ts refuses the order.
  const withoutMax = { ...fromPolicy };
  delete withoutMax.maxEncodedWriteBytes;
  const hostMissing = await compose(withoutMax);
  t.after(() => hostMissing.close());
  assert.throws(() => requireApprovedPolicy(hostMissing.twoSidedVet), { code: 'POLICY-NOT-APPROVED' });
});

test('row 5: block catch-up tables are not a purchase, with or without rows, while an operation classifies non-empty', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE operations (id TEXT PRIMARY KEY)');
    db.exec('CREATE TABLE block_catch_up (slot INTEGER PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL, started_at INTEGER NOT NULL)');
    db.exec('CREATE TABLE checked_block_refresh (genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
    assert.equal(classifyPurchaseStoreEmptiness(db), 'no-operations');

    db.prepare('INSERT INTO block_catch_up VALUES (1, ?, ?, ?)').run('owner', 1, 100);
    assert.equal(classifyPurchaseStoreEmptiness(db), 'no-operations');
    db.exec('DELETE FROM block_catch_up');
    assert.equal(classifyPurchaseStoreEmptiness(db), 'no-operations');

    db.prepare('INSERT INTO checked_block_refresh VALUES (?, 1, ?, ?)').run(genesisHash, 'a'.repeat(64), '{}');
    assert.equal(classifyPurchaseStoreEmptiness(db), 'no-operations');
    db.exec('DELETE FROM checked_block_refresh');
    assert.equal(classifyPurchaseStoreEmptiness(db), 'no-operations');

    db.prepare('INSERT INTO operations VALUES (?)').run('op-1');
    assert.equal(classifyPurchaseStoreEmptiness(db), 'non-empty');
  } finally {
    db.close();
  }
});

// The tables of a two-sided purchase store in the form the client creates them, all empty.
function twoSidedStore(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(PURCHASE_STATE_SCHEMA);
  db.exec('ALTER TABLE operations ADD COLUMN vet_operation_id TEXT');
  db.exec(TWO_SIDED_PURCHASE_SCHEMA);
  db.exec(`CREATE TABLE block_catch_up (slot INTEGER PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL, started_at INTEGER NOT NULL);
    CREATE TABLE checked_block_refresh (genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT);
    CREATE TABLE checked_record_starts (genesis_hash TEXT, address TEXT, through_height INTEGER, PRIMARY KEY (genesis_hash, address));
    CREATE TABLE checked_record_proofs (genesis TEXT, job TEXT, mask INTEGER, PRIMARY KEY (genesis, job))`);
  return db;
}
function addChainBlocks(db) {
  db.prepare('INSERT INTO checked_blocks (genesis_hash, height, hash, checked_at) VALUES (?, 1, ?, 1)').run(genesisHash, 'a'.repeat(64));
  db.prepare("INSERT INTO block_catch_up VALUES (1, 'owner', 1, 100)").run();
  db.prepare("INSERT INTO checked_block_refresh VALUES (?, 1, ?, '{}')").run(genesisHash, 'a'.repeat(64));
}

test('a store that holds only public chain blocks is a new one', (t) => {
  const db = twoSidedStore(t);
  assert.equal(classifyPurchaseStoreEmptiness(db), 'no-operations', 'every table of a two-sided store is known');
  addChainBlocks(db);
  assert.equal(classifyPurchaseStoreEmptiness(db), 'no-operations');
});

for (const [name, sql] of [
  ['one row in checked_record_starts', `INSERT INTO checked_record_starts VALUES ('${genesisHash}', 'stor-a', 1)`],
  ['one row in checked_record_proofs', `INSERT INTO checked_record_proofs VALUES ('${genesisHash}', 'job', 1)`],
  ['an unknown table', 'CREATE TABLE another_table (id TEXT)'],
]) {
  test(`a store with chain blocks and ${name} is not a new one`, (t) => {
    const db = twoSidedStore(t);
    addChainBlocks(db);
    assert.equal(classifyPurchaseStoreEmptiness(db), 'no-operations');
    db.exec(sql);
    assert.equal(classifyPurchaseStoreEmptiness(db), 'non-empty');
  });
}

test('row 7: joinTwoSidedBuyer stop awaits selected.close even when catchUp.stop throws', async (t) => {
  const order = [];
  let releaseClose;
  let closeDone = false;
  let failCatchUp = false;
  const closeError = new Error('catchup stop failed');
  fixture.chainOverride = () => ({ getIdentities: fail });
  fixture.composeOverride = async () => ({
    twoSidedVet: {},
    purchaseChecks: {},
    startCatchUp: () => ({
      stop() {
        order.push('catchUp.stop');
        if (failCatchUp) throw closeError;
      },
    }),
    close: () => {
      order.push('selected.close:start');
      return new Promise((resolve) => {
        releaseClose = () => {
          closeDone = true;
          order.push('selected.close:end');
          resolve();
        };
      });
    },
  });
  t.after(() => { fixture.composeOverride = null; fixture.chainOverride = null; });

  const dbStub = { prepare: () => ({ get: () => undefined, all: () => [], run: () => ({ changes: 0 }) }) };
  const makeJoined = () => joinTwoSidedBuyer({
    release: {}, approval: {}, session: {}, owner: {}, listingChain: {}, chainOptions: {},
    db: dbStub, accountId, binding: { profile: {} }, now: () => 1_000,
    walletAgreement: { sourceCapability: { pins: {} } },
  });

  // Clean stop waits for selected.close() after catchUp.stop().
  const clean = await makeJoined();
  clean.start();
  let settled = false;
  const stopping = clean.stop().then(() => { settled = true; });
  await Promise.resolve();
  assert.deepEqual(order, ['catchUp.stop', 'selected.close:start']);
  assert.equal(settled, false);
  assert.equal(closeDone, false);
  releaseClose();
  await stopping;
  assert.equal(settled, true);
  assert.deepEqual(order, ['catchUp.stop', 'selected.close:start', 'selected.close:end']);

  // When catchUp.stop() throws, selected.close() is still awaited and the first error is rethrown.
  order.length = 0;
  closeDone = false;
  failCatchUp = true;
  const failing = await makeJoined();
  failing.start();
  const stopPromise = failing.stop();
  await Promise.resolve();
  assert.deepEqual(order, ['catchUp.stop', 'selected.close:start']);
  assert.equal(closeDone, false);
  releaseClose();
  await assert.rejects(stopPromise, (error) => error === closeError);
  assert.equal(closeDone, true);
  assert.deepEqual(order, ['catchUp.stop', 'selected.close:start', 'selected.close:end']);
});
