// The seller's doctor names the profile revision the seller signs with.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { runDoctor } from '../src/cli/doctor.mjs';
import { doctorWorld, runDoctorWith } from './helpers/doctor-world.mjs';
import { identityDouble } from './helpers/init-identity-fixture.mjs';
import { SELLER_SEED } from './helpers/listing-publish-world.mjs';

test('doctor names the revision of the running wire on a pass and on a refusal', async (t) => {
  const { dataDirectory } = await doctorWorld(t);
  for (const enable of [false, true]) {
    const run = await runDoctorWith({ dataDirectory, identity: identityDouble(SELLER_SEED), runDoctor: (input) => runDoctor({ ...input, enable }) });
    assert.equal(run.context.checks[1].status, enable ? 'FAIL' : 'PASS');
    assert.equal(run.context.checks[1].evidence.revision, TP1_PROFILE_REVISION);
    assert.match(run.output, new RegExp(`\nprofile: .* revision=${TP1_PROFILE_REVISION} `));
    assert.doesNotMatch(run.output, /PLACEHOLDER/);
  }
});
