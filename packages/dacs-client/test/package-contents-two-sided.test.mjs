import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createDelegatedPurchaseApprovalReader, PURCHASE_STATE_SCHEMA } from '../src/index.mjs';
import { copyWithAdmission, installPackedPair } from './helpers/packed-install.mjs';
import { LOADING_MODULES, closureOf, entryPointClosure, packageDir } from './helpers/entry-point-closure.mjs';
import { validateFiles } from '../../../scripts/release-checks.mjs';

test('npm pack ships every package entry point, their reviewed import closure and the quiet loading hook', t => {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-client-pack-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const path of ['src', 'package.json', 'README.md', 'LICENSE']) {
    cpSync(join(packageDir, path), join(directory, path), { recursive: true });
  }
  // New plugin or internal files must stay excluded even when present locally.
  for (const path of ['src/public/portal/TEST-unreviewed.mjs', 'src/dacs/TEST-seller-state.mjs',
    'src/config/TEST-unreviewed.mjs', 'src/TEST-unused.mjs', 'FIX-REPORT.md', '.fix-tmp/PR.md', '.rr-tmp/REVIEW.md', '.stack/TEST.md']) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), 'TEST unreviewed content\n');
  }
  const result = spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: directory,
    encoding: 'utf8', maxBuffer: 4 << 20, env: { ...process.env, npm_config_cache: join(directory, '.npm-cache') } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [pack] = JSON.parse(result.stdout);
  const files = pack.files.map(file => file.path).sort();
  assert.ok(files.includes('src/host/purchase-checks.mjs'));
  assert.ok(files.includes('src/host/age-setting-store.mjs'));
  assert.ok(files.includes('src/drive-completed-public-purchase.mjs'));
  for (const path of files) {
    if (path === 'src/public/portal/embedded-wallet/sdk-provider.mjs') continue; // the session's one reviewed portal module
    assert.doesNotMatch(path, /(?:^|\/)(?:public|portal|portal-intent|config|seller-agent|seller-durable-state|switch-files|FIX-REPORT|\.fix-tmp|\.rr-tmp|\.stack)(?:[/.]|$)/, path);
  }
  assert.deepEqual(files, [...entryPointClosure(), ...LOADING_MODULES, 'package.json', 'README.md', 'LICENSE'].sort());
  for (const path of ['src/dacs/seller-agent-error.mjs', 'src/dacs/seller-transport-auth.mjs', 'src/dacs/seller-session-limits.mjs',
    'src/dacs/seller-session-keys.mjs', 'src/wallet/keyless-effect-boundary.mjs', 'src/dacs/approval-answer.mjs']) {
    assert.ok(!files.includes(path), `${path} stays outside the buyer closure`);
  }
  for (const path of ['src/dacs/purchase-admission-state.mjs', 'src/public-admission.mjs', 'src/host-stop.mjs',
    'src/host/purchase-ops.mjs', 'src/host/purchase-challenges.mjs', 'src/host/local-account.mjs', 'src/host/buyer-host-inputs.mjs', 'src/host/buyer-protocol-inputs.mjs', 'src/host/child-approval-step.mjs',
    'src/host/approval-channel.mjs', 'src/host/paid-send-authorizer.mjs', 'src/host/buyer-enrollment.mjs']) assert.ok(files.includes(path), `${path} ships`);
  assert.ok(!files.some(path => path.endsWith('scripted-approval-channel.mjs')), 'the scripted approval channel stays in the checkout');
});
