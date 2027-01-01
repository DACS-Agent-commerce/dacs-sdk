// The saved order is a two-sided one, so this file and the child processes it starts run in the private build.
import '../wire/privateProfile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { world } from './directed-vet-world.mjs';

const { TP1_APPROVED_IDENTITY_RECORD: profile, TP1_PROFILE_ID, TP1_PROFILE_REVISION, TP1_BASE_REVISION,
  TESTNET_PROFILE_TP1 } = await import('@kynesyslabs/dacs/wire');
const buyerStart = {
  jobId: '1'.repeat(26), network: profile.network,
  wireProfile: { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
    chainIdentity: profile.chainIdentity, pinVersion: profile.pinVersion, modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1' },
};
async function course(path, at) {
  const registry = new DatabaseSync(path + '.registry');
  try {
    const w = await world(path, at, undefined, { buyerStart: { ...buyerStart, registry } });
    return { ...w, registry };
  } catch (error) {
    registry.close();
    throw error;
  }
}

async function planFor(w) {
  const { setPurchaseAdmission } = await import('../../packages/dacs-client/test/helpers/purchase-admission-double.mjs');
  const { readOnlyBoundary } = await import('../../packages/dacs-client/test/helpers/read-only-boundary.mjs');
  const { LOCAL } = await import('../../packages/dacs-client/test/fixtures/tp1-authority-reader.mjs');
  const { createDevnetAgreementTransport } = await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');
  const { createProtocolPurchases } = await import('../../packages/dacs-client/src/dacs/protocol-purchases.mjs');
  const unexpected = () => assert.fail('unexpected wallet operation');
  const journal = { ...w.journal, get: unexpected, put: unexpected, entries: async () => [], withWalletLock: unexpected };
  const expected = { network: profile.network, chainIdentity: profile.chainIdentity, pinVersion: profile.pinVersion,
    endpoint: LOCAL.endpoint, transportAuthority: LOCAL.transportAuthority };
  const sourceCapability = createDevnetAgreementTransport({ expected, boundary: readOnlyBoundary, journal, fetchImpl: unexpected,
    transportOwner: { getContext: unexpected, acquireConnectionFence: unexpected } });
  setPurchaseAdmission('testnet-tp1');
  const protocol = createProtocolPurchases({ db: w.db, ops: w.ops, store: w.store, now: w.now,
    dacsProtocol: { twoSidedVet: w.capability, walletAgreement: { sourceCapability, journal, bridgeFor: unexpected } } });
  assert.deepEqual(await protocol.usePaymentClock(w.payClock), []);
  return () => assert.rejects(protocol.planRequest(w.get()), { code: 'vet_not_passed' });
}

const die = () => process.kill(process.pid, 'SIGKILL');
const answer = db => db.prepare('SELECT state, why FROM identity_challenges').get();
const row = db => JSON.parse(db.prepare('SELECT value FROM directed_vet_rows').get()?.value ?? 'null');

function interrupt(db, at) {
  const exec = db.exec.bind(db);
  db.exec = sql => {
    if (sql === 'COMMIT' && at === 'inside' && answer(db)?.state === 'accepted') die();
    exec(sql);
    if (sql !== 'COMMIT') return;
    if (at === 'attempted' && answer(db)?.state === at) die();
    if (at === 'pinned' && db.prepare("SELECT 1 FROM operation_events WHERE type = 'recipes_pinned'").get()) die();
    if (at === 'decided' && row(db)) die();
  };
}

async function resume(path, at) {
  const w = await course(path, at);
  try {
    const plan = await planFor(w);
    await plan();
    if (at === 'planned') die();
    interrupt(w.db, at);
    w.state.twoMethods = true;
    if (at === 'both') {
      w.state.keepBoth = true;
      await assert.rejects(w.context(), { code: 'credential_state_unknown' });
      assert.equal(row(w.db), null);
      assert.equal(w.db.prepare('SELECT vet_operation_id FROM operations').get().vet_operation_id, null);
      for (const table of ['credential_reads', 'credential_passes']) {
        assert.equal(w.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
      }
      assert.equal(w.get().status, 'agreement_pending');
      assert.equal(w.state.writes, 0);
      die();
    }
    await assert.rejects(w.context(), { code: 'vet_signature_required' });
    await plan();
    assert.equal(row(w.db).body.overallDecision, 'pass');
    const view = await w.joined.view(w.get());
    for (const side of [view.buyerAboutSeller, view.sellerAboutBuyer]) assert.equal(side.result, 'not known yet');
    assert.equal(w.get().status, 'agreement_pending');
    assert.equal(w.get().state.protocol.planned, undefined);
    assert.equal(w.state.writes, 0);
    if (at === 'reviewed') die();
  } finally { w.registry.close(); w.db.close(); }
}

function killAt(path, at) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'restart', path, at], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', at + ' ' + child.stderr);
}

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vet-course-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'purchase.sqlite');
}

