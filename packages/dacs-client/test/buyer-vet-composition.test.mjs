import { createRequire } from 'node:module';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DACS_STANDARD_PIN } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { createTwoSidedVet, isTwoSidedVet } from '../src/dacs/two-sided-vet.mjs';
import { composePurchaseChecks, composeTwoSidedVet } from '../src/host/purchase-checks.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';
import { TWO_SIDED_PURCHASE_SCHEMA as PURCHASE_STATE_SCHEMA } from '../src/purchase-state-schema.mjs';
import { createAgeSettingStore } from '../src/host/age-setting-store.mjs';

const unexpected = () => assert.fail('startup must not ask, sign, write or send');
function parts(t) {
  const db = new DatabaseSync(':memory:'), accountId = 'local:0x' + 'a'.repeat(64);
  t.after(() => db.close());
  db.exec(PURCHASE_STATE_SCHEMA);
  const ops = { get: unexpected };
  const currentProfile = { id: 'dacs-testnet-tp1', revision: PHASE1_PROFILE_REVISION, base: DACS_STANDARD_PIN,
    chainIdentity: 'a'.repeat(64), pinVersion: 'pin-v1', modules: structuredClone(PHASE1_MODULE_VERSIONS), recordWrites: 'before-agreement/v1' };
  const { twoSidedPorts } = composePurchaseChecks({ db, store: createSqlitePurchaseStore(), ops, accountId,
    claimsKey: unexpected, now: Date.now, currentProfile, chain: { getIdentities: unexpected },
    finalResultFrom: 'not-active', credentialAges: createAgeSettingStore({ db, accountId }).read });
  currentProfile.modules.CORE = 'changed';
  return { db, ops, twoSidedPorts, registry: unexpected, write: unexpected, records: { fetch: unexpected },
    clock: unexpected, clientFor: unexpected, proofFor: unexpected };
}

test('host assembly uses the saved module pin and creates only an opaque capability', t => {
  const input = parts(t);
  const vet = composeTwoSidedVet(input);
  assert.ok(isTwoSidedVet(vet));
  assert.deepEqual(Object.keys(vet), []);
  assert.ok(Object.isFrozen(vet));
  assert.deepEqual(input.twoSidedPorts.currentProfile.modules, PHASE1_MODULE_VERSIONS);
  assert.ok(Object.isFrozen(input.twoSidedPorts.currentProfile.modules));
});

for (const [field, port, nested] of [
  ['ownList', 'own_list', true], ['credentials', 'credentials', true], ['requirementFor', 'requirement', true],
  ['registry', 'registry'], ['write', 'write'], ['records', 'records'], ['clock', 'clock'], ['clientFor', 'replies'],
  ['ops', 'operations'], ['db', 'database'], ['currentProfile', 'profile', true], ['proofFor', 'record_proof'],
]) test('startup refuses missing ' + field, t => {
  const input = parts(t);
  for (const value of [undefined, null, {}]) {
    const bad = nested ? { ...input, twoSidedPorts: { ...input.twoSidedPorts, [field]: value } } : { ...input, [field]: value };
    assert.throws(() => composeTwoSidedVet(bad), { code: 'two_sided_' + port + '_required' });
  }
});

test('missing or foreign saved modules cannot be filled in at startup', t => {
  const input = parts(t), { twoSidedPorts } = input;
  for (const modules of [undefined, {}, { ...PHASE1_MODULE_VERSIONS, CORE: 'changed' }]) {
    const currentProfile = { ...twoSidedPorts.currentProfile, modules };
    assert.throws(() => composeTwoSidedVet({ ...input, twoSidedPorts: { ...twoSidedPorts, currentProfile } }),
      { code: 'two_sided_profile_required' });
  }
});

for (const name of ['verify', 'resolvePublicKey']) test('the underlying capability refuses missing signatures.' + name, t => {
  const input = parts(t);
  const signatures = { verify: unexpected, resolvePublicKey: unexpected, [name]: undefined };
  assert.throws(() => createTwoSidedVet({ ...input.twoSidedPorts, ...input, replies: unexpected, signatures }), TypeError);
});

// Capture only the input to the opaque capability factory. The host binds the real ports.
function composedPorts(input) {
  const require = createRequire(import.meta.url);
  const path = require.resolve('../src/dacs/two-sided-vet.mjs'), saved = require.cache[path];
  require.cache[path] = { loaded: true, exports: { createTwoSidedVet: ports => ports } };
  try { return composeTwoSidedVet(input); }
  finally {
    if (saved) require.cache[path] = saved;
    else delete require.cache[path];
  }
}

test('buyer verification binds the resolved key and requires canonical Ed25519 text', t => {
  const { signatures } = composedPorts(parts(t));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signer = 'did:demos:agent:' + publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signedBytes = Buffer.from('local test message');
  const value = sign(null, signedBytes, privateKey).toString('base64url');
  const signature = { algorithm: 'ed25519', signer, value };
  const key = signatures.resolvePublicKey(signature);
  assert.equal(key, signer);
  assert.equal(signatures.resolvePublicKey({ signer: signer.toUpperCase() }), null);
  const verify = (text, publicKey = key) => signatures.verify({ signedBytes, publicKey, signature: { ...signature, value: text } });
  assert.equal(verify(value), true);
  const alias = value.slice(0, -1) + ({ A: 'B', Q: 'R', g: 'h', w: 'x' })[value.at(-1)];
  for (const bad of [value + '==', ' ' + value, value + '!', alias, value.slice(1), null]) assert.equal(verify(bad), false);
  assert.equal(verify(value, 'did:demos:agent:' + 'b'.repeat(64)), false);
  assert.equal(verify(value, null), false);
});
