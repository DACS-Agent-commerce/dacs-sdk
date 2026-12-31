import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import {
  capture,
  PHASE1_MODULE_VERSIONS,
  PHASE1_PROFILE_REVISION,
  profileGate,
} from '@kynesyslabs/dacs/ingress/v1';
import {
  TP1_APPROVED_IDENTITY_RECORD,
  TP1_BASE_REVISION,
  TP1_PROFILE_ID,
} from '@kynesyslabs/dacs/wire';
import { checkSellerStart, matchesProfileMark } from '../src/dacs/seller-start.mjs';
import { createSellerDurableState } from '../src/dacs/seller-durable-state.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { buyer, JOB, NOW, seller } from './helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { phaseOneReader } from './helpers/phase-one-seller-reader.mjs';

const PHASE1_PROFILE = Object.freeze({
  id: TP1_PROFILE_ID,
  revision: PHASE1_PROFILE_REVISION,
  base: TP1_BASE_REVISION,
  chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
  pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
  modules: PHASE1_MODULE_VERSIONS,
  recordWrites: 'before-agreement/v1',
});

const SIX_FIELD_PROFILE = { ...PHASE1_PROFILE };
delete SIX_FIELD_PROFILE.recordWrites;

function sql(path, work) {
  const db = new Database(path, { fileMustExist: true });
  try { return work(db); } finally { db.close(); }
}

function put(f, job, text) {
  sql(f.storePath, db => db.prepare('INSERT OR REPLACE INTO kit_purchase_profiles VALUES (?, ?, ?)').run(job, text, NOW));
}

const readSession = (f, job) => JSON.parse(sql(join(f.dir, 'seller-state.sqlite'), db =>
  db.prepare('SELECT value FROM seller_jobs WHERE job=?').pluck().get(job))).payload.body.session;

async function saveSession(f, session) {
  const db = await createSellerDurableState({ dir: f.dir, listingPin: listingPin(f.listing),
    integritySigner: { claim: seller.claim, sign: seller.signBytes } });
  try { await db.withJob(session.jobId, () => db.saveSession(session)); }
  finally { db.close(); }
}

test('matchesProfileMark accepts seven-field Phase 1 profile and refuses six-field profile', () => {
  const digest7 = sha256Hex(canonicalize(PHASE1_PROFILE));
  assert.equal(Boolean(matchesProfileMark(PHASE1_PROFILE, true)), true);
  assert.equal(Boolean(matchesProfileMark(PHASE1_PROFILE, digest7)), true);
  assert.equal(Boolean(matchesProfileMark(SIX_FIELD_PROFILE, true)), false);
  assert.equal(Boolean(matchesProfileMark(SIX_FIELD_PROFILE, digest7)), false);
  assert.equal(Boolean(matchesProfileMark({ ...PHASE1_PROFILE, recordWrites: 'other' }, true)), false);
});

for (const markKind of ['true', 'digest']) {
  test(`saved seven-field order opens again at start with mark ${markKind}`, async t => {
    const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
    f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 7 }) });
    const { agent } = await f.prepare();
    if (markKind === 'true') {
      assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
    }
    const session = readSession(f, JOB);
    if (markKind === 'true') {
      assert.equal(Object.hasOwn(session, 'proofStart'), true);
    }
    await agent.close();

    const profileText = canonicalize(PHASE1_PROFILE);
    const saved = structuredClone(session);
    if (markKind === 'true') {
      delete saved.twoSidedProfile;
    } else {
      saved.twoSidedProfile = sha256Hex(profileText);
    }
    // Store the released public profile while re-signing the session record under TP-1,
    // then switch the stored row to the seven-field Phase 1 profile for the start check.
    put(f, JOB, canonicalize(PUBLIC_PROFILE));
    await saveSession(f, saved);
    put(f, JOB, profileText);

    const later = await phaseOneReader('../../src/dacs/seller-start.mjs');
    const root = dirname(f.dir);
    assert.equal(later.checkSellerStart(root).size, 0);

    // Replacing the saved row with a six-field profile holds the order at start.
    put(f, JOB, canonicalize(SIX_FIELD_PROFILE));
    assert.deepEqual(later.checkSellerStart(root), new Set([JOB]));

    // Restoring the seven-field row releases the hold.
    put(f, JOB, profileText);
    assert.equal(later.checkSellerStart(root).size, 0);
  });
}

test('unmarked six-field row carrying recordWrites is refused at start', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
  const { agent } = await f.prepare();
  await agent.close();
  const root = dirname(f.dir);
  const otherJob = '01M5YKPJG048H248H248H248H9';
  const noModules = {
    id: TP1_PROFILE_ID,
    revision: 'TP-1',
    base: TP1_BASE_REVISION,
    chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
    recordWrites: 'before-agreement/v1',
  };
  put(f, otherJob, canonicalize(noModules));
  assert.throws(() => checkSellerStart(root), { code: 'previous_purchase_open' });
});

test('profileGate checks an unpaid saved order with seven fields and refuses six fields', () => {
  const policyDigest = 'a'.repeat(64);
  const enc = value => new TextEncoder().encode(canonicalize(value));
  const envBytes = profile => enc({ payload: { jobId: JOB, buyer: buyer.claim, seller: seller.claim, profile }, signature: 'sig' });
  const bytes7 = envBytes(PHASE1_PROFILE);
  const peer7 = capture(bytes7);
  assert.equal(peer7.ok, true);

  const admission = {
    jobId: JOB,
    role: 'buyer',
    party: buyer.claim,
    pin: { base: TP1_BASE_REVISION, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS },
    admittedAt: NOW,
  };
  const ok = profileGate.verify({
    role: 'seller',
    jobId: JOB,
    buyer: buyer.claim,
    seller: seller.claim,
    local: { profile: PHASE1_PROFILE, policyDigest },
    jobSaved: true,
    saved: { bytes: bytes7, hash: sha256Hex(bytes7), policyDigest },
    payment: { started: null, proof: null },
    peer: peer7.value,
    admission,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.profile.recordWrites, 'before-agreement/v1');
  assert.deepEqual(ok.value.profile, PHASE1_PROFILE);
  assert.equal(ok.value.scope, 'offline-only');
  const enabled = profileGate.enable(ok.value);
  assert.equal(enabled.ok, false);
  assert.equal(enabled.error.code, 'PROFILE-CANDIDATE-NOT-ENABLED');

  const bytes6 = envBytes(SIX_FIELD_PROFILE);
  const peer6 = capture(bytes6);
  assert.equal(peer6.ok, true);
  const bad = profileGate.verify({
    role: 'seller',
    jobId: JOB,
    buyer: buyer.claim,
    seller: seller.claim,
    local: { profile: PHASE1_PROFILE, policyDigest },
    jobSaved: true,
    saved: { bytes: bytes6, hash: sha256Hex(bytes6), policyDigest },
    payment: { started: null, proof: null },
    peer: peer6.value,
    admission,
  });
  assert.equal(bad.ok, false);
});
