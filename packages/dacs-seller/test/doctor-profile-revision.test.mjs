// With two-sided orders the seller's doctor names the profile revision the seller signs with. An ordinary seller's report has no
// profile check, and a refused seller.json stops none of its later checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { runDoctor } from '../src/cli/doctor.mjs';
import { doctorWorld, runDoctorWith } from './helpers/doctor-world.mjs';
import { identityDouble } from './helpers/init-identity-fixture.mjs';
import { SELLER_SEED } from './helpers/listing-publish-world.mjs';
import { privateModule } from './helpers/private-module.mjs';

const { runDoctor: twoSidedDoctor } = await privateModule(new URL('../src/cli/doctor.mjs', import.meta.url), ['checkConfig'],
  (text) => text.replace("KIT_TP1_VET_MODE === 'counterparty'", 'true'));
const identity = identityDouble(SELLER_SEED);

test('doctor names the revision of the running wire on a pass and on a refusal', async (t) => {
  const { dataDirectory } = await doctorWorld(t, { clockUncertaintyMs: 0, maxFutureSkewMs: 1 });
  for (const enable of [false, true]) {
    const run = await runDoctorWith({ dataDirectory, identity, runDoctor: (input) => twoSidedDoctor({ ...input, enable }) });
    assert.equal(run.context.checks[1].status, enable ? 'FAIL' : 'PASS');
    assert.equal(run.context.checks[1].evidence.revision, TP1_PROFILE_REVISION);
    assert.match(run.output, new RegExp(`\nprofile: .* revision=${TP1_PROFILE_REVISION} `));
    assert.doesNotMatch(run.output, /PLACEHOLDER/);
    assert.equal(run.check('seller-key').status, enable ? 'NOT-RUN' : 'PASS');
  }
});

test('an ordinary seller gets no profile check, also with a profile block that seller.json refuses', async (t) => {
  const { dataDirectory, config } = await doctorWorld(t);
  const plain = await runDoctorWith({ dataDirectory, identity, runDoctor: (input) => runDoctor({ ...input, enable: true }) });
  assert.equal(plain.check('profile'), undefined);
  assert.deepEqual(plain.context.checks.slice(0, 3).map(({ name, status }) => [name, status]), [['config', 'PASS'], ['data-directory', 'PASS'], ['seller-key', 'PASS']]);
  assert.doesNotMatch(plain.output, /\nprofile: /);
  writeFileSync(join(dataDirectory, 'seller.json'), JSON.stringify({ ...config, profile: { id: 'TEST-other' } }));
  const refused = await runDoctorWith({ dataDirectory, identity, runDoctor });
  assert.equal(refused.check('config').status, 'FAIL');
  assert.equal(refused.check('profile'), undefined);
  assert.equal(refused.check('seller-key').status, 'PASS', 'the key is still checked');
});
