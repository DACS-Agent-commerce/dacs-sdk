import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createDelegatedPurchaseApprovalReader, PURCHASE_STATE_SCHEMA } from '../src/index.mjs';
import { copyWithAdmission, installPackedPair } from './helpers/packed-install.mjs';
import { LOADING_MODULES, closureOf, entryPointClosure, ordinaryClosure, packageDir } from './helpers/entry-point-closure.mjs';
import { validateFiles } from '../../../scripts/release-checks.mjs';

const buyerTalkEntry = 'src/host/buyer-talk.mjs';
test('npm pack ships every package entry point, their reviewed import closure and the quiet loading hook', t => {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-client-pack-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const path of ['src', 'package.json', 'README.md', 'LICENSE']) {
    cpSync(join(packageDir, path), join(directory, path), { recursive: true });
  }
  // New plugin or internal files must stay excluded even when present locally.
  for (const path of ['src/public/portal/TEST-unreviewed.mjs', 'src/dacs/TEST-seller-state.mjs',
    'src/config/TEST-unreviewed.mjs', 'src/TEST-unused.mjs', 'FIX-REPORT.md', '.fix-tmp/PR.md', '.rr-tmp/REVIEW.md', '.stack/TEST.md']) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), 'TEST unreviewed content\n');
  }
  const result = spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: directory,
    encoding: 'utf8', maxBuffer: 4 << 20, env: { ...process.env, npm_config_cache: join(directory, '.npm-cache') } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pack] = JSON.parse(result.stdout);
  const files = pack.files.map(file => file.path).sort();
  assert.ok(files.includes('src/drive-completed-public-purchase.mjs'));
  for (const path of files) {
    if (path === 'src/public/portal/embedded-wallet/sdk-provider.mjs') continue; // the session's one reviewed portal module
    if (['src/public/ingress/check.mjs', 'src/public/ingress/network.mjs'].includes(path)) continue; // the reviewed checks of a peer's answers
    assert.doesNotMatch(path, /(?:^|\/)(?:public|portal|portal-intent|config|seller-agent|seller-durable-state|switch-files|FIX-REPORT|\.fix-tmp|\.rr-tmp|\.stack)(?:[/.]|$)/, path);
  }
  const { exports } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const ordinary = ordinaryClosure();
  const extra = new Set();
  for (const [key, entry] of [['./host/buyer-talk', buyerTalkEntry]]) {
    assert.equal(exports[key], './' + entry);
    for (const path of closureOf([entry])) {
      assert.ok(files.includes(path), path);
      if (!ordinary.includes(path)) extra.add(path);
    }
  }
  assert.deepEqual(files.filter(path => !extra.has(path)), [...ordinary, ...LOADING_MODULES, 'package.json', 'README.md', 'LICENSE'].sort());
  for (const path of ['src/dacs/seller-agent-error.mjs', 'src/dacs/seller-transport-auth.mjs', 'src/dacs/seller-session-limits.mjs',
    'src/dacs/seller-session-keys.mjs', 'src/wallet/keyless-effect-boundary.mjs', 'src/dacs/approval-answer.mjs']) {
    assert.ok(!files.includes(path), `${path} stays outside the buyer closure`);
  }
  for (const path of ['src/dacs/purchase-admission-state.mjs', 'src/public-admission.mjs', 'src/host-stop.mjs',
    'src/host/purchase-ops.mjs', 'src/host/purchase-challenges.mjs', 'src/host/local-account.mjs', 'src/host/buyer-host-inputs.mjs', 'src/host/buyer-protocol-inputs.mjs', 'src/host/child-approval-step.mjs',
    'src/host/approval-channel.mjs', 'src/host/paid-send-authorizer.mjs', 'src/host/buyer-enrollment.mjs']) assert.ok(files.includes(path), `${path} ships`);
  assert.ok(!files.some(path => path.endsWith('scripted-approval-channel.mjs')), 'the scripted approval channel stays in the checkout');
});

test('the client packs the buyer record writer and the lazily required seller replies with their dependencies', () => {
  const { files } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const required = closureOf(['src/wallet/buyer-record-create.mjs', 'src/dacs/seller-replies.mjs']);
  assert.deepEqual(required.filter(path => !files.includes(path)), []);
});

test('The client lists each module in its entry point closure', () => {
  const { files: listed } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  assert.deepEqual(entryPointClosure().filter(path => !listed.includes(path)), []);
});