if (process.argv[2] === 'restart') {
  await resume(process.argv[3], process.argv[4]);
} else {
  test('restarting each purchase step keeps the same check and holds the agreement', async t => {
    const path = database(t);
    let hash;
    for (const phase of ['planned', 'issued', 'accepted', 'checkpoint', 'pinned', 'both', 'decided', 'reviewed']) {
      killAt(path, phase);
      const db = new DatabaseSync(path), registry = new DatabaseSync(path + '.registry', { readOnly: true });
      try {
        const { protocol } = JSON.parse(db.prepare('SELECT state FROM operations').get().state);
        assert.deepEqual(protocol.sellerProfile, buyerStart.wireProfile);
        assert.equal(answer(db)?.state === 'accepted', Boolean(protocol.versionAdmission.admittedAt));
        const claim = registry.prepare('SELECT claim FROM test_registry').get();
        if (phase === 'checkpoint') hash = JSON.parse(claim.claim).data.snapshotHash;
        if (hash) assert.equal(JSON.parse(claim.claim).data.snapshotHash, hash);
        if (phase === 'pinned' || row(db)) assert.equal(protocol.recipeSnapshotHash, hash);
        if (row(db)) {
          const { credentials } = JSON.parse(db.prepare('SELECT answer FROM credential_reads').get().answer);
          assert.deepEqual(credentials.map(c => [c.claim, c.method, c.decision]), [
            ['domain:example.org', 'demos-gcr-domain', 'pass'], ['domain:example.org', 'dns-txt', 'fail'],
          ]);
          assert.deepEqual(db.prepare('SELECT method FROM credential_passes').all().map(r => r.method), ['demos-gcr-domain']);
          assert.equal(row(db).registryHash, hash);
          assert.equal(row(db).signature, null);
          assert.equal(row(db).writing, false);
        }
      } finally { registry.close(); db.close(); }
    }
    await resume(path);
    const db = new DatabaseSync(path), registry = new DatabaseSync(path + '.registry', { readOnly: true });
    try {
      for (const table of ['identity_challenges', 'test_registry', 'credential_reads', 'directed_vet_rows']) {
        const source = table === 'test_registry' ? registry : db;
        assert.equal(source.prepare('SELECT count(*) n FROM ' + table).get().n, 1);
      }
      for (const event of ['seller_admitted', 'recipes_pinned', 'vet_records_pending']) {
        assert.equal(db.prepare('SELECT count(*) n FROM operation_events WHERE type = ?').get(event).n, 1);
      }
      assert.equal(row(db).signature, null);
    } finally { registry.close(); db.close(); }
  });

  test('an interrupted check leaves neither acceptance nor admission', async t => {
    for (const phase of ['attempted', 'inside']) {
      const path = database(t);
      killAt(path, phase);
      const w = await course(path);
      try {
        assert.deepEqual({ ...answer(w.db) }, { state: 'failed', why: 'check-lost' });
        assert.equal(w.get().state.protocol.versionAdmission.admittedAt, undefined);
        assert.equal(row(w.db), null);
        assert.equal(w.get().status, 'cancelled');
        assert.equal(w.state.writes, 0);
      } finally { w.registry.close(); w.db.close(); }
    }
  });
}
