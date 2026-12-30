import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('seller and evidence select the same release across genesis hash casing and restart', () => {
  const probe = fileURLToPath(new URL('./seller-release-case-process.mjs', import.meta.url));
  for (const casing of ['lower', 'mixed']) {
    execFileSync(process.execPath, ['--experimental-test-module-mocks', probe, casing]);
  }
});
