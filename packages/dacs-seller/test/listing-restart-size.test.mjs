import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Only the two-sided build reads the size of a resumed attempt before it goes on.
const twoSided = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
const child = fileURLToPath(new URL('./helpers/listing-restart-child.mjs', import.meta.url));

test('a process killed after each saved Listing stage leaves a stable refusal on restart', (t) => {
  const directory = () => {
    const path = mkdtempSync(join(tmpdir(), 'listing-stage-'));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    return path;
  };
  const unfinished = directory();
  for (const stage of [1, 2, 3, 4, 5]) {
    const dir = stage === 5 ? directory() : unfinished;
    const run = (mode) => spawnSync(process.execPath, ['--import', twoSided, child, dir, mode, String(stage)], { encoding: 'utf8' });
    const cut = run('save');
    assert.equal(cut.signal, 'SIGKILL', cut.stderr);
    const resume = () => {
      const result = run('resume');
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    assert.equal(resume(), resume());
  }
});
