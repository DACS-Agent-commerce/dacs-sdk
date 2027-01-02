import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import { createProtocolPurchases } from '../src/dacs/protocol-purchases.mjs';
import { createTwoSidedVet } from '../src/dacs/two-sided-vet.mjs';
import { createPurchaseOperations } from '../src/host/purchase-ops.mjs';
import { openDatabase, transaction, isUniqueViolation } from './helpers/purchase-integrity-database.mjs';
import { PUBLIC_PROFILE, FIXTURE_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';

const wireProfile = PUBLIC_PROFILE.revision === 'TP-1' ? PUBLIC_PROFILE : FIXTURE_PROFILE;

const start = 1_900_000_000_000;
const end = start + 7_200_000;
const accountId = 'local';
const jobId = '01M5YKPJG0248H248H248H248H';
const wallet = '0x' + 'cd'.repeat(32);
const payee = '0x' + 'ab'.repeat(32);
const seller = 'did:demos:agent:' + payee.slice(2);
const endpoint = 'https://seller.example.test';
const rail = { railId: 'demos-native:DEM', railVersion: 1 };
const iso = ms => new Date(ms).toISOString();
const sig = Buffer.alloc(64, 7).toString('base64url');
const fixedBlocked = {
  code: 'invalid_state',
  message: 'The fixed-price Agreement steps do not apply to this purchase. Check the purchase status.',
};

function makeListing(kind) {
  const identity = {
    bundleVersion: '1', presentedBy: seller, presentedAt: start, claims: [{ ref: seller }],
    presentation: { kind: 'per-claim', signatures: [{ ref: seller, signature: 'proof' }] },
  };
  return {
    dacsVersion: '1', listingId: 'report', listingVersion: 1,
    seller: { identity, displayName: 'Report', publicEndpoint: endpoint },
    offering: {
      title: 'Report', description: 'Report', category: 'data.test', tags: ['report'],
      deliverable: { kind: 'storage-program', accessModel: 'public', expectedSizeBytes: 1024 },
    },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pipeline: kind === 'negotiable'
      ? [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
        { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: rail.railId } },
        { kind: 'deliver-storage-program' }]
      : [{ kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: rail.railId } },
        { kind: 'deliver-storage-program' }],
    pricing: kind === 'negotiable'
      ? { kind: 'negotiable', bandCenter: { amount: '2.1', currency: 'DEM' }, minPct: 20, maxPct: 10 }
      : { kind: 'fixed', price: { amount: '2.0', currency: 'DEM' } },
    acceptedRails: [rail], terms: { deadlineSecAfterCommit: 7200 },
    validity: { notBefore: start - 1, notAfter: start + 86_400_000 },
    signature: { algorithm: 'ed25519', signer: seller, value: sig },
  };
}

