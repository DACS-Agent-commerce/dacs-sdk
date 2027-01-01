// Cases that need the two-sided build, in a test file of the ordinary build. The build is chosen once per process and before the SDK is
// loaded, so each such case runs in a process of its own: the same file again, with test/wire/privateProfile.mjs loaded first. Every
// program that case starts gets the same build through NODE_OPTIONS.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const PRIVATE_BUILD = '--import=' + new URL('../../../../test/wire/privateProfile.mjs', import.meta.url).href;
const TIMEOUT_MS = 600_000;
/** Whether this process is one of those. */
export const inTwoSidedBuild = (process.env.NODE_OPTIONS ?? '').split(' ').includes(PRIVATE_BUILD);

/** `test` for the cases of the test file at `url` that need the two-sided build. The case fails unless it ran there and passed. */
export function twoSidedTest(url) {
  if (inTwoSidedBuild) return test;
  return name => test(name, async () => {
    const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} ${PRIVATE_BUILD}`.trim() };
    delete env.NODE_TEST_CONTEXT;
    const pattern = '^' + name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&') + '$';
    const [error, output] = await new Promise(resolve => {
      execFile(process.execPath, ['--test-reporter=tap', '--test-name-pattern=' + pattern, fileURLToPath(url)],
        { env, timeout: TIMEOUT_MS, maxBuffer: 1 << 26 },
        (failure, stdout, stderr) => resolve([failure, stdout + stderr]));
    });
    assert.ok(error === null && /^# pass 1$/m.test(output) && /^# fail 0$/m.test(output), output);
  });
}