test('the packed client ships the purchase wallet bridge entry and its reviewed closure', () => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  assert.equal(manifest.exports['./purchase/wallet-bridge'], './src/purchase/wallet-bridge.mjs');
  assert.ok(manifest.files.includes('src/purchase/wallet-bridge.mjs'));
  const closure = entryPointClosure();
  for (const path of ['src/purchase/wallet-bridge.mjs', 'src/dacs/demos-sr2-wallet-bridge.mjs', 'src/dacs/demos-sr2-adapter.mjs']) assert.ok(closure.includes(path), `${path} ships`);
  const policy = JSON.parse(readFileSync(join(packageDir, '../../scripts/release-policy.json'), 'utf8'));
  const client = policy.packages.find(entry => entry.name === manifest.name);
  assert.ok(client.requiredExports.includes('./purchase/wallet-bridge'));
  assert.ok(client.allow.includes('src/**/*.mjs'));
});

test('the package files and exact packed entry-point closure include both proof modules', () => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const closure = entryPointClosure();
  for (const path of ['src/dacs/endpoint-proof.mjs', 'src/dacs/listing-eligibility-reader.mjs']) {
    assert.ok(manifest.files.includes(path), `${path} is listed in files`);
    assert.ok(closure.includes(path), `${path} is reached from a package entry point`);
  }
});

test('the packed source reader and delivery options are recorded by the client release policy', t => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const policy = JSON.parse(readFileSync(join(packageDir, '../../scripts/release-policy.json'), 'utf8'));
  const client = policy.packages.find(entry => entry.name === manifest.name);
  for (const [entry, target] of [['./dacs/sr2-receipts', './src/dacs/sr2-receipts.mjs'], ['./wallet/devnet-delivery-transport', './src/wallet/devnet-delivery-transport.mjs'],
    ['./host/buyer-talk', './' + buyerTalkEntry],
    ['./host/buyer-protocol-inputs', './src/host/buyer-protocol-inputs.mjs'],
    ['./host/verified-enrollment-reader', './src/host/verified-enrollment-reader.mjs']]) {
    assert.equal(manifest.exports[entry], target);
    assert.ok(manifest.files.includes(target.slice(2)), `${target} ships`);
    assert.ok(client.requiredExports.includes(entry), `${entry} is a required release export`);
  }
  const cache = mkdtempSync(join(tmpdir(), 'dacs-client-pack-cache-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: packageDir, encoding: 'utf8', maxBuffer: 4 << 20,
    env: { ...process.env, npm_config_cache: cache } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const files = JSON.parse(result.stdout)[0].files.map(file => file.path);
  validateFiles(client, manifest, files);
  assert.throws(() => validateFiles(client, manifest, files.filter(path => path !== 'src/dacs/sr2-receipts.mjs')), /missing packed target: \.\/src\/dacs\/sr2-receipts\.mjs/);
});

test('the packed client ships no session key or wire authentication module, and retains the keyless brand module', t => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const removed = ['src/dacs/seller-session-keys.mjs', 'src/dacs/seller-wire-authentication.mjs'];
  assert.ok(entryPointClosure().includes('src/dacs/keyless-brands.mjs'));
  assert.ok(manifest.files.includes('src/dacs/keyless-brands.mjs'));
  for (const retired of removed) {
    assert.equal(entryPointClosure().includes(retired), false);
    assert.equal(manifest.files.includes(retired), false);
    assert.equal(existsSync(join(packageDir, retired)), false);
  }
  assert.equal(existsSync(join(packageDir, 'src/dacs/keyless-brands.mjs')), true);
  const { app, run } = installPackedPair(t);
  for (const retired of removed) assert.equal(existsSync(join(app, 'node_modules/@kynesyslabs/dacs-client', retired)), false, retired);
  assert.equal(existsSync(join(app, 'node_modules/@kynesyslabs/dacs-client/src/dacs/keyless-brands.mjs')), true);
  writeFileSync(join(app, 'keyless-brands.mjs'), `
    import assert from 'node:assert/strict';
    const client = await import('@kynesyslabs/dacs-client');
    const inputs = await import('@kynesyslabs/dacs-client/host/buyer-protocol-inputs');
    assert.deepEqual(Object.keys(inputs), ['createBuyerProtocolInputs']);
    for (const name of ['registerApprovalPort', 'registerBoundaryStop', 'createSellerSessionKeys', 'createSellerSessionKeysInternal']) assert.equal(name in client, false, name);
    assert.throws(() => import.meta.resolve('@kynesyslabs/dacs-client/src/dacs/keyless-brands.mjs'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  `);
  run(process.execPath, ['keyless-brands.mjs'], app);
});

