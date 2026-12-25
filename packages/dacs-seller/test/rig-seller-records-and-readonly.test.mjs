import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { contentHash } from '@kynesyslabs/dacs';
import { withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { acceptedMarks, refusedMarks } from '../../../test/rig/network-marks.mjs';
import { SDK_WALLET_ADDRESS, sdkSignedCreate, signMessageAsTestWallet } from './helpers/payment-evidence-wallet-sdk.mjs';
import { fakeNode, silentStderr } from './helpers/rig-test-fixture.mjs';
import { assertKitDataFormat } from '../src/dacs/kit-data-format.mjs';
import { createEffectHistory } from '../src/dacs/effect-history.mjs';
import { createOperationSuspensions } from '../src/dacs/operation-suspension.mjs';
import { createSellerTransportStore } from '../src/dacs/seller-transport-auth.mjs';
import { createPaymentEvidenceWalletJournal } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { publishListingStage, readListingPublication } from '../src/cli/listing-publication-record.mjs';
import { buildUnsignedIdentityBundle } from '../src/dacs/listing.mjs';
import { readOpenOrders } from '../src/cli/doctor-reports.mjs';
import { TESTNET_ADMISSION_LOG_FILE, createTestnetListingAdmissionLog } from '../src/devnet-demo/testnet-listing-admission.mjs';
import { openPartyVetStore, PARTY_VET_STORE_FORMAT } from '../src/devnet-demo/party-vet-store.mjs';
import { openSellerIssuanceJournals } from '../src/devnet-demo/seller-issuance.mjs';
import { SELLER_CONFIG_FILE, SELLER_CONFIG_FORMAT, SELLER_KEY_FILE } from '../src/cli/config.mjs';
import { main } from '../src/cli/main.mjs';
import { retainedCreateAction } from '../src/cli/listing-create-history.mjs';

function makeTempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-rig-rec-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snapshotTree(root) {
  const entries = [];
  const walk = (dir, rel = '') => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const nextRel = rel ? `${rel}/${name}` : name;
      const st = statSync(full);
      if (st.isDirectory()) {
        entries.push({ path: nextRel, kind: 'dir' });
        walk(full, nextRel);
      } else {
        const bytes = readFileSync(full);
        entries.push({ path: nextRel, kind: 'file', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
  };
  walk(root);
  return entries;
}

test('saved seller records carry the rig stamp and refuse mismatched networks in both directions without modifying files', async (t) => {
  const nodeA = await fakeNode(t);
  const nodeB = await fakeNode(t, { sellerOrigins: ['http://127.0.0.1:8797'] });
  const base = makeTempDir(t);
  const rigDir = join(base, 'rig-shop');
  const pubDir = join(base, 'pub-shop');
  mkdirSync(rigDir, { mode: 0o700 });
  mkdirSync(pubDir, { mode: 0o700 });

  const addr = `0x${'1'.repeat(64)}`;
  const seller = `did:demos:agent:${'1'.repeat(64)}`;
  const listingPin = { listingId: 'l-1', version: 1, contentHash: 'b'.repeat(64) };
  const { bundle, bundleHash, message } = buildUnsignedIdentityBundle({ address: addr, presentedAt: 1700000000, sessionNonce: 'a'.repeat(32) });
  const stage1Fields = {
    listingVersion: 1,
    terms: { seller, listingId: 'l-1', displayName: 'Shop', title: 'T', description: 'D', category: 'c', tags: [], publicEndpoint: nodeA.options.sellerOrigins[0], priceDem: '1', deadlineSecAfterCommit: 60 },
    presentedAt: 1700000000, notBefore: 1700000000, notAfter: 1700086400,
    unsignedIdentityBundle: bundle, bundleHash, message,
  };

  // Write rig A records.
  await withRigProfile(nodeA.options.out, async (rig) => {
    await assertKitDataFormat(rigDir);
    const kf = JSON.parse(readFileSync(join(rigDir, 'kit-format.json'), 'utf8'));
    assert.deepEqual(kf.networkProfile, { kind: 'rig', hash: rig.hash });

    await publishListingStage(rigDir, 'l-1', 1, stage1Fields);
    const stages = await readListingPublication(rigDir, 'l-1');
    assert.equal(stages.length, 1);

    const history = createEffectHistory({ dataDirectory: rigDir });
    await history.append('lane-1', { operationId: 'op-1', state: 'observed', pinVersion: rig.record.pinVersion, artifactHash: 'c'.repeat(64) });
    assert.equal((await history.read('lane-1')).length, 1);

    const susp = createOperationSuspensions({ dataDirectory: rigDir, now: () => 1700000000000 });
    await susp.suspend({ operationId: 'op-1', cause: 'seller_stopped', boundary: 'EB1' });
    assert.equal((await susp.latest('op-1')).state, 'suspended');

    mkdirSync(join(rigDir, 'transport'), { mode: 0o700 });
    const tr = createSellerTransportStore({ path: join(rigDir, 'transport', 'transport.sqlite') });
    tr.bind({ seller, listingPin });
    tr.close();
    assert.equal(readOpenOrders(rigDir).status, 'ok');

    const pe = createPaymentEvidenceWalletJournal({
      path: join(rigDir, 'pe.sqlite'), signCreate: async () => {}, broadcast: async () => {},
      readAccountNonce: async () => 0, readTransactionState: async () => ({ state: 'absent' }),
      readNetworkInfo: async () => nodeA.info,
    });
    pe.close();
    const peDb = new Database(join(rigDir, 'pe.sqlite'), { readonly: true });
    const stampRow = peDb.prepare("SELECT value FROM journal_meta WHERE key = 'network_profile'").get();
    peDb.close();
    assert.deepEqual(JSON.parse(stampRow.value), { kind: 'rig', hash: rig.hash });

    const admLog = createTestnetListingAdmissionLog({ dataDirectory: rigDir });
    await admLog.append({ admissionId: 'd'.repeat(64), listingCanonical: '{}', jobId: '01J8N4YV7YVYQ4DB7M8T4C7W0A', artifactKind: 'CompositeVerificationRecord', recordedAt: 1700000000000 });

    const issuanceDir = join(rigDir, 'issuance');
    mkdirSync(issuanceDir, { mode: 0o700 });
    const fakeJournalOpener = ({ path }) => {
      const idx = path.endsWith('node2-transport.sqlite') ? 'a' : path.endsWith('seller-artifacts.sqlite') ? 'b' : 'c';
      return { journalId: idx.repeat(32), close() {} };
    };
    const issuance = await openSellerIssuanceJournals({
      directory: issuanceDir,
      openJournal: fakeJournalOpener,
      now: () => 1700000000000,
    });
    issuance.stateLock.release();
    const binding = JSON.parse(readFileSync(join(issuanceDir, 'evidence', 'seller-issuance-journals.json'), 'utf8'));
    assert.deepEqual(binding.networkProfile, { kind: 'rig', hash: rig.hash });
  }, silentStderr());

  const beforeRefusals = snapshotTree(rigDir);
  const fakeJournalOpener = ({ path }) => {
    const idx = path.endsWith('node2-transport.sqlite') ? 'a' : path.endsWith('seller-artifacts.sqlite') ? 'b' : 'c';
    return { journalId: idx.repeat(32), close() {} };
  };

  // Direction 1: Unselected refuses every rig A record without modifying it.
  await assert.rejects(() => assertKitDataFormat(rigDir), { code: 'kit_store_format_unsupported' });
  await assert.rejects(() => readListingPublication(rigDir, 'l-1'), { code: 'listing_records_disagree' });
  const otherNetwork = { code: 'eb_history_unavailable', message: /belongs to another network profile/ };
  await assert.rejects(() => createEffectHistory({ dataDirectory: rigDir }).read('lane-1'), otherNetwork);
  await assert.rejects(() => createOperationSuspensions({ dataDirectory: rigDir, now: () => 1 }).latest('op-1'), otherNetwork);
  assert.equal(readOpenOrders(rigDir).status, 'unreadable');
  assert.throws(() => createPaymentEvidenceWalletJournal({
    path: join(rigDir, 'pe.sqlite'), signCreate: async () => {}, broadcast: async () => {},
    readAccountNonce: async () => 0, readTransactionState: async () => ({ state: 'absent' }),
  }), { code: 'network_profile_mismatch' });
  await assert.rejects(() => createTestnetListingAdmissionLog({ dataDirectory: rigDir }).append({
    admissionId: 'e'.repeat(64), listingCanonical: '{}', jobId: '01J8N4YV7YVYQ4DB7M8T4C7W0A', artifactKind: 'CompositeVerificationRecord', recordedAt: 1700000000001,
  }), /network_profile_mismatch/);
  await assert.rejects(() => openSellerIssuanceJournals({
    directory: join(rigDir, 'issuance'),
    openJournal: fakeJournalOpener,
    now: () => 1700000000000,
  }), /network_profile_mismatch/);

  // Direction 2: Rig B refuses every rig A record without modifying it.
  await withRigProfile(nodeB.options.out, async () => {
    await assert.rejects(() => assertKitDataFormat(rigDir), { code: 'kit_store_format_unsupported' });
    await assert.rejects(() => readListingPublication(rigDir, 'l-1'), { code: 'listing_records_disagree' });
    await assert.rejects(() => createEffectHistory({ dataDirectory: rigDir }).read('lane-1'), otherNetwork);
    await assert.rejects(() => createOperationSuspensions({ dataDirectory: rigDir, now: () => 1 }).latest('op-1'), otherNetwork);
    assert.equal(readOpenOrders(rigDir).status, 'unreadable');
    assert.throws(() => createPaymentEvidenceWalletJournal({
      path: join(rigDir, 'pe.sqlite'), signCreate: async () => {}, broadcast: async () => {},
      readAccountNonce: async () => 0, readTransactionState: async () => ({ state: 'absent' }),
      readNetworkInfo: async () => nodeB.info,
    }), { code: 'network_profile_mismatch' });
    await assert.rejects(() => openSellerIssuanceJournals({
      directory: join(rigDir, 'issuance'),
      openJournal: fakeJournalOpener,
      now: () => 1700000000000,
    }), /network_profile_mismatch/);
  }, silentStderr());

  // Verify zero files changed during all cross-network refusals!
  assert.deepEqual(snapshotTree(rigDir), beforeRefusals);

  // Direction 3: Public records created unselected are refused under rig A without modifying them.
  await assertKitDataFormat(pubDir);
  mkdirSync(join(pubDir, 'transport'), { mode: 0o700 });
  const pubTr = createSellerTransportStore({ path: join(pubDir, 'transport', 'transport.sqlite') });
  pubTr.bind({ seller, listingPin });
  pubTr.close();
  const pubPe = createPaymentEvidenceWalletJournal({
    path: join(pubDir, 'pe.sqlite'), signCreate: async () => {}, broadcast: async () => {},
    readAccountNonce: async () => 0, readTransactionState: async () => ({ state: 'absent' }),
  });
  pubPe.close();
  const pubBefore = snapshotTree(pubDir);

  await withRigProfile(nodeA.options.out, async () => {
    await assert.rejects(() => assertKitDataFormat(pubDir), { code: 'kit_store_format_unsupported' });
    assert.equal(readOpenOrders(pubDir).status, 'unreadable');
    assert.throws(() => createPaymentEvidenceWalletJournal({
      path: join(pubDir, 'pe.sqlite'), signCreate: async () => {}, broadcast: async () => {},
      readAccountNonce: async () => 0, readTransactionState: async () => ({ state: 'absent' }),
      readNetworkInfo: async () => nodeA.info,
    }), { code: 'network_profile_mismatch' });
  }, silentStderr());
  assert.deepEqual(snapshotTree(pubDir), pubBefore);

  // Recovery mode refuses new writes.
  await withRigRecovery(nodeA.options.out, async () => {
    await assert.rejects(() => publishListingStage(rigDir, 'l-1', 2, { presentationSignature: 'A'.repeat(86) }),
      (err) => err.code === 'rig_profile_invalid' && err.reason === 'read_only');
    await assert.rejects(() => createEffectHistory({ dataDirectory: rigDir }).append('lane-1', { operationId: 'op-2', state: 'observed', pinVersion: 'x', artifactHash: 'c'.repeat(64) }),
      (err) => err.code === 'rig_profile_invalid' && err.reason === 'read_only');
  }, silentStderr());
  assert.deepEqual(snapshotTree(rigDir), beforeRefusals);
});

test('without a profile the admission log skips a line that holds no record and still finds every record after it; a profile refuses such a line', async (t) => {
  const node = await fakeNode(t);
  const dataDirectory = makeTempDir(t), path = join(dataDirectory, TESTNET_ADMISSION_LOG_FILE);
  const record = (digit) => ({ admissionId: digit.repeat(64), listingCanonical: '{}' });
  const lines = ['null', '7', '"TEST"', '[]', '{"admissionId":{"toString":null}}', '{"admissionId":"TEST-torn', JSON.stringify(record('a'))];
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
  const log = createTestnetListingAdmissionLog({ dataDirectory });
  await log.append(record('a'));
  assert.deepEqual(readFileSync(path, 'utf8').split('\n'), [...lines, ''], 'the kept record is found, so nothing is appended');
  await log.append(record('b'));
  assert.deepEqual(readFileSync(path, 'utf8').split('\n'), [...lines, JSON.stringify(record('b')), '']);

  writeFileSync(path, 'null\n', { mode: 0o600 });
  await withRigProfile(node.options.out, () => assert.rejects(createTestnetListingAdmissionLog({ dataDirectory }).append(record('a')), /network_profile_mismatch/), silentStderr());
  assert.equal(readFileSync(path, 'utf8'), 'null\n');
});

test('read-only CLI commands (status, backup, doctor, approvals list) leave the shop folder byte-identical under a rig profile', async (t) => {
  const node = await fakeNode(t);
  const base = makeTempDir(t);
  const shopDir = join(base, 'shop');
  const backupOut = join(base, 'backup-out');
  mkdirSync(shopDir, { mode: 0o700 });

  const cfg = {
    format: SELLER_CONFIG_FORMAT,
    dataDirectory: shopDir,
    keyPath: join(shopDir, SELLER_KEY_FILE),
    rpcUrl: `${node.options.rpc}/`,
    publicOrigin: node.options.sellerOrigins[0],
    listener: { mode: 'proxy', host: '127.0.0.1', port: 8787 },
    directoryOrigin: node.options.directoryOrigins[0],
    networkProfile: { kind: 'rig', file: node.options.out },
    listing: {
      listingId: 'listing-1', displayName: 'Shop', title: 'Report', description: 'Desc',
      category: 'data.report', tags: ['rig'], priceDem: '1', deadlineSecAfterCommit: 300,
    },
    service: { kind: 'fixed-text', text: 'hello' },
    sellerApproval: null,
  };
  writeFileSync(join(shopDir, SELLER_CONFIG_FILE), JSON.stringify(cfg), { mode: 0o600 });
  await withRigProfile(node.options.out, async () => {
    await assertKitDataFormat(shopDir);
  }, silentStderr());

  const before = snapshotTree(shopDir);
  const captureOut = () => {
    const out = { chunks: [], once: () => out };
    out.write = (s, done) => { out.chunks.push(s); done?.(); return true; };
    out.text = () => out.chunks.join('');
    return out;
  };

  // status
  await main(['status', '--data-dir', shopDir], { stdout: captureOut(), stderr: silentStderr() });
  assert.deepEqual(snapshotTree(shopDir), before, 'status must not modify shop folder');

  // approvals list
  await main(['approvals', 'list', '--data-dir', shopDir], { stdout: captureOut(), stderr: silentStderr() });
  assert.deepEqual(snapshotTree(shopDir), before, 'approvals list must not modify shop folder');

  // doctor (no key/node needed to verify read-only shop folder invariants)
  await main(['doctor', '--data-dir', shopDir], { stdout: captureOut(), stderr: silentStderr() });
  assert.deepEqual(snapshotTree(shopDir), before, 'doctor must not modify shop folder');

  // backup on an init shop (no kit-format.json, so only seller.json is required): writes only to --output
  // (with rig stamp in MANIFEST.json and stdout), and leaves all shop stores/config unchanged (holders/ is
  // the process-lifetime kernel lease taken by acquireSellerStateLock and is not a seller store).
  const backupShop = join(base, 'backup-shop');
  mkdirSync(backupShop, { mode: 0o700 });
  const backupCfg = { ...cfg, dataDirectory: backupShop, keyPath: join(backupShop, SELLER_KEY_FILE) };
  writeFileSync(join(backupShop, SELLER_CONFIG_FILE), JSON.stringify(backupCfg), { mode: 0o600 });
  const backupBefore = snapshotTree(backupShop);

  const backupStd = captureOut();
  const backupCode = await main(['backup', '--data-dir', backupShop, '--output', backupOut], { stdout: backupStd, stderr: silentStderr() });
  assert.equal(backupCode, 0);
  const backupAfterWithoutHolders = snapshotTree(backupShop).filter((e) => e.path !== 'holders' && !e.path.startsWith('holders/'));
  assert.deepEqual(backupAfterWithoutHolders, backupBefore, 'backup must not modify shop stores or leave seller-state.lock');
  const manifest = JSON.parse(readFileSync(join(backupOut, 'MANIFEST.json'), 'utf8'));
  assert.deepEqual(manifest.networkProfile, { kind: 'rig', hash: node.hash });
  const stdoutSummary = JSON.parse(backupStd.text().trim());
  assert.deepEqual(stdoutSummary.networkProfile, { kind: 'rig', hash: node.hash });
});

test('a retained Listing confirmation with node attributes is usable only under the profile and only for the same bytes', async (t) => {
  const node = await fakeNode(t);
  const content = { reference_block: 7, transaction_fee: { network_fee: '1', rpc_fee: '1', additional_fee: '0' } };
  const tx = { hash: 'a'.repeat(64), content, signature: { type: 'ed25519', data: 'TEST-signature' } };
  const action = (transaction) => retainedCreateAction({ signed: { tx }, records: [
    { state: 'signed', passId: 'p1' }, { state: 'confirm-started', passId: 'p1' },
    { state: 'confirm-acknowledged', passId: 'p1', gasOperation: null,
      confirmation: { result: 200, response: { data: { valid: true, reference_block: 7, gas_operation: null, transaction } } } },
  ] });
  const attrs = { reference_block: 7, total_fee: '2' };
  const unusable = { code: 'listing_publication_unresolved', detail: 'confirmation-not-usable' };
  assert.deepEqual(action(tx), { action: 'dispatch' });
  assert.deepEqual(action({ ...tx, attrs }), unusable);
  await withRigProfile(node.options.out, async () => {
    assert.deepEqual(action({ ...tx, attrs }), { action: 'dispatch' });
    assert.deepEqual(action({ ...tx, hash: 'e'.repeat(64), attrs }), unusable);
    assert.deepEqual(action({ ...tx, attrs: { ...attrs, total_fee: '3' } }), unusable);
  }, silentStderr());
});

// A party Vet store created with one row under the profile of `node`; `after(work)` runs work in that profile's scope once it has ended.
async function partyVetStoreOf(t, node) {
  const path = join(makeTempDir(t), 'party-vet.sqlite');
  const { store, after } = await withRigProfile(node.options.out, async () => {
    const created = openPartyVetStore({ path, mode: 'create' });
    await created.update('job', () => ({ checkpoint: 'planned' }));
    return { store: created, after: AsyncLocalStorage.snapshot() };
  }, silentStderr());
  t.after(() => store.close());
  return { path, store, after };
}
const rowUnder = (node, path) => withRigProfile(node.options.out, async () => {
  const store = openPartyVetStore({ path, mode: 'open' });
  try { return await store.read('job'); } finally { store.close(); }
}, silentStderr());

test('a party Vet store opens only under the profile it was created with, and one created without a profile only without one', async (t) => {
  const node = await fakeNode(t), other = await fakeNode(t), { path } = await partyVetStoreOf(t, node);
  assert.deepEqual(await rowUnder(node, path), { checkpoint: 'planned' });
  await assert.rejects(rowUnder(other, path), { code: 'journal-integrity' });
  assert.throws(() => openPartyVetStore({ path, mode: 'open' }), { code: 'journal-integrity' });
  assert.deepEqual(await rowUnder(node, path), { checkpoint: 'planned' }, 'a refused opening changes nothing');

  const plainPath = join(makeTempDir(t), 'party-vet.sqlite'), plain = openPartyVetStore({ path: plainPath, mode: 'create' });
  t.after(() => plain.close());
  await plain.update('job', () => ({ checkpoint: 'plain' }));
  await assert.rejects(rowUnder(node, plainPath), { code: 'journal-integrity' });
  assert.deepEqual(await plain.read('job'), { checkpoint: 'plain' });
});

test('an open party Vet store is neither read nor changed under another profile or under none', async (t) => {
  const node = await fakeNode(t), other = await fakeNode(t), { path, store } = await partyVetStoreOf(t, node);
  const use = async () => {
    await assert.rejects(async () => store.read('job'), { code: 'network_profile_mismatch' });
    await assert.rejects(async () => store.update('job', () => ({ checkpoint: 'changed' })), { code: 'network_profile_mismatch' });
  };
  await withRigProfile(other.options.out, use, silentStderr());
  await use();
  assert.deepEqual(await rowUnder(node, path), { checkpoint: 'planned' });
});

test('an open party Vet store is not changed after its profile ended, and stays readable', async (t) => {
  const node = await fakeNode(t), { store, after } = await partyVetStoreOf(t, node);
  await assert.rejects(after(async () => store.update('job', () => ({ checkpoint: 'changed' }))), { code: 'rig_profile_invalid' });
  assert.deepEqual(await after(async () => store.read('job')), { checkpoint: 'planned' });
});

// Reads and changes the metadata table `table` of the SQLite file at `path`, as another program would.
function metadataOf(path, table) {
  const withFile = (work) => { const db = new Database(path); try { return work(db); } finally { db.close(); } };
  return {
    rows: () => withFile((db) => Object.fromEntries(db.prepare(`SELECT key, value FROM ${table}`).all().map((row) => [row.key, row.value]))),
    write: (key, value) => withFile((db) => db.prepare(`INSERT OR REPLACE INTO ${table} (key, value) VALUES (?, ?)`).run(key, value)),
    remove: (key) => withFile((db) => db.prepare(`DELETE FROM ${table} WHERE key = ?`).run(key)),
  };
}

// The network mark in that table.
function savedMark(path, table) {
  const metadata = metadataOf(path, table);
  return { read: () => metadata.rows().network_profile, write: (value) => metadata.write('network_profile', value), remove: () => metadata.remove('network_profile') };
}

test('a party Vet store works with its network mark in either member order, keeps that text, and refuses any other mark', async (t) => {
  const node = await fakeNode(t), { path, store } = await partyVetStoreOf(t, node), integrity = { code: 'journal-integrity' };
  store.close();
  const mark = savedMark(path, 'meta'), open = () => openPartyVetStore({ path, mode: 'open' });
  await withRigProfile(node.options.out, async (rig) => {
    const [first, second] = acceptedMarks(rig.hash);
    assert.equal(mark.read(), first);
    let checkpoint = 'planned';
    for (const text of [first, second]) {
      mark.write(text);
      const opened = open();
      try {
        assert.deepEqual(await opened.read('job'), { checkpoint });
        checkpoint = text;
        await opened.update('job', () => ({ checkpoint }));
        assert.deepEqual(await opened.read('job'), { checkpoint });
      } finally { opened.close(); }
      assert.equal(mark.read(), text);
    }
    for (const [what, text] of refusedMarks(rig.hash)) {
      mark.write(text);
      assert.throws(open, integrity, what);
      assert.equal(mark.read(), text, what);
    }
    mark.remove();
    assert.throws(open, integrity, 'no mark under a profile');
    mark.write(second);
  }, silentStderr());
  assert.throws(open, integrity, 'a mark without a profile');
  mark.remove();
  open().close();
});

// A private copy of the party Vet store in fixtures/party-vet-store-mark-as-format.sqlite, and `under(work)` to run work under the test profile
// it is marked for. An earlier own-network build of this SDK, which is not in this repository's history, wrote that file: under a test profile
// openPartyVetStore({ path, mode: 'create' }) made the store, update() saved TEST-job-1, TEST-job-2 and TEST-job-1 again, and close() ended it.
// The copy differs from it in one value: the profile hash in the `format` row is that of a profile made at run time. The totals row and both
// jobs stay as the earlier build wrote them; their digests do not cover the mark.
async function storeWithMarkAsFormat(t) {
  const node = await fakeNode(t), path = join(makeTempDir(t), 'party-vet.sqlite'), metadata = metadataOf(path, 'meta');
  const under = (work) => withRigProfile(node.options.out, work, silentStderr());
  writeFileSync(path, readFileSync(new URL('./fixtures/party-vet-store-mark-as-format.sqlite', import.meta.url)), { mode: 0o600 });
  await under((rig) => metadata.write('format', metadata.rows().format.replace(/[0-9a-f]{64}/, rig.hash)));
  return { path, metadata, under };
}
// Opening `path` is refused as an unknown layout and leaves the metadata as it was.
function assertLayoutRefused({ path, metadata }, what) {
  const before = metadata.rows();
  assert.throws(() => openPartyVetStore({ path, mode: 'open' }), { code: 'journal-integrity', message: 'the party Vet store format, version or identity is not recognized' }, what);
  assert.deepEqual(metadata.rows(), before, what);
}

test('a party Vet store with its network mark as the format opens under its profile, reads and saves jobs, and keeps that layout', async (t) => {
  const { path, metadata, under } = await storeWithMarkAsFormat(t);
  const jobs = [['TEST-job-1', { checkpoint: 'signed' }], ['TEST-job-2', { checkpoint: 'planned', note: 'second test job' }]];
  await under(async (rig) => {
    const written = metadata.rows(), [first, second] = acceptedMarks(rig.hash);
    assert.deepEqual(Object.keys(written).sort(), ['format', 'store_id', 'totals', 'version']);
    assert.equal(written.format, first);
    for (const format of [first, second]) {
      metadata.write('format', format);
      const bytes = readFileSync(path);
      openPartyVetStore({ path, mode: 'open' }).close();
      assert.deepEqual(readFileSync(path), bytes, 'opening leaves the file as it is');
      const before = metadata.rows(), store = openPartyVetStore({ path, mode: 'open' });
      try {
        assert.deepEqual(await store.entries(), jobs);
        for (const [key, row] of jobs) assert.deepEqual(await store.read(key), row);
        assert.deepEqual(metadata.rows(), before, 'opening writes nothing');
        const saved = `TEST-job-${jobs.length + 1}`;
        await store.update(saved, () => ({ checkpoint: 'planned' }));
        jobs.push([saved, { checkpoint: 'planned' }]);
        assert.deepEqual(await store.entries(), jobs);
      } finally { store.close(); }
      const { totals, ...kept } = metadata.rows(), { totals: earlier, ...others } = before;
      assert.deepEqual(kept, others);
      assert.notEqual(totals, earlier);
    }
  });
});

test('a party Vet store with another network\'s mark as the format is refused', async (t) => {
  const store = await storeWithMarkAsFormat(t);
  await store.under((rig) => {
    for (const [what, text] of refusedMarks(rig.hash)) {
      store.metadata.write('format', text);
      assertLayoutRefused(store, what);
    }
  });
});

test('a party Vet store with its network mark both as the format and in its own row is refused', async (t) => {
  const store = await storeWithMarkAsFormat(t);
  await store.under((rig) => {
    for (const mark of acceptedMarks(rig.hash)) {
      store.metadata.write('network_profile', mark);
      assertLayoutRefused(store, mark);
    }
  });
});

test('a party Vet store with the fixed format name and no network mark is refused under a profile', async (t) => {
  const store = await storeWithMarkAsFormat(t);
  store.metadata.write('format', PARTY_VET_STORE_FORMAT);
  await store.under(() => assertLayoutRefused(store));
});

test('a party Vet store with a network mark as the format is refused without a profile', async (t) => {
  assertLayoutRefused(await storeWithMarkAsFormat(t));
});

test('a party Vet store with its network mark as the format and any further metadata row is refused', async (t) => {
  const store = await storeWithMarkAsFormat(t);
  store.metadata.write('TEST-row', 'TEST-value');
  await store.under(() => assertLayoutRefused(store));
});

test('a payment-evidence journal works with its network mark in either member order, keeps that text, and refuses any other mark', async (t) => {
  const node = await fakeNode(t), path = join(makeTempDir(t), 'pe.sqlite'), mismatch = { code: 'network_profile_mismatch' };
  const mark = savedMark(path, 'journal_meta');
  const inputFor = (jobId) => {
    const artifact = { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success' };
    return { logicalAddress: `dacs4:evidence:${jobId}:demos-native:DEM:1`, artifact, writer: `did:demos:agent:${SDK_WALLET_ADDRESS.slice(2)}`,
      artifactKind: 'SettlementEvidence', jobId, receiptContentHash: contentHash(artifact) };
  };
  // Each opening signs at the nonce after `nonce`, as a wallet does whose earlier writes the chain has executed.
  const openAt = (nonce, rig) => createPaymentEvidenceWalletJournal({
    path, broadcast: async () => ({ accepted: true }),
    signCreate: async (input) => {
      const { hash, content } = await sdkSignedCreate(input, { nonce: nonce + 1, timestamp: 1700000000000,
        prepare: (create) => Object.assign(create, { network: 'demos-testnet', chainIdentity: rig.chain.genesisHash }) });
      const signature = await signMessageAsTestWallet(`demos-tx:v1:${rig.signatureChainId}:${hash}`);
      return { signedTransaction: JSON.stringify({ hash, content, signature }), txHash: hash, nonce: nonce + 1 };
    },
    readAccountNonce: async () => ({ nonce, blockHeight: 2 }),
    readTransactionState: async () => ({ state: 'absent', checkedThroughBlock: 2 }),
    readNetworkInfo: async () => ({ ...node.info, forks: { ...node.info.forks, osDenomination: { activated: true } } }),
  });

  await withRigProfile(node.options.out, async (rig) => {
    const [first, second] = acceptedMarks(rig.hash);
    openAt(0, rig).close();
    assert.equal(mark.read(), first);
    const kept = [];
    for (const [nonce, text] of [first, second].entries()) {
      mark.write(text);
      const journal = openAt(nonce, rig), input = inputFor(`job-mark-${nonce}`);
      try {
        const { status, txHash } = await journal.anchorEvidence(input);
        assert.equal(status, 'submitted');
        kept.push([input.logicalAddress, txHash]);
        for (const [logicalAddress, hash] of kept) assert.equal((await journal.readSignedProjection({ logicalAddress })).hash, hash);
      } finally { journal.close(); }
      assert.equal(mark.read(), text);
    }
    for (const [what, value] of [...refusedMarks(rig.hash), ['bytes instead of text', Buffer.from(first)]]) {
      mark.write(value);
      assert.throws(() => openAt(2, rig), mismatch, what);
      assert.deepEqual(mark.read(), value, what);
    }
    mark.remove();
    assert.throws(() => openAt(2, rig), mismatch, 'no mark under a profile');
    mark.write(second);
  }, silentStderr());
  assert.throws(() => openAt(2), mismatch, 'a mark without a profile');
  mark.remove();
  openAt(2).close();
});
