import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { doctorWorld } from './helpers/doctor-world.mjs';
import { privateModule } from './helpers/private-module.mjs';

const source = new URL('../src/cli/doctor.mjs', import.meta.url);

test('doctor names each invalid clock bound and only requires the pair for a counterparty start', async t => {
  const { config, dataDirectory } = await doctorWorld(t);
  const write = patch => writeFileSync(join(dataDirectory, 'seller.json'), JSON.stringify({ ...config, ...patch }));
  const ordinary = await privateModule(source, ['checkConfig']);
  const check = async (doctor, code, detail) => {
    const { result } = await doctor.checkConfig(dataDirectory);
    assert.deepEqual(result, code ? { name: 'config', status: 'FAIL', code, detail } : { name: 'config', status: 'PASS' });
  };
  await check(ordinary);
  const clock = 'two_sided_clock_bound_missing', skew = 'two_sided_future_skew_missing';
  for (const [field, code] of [['clockUncertaintyMs', clock], ['maxFutureSkewMs', skew]]) {
    write({ [field]: -1 });
    await check(ordinary, code, field);
    await check(ordinary, code, field);
  }
  write({});
  const counterparty = await privateModule(source, ['checkConfig'], text =>
    text.replace("KIT_TP1_VET_MODE === 'counterparty'", 'true'));
  await check(counterparty, clock, 'clockUncertaintyMs');
  write({ clockUncertaintyMs: 0 });
  await check(counterparty, skew, 'maxFutureSkewMs');
  write({ clockUncertaintyMs: 0, maxFutureSkewMs: 1 });
  await check(counterparty);
  write({});
  await check(ordinary);
});
