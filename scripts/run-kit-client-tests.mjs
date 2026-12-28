// The kit-client contract harness: the test files named on the command line, one process at a time.
// In CI, DACS_KIT_CLIENT_TEST_SHARD=K/N selects one shard of the full harness glob.
// Every test process, children included, gets the harness loader through NODE_OPTIONS.
import { spawnSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const { DACS_KIT_CLIENT_TEST_SHARD: shardText, ...env } = process.env;
let files = process.argv.slice(2);
if (shardText !== undefined) {
  const { checkPartition, kitClientDir, kitClientFiles, parseShard } = await import('./ci-shards.mjs');
  const { index, count } = parseShard(shardText, 'kit-client');
  const all = kitClientFiles();
  // A partial glob must not silently leave a file out of every shard.
  const given = files.map((file) => relative(kitClientDir, resolve(root, file))).sort();
  if (given.length !== all.length || all.some((file, i) => file !== given[i])) {
    const missing = all.filter((file) => !given.includes(file));
    throw new Error(`kit-client shard requires every harness file exactly once. Missing: ${missing.join(', ') || 'none'}`);
  }
  const { shards, failures } = checkPartition('kit-client', all);
  if (failures.length) throw new Error(failures.join('\n'));
  files = shards[index - 1].map(({ file }) => join(kitClientDir, file));
  console.log(`[kit-client-tests] shard ${index}/${count}: ${files.length} of ${all.length} files`);
}
// Without file arguments `node --test` would discover and run every test file under the repository.
if (files.length === 0) throw new Error('no test files given: run npm run kit-client:test');
const loader = pathToFileURL(fileURLToPath(new URL('../test/kit-client/test-loader.mjs', import.meta.url))).href;
const nodeOptions = [process.env.NODE_OPTIONS, '--import=' + loader].filter(Boolean).join(' ');
const args = ['--experimental-vm-modules', '--experimental-test-module-mocks', '--test', '--test-concurrency=1', ...files];
const child = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: { ...env, NODE_OPTIONS: nodeOptions } });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