test('the packed client ships the approval reader and the delegation revision it reads, and the reader reaches no key, signing or wire authentication module and takes no signer', t => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const READER = 'src/host/delegated-approval-reader.mjs', REVISION = 'src/dacs/session-delegation-revision.mjs';
  for (const path of [READER, REVISION]) assert.ok(manifest.files.includes(path), `${path} is listed in files`);
  assert.ok(entryPointClosure().includes(READER), 'the reader is reached from a package entry point');
  const reached = closureOf([READER]);
  assert.ok(reached.includes(REVISION), 'the reader reaches the revision');
  const named = /(?:session-keys|wire-authentication|transport-auth|keystore-[a-z-]+|node-wallet-session|effect-boundary|sdk-provider|paid-approval|keyless-(?:agreement|inner)-transport)\.mjs$/;
  const keyed = /createPrivateKey|generateKeyPair|privateKey|secretKey|mnemonic|passphrase|import\s*\{[^}]*\bsign\b[^}]*\}\s*from\s*['"]node:crypto['"]/;
  const offending = paths => paths.filter(path => named.test(path) || keyed.test(readFileSync(join(packageDir, path), 'utf8')));
  assert.deepEqual(offending(reached), []);
  // Two modules it reaches can call a signer their caller gives them. The reader imports neither, names no signer and takes none.
  assert.doesNotMatch(readFileSync(join(packageDir, READER), 'utf8'), /endpoint-proof|storage-write-recovery|\b(?:signer|sign)\b/);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(PURCHASE_STATE_SCHEMA);
  const inputs = { db, accountId: 'TEST-buyer', purchaseId: `pur_${'0'.repeat(16)}`, binding: {} };
  const reader = createDelegatedPurchaseApprovalReader(inputs), missing = { current: false, code: 'approval_missing' };
  assert.deepEqual([reader.readBeginState(inputs.purchaseId), reader.read(inputs.purchaseId)], [missing, missing]);
  assert.throws(() => createDelegatedPurchaseApprovalReader({ ...inputs, signer: { sign() { assert.fail('a signer was called'); } } }), { name: 'TypeError', message: 'approval_reader_invalid' });
  // The same check finds the modules that open the wallet's key.
  const wallet = offending(closureOf(['src/wallet/node-wallet-session.mjs']));
  for (const path of ['src/wallet/node-wallet-session.mjs', 'src/wallet/keystore-file.mjs']) assert.ok(wallet.includes(path), path);
});

test('the packed client has no keyless boundary subpath, and its installed root exports no seller session key creator', t => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  assert.equal('./effect-boundary' in manifest.exports, false);
  assert.equal(manifest.files.includes('src/wallet/keyless-effect-boundary.mjs'), false);
  const { app, run } = installPackedPair(t);
  writeFileSync(join(app, 'no-keyless-boundary.mjs'), `
    import assert from 'node:assert/strict';
    const client = await import('@kynesyslabs/dacs-client');
    assert.equal(client.createSellerSessionKeys, undefined);
    for (const path of ['effect-boundary', 'src/wallet/keyless-effect-boundary.mjs']) {
      assert.throws(() => import.meta.resolve('@kynesyslabs/dacs-client/' + path), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, path);
    }
  `);
  run(process.execPath, ['no-keyless-boundary.mjs'], app);
});

test('the packed client offers the keyless effect sources at their own subpath, keeps their brand module private, and a history built there reads back after its journal reopens', t => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  assert.equal(manifest.exports['./effect-sources'], './src/wallet/keyless-effect-sources.mjs');
  for (const path of ['src/wallet/keyless-effect-sources.mjs', 'src/wallet/keyless-source-brand.mjs']) {
    assert.ok(manifest.files.includes(path), `${path} ships`);
    assert.ok(entryPointClosure().includes(path), `${path} is reached from an entry point`);
  }
  const { app, run } = installPackedPair(t);
  writeFileSync(join(app, 'effect-sources.mjs'), `
    import assert from 'node:assert/strict';
    import { mkdtempSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
    const subpath = await import('@kynesyslabs/dacs-client/effect-sources');
    assert.deepEqual(Object.keys(subpath), ['createKeylessEffectSources']);
    assert.throws(() => import.meta.resolve('@kynesyslabs/dacs-client/src/wallet/keyless-source-brand.mjs'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    const directory = mkdtempSync(join(tmpdir(), 'packed-keyless-sources-'));
    const path = join(directory, 'journal.sqlite'), binding = { buyer: 'TEST-a' };
    const owner = { acquire: async () => ({ release() {} }), currentLocal: () => ({ TEST: 'local' }) };
    const record = { lane: 'TEST-lane', artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', operationId: 'TEST-operation' };
    const first = openDurableWalletJournal({ path, mode: 'create' });
    const sources = subpath.createKeylessEffectSources({ binding, journal: first, ...owner });
    assert.equal(sources.binding, binding);
    await sources.history.append(record);
    first.close();
    const reopened = openDurableWalletJournal({ path, mode: 'open', expectedJournalId: first.journalId });
    const again = subpath.createKeylessEffectSources({ binding, journal: reopened, ...owner });
    const read = await again.history.readOperation({ lane: 'TEST-lane', operationId: 'TEST-operation' });
    assert.deepEqual(read, [record]);
    assert.throws(() => subpath.createKeylessEffectSources({ binding, journal: { ...reopened }, ...owner }), { code: 'keyless_sources_invalid' });
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  `);
  run(process.execPath, ['effect-sources.mjs'], app);
});

