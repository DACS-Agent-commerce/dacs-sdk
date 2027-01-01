// A new two-sided purchase starts only under an approved policy record. The question comes before anything is saved, signed or sent.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// The list of approved records is empty in the product. This test lends it one that starts empty too.
const approved = globalThis.approvedPolicies = [];
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/ingress/v1/contract/compatibility.js')) return result;
  const empty = 'APPROVED_POLICY_DIGESTS = Object.freeze([])', source = String(result.source);
  assert.equal(source.split(empty).length, 2, 'the product approves no policy record');
  return { ...result, source: source.replace(empty, 'APPROVED_POLICY_DIGESTS = globalThis.approvedPolicies') };
} });
const { BASE_REQUIREMENT, canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { PHASE1_POLICY } = await import('../../../dist/ingress/v1/profile/policy.js');
const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');
const { ACCOUNT_ID, compositionWorld } = await import('./helpers/public-composition-world.mjs');
const { createTwoSidedVet, keepPolicyRecord } = await import('../src/dacs/two-sided-vet.mjs');

const policy = { versions: PHASE1_POLICY.active, jobIds: 'JID-1', sellerRequirement: BASE_REQUIREMENT, maxClockError: 1, maxFutureSkewMs: 1,
  signing: { shardSize: 1, commitLock: true, widePoolFrom: null }, maxEncodedWriteBytes: 65536, finalResultFrom: 'not-active' };
const digestOf = record => sha256Hex(canonicalize(record));

// Every port of the check counts its call. `requirementFor` is the first one a start asks after the policy question.
async function start(t, record) {
  setPurchaseAdmission('testnet-tp1'); t.after(() => setPurchaseAdmission('held'));
  const asked = [], port = name => () => { asked.push(name); throw Object.assign(new Error('TEST ' + name), { code: 'TEST-' + name }); };
  const twoSidedVet = createTwoSidedVet({ accountId: ACCOUNT_ID, ownList: { read: port('ownList') }, registry: port('registry'), credentials: { read: port('credentials') },
    requirementFor: port('requirementFor'), write: port('write'), signatures: { verify: port('verify'), resolvePublicKey: port('resolvePublicKey') },
    replies: port('replies'), records: { fetch: port('fetch') }, clock: port('clock'), currentProfile: { base: 'TEST-base', revision: 'TEST-revision', modules: ['TEST-module'] } });
  if (record) keepPolicyRecord(twoSidedVet, record);
  const purchaseChecks = Object.fromEntries(['admission', 'requiredCredentials', 'provenUnpaid', 'walletFactsSync', 'closeUnpaid', 'closingText',
    'proofStart', 'provePayment'].map(name => [name, port(name)]));
  const w = await compositionWorld(t, { twoSidedVet, purchaseChecks, shippedAdapters: true });
  const before = w.rows();
  const nothingDone = () => {
    assert.equal(w.rows(), before, 'no order, event, coordinate, approval or number was saved');
    assert.deepEqual([w.counters.sellerLookups, w.counters.challengesIssued, w.chain.broadcasts, w.native.calls.length, w.native.writes.length], [0, 0, 0, 0, 0]);
  };
  return { w, asked, nothingDone };
}

for (const [name, code, record, listed] of [
  ['a check without a policy record', 'POLICY-MISSING', null],
  ['a complete record while the approved list is empty', 'POLICY-NOT-APPROVED', policy],
  ['a record with a value nobody chose, even when it is listed', 'POLICY-NOT-APPROVED', { ...policy, maxEncodedWriteBytes: null }, true],
  ['a record made for other versions, even when it is listed', 'POLICY-OTHER-VERSIONS', { ...policy, versions: { ...policy.versions, revision: 'TP-1' } }, true],
]) test(name + ' starts no two-sided purchase, twice, and leaves nothing behind', async t => {
  t.after(() => { approved.length = 0; });
  if (listed) approved.push(digestOf(record));
  const { w, asked, nothingDone } = await start(t, record);
  for (let i = 0; i < 2; i++) await assert.rejects(w.prepare(), { name: 'OperationError', code, message: /Nothing was prepared, signed or sent/ });
  assert.deepEqual(asked, []);
  nothingDone();
});

test('an approved record lets the start go on to the check itself, and taking it off the list refuses the next start', async t => {
  t.after(() => { approved.length = 0; });
  approved.push(digestOf(policy));
  const { w, asked, nothingDone } = await start(t, policy);
  await assert.rejects(w.prepare(), { code: 'TEST-requirementFor' });
  assert.deepEqual(asked, ['requirementFor']);
  approved.length = 0;
  await assert.rejects(w.prepare('TEST-second'), { code: 'POLICY-NOT-APPROVED' });
  assert.deepEqual(asked, ['requirementFor']);
  nothingDone();
});

test('an ordinary purchase is not asked for a policy record', async t => {
  setPurchaseAdmission('testnet-tp1'); t.after(() => setPurchaseAdmission('held'));
  const w = await compositionWorld(t);
  const { created, operation } = await w.prepare();
  assert.equal(created, true);
  assert.equal(Object.hasOwn(operation.terms.protocol, 'partyCheck'), false);
});

test('one check keeps one record, and nothing else can carry one', () => {
  assert.throws(() => keepPolicyRecord({}, policy), TypeError);
});