function makeWorld(t, { withVet = false, partyCheck = 'two-sided', listingKind = 'negotiable' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'range-plan-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'purchase.db');
  const vetCalls = [];
  const noop = () => { vetCalls.push('called'); throw new Error('unexpected vet port call'); };
  const makeVet = () => createTwoSidedVet({
    ownList: { read: noop },
    registry: noop,
    credentials: { read: noop },
    requirementFor: noop,
    write: noop,
    signatures: { verify: noop, resolvePublicKey: noop },
    replies: noop,
    records: { fetch: noop },
    clock: () => ({ now: start, monotonic: 0 }),
    currentProfile: { base: 'base', revision: 'rev', modules: ['m1'] },
  });

  function open(existingId = null) {
    const db = openDatabase(file);
    const store = { transaction, isUniqueViolation };
    const ops = createPurchaseOperations({ db, store, now: () => start, handoffSecret: 'local-'.repeat(7), handoffTtlMs: 180 * 60_000 });
    const listing = makeListing(listingKind);
    const listingPin = { listingId: 'report', version: 1, contentHash: contentHash(listing) };
    let id = existingId;
    if (!id) {
      db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
        .run(accountId, 'test', accountId, iso(start));
      const terms = {
        buyer: { accountId, wallet },
        seller: { claim: seller, payee },
        preparedAt: iso(start),
        approvalExpiresAt: iso(end),
        network: 'testnet',
        rail: rail.railId,
        domain: { network: 'testnet', rail: rail.railId, chainIdentity: wireProfile.chainIdentity },
        listing: listingPin,
        protocol: { jobId, wireProfile, ...(partyCheck ? { partyCheck } : {}) },
      };
      const created = ops.createIdempotent({
        accountId, kind: 'purchase', status: 'agreement_pending', jobId,
        idempotencyKey: 'req', request: {}, terms, termsHash: contentHash(terms), expiresAt: iso(end),
        state: { protocol: { listing, stage: 'identity', ...(withVet ? { recipeSnapshotHash: 'a'.repeat(64) } : {}) } },
      });
      id = created.operation.id;
    }
    const protocol = createProtocolPurchases({
      db, ops, store, coordinates: { get: () => null }, now: () => start,
      feeCeilingOs: null,
      dacsProtocol: withVet ? { twoSidedVet: makeVet() } : {},
    });
    const row = ops.get(accountId, id);
    return { db, protocol, row, id, close: () => db.close() };
  }

  return { open, vetCalls };
}

test('two-sided range order rejects planRequest, signRequest, and submitAgreement with invalid_state before twoSided.step', async (t) => {
  const world = makeWorld(t, { withVet: true, partyCheck: 'two-sided', listingKind: 'negotiable' });
  const first = world.open();
  try {
    await assert.rejects(() => first.protocol.planRequest(first.row), fixedBlocked);
    assert.throws(() => first.protocol.signRequest(first.row), fixedBlocked);
    await assert.rejects(() => first.protocol.submitAgreement(first.row), fixedBlocked);
    assert.deepEqual(world.vetCalls, []);
  } finally {
    first.close();
  }
  // Repeat after restart against the same saved row.
  const reopened = world.open(first.id);
  try {
    await assert.rejects(() => reopened.protocol.planRequest(reopened.row), fixedBlocked);
    assert.deepEqual(world.vetCalls, []);
  } finally {
    reopened.close();
  }
});

test('two-sided range order without twoSidedVet still rejects planRequest with invalid_state', async (t) => {
  const world = makeWorld(t, { withVet: false, partyCheck: 'two-sided', listingKind: 'negotiable' });
  const inst = world.open();
  try {
    await assert.rejects(() => inst.protocol.planRequest(inst.row), fixedBlocked);
    assert.throws(() => inst.protocol.signRequest(inst.row), fixedBlocked);
    await assert.rejects(() => inst.protocol.submitAgreement(inst.row), fixedBlocked);
  } finally {
    inst.close();
  }
});

// Without a payment clock the two-sided check is off, and it refuses every step before it looks at a saved check.
test('two-sided fixed-price order stays gated by the two-sided check on planRequest, signRequest, and submitAgreement', async (t) => {
  const world = makeWorld(t, { withVet: true, partyCheck: 'two-sided', listingKind: 'fixed' });
  const inst = world.open();
  try {
    await assert.rejects(() => inst.protocol.planRequest(inst.row), { code: 'two_sided_check_off' });
    await assert.rejects(async () => inst.protocol.signRequest(inst.row), { code: 'two_sided_check_off' });
    await assert.rejects(() => inst.protocol.submitAgreement(inst.row), { code: 'dacs_protocol_unavailable' });
    assert.deepEqual(world.vetCalls, []);
  } finally {
    inst.close();
  }
});

test('ordinary fixed-price order without two-sided flag is not blocked by range guard', async (t) => {
  const world = makeWorld(t, { withVet: false, partyCheck: null, listingKind: 'fixed' });
  const inst = world.open();
  try {
    await assert.rejects(() => inst.protocol.planRequest(inst.row), (err) => {
      assert.notEqual(err.message, fixedBlocked.message);
      assert.notEqual(err.code, 'vet_not_passed');
      assert.notEqual(err.code, 'two_sided_check_off');
      return true;
    });
  } finally {
    inst.close();
  }
});

test('damaged two-sided row without readable listing still refuses on planRequest', async (t) => {
  const world = makeWorld(t, { withVet: true, partyCheck: 'two-sided', listingKind: 'negotiable' });
  const inst = world.open();
  try {
    const damaged = structuredClone(inst.row);
    delete damaged.state.protocol.listing;
    await assert.rejects(() => inst.protocol.planRequest(damaged), { code: 'two_sided_check_off' });
  } finally {
    inst.close();
  }
});