test('packed client contains the wallet history entry and its reachable closure', t => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  assert.equal(manifest.exports['./wallet/effect-history'], './src/wallet/effect-history-public.mjs');
  const closure = entryPointClosure();
  for (const path of ['src/wallet/effect-history-public.mjs', 'src/wallet/effect-history.mjs', 'src/wallet/journal-identity.mjs', 'src/wallet/native-dispatch-history.mjs', 'src/util/deep-freeze.mjs']) {
    assert.ok(closure.includes(path), `${path} is reached from an entry point`);
    assert.ok(manifest.files.includes(path), `${path} ships`);
  }
  const { app, run } = installPackedPair(t);
  writeFileSync(join(app, 'history.mjs'), `
    import assert from 'node:assert/strict';
    const entry = await import('@kynesyslabs/dacs-client/wallet/effect-history');
    assert.deepEqual(Object.keys(entry).sort(), ['classifyDispatchHistory', 'createEffectHistoryReader', 'isNativeWalletLaneKey', 'nativeWalletLaneKey', 'withCheckedOperationHistory']);
    assert.throws(() => import.meta.resolve('@kynesyslabs/dacs-client/wallet/effect-history.mjs'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  `);
  run(process.execPath, ['history.mjs'], app);
});

test('the packed archive offers no admission switch and every packed module sees PURCHASE_ADMISSION testnet-tp1', t => {
  const { app, run } = installPackedPair(t);
  writeFileSync(join(app, 'shipped.mjs'), `
    import assert from 'node:assert/strict';
    import { readdirSync, readFileSync } from 'node:fs';
    const root = new URL('./node_modules/@kynesyslabs/dacs-client/src/', import.meta.url);
    const modules = readdirSync(root, { recursive: true }).filter(path => path.endsWith('.mjs'));
    const definers = modules.filter(path => /PURCHASE_ADMISSION\\s*=(?!=)/.test(readFileSync(new URL(path, root), 'utf8')));
    assert.deepEqual(definers, ['dacs/purchase-admission-state.mjs'], 'only the state module sets the constant');
    for (const path of modules) assert.doesNotMatch(readFileSync(new URL(path, root), 'utf8'), /registerHooks|setPurchaseAdmission|DACS_PURCHASE_ADMISSION/, path);
    const state = await import(new URL('dacs/purchase-admission-state.mjs', root));
    assert.deepEqual(Object.entries(state), [['PURCHASE_ADMISSION', 'testnet-tp1']]);
    const { purchaseActionsAdmitted } = await import(new URL('public-admission.mjs', root));
    const { assertPurchaseActionsAdmitted } = await import(new URL('dacs/action-admission.mjs', root));
    assert.equal(purchaseActionsAdmitted(), true);
    assert.doesNotThrow(() => assertPurchaseActionsAdmitted());
  `);
  run(process.execPath, ['shipped.mjs'], app, { DACS_PURCHASE_ADMISSION: 'held' });
});

test('the packed client includes the incarnation module, ships no lease fixture, and its installed ./wallet/durable-journal entry reclaims a dead holder outside the checkout', t => {
  const { app, run } = installPackedPair(t);
  const entry = "import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';";
  writeFileSync(join(app, 'crash.mjs'), `${entry}
    const journal = openDurableWalletJournal({ path: process.argv[2], mode: 'open' });
    await journal.withWalletLock('TEST-lane', async () => {
      await journal.put('TEST-lane', { stage: 'broadcast-started' });
      console.log('locked');
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => {});
    });
  `);
  writeFileSync(join(app, 'reclaim.mjs'), `${entry}
    import assert from 'node:assert/strict';
    import { readdirSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    const installed = new URL('./node_modules/@kynesyslabs/dacs-client/', import.meta.url);
    assert.ok(readdirSync(new URL('src/wallet/', installed)).includes('holder-incarnation.mjs'));
    const shipped = readdirSync(installed, { recursive: true });
    assert.deepEqual(shipped.filter(path => /(?:^|\\/)holders(?:\\/|$)|\\.sqlite$/.test(path)), [], 'no lease fixture ships');
    const path = new URL('./TEST-journal.sqlite', import.meta.url).pathname;
    openDurableWalletJournal({ path, mode: 'create' }).close();
    const crashed = spawnSync(process.execPath, ['crash.mjs', path], { encoding: 'utf8' });
    assert.equal(crashed.signal, 'SIGKILL', crashed.stderr);
    assert.match(crashed.stdout, /locked/);
    const journal = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs: 0 });
    assert.deepEqual(journal.inspectLocks().map(lock => lock.holder), ['exited']);
    await journal.withWalletLock('TEST-lane', async () => assert.deepEqual(await journal.get('TEST-lane'), { stage: 'broadcast-started' }));
    assert.deepEqual(journal.inspectLocks(), []);
    journal.close();
  `);
  run(process.execPath, ['reclaim.mjs'], app);
});

