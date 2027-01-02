// What the real node answers to a build with the Phase 1 switch on. Its rule is enrollmentAnswer in own-network-world.mjs, and the
// build's own verifier reads the answer. No registry row can admit a buyer there, so a two-sided seller cannot ask the node.
import test from 'node:test';
import assert from 'node:assert/strict';
await import('../wire/privateProfile.mjs');
const { enrollmentAnswer } = await import('./own-network-world.mjs');
const { verifyEnrollmentAnswer } = await import('../../packages/dacs-client/src/host/enrollment-proof.mjs');
const { enrollmentScenario, entryFor, testOnlyNodeKey, trustedNodeFor } = await import('../../packages/dacs-seller/test/helpers/enrollment-signing.mjs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');

const { request, observedBlock } = enrollmentScenario();
const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
const OTHER = `did:demos:agent:${'d3'.repeat(32)}`;
const ask = rows => enrollmentAnswer(rows, { version: 1, ...request }, { chainIdentity, pinVersion, ...observedBlock });
const read = rows => verifyEnrollmentAnswer(ask(rows), { request, observedBlock, trustedNode: trustedNodeFor(testOnlyNodeKey()) });
const phase1 = claim => entryFor(claim);
const ordinary = claim => {
  const entry = entryFor(claim), profile = { ...entry.profile };
  delete profile.recordWrites;
  return { ...entry, profile: { ...profile, revision: 'TP-1' } };
};

test('a buyer without a row gets a signed answer with no entries', () => {
  assert.equal(ask([]).result, 200);
  assert.deepEqual(read([]), []);
  assert.deepEqual(read([ordinary(OTHER)]), []);
});

test('the node attests a five-field TP-1 row, and the Phase 1 build refuses that row', () => {
  const answer = ask([ordinary(request.participantClaim)]);
  assert.equal(answer.result, 200);
  assert.deepEqual(answer.response.entries, [ordinary(request.participantClaim)]);
  assert.throws(() => read([ordinary(request.participantClaim)]), { code: 'enrollment_invalid' });
});

test('one row with another revision, other fields or other modules makes the answer unavailable for every buyer', () => {
  const row = ordinary(OTHER);
  for (const [name, bad] of [
    ['the Phase 1 profile', phase1(OTHER)],
    ['another revision', { ...row, profile: { ...row.profile, revision: 'TP-1.1' } }],
    ['one more field', { ...row, profile: { ...row.profile, recordWrites: 'before-agreement/v1' } }],
    ['one field less', { ...row, profile: { ...row.profile, pinVersion: undefined } }],
    ['other modules', { ...row, modules: { ...row.modules, CORE: '9.9' } }],
  ]) {
    const rows = [ordinary(request.participantClaim), bad];
    assert.deepEqual(ask(rows), { result: 503, response: 'enrollment_unavailable', require_reply: false, extra: null }, name);
    assert.throws(() => read(rows), { code: 'enrollment_unavailable' }, name);
  }
  assert.throws(() => read([phase1(request.participantClaim)]), { code: 'enrollment_unavailable' });
});
