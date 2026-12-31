// The seller package as a stranger gets it. `npm run seller:prepare` has already packed
// the core and the seller and installed the tarballs into the application directory that
// DACS_SELLER_SMOKE_DIR names, outside this repository. These tests check that directory, then
// import and host the package from it in a `node` process; they pack and install nothing there.
import test, { after } from 'node:test';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { INSTALLED_RUN_TIMEOUT_MS, installedSellerFile, preparedConsumer } from './helpers/installed-consumer.mjs';

// The unshipped guard loader (K11 fixture bypass); the packed archive never carries it.

// Entry modules that could not be imported without test hooks before the run-time port.

// Shared helpers lower parts added after the package was first cut; each once went unshipped.

// Operator-side sources that need the operator's wallet, journal or custody.

// The seller's Node wallet suites.

// The seller test that runs on its own, under its own root script and CI job, not in seller:test.

// Every source module in the checkout, package-relative.

// Specifiers a module loads: static, side-effect, re-export and literal dynamic imports.

// Relative specifiers a module loads, package-relative.

// The packages a module loads by bare specifier (Node builtins excluded).

// NODE_OPTIONS that load the unshipped guard loader, told where the guard module of the kit installed in `app` and of each kit copy
// in `extraKits` is, with the guard starting at `initial`: 'testnet-tp1' (admitted) or 'off' (re-held, whatever the shipped switch
// says). The register file goes in `work`.

// The guard loader's NODE_OPTIONS and a second loader that records what the installed host's capability factory returns, so the
// README example runs unchanged and the run can read the capabilities the host was given.

test('packed bin/main and identity/runtime imports avoid SQLite before doctor; on Node 20.19 and below check 6 fails with runtime_unsupported and exit one, while doctor reaches a bounded report without wallet or writable store; above the floor check 6 passes', t => {
  const app = preparedConsumer();
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-installed-doctor-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const probe = `import { createRequire } from 'node:module';
    await import(${JSON.stringify(installedSellerFile(app, 'src/cli/main.mjs'))});
    await import(${JSON.stringify(installedSellerFile(app, 'src/cli/node-identity.mjs'))});
    const { runtimeSupported } = await import(${JSON.stringify(installedSellerFile(app, 'src/seller-runtime.mjs'))});
    const sqlite = [...Object.keys(createRequire(import.meta.url).cache), ...process.moduleLoadList].filter((name) => /sqlite/i.test(name));
    process.stdout.write(JSON.stringify({ sqlite, versions: ['v20.19.0', 'v20.18.0', 'v22.22.2'].map(runtimeSupported) }));`;
  const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH } });
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.deepEqual(JSON.parse(loaded.stdout), { sqlite: [], versions: [false, false, true] });

  const dataDirectory = join(work, 'seller');
  const runDoctor = (nodeOptions) => spawnSync(process.execPath, [join(app, 'node_modules', '.bin', 'dacs-seller'), 'doctor', '--data-dir', dataDirectory], {
    cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH, NODE_OPTIONS: nodeOptions } });
  const oldNode = join(work, 'node-20-19.mjs');
  writeFileSync(oldNode, "Object.defineProperty(process, 'version', { value: 'v20.19.0' });\n");
  const modeHook = join(work, 'two-sided-mode.mjs');
  writeFileSync(modeHook, `import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
const targets = new Map([
  [${JSON.stringify(installedSellerFile(app, 'src/host.mjs'))}, ['export const KIT_TP1_VET_MODE = SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator;', 'export const KIT_TP1_VET_MODE = SELLER_FULFILMENT_VET_MODES.counterparty;']],
  [${JSON.stringify(installedSellerFile(app, 'src/dacs/listing.mjs'))}, ['const LISTING_VET_MODE = SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator;', 'const LISTING_VET_MODE = SELLER_FULFILMENT_VET_MODES.counterparty;']],
]);
registerHooks({
  load(url, context, nextLoad) {
    const pair = targets.get(url);
    if (!pair) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url), 'utf8');
    if (source.split(pair[0]).length !== 2) throw new Error('expected one mode declaration in ' + url);
    return { format: 'module', source: source.replace(pair[0], pair[1]), shortCircuit: true };
  },
});
`);
  const twoSidedOpt = `--import=${pathToFileURL(modeHook).href}`;
  for (const [nodeOptions, runtimeLine] of [[`${twoSidedOpt} --import=${pathToFileURL(oldNode).href}`, 'runtime: FAIL runtime_unsupported start=false listingPublish=false'],
    [twoSidedOpt, 'runtime: PASS start=true listingPublish=true']]) {
    const child = runDoctor(nodeOptions);
    assert.equal(child.status, 1, child.stderr);
    const lines = child.stdout.split('\n');
    assert.equal(lines.length, 18, 'sixteen checks, the verdict and the final newline');
    assert.match(lines[1], /^profile: PASS profile_candidate .* state=candidate enabled=false$/);
    assert.equal(lines[6], runtimeLine);
    assert.equal(lines[13], 'wallet-journals: NOT-RUN config_unavailable');
    assert.equal(lines[16], 'doctor: failed');
    assert.deepEqual(readdirSync(work).sort(), ['node-20-19.mjs', 'two-sided-mode.mjs'], 'no data directory, store or lock was created');
  }
});

// The packed host test, run once in the prepared consumer outside the repository and shared by the tests that read it: first
// in a clean child with the kit guard off, then the same install under the unshipped fixture loader. Returns
// `{ app, sellerPack, refused, out, loaderOptions }`, `refused` and `out` being the two runs' reports.
let  packedHostWork = null;
after(() => { if (packedHostWork !== null) rmSync(packedHostWork, { recursive: true, force: true }); });

// What the packed host run under the fixture loader reported, checked as the packed host test always has.

// The testnet-only key the deployment record is signed with, as 64 lowercase hex.

// `text` with its character at `index` changed; 'a' and 'b' are in both the hex and the base64url alphabet.

// Replaces the one occurrence of `from` in the file at `path` with `to`.

// Runs `script` as a module in a child in `app` with Date.now() pinned to `nowMs` by the test-only clock and no other hook;
// returns the JSON of its last stdout line.

// The four pins as named exports of the installed modules, and both records verified through the installed byte seam on the child's clock.

// For each [label, specifier] given, the packaged evidence loader's answer, then the returned reader's, or the first refusal.

// The modules of an installed kit that load the packaged evidence: start, and main for listing publish.

// A preload for children running the kit at `kit` (the installed package or a copy): it admits that kit's guard, and records each
// packaged evidence load its start and listing publish make in `recordFile` as `{ outcome: 'loaded', rail, evidence }` or
// `{ outcome: <code>, details }`. Returns the --import option.

// The packed seller's src/*.mjs files, package-relative, from the prepared consumer's record of the packed archive.

// The start of a consumer child's script: the client's documented hold seam (its hook and double, copied beside the child) lifts
// the hold, the client is imported where the installed seller resolves it, and the client fixture's own scripted node (its source
// copied in) answers an owner bound through the installed wire.

// Set up one installed wallet and its payment journal over a scripted node.

// Both assertions observe the same open admission in the same child.



