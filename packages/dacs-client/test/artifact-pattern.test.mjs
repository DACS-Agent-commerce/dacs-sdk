import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshot } from '../src/dacs/sr2-artifact-snapshot.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const take = artifact => snapshot({ artifact: { jobId: 'TEST-job', ...artifact }, logicalAddress: 'TEST-address' }, fail);

test('only an Agreement is held to the fixed-price pattern; any other typed artifact is taken as in Phase 0', () => {
  const other = { artifactType: 'TEST-report', derivedFromPattern: 'negotiated' };
  assert.deepEqual(take(other).artifact, { jobId: 'TEST-job', ...other });
  for (const artifactType of ['Agreement', 'PayeeBoundAgreementDocument']) {
    assert.equal(take({ artifactType, derivedFromPattern: 'fixed-price' }).artifact.artifactType, artifactType);
    assert.throws(() => take({ artifactType, derivedFromPattern: 'negotiated' }), { code: 'invalid', message: 'only fixed-price artifacts are supported' });
  }
});
