import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { activeRig, assertRigWrite, withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { TP1_APPROVED_IDENTITY_RECORD, rememberNetwork } from '@kynesyslabs/dacs/wire';
import { fakeNode } from '../../../test/rig/fake-node.mjs';
import { SELLER_CONFIG_FILE, SELLER_CONFIG_FORMAT, SELLER_KEY_FILE, parseSellerConfig, sellerEnrollmentTrustPin } from '../src/cli/config.mjs';
import { main } from '../src/cli/main.mjs';

function makeConfig(dataDirectory, overrides = {}) {
  return {
    format: SELLER_CONFIG_FORMAT,
    dataDirectory,
    keyPath: join(dataDirectory, SELLER_KEY_FILE),
    rpcUrl: 'https://node.example/',
    publicOrigin: 'https://shop.example',
    listener: { mode: 'proxy', host: '127.0.0.1', port: 8787 },
    directoryOrigin: 'https://directory.example',
    listing: {
      listingId: 'listing-1', displayName: 'Shop', title: 'Report', description: 'Desc',
      category: 'data.report', tags: ['rig'], priceDem: '1', deadlineSecAfterCommit: 300,
    },
    service: { kind: 'fixed-text', text: 'hello' },
    sellerApproval: null,
    ...overrides,
  };
}

function makeTempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-rig-cli-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const silentErr = () => {
  const chunks = [];
  return { write(text) { chunks.push(text); }, text: () => chunks.join('') };
};

test('parseSellerConfig enforces networkProfile scope matching in both directions', async (t) => {
  const node = await fakeNode(t);
  const other = await fakeNode(t, { sellerOrigins: ['http://127.0.0.1:8797'] });
  const dir = makeTempDir(t);
  const rigConfig = makeConfig(dir, {
    networkProfile: { kind: 'rig', file: node.options.out },
    rpcUrl: `${node.options.rpc}/`,
    publicOrigin: node.options.sellerOrigins[0],
    directoryOrigin: node.options.directoryOrigins[0],
  });
  const rigBytes = Buffer.from(JSON.stringify(rigConfig));
  const publicBytes = Buffer.from(JSON.stringify(makeConfig(dir)));
  for (const commitOnSignature of [true, null, 1, 'true']) {
    assert.throws(() => parseSellerConfig(Buffer.from(JSON.stringify(makeConfig(dir, { commitOnSignature })))), { field: 'commitOnSignature' });
  }
  assert.equal(parseSellerConfig(Buffer.from(JSON.stringify(makeConfig(dir, { commitOnSignature: false })))).commitOnSignature, false);

  // Config with networkProfile read outside a rig scope is refused.
  assert.throws(() => parseSellerConfig(rigBytes), (err) => err.code === 'seller_config_invalid' && err.field === 'networkProfile');

  // Config without networkProfile read inside a rig scope is refused.
  await withRigProfile(node.options.out, async (rig) => {
    assert.throws(() => parseSellerConfig(publicBytes), (err) => err.code === 'seller_config_invalid' && err.field === 'networkProfile');

    // Config naming a different profile file inside this scope is refused.
    const wrongProfile = Buffer.from(JSON.stringify({ ...rigConfig, networkProfile: { kind: 'rig', file: other.options.out } }));
    assert.throws(() => parseSellerConfig(wrongProfile), (err) => err.code === 'seller_config_invalid' && err.field === 'networkProfile');

    // Public genesis is refused under a rig profile (both with rpcUrl and without).
    const publicGenesis = Buffer.from(JSON.stringify({ ...rigConfig, rpcChainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }));
    assert.throws(() => parseSellerConfig(publicGenesis), (err) => err.code === 'seller_config_invalid');
    const publicGenesisNoRpc = Buffer.from(JSON.stringify({ ...rigConfig, rpcUrl: null, rpcChainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }));
    assert.throws(() => parseSellerConfig(publicGenesisNoRpc), (err) => err.code === 'seller_config_invalid' && err.field === 'rpcChainIdentity');

    // Matching rig config succeeds and fills chain identity and attestation pin.
    const parsed = parseSellerConfig(rigBytes);
    assert.equal(parseSellerConfig(Buffer.from(JSON.stringify({ ...rigConfig, commitOnSignature: true }))).commitOnSignature, true);
    assert.equal(parsed.rpcChainIdentity, rig.chain.genesisHash);
    assert.equal(parsed.enrollmentAttestationKey, rig.enrollmentAttestationKey);
    assert.deepEqual(sellerEnrollmentTrustPin(parsed), { chainIdentity: rig.chain.genesisHash, publicKey: rig.enrollmentAttestationKey });
  }, silentErr());

  // Also readable under withRigRecovery.
  await withRigRecovery(node.options.out, async (rig) => {
    const parsed = parseSellerConfig(rigBytes);
    assert.equal(parsed.rpcChainIdentity, rig.chain.genesisHash);
  }, silentErr());
});

test('cli main enters write scope for write commands and read-only scope for read-only commands before command runs', async (t) => {
  const node = await fakeNode(t);
  const dir = makeTempDir(t);
  const outDir = join(dir, 'backup-out');
  mkdirSync(outDir, { mode: 0o700 });
  const cfg = makeConfig(dir, {
    networkProfile: { kind: 'rig', file: node.options.out },
    rpcUrl: `${node.options.rpc}/`,
    publicOrigin: node.options.sellerOrigins[0],
    directoryOrigin: node.options.directoryOrigins[0],
  });
  writeFileSync(join(dir, SELLER_CONFIG_FILE), JSON.stringify(cfg));

  const observed = [];
  const capture = (name) => ({
    operands: name === 'approvals',
    options: name === 'backup' ? ['--output'] : undefined,
    async run() {
      const rig = activeRig();
      let writable = true;
      try { assertRigWrite(); } catch (err) { writable = err.reason; }
      observed.push({ name, hash: rig?.hash, readOnly: rig?.readOnly, writable });
      return 0;
    },
  });
  const commands = {
    status: capture('status'),
    backup: capture('backup'),
    doctor: capture('doctor'),
    approvals: capture('approvals'),
    start: capture('start'),
    'session-key': capture('session-key'),
  };

  const err = silentErr();
  assert.equal(await main(['status', '--data-dir', dir], { stderr: err, commands }), 0);
  assert.equal(await main(['backup', '--data-dir', dir, '--output', outDir], { stderr: err, commands }), 0);
  assert.equal(await main(['doctor', '--data-dir', dir], { stderr: err, commands }), 0);
  assert.equal(await main(['approvals', 'list', '--data-dir', dir], { stderr: err, commands }), 0);
  assert.equal(await main(['approvals', 'approve', 'abc', '--data-dir', dir], { stderr: err, commands }), 0);
  assert.equal(await main(['start', '--data-dir', dir], { stderr: err, commands }), 0);
  assert.equal(await main(['session-key', '--data-dir', dir], { stderr: err, commands }), 0);

  // Read-only commands enter withRigRecovery (readOnly: true, assertRigWrite throws read_only).
  for (const row of observed.slice(0, 4)) {
    assert.equal(row.hash, node.hash, `${row.name} sees profile hash`);
    assert.equal(row.readOnly, true, `${row.name} is read-only`);
    assert.equal(row.writable, 'read_only', `${row.name} forbids writes`);
  }
  // Write commands enter withRigProfile (readOnly: false, writable).
  for (const row of observed.slice(4)) {
    assert.equal(row.hash, node.hash, `${row.name} sees profile hash`);
    assert.equal(row.readOnly, false, `${row.name} is writable`);
    assert.equal(row.writable, true, `${row.name} allows writes`);
  }
  // Outside main(), no scope leaks.
  assert.equal(activeRig(), undefined);
});

test('cli main without networkProfile stays unselected even when operator key env is set', async (t) => {
  await fakeNode(t); // sets DACS_RIG_OPERATOR_PUBLIC_KEY in env
  const dir = makeTempDir(t);
  writeFileSync(join(dir, SELLER_CONFIG_FILE), JSON.stringify(makeConfig(dir)));
  let seen = 'unset';
  const commands = { status: { async run() { seen = activeRig(); return 0; } } };
  assert.equal(await main(['status', '--data-dir', dir], { stderr: silentErr(), commands }), 0);
  assert.equal(seen, undefined);
});

test('cli start keeps scope open while an in-flight request drains and refuses late unawaited work after stop', async (t) => {
  const node = await fakeNode(t);
  const dir = makeTempDir(t);
  writeFileSync(join(dir, SELLER_CONFIG_FILE), JSON.stringify(makeConfig(dir, {
    networkProfile: { kind: 'rig', file: node.options.out },
    rpcUrl: `${node.options.rpc}/`,
    publicOrigin: node.options.sellerOrigins[0],
    directoryOrigin: node.options.directoryOrigins[0],
  })));

  let finishRequest;
  const inFlightDone = new Promise((resolve) => { finishRequest = resolve; });
  let startedGuard = null;
  let insideDuringDrain = null;
  let lateWriteError = null;
  let releaseLate;
  const lateGate = new Promise((resolve) => { releaseLate = resolve; });

  const commands = {
    start: {
      async run() {
        startedGuard = rememberNetwork();
        // Simulated in-flight request awaited before start resolves (as stopHost waits for host.idle/close).
        const activeRequest = inFlightDone.then(() => {
          startedGuard.assertWrite();
          insideDuringDrain = activeRig()?.hash;
        });
        // Simulated unawaited late work firing after start resolves and scope closes.
        const unawaited = lateGate.then(() => {
          try { startedGuard.assertWrite(); } catch (err) { lateWriteError = err; }
        });
        // Stop arrives while request is still running; start awaits request completion.
        setImmediate(() => finishRequest());
        await activeRequest;
        void unawaited;
        return 0;
      },
    },
  };

  assert.equal(await main(['start', '--data-dir', dir], { stderr: silentErr(), commands }), 0);
  assert.equal(insideDuringDrain, node.hash);
  // After start settles and scope closes, late unawaited work is refused.
  releaseLate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(lateWriteError, 'late unawaited write must throw after scope closes');
  assert.equal(lateWriteError.code, 'rig_profile_invalid');
  assert.equal(lateWriteError.reason, 'profile_mismatch');
});
