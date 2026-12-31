import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const { directory, stop, report, endpoint, now, paid, earlier } = JSON.parse(readFileSync(0, 'utf8'));
const mark = (value) => writeSync(1, JSON.stringify(value) + '\n');

// Only this child runs the updated policy and the signing roles with a counting stand-in for the key.
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url.endsWith('/ingress/v1/profile/policy.js')) {
    return { ...loaded, source: `
      import * as base from '${url}?base';
      export * from '${url}?base';
      export const PHASE1_PROFILE_REVISION = 'test-updated';
      const active = { ...base.PHASE1_POLICY.active, revision: PHASE1_PROFILE_REVISION,
        modules: { ...base.PHASE1_MODULE_VERSIONS, CORE: '0.4' } };
      export const PHASE1_POLICY = { ...base.PHASE1_POLICY, active, kept: [${JSON.stringify(earlier)}] };
      export const isKnownProfile = (value, own) => base.isKnownProfile(value, own, PHASE1_POLICY);
    ` };
  }
  if (url.endsWith('/seller-key.mjs')) return { ...loaded, source: Buffer.from(loaded.source).toString('utf8') + '\nexport { createSigningRoles };' };
  return loaded;
} });
const stub = {};
crypto.sign = (_algorithm, bytes, key) => {
  assert.equal(key, stub);
  mark({ signed: Buffer.from(bytes).toString() });
  return Buffer.alloc(64, 1);
};
syncBuiltinESMExports();

const { canonicalize } = await import('@kynesyslabs/dacs');
const { assertPurchaseProfile, bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD: record } = await import('@kynesyslabs/dacs/wire');
const { createSigningRoles } = await import('../../src/seller-key.mjs');
const { createSellerAuthorityReader } = await import('../../src/dacs/authority-reader.mjs');
const { createDelegatedCommand } = await import('../../src/dacs/seller-delegated-command.mjs');
const { TEST_CONNECTION: local, authorityReader } = await import('./wire-authority-fixture.mjs');
const { buyer, seller, listingPin, jobId, expiresAt } = report.scope;
const { modules } = earlier, profile = report.delegation.payload.profile;
let entered = null;
const bootstrap = {
  enter(encoded) {
    entered = JSON.parse(Buffer.from(encoded, 'base64url').toString()).delegation.payload;
    return { end() { entered = null; } };
  },
  current: () => entered,
};
const readAuthority = createSellerAuthorityReader({ connectionAuthority: authorityReader(), identityRecord: record, claim: seller,
  listingPin, bootstrap, retainedJob: () => null, participantImplementations: {
    entriesFor: () => [{ claim: buyer, profile, modules, revoked: false, evidence: 'TEST' }],
  } });
const binding = await bindTp1Profile({ record, local, readAuthority });
// A policy update retains its predecessor. Neither private revision can replace the public signed profile.
const { PHASE1_POLICY, isKnownProfile } = await import('../../../../dist/ingress/v1/profile/policy.js');
const updated = { ...earlier, ...PHASE1_POLICY.active };
assert.notEqual(updated.revision, earlier.revision);
assert.notDeepEqual(updated.modules, earlier.modules);
assert.equal(isKnownProfile(earlier, updated), true);
assert.notEqual(binding.profile.revision, earlier.revision);
assert.deepEqual(binding.profile, profile);
for (const other of [earlier, updated, { ...profile, modules, recordWrites: 'before-agreement/v1' }]) {
  await assert.rejects(assertPurchaseProfile(other, binding), { code: 'tp1_purchase_profile_mismatch' });
}
const signer = createSigningRoles(stub, seller);
const wire = { signer, bootstrap, readSigner(purpose, body, live, evidence) {
  if (stop) {
    mark({ pending: body });
    process.kill(process.pid, 'SIGKILL');
  }
  return signer.readOnlyAnswerSigner({ purpose, body, live, evidence, binding, local });
} };

// The payment agent retains its result across processes. A retry must identify the same claim.
const receipt = join(directory, 'payment.json');
const agent = { assertSettlementCredit() {}, submitLatePayment({ claimable, startReport, ...claim }) {
  assert.equal(claimable(), true);
  assert.equal(typeof startReport, 'function');
  if (!existsSync(receipt)) {
    writeFileSync(receipt, canonicalize({ claim, paid }), { flag: 'wx', flush: true });
    mark('paid');
  }
  const saved = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.deepEqual(claim, saved.claim);
  return saved.paid;
} };
const { command } = createDelegatedCommand({ listing: { seller: { publicEndpoint: endpoint } }, now: () => now,
  endpointProof: { current() {}, signEnvelope() {} }, sessions: { state: () => ({ expiresAt }) }, rows: {},
  capabilities: {
    requireDelegatedCapability() { throw Object.assign(new Error('ended'), { code: 'seller_session_capability_expired', status: 408 }); },
    requirePaymentReadback: () => ({ jobId, scope: { ...report.scope, endpoint } }),
  } });
mark(await command({ body: report, rawBody: Buffer.from(canonicalize(report)), wire, agent }));