test('paired packed artifacts with dacs-node supply the schema needed by every buyer factory, and dacs-node resolves to its packed archive', async t => {
  // The held factories are those of the packed client re-held: a copy whose purchase hold constant is 'held'.
  const { app, run, nodeArchive } = installPackedPair(t, { clientDir: copyWithAdmission(t, 'held') });
  await t.test('installed dacs-node is the candidate archive and exports the demos loader', () => {
    const listing = JSON.parse(run('npm', ['ls', '--json', '--all', '@kynesyslabs/dacs-node'], app));
    assert.equal(listing.dependencies['@kynesyslabs/dacs-node'].resolved, nodeArchive);
    run(process.execPath, ['--input-type=module', '-e', "import.meta.resolve('@kynesyslabs/dacs-node/demos-loader');"], app);
  });
  await t.test('installed root resolves the complete diagnostic factory graph', () => {
    run(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      const client = await import('@kynesyslabs/dacs-client');
      for (const name of ['createPurchaseService', 'createProtocolPurchases']) {
        assert.equal(typeof client[name], 'function', name);
      }
    `], app);
  });
  await t.test('installed README example commits or rolls back operation and coordinate writes', () => {
    const readme = readFileSync(join(app, 'node_modules/@kynesyslabs/dacs-client/README.md'), 'utf8');
    const example = /```js\n([\s\S]*?)```/.exec(readme.split('## Factory integration')[1])?.[1];
    assert.ok(example, 'README has an executable factory example');
    writeFileSync(join(app, 'readme-example.mjs'), example);
    writeFileSync(join(app, 'readme-harness.mjs'), `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
      const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
      const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async scope => ({ local: { ...scope.local },
        chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'TEST-authority', sessionId: scope.sessionId, participants: [] }) });
      const rollback = process.argv[2] === 'rollback', NOW = Date.UTC(2030, 0, 1);
      Date.now = () => NOW;
      const sentinel = new Error('TEST-after-operation-write');
      const token = 'TEST-readme-token', accountId = 'TEST-buyer', id = 'TEST-operation';
      const terms = { buyer: { wallet: '0x' + 'b'.repeat(64) }, seller: { payee: '0x' + 'c'.repeat(64) },
        price: { amountOs: '1' }, listing: { listingId: 'TEST-listing', version: 1, contentHash: 'f'.repeat(64) },
        network: 'testnet', rail: 'demos-native:DEM' };
      let connection, diagnosed = false;
      globalThis.host = {
        accountId, token, config: {}, accounts: {}, verifier: {}, chain: { getTransactionFees: async () => 1n }, challenges: {}, dacsProtocol: {},
        admission: { binding, currentLocal: () => ({ ...local }) },
        coordinate: { operationId: id, kind: 'dem-transfer', network: 'testnet', from: 'TEST-buyer',
          nonceFence: 0, expectedNonce: 1, target: 'TEST-seller', amountOs: '1', payload: {} },
        createOperations(db) {
          connection = db;
          const at = new Date(NOW).toISOString(), expires = new Date(NOW + 3600000).toISOString();
          db.prepare('INSERT INTO accounts(id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId,'TEST',accountId,at);
          db.prepare('INSERT INTO operations(id,account_id,kind,idempotency_key,request_hash,status,terms,terms_hash,handoff_token_hash,handoff_expires_at,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(id,accountId,'purchase','TEST','TEST','broadcast_reported',JSON.stringify(terms),'TEST',
              createHash('sha256').update('dacs-handoff-hash:' + token).digest('hex'),expires,expires,at,at);
          const byId = db.prepare('SELECT * FROM operations WHERE id=?');
          const update = db.prepare('UPDATE operations SET state=? WHERE id=? AND status=?');
          const hydrate = () => {
            const row = byId.get(id);
            return { id, accountId, kind: row.kind, status: row.status, terms, termsHash: row.terms_hash,
              state: JSON.parse(row.state), expiresAt: row.expires_at, createdAt: row.created_at, updatedAt: row.updated_at };
          };
          host.operation = hydrate();
          return {
            get: (owner, key) => owner === accountId && key === id ? hydrate() : null,
            getByHandoff: (key, value) => key === id && value === token ? hydrate() : null,
            history: () => {
              assert.equal(db.prepare('SELECT count(*) n FROM write_coordinates').get().n, 1);
              diagnosed = true;
              return [];
            },
            transition(key, from, to, patch) {
              assert.equal(to, from);
              assert.equal(update.run(JSON.stringify(patch.state), key, from).changes, 1);
              if (rollback) throw sentinel;
              return hydrate();
            },
          };
        },
      };
      try {
        if (rollback) await assert.rejects(import('./readme-example.mjs'), error => error === sentinel);
        else await import('./readme-example.mjs');
        assert.ok(connection, 'example constructs host operations after the purchase store');
        assert.equal(connection.prepare('SELECT count(*) n FROM write_coordinates').get().n, rollback ? 0 : 1);
        assert.deepEqual(JSON.parse(connection.prepare('SELECT state FROM operations WHERE id=?').get(id).state),
          rollback ? {} : { hostNote: 'local bookkeeping' });
        assert.equal(diagnosed, !rollback, 'diagnostic runs after successful transaction');
      } finally { connection?.close(); }
    `);
    for (const outcome of ['commit', 'rollback']) run(process.execPath, ['readme-harness.mjs', outcome], app);
  });
  // This consumer has no source-tree imports or test database helper.
  writeFileSync(join(app, 'consumer.mjs'), `
    import assert from 'node:assert/strict';
    Date.now = () => 1700000000000;
    import { DatabaseSync } from 'node:sqlite';
    import { PURCHASE_STATE_SCHEMA, createSqlitePurchaseStore, createCoordinateStore,
      createPurchaseService, createProtocolPurchases, createDeliveryDeadlineWatch } from '@kynesyslabs/dacs-client';
    import { fileURLToPath } from 'node:url';
    import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
    import { openDurableWalletJournal, DurableWalletJournalError } from '@kynesyslabs/dacs-client/wallet/durable-journal';
    // The consumer binds the approved record through its own wire import; the packed client accepts only that.
    const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async scope => ({ local: { ...scope.local },
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'TEST-authority', sessionId: scope.sessionId, participants: [] }) });
    const admission = { binding, currentLocal: () => ({ ...local }) };
    const journalPath = fileURLToPath(new URL('./TEST-journal.sqlite', import.meta.url));
    assert.throws(() => openDurableWalletJournal({ path: journalPath, mode: 'invalid' }), error => error instanceof DurableWalletJournalError && error.code === 'journal-invalid');
    let journal = openDurableWalletJournal({ path: journalPath, mode: 'create' });
    const journalId = journal.journalId, record = { receipt: 'TEST-public-receipt' };
    try { await journal.put('TEST-record', record); } finally { journal.close(); }
    journal = openDurableWalletJournal({ path: journalPath, mode: 'open', expectedJournalId: journalId });
    try { assert.deepEqual(await journal.get('TEST-record'), record); } finally { journal.close(); }
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys=ON');
      db.exec(PURCHASE_STATE_SCHEMA);
      const store = createSqlitePurchaseStore(), coordinates = createCoordinateStore({ db });
      const feeCeiling = { feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n } };
      assert.equal(typeof createPurchaseService({ db, coordinates, config: {}, ops: {}, accounts: {}, verifier: {}, ...feeCeiling,
        challenges: {}, store, purposes: { APPROVE_PURCHASE: 'purchase-approval' }, admission }).verifyDeal, 'function');
      assert.equal(createProtocolPurchases({ db, coordinates, ops: {}, dacsProtocol: {}, store, admission, ...feeCeiling }).actionsAdmitted, false);
      assert.equal(typeof createDeliveryDeadlineWatch({ db, coordinates, ops: {}, store, enabled: true }).observe, 'function');
      db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('buyer','TEST','buyer','TEST');
      const operation = db.prepare('INSERT INTO operations (id,account_id,kind,idempotency_key,request_hash,status,terms,terms_hash,handoff_token_hash,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
      const challenge = db.prepare('INSERT INTO challenges (id,nonce,purpose,binding,message,issued_at,expires_at) VALUES (?,?,?,?,?,?,?)');
      for (const id of ['first','second']) {
        operation.run(id,'buyer','purchase',id,'TEST','broadcast_reported','{}','TEST',id,'TEST','TEST','TEST');
        challenge.run(id,id,'purchase-approval','{}','TEST','TEST','TEST');
        coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: 'TEST-buyer',
          nonceFence: 0, expectedNonce: 1, target: 'TEST-seller', amountOs: '1', payload: {} });
        assert.equal(coordinates.reportHash(id, 'a'.repeat(64)), true);
      }
      // A fully matching host projection is diagnostic in the installed API.
      const hash = 'a'.repeat(64), identity = 'f'.repeat(64), wallet = '0x' + 'b'.repeat(64), payee = '0x' + 'c'.repeat(64);
      const saved = { id: 'first', accountId: 'buyer', kind: 'purchase', status: 'broadcast_reported', termsHash: identity,
        terms: { buyer: { wallet }, seller: { payee }, price: { amountOs: '1' }, network: 'testnet', rail: 'demos-native:DEM',
          listing: { listingId: 'TEST-listing', version: 1, contentHash: identity },
          domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: identity } } };
      const forbidden = () => { throw new Error('host observations cannot authorize a write'); };
      const chain = { network: 'testnet', pinnedIdentity: identity,
        networkIdentity: async () => ({ identity, mode: 'public-chain-read' }),
        observePassiveTransfer: async () => ({ status: 'included', txHash: hash, payer: wallet, payee, amountOs: '1', blockNumber: 10 }),
        observeTransfer: forbidden, getTransaction: forbidden, getTransactionFees: forbidden };
      // Deliberately mis-scoped host seam: the installed client must check ownership.
      let secondaryReads = 0;
      const ops = { get: (_account, id) => id === 'first' ? saved : null,
        getByHandoff: (id, _token) => id === 'first' ? saved : null,
        history: () => { secondaryReads++; return []; }, handoffTokenFor: forbidden,
        transition: forbidden, record: forbidden };
      const service = createPurchaseService({ db, coordinates, config: {}, chain, ops, store, admission,
        settlementAuthority: chain, purposes: { APPROVE_PURCHASE: 'purchase-approval' }, feeCeilingOs: '50000000000' });
      db.prepare('UPDATE operations SET handoff_token_hash=?, terms=?, created_at=?, handoff_expires_at=? WHERE id=?')
        .run((await import('node:crypto')).createHash('sha256').update('dacs-handoff-hash:TEST-token').digest('hex'), JSON.stringify(saved.terms), '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'first');
      await assert.rejects(service.verifyDeal({ accountId: 'buyer', operationId: 'first' }), { code: 'not_found' });
      assert.throws(() => service.status('buyer', 'first'), { code: 'not_found' });
      assert.equal(secondaryReads, 0);
      const snapshot = coordinates.get('first');
      const result = await service.verifyDeal({ accountId: 'buyer', operationId: 'first', token: 'TEST-token', txHash: hash });
      assert.equal(result.verification.outcome, 'readback_only');
      assert.equal(result.verification.authority, 'unqualified_host');
      assert.equal(result.verification.observation.status, 'included', JSON.stringify(result.verification.observation));
      assert.equal(result.verification.termsMatch, true);
      assert.deepEqual(coordinates.get('first'), snapshot);
      assert.equal(db.prepare('SELECT status FROM operations WHERE id=?').get('first').status, 'broadcast_reported');
      assert.equal(db.prepare('SELECT count(*) n FROM wallet_nonce_consumptions').get().n, 0);
      await assert.rejects(service.verifyDeal({ accountId: 'someone-else', operationId: 'first' }), { code: 'not_found' });
      assert.throws(() => service.status('someone-else', 'first'), { code: 'not_found' });
      assert.equal(secondaryReads, 0);
      assert.throws(() => service.portalEvidence({ ...saved, accountId: 'someone-else' }), { code: 'not_found' });
      assert.throws(() => service.portalEvidence('first', 'TEST-wrong-token'), { code: 'not_found' });
      for (const status of ['awaiting_approval', 'approved', 'payment_handoff', 'settled_verified']) {
        saved.status = status;
        db.prepare('UPDATE operations SET status=? WHERE id=?').run(status, 'first');
        assert.equal(service.status('buyer', 'first', 'TEST-token').approvalUrl, null);
        assert.match(service.status('buyer', 'first', 'TEST-token').next, /historical.*held/);
        assert.equal(service.portalEvidence('first', 'TEST-token').actionable, false);
      }
      saved.status = 'broadcast_reported';
      db.prepare('UPDATE operations SET status=? WHERE id=?').run(saved.status, 'first');
      for (const method of ['cancel', 'reportWalletResult', 'protocolRecheck']) {
        await assert.rejects(service[method]({ accountId: 'buyer', operationId: 'first' }), { code: 'profile_not_admitted' });
      }
      const approval = db.prepare('INSERT INTO approvals VALUES (?,?,?,?,?,?,?)');
      approval.run('a','first','first','TEST','TEST','TEST','TEST');
      assert.throws(() => approval.run('b','first','second','TEST','TEST','TEST','TEST'), store.isUniqueViolation);
      assert.throws(() => approval.run('c','second','first','TEST','TEST','TEST','TEST'), store.isUniqueViolation);
      coordinates.recordObservation('first', { txHash: 'a'.repeat(64) }, true);
      assert.throws(() => coordinates.recordObservation('second', { txHash: 'a'.repeat(64) }, true), store.isUniqueViolation);
    } finally { db.close(); }
  `);
  run(process.execPath, ['consumer.mjs'], app);
});

test('documented local packing builds core before skipping pack lifecycle scripts', () => {
  const readme = readFileSync(join(packageDir, 'README.md'), 'utf8');
  const commands = /```sh\n([\s\S]*?)```/.exec(readme)?.[1].trim().split('\n');
  assert.ok(commands, 'local installation command block is present');
  const install = commands.indexOf('npm ci'), build = commands.indexOf('npm run build');
  const pack = commands.findIndex(command => command.startsWith('npm pack --ignore-scripts'));
  assert.ok(install >= 0 && build > install && pack > build, 'fresh clones build dist before packing core');
});

test("no test double or authority fixture is in the client's files or exports", t => {
  const { app, run } = installPackedPair(t);
  writeFileSync(join(app, 'eb-contents.mjs'), `
    import assert from 'node:assert/strict';
    import { readdirSync, readFileSync } from 'node:fs';
    const root = new URL('./node_modules/@kynesyslabs/dacs-client/', import.meta.url);
    const files = readdirSync(root, { recursive: true });
    assert.ok(files.includes('src/wallet/effect-boundary.mjs'));
    for (const file of files) assert.doesNotMatch(file, /fixture|double|test\\//);
    const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
    assert.equal(Object.values(pkg.exports).includes('./src/wallet/effect-boundary.mjs'), false);
    const { createEffectBoundary } = await import(new URL('src/wallet/effect-boundary.mjs', root));
    assert.equal(typeof createEffectBoundary, 'function');
  `);
  run(process.execPath, ['eb-contents.mjs'], app);
});

test('packed and installed outside the checkout, the client ships authority-reader.mjs and every runtime file it imports, no authority or enrollment fixture, and its installed reader runs against a bounded offline transport', t => {
  const { app, run } = installPackedPair(t);
  writeFileSync(join(app, 'authority-contents.mjs'), `
    import assert from 'node:assert/strict';
    import { existsSync, readdirSync, readFileSync } from 'node:fs';
    import { dirname, join, relative, resolve } from 'node:path';
    import { fileURLToPath } from 'node:url';
    import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD as record } from '@kynesyslabs/dacs/wire';
    import { createAuthorityReader } from '@kynesyslabs/dacs-client';
    const root = fileURLToPath(new URL('./node_modules/@kynesyslabs/dacs-client/', import.meta.url));
    for (const file of readdirSync(root, { recursive: true })) assert.doesNotMatch(file, /fixture|double|test\\//);
    const seen = new Set();
    const visit = path => {
      if (seen.has(path)) return;
      seen.add(path);
      assert.ok(existsSync(join(root, path)), path + ' ships');
      for (const [, specifier] of readFileSync(join(root, path), 'utf8').matchAll(/\\b(?:from|import)\\s*['"](\\.[^'"]+)['"]/g)) visit(relative(root, resolve(root, dirname(path), specifier)));
    };
    visit('src/wallet/authority-reader.mjs');
    assert.ok(seen.has('src/wallet/authority-reader.mjs'));
    const claim = 'did:demos:agent:' + '4'.repeat(64);
    const context = { network: record.network, endpoint: 'https://rpc.example.invalid/', transportAuthority: 'TEST-offline-authority', connectionId: 'TEST-offline-connection' };
    const requests = [];
    const authority = { context: () => context, connectionGeneration: () => 'TEST-generation',
      authorityRpc: async body => { requests.push(body.params[0].message); return { result: 200, response: { number: 0, status: 'confirmed', hash: record.chainIdentity, content: {} }, require_reply: false, extra: null }; } };
    const readAuthority = createAuthorityReader({ authority, identityRecord: record, claim: () => claim, listings: { isRegistered: () => false },
      purchases: { findByJobId: () => null }, participantImplementations: { entriesFor: () => [] } });
    const { endpoint, transportAuthority, connectionId } = context;
    const binding = await bindTp1Profile({ record, local: { endpoint, transportAuthority, connectionId }, readAuthority });
    assert.equal(binding.profile.chainIdentity, record.chainIdentity);
    assert.deepEqual([...new Set(requests)], ['getBlockByNumber']);
  `);
  run(process.execPath, ['authority-contents.mjs'], app);
});
